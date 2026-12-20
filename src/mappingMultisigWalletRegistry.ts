import { BigInt, Bytes, ethereum, log } from "@graphprotocol/graph-ts"
import {
  ChangePoolBatchActivated,
  ChangePoolBatchStaged,
  DepositEpochBatchActivated,
  DepositEpochBatchStaged,
  DepositEpochCadenceUpdated,
  DepositEpochRotated,
  DepositIntakeOpenUpdated,
  DepositRevealGracePeriodUpdated,
  DeprecatedDepositorUpdated,
  EmergencyKeySetApproved,
  EmergencyKeySetRevoked,
  EmergencyRecoveryScriptReserved,
  EpochRotationEnabledUpdated,
  ExtraDataDepositorAllowlistUpdated,
  IncomingMovingFundsScriptReserved,
  MainUtxoDirectlyAdoptedRecorded,
  MainUtxoScriptRotated,
  MultisigWalletClosedNotified,
  MultisigWalletEpochRotated,
  MultisigWalletRegistered,
  MultisigWalletRegistry,
  MultisigWalletTerminatedNotified,
  MultisigWalletTimeoutReported,
  OperatorAdded,
  OperatorAdded1,
  OperatorRemoved,
  OperatorWotsSignerUpdated,
  SlasherUpdated,
} from "../generated/templates/MultisigWalletRegistry/MultisigWalletRegistry"
import {
  BridgeState,
  ChangePoolSlot,
  DepositEpoch,
  EmergencyKeySet,
  IncomingMovingFundsReservation,
  MainUtxoRotationEvent,
  MultisigDepositorPolicy,
  MultisigOperator,
  MultisigPolicyState,
  MultisigWallet,
  MultisigWalletEpochRotation,
  MultisigWalletTimeout,
  Wallet,
} from "../generated/schema"
import * as Utils from "./utils/utils"

const BRIDGE_STATE_ID = "singleton"
const MULTISIG_POLICY_STATE_ID = "singleton"
const DEFAULT_DEPOSIT_REVEAL_GRACE_PERIOD_SECONDS = 21600
const SCHEME_ECDSA = "ECDSA"
const SCHEME_MULTISIG = "MULTISIG"
const ZERO_BYTES32_HEX =
  "0x0000000000000000000000000000000000000000000000000000000000000000"

function deriveWalletIDFromCanonicalId(canonicalId: Bytes): Bytes {
  let canonicalBytes = Utils.bytesToUint8Array(canonicalId)
  let walletIDBytes = new Uint8Array(32)
  let offset = 32 - canonicalBytes.length

  for (let i = 0; i < canonicalBytes.length; i++) {
    walletIDBytes[offset + i] = canonicalBytes[i]
  }

  return Bytes.fromUint8Array(walletIDBytes)
}

function isActiveRegistry(event: ethereum.Event): boolean {
  let state = BridgeState.load(BRIDGE_STATE_ID)
  if (state == null) {
    return true
  }
  let activeRegistry = state.multisigWalletRegistry
  if (activeRegistry === null) {
    return true
  }
  if (!activeRegistry.equals(event.address)) {
    log.info(
      "MultisigWalletRegistry: ignoring event from superseded registry {} (active={})",
      [event.address.toHexString(), activeRegistry.toHexString()]
    )
    return false
  }
  return true
}

function getOrCreateBridgeState(): BridgeState {
  let state = BridgeState.load(BRIDGE_STATE_ID)
  if (state == null) {
    state = new BridgeState(BRIDGE_STATE_ID)
    state.currentScheme = SCHEME_ECDSA
    state.legacyWalletCreationDisabled = false
    state.legacyMovingFundsTargetsDisabled = false
    state.multisigMovingFundsTargetsEnabled = false
    state.multisigEpochRotationEnabled = false
  }
  return state as BridgeState
}

function getOrCreateMultisigPolicyState(
  event: ethereum.Event
): MultisigPolicyState {
  let policyState = MultisigPolicyState.load(MULTISIG_POLICY_STATE_ID)
  if (policyState == null) {
    policyState = new MultisigPolicyState(MULTISIG_POLICY_STATE_ID)
    policyState.epochRotationEnabled = false
    policyState.depositRevealGracePeriod = BigInt.fromI32(
      DEFAULT_DEPOSIT_REVEAL_GRACE_PERIOD_SECONDS
    )
  }
  policyState.registry = event.address as Bytes
  policyState.updatedAt = event.block.timestamp
  policyState.updatedAtBlock = event.block.number
  policyState.transactionHash = event.transaction.hash
  return policyState as MultisigPolicyState
}

