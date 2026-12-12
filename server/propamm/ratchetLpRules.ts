// When the $RATCHET market making (ratchetLp.ts) re-centres, as pure functions for npm run unit-test.
//
// A re-centre takes the range out and puts it back next to the price on one side, without swapping:
// gas only, about two collects' worth (collect, burn and unwrap the fees, take the range out, mint).
// Once the position is one-sided it sits beside the price, never "in range", so it used to be set again
// every 30 minutes even when nothing had moved. Now:
//   - a range in the price, or already where a re-centre would put it (beside the price, on the side of
//     the coin it holds), holds the price: nothing to do, however long that lasts;
//   - once it stops holding, the first re-centre waits 5 min; while the price keeps running out of each
//     new range the wait grows to 15 min, then 30 min (1, 3 and 6 times PROPAMM_RATCHET_LP_RECENTRE_MIN),
//     so the range follows the price within half an hour at most instead of sitting out of it for hours;
//   - a range that holds the price for 1 h after a re-centre resets the wait to 5 min;
//   - never more than PROPAMM_RATCHET_LP_RECENTRES_PER_DAY (24) re-centres in any 24 hours.

export const RECENTRE = {
  /** Waits before the 1st, 2nd and 3rd-and-later re-centre of a run, in multiples of the base wait. */
  ladder: [1, 3, 6],
  /** A range that holds the price this many base waits (1 h at 5 min) after a re-centre resets the run. */
  resetAfter: 12,
  /** Re-centres allowed in any 24 hours, by default. Each costs about $0.013 of gas on Robinhood Chain at
   *  0.02 gwei (3 transactions, about 444,000 gas, measured on a fork; a collect alone costs $0.006-0.007):
   *  24 a day bound a price that never stops running to about $0.31 a day, against about $7 a day of fees
   *  the range earned in its first day ($0.72 at a tenth of that volume). */
  perDay: 24,
}

const MIN = 60_000
const DAY = 86_400_000

/** The run of re-centres, kept with the book across restarts. */
export interface RecentreRun {
  /** Re-centres since the range last held the price for the reset time. */
  streak: number
  /** When each re-centre of the last 24 hours was done (ms). */
  times: number[]
  /** Since when the range has held the price without a break (in it, or right beside it). */
  heldSince?: number
}

export const freshRun = (): RecentreRun => ({ streak: 0, times: [] })

/** The wait before the next re-centre of a run, in ms: 1, 3, then 6 times the base wait. */
export function recentreWaitMs(streak: number, baseMin: number) {
  const step = RECENTRE.ladder[Math.min(Math.max(0, Math.floor(streak)), RECENTRE.ladder.length - 1)]
  return step * Math.max(0, baseMin) * MIN
}

/** Re-centres done in the 24 hours before `now`. */
export const recentresInDay = (times: number[], now: number) => times.filter((t) => now - t < DAY && t <= now).length

/** Does the range hold the price: in range, or already exactly where a re-centre would set it. */
export function holdsPrice(x: { inRange: boolean; range: [number, number]; wouldSet: [number, number] }) {
  return x.inRange || (x.range[0] === x.wouldSet[0] && x.range[1] === x.wouldSet[1])
}

/** The run after one round's look at the range: the time it has held the price, and the reset once it
 *  held for resetAfter base waits. */
export function trackHold(run: RecentreRun, holds: boolean, now: number, baseMin: number): RecentreRun {
  if (!holds) return { ...run, heldSince: undefined }
  const heldSince = run.heldSince ?? now
  const reset = run.streak > 0 && now - heldSince >= RECENTRE.resetAfter * Math.max(0, baseMin) * MIN
  return { ...run, heldSince, streak: reset ? 0 : run.streak }
}

/** The run after a re-centre: one more in the streak and in the day's count. */
export function afterRecentre(run: RecentreRun, now: number): RecentreRun {
  return { streak: run.streak + 1, times: [...run.times.filter((t) => now - t < DAY), now], heldSince: undefined }
}

/** Is a re-centre due now, and if not, when and why. `awaySince` is when the range stopped holding the
 *  price (undefined while it holds). */
export function recentreDecision(x: { now: number; awaySince?: number; run: RecentreRun; baseMin: number; perDay: number }): { due: boolean; at: number | null; waitMs: number; why: string; capped: boolean } {
  const waitMs = recentreWaitMs(x.run.streak, x.baseMin)
  if (x.awaySince === undefined) return { due: false, at: null, waitMs, why: 'the range holds the price', capped: false }
  const after = x.awaySince + waitMs
  const day = x.run.times.filter((t) => x.now - t < DAY && t <= x.now).sort((a, b) => a - b)
  const cap = Math.max(0, Math.floor(x.perDay))
  // the day's count frees a slot once its oldest re-centre is 24 hours old
  const slotAt = day.length >= cap ? (cap > 0 ? day[day.length - cap] + DAY : Infinity) : -Infinity
  const at = Math.max(after, slotAt)
  if (x.now >= at) return { due: true, at, waitMs, why: `out of its place for ${Math.round((x.now - x.awaySince) / MIN)} min (wait ${fmt(waitMs)})`, capped: false }
  if (x.now < after) return { due: false, at, waitMs, why: `waits ${fmt(waitMs)} after the price left it${x.run.streak > 0 ? ` (re-centre ${x.run.streak + 1} in a row)` : ''}`, capped: false }
  return { due: false, at: Number.isFinite(at) ? at : null, waitMs, why: `${day.length} re-centres in the last 24 hours, the most allowed (${cap} a day)`, capped: true }
}

/** A wait in words: seconds, minutes, or hours. */
export function fmt(ms: number) {
  const m = ms / MIN
  if (m < 1) return `${Math.round(ms / 1000)} s`
  if (m < 120) return `${Math.round(m)} min`
  return `${+(m / 60).toFixed(1)} h`
}
