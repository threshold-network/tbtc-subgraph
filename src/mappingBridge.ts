import {
    Bridge,
    DepositParametersUpdated,
    DepositRevealed,
    DepositsSwept,
    EcdsaFraudRouterSet,
    FraudChallengeDefeated,
    FraudChallengeDefeatTimedOut,
    FraudChallengeSubmitted,
    FraudParametersUpdated,
    FrostWalletRegistrySet,
    GovernanceTransferred,
    Initialized,
    LegacyFraudChallengeMigrated,
    LegacyMovingFundsTargetsDisabledUpdated,
    LegacyWalletCreationDisabledUpdated,
    LifecycleRouterSet,
    MainUtxoDirectlyAdopted,
    MovedFundsSweepTimedOut,
    MovedFundsSwept,
    MovingFundsBelowDustReported,
    MovingFundsCommitmentSubmitted,
    MovingFundsCompleted,
    MovingFundsParametersUpdated,
    MovingFundsTimedOut,
    MovingFundsTimeoutReset,
    MultisigEmergencyRecoveryReconciled,
    MultisigMovingFundsTargetsEnabledUpdated,
    MultisigWalletRegistryUpdated,
    NewFrostWalletRegistered,
    NewWalletRegistered,
    NewWalletRegisteredV2,
    NewWalletRequested,
    NewWalletSchemeSet,
    P2TRFraudRouterSet,
    RedemptionParametersUpdated,
    RedemptionRequested,
    RedemptionsCompleted,
    RedemptionTimedOut,
    SpvMaintainerStatusUpdated,
    SubmitDepositSweepProofCall,
    SubmitRedemptionProofCall,
    TreasuryUpdated,
    V7RestorationRecorded,
    VaultStatusUpdated,
    WalletClosed,
    WalletClosing,
    WalletMovingFunds,
    WalletParametersUpdated,
    WalletTerminated
} from "../generated/Bridge/Bridge"


import {MultisigWalletRegistry} from "../generated/Bridge/MultisigWalletRegistry"
import {Address, BigInt, ByteArray, Bytes, crypto, ethereum, log} from '@graphprotocol/graph-ts'
import {
    BridgeState,
    MainUtxoDirectAdoption,
    MultisigEmergencyRecovery,
    MultisigOperator,
    MultisigPolicyState,
    MultisigWallet,
    Wallet,
    WalletSchemeChange
} from "../generated/schema"
import {
    KeccakMerkleWotsVerifier as KeccakMerkleWotsVerifierTemplate,
    MultisigWalletRegistry as MultisigWalletRegistryTemplate
} from "../generated/templates"
import {
    getOrCreateDeposit,
    getOrCreateRedemption,
    getOrCreateTbtcToken,
    getOrCreateTransaction,
    getOrCreateUser,
    getStats,
    getStatus
} from "./utils/helper"
import * as Utils from "./utils/utils"
import {getIDFromCall, getIDFromEvent} from "./utils/utils"
import * as Swept from "./swept"

import * as Const from "./utils/constants"
import * as BitcoinUtils from "./utils/bitcoin_utils";

function deriveLegacyWalletID(walletPubKeyHash: Bytes): Bytes {
    let walletPubKeyHashBytes = Utils.bytesToUint8Array(walletPubKeyHash)
    let walletIDBytes = new Uint8Array(32)
    let offset = 32 - walletPubKeyHashBytes.length

    for (let i = 0; i < walletPubKeyHashBytes.length; i++) {
        walletIDBytes[offset + i] = walletPubKeyHashBytes[i]
    }

    return Bytes.fromUint8Array(walletIDBytes)
}

// Schema enum values; mirror `WalletScheme` in schema.graphql.
const SCHEME_ECDSA = "ECDSA"
const SCHEME_FROST = "FROST"

// Singleton BridgeState id for governance state shared across deposits and wallets.
const BRIDGE_STATE_ID = "singleton"
const MULTISIG_POLICY_STATE_ID = "singleton"
const DEFAULT_DEPOSIT_REVEAL_GRACE_PERIOD_SECONDS = 21600
const MAX_BACKFILL_OPERATORS = 1000

function getOrCreateBridgeState(): BridgeState {
    let state = BridgeState.load(BRIDGE_STATE_ID)
    if (state == null) {
        state = new BridgeState(BRIDGE_STATE_ID)
        // C-2 default: scheme starts as ECDSA at C-2 activation; this
        // default value is correct for any pre-#439 historical record
        // since the only available scheme then was ECDSA.
        state.currentScheme = SCHEME_ECDSA
        state.legacyWalletCreationDisabled = false
        state.legacyMovingFundsTargetsDisabled = false
        state.multisigMovingFundsTargetsEnabled = false
        state.multisigEpochRotationEnabled = false
    }
    return state as BridgeState
}

