// Market engine for multi-pool indexes.
//
// Every index is one token with 2–5 constant-product pools, one per paired
// asset. Assuming arbitrage keeps all pools at the same USD price, the set of
// pools behaves like a single constant-product curve whose depth is
//   L = Σ sqrt(k_j · usd_j)
// so with s = sqrt(price):
//   tokens left in the pools = L / s
//   USD value in the pools   = L · s
// A buy of `net` USD moves s to s + net / L; a sell of `t` tokens moves s to
// L / (L / s + t). Each pool's reserves follow from the shared price.

import { assetUsd } from './assets'

export const SUPPLY = 1_000_000_000
export const FEE_RATE = 0.01
/** Share of every trading fee that goes to the protocol. The rest follows the creator's split. */
export const PROTOCOL_SHARE = 0.3
/** Opening valuation of every index, in USD. */
export const START_MCAP = 12_000
export const START_PRICE = START_MCAP / SUPPLY
export const CREATION_FEE = { asset: 'HYPE', amount: 0.25 }
export const MIN_ASSETS = 2
export const MAX_ASSETS = 5
export const MIN_WEIGHT = 5

export interface FeeSplit {
  holders: number
  creator: number
  burn: number
  liquidity: number
}

export const DEFAULT_SPLIT: FeeSplit = { holders: 80, creator: 20, burn: 0, liquidity: 0 }

export interface Pool {
  asset: string
  /** Share of supply placed in this pool at launch, in %. */
  weight: number
  /** Constant product, asset units × tokens. */
  k: number
  /** Asset units paid to holders through this pool. */
  holderRewards: number
  volumeUsd: number
}

export interface PricePoint {
  t: number
  p: number
  /** USD notional of the trade that set this price (0 for launch). */
  v: number
}

export interface Trade {
  id: string
  indexId: string
  t: number
  side: 'buy' | 'sell'
  account: string
  asset: string
  assetAmount: number
  usd: number
  tokens: number
  price: number
}

export interface IndexLinks {
  website?: string
  x?: string
  telegram?: string
}

export interface IndexToken {
  id: string
  address: string
  name: string
  ticker: string
  description: string
  /** Uploaded picture as a data URL; generated art is used when absent. */
  image?: string
  artSeed: number
  creator: string
  createdAt: number
  links: IndexLinks
  split: FeeSplit
  pools: Pool[]
  /** Pool depth, see top of file. Fixed at launch. */
  L: number
  startPrice: number
  price: number
  ath: number
  burned: number
  lockedUsd: number
  holdersUsd: number
  creatorUsd: number
  protocolUsd: number
  burnUsd: number
  volumeUsd: number
  holders: number
  history: PricePoint[]
  trades: Trade[]
  protocolToken?: boolean
}

export interface BasketItem {
  asset: string
  weight: number
}

export function createPools(basket: BasketItem[], startPrice = START_PRICE): Pool[] {
  return basket.map(({ asset, weight }) => {
    const tokens = (SUPPLY * weight) / 100
    const assets = (startPrice * tokens) / assetUsd(asset)
    return { asset, weight, k: assets * tokens, holderRewards: 0, volumeUsd: 0 }
  })
}

export function depthOf(pools: Pool[]) {
  return pools.reduce((s, p) => s + Math.sqrt(p.k * assetUsd(p.asset)), 0)
}

export function poolReserves(pool: Pool, price: number) {
  const u = assetUsd(pool.asset)
  return { tokens: Math.sqrt((pool.k * u) / price), assets: Math.sqrt((pool.k * price) / u) }
}

/** USD of real assets traders have put into a pool (excludes the opening virtual side). */
export function poolBaseLiquidity(pool: Pool, idx: IndexToken) {
  const u = assetUsd(pool.asset)
  const now = Math.sqrt((pool.k * idx.price) / u) * u
  const start = Math.sqrt((pool.k * idx.startPrice) / u) * u
  return Math.max(0, now - start)
}

