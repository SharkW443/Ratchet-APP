# Explore: pool finder and Ratchet Picks

The Explore page (`/#/explore`) helps a visitor find a pool worth providing liquidity to on Robinhood Chain or Elysium, check what range would have worked there, and deposit from their own wallet.

- **Find a pool.** Every Uniswap pool that traded in the last 24 hours on the chain:
  - Uniswap v4 pools, all of which live in the PoolManager;
  - Uniswap v3 pools of the canonical factory.
  Search by token symbol or address, and optionally by the token it is paired with.
- **Replay.** Open a pool to replay liquidity ranges over its real swaps of the last 3 or 7 days. The page says whether providing would have beaten holding the two tokens, and which range did best.
- **Ratchet Picks.** Pairs chosen by hand per chain, each shown with the pool and range the replay picked, among the pools a wallet can deposit into from the site. They refresh every two hours.
- **Deposit and withdraw.** Use the visitor's own wallet. This works only on Uniswap v4 pools without a hook. Every transaction is simulated first.
- **The agent provides to them.** Each agent gets its chain's picks every 5 minutes and opens a position in the ones the replay rates provide with high confidence (see the README, step 4). `npm run picks-rehearsal` runs the whole cycle on a fork: entry, a re-centre after a trader pushes the price out, and the exit when the pick turns to avoid (`--paper` for paper books; `--flaky` puts a node in front that refuses some transactions, loses the reply to others and fails some receipt polls, and the checks must still pass with nothing sent twice). Live, each transaction is signed once and broadcast again when the node drops the request, and an entry that failed on a node error is tried again after 5 minutes instead of 30.
- **Ask the agent.** The chat can search pools (`search_pools`), run a replay (`get_pool_strategy`) and list the picks (`get_ratchet_picks`).

## How it works

One pool finder process runs per chain (`server/pools/worker.ts`), started by the web server next to that chain's agent.

- **Separate process.** The pool finder reads a lot of logs and replays strategies, and that must not slow the agents' trading.
- **No keys.** The process is started without any key or token: it reads public chain data only and never sends a transaction.
- **RPC budget.** It makes `POOLS_RPC_RPS` requests a second (default 2), separate from the agents' `RPC_RPS`.

### The directory (`server/pools/directory.ts`)

- **Reading the logs.**
  - One `eth_getLogs` query reads both swap signatures. It keeps v4 swaps from the PoolManager, and v3 swaps from pools whose `factory()` is the canonical v3 factory.
  - Each query is sized to about 4,000 logs. Robinhood Chain answers at most 10,000 a query, and Elysium refuses large answers.
- **Startup.**
  - It reads the last 10 minutes, then fills in the rest of the day one hour at a time, newest first. A busy chain's list is useful within a minute, and the whole day takes 10 to 15 minutes.
  - With a volume on `/data`, it saves itself every 10 minutes and picks up where it stopped.
- **Hourly figures per pool.** For each pool it keeps:
  - the swap count;
  - the amounts paid in, and the fees within them;
  - the fees per unit of active liquidity: Σ fee / L, with L the active liquidity after each swap;
  - the price's first, last, high and low.

  The fees per unit of liquidity are exactly what one unit of in-range liquidity earned. They give the fee APR of any range: the fees per unit, divided by what one unit of liquidity holds in that range at today's price.
- **Pool keys.**
  - v4 pool keys come from `PositionManager.poolKeys`. A pool the PositionManager never added liquidity to has no public key and is left out.
  - v3 pools are read from the pool contract.
- **Dollar prices.**
  - The stablecoin (USDG on Robinhood Chain, USDC on Elysium) is $1.
  - The gas coin is priced from its busiest stablecoin pool.
  - Every other token is priced through the busiest pool that already has one priced side.
- **Verified tokens.** Only the gas coin, its wrapped form, the stablecoin and the tokens in Ratchet Picks count as verified. Anyone can deploy a token called USDC: Elysium has several, and Robinhood Chain has dozens of fake USDGs. Search results mark each token as verified or not. When a searched symbol belongs to a verified token, the search matches that token only. A token address always matches exactly, and `all=1` matches every token of that symbol.
- **Warning signs.** A pool is hidden from search unless `risky=1` (the "Show them" link) when it has any of these:
  - a fixed fee above 2%: Robinhood Chain has pools at 15% to 70% whose fees are mostly their own wash trading;
  - a price that swung more than 100% high to low in the last 24 hours;
  - less than $500 of liquidity within 2% of the price;
  - no verified token on either side.

  A pool with warning signs shows them on its page, and deposits into it are off. Withdrawing from a position there still works.
- **Untrusted names.** Token names and symbols are cut down to printable ASCII before they reach a page or the chat agent.

### The replay (`server/pools/strategy.ts`, `server/pools/history.ts`)

- **Loading history.** A pool's swaps for the period are read on request, one pool at a time, and topped up on the next request. For each swap the replay keeps:
  - its time;
  - the price after it;
  - the active liquidity;
  - the fee paid, in each token.
