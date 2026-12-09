// Index launchpad maths shared by the site and the server. No imports: the server loads this file
// directly.

/** Supply of every index token, in whole tokens. */
export const INDEX_SUPPLY = 1_000_000_000
export const INDEX_TICK_SPACING = 10
export const MIN_WEIGHT_PCT = 5
export const MAX_ASSETS = 5

/**
 * The launch tick for one pool: the token's price in the asset, as 1.0001^tick raw asset units per
 * raw token unit (the token has 18 decimals). The contract rounds it up to the tick spacing.
 */
export function startTick(tokenUsd: number, assetUsd: number, assetDecimals: number): number {
  if (!(tokenUsd > 0) || !(assetUsd > 0)) throw new Error('prices must be positive')
  const raw = (tokenUsd / assetUsd) * 10 ** (assetDecimals - 18)
  return Math.floor(Math.log(raw) / Math.log(1.0001))
}

/** The dollar price of one token at the tick the contract will really use (rounded up to the spacing). */
export function launchUsd(tick: number, assetUsd: number, assetDecimals: number): number {
  const at = Math.ceil(tick / INDEX_TICK_SPACING) * INDEX_TICK_SPACING
  return 1.0001 ** at * 10 ** (18 - assetDecimals) * assetUsd
}

/** Whole-token weights (percent) to basis points that add to exactly 10,000. */
export function weightsBps(pcts: number[]): number[] {
  const bps = pcts.map((p) => Math.round(p * 100))
  const diff = 10_000 - bps.reduce((a, b) => a + b, 0)
  if (bps.length) bps[bps.indexOf(Math.max(...bps))] += diff
  return bps
}

/** Fee split of one trade, as the contract books it: protocol first, then holders and creator. */
export function feeSplit(fee: bigint, protocolBps: number, holdersBps: number) {
  const protocol = (fee * BigInt(protocolBps)) / 10_000n
  const rest = fee - protocol
  const holders = (rest * BigInt(holdersBps)) / 10_000n
  return { protocol, holders, creator: rest - holders }
}

// ---------- pool maths ----------
// Each index pool holds one locked range of token liquidity: from the launch price to the far end
// of the price scale, so its liquidity is constant and a swap can be worked out exactly here.

const Q96 = 2 ** 96
const MAX_TICK = 887272
const usableEdge = Math.floor(MAX_TICK / INDEX_TICK_SPACING) * INDEX_TICK_SPACING
const sqrtAt = (tick: number) => Math.exp((tick * Math.log(1.0001)) / 2)

export interface IndexPoolState {
  /** Uniswap's sqrtPriceX96, as a decimal string or bigint. */
  sqrtPriceX96: string | bigint
  liquidity: string | bigint
  /** Is the index token currency0 of the pool? */
  tokenIs0: boolean
  assetDecimals: number
  /** The pool's share of the 1B supply, in whole tokens. */
  allocation: number
}

const sOf = (p: IndexPoolState) => Number(BigInt(p.sqrtPriceX96)) / Q96
const lOf = (p: IndexPoolState) => Number(BigInt(p.liquidity))

/** One token's price in whole units of the asset. */
export function tokenInAsset(p: IndexPoolState): number {
  const s = sOf(p)
  const raw = p.tokenIs0 ? s * s : 1 / (s * s)
  return raw * 10 ** (18 - p.assetDecimals)
}

/** The far end of the range and its launch end, as sqrt prices (raw, token1 per token0). */
function edges(p: IndexPoolState): { far: number; launch: number } {
  const L = lOf(p)
  const alloc = p.allocation * 1e18
  if (p.tokenIs0) {
    // tokens = L (1/sLaunch - 1/sFar)
    const far = sqrtAt(usableEdge)
    return { far, launch: 1 / (alloc / L + 1 / far) }
  }
  // tokens = L (sLaunch - sFar)
  const far = sqrtAt(-usableEdge)
  return { far, launch: alloc / L + far }
}

