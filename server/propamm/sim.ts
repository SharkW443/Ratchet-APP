// A prop AMM replayed against real flow. It quotes the fair price it last pushed on chain, plus
// and minus a half-spread, and wins a trade when its price beats what the trader actually got.
// Every trade it wins is marked out against the fair price a little later: a positive markout
// is what quoting earned, a negative one is what faster traders took from a stale quote.
import type { Trade } from './flow.ts'

export interface Params {
  /** Distance from fair value to our bid and to our ask, in basis points. */
  halfSpreadBps: number
  /** Seconds between a price on Binance and our quote reflecting it, at least 1. */
  latencySec: number
  /** Most dollars we fill of a single trade. */
  maxTradeUsd: number
  /** Seconds after the trade at which the position is valued. */
  markoutSec: number
  /** Cost of hedging what we bought or sold elsewhere, in basis points of the trade. */
  hedgeBps: number
  /** We push a new price when fair value moved this many basis points from the last push. */
  updateThresholdBps: number
  /** Dollars of gas per price push. */
  updateGasUsd: number
  /** The side a fast move runs toward widens by this many times the last 3 seconds' move (0 = fixed spread). */
  volMult?: number
  /** Re-push the same quote after this many seconds so it does not expire on chain (0 = never). */
  heartbeatSec?: number
}

export interface Result {
  trades: number
  won: number
  volumeUsd: number
  /** Markout P&L of the trades won, before hedging and gas. */
  grossUsd: number
  hedgeUsd: number
  updates: number
  gasUsd: number
  netUsd: number
}

/** Fair price at second `s`, carrying the last close forward over missing seconds. */
export function fairAt(fair: Map<number, number>) {
  const keys = [...fair.keys()].sort((a, b) => a - b)
  const first = keys[0]
  const last = keys[keys.length - 1]
  const dense = new Map<number, number>()
  let p = fair.get(first) ?? 0
  for (let s = first; s <= last; s++) {
    p = fair.get(s) ?? p
    dense.set(s, p)
  }
  return (t: number) => dense.get(Math.min(last, Math.max(first, Math.floor(t)))) ?? 0
}

/** Ratio between the pools' mid price and Binance's (USDC vs USDT and the like), by median. */
export function basis(trades: Trade[], fair: (t: number) => number) {
  const r = trades.map((x) => x.mid / fair(x.t)).filter((v) => isFinite(v) && v > 0).sort((a, b) => a - b)
  return r.length ? r[Math.floor(r.length / 2)] : 1
}

export function simulate(trades: Trade[], fairRaw: (t: number) => number, b: number, p: Params, from: number, to: number): Result {
  const fair = (t: number) => fairRaw(t) * b
  // The quote on chain: re-posted once a second when its bid or ask moved past the threshold.
  // With volMult, the side a fast move runs toward widens by the last 3 seconds' move.
  const pushed = new Map<number, { bid: number; ask: number }>()
  let last: { bid: number; ask: number } | undefined
  let lastAt = -Infinity
  let updates = 0
  const base = p.halfSpreadBps
  for (let s = Math.floor(from) - 5; s <= Math.ceil(to); s++) {
    const f = fair(s)
    const run = ((f - fair(s - 3)) / fair(s - 3)) * 1e4 || 0
    const k = p.volMult ?? 0
    const bid = f * (1 - (base + k * Math.max(0, -run)) / 1e4)
    const ask = f * (1 + (base + k * Math.max(0, run)) / 1e4)
    const moved = !last || Math.max(Math.abs(bid / last.bid - 1), Math.abs(ask / last.ask - 1)) * 1e4 >= p.updateThresholdBps
    if (moved || (p.heartbeatSec && s - lastAt >= p.heartbeatSec)) {
      last = { bid, ask }
      lastAt = s
      updates++
    }
    pushed.set(s, last!)
  }
  const quote = (t: number) => pushed.get(Math.floor(t) - Math.max(1, p.latencySec)) ?? { bid: fair(t) * (1 - base / 1e4), ask: fair(t) * (1 + base / 1e4) }

  let won = 0
  let volumeUsd = 0
  let grossUsd = 0
  for (const x of trades) {
    const { bid, ask } = quote(x.t)
    // A buyer comes to us if our ask is below what they paid; a seller if our bid is above.
    const ours = x.buy ? ask < x.price : bid > x.price
    if (!ours) continue
    const px = x.buy ? ask : bid
    const units = Math.min(x.native, p.maxTradeUsd / px)
    const later = fair(x.t + p.markoutSec)
    won++
    volumeUsd += units * px
    grossUsd += x.buy ? units * (px - later) : units * (later - px)
  }
  const hedgeUsd = (volumeUsd * p.hedgeBps) / 1e4
  const gasUsd = updates * p.updateGasUsd
  return { trades: trades.length, won, volumeUsd, grossUsd, hedgeUsd, updates, gasUsd, netUsd: grossUsd - hedgeUsd - gasUsd }
}
