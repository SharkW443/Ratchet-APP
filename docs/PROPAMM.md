# Prop AMM runbook

Ratchet quotes its own bid and ask in a Uniswap v4 pool. A hook (`contracts/BellowsPropAMM.sol`) fills every swap in that pool at the posted price instead of a curve; the agent server re-posts the price from Binance's live feed. The dashboard is at `/#/propamm`.

## Modes

| `PROPAMM_MODE` | What happens |
|---|---|
| `live` (default) | Quotes are posted to the deployed hook; fills come from the hook's events. With no hook yet the server runs in shadow and activates itself (below). Without a treasury key it stays in shadow and says why on the dashboard. |
| `shadow` | Nothing is sent. Every real swap in the chain's native/stablecoin pools is checked against the quote we would have had on chain, one posting delay late; when our price beats the trader's, the fill is booked against a simulated book. |
| `off` | The prop AMM does not run. |

The prop AMM and the pool arbitrage send transactions only on a chain whose agent is live (`AGENT_MODE=live`). On a paper chain `live` runs as `shadow` and the arbitrage is off.

Every variable also takes a chain suffix that wins over the bare name: `PROPAMM_MODE_ROBINHOOD`, `PROPAMM_MODE_ELYSIUM`.

## Automatic activation

In live mode with no hook, the server deploys and funds one by itself, once, as soon as the treasury can pay:

- **When.** Checked every minute. It needs a fresh Binance price and, beyond the agent's gas reserve and the deploy's gas, at least $5 to move. Until then the dashboard's "Going live" list says "waiting for funds" and names the treasury.
- **How much.** Up to `PROPAMM_AUTO_FUND_USD` of each currency: $10 on Robinhood Chain (that treasury also funds the LP agent) and $20 on Elysium, small while it is being tested. It also sends `PROPAMM_OPERATOR_GAS_USD` of gas to the operator. A side the treasury does not hold stays empty, and the quote is then one-sided.
- **Quote lifetime.** The hook is deployed with 60 s quotes (`PROPAMM_AUTO_MAX_AGE`), re-posted 10 s before they expire or when the price moves `PROPAMM_PUSH_BPS`, so a small book does not spend its edge on gas.
- **Once only.** An existing hook is never funded automatically, even after it is emptied. Refill it with `propammFund`.
- **Test trades.** Once live, once per hook, the treasury buys about $1 from the hook's ask and sells about $1 to its bid through Uniswap's Universal Router: the path a real trader takes. If the treasury has no stablecoin, it first swaps about $1.25 of the gas coin for some in the chain's public v4 pool. The spread it pays lands in the hook, so only gas is spent (cents). Each side waits for a fresh quote that has at least 30 s left. The fills show as "test" on the dashboard, and the "Going live" list shows the transactions. The results are saved with the book, so a deploy that keeps the storage volume does not trade again; a new hook or lost storage runs them once more. `PROPAMM_TEST_TRADE_USD=0` turns them off; `propammTestTrade` with `side` (`buy` or `sell`) and `usd` (at most 5) runs one by hand.
- **Switch.** The quoter restarts live on its own once the hook is funded. `PROPAMM_AUTO_DEPLOY=false` turns this off and leaves the manual steps below.

## Pool arbitrage (Elysium, Robinhood Chain)

The hook has had no outside fills: the routers do not find it. Meanwhile ordinary swaps push Elysium's public pools away from Binance's price, and nobody pushes them back for seconds. So on Elysium the treasury trades the public pool instead.

