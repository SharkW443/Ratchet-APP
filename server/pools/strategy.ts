// Which liquidity range would have worked in this pool: every candidate range is replayed over the
// pool's real swaps. A position earns its share l / (L + l) of each swap's fee while the price is in
// its range (L is the pool's active liquidity at that swap) and its tokens move along the Uniswap
// curve. Ranges that re-centre pay the swap fee to rebalance plus gas. Each candidate runs over
// every 24-hour window (one starting every 6 hours) and is judged against simply holding the two
// tokens; the pick is the one whose bad days were least bad (the 25th percentile), and it is
// checked on the later days after being chosen on the earlier ones.
// Pure functions: no chain access here.

export interface Series {
  /** Unix seconds of each swap. */
  t: number[]
  /** Square root of the raw price (token1 units per token0 unit) after each swap. */
  s: number[]
  /** Active liquidity after each swap. */
  L: number[]
  /** Fee of each swap, in raw token0 and token1 (only the side paid in is non-zero). */
  f0: number[]
  f1: number[]
}

export interface PoolInfo {
  d0: number
  d1: number
  /** Fee in hundredths of a basis point, for the cost of rebalancing swaps. */
  fee: number
  tickSpacing: number
  /** Value everything in token1 (true) or token0. */
  quoteIs1: boolean
}

export interface Spec {
  id: string
  label: string
  /** Half width of the range as a fraction of the price (0.05 = ±5%); null = full range. */
  width: number | null
  /** Re-centre after this long out of range; null = never. */
  rebalanceAfterSec: number | null
}

export interface RunResult {
  depositQ: number
  valueQ: number
  feesQ: number
  holdQ: number
  costsQ: number
  inRangeSec: number
  totalSec: number
  rebalances: number
}

/** One period's result split per day, in quote units: the fees earned (LP part only), the gas (every
 *  re-centre plus opening and closing once), the loss against holding the two coins (with the
 *  re-centres' swap fees), the net, and the same with ten times less volume (fees / 10). */
export interface PerDay {
  feesQ: number
  gasQ: number
  ilQ: number
  netQ: number
  net10xLowerQ: number
}

export function perDay(r: RunResult, gasQ: number): PerDay {
  const days = Math.max(r.totalSec / 86_400, 1 / 24)
  const gas = (r.rebalances + 1) * gasQ
  // valueQ already paid each re-centre's gas and swap fee; the IL is what is left of the gap to holding
  const il = r.holdQ - (r.valueQ - r.feesQ) - r.rebalances * gasQ
  const net = r.feesQ - gas - il
  return { feesQ: r.feesQ / days, gasQ: gas / days, ilQ: il / days, netQ: net / days, net10xLowerQ: (r.feesQ / 10 - gas - il) / days }
}

export interface Summary {
  spec: Spec
  /** Whole period, opened at its start and run to now. */
  whole: { feeAprPct: number; netAprPct: number; vsHoldPct: number; inRangePct: number; rebalances: number; days: number; perDay: PerDay }
  /** 24-hour windows. vsHold figures are per day, in percent of the deposit. */
  windows: { n: number; beatHold: number; medianVsHoldPct: number; p25VsHoldPct: number; worstVsHoldPct: number; medianFeeAprPct: number; medianInRangePct: number }
  score: number
}

export interface Report {
  swaps: number
  from: number
  to: number
  days: number
  /** Daily volatility of the price, in percent. */
  dailyVolPct: number
  best: Summary | null
  ranked: Summary[]
  /** The pick made on the earlier windows only, and how it did on the later ones. */
  outOfSample: { spec: Spec; n: number; beatHold: number; medianVsHoldPct: number; same: boolean } | null
  verdict: 'provide' | 'avoid' | 'thin'
  confidence: 'high' | 'medium' | 'low'
  reasons: string[]
  /** The best range placed around the current price, for adding liquidity now. */
  suggestion: { tickLower: number; tickUpper: number; priceLower: number; priceUpper: number } | null
}

