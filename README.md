# Ratchet

**Agentic Market-Making at its finest.** Ratchet is an agentic market-making solution that simultaneously manages multiple LP positions across Robinhood Chain and Elysium. Generated fees are used to buy back and burn **$RATCHET** while rewarding holders.

Today: an AI agent that provides liquidity to new tokens on **Robinhood Chain** and **Elysium** with treasury capital. Every trading fee its positions earn buys back **$RATCHET** and sends it to the burn address. Revenue comes from trading volume. The agent does not launch tokens; the index launchpad (below) lets visitors launch index tokens.

- **The agent** (`server/agent/`) runs one process per chain (`server/worker.ts`).
  - It reads that chain's Uniswap v4 PoolManager block by block and screens every new pool.
  - It opens and closes positions and collects fees.
  - On the $RATCHET chain (Robinhood Chain), it also runs the buyback.
- **The server** (`server/index.ts`, `server/hub.ts`) starts the chain processes and merges their state into `/api/state`. It also serves the dashboard and relays the chat.
- **The dashboard** (`src/`) shows that state. It has an "Ask the agent" chat that answers from it with read-only tools.
- **Explore** (`server/pools/`, `/#/explore`) is a pool finder for both chains. It lists every pool that traded in the last 24 hours, replays liquidity ranges over each pool's real swaps, and shows the Ratchet Picks. Visitors can deposit and withdraw from their own wallet. See [docs/POOLS.md](docs/POOLS.md).
- **The fleet** (`server/pools/fleet.ts`, `/#/fleet`) runs six paper agents per chain, each with its own mandate for which pools to provide to, how wide to go and when to leave. Each position is measured forward on the pool's real swaps. It sends nothing. See [docs/POOLS.md](docs/POOLS.md#the-agent-fleet-serverpoolsfleetts-fleet).
- **Indexes** (`contracts/BellowsIndex.sol`, `server/indexes/`, `/#/indexes`) is a launchpad for index tokens: one token, one Uniswap v4 pool per asset, locked liquidity, and a 1% fee shared with holders. Live on Robinhood Chain and Elysium. See [docs/INDEXES.md](docs/INDEXES.md).

The project was called Bellows for a while. Contracts deployed under that name keep it (`BellowsPropAMM`, `BellowsIndex*`): renaming them would change their bytecode and so their CREATE2 addresses. The same goes for the first index, Bellows Core, and the tag the prop AMM operator key is derived from.

## Modes

| `AGENT_MODE` | What happens |
|---|---|
| `paper` (default) | The agent reads the chain and makes every decision as it would live. Each entry is simulated in full on current chain state (`eth_simulateV1`): the buy, the approvals and the mint. Exits are booked from exact pool math and router quotes. Nothing is signed, by the agent or by anything else on that chain: the prop AMM runs in shadow and the pool arbitrage is off. |
| `live` | Same decisions. Each transaction is simulated on current state just before it is signed; a step that would revert is never sent. Positions are real Uniswap v4 NFTs owned by the treasury wallet. |

The mode can differ per chain (`AGENT_MODE_ELYSIUM=paper` while Robinhood Chain is live). Live mode is refused, and the chain stays in paper, if any of these fail:

- the key matches `TREASURY_ADDRESS`;
- the RPC is on the right chain;
- the RPC can simulate transactions.

An RPC that does not answer at startup is not a failure: the agent waits for it and tries again (5 s, then up to a minute apart). If live is refused while the saved books are live, the chain does not drop to paper: it halts, keeps the live books and their open positions untouched, and trades nothing until the cause is fixed and the server restarts.

The status bar on every page shows each chain's mode, caps and any refusal. Switching a chain between paper and live, or to another wallet, archives its old books and starts new ones. Paper positions and paper fees never reach a real wallet.

A redeploy sends SIGTERM. Each agent then starts no new tick, lets the step it is on finish (a send waits for its receipt) for up to 30 seconds, and saves its books. `railway.json` gives the old deploy 40 seconds (`drainingSeconds`) before Railway stops it.

## What the agent does

1. **Watch.** It reads every `Initialize`, `Swap` and `ModifyLiquidity` event on each chain's v4 PoolManager. It tracks hookless pools against the gas coin: TOKEN/ETH at 1% on Robinhood Chain, and TOKEN/HYPE at 0.5% and 1% on Elysium. Liquidity is rebuilt from the position ranges, so a pull is seen in the block it happens.
2. **Screen.** It watches each pool for 30 minutes, then applies the six gates:
   - Contract checks: no proxy, no mint, no owner powers.
   - No transfer tax.
   - A real buy and then sell, simulated through the Universal Router.
   - Launch liquidity locked or burned: at most 25% of it may sit in NFTs held by plain wallets. The four largest adds are traced to their NFT; smaller adds count as pullable. Liquidity added by a contract, or held by one, counts as locked, so a launchpad that locks through its own contract passes; a wallet that adds through a contract it controls is not caught.
   - The creator has never pulled a pool.
   - Enough exit liquidity.
   Survivors get a 0–100 score from volume, holders, buyer flow, depth and projected fee yield.