- **What it trades.** The wrapped-HYPE/USDC 0.05% Uniswap v3 pool, through the Universal Router.
- **When it trades.** Fair is Binance's price times Elysium's standing basis, the 10-minute median of the pools' price over Binance's (about 20–30 bp). When a swap leaves the pool more than its fee plus `PROPAMM_TAKER_EDGE_BPS` (5) from fair, the treasury trades it back to that distance.
- **Size and floor.** It trades at most `PROPAMM_TAKER_MAX_TRADE_USD` ($25) at a time. Each trade carries a minimum output that keeps it at or above fair after gas. If another trader closes the gap first, the swap reverts and costs only gas.
- **Inventory.** On its first start it moves the hook's coins back to the treasury (`PROPAMM_TAKER_USE_HOOK`). On that first start only, it wraps the HYPE above the gas reserve plus $2; HYPE sent to the treasury later is left for the LP agent. It lets the router spend wrapped HYPE and USDC through Permit2. The prop AMM then halts with no inventory; it is not refilled.
- **Stops.** It stops `PROPAMM_TAKER_MAX_LOSS_USD` ($1.50) down against holding the starting coins, gas included. It also stops after three reverts in a row (for 5 minutes), without a fresh Binance price, and when the pool is more than 3% from Binance.
- **Backtest.** 4-hour windows, December 2026: about $1.5–3 a day on $25, and $10–18 a day on $250. Gaps up and down were equally common.
- **Robinhood Chain.** Bots keep the 0.01% ETH/USDG pool within about 1 bp of Binance, so it trades the 0.05% v3 pool, which trails Binance by about a second. A 6-hour replay on exact block times (December 2026) found about 13 gaps an hour still open 0.7 s after they appeared: before any discount, about $4.5 a day on $25 trades. Live results on Elysium came to about a third of its replay, so expect about $1–2 a day. Gas is about $0.006 a trade.
  - **Watch first.** It starts in watch (`PROPAMM_TAKER=watch`): it reads the pool and Binance as it would live and, for each gap, works out the trade it would send and reads the pool again `PROPAMM_TAKER_WATCH_LATENCY_MS` (700 ms) later, when that trade would have landed. If the trade's minimum output would no longer be met, it counts as a revert. Nothing is sent.
  - **Going live by itself.** After `PROPAMM_TAKER_WATCH_MIN` (60) minutes it goes live once at least `PROPAMM_TAKER_WATCH_MIN_FILLS` (5) trades would have filled, no more reverted than filled, and the fills made money after gas (`PROPAMM_TAKER_AUTO_LIVE`, on).
  - **Its own book.** On its first live start it wraps `PROPAMM_TAKER_CAPITAL_USD` ($60) of the treasury's ETH, never more than what is free above the gas reserve, the ETH set aside for the burn and $3, and changes half into USDG through the same pool. It trades only that book and counts it apart, so the agent's ETH and the dollar picks' USDG in the same wallet are never traded or counted as its profit. The dollar picks leave its USDG alone.
  - **It checks with no call before sending** (`PROPAMM_TAKER_PRECHECK`, off there): gas is tiny and gaps close fast, and the minimum output still makes a late trade revert.
  - **Brakes.** Admin `takerWatch` (back to watch, and it stays there) and `takerOff`, both kept across restarts; `stopAll` stops it too. `takerLive` switches it on without waiting for the record; it is an owner action. `takerStatus` shows its view. Run `npm run taker-rehearsal` against a fork to see the whole path.
- **Dashboard.** The Elysium panel's "Pool arbitrage" block shows the pool against fair, the trades with their edge over fair, gas, and the result against holding.

## $RATCHET market making (Robinhood Chain)

The treasury makes the market in $RATCHET's own pool (WETH/RATCHET on QHooks, 3% fee). It runs Prop AMM style: the range stays next to the price, the fees go to the burn.

