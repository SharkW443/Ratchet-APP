// Concentrated-liquidity math (Uniswap v3/v4 style), with prices in USD per token.
// A position of liquidity L over [lo, hi] holds, at price p:
//   tokens = L · (1/√p − 1/√hi)   and   usd = L · (√p − √lo)
// clamped to the range edges when p is outside it.

export function amountsPerL(p: number, lo: number, hi: number) {
  const sp = Math.sqrt(Math.min(Math.max(p, lo), hi))
  const token = 1 / sp - 1 / Math.sqrt(hi)
  const usd = sp - Math.sqrt(lo)
  return { token, usd, value: token * p + usd }
}

/** Liquidity bought by `usd` of capital at price p in [lo, hi]. */
export function liquidityFor(usd: number, p: number, lo: number, hi: number) {
  return usd / amountsPerL(p, lo, hi).value
}

export function positionAmounts(L: number, p: number, lo: number, hi: number) {
  const a = amountsPerL(p, lo, hi)
  return { token: L * a.token, usd: L * a.usd, value: L * a.value }
}

export const inRange = (p: number, lo: number, hi: number) => p >= lo && p <= hi
