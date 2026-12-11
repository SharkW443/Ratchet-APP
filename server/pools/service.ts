// What the pool finder answers, per chain: the token list, pools by pair, one pool's replayed
// strategy report, and Ratchet Picks. Runs in its own process (server/pools/worker.ts).
import { formatGwei, isAddress, isHex, type Address, type Hex } from 'viem'
import { simulate } from '../agent/v4.ts'
import { ADDR, NET, pub } from '../agent/chain.ts'
import { CONFIG } from '../agent/config.ts'
import { reviewedPool, REVIEWED_HOOK_POOLS } from '../../src/lib/reviewedPools.ts'
import { priceChange, stepLookup, toCandles, type Candle } from './candles.ts'
import { Directory, type PoolMeta, type PoolRow } from './directory.ts'
import { Histories } from './history.ts'
import { PICKS, type PickSpec } from './picks.ts'
import { dailyVol, evaluate, perDay, run, type PerDay, type Report } from './strategy.ts'
import { lpFeePips, v4SwapFee } from '../ownlp/rules.ts'
import { NATIVE, isNativeLike, isStable, token } from './tokens.ts'

export interface StrategyAnswer {
  status: 'ready' | 'loading' | 'error'
  progress?: number
  error?: string
  pool?: PoolRow
  report?: Report
  /** Dollars per unit of the token the report counts in. */
  quote?: { symbol: string; usd: number | null; isToken1: boolean }
  depositUsd?: number
  rebalanceGasUsd?: number
  /** The best range's result per day in dollars, each part apart: fees (the LP part, net of the
   *  protocol fee), gas (re-centres plus opening and closing), IL, net, and net at 10x lower volume. */
  money?: { feesUsdPerDay: number; gasUsdPerDay: number; ilUsdPerDay: number; netUsdPerDay: number; net10xLowerUsdPerDay: number } | null
  days?: number
  computedAt?: number
}

/** One fixed range replayed over the last days (Phase 1, server/ownlp): dollars per day. */
export interface RangeReplay {
  volumeUsdPerDay: number
  feesUsdPerDay: number
  gasUsdPerDay: number
  ilUsdPerDay: number
  netUsdPerDay: number
  net10xLowerUsdPerDay: number
  inRangePct: number
  dailyVolPct: number
  days: number
}

export interface Pick {
  chain: string
  group: PickSpec['group']
  pair: string
  note: string
  status: 'ready' | 'loading' | 'none' | 'soon'
  pool?: PoolRow
  answer?: StrategyAnswer
  /** Other pools of the pair that were replayed, best first. */
  alternatives?: { pool: PoolRow; verdict: Report['verdict']; score: number | null; label: string | null }[]
}

const PICK_DAYS = 7
const SEARCH_DAYS = 3
const REPORT_TTL = 15 * 60_000
/** Gas of one re-centre (collect and take out, swap to the new mix, mint), measured on a Robinhood Chain
 *  fork: a v3 position (NFPM) costs about twice a v4 one. */
const GAS_PER_REBALANCE = { v4: 520_000n, v3: 1_010_000n }

const toUsd = (d: PerDay, qUsd: number | null) =>
  qUsd ? { feesUsdPerDay: d.feesQ * qUsd, gasUsdPerDay: d.gasQ * qUsd, ilUsdPerDay: d.ilQ * qUsd, netUsdPerDay: d.netQ * qUsd, net10xLowerUsdPerDay: d.net10xLowerQ * qUsd } : null

/** Hooks that run arbitrary code on every swap; only pools without one are offered for deposits
 *  unless the hook is on this list. */
const SAFE_HOOKS = new Set<string>()

