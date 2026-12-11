// Every pool on this chain that traded in the last 24 hours, from its swap logs: Uniswap v4 pools
// (all live in the PoolManager) and Uniswap v3 pools of the canonical factory. Each pool keeps
// hourly buckets of what traded, the fees it paid and the fees per unit of active liquidity, which
// is what an in-range liquidity provider earns. Prices in dollars come from the stablecoin, then
// spread through the busiest pools to every token they trade against.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { type Address, type Hex, type Log } from 'viem'
import { ADDR, NET, pub, stateViewAbi } from '../agent/chain.ts'
import { CONFIG } from '../agent/config.ts'
import { lpFeePips, realVolume } from '../ownlp/rules.ts'
import { BlockClock, positionManagerKeysAbi, scanEach, v3PoolAbi, v3Swap, v4Swap } from './scan.ts'
import { perUnit } from './strategy.ts'
import { NATIVE, isNativeLike, isStable, loadTokens, restoreTokens, saveTokens, token, type Tok } from './tokens.ts'

const DAY = 86_400
const HOURS_KEPT = 25
const DYNAMIC_FEE = 0x800000
const pm = ADDR.poolManager.toLowerCase()
const v3Factory = NET.usd.v3Factory.toLowerCase()

export interface PoolMeta {
  /** v4 pool id, or the v3 pool's address (lowercase). */
  id: string
  kind: 'v3' | 'v4'
  t0: string
  t1: string
  /** Fee in hundredths of a basis point (500 = 0.05%); for a dynamic-fee pool, the last fee charged. */
  fee: number
  dynamic: boolean
  tickSpacing: number
  /** v4 hook contract; null when the pool has none. */
  hooks: string | null
  /** The protocol's cut of the swap fee (v4 slot0 protocolFee, v3 slot0 feeProtocol): not LP income. */
  protocolFee?: number
}

interface Bucket {
  h: number
  n: number
  /** Raw amounts paid into the pool, and the fee part of them. */
  in0: number
  in1: number
  fee0: number
  fee1: number
  /** Fees per unit of active liquidity: what one unit of in-range liquidity earned. */
  fpl0: number
  fpl1: number
  /** Sqrt price range of the hour: first and last swap (with their blocks), high and low. */
  o: number
  ob: number
  c: number
  cb: number
  hi: number
  lo: number
  /** Raw amounts paid in by each caller of the pool (the contract that called it: a router, or a bot
   *  calling it directly), for the real-volume filter: top-sender share and same-hour round trips. */
  by?: Record<string, [number, number]>
}

/** Callers that route many people's swaps: their volume is never counted as one trader's. */
const ROUTERS = new Set<string>([NET.addr.universalRouter, ADDR.positionManager].filter(Boolean).map((a) => String(a).toLowerCase()))
const MAX_SENDERS = 150
const ROUTER_LIKE = 'many'

interface Entry {
  kind: 'v3' | 'v4'
  meta?: PoolMeta
  /** Square root of the raw price (token1 units per token0 unit) after the last swap. */
  sqrtP: number
  tick: number
  liq: number
  lastBlock: number
  lastAt: number
  hours: Bucket[]
}

export interface TokenRow extends Tok {
  usd: number | null
}

export interface PoolRow {
  chain: string
  id: string
  kind: 'v3' | 'v4'
  token0: TokenRow
  token1: TokenRow
  fee: number
  dynamic: boolean
  tickSpacing: number
  hooks: string | null
  /** token1 per token0. */
  price: number
  tick: number
  liquidity: number
  swaps24h: number
  volume24hUsd: number | null
  /** The 24-hour volume less what one caller bought and sold back within the hour (wash and bot loops);
   *  null until the hours are read with their callers. */
  realVolume24hUsd?: number | null
  /** The biggest single caller's share of the 24-hour volume (routers excluded: they carry many people). */
  topSenderShare24h?: number | null
  fees24hUsd: number | null
  /** Dollars of active liquidity within ±2% of the price (as if spread evenly there). */
  depth2pctUsd: number | null
  /** Fee APR of liquidity kept in range at ±5% and ±20% of the price, from the last 24 h. */
  feeApr5: number | null
  feeApr20: number | null
  /** Price change over the last 24 hours, and the high/low range, in percent. */
  change24hPct: number | null
  range24hPct: number | null
  lastSwapAt: number
}

