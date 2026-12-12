// Prop AMM settings, from environment variables like the agent's (Railway → Variables).
// A name with the chain's suffix (PROPAMM_MODE_ELYSIUM) wins over the bare name.
// On Robinhood Chain the quoter (PROPAMM_MODE) and the pool arbitrage (PROPAMM_TAKER) are off unless the
// chain's own setting (PROPAMM_MODE_ROBINHOOD, PROPAMM_TAKER_ROBINHOOD) turns them on: a lost setting, or
// a shared one meant for Elysium, cannot turn them back on there. Elysium keeps its defaults (live).
import { CONFIG } from '../agent/config.ts'
import { RECENTRE } from './ratchetLpRules.ts'

const env = process.env
const suffix = '_' + CONFIG.chain.toUpperCase()
const pick = (name: string) => env[name + suffix] ?? env[name]
const num = (name: string, d: number) => {
  const v = pick(name)
  const n = Number(v)
  return v !== undefined && v !== '' && Number.isFinite(n) ? n : d
}
const addr = (v: string | undefined) => (v && /^0x[0-9a-fA-F]{40}$/.test(v.trim()) ? (v.trim() as `0x${string}`) : undefined)
const rh = CONFIG.chain === 'robinhood'

export type PropMode = 'off' | 'shadow' | 'live'
export type TakerMode = 'off' | 'watch' | 'live'
type Env = Record<string, string | undefined>

/** The setting a chain reads for `name`: its own (NAME_ROBINHOOD) first. On Robinhood Chain the quoter
 *  and the pool arbitrage read only their own setting, so the shared name cannot turn them on there. */
function chainSetting(name: 'PROPAMM_MODE' | 'PROPAMM_TAKER', chain: string, e: Env) {
  const own = e[`${name}_${chain.toUpperCase()}`]
  if (own !== undefined && own.trim() !== '') return own.trim().toLowerCase()
  if (chain === 'robinhood') return ''
  return (e[name] ?? '').trim().toLowerCase()
}

/** The quoter's mode on a chain. Robinhood Chain: off unless PROPAMM_MODE_ROBINHOOD says shadow or live
 *  (Phase 1: the routers send no swaps to its hook). Elysium: its own setting, else the shared one, else
 *  live. It sends transactions only when the chain's agent is live (AGENT_MODE=live): otherwise a live
 *  setting runs in shadow, and nothing on the chain signs anything. */
export function propModeOf(chain: string, e: Env, agentLive: boolean): PropMode {
  const v = chainSetting('PROPAMM_MODE', chain, e) || (chain === 'robinhood' ? 'off' : 'live')
  const m: PropMode = v === 'off' || v === 'shadow' || v === 'live' ? v : chain === 'robinhood' ? 'off' : 'live'
  return !agentLive && m === 'live' ? 'shadow' : m
}

/** The pool arbitrage's mode on a chain. Robinhood Chain: off unless PROPAMM_TAKER_ROBINHOOD says watch
 *  or live (in watch, more than half its trades would have reverted for about -$0.04 a day). Elysium: its
 *  own setting, else the shared one, else live. Off whenever the chain's agent is not live. */
export function takerModeFor(chain: string, e: Env, agentLive: boolean): TakerMode {
  if (!agentLive) return 'off'
  const v = chainSetting('PROPAMM_TAKER', chain, e) || (chain === 'robinhood' ? 'off' : 'live')
  return v === 'live' ? 'live' : v === 'watch' ? 'watch' : 'off'
}

/** The setting that turns the quoter on for this chain: on Robinhood Chain only its own counts. */
export const MODE_SETTING = rh ? 'PROPAMM_MODE_ROBINHOOD' : 'PROPAMM_MODE'

const mode = propModeOf(CONFIG.chain, env, CONFIG.live)
const takerMode = takerModeFor(CONFIG.chain, env, CONFIG.live)
const flag = (name: string, d: boolean) => {
  const v = (pick(name) || '').trim().toLowerCase()
  return v === '' ? d : ['1', 'true', 'yes', 'on'].includes(v)
}