- **Opening.** Once, about a minute after a live start, it takes up to `PROPAMM_RATCHET_LP_USD` ($94) of the treasury's free ETH. The gas reserve and the ETH waiting for the buyback stay in the wallet. It wraps the ETH and buys the range's $RATCHET share in the pool, sized for the price after its own buy. Then it puts both coins in one range about ±`PROPAMM_RATCHET_LP_WIDTH_PCT` (30%) around the price. If any step fails, the coins come back to the treasury. It does not open again by itself after a close.
- **Fees.** Every `PROPAMM_RATCHET_LP_COLLECT_HOURS` (4) it collects them, once at least $0.50 is owed. The $RATCHET fees go to the dead address. The ETH fees are unwrapped and join the buyback, which burns $RATCHET too.
- **Re-centre.** If the price stays out of the range for `PROPAMM_RATCHET_LP_RECENTRE_MIN` (30) minutes, the range is taken out and set again next to the price on one side, without swapping. Above the range the position is all ETH, so it becomes bids just under the price. Below the range it is all $RATCHET, so it becomes asks just over the price.
- **Owner actions.** `ratchetLpStatus` shows the book. `ratchetLpClose` takes it out: ETH back unwrapped, $RATCHET kept in the treasury. It is a brake, so the token alone is enough. `ratchetLpOpen` with `usd` plans a new opening, and with `"send":true` it sends it; this is an owner action.
- **Rehearsal.** `npm run ratchet-lp-rehearsal` with `FORK_URL` set to an anvil fork of Robinhood Chain runs the whole path on a copy of the chain: opening, fees, burn, re-centre, close, no reopening after a restart.

## Choosing the next pools (scouts)

The first book quotes ETH against USDG, the chain's most competitive pair: its main pool charges well under 1 bp, so a router has no reason to send a swap to a book quoting about 10 bp. The next pools are chosen the way the LP agent chooses its pools: by scanning every busy pair and replaying the real swaps (`server/pools/propscout.ts`, in the pool finder's process; nothing is signed or sent).

- **The questions asked of every swap.** For each swap of the last two days, in every pool of a pair that carries at least 2% of its volume (up to six): what did the trader really pay against the fair price (the pool's fee, the price move the swap caused, and how far that pool sat from fair)? The fair price is the liquidity-weighted mean of the pair's pools' latest prices (a pool more than 15 minutes stale drops out). Then: did the trader pick about the cheapest pool there was (within 2 bp or a quarter, judged by each pool's fee, distance from fair and depth)? Flow that always goes to one pool, whatever it costs (an app that swaps there by default), would not come to us either, so only traders who shop by price count. For them, if our quote was cheaper by at least 1 bp, a router would have sent the swap to us. A sudden move can pick our quote off at a loss.
- **The paper book.** It starts with $250 of coins, half in each token, fills such swaps up to what it holds, and leans its prices toward the side it is short of. It is judged against simply holding its starting coins at the end price, so winning only the swaps that then move against it shows as a loss; about $1 a day of quote gas is taken off.
- **Honest spread.** Eight spreads (2 to 50 bp) are tried on the first day; the best one is then judged on the second day, which it was not chosen on. A pair is **open** when that second day made at least $0.50 after gas, the whole window made money at that spread, and at least 20 swaps a day would have come to us. **Watch** is profitable but not by enough; **skip** lost money, or has no outside price. A low average cost is not a reason to refuse: on a pair as busy as ETH/USDG, the few large swaps that move a pool's price pay far more than the average one.
- **The fair price in the replay.** For crypto pairs it is Binance's one-second price times the chain's standing basis (the 10-minute median of the pools' price over Binance's), exactly as the live quoter prices; our quote carries the price of 3 seconds earlier. Stock pairs are, for now, replayed on the pools' own prices: a live quote following the stock market would see moves sooner, so their result is the cautious case.
- **Outside price.** A live quote needs a price to follow: Binance for crypto (ETH, BTC, HYPE…), the stock price for tokenized US stocks and ETFs (only while their market is open), or a dollar stablecoin. Tokens of private companies have none and are skipped. A token counts only if Ratchet vouches for it or it carries at least 90% of its symbol's volume on the chain (fakes copy symbols, not volume).
- **Three scouts.** The *Stock scout* takes tokenized US stocks and ETFs against the dollar; the *Crypto scout* takes pairs Binance can price; the *Gap hunter* takes the best of what is left, crosses included. Each names its two best pairs.
- **Where to see it.** The Prop AMM page (`/#/propamm`) and `GET /api/pools/scouts`. The scan runs six minutes after start and every six hours. `PROPSCOUT_CAPITAL_USD` (250) and `PROPSCOUT_GAS_USD_DAY` (1) set the book's coins and its daily gas.
- **What it does not know.** Whether routers would find the pool (the replay assumes they send us every swap we would price better), how much more gas a hooked swap costs a router, and stock prices while their market is closed. Opening a pool is still a multisig decision.