const ZERO_KEY = '0x0000000000000000000000000000000000000000'

export class Directory {
  private entries = new Map<string, Entry>()
  /** v3-signature Swap logs from contracts that are not canonical Uniswap v3 pools. */
  private ignored = new Set<string>()
  private clock = new BlockClock()
  /** Next block to read going forward, and the oldest block read so far. */
  private tail = 0n
  private back = 0n
  private headAt = 0
  private headBlock = 0n
  private file: string
  private stopped = false
  private cache?: { at: number; rows: PoolRow[]; usd: Map<string, number> }
  /** Blocks per query the last scans settled on (carried between slices). */
  private stepFwd = 5_000n
  private stepBack = 5_000n
  status = { ready: false, coveredHours: 0, pools: 0, lastError: null as string | null, startedAt: Date.now() }

  constructor() {
    const dir = join(CONFIG.dataDir, 'pools')
    mkdirSync(dir, { recursive: true })
    this.file = join(dir, 'directory.json')
  }

  async start() {
    this.restore()
    const head = await pub.getBlock()
    this.headBlock = head.number
    this.headAt = Number(head.timestamp)
    const day = BigInt(Math.round(DAY / 0.1))
    await this.clock.cover(head.number - day - 50_000n > 0n ? head.number - day - 50_000n : 0n, head.number, 30)
    const bt = this.clock.blockTime()
    const dayBlocks = BigInt(Math.round(DAY / bt))
    const oldest = head.number - dayBlocks
    // a saved state older than a day is worth nothing: start over
    if (this.tail < oldest) {
      this.entries.clear()
      this.tail = head.number - BigInt(Math.round(600 / bt))
      this.back = this.tail
    }
    void this.loop()
  }

  stop() {
    this.stopped = true
    this.save()
  }

  private async loop() {
    let saved = Date.now()
    while (!this.stopped) {
      try {
        await this.forward()
        // the backfill goes an hour at a time, newest first, so the list is useful at once
        const bt = this.clock.blockTime()
        const oldest = this.headBlock - BigInt(Math.round(DAY / bt))
        if (this.back > oldest) {
          const from = this.back - BigInt(Math.round(3600 / bt)) > oldest ? this.back - BigInt(Math.round(3600 / bt)) : oldest
          this.stepBack = await scanEach((a, b) => this.query(a, b), from, this.back - 1n, (logs) => this.ingest(logs), { step: this.stepBack, pauseMs: 250 })
          this.back = from
        }
        this.status.coveredHours = Math.min(24, (this.headAt - this.clock.time(this.back)) / 3600)
        this.status.ready = true
        this.status.lastError = null
        this.prune()
        await this.refreshProtocolFees().catch((e: Error) => console.error('[pools] protocol fees:', e.message.split('\n')[0]))
        if (Date.now() - saved > 10 * 60_000) {
          this.save()
          saved = Date.now()
        }
      } catch (e) {
        this.status.lastError = (e as Error).message.split('\n')[0].slice(0, 200)
        console.error('[pools] directory:', this.status.lastError)
        await new Promise((r) => setTimeout(r, 10_000))
      }
      await new Promise((r) => setTimeout(r, this.back > this.headBlock - BigInt(Math.round(DAY / this.clock.blockTime())) ? 500 : 15_000))
    }
  }

  private async forward() {
    const head = await pub.getBlock()
    if (head.number < this.tail) return
    this.headBlock = head.number
    this.headAt = Number(head.timestamp)
    await this.clock.sample([head.number])
    this.stepFwd = await scanEach((a, b) => this.query(a, b), this.tail, head.number, (logs) => this.ingest(logs), { step: this.stepFwd, pauseMs: 250 })
    this.tail = head.number + 1n
  }

  /** v3 and v4 swaps in one query: both signatures, from any contract (v4 logs are kept only
   *  from the PoolManager, v3 logs only from canonical v3 pools). */
  private query(from: bigint, to: bigint) {
    return pub.getLogs({ events: [v3Swap, v4Swap], fromBlock: from, toBlock: to })
  }

