// The pool finder's data, from the server's /api/pools/* (server/pools/). Shapes mirror
// server/pools/directory.ts, strategy.ts and service.ts.
import { useEffect, useRef, useState } from 'react'
import type { ChainId } from './chains'

export interface PoolToken {
  address: string
  symbol: string
  name: string
  decimals: number
  usd: number | null
}

export interface PoolRow {
  chain: ChainId
  id: string
  kind: 'v3' | 'v4'
  token0: PoolToken
  token1: PoolToken
  fee: number
  dynamic: boolean
  tickSpacing: number
  hooks: string | null
  price: number
  tick: number
  liquidity: number
  swaps24h: number
  volume24hUsd: number | null
  fees24hUsd: number | null
  depth2pctUsd: number | null
  feeApr5: number | null
  feeApr20: number | null
  change24hPct: number | null
  range24hPct: number | null
  lastSwapAt: number
  verified0?: boolean
  verified1?: boolean
  depositable?: boolean
  /** positions in it can be closed from the site (deposits may still be off) */
  withdrawable?: boolean
  /** warning signs: absurd fee, wild price, no depth, unverified tokens */
  flags?: string[]
}

export interface SearchAnswer {
  rows: PoolRow[]
  total: number
  /** pools left out for warning signs */
  hidden: number
  coveredHours: number
}

export interface TokenHit extends PoolToken {
  volume24hUsd: number
  pools: number
  verified: boolean
}

export interface Spec {
  id: string
  label: string
  width: number | null
  rebalanceAfterSec: number | null
}

export interface Summary {
  spec: Spec
  whole: { feeAprPct: number; netAprPct: number; vsHoldPct: number; inRangePct: number; rebalances: number; days: number }
  windows: { n: number; beatHold: number; medianVsHoldPct: number; p25VsHoldPct: number; worstVsHoldPct: number; medianFeeAprPct: number; medianInRangePct: number }
  score: number
}

export interface Report {
  swaps: number
  from: number
  to: number
  days: number
  dailyVolPct: number
  best: Summary | null
  ranked: Summary[]
  outOfSample: { spec: Spec; n: number; beatHold: number; medianVsHoldPct: number; same: boolean } | null
  verdict: 'provide' | 'avoid' | 'thin'
  confidence: 'high' | 'medium' | 'low'
  reasons: string[]
  suggestion: { tickLower: number; tickUpper: number; priceLower: number; priceUpper: number } | null
}

export interface StrategyAnswer {
  status: 'ready' | 'loading' | 'error'
  progress?: number
  error?: string
  pool?: PoolRow
  report?: Report
  quote?: { symbol: string; usd: number | null; isToken1: boolean }
  depositUsd?: number
  rebalanceGasUsd?: number
  days?: number
  computedAt?: number
}

export interface Pick {
  chain: ChainId
  group: 'main' | 'ratchet'
  pair: string
  note: string
  status: 'ready' | 'loading' | 'none' | 'soon' | 'error'
  error?: string
  pool?: PoolRow
  answer?: StrategyAnswer
  alternatives?: { pool: PoolRow; verdict: Report['verdict']; score: number | null; label: string | null }[]
}

export interface FinderStatus {
  chain: ChainId
  ready: boolean
  coveredHours: number
  pools: number
  lastError: string | null
  error?: string
}

/** /api/pools/candles: a pool's price in dollars per unit of its base token (server/pools/candles.ts). */
export interface CandlesAnswer {
  status: 'ready' | 'loading' | 'error'
  error?: string
  interval?: number
  base?: { address: string; symbol: string }
  quote?: { address: string; symbol: string }
  /** t is the bucket's start in ms; v the dollars traded in it, n its swaps. */
  candles?: { t: number; o: number; h: number; l: number; c: number; v: number; n: number }[]
  /** The token's dollar price 24 hours ago (or at launch) and now, from the swaps: the same at every interval. */
  change24h?: { from: number; to: number; pct: number; since: boolean } | null
  swaps?: number
  from?: number
  to?: number
  computedAt?: number
}

export const feeLabel = (p: Pick['pool'] | PoolRow) => (p ? (p.dynamic ? 'Dynamic fee' : `${+(p.fee / 1e4).toFixed(4)}%`) : '')
export const poolName = (p: PoolRow) => `${p.token0.symbol}/${p.token1.symbol}`

/** GET a pool finder URL; refetches when `url` changes and, if `everyMs` is set, on that interval.
 *  `keepPolling(data)` returning false stops the interval (a report that finished loading). */
