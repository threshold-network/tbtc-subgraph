import { BigInt, Bytes, log } from "@graphprotocol/graph-ts"
import {
  DeprecatedDepositorUpdated,
  ExtraDataDepositorAllowlistUpdated,
  MultisigWalletClosedNotified,
  MultisigWalletEpochRotated,
  MultisigWalletRegistered,
  MultisigWalletTerminatedNotified,
  MultisigWalletTimeoutReported,
  OperatorAdded,
  OperatorRemoved,
  SlasherUpdated,
} from "../generated/templates/MultisigWalletRegistry/MultisigWalletRegistry"
import {
  BridgeState,
  MultisigDepositorPolicy,
  MultisigOperator,
  MultisigWallet,
  MultisigWalletEpochRotation,
  MultisigWalletTimeout,
  Wallet,
} from "../generated/schema"
import * as Utils from "./utils/utils"

const BRIDGE_STATE_ID = "singleton"
const SCHEME_ECDSA = "ECDSA"
const SCHEME_MULTISIG = "MULTISIG"

function deriveWalletIDFromCanonicalId(canonicalId: Bytes): Bytes {
  let canonicalBytes = Utils.bytesToUint8Array(canonicalId)
  let walletIDBytes = new Uint8Array(32)
  let offset = 32 - canonicalBytes.length

  for (let i = 0; i < canonicalBytes.length; i++) {
    walletIDBytes[offset + i] = canonicalBytes[i]
  }

  return Bytes.fromUint8Array(walletIDBytes)
}

function getOrCreateBridgeState(): BridgeState {
  let state = BridgeState.load(BRIDGE_STATE_ID)
  if (state == null) {
    state = new BridgeState(BRIDGE_STATE_ID)
    state.currentScheme = SCHEME_ECDSA
    state.legacyWalletCreationDisabled = false
    state.multisigMovingFundsTargetsEnabled = false
  }
  return state as BridgeState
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

export function handleOperatorAdded(event: OperatorAdded): void {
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

export function handleMultisigWalletRegistered(
  event: MultisigWalletRegistered
): void {
  let canonicalId = event.params.canonicalId
  let scriptHash = event.params.scriptHash
  let templateVersion = event.params.templateVersion
  let threshold = event.params.threshold
  let operatorCount = event.params.operatorCount
  let csvBlocks = event.params.csvBlocks.toI32()
  let emergencyThreshold = event.params.emergencyThreshold
  let emergencyCount = event.params.emergencyCount
  let operatorSetHash = event.params.operatorSetHash
  let emergencyKeySetHash = event.params.emergencyKeySetHash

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
  wallet.operatorSetHash = operatorSetHash
  wallet.emergencyKeySetHash = emergencyKeySetHash
  wallet.save()

  log.info(
    "MultisigWalletRegistry MultisigWalletRegistered canonicalId={} scriptHash={} template={} policy={}-of-{}",
    [
      canonicalId.toHexString(),
      scriptHash.toHexString(),
      templateVersion.toString(),
      threshold.toString(),
      operatorCount.toString(),
    ]
  )
}

export function handleMultisigWalletEpochRotated(
  event: MultisigWalletEpochRotated
): void {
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

  let rotationId = event.transaction.hash.concatI32(event.logIndex.toI32())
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

export function handleExtraDataDepositorAllowlistUpdated(
  event: ExtraDataDepositorAllowlistUpdated
): void {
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
  let state = getOrCreateBridgeState()
  state.multisigSlasher = event.params.newSlasher as Bytes
  state.save()
}

export function handleMultisigWalletTimeoutReported(
  event: MultisigWalletTimeoutReported
): void {
  let canonicalId = event.params.canonicalId
  let msWallet = MultisigWallet.load(canonicalId)
  if (msWallet != null) {
    msWallet.timeoutCount = msWallet.timeoutCount + 1
    msWallet.save()
  }

  let timeoutId = event.transaction.hash.concatI32(event.logIndex.toI32())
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
  let msWallet = MultisigWallet.load(event.params.canonicalId)
  if (msWallet != null) {
    msWallet.closed = true
    msWallet.save()
  }
}

export function handleMultisigWalletTerminatedNotified(
  event: MultisigWalletTerminatedNotified
): void {
  let msWallet = MultisigWallet.load(event.params.canonicalId)
  if (msWallet != null) {
    msWallet.terminated = true
    msWallet.save()
  }
}