## Profit to the burn

Every hour the agent moves the prop AMM's new profit into the $RATCHET buyback vault (`server/agent/propProfit.ts`), for the hook on Robinhood Chain and the pool arbitrage on Elysium alike.

- **What counts.** The smaller of two figures, both after all gas: what the trades made over the fair price at the time, and how far the book is ahead of simply holding its starting coins. A gain from the coin's price alone never counts, and trading profit does not count while the book is behind holding.
- **High-water mark.** Only profit past what the book already gave is due. A loss after a payout is never paid out again, and nothing given is taken back. A new book (a new hook, or the arbitrage starting over) counts from zero.
- **Where the money comes from.** The treasury sets the same amount of the native coin aside in its vault, as fees are; the hook's or the arbitrage's own coins stay where they are as its capital, so the capital grows with what it keeps. Deposits and withdrawals change the capital, not the profit. If the treasury holds too little native coin past its gas reserve and the fees already waiting, the payout waits for the next hour.
- **Then.** On Robinhood Chain it burns with the next buyback. Elysium's share waits in Elysium's vault until it is bridged, like its pool fees.
- **Limits.** At least $0.25 at a time; live books only; each payout is an event in the decision feed, and the Prop AMM page shows the total each book has given.
- **Getting the capital back.** The hook's coins answer to the multisig: `propammWithdraw` with `"via":"safe"` returns them to the treasury once two owners approve.

## Safety

The contract:

- **Quotes expire.** A quote is only tradable for `maxAge` seconds (60 for an automatic deploy, 20 for a manual one). If the server stops, nothing stale stays on chain.
- **Sizes are capped.** Each quote carries a size per side, capped by the owner's limits. It also respects a price band, a minimum spread and a maximum jump from the last live quote.
- **Only the owner can withdraw.** The inventory sits in the hook, and only the owner can take it out. Since 2026-12-10 the owner is the [multisig](MULTISIG.md): two of three owners must approve a withdrawal, a deposit, new limits, a new operator or an unpause. The operator key can post, cancel and pause, nothing else.
- **No outside liquidity.** Nobody else can add liquidity; the pool can only be opened by the owner.

The server:

- **Operator key.** The key that posts quotes is derived from the treasury key, so it survives a redeploy with no storage. It holds only gas.
- **Hook discovery.** The hook is found again at its deterministic address after a restart.
- **Jump guard.** On a price jump past the limit, the quote is cancelled and the server waits out the old one before posting the new price.
- **Halts.** Quoting stops on a 24-hour loss limit (`PROPAMM_MAX_LOSS_USD`, and at most `PROPAMM_MAX_LOSS_PCT` of the book: $1 for a $10 book), when Binance and the chain's pools disagree by more than 1.5%, without a Binance price for 5 s, when the hook is paused, and when the price leaves the hook's band.
- **Gas pacing.** Live, posting gas is held to `PROPAMM_GAS_BUDGET_PCT` (50%) of the daily loss limit, spread evenly. A small book posts less often and lets its quote lapse in between: a $10 book posts about every 6 minutes on Robinhood Chain. A live quote the price has run through by the half spread is replaced at once while the hour's budget lasts. Re-posting is triggered by the mid moving `PROPAMM_PUSH_BPS`, not by the fast-move widening.
- **Revert breaker.** Three quotes reverting on chain in a row pause posting for a minute.
- **Gas top-up.** The treasury refills the operator's gas when it runs low, at most 4 times a day.
- **Clean shutdown.** On shutdown (a redeploy sends SIGTERM) the live quote is cancelled first.
- **Simulated first.** Every owner action is simulated on current chain state first and only sent with `"send": true`.