export const tokensInPools = (idx: IndexToken) => idx.L / Math.sqrt(idx.price)
export const circulating = (idx: IndexToken) => Math.max(0, SUPPLY - idx.burned - tokensInPools(idx))
export const marketCap = (idx: IndexToken) => idx.price * (SUPPLY - idx.burned)
/** Lowest price the token can reach: every circulating token sold back. Rises with every burn. */
export const floorPrice = (idx: IndexToken) => (idx.L / (SUPPLY - idx.burned)) ** 2
export const baseLiquidity = (idx: IndexToken) => idx.L * (Math.sqrt(idx.price) - Math.sqrt(idx.startPrice))
export const tvl = (idx: IndexToken) => baseLiquidity(idx) + idx.lockedUsd

export function splitShares(split: FeeSplit) {
  const creatorSide = 1 - PROTOCOL_SHARE
  return {
    protocol: PROTOCOL_SHARE,
    holders: (creatorSide * split.holders) / 100,
    creator: (creatorSide * split.creator) / 100,
    burn: (creatorSide * split.burn) / 100,
    liquidity: (creatorSide * split.liquidity) / 100,
  }
}

export interface BuyQuote {
  fee: number
  tokens: number
  newPrice: number
  impact: number
}

export function quoteBuy(idx: Pick<IndexToken, 'L' | 'price'>, usdIn: number): BuyQuote {
  const fee = usdIn * FEE_RATE
  const s0 = Math.sqrt(idx.price)
  const s1 = s0 + (usdIn - fee) / idx.L
  return { fee, tokens: idx.L / s0 - idx.L / s1, newPrice: s1 * s1, impact: (s1 * s1) / idx.price - 1 }
}

export interface SellQuote {
  fee: number
  gross: number
  usdOut: number
  newPrice: number
  impact: number
}

export function quoteSell(idx: Pick<IndexToken, 'L' | 'price'>, tokensIn: number): SellQuote {
  const s0 = Math.sqrt(idx.price)
  const s1 = idx.L / (idx.L / s0 + tokensIn)
  const gross = idx.L * (s0 - s1)
  const fee = gross * FEE_RATE
  return { fee, gross, usdOut: gross - fee, newPrice: s1 * s1, impact: (s1 * s1) / idx.price - 1 }
}

export interface TradeInput {
  side: 'buy' | 'sell'
  /** Pool the trade goes through: the asset paid on a buy, received on a sell. */
  asset: string
  /** USD paid, for a buy. */
  usd?: number
  /** Tokens sold, for a sell. */
  tokens?: number
  account: string
  t: number
  id: string
}

export interface TradeOutcome {
  next: IndexToken
  trade: Trade
  /** Holder share of the fee, in units of the trade's asset. */
  holderAsset: number
  /** Creator share of the fee, in units of the trade's asset. */
  creatorAsset: number
  /** Tokens that were circulating before the trade, for pro-rata rewards. */
  circulatingBefore: number
}

const HISTORY_CAP = 4000
const TRADES_CAP = 60