3. **Review.** If `ANTHROPIC_API_KEY` is set, Claude reviews each candidate before entry. It can veto; it cannot loosen a rule or move funds.
4. **Provide.** A launch-stage token with a score of 76 or more gets an up-only range: the agent buys a little supply and places it in rungs above the price, so the pool sells it into the gas coin as the price climbs. Other tokens get a two-sided range. Positions are sized by score, under hard dollar caps per chain. A new token gets at most 10% of the treasury's real value (idle coin, wallet dollars and every position), and new tokens together at most 30%.
   - **Ratchet Picks.** The agent also provides to established pools from the Ratchet Picks (below) when the replay of their real swaps says provide, with high confidence, in a range narrower than full that beat holding even on its bad days. It must be a Uniswap v4 pool with the gas coin on one side and no hook. The chain's stablecoin is left out while the pool arbitrage trades it from the same wallet. Today that is HYPE/KNTQ on Elysium. Picks that pair a token with the stablecoin instead, like SPY/USDG on Robinhood Chain, are taken with the treasury's dollars by the dollar picks (docs/POOLS.md). It opens the replay's range around the price, re-centres after the replay's time out of range (in either direction, swapping only the difference to the new mix), follows the latest replay when it re-centres, and leaves when the replay turns to avoid or the stop loss hits. Each position takes up to `MAX_POSITION_USD`. Fees join the buyback like any other position's. `AGENT_PICKS=off` stops new pick positions.
5. **Exit.** A position is closed on any of these: the launch liquidity is pulled, the price falls 70% under entry, the stop loss, a score under 45, volume under the floor, too long below the range, a fee yield under the floor, or no fill within 48h for up-only.
   - The burn that removes the liquidity sets minimum amounts: what the position would return if the price moved `MAX_SLIPPAGE_PCT` either way from the price just read. A burn that would get less reverts in simulation, is not sent, and is tried again next tick.
   - Tokens that do not sell (on an exit, or in the sell-back after a failed entry) are not forgotten. They wait in the books as leftovers, and every tick retries those that are due: 10 minutes after a failure, doubling up to twice a day. A sale credits the exit value of the position they came from, and the fee share joins the buyback. After 8 failed sales the decision feed says so and an alert goes out.
6. **Burn.** Every 4 hours each chain collects its fees and sells any fee tokens for its gas coin.
   - **Robinhood Chain:** the ETH buys $RATCHET, which goes to `0x…dEaD` in the same transaction. $RATCHET is `0x1eC194f06bbafC3E815464D2ADDE3647C84679e6` (recorded in `src/lib/token.ts`).
   - **Elysium:** the HYPE fees wait in Elysium's fee vault, kept apart from the principal, until you bridge them (below).

## Deploy on Railway

1. **The treasury wallets** are new wallets used for nothing else, one per chain. Fund each with no more than its cap, plus a little for gas:
   - Robinhood Chain: `0x0fc06eAC1eA156A56d3018bf59b6a408e9642844`, holding ETH;
   - Elysium: `0x0736eBC48D32EECC3126B614528b1D5E59b5770a`, holding HYPE on Elysium (chain 99901, not HyperEVM).
   Set each wallet's key with the chain suffix: `TREASURY_PRIVATE_KEY_ROBINHOOD` and `TREASURY_PRIVATE_KEY_ELYSIUM`.
2. **Create a Railway service from this repository.** `railway.json` builds the `Dockerfile`, runs **one replica** and checks `/api/health`. One replica only: two copies with one key would race each other.
3. **Add a volume mounted at `/data`.** Each chain keeps its books in `/data/<chain>/`. Without it every deploy starts the history over: pools judged, the decision feed, positions, and the prop AMM and arbitrage books. It also stops two copies overlapping during a deploy. In the Railway project press Ctrl+K (⌘K on a Mac) or right-click the canvas, choose **Volume**, pick this service and set the mount path to `/data`.
4. **Set the variables** below. Never commit the private key or paste it anywhere else.
5. **Deploy in paper mode first** (the default) and watch the decision feed. Then set `AGENT_MODE=live` (or one chain at a time with `AGENT_MODE_ROBINHOOD` / `AGENT_MODE_ELYSIUM`) and redeploy.
6. **$RATCHET is live on QHooks** (`0x1eC194f06bbafC3E815464D2ADDE3647C84679e6`, recorded in `src/lib/token.ts`; `RATCHET_ADDRESS` overrides it). `CHAIN=robinhood npm run buyback-test` checks the buyback against its real pool: it finds the pool the agent uses (QHooks hook included) and simulates one buy-and-burn, spending nothing.

