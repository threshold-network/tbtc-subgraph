import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createBridgeHarness } from "./bridge-mapping-harness.mjs";

test("Bridge V7 Path B-Decoupled handlers index DMA, change pool, weekly epochs, reservations, and WOTS H=12 state", async () => {
  const h = await createBridgeHarness();
  const registryAddr = h.address(0xabc1);
  const wotsAddr = h.address(0xabc2);
  const canonicalId = h.bytes(0x1111, 20);
  const genesisSH = h.bytes(0x2222, 32);
  const slot0SH = h.bytes(0x3300, 32);
  const slot1SH = h.bytes(0x3301, 32);
  const slot23SH = h.bytes(0x3317, 32);

  const slotsMap = new Map();
  slotsMap.set(`${canonicalId.toHexString()}:0`, slot0SH);
  slotsMap.set(`${canonicalId.toHexString()}:1`, slot1SH);
  slotsMap.set(`${canonicalId.toHexString()}:23`, slot23SH);

  h.setRegistryState(registryAddr, {
    slasher: h.address(0x999),
    depositRevealGracePeriod: 21600,
    depositEpochCadence: 604800,
    wotsVerifier: wotsAddr,
    changePoolSlots: slotsMap,
    operators: [],
  });

  // 1. Registry update dynamically instantiates BOTH MultisigWalletRegistry AND KeccakMerkleWotsVerifier templates!
  h.handlers.handleMultisigWalletRegistryUpdated(h.event({ newRegistry: registryAddr }));
  assert.equal(h.createdTemplates.length, 1);
  assert.equal(h.createdWotsTemplates.length, 1);
  assert.equal(h.createdWotsTemplates[0].toHexString(), wotsAddr.toHexString());
  assert.equal(h.state().multisigDepositEpochCadence.toString(), "604800");

  // 2. Register Template v3 wallet + V7 operator with WOTS signerId.
  const signerId = h.bytes(0x5555, 32);
  h.registryHandlers.handleOperatorAddedV7(
    h.event(
      {
        operator: h.address(0x0101),
        wotsSignerId: signerId,
        erc1271Contract: h.address(0x0202),
        metadataURI: "https://op0.example",
      },
      { address: registryAddr },
    ),
  );
  assert.equal(h.operator(h.address(0x0101)).wotsSignerId.toHexString(), signerId.toHexString());

  h.registryHandlers.handleMultisigWalletRegistered(
    h.event(
      {
        canonicalId,
        scriptHash: genesisSH,
        templateVersion: 3,
        threshold: 7,
        operatorCount: 10,
        csvBlocks: h.integer(38880),
        emergencyThreshold: 6,
        emergencyCount: 9,
        operatorSetHash: h.bytes(0xaaaa, 32),
        emergencyKeySetHash: h.bytes(0xbbbb, 32),
      },
      { address: registryAddr },
    ),
  );
  assert.equal(h.multisigWallet(canonicalId).templateVersion, 3);
  assert.equal(h.multisigWallet(canonicalId).availableChangeSlots, 0);
  // [P2-3]: Template v3 initializes depositIntakeOpen = false until DMA emits DepositIntakeOpenUpdated(true).
  assert.equal(h.multisigWallet(canonicalId).depositIntakeOpen, false);
  const walletID = h.bytes(0x1111, 32);
  assert.equal(h.wallet(walletID).depositIntakeOpen, false);

  // 3. Activate 24-slot change pool batch -> tail=24, available=24.
  h.registryHandlers.handleChangePoolBatchActivated(
    h.event(
      {
        proposalHash: h.bytes(0x7001, 32),
        canonicalId,
        batchNonce: h.integer(1),
        startSlotIndex: h.integer(0),
        slotCount: h.integer(24),
        totalPoolTail: h.integer(24),
      },
      { address: registryAddr },
    ),
  );
  assert.equal(h.multisigWallet(canonicalId).changePoolTail, 24);
  assert.equal(h.multisigWallet(canonicalId).availableChangeSlots, 24);
  assert.equal(h.changePoolSlots().length, 24);

  // 4. Bridge Direct Main-UTXO Adoption (5-arg indexed scriptHash) + companion DepositIntakeOpenUpdated(true).
  h.handlers.handleMainUtxoDirectlyAdopted(
    h.event({
      walletPubKeyHash: canonicalId,
      movingFundsTxHash: h.bytes(0x8801, 32),
      outputIndex: h.integer(0),
      outputValue: h.integer(500_000_000),
      scriptHash: genesisSH,
    }),
  );
  h.registryHandlers.handleDepositIntakeOpenUpdated(
    h.event({ canonicalId, open: true }, { address: registryAddr }),
  );
  assert.equal(h.directAdoptions().length, 1);
  assert.equal(h.directAdoptions()[0].scriptHash.toHexString(), genesisSH.toHexString());
  assert.equal(h.multisigWallet(canonicalId).depositIntakeOpen, true);
  assert.equal(h.wallet(walletID).depositIntakeOpen, true);

  // 5. Reserve tail slot #23 for incoming MovingFunds (tail 24 -> 23) + consume head slot #0 on rotation (cursor 0 -> 1).
  h.registryHandlers.handleIncomingMovingFundsScriptReserved(
    h.event(
      {
        sourceWallet: h.bytes(0x9999, 20),
        targetWallet: canonicalId,
        scriptHash: slot23SH,
        consumedSlotIndex: h.integer(23),
      },
      { address: registryAddr },
    ),
  );
  assert.equal(h.multisigWallet(canonicalId).changePoolTail, 23);
  assert.equal(h.multisigWallet(canonicalId).availableChangeSlots, 23);
  assert.equal(h.incomingReservations().length, 1);

  // Round 2 regression: activating a new batch starting at reused slotIndex=23 with a NEW scriptHash
  // MUST NOT overwrite the RESERVED_INCOMING entity for slot23SH!
  const slot23NewSH = h.bytes(0x3399, 32);
  slotsMap.set(`${canonicalId.toHexString()}:23`, slot23NewSH);
  h.registryHandlers.handleChangePoolBatchActivated(
    h.event(
      {
        proposalHash: h.bytes(0x7099, 32),
        canonicalId,
        batchNonce: h.integer(2),
        startSlotIndex: h.integer(23),
        slotCount: h.integer(1),
        totalPoolTail: h.integer(24),
      },
      { address: registryAddr },
    ),
  );
  const reservedSlot23 = h
    .changePoolSlots()
    .find((s) => s.scriptHash && s.scriptHash.toHexString() === slot23SH.toHexString());
  const newSlot23 = h
    .changePoolSlots()
    .find((s) => s.scriptHash && s.scriptHash.toHexString() === slot23NewSH.toHexString());
  assert.ok(reservedSlot23, "reserved slot23SH entity MUST be preserved after pool.pop() + batch reuse");
  assert.equal(reservedSlot23.status, "RESERVED_INCOMING");
  assert.ok(newSlot23, "newly activated slot23NewSH entity MUST exist alongside reserved slot23SH");
  assert.equal(newSlot23.status, "AVAILABLE");
  assert.equal(h.multisigWallet(canonicalId).changePoolTail, 24);
  assert.equal(h.multisigWallet(canonicalId).availableChangeSlots, 24);

  h.registryHandlers.handleMainUtxoScriptRotated(
    h.event(
      {
        canonicalId,
        previousScriptHash: genesisSH,
        newScriptHash: slot0SH,
        consumedSlotIndex: h.integer(0),
        btcTxHash: h.bytes(0x8802, 32),
        outputIndex: h.integer(0),
      },
      { address: registryAddr },
    ),
  );
  const wAfterRot = h.multisigWallet(canonicalId);
  assert.equal(wAfterRot.currentScriptHash.toHexString(), slot0SH.toHexString());
  assert.equal(wAfterRot.previousScriptHash.toHexString(), genesisSH.toHexString());
  assert.equal(wAfterRot.changePoolCursor, 1);
  assert.equal(wAfterRot.availableChangeSlots, 23);
  assert.equal(h.mainUtxoRotations().length, 1);

  // 6. Weekly Deposit Epochs: activate batch [0, 1] then rotate active epoch 0 -> 1.
  h.registryHandlers.handleDepositEpochBatchActivated(
    h.event(
      {
        proposalHash: h.bytes(0x7002, 32),
        canonicalId,
        batchNonce: h.integer(1),
        startEpochIndex: h.integer(0),
        epochCount: h.integer(2),
        activeEpochIndex: h.integer(0),
      },
      { address: registryAddr },
    ),
  );
  assert.equal(h.depositEpochs().length, 2);
  assert.equal(h.multisigWallet(canonicalId).activeDepositEpochIndex, 0);

  h.registryHandlers.handleDepositEpochRotated(
    h.event(
      {
        canonicalId,
        epochIndex: h.integer(1),
        branchHash: h.bytes(0xd001, 32),
        activatedAt: h.integer(1_790_604_800),
      },
      { address: registryAddr },
    ),
  );
  assert.equal(h.multisigWallet(canonicalId).activeDepositEpochIndex, 1);

  // 7. KeccakMerkleWotsVerifier H=12 (4096 leaves): register -> consume leaf 0 -> rotate root to epoch 1!
  h.wotsHandlers.handleSignerRegistered(
    h.event({
      signerId,
      initialRoot: h.bytes(0xee00, 32),
      rootEpoch: h.integer(0),
      treeHeight: 12,
    }),
  );
  assert.equal(h.wotsSigner(signerId).totalLeaves, 4096);
  assert.equal(h.wotsSigner(signerId).remainingLeaves, 4096);

  h.wotsHandlers.handleSignatureConsumed(
    h.event({
      signerId,
      consumer: registryAddr,
      rootEpoch: h.integer(0),
      leafIndex: h.integer(0),
      messageDigest: h.bytes(0xff01, 32),
    }),
  );
  assert.equal(h.wotsSigner(signerId).consumedLeaves, 1);
  assert.equal(h.wotsSigner(signerId).remainingLeaves, 4095);
  assert.equal(h.wotsConsumptions().length, 1);

  h.wotsHandlers.handleMerkleRootRotated(
    h.event({
      signerId,
      oldRootEpoch: h.integer(0),
      newRootEpoch: h.integer(1),
      leafIndex: h.integer(4092),
      newRoot: h.bytes(0xee01, 32),
      newTreeHeight: 12,
    }),
  );
  assert.equal(h.wotsSigner(signerId).rootEpoch, 1);
  assert.equal(h.wotsSigner(signerId).remainingLeaves, 4096);
  assert.equal(h.wotsRotations().length, 1);
});

