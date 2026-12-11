// Concentrated-liquidity arithmetic for planning a wallet's deposit, in floating point on raw token
// units (the chain enforces the exact amounts through each transaction's limits). No imports: the
// server's unit tests read this file too.

/** Square root of the raw price (token1 units per token0 unit) at a tick. */
export const sqrtAtTick = (t: number) => Math.exp((t * Math.log(1.0001)) / 2)

/** Raw token amounts per unit of liquidity at sqrt price s (raw) in [sa, sb]. */
export function perUnit(s: number, sa: number, sb: number): [number, number] {
  const c = Math.min(Math.max(s, sa), sb)
  return [1 / c - 1 / sb, c - sa]
}

/** Liquidity the amounts a0 and a1 (raw) can fund in [sa, sb] at sqrt price s: the smaller side. */
export function liquidityFor(s: number, sa: number, sb: number, a0: number, a1: number) {
  const [u0, u1] = perUnit(s, sa, sb)
  const l0 = u0 > 0 ? a0 / u0 : Infinity
  const l1 = u1 > 0 ? a1 / u1 : Infinity
  const L = Math.min(l0, l1)
  return isFinite(L) ? L : 0
}

/**
 * The most liquidity a0 and a1 (raw) can fund in [sa, sb] wherever the sqrt price lands between lo
 * and hi: token0 binds at the low end (it takes the most token0 there), token1 at the high end. A
 * coin the range does not hold at today's sqrt price `s` and that is not on offer is left out, so a
 * one-sided deposit stays possible (if the price enters the range first, it fails and is planned again).
 */
export function liquidityBetween(lo: number, hi: number, s: number, sa: number, sb: number, a0: number, a1: number) {
  const [n0, n1] = perUnit(s, sa, sb)
  const [m0] = perUnit(lo, sa, sb)
  const [, m1] = perUnit(hi, sa, sb)
  const l0 = m0 > 0 && !(n0 === 0 && !(a0 > 0)) ? a0 / m0 : Infinity
  const l1 = m1 > 0 && !(n1 === 0 && !(a1 > 0)) ? a1 / m1 : Infinity
  const L = Math.min(l0, l1)
  return isFinite(L) && L > 0 ? L : 0
}

/** Liquidity a0 and a1 can fund that still fits if the price moves up to `band` (0.01 = 1%) either
 *  way before the deposit lands. */
export function liquidityInBand(s: number, sa: number, sb: number, a0: number, a1: number, band: number) {
  const k = Math.sqrt(1 + band)
  return liquidityBetween(s / k, s * k, s, sa, sb, a0, a1)
}

/** The most token1 liquidity L takes if the price moves up to `band` either way (raw). */
export const token1InBand = (L: number, s: number, sa: number, sb: number, band: number) => L * perUnit(s * Math.sqrt(1 + band), sa, sb)[1]

/** The least liquidity L pays out (principal, raw token0 and token1) if the price moves up to `band`
 *  either way before a withdrawal lands: token0 at the top of the band, token1 at the bottom. Any
 *  move inside the band passes; a larger one (a sandwich) fails and nothing is withdrawn. */
export function minOutInBand(L: number, s: number, sa: number, sb: number, band: number): [number, number] {
  const k = Math.sqrt(1 + band)
  return [L * perUnit(s * k, sa, sb)[0], L * perUnit(s / k, sa, sb)[1]]
}

/** Token1's share of a range's value at sqrt price s, valued in token0 (raw units both). */
export function share1(s: number, sa: number, sb: number) {
  const [u0, u1] = perUnit(s, sa, sb)
  const v1 = u1 / (s * s)
  return u0 + v1 > 0 ? v1 / (u0 + v1) : 0
}

/** A range of ±`pct` around `tick` on the spacing, as the treasury places its own
 *  (server/agent/trader.ts pickTicks). */
export function rangeAround(tick: number, spacing: number, pct: number): [number, number] {
  const centre = Math.round(tick / spacing) * spacing
  const half = Math.max(spacing, Math.ceil(Math.log(1 + pct) / Math.log(1.0001) / spacing) * spacing)
  return [centre - half, centre + half]
}

/** A range wholly above the price, `pct` wide: it holds token0 only, and turns into token1 as the
 *  price falls into it (for a WETH/TOKEN pool: ETH that buys the token as it gets cheaper). */
export function rangeAbove(tick: number, spacing: number, pct: number): [number, number] {
  const lo = Math.floor(tick / spacing) * spacing + spacing
  const span = Math.max(spacing, Math.ceil(Math.log(1 + pct) / Math.log(1.0001) / spacing) * spacing)
  return [lo, lo + span]
}

/**
 * How much of `e` (token0 to spend, valued in token0) should buy token1 so the deposit comes out in
 * the range's mix: `share` is token1's share of the range by value, `cost` (0 to 1) what the buy
 * loses to the pool's fee, the hook and the price move, `held` the value of token1 already in hand.
 * Never negative: when `held` covers the token1 side, nothing is bought.
 */
export function buyAmount(e: number, share: number, cost: number, held = 0) {
  if (!(share > 0)) return 0
  if (share >= 1) return Math.max(0, e)
  const b = (share * e - held * (1 - share)) / ((1 - cost) * (1 - share) + share)
  return Math.max(0, Math.min(e, b))
}

/** The sqrt price once token1 is dearer by `up` (0.02 = 2%): the price token1/token0 falls. */
export const sqrtAfterRise1 = (s: number, up: number) => s / Math.sqrt(1 + up)

/** What a buy of token1 with `paid` token0 lost, from the amount the quote gives back at sqrt price s
 *  (raw units both): fee, the hook's cut and price impact together, between 0 and 1. */
export const buyCost = (s: number, paid: number, got: number) => (paid > 0 ? Math.min(1, Math.max(0, 1 - got / (s * s) / paid)) : 0)