const LN_T = Math.log(1.0001)
const MAX_TICK = 887272
const WINDOW = 86_400
const STEP = 6 * 3600

export const tickOf = (s: number) => (2 * Math.log(s)) / LN_T
export const sqrtAt = (tick: number) => Math.exp((tick * LN_T) / 2)

/** Raw amounts held by one unit of liquidity at sqrt price s in [sa, sb]. */
export function perUnit(s: number, sa: number, sb: number): [number, number] {
  const c = Math.min(Math.max(s, sa), sb)
  return [1 / c - 1 / sb, c - sa]
}

/** Range ticks for a spec centred on sqrt price s (snapped to the tick spacing, at least one step each side). */
export function rangeTicks(spec: Spec, s: number, ts: number): [number, number] {
  if (spec.width === null) {
    const m = Math.floor(MAX_TICK / ts) * ts
    return [-m, m]
  }
  const centre = Math.round(tickOf(s) / ts) * ts
  const half = Math.max(ts, Math.ceil(Math.log(1 + spec.width) / LN_T / ts) * ts)
  return [Math.max(-MAX_TICK, centre - half), Math.min(MAX_TICK, centre + half)]
}

export function specs(dailyVolPct: number, ts: number): Spec[] {
  const widths = [0.005, 0.01, 0.02, 0.05, 0.1, 0.2, 0.5]
  // correlated pairs (two dollars, a coin and its staked form) need tighter ranges
  if (dailyVolPct < 1) widths.unshift(0.0005, 0.001, 0.0025)
  const rebal: (number | null)[] = [null, 900, 3600, 6 * 3600]
  const out: Spec[] = []
  const seen = new Set<number>()
  for (const w of widths) {
    const half = Math.max(ts, Math.ceil(Math.log(1 + w) / LN_T / ts) * ts)
    if (seen.has(half)) continue
    seen.add(half)
    const pct = ((1.0001 ** half - 1) * 100)
    const wl = pct < 1 ? pct.toFixed(2) : pct < 10 ? pct.toFixed(1) : pct.toFixed(0)
    for (const r of rebal) {
      const rl = r === null ? 'never rebalanced' : `re-centred after ${r < 3600 ? `${r / 60} min` : `${r / 3600} h`} out of range`
      out.push({ id: `w${half}${r === null ? '' : `-r${r}`}`, label: `±${wl}%, ${rl}`, width: w, rebalanceAfterSec: r })
    }
  }
  out.push({ id: 'full', label: 'Full range', width: null, rebalanceAfterSec: null })
  return out
}

/** Index of the first swap at or after time t. */
function firstAt(x: Series, t: number) {
  let lo = 0
  let hi = x.t.length
  while (lo < hi) {
    const m = (lo + hi) >> 1
    if (x.t[m] < t) lo = m + 1
    else hi = m
  }
  return lo
}