  private async ingest(logs: Log[]) {
    // resolve the v3 pools first: a v3 swap's fee is the pool's fee
    const v3new = new Set<string>()
    for (const l of logs) {
      const a = l.address.toLowerCase()
      if (a !== pm && !this.entries.has(a) && !this.ignored.has(a)) v3new.add(a)
    }
    if (v3new.size) await this.resolveV3([...v3new])
    for (const l of logs as (Log & { args: Record<string, unknown>; eventName: string })[]) {
      const a = l.address.toLowerCase()
      const block = l.blockNumber!
      const t = this.clock.time(block)
      const h = Math.floor(t / 3600)
      let id: string
      let in0: bigint
      let in1: bigint
      let fee: number
      let sender: string
      if (a === pm) {
        if (!('id' in l.args)) continue
        id = (l.args.id as string).toLowerCase()
        const [a0, a1] = [l.args.amount0 as bigint, l.args.amount1 as bigint]
        // v4: the swapper's side; negative is what they paid in
        in0 = a0 < 0n ? -a0 : 0n
        in1 = a1 < 0n ? -a1 : 0n
        fee = Number(l.args.fee)
        sender = String(l.args.sender ?? '').toLowerCase()
      } else {
        if ('id' in l.args) continue
        const e = this.entries.get(a)
        if (!e?.meta) continue
        id = a
        const [a0, a1] = [l.args.amount0 as bigint, l.args.amount1 as bigint]
        // v3: the pool's side; positive is what came in
        in0 = a0 > 0n ? a0 : 0n
        in1 = a1 > 0n ? a1 : 0n
        fee = e.meta.fee
        sender = String(l.args.sender ?? '').toLowerCase()
      }
      let e = this.entries.get(id)
      if (!e) {
        e = { kind: 'v4', sqrtP: 0, tick: 0, liq: 0, lastBlock: 0, lastAt: 0, hours: [] }
        this.entries.set(id, e)
      }
      const liq = Number(l.args.liquidity as bigint)
      if (Number(block) >= e.lastBlock) {
        e.sqrtP = Number(l.args.sqrtPriceX96 as bigint) / 2 ** 96
        e.tick = Number(l.args.tick)
        e.liq = liq
        e.lastBlock = Number(block)
        e.lastAt = t
        if (e.meta && e.meta.dynamic) e.meta.fee = fee
      }
      let b = e.hours.find((x) => x.h === h)
      if (!b) {
        b = { h, n: 0, in0: 0, in1: 0, fee0: 0, fee1: 0, fpl0: 0, fpl1: 0, o: 0, ob: Number.MAX_SAFE_INTEGER, c: 0, cb: -1, hi: 0, lo: Number.MAX_VALUE }
        e.hours.push(b)
        e.hours.sort((x, y) => x.h - y.h)
      }
      // the LP part of the fee: the protocol's cut is not LP income
      const lp = e.meta?.protocolFee ? lpFeePips(e.kind, fee, e.meta.protocolFee, in0 > 0n) : fee
      const f0 = (Number(in0) * lp) / 1e6
      const f1 = (Number(in1) * lp) / 1e6
      if (sender) {
        b.by ??= {}
        const k = b.by[sender] || Object.keys(b.by).length < MAX_SENDERS ? sender : 'other'
        const v = (b.by[k] ??= [0, 0])
        v[0] += Number(in0)
        v[1] += Number(in1)
      }
      b.n++
      b.in0 += Number(in0)
      b.in1 += Number(in1)
      b.fee0 += f0
      b.fee1 += f1
      if (liq > 0) {
        b.fpl0 += f0 / liq
        b.fpl1 += f1 / liq
      }
      const sp = Number(l.args.sqrtPriceX96 as bigint) / 2 ** 96
      const bn = Number(block)
      if (bn < b.ob) [b.o, b.ob] = [sp, bn]
      if (bn >= b.cb) [b.c, b.cb] = [sp, bn]
      if (sp > b.hi) b.hi = sp
      if (sp < b.lo) b.lo = sp
    }
    await this.resolveV4()
  }