test("Gate 3.1 [P0-2]: MultisigWalletRegistry ABI exposes V7 6-tuple operators + #334 getters and backfill populates wotsSignerId & erc1271Contract", async () => {
  const abi = JSON.parse(
    readFileSync(new URL("../abis/MultisigWalletRegistry.json", import.meta.url), "utf8"),
  );

  // 1. V7 6-tuple operators(address) ABI check
  const operatorsEntries = abi.filter((e) => e.type === "function" && e.name === "operators");
  assert.equal(operatorsEntries.length, 1);
  assert.deepEqual(
    operatorsEntries[0].outputs.map((o) => `${o.type}:${o.name}`),
    [
      "bool:active",
      "uint32:addedAt",
      "uint32:removedAt",
      "bytes32:wotsSignerId",
      "address:erc1271Contract",
      "string:metadataURI",
    ],
  );

  // 2. Restored #334 getters + isChangeScriptQueued ABI check
  const fnByName = (name) => abi.find((e) => e.type === "function" && e.name === name);
  assert.deepEqual(
    fnByName("previousScriptHash")?.inputs.map((i) => i.type),
    ["bytes20"],
  );
  assert.deepEqual(
    fnByName("previousScriptHash")?.outputs.map((o) => o.type),
    ["bytes32"],
  );
  assert.deepEqual(
    fnByName("lastRotationAt")?.inputs.map((i) => i.type),
    ["bytes20"],
  );
  assert.deepEqual(
    fnByName("lastRotationAt")?.outputs.map((o) => o.type),
    ["uint32"],
  );
  assert.deepEqual(
    fnByName("operatorList")?.inputs.map((i) => i.type),
    ["uint256"],
  );
  assert.deepEqual(
    fnByName("operatorList")?.outputs.map((o) => o.type),
    ["address"],
  );
  assert.deepEqual(
    fnByName("epochRotationEnabled")?.outputs.map((o) => o.type),
    ["bool"],
  );
  assert.deepEqual(
    fnByName("isChangeScriptQueued")?.outputs.map((o) => o.type),
    ["bool"],
  );

  // 3. Backfill decodes V7 6-tuple and stores wotsSignerId + erc1271Contract on MultisigOperator
  const h = await createBridgeHarness();
  const registryAddr = h.address(0xdef1);
  const op1 = h.address(0x1001);
  const op1WotsId = h.bytes(0xa1a1, 32);
  const op1Erc1271 = h.address(0x2001);
  const op2 = h.address(0x1002);
  const op2WotsId = h.bytes(0xb2b2, 32);

  h.setRegistryState(registryAddr, {
    slasher: h.address(0x9999),
    epochRotationEnabled: false,
    depositRevealGracePeriod: 21600,
    depositEpochCadence: 604800,
    wotsVerifier: h.address(0xdef2),
    operators: [
      {
        address: op1,
        active: true,
        addedAt: 1_790_000_100,
        removedAt: 0,
        wotsSignerId: op1WotsId,
        erc1271Contract: op1Erc1271,
        metadataURI: "https://op1.v7.example",
      },
      {
        address: op2,
        active: false,
        addedAt: 1_790_000_050,
        removedAt: 1_790_000_200,
        wotsSignerId: op2WotsId,
        erc1271Contract: h.Address.zero(),
        metadataURI: "https://op2.v7.example",
      },
    ],
  });

  h.handlers.handleMultisigWalletRegistryUpdated(h.event({ newRegistry: registryAddr }));

  const loaded1 = h.operator(op1);
  assert.equal(loaded1.active, true);
  assert.equal(loaded1.wotsSignerId.toHexString(), op1WotsId.toHexString());
  assert.equal(loaded1.erc1271Contract.toHexString(), op1Erc1271.toHexString());
  assert.equal(loaded1.metadataURI, "https://op1.v7.example");

  const loaded2 = h.operator(op2);
  assert.equal(loaded2.active, false);
  assert.equal(loaded2.wotsSignerId.toHexString(), op2WotsId.toHexString());
  assert.equal(loaded2.erc1271Contract.toHexString(), h.Address.zero().toHexString());
  assert.equal(loaded2.metadataURI, "https://op2.v7.example");
  assert.equal(h.policyState().epochRotationEnabled, false);
});

