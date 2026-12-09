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
  /** Block explorer base URL, for transaction links. */
  explorer?: string
}

// Chains the agent runs on. Each runs its own agent process; $BELLOWS trades on Robinhood Chain.
export const CHAINS: Chain[] = [
  { id: 'robinhood', name: 'Robinhood Chain', color: '#d7f36b', ink: '#3a4a00', dex: 'Uniswap v4', quote: 'ETH', pairWith: [], explorer: 'https://robinhoodchain.blockscout.com' },
  { id: 'elysium', name: 'Elysium', color: '#8ee6b0', ink: '#0b5130', dex: 'Uniswap v4', quote: 'HYPE', pairWith: [], explorer: 'https://elyscan.live' },
]
const LATER: Chain[] = []

const BY_ID = new Map([...CHAINS, ...LATER].map((c) => [c.id, c]))
export const getChain = (id: ChainId) => BY_ID.get(id)!
