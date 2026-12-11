// Pools with a hook that were reviewed one by one and may take wallet deposits from the site.
// A hook runs its own code on every swap, so a hook alone is never enough: the same launchpad hook
// serves every token it launched, each with its own launch rules. A pool is allowed only when its
// id AND its hook both match an entry here. No imports: the server reads this file too.

export interface ReviewedPool {
  chain: 'robinhood'
  /** Uniswap v4 pool id, lower case. */
  id: string
  /** The hook contract, lower case. */
  hooks: string
  currency0: string
  currency1: string
  /** LP fee in hundredths of a basis point (30000 = 3%). */
  fee: number
  tickSpacing: number
  symbol0: string
  symbol1: string
  decimals0: number
  decimals1: number
  /** Taken by the hook from what each swap pays out, in percent (the launchpad's share). */
  hookCutPct: number
  /** When the pool was created (ms) and in which block: the history starts there. */
  createdAt: number
  createdBlock: number
  /** The page on this site that shows it and takes deposits. */
  page: string
}

/** $RATCHET's launch pool on Robinhood Chain: WETH/RATCHET, 3% fee, the QHooks launchpad hook
 *  (QSimpleLaunch, source verified, no owner, no pause, no upgrade). The hook has no liquidity
 *  callbacks, so it cannot touch deposits, fees or withdrawals; it takes 0.6% of what each swap
 *  pays out for the launchpad. This pool's launch rules are empty and can no longer change. */
export const RATCHET_POOL: ReviewedPool = {
  chain: 'robinhood',
  id: '0xc2b9f5b10a2eda037a1c4e20212950d7201301a23e753dae4357b6b20aebb0ac',
  hooks: '0x34ac8c4e6ca3d5b70a5321b648d0db9451c060cc',
  currency0: '0x0bd7d308f8e1639fab988df18a8011f41eacad73',
  currency1: '0x1ec194f06bbafc3e815464d2adde3647c84679e6',
  fee: 30_000,
  tickSpacing: 200,
  symbol0: 'WETH',
  symbol1: 'RATCHET',
  decimals0: 18,
  decimals1: 18,
  hookCutPct: 0.6,
  createdAt: 1_796_932_607_000,
  createdBlock: 134_965_756,
  page: '/pool/ratchet',
}

export const REVIEWED_HOOK_POOLS: readonly ReviewedPool[] = [RATCHET_POOL]

/** The reviewed entry for a pool, only when its chain, id and hook all match one. */
export function reviewedPool(chain: string, id: string | null | undefined, hooks: string | null | undefined): ReviewedPool | undefined {
  if (!id || !hooks) return undefined
  const i = id.toLowerCase()
  const h = hooks.toLowerCase()
  return REVIEWED_HOOK_POOLS.find((p) => p.chain === chain && p.id === i && p.hooks === h)
}
