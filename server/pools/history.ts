// Several days of one pool's swaps, for the strategy replay. Loaded on request, one pool at a time
// (the RPC is shared with the trading agents), kept in memory and topped up from where it stopped.
import { type Address, type Hex } from 'viem'
import { ADDR, pub, stateViewAbi } from '../agent/chain.ts'
import { lpFeePips } from '../ownlp/rules.ts'
import { type PoolMeta } from './directory.ts'
import { BlockClock, scanEach, v3PoolAbi, v3Swap, v4Swap } from './scan.ts'
import { type Series } from './strategy.ts'

export interface Loaded extends Series {
  id: string
  fromBlock: bigint
  toBlock: bigint
  days: number
  loadedAt: number
}

const MAX_SWAPS = 2_000_000

/** The swaps of the last `days` of a longer series (the same object when it is no longer). */
function lastDays(x: Loaded, days: number): Loaded {
  if (x.days <= days || !x.t.length) return x
  const cut = Math.floor((x.loadedAt || Date.now()) / 1000) - days * 86_400
  let lo = 0
  let hi = x.t.length
  while (lo < hi) {
    const m = (lo + hi) >> 1
    if (x.t[m] < cut) lo = m + 1
    else hi = m
  }
  return { ...x, days, t: x.t.slice(lo), s: x.s.slice(lo), L: x.L.slice(lo), f0: x.f0.slice(lo), f1: x.f1.slice(lo) }
}
const clock = new BlockClock()

/** The pool's protocol fee now: v4 slot0's protocolFee (12 bits per direction, in pips), v3 slot0's
 *  feeProtocol (a 4-bit divisor per direction). LPs earn the swap fee less this cut, so the replay
 *  counts only their part. 0 when it cannot be read. */
export async function protocolFeeOf(meta: Pick<PoolMeta, 'id' | 'kind'>): Promise<number> {
  try {
    if (meta.kind === 'v4') return Number((await pub.readContract({ address: ADDR.stateView, abi: stateViewAbi, functionName: 'getSlot0', args: [meta.id as Hex] }))[2])
    return Number((await pub.readContract({ address: meta.id as Address, abi: v3PoolAbi, functionName: 'slot0' }))[5])
  } catch {
    return 0
  }
}

export class Histories {
  private cache = new Map<string, Loaded & { usedAt: number }>()
  private progress = new Map<string, number>()
  private chain: Promise<unknown> = Promise.resolve()

  /** Fraction loaded so far for a pool being read, or undefined. */
  loading(id: string) {
    return this.progress.get(id)
  }

  cached(id: string, days: number, maxAgeMs: number): Loaded | undefined {
    const c = this.cache.get(id)
    if (!c || c.days < days || Date.now() - c.loadedAt > maxAgeMs) return undefined
    c.usedAt = Date.now()
    return c
  }

  /** The pool's swaps over the last `days` (no more), from cache when fresh enough. Loads run one at a time. */
  get(meta: PoolMeta, days: number, maxAgeMs = 5 * 60_000): Promise<Loaded> {
    // never shrink a cached window: a short read (a fleet mark, a 3-day search) topping up a pool
    // the picks read over 7 days would otherwise drop the older swaps and force a full reload
    const keep = Math.max(days, this.cache.get(meta.id)?.days ?? 0)
    const hit = this.cached(meta.id, keep, maxAgeMs)
    if (hit) return Promise.resolve(lastDays(hit, days))
    const job = this.chain.then(() => this.cached(meta.id, keep, maxAgeMs) ?? this.load(meta, keep))
    this.chain = job.catch(() => undefined)
    // a 3-day replay must not quietly run over the 7 days kept for the picks
    return job.then((x) => lastDays(x, days))
  }

