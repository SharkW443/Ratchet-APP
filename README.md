# Ratchet

An AI agent that provides liquidity to new tokens on Robinhood Chain with treasury capital. Every trading fee its positions earn buys back **$RATCH** and sends it to the burn address. Revenue comes from trading volume. Ratchet is not a launchpad.

The repository holds two things:

- **The agent** (`server/agent/`). It reads the Uniswap v4 PoolManager on Robinhood Chain block by block, screens every new pool, opens and closes positions, collects fees and runs the buyback.
- **The dashboard** (`src/`). It shows the agent's state as published by the server at `/api/state`. It also has an "Ask the agent" chat that answers from that state with read-only tools.

## Modes

| `AGENT_MODE` | What happens |
|---|---|
| `paper` (default) | The agent reads the chain and makes every decision as it would live. Each entry is simulated in full on current chain state (`eth_simulateV1`): the buy, the approvals and the mint. Exits are booked from exact pool math and router quotes. Nothing is signed. |
| `live` | Same decisions. Each transaction is simulated on current state just before it is signed; a step that would revert is never sent. Positions are real Uniswap v4 NFTs owned by the treasury wallet. |

The status bar at the top of every page shows the mode, the caps and whether new entries are paused.

## What the agent does

1. **Watch.** It reads every `Initialize`, `Swap` and `ModifyLiquidity` event on the v4 PoolManager and tracks hookless TOKEN/ETH pools at the 1% fee tier. Liquidity is rebuilt from the position ranges, so a pull is seen in the block it happens.
2. **Screen.** It watches each pool for 30 minutes, then applies the six gates:
   - Contract checks: no proxy, no mint, no owner powers.
   - No transfer tax.
   - A real buy and then sell, simulated through the Universal Router.
   - Launch liquidity locked or burned.
   - The creator has never pulled a pool.
   - Enough exit liquidity.
   Survivors get a 0–100 score from volume, holders, buyer flow, depth and projected fee yield.
3. **Review.** If `ANTHROPIC_API_KEY` is set, Claude reviews each candidate before entry. It can veto, for example a lookalike of a real stock or numbers that look manipulated. It cannot loosen a rule or move funds.
4. **Provide.** A launch-stage token with a score of 76 or more gets an up-only range. The agent buys a small amount of supply and places it in rungs above the price, so the pool sells it into ETH as the price climbs. Other tokens get a two-sided range. Positions are sized by score, under hard dollar caps.
5. **Exit.** A position is closed on any of these: the launch liquidity is pulled, the price falls 70% under entry, the stop loss, a score under 45, volume under the floor, too long below the range, a fee yield under the floor, or no fill within 48h for up-only.
6. **Burn.** Every 4 hours it collects fees and sells any fee tokens for ETH. It buys $RATCH and sends it to `0x…dEaD` in the same transaction. Until `RATCH_ADDRESS` is set, fees wait in a fee vault, kept apart from the principal and shown on the dashboard.

## Deploy on Railway

1. **Make a new wallet for the treasury.** Use it for nothing else. Fund it on Robinhood Chain with no more than `MAX_TOTAL_USD` worth of ETH, plus a little for gas (gas is about 0.02 gwei).
2. **Create a Railway service from this repository.** `railway.json` makes it build the `Dockerfile` and run one replica, with a health check on `/api/health`. Keep one replica: two agents with one key would race each other.
3. **Add a volume mounted at `/data`.** The agent's books (`agent-state.json`) live there and survive restarts and deploys.
4. **Set the variables** below in Railway. Never commit the private key, and never paste it anywhere else.
5. **Deploy in paper mode first** (`AGENT_MODE=paper`, the default). Watch the decision feed for a while. Then set `AGENT_MODE=live` and redeploy.
6. **When $RATCH is live on QHooks**, set `RATCH_ADDRESS` and redeploy. The next buyback spends the whole fee vault.

### Variables

