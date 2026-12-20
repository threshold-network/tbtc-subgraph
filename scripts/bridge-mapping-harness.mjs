import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { createContext, SourceTextModule, SyntheticModule } from "node:vm";

// Execute the real mappings, with only their Graph host and imported
// dependencies mocked. AssemblyScript compilation remains covered by codegen +
// graph build; this harness checks handler behavior and persisted values in
// event order.
const mappingPath = new URL("../src/mappingBridge.ts", import.meta.url);
const registryMappingPath = new URL(
  "../src/mappingMultisigWalletRegistry.ts",
  import.meta.url,
);
const wotsMappingPath = new URL(
  "../src/mappingKeccakMerkleWotsVerifier.ts",
  import.meta.url,
);

class GraphBigInt {
  constructor(value) { this.value = BigInt(value); Object.freeze(this); }
  static fromI32(value) { return new GraphBigInt(value); }
  static fromString(value) { return new GraphBigInt(value); }
  toI32() { return Number(this.value); }
  toString() { return String(this.value); }
  gt(other) { return this.value > other.value; }
  ge(other) { return this.value >= other.value; }
  lt(other) { return this.value < other.value; }
  le(other) { return this.value <= other.value; }
  equals(other) { return this.value === other.value; }
  notEqual(other) { return this.value !== other.value; }
  plus(other) { return new GraphBigInt(this.value + other.value); }
  minus(other) { return new GraphBigInt(this.value - other.value); }
}

class Bytes extends Uint8Array {
  static fromByteArray(value) { return new Bytes(value); }
  static fromUint8Array(value) { return new Bytes(value); }
  static fromHexString(value) { return new Bytes(Buffer.from(value.slice(2), "hex")); }
  toHexString() { return `0x${Buffer.from(this).toString("hex")}`; }
  equals(other) { return this.toHexString() === other.toHexString(); }
  concat(other) {
    const out = new Bytes(this.length + other.length);
    out.set(this, 0);
    out.set(other, this.length);
    return out;
  }
  concatI32(value) {
    const suffix = Buffer.alloc(4);
    suffix.writeInt32LE(value);
    return this.concat(suffix);
  }
}

class Address extends Bytes {
  static zero() { return new Address(20); }
  static fromBytes(value) { return new Address(value); }
  static fromHexString(value) { return new Address(Buffer.from(value.slice(2), "hex")); }
}

const integer = (value) => GraphBigInt.fromString(String(value));
const bytes = (value, length = 32) => Bytes.fromHexString(`0x${BigInt(value).toString(16).padStart(length * 2, "0")}`);
const address = (value) => Address.fromHexString(`0x${BigInt(value).toString(16).padStart(40, "0")}`);
const key = (id) => id instanceof Bytes ? id.toHexString() : String(id);
const unexpected = (name) => () => { throw new Error(`Unmocked mapping dependency: ${name}`); };

// Graph entities are loaded/saved as independent records. Copy arrays as well
// so mutating a loaded record cannot change a previously persisted snapshot.
function copyEntity(entity) {
  const copy = Object.assign(Object.create(Object.getPrototypeOf(entity)), entity);
  for (const [name, value] of Object.entries(copy)) {
    if (Array.isArray(value)) copy[name] = [...value];
  }
  return copy;
}

function entityType(defaults = () => ({})) {
  const records = new Map();
  return class Entity {
    constructor(id) { Object.assign(this, defaults(), { id }); }
    static load(id) { return records.has(key(id)) ? copyEntity(records.get(key(id))) : null; }
    static all() { return Array.from(records.values(), copyEntity); }
    save() { records.set(key(this.id), copyEntity(this)); }
  };
}

async function linkMapping(source, identifier, baseExports, context) {
  const exportsByModule = {};
  for (const [specifier, values] of Object.entries(baseExports)) {
    exportsByModule[specifier] = { ...values };
  }

  // Type stripping preserves imports. Give imported type-only bindings strict
  // placeholders rather than maintaining a duplicate list of event classes.
  // Handler bodies are neither extracted nor rewritten.
  for (const match of source.matchAll(/import\s*\{([^}]+)\}\s*from\s*["']([^"']+)["']/g)) {
    const [, bindings, specifier] = match;
    assert.ok(Object.hasOwn(exportsByModule, specifier), `Unknown mapping dependency: ${specifier}`);
    for (const binding of bindings.split(",")) {
      const name = binding.trim().split(/\s+as\s+/)[0];
      if (name && !Object.hasOwn(exportsByModule[specifier], name)) {
        exportsByModule[specifier][name] = unexpected(`${specifier}:${name}`);
      }
    }
  }
  const mapping = new SourceTextModule(stripTypeScriptTypes(source), {
    context, identifier,
  });
  await mapping.link((specifier) => {
    assert.ok(Object.hasOwn(exportsByModule, specifier), `Unknown mapping dependency: ${specifier}`);
    const values = exportsByModule[specifier];
    return new SyntheticModule(Object.keys(values), function () {
      for (const [name, value] of Object.entries(values)) this.setExport(name, value);
    }, { context });
  });
  await mapping.evaluate();
  return mapping.namespace;
}