export interface CandlesAnswer {
  status: 'ready' | 'loading' | 'error'
  error?: string
  id?: string
  /** Bucket length, seconds. */
  interval?: number
  /** The token charted, priced in dollars, and the token it trades against. */
  base?: { address: string; symbol: string }
  quote?: { address: string; symbol: string }
  candles?: Candle[]
  /** The base token's dollar price 24 hours ago and now, from the swaps (the same at every interval);
   *  `since` when the series holds no swap that old. */
  change24h?: { from: number; to: number; pct: number; since: boolean } | null
  /** Swaps read, and the window they cover (unix seconds). */
  swaps?: number
  from?: number
  to?: number
  computedAt?: number
}
const CANDLE_INTERVALS = [900, 3600, 14_400]
const CANDLES_TTL = 60_000

export class PoolService {
  dir = new Directory()
  hist = new Histories()
  private reports = new Map<string, StrategyAnswer>()
  private pending = new Map<string, Promise<void>>()
  private picks: Pick[] = []
  private gas = { at: 0, wei: 0n }
  private candleCache = new Map<string, CandlesAnswer>()
  private candleJobs = new Map<string, Promise<void>>()
  private nativeUsd: { at: number; days: number; t: number[]; p: number[] } | null = null

  async start() {
    await this.dir.start()
    // the busiest pairs trade every minute, so their pools show up within the first slices
    setTimeout(() => void this.refreshPicks(), 90_000)
    setInterval(() => void this.refreshPicks(), 2 * 3600_000)
  }

  stop() {
    this.dir.stop()
  }

  status() {
    return { chain: CONFIG.chain, ...this.dir.status }
  }

  // ---------- tokens and search ----------

  /** Does token address `a` answer query `q` (an address, or a symbol; the gas coin and its
   *  wrapped form answer to either name)? */
  private matches(a: string, q: string) {
    const t = token(a)
    q = q.trim().toLowerCase().replace(/^\$/, '')
    if (!q) return true
    if (q.startsWith('0x')) return a === q || (isNativeLike(q) && isNativeLike(a))
    const sym = t?.symbol.toLowerCase() ?? ''
    if (sym === q) return true
    const nat = NET.native.toLowerCase()
    return isNativeLike(a) && (q === nat || q === 'w' + nat)
  }

  /** Tokens that trade in at least one pool, busiest first; `q` filters by symbol prefix or address. */
  tokens(q = '', limit = 50) {
    const { rows } = this.dir.list()
    const vol = new Map<string, { usd: number; pools: number }>()
    for (const r of rows) {
      for (const t of [r.token0, r.token1]) {
        const v = vol.get(t.address) ?? { usd: 0, pools: 0 }
        v.usd += r.volume24hUsd ?? 0
        v.pools++
        vol.set(t.address, v)
      }
    }
    const query = q.trim().toLowerCase().replace(/^\$/, '')
    return [...vol.entries()]
      .map(([a, v]) => ({ ...token(a)!, usd: this.dir.usd(a), volume24hUsd: v.usd, pools: v.pools, verified: this.verified(a) }))
      .filter((t) => t.address && (!query || (query.startsWith('0x') ? t.address === query : t.symbol.toLowerCase().startsWith(query) || t.name.toLowerCase().includes(query))))
      .sort((a, b) => Number(b.verified) - Number(a.verified) || b.volume24hUsd - a.volume24hUsd)
      .slice(0, limit)
  }

  /** Tokens Ratchet vouches for by address: the gas coin, its wrapped form, the stablecoin and the
   *  tokens in Ratchet Picks. Anyone can deploy a token called USDC; these are the real ones. */
  verified(a: string) {
    if (a === NATIVE || isNativeLike(a) || isStable(a)) return true
    return PICKS[CONFIG.chain].some((p) => !p.soon?.() && p.tokens?.some((t) => t.toLowerCase() === a))
  }

