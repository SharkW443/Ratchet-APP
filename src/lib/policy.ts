// The agent's rulebook. One source of truth for the simulation, the dashboard
// and the chat agent: change a number here and all three follow.

export interface Signals {
  /** Hours since the pool was created. */
  ageH: number
  liquidityUsd: number
  volume24h: number
  holders: number
  /** Holder growth over 24h, as a fraction (0.4 = +40%). */
  holderGrowth: number
  /** Share of supply held by the 10 largest wallets, excluding pools and burn. */
  top10: number
  buyers24h: number
  sellers24h: number
  mentions24h: number
  /** Daily price volatility, as a fraction. */
  vol: number
  taxPct: number
  /** Share of 24h volume that ends in each other asset by routing through two pools (no direct pair). */
  routed: Record<string, number>
}

export interface Gates {
  verified: boolean
  noMint: boolean
  canSell: boolean
  lowTax: boolean
  lpSafe: boolean
  deployerClean: boolean
}

export type GateKey = keyof Gates

export const GATES: { key: GateKey; label: string; why: string }[] = [
  { key: 'verified', label: 'Contract checks pass', why: 'Not an upgradeable proxy, and no owner-controlled pause, blacklist, fee or limit switches unless ownership is renounced.' },
  { key: 'noMint', label: 'No one can mint more', why: 'A mint function that an owner or role still controls lets the deployer dilute holders and drain pools.' },
  { key: 'canSell', label: 'Sell simulation passes', why: 'A test buy and sell run on current chain state; if the sell reverts, the token is a honeypot.' },
  { key: 'lowTax', label: 'No transfer tax', why: 'Taxed tokens break Uniswap v4 settlement and eat the fees a position earns.' },
  { key: 'lpSafe', label: 'Launch liquidity locked or burned', why: 'If one wallet holds most of the launch liquidity NFT, it can pull it in one transaction.' },
  { key: 'deployerClean', label: 'Creator has not pulled a pool before', why: 'Wallets that created a pool the agent saw drained are skipped from then on.' },
]

export type FactorKey = 'volume' | 'holders' | 'flow' | 'liquidity' | 'attention' | 'yield'

export const FACTORS: { key: FactorKey; label: string; weight: number; reads: string }[] = [
  { key: 'volume', label: 'Organic volume', weight: 25, reads: '24h volume against liquidity, after filtering wash trades between linked wallets' },
  { key: 'holders', label: 'Holder spread', weight: 20, reads: 'Holder count, its 24h growth and how much the top 10 wallets hold' },
  { key: 'flow', label: 'Buyer flow', weight: 15, reads: 'Unique buyers against unique sellers over 24h' },
  { key: 'liquidity', label: 'Liquidity depth', weight: 15, reads: 'Liquidity already in the pool; too thin moves too much, too deep dilutes our share' },
  { key: 'attention', label: 'Attention', weight: 10, reads: 'Mentions on X over 24h from accounts that are not bots. Off until the X feed is connected; its weight is spread over the other factors' },
  { key: 'yield', label: 'Fee yield', weight: 15, reads: 'Fee APR a new position of our size would earn at current volume' },
]

export const POLICY = {
  /** Minutes a new pool is watched before it is scored. */
  observeMinutes: 30,
  minLiquidityUsd: 8_000,
  enterScore: 70,
  exitScore: 45,
  feeTier: 0.01,
  /** Highest transfer tax (%) measured by the sell simulation that still passes. */
  maxTaxPct: 0.5,
  /** Attention (X mentions) counts toward the score only once the X feed is connected. */
  attentionLive: false,
  /** Position size as % of the treasury: min at the entry score, max at 90+. */
  minPositionPct: 1,
  maxPositionPct: 4,
  maxChainPct: 60,
  /** Positions in new pools (launches and two-sided ranges in fresh tokens), as % of the treasury's
   *  real value: each one at most this, all of them together at most the total. */
  newPoolMaxPct: 10,
  newPoolTotalPct: 30,
  /** Share of the treasury always kept idle. */
  reservePct: 15,
  maxPositions: 18,
  /** Range half-width is volatility × this, clamped. */
  rangeVolMultiple: 1.4,
  rangeMin: 0.6,
  rangeMax: 3,
  /** Price above the range this long: re-centre to keep earning on the way up. */
  rebalanceAfterMinutes: 240,
  /** Price below the range this long: the position is all token; exit instead of chasing it down. */
  belowRangeExitHours: 24,
  stopLossPct: 50,
  minVolume24h: 12_000,
  rugDropPct: 70,
  /** New pairs: share of the token's volume that must already route to that asset through other pools. */
  createMinRoutedShare: 0.12,
  /** Of that routed volume, the share a direct pool is expected to capture. */
  createCapture: 0.6,
  /** Create a pair only if its projected fee APR beats joining the main pool by this factor. */
  createAdvantage: 1.2,
  /** Up-only range: a token younger than this (hours) that scores at least upOnlyMinScore gets a launch position. */
  upOnlyMaxAgeH: 2,
  upOnlyMinScore: 76,
  /** Supply bought at launch, as % of the treasury. */
  upOnlySizePct: 1.25,
  /** Gap between the entry price and the bottom of the first rung, in %. */
  upOnlyStartPct: 2,
  /** Top of the up-only range, in % above the entry price: daily volatility × this, clamped. */
  upOnlyTopVolMultiple: 200,
  upOnlyTopMinPct: 100,
  upOnlyTopMaxPct: 300,
  /** The launch buy is capped so it moves the price by at most this %. */
  upOnlyMaxImpactPct: 2,
  /** Close an up-only range whose first rung has not been reached after this many hours. */
  upOnlyTimeoutH: 48,
  /** The range is split into this many rungs; each is withdrawn once the price clears it. */
  upOnlyRungs: 4,
  /** After two days, a position whose fee yield falls under this APR (%) is closed to free capital for newer pools. */
  minFeeAprPct: 250,
  collectEveryHours: 4,
  collectMinUsd: 2,
}