export function applyTrade(idx: IndexToken, inp: TradeInput, rnd: () => number = Math.random): TradeOutcome {
  const circulatingBefore = circulating(idx)
  let s = Math.sqrt(idx.price)
  let usd: number
  let tokens: number
  let fee: number
  let notional: number

  if (inp.side === 'buy') {
    notional = inp.usd ?? 0
    fee = notional * FEE_RATE
    const s1 = s + (notional - fee) / idx.L
    tokens = idx.L / s - idx.L / s1
    s = s1
    usd = notional
  } else {
    tokens = inp.tokens ?? 0
    const s1 = idx.L / (idx.L / s + tokens)
    notional = idx.L * (s - s1)
    fee = notional * FEE_RATE
    s = s1
    usd = notional - fee
  }

  const shares = splitShares(idx.split)
  const holders = fee * shares.holders
  const creator = fee * shares.creator
  const burn = fee * shares.burn
  const liquidity = fee * shares.liquidity
  const protocol = fee * shares.protocol

  // Burn share buys tokens out of the pools and destroys them.
  let burnedTokens = 0
  if (burn > 0) {
    const sb = s + burn / idx.L
    burnedTokens = idx.L / s - idx.L / sb
    s = sb
  }

  const price = s * s
  const u = assetUsd(inp.asset)
  const holderAsset = holders / u
  const trade: Trade = {
    id: inp.id,
    indexId: idx.id,
    t: inp.t,
    side: inp.side,
    account: inp.account,
    asset: inp.asset,
    assetAmount: usd / u,
    usd,
    tokens,
    price,
  }

  let holderCount = idx.holders
  if (inp.side === 'buy' && rnd() < 0.32) holderCount += 1
  if (inp.side === 'sell' && rnd() < 0.18) holderCount = Math.max(1, holderCount - 1)

  const history = idx.history.length >= HISTORY_CAP ? idx.history.slice(-HISTORY_CAP + 1) : idx.history.slice()
  history.push({ t: inp.t, p: price, v: notional })

  const next: IndexToken = {
    ...idx,
    price,
    ath: Math.max(idx.ath, price),
    burned: idx.burned + burnedTokens,
    lockedUsd: idx.lockedUsd + liquidity,
    holdersUsd: idx.holdersUsd + holders,
    creatorUsd: idx.creatorUsd + creator,
    protocolUsd: idx.protocolUsd + protocol,
    burnUsd: idx.burnUsd + burn,
    volumeUsd: idx.volumeUsd + notional,
    holders: holderCount,
    pools: idx.pools.map((p) =>
      p.asset === inp.asset ? { ...p, holderRewards: p.holderRewards + holderAsset, volumeUsd: p.volumeUsd + notional } : p,
    ),
    history,
    trades: [trade, ...idx.trades].slice(0, TRADES_CAP),
  }
  return { next, trade, holderAsset, creatorAsset: creator / u, circulatingBefore }
}

export interface NewIndexInput {
  id: string
  address: string
  name: string
  ticker: string
  description: string
  image?: string
  artSeed: number
  creator: string
  createdAt: number
  links: IndexLinks
  split: FeeSplit
  basket: BasketItem[]
  protocolToken?: boolean
}

export function createIndex(inp: NewIndexInput): IndexToken {
  const pools = createPools(inp.basket)
  return {
    id: inp.id,
    address: inp.address,
    name: inp.name,
    ticker: inp.ticker,
    description: inp.description,
    image: inp.image,
    artSeed: inp.artSeed,
    creator: inp.creator,
    createdAt: inp.createdAt,
    links: inp.links,
    split: inp.split,
    pools,
    L: depthOf(pools),
    startPrice: START_PRICE,
    price: START_PRICE,
    ath: START_PRICE,
    burned: 0,
    lockedUsd: 0,
    holdersUsd: 0,
    creatorUsd: 0,
    protocolUsd: 0,
    burnUsd: 0,
    volumeUsd: 0,
    holders: 1,
    history: [{ t: inp.createdAt, p: START_PRICE, v: 0 }],
    trades: [],
    protocolToken: inp.protocolToken,
  }
}

// ---- Derived windows -------------------------------------------------------

const DAY = 86_400_000

export function priceAt(idx: IndexToken, t: number) {
  const h = idx.history
  if (t <= h[0].t) return h[0].p
  let lo = 0
  let hi = h.length - 1
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1
    if (h[mid].t <= t) lo = mid
    else hi = mid - 1
  }
  return h[lo].p
}

export function volumeSince(idx: IndexToken, since: number) {
  let v = 0
  for (let i = idx.history.length - 1; i >= 0 && idx.history[i].t >= since; i--) v += idx.history[i].v
  return v
}

export const volume24h = (idx: IndexToken, now: number) => volumeSince(idx, now - DAY)

/** Change since launch, as the reference cards show. */
export const changeSinceLaunch = (idx: IndexToken) => idx.price / idx.startPrice - 1

export function change24h(idx: IndexToken, now: number) {
  return idx.price / priceAt(idx, now - DAY) - 1
}

export function lastBuyAt(idx: IndexToken) {
  const b = idx.trades.find((t) => t.side === 'buy')
  return b ? b.t : idx.createdAt
}

export function poolVolume24h(idx: IndexToken, asset: string, now: number) {
  // Per-pool history is not kept; split recent volume by the pool's share of lifetime volume.
  const total = idx.pools.reduce((s, p) => s + p.volumeUsd, 0)
  const pool = idx.pools.find((p) => p.asset === asset)
  if (!pool || total === 0) return 0
  return volume24h(idx, now) * (pool.volumeUsd / total)
}
