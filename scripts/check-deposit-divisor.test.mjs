import assert from "node:assert/strict";
import test from "node:test";
import { createBridgeHarness } from "./bridge-mapping-harness.mjs";

const divisor = (deposit) => deposit.treasuryFeeDivisorAtReveal?.toString() ?? null;
const stateDivisor = (harness) => harness.state()?.depositTreasuryFeeDivisor?.toString() ?? null;

test("Initialized(1) seeds the first reveal with the Bridge's historical 2000 divisor", async () => {
  const h = await createBridgeHarness({ endOfBlockDivisor: 500 });
  h.initialize();
  const deposit = h.reveal({ fee: 5 });
  assert.equal(divisor(deposit), "2000");
  assert.equal(deposit.treasuryFee.toString(), "5");
  assert.equal(deposit.status, "REVEALED");
  assert.equal(deposit.transactions.length, 1);
  assert.equal(h.stats().numDeposits, 1);
  assert.equal(h.parameterCalls(), 0);
  assert.equal(h.warnings.length, 0);
});

for (const [before, after] of [[0, 500], [500, 0]]) {
  test(`reveal/update/reveal in one block preserves divisor ${before} then ${after}`, async () => {
    const h = await createBridgeHarness({ endOfBlockDivisor: after });
    h.initialize();
    h.update(before);
    const first = h.reveal();
    h.update(after);
    const second = h.reveal();
    assert.equal(divisor(first), String(before));
    assert.equal(divisor(second), String(after));
    assert.equal(divisor(h.deposit(first.id)), String(before), "later updates cannot rewrite the earlier deposit");
    assert.equal(first.treasuryFee.toString(), "0");
    assert.equal(second.treasuryFee.toString(), "0");
    assert.equal(stateDivisor(h), String(after));
    assert.equal(h.parameterCalls(), 0);
  });
}

test("successive updates apply before each reveal and retain earlier deposit snapshots", async () => {
  const h = await createBridgeHarness({ endOfBlockDivisor: 250 });
  h.initialize();
  h.update(0);
  h.update(500);
  const charged = h.reveal({ fee: 20 });
  const waived = h.reveal();
  h.update(1000);
  const next = h.reveal({ fee: 10 });
  h.update(250);
  assert.equal(divisor(charged), "500");
  assert.equal(divisor(waived), "500");
  assert.equal(divisor(next), "1000");
  assert.equal(charged.treasuryFee.toString(), "20");
  assert.equal(waived.treasuryFee.toString(), "0");
  assert.equal(next.treasuryFee.toString(), "10");
  assert.equal(divisor(h.deposit(charged.id)), "500");
  assert.equal(stateDivisor(h), "250");
  assert.equal(h.parameterCalls(), 0);
});

test("missing initialization stays unknown until an event supplies the divisor", async () => {
  const h = await createBridgeHarness();
  const unknown = h.reveal();
  assert.equal(divisor(unknown), null);
  assert.equal(stateDivisor(h), null);
  assert.equal(h.warnings.length, 1);
  h.initialize(2);
  assert.equal(divisor(h.reveal()), null, "a later reinitializer does not imply a historical default");
  h.update(0);
  assert.equal(divisor(h.reveal()), "0", "known zero differs from missing history");
  assert.equal(divisor(h.deposit(unknown.id)), null, "new state cannot backfill an unknown earlier reveal");
  assert.equal(h.parameterCalls(), 0);
});

for (const value of [0, 500]) {
  test(`initialization and reinitialization preserve an already tracked divisor of ${value}`, async () => {
    const h = await createBridgeHarness();
    h.update(value);
    h.initialize();
    h.initialize(2);
    assert.equal(stateDivisor(h), String(value));
    assert.equal(divisor(h.reveal()), String(value));
  });
}

test("parameter tracking preserves unrelated BridgeState fields", async () => {
  const h = await createBridgeHarness();
  const router = h.bytes(42, 20);
  h.handlers.handleLifecycleRouterSet(h.event({ lifecycleRouter: router }));
  h.handlers.handleNewWalletSchemeSet(h.event({ scheme: 1 }));
  h.initialize();
  assert.equal(stateDivisor(h), "2000", "seed an existing singleton whose divisor is unknown");
  h.update(500);
  h.initialize(2);
  const state = h.state();
  assert.equal(state.currentScheme, "FROST");
  assert.equal(state.lifecycleRouter.toHexString(), router.toHexString());
  assert.equal(stateDivisor(h), "500");
});