export async function createBridgeHarness({
  endOfBlockDivisor = 500,
  mappingSource = readFileSync(mappingPath, "utf8"),
  registryMappingSource = readFileSync(registryMappingPath, "utf8"),
  wotsMappingSource = readFileSync(wotsMappingPath, "utf8"),
} = {}) {
  const BridgeState = entityType(() => ({
    depositTreasuryFeeDivisor: null,
    multisigWalletRegistry: null,
    multisigSlasher: null,
    wotsVerifier: null,
    legacyWalletCreationDisabled: false,
    legacyMovingFundsTargetsDisabled: false,
    multisigMovingFundsTargetsEnabled: false,
    multisigEpochRotationEnabled: false,
    multisigDepositRevealGracePeriod: null,
    multisigDepositEpochCadence: null,
    v7RestoredAt: null,
  }));
  const Deposit = entityType(() => ({
    status: "UNKNOWN", amount: integer(0), treasuryFee: integer(0),
    treasuryFeeDivisorAtReveal: null, transactions: [],
  }));
  const Transaction = entityType();
  const User = entityType(() => ({ deposits: [] }));
  const Stats = entityType(() => ({ numDeposits: 0 }));
  const Wallet = entityType(() => ({ isMultisig: false }));
  const WalletSchemeChange = entityType();
  const MultisigOperator = entityType(() => ({
    active: false, wotsSignerId: null, erc1271Contract: null, metadataURI: "", removedAt: null, removedAtBlock: null,
  }));
  const MultisigWallet = entityType(() => ({
    isMultisig: true, epochCount: 0, timeoutCount: 0, closed: false, terminated: false,
  }));
  const MultisigWalletEpochRotation = entityType();
  const MultisigWalletTimeout = entityType();
  const MultisigDepositorPolicy = entityType(() => ({
    extraDataAllowed: false, deprecated: false,
  }));
  const MultisigEmergencyRecovery = entityType(() => ({ wallet: null }));
  const EmergencyKeySet = entityType(() => ({
    approved: false, threshold: 0, count: 0, revokedAt: null, revokedAtBlock: null,
  }));
  const MultisigPolicyState = entityType(() => ({
    registry: null, slasher: null, wotsVerifier: null, epochRotationEnabled: false,
    depositRevealGracePeriod: integer(21600), depositEpochCadence: null,
  }));
  const ChangePoolSlot = entityType(() => ({
    status: "AVAILABLE", scriptHash: null, consumedAt: null,
    consumedTxHash: null, consumedOutputIndex: null, reservedForSourceWallet: null,
  }));
  const DepositEpoch = entityType(() => ({
    active: false, branchHash: null, activatedAt: null, stagedBatchNonce: null,
  }));
  const MainUtxoRotationEvent = entityType(() => ({ wallet: null }));
  const MainUtxoDirectAdoption = entityType(() => ({ wallet: null }));
  const IncomingMovingFundsReservation = entityType(() => ({ wallet: null }));
  const WotsSignerState = entityType(() => ({
    active: true, consumedLeaves: 0, remainingLeaves: 0, lastLeafIndex: 0, lastRotationAt: null,
  }));
  const WotsSignatureConsumption = entityType(() => ({ signer: null }));
  const WotsRootRotation = entityType(() => ({ signer: null }));

  const loadOrCreate = (Type, id) => Type.load(id) ?? new Type(id);
  const depositCalls = new Map();
  const registryStateByAddress = new Map();
  const createdTemplates = [];
  const createdWotsTemplates = [];
  const warnings = [];
  let parameterCalls = 0;
  let sequence = 0;

  const multisigRegistryBinding = {
    bind: (registryAddr) => {
      const cfg = registryStateByAddress.get(key(registryAddr)) ?? {};
      const revertSet = new Set(cfg.revert ?? []);
      const revertOperatorListIndices = new Set(cfg.revertOperatorListIndices ?? []);
      const operators = cfg.operators ?? [];
      const emergencyKeySets = cfg.emergencyKeySets ?? new Map();
      return {
        try_slasher() {
          if (revertSet.has("slasher")) return { reverted: true };
          return { reverted: false, value: cfg.slasher ?? Address.zero() };
        },
        try_epochRotationEnabled() {
          if (revertSet.has("epochRotationEnabled")) return { reverted: true };
          return { reverted: false, value: cfg.epochRotationEnabled ?? false };
        },
        try_depositRevealGracePeriod() {
          if (revertSet.has("depositRevealGracePeriod")) return { reverted: true };
          return { reverted: false, value: integer(cfg.depositRevealGracePeriod ?? 21600) };
        },
        try_depositEpochCadence() {
          if (revertSet.has("depositEpochCadence") || cfg.depositEpochCadence === undefined) {
            return { reverted: true };
          }
          return { reverted: false, value: integer(cfg.depositEpochCadence) };
        },
        try_wotsVerifier() {
          if (revertSet.has("wotsVerifier") || !cfg.wotsVerifier) {
            return { reverted: true };
          }
          return { reverted: false, value: cfg.wotsVerifier };
        },
        try_getChangePoolSlot(canonicalId, slotIndex) {
          const slots = cfg.changePoolSlots ?? new Map();
          const k = `${key(canonicalId)}:${slotIndex.toI32()}`;
          if (revertSet.has("getChangePoolSlot") || !slots.has(k)) {
            return { reverted: true };
          }
          return { reverted: false, value: slots.get(k) };
        },
        try_getOperatorCount() {
          if (revertSet.has("getOperatorCount")) return { reverted: true };
          return { reverted: false, value: integer(cfg.operatorCount ?? operators.length) };
        },
        try_operatorList(index) {
          const i = index.toI32();
          if (revertSet.has("operatorList") || revertOperatorListIndices.has(i) || i >= operators.length) {
            return { reverted: true };
          }
          return { reverted: false, value: operators[i].address };
        },
        try_operators(opAddr) {
          const entry = operators.find((item) => item.address.equals(opAddr));
          if (revertSet.has("operators") || !entry || entry.revert) {
            return { reverted: true };
          }
          return {
            reverted: false,
            value: {
              getActive: () => entry.active,
              getAddedAt: () => integer(entry.addedAt ?? 0),
              getRemovedAt: () => integer(entry.removedAt ?? 0),
              getWotsSignerId: () => entry.wotsSignerId ?? bytes(0, 32),
              getErc1271Contract: () => entry.erc1271Contract ?? Address.zero(),
              getMetadataURI: () => entry.metadataURI ?? "",
            },
          };
        },
        try_getApprovedEmergencyKeySet(hash) {
          const entry = emergencyKeySets.get(key(hash));
          if (revertSet.has("getApprovedEmergencyKeySet") || !entry) {
            return { reverted: true };
          }
          return {
            reverted: false,
            value: {
              getApproved: () => entry.approved,
              getThreshold: () => entry.threshold,
              getCount: () => entry.count,
              getPubKeyHashes: () => entry.pubKeyHashes ?? [],
            },
          };
        },
      };
    },
  };

  // Key derivation is outside the behavior under test. Use a deterministic,
  // collision-free key for these fixtures, shared by the host call and store.
  function calculateDepositKey(hash, index) {
    const output = Buffer.alloc(4);
    output.writeUInt32BE(index);
    return new Bytes(Buffer.concat([Buffer.from(hash), output]));
  }
  const byteArrayToBigint = (value) => integer(BigInt(`0x${Buffer.from(value).toString("hex")}`));
  const baseExports = {
    "../generated/Bridge/Bridge": {
      Bridge: { bind: () => ({
        try_deposits(id) {
          assert.ok(depositCalls.has(id.toString()), "deposit call must match this fixture's funding output");
          return depositCalls.get(id.toString());
        },
        // Deliberately expose the final block value, even for earlier events.
        // The historical divisor must be independent of this eth_call result.
        try_depositParameters() {
          parameterCalls++;
          return { reverted: false, value: { value1: integer(endOfBlockDivisor) } };
        },
      }) },
    },
    "../generated/Bridge/MultisigWalletRegistry": {
      MultisigWalletRegistry: multisigRegistryBinding,
    },
    "../generated/templates/MultisigWalletRegistry/MultisigWalletRegistry": {
      MultisigWalletRegistry: multisigRegistryBinding,
    },
    "../generated/templates/KeccakMerkleWotsVerifier/KeccakMerkleWotsVerifier": {},
    "../generated/templates": {
      MultisigWalletRegistry: {
        create: (registryAddr) => { createdTemplates.push(registryAddr); },
      },
      KeccakMerkleWotsVerifier: {
        create: (wotsAddr) => { createdWotsTemplates.push(wotsAddr); },
      },
    },
    "@graphprotocol/graph-ts": {
      Address, BigInt: GraphBigInt, Bytes,
      log: { warning: (...args) => warnings.push(args), info: () => {} },
    },
    "../generated/schema": {
      BridgeState,
      ChangePoolSlot,
      DepositEpoch,
      EmergencyKeySet,
      IncomingMovingFundsReservation,
      MainUtxoDirectAdoption,
      MainUtxoRotationEvent,
      MultisigDepositorPolicy,
      MultisigEmergencyRecovery,
      MultisigOperator,
      MultisigPolicyState,
      MultisigWallet,
      MultisigWalletEpochRotation,
      MultisigWalletTimeout,
      Wallet,
      WalletSchemeChange,
      WotsRootRotation,
      WotsSignatureConsumption,
      WotsSignerState,
    },
    "./utils/helper": {
      getOrCreateDeposit: (id) => loadOrCreate(Deposit, id),
      getOrCreateTransaction: (id) => loadOrCreate(Transaction, id),
      getOrCreateUser: (id) => loadOrCreate(User, id),
      getOrCreateTbtcToken: () => ({ id: "TBTCToken" }),
      getStats: () => loadOrCreate(Stats, "singleton"),
    },
    "./utils/utils": {
      bytesToUint8Array: (value) => new Uint8Array(value),
      calculateDepositKey, byteArrayToBigint,
      getIDFromEvent: (event) => `${event.transaction.hash.toHexString()}-${event.logIndex}`,
    },
    "./utils/constants": { ZERO_BI: integer(0), ONE_BI: integer(1) },
    "./swept": {},
    "./utils/bitcoin_utils": {},
  };

  const context = createContext({ Uint8Array });
  const handlers = await linkMapping(mappingSource, mappingPath.href, baseExports, context);
  const registryHandlers = await linkMapping(
    registryMappingSource,
    registryMappingPath.href,
    baseExports,
    context,
  );
  const wotsHandlers = await linkMapping(
    wotsMappingSource,
    wotsMappingPath.href,
    baseExports,
    context,
  );

  function event(params, overrides = {}) {
    sequence++;
    return {
      params,
      address: overrides.address ?? address(1),
      logIndex: overrides.logIndex ?? integer(sequence),
      block: overrides.block ?? { number: integer(20_000_000), timestamp: integer(1_700_000_000) },
      transaction: overrides.transaction ?? {
        hash: bytes(sequence), from: address(2), to: overrides.address ?? address(1),
      },
    };
  }
  return {
    handlers, registryHandlers, wotsHandlers, event, bytes, address, integer, Address,
    warnings, createdTemplates, createdWotsTemplates,
    setRegistryState: (registryAddr, state) => { registryStateByAddress.set(key(registryAddr), state); },
    state: () => BridgeState.load("singleton"),
    policyState: () => MultisigPolicyState.load("singleton"),
    deposit: (id) => Deposit.load(id),
    stats: () => Stats.load("singleton"),
    wallet: (id) => Wallet.load(id),
    multisigWallet: (id) => MultisigWallet.load(id),
    operator: (id) => MultisigOperator.load(id),
    emergencyKeySet: (id) => EmergencyKeySet.load(id),
    depositorPolicy: (id) => MultisigDepositorPolicy.load(id),
    emergencyRecovery: (id) => MultisigEmergencyRecovery.load(id),
    emergencyRecoveries: () => MultisigEmergencyRecovery.all(),
    epochRotations: () => MultisigWalletEpochRotation.all(),
    walletTimeouts: () => MultisigWalletTimeout.all(),
    changePoolSlots: () => ChangePoolSlot.all(),
    depositEpochs: () => DepositEpoch.all(),
    mainUtxoRotations: () => MainUtxoRotationEvent.all(),
    directAdoptions: () => MainUtxoDirectAdoption.all(),
    incomingReservations: () => IncomingMovingFundsReservation.all(),
    wotsSigner: (id) => WotsSignerState.load(id),
    wotsConsumptions: () => WotsSignatureConsumption.all(),
    wotsRotations: () => WotsRootRotation.all(),
    parameterCalls: () => parameterCalls,
    initialize: (version = 1) => handlers.handleInitialized(event({ version })),
    update: (divisor) => handlers.handleDepositParametersUpdated(event({
      depositDustThreshold: integer(1000), depositTreasuryFeeDivisor: integer(divisor),
      depositTxMaxFee: integer(100), depositRevealAheadPeriod: 0,
    })),
    reveal({ fee = 0, reverted = false } = {}) {
      const reveal = event({
        fundingTxHash: bytes(sequence + 100), fundingOutputIndex: integer(0),
        depositor: address(2), amount: integer(10_000), walletPubKeyHash: bytes(3, 20),
        blindingFactor: bytes(4, 8), refundPubKeyHash: bytes(5, 20),
        refundLocktime: bytes(6, 4), vault: address(7),
      });
      const id = calculateDepositKey(reveal.params.fundingTxHash, 0);
      depositCalls.set(byteArrayToBigint(id).toString(), {
        reverted, value: { treasuryFee: integer(fee) },
      });
      handlers.handleDepositRevealed(reveal);
      return Deposit.load(id);
    },
  };
}