  private async resolveV3(addrs: string[]) {
    for (let i = 0; i < addrs.length; i += 100) {
      const part = addrs.slice(i, i + 100)
      const res = await pub.multicall({
        contracts: part.flatMap((a) => (['factory', 'token0', 'token1', 'fee', 'tickSpacing', 'slot0'] as const).map((fn) => ({ address: a as Address, abi: v3PoolAbi, functionName: fn }))),
        allowFailure: true,
      })
      part.forEach((a, j) => {
        const [f, t0, t1, fee, ts, s0] = res.slice(j * 6, j * 6 + 6)
        if (f.status !== 'success' || String(f.result).toLowerCase() !== v3Factory || t0.status !== 'success' || t1.status !== 'success' || fee.status !== 'success') {
          this.ignored.add(a)
          return
        }
        this.entries.set(a, {
          kind: 'v3',
          meta: { id: a, kind: 'v3', t0: String(t0.result).toLowerCase(), t1: String(t1.result).toLowerCase(), fee: Number(fee.result), dynamic: false, tickSpacing: ts.status === 'success' ? Number(ts.result) : 1, hooks: null, protocolFee: s0.status === 'success' ? Number((s0.result as readonly unknown[])[5]) : 0 },
          sqrtP: 0,
          tick: 0,
          liq: 0,
          lastBlock: 0,
          lastAt: 0,
          hours: [],
        })
      })
    }
  }

  /** v4 pool keys from the PositionManager (it records every pool it added liquidity to). A pool
   *  it never touched stays without a key and is left out of the list. */
  private keysAsked = new Set<string>()
  private async resolveV4() {
    const todo = [...this.entries.entries()].filter(([id, e]) => e.kind === 'v4' && !e.meta && !this.keysAsked.has(id)).map(([id]) => id)
    for (let i = 0; i < todo.length; i += 200) {
      const part = todo.slice(i, i + 200)
      const res = await pub.multicall({
        contracts: part.map((id) => ({ address: ADDR.positionManager, abi: positionManagerKeysAbi, functionName: 'poolKeys' as const, args: [id.slice(0, 52) as Hex] as const })),
        allowFailure: true,
      })
      part.forEach((id, j) => {
        this.keysAsked.add(id)
        const r = res[j]
        if (r.status !== 'success') return
        const [c0, c1, fee, ts, hooks] = r.result as readonly [string, string, number, number, string]
        if (c0.toLowerCase() === ZERO_KEY && c1.toLowerCase() === ZERO_KEY) return
        const e = this.entries.get(id)!
        e.meta = { id, kind: 'v4', t0: c0.toLowerCase(), t1: c1.toLowerCase(), fee: Number(fee) === DYNAMIC_FEE ? 3000 : Number(fee), dynamic: Number(fee) === DYNAMIC_FEE, tickSpacing: Number(ts), hooks: hooks.toLowerCase() === ZERO_KEY ? null : hooks.toLowerCase() }
      })
      await this.readProtocolFees(part.filter((id) => this.entries.get(id)?.meta))
    }
    const need = [...this.entries.values()].filter((e) => e.meta).flatMap((e) => [e.meta!.t0, e.meta!.t1]).filter((a) => !token(a))
    if (need.length) await loadTokens(need)
    this.status.pools = [...this.entries.values()].filter((e) => e.meta && e.hours.length).length
  }

  /** v4 protocol fees from the StateView (slot0), for pools just keyed or every 6 hours. */
  private pfAt = 0
  private async readProtocolFees(ids: string[]) {
    for (let i = 0; i < ids.length; i += 200) {
      const part = ids.slice(i, i + 200)
      const res = await pub.multicall({ contracts: part.map((id) => ({ address: ADDR.stateView, abi: stateViewAbi, functionName: 'getSlot0' as const, args: [id as Hex] as const })), allowFailure: true })
      part.forEach((id, j) => {
        const m = this.entries.get(id)?.meta
        const r = res[j]
        if (m && r.status === 'success') m.protocolFee = Number((r.result as readonly unknown[])[2])
      })
    }
  }

  private async refreshProtocolFees() {
    if (Date.now() - this.pfAt < 6 * 3_600_000) return
    this.pfAt = Date.now()
    const v4 = [...this.entries.entries()].filter(([, e]) => e.meta?.kind === 'v4').map(([id]) => id)
    await this.readProtocolFees(v4)
    const v3 = [...this.entries.entries()].filter(([, e]) => e.meta?.kind === 'v3').map(([id]) => id)
    for (let i = 0; i < v3.length; i += 200) {
      const part = v3.slice(i, i + 200)
      const res = await pub.multicall({ contracts: part.map((a) => ({ address: a as Address, abi: v3PoolAbi, functionName: 'slot0' as const })), allowFailure: true })
      part.forEach((a, j) => {
        const m = this.entries.get(a)?.meta
        const r = res[j]
        if (m && r.status === 'success') m.protocolFee = Number((r.result as readonly unknown[])[5])
      })
    }
  }

