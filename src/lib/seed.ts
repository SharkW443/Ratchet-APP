// Builds the demo market: a fixed list of indexes, each replayed through the
// engine with a deterministic stream of trades so prices, fees and volumes are
// consistent with each other. Timestamps are placed relative to "now".

import { getAsset } from './assets'
import { applyTrade, circulating, createIndex, type FeeSplit, type IndexToken } from './engine'
import { mulberry32, normal, randomAddress, type Rng } from './rng'

interface Seed {
  name: string
  ticker: string
  description: string
  basket: [string, number][]
  split: [number, number, number, number]
  pop: number
  ageHours: number
  creator: number
  protocolToken?: boolean
  links?: { website?: string; x?: string }
}

const SEEDS: Seed[] = [
  { name: 'Ratchet', ticker: 'RCH', description: 'The protocol token of Ratchet. Permissionless multi-pool indexes; every trade only clicks forward.', basket: [['HYPE', 50], ['KNTQ', 50]], split: [80, 20, 0, 0], pop: 6, ageHours: 9 * 24, creator: 0, protocolToken: true, links: { website: 'https://example.com', x: 'https://x.com/' } },
  { name: 'Pawl', ticker: 'PAWL', description: 'The little catch that stops the wheel from slipping back. Burns a fifth of every fee.', basket: [['RCH', 60], ['HYPE', 40]], split: [70, 10, 20, 0], pop: 3.2, ageHours: 6 * 24, creator: 1 },
  { name: 'Flywheel', ticker: 'FLY', description: 'HYPE, its staked twin and the staking governance token, spinning together.', basket: [['HYPE', 34], ['kHYPE', 33], ['KNTQ', 33]], split: [80, 20, 0, 0], pop: 2.6, ageHours: 4 * 24, creator: 2 },
  { name: 'Ratchet Cat', ticker: 'RCAT', description: 'Nine lives, three pools. Meows in RCH, PURR and HYPE.', basket: [['RCH', 40], ['PURR', 30], ['HYPE', 30]], split: [60, 20, 10, 10], pop: 2.2, ageHours: 2 * 24, creator: 3 },
  { name: 'Torque', ticker: 'TRQ', description: 'Two majors, one token. Rotational force for your portfolio.', basket: [['HYPE', 50], ['ETH', 50]], split: [80, 20, 0, 0], pop: 1.6, ageHours: 11 * 24, creator: 4 },
  { name: 'Sprocket', ticker: 'SPRK', description: 'Teeth in KNTQ and RCH. Heavy burn, slow grind up.', basket: [['KNTQ', 50], ['RCH', 50]], split: [50, 10, 30, 10], pop: 1.4, ageHours: 26, creator: 1 },
  { name: 'Gear Dog', ticker: 'GDOG', description: 'Good boy. Fetches PURR and RCH for whoever holds him.', basket: [['PURR', 60], ['RCH', 40]], split: [80, 20, 0, 0], pop: 1.9, ageHours: 5, creator: 5 },
  { name: 'Blue Chip Bin', ticker: 'BLUE', description: 'Bitcoin, Ether and dollars in one token. Fees paid in all three.', basket: [['UBTC', 40], ['ETH', 40], ['USDC', 20]], split: [90, 10, 0, 0], pop: 1.2, ageHours: 15 * 24, creator: 6 },
  { name: 'Staked & Loaded', ticker: 'LOAD', description: 'Mostly kHYPE with a KNTQ kicker. Part of each fee is locked as liquidity.', basket: [['kHYPE', 70], ['KNTQ', 30]], split: [75, 15, 0, 10], pop: 1.3, ageHours: 3 * 24, creator: 7 },
  { name: 'Crankshaft', ticker: 'CRNK', description: 'Four pistons: HYPE, kHYPE, ETH and UBTC, firing in order.', basket: [['HYPE', 25], ['kHYPE', 25], ['ETH', 25], ['UBTC', 25]], split: [80, 20, 0, 0], pop: 0.9, ageHours: 8 * 24, creator: 2 },
  { name: 'Purr Machine', ticker: 'PURRM', description: 'A cat-powered engine. Burns 40% of the creator side on every trade.', basket: [['PURR', 50], ['HYPE', 50]], split: [40, 20, 40, 0], pop: 1.1, ageHours: 18, creator: 8 },
  { name: 'Liquid Gold', ticker: 'LGLD', description: 'Digital gold with a dollar cushion.', basket: [['UBTC', 70], ['USDC', 30]], split: [85, 15, 0, 0], pop: 0.8, ageHours: 21 * 24, creator: 9 },
  { name: 'Night Shift', ticker: 'NITE', description: 'For the people who trade while the rest of the chain sleeps.', basket: [['PURR', 34], ['KNTQ', 33], ['RCH', 33]], split: [80, 20, 0, 0], pop: 0.7, ageHours: 2, creator: 10 },
  { name: 'Clutch', ticker: 'CLCH', description: 'HYPE with a stable foot on the pedal. A fifth of fees deepen liquidity.', basket: [['HYPE', 60], ['USDC', 40]], split: [60, 20, 0, 20], pop: 0.6, ageHours: 9 * 24, creator: 4 },
  { name: 'Satoshi’s Wrench', ticker: 'SWRCH', description: 'UBTC and RCH, tightened half and half.', basket: [['UBTC', 50], ['RCH', 50]], split: [80, 20, 0, 0], pop: 0.9, ageHours: 30, creator: 11 },
  { name: 'Piston', ticker: 'PSTN', description: 'ETH-led basket with HYPE and KNTQ behind it.', basket: [['ETH', 40], ['HYPE', 30], ['KNTQ', 30]], split: [70, 30, 0, 0], pop: 0.5, ageHours: 12 * 24, creator: 12 },
  { name: 'Five Speed', ticker: 'GEAR5', description: 'Every gear at once: five pools, equal weights.', basket: [['RCH', 20], ['HYPE', 20], ['kHYPE', 20], ['KNTQ', 20], ['PURR', 20]], split: [80, 20, 0, 0], pop: 1.0, ageHours: 3, creator: 0 },
  { name: 'Slow Burn', ticker: 'SLOW', description: 'Sixty percent of the creator side goes to burning supply. The floor only moves up.', basket: [['HYPE', 50], ['RCH', 50]], split: [30, 10, 60, 0], pop: 0.6, ageHours: 7 * 24, creator: 13 },
  { name: 'Bearing', ticker: 'BRNG', description: 'Low friction: dollars and staked HYPE.', basket: [['USDC', 50], ['kHYPE', 50]], split: [90, 10, 0, 0], pop: 0.4, ageHours: 16 * 24, creator: 9 },
  { name: 'Hype Engine', ticker: 'HENG', description: 'Mostly HYPE, a little PURR for the noise.', basket: [['HYPE', 80], ['PURR', 20]], split: [80, 20, 0, 0], pop: 0.8, ageHours: 0.7, creator: 14 },
  { name: 'Spanner', ticker: 'SPNR', description: 'A spread of KNTQ, ETH and dollars.', basket: [['KNTQ', 40], ['ETH', 30], ['USDC', 30]], split: [80, 20, 0, 0], pop: 0.35, ageHours: 20, creator: 7 },
  { name: 'Cogs & Kittens', ticker: 'COGK', description: 'Half PURR, half kHYPE. Brand new.', basket: [['PURR', 50], ['kHYPE', 50]], split: [70, 20, 10, 0], pop: 0.3, ageHours: 0.2, creator: 3 },
]