## Tests

| Command | What it checks |
|---|---|
| `CHAIN=robinhood npm run propamm-hooktest` | The contract on a simulated copy of the chain (`eth_simulateV1`): deployment, access control, fills in all four directions, quote age, pause and cancel, withdrawals, Uniswap's V4Quoter and Universal Router. 132 checks on each chain. |
| `FORK_URL=http://127.0.0.1:8545 CHAIN=robinhood npm run propamm-rehearsal` | The whole live cycle on a local fork with the real admin actions and quoter. It covers deploy, fund, quoting, router trades booked as fills, the price-jump wait, pause, a restart with no stored files, gas top-up, the revert breaker, withdrawal and shutdown. 44 checks on each chain. Start the fork first, for example `npx hardhat node --fork https://rpc.mainnet.chain.robinhood.com` (any fork that answers `hardhat_setBalance` and `hardhat_setStorageAt`). |
| `… npm run propamm-rehearsal -- --auto` | Automatic activation on the fork: an empty treasury waits for funds, then deploys and funds the hook within the caps, goes live, makes its two test trades, books a trader's fill, and is not refilled after a withdrawal. On Robinhood Chain it funds the coin only, like the live treasury, so the test buy first gets stablecoin from the public pool. 27 checks on each chain. |
| `FORK_URL=… CHAIN=elysium npm run propamm-rehearsal -- --taker` | Pool arbitrage on the fork. The hook is activated, then emptied into the treasury; the coin is wrapped and the router approved. A trader pushes the v3 pool 0.6% up and 1.2% down. The treasury trades it back each time, every trade above fair after gas and within the size cap, ending ahead of holding. The loss limit halts and resumes it. 18 checks. |
| `CHAIN=robinhood npm run propamm-test -- 4` | Backtest: replays the last 4 hours of real swaps against simulated quotes. It sweeps the spread, the volatility widening and the re-quote threshold, and reports net dollars a day after hedging and gas. `PROPAMM_CACHE=file` reuses the loaded data. |
| `CHAIN=robinhood npm run propamm-shadow` | Shadow mode on its own, printing a status line every 10 s. |

## What the data says (4-hour windows, December 2026)

**Robinhood Chain (ETH)**

- **Volume:** about $26M a day, almost all in the 0.01% v3 pool.
- **Who trades:** about 90% of the dollars come from contracts that call the pools directly (arbitrage bots). The official Universal Router carries about 4%.
- **Best backtest:** a 10 bp quote, widened 4x on fast moves and re-quoted at 8 bp. That made roughly +$80 a day at 30 s and +$150 at 2 min, after about $29 a day of gas.
- **Small edge:** the result is thin and noisy. A tighter quote loses money to faster traders.

**Elysium (HYPE)**

- **Volume:** about $550k a day, mostly in the 0.3% v4 pool.
- **Who trades:** about 60% of it arrives through the official Universal Router, from about 160 distinct wallets per hour.
- **Best backtest:** a 40 bp quote made about $440 a day, 50 bp about $480. Fills stop around 80 bp.

**What the backtests assume.** They assume every swap our price beats would have come to our pool. That holds only if the routers and interfaces that build the swaps find the pool, and that has not been verified.

## Going live by hand

Only needed with `PROPAMM_AUTO_DEPLOY=false`, or to fund beyond the automatic caps. All admin calls go to `POST /api/admin` with `Authorization: Bearer $ADMIN_TOKEN`. Each one simulates first and returns the plan. Add `"send": true` to execute it.

