// Price candles of one pool, in dollars per unit of its base token, from the swaps the pool finder
// already reads for the strategy replay (history.ts). Pure: the caller hands in the swaps and a
// dollar price of the quote token at any moment.
import type { Series } from './strategy.ts'

export interface Candle {
  /** Start of the bucket, ms. */
  t: number
  o: number
  h: number
  l: number
  c: number
  /** Dollars traded in the bucket. */
  v: number
  /** Swaps in the bucket. */
  n: number
}

export interface CandleOpts {
  d0: number
  d1: number
  /** The token charted is token1 (its price is counted in token0); else token0, counted in token1. */
  baseIs1: boolean
  /** LP fee in hundredths of a basis point, to turn each swap's fee back into what was paid in. */
  feePpm: number
  /** Bucket length, seconds. */
  interval: number
  /** Dollars per unit of the quote token at unix second t. */
  quoteUsd: (t: number) => number | null
  /** Leave out swaps before this unix second. */
  from?: number
  /** At most this many buckets, the latest ones. */
  max?: number
}

/** Dollars per base token after a swap at sqrt price s (raw token1 per raw token0). */
export function basePrice(s: number, o: Pick<CandleOpts, 'd0' | 'd1' | 'baseIs1'>, quoteUsd: number) {
  const p = s * s
  if (!(p > 0)) return 0
  const quotePerBase = o.baseIs1 ? 10 ** (o.d1 - o.d0) / p : p * 10 ** (o.d0 - o.d1)
  return quotePerBase * quoteUsd
}

/** Buckets of `interval` seconds holding at least one swap, oldest first. A bucket opens at the
 *  previous bucket's close, so gaps read as a flat price. */
export function toCandles(x: Series, o: CandleOpts): Candle[] {
  const out: Candle[] = []
  const fee = o.feePpm > 0 ? o.feePpm / 1e6 : 0
  let prev: number | null = null
  let cur: Candle | null = null
  for (let i = 0; i < x.t.length; i++) {
    const t = x.t[i]
    const q = o.quoteUsd(t)
    if (q === null || !(q > 0)) continue
    const p = basePrice(x.s[i], o, q)
    if (!(p > 0) || !isFinite(p)) continue
    if (o.from !== undefined && t < o.from) {
      prev = p
      continue
    }
    const b = Math.floor(t / o.interval) * o.interval * 1000
    if (!cur || cur.t !== b) {
      if (cur) out.push(cur)
      const open = prev ?? p
      cur = { t: b, o: open, h: open, l: open, c: open, v: 0, n: 0 }
    }
    cur.h = Math.max(cur.h, p)
    cur.l = Math.min(cur.l, p)
    cur.c = p
    cur.n++
    if (fee > 0) {
      // what was paid in, valued at this swap's price: the quote side at q, the base side at p
      const in0 = x.f0[i] / fee / 10 ** o.d0
      const in1 = x.f1[i] / fee / 10 ** o.d1
      cur.v += o.baseIs1 ? in0 * q + in1 * p : in0 * p + in1 * q
    }
    prev = p
  }
  if (cur) out.push(cur)
  return o.max && out.length > o.max ? out.slice(out.length - o.max) : out
}

/** The base token's dollar price at unix second `cut` (after the last swap at or before it) and after
 *  the latest swap. A pool with no swap before `cut` in the series is measured from its first swap
 *  (`since`). Independent of any bucket size, so it does not change with the chart's interval. */
export function priceChange(x: Series, o: Pick<CandleOpts, 'd0' | 'd1' | 'baseIs1' | 'quoteUsd'>, cut: number): { from: number; to: number; pct: number; since: boolean } | null {
  let first: number | null = null
  let at: number | null = null
  let last: number | null = null
  for (let i = 0; i < x.t.length; i++) {
    const q = o.quoteUsd(x.t[i])
    if (q === null || !(q > 0)) continue
    const p = basePrice(x.s[i], o, q)
    if (!(p > 0) || !isFinite(p)) continue
    if (first === null) first = p
    if (x.t[i] <= cut) at = p
    last = p
  }
  if (first === null || last === null) return null
  const from = at ?? first
  return { from, to: last, pct: last / from - 1, since: at === null }
}

/** A step function from (unix second, value) points sorted by time: the last value at or before t. */
export function stepLookup(t: number[], v: number[], fallback: number | null): (at: number) => number | null {
  return (at) => {
    if (!t.length) return fallback
    let lo = 0
    let hi = t.length
    while (lo < hi) {
      const m = (lo + hi) >> 1
      if (t[m] <= at) lo = m + 1
      else hi = m
    }
    return lo === 0 ? v[0] : v[lo - 1]
  }
}
