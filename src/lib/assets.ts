// Assets an index can pair with (the launch allowlist). Prices are fixed demo
// values: the simulation prices every pool in USD through them.

export type AssetCategory = 'Crypto' | 'Staking' | 'Stables' | 'Memes'

export interface Asset {
  symbol: string
  name: string
  usd: number
  /** Identity colour for basket segments. Always shown next to the asset's icon or ticker. */
  color: string
  /** Darker ink of the same hue, for icons and text drawn on top of `color`. */
  ink: string
  glyph: string
  category: AssetCategory
}

export const ASSETS: Asset[] = [
  { symbol: 'RCH', name: 'Ratchet', usd: 0.0512, color: '#ffb38a', ink: '#7a2300', glyph: '⚙', category: 'Crypto' },
  { symbol: 'HYPE', name: 'Hyperliquid', usd: 59.4, color: '#8ee6b0', ink: '#0b5130', glyph: 'H', category: 'Crypto' },
  { symbol: 'kHYPE', name: 'Kinetiq Staked HYPE', usd: 60.1, color: '#a9d4ff', ink: '#0d3e72', glyph: 'k', category: 'Staking' },
  { symbol: 'KNTQ', name: 'Kinetiq', usd: 0.184, color: '#f3e38a', ink: '#5c4c00', glyph: 'K', category: 'Staking' },
  { symbol: 'ETH', name: 'Ether', usd: 3480, color: '#c7bcff', ink: '#33237f', glyph: 'Ξ', category: 'Crypto' },
  { symbol: 'UBTC', name: 'Unit Bitcoin', usd: 98200, color: '#ffd28a', ink: '#6b4200', glyph: '₿', category: 'Crypto' },
  { symbol: 'USDC', name: 'USD Coin', usd: 1, color: '#9fe3dc', ink: '#08504a', glyph: '$', category: 'Stables' },
  { symbol: 'PURR', name: 'Purr', usd: 0.214, color: '#ffb0d0', ink: '#6e1239', glyph: 'P', category: 'Memes' },
]

export const ASSET_CATEGORIES: AssetCategory[] = ['Crypto', 'Staking', 'Stables', 'Memes']

const BY_SYMBOL = new Map(ASSETS.map((a) => [a.symbol, a]))

export function getAsset(symbol: string): Asset {
  const a = BY_SYMBOL.get(symbol)
  if (!a) throw new Error(`Unknown asset ${symbol}`)
  return a
}

export const assetUsd = (symbol: string) => getAsset(symbol).usd

export interface Mix {
  name: string
  blurb: string
  assets: string[]
}

export const SUGGESTED_MIXES: Mix[] = [
  { name: 'Community Mix', blurb: 'The Ratchet protocol token, HYPE and KNTQ, in equal parts', assets: ['RCH', 'HYPE', 'KNTQ'] },
  { name: 'Staking Core', blurb: 'HYPE, its liquid staking token and the staking governance token', assets: ['HYPE', 'kHYPE', 'KNTQ'] },
  { name: 'Meme Shelf', blurb: 'The chain’s memecoins next to the gas token', assets: ['PURR', 'HYPE', 'RCH'] },
  { name: 'Blue Chips', blurb: 'Bitcoin, Ether and dollars in one token', assets: ['UBTC', 'ETH', 'USDC'] },
]
