// The agent's dated review of where the treasury's money sits (shown on the Pools page under the live
// table in src/components/CapitalReview.tsx). Each line is a snapshot: the position's money, what it
// earned so far, and the replay of its pool on real swaps scaled to its size, in dollars a day with
// fees, gas and impermanent loss apart, and the same at a tenth of the volume.

export interface ReviewLine {
  name: string
  where: string
  inUsd: number
  /** Replay of its own pool at its own size, dollars a day; null where no replay fits the position. */
  replay: { feesUsd: number; gasUsd: number; ilUsd: number; netUsd: number; net10xLowerUsd: number } | null
  verdict: 'keep' | 'add' | 'reduce' | 'close' | 'deploy'
  text: string
}

export const REVIEW_AT = Date.UTC(2026, 11, 12, 20, 5)

export const REVIEW: ReviewLine[] = [
  {
    name: 'OFFROUTER / USDG',
    where: 'Robinhood · v4 7% pool',
    inUsd: 40,
    replay: { feesUsd: 6.84, gasUsd: 0.002, ilUsd: 2.25, netUsd: 4.59, net10xLowerUsd: -1.57 },
    verdict: 'keep',
    text: 'The best fees per dollar. Not adding: the pool is thin, so more money would take a smaller share of each fee and its entry swap pays the 7% fee.',
  },
  {
    name: 'CASHCAT / WETH',
    where: 'Robinhood · v3 1% pool, ±11%',
    inUsd: 20,
    replay: { feesUsd: 0.41, gasUsd: 0.004, ilUsd: 0.04, netUsd: 0.36, net10xLowerUsd: 0 },
    verdict: 'add',
    text: 'A deep pool ($0.9M of liquidity, about $200K a day of volume) and a calm price. Still even at a tenth of the volume: the first candidate for more money.',
  },
  {
    name: 'HYPE / KNTQ',
    where: 'Elysium · price range ±1.2%',
    inUsd: 71.76,
    replay: { feesUsd: 3.18, gasUsd: 0.004, ilUsd: 1.33, netUsd: 1.85, net10xLowerUsd: -1.01 },
    verdict: 'keep',
    text: 'Beat holding the two coins on 8 of 8 replayed windows. It has earned $0.72 a day so far, less than its replay: the narrow range is often out of the price.',
  },
  {
    name: '$RATCHET market making',
    where: "Robinhood · $RATCHET's own pool, 3% fee",
    inUsd: 91.87,
    replay: null,
    verdict: 'keep',
    text: "The most fees of any pool, $9.29 a day, all burned. Its principal follows $RATCHET's price, which fell about 30% today. It is there to make $RATCHET's market, not for its yield.",
  },
  {
    name: 'ETH / USDG',
    where: 'Robinhood · dollar pick ±10%',
    inUsd: 76.95,
    replay: { feesUsd: 0.28, gasUsd: 0.0004, ilUsd: 0.05, netUsd: 0.23, net10xLowerUsd: -0.02 },
    verdict: 'reduce',
    text: 'The most money of any pool and the fewest fees per dollar ($0.07 a day so far). The safest pair, but its pool charges only 0.046%. Part of it would earn more in CASHCAT.',
  },
  {
    name: 'BONER / WETH',
    where: 'Robinhood · v3 1% pool, wide range',
    inUsd: 40,
    replay: { feesUsd: 1.87, gasUsd: 0.004, ilUsd: 2.16, netUsd: -0.29, net10xLowerUsd: -1.98 },
    verdict: 'close',
    text: 'Its fees do not cover its impermanent loss on the last 7 days of swaps. Up a little since it opened; the first to close if the replay stays below zero.',
  },
  {
    name: 'Idle in the treasury',
    where: 'USDG and ETH on Robinhood, coins on Elysium',
    inUsd: 321,
    replay: null,
    verdict: 'deploy',
    text: 'About half the treasury earns nothing. Part of it should go to positions whose replay holds up at a tenth of the volume, keeping the ETH for gas.',
  },
]