- **What a candidate earns.**
  - A candidate position takes its share of each swap's fee while the price is in its range. The share is l / (L + l), where l is its liquidity and L the pool's.
  - Its tokens follow the Uniswap curve.
  - A position that re-centres closes, swaps to the new mix and reopens. It pays the pool fee on the part swapped, 0.05% slippage and the current gas for three transactions.
- **Candidates.**
  - Widths: ±0.5% to ±50%, snapped to the pool's tick spacing. Pairs that move under 1% a day also try ±0.05% to ±0.25%.
  - Each width either never re-centres, or re-centres after 15 minutes, 1 hour or 6 hours out of range.
  - Full range is a candidate too.
- **Judged by day.** Every candidate runs over each 24-hour window, one starting every 6 hours. Each window is measured against holding the two tokens. The best candidate is the one whose 25th-percentile day was best: its bad days were least bad.
- **Verdict.**
  - `provide` when that 25th-percentile day beat holding, or when the median did and most days beat holding. The median day must also beat holding by at least 0.005%, about 2% a year: a range that only matches holding is no reason to take the risk.
  - `avoid` when holding did better, or about as well.
  - `thin` under 200 swaps.
- **Out-of-sample check.** The pick is also made on the windows of the first 60% of the period alone, then tested on the later windows. The page says whether the same range kept working.
- **Confidence.**
  - High needs a `provide` verdict, a passing out-of-sample check, 2,000 swaps, 16 windows and a median day at least 0.02% better than holding (about 7% a year).
  - Medium needs the verdict plus either the check or 8 windows.
  - Anything else is low.
- **Size.** The default position is $1,000. A larger one takes a larger share and earns a little less per dollar.

What the replay does not see:

- other liquidity providers reacting to yours;
- just-in-time liquidity;
- hooks that take their own fee.

Its figures are past results, not a forecast.

### Deposits from a wallet (`src/lib/lp.ts`, `src/components/AddLiquidity.tsx`)

Deposits are offered only:

- for Uniswap v4 pools without a hook, since a hook runs its own code on every swap;
- when the pool shows no warning signs;
- when the replay says `provide`.

A deposit goes like this:

1. **The range.** It is the replay's best range, re-centred on the live price read from StateView.
2. **The amounts.** They come from the dollar amount the visitor enters. Each token's maximum is 1% above its amount.
3. **Approvals.** Each token is approved for the exact amount only: the token to Permit2, then Permit2 to the PositionManager for 30 days.
4. **The deposit.** `MINT_POSITION` and `SETTLE_PAIR`, plus `SWEEP` when the pool holds the gas coin, so the excess comes back in the same transaction.
5. **The simulation.** The whole sequence is simulated on the server with `eth_simulateV1` on current state, as the visitor's address. Only if every step passes does the wallet ask for signatures, one transaction at a time.

The position NFT is the visitor's. This browser remembers its id, and any v4 app can manage it. "Withdraw and close" burns the position and takes both tokens and the fees in one transaction (`BURN_POSITION` + `TAKE_PAIR`). That transaction is simulated first, with a minimum of 99% of what the position holds at the live price.

### Dollar picks (`server/agent/dollarPicks.ts`, `server/agent/dollarRules.ts`)

The main agent only takes pools against the chain's gas coin. Some of the best picks pair a token with a stablecoin instead, like SPY/USDG on Robinhood Chain. The dollar picks put the treasury's stablecoin to work in those. They run inside each chain's agent, live only, and share its transaction lock.