test("Gate 3.1 [P2-3]: Template v3 starts with depositIntakeOpen=false, and tail reservation handlers match manifest & set RESERVED_INCOMING/RESERVED_EMERGENCY", async () => {
  const manifest = readFileSync(new URL("../subgraph.yaml", import.meta.url), "utf8");
  assert.match(
    manifest,
    /event:\s*IncomingMovingFundsScriptReserved\(indexed bytes20,indexed bytes20,indexed bytes32,uint32\)\s*\n\s*handler:\s*handleIncomingMovingFundsScriptReserved/,
  );
  assert.match(
    manifest,
    /event:\s*EmergencyRecoveryScriptReserved\(indexed bytes20,indexed bytes20,indexed bytes32,uint32\)\s*\n\s*handler:\s*handleEmergencyRecoveryScriptReserved/,
  );

  const h = await createBridgeHarness();
  const registryAddr = h.address(0xfeed);
  const v3CanonicalId = h.bytes(0x3333, 20);
  const v3WalletId = h.bytes(0x3333, 32);
  const v2CanonicalId = h.bytes(0x2222, 20);
  const v2WalletId = h.bytes(0x2222, 32);
  const slot4SH = h.bytes(0x4404, 32);
  const slot5SH = h.bytes(0x4405, 32);

  const slotsMap = new Map();
  slotsMap.set(`${v3CanonicalId.toHexString()}:4`, slot4SH);
  slotsMap.set(`${v3CanonicalId.toHexString()}:5`, slot5SH);

  h.setRegistryState(registryAddr, {
    wotsVerifier: h.address(0xfeef),
    changePoolSlots: slotsMap,
    operators: [],
  });
  h.handlers.handleMultisigWalletRegistryUpdated(h.event({ newRegistry: registryAddr }));

  // Template v3 initializes depositIntakeOpen = false; Template v2 initializes true.
  h.registryHandlers.handleMultisigWalletRegistered(
    h.event(
      {
        canonicalId: v3CanonicalId,
        scriptHash: h.bytes(0xaaaa, 32),
        templateVersion: 3,
        threshold: 7,
        operatorCount: 10,
        csvBlocks: h.integer(38880),
        emergencyThreshold: 6,
        emergencyCount: 9,
        operatorSetHash: h.bytes(0x1111, 32),
        emergencyKeySetHash: h.bytes(0x2222, 32),
      },
      { address: registryAddr },
    ),
  );
  assert.equal(h.multisigWallet(v3CanonicalId).depositIntakeOpen, false);
  assert.equal(h.wallet(v3WalletId).depositIntakeOpen, false);

  h.registryHandlers.handleMultisigWalletRegistered(
    h.event(
      {
        canonicalId: v2CanonicalId,
        scriptHash: h.bytes(0xbbbb, 32),
        templateVersion: 2,
        threshold: 7,
        operatorCount: 10,
        csvBlocks: h.integer(38880),
        emergencyThreshold: 3,
        emergencyCount: 5,
        operatorSetHash: h.bytes(0x1112, 32),
        emergencyKeySetHash: h.bytes(0x2223, 32),
      },
      { address: registryAddr },
    ),
  );
  assert.equal(h.multisigWallet(v2CanonicalId).depositIntakeOpen, true);
  assert.equal(h.wallet(v2WalletId).depositIntakeOpen, true);

  // Activate 6 change pool slots [0..5] -> tail=6, available=6
  h.registryHandlers.handleChangePoolBatchActivated(
    h.event(
      {
        proposalHash: h.bytes(0x6001, 32),
        canonicalId: v3CanonicalId,
        batchNonce: h.integer(1),
        startSlotIndex: h.integer(0),
        slotCount: h.integer(6),
        totalPoolTail: h.integer(6),
      },
      { address: registryAddr },
    ),
  );
  assert.equal(h.multisigWallet(v3CanonicalId).changePoolTail, 6);
  assert.equal(h.multisigWallet(v3CanonicalId).availableChangeSlots, 6);

  // Pop tail slot #5 for IncomingMovingFunds -> tail=5, available=5, status=RESERVED_INCOMING
  const srcIncoming = h.bytes(0x7777, 20);
  h.registryHandlers.handleIncomingMovingFundsScriptReserved(
    h.event(
      {
        sourceWallet: srcIncoming,
        targetWallet: v3CanonicalId,
        scriptHash: slot5SH,
        consumedSlotIndex: h.integer(5),
      },
      { address: registryAddr },
    ),
  );
  assert.equal(h.multisigWallet(v3CanonicalId).changePoolTail, 5);
  assert.equal(h.multisigWallet(v3CanonicalId).availableChangeSlots, 5);
  assert.equal(h.wallet(v3WalletId).changePoolTail, 5);
  assert.equal(h.wallet(v3WalletId).availableChangeSlots, 5);
  const slot5 = h
    .changePoolSlots()
    .find((s) => s.scriptHash && s.scriptHash.toHexString() === slot5SH.toHexString());
  assert.equal(slot5.status, "RESERVED_INCOMING");
  assert.equal(slot5.reservedForSourceWallet.toHexString(), srcIncoming.toHexString());

  // Pop tail slot #4 for EmergencyRecovery -> tail=4, available=4, status=RESERVED_EMERGENCY
  const srcEmergency = h.bytes(0x8888, 20);
  h.registryHandlers.handleEmergencyRecoveryScriptReserved(
    h.event(
      {
        sourceWallet: srcEmergency,
        destinationWallet: v3CanonicalId,
        scriptHash: slot4SH,
        consumedSlotIndex: h.integer(4),
      },
      { address: registryAddr },
    ),
  );
  assert.equal(h.multisigWallet(v3CanonicalId).changePoolTail, 4);
  assert.equal(h.multisigWallet(v3CanonicalId).availableChangeSlots, 4);
  assert.equal(h.wallet(v3WalletId).changePoolTail, 4);
  assert.equal(h.wallet(v3WalletId).availableChangeSlots, 4);
  const slot4 = h
    .changePoolSlots()
    .find((s) => s.scriptHash && s.scriptHash.toHexString() === slot4SH.toHexString());
  assert.equal(slot4.status, "RESERVED_EMERGENCY");
  assert.equal(slot4.reservedForSourceWallet.toHexString(), srcEmergency.toHexString());
});