export function usePoolsApi<T>(url: string | null, everyMs = 0, keepPolling?: (d: T) => boolean) {
  const [data, setData] = useState<T | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const keep = useRef(keepPolling)
  keep.current = keepPolling
  useEffect(() => {
    if (!url) {
      setData(null)
      return
    }
    let stop = false
    let timer: ReturnType<typeof setTimeout> | undefined
    setLoading(true)
    setError(null)
    const run = async () => {
      try {
        const res = await fetch(url, { cache: 'no-store' })
        const body = await res.json().catch(() => ({}))
        if (stop) return
        if (!res.ok) {
          setError(body?.detail ?? body?.error ?? `The server answered ${res.status}`)
        } else {
          setData(body as T)
          setError(null)
          if (everyMs && keep.current && !keep.current(body as T)) return
        }
      } catch {
        if (!stop) setError('Could not reach the Ratchet server.')
      } finally {
        if (!stop) setLoading(false)
      }
      if (everyMs && !stop) timer = setTimeout(run, everyMs)
    }
    void run()
    return () => {
      stop = true
      clearTimeout(timer)
    }
  }, [url, everyMs])
  return { data, error, loading }
}

export const pct = (x: number | null | undefined, digits = 1) => (x === null || x === undefined || !Number.isFinite(x) ? '–' : `${Math.abs(x) >= 1000 ? Math.round(x).toLocaleString('en-US') : x.toFixed(digits)}%`)
export const signedPct = (x: number | null | undefined, digits = 2) => (x === null || x === undefined || !Number.isFinite(x) ? '–' : `${x > 0 ? '+' : x < 0 ? '−' : ''}${Math.abs(x).toFixed(digits)}%`)

// ---------- the agent fleet (server/pools/fleet.ts) ----------

export interface FleetTrade {
  pair: string
  label: string
  openedAt: number
  closedAt: number
  depositUsd: number
  exitUsd: number
  feesUsd: number
  vsHoldUsd: number
  why: string
}

export interface FleetAgent {
  id: string
  chain: ChainId
  name: string
  style: string
  equityUsd: number
  startUsd: number
  returnPct: number
  feesUsd: number
  vsHoldUsd: number
  trades: number
  wins: number
  status: string
  position: null | { pair: string; poolId: string; range: string; since: number; depositUsd: number; valueUsd: number; feesUsd: number; vsHoldUsd: number; inRangePct: number; rebalances: number; why: string }
  /** A fixed mandate's pools (the Phase 1 rules on paper), each with its own capital. */
  legs?: { pair: string; poolId: string; status: 'waiting' | 'active' | 'paused' | 'stopped'; range: string; since: number | null; depositUsd: number; valueUsd: number; feesUsd: number; vsHoldUsd: number; inRangePct: number | null; outSince: number | null; why: string | null }[]
  history: FleetTrade[]
  log: { t: number; text: string }[]
}

export interface FleetAnswer {
  fleets: ({ chain: ChainId; agents: FleetAgent[]; updatedAt: number } | { chain: ChainId; error: string; agents?: undefined })[]
}

/** The prop AMM scouts (server/pools/propscout.ts): which pairs a new prop AMM pool should quote. */
export interface ScoutSpread {
  spreadBp: number
  fillsDay: number
  wonUsdDay: number
  sharePct: number
  spreadUsdDay: number
  pnlUsdDay: number
}

export interface ScoutPair {
  pair: string
  base: { address: string; symbol: string }
  quote: { address: string; symbol: string }
  ref: { kind: 'stable' | 'crypto' | 'stock' | 'none'; base: { kind: string; source: string }; quote: { kind: string; source: string } }
  pools: { id: string; kind: string; feeBp: number; dynamic: boolean; volume24hUsd: number; depth2pctUsd: number | null }[]
  volume24hUsd: number
  swaps24h: number
  replay: { days: number; trades: number; volumeUsdDay: number; paidBp: number; routedPct: number; routedPaidBp: number; priced: 'outside' | 'chain'; chosen: ScoutSpread | null; later: ScoutSpread | null; whole: ScoutSpread[] } | null
  verdict: 'open' | 'watch' | 'skip'
  reasons: string[]
  scout: 'stocks' | 'crypto' | 'hunter' | null
}

export interface ScoutsChain {
  chain: ChainId
  status: 'loading' | 'ready' | 'error'
  progress?: { done: number; total: number }
  error?: string
  capitalUsd: number
  gasUsdDay: number
  days: number
  scouts: { id: 'stocks' | 'crypto' | 'hunter'; name: string; mandate: string; picks: string[] }[]
  pairs: ScoutPair[]
  updatedAt: number
}

export interface ScoutsAnswer {
  scouts: (ScoutsChain | { chain: ChainId; error: string; pairs?: undefined })[]
}
