// The dollar picks' decisions that depend only on numbers (server/agent/dollarPicks.ts acts on
// them; npm run unit-test checks them). No chain access here.
import { amountsFor, units } from './math.ts'
import type { DollarFeed, PickSpec } from './pickFeed.ts'

export const DOLLAR = {
  /** Smallest position worth its gas. */
  minUsd: 20,
  /** Dollar picks held at once. */
  maxPositions: 2,
  /** Leave when the position is worth this much less than the dollars put in (fees included). */
  stopLossPct: 10,
  /** Swaps inside the pick's own pool and the change of native coin into dollars. */
  slippagePct: 0.5,
  /** Taking a range out: the minimums allow the price this far from the last read. */
  exitSlippagePct: 1,
  /** A range with no re-centre rule is set again once it is this old and has left the price... */
  dailyMs: 24 * 3_600_000,
  /** ...and has stayed out of it at least this long. */
  outMinMs: 3_600_000,
  /** A pick list older than this starts nothing new (exits on avoid wait for a fresh one too). */
  feedFreshMs: 6 * 3_600_000,
  loopMs: 60_000,
  /** After a failed entry, wait this long before that pool again. */
  retryMs: 30 * 60_000,
}

type Side = { tokenIs0: boolean; decimals: number; stableDecimals: number }

/** A dollar pick worth holding: the same bar as the agent's own picks. */
export function dollarWanted(f: DollarFeed) {
  return f.verdict === 'provide' && f.confidence === 'high' && !!f.spec && f.spec.width !== null && (f.score ?? 0) > 0
}

/** Dollars per whole token at a v4 sqrt price. */
export function tokenUsd(sqrtP: bigint, f: Side) {
  const s = Number(sqrtP) / 2 ** 96
  const raw = s * s // raw currency1 per raw currency0
  return f.tokenIs0 ? raw * 10 ** (f.decimals - f.stableDecimals) : 10 ** (f.decimals - f.stableDecimals) / raw
}

/** [currency0, currency1] as [token, stablecoin], and back. */
export const toSides = (a: readonly [bigint, bigint], tokenIs0: boolean): [bigint, bigint] => (tokenIs0 ? [a[0], a[1]] : [a[1], a[0]])
export const toCurrencies = (token: bigint, stable: bigint, tokenIs0: boolean): [bigint, bigint] => (tokenIs0 ? [token, stable] : [stable, token])

/** Share of a range's value held in the token at this price, 0 to 1. */
export function tokenShare(sqrtP: bigint, tickLower: number, tickUpper: number, f: Side) {
  const [tok, st] = toSides(amountsFor(sqrtP, tickLower, tickUpper, 10n ** 24n), f.tokenIs0)
  const tv = units(tok, f.decimals) * tokenUsd(sqrtP, f)
  const sv = units(st, f.stableDecimals)
  return tv + sv > 0 ? tv / (tv + sv) : 0.5
}

/** How many dollars a new dollar pick may have: the stablecoin first, then native coin above the
 *  share of the treasury kept in it. */
export function funding(x: { native: string; stableUsd: number; nativeUsd: number; equityUsd: number; keepNativePct: number; gasUsd: number; maxUsd: number; minUsd: number }) {
  const keep = Math.max(x.gasUsd, (x.equityUsd * x.keepNativePct) / 100)
  const spare = Math.max(0, x.nativeUsd - keep)
  const size = Math.min(x.maxUsd, x.stableUsd + spare)
  if (!(size >= x.minUsd)) {
    return { size: 0, fromStable: 0, fromNative: 0, why: `$${(x.stableUsd + spare).toFixed(2)} of dollars and spare ${x.native} is under the $${x.minUsd} smallest position (${x.keepNativePct}% of the treasury stays in ${x.native})` }
  }
  const fromStable = Math.min(size, x.stableUsd)
  return { size, fromStable, fromNative: size - fromStable, why: '' }
}

/** Time to set the range again around the price. */
export function recentreDue(p: { spec: PickSpec; rangeAt: number; outSince?: number }, t: number) {
  if (p.outSince === undefined) return false
  const out = t - p.outSince
  if (p.spec.rebalanceAfterSec !== null) return out >= p.spec.rebalanceAfterSec * 1000
  return out >= DOLLAR.outMinMs && t - p.rangeAt >= DOLLAR.dailyMs
}