function getOrCreateDepositorPolicy(
  depositor: Bytes,
  timestamp: BigInt,
  blockNumber: BigInt,
  txHash: Bytes
): MultisigDepositorPolicy {
  let policy = MultisigDepositorPolicy.load(depositor)
  if (policy == null) {
    policy = new MultisigDepositorPolicy(depositor)
    policy.extraDataAllowed = false
    policy.deprecated = false
  }
  policy.updatedAt = timestamp
  policy.updatedAtBlock = blockNumber
  policy.transactionHash = txHash
  return policy as MultisigDepositorPolicy
}

export function handleOperatorAdded(event: OperatorAdded1): void {
  if (!isActiveRegistry(event)) {
    return
  }

  let operatorId = event.params.operator as Bytes
  let operator = MultisigOperator.load(operatorId)
  if (operator == null) {
    operator = new MultisigOperator(operatorId)
    operator.addedAt = event.block.timestamp
    operator.addedAtBlock = event.block.number
  }

  operator.active = true
  operator.metadataURI = event.params.metadataURI
  operator.removedAt = null
  operator.removedAtBlock = null
  operator.updatedAt = event.block.timestamp
  operator.transactionHash = event.transaction.hash
  operator.save()

  log.info("MultisigWalletRegistry OperatorAdded operator={} metadataURI={}", [
    operatorId.toHexString(),
    event.params.metadataURI,
  ])
}

export function handleOperatorRemoved(event: OperatorRemoved): void {
  if (!isActiveRegistry(event)) {
    return
  }

  let operatorId = event.params.operator as Bytes
  let operator = MultisigOperator.load(operatorId)
  if (operator == null) {
    operator = new MultisigOperator(operatorId)
    operator.metadataURI = ""
    operator.addedAt = event.block.timestamp
    operator.addedAtBlock = event.block.number
  }

  operator.active = false
  operator.removedAt = event.block.timestamp
  operator.removedAtBlock = event.block.number
  operator.updatedAt = event.block.timestamp
  operator.transactionHash = event.transaction.hash
  operator.save()

  log.info("MultisigWalletRegistry OperatorRemoved operator={}", [
    operatorId.toHexString(),
  ])
}

export function handleEmergencyKeySetApproved(
  event: EmergencyKeySetApproved
): void {
  if (!isActiveRegistry(event)) {
    return
  }

  let keySetHash = event.params.emergencyKeySetHash
  let keySet = EmergencyKeySet.load(keySetHash)
  if (keySet == null) {
    keySet = new EmergencyKeySet(keySetHash)
  }

  keySet.approved = true
  keySet.threshold = event.params.threshold
  keySet.count = event.params.count
  keySet.approvedAt = event.block.timestamp
  keySet.approvedAtBlock = event.block.number
  keySet.revokedAt = null
  keySet.revokedAtBlock = null
  keySet.updatedAt = event.block.timestamp
  keySet.transactionHash = event.transaction.hash
  keySet.save()

  log.info(
    "MultisigWalletRegistry EmergencyKeySetApproved hash={} threshold={} count={}",
    [
      keySetHash.toHexString(),
      BigInt.fromI32(event.params.threshold).toString(),
      BigInt.fromI32(event.params.count).toString(),
    ]
  )
}

export function handleEmergencyKeySetRevoked(
  event: EmergencyKeySetRevoked
): void {
  if (!isActiveRegistry(event)) {
    return
  }

  let keySetHash = event.params.emergencyKeySetHash
  let keySet = EmergencyKeySet.load(keySetHash)
  if (keySet == null) {
    keySet = new EmergencyKeySet(keySetHash)
    keySet.threshold = 0
    keySet.count = 0
    keySet.approvedAt = event.block.timestamp
    keySet.approvedAtBlock = event.block.number

    let registryContract = MultisigWalletRegistry.bind(event.address)
    let keySetCall = registryContract.try_getApprovedEmergencyKeySet(keySetHash)
    if (keySetCall.reverted) {
      log.warning(
        "handleEmergencyKeySetRevoked: getApprovedEmergencyKeySet reverted for {} at block {}",
        [keySetHash.toHexString(), event.block.number.toString()]
      )
    } else {
      keySet.threshold = keySetCall.value.getThreshold()
      keySet.count = keySetCall.value.getCount()
    }
  }

  keySet.approved = false
  keySet.revokedAt = event.block.timestamp
  keySet.revokedAtBlock = event.block.number
  keySet.updatedAt = event.block.timestamp
  keySet.transactionHash = event.transaction.hash
  keySet.save()

  log.info("MultisigWalletRegistry EmergencyKeySetRevoked hash={}", [
    keySetHash.toHexString(),
  ])
}

