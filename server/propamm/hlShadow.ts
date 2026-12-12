// Hyperliquid as a shadow price source for the pool arbitrage (taker.ts). Binance stays the price the
// taker trades on. Beside it, every decision is worked out a second time with Hyperliquid's mid (and its
// own 10-minute basis to the pool), and both are valued where the pool settled (takerRules.ts
// settledFair): the trade Binance's price led to, and the one Hyperliquid's would have. The dollar
// difference goes into hourly blocks.
//
// Rule fixed in advance (December 2026 study, part B6): run it 5 to 7 days; Hyperliquid would only
// become the source if it beats Binance by at least $0.10 a day at 2 standard errors. Even then the
// switch needs an owner's approval: nothing here changes the source or trades on Hyperliquid's price.
//
// Everything below is pure arithmetic on the shadow's record (npm run unit-test checks it).
import { settledFair, settledProfit } from './takerRules.ts'

/** One side of a decision: the trade that source would send, in human units, or null for none. */
export interface ShadowLeg {
  side: 'buy' | 'sell'
  native: number
  stable: number
}

/** A decision waiting for its pool to settle (11 minutes). */
export interface ShadowDecision {
  t: number
  /** Binance's mid at the decision, and about 2 s later (the settled fair's price). */
  bn: number
  bnLater?: number
  gasUsd: number
  binance: ShadowLeg | null
  hyperliquid: ShadowLeg | null
}

/** One hour of the shadow running: seconds it watched, decisions settled, dollars each source made. */
export interface ShadowHour {
  /** floor(time / 1 hour). */
  h: number
  sec: number
  n: number
  bnUsd: number
  hlUsd: number
}

export interface ShadowRecord {
  version: 1
  startedAt: number
  hours: ShadowHour[]
  pending: ShadowDecision[]
  /** Decisions that could not be settled (too few pool readings after them, as after a restart). */
  dropped: number
}

export const HOUR_MS = 3_600_000
/** Hours of record kept (two weeks). */
export const KEEP_HOURS = 24 * 14
/** Days the rule asks for, and the dollars a day Hyperliquid must win by at 2 standard errors. */
export const SHADOW_MIN_DAYS = 5
export const SHADOW_WIN_USD = 0.1
/** An hour counts in the spread only once the shadow watched at least half of it. */
const FULL_HOUR_SEC = 1_800

export function freshRecord(now: number): ShadowRecord {
  return { version: 1, startedAt: now, hours: [], pending: [], dropped: 0 }
}

function hourOf(r: ShadowRecord, t: number): ShadowHour {
  const h = Math.floor(t / HOUR_MS)
  let x = r.hours.at(-1)
  if (x && x.h === h) return x
  x = r.hours.find((y) => y.h === h)
  if (x) return x
  x = { h, sec: 0, n: 0, bnUsd: 0, hlUsd: 0 }
  r.hours.push(x)
  r.hours.sort((a, b) => a.h - b.h)
  if (r.hours.length > KEEP_HOURS) r.hours.splice(0, r.hours.length - KEEP_HOURS)
  return x
}

/** Counts `sec` seconds (at most 5) of the shadow running with both prices fresh. */
export function markWatched(r: ShadowRecord, t: number, sec: number) {
  if (!(sec > 0)) return
  hourOf(r, t).sec += Math.min(5, sec)
}

/** What one leg made at the settled fair, after gas; nothing for no trade. */
export function legValue(leg: ShadowLeg | null, fair: number, gasUsd: number) {
  return leg ? settledProfit(leg.side, leg.native, leg.stable, fair, gasUsd) : 0
}

/** Settles the decisions whose 11 minutes have passed, against the pool/Binance ratios on hand.
 *  Notes Binance's mid 2 s after each decision on the way. Returns how many it settled. */