  private async load(meta: PoolMeta, days: number): Promise<Loaded> {
    this.progress.set(meta.id, 0)
    try {
      const head = await pub.getBlock()
      await clock.sample([head.number])
      const bt = clock.blockTime() > 0.01 && clock.blockTime() < 30 ? clock.blockTime() : 0.1
      const want = head.number - BigInt(Math.round((days * 86_400) / bt))
      const old = this.cache.get(meta.id)
      // top up a cached series that already reaches back far enough; else read it all
      const reuse = old && old.fromBlock <= want + 50_000n
      const from = reuse ? old.toBlock + 1n : want
      await clock.cover(from, head.number, reuse ? 4 : Math.max(12, Math.ceil(days * 6)))
      const x: Loaded = reuse
        ? { ...old, t: [...old.t], s: [...old.s], L: [...old.L], f0: [...old.f0], f1: [...old.f1] }
        : { id: meta.id, fromBlock: want, toBlock: want, days, loadedAt: 0, t: [], s: [], L: [], f0: [], f1: [] }
      const span = Number(head.number - from) || 1
      // the LP part of each swap's fee: the protocol's cut is not LP income
      const protocolFee = await protocolFeeOf(meta)
      const get = meta.kind === 'v4'
        ? (a: bigint, b: bigint) => pub.getLogs({ address: ADDR.poolManager, event: v4Swap, args: { id: meta.id as Hex }, fromBlock: a, toBlock: b })
        : (a: bigint, b: bigint) => pub.getLogs({ address: meta.id as Address, event: v3Swap, fromBlock: a, toBlock: b })
      await scanEach(get as (a: bigint, b: bigint) => Promise<{ args: Record<string, unknown>; blockNumber: bigint | null }[]>, from, head.number, (logs) => {
        for (const l of logs) {
          const a0 = l.args.amount0 as bigint
          const a1 = l.args.amount1 as bigint
          // v4 amounts are the swapper's (negative = paid in); v3 amounts are the pool's (positive = paid in)
          const in0 = meta.kind === 'v4' ? (a0 < 0n ? -a0 : 0n) : a0 > 0n ? a0 : 0n
          const in1 = meta.kind === 'v4' ? (a1 < 0n ? -a1 : 0n) : a1 > 0n ? a1 : 0n
          const fee = meta.kind === 'v4' ? Number(l.args.fee) : meta.fee
          // token0 paid in: the zeroForOne direction's protocol fee applies
          const lp = protocolFee ? lpFeePips(meta.kind, fee, protocolFee, in0 > 0n) : fee
          x.t.push(clock.time(l.blockNumber!))
          x.s.push(Number(l.args.sqrtPriceX96 as bigint) / 2 ** 96)
          x.L.push(Number(l.args.liquidity as bigint))
          x.f0.push((Number(in0) * lp) / 1e6)
          x.f1.push((Number(in1) * lp) / 1e6)
        }
      }, { step: 50_000n, pauseMs: 150, progress: (done) => this.progress.set(meta.id, Math.min(0.99, Number(done) / span)) })
      // drop what fell out of the window
      if (reuse) {
        const cutT = clock.time(want)
        let k = 0
        while (k < x.t.length && x.t[k] < cutT) k++
        if (k) for (const key of ['t', 's', 'L', 'f0', 'f1'] as const) x[key].splice(0, k)
        x.fromBlock = want
      }
      x.toBlock = head.number
      x.days = days
      x.loadedAt = Date.now()
      this.cache.set(meta.id, { ...x, usedAt: Date.now() })
      this.evict()
      return x
    } finally {
      this.progress.delete(meta.id)
    }
  }

  private evict() {
    let total = [...this.cache.values()].reduce((s, c) => s + c.t.length, 0)
    const byAge = [...this.cache.entries()].sort((a, b) => a[1].usedAt - b[1].usedAt)
    for (const [id, c] of byAge) {
      if (total <= MAX_SWAPS || this.cache.size <= 1) break
      this.cache.delete(id)
      total -= c.t.length
    }
  }
}