  private prune() {
    const minH = Math.floor(this.headAt / 3600) - HOURS_KEPT
    for (const [id, e] of this.entries) {
      e.hours = e.hours.filter((b) => b.h > minH)
      if (!e.hours.length && e.kind === 'v4') {
        this.entries.delete(id)
        this.keysAsked.delete(id)
      }
    }
  }

  // ---------- prices and the list ----------

  /** Dollar price of each token: the stablecoin is $1; the rest from the busiest pools first. */
  private prices(): Map<string, number> {
    const usd = new Map<string, number>()
    usd.set(ADDR.stable.toLowerCase(), 1)
    const pools = [...this.entries.values()]
      .filter((e) => e.meta && e.liq > 0 && e.sqrtP > 0)
      .map((e) => ({ e, n: e.hours.reduce((s, b) => s + b.n, 0) }))
      .filter((x) => x.n >= 5)
      .sort((a, b) => b.n - a.n)
    const mid = (e: Entry) => {
      const d0 = token(e.meta!.t0)?.decimals ?? 18
      const d1 = token(e.meta!.t1)?.decimals ?? 18
      return e.sqrtP * e.sqrtP * 10 ** (d0 - d1)
    }
    // the gas coin and its wrapped form share one price, from their busiest stablecoin pool
    const nat = pools.find(({ e }) => (isNativeLike(e.meta!.t0) && isStable(e.meta!.t1)) || (isNativeLike(e.meta!.t1) && isStable(e.meta!.t0)))
    if (nat) {
      const p = mid(nat.e)
      const px = isStable(nat.e.meta!.t1) ? p : 1 / p
      if (px >= NET.usd.min && px <= NET.usd.max) {
        usd.set(NATIVE, px)
        usd.set(ADDR.weth.toLowerCase(), px)
      }
    }
    for (let pass = 0; pass < 3; pass++) {
      for (const { e } of pools) {
        const { t0, t1 } = e.meta!
        const [u0, u1] = [usd.get(t0), usd.get(t1)]
        if ((u0 === undefined) === (u1 === undefined)) continue
        const p = mid(e)
        if (!(p > 0) || !Number.isFinite(p)) continue
        if (u1 !== undefined) usd.set(t0, u1 * p)
        else usd.set(t1, u0! / p)
      }
    }
    return usd
  }

