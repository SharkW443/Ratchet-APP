# Vault

The Ratchet Vault lets people put ETH to work with the agent on Robinhood Chain. Depositors get shares (rvETH); the agent invests the vault's ETH in Uniswap v4 pools the multisig approved; 20% of any new profit goes to the $RATCHET burn.

| | |
|---|---|
| Contract | `contracts/RatchetVault.sol` (built with `npm run vault-compile`, 23.9 KB of the 24 KB limit) |
| Status | **Not deployed.** Tested on a local fork of Robinhood Chain (`npm run vault-test`, 61 checks). No outside audit yet. |
| Owner | The multisig ([MULTISIG.md](MULTISIG.md)) |
| Operator | The agent's key: it settles and trades, and can pause; it cannot change any setting |
| Deposits | ETH only, minimum 0.001 ETH, up to a cap the multisig sets |

## How money moves

**Deposits and withdrawals wait in a queue.** `requestDeposit` (with ETH) and `requestRedeem` (with shares) queue a request; both can be taken back with `cancelDeposit` / `cancelRedeem` until the next settlement. The agent settles at least once a day: `settle` prices the vault, turns queued ETH into shares and queued shares into ETH at that price, and opens the next round. People then `claim` their shares or ETH. Queued ETH and ETH owed to people who withdrew are set apart: the agent cannot spend them (every trade checks this and reverts with `ReservedEthUsed`).

**Leaving at once.** `exitInKind` is always open, paused or not, and needs nobody's approval: it burns shares and pays their exact part of everything the vault holds, in the coins themselves: free ETH, tokens, and the part of every position (principal, plus the same part of the fees it earned). If a token can't be sent, a bit in `skipMask` leaves that pool's part in the vault so the rest can still leave.

**Pricing.** The vault's value (`totalAssets`) is its free ETH, its tokens and its positions, valued at each pool's current price. Shares are priced from it with a small virtual offset, so a first depositor who donates to the vault cannot make the next deposit round to nothing (tested: after a donation 22 times the vault's size, a 1 ETH deposit still holds 1 ETH).

**The fee.** At each settlement, if the price per share is above its last high (the high-water mark), the fee recipient gets new shares worth 20% of the gain above it. No new high, no fee. The fee can be set up to 30% by the multisig, never more.

## What the agent can do

- `swap` ETH for a token or back in an approved pool. Each swap stops at a 3% price move (`maxImpactBps`, at most 10%) and takes a minimum output.
- `addLiquidity` / `removeLiquidity` in an approved pool, `collect` fees, `settle`, `pause`.
- While paused, or in a pool the multisig closed, the agent can only sell back to ETH and remove liquidity; buying, new positions and deposits stop.
- What the agent cannot do is take the money: every trade goes through the pool manager and back into the vault. A faulty or stolen agent key could still lose money through bad trades, up to the price-impact limit on each swap; the multisig can pause and replace it, and anyone can leave in kind at any time.

## What the multisig can do

- `addPool`: approve an ETH/token Uniswap v4 pool. It must exist, have ETH on one side, list a token not already listed, and have no hook that could take coins or block withdrawals.
- `setPoolAllowed`, `setOperator`, `setFee`, `setLimits` (cap, minimum deposit, price-impact limit), `unpause`, and hand the vault on (`transferOwnership` / `acceptOwnership`).
- It cannot move depositors' money: the vault has no function that sends ETH or tokens anywhere but to depositors and the pool manager.

## Tests

`npm run vault-test` starts anvil on a fork of Robinhood Chain (set `ANVIL` to its path, or `VAULT_RPC` to a fork already running), deploys a mock token in a new ETH pool on the real PoolManager with outside liquidity, and runs the vault through deposits, investing, trading, settlement with the fee, queued withdrawals, pausing, in-kind exits (including a token that can't be sent), the multisig's limits and the donation attack.