const HOUR = 3_600_000

function splitOf(s: Seed['split']): FeeSplit {
  return { holders: s[0], creator: s[1], burn: s[2], liquidity: s[3] }
}

function pickWeighted(rng: Rng, items: { asset: string; weight: number }[]) {
  let r = rng() * 100
  for (const it of items) {
    r -= it.weight
    if (r <= 0) return it.asset
  }
  return items[items.length - 1].asset
}

export interface SeedResult {
  indexes: IndexToken[]
  traders: string[]
}

export function seedMarket(now: number): SeedResult {
  const rng = mulberry32(0x5ca1ab1e)
  const creators = Array.from({ length: 15 }, () => randomAddress(rng))
  const traders = Array.from({ length: 70 }, () => randomAddress(rng))
  const indexes: IndexToken[] = []
  let tradeNo = 0

  for (const seed of SEEDS) {
    const createdAt = now - seed.ageHours * HOUR
    const address = randomAddress(rng)
    let idx = createIndex({
      id: address,
      address,
      name: seed.name,
      ticker: seed.ticker,
      description: seed.description,
      artSeed: Math.floor(rng() * 1e9),
      creator: creators[seed.creator],
      createdAt,
      links: seed.links ?? {},
      split: splitOf(seed.split),
      basket: seed.basket.map(([asset, weight]) => ({ asset, weight })),
      protocolToken: seed.protocolToken,
    })

    const ageDays = seed.ageHours / 24
    const n = Math.round(Math.min(900, Math.max(6, seed.pop * 55 * Math.pow(ageDays + 0.15, 0.55))))
    const span = now - createdAt - 30_000
    const times = Array.from({ length: n }, () => createdAt + 15_000 + span * Math.pow(rng(), 0.85)).sort((a, b) => a - b)
    let bias = 0.6
    const items = idx.pools.map((p) => ({ asset: p.asset, weight: p.weight }))

    for (let i = 0; i < n; i++) {
      if (i % 35 === 0) bias = Math.min(0.8, 0.42 + rng() * 0.3 + Math.min(seed.pop, 3) * 0.02)
      const usd = Math.exp(normal(rng) * 0.95) * 55 * (0.6 + seed.pop * 0.45)
      const asset = pickWeighted(rng, items)
      const account = traders[Math.floor(rng() * traders.length)]
      const circ = circulating(idx)
      let side: 'buy' | 'sell' = rng() < bias ? 'buy' : 'sell'
      let tokens = usd / idx.price
      if (side === 'sell') {
        tokens = Math.min(tokens, circ * 0.4)
        if (tokens * idx.price < 1) side = 'buy'
      }
      idx = applyTrade(
        idx,
        { side, asset, usd, tokens, account, t: times[i], id: `s${tradeNo++}` },
        rng,
      ).next
    }

    // The protocol token is itself an asset other indexes pair with: price that asset from its market.
    if (seed.protocolToken) getAsset(seed.ticker).usd = idx.price
    indexes.push(idx)
  }

  return { indexes, traders }
}