function getOrCreateMultisigPolicyState(event: ethereum.Event): MultisigPolicyState {
    let policyState = MultisigPolicyState.load(MULTISIG_POLICY_STATE_ID)
    if (policyState == null) {
        policyState = new MultisigPolicyState(MULTISIG_POLICY_STATE_ID)
        policyState.epochRotationEnabled = false
        policyState.depositRevealGracePeriod = BigInt.fromI32(
            DEFAULT_DEPOSIT_REVEAL_GRACE_PERIOD_SECONDS
        )
    }
    policyState.updatedAt = event.block.timestamp
    policyState.updatedAtBlock = event.block.number
    policyState.transactionHash = event.transaction.hash
    return policyState as MultisigPolicyState
}

function saveWalletRegistration(
    walletID: Bytes,
    ecdsaWalletID: Bytes,
    walletPubKeyHash: Bytes,
    scheme: string,
    event: ethereum.Event
): void {
    // FROST-only fields (xOnlyOutputKey) are populated by the
    // FROST handler after this helper returns, via a follow-up
    // load/save on the wallet entity. The earlier `Bytes | null`
    // parameter shape crashed AssemblyScript during `graph build`
    // (Codex P1 finding on the C-1.1a iteration); splitting the
    // FROST-specific field assignment out of this shared helper
    // keeps the helper signature monomorphic.
    let wallet = new Wallet(walletID)
    wallet.walletID = walletID
    wallet.ecdsaWalletID = ecdsaWalletID
    wallet.walletPubKeyHash = walletPubKeyHash
    wallet.registeredAt = event.block.timestamp
    wallet.registeredAtBlock = event.block.number
    wallet.transactionHash = event.transaction.hash
    wallet.scheme = scheme
    wallet.isMultisig = false
    wallet.save()

    // The C-2 PR (#439) does NOT include the `ecdsaWalletCount`
    // on-chain counter or the `EcdsaWalletCountSeeded` event
    // originally specified in RFC v6 — they are deferred to a
    // focused C-2.1 follow-up (per the C-2 PR's bytecode-budget
    // rationale). C-1.1c will reintroduce the subgraph counter
    // bookkeeping using the on-chain `EcdsaWalletCountSeeded`
    // event's `totalAfterSeed` value as the idempotent absolute
    // counter source-of-truth (per Codex review feedback on the
    // earlier C-1.1a iteration that used `historicalCount += ` —
    // that double-counted under full reindex because the
    // historical events were already replayed).
}

export function handleDepositParametersUpdated(
    event: DepositParametersUpdated
): void {
    let state = getOrCreateBridgeState()
    state.depositTreasuryFeeDivisor = event.params.depositTreasuryFeeDivisor
    state.save()
}

export function handleDepositRevealed(event: DepositRevealed): void {
    let fundingTxHash = event.params.fundingTxHash
    let fundingOutputIndex = event.params.fundingOutputIndex
    // keccak256(fundingTxHash | fundingOutputIndex)
    let id = Utils.calculateDepositKey(Utils.bytesToUint8Array(fundingTxHash), fundingOutputIndex.toI32())

    let transaction = getOrCreateTransaction(getIDFromEvent(event))
    transaction.txHash = event.transaction.hash
    transaction.timestamp = event.block.timestamp
    transaction.from = event.transaction.from
    transaction.to = event.transaction.to
    transaction.amount = event.params.amount
    transaction.description = "Deposit Revealed"
    transaction.save()

    // `try_deposits`, not `deposits`: a plain call aborts the whole mapping when
    // it reverts, halting the subgraph. The repo ABI declares the current
    // 7-field DepositRequest (including `extraData`, added by a later Bridge
    // upgrade), so calling it against the older implementation live at early
    // Bridge blocks fails and takes indexing down with it. Observed at block
    // 16523905, which stalled the v0.50.0 sync at 27%.
    let bridgeContract = Bridge.bind(event.address)
    let depositsCall = bridgeContract.try_deposits(Utils.byteArrayToBigint(id))

    let deposit = getOrCreateDeposit(Bytes.fromByteArray(id))    
    deposit.status = "REVEALED"
    deposit.user = event.params.depositor
    deposit.amount = event.params.amount
    // Leave the zero from getOrCreateDeposit when the record is unreadable, and
    // say so in the logs rather than passing an invented fee off as on-chain
    // truth. Only pre-upgrade reveals are affected; every later one still reads
    // its real fee.
    if (depositsCall.reverted) {
        log.warning(
            "handleDepositRevealed: Bridge.deposits reverted for deposit {} at block {}; leaving treasuryFee = 0",
            [Bytes.fromByteArray(id).toHexString(), event.block.number.toString()]
        )
    } else {
        deposit.treasuryFee = depositsCall.value.treasuryFee
    }
    // Snapshot the state at this event. An eth_call reads end-of-block state,
    // which may include a governance update AFTER this reveal in the same block.
    let state = getOrCreateBridgeState()
    deposit.treasuryFeeDivisorAtReveal = state.depositTreasuryFeeDivisor
    if (state.depositTreasuryFeeDivisor === null) {
        log.warning(
            "handleDepositRevealed: deposit treasury fee divisor is unseeded at block {}; leaving treasuryFeeDivisorAtReveal null",
            [event.block.number.toString()]
        )
    }

    deposit.walletPubKeyHash = event.params.walletPubKeyHash
    deposit.fundingTxHash = event.params.fundingTxHash
    deposit.fundingOutputIndex = event.params.fundingOutputIndex
    deposit.blindingFactor = event.params.blindingFactor
    deposit.refundPubKeyHash = event.params.refundPubKeyHash
    deposit.refundLocktime = event.params.refundLocktime
    deposit.vault = event.params.vault
    let transactions = deposit.transactions
    transactions.push(transaction.id)
    deposit.transactions = transactions
    deposit.depositTimestamp = event.block.timestamp
    deposit.updateTimestamp = event.block.timestamp
    deposit.save()

    let stats = getStats()
    stats.numDeposits += 1
    stats.save()

    let user = getOrCreateUser(event.params.depositor)
    let tBtcToken = getOrCreateTbtcToken()
    user.tbtcToken = tBtcToken.id
    let deposits = user.deposits
    deposits.push(deposit.id)
    user.deposits = deposits
    user.save()
}