export function settleDecisions(r: ShadowRecord, now: number, bnMid: number, ratios: { t: number; r: number }[], settleAfterMs: number) {
  let n = 0
  const keep: ShadowDecision[] = []
  for (const d of r.pending) {
    if (d.bnLater === undefined && now - d.t >= 2_000 && bnMid > 0) d.bnLater = bnMid
    if (now - d.t < settleAfterMs) {
      keep.push(d)
      continue
    }
    const f = settledFair(d.t, d.bnLater ?? d.bn, ratios)
    if (f === null) {
      r.dropped++
      continue
    }
    const x = hourOf(r, d.t)
    x.n++
    x.bnUsd += legValue(d.binance, f, d.gasUsd)
    x.hlUsd += legValue(d.hyperliquid, f, d.gasUsd)
    n++
  }
  r.pending = keep.slice(-500)
  return n
}

export interface ShadowStats {
  /** Days the shadow watched (both prices fresh). */
  days: number
  decisions: number
  bnUsd: number
  hlUsd: number
  /** Hyperliquid minus Binance, in all, and per day of watching. */
  diffUsd: number
  perDayUsd: number
  /** Standard deviation of one day's difference, and the standard error of the daily mean, from the
   *  hourly blocks (hours watched at least half way). Null with fewer than two such hours. */
  sdDayUsd: number | null
  seUsd: number | null
  /** Hourly blocks behind the spread. */
  blocks: number
  significant: boolean
  verdict: string
  /** Each UTC day: hours watched, decisions, and the difference. */
  daily: { day: string; hours: number; decisions: number; bnUsd: number; hlUsd: number; diffUsd: number }[]
}

/** The shadow's totals, their spread, and the verdict of the rule fixed in advance. */
export function shadowStats(hours: ShadowHour[], minDays = SHADOW_MIN_DAYS, winUsd = SHADOW_WIN_USD): ShadowStats {
  let sec = 0
  let n = 0
  let bn = 0
  let hl = 0
  const perHour: number[] = []
  const byDay = new Map<string, { hours: number; decisions: number; bnUsd: number; hlUsd: number; sec: number }>()
  for (const x of hours) {
    sec += x.sec
    n += x.n
    bn += x.bnUsd
    hl += x.hlUsd
    if (x.sec >= FULL_HOUR_SEC) perHour.push(((x.hlUsd - x.bnUsd) * 3600) / Math.min(3600, x.sec))
    const day = new Date(x.h * HOUR_MS).toISOString().slice(0, 10)
    const d = byDay.get(day) ?? { hours: 0, decisions: 0, bnUsd: 0, hlUsd: 0, sec: 0 }
    d.sec += x.sec
    d.decisions += x.n
    d.bnUsd += x.bnUsd
    d.hlUsd += x.hlUsd
    byDay.set(day, d)
  }
  const days = sec / 86_400
  const diff = hl - bn
  const perDay = days > 0 ? diff / days : 0
  const k = perHour.length
  const mean = k ? perHour.reduce((a, b) => a + b, 0) / k : 0
  const sdHour = k > 1 ? Math.sqrt(perHour.reduce((a, b) => a + (b - mean) ** 2, 0) / (k - 1)) : 0
  const sdDay = sdHour * Math.sqrt(24)
  const se = k > 1 ? (24 * sdHour) / Math.sqrt(k) : Infinity
  const significant = days >= minDays && k > 1 && perDay - 2 * se >= winUsd
  const signed = `${perDay >= 0 ? '+' : '−'}$${Math.abs(perDay).toFixed(2)}`
  let verdict: string
  if (!n) verdict = 'no settled decisions yet'
  else if (significant) verdict = `Hyperliquid wins by ${signed}/day at 2 standard errors; switching the price source needs an owner's approval`
  else if (days < minDays) verdict = `not yet significant (${days.toFixed(1)} of ${minDays} days)`
  else verdict = `not significant: Binance stays (Hyperliquid must win by at least $${winUsd.toFixed(2)}/day at 2 standard errors)`
  return {
    days,
    decisions: n,
    bnUsd: bn,
    hlUsd: hl,
    diffUsd: diff,
    perDayUsd: perDay,
    sdDayUsd: k > 1 ? sdDay : null,
    seUsd: k > 1 ? se : null,
    blocks: k,
    significant,
    verdict,
    daily: [...byDay.entries()].map(([day, d]) => ({ day, hours: Math.round((d.sec / 3600) * 10) / 10, decisions: d.decisions, bnUsd: d.bnUsd, hlUsd: d.hlUsd, diffUsd: d.hlUsd - d.bnUsd })),
  }
}