  /** Pools trading token `a` (and `b`, if given), by 24-hour fees. */
  /** Pools trading token `a` (and `b`, if given), by 24-hour fees. A symbol that a verified token
   *  carries means that token only (Robinhood Chain has dozens of fake "USDG"s) unless `all`. Pools
   *  with warning signs are left out unless `risky`; `hidden` says how many. */
  search(a = '', b = '', limit = 60, opts: { all?: boolean; risky?: boolean } = {}) {
    const { rows } = this.dir.list()
    const narrow = (q: string) => {
      if (!q || q.startsWith('0x') || opts.all) return (x: string) => this.matches(x, q)
      const real = new Set(rows.flatMap((r) => [r.token0.address, r.token1.address]).filter((x) => this.matches(x, q) && this.verified(x)))
      return real.size ? (x: string) => real.has(x) : (x: string) => this.matches(x, q)
    }
    const [ma, mb] = [narrow(a), narrow(b)]
    const hits = rows.filter((r) => {
      const [x, y] = [r.token0.address, r.token1.address]
      if (a && b) return (ma(x) && mb(y)) || (mb(x) && ma(y))
      if (a) return ma(x) || ma(y)
      return true
    }).map((r) => this.decorate(r))
    const shown = opts.risky ? hits : hits.filter((r) => !r.flags.length)
    return { chain: CONFIG.chain, coveredHours: this.dir.status.coveredHours, total: shown.length, hidden: hits.length - shown.length, rows: shown.slice(0, limit) }
  }

  private decorate(r: PoolRow) {
    const v0 = this.verified(r.token0.address)
    const v1 = this.verified(r.token1.address)
    const f = flags(r, v0, v1)
    // no deposit button on a pool with warning signs: the site should not help anyone into a trap.
    // A pool reviewed one by one (src/lib/reviewedPools.ts) keeps its flags on show but takes
    // deposits: its page puts the risks above the deposit button.
    const reviewed = !!reviewedPool(CONFIG.chain, r.id, r.hooks)
    return { ...r, verified0: v0, verified1: v1, depositable: this.depositable(r) && (!f.length || reviewed), withdrawable: this.depositable(r), flags: f }
  }

  /** Pools a wallet can add liquidity to from the site: v4 pools with no hook, or a pool whose id
   *  and hook were reviewed together. A hook on its own is never enough: a launchpad hook serves
   *  every token it launched, each with its own rules. */
  depositable(r: { kind: string; hooks: string | null; id: string }) {
    return r.kind === 'v4' && (!r.hooks || SAFE_HOOKS.has(r.hooks) || !!reviewedPool(CONFIG.chain, r.id, r.hooks))
  }

  pool(id: string) {
    const r = this.dir.list().rows.find((x) => x.id === id.toLowerCase())
    return r ? this.decorate(r) : null
  }

  // ---------- strategy ----------

  /** The replayed strategy report for a pool: ready, or loading with progress (call again). */
  strategy(id: string, days = SEARCH_DAYS, depositUsd = 1000): StrategyAnswer {
    id = id.toLowerCase()
    days = Math.min(14, Math.max(1, Math.round(days)))
    depositUsd = Math.min(1_000_000, Math.max(10, depositUsd))
    const key = `${id}|${days}|${depositUsd}`
    const have = this.reports.get(key)
    if (have && Date.now() - (have.computedAt ?? 0) < REPORT_TTL) return have
    const meta = this.dir.meta(id)
    if (!meta) return { status: 'error', error: 'pool not found on this chain (it has not traded in the last 24 hours, or its key is not public)' }
    if (!this.pending.has(key)) {
      // pools load one at a time; a long queue would only make everyone wait
      if (this.pending.size >= 6) return have ?? { status: 'error', error: 'The pool finder is busy reading other pools; try again in a minute.' }
      const job = this.compute(meta, days, depositUsd)
        .then((a) => void this.reports.set(key, a))
        .catch((e: Error) => void this.reports.set(key, { status: 'error', error: e.message.split('\n')[0].slice(0, 200), computedAt: Date.now() - REPORT_TTL + 60_000 }))
        .finally(() => this.pending.delete(key))
      this.pending.set(key, job)
    }
    if (have) return have
    return { status: 'loading', progress: this.hist.loading(id) ?? 0 }
  }

