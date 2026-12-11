// The Ratchet Picks as the agent sees them. The pool finder (server/pools/service.ts) replays real
// swaps to choose a range for each pick; the hub passes its picks to the chain's agent every few
// minutes, trimmed by toFeed to the pools the agent can hold: Uniswap v4, the native coin on one
// side, no hook and a fixed fee.
import type { Address, Hex } from 'viem'

const ZERO = '0x0000000000000000000000000000000000000000'

export interface PickSpec {
  id: string
  label: string
  /** Half width of the range as a fraction of the price; null = full range. */
  width: number | null
  /** Re-centre after this long out of range; null = never. */
  rebalanceAfterSec: number | null
}

export interface PickFeed {
  pair: string
  poolId: Hex
  token: Address
  symbol: string
  name: string
  decimals: number
  fee: number
  tickSpacing: number
  verdict: 'provide' | 'avoid' | 'thin'
  confidence: 'high' | 'medium' | 'low'
  spec: PickSpec | null
  /** The replay's 25th-percentile gain over holding, % a day (its ranking score). */
  score: number | null
  /** Median gain over holding, % a day, and the days that beat holding. */
  edgePct: number | null
  beatHold: number
  days: number
  computedAt: number
}

type Obj = Record<string, any>

/** One pick from the pool finder, or undefined when the agent could not hold its pool. */
export function toFeed(x: Obj): PickFeed | undefined {
  const pool = x?.pool as Obj | undefined
  const r = x?.answer?.report as Obj | undefined
  if (x?.status !== 'ready' || !pool || !r) return undefined
  if (pool.kind !== 'v4' || pool.dynamic || (pool.hooks && pool.hooks !== ZERO) || pool.token0?.address !== ZERO) return undefined
  const best = r.best as Obj | null
  return {
    pair: String(x.pair),
    poolId: pool.id,
    token: pool.token1.address,
    symbol: pool.token1.symbol,
    name: pool.token1.name,
    decimals: pool.token1.decimals,
    fee: pool.fee,
    tickSpacing: pool.tickSpacing,
    verdict: r.verdict,
    confidence: r.confidence,
    spec: best?.spec ?? null,
    score: best?.score ?? null,
    edgePct: best?.windows?.medianVsHoldPct ?? null,
    beatHold: best?.windows?.beatHold ?? 0,
    days: best?.windows?.n ?? 0,
    computedAt: x.answer.computedAt ?? 0,
  }
}

/** A Ratchet Pick whose pool pairs a token with the chain's stablecoin, with no native coin on
 *  either side (SPY/USDG on Robinhood Chain). The agent's own books are kept in the native coin, so
 *  these are held by a book of their own, in dollars (server/agent/dollarPicks.ts). */
export interface DollarFeed {
  pair: string
  poolId: Hex
  key: { currency0: Address; currency1: Address; fee: number; tickSpacing: number; hooks: Address }
  token: Address
  symbol: string
  decimals: number
  stableDecimals: number
  /** The token is currency0 (the stablecoin is currency1). */
  tokenIs0: boolean
  verdict: 'provide' | 'avoid' | 'thin'
  confidence: 'high' | 'medium' | 'low'
  spec: PickSpec | null
  score: number | null
  edgePct: number | null
  beatHold: number
  days: number
  computedAt: number
}

/** One pick from the pool finder as a dollar pick, or undefined when it is not one. */
export function toDollarFeed(x: Obj, stable: string): DollarFeed | undefined {
  const pool = x?.pool as Obj | undefined
  const r = x?.answer?.report as Obj | undefined
  if (x?.status !== 'ready' || !pool || !r) return undefined
  if (pool.kind !== 'v4' || pool.dynamic || (pool.hooks && pool.hooks !== ZERO)) return undefined
  const a0 = String(pool.token0?.address ?? '').toLowerCase()
  const a1 = String(pool.token1?.address ?? '').toLowerCase()
  const s = stable.toLowerCase()
  if (a0 === ZERO || a1 === ZERO || (a0 !== s && a1 !== s) || a0 === a1) return undefined
  const tokenIs0 = a1 === s
  const tok = tokenIs0 ? pool.token0 : pool.token1
  const st = tokenIs0 ? pool.token1 : pool.token0
  const best = r.best as Obj | null
  return {
    pair: String(x.pair),
    poolId: pool.id,
    key: { currency0: pool.token0.address, currency1: pool.token1.address, fee: pool.fee, tickSpacing: pool.tickSpacing, hooks: ZERO },
    token: tok.address,
    symbol: tok.symbol,
    decimals: tok.decimals,
    stableDecimals: st.decimals,
    tokenIs0,
    verdict: r.verdict,
    confidence: r.confidence,
    spec: best?.spec ?? null,
    score: best?.score ?? null,
    edgePct: best?.windows?.medianVsHoldPct ?? null,
    beatHold: best?.windows?.beatHold ?? 0,
    days: best?.windows?.n ?? 0,
    computedAt: x.answer.computedAt ?? 0,
  }
}

/** The parts of a pool finder pick that toFeed and toDollarFeed read, so the hub can pass the
 *  agent's worker every pick without the replay's tables. */
export function slimPick(x: Obj): Obj | undefined {
  if (x?.status !== 'ready' || !x.pool || !x.answer?.report) return undefined
  const r = x.answer.report as Obj
  const b = r.best as Obj | null
  const p = x.pool as Obj
  return {
    status: x.status,
    pair: x.pair,
    pool: { id: p.id, kind: p.kind, dynamic: p.dynamic, hooks: p.hooks, fee: p.fee, tickSpacing: p.tickSpacing, token0: p.token0, token1: p.token1 },
    answer: { computedAt: x.answer.computedAt, report: { verdict: r.verdict, confidence: r.confidence, best: b ? { spec: b.spec, score: b.score, windows: b.windows } : null } },
  }
}