/** One position from t0 to t1, `depositQ` in quote units, `gasQ` per rebalance in quote units. */
export function run(x: Series, p: PoolInfo, spec: Spec, t0: number, t1: number, depositQ: number, gasQ: number): RunResult | null {
  const i0 = firstAt(x, t0)
  const i1 = firstAt(x, t1)
  if (i0 >= x.t.length || i1 - i0 < 2) return null
  // the price at t0 is the one left by the last swap before it
  let sPrev = i0 > 0 ? x.s[i0 - 1] : x.s[i0]
  let tPrev = t0
  const q = (a0: number, a1: number, s: number) => (p.quoteIs1 ? (a0 * s * s + a1) / 10 ** p.d1 : (a0 + a1 / (s * s)) / 10 ** p.d0)
  const open = (s: number, value: number) => {
    const [tl, tu] = rangeTicks(spec, s, p.tickSpacing)
    const [sa, sb] = [sqrtAt(tl), sqrtAt(tu)]
    const [u0, u1] = perUnit(s, sa, sb)
    const l = value / q(u0, u1, s)
    return { sa, sb, l }
  }
  let pos = open(sPrev, depositQ)
  const [h0, h1] = perUnit(sPrev, pos.sa, pos.sb).map((u) => u * pos.l)
  let fee0 = 0
  let fee1 = 0
  let costs = 0
  let inRange = 0
  let rebalances = 0
  let outSince: number | null = null
  for (let i = i0; i < i1; i++) {
    const s = x.s[i]
    const t = x.t[i]
    const inPrev = sPrev >= pos.sa && sPrev <= pos.sb
    const inNow = s >= pos.sa && s <= pos.sb
    if (inPrev) inRange += t - tPrev
    const frac = inPrev && inNow ? 1 : inPrev || inNow ? 0.5 : 0
    if (frac) {
      const share = pos.l / (x.L[i] + pos.l)
      fee0 += frac * share * x.f0[i]
      fee1 += frac * share * x.f1[i]
    }
    if (inNow) outSince = null
    else outSince ??= t
    if (spec.rebalanceAfterSec !== null && outSince !== null && t - outSince >= spec.rebalanceAfterSec) {
      // close, swap to the new range's mix (paying the pool fee and a little slippage), reopen
      const [a0, a1] = perUnit(s, pos.sa, pos.sb).map((u) => u * pos.l)
      const value = q(a0, a1, s)
      const next = open(s, value)
      const [n0] = perUnit(s, next.sa, next.sb).map((u) => u * next.l)
      const swapped = q(Math.abs(n0 - a0), 0, s)
      const cost = swapped * (p.fee / 1e6 + 0.0005) + gasQ
      pos = open(s, Math.max(0, value - cost))
      costs += cost
      rebalances++
      outSince = null
    }
    sPrev = s
    tPrev = t
  }
  const end = Math.min(t1, x.t[x.t.length - 1])
  if (sPrev >= pos.sa && sPrev <= pos.sb) inRange += Math.max(0, end - tPrev)
  const [e0, e1] = perUnit(sPrev, pos.sa, pos.sb).map((u) => u * pos.l)
  return {
    depositQ,
    valueQ: q(e0, e1, sPrev) + q(fee0, fee1, sPrev),
    feesQ: q(fee0, fee1, sPrev),
    holdQ: q(h0, h1, sPrev),
    costsQ: costs,
    inRangeSec: inRange,
    totalSec: Math.max(1, end - t0),
    rebalances,
  }
}

const median = (xs: number[]) => {
  if (!xs.length) return 0
  const s = [...xs].sort((a, b) => a - b)
  const m = s.length >> 1
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2
}
const quantile = (xs: number[], q: number) => {
  if (!xs.length) return 0
  const s = [...xs].sort((a, b) => a - b)
  return s[Math.min(s.length - 1, Math.max(0, Math.floor(q * (s.length - 1))))]
}

/** Daily volatility in percent, from hourly closes. */
export function dailyVol(x: Series): number {
  const n = x.t.length
  if (n < 3) return 0
  const closes: number[] = []
  let i = 0
  for (let h = x.t[0] + 3600; h <= x.t[n - 1]; h += 3600) {
    while (i < n && x.t[i] < h) i++
    closes.push(x.s[Math.max(0, i - 1)])
  }
  closes.push(x.s[n - 1])
  const r: number[] = []
  for (let k = 1; k < closes.length; k++) r.push(2 * Math.log(closes[k] / closes[k - 1]))
  if (r.length < 2) return 0
  const m = r.reduce((a, b) => a + b, 0) / r.length
  const v = r.reduce((a, b) => a + (b - m) ** 2, 0) / (r.length - 1)
  return Math.sqrt(v * 24) * 100
}