  /** Waits for the report (for the chat agent and Ratchet Picks). */
  async strategyNow(id: string, days = SEARCH_DAYS, depositUsd = 1000): Promise<StrategyAnswer> {
    for (let i = 0; i < 400; i++) {
      const a = this.strategy(id, days, depositUsd)
      if (a.status !== 'loading') return a
      await this.pending.get(`${id.toLowerCase()}|${Math.min(14, Math.max(1, Math.round(days)))}|${Math.min(1_000_000, Math.max(10, depositUsd))}`)
    }
    return { status: 'error', error: 'timed out' }
  }

  /** Gas of one re-centre in dollars, at the current gas price. */
  async gasUsd(kind: 'v3' | 'v4' = 'v4'): Promise<number> {
    if (Date.now() - this.gas.at > 5 * 60_000) this.gas = { at: Date.now(), wei: await pub.getGasPrice() }
    const native = this.dir.usd(NATIVE) ?? 0
    return Number(formatGwei(this.gas.wei * GAS_PER_REBALANCE[kind])) * 1e-9 * native
  }

  /** One fixed range (±halfWidth of the price, never re-centred) replayed over the last `days` with
   *  `depositUsd`: what Phase 1's agent-managed own liquidity would have made, per day, in dollars. */
  async rangeReplay(id: string, days: number, depositUsd: number, halfWidth: number): Promise<RangeReplay | null> {
    const meta = this.dir.meta(id.toLowerCase())
    if (!meta) return null
    const series = await this.hist.get(meta, days)
    const n = series.t.length
    if (n < 20) return null
    const t0 = token(meta.t0)
    const t1 = token(meta.t1)
    const quoteIs1 = isStable(meta.t1) || (!isStable(meta.t0) && (isNativeLike(meta.t1) || !isNativeLike(meta.t0)))
    const qUsd = this.dir.usd(quoteIs1 ? meta.t1 : meta.t0)
    if (!qUsd) return null
    const gasUsd = await this.gasUsd(meta.kind).catch(() => 0.05)
    const d0 = t0?.decimals ?? 18
    const d1 = t1?.decimals ?? 18
    const gasQ = gasUsd / qUsd
    const r = run(series, { d0, d1, fee: meta.fee, tickSpacing: meta.tickSpacing, quoteIs1 }, { id: 'own', label: `±${(halfWidth * 100).toFixed(1)}%`, width: halfWidth, rebalanceAfterSec: null }, series.t[0], series.t[n - 1], depositUsd / qUsd, gasQ)
    if (!r) return null
    const m = toUsd(perDay(r, gasQ), qUsd)!
    // the volume behind the LP fees: each swap's LP fee over the LP's rate in its direction
    const pf = meta.protocolFee ?? 0
    // the replay's fees were taken as (swap fee − protocol fee) per swap. A v4 static pool's meta.fee is
    // its LP fee, so the swap fee is rebuilt from it first (a dynamic pool's is already the swap fee).
    const lpRate = (zeroForOne: boolean) => {
      if (meta.kind !== 'v4' || meta.dynamic) return lpFeePips(meta.kind, meta.fee, pf, zeroForOne)
      const pfDir = zeroForOne ? pf & 0xfff : (pf >> 12) & 0xfff
      return lpFeePips('v4', v4SwapFee(meta.fee, pfDir), pf, zeroForOne)
    }
    const lp0 = lpRate(true) || meta.fee
    const lp1 = lpRate(false) || meta.fee
    const in0 = series.f0.reduce((a, b) => a + b, 0) * (1e6 / lp0)
    const in1 = series.f1.reduce((a, b) => a + b, 0) * (1e6 / lp1)
    const u0 = this.dir.usd(meta.t0) ?? 0
    const u1 = this.dir.usd(meta.t1) ?? 0
    const span = Math.max(1 / 24, r.totalSec / 86_400)
    return { ...m, volumeUsdPerDay: ((in0 / 10 ** d0) * u0 + (in1 / 10 ** d1) * u1) / span, inRangePct: (r.inRangeSec / r.totalSec) * 100, dailyVolPct: dailyVol(series), days: span }
  }