test("an unreadable legacy deposit record does not prevent the historical divisor snapshot", async () => {
  const h = await createBridgeHarness();
  h.initialize();
  const deposit = h.reveal({ reverted: true });
  assert.equal(divisor(deposit), "2000");
  assert.equal(deposit.treasuryFee.toString(), "0");
  assert.equal(h.warnings.length, 1);
  assert.equal(h.parameterCalls(), 0);
});

test("handleMultisigWalletRegistryUpdated backfills pre-activation operators and policy state", async () => {
  const h = await createBridgeHarness();
  const registry = h.address(0x101);
  const slasher = h.address(0x202);
  const opActive = h.address(0x301);
  const opRemoved = h.address(0x302);

  h.setRegistryState(registry, {
    slasher,
    epochRotationEnabled: true,
    depositRevealGracePeriod: 14400,
    operators: [
      {
        address: opActive,
        active: true,
        addedAt: 1_699_990_000,
        removedAt: 0,
        metadataURI: "https://operator-a.example/meta.json",
      },
      {
        address: opRemoved,
        active: false,
        addedAt: 1_699_980_000,
        removedAt: 1_699_995_000,
        metadataURI: "https://operator-b.example/meta.json",
      },
    ],
  });

  h.handlers.handleMultisigWalletRegistryUpdated(h.event({ newRegistry: registry }));

  assert.equal(h.state().multisigWalletRegistry.toHexString(), registry.toHexString());
  assert.equal(h.state().multisigSlasher.toHexString(), slasher.toHexString());
  assert.equal(h.state().multisigEpochRotationEnabled, true);
  assert.equal(h.state().multisigDepositRevealGracePeriod.toString(), "14400");

  assert.equal(h.policyState().registry.toHexString(), registry.toHexString());
  assert.equal(h.policyState().slasher.toHexString(), slasher.toHexString());
  assert.equal(h.policyState().epochRotationEnabled, true);
  assert.equal(h.policyState().depositRevealGracePeriod.toString(), "14400");

  const active = h.operator(opActive);
  assert.equal(active.active, true);
  assert.equal(active.metadataURI, "https://operator-a.example/meta.json");
  assert.equal(active.addedAt.toString(), "1699990000");
  assert.equal(active.removedAt, null);

  const removed = h.operator(opRemoved);
  assert.equal(removed.active, false);
  assert.equal(removed.metadataURI, "https://operator-b.example/meta.json");
  assert.equal(removed.addedAt.toString(), "1699980000");
  assert.equal(removed.removedAt.toString(), "1699995000");

  assert.equal(h.createdTemplates.length, 1);
  assert.equal(h.createdTemplates[0].toHexString(), registry.toHexString());
  assert.equal(h.warnings.length, 0);

  // Re-emitting the same registry address does not spawn a duplicate template.
  h.handlers.handleMultisigWalletRegistryUpdated(h.event({ newRegistry: registry }));
  assert.equal(h.createdTemplates.length, 1);

  // Zero address clears active registry without spawning a template.
  h.handlers.handleMultisigWalletRegistryUpdated(h.event({ newRegistry: h.Address.zero() }));
  assert.equal(h.createdTemplates.length, 1);
  assert.equal(h.state().multisigWalletRegistry.toHexString(), h.Address.zero().toHexString());
});

test("handleMultisigWalletRegistryUpdated tolerates reverted registry backfill calls", async () => {
  const h = await createBridgeHarness();
  const registry = h.address(0x102);
  h.setRegistryState(registry, {
    revert: ["slasher", "epochRotationEnabled", "depositRevealGracePeriod", "getOperatorCount"],
  });

  h.handlers.handleMultisigWalletRegistryUpdated(h.event({ newRegistry: registry }));

  assert.equal(h.state().multisigWalletRegistry.toHexString(), registry.toHexString());
  assert.equal(h.policyState().epochRotationEnabled, false);
  assert.equal(h.policyState().depositRevealGracePeriod.toString(), "21600");
  assert.equal(h.createdTemplates.length, 1);
  assert.equal(h.warnings.length, 4);
});