### Staying online through deploys

A deploy restarts the server, which takes about a minute. Three things keep the dashboard up meanwhile:

- **The health check waits for data.** `/api/health` answers 503 until every chain's agent has reported once (at most 100 s), so Railway does not route traffic to a server with nothing to show. While starting, `/api/state` and `/api/propamm` also answer 503 instead of empty figures. Its `build` field gives the running commit, the process start time and the volume path: after a deploy the commit and start time change while the saved cycle, events and books carry on.
- **The browser keeps the last figures.** It shows them with their time and a "Reconnecting" notice, and calls the agent offline only after 3 minutes without an answer.
- **A service worker** (`public/sw.js`) opens the page even when the server is down. It always tries the network first, so a live server is always what you see.

### Monitoring

- `/api/health` is Railway's deploy check: 200 once every chain's agent has reported.
- `/api/health?strict` is for an uptime monitor (UptimeRobot, Better Stack and the like): it also answers 503 while any agent is stale, refuses live mode, keeps erroring, holds unsold tokens or its prop AMM reports an error. Its `problems` field says which.
- With `ALERT_WEBHOOK_URL` set, the server posts the same problems to Slack or Discord itself, once each, and says when each clears.

Two guards stop the agent rather than let its books drift from the chain:

- **A transaction with no receipt** (none within 3 minutes) is not taken as unsent. Its hash is kept with the books, and the agent sends nothing else until it lands, reverts, is replaced or is dropped. The outcome goes to the activity feed, and `unsettled` in the health shows it meanwhile. A buyback whose swap has no receipt counts its fees as spent, so they are never spent twice.
- **Reconciliation.** On the first tick after a start, and every 30 ticks, the agent compares the treasury's PositionManager NFTs with the positions the books list as open. If the treasury holds one the books don't know, or the books list one the treasury no longer holds, the agent opens no new positions until the two agree; exits keep running. Health reports it as `reconcile`.

### One wallet, three strategies

On each chain the agent, the pool arbitrage and the owner actions sign with the same treasury key, in the same process. They take turns: each holds the agent's lock while it sends, so two transactions never race for one nonce. The prop AMM signs its quotes with its own operator key.

### Variables

A variable without a suffix applies to both chains. Add `_ROBINHOOD` or `_ELYSIUM` to set it for one chain only (for example `MAX_TOTAL_USD_ELYSIUM=1000`).