  private async compute(meta: PoolMeta, days: number, depositUsd: number): Promise<StrategyAnswer> {
    const series = await this.hist.get(meta, days)
    const t0 = token(meta.t0)
    const t1 = token(meta.t1)
    // count in the steadier token: a dollar, else the gas coin, else token1
    const quoteIs1 = isStable(meta.t1) || (!isStable(meta.t0) && (isNativeLike(meta.t1) || !isNativeLike(meta.t0)))
    const q = quoteIs1 ? meta.t1 : meta.t0
    const qUsd = this.dir.usd(q)
    const gasUsd = await this.gasUsd(meta.kind).catch(() => 0.05)
    const depositQ = qUsd ? depositUsd / qUsd : depositUsd
    const report = evaluate(series, { d0: t0?.decimals ?? 18, d1: t1?.decimals ?? 18, fee: meta.fee, tickSpacing: meta.tickSpacing, quoteIs1 }, { depositQ, gasQ: qUsd ? gasUsd / qUsd : 0 })
    return {
      status: 'ready',
      pool: this.pool(meta.id) ?? undefined,
      report: { ...report, ranked: report.ranked.slice(0, 12) },
      quote: { symbol: token(q)?.symbol ?? '?', usd: qUsd, isToken1: quoteIs1 },
      depositUsd,
      rebalanceGasUsd: gasUsd,
      money: report.best ? toUsd(report.best.whole.perDay, qUsd) : null,
      days,
      computedAt: Date.now(),
    }
  }

  // ---------- price candles ----------

  /** A reviewed pool, charted even when it drops out of the 24-hour list (its key is in the code). */
  private metaOf(id: string): PoolMeta | undefined {
    const r = REVIEWED_HOOK_POOLS.find((p) => p.chain === CONFIG.chain && p.id === id)
    if (!r) return undefined
    return this.dir.meta(id) ?? { id: r.id, kind: 'v4', t0: r.currency0, t1: r.currency1, fee: r.fee, dynamic: false, tickSpacing: r.tickSpacing, hooks: r.hooks }
  }

  /** Candles of a pool in dollars per unit of its base token (the side that is not the gas coin or
   *  the dollar), cached for a minute; `loading` while the swaps are read (call again). Served only
   *  for the reviewed pools that have their own page (src/lib/reviewedPools.ts): each read shares
   *  the one history queue with the picks, the replays and the fleet, so the set must stay small
   *  (and the cache holds at most three intervals per reviewed pool). */
  candles(id: string, interval: number): CandlesAnswer {
    id = id.toLowerCase()
    if (!CANDLE_INTERVALS.includes(interval)) return { status: 'error', error: `interval must be one of ${CANDLE_INTERVALS.join(', ')} seconds` }
    const meta = this.metaOf(id)
    if (!meta) return { status: 'error', error: 'candles are served only for the pools with their own page on this site' }
    const key = `${id}|${interval}`
    const have = this.candleCache.get(key)
    if (have && Date.now() - (have.computedAt ?? 0) < CANDLES_TTL) return have
    if (!this.candleJobs.has(key)) {
      const job = this.computeCandles(meta, interval)
        .then((a) => void this.candleCache.set(key, a))
        .catch((e: Error) => void this.candleCache.set(key, { status: 'error', error: e.message.split('\n')[0].slice(0, 200), computedAt: Date.now() - CANDLES_TTL + 15_000 }))
        .finally(() => this.candleJobs.delete(key))
      this.candleJobs.set(key, job)
    }
    return have ?? { status: 'loading' }
  }