export const PROP = {
  /** off: nothing runs. shadow: quotes are computed and fills simulated against the chain's real
   *  swaps; nothing is sent. live: quotes are posted to the hook and fill for real; until a hook
   *  is deployed and funded the quoter runs in shadow. Off on Robinhood Chain unless its own setting
   *  says otherwise (propModeOf). */
  mode,
  /** Live with no hook yet: deploy one and fund it, once, as soon as the treasury holds enough.
   *  An existing hook is never funded automatically. */
  autoDeploy: flag('PROPAMM_AUTO_DEPLOY', true),
  /** Most dollars of each currency that automatic funding moves into the hook. On Robinhood Chain
   *  the treasury also funds the LP agent, so the prop AMM takes little of it. */
  autoFundUsd: num('PROPAMM_AUTO_FUND_USD', rh ? 10 : 20),
  /** Live: after each start the treasury buys and sells this many dollars with its own hook through
   *  Uniswap's Universal Router, to prove the path a trader takes. 0 turns it off; at most $5. */
  testTradeUsd: Math.min(5, num('PROPAMM_TEST_TRADE_USD', 1)),
  /** Pool arbitrage (taker.ts): trades the public v3 pool back toward fair after swaps push it away.
   *  live on Elysium, where gaps last seconds. Off on Robinhood Chain unless PROPAMM_TAKER_ROBINHOOD
   *  turns it on (takerModeFor); in watch it reads the pool and Binance as it would live and only
   *  records what it would have traded, then goes live by itself once that record passes
   *  (takerWatchMin, takerWatchMinFills). Runs only when the agent is live. */
  takerMode,
  taker: takerMode !== 'off',
  /** Minutes of watching before it may go live, and trades that would have filled by then. */
  takerWatchMin: num('PROPAMM_TAKER_WATCH_MIN', 60),
  takerWatchMinFills: num('PROPAMM_TAKER_WATCH_MIN_FILLS', 5),
  /** Watch: milliseconds from seeing a gap to the trade landing on chain, when it checks again. */
  takerWatchLatencyMs: num('PROPAMM_TAKER_WATCH_LATENCY_MS', 700),
  /** Go live by itself when the watch record passes. */
  takerAutoLive: flag('PROPAMM_TAKER_AUTO_LIVE', true),
  /** Dollars of the treasury's native coin the taker turns into its own book (half wrapped, half
   *  changed into the stablecoin), kept apart from the agent's coins and the dollar picks. 0: the
   *  whole wrapped coin and stablecoin in the wallet are its book (Elysium, where nothing else uses them). */
  takerCapitalUsd: num('PROPAMM_TAKER_CAPITAL_USD', rh ? 60 : 0),
  /** Fee tier of a busier pool whose price joins the basis to Binance (0: none). */
  takerBasisFee: num('PROPAMM_TAKER_BASIS_FEE', rh ? 100 : 0),
  /** Check each trade with a call before sending it. Saves a reverted trade's gas, costs time; off
   *  where gas is tiny and gaps close fast. */
  takerPrecheck: flag('PROPAMM_TAKER_PRECHECK', !rh),
  /** Market making in $RATCHET's own pool (ratchetLp.ts): dollars of the treasury's ETH it opens with,
   *  once, on the chain $RATCHET trades on (0: off). The owners chose $94 on 11 December 2026. */
  ratchetLpUsd: CONFIG.live && CONFIG.ratchetAddress ? num('PROPAMM_RATCHET_LP_USD', 94) : 0,
  /** Half width of its range around the price, percent. */
  ratchetLpWidthPct: num('PROPAMM_RATCHET_LP_WIDTH_PCT', 30),
  /** Minutes the price stays away from the range before it is first set again next to the price. While
   *  the price keeps running out of each new range the wait grows to 3, then 6 times this (15 min, 30 min). */
  ratchetLpRecentreMin: num('PROPAMM_RATCHET_LP_RECENTRE_MIN', 5),
  /** Most re-centres in any 24 hours (each about $0.013 of gas). */
  ratchetLpRecentresPerDay: Math.max(0, Math.floor(num('PROPAMM_RATCHET_LP_RECENTRES_PER_DAY', RECENTRE.perDay))),
  /** Hours between fee collections (each collection burns the $RATCHET fees). */
  ratchetLpCollectHours: num('PROPAMM_RATCHET_LP_COLLECT_HOURS', 4),
  takerPoolFee: num('PROPAMM_TAKER_POOL_FEE', 500),
  /** Trade once the pool is this far past its fee from fair. */
  takerEdgeBps: num('PROPAMM_TAKER_EDGE_BPS', 5),
  takerMaxTradeUsd: num('PROPAMM_TAKER_MAX_TRADE_USD', 25),
  /** Stop when down this much against holding the starting coins, gas included. */
  takerMaxLossUsd: num('PROPAMM_TAKER_MAX_LOSS_USD', 1.5),
  /** Move the prop AMM hook's coins to the taker (the hook gets no outside trades). */
  takerUseHook: flag('PROPAMM_TAKER_USE_HOOK', true),
  /** Hyperliquid as a shadow price source (hlShadow.ts): beside Binance, the pool arbitrage works out what
   *  it would have done with Hyperliquid's mid and records the dollar difference. It never trades on it.
   *  On by default on Elysium only, where the 2026 study proposed it (5–7 days, then an owner decides). */
  hlShadow: flag('PROPAMM_HL_SHADOW', CONFIG.chain === 'elysium'),
  /** Hyperliquid coin read for the shadow (its perpetual's best bid and ask). */
  hlCoin: pick('PROPAMM_HL_COIN') || (rh ? 'ETH' : 'HYPE'),
  /** Quote lifetime written to an automatically deployed hook. Longer than the default so a small
   *  book does not spend its edge on gas re-posting the same price. */
  autoMaxAgeSec: num('PROPAMM_AUTO_MAX_AGE', 60),
  /** The deployed hook. Without it live mode stays in shadow. */
  hook: addr(pick('PROPAMM_HOOK')),
  /** Key that posts quotes. Holds gas only; never the inventory. Unset: one is made and kept in DATA_DIR. */
  operatorKey: (pick('PROPAMM_OPERATOR_KEY') || '').trim(),
  /** Binance pair the fair price comes from. */
  symbol: pick('PROPAMM_SYMBOL') || (rh ? 'ETHUSDT' : 'HYPEUSDT'),
  /** Distance from fair value to the bid and to the ask, in basis points. Defaults are the best
   *  of a 4-hour backtest (npm run propamm-test): ETH flow is fast and only pays a wide quote
   *  that widens further on fast moves; HYPE flow pays 30 bp plus slippage to the pools it uses,
   *  and 40 bp kept most of it (50 bp made a little more, but fills stop near 80 bp). */
  halfSpreadBps: num('PROPAMM_HALF_SPREAD_BPS', rh ? 10 : 40),
  /** The side a fast move runs toward widens by this many times the move of the last 3 seconds. */
  volMult: num('PROPAMM_VOL_MULT', rh ? 4 : 1),
  /** A new quote is posted once the price it would show moved this many basis points. */
  pushBps: num('PROPAMM_PUSH_BPS', 8),
  /** Live: share of the 24-hour loss limit the quoter may spend on gas, spread evenly over the day.
   *  A small book posts less often and lets its quote lapse in between rather than outspend its edge. */
  gasBudgetPct: num('PROPAMM_GAS_BUDGET_PCT', 50),
  /** Seconds a posted quote stays tradable on chain (the hook's maxAge). */
  maxAgeSec: num('PROPAMM_MAX_AGE', 20),
  /** A quote is re-posted after this many seconds even when the price did not move. */
  heartbeatSec: num('PROPAMM_HEARTBEAT', 14),
  /** Most dollars each side of one quote will trade before the next quote. */
  sizeUsd: num('PROPAMM_SIZE_USD', 2_000),
  /** At full inventory imbalance the quote leans this many basis points toward rebalancing. */
  skewBps: num('PROPAMM_SKEW_BPS', rh ? 5 : 25),
  /** Stop quoting after losing this many dollars over 24 hours (gas included). */
  maxLossUsd: num('PROPAMM_MAX_LOSS_USD', 25),
  /** …and never more than this share of the book's starting value (a $10 book stops after $1). */
  maxLossPct: num('PROPAMM_MAX_LOSS_PCT', 10),
  /** Stop quoting when Binance and the chain's own pools disagree by more than this. */
  maxDeviationPct: num('PROPAMM_MAX_DEVIATION_PCT', 1.5),
  /** Shadow mode: the dollars the simulated book starts with, half in each currency. */
  shadowCapitalUsd: num('PROPAMM_SHADOW_CAPITAL_USD', 20_000),
  /** Shadow mode: milliseconds from a price on Binance to the quote being live on chain. */
  latencyMs: num('PROPAMM_LATENCY_MS', 1_000),
  /** Limits written to the hook when it is deployed. */
  minSpreadBps: num('PROPAMM_MIN_SPREAD_BPS', rh ? 2 : 10),
  maxJumpBps: num('PROPAMM_MAX_JUMP_BPS', 150),
  /** Gas the operator keeps; below it the treasury tops it up (live only). */
  operatorGasUsd: num('PROPAMM_OPERATOR_GAS_USD', 1),
}

export type PropConfig = typeof PROP
