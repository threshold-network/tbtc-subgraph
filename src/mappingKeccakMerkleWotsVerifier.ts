import { BigInt, Bytes, log } from "@graphprotocol/graph-ts"
import {
  MerkleRootRotated,
  SignatureConsumed,
  SignerDeactivated,
  SignerRegistered,
  SignerRootReplaced,
} from "../generated/templates/KeccakMerkleWotsVerifier/KeccakMerkleWotsVerifier"
import {
  WotsRootRotation,
  WotsSignatureConsumption,
  WotsSignerState,
} from "../generated/schema"

function totalLeavesForHeight(treeHeight: i32): i32 {
  if (treeHeight < 1 || treeHeight > 20) {
    return 0
  }
  return 1 << treeHeight
}

export function handleSignerRegistered(event: SignerRegistered): void {
  let signerId = event.params.signerId
  let state = WotsSignerState.load(signerId)
  if (state == null) {
    state = new WotsSignerState(signerId)
    state.signerId = signerId
    state.registeredAt = event.block.timestamp
    state.lastRotationAt = null
    state.lastLeafIndex = 0
  }

  let totalLeaves = totalLeavesForHeight(event.params.treeHeight)
  state.active = true
  state.merkleRoot = event.params.initialRoot
  state.rootEpoch = event.params.rootEpoch.toI32()
  state.treeHeight = event.params.treeHeight
  state.totalLeaves = totalLeaves
  state.consumedLeaves = 0
  state.remainingLeaves = totalLeaves
  state.updatedAt = event.block.timestamp
  state.transactionHash = event.transaction.hash
  state.save()

  log.info(
    "KeccakMerkleWotsVerifier SignerRegistered signerId={} rootEpoch={} height={}",
    [
      signerId.toHexString(),
      event.params.rootEpoch.toString(),
      BigInt.fromI32(event.params.treeHeight).toString(),
    ]
  )
}

export function handleSignatureConsumed(event: SignatureConsumed): void {
  let id = event.transaction.hash.concatI32(event.logIndex.toI32())
  if (WotsSignatureConsumption.load(id) != null) {
    return
  }

  let signerId = event.params.signerId
  let leafIndex = event.params.leafIndex.toI32()
  let signer = WotsSignerState.load(signerId)
  if (signer != null) {
    signer.consumedLeaves = signer.consumedLeaves + 1
    let remaining = signer.totalLeaves - signer.consumedLeaves
    signer.remainingLeaves = remaining > 0 ? remaining : 0
    signer.lastLeafIndex = leafIndex
    signer.updatedAt = event.block.timestamp
    signer.transactionHash = event.transaction.hash
    signer.save()
  }

  let entry = new WotsSignatureConsumption(id)
  if (signer != null) {
    entry.signer = signerId
  }
  entry.signerId = signerId
  entry.consumer = event.params.consumer as Bytes
  entry.rootEpoch = event.params.rootEpoch.toI32()
  entry.leafIndex = leafIndex
  entry.messageDigest = event.params.messageDigest
  entry.blockNumber = event.block.number
  entry.timestamp = event.block.timestamp
  entry.transactionHash = event.transaction.hash
  entry.save()
}

export function handleMerkleRootRotated(event: MerkleRootRotated): void {
  let id = event.transaction.hash.concatI32(event.logIndex.toI32())
  if (WotsRootRotation.load(id) != null) {
    return
  }

  let signerId = event.params.signerId
  let newHeight = event.params.newTreeHeight
  let totalLeaves = totalLeavesForHeight(newHeight)
  let signer = WotsSignerState.load(signerId)
  if (signer == null) {
    signer = new WotsSignerState(signerId)
    signer.signerId = signerId
    signer.registeredAt = event.block.timestamp
  }
  signer.active = true
  signer.merkleRoot = event.params.newRoot
  signer.rootEpoch = event.params.newRootEpoch.toI32()
  signer.treeHeight = newHeight
  signer.totalLeaves = totalLeaves
  signer.consumedLeaves = 0
  signer.remainingLeaves = totalLeaves
  signer.lastLeafIndex = 0
  signer.lastRotationAt = event.block.timestamp
  signer.updatedAt = event.block.timestamp
  signer.transactionHash = event.transaction.hash
  signer.save()

  let rot = new WotsRootRotation(id)
  rot.signer = signerId
  rot.signerId = signerId
  rot.oldRootEpoch = event.params.oldRootEpoch.toI32()
  rot.newRootEpoch = event.params.newRootEpoch.toI32()
  rot.leafIndex = event.params.leafIndex.toI32()
  rot.newRoot = event.params.newRoot
  rot.newTreeHeight = newHeight
  rot.blockNumber = event.block.number
  rot.timestamp = event.block.timestamp
  rot.transactionHash = event.transaction.hash
  rot.save()
}

export function handleSignerRootReplaced(event: SignerRootReplaced): void {
  let signerId = event.params.signerId
  let newHeight = event.params.treeHeight
  let totalLeaves = totalLeavesForHeight(newHeight)
  let signer = WotsSignerState.load(signerId)
  if (signer == null) {
    signer = new WotsSignerState(signerId)
    signer.signerId = signerId
    signer.registeredAt = event.block.timestamp
  }
  signer.active = true
  signer.merkleRoot = event.params.newRoot
  signer.rootEpoch = event.params.rootEpoch.toI32()
  signer.treeHeight = newHeight
  signer.totalLeaves = totalLeaves
  signer.consumedLeaves = 0
  signer.remainingLeaves = totalLeaves
  signer.lastLeafIndex = 0
  signer.lastRotationAt = event.block.timestamp
  signer.updatedAt = event.block.timestamp
  signer.transactionHash = event.transaction.hash
  signer.save()
}

export function handleSignerDeactivated(event: SignerDeactivated): void {
  let signerId = event.params.signerId
  let signer = WotsSignerState.load(signerId)
  if (signer != null) {
    signer.active = false
    signer.updatedAt = event.block.timestamp
    signer.transactionHash = event.transaction.hash
    signer.save()
  }
}