| Variable | Required | Default | What it does |
|---|---|---|---|
| `TREASURY_PRIVATE_KEY_ROBINHOOD` / `_ELYSIUM` | live | — | Key of each chain's treasury wallet. Without a suffix, one key serves both chains. With or without `0x`. |
| `TREASURY_ADDRESS_ROBINHOOD` / `_ELYSIUM` | recommended | — | `0x0fc0…2844` and `0x0736…770a`. Live mode is refused on a chain whose key belongs to another address. |
| `AGENT_MODE` | | `paper` | `live` to sign and send transactions. |
| `AGENT_CHAINS` | | `robinhood,elysium` | Which chains to run. |
| `ANTHROPIC_API_KEY` | recommended | — | Turns on the entry review and the chat. |
| `ADMIN_TOKEN` | recommended | — | Bearer token for `/api/admin` (16 characters minimum). Without it, admin is off. Wrong tokens are slowed down after 20 tries in 10 minutes from one address; the right token is never locked out. |
| `ADMIN_OWNER_ACTIONS` | | off | `on` lets the admin token *send* owner actions (below). Set it only while you need one, then remove it. |
| `TRUST_PROXY` | | `railway` on Railway, else `none` | Where per-IP limits read the caller's address: `railway` uses the X-Real-IP the edge sets (it overwrites a caller's own value); a number N trusts N proxies appending to X-Forwarded-For; `none` uses the connection. |
| `ALERT_WEBHOOK_URL` | recommended | — | A Slack or Discord incoming webhook. The server posts when an agent goes stale or refuses live mode (at once), when an agent error, a prop AMM error or unsold tokens last 3 minutes, and again when each clears. |
| `MAX_TOTAL_USD` | | `2000` per chain | Most the LP agent keeps in positions on a chain. The prop AMM and the pool arbitrage have their own limits (`PROPAMM_AUTO_FUND_USD`, `PROPAMM_TAKER_MAX_TRADE_USD`, the loss limits; see docs/PROPAMM.md). |
| `MAX_POSITION_USD` | | `250` | Hard cap per position. |
| `MIN_POSITION_USD` | | `10` on Robinhood Chain, `20` on Elysium | Smaller entries are skipped. |
| `RATCHET_ADDRESS` | no | `0x1eC1…79e6` | $RATCHET contract on Robinhood Chain (from `src/lib/token.ts`). |
| `RATCHET_POOL_ID` | | auto | v4 pool id to buy $RATCHET in. By default it is the deepest pool found. |
| `RATCHET_CHAIN` | | `robinhood` | The chain $RATCHET trades on; buybacks run there. The earlier `BELLOWS_ADDRESS`, `BELLOWS_POOL_ID` and `BELLOWS_CHAIN` names are still read. |
| `RPC_URL_ROBINHOOD` / `RPC_URL_ELYSIUM` | recommended | public RPCs | Dedicated RPCs. They must support `eth_simulateV1`. |
| `RPC_RPS` | | `8` | Requests per second to each RPC. |
| `PAUSED` | | `false` | Start with new entries paused. Exits and fee collection still run. |
| `TREASURY_START_USD` | | from wallet | Principal used for P&L, per chain. |
| `GAS_RESERVE` | | `0.002` ETH / `0.05` HYPE | Gas coin always left in the wallet. |
| `MAX_SLIPPAGE_PCT` | | `3` | Slippage bound on every swap. |
| `BUYBACK_MIN_ETH` / `BUYBACK_EVERY_HOURS` | | `0.002` / `4` | Buyback threshold and cadence. |
| `BUYBACK_SLIPPAGE_PCT` | | `1` | A buyback reverts if it would get this much less than its quote. |
| `BUYBACK_MAX_IMPACT_PCT` | | `1` | Each buyback is cut to move the $RATCHET price at most this much; the rest waits 15 minutes for the next one. |
| `BUYBACK_MAX_SPIKE_PCT` | | `10` | No buyback while $RATCHET is this much above the median of its last six hourly prices; it tries again in 15 minutes. |
| `ENABLE_RANGE` | | `true` | `false` restricts the agent to up-only launch entries. |
| `AGENT_PICKS` | | on | `off` stops new positions in the Ratchet Picks; open ones are still managed. |
| `BACKFILL_HOURS` | | `6` | How far back to read on the first start. |
| `DATA_DIR` | | `/data` in Docker | Where the books live. |
| `AGENT_DISABLED` | | `false` | Serve the site without running the agents. |
| `POOL_FINDER` | | on | `off` stops the Explore pool finder processes. They hold no keys. |
| `POOLS_RPC_RPS` | | `2` | Requests per second each pool finder makes to its chain's RPC, on top of the agent's. |
| `INDEX_LAUNCHER_<CHAIN>` | | found on chain | The index launcher on that chain. Unset: the one the treasury deployed (its address follows from the treasury); none yet: the Indexes page says it opens soon there. |
| `INDEX_LAUNCHER_BLOCK_<CHAIN>` | | found on chain | The block the launcher was deployed in. |

### Admin

All of these need `ADMIN_TOKEN`. Without `"chain"`, an action applies to every chain.