```bash
curl -s -X POST "$URL/api/admin" -H "Authorization: Bearer $ADMIN_TOKEN" -H 'content-type: application/json' \
  -d '{"action":"propammStatus","chain":"elysium"}'
```

1. **Prerequisites.** A treasury key for the chain (`TREASURY_PRIVATE_KEY_<CHAIN>`) and a fresh `ADMIN_TOKEN`. A volume at `/data` is optional for the prop AMM but keeps the dashboard history across deploys.
2. **Deploy.** `{"action":"propammDeploy","chain":"elysium","args":{"send":true}}` deploys the hook, opens the pool at the fair price and sets the limits. Sizes are 1.5x `PROPAMM_SIZE_USD` and the price band is half to double the price. Gas is about 3.5M.
3. **Fund.** `{"action":"propammFund","chain":"elysium","args":{"nativeUsd":50,"stableUsd":50,"gasUsd":1,"send":true}}` keeps the treasury's gas reserve. Quotes never offer more than the hook holds.
4. **Go live.** The quoter switches to live by itself once the hook exists (`PROPAMM_MODE` is `live` by default). The dashboard's "Going live" list shows what is still missing.
5. **Watch it.** Check fills, markouts and profit against holding on `/#/propamm`.

Stopping:

- **Pause:** `propammPause` stops all swaps at once, and the server stops quoting.
- **Resume:** `propammUnpause` with `"via":"safe"` (the owner's, so the multisig's).
- **Return to shadow:** set `PROPAMM_MODE=shadow` (or `PROPAMM_MODE_ROBINHOOD=shadow` for one chain). The server cancels the live quote as it shuts down.
- **Withdraw:** `propammWithdraw` with `"via":"safe"` proposes to return everything to the treasury (or pass `nativeUsd` / `stableUsd` for part); it runs once two owners approve.
- **Unwrap:** `propammUnwrap` with `native` (an amount of wrapped HYPE) turns it back into HYPE in the treasury, for the LP agent.
- **Limits:** `propammLimits` with `maxSizeUsd`, `bandLow`, `bandHigh`, `minSpreadBps`, `maxJumpBps` or `maxAge`, and `"via":"safe"`, proposes new ones.
- **More inventory:** deposits are the owner's too. Send the coins to the multisig first (on Robinhood Chain: ETH and USDG `0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168`, about half each so it can quote both sides), then `propammFund` with `"via":"safe"` and `nativeUsd` / `stableUsd` (or `"all":true` for everything it holds) proposes the deposit from the multisig's own coins; it checks the multisig holds them. The quotes' gas and the profit set aside for the burn come from the treasury, so keep some ETH there too.

## Settings