function summarize(x: Series, p: PoolInfo, spec: Spec, starts: number[], depositQ: number, gasQ: number): Summary | null {
  const t0 = x.t[0]
  const t1 = x.t[x.t.length - 1]
  const whole = run(x, p, spec, t0, t1, depositQ, gasQ)
  if (!whole) return null
  const days = whole.totalSec / 86_400
  const per: { vs: number; feeApr: number; inRange: number }[] = []
  for (const a of starts) {
    const r = run(x, p, spec, a, a + WINDOW, depositQ, gasQ)
    if (!r) continue
    per.push({ vs: (r.valueQ / r.holdQ - 1) * 100, feeApr: (r.feesQ / r.depositQ) * 365 * 100, inRange: (r.inRangeSec / r.totalSec) * 100 })
  }
  const vs = per.map((w) => w.vs)
  const s: Summary = {
    spec,
    whole: {
      feeAprPct: (whole.feesQ / depositQ / Math.max(days, 1 / 24)) * 365 * 100,
      netAprPct: ((whole.valueQ / depositQ - 1) / Math.max(days, 1 / 24)) * 365 * 100,
      vsHoldPct: (whole.valueQ / whole.holdQ - 1) * 100,
      inRangePct: (whole.inRangeSec / whole.totalSec) * 100,
      rebalances: whole.rebalances,
      days,
      perDay: perDay(whole, gasQ),
    },
    windows: {
      n: per.length,
      beatHold: per.filter((w) => w.vs > 0).length,
      medianVsHoldPct: median(vs),
      p25VsHoldPct: quantile(vs, 0.25),
      worstVsHoldPct: vs.length ? Math.min(...vs) : 0,
      medianFeeAprPct: median(per.map((w) => w.feeApr)),
      medianInRangePct: median(per.map((w) => w.inRange)),
    },
    score: 0,
  }
  // the bad days decide; with few windows, the whole period stands in
  s.score = per.length >= 4 ? s.windows.p25VsHoldPct : s.whole.vsHoldPct / Math.max(1, days)
  return s
}

/** A range that never had to re-centre did exactly what the same range left alone did: keep
 *  the simpler one (specs come with "never rebalanced" first for each width). */
function dedupe(xs: Summary[]): Summary[] {
  const seen = new Set<string>()
  return xs.filter((s) => {
    const k = `${s.spec.width}|${s.whole.vsHoldPct.toFixed(6)}|${s.windows.medianVsHoldPct.toFixed(6)}|${s.windows.p25VsHoldPct.toFixed(6)}|${s.windows.worstVsHoldPct.toFixed(6)}`
    if (seen.has(k)) return false
    seen.add(k)
    return true
  })
}

