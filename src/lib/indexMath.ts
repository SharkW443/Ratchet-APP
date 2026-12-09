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
