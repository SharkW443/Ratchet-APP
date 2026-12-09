// Reading many swap logs without tripping the RPC's limits: Robinhood Chain answers at most
// 10,000 logs a query, Elysium (Conduit) refuses large answers with "exceeds defined limit".
// Each query aims at about half the cap and the next range is sized from what came back.
import { parseAbi, parseAbiItem } from 'viem'
import { pub } from '../agent/chain.ts'

export const v3Swap = parseAbiItem('event Swap(address indexed sender, address indexed recipient, int256 amount0, int256 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick)')
export const v4Swap = parseAbiItem('event Swap(bytes32 indexed id, address indexed sender, int128 amount0, int128 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick, uint24 fee)')
export const v3PoolAbi = parseAbi([
  'function token0() view returns (address)',
  'function token1() view returns (address)',
  'function fee() view returns (uint24)',
  'function tickSpacing() view returns (int24)',
  'function factory() view returns (address)',
  'function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16 observationIndex, uint16 observationCardinality, uint16 observationCardinalityNext, uint8 feeProtocol, bool unlocked)',
  'function liquidity() view returns (uint128)',
])
export const v3FactoryAbi = parseAbi(['function getPool(address, address, uint24) view returns (address)'])
export const positionManagerKeysAbi = parseAbi(['function poolKeys(bytes25 poolId) view returns (address currency0, address currency1, uint24 fee, int24 tickSpacing, address hooks)'])

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const TARGET = 4_000
const MAX_STEP = 300_000n

export interface ScanOpts {
  /** Blocks per query to start with. */
  step?: bigint
  /** Called after each query with the blocks done so far (for progress). */
  progress?: (done: bigint) => void
  /** Pause between queries, to leave the RPC to the trading agents. */
  pauseMs?: number
  /** Stop early (the caller lost interest). */
  cancelled?: () => boolean
}

/** All logs from `from` to `to` (inclusive), oldest first. `get` runs one query. */
export async function scan<T>(get: (from: bigint, to: bigint) => Promise<T[]>, from: bigint, to: bigint, opts: ScanOpts = {}): Promise<T[]> {
  const out: T[] = []
  await scanEach(get, from, to, (got) => {
    for (const x of got) out.push(x)
  }, opts)
  return out
}

/** Like scan, but hands each query's logs to `each` instead of keeping them all. Returns the
 *  next block size it would have used, so a caller scanning in slices can carry it over. */
export async function scanEach<T>(get: (from: bigint, to: bigint) => Promise<T[]>, from: bigint, to: bigint, each: (logs: T[], from: bigint, to: bigint) => void | Promise<void>, opts: ScanOpts = {}): Promise<bigint> {
  let step = opts.step ?? 20_000n
  let a = from
  let failures = 0
  while (a <= to) {
    if (opts.cancelled?.()) break
    const b = a + step - 1n > to ? to : a + step - 1n
    try {
      const got = await get(a, b)
      await each(got, a, b)
      const span = b - a + 1n
      a = b + 1n
      failures = 0
      opts.progress?.(a - from)
      // size the next query from this one: aim at TARGET logs
      const per = got.length / Number(span)
      const next = per > 0 ? BigInt(Math.max(200, Math.floor(TARGET / per))) : step * 2n
      step = next > MAX_STEP ? MAX_STEP : next < 200n ? 200n : next
      if (opts.pauseMs) await sleep(opts.pauseMs)
    } catch (e) {
      const m = String((e as { details?: string })?.details ?? '') + ' ' + String((e as Error)?.message ?? e)
      if (/exceeds|too many|limit|range|response size|timeout|timed out/i.test(m) && step > 200n) {
        step = step / 4n < 200n ? 200n : step / 4n
      } else if (++failures <= 4) {
        await sleep(2_000 * failures)
      } else throw e
    }
  }
  return step
}

/** Unix seconds of a block, estimated from a few sampled blocks (Orbit chains make one every
 *  ~0.1 s, steadily enough for hourly buckets and swap times within seconds). */
export class BlockClock {
  private pts: { n: number; t: number }[] = []

  async sample(blocks: bigint[]) {
    const have = new Set(this.pts.map((p) => p.n))
    for (const n of blocks) {
      if (have.has(Number(n))) continue
      const b = await pub.getBlock({ blockNumber: n })
      this.pts.push({ n: Number(b.number), t: Number(b.timestamp) })
    }
    this.pts.sort((x, y) => x.n - y.n)
    // keep the table small
    if (this.pts.length > 400) this.pts = this.pts.filter((_, i) => i % 2 === 0 || i === this.pts.length - 1)
  }

  /** Samples the range so later lookups inside it interpolate (about every `every` blocks). */
  async cover(from: bigint, to: bigint, samples = 24) {
    const every = (to - from) / BigInt(samples) || 1n
    const want: bigint[] = []
    for (let n = from; n < to; n += every) want.push(n)
    want.push(to)
    await this.sample(want)
  }

  time(block: bigint | number): number {
    const n = Number(block)
    const p = this.pts
    if (!p.length) return Math.floor(Date.now() / 1000)
    if (p.length === 1) return p[0].t
    let i = p.findIndex((x) => x.n >= n)
    if (i === -1) i = p.length - 1
    if (i === 0) i = 1
    const [a, b] = [p[i - 1], p[i]]
    return a.t + ((b.t - a.t) * (n - a.n)) / Math.max(1, b.n - a.n)
  }

  /** Average seconds per block over the sampled range. */
  blockTime(): number {
    const p = this.pts
    if (p.length < 2) return 0.1
    return (p[p.length - 1].t - p[0].t) / Math.max(1, p[p.length - 1].n - p[0].n)
  }
}
