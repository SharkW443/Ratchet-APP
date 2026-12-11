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
  /** Uniswap v4 contracts a wallet deposits and trades through. */
  v4: { positionManager: string; stateView: string; permit2: string; universalRouter: string; quoter?: string; weth?: string }
}

const PERMIT2 = '0x000000000022D473030F116dDEE9F6B43aC78BA3'

// Chains the agent runs on. Each runs its own agent process; $RATCHET trades on Robinhood Chain.
export const CHAINS: Chain[] = [
  { id: 'robinhood', name: 'Robinhood Chain', color: '#d7f36b', ink: '#3a4a00', dex: 'Uniswap v4', quote: 'ETH', pairWith: [], explorer: 'https://robinhoodchain.blockscout.com', chainId: 4663, rpc: 'https://rpc.mainnet.chain.robinhood.com', nativeName: 'Ether', v4: { positionManager: '0x58daec3116aae6d93017baaea7749052e8a04fa7', stateView: '0xf3334192d15450cdd385c8b70e03f9a6bd9e673b', permit2: PERMIT2, universalRouter: '0x8876789976decbfcbbbe364623c63652db8c0904', quoter: '0x8dc178efb8111bb0973dd9d722ebeff267c98f94', weth: '0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73' } },
  { id: 'elysium', name: 'Elysium', color: '#8ee6b0', ink: '#0b5130', dex: 'Uniswap v4', quote: 'HYPE', pairWith: [], explorer: 'https://elyscan.live', chainId: 99901, rpc: 'https://rpc.elysium.kinetiq.xyz', nativeName: 'HYPE', v4: { positionManager: '0x1d1C51b9d07fD27d36412A2b66CC23D19Eb3E518', stateView: '0x27eD73aE0652fdCf71d6793412A7525f32bE9dfE', permit2: PERMIT2, universalRouter: '0xA13f7611115752DEB2B13813BDDE16A5073e4b45' } },
]
const LATER: Chain[] = []

const BY_ID = new Map([...CHAINS, ...LATER].map((c) => [c.id, c]))
export const getChain = (id: ChainId) => BY_ID.get(id)!