| Variable | Required | Default | What it does |
|---|---|---|---|
| `TREASURY_PRIVATE_KEY` | live | — | Key of the dedicated treasury wallet. In paper mode, if set, its balance sizes the paper books. |
| `AGENT_MODE` | | `paper` | `live` to sign and send transactions. |
| `ANTHROPIC_API_KEY` | recommended | — | Turns on the entry review and the chat. Without it, entries go ahead on the rules alone. |
| `ADMIN_TOKEN` | recommended | — | Bearer token for `/api/admin` (16 characters minimum). Without it, admin is off. |
| `MAX_TOTAL_USD` | | `2000` | Hard cap on everything deployed. |
| `MAX_POSITION_USD` | | `250` | Hard cap per position. |
| `MIN_POSITION_USD` | | `20` | Smaller entries are skipped. |
| `RATCH_ADDRESS` | after launch | — | $RATCH contract. The buyback starts once it is set. |
| `RATCH_POOL_ID` | | auto | v4 pool id to buy $RATCH in. By default it is the deepest pool found. |
| `RPC_URL` | recommended | public RPC | A dedicated Robinhood Chain RPC. The public one rate-limits. |
| `RPC_RPS` | | `8` | Requests per second to the RPC. |
| `PAUSED` | | `false` | Start with new entries paused. Exits and buybacks still run. |
| `DATA_DIR` | | `/data` in Docker | Where the agent's state file lives. |
| `TREASURY_START_USD` | | from wallet | Principal used for P&L on the dashboard. |
| `GAS_RESERVE_ETH` | | `0.002` | ETH always left in the wallet for gas. |
| `MAX_SLIPPAGE_PCT` | | `3` | Slippage bound on every swap. |
| `BUYBACK_MIN_ETH` / `BUYBACK_EVERY_HOURS` | | `0.002` / `4` | Buyback threshold and cadence. |
| `ENABLE_RANGE` | | `true` | `false` restricts the agent to up-only launch entries. |
| `BACKFILL_HOURS` | | `6` | How far back to read on the first start. |
| `TICK_MS` | | `15000` | Loop interval. |
| `AGENT_DISABLED` | | `false` | Serve the site without running the agent. |

### Admin

These need `ADMIN_TOKEN`:

```bash
curl -X POST https://YOUR-APP/api/admin -H "Authorization: Bearer $ADMIN_TOKEN" -H "content-type: application/json" -d '{"action":"pause"}'
```

```bash
curl -X POST https://YOUR-APP/api/admin -H "Authorization: Bearer $ADMIN_TOKEN" -H "content-type: application/json" -d '{"action":"resume"}'
```

```bash
curl -X POST https://YOUR-APP/api/admin -H "Authorization: Bearer $ADMIN_TOKEN" -H "content-type: application/json" -d '{"action":"exitAll"}'
```

- `pause` stops new entries; exits, fee collection and buybacks keep running.
- `exitAll` pauses the agent, waits for the current loop to finish, then closes every position and sells the tokens for ETH.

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
npm run selftest
```

```bash
npm run typecheck
```

- `npm run server` runs the agent and the API on port 8787, in paper mode unless `AGENT_MODE=live`. It serves `dist/` after `npm run build`.
- `npm run dev` runs the dashboard with Vite; it proxies `/api` to the server.
- `npm run selftest` finds an active pool on mainnet and simulates the full cycle on current state, without signing anything: buy, approvals, a mint of rungs and a range, collect, burn and sell.

| File | Role |
|---|---|
| `server/agent/config.ts` | Environment variables and caps |
| `server/agent/chain.ts` | Client, rate-limited RPC, addresses, ABIs |
| `server/agent/v4.ts` | Universal Router and PositionManager encoding, quotes, simulation |
| `server/agent/math.ts` | Exact tick and liquidity math |
| `server/agent/market.ts` | Event ingestion, pool books, ETH/USD, liquidity and rug detection |
| `server/agent/checks.ts` | The on-chain gates |
| `server/agent/review.ts` | Claude entry review |
| `server/agent/trader.ts` | Opening, closing, collecting, selling, buy-and-burn |
| `server/agent/agent.ts` | The loop and every decision |
| `server/agent/view.ts` | The state the dashboard reads |
| `server/index.ts` | HTTP server: `/api/state`, `/api/health`, `/api/admin`, the chat relay and `dist/` |
| `src/lib/policy.ts` | The rulebook, shared by the agent and the dashboard |
| `src/lib/agentSpec.ts` | The chat agent's prompt and read-only tools |

### Contracts (Robinhood Chain, 4663)

| Contract | Address |
|---|---|
| Uniswap v4 PoolManager | `0x8366a39cc670b4001a1121b8f6a443a643e40951` |
| PositionManager | `0x58daec3116aae6d93017baaea7749052e8a04fa7` |
| StateView | `0xf3334192d15450cdd385c8b70e03f9a6bd9e673b` |
| V4Quoter | `0x8dc178efb8111bb0973dd9d722ebeff267c98f94` |
| Universal Router | `0x8876789976decbfcbbbe364623c63652db8c0904` |
| Permit2 | `0x000000000022D473030F116dDEE9F6B43aC78BA3` |
| WETH | `0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73` |

## Limits, plainly

- The agent only trades hookless TOKEN/ETH v4 pools at 1%. Pools with hooks (QHooks launches among them), Uniswap v3 pools and other chains such as Elysium are not traded yet. $RATCH is bought in whatever pool it trades in, hooks included.
- Attention on X is not measured yet; that factor's weight is spread over the others.
- The treasury is a single hot key held by the server. The caps limit what is at stake; keep the wallet funded only up to them.
- Launches on this chain are rugged often. The gates catch most pulls before entry, and exits react to pulls within a tick. A pull in the same block as an entry can still cost that position.
- Nothing here is financial advice.