export function handleMultisigWalletRegistered(
  event: MultisigWalletRegistered
): void {
  if (!isActiveRegistry(event)) {
    return
  }

  let canonicalId = event.params.canonicalId
  if (MultisigWallet.load(canonicalId) != null) {
    return
  }

  let scriptHash = event.params.scriptHash
  let templateVersion = event.params.templateVersion
  let threshold = event.params.threshold
  let operatorCount = event.params.operatorCount
  let csvBlocks = event.params.csvBlocks.toI32()
  let emergencyThreshold = event.params.emergencyThreshold
  let emergencyCount = event.params.emergencyCount
  let operatorSetHash = event.params.operatorSetHash
  let emergencyKeySetHash = event.params.emergencyKeySetHash

  // Backfill an emergency keyset approved before the registry template started.
  let zeroBytes32 = Bytes.fromHexString(ZERO_BYTES32_HEX) as Bytes
  if (
    !emergencyKeySetHash.equals(zeroBytes32) &&
    EmergencyKeySet.load(emergencyKeySetHash) == null
  ) {
    let keySet = new EmergencyKeySet(emergencyKeySetHash)
    keySet.approved = true
    keySet.threshold = emergencyThreshold
    keySet.count = emergencyCount
    let registryContract = MultisigWalletRegistry.bind(event.address)
    let keySetCall = registryContract.try_getApprovedEmergencyKeySet(
      emergencyKeySetHash
    )
    if (!keySetCall.reverted) {
      keySet.approved = keySetCall.value.getApproved()
      keySet.threshold = keySetCall.value.getThreshold()
      keySet.count = keySetCall.value.getCount()
    }
    keySet.approvedAt = event.block.timestamp
    keySet.approvedAtBlock = event.block.number
    keySet.revokedAt = null
    keySet.revokedAtBlock = null
    keySet.updatedAt = event.block.timestamp
    keySet.transactionHash = event.transaction.hash
    keySet.save()
  }

  let depositIntakeOpen = templateVersion != 3

  let msWallet = new MultisigWallet(canonicalId)
  msWallet.canonicalId = canonicalId
  msWallet.isMultisig = true
  msWallet.templateVersion = templateVersion
  msWallet.threshold = threshold
  msWallet.operatorCount = operatorCount
  msWallet.csvBlocks = csvBlocks
  msWallet.emergencyThreshold = emergencyThreshold
  msWallet.emergencyCount = emergencyCount
  msWallet.currentScriptHash = scriptHash
  msWallet.genesisScriptHash = scriptHash
  msWallet.previousScriptHash = null
  msWallet.operatorSetHash = operatorSetHash
  msWallet.emergencyKeySetHash = emergencyKeySetHash
  msWallet.epochCount = 0
  msWallet.lastRotatedAt = null
  msWallet.changePoolCursor = 0
  msWallet.changePoolTail = 0
  msWallet.availableChangeSlots = 0
  msWallet.activeDepositEpochIndex = 0
  msWallet.depositIntakeOpen = depositIntakeOpen
  msWallet.closed = false
  msWallet.terminated = false
  msWallet.timeoutCount = 0
  msWallet.registeredAt = event.block.timestamp
  msWallet.registeredAtBlock = event.block.number
  msWallet.transactionHash = event.transaction.hash
  msWallet.save()

  let walletID = deriveWalletIDFromCanonicalId(canonicalId)
  let wallet = Wallet.load(walletID)
  if (wallet == null) {
    wallet = new Wallet(walletID)
  }
  wallet.walletID = walletID
  wallet.ecdsaWalletID = scriptHash
  wallet.walletPubKeyHash = canonicalId
  wallet.registeredAt = event.block.timestamp
  wallet.registeredAtBlock = event.block.number
  wallet.transactionHash = event.transaction.hash
  wallet.scheme = SCHEME_MULTISIG
  wallet.isMultisig = true
  wallet.templateVersion = templateVersion
  wallet.threshold = threshold
  wallet.operatorCount = operatorCount
  wallet.csvBlocks = csvBlocks
  wallet.emergencyThreshold = emergencyThreshold
  wallet.emergencyCount = emergencyCount
  wallet.currentScriptHash = scriptHash
  wallet.genesisScriptHash = scriptHash
  wallet.previousScriptHash = null
  wallet.operatorSetHash = operatorSetHash
  wallet.emergencyKeySetHash = emergencyKeySetHash
  wallet.changePoolCursor = 0
  wallet.changePoolTail = 0
  wallet.availableChangeSlots = 0
  wallet.activeDepositEpochIndex = 0
  wallet.depositIntakeOpen = depositIntakeOpen
  wallet.save()

  log.info(
    "MultisigWalletRegistry MultisigWalletRegistered canonicalId={} scriptHash={} template={} policy={}-of-{}",
    [
      canonicalId.toHexString(),
      scriptHash.toHexString(),
      BigInt.fromI32(templateVersion).toString(),
      BigInt.fromI32(threshold).toString(),
      BigInt.fromI32(operatorCount).toString(),
    ]
  )
}

