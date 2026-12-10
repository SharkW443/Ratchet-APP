# Index launchpad

The Indexes page (`/#/indexes`) lets anyone launch an **index token** from their own wallet, on Robinhood Chain or Elysium. An index token is one ERC20 that trades in one Uniswap v4 pool per asset of the index. Every trade in those pools pays a fee in the asset, and the fee is shared with the token's holders.

**Status: live on both chains.** The current launchers were deployed from each chain's treasury on 2026-12-10; the first ones (2026-12-09) hold Bellows Core and take no new launches.

| | Robinhood Chain | Elysium |
|---|---|---|
| Launcher (v4 hook) | [`0xEca4C787d5473811dBd46D6c23ccEE4165B02ACC`](https://robinhoodchain.blockscout.com/address/0xEca4C787d5473811dBd46D6c23ccEE4165B02ACC) | [`0xafb7F612D217DDf91BBB3135e197e7a74d39eacc`](https://elyscan.live/address/0xafb7F612D217DDf91BBB3135e197e7a74d39eacc) |
| Deploy block | 134879928 | 21806923 |
| First launcher (Bellows Core; launches paused) | [`0x200d4Df847203762e390D55078adae4a5C8C6acC`](https://robinhoodchain.blockscout.com/address/0x200d4Df847203762e390D55078adae4a5C8C6acC), block 134079251 | [`0xdFF1392eC5EA2fE39BD6CBAEd7ED1934647E6aCC`](https://elyscan.live/address/0xdFF1392eC5EA2fE39BD6CBAEd7ED1934647E6aCC), block 21031886 |
| Index token factory | `0xEB90621A617eAf245267B0Ec2C87a9a10DB01d04` | `0xEB90621A617eAf245267B0Ec2C87a9a10DB01d04` |
| Owner (both launchers) | multisig [`0xB19DB3043423AC4A61001fe993deCF3a2d2b28d0`](MULTISIG.md) (2 of 3) | same multisig |
| Fee treasury | `0x0fc06eAC1eA156A56d3018bf59b6a408e9642844` | `0x0736eBC48D32EECC3126B614528b1D5E59b5770a` |
| Assets allowed | ETH, USDG | HYPE, USDC |
| Terms | 1% fee, 30% of it to the protocol, no creation fee | same |

The server finds each launcher by itself: the deploy writes it down in the data folder, and `server/indexes/deployed.ts` holds the same record in case that folder is lost, so no variable has to be set.

**First indexes:** Bellows Core (`$BCORE`, index #0 on Robinhood Chain, token [`0x281f925bea42e81f9acb35209403af678e4d0559`](https://robinhoodchain.blockscout.com/address/0x281f925bea42e81f9acb35209403af678e4d0559)), launched by the treasury with `indexLaunch`: 50% ETH, 50% USDG, a $25,000 starting value, 70% of every fee to holders (creator share 0), and a $1 first buy in the ETH pool ([launch](https://robinhoodchain.blockscout.com/tx/0xcd71a324d6c18bc05e1799c919e67c4e6fb93aca2877d27ebf2d7b576b16299d)). Its sibling on Elysium (`$BCORE`, index #0, token [`0x278af8b67642f97012e41fe0bfe2e1fb0910df18`](https://elyscan.live/address/0x278af8b67642f97012e41fe0bfe2e1fb0910df18)) has the same terms with HYPE and USDC, and a $1 first buy split $0.50 per pool ([launch](https://elyscan.live/tx/0xe8f8dec7382636196cefb1c9261b7456566eb4941c81b599b8fda6cca1480bf5)).

## How an index works

- **Assets and weights.** 2 to 5 assets that the launchpad's owner reviewed (`setAsset`). Each one is at least 5% of the index, and the weights add up to 100%.
- **Fixed supply.** 1,000,000,000 tokens, 18 decimals, minted once to the launcher. The token has no owner, no mint function and no upgrade path.
- **One pool per asset.** Each pool starts with its weight's share of the supply, e.g. 60% of the tokens in the HYPE pool and 40% in the USDC pool. The pool's key is `(token, asset, fee 0, tick spacing 10, hooks = launcher)`.
- **Single-sided, locked liquidity.** Each pool holds only tokens at first, from the launch price to the far end of the price range. Buyers bring the asset in. The liquidity can never be removed: `beforeRemoveLiquidity` always reverts, and only the launcher can open these pools or add liquidity to them.
- **Launch price.** The creator chooses the dollar value of the whole supply. The site turns it into a start tick per pool: the token's price in that asset (`src/lib/indexMath.ts`, `startTick`). The contract rounds up to the 10-tick grid, so a pool opens at most 0.1% above the price asked for, never below.
- **Optional first buy.** The creator can buy in the launch transaction, in each pool, with a minimum token amount per pool. It pays the same fee as any other buy.

An index token is not a fund. Nobody rebalances it, and holding it gives no claim on the assets in its pools. Each pool prices the token on its own. A pool pays out only the assets buyers paid into it: selling stops at the launch price.

## Fees

Every swap in an index pool pays a fee in the pool's asset. It is **1%** for launches today (`feeBps`, at most 2%). The launcher takes it with a hook:

- in `beforeSwap`, when the asset is the amount the trader fixed (a buy with an exact amount in, or a sell for an exact amount out);
- in `afterSwap`, from the other side, when the token is the amount fixed.

A swap whose fee was taken up front must fill completely (`PartialFill`). Otherwise the trader would pay a fee on an amount that never traded.

The fee is kept in the PoolManager as ERC6909 claims and split at once:

| Share | Today | Set by |
|---|---|---|
| Protocol | 30% of the fee | Owner, for future launches (`protocolBps`, at most 50%). Paid to the treasury with `claimProtocol`, for $RATCHET buybacks: in live mode the agent claims the gas-coin share by itself once it is worth $0.50 and adds it to the fee vault (`server/indexes/fees.ts`); the stablecoin share stays owed until `indexClaimProtocol`. |
| Holders | The creator's choice of the rest (`holdersBps`, 0–100%) | Fixed at launch. |
| Creator | What is left | Fixed at launch. |

Fee rate, protocol share and holders' share are copied into each index at launch. The owner can change the terms only for **future** launches.

### Holder shares

> **Which launcher.** These rules are the current launchers' code. The first launchers (`0x200d…6acc` on Robinhood Chain, `0xdff1…6acc` on Elysium, each holding the Bellows Core index) were deployed before the last two rules below: there, one whole token held is the threshold, and a sell's holder share is shared out at once. Launches there are paused, but their indexes still trade and pay out, so the pool finder reads the first launcher beside the current one and the site and the chat list its indexes with keys `v1-0`, `v1-1`, … (`/api/indexes/index?chain=…&id=v1-0`). The agent claims the gas-coin protocol share from both; `indexPause` and `indexClaimProtocol` take `"launcher":"first"` to act on the first one. After a later `indexDeploy`, the pool finder switches to the new launcher within a minute.

- Holders earn per asset, in proportion to the tokens they hold, from the moment they hold them. The token reports every transfer to the launcher (`onTransfer`), which keeps a running fee-per-token and a correction per account. This is the dividend-tracking pattern, with 2^112 fixed-point and the remainder carried, so nothing is lost to rounding.
- Tokens held by the PoolManager, the launcher, `0xdead` and the zero address do not count. While less than 0.1% of the supply (1,000,000 tokens) counts, the holders' share goes to the creator. A few dust tokens bought right after launch would otherwise take the whole holder share of every early trade.
- On a sell, the holders' part of the fee is shared out from the next second on, among the holders at that time (the creator's and the protocol's parts are booked at once). A hook cannot tell who sells, and the tokens sold only leave the seller at settlement, later in the same transaction, so the seller earns nothing from its own sell fee. The wait is in time, not blocks: on Arbitrum chains the block number is the L1 block. `claimable` already counts a share that is due; `claim`, `claimCreator`, the next trade in that pool and the next token transfer share it out on chain.
- `claim(id)` pays everything a holder has earned, in every asset. `claimCreator(id)` pays the creator's share to the creator, and anyone may call it. `claimProtocol(asset)` pays the protocol share to the treasury. Payouts burn the claims and take the asset out of the PoolManager in one `unlock`.
- Moving tokens moves the right to future fees. What a wallet already earned stays claimable by that wallet.

## The owner

The launcher's owner can only do the following. Since 2026-12-10 the owner of both launchers on both chains is the [multisig](MULTISIG.md): every one of these needs two of its three owners to approve, and the treasury's hot key can do none of them.

- review assets for new indexes (`setAsset`);
- set terms for new launches (`setTerms`: fee 0.01–2%, protocol share up to 50%, a flat creation fee in the gas coin);
- set the treasury, pause new launches (`pauseLaunches`; trading never pauses);
- hand ownership over in two steps.

The owner cannot touch existing indexes, their fees, their liquidity or anyone's tokens.

## Contracts

`contracts/BellowsIndex.sol`, compiled by `npm run index-compile` (solc 0.8.26, optimizer 200 runs, Cancun) into `contracts/out/`:

- `BellowsIndexLauncher`: the launchpad and the Uniswap v4 hook of every index pool. It is deployed with CREATE2 through the deterministic deployer `0x4e59b44847b379578588920cA78FbF26c0B4956C`, at a mined address whose low bits carry its hook permissions (`0x2ACC`). 23.1 KB.
- `BellowsIndexTokenFactory`: deploys each index token with CREATE2, salted by the index id and the caller.
- `BellowsIndexToken`: the fixed-supply ERC20.

`server/indexes/launcher.ts` has the ABIs, the address mining and the pool keys.

## Tests

```bash
CHAIN=elysium npm run index-test
```

```bash
CHAIN=robinhood npm run index-test
```

Each suite is one `eth_simulateV1` request against the chain's real PoolManager, over one or more simulated blocks. Nothing is sent. The seven suites cover 154 checks; both chains pass:

1. **Launch.** Deploy, launch a $1M index of the gas coin and the stablecoin, check the supply, the pools, the opening prices and that the launcher keeps only rounding dust.
2. **Trading.** All four directions through Uniswap's own test router (exact in and out, buy and sell, in both pools), the fee in claims, and a partial fill that must revert.
3. **Holders.** Shares between three holders across buys, a transfer and claims, the creator's payout and the protocol's payout.
4. **Dust after launch.** A wallet buys 1 token right after launch: the next $100 buy's holder share goes to the creator, not to the dust; once 0.1% of the supply is held, the dust earns only in proportion to its 1 token.
5. **Selling.** A holder sells 1.5M tokens: in that block it earns nothing from its own sell fee, even after moving a token to force a payout; 2 seconds later the share goes to the holders by what they still hold, and a claim pays it on chain.
6. **Guards.** Every input check, every owner-only call, foreign pools and liquidity on the hook, removing liquidity, fake transfers, the caps on the terms, and pausing.
7. **First buy and creation fee.** A launch with a first buy in both pools, its minimum, the fee it pays and the creation fee.

Gas measured on Robinhood Chain: deploy 5.3M; launch 1.06M, or 1.43M with first buys; buys 166k–290k; sells 166k–210k; claim 115k.

The site's own transactions were also run end to end on a local Hardhat fork of Elysium: deploy, launch with a first buy, buy with HYPE, buy with USDC through Permit2, sell, claim. Every amount matched the site's quote to within 1e-9.

## Server

`server/indexes/service.ts` runs inside each chain's pool finder process. It holds no keys.

- Reads the launcher's events (`Launched`, `LaunchTerms`, `Fees`, `AssetReviewed`) and every index token's transfers, every 15 seconds, from the deploy block (the one the deploy recorded, `INDEX_LAUNCHER_BLOCK_<CHAIN>`, or the one it finds on chain). The launcher is `INDEX_LAUNCHER_<CHAIN>` if set, else the one recorded in `<DATA_DIR>/<chain>/indexes/deployed.json` by the deploy, else the treasury's planned launcher address once it has code. Until one is found it checks again every minute.
- Keeps lifetime fees per pool, a week of hourly fees, and every balance. It saves them under `DATA_DIR/indexes/`.
- Prices each pool from its live state and the asset's dollar price from the pool finder.

| Endpoint | Returns |
|---|---|
| `GET /api/indexes` | Per chain: deployed or not, terms, reviewed assets, every index with price, value of the supply, dollars paid in, 24-hour volume and fees, holders. |
| `GET /api/indexes/index?chain=&id=` | One index with its pools' state, fee totals and top holders. |
| `GET /api/indexes/account?chain=&id=&account=` | A wallet's balance and what it can claim (and the creator's share, for the creator). |

| Variable | |
|---|---|
| `INDEX_LAUNCHER_ROBINHOOD`, `INDEX_LAUNCHER_ELYSIUM` | Optional. The launcher address per chain. Unset: the one the treasury deployed, found on chain; none yet: "opens soon". |
| `INDEX_LAUNCHER_BLOCK_ROBINHOOD`, `INDEX_LAUNCHER_BLOCK_ELYSIUM` | Optional. The block it was deployed in, so the first read starts there. Unset: the recorded or searched deploy block. |

## Site

- `/#/indexes`: every index on both chains.
- `/#/indexes/new`: the builder. Pick assets and weights, the starting value, the holders' share and an optional first buy: one amount split by weight, or an amount chosen for each pool (at most half of that pool's starting value). It shows each pool's real opening price and the tokens the first buy gets. Then it simulates the approvals and the launch on the server, and the wallet signs.
- `/#/indexes/<chain>/<id>`: one index. Pools, fees, top holders, contracts, and:
  - **Trade.** Buy or sell in the pool of your choice through the Universal Router (`V4_SWAP`: exact-in single swap, `SETTLE_ALL`, `TAKE_ALL`). It defaults to the cheapest pool for a buy and the best-paying pool for a sell. The quote is exact single-range maths (`quoteTrade`) with the fee. The minimum is 1% below the quote. ERC20s go through Permit2 for the exact amount.
  - **Your fee share.** What the wallet holds and can claim, with Claim (and Pay out for the creator's share).

Every transaction is simulated on current chain state before the wallet is asked to sign (`src/components/TxFlow.tsx`).

The chat agent reads the launchpad with `list_indexes` and `get_index`.

## Deploying

The deploy runs from the treasury wallet, inside the chain's agent process. Nothing is sent without `send: true`, and the steps are simulated first. **It is only done with the project owner's explicit go-ahead.**

1. `POST /api/admin {"action":"indexDeploy","chain":"elysium"}` returns the simulated plan: the factory (if missing), the launcher, and the gas coin and the stablecoin allowed as assets.
2. With `"args":{"send":true}` it deploys. The answer gives the launcher address and its block, and the server records them.
3. Within a minute the pool finder sees the launcher's code at the planned address and the Indexes page goes live on that chain. Nothing to set on Railway.
4. Hand it to the multisig: `safeHandOver` (see [MULTISIG.md](MULTISIG.md)). Until the owners approve, the treasury still owns the new launcher.
5. More assets: `indexAsset` (`asset`, or `assets` for several in one proposal, and `allowed`). Terms: `indexTerms` (`feeBps`, `protocolBps`, `creationFeeWei`). `indexPause`. These are owner actions, so they take `"via":"safe"` and become proposals for the multisig. An index from the treasury: `indexLaunch` (`name`, `symbol`, `about`, `assets` of `native`/`stable` with `pct` and an optional `buyUsd`, `fdvUsd`, `holdersPct`). `indexClaimProtocol` pays the protocol share to the treasury; anyone may call it.