test("handleMultisigEmergencyRecoveryReconciled records recovery with and without MultisigWallet", async () => {
  const h = await createBridgeHarness();
  const registry = h.address(0x103);
  const canonicalId = h.bytes(0xabcd, 20);
  const unknownCanonicalId = h.bytes(0xbeef, 20);
  const destinationWalletId = h.bytes(0x9999, 20);

  h.handlers.handleMultisigWalletRegistryUpdated(h.event({ newRegistry: registry }));
  h.registryHandlers.handleMultisigWalletRegistered(
    h.event(
      {
        canonicalId,
        scriptHash: h.bytes(0x5555, 32),
        templateVersion: 2,
        threshold: 7,
        operatorCount: 10,
        csvBlocks: h.integer(38880),
        emergencyThreshold: 3,
        emergencyCount: 5,
        operatorSetHash: h.bytes(0x6666, 32),
        emergencyKeySetHash: h.bytes(0x7777, 32),
      },
      { address: registry },
    ),
  );
  // Pre-activation EmergencyKeySet is backfilled from the wallet registration event.
  const backfilledKeySet = h.emergencyKeySet(h.bytes(0x7777, 32));
  assert.equal(backfilledKeySet.approved, true);
  assert.equal(backfilledKeySet.threshold, 3);
  assert.equal(backfilledKeySet.count, 5);

  // Companion Bridge.NewWalletRegistered must preserve MULTISIG wallet fields.
  h.handlers.handleNewWalletRegistered(
    h.event({
      ecdsaWalletID: h.bytes(0x5555, 32),
      walletPubKeyHash: canonicalId,
    }),
  );
  const walletID = h.bytes(0xabcd, 32);
  assert.equal(h.wallet(walletID).scheme, "MULTISIG");
  assert.equal(h.wallet(walletID).isMultisig, true);

  const recoveryEventKnown = h.event({
    canonicalId,
    recoveryTxHash: h.bytes(0x1111, 32),
    recoveryTxOutputIndex: h.integer(0),
    recoveredAmountSat: h.integer(250_000_000),
    destinationWalletId,
  });
  h.handlers.handleMultisigEmergencyRecoveryReconciled(recoveryEventKnown);

  const knownId = recoveryEventKnown.transaction.hash.concatI32(
    recoveryEventKnown.logIndex.toI32(),
  );
  const knownRecovery = h.emergencyRecovery(knownId);
  assert.equal(knownRecovery.wallet.toHexString(), canonicalId.toHexString());
  assert.equal(knownRecovery.canonicalId.toHexString(), canonicalId.toHexString());
  assert.equal(knownRecovery.recoveryTxHash.toHexString(), h.bytes(0x1111, 32).toHexString());
  assert.equal(knownRecovery.recoveryTxOutputIndex.toString(), "0");
  assert.equal(knownRecovery.recoveredAmountSat.toString(), "250000000");
  assert.equal(knownRecovery.destinationWalletId.toHexString(), destinationWalletId.toHexString());

  const recoveryEventUnknown = h.event({
    canonicalId: unknownCanonicalId,
    recoveryTxHash: h.bytes(0x2222, 32),
    recoveryTxOutputIndex: h.integer(1),
    recoveredAmountSat: h.integer(100_000),
    destinationWalletId: h.bytes(0, 20),
  });
  h.handlers.handleMultisigEmergencyRecoveryReconciled(recoveryEventUnknown);

  const unknownId = recoveryEventUnknown.transaction.hash.concatI32(
    recoveryEventUnknown.logIndex.toI32(),
  );
  const unknownRecovery = h.emergencyRecovery(unknownId);
  assert.equal(unknownRecovery.wallet, null);
  assert.equal(unknownRecovery.canonicalId.toHexString(), unknownCanonicalId.toHexString());
  assert.equal(unknownRecovery.recoveredAmountSat.toString(), "100000");
});