export function callHandleSubmitDepositSweepProofCall(call: SubmitDepositSweepProofCall): void {
    Swept.processDepositSweepTxInputs(call);
}

export function handleDepositsSwept(event: DepositsSwept): void {

}

export function handleFraudChallengeDefeatTimedOut(
    event: FraudChallengeDefeatTimedOut
): void {
}

export function handleFraudChallengeDefeated(
    event: FraudChallengeDefeated
): void {
}

export function handleFraudChallengeSubmitted(
    event: FraudChallengeSubmitted
): void {
}

export function handleFraudParametersUpdated(
    event: FraudParametersUpdated
): void {
}

export function handleGovernanceTransferred(
    event: GovernanceTransferred
): void {
}

export function handleInitialized(event: Initialized): void {
    // Bridge.initialize sets 2000 without a DepositParametersUpdated event.
    // Both configured networks start at the proxy deployment block, including
    // Initialized(1). Later governance updates are replayed in event order.
    // Reinitializers must not reset the divisor. See docs/treasury-fee-divisor.md.
    if (event.params.version != 1) {
        return
    }
    let state = getOrCreateBridgeState()
    if (state.depositTreasuryFeeDivisor === null) {
        state.depositTreasuryFeeDivisor = BigInt.fromI32(2000)
        state.save()
    }
}

export function handleMovedFundsSweepTimedOut(
    event: MovedFundsSweepTimedOut
): void {
}

export function handleMovedFundsSwept(event: MovedFundsSwept): void {
}

export function handleMovingFundsBelowDustReported(
    event: MovingFundsBelowDustReported
): void {
}

export function handleMovingFundsCommitmentSubmitted(
    event: MovingFundsCommitmentSubmitted
): void {
}

export function handleMovingFundsCompleted(event: MovingFundsCompleted): void {
}

export function handleMovingFundsParametersUpdated(
    event: MovingFundsParametersUpdated
): void {
}

export function handleMovingFundsTimedOut(event: MovingFundsTimedOut): void {
}

export function handleMovingFundsTimeoutReset(
    event: MovingFundsTimeoutReset
): void {
}

export function handleNewWalletRegistered(event: NewWalletRegistered): void {
    let walletID = deriveLegacyWalletID(event.params.walletPubKeyHash)
    // MultisigWalletRegistry.registerWallet emits MultisigWalletRegistered
    // before calling Bridge.registerMultisigWallet (which emits NewWalletRegistered).
    // Preserve the multisig Wallet record instead of overwriting it as ECDSA.
    let existing = Wallet.load(walletID)
    if (existing != null && existing.isMultisig) {
        log.info(
            "Bridge NewWalletRegistered walletID={} already indexed as multisig wallet; preserving multisig fields",
            [walletID.toHexString()]
        )
        return
    }
    if (MultisigWallet.load(event.params.walletPubKeyHash) != null) {
        log.info(
            "Bridge NewWalletRegistered walletPubKeyHash={} matches MultisigWallet; skipping ECDSA overwrite",
            [event.params.walletPubKeyHash.toHexString()]
        )
        return
    }

    saveWalletRegistration(
        walletID,
        event.params.ecdsaWalletID,
        event.params.walletPubKeyHash,
        SCHEME_ECDSA,
        event
    )

    log.info(
        "Bridge NewWalletRegistered walletID={} ecdsaWalletID={} walletPubKeyHash={}",
        [
            walletID.toHexString(),
            event.params.ecdsaWalletID.toHexString(),
            event.params.walletPubKeyHash.toHexString()
        ]
    )
}