  private async computeCandles(meta: PoolMeta, interval: number): Promise<CandlesAnswer> {
    // a reviewed pool is read back to its launch (it is young); any other pool over a window that
    // fills the chart at this interval, no longer than the picks already read
    const r = REVIEWED_HOOK_POOLS.find((p) => p.chain === CONFIG.chain && p.id === meta.id)
    const want = interval <= 900 ? 2 : 7
    // (in quarter days, so the three intervals and the dollar price of the gas coin share one read)
    const days = r ? Math.min(want, Math.ceil(((Date.now() - r.createdAt) / 86_400_000 + 0.02) * 4) / 4) : want
    const series = await this.hist.get(meta, days, CANDLES_TTL)
    const t0 = token(meta.t0)
    const t1 = token(meta.t1)
    const baseIs1 = !(isStable(meta.t1) || (!isStable(meta.t0) && (isNativeLike(meta.t1) || !isNativeLike(meta.t0))))
    const q = baseIs1 ? meta.t0 : meta.t1
    const b = baseIs1 ? meta.t1 : meta.t0
    const quoteUsd = isStable(q) ? () => 1 : isNativeLike(q) ? await this.nativeUsdAt(days) : () => this.dir.usd(q)
    const o = { d0: t0?.decimals ?? 18, d1: t1?.decimals ?? 18, baseIs1, quoteUsd }
    const candles = toCandles(series, { ...o, feePpm: meta.fee, interval, max: 400 })
    return {
      status: 'ready',
      id: meta.id,
      interval,
      base: { address: b, symbol: token(b)?.symbol ?? '?' },
      quote: { address: q, symbol: token(q)?.symbol ?? '?' },
      candles,
      // from the swaps themselves, not the candles, so it is the same at every interval
      change24h: priceChange(series, o, Math.floor(Date.now() / 1000) - 86_400),
      swaps: series.t.length,
      from: series.t[0],
      to: series.t[series.t.length - 1],
      computedAt: Date.now(),
    }
  }

  /** Dollars per gas coin at any moment of the last `days`, from the busiest pool of the gas coin
   *  (or its wrapped form) against the dollar; today's price when that pool cannot be read. */
  private async nativeUsdAt(days: number): Promise<(t: number) => number | null> {
    const now = this.dir.usd(NATIVE)
    const c = this.nativeUsd
    if (!c || c.days < days || Date.now() - c.at > 10 * 60_000) {
      const ref = this.dir
        .list()
        .rows.filter((r) => (isNativeLike(r.token0.address) && isStable(r.token1.address)) || (isStable(r.token0.address) && isNativeLike(r.token1.address)))
        .sort((a, b) => (b.volume24hUsd ?? 0) - (a.volume24hUsd ?? 0))[0]
      const meta = ref && this.dir.meta(ref.id)
      if (!meta) return () => now
      try {
        // the picks keep this pair's swaps for a week and refresh them every two hours
        const x = await this.hist.get(meta, days, 3 * 3600_000)
        const nativeIs1 = isNativeLike(meta.t1)
        const d0 = token(meta.t0)?.decimals ?? 18
        const d1 = token(meta.t1)?.decimals ?? 18
        const p = x.s.map((s) => (nativeIs1 ? 10 ** (d1 - d0) / (s * s) : s * s * 10 ** (d0 - d1)))
        this.nativeUsd = { at: Date.now(), days, t: x.t, p }
      } catch {
        return () => now
      }
    }
    return stepLookup(this.nativeUsd!.t, this.nativeUsd!.p, now)
  }

  // ---------- simulating a visitor's deposit or withdrawal ----------

  /** Runs a wallet's transactions in order on current state (eth_simulateV1). Sends nothing. */
  async simulate(from: unknown, txs: unknown) {
    if (typeof from !== 'string' || !isAddress(from)) throw new Error('from must be an address')
    if (!Array.isArray(txs) || !txs.length || txs.length > 5) throw new Error('between 1 and 5 transactions')
    const list = txs.map((t: { to?: unknown; data?: unknown; value?: unknown; label?: unknown }) => {
      if (typeof t?.to !== 'string' || !isAddress(t.to)) throw new Error('each transaction needs a to address')
      if (typeof t.data !== 'string' || !isHex(t.data) || t.data.length > 40_000) throw new Error('each transaction needs hex data')
      const value = typeof t.value === 'string' && isHex(t.value) ? BigInt(t.value) : 0n
      return { to: t.to as Address, data: t.data as Hex, value, label: typeof t.label === 'string' ? t.label.slice(0, 60) : 'call' }
    })
    try {
      const res = await simulate(from as Address, list)
      const calls = res.map((c, i) => ({ label: list[i].label, ok: c.status, error: c.status ? undefined : c.error ?? 'reverted', gasUsed: Number(c.gasUsed) }))
      return { ok: calls.every((c) => c.ok), calls }
    } catch (e) {
      return { ok: false, calls: [], error: (e as Error).message.split('\n')[0].slice(0, 200) }
    }
  }

