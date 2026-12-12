// The pool arbitrage's decisions that depend only on numbers (taker.ts feeds them; npm run unit-test
// checks them): how much a trade back toward fair takes and gives, and when a watch record is good
// enough to trade for real.

/** A v3 swap within one range of liquidity L, prices as sqrt(raw stablecoin per raw coin).
 *  sell: coin in, stablecoin out. buy: stablecoin in, coin out. Amounts raw. */
export function swapOut(side: 'buy' | 'sell', amountIn: number, s0: number, L: number, fee: number) {
  if (side === 'sell') {
    const s1 = 1 / (1 / s0 + (amountIn * (1 - fee)) / L)
    return L * (s0 - s1)
  }
  const s1 = s0 + (amountIn * (1 - fee)) / L
  return L * (1 / s0 - 1 / s1)
}

export interface TradePlan {
  side: 'buy' | 'sell'
  amountIn: number
  out: number
  inUsd: number
  outUsd: number
  /** Dollars over fair after gas, if it lands on this state. */
  expected: number
  /** The least output that keeps it at or above fair after gas; below it the trade reverts. */
  minOut: number
}

/** The trade that moves the pool back to fair·(1 ± (fee + edge)), within the inventory and the cap.
 *  `nativeDec`/`stableDec` are the coins' decimals; inventory raw. Null when not worth sending. */
export function planTrade(x: { side: 'buy' | 'sell'; s0: number; L: number; fair: number; fee: number; edge: number; native: number; stable: number; maxUsd: number; gasUsd: number; nativeDec?: number; stableDec: number }): TradePlan | null {
  const nd = 10 ** (x.nativeDec ?? 18)
  const sd = 10 ** x.stableDec
  const sell = x.side === 'sell'
  const st = Math.sqrt(x.fair * (sell ? 1 + x.fee + x.edge : 1 - x.fee - x.edge) * (sd / nd))
  let amountIn: number
  if (sell) {
    if (st >= x.s0) return null
    const want = (x.L * (1 / st - 1 / x.s0)) / (1 - x.fee)
    amountIn = Math.min(want, x.native, (x.maxUsd / x.fair) * nd)
  } else {
    if (st <= x.s0) return null
    const want = (x.L * (st - x.s0)) / (1 - x.fee)
    amountIn = Math.min(want, x.stable, x.maxUsd * sd)
  }
  if (!(amountIn > 0)) return null
  const out = swapOut(x.side, amountIn, x.s0, x.L, x.fee)
  const inUsd = sell ? (amountIn / nd) * x.fair : amountIn / sd
  const outUsd = sell ? out / sd : (out / nd) * x.fair
  const expected = outUsd - inUsd - x.gasUsd
  if (inUsd < 1 || expected < 0.002) return null
  const floorUsd = inUsd + x.gasUsd
  const minOut = sell ? floorUsd * sd : (floorUsd / x.fair) * nd
  return { side: x.side, amountIn, out, inUsd, outUsd, expected, minOut }
}

export interface WatchRecord {
  startedAt: number
  /** Trades that would have landed above their minimum output. */
  fills: number
  /** Trades whose gap had closed by the time they landed: they would have reverted. */
  reverts: number
  /** Dollars over fair after gas of the fills, less the reverts' gas. */
  netUsd: number
}

/** Whether a watch record earns the right to trade for real, and why (not). */
export function watchVerdict(w: WatchRecord, now: number, minMinutes: number, minFills: number): { live: boolean; why: string } {
  const mins = (now - w.startedAt) / 60_000
  if (mins < minMinutes) return { live: false, why: `watching for ${Math.floor(mins)} of ${minMinutes} minutes` }
  if (w.fills < minFills) return { live: false, why: `${w.fills} of the ${minFills} trades that would have filled` }
  if (w.fills < w.reverts) return { live: false, why: `more would have reverted (${w.reverts}) than filled (${w.fills})` }
  if (!(w.netUsd > 0)) return { live: false, why: `the trades that would have filled made $${w.netUsd.toFixed(3)} after gas` }
  return { live: true, why: `${w.fills} trades would have filled and ${w.reverts} reverted in ${Math.round(mins)} minutes, +$${w.netUsd.toFixed(3)} after gas` }
}

/** Dollars of native coin the taker's own book may take: its capital, within what is free above the
 *  gas reserve, the coin set aside for the burn and a small cushion. Null when under $10. */
