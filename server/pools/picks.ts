// Ratchet Picks: pairs worth providing liquidity to, chosen by hand per chain, with tokens named
// by address (anyone can deploy a token called USDC). Which pool of the pair and which range come
// from the replay in strategy.ts, refreshed every two hours, and a pick whose replay says holding
// did better is shown as "avoid" rather than hidden.
import { CONFIG, type ChainKey } from '../agent/config.ts'

export interface PickSpec {
  group: 'main' | 'ratchet'
  /** Symbols shown on the page. */
  pair: [string, string]
  /** The tokens by address (lowercase); the zero address is the gas coin. */
  tokens?: [string, string]
  note: string
  /** True while the pair cannot trade yet (it is shown as coming). */
  soon?: () => boolean
}

const NATIVE = '0x0000000000000000000000000000000000000000'

export const PICKS: Record<ChainKey, PickSpec[]> = {
  robinhood: [
    { group: 'main', pair: ['ETH', 'USDG'], tokens: [NATIVE, '0x5fc5360d0400a0fd4f2af552add042d716f1d168'], note: 'Ether against Global Dollar: the busiest pair on the chain, with trading all day.' },
    { group: 'main', pair: ['SPY', 'USDG'], tokens: ['0x117cc2133c37b721f49de2a7a74833232b3b4c0c', '0x5fc5360d0400a0fd4f2af552add042d716f1d168'], note: 'The S&P 500 tracker token against the dollar: deep, and it moves about 1% a day, so a narrow range stays in for long.' },
    {
      group: 'ratchet',
      pair: ['RATCHET', 'ETH'],
      tokens: [(CONFIG.ratchetAddress ?? '0x0000000000000000000000000000000000000001').toLowerCase(), NATIVE],
      note: 'The Ratchet token against ether, in its 3% launch pool. The treasury’s own fees here buy back and burn $RATCHET; a deposit of yours earns the 3% fee for you. Liquidity here deepens the market the agent works in.',
      soon: () => !CONFIG.ratchetAddress,
    },
  ],
  elysium: [
    { group: 'main', pair: ['HYPE', 'USDC'], tokens: [NATIVE, '0xb47c4c8f73f009cc0c0d3f92b388d13e293f0b65'], note: 'HYPE against the dollar: the chain’s main pair, traded around the clock by arbitrage with Hyperliquid.' },
    { group: 'main', pair: ['kHYPE', 'HYPE'], tokens: ['0x248888d396a546a69a188f3deb476964e581e9d0', NATIVE], note: 'Kinetiq staked HYPE against HYPE. The two move together, so a tight range earns fees with little loss from price moves.' },
    { group: 'main', pair: ['HYPE', 'KNTQ'], tokens: [NATIVE, '0xe45a355d9e9cad2ad85f2d03e3ee3102a036acf0'], note: 'Kinetiq’s token against HYPE: heavy volume for its depth, and the price swings more.' },
    { group: 'main', pair: ['HYPE', 'UBTC'], tokens: [NATIVE, '0xe9c29585eae4b9a55b02a9605aea892b40d972e8'], note: 'HYPE against bitcoin (Unit): two large coins, no dollar side.' },
  ],
}