export function handleNewWalletRegisteredV2(event: NewWalletRegisteredV2): void {
    // V2 fires for BOTH ECDSA wallets (alongside V1) and FROST
    // wallets (alongside NewFrostWalletRegistered, with
    // ecdsaWalletID = bytes32(0)). For ECDSA wallets the V1 handler
    // above already wrote the Wallet entity + counter; the V2 path
    // would double-count. Skip the V2 write for ECDSA wallets and
    // only act on V2 when the FROST handler hasn't run yet.
    //
    // For FROST wallets, `handleNewFrostWalletRegistered` writes
    // the Wallet entity first, so we also skip if a wallet entity
    // with this walletID already exists.
    let existing = Wallet.load(event.params.walletID)
    if (existing != null) {
        log.info(
            "Bridge NewWalletRegisteredV2 walletID={} already written by V1/FROST handler; skipping",
            [event.params.walletID.toHexString()]
        )
        return
    }
    // Unreachable in normal operation given how Wallets.sol emits
    // V1 + V2 paired for ECDSA and FROST + V2 paired for FROST, but
    // keep the fall-through for forward compatibility.
    // AssemblyScript Bytes does not implement `==`, so use
    // `.equals()` for the FROST-marker check.
    let zeroBytes32 = Bytes.fromHexString(
        "0x0000000000000000000000000000000000000000000000000000000000000000"
    ) as Bytes
    let scheme = event.params.ecdsaWalletID.equals(zeroBytes32)
        ? SCHEME_FROST
        : SCHEME_ECDSA
    saveWalletRegistration(
        event.params.walletID,
        event.params.ecdsaWalletID,
        event.params.walletPubKeyHash,
        scheme,
        event
    )
}

// C-1 prep: FROST wallet registration handler. Emits in parallel
// with NewWalletRegisteredV2 (with ecdsaWalletID = 0). The
// xOnlyOutputKey is the FROST-specific 32-byte canonical walletID.
// We populate it AFTER `saveWalletRegistration` returns (rather
// than via a nullable parameter on the shared helper) to keep the
// helper signature monomorphic and avoid the AssemblyScript
// compiler crash on `Bytes | null` parameter types.
export function handleNewFrostWalletRegistered(
    event: NewFrostWalletRegistered
): void {
    saveWalletRegistration(
        event.params.walletID,
        Bytes.fromHexString(
            "0x0000000000000000000000000000000000000000000000000000000000000000"
        ) as Bytes,
        event.params.walletPubKeyHash,
        SCHEME_FROST,
        event
    )
    // FROST-specific field: load the just-written wallet and set
    // xOnlyOutputKey, then re-save. The entity is guaranteed to
    // exist because `saveWalletRegistration` just wrote it.
    let wallet = Wallet.load(event.params.walletID)
    if (wallet != null) {
        wallet.xOnlyOutputKey = event.params.xOnlyOutputKey
        wallet.save()
    }
    log.info(
        "Bridge NewFrostWalletRegistered walletID={} walletPubKeyHash={} xOnlyOutputKey={}",
        [
            event.params.walletID.toHexString(),
            event.params.walletPubKeyHash.toHexString(),
            event.params.xOnlyOutputKey.toHexString()
        ]
    )
}

// C-1 prep: one-time governance setter handlers. Each updates a
// field on the BridgeState singleton so consumers have a single
// place to look up post-upgrade configuration.

export function handleFrostWalletRegistrySet(
    event: FrostWalletRegistrySet
): void {
    let state = getOrCreateBridgeState()
    state.frostWalletRegistry = event.params.frostWalletRegistry
    state.save()
}

export function handleEcdsaFraudRouterSet(event: EcdsaFraudRouterSet): void {
    let state = getOrCreateBridgeState()
    state.ecdsaFraudRouter = event.params.ecdsaFraudRouter
    state.save()
}

export function handleP2TRFraudRouterSet(event: P2TRFraudRouterSet): void {
    let state = getOrCreateBridgeState()
    state.p2trFraudRouter = event.params.p2trFraudRouter
    state.save()
}

export function handleLifecycleRouterSet(event: LifecycleRouterSet): void {
    let state = getOrCreateBridgeState()
    state.lifecycleRouter = event.params.lifecycleRouter
    state.save()
}

// C-2 (#439): scheme flip event. Updates the BridgeState singleton
// and appends an audit-log entry. The enum is encoded as uint8 in
// the event payload (0 = ECDSA, 1 = FROST).
export function handleNewWalletSchemeSet(event: NewWalletSchemeSet): void {
    let scheme = event.params.scheme == 0 ? SCHEME_ECDSA : SCHEME_FROST

    let state = getOrCreateBridgeState()
    state.currentScheme = scheme
    state.save()

    let change = new WalletSchemeChange(getIDFromEvent(event))
    change.scheme = scheme
    change.changedAt = event.block.timestamp
    change.changedAtBlock = event.block.number
    change.transactionHash = event.transaction.hash
    change.save()

    log.info("Bridge NewWalletSchemeSet scheme={}", [scheme])
}

