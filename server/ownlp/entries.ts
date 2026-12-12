// Phase 1 entries known to the code: the pairs the owners' plan names (11 December 2026), plus the
// $RATCHET pools the owners asked to be able to create. None is approved here: live needs an owner's
// ownLpApprove of the exact spec (pair, pool, capital, range), behind the second key. Owners add other
// pairs, or pools to create, with ownLpApprove and a full spec; those are kept in data/ownlp-entries.json.
import { poolId } from '../agent/v4.ts'
import type { Entry } from './rules.ts'

const ZERO = '0x0000000000000000000000000000000000000000'
const USDG = '0x5fc5360d0400a0fd4f2af552add042d716f1d168'
const WETH = '0x0bd7d308f8e1639fab988df18a8011f41eacad73'
const PLTR = '0x894e1ec2d74ffe5aef8dc8a9e84686accb964f2a'
const ANT = '0xbbb6c29bcc3a1028a2b54310df73f4f7a3bcb373'
const RATCHET = '0x1ec194f06bbafc3e815464d2adde3647c84679e6'
/** $RATCHET's launch pool (WETH/RATCHET, QHooks, 3%): the price reference for new $RATCHET pools. */
const RATCHET_QHOOKS_POOL = '0xc2b9f5b10a2eda037a1c4e20212950d7201301a23e753dae4357b6b20aebb0ac'
/** The rest of its key (PositionManager.poolKeys): the reference hop's coins are checked against the id. */
const RATCHET_QHOOKS_KEY = { fee: 30_000, tickSpacing: 200, hooks: '0x34ac8c4e6ca3d5b70a5321b648d0db9451c060cc' }
/** The hookless ETH/USDG 0.05% v4 pool: the dollar price of ETH for a $RATCHET/USDG reference. */
const ETH_USDG_005 = poolId({ currency0: ZERO, currency1: USDG, fee: 500, tickSpacing: 10, hooks: ZERO })

const v4id = (c0: string, c1: string, fee: number, ts: number) => poolId({ currency0: c0 as `0x${string}`, currency1: c1 as `0x${string}`, fee, tickSpacing: ts, hooks: ZERO })