- **Which picks.** A pick qualifies when it is a v4 pool without a hook or a dynamic fee, with the chain's stablecoin on one side and no gas coin, and its latest replay says `provide` with high confidence, a range and a score above zero. The picks come from the pool finder through the hub, at most 6 hours old.
- **How much.** Up to `DOLLAR_PICKS_MAX_USD` a position ($250, and never more than the agent's own position cap), two positions at most, at least $20. The treasury keeps `DOLLAR_PICKS_KEEP_NATIVE_PCT` (30%) of its value in the gas coin, and never less than the gas it needs. Stablecoin is used first; when there is not enough, the spare gas coin is changed into dollars in the best public pool.
- **Entry.** It swaps only the difference needed in the pick's pool, then mints the replay's range around the live price, with 99.5% of the liquidity the amounts allow. Every step is simulated first. Spends are measured from balances, and what was not used stays counted as that position's.
- **Re-centring.** When the replay's range has a rule, after that many seconds out of range. When it is never rebalanced, after an hour out of range and only if the range is at least a day old.
- **Exit.** When the pick's replay turns to `avoid`, when the position is worth 10% less than the dollars put in, or when an owner asks (`dollarExit`). The position is burned with minimums 1% under the live price, and the token is sold back into dollars. A token left in the wallet above what the treasury held before is sold again later, with a pause after each failure.
- **The burn.** Fees earned count as profit and go to the burn like the agent's own.
- **Beside the pool arbitrage.** Where the arbitrage trades the wallet's whole stablecoin (Elysium) the dollar picks are off. Where it has a book of its own (Robinhood Chain) they run beside it and leave its dollars alone.
- **Storage.** The book is `dollar-picks.json` in the chain's data folder. A position whose mint was sent but not confirmed is found again after a restart from the treasury's NFTs.

`npm run dollar-rehearsal` runs it on a fork of Robinhood Chain with a test key: entry from dollars and the gas coin, a $30,000 push out of range and the re-centre, the exit when the pick turns to `avoid`, a new entry, and an owner's exit.

### The agent fleet (`server/pools/fleet.ts`, `/#/fleet`)

Six paper agents per chain, each with its own mandate, run in the pool finder's process. They hold no keys and send nothing.

| Agent | Pools it looks at | Range it takes | It leaves when |
|---|---|---|---|
| Anchor | Ratchet Picks the replay rates `provide` with high confidence | the replay's best | it trails holding by 3% of its deposit |
| Sniper | Ratchet Picks | the tightest range that beat holding in at least half of the day-long windows | it trails holding by 2%, or another choice ranks first at its 24-hour review |
| Wide Net | the 4 busiest pools | the widest range with a median at or above holding | it trails holding by 5% |
| Fee Hunter | the 4 pools with the highest fee yield | the range with the highest fee APR | it trails holding by 3%, or another choice ranks first at its 12-hour review |
| Peg Keeper | the 3 pools with the most fees among those whose price moved under 1.5% in 24 hours | the tightest range that beat holding | it trails holding by 1.5% |
| Rotator | the 4 busiest pools | the replay's best | it trails holding by 3%, or another choice ranks first at its 6-hour review |

- **Candidates.** Pools outside the picks must take deposits from the site (v4, no hook, no warning signs) and have at least $5,000 of 24-hour volume and $2,000 of depth within 2%. A candidate is entered only when its replay (3 days, or the pick's 7) says `provide` with the mandate's minimum confidence: high for Anchor, low for Fee Hunter, medium for the rest.
- **Spreading out.** A pool another agent already holds scores 15% lower.
- **Reviews.** At a time review the agent ranks its candidates again. If the same pool and range still come first it stays and pays nothing.
- **Leaving.** Agents in a Ratchet Pick also leave when the pick's latest replay says `avoid`. An agent that leaves a pool on a loss stays out of it for a day.
- **Measuring.** Each agent starts with $1,000. Its position is valued every 5 minutes with `run()` from the moment it was taken, on the pool's real swaps, valued at the quote token's current dollar price. Entry and exit each pay one rebalance's gas.
- **Pacing.** Agents decide every 30 minutes, a couple of minutes apart. Every position is closed and chosen again after 7 days.
- **Storage.** The books are saved to `fleet.json` in the chain's data folder and survive restarts.

The fleet is the track record a mandate builds before any real funds. Funding an agent would need its own wallet and a transfer from the treasury; neither exists yet.

## API

| Request | Answers |
|---|---|
| `GET /api/pools/status` | Each chain's directory: ready, hours covered, pools |
| `GET /api/pools/picks` | Ratchet Picks on every chain |
| `GET /api/pools/fleet` | The agent fleet on every chain: each agent's equity, result against holding, open position, closed positions and decision log |
| `GET /api/pools/search?chain=&a=&b=&limit=&all=1&risky=1` | Pools of token `a` (with `b`), by 24-hour fees. `hidden` counts the pools left out for warning signs |
| `GET /api/pools/tokens?chain=&q=` | Tokens that trade, verified first |
| `GET /api/pools/pool?chain=&id=` | One pool |
| `GET /api/pools/strategy?chain=&id=&days=3\|7&usd=` | The replay. While the pool is being read it answers `loading` with a progress fraction; ask again |
| `POST /api/pools/simulate` | `{ chain, from, txs }`: runs up to 5 transactions on current state and returns each one's result. Sends nothing |

There are per-IP limits: 300 requests a minute, and 30 simulations a minute.

## Settings

| Variable | Default | What it does |
|---|---|---|
| `POOL_FINDER` | on | `off` stops the pool finder processes |
| `POOLS_RPC_RPS` | `2` | Requests per second each pool finder makes to its chain's RPC |
| `DOLLAR_PICKS` | on | `off` stops the dollar picks (open positions stay until it is on again) |
| `DOLLAR_PICKS_MAX_USD` | `250` | Most dollars in one dollar pick |
| `DOLLAR_PICKS_KEEP_NATIVE_PCT` | `30` | Share of the treasury kept in the gas coin |

The picks themselves are in `server/pools/picks.ts`: a pair per entry, with its tokens by address.

## Tests

```bash
npm run pools-test
```

This replays made-up swaps where the answer is known:

- the liquidity amounts and the tick snapping;
- a flat price, where the fees must be exactly the liquidity share and the tightest range must win;
- a steady trend without fees, which must give `avoid`;
- re-centring, which must happen once and be paid for;
- a thin pool, which must give `thin`;
- a pool so deep that the fees barely register, which must give `avoid`.