export function handleMultisigWalletEpochRotated(
  event: MultisigWalletEpochRotated
): void {
  if (!isActiveRegistry(event)) {
    return
  }

  let rotationId = event.transaction.hash.concatI32(event.logIndex.toI32())
  if (MultisigWalletEpochRotation.load(rotationId) != null) {
    return
  }

  let canonicalId = event.params.canonicalId
  let previousScriptHash = event.params.previousScriptHash
  let newScriptHash = event.params.newScriptHash
  let rotatedAt = event.params.rotatedAt

  let msWallet = MultisigWallet.load(canonicalId)
  if (msWallet != null) {
    msWallet.previousScriptHash = previousScriptHash
    msWallet.currentScriptHash = newScriptHash
    msWallet.epochCount = msWallet.epochCount + 1
    msWallet.lastRotatedAt = rotatedAt
    msWallet.save()
  }

  let walletID = deriveWalletIDFromCanonicalId(canonicalId)
  let wallet = Wallet.load(walletID)
  if (wallet != null) {
    wallet.currentScriptHash = newScriptHash
    wallet.save()
  }

  let rotation = new MultisigWalletEpochRotation(rotationId)
  rotation.wallet = canonicalId
  rotation.canonicalId = canonicalId
  rotation.previousScriptHash = previousScriptHash
  rotation.newScriptHash = newScriptHash
  rotation.rotatedAt = rotatedAt
  rotation.blockNumber = event.block.number
  rotation.transactionHash = event.transaction.hash
  rotation.save()
}

export function handleEpochRotationEnabledUpdated(
  event: EpochRotationEnabledUpdated
): void {
  if (!isActiveRegistry(event)) {
    return
  }

  let enabled = event.params.enabled

  let state = getOrCreateBridgeState()
  state.multisigEpochRotationEnabled = enabled
  state.save()

  let policyState = getOrCreateMultisigPolicyState(event)
  policyState.epochRotationEnabled = enabled
  policyState.save()

  log.info("MultisigWalletRegistry EpochRotationEnabledUpdated enabled={}", [
    enabled ? "true" : "false",
  ])
}

export function handleDepositRevealGracePeriodUpdated(
  event: DepositRevealGracePeriodUpdated
): void {
  if (!isActiveRegistry(event)) {
    return
  }

  let gracePeriod = event.params.gracePeriod

  let state = getOrCreateBridgeState()
  state.multisigDepositRevealGracePeriod = gracePeriod
  state.save()

  let policyState = getOrCreateMultisigPolicyState(event)
  policyState.depositRevealGracePeriod = gracePeriod
  policyState.save()

  log.info(
    "MultisigWalletRegistry DepositRevealGracePeriodUpdated gracePeriod={}",
    [gracePeriod.toString()]
  )
}

export function handleExtraDataDepositorAllowlistUpdated(
  event: ExtraDataDepositorAllowlistUpdated
): void {
  if (!isActiveRegistry(event)) {
    return
  }

  let policy = getOrCreateDepositorPolicy(
    event.params.depositor as Bytes,
    event.block.timestamp,
    event.block.number,
    event.transaction.hash
  )
  policy.extraDataAllowed = event.params.allowed
  policy.save()
}

export function handleDeprecatedDepositorUpdated(
  event: DeprecatedDepositorUpdated
): void {
  if (!isActiveRegistry(event)) {
    return
  }

  let policy = getOrCreateDepositorPolicy(
    event.params.depositor as Bytes,
    event.block.timestamp,
    event.block.number,
    event.transaction.hash
  )
  policy.deprecated = event.params.deprecated
  policy.save()
}