test("MultisigWalletRegistry handles emergency keysets, policy updates, and superseded registry filtering", async () => {
  const h = await createBridgeHarness();
  const registryA = h.address(0x401);
  const registryB = h.address(0x402);
  const keySetHashA = h.bytes(0xaaa1, 32);
  const keySetHashPreActivation = h.bytes(0xaaa2, 32);
  const canonicalId = h.bytes(0xccc1, 20);
  const depositor = h.address(0x501);
  const operatorAddr = h.address(0x601);

  h.setRegistryState(registryA, {
    emergencyKeySets: new Map([
      [
        keySetHashPreActivation.toHexString(),
        { approved: false, threshold: 4, count: 7 },
      ],
    ]),
  });

  // Bind registryA on Bridge.
  h.handlers.handleMultisigWalletRegistryUpdated(h.event({ newRegistry: registryA }));

  // Approve and revoke emergency keyset on active registryA.
  h.registryHandlers.handleEmergencyKeySetApproved(
    h.event(
      { emergencyKeySetHash: keySetHashA, threshold: 3, count: 5 },
      { address: registryA },
    ),
  );
  assert.equal(h.emergencyKeySet(keySetHashA).approved, true);
  assert.equal(h.emergencyKeySet(keySetHashA).threshold, 3);
  assert.equal(h.emergencyKeySet(keySetHashA).count, 5);
  assert.equal(h.emergencyKeySet(keySetHashA).revokedAt, null);

  h.registryHandlers.handleEmergencyKeySetRevoked(
    h.event({ emergencyKeySetHash: keySetHashA }, { address: registryA }),
  );
  assert.equal(h.emergencyKeySet(keySetHashA).approved, false);
  assert.equal(h.emergencyKeySet(keySetHashA).threshold, 3);
  assert.equal(h.emergencyKeySet(keySetHashA).count, 5);
  assert.notEqual(h.emergencyKeySet(keySetHashA).revokedAt, null);

  // Revoking a pre-activation keyset backfills threshold/count via try_getApprovedEmergencyKeySet.
  h.registryHandlers.handleEmergencyKeySetRevoked(
    h.event({ emergencyKeySetHash: keySetHashPreActivation }, { address: registryA }),
  );
  assert.equal(h.emergencyKeySet(keySetHashPreActivation).approved, false);
  assert.equal(h.emergencyKeySet(keySetHashPreActivation).threshold, 4);
  assert.equal(h.emergencyKeySet(keySetHashPreActivation).count, 7);

  // Policy update events update both BridgeState and MultisigPolicyState.
  h.registryHandlers.handleEpochRotationEnabledUpdated(
    h.event({ enabled: true }, { address: registryA }),
  );
  h.registryHandlers.handleDepositRevealGracePeriodUpdated(
    h.event({ gracePeriod: h.integer(43200) }, { address: registryA }),
  );
  assert.equal(h.state().multisigEpochRotationEnabled, true);
  assert.equal(h.state().multisigDepositRevealGracePeriod.toString(), "43200");
  assert.equal(h.policyState().epochRotationEnabled, true);
  assert.equal(h.policyState().depositRevealGracePeriod.toString(), "43200");

  // Register a wallet and verify duplicate rotation/timeout delivery is idempotent.
  h.registryHandlers.handleMultisigWalletRegistered(
    h.event(
      {
        canonicalId,
        scriptHash: h.bytes(0x1234, 32),
        templateVersion: 2,
        threshold: 7,
        operatorCount: 10,
        csvBlocks: h.integer(38880),
        emergencyThreshold: 3,
        emergencyCount: 5,
        operatorSetHash: h.bytes(0x2345, 32),
        emergencyKeySetHash: keySetHashA,
      },
      { address: registryA },
    ),
  );
  const rotationEv = h.event(
    {
      canonicalId,
      previousScriptHash: h.bytes(0x1234, 32),
      newScriptHash: h.bytes(0x5678, 32),
      rotatedAt: h.integer(1_700_000_500),
    },
    { address: registryA },
  );
  h.registryHandlers.handleMultisigWalletEpochRotated(rotationEv);
  h.registryHandlers.handleMultisigWalletEpochRotated(rotationEv);
  assert.equal(h.multisigWallet(canonicalId).epochCount, 1);
  assert.equal(h.epochRotations().length, 1);

  const timeoutEv = h.event(
    { canonicalId, reason: 1, slashAmount: h.integer(0) },
    { address: registryA },
  );
  h.registryHandlers.handleMultisigWalletTimeoutReported(timeoutEv);
  h.registryHandlers.handleMultisigWalletTimeoutReported(timeoutEv);
  assert.equal(h.multisigWallet(canonicalId).timeoutCount, 1);
  assert.equal(h.walletTimeouts().length, 1);

  // Supersede registryA with registryB on Bridge.
  h.setRegistryState(registryB, {
    slasher: h.address(0x909),
    epochRotationEnabled: false,
    depositRevealGracePeriod: 21600,
    operators: [],
  });
  h.handlers.handleMultisigWalletRegistryUpdated(h.event({ newRegistry: registryB }));
  assert.equal(h.state().multisigWalletRegistry.toHexString(), registryB.toHexString());
  assert.equal(h.policyState().epochRotationEnabled, false);
  assert.equal(h.policyState().depositRevealGracePeriod.toString(), "21600");

  // Every stale event from superseded registryA must be ignored.
  h.registryHandlers.handleOperatorAdded(
    h.event({ operator: operatorAddr, metadataURI: "stale" }, { address: registryA }),
  );
  assert.equal(h.operator(operatorAddr), null);

  h.registryHandlers.handleOperatorRemoved(
    h.event({ operator: operatorAddr }, { address: registryA }),
  );
  assert.equal(h.operator(operatorAddr), null);

  const staleKeySetHash = h.bytes(0xdead, 32);
  h.registryHandlers.handleEmergencyKeySetApproved(
    h.event({ emergencyKeySetHash: staleKeySetHash, threshold: 2, count: 3 }, { address: registryA }),
  );
  assert.equal(h.emergencyKeySet(staleKeySetHash), null);

  h.registryHandlers.handleEmergencyKeySetRevoked(
    h.event({ emergencyKeySetHash: staleKeySetHash }, { address: registryA }),
  );
  assert.equal(h.emergencyKeySet(staleKeySetHash), null);

  h.registryHandlers.handleEpochRotationEnabledUpdated(
    h.event({ enabled: true }, { address: registryA }),
  );
  assert.equal(h.policyState().epochRotationEnabled, false);

  h.registryHandlers.handleDepositRevealGracePeriodUpdated(
    h.event({ gracePeriod: h.integer(99999) }, { address: registryA }),
  );
  assert.equal(h.policyState().depositRevealGracePeriod.toString(), "21600");

  h.registryHandlers.handleExtraDataDepositorAllowlistUpdated(
    h.event({ depositor, allowed: true }, { address: registryA }),
  );
  h.registryHandlers.handleDeprecatedDepositorUpdated(
    h.event({ depositor, deprecated: true }, { address: registryA }),
  );
  assert.equal(h.depositorPolicy(depositor), null);

  h.registryHandlers.handleSlasherUpdated(
    h.event({ newSlasher: h.address(0xbad) }, { address: registryA }),
  );
  assert.equal(h.policyState().slasher.toHexString(), h.address(0x909).toHexString());

  h.registryHandlers.handleMultisigWalletClosedNotified(
    h.event({ canonicalId }, { address: registryA }),
  );
  h.registryHandlers.handleMultisigWalletTerminatedNotified(
    h.event({ canonicalId }, { address: registryA }),
  );
  assert.equal(h.multisigWallet(canonicalId).closed, false);
  assert.equal(h.multisigWallet(canonicalId).terminated, false);

  h.registryHandlers.handleMultisigWalletEpochRotated(
    h.event(
      {
        canonicalId,
        previousScriptHash: h.bytes(0x5678, 32),
        newScriptHash: h.bytes(0x9abc, 32),
        rotatedAt: h.integer(1_700_000_999),
      },
      { address: registryA },
    ),
  );
  assert.equal(h.multisigWallet(canonicalId).epochCount, 1);

  h.registryHandlers.handleMultisigWalletTimeoutReported(
    h.event({ canonicalId, reason: 2, slashAmount: h.integer(1) }, { address: registryA }),
  );
  assert.equal(h.multisigWallet(canonicalId).timeoutCount, 1);

  const staleWalletId = h.bytes(0xdddd, 20);
  h.registryHandlers.handleMultisigWalletRegistered(
    h.event(
      {
        canonicalId: staleWalletId,
        scriptHash: h.bytes(0xeeee, 32),
        templateVersion: 1,
        threshold: 7,
        operatorCount: 10,
        csvBlocks: h.integer(0),
        emergencyThreshold: 0,
        emergencyCount: 0,
        operatorSetHash: h.bytes(0x1111, 32),
        emergencyKeySetHash: h.bytes(0, 32),
      },
      { address: registryA },
    ),
  );
  assert.equal(h.multisigWallet(staleWalletId), null);

  // Events from active registryB are still processed normally.
  h.registryHandlers.handleOperatorAdded(
    h.event({ operator: operatorAddr, metadataURI: "https://active.example" }, { address: registryB }),
  );
  assert.equal(h.operator(operatorAddr).active, true);
  assert.equal(h.operator(operatorAddr).metadataURI, "https://active.example");
});