// C-2 (#439) ships only the scheme flip; the companion
// `EcdsaWalletCountSeeded` event + `ecdsaWalletCount` counter
// originally specified in RFC v6 are deferred to a focused C-2.1
// follow-up. C-1.1c will add the matching handler once C-2.1
// lands. Per the earlier C-1.1a review feedback (Codex P2), the
// handler MUST use `event.params.totalAfterSeed` to absolute-set
// the singleton — adding `historicalCount` would double-count
// because the historical `NewWalletRegistered` events have
// already been replayed by the time the seed event fires under
// the full-reindex deploy plan this PR documents.

// #435 one-time per-challenge legacy-fraud-challenge migration
// event. C-1 prep records the migration as a log line; the active
// challenge state lives on the router post-migration (handled by
// the matching router datasource added in C-1.1b).
export function handleLegacyFraudChallengeMigrated(
    event: LegacyFraudChallengeMigrated
): void {
    log.info(
        "Bridge LegacyFraudChallengeMigrated routerKind={} challengeKey={} challenger={} amount={}",
        [
            event.params.routerKind.toString(),
            event.params.challengeKey.toString(),
            event.params.challenger.toHexString(),
            event.params.depositAmount.toString()
        ]
    )
}

export function handleNewWalletRequested(event: NewWalletRequested): void {
}

export function handleRedemptionParametersUpdated(
    event: RedemptionParametersUpdated
): void {
}

function reformatRedemptionKeyIfExists(redeemerOutputScript: Bytes, walletPubKeyHash: Bytes): string {
    let loop = true
    let count = Const.ZERO_BI
    let id = ""
    while (loop) {
        id = Utils.calculateRedemptionKey(redeemerOutputScript, walletPubKeyHash, count)
        let redemption = getOrCreateRedemption(id)
        if (redemption.updateTimestamp.notEqual(Const.ZERO_BI)) {
            count = count.plus(Const.ONE_BI)
        } else {
            loop = false
        }
    }
    return id
}

function getLastRedemptionKey(
    redeemerOutputScript: Bytes, 
    walletPubKeyHash: Bytes, 
    calculateByScriptHash: boolean
): string {
    let loop = true
    let count = Const.ZERO_BI
    let id = ""
    let lastId = ""
    while (loop) {
        if (calculateByScriptHash) {
            id = Utils.calculateRedemptionKeyByScriptHash(redeemerOutputScript, walletPubKeyHash, count)  
        } else {
            id = Utils.calculateRedemptionKey(redeemerOutputScript, walletPubKeyHash, count)
        }
        let redemption = getOrCreateRedemption(id)
        if (redemption.updateTimestamp.notEqual(Const.ZERO_BI)) {
            count = count.plus(Const.ONE_BI)
            lastId = id
        } else {
            loop = false
        }
    }
    return lastId
}

export function handleRedemptionRequested(event: RedemptionRequested): void {
    let transaction = getOrCreateTransaction(getIDFromEvent(event))
    transaction.txHash = event.transaction.hash
    transaction.timestamp = event.block.timestamp
    transaction.from = event.transaction.from
    transaction.to = event.transaction.to
    transaction.amount = event.params.requestedAmount
    transaction.description = "Redemption Requested"
    transaction.save()

    let walletPubKeyHash = event.params.walletPubKeyHash
    let redeemerOutputScript = event.params.redeemerOutputScript

    // keccak256(keccak256(redeemerOutputScript) | walletPubKeyHash)
    let id = reformatRedemptionKeyIfExists(redeemerOutputScript, walletPubKeyHash)
    let redemption = getOrCreateRedemption(id)

    redemption.status = "REQUESTED"
    redemption.amount = event.params.requestedAmount
    redemption.user = event.params.redeemer
    redemption.treasuryFee = event.params.treasuryFee
    redemption.txMaxFee = event.params.txMaxFee
    redemption.redemptionTxHash = event.transaction.hash
    redemption.redemptionTimestamp = event.block.timestamp
    redemption.walletPubKeyHash = event.params.walletPubKeyHash
    redemption.redeemerOutputScript = event.params.redeemerOutputScript
    redemption.updateTimestamp = event.block.timestamp

    let user = getOrCreateUser(event.params.redeemer)
    let tBtcToken = getOrCreateTbtcToken()
    user.tbtcToken = tBtcToken.id
    let redemptions = user.redemptions
    redemptions.push(redemption.id)
    user.redemptions = redemptions
    user.save()

    let transactions = redemption.transactions
    transactions.push(transaction.id)
    redemption.transactions = transactions
    redemption.save()

    let stats = getStats()
    stats.numRedemptions += 1
    stats.save()
}