export function bookFunding(capitalUsd: number, freeNativeUsd: number) {
  const use = Math.min(capitalUsd, freeNativeUsd)
  return use >= 10 ? use : null
}

/** A start with the pool arbitrage turned off in its settings while the chain's agent is live: an own
 *  book it still holds (allocated mode) is retired. Its coins stay in the wallet and are the treasury's
 *  from then on, free for the dollar picks and own liquidity, so a later start with it turned on again
 *  must make a new book from the treasury rather than trust the old one, whose coins may be in use
 *  elsewhere by then. Not in paper mode, where nothing signs and the coins stay where they are. */
export function retireBookOnStart(x: { on: boolean; agentLive: boolean; allocated: boolean; book: { own?: unknown; start?: unknown } }) {
  return !x.on && x.agentLive && x.allocated && !!(x.book.own || x.book.start)
}

/** The pool arbitrage's stop: its yardstick (below) more than `maxLossUsd` down halts its trading (and
 *  alerts the owners once). `by` names the figure that is down. Null while within the limit. */
export function lossHalt(pnlUsd: number, maxLossUsd: number, by = 'against holding'): string | null {
  if (!(pnlUsd < -maxLossUsd)) return null
  return `down $${(-pnlUsd).toFixed(2)} ${by}, over the $${maxLossUsd.toFixed(2)} limit`
}

/** A stop's alert goes out when the stop first halts the trading, and again only after an hour, so a
 *  book that hovers at its limit does not send one a second. */
export const STOP_REALERT_MS = 3_600_000
export function stopAlertDue(x: { stopped: boolean; alerted: boolean; lastAlertAt: number }, now: number) {
  return x.stopped && !x.alerted && now - x.lastAlertAt >= STOP_REALERT_MS
}

// ------------------------------------------------------------------ the yardstick
// A trade is valued where the pool settled, not at the taker's own fair. Its own fair (Binance times
// the 10-minute median of the pool's price over Binance's, measured BEFORE the trade) favours every
// trade: the pool keeps drifting the way the trade was betting against. Replayed on the live book
// (December 2026, 264 trades over 2.3 days) the own fair said +$0.82 a day after gas and the settled
// price +$0.28. Settled fair = Binance's price 2 s after the trade times the median ratio of the
// 1–11 minutes AFTER it, so a trade counts only once those 11 minutes have passed.

/** When the ratio window of a trade at `t` opens and closes, ms after the trade. */
export const SETTLE_FROM_MS = 60_000
export const SETTLE_TO_MS = 660_000
/** The least ratio samples in that window for a settled price; with fewer the trade counts as open. */
export const SETTLE_MIN_SAMPLES = 30

/** The settled fair of a trade at `t`: `bnLater` (Binance's mid about 2 s after it) times the median of
 *  the pool/Binance ratios sampled 1 to 11 minutes after it. Null with too few samples in that window. */
export function settledFair(t: number, bnLater: number, ratios: { t: number; r: number }[]): number | null {
  if (!(bnLater > 0)) return null
  const xs = ratios.filter((x) => x.t >= t + SETTLE_FROM_MS && x.t <= t + SETTLE_TO_MS && x.r > 0).map((x) => x.r)
  if (xs.length < SETTLE_MIN_SAMPLES) return null
  xs.sort((a, b) => a - b)
  const m = xs.length >> 1
  const med = xs.length % 2 ? xs[m] : (xs[m - 1] + xs[m]) / 2
  return bnLater * med
}

/** Dollars a trade made at a given fair, after its gas. sell: gave `native` coin for `stable` dollars. */
export function settledProfit(side: 'buy' | 'sell', native: number, stable: number, fair: number, gasUsd: number) {
  return (side === 'sell' ? stable - native * fair : native * fair - stable) - gasUsd
}

/** A trade not yet settled counts its gas and any loss at its own fair, never a gain. */
export function openTradeValue(ownProfitUsd: number, gasUsd: number) {
  return Math.min(ownProfitUsd, -gasUsd)
}

/** The one figure the halt rule and the burn go by: the smaller of what the trades made at settled
 *  prices and how far the book is ahead of holding its starting coins. A gain from the coin's price
 *  alone never counts, and neither does a trade's edge before the pool has settled. */
export function yardstick(realizedSettledUsd: number, vsHoldUsd: number) {
  return Math.min(realizedSettledUsd, vsHoldUsd)
}
