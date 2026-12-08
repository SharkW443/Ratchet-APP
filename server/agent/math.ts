// Uniswap v4 concentrated-liquidity math, exact where it touches the chain (bigint),
// floating point only for display and planning.
// Convention in this agent: every pool is native ETH (currency0) / token (currency1).
// The pool price P = token per ETH; the token price we show is ETH per token = 1 / P.
// A higher token price is a LOWER tick.

export const Q96 = 1n << 96n
export const Q128 = 1n << 128n
export const MIN_TICK = -887272
export const MAX_TICK = 887272
const MAX_U256 = (1n << 256n) - 1n

export function sqrtAtTick(tick: number): bigint {
  const abs = BigInt(Math.abs(tick))
  if (abs > BigInt(MAX_TICK)) throw new Error('tick out of range')
  let r = (abs & 0x1n) !== 0n ? 0xfffcb933bd6fad37aa2d162d1a594001n : 0x100000000000000000000000000000000n
  const k: [bigint, bigint][] = [
    [0x2n, 0xfff97272373d413259a46990580e213an],
    [0x4n, 0xfff2e50f5f656932ef12357cf3c7fdccn],
    [0x8n, 0xffe5caca7e10e4e61c3624eaa0941cd0n],
    [0x10n, 0xffcb9843d60f6159c9db58835c926644n],
    [0x20n, 0xff973b41fa98c081472e6896dfb254c0n],
    [0x40n, 0xff2ea16466c96a3843ec78b326b52861n],
    [0x80n, 0xfe5dee046a99a2a811c461f1969c3053n],
    [0x100n, 0xfcbe86c7900a88aedcffc83b479aa3a4n],
    [0x200n, 0xf987a7253ac413176f2b074cf7815e54n],
    [0x400n, 0xf3392b0822b70005940c7a398e4b70f3n],
    [0x800n, 0xe7159475a2c29b7443b29c7fa6e889d9n],
    [0x1000n, 0xd097f3bdfd2022b8845ad8f792aa5825n],
    [0x2000n, 0xa9f746462d870fdf8a65dc1f90e061e5n],
    [0x4000n, 0x70d869a156d2a1b890bb3df62baf32f7n],
    [0x8000n, 0x31be135f97d08fd981231505542fcfa6n],
    [0x10000n, 0x9aa508b5b7a84e1c677de54f3e99bc9n],
    [0x20000n, 0x5d6af8dedb81196699c329225ee604n],
    [0x40000n, 0x2216e584f5fa1ea926041bedfe98n],
    [0x80000n, 0x48a170391f7dc42444e8fa2n],
  ]
  for (const [bit, m] of k) if ((abs & bit) !== 0n) r = (r * m) >> 128n
  if (tick > 0) r = MAX_U256 / r
  return (r >> 32n) + (r % (1n << 32n) === 0n ? 0n : 1n)
}

export const amount0For = (sa: bigint, sb: bigint, L: bigint) => (sa >= sb ? 0n : ((L << 96n) * (sb - sa)) / sb / sa)
export const amount1For = (sa: bigint, sb: bigint, L: bigint) => (sa >= sb ? 0n : (L * (sb - sa)) / Q96)
export const liquidityFor0 = (sa: bigint, sb: bigint, a0: bigint) => (sb <= sa ? 0n : (a0 * ((sa * sb) / Q96)) / (sb - sa))
export const liquidityFor1 = (sa: bigint, sb: bigint, a1: bigint) => (sb <= sa ? 0n : (a1 * Q96) / (sb - sa))

/** Amounts (currency0, currency1) held by liquidity L in [tickLower, tickUpper] at sqrt price sp. */
export function amountsFor(sp: bigint, tickLower: number, tickUpper: number, L: bigint): [bigint, bigint] {
  const sa = sqrtAtTick(tickLower)
  const sb = sqrtAtTick(tickUpper)
  if (sp <= sa) return [amount0For(sa, sb, L), 0n]
  if (sp < sb) return [amount0For(sp, sb, L), amount1For(sa, sp, L)]
  return [0n, amount1For(sa, sb, L)]
}

/** Largest L that fits both amounts at sqrt price sp. */
export function liquidityForAmounts(sp: bigint, tickLower: number, tickUpper: number, a0: bigint, a1: bigint): bigint {
  const sa = sqrtAtTick(tickLower)
  const sb = sqrtAtTick(tickUpper)
  if (sp <= sa) return liquidityFor0(sa, sb, a0)
  if (sp < sb) {
    const l0 = liquidityFor0(sp, sb, a0)
    const l1 = liquidityFor1(sa, sp, a1)
    return l0 < l1 ? l0 : l1
  }
  return liquidityFor1(sa, sb, a1)
}

/** Fees owed to a position since its last update, from fee growth (mod 2^256, as on chain). */
export function feesOwed(L: bigint, growthNow: bigint, growthLast: bigint) {
  const d = (growthNow - growthLast) & MAX_U256
  return (d * L) / Q128
}

// ---- floating-point helpers (token price in ETH per token) ----

/** ETH per token for a pool price given as sqrtPriceX96 (token is currency1). */
export function priceFromSqrt(sp: bigint, tokenDecimals: number) {
  const s = Number(sp) / 2 ** 96
  return 10 ** (tokenDecimals - 18) / (s * s)
}

export function priceFromTick(tick: number, tokenDecimals: number) {
  return 10 ** (tokenDecimals - 18) / 1.0001 ** tick
}

/** Exact (unaligned) tick for a token price in ETH. */
export function tickForPrice(priceEth: number, tokenDecimals: number) {
  return Math.log(10 ** (tokenDecimals - 18) / priceEth) / Math.log(1.0001)
}

export const floorTick = (t: number, spacing: number) => Math.floor(t / spacing) * spacing
export const ceilTick = (t: number, spacing: number) => Math.ceil(t / spacing) * spacing
export const minUsableTick = (s: number) => Math.ceil(MIN_TICK / s) * s
export const maxUsableTick = (s: number) => Math.floor(MAX_TICK / s) * s

/** Token units (float) from raw. */
export const units = (raw: bigint, decimals: number) => Number(raw) / 10 ** decimals
export const toRaw = (x: number, decimals: number) => BigInt(Math.floor(x * 10 ** Math.min(decimals, 18))) * 10n ** BigInt(Math.max(0, decimals - 18))
