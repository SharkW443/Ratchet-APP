export type ChainId = 'elysium' | 'robinhood'

export interface Chain {
  id: ChainId
  name: string
  /** Badge colours; the name is always printed next to them. */
  color: string
  ink: string
  dex: string
  /** Asset new tokens are usually paired with on this chain. */
  quote: string
  /** Assets the agent may open a brand-new pair against when no direct pool exists. */
  pairWith: string[]
}

// Add a chain here and the scanner, filters and dashboards pick it up.
export const CHAINS: Chain[] = [
  { id: 'elysium', name: 'Elysium', color: '#8ee6b0', ink: '#0b5130', dex: 'Uniswap v4', quote: 'HYPE', pairWith: ['USDC', 'kHYPE'] },
  { id: 'robinhood', name: 'Robinhood Chain', color: '#d7f36b', ink: '#3a4a00', dex: 'Uniswap v3', quote: 'ETH', pairWith: ['USDC'] },
]

const BY_ID = new Map(CHAINS.map((c) => [c.id, c]))
export const getChain = (id: ChainId) => BY_ID.get(id)!
