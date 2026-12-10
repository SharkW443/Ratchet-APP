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