export const DEFAULT_ENTRIES: Entry[] = [
  {
    id: 'rh-usdg-pltr',
    chain: 'robinhood',
    pair: 'USDG/PLTR',
    // lpFee 10000 (1%), protocol fee 1000 pips each way (slot0 0x3e83e8): a swap pays 1.099% of its input
    // (the Swap event's fee, 10990), of which the protocol takes 0.1% and the LPs keep 0.999%
    pool: { venue: 'v4', id: '0xee430ee1003e1985e1828a01b9a20dad67ad4302994fe2abb4a173de4ac54623', token0: USDG, token1: PLTR, fee: 10_000, tickSpacing: 200, hooks: ZERO, d0: 6, d1: 18 },
    book: 'usd',
    category: 'stock',
    capUsd: 150,
    halfTicks: 600,
    // PLTR <-> USDG through the v3 0.3% pool costs ~0.31% while the two pools agree; inside the v4 1% pool ~1.1%.
    // The entry swap takes whichever gives more, at most 1.3% against this pool's price (its fee + 0.3%).
    routes: [{ venue: 'v3', fee: 3000 }],
    maxEntryGapBps: 30,
    recentre: { afterOutH: 12, k: 2 },
    pauseOutH: 24,
    reenterAfterH: 24,
    volumeFloorUsd: 9_800,
    backtestNetUsdPerDay: 0.393,
    note: 'Replay: fees $0.64, gas $0.002, IL $0.25, net +$0.39 a day (96% a year); -$0.19 a day at 10x lower volume.',
  },
  {
    id: 'rh-usdg-ant',
    chain: 'robinhood',
    pair: 'USDG/ANT',
    // lpFee 2500 (0.25%), protocol fee 400 pips each way (slot0 0x190190): swaps pay 0.2899%, LPs keep 0.2499%
    pool: { venue: 'v4', id: '0x2f7a8107d478db53f870fbd973b95cf7ad6baeb7ed5d9bf3a04927e1700d7988', token0: USDG, token1: ANT, fee: 2_500, tickSpacing: 25, hooks: ZERO, d0: 6, d1: 18 },
    book: 'usd',
    category: 'stock',
    capUsd: 100,
    halfTicks: 975,
    routes: [{ venue: 'v3', fee: 500 }],
    maxEntryGapBps: 30,
    recentre: { afterOutH: 12, k: 2 },
    pauseOutH: 24,
    reenterAfterH: 24,
    volumeFloorUsd: 164_000,
    backtestNetUsdPerDay: 0.272,
    paperOnly: true,
    note: 'Paper only first. Replay: fees $0.66, gas $0.002, IL $0.39, net +$0.27 a day (99% a year); -$0.32 a day at 10x lower volume.',
  },
  // The owners asked for pools of $RATCHET against ETH and USDG. Neither exists without a hook: each is
  // created at the launch pool's price, in the same transaction as its first range, and only with an
  // owner's ownLpCreatePool. A new pool has no flow until routers index it, so these start unapproved.
  {
    id: 'rh-eth-ratchet-new',
    chain: 'robinhood',
    pair: 'ETH/RATCHET',
    pool: { venue: 'v4', id: v4id(ZERO, RATCHET, 10_000, 200), token0: ZERO, token1: RATCHET, fee: 10_000, tickSpacing: 200, hooks: ZERO, d0: 18, d1: 18 },
    create: { ref: [{ venue: 'v4', pool: RATCHET_QHOOKS_POOL, from: RATCHET, to: WETH, key: RATCHET_QHOOKS_KEY }], maxDeviationBps: 50, reason: 'a hookless 1% ETH/RATCHET pool beside the QHooks launch pool, so routers that skip hooked pools can trade $RATCHET' },
    book: 'eth',
    category: 'ratchet',
    capUsd: 50,
    halfTicks: 2_600,
    routes: [],
    maxEntryGapBps: 30,
    recentre: { afterOutH: 12, k: 2 },
    pauseOutH: 24,
    reenterAfterH: 24,
    note: 'New pool. $RATCHET is never sold to close it: its $RATCHET stays in the treasury, its $RATCHET fees go to the dead address.',
  },
  {
    id: 'rh-ratchet-usdg-new',
    chain: 'robinhood',
    pair: 'RATCHET/USDG',
    pool: { venue: 'v4', id: v4id(RATCHET, USDG, 10_000, 200), token0: RATCHET, token1: USDG, fee: 10_000, tickSpacing: 200, hooks: ZERO, d0: 18, d1: 6 },
    create: { ref: [{ venue: 'v4', pool: RATCHET_QHOOKS_POOL, from: RATCHET, to: WETH, key: RATCHET_QHOOKS_KEY }, { venue: 'v4', pool: ETH_USDG_005, from: ZERO, to: USDG, key: { fee: 500, tickSpacing: 10, hooks: ZERO } }], maxDeviationBps: 50, reason: 'a dollar pair for $RATCHET, priced from the launch pool and ETH/USDG' },
    book: 'usd',
    category: 'ratchet',
    capUsd: 50,
    halfTicks: 2_600,
    routes: [],
    maxEntryGapBps: 30,
    recentre: { afterOutH: 12, k: 2 },
    pauseOutH: 24,
    reenterAfterH: 24,
    note: 'New pool. $RATCHET is never sold to close it; its $RATCHET fees go to the dead address.',
  },
]

/** Entries that never sell their non-book coin on exit (selling $RATCHET into its pools would push it down). */
export const keepsOtherCoin = (e: Entry) => e.category === 'ratchet'
export const RATCHET_TOKEN = RATCHET