export function handleRedemptionTimedOut(event: RedemptionTimedOut): void {
    let walletPubKeyHash = event.params.walletPubKeyHash
    let redeemerOutputScript = event.params.redeemerOutputScript

    let transaction = getOrCreateTransaction(getIDFromEvent(event))
    transaction.txHash = event.transaction.hash
    transaction.timestamp = event.block.timestamp
    transaction.from = event.transaction.from
    transaction.to = event.transaction.to
    transaction.description = "Redemption TimedOut"
    transaction.save()

    let id = getLastRedemptionKey(redeemerOutputScript, walletPubKeyHash, false)
    let redemption = getOrCreateRedemption(id)
    redemption.status = "TIMEDOUT"
    redemption.updateTimestamp = event.block.timestamp
    let transactions = redemption.transactions
    transactions.push(transaction.id)
    redemption.transactions = transactions
    redemption.save()
}

function calculateOutputScriptHash(redemptionTxOutputVector: Uint8Array, outputScriptStart: i32, scriptLength: i32): ByteArray {
    const outputScriptData = redemptionTxOutputVector.subarray(outputScriptStart, outputScriptStart + scriptLength);
    let byteArray = new ByteArray(outputScriptData.length)
    for (let i = 0; i < outputScriptData.length; i++) {
        byteArray[i] = outputScriptData[i];
    }
    return crypto.keccak256(byteArray);
}

export function callHandlerSubmitRedemptionProof(call: SubmitRedemptionProofCall): void {
    const outputVector = call.inputs.redemptionTx.outputVector;
    const redemptionTxOutputVector = BitcoinUtils.parseVarInt(Utils.bytesToUint8Array(outputVector));
    const outputsCompactSizeUintLength = redemptionTxOutputVector.dataLength;
    const outputsCount = redemptionTxOutputVector.number.toI32();

    let outputStartingIndex = outputsCompactSizeUintLength.plus(BigInt.fromI32(1));
    for (let i: i32 = 0; i < outputsCount; i++) {
        let outputLength = BitcoinUtils.determineOutputLengthAt(outputVector, outputStartingIndex);

        let scriptLength = outputLength.minus(BigInt.fromI32(8));
        let outputScriptStart = outputStartingIndex.plus(BigInt.fromI32(8));
        let outputScript = calculateOutputScriptHash(Utils.bytesToUint8Array(outputVector), outputScriptStart.toI32(), scriptLength.toI32())

        let redemptionKey = getLastRedemptionKey(Bytes.fromByteArray(outputScript), call.inputs.walletPubKeyHash, true)

        let redemption = getOrCreateRedemption(redemptionKey);
        //Check if redemption exist
        if (redemption.status != "UNKNOWN" && redemption.updateTimestamp.notEqual(Const.ZERO_BI)) {

            let status = getStatus()
            //[1] : block hash , [0]: redemption hash
            let pendingRedemptions = status.pendingRedemptions
            if (status.pendingRedemptions[1] == call.block.hash) {
                let transaction = getOrCreateTransaction(getIDFromCall(call))
                transaction.txHash = call.transaction.hash
                transaction.timestamp = call.block.timestamp
                transaction.from = call.transaction.from
                transaction.to = call.transaction.to
                transaction.description = "Redemption success"
                transaction.save()

                redemption.status = "COMPLETED"
                redemption.completedTxHash = pendingRedemptions[0]
                redemption.updateTimestamp = call.block.timestamp
                let transactions = redemption.transactions
                transactions.push(transaction.id)
                redemption.transactions = transactions
                redemption.save()
            }
        }
        outputStartingIndex = outputStartingIndex.plus(outputLength)
    }
    //Reset pendingRedemptions list
    let status = getStatus()
    status.pendingRedemptions = []
    status.save()
}

export function handleRedemptionsCompleted(event: RedemptionsCompleted): void {
    let status = getStatus()
    let pendingRedemptions = status.pendingRedemptions
    pendingRedemptions.push(event.params.redemptionTxHash)
    pendingRedemptions.push(event.block.hash)
    status.pendingRedemptions = pendingRedemptions
    status.save()
}

export function handleSpvMaintainerStatusUpdated(
    event: SpvMaintainerStatusUpdated
): void {
}

export function handleTreasuryUpdated(event: TreasuryUpdated): void {
}

export function handleVaultStatusUpdated(event: VaultStatusUpdated): void {
}

export function handleWalletClosed(event: WalletClosed): void {
}

export function handleWalletClosing(event: WalletClosing): void {
}

export function handleWalletMovingFunds(event: WalletMovingFunds): void {
}

export function handleWalletParametersUpdated(
    event: WalletParametersUpdated
): void {
}

export function handleWalletTerminated(event: WalletTerminated): void {
}

