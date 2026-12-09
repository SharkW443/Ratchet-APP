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
  /** EVM chain id, and the public RPC a wallet is given when it adds the network. */
  chainId: number
  rpc: string
  /** Name of the gas coin, for wallets adding the network. */
  nativeName: string
}

// Chains the agent runs on. Each runs its own agent process; $BELLOWS trades on Robinhood Chain.
export const CHAINS: Chain[] = [
  { id: 'robinhood', name: 'Robinhood Chain', color: '#d7f36b', ink: '#3a4a00', dex: 'Uniswap v4', quote: 'ETH', pairWith: [], explorer: 'https://robinhoodchain.blockscout.com', chainId: 4663, rpc: 'https://rpc.mainnet.chain.robinhood.com', nativeName: 'Ether' },
  { id: 'elysium', name: 'Elysium', color: '#8ee6b0', ink: '#0b5130', dex: 'Uniswap v4', quote: 'HYPE', pairWith: [], explorer: 'https://elyscan.live', chainId: 99901, rpc: 'https://rpc.elysium.kinetiq.xyz', nativeName: 'HYPE' },
]
const LATER: Chain[] = []

const BY_ID = new Map([...CHAINS, ...LATER].map((c) => [c.id, c]))
export const getChain = (id: ChainId) => BY_ID.get(id)!