**Owner actions need a second step.** The actions that change what a contract allows or who runs it, or spend treasury money on something new (`indexDeploy`, `indexAsset`, `indexTerms`, `indexLaunch`, `propammDeploy`, `propammFund`, `propammLimits`, `propammSetOperator`, `safeCreate`, `safeHandOver`, `takerLive`, `ratchetLpOpen`, `ownLpApprove`, `ownLpOpen`, `ownLpCreatePool`, `ownLpResume`, `feesArrivedOverride`, `bridgeRefundBooked`, `bridgeClose`, `bridgeCapital`, `pickAdd`) only return their simulated plan with the token alone. Sending one (`"send": true`) also needs `ADMIN_OWNER_ACTIONS=on` in the deployment's variables, which only someone with access to the hosting account can set. The brakes stay on the token alone: pause, resume, `exit` (one position, `{"id":"rh-p403"}` as the site shows it; its pool is dropped so the agent does not re-enter), `exitAll`, `stopAll`, the prop AMM's pause and withdrawals, `ownLpClose` and `ownLpPause`, and pausing index launches. They only ever stop things or move money back to the treasury. Once the multisig owns a contract, its owner-only steps (the hook's withdrawals and unpause, pausing index launches) become proposals for the multisig's owners instead.

**The multisig.** Since 2026-12-10 the index launchers (both, on both chains) and the prop AMM hooks answer to a Safe, `0xB19DB3043423AC4A61001fe993deCF3a2d2b28d0` on both chains, whose owners must approve changes, 2 of 3, on the site's Multisig page (`/#/safe`). Owner actions then take `"via":"safe"` and become proposals; `safeExec` runs an approved one with the treasury paying the gas. The prop AMM's operator can still pause quoting at once. Details in [docs/MULTISIG.md](docs/MULTISIG.md).

Pause new entries; exits and fees keep running:

```bash
curl -X POST https://YOUR-APP/api/admin -H "Authorization: Bearer $ADMIN_TOKEN" -H "content-type: application/json" -d '{"action":"pause"}'
```

Resume:

```bash
curl -X POST https://YOUR-APP/api/admin -H "Authorization: Bearer $ADMIN_TOKEN" -H "content-type: application/json" -d '{"action":"resume"}'
```

Close every position and sell the tokens; this also pauses:

```bash
curl -X POST https://YOUR-APP/api/admin -H "Authorization: Bearer $ADMIN_TOKEN" -H "content-type: application/json" -d '{"action":"exitAll"}'
```

Emergency stop: the prop AMM cancels its live quote and stops, the pool arbitrage stops, and the agent opens nothing new. Open positions are kept and their exits still run. Without `"chain"` it stops every chain; it lasts until the server restarts (set `PROPAMM_MODE=off`, `PROPAMM_TAKER=off` and `PAUSED=true` to keep it after one; on Robinhood Chain both are off unless `PROPAMM_MODE_ROBINHOOD` or `PROPAMM_TAKER_ROBINHOOD` turns them on, so remove those or set them to `off`):

```bash
curl -X POST https://YOUR-APP/api/admin -H "Authorization: Bearer $ADMIN_TOKEN" -H "content-type: application/json" -d '{"action":"stopAll"}'
```

### Bridging Elysium fees to the burn

Elysium fees are paid in HYPE and $RATCHET trades on Robinhood Chain, so they cross a bridge by hand for now:

1. **Read Elysium's fee vault**, either on the Burn page or under `live.chains` in `/api/state`.
2. **Tell the agent you are taking that HYPE out,** so it does not count it as capital:

   ```bash
   curl -X POST https://YOUR-APP/api/admin -H "Authorization: Bearer $ADMIN_TOKEN" -H "content-type: application/json" -d '{"action":"feesSent","chain":"elysium","amount":1.5}'
   ```

3. **Bridge that HYPE** from the Elysium treasury wallet to ETH in the Robinhood Chain treasury wallet (`0x0fc0…2844`).
4. **Tell the Robinhood Chain agent how much ETH arrived.** It joins the fee vault and burns with the next buyback:

   ```bash
   curl -X POST https://YOUR-APP/api/admin -H "Authorization: Bearer $ADMIN_TOKEN" -H "content-type: application/json" -d '{"action":"feesArrived","chain":"robinhood","amount":0.06}'
   ```

Each step is logged in the decision feed.

The server can do step 1 to 3 itself through [Relay](https://relay.link): `bridgeFees` quotes a native HYPE-to-ETH transfer from the Elysium treasury to the Robinhood Chain treasury (both hard-coded; a quote that pays anyone else, sends another amount, needs more than one deposit or loses more than 10% is refused) and takes the amount out of the fee vault once it is sent. Without `"send": true` it only quotes and simulates. Step 4 stays as above, with the amount that arrived. To burn the vault now instead of waiting for the next buyback window and the 0.002 ETH minimum, use `buybackNow`; the spike check, the 1% impact limit and the slippage limit still apply:

```bash
curl -X POST https://YOUR-APP/api/admin -H "Authorization: Bearer $ADMIN_TOKEN" -H "content-type: application/json" -d '{"action":"bridgeFees","chain":"elysium","args":{"send":true}}'
curl -X POST https://YOUR-APP/api/admin -H "Authorization: Bearer $ADMIN_TOKEN" -H "content-type: application/json" -d '{"action":"buybackNow","chain":"robinhood","args":{"send":true}}'
```

**Moving capital to a pick on Elysium.** Capital, not fees: the fee vault and the burn's books are never touched. `bridgeCapital` (chain `robinhood`, args `{"usd": 50}`) moves that much of the Robinhood Chain treasury's USDG, never the USDG another book keeps nor the dollar picks' fees waiting for the burn, to the Elysium treasury through Relay, paid there in HYPE (`"to": "usdc"` gives a plan only: nothing on Elysium would hold arriving USDC from the pool arbitrage). Without `"send": true` it returns a fresh quote, what goes in and comes out, Relay's guaranteed minimum, its fees and the gas in dollars, and the two transactions, simulated. A quote is refused unless it pays from one treasury to the other (both hard-coded), from chain 4663 to 99901, USDG in for exactly the amount, the coin asked out, an approval of exactly that amount whose spender is the deposit's target (Relay's depository), a deposit with no native coin that pays for the quoted Relay order, an order that pays only the Elysium treasury and refunds only to the two treasuries, a minimum of at least 99.5% of the quote (Relay is asked for 0.5% slippage) and fees of at most 1%. With `"send": true` it quotes again and, under the agent's lock, writes the move down as being sent before anything is broadcast, then sends the approval and the deposit. A deposit that reverts is not booked (the allowance is taken back). A second move is refused while one is still being sent or on its way, or within half an hour of the last, unless `"again": true`. The move stays pending until Relay's fill is seen on Elysium, then it is marked arrived with what that fill paid, or flagged for the owners if that is under Relay's minimum, over its quote, or cannot be measured (`{"check": true}` asks now; the tick asks every minute). A refund is booked with where it went. Before the send, the hub has the Elysium agent hold that many dollars of HYPE for the move (`capitalIncoming`, one hold per move, under its own key): the hold goes when Robinhood Chain surely sent nothing, or by itself when Relay refunds the move; when the answer is unclear it stays until an owner lets it go (`capitalIncoming {"release": true, "key": ...}`). Nothing spends it on its own. `pickAdd` (chain `elysium`, args `{"id": "ely-p73", "hype": 0.84}` or `{"usd": 50}`) then adds it to an open Ratchet Pick and re-centres the pick around the price at its width with everything it holds. Its plan shows the free HYPE (the wallet less the gas reserve, the fees waiting, every position's spare coin and the other books'), the new deposit and the re-centre (range, swap, costs in dollars). It is refused when the position is not an open pick, the agent is paused, the books and the chain disagree, or the amount is more than is free. The deposit and the holding baseline grow by the amount, so the added money is neither profit nor loss.

```bash
curl -X POST https://YOUR-APP/api/admin -H "Authorization: Bearer $ADMIN_TOKEN" -H "content-type: application/json" -d '{"action":"bridgeCapital","chain":"robinhood","args":{"usd":50}}'
curl -X POST https://YOUR-APP/api/admin -H "Authorization: Bearer $ADMIN_TOKEN" -H "content-type: application/json" -d '{"action":"pickAdd","chain":"elysium","args":{"id":"ely-p73","hype":0.84}}'
```

## Prop AMM

The prop AMM runs in two phases.

**Phase 1, agent-managed own liquidity** (`server/ownlp/`). The agent holds its own ranges in plain Uniswap pools with no hook on Robinhood Chain and manages them by the rules in `server/ownlp/rules.ts`: size caps (25% of the treasury per pool, 1% of the pool's in-range liquidity, 40% in stock tokens, 10% on Elysium, 50% in all of Phase 1 for its first 14 days), a stop at -15% of the deposit or -5% against holding, a pause after 24 h out of range (an entry may set 12 h) and re-entry after 24 h only when the volume floor and the cost check (G2) pass, collection at $2 of fees or weekly with the fees turned into ETH for the burn (`propProfit` source `ownLp`), and a kill switch on the 7-day net. Two rules the owners set on 12 December 2026: an entry's swap may cost at most the pool's fee plus 0.3% against the pool's mid price (1.3% for a 1% pool), or there is no entry, and the cap is the swap's minimum output on chain; a pool the engine creates must start within 3% of the reference price, or there is no pool (checked before the send and again right after it, when a pool pushed further away has its range taken out at once). `OWNLP_MODE` is `paper` by default (every entry held on paper, marked on the real pool, nothing sent); `live` lets an owner open an approved position; a live position left open under `paper` or `off` keeps its brakes but gets no new money. Nothing opens live without `ownLpApprove` for that exact pool, capital and range and then `ownLpOpen` (or `ownLpCreatePool` for a new hookless pool, such as $RATCHET/ETH or $RATCHET/USDG). `npm run ownlp-rehearsal` runs the whole path live on a local fork of Robinhood Chain (163 checks in 19 steps, with the gas of each in dollars). Details and the runbook are in [docs/PROPAMM.md](docs/PROPAMM.md#phase-1-agent-managed-own-liquidity).

**Phase 2, own quotes through the hook.** Beside the agent, each chain runs a market maker that quotes its own bid and ask in a Uniswap v4 pool through a hook. It returns on Robinhood Chain once routers send swaps to the hook; until then it is off there by default, in the code (only `PROPAMM_MODE_ROBINHOOD` turns it on, so a lost setting cannot), the hook's coins stay parked in it and still count in the treasury, and the Elysium pool arbitrage keeps running. The Robinhood Chain pool arbitrage is off by default too (in watch, 57% of its trades would have reverted); only `PROPAMM_TAKER_ROBINHOOD` turns it on. It runs live: once the treasury can pay, the server deploys and funds its hook by itself, capped at $10 a side on Robinhood Chain and $20 on Elysium while it is being tested, and quotes in shadow (simulated fills, nothing sent) until then. After each start it makes a $1 test buy and sell with its own hook. `PROPAMM_MODE=shadow` keeps it simulated, and it never sends anything while the chain's `AGENT_MODE` is not `live`. On Elysium the hook gets no outside fills, so its coins move to a pool arbitrage instead. The treasury trades the 0.05% v3 pool back toward Binance's price whenever a swap leaves it further than the fee plus 5 bp, never below fair after gas. Every hour the new profit of both goes to the $RATCHET burn, and their capital stays in place. Activation, the safety design, the tests and the settings are in [docs/PROPAMM.md](docs/PROPAMM.md).

## Explore

The Explore page finds pools worth providing liquidity to on Robinhood Chain and Elysium.

- **The index.** One process per chain, separate from the agent and without keys, reads every Uniswap v3 and v4 swap of the last 24 hours.
- **Search.** Look up pools by token, with 24-hour volume, fees, depth and fee APR. Look-alike tokens and pools with warning signs are hidden by default.
- **Replay.** Opening a pool replays ranges of several widths over the last 3 or 7 days of its swaps. Fees, re-centring costs and gas are counted. The page says whether providing would have beaten holding, and with which range.
- **Ratchet Picks.** Pairs we chose: ETH/USDG and SPY/USDG on Robinhood Chain; HYPE/USDC, kHYPE/HYPE, HYPE/KNTQ and HYPE/UBTC on Elysium; and RATCHET/ETH once $RATCHET is live. Each is shown with the best pool and range from the replay.
- **Deposit and withdraw** with the visitor's own wallet, on Uniswap v4 pools without a hook. Every transaction is simulated on current state first.
- **The chat** can search pools, run a replay and list the picks.

The details are in [docs/POOLS.md](docs/POOLS.md).

## Indexes

Anyone can launch an index token from their wallet: 2 to 5 reviewed assets with weights, and a starting dollar value for the fixed supply of 1 billion tokens.

- **Pools.** Each asset gets a Uniswap v4 pool. The pool holds that asset's share of the tokens, single-sided from the launch price up. The liquidity is locked forever.
- **Fees.** The launcher is the hook of every index pool. It takes 1% of every trade in the asset. 30% goes to the treasury for $RATCHET buybacks: the live agent claims the gas-coin share by itself and adds it to the fee vault. The creator sets at launch how the rest splits between holders and the creator. Holders claim their part on the index page.
- **Trading.** Visitors buy and sell from their wallet through the Universal Router, with an exact quote and a simulation first.
- **Chat.** The agent can list indexes and read one.

**Status: live on both chains** (launcher `0xEca4C787d5473811dBd46D6c23ccEE4165B02ACC` on Robinhood Chain, `0xafb7F612D217DDf91BBB3135e197e7a74d39eacc` on Elysium; the first launchers, `0x200d…6acC` and `0xdFF1…6aCC`, hold Bellows Core, take no new launches and stay on the site). The contracts pass 113 simulated checks against the real PoolManager on both chains, plus an end-to-end run of the site's own transactions on a local fork. Both launchers on both chains are owned by the 2-of-3 multisig: owner actions (`indexAsset`, `indexTerms`, `indexPause`) take `"via":"safe"` and become proposals its owners approve. `indexClaimProtocol` pays the protocol share to the treasury and anyone may call it. Details, tests and the deploy steps are in [docs/INDEXES.md](docs/INDEXES.md).

## Develop

Node 22.18 or newer.

```bash
npm install
```

```bash
npm run server
```

```bash
npm run dev
```

```bash
CHAIN=elysium npm run selftest
```

CI (`.github/workflows/ci.yml`) runs on every push: the type-check, the build, the unit tests, the site smoke test, the strategy replay tests, a check that the contracts still compile to the committed bytecode (the deployed hooks' addresses depend on it), and the chain simulations (agent lifecycle on both chains, the prop AMM hook, the index launchpad). The simulations use public RPCs and sign nothing.

```bash
npm run typecheck
```

```bash
npm run unit-test
```

```bash
npm run build && npm run smoke-test
```

```bash
npm run pools-test
```

```bash
CHAIN=elysium npm run index-test
```

- `npm run server` starts both chain agents and the API on port 8787, in paper mode unless `AGENT_MODE=live`. It serves `dist/` after `npm run build`.
- `npm run dev` runs the dashboard with Vite and proxies `/api` to the server.
- `npm run unit-test` checks the agent's decisions with no chain (gates, score, sizing, every exit trigger), the buyback's size limit, which caller address the rate limits trust, which admin actions need the second step, and on a server it starts itself, that wrong admin tokens never lock out the right one.
- `npm run smoke-test` opens the built site in headless Chromium with no agents running: every page on a desktop and a phone screen, no script errors, nothing wider than the screen, and the app pages held behind "coming soon" until it opens. It uses the `playwright` dev dependency; run `npx playwright install chromium` once first.
- `npm run pools-test` checks the range replay against made-up swaps with known answers.
- `npm run index-test` runs the index launchpad contracts against the chain's real Uniswap v4 in `eth_simulateV1` (no signing): launch, trades in all directions, fee shares, claims and guards. `npm run index-compile` rebuilds them.
- `npm run selftest` finds an active pool on mainnet and simulates the full cycle on current state, without signing anything: buy, approvals, rungs and a range, collect, close and sell. Use `CHAIN=robinhood` or `CHAIN=elysium` to pick the chain. Both passed on mainnet state before this release.

| File | Role |
|---|---|
| `server/index.ts` | HTTP server: `/api/state`, `/api/health`, `/api/admin`, the chat relay and `dist/` |
| `server/hub.ts` | Starts one agent process per chain, restarts it if it dies, merges their state |
| `server/worker.ts` | One chain's agent process |
| `server/agent/config.ts` | Environment variables, per chain |
| `server/agent/chain.ts` | Chain definitions, addresses, rate-limited RPC, ABIs |
| `server/agent/v4.ts` | Universal Router and PositionManager encoding, quotes, simulation |
| `server/agent/math.ts` | Exact tick and liquidity math |
| `server/agent/market.ts` | Event ingestion, pool books, gas-coin price, liquidity and rug detection |
| `server/agent/checks.ts` | The on-chain gates |
| `server/agent/review.ts` | Claude entry review |
| `server/agent/trader.ts` | Opening, closing, collecting, selling, buy-and-burn |
| `server/agent/agent.ts` | The loop and every decision |
| `server/agent/view.ts` | One chain's state for the dashboard |
| `server/pools/worker.ts` | One chain's pool finder process (no keys) |
| `server/pools/directory.ts` | Every pool that traded in the last 24 hours, with hourly stats |
| `server/pools/strategy.ts` | The range replay: fees, re-centring, verdict |
| `server/pools/history.ts` | A pool's swaps over the last days, for the replay |
| `server/pools/service.ts` | Search, warning signs, replays and picks |
| `server/pools/picks.ts` | The Ratchet Picks pairs |
| `server/pools/fleet.ts`, `src/pages/Fleet.tsx` | The paper agent fleet and its leaderboard |
| `src/pages/Explore.tsx`, `src/pages/PoolReport.tsx` | The Explore pages |
| `src/lib/lp.ts`, `src/components/AddLiquidity.tsx` | Deposits and withdrawals with the visitor's wallet |
| `contracts/BellowsIndex.sol` | The index launchpad: launcher (Uniswap v4 hook), token factory, index token |
| `server/indexes/launcher.ts` | Their ABIs, CREATE2 addresses and pool keys |
| `server/indexes/service.ts` | Reads every index, its fees and its holders (in the pool finder process) |
| `server/indexes/admin.ts` | Owner actions from the treasury: deploy, assets, terms, pause, protocol payout |
| `server/indexes/test.ts` | The launchpad's simulation tests |
| `src/lib/indexMath.ts`, `src/lib/indexTx.ts` | Launch prices, exact trade quotes, and the launch, trade and claim calldata |
| `src/pages/Indexes.tsx`, `src/pages/IndexBuild.tsx`, `src/pages/IndexPage.tsx` | The Indexes pages |
| `src/components/TxFlow.tsx` | Simulate, then sign in the wallet |
| `src/lib/policy.ts` | The rulebook, shared by the agent and the dashboard |
| `src/lib/agentSpec.ts` | The chat agent's prompt and read-only tools |

### Contracts

| | Robinhood Chain (4663) | Elysium (99901) |
|---|---|---|
| Uniswap v4 PoolManager | `0x8366a39cc670b4001a1121b8f6a443a643e40951` | `0xE2e105d3F7209A9DA11f83cCf3E7398a753823F1` |
| PositionManager | `0x58daec3116aae6d93017baaea7749052e8a04fa7` | `0x1d1C51b9d07fD27d36412A2b66CC23D19Eb3E518` |
| StateView | `0xf3334192d15450cdd385c8b70e03f9a6bd9e673b` | `0x27eD73aE0652fdCf71d6793412A7525f32bE9dfE` |
| V4Quoter | `0x8dc178efb8111bb0973dd9d722ebeff267c98f94` | `0x379F556c5a748BD7Cc9baF0F7A344094Ac1814f5` |
| Universal Router | `0x8876789976decbfcbbbe364623c63652db8c0904` (2.1.1) | `0xA13f7611115752DEB2B13813BDDE16A5073e4b45` (2.1.2) |
| Permit2 | `0x000000000022D473030F116dDEE9F6B43aC78BA3` | same |
| Wrapped gas coin | WETH `0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73` | WHYPE `0xbA876237B0F021A6c6D852d6c26E107997cC5E81` |
| Price source | v3 WETH/USDG | v3 WHYPE/USDC `0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65` |

## Limits, plainly

- Only hookless pools against the gas coin are traded. On Elysium, most launches (about 86% of new pools) run through a launchpad hook, and those are not traded yet. QHooks pools on Robinhood Chain are not traded either. $RATCHET itself is bought in whatever pool it trades in, hooks included.
- Moving Elysium fees to the burn is manual: you bridge them and record each step.
- Attention on X is not measured yet; that factor's weight is spread over the others.
- Each chain's treasury is a hot key held by the server. The caps limit what is at stake; keep the wallet funded only up to them.
- Launches on both chains are rugged often. The gates catch most pulls before entry, and exits react to pulls within a tick. A pull in the same block as an entry can still cost that position.
- Nothing here is financial advice.
