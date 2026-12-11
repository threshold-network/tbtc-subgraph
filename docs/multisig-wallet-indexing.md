# Multisig Wallet Indexing

The subgraph indexes `MultisigWalletRegistry` and the companion multisig
governance events on `Bridge`.

## Dynamic Data Source and Pre-Activation Backfill

Because `MultisigWalletRegistry` is deployed and configured before `Bridge`
emits `MultisigWalletRegistryUpdated(newRegistry)`, the subgraph combines a
dynamic data source template with on-chain state backfill:

1. `Bridge.handleMultisigWalletRegistryUpdated` updates
   `BridgeState.multisigWalletRegistry` and `MultisigPolicyState.registry`.
2. For any non-zero registry address, it binds `MultisigWalletRegistry` and
   backfills initial on-chain state using guarded `try_*` calls:
   - `try_slasher()`
   - `try_epochRotationEnabled()`
   - `try_depositRevealGracePeriod()`
   - `try_getOperatorCount()`, `try_operatorList(i)`, and `try_operators(addr)`
3. It instantiates the `MultisigWalletRegistry` dynamic template once per
   distinct non-zero registry address.
4. When a wallet using an emergency recovery keyset is registered (or when a
   pre-activation keyset is revoked), `mappingMultisigWalletRegistry.ts` also
   backfills the `EmergencyKeySet` record via `try_getApprovedEmergencyKeySet`
   if the earlier `EmergencyKeySetApproved` event predated template creation.

## Superseded Registry Filtering

The Graph does not remove previously instantiated dynamic data source
templates. Every handler in `src/mappingMultisigWalletRegistry.ts` therefore
checks `BridgeState.multisigWalletRegistry` when set and ignores events whose
emitting contract address (`event.address`) does not match the active registry.

## Optional Static Data Source Configuration

Dynamic template instantiation works across networks without requiring a
pre-deployed registry address in `networks.json` (preserving the mainnet
earliest `startBlock` used for full re-syncs and cutover progress tracking).

Once a network has a deployed `MultisigWalletRegistry` address and deployment
block, deployments that also need pre-activation `DeprecatedDepositorUpdated`
or `ExtraDataDepositorAllowlistUpdated` event history from the registry's
deployment block can optionally configure a static `MultisigWalletRegistry`
data source:

1. Add the deployed `MultisigWalletRegistry` `address` and its actual
   deployment `startBlock` (never `0` on mainnet) to `networks.json` for that
   network.
2. Mirror the `MultisigWalletRegistry` mapping block under `dataSources` in
   `subgraph.yaml` using that contract address and `startBlock`.
3. Every registry handler accepts events prior to
   `BridgeState.multisigWalletRegistry` being set and deduplicates
   wallet/rotation/timeout writes by entity ID.