export function handleSlasherUpdated(event: SlasherUpdated): void {
  if (!isActiveRegistry(event)) {
    return
  }

  let newSlasher = event.params.newSlasher as Bytes

  let state = getOrCreateBridgeState()
  state.multisigSlasher = newSlasher
  state.save()

  let policyState = getOrCreateMultisigPolicyState(event)
  policyState.slasher = newSlasher
  policyState.save()
}

export function handleMultisigWalletTimeoutReported(
  event: MultisigWalletTimeoutReported
): void {
  if (!isActiveRegistry(event)) {
    return
  }

  let timeoutId = event.transaction.hash.concatI32(event.logIndex.toI32())
  if (MultisigWalletTimeout.load(timeoutId) != null) {
    return
  }

  let canonicalId = event.params.canonicalId
  let msWallet = MultisigWallet.load(canonicalId)
  if (msWallet != null) {
    msWallet.timeoutCount = msWallet.timeoutCount + 1
    msWallet.save()
  }

  let timeout = new MultisigWalletTimeout(timeoutId)
  if (msWallet != null) {
    timeout.wallet = canonicalId
  }
  timeout.canonicalId = canonicalId
  timeout.reason = event.params.reason
  timeout.slashAmount = event.params.slashAmount
  timeout.reportedAt = event.block.timestamp
  timeout.blockNumber = event.block.number
  timeout.transactionHash = event.transaction.hash
  timeout.save()
}

export function handleMultisigWalletClosedNotified(
  event: MultisigWalletClosedNotified
): void {
  if (!isActiveRegistry(event)) {
    return
  }

  let msWallet = MultisigWallet.load(event.params.canonicalId)
  if (msWallet != null) {
    msWallet.closed = true
    msWallet.save()
  }
}

export function handleMultisigWalletTerminatedNotified(
  event: MultisigWalletTerminatedNotified
): void {
  if (!isActiveRegistry(event)) {
    return
  }

  let msWallet = MultisigWallet.load(event.params.canonicalId)
  if (msWallet != null) {
    msWallet.terminated = true
    msWallet.save()
  }
}

export function handleOperatorAddedV7(event: OperatorAdded): void {
  if (!isActiveRegistry(event)) {
    return
  }

  let operatorId = event.params.operator as Bytes
  let operator = MultisigOperator.load(operatorId)
  if (operator == null) {
    operator = new MultisigOperator(operatorId)
    operator.addedAt = event.block.timestamp
    operator.addedAtBlock = event.block.number
  }

  operator.active = true
  operator.wotsSignerId = event.params.wotsSignerId
  operator.erc1271Contract = event.params.erc1271Contract as Bytes
  operator.metadataURI = event.params.metadataURI
  operator.removedAt = null
  operator.removedAtBlock = null
  operator.updatedAt = event.block.timestamp
  operator.transactionHash = event.transaction.hash
  operator.save()
}

export function handleOperatorWotsSignerUpdated(
  event: OperatorWotsSignerUpdated
): void {
  if (!isActiveRegistry(event)) {
    return
  }

  let operatorId = event.params.operator as Bytes
  let operator = MultisigOperator.load(operatorId)
  if (operator != null) {
    operator.wotsSignerId = event.params.newWotsSignerId
    operator.updatedAt = event.block.timestamp
    operator.transactionHash = event.transaction.hash
    operator.save()
  }
}

export function handleDepositEpochCadenceUpdated(
  event: DepositEpochCadenceUpdated
): void {
  if (!isActiveRegistry(event)) {
    return
  }

  let state = getOrCreateBridgeState()
  state.multisigDepositEpochCadence = event.params.cadence
  state.save()

  let policyState = getOrCreateMultisigPolicyState(event)
  policyState.depositEpochCadence = event.params.cadence
  policyState.save()
}

export function handleDepositIntakeOpenUpdated(
  event: DepositIntakeOpenUpdated
): void {
  if (!isActiveRegistry(event)) {
    return
  }

  let canonicalId = event.params.canonicalId
  let msWallet = MultisigWallet.load(canonicalId)
  if (msWallet != null) {
    msWallet.depositIntakeOpen = event.params.open
    msWallet.save()
  }

  let walletID = deriveWalletIDFromCanonicalId(canonicalId)
  let wallet = Wallet.load(walletID)
  if (wallet != null) {
    wallet.depositIntakeOpen = event.params.open
    wallet.save()
  }
}