/** What the pool holds now: index tokens still for sale and the asset paid in (raw units). */
/** Less than one raw unit is floating-point noise around the launch price, not an amount. */
const dust = (x: number) => (x >= 1 ? x : 0)

export function poolHoldings(p: IndexPoolState): { tokensLeft: number; assetIn: number; launchTokenInAsset: number } {
  const s = sOf(p)
  const L = lOf(p)
  if (!(L > 0)) return { tokensLeft: 0, assetIn: 0, launchTokenInAsset: 0 }
  const { far, launch } = edges(p)
  const scale = 10 ** (18 - p.assetDecimals)
  if (p.tokenIs0) {
    const c = Math.max(s, launch)
    return { tokensLeft: L * (1 / c - 1 / far), assetIn: dust(L * (c - launch)), launchTokenInAsset: launch * launch * scale }
  }
  const c = Math.min(s, launch)
  return { tokensLeft: L * (c - far), assetIn: dust(L * (1 / c - 1 / launch)), launchTokenInAsset: (1 / (launch * launch)) * scale }
}

export interface Quote {
  /** Raw units of what comes out (tokens for a buy, the asset for a sell), after the fee. */
  out: number
  /** Raw units of the asset kept as the fee. */
  fee: number
  /** How far the trade moves the price, in percent. */
  impactPct: number
  /** Only part of a sell fits: the pool has no more of the asset to pay out. */
  partial: boolean
}

/** An exact-input trade: `amountIn` raw units of the asset (buy) or of the token (sell). The hook
 *  takes its fee from the asset side: off the input on a buy, off the output on a sell. */
export function quoteTrade(p: IndexPoolState, side: 'buy' | 'sell', amountIn: number, feeBps: number): Quote {
  const s = sOf(p)
  const L = lOf(p)
  if (!(amountIn > 0) || !(L > 0)) return { out: 0, fee: 0, impactPct: 0, partial: false }
  const { launch } = edges(p)
  if (side === 'buy') {
    const fee = Math.floor((amountIn * feeBps) / 10_000)
    const x = amountIn - fee
    if (p.tokenIs0) {
      const s2 = s + x / L
      return { out: L * (1 / s - 1 / s2), fee, impactPct: ((s2 * s2) / (s * s) - 1) * 100, partial: false }
    }
    const s2 = (L * s) / (L + x * s)
    return { out: L * (s - s2), fee, impactPct: ((s * s) / (s2 * s2) - 1) * 100, partial: false }
  }
  // sell: tokens in, the asset out, down to the launch price at most
  if (p.tokenIs0) {
    let s2 = (L * s) / (L + amountIn * s)
    const partial = s2 < launch
    if (partial) s2 = launch
    const gross = L * (s - s2)
    const fee = Math.floor((gross * feeBps) / 10_000)
    return { out: gross - fee, fee, impactPct: (1 - (s2 * s2) / (s * s)) * 100, partial }
  }
  let s2 = s + amountIn / L
  const partial = s2 > launch
  if (partial) s2 = launch
  const gross = L * (1 / s - 1 / s2)
  const fee = Math.floor((gross * feeBps) / 10_000)
  return { out: gross - fee, fee, impactPct: (1 - (s * s) / (s2 * s2)) * 100, partial }
}

/**
 * A pool as it opens, for quoting the creator's first buy before the token exists. Works in the
 * token's own terms (the price of one token in the asset), which gives the same amounts whichever
 * side of the pool the token lands on.
 */
export function launchState(tick: number, allocation: number, assetDecimals: number): IndexPoolState {
  const at = Math.ceil(tick / INDEX_TICK_SPACING) * INDEX_TICK_SPACING
  const q = sqrtAt(at)
  const far = sqrtAt(usableEdge)
  const L = (allocation * 1e18) / (1 / q - 1 / far)
  return { sqrtPriceX96: BigInt(Math.round(q * Q96)), liquidity: BigInt(Math.floor(L)), tokenIs0: true, assetDecimals, allocation }
}