function backfillMultisigWalletRegistryState(
    registryAddress: Address,
    state: BridgeState,
    policyState: MultisigPolicyState,
    event: ethereum.Event
): void {
    let registryContract = MultisigWalletRegistry.bind(registryAddress)

    let slasherCall = registryContract.try_slasher()
    if (slasherCall.reverted) {
        log.warning(
            "handleMultisigWalletRegistryUpdated: slasher() reverted for {} at block {}",
            [registryAddress.toHexString(), event.block.number.toString()]
        )
    } else {
        state.multisigSlasher = slasherCall.value as Bytes
        policyState.slasher = slasherCall.value as Bytes
    }

    let epochRotationCall = registryContract.try_epochRotationEnabled()
    if (epochRotationCall.reverted) {
        log.warning(
            "handleMultisigWalletRegistryUpdated: epochRotationEnabled() reverted for {} at block {}",
            [registryAddress.toHexString(), event.block.number.toString()]
        )
    } else {
        state.multisigEpochRotationEnabled = epochRotationCall.value
        policyState.epochRotationEnabled = epochRotationCall.value
    }

    let gracePeriodCall = registryContract.try_depositRevealGracePeriod()
    if (gracePeriodCall.reverted) {
        log.warning(
            "handleMultisigWalletRegistryUpdated: depositRevealGracePeriod() reverted for {} at block {}",
            [registryAddress.toHexString(), event.block.number.toString()]
        )
    } else {
        state.multisigDepositRevealGracePeriod = gracePeriodCall.value
        policyState.depositRevealGracePeriod = gracePeriodCall.value
    }

    let cadenceCall = registryContract.try_depositEpochCadence()
    if (!cadenceCall.reverted) {
        state.multisigDepositEpochCadence = cadenceCall.value
        policyState.depositEpochCadence = cadenceCall.value
    }

    let wotsCall = registryContract.try_wotsVerifier()
    if (!wotsCall.reverted) {
        let wotsAddr = wotsCall.value
        let prevWots = state.wotsVerifier
        state.wotsVerifier = wotsAddr as Bytes
        policyState.wotsVerifier = wotsAddr as Bytes
        if (
            !wotsAddr.equals(Address.zero()) &&
            (prevWots === null || !prevWots.equals(wotsAddr))
        ) {
            KeccakMerkleWotsVerifierTemplate.create(wotsAddr)
        }
    }

    let operatorCountCall = registryContract.try_getOperatorCount()
    if (operatorCountCall.reverted) {
        log.warning(
            "handleMultisigWalletRegistryUpdated: getOperatorCount() reverted for {} at block {}",
            [registryAddress.toHexString(), event.block.number.toString()]
        )
        return
    }

    let maxCount = BigInt.fromI32(MAX_BACKFILL_OPERATORS)
    let countBig = operatorCountCall.value
    let operatorCount: i32 = countBig.gt(maxCount)
        ? MAX_BACKFILL_OPERATORS
        : countBig.toI32()
    if (countBig.gt(maxCount)) {
        log.warning(
            "handleMultisigWalletRegistryUpdated: getOperatorCount()={} exceeds cap {} for {}; truncating backfill",
            [
                countBig.toString(),
                maxCount.toString(),
                registryAddress.toHexString()
            ]
        )
    }

    for (let i: i32 = 0; i < operatorCount; i++) {
        let opAddrCall = registryContract.try_operatorList(BigInt.fromI32(i))
        if (opAddrCall.reverted) {
            log.warning(
                "handleMultisigWalletRegistryUpdated: operatorList({}) reverted for {} at block {}",
                [
                    BigInt.fromI32(i).toString(),
                    registryAddress.toHexString(),
                    event.block.number.toString()
                ]
            )
            continue
        }

        let opAddr = opAddrCall.value
        let opInfoCall = registryContract.try_operators(opAddr)
        if (opInfoCall.reverted) {
            log.warning(
                "handleMultisigWalletRegistryUpdated: operators({}) reverted for {} at block {}",
                [
                    opAddr.toHexString(),
                    registryAddress.toHexString(),
                    event.block.number.toString()
                ]
            )
            continue
        }

        let opId = opAddr as Bytes
        let operator = MultisigOperator.load(opId)
        let existed = operator != null
        if (operator == null) {
            operator = new MultisigOperator(opId)
            operator.addedAtBlock = event.block.number
        }

        let info = opInfoCall.value
        let active = info.getActive()
        let addedAt = info.getAddedAt()
        let removedAt = info.getRemovedAt()

        operator.active = active
        operator.wotsSignerId = info.getWotsSignerId()
        operator.erc1271Contract = info.getErc1271Contract() as Bytes
        operator.metadataURI = info.getMetadataURI()
        if (addedAt.gt(Const.ZERO_BI)) {
            operator.addedAt = addedAt
        } else if (!existed) {
            operator.addedAt = event.block.timestamp
        }
        if (removedAt.gt(Const.ZERO_BI)) {
            operator.removedAt = removedAt
            if (operator.removedAtBlock === null) {
                operator.removedAtBlock = event.block.number
            }
        } else if (active) {
            operator.removedAt = null
            operator.removedAtBlock = null
        } else if (!existed) {
            operator.removedAt = event.block.timestamp
            operator.removedAtBlock = event.block.number
        }
        operator.updatedAt = event.block.timestamp
        operator.transactionHash = event.transaction.hash
        operator.save()
    }
}