export function handleChangePoolBatchStaged(
  event: ChangePoolBatchStaged
): void {
  if (!isActiveRegistry(event)) {
    return
  }
  log.info(
    "MultisigWalletRegistry ChangePoolBatchStaged canonicalId={} batchNonce={} slotCount={}",
    [
      event.params.canonicalId.toHexString(),
      event.params.batchNonce.toString(),
      event.params.slotCount.toString(),
    ]
  )
}

export function handleChangePoolBatchActivated(
  event: ChangePoolBatchActivated
): void {
  if (!isActiveRegistry(event)) {
    return
  }

  let canonicalId = event.params.canonicalId
  let startIndex = event.params.startSlotIndex.toI32()
  let slotCount = event.params.slotCount.toI32()
  let totalPoolTail = event.params.totalPoolTail.toI32()

  let msWallet = MultisigWallet.load(canonicalId)
  if (msWallet != null) {
    msWallet.changePoolTail = totalPoolTail
    let avail = totalPoolTail - msWallet.changePoolCursor
    msWallet.availableChangeSlots = avail > 0 ? avail : 0
    msWallet.save()
  }

  let walletID = deriveWalletIDFromCanonicalId(canonicalId)
  let wallet = Wallet.load(walletID)
  if (wallet != null) {
    wallet.changePoolTail = totalPoolTail
    let cursor = msWallet != null ? msWallet.changePoolCursor : 0
    let avail = totalPoolTail - cursor
    wallet.availableChangeSlots = avail > 0 ? avail : 0
    wallet.save()
  }

  let registryContract = MultisigWalletRegistry.bind(event.address)
  let maxSlots = slotCount > 32 ? 32 : slotCount
  for (let i: i32 = 0; i < maxSlots; i++) {
    let slotIndex = startIndex + i
    let shCall = registryContract.try_getChangePoolSlot(
      canonicalId,
      BigInt.fromI32(slotIndex)
    )
    // Key ChangePoolSlot by globally unique canonicalId || scriptHash so tail
    // pop() + subsequent batch replenishment at the reused slotIndex never
    // overwrites an already-reserved ChangePoolSlot entity!
    let slotId = !shCall.reverted
      ? canonicalId.concat(shCall.value)
      : canonicalId.concatI32(slotIndex)
    let slot = ChangePoolSlot.load(slotId)
    if (slot == null) {
      slot = new ChangePoolSlot(slotId)
      slot.wallet = canonicalId
      slot.canonicalId = canonicalId
    }
    slot.slotIndex = slotIndex
    slot.batchNonce = event.params.batchNonce
    slot.status = "AVAILABLE"
    slot.activatedAt = event.block.timestamp
    slot.transactionHash = event.transaction.hash
    if (!shCall.reverted) {
      slot.scriptHash = shCall.value
    }
    slot.save()
  }
}

export function handleDepositEpochBatchStaged(
  event: DepositEpochBatchStaged
): void {
  if (!isActiveRegistry(event)) {
    return
  }
  log.info(
    "MultisigWalletRegistry DepositEpochBatchStaged canonicalId={} batchNonce={} epochCount={}",
    [
      event.params.canonicalId.toHexString(),
      event.params.batchNonce.toString(),
      event.params.epochCount.toString(),
    ]
  )
}

export function handleDepositEpochBatchActivated(
  event: DepositEpochBatchActivated
): void {
  if (!isActiveRegistry(event)) {
    return
  }

  let canonicalId = event.params.canonicalId
  let startIndex = event.params.startEpochIndex.toI32()
  let epochCount = event.params.epochCount.toI32()
  let activeEpoch = event.params.activeEpochIndex.toI32()

  let msWallet = MultisigWallet.load(canonicalId)
  if (msWallet != null) {
    msWallet.activeDepositEpochIndex = activeEpoch
    msWallet.save()
  }

  let walletID = deriveWalletIDFromCanonicalId(canonicalId)
  let wallet = Wallet.load(walletID)
  if (wallet != null) {
    wallet.activeDepositEpochIndex = activeEpoch
    wallet.save()
  }

  let maxEpochs = epochCount > 16 ? 16 : epochCount
  for (let i: i32 = 0; i < maxEpochs; i++) {
    let epIndex = startIndex + i
    let epId = canonicalId.concatI32(epIndex)
    let ep = DepositEpoch.load(epId)
    if (ep == null) {
      ep = new DepositEpoch(epId)
      ep.wallet = canonicalId
      ep.canonicalId = canonicalId
      ep.epochIndex = epIndex
    }
    ep.active = epIndex == activeEpoch
    if (ep.active && ep.activatedAt === null) {
      ep.activatedAt = event.block.timestamp
    }
    ep.stagedBatchNonce = event.params.batchNonce
    ep.blockNumber = event.block.number
    ep.transactionHash = event.transaction.hash
    ep.save()
  }
}