const clamp01 = (x: number) => Math.max(0, Math.min(1, x))

export function checkGates(g: Gates) {
  return GATES.filter((x) => !g[x.key])
}

/** Fee APR a position of `sizeUsd` would earn if it held its share of in-range liquidity. */
export function projectedApr(s: Signals, sizeUsd: number) {
  const share = sizeUsd / (sizeUsd + s.liquidityUsd)
  return (s.volume24h * POLICY.feeTier * share * 365) / sizeUsd
}

export function scoreFactors(s: Signals, sizeUsd = 8_000): Record<FactorKey, number> {
  const turnover = s.volume24h / Math.max(1, s.liquidityUsd)
  const volume = clamp01(Math.log10(1 + turnover) / Math.log10(1 + 6)) * 100
  const spread = clamp01((0.75 - s.top10) / 0.55)
  const growth = clamp01(s.holderGrowth / 0.8)
  const count = clamp01(Math.log10(Math.max(1, s.holders)) / 3.3)
  const holders = (spread * 0.5 + growth * 0.25 + count * 0.25) * 100
  const ratio = s.buyers24h / Math.max(1, s.sellers24h)
  const flow = clamp01((ratio - 0.6) / 1.2) * 100
  const liq = s.liquidityUsd
  const liquidity = (liq < 15_000 ? clamp01((liq - 5_000) / 10_000) : liq > 400_000 ? clamp01(1 - (liq - 400_000) / 800_000) : 1) * 100
  const attention = clamp01(Math.log10(1 + s.mentions24h) / 3) * 100
  const yieldScore = clamp01(projectedApr(s, sizeUsd) / 4) * 100
  return { volume, holders, flow, liquidity, attention, yield: yieldScore }
}

export const liveFactors = () => FACTORS.filter((x) => x.key !== 'attention' || POLICY.attentionLive)
export function totalScore(f: Record<FactorKey, number>) {
  const xs = liveFactors()
  const w = xs.reduce((s, x) => s + x.weight, 0)
  return Math.round(xs.reduce((s, x) => s + f[x.key] * x.weight, 0) / w)
}

/** Position size in % of treasury for a score at or above the entry threshold. */
export function sizePct(score: number) {
  const t = clamp01((score - POLICY.enterScore) / (90 - POLICY.enterScore))
  return POLICY.minPositionPct + t * (POLICY.maxPositionPct - POLICY.minPositionPct)
}

export function rangeHalfWidth(vol: number) {
  return Math.min(POLICY.rangeMax, Math.max(POLICY.rangeMin, vol * POLICY.rangeVolMultiple))
}

/** Fee APR of a new direct pool for `pair`, where we start as the only LP. */
export function projectedCreateApr(s: Signals, pair: string, sizeUsd: number, rivalLiq = 0) {
  const vol = s.volume24h * (s.routed[pair] ?? 0) * POLICY.createCapture
  const share = sizeUsd / (sizeUsd + rivalLiq)
  return (vol * POLICY.feeTier * share * 365) / sizeUsd
}

/** How far above the entry price an up-only range reaches, in %. */
export function upOnlyTopPct(vol: number) {
  return Math.round(Math.min(POLICY.upOnlyTopMaxPct, Math.max(POLICY.upOnlyTopMinPct, vol * POLICY.upOnlyTopVolMultiple)) / 10) * 10
}