  // ---------- Ratchet Picks ----------

  listPicks(): Pick[] {
    if (this.picks.length) return this.picks
    return PICKS[CONFIG.chain].map((p) => ({ chain: CONFIG.chain, group: p.group, pair: p.pair.join('/'), note: p.note, status: p.soon?.() ? 'soon' : 'loading' }))
  }

  private refreshing = false
  async refreshPicks() {
    if (this.refreshing) return
    this.refreshing = true
    try {
      const out: Pick[] = []
      for (const spec of PICKS[CONFIG.chain]) {
        const base: Pick = { chain: CONFIG.chain, group: spec.group, pair: spec.pair.join('/'), note: spec.note, status: 'loading' }
        if (spec.soon?.()) {
          out.push({ ...base, status: 'soon' })
          continue
        }
        const [a, b] = spec.tokens ?? spec.pair
        // only pools a wallet can deposit into from the site
        const pools = this.search(a.toLowerCase(), b.toLowerCase(), 40, { risky: true }).rows.filter((r) => r.depositable).slice(0, 3)
        if (!pools.length) {
          out.push({ ...base, status: 'none' })
          continue
        }
        const tried: { pool: PoolRow; answer: StrategyAnswer }[] = []
        for (const pool of pools) tried.push({ pool, answer: await this.strategyNow(pool.id, PICK_DAYS) })
        const rank = (x: StrategyAnswer) => (x.report?.verdict === 'provide' ? 1000 : 0) + (x.report?.best?.score ?? -1000)
        tried.sort((x, y) => rank(y.answer) - rank(x.answer))
        const [top, ...rest] = tried
        const rep = top.answer.report
        console.log(`[pools] pick ${spec.pair.join('/')}: ${top.pool.id.slice(0, 10)} ${rep ? `${rep.verdict} (${rep.confidence}), ${rep.best?.spec.label ?? 'no range'}` : top.answer.error ?? top.answer.status}`)
        out.push({
          ...base,
          status: 'ready',
          pool: top.pool,
          answer: top.answer,
          alternatives: rest.map((t) => ({ pool: t.pool, verdict: t.answer.report?.verdict ?? 'thin', score: t.answer.report?.best?.score ?? null, label: t.answer.report?.best?.spec.label ?? null })),
        })
        // publish as we go
        this.picks = [...out, ...PICKS[CONFIG.chain].slice(out.length).map((p) => ({ chain: CONFIG.chain, group: p.group, pair: p.pair.join('/'), note: p.note, status: (p.soon?.() ? 'soon' : 'loading') as Pick['status'] }))]
      }
      this.picks = out
    } catch (e) {
      console.error('[pools] picks:', (e as Error).message)
    } finally {
      this.refreshing = false
    }
  }
}

/** Warning signs a visitor should see before anything else. */
export function flags(r: PoolRow, v0: boolean, v1: boolean): string[] {
  const out: string[] = []
  if (!r.dynamic && r.fee > 20_000) out.push(`fee of ${r.fee / 1e4}%`)
  if ((r.range24hPct ?? 0) > 100) out.push('price swung over 100% today')
  if (r.depth2pctUsd !== null && r.depth2pctUsd < 500) out.push('almost no liquidity near the price')
  if (!v0 && !v1) out.push('neither token is verified')
  return out
}