/** Replays every candidate range over the series and picks one. */
export function evaluate(x: Series, p: PoolInfo, opts: { depositQ: number; gasQ: number; priceNow?: number }): Report {
  const n = x.t.length
  const from = n ? x.t[0] : 0
  const to = n ? x.t[n - 1] : 0
  const days = (to - from) / 86_400
  const vol = dailyVol(x)
  const reasons: string[] = []
  const base: Report = { swaps: n, from, to, days, dailyVolPct: vol, best: null, ranked: [], outOfSample: null, verdict: 'thin', confidence: 'low', reasons, suggestion: null }
  if (n < 200 || days < 0.5) {
    reasons.push(n < 200 ? `Only ${n} swaps in the period: too little trading to judge a range.` : 'Less than half a day of history.')
    return base
  }
  const starts: number[] = []
  for (let a = from; a + WINDOW <= to + 1; a += STEP) starts.push(a)
  const all = dedupe(specs(vol, p.tickSpacing)
    .map((sp) => summarize(x, p, sp, starts, opts.depositQ, opts.gasQ))
    .filter((s): s is Summary => !!s))
    .sort((a, b) => b.score - a.score)
  base.ranked = all
  const best = all[0] ?? null
  base.best = best
  if (!best) return base

  // walk forward: choose on the windows that start in the first 60% of the period, test on the rest
  const cut = from + (to - from - WINDOW) * 0.6
  const early = starts.filter((a) => a <= cut)
  const late = starts.filter((a) => a > cut)
  if (early.length >= 4 && late.length >= 2) {
    const trained = specs(vol, p.tickSpacing)
      .map((sp) => summarize(x, p, sp, early, opts.depositQ, opts.gasQ))
      .filter((s): s is Summary => !!s)
      .sort((a, b) => b.score - a.score)[0]
    if (trained) {
      const tested = summarize(x, p, trained.spec, late, opts.depositQ, opts.gasQ)
      if (tested) base.outOfSample = { spec: trained.spec, n: tested.windows.n, beatHold: tested.windows.beatHold, medianVsHoldPct: tested.windows.medianVsHoldPct, same: trained.spec.id === best.spec.id }
    }
  }

  const w = best.windows
  const edge = w.n >= 4 ? w.medianVsHoldPct : best.whole.vsHoldPct / Math.max(1, days)
  const beats = w.n >= 4 ? w.p25VsHoldPct > 0 || (w.medianVsHoldPct > 0 && w.beatHold / w.n >= 0.6) : best.whole.vsHoldPct > 0
  // an edge too small to notice is not a reason to take the risk
  const good = beats && edge >= MIN_EDGE_PCT
  base.verdict = good ? 'provide' : 'avoid'
  const oos = base.outOfSample
  const oosGood = oos ? oos.medianVsHoldPct > 0 && oos.beatHold / Math.max(1, oos.n) >= 0.6 : false
  base.confidence = good && oosGood && n >= 2000 && w.n >= 16 && edge >= SOLID_EDGE_PCT ? 'high' : good && (oosGood || w.n >= 8) ? 'medium' : 'low'

  if (good) {
    reasons.push(`${best.spec.label}: beat holding the two tokens on ${w.beatHold} of ${w.n} days tested (median ${fmt(w.medianVsHoldPct)} a day, about ${(edge * 365).toFixed(0)}% a year; worst day ${fmt(w.worstVsHoldPct)}).`)
    reasons.push(`Fees ran at a median ${w.medianFeeAprPct.toFixed(0)}% a year while in range ${w.medianInRangePct.toFixed(0)}% of the time.`)
  } else if (beats) {
    reasons.push(`The best range (${best.spec.label}) only about matched holding the two tokens: median ${fmt(edge)} a day, under ${(MIN_EDGE_PCT * 365).toFixed(0)}% a year. Not worth the risk.`)
  } else {
    reasons.push(`No range beat holding the two tokens on most days: the best (${best.spec.label}) did on ${w.beatHold} of ${w.n}, median ${fmt(w.medianVsHoldPct)} a day.`)
    reasons.push(vol > 8 ? `The price moves ${vol.toFixed(1)}% a day: losses from the moves outran the fees.` : 'Fees were too small for the liquidity already there.')
  }
  if (oos) reasons.push(oos.same ? `Chosen on the first ${early.length} windows, the same range kept working on the later ${oos.n}: beat holding on ${oos.beatHold}.` : `Chosen on the earlier days alone, the pick would have been ${oos.spec.label}; on the later ${oos.n} days it beat holding on ${oos.beatHold}.`)
  if (days < 3) reasons.push(`Only ${days.toFixed(1)} days of history: treat this as a first read.`)

  const sNow = x.s[n - 1]
  const [tl, tu] = rangeTicks(best.spec, sNow, p.tickSpacing)
  const scale = 10 ** (p.d0 - p.d1)
  base.suggestion = { tickLower: tl, tickUpper: tu, priceLower: sqrtAt(tl) ** 2 * scale, priceUpper: sqrtAt(tu) ** 2 * scale }
  return base
}

/** Least median gain over holding, in % a day, that counts as a reason to provide (about 2% a year). */
export const MIN_EDGE_PCT = 0.005
/** Gain over holding, in % a day, needed for high confidence (about 7% a year). */
export const SOLID_EDGE_PCT = 0.02

const fmt = (pct: number) => `${pct >= 0 ? '+' : ''}${pct.toFixed(Math.abs(pct) < 0.1 ? 3 : 2)}%`
