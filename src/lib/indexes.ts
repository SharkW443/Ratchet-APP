// The index launchpad as the server reports it (server/indexes/service.ts), and the dollar maths
// the pages share.
import type { ChainId } from './chains'

export interface IndexAsset {
  address: string
  symbol: string
  name: string
  decimals: number
  usd: number | null
  native: boolean
  stable: boolean
}

export interface IndexPool {
  k: number
  asset: IndexAsset
  weightPct: number
  poolId: string
  key: { currency0: string; currency1: string; fee: number; tickSpacing: number; hooks: string }
  tokenIs0: boolean
  sqrtPriceX96: string | null
  liquidity: string | null
  tick: number | null
  tokenInAsset: number | null
  tokenUsd: number | null
  launchTokenUsd: number | null
  tokensLeft: number | null
  assetIn: number | null
  raisedUsd: number
  volume24hUsd: number
  fees24hUsd: number
  change24hPct: number | null
}

export interface IndexSummary {
  chain: ChainId
  /** The index number on its launcher. */
  id: number
  /** What the site and the chat call it: the number, or v1-<number> for an index on the first
   *  launcher once a newer one is live. */
  key?: string
  /** The launcher (Uniswap v4 hook) it trades through and claims from. */
  launcher?: string
  token: string
  name: string
  symbol: string
  about: string
  creator: string
  launchedAt: number
  launchTx: string
  feePct: number
  split: { protocolPct: number; holdersPct: number; creatorPct: number }
  priceUsd: number | null
  launchPriceUsd: number | null
  sinceLaunchPct: number | null
  fdvUsd: number | null
  raisedUsd: number
  volume24hUsd: number
  fees24hUsd: number
  feesUsd: number
  holdersEarnedUsd: number
  trades: number
  holders: number
  pools: IndexPool[]
}

export interface IndexDetail extends IndexSummary {
  topHolders: { address: string; tokens: number; pct: number }[]
  launcher: string
}

export interface LaunchpadChain {
  chain: ChainId
  deployed: boolean
  ready?: boolean
  error?: string
  launcher?: string
  native?: string
  terms?: { feePct: number; protocolPct: number; creationFee: string; paused: boolean }
  assets?: IndexAsset[]
  indexes: IndexSummary[]
  /** Earlier launchers still read for their indexes (none launch there any more). */
  earlier?: { launcher: string; ready?: boolean; lastError?: string | null }[]
}

export { INDEX_KEY, indexKey, onFirstLauncher, parseIndexKey } from './indexKey'

export interface IndexAccount {
  balance: string
  claimable: string[]
  claimableUsd: number
  creator: { claimable: string[]; claimableUsd: number } | null
}

/** Pool state in the shape the quote maths takes. */
export const poolState = (p: IndexPool) =>
  p.sqrtPriceX96 && p.liquidity
    ? { sqrtPriceX96: p.sqrtPriceX96, liquidity: p.liquidity, tokenIs0: p.tokenIs0, assetDecimals: p.asset.decimals, allocation: (1_000_000_000 * p.weightPct) / 100 }
    : null

/** Index token amounts carry 18 decimals. */
export const TOKEN_DECIMALS = 18