export function handleDepositEpochRotated(event: DepositEpochRotated): void {
  if (!isActiveRegistry(event)) {
    return
  }

  let canonicalId = event.params.canonicalId
  let epochIndex = event.params.epochIndex.toI32()

  let msWallet = MultisigWallet.load(canonicalId)
  if (msWallet != null) {
    let prevEpId = canonicalId.concatI32(msWallet.activeDepositEpochIndex)
    let prevEp = DepositEpoch.load(prevEpId)
    if (prevEp != null && msWallet.activeDepositEpochIndex != epochIndex) {
      prevEp.active = false
      prevEp.save()
    }
    msWallet.activeDepositEpochIndex = epochIndex
    msWallet.save()
  }

  let walletID = deriveWalletIDFromCanonicalId(canonicalId)
  let wallet = Wallet.load(walletID)
  if (wallet != null) {
    wallet.activeDepositEpochIndex = epochIndex
    wallet.save()
  }

  let epId = canonicalId.concatI32(epochIndex)
  let ep = DepositEpoch.load(epId)
  if (ep == null) {
    ep = new DepositEpoch(epId)
    ep.wallet = canonicalId
    ep.canonicalId = canonicalId
    ep.epochIndex = epochIndex
  }
  ep.branchHash = event.params.branchHash
  ep.active = true
  ep.activatedAt = event.params.activatedAt
  ep.blockNumber = event.block.number
  ep.transactionHash = event.transaction.hash
  ep.save()
}

export function handleMainUtxoScriptRotated(
  event: MainUtxoScriptRotated
): void {
  if (!isActiveRegistry(event)) {
    return
  }

  let rotId = event.transaction.hash.concatI32(event.logIndex.toI32())
  if (MainUtxoRotationEvent.load(rotId) != null) {
    return
  }

  let canonicalId = event.params.canonicalId
  let previousScriptHash = event.params.previousScriptHash
  let newScriptHash = event.params.newScriptHash
  let consumedSlotIndex = event.params.consumedSlotIndex.toI32()

  let msWallet = MultisigWallet.load(canonicalId)
  if (msWallet != null) {
    msWallet.previousScriptHash = previousScriptHash
    msWallet.currentScriptHash = newScriptHash
    msWallet.epochCount = msWallet.epochCount + 1
    msWallet.lastRotatedAt = event.block.timestamp
    if (consumedSlotIndex + 1 > msWallet.changePoolCursor) {
      msWallet.changePoolCursor = consumedSlotIndex + 1
    }
    let avail = msWallet.changePoolTail - msWallet.changePoolCursor
    msWallet.availableChangeSlots = avail > 0 ? avail : 0
    msWallet.save()
  }

  let walletID = deriveWalletIDFromCanonicalId(canonicalId)
  let wallet = Wallet.load(walletID)
  if (wallet != null) {
    wallet.previousScriptHash = previousScriptHash
    wallet.currentScriptHash = newScriptHash
    if (msWallet != null) {
      wallet.changePoolCursor = msWallet.changePoolCursor
      wallet.availableChangeSlots = msWallet.availableChangeSlots
    }
    wallet.save()
  }

  let slot = ChangePoolSlot.load(canonicalId.concat(newScriptHash))
  if (slot == null) {
    slot = ChangePoolSlot.load(canonicalId.concatI32(consumedSlotIndex))
  }
  if (slot != null) {
    slot.status = "CONSUMED"
    slot.consumedAt = event.block.timestamp
    slot.consumedTxHash = event.params.btcTxHash
    slot.consumedOutputIndex = event.params.outputIndex
    slot.save()
  }

  let rot = new MainUtxoRotationEvent(rotId)
  if (msWallet != null) {
    rot.wallet = canonicalId
  }
  rot.canonicalId = canonicalId
  rot.previousScriptHash = previousScriptHash
  rot.newScriptHash = newScriptHash
  rot.consumedSlotIndex = consumedSlotIndex
  rot.btcTxHash = event.params.btcTxHash
  rot.outputIndex = event.params.outputIndex
  rot.blockNumber = event.block.number
  rot.timestamp = event.block.timestamp
  rot.transactionHash = event.transaction.hash
  rot.save()
}