| Variable | Default | Meaning |
|---|---|---|
| `PROPAMM_MODE` | `live` | `off`, `shadow` or `live`. |
| `PROPAMM_AUTO_DEPLOY` | `true` | Deploy and fund a hook automatically in live mode. |
| `PROPAMM_AUTO_FUND_USD` | 10 Robinhood · 20 Elysium | Most dollars of each currency the automatic funding moves. |
| `PROPAMM_TEST_TRADE_USD` | 1 | Size of the test buy and sell after each live start (0 turns them off, at most 5). |
| `PROPAMM_AUTO_MAX_AGE` | 60 | Quote lifetime written to an automatically deployed hook. |
| `PROPAMM_HOOK` | found automatically | The hook address, if you want to pin it. |
| `PROPAMM_OPERATOR_KEY` | derived from the treasury key | A separate operator key, if you prefer one (then run `propammSetOperator`). |
| `PROPAMM_HALF_SPREAD_BPS` | 10 Robinhood · 40 Elysium | Distance from fair to the bid and to the ask. |
| `PROPAMM_VOL_MULT` | 4 Robinhood · 1 Elysium | The side a fast move runs toward widens by this many times the last 3 s move. |
| `PROPAMM_PUSH_BPS` | 8 | Re-post when the mid moves this much. |
| `PROPAMM_GAS_BUDGET_PCT` | 50 | Live: share of the daily loss limit the quoter may spend on gas, spread evenly over the day. |
| `PROPAMM_HEARTBEAT` | 14 | Re-post after this many seconds regardless (live: or 10 s before the hook's quote lifetime ends, whichever is later). |
| `PROPAMM_MAX_AGE` | 20 | Seconds a quote stays tradable, written to the hook by a manual deploy. |
| `PROPAMM_SIZE_USD` | 2000 | Most dollars a side per quote. |
| `PROPAMM_SKEW_BPS` | 5 · 25 | Lean against inventory at full imbalance. |
| `PROPAMM_MAX_LOSS_USD` | 25 | Stop after losing this much in 24 h, gas included. |
| `PROPAMM_MAX_LOSS_PCT` | 10 | …or this share of the book, if less (never under $1). |
| `PROPAMM_MAX_DEVIATION_PCT` | 1.5 | Stop when Binance and the chain's pools disagree by more. |
| `PROPAMM_TAKER` | `live` Elysium · `watch` Robinhood | Pool arbitrage: `live`, `watch` (records what it would trade, sends nothing, goes live once the record passes) or `off`. |
| `PROPAMM_TAKER_WATCH_MIN` | 60 | Minutes of watching before it may go live. |
| `PROPAMM_TAKER_WATCH_MIN_FILLS` | 5 | Trades that must have filled in watch before it goes live. |
| `PROPAMM_TAKER_WATCH_LATENCY_MS` | 700 | In watch, how long after a gap the pool is read again, as the trade would land. |
| `PROPAMM_TAKER_AUTO_LIVE` | `true` | Go live by itself once the watch record passes. |
| `PROPAMM_TAKER_CAPITAL_USD` | 0 Elysium · 60 Robinhood | A book of its own made from the native coin; 0 trades the wallet's whole wrapped coin and stablecoin. |
| `PROPAMM_TAKER_BASIS_FEE` | 0 Elysium · 100 Robinhood | Fee tier of a busier pool whose price joins the basis to Binance. |
| `PROPAMM_TAKER_PRECHECK` | `true` Elysium · `false` Robinhood | Check each trade with a call before sending it. |
| `PROPAMM_TAKER_POOL_FEE` | 500 | Fee tier of the v3 pool it trades (500 = 0.05%). |
| `PROPAMM_TAKER_EDGE_BPS` | 5 | Trade when the pool is further from fair than its fee plus this. |
| `PROPAMM_TAKER_MAX_TRADE_USD` | 25 | Most dollars a trade. |
| `PROPAMM_TAKER_MAX_LOSS_USD` | 1.5 | Stop this far down against holding, gas included. |
| `PROPAMM_TAKER_USE_HOOK` | `true` | Move the prop AMM hook's coins to the treasury for the arbitrage. |
| `PROPAMM_OPERATOR_GAS_USD` | 1 | Gas the treasury sends the operator when it runs low. |
| `PROPAMM_SHADOW_CAPITAL_USD` | 20000 | Shadow mode's simulated book. |
| `PROPAMM_LATENCY_MS` | 1000 | Shadow mode's assumed posting delay. |
| `PROPAMM_RATCHET_LP_USD` | 94 on Robinhood Chain, live | ETH the $RATCHET market making opens with (0 turns it off). |
| `PROPAMM_RATCHET_LP_WIDTH_PCT` | 30 | Range either side of the price. |
| `PROPAMM_RATCHET_LP_RECENTRE_MIN` | 30 | Minutes out of the range before it is set again next to the price. |
| `PROPAMM_RATCHET_LP_COLLECT_HOURS` | 4 | Hours between fee collections. |