export function handleMultisigWalletRegistryUpdated(
    event: MultisigWalletRegistryUpdated
): void {
    let state = getOrCreateBridgeState()
    let previousRegistry = state.multisigWalletRegistry
    let newRegistry = event.params.newRegistry
    state.multisigWalletRegistry = newRegistry as Bytes

    let policyState = getOrCreateMultisigPolicyState(event)
    policyState.registry = newRegistry as Bytes

    if (!newRegistry.equals(Address.zero())) {
        backfillMultisigWalletRegistryState(newRegistry, state, policyState, event)
        if (previousRegistry === null || !previousRegistry.equals(newRegistry)) {
            MultisigWalletRegistryTemplate.create(newRegistry)
        }
    }

    state.save()
    policyState.save()

    log.info("Bridge MultisigWalletRegistryUpdated newRegistry={}", [
        newRegistry.toHexString()
    ])
}

export function handleLegacyWalletCreationDisabledUpdated(
    event: LegacyWalletCreationDisabledUpdated
): void {
    let state = getOrCreateBridgeState()
    state.legacyWalletCreationDisabled = event.params.disabled
    state.save()
}

export function handleMultisigMovingFundsTargetsEnabledUpdated(
    event: MultisigMovingFundsTargetsEnabledUpdated
): void {
    let state = getOrCreateBridgeState()
    state.multisigMovingFundsTargetsEnabled = event.params.enabled
    state.save()
}

export function handleMultisigEmergencyRecoveryReconciled(
    event: MultisigEmergencyRecoveryReconciled
): void {
    let recoveryId = event.transaction.hash.concatI32(event.logIndex.toI32())
    let recovery = new MultisigEmergencyRecovery(recoveryId)
    let canonicalId = event.params.canonicalId

    if (MultisigWallet.load(canonicalId) != null) {
        recovery.wallet = canonicalId
    }
    recovery.canonicalId = canonicalId
    recovery.recoveryTxHash = event.params.recoveryTxHash
    recovery.recoveryTxOutputIndex = event.params.recoveryTxOutputIndex
    recovery.recoveredAmountSat = event.params.recoveredAmountSat
    recovery.destinationWalletId = event.params.destinationWalletId
    recovery.reconciledAt = event.block.timestamp
    recovery.reconciledAtBlock = event.block.number
    recovery.transactionHash = event.transaction.hash
    recovery.save()

    log.info(
        "Bridge MultisigEmergencyRecoveryReconciled canonicalId={} recoveryTxHash={} amountSat={} destinationWalletId={}",
        [
            canonicalId.toHexString(),
            event.params.recoveryTxHash.toHexString(),
            event.params.recoveredAmountSat.toString(),
            event.params.destinationWalletId.toHexString()
        ]
    )
}

export function handleMainUtxoDirectlyAdopted(
    event: MainUtxoDirectlyAdopted
): void {
    let adoptionId = event.transaction.hash.concatI32(event.logIndex.toI32())
    if (MainUtxoDirectAdoption.load(adoptionId) != null) {
        return
    }

    let canonicalId = event.params.walletPubKeyHash
    let scriptHash = event.params.scriptHash
    let msWallet = MultisigWallet.load(canonicalId)
    if (msWallet != null) {
        msWallet.currentScriptHash = scriptHash
        msWallet.save()
    }
    let walletID = Bytes.fromUint8Array(
        Utils.bytesToUint8Array(
            Bytes.fromHexString("0x000000000000000000000000").concat(canonicalId)
        )
    )
    let wallet = Wallet.load(walletID)
    if (wallet != null) {
        wallet.currentScriptHash = scriptHash
        wallet.save()
    }

    let adoption = new MainUtxoDirectAdoption(adoptionId)
    if (msWallet != null) {
        adoption.wallet = canonicalId
    }
    adoption.canonicalId = canonicalId
    adoption.movingFundsTxHash = event.params.movingFundsTxHash
    adoption.outputIndex = event.params.outputIndex
    adoption.outputValue = event.params.outputValue
    adoption.scriptHash = scriptHash
    adoption.blockNumber = event.block.number
    adoption.timestamp = event.block.timestamp
    adoption.transactionHash = event.transaction.hash
    adoption.save()
}

export function handleLegacyMovingFundsTargetsDisabledUpdated(
    event: LegacyMovingFundsTargetsDisabledUpdated
): void {
    let state = getOrCreateBridgeState()
    state.legacyMovingFundsTargetsDisabled = event.params.disabled
    state.save()
}

export function handleV7RestorationRecorded(
    event: V7RestorationRecorded
): void {
    let state = getOrCreateBridgeState()
    state.v7RestoredAt = event.params.restoredAt
    state.save()
}