export function handleMainUtxoDirectlyAdoptedRecorded(
  event: MainUtxoDirectlyAdoptedRecorded
): void {
  if (!isActiveRegistry(event)) {
    return
  }

  let canonicalId = event.params.canonicalId
  let scriptHash = event.params.scriptHash
  let msWallet = MultisigWallet.load(canonicalId)
  if (msWallet != null) {
    msWallet.currentScriptHash = scriptHash
    msWallet.save()
  }

  let walletID = deriveWalletIDFromCanonicalId(canonicalId)
  let wallet = Wallet.load(walletID)
  if (wallet != null) {
    wallet.currentScriptHash = scriptHash
    wallet.save()
  }
}

export function handleIncomingMovingFundsScriptReserved(
  event: IncomingMovingFundsScriptReserved
): void {
  if (!isActiveRegistry(event)) {
    return
  }

  let id = event.transaction.hash.concatI32(event.logIndex.toI32())
  if (IncomingMovingFundsReservation.load(id) != null) {
    return
  }

  let targetWallet = event.params.targetWallet
  let consumedSlotIndex = event.params.consumedSlotIndex.toI32()
  let msWallet = MultisigWallet.load(targetWallet)
  if (msWallet != null) {
    // Reserved from tail (poolTail decremented on-chain).
    if (consumedSlotIndex < msWallet.changePoolTail) {
      msWallet.changePoolTail = consumedSlotIndex
    }
    let avail = msWallet.changePoolTail - msWallet.changePoolCursor
    msWallet.availableChangeSlots = avail > 0 ? avail : 0
    msWallet.save()
  }

  let walletID = deriveWalletIDFromCanonicalId(targetWallet)
  let wallet = Wallet.load(walletID)
  if (wallet != null && msWallet != null) {
    wallet.changePoolTail = msWallet.changePoolTail
    wallet.availableChangeSlots = msWallet.availableChangeSlots
    wallet.save()
  }

  let slot = ChangePoolSlot.load(targetWallet.concat(event.params.scriptHash))
  if (slot == null) {
    slot = ChangePoolSlot.load(targetWallet.concatI32(consumedSlotIndex))
  }
  if (slot != null) {
    slot.status = "RESERVED_INCOMING"
    slot.reservedForSourceWallet = event.params.sourceWallet
    slot.save()
  }

  let res = new IncomingMovingFundsReservation(id)
  if (msWallet != null) {
    res.wallet = targetWallet
  }
  res.sourceWallet = event.params.sourceWallet
  res.targetWallet = targetWallet
  res.scriptHash = event.params.scriptHash
  res.consumedSlotIndex = consumedSlotIndex
  res.blockNumber = event.block.number
  res.timestamp = event.block.timestamp
  res.transactionHash = event.transaction.hash
  res.save()
}

export function handleEmergencyRecoveryScriptReserved(
  event: EmergencyRecoveryScriptReserved
): void {
  if (!isActiveRegistry(event)) {
    return
  }

  let destinationWallet = event.params.destinationWallet
  let consumedSlotIndex = event.params.consumedSlotIndex.toI32()
  let msWallet = MultisigWallet.load(destinationWallet)
  if (msWallet != null) {
    if (consumedSlotIndex < msWallet.changePoolTail) {
      msWallet.changePoolTail = consumedSlotIndex
    }
    let avail = msWallet.changePoolTail - msWallet.changePoolCursor
    msWallet.availableChangeSlots = avail > 0 ? avail : 0
    msWallet.save()
  }

  let walletID = deriveWalletIDFromCanonicalId(destinationWallet)
  let wallet = Wallet.load(walletID)
  if (wallet != null && msWallet != null) {
    wallet.changePoolTail = msWallet.changePoolTail
    wallet.availableChangeSlots = msWallet.availableChangeSlots
    wallet.save()
  }

  let slot = ChangePoolSlot.load(
    destinationWallet.concat(event.params.scriptHash)
  )
  if (slot == null) {
    slot = ChangePoolSlot.load(destinationWallet.concatI32(consumedSlotIndex))
  }
  if (slot != null) {
    slot.status = "RESERVED_EMERGENCY"
    slot.reservedForSourceWallet = event.params.sourceWallet
    slot.save()
  }
}
