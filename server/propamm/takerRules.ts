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

/** The pool arbitrage's stop: down more than `maxLossUsd` against holding its starting coins halts
 *  its trading (and alerts the owners once). Null while within the limit. */
export function lossHalt(pnlUsd: number, maxLossUsd: number): string | null {
  if (!(pnlUsd < -maxLossUsd)) return null
  return `down $${(-pnlUsd).toFixed(2)} against holding, over the $${maxLossUsd.toFixed(2)} limit`
}

/** A stop's alert goes out when the stop first halts the trading, and again only after an hour, so a
 *  book that hovers at its limit does not send one a second. */
export const STOP_REALERT_MS = 3_600_000
export function stopAlertDue(x: { stopped: boolean; alerted: boolean; lastAlertAt: number }, now: number) {
  return x.stopped && !x.alerted && now - x.lastAlertAt >= STOP_REALERT_MS
}