  private row(e: Entry, usd: Map<string, number>): PoolRow {
    const m = e.meta!
    const tok = (a: string): TokenRow => ({ ...(token(a) ?? { address: a, symbol: a.slice(0, 8), name: a, decimals: 18 }), usd: usd.get(a) ?? null })
    const [k0, k1] = [tok(m.t0), tok(m.t1)]
    // the last 24 hours: the current hour and the 23 before it
    const minH = Math.floor(this.headAt / 3600) - 24
    const day = e.hours.filter((b) => b.h > minH)
    const sum = (k: Exclude<keyof Bucket, 'by'>) => day.reduce((s, b) => s + b[k], 0)
    const hours = Math.max(1, this.status.coveredHours)
    const val = (raw0: number, raw1: number) => (k0.usd === null || k1.usd === null ? null : (raw0 / 10 ** k0.decimals) * k0.usd + (raw1 / 10 ** k1.decimals) * k1.usd)
    const vol = val(sum('in0'), sum('in1'))
    const fees = val(sum('fee0'), sum('fee1'))
    // fees one unit of liquidity earned per day, in dollars
    const fplDay = val(sum('fpl0'), sum('fpl1'))
    const unitValue = (w: number) => {
      const s = e.sqrtP
      const [a0, a1] = perUnit(s, s / Math.sqrt(1 + w), s * Math.sqrt(1 + w))
      return val(a0, a1)
    }
    const apr = (w: number) => {
      const v = unitValue(w)
      return fplDay === null || !v ? null : ((fplDay * (24 / Math.min(24, hours))) / v) * 365 * 100
    }
    const v2 = unitValue(0.02)
    // the real-volume filter: one caller's share of the day, and what the same caller bought and sold back
    const real = k0.usd === null || k1.usd === null ? null : realVolume(day.map((b) => ({ by: Object.fromEntries(Object.entries(b.by ?? {}).map(([k, [r0, r1]]) => [k === 'other' ? ROUTER_LIKE : k, [(r1 / 10 ** k1.decimals) * k1.usd!, (r0 / 10 ** k0.decimals) * k0.usd!] as [number, number]])) })), new Set([...ROUTERS, ROUTER_LIKE]))
    // only a day where every swap carries its caller: hours from before the callers were read (or a swap
    // whose caller is unknown) would leave their volume out of the filter and pass it as real
    const covered = !!real && vol !== null && real.volumeUsd >= vol * 0.999 - 0.01
    // price moves (squared: these are square roots of the price)
    const first = day.find((b) => b.o > 0)
    const hi = Math.max(...day.map((b) => b.hi || 0))
    const lo = Math.min(...day.map((b) => (b.lo > 0 && b.lo < Number.MAX_VALUE ? b.lo : Infinity)))
    const change = first && e.sqrtP > 0 ? ((e.sqrtP / first.o) ** 2 - 1) * 100 : null
    const range = hi > 0 && Number.isFinite(lo) ? ((hi / lo) ** 2 - 1) * 100 : null
    return {
      chain: CONFIG.chain,
      id: m.id,
      kind: m.kind,
      token0: k0,
      token1: k1,
      fee: m.fee,
      dynamic: m.dynamic,
      tickSpacing: m.tickSpacing,
      hooks: m.hooks,
      price: e.sqrtP * e.sqrtP * 10 ** (k0.decimals - k1.decimals),
      tick: e.tick,
      liquidity: e.liq,
      swaps24h: sum('n'),
      volume24hUsd: vol,
      realVolume24hUsd: real && covered && vol !== null ? Math.min(vol, real.realVolumeUsd) : null,
      topSenderShare24h: real && covered ? real.topSenderShare : null,
      fees24hUsd: fees,
      depth2pctUsd: v2 === null ? null : v2 * e.liq,
      feeApr5: apr(0.05),
      feeApr20: apr(0.2),
      change24hPct: change,
      range24hPct: range,
      lastSwapAt: e.lastAt,
    }
  }

  /** Every pool with a known key that traded, busiest (by fees) first. Cached for 20 seconds. */
  list(): { rows: PoolRow[]; usd: Map<string, number> } {
    if (this.cache && Date.now() - this.cache.at < 20_000) return this.cache
    const usd = this.prices()
    const rows = [...this.entries.values()]
      .filter((e) => e.meta && e.hours.length && e.sqrtP > 0)
      .map((e) => this.row(e, usd))
      .sort((a, b) => (b.fees24hUsd ?? 0) - (a.fees24hUsd ?? 0) || b.swaps24h - a.swaps24h)
    this.cache = { at: Date.now(), rows, usd }
    return this.cache
  }

  meta(id: string): PoolMeta | undefined {
    return this.entries.get(id.toLowerCase())?.meta
  }

  /** Adds a pool by hand (a pick that has not traded yet). */
  setMeta(m: PoolMeta) {
    const e = this.entries.get(m.id)
    if (e) e.meta ??= m
    else this.entries.set(m.id, { kind: m.kind, meta: m, sqrtP: 0, tick: 0, liq: 0, lastBlock: 0, lastAt: 0, hours: [] })
  }

  usd(addr: string): number | null {
    return this.list().usd.get(addr.toLowerCase()) ?? null
  }

  // ---------- saved between restarts (with a volume on /data) ----------

  private save() {
    try {
      const entries = [...this.entries.entries()].filter(([, e]) => e.meta || e.hours.length)
      const body = JSON.stringify({ v: 1, tail: String(this.tail), back: String(this.back), ignored: [...this.ignored], tokens: saveTokens(), entries })
      writeFileSync(this.file + '.tmp', body)
      renameSync(this.file + '.tmp', this.file)
    } catch (e) {
      console.error('[pools] could not save the directory:', (e as Error).message)
    }
  }

  private restore() {
    try {
      const s = JSON.parse(readFileSync(this.file, 'utf8'))
      if (s?.v !== 1) return
      restoreTokens(s.tokens ?? [])
      for (const a of s.ignored ?? []) this.ignored.add(a)
      for (const [id, e] of s.entries ?? []) this.entries.set(id, e)
      this.tail = BigInt(s.tail)
      this.back = BigInt(s.back)
    } catch {
      // nothing saved yet
    }
  }
}