/** Why a dollar pick must close now, or null. */
export function dollarExitReason(x: { worthUsd: number; depositUsd: number; feed?: DollarFeed }) {
  return dollarExit(x)?.why ?? null
}

/** Why a dollar pick must close now and whether a stop rule closed it (the stop loss), or null. */
export function dollarExit(x: { worthUsd: number; depositUsd: number; feed?: DollarFeed }): { why: string; stop: boolean } | null {
  if (x.feed && x.feed.verdict === 'avoid') return { why: 'The replay of the latest swaps no longer beats holding: left the pick.', stop: false }
  if (x.worthUsd < x.depositUsd * (1 - DOLLAR.stopLossPct / 100)) return { why: `Stop loss: worth $${x.worthUsd.toFixed(2)} against $${x.depositUsd.toFixed(2)} put in.`, stop: true }
  return null
}

/** What a round does with an open dollar pick. Exits come first (an owner's request, then the rules), so
 *  a re-centre that keeps failing never keeps a position past its stop loss; a re-centre waits while
 *  the agent is paused. */
export function dollarStep(x: { exitAsked?: string; worthUsd: number; depositUsd: number; feed?: DollarFeed; recentreDue: boolean; paused: boolean }): { act: 'exit'; why: string; stop: boolean; owner: boolean } | { act: 'recentre' } | null {
  if (x.exitAsked) return { act: 'exit', why: x.exitAsked, stop: false, owner: true }
  const e = dollarExit(x)
  if (e) return { act: 'exit', ...e, owner: false }
  if (x.recentreDue && !x.paused) return { act: 'recentre' }
  return null
}

// ------------------------------------------------------------------ an owner's close blocks the pair

/** Pairs an owner closed, by the token beside the dollars (lower case): every pool of that pair stays
 *  shut until an owner allows it again (dollarAllow). */
export type ClosedPairs = Record<string, { pair: string; at: number }>

/** Books written before a close blocked the whole pair kept the closed pool ids only (`ownerClosed`,
 *  pool id -> when). A pool id whose pair is known (a position the book held there, or a pick listed
 *  now) becomes its pair's block; one not known yet stays and keeps blocking its own pool. */
export function migrateClosed(legacy: Record<string, number> | undefined, pairs: ClosedPairs | undefined, known: { poolId: string; token: string; pair: string }[]): { pairs: ClosedPairs; legacy: Record<string, number> } {
  const outPairs: ClosedPairs = { ...pairs }
  const outLegacy: Record<string, number> = {}
  for (const [pid, at] of Object.entries(legacy ?? {})) {
    const k = known.find((x) => x.poolId.toLowerCase() === pid.toLowerCase())
    if (!k) {
      outLegacy[pid.toLowerCase()] = at
      continue
    }
    const tok = k.token.toLowerCase()
    outPairs[tok] = { pair: outPairs[tok]?.pair ?? k.pair, at: Math.min(outPairs[tok]?.at ?? at, at) }
  }
  return { pairs: outPairs, legacy: outLegacy }
}

/** Whether an owner's close keeps this pick shut: its pair, in any pool, or its own pool under a book
 *  written before pairs were blocked. */
export function ownerBlocked(f: { poolId: string; token: string }, pairs: ClosedPairs | undefined, legacy?: Record<string, number>) {
  return !!pairs?.[f.token.toLowerCase()] || !!legacy?.[f.poolId.toLowerCase()]
}

/** The closed pairs an owner's dollarAllow names: the pair ("SPY/USDG", any case), its token's address,
 *  or the id of any pool of it the book knows. Returns their keys (tokens, lower case). */
export function allowMatches(id: string, pairs: ClosedPairs | undefined, known: { poolId: string; token: string }[]): string[] {
  const want = id.trim().toLowerCase()
  if (!want) return []
  return Object.entries(pairs ?? {})
    .filter(([tok, c]) => tok === want || c.pair.toLowerCase() === want || known.some((k) => k.token.toLowerCase() === tok && k.poolId.toLowerCase() === want))
    .map(([tok]) => tok)
}
