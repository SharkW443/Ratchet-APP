// The agent fleet: several paper agents per chain, each with its own mandate (which pools it looks
// at, how it picks a range, when it leaves). Every entry is measured forward on the pool's real
// swaps after the moment it was taken, with the same replay the picks use (strategy.ts run()): a
// live paper record, not a backtest. Runs in the pool finder's process, which holds no keys:
// nothing here signs or sends anything.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { CONFIG } from '../agent/config.ts'
import { DEFAULT_ENTRIES } from '../ownlp/entries.ts'
import { BOOK } from '../ownlp/rules.ts'
import type { PoolMeta, PoolRow } from './directory.ts'
import type { PoolService, StrategyAnswer } from './service.ts'
import { rangeTicks, run, sqrtAt, type PoolInfo, type Series, type Spec, type Summary } from './strategy.ts'
import { isNativeLike, isStable, token } from './tokens.ts'

type Universe = 'picks' | 'volume' | 'fees' | 'pegged' | 'fixed'
type Choice = 'best' | 'tight' | 'wide' | 'fees'

export interface Mandate {
  id: string
  name: string
  style: string
  universe: Universe
  choice: Choice
  /** Leave once the position trails simply holding its two tokens by this share of its deposit. */
  stopVsHoldPct: number
  /** Leave after this many hours and choose again; null stays while the position works. */
  maxHoldH: number | null
  minConfidence: 'high' | 'medium' | 'low'
  /** Only on these chains (all when unset). */
  chains?: string[]
  /** 'fixed': these pools and ranges, each with its own capital (Phase 1 rules, server/ownlp/rules.ts). */
  legs?: FixedLeg[]
  /** Leave once the position is worth this share less than the dollars put in (fees counted). */
  stopVsDepositPct?: number
}

/** One pool of a fixed mandate: its key (so it is valued even when it has not traded lately), its
 *  capital and range, and the Phase 1 pause, re-entry and volume floor. */
interface FixedLeg {
  entryId: string
  pair: string
  pool: string
  kind: 'v3' | 'v4'
  t0: string
  t1: string
  fee: number
  tickSpacing: number
  usd: number
  halfTicks: number
  pauseOutH: number
  reenterAfterH: number
  volumeFloorUsd: number
}

/** Phase 1's pairs on Robinhood Chain, as the agent-managed own liquidity holds them (server/ownlp/entries.ts). */
const PHASE1_LEGS: FixedLeg[] = DEFAULT_ENTRIES.filter((e) => e.id === 'rh-usdg-pltr' || e.id === 'rh-usdg-ant').map((e) => ({
  entryId: e.id,
  pair: e.pair,
  pool: e.pool.id.toLowerCase(),
  kind: e.pool.venue,
  t0: e.pool.token0.toLowerCase(),
  t1: e.pool.token1.toLowerCase(),
  fee: e.pool.fee,
  tickSpacing: e.pool.tickSpacing,
  usd: e.capUsd,
  halfTicks: e.halfTicks,
  pauseOutH: e.pauseOutH,
  reenterAfterH: e.reenterAfterH,
  volumeFloorUsd: e.volumeFloorUsd ?? 0,
}))

export const MANDATES: Mandate[] = [
  { id: 'anchor', name: 'Anchor', style: 'Ratchet Picks only, with the range the replay trusts most. Slow and steady.', universe: 'picks', choice: 'best', stopVsHoldPct: 3, maxHoldH: null, minConfidence: 'high' },
  { id: 'sniper', name: 'Sniper', style: 'The tightest range that still beat holding on most days. Re-centres fast.', universe: 'picks', choice: 'tight', stopVsHoldPct: 2, maxHoldH: 24, minConfidence: 'medium' },
  { id: 'widenet', name: 'Wide Net', style: 'Wide ranges on the busiest pools. Rarely out of range, rarely moves.', universe: 'volume', choice: 'wide', stopVsHoldPct: 5, maxHoldH: null, minConfidence: 'medium' },
  { id: 'feehunter', name: 'Fee Hunter', style: 'Goes where the fee yield is highest right now, and moves on quickly.', universe: 'fees', choice: 'fees', stopVsHoldPct: 3, maxHoldH: 12, minConfidence: 'low' },
  { id: 'pegkeeper', name: 'Peg Keeper', style: 'Quiet pools whose price moved under 1.5% in a day. A tight range and steady fees.', universe: 'pegged', choice: 'tight', stopVsHoldPct: 1.5, maxHoldH: null, minConfidence: 'medium' },
  { id: 'rotator', name: 'Rotator', style: 'The most traded pool of the moment, chosen again every 6 hours.', universe: 'volume', choice: 'best', stopVsHoldPct: 3, maxHoldH: 6, minConfidence: 'medium' },
  {
    id: 'ownLp',
    name: 'Own Liquidity',
    style: `Phase 1's rules on paper, in fixed pools: USDG/PLTR (v4 1%, ±600 ticks, $150) and USDG/ANT (v4 0.25%, ±975 ticks, $100). No timed re-centre. Stops at -${BOOK.stop.vsDepositPct}% of the deposit or -${BOOK.stop.vsHoldPct}% against holding; out of range ${24} h, it pauses and goes back in after ${24} h if the pool's real volume clears the floor.`,
    universe: 'fixed',
    choice: 'best',
    stopVsHoldPct: BOOK.stop.vsHoldPct,
    stopVsDepositPct: BOOK.stop.vsDepositPct,
    maxHoldH: null,
    minConfidence: 'low',
    chains: ['robinhood'],
    legs: PHASE1_LEGS,
  },
]

/** The mandates that run on this chain. */
const ACTIVE = () => MANDATES.filter((m) => !m.chains || m.chains.includes(CONFIG.chain))
const startOf = (m: Mandate) => (m.legs ? m.legs.reduce((s, l) => s + l.usd, 0) : START_USD)
/** A fixed range is valued for up to this long from its entry, then set again around the price. */
const LEG_MAX_DAYS = 13

const START_USD = 1_000
const DECIDE_MS = 30 * 60_000
const MARK_MS = 5 * 60_000
const REPORT_DAYS = 3
/** Every position is closed and chosen again after a week, so its replay never outgrows the history kept. */
const MAX_DAYS = 7
/** Pools a fleet agent may consider: enough trading and depth that a $1,000 position is plausible. */
const MIN_VOLUME_USD = 5_000
const MIN_DEPTH_USD = 2_000
const RANK: Record<Mandate['minConfidence'], number> = { low: 0, medium: 1, high: 2 }

interface Position {
  poolId: string
  /** Kept so the position can still be valued if the pool drops out of the 24-hour directory. */
  meta?: PoolMeta
  pair: string
  spec: Spec
  /** Unix seconds the position was taken; it earns on the swaps after this. */
  t0: number
  openedAt: number
  /** When its time limit was last reviewed (the limit counts from here). */
  reviewedAt?: number
  depositUsd: number
  /** Deposit in the token the pool is valued in, and that token's dollar price at entry. */
  depositQ: number
  quote: string
  quoteUsd: number
  gasUsd: number
  info: PoolInfo
  why: string
}

interface Mark {
  at: number
  valueUsd: number
  feesUsd: number
  vsHoldUsd: number
  costsUsd: number
  inRangePct: number
  rebalances: number
}

interface Trade {
  pair: string
  label: string
  openedAt: number
  closedAt: number
  depositUsd: number
  exitUsd: number
  feesUsd: number
  vsHoldUsd: number
  why: string
}

interface LegBook {
  entryId: string
  status: 'waiting' | 'active' | 'paused' | 'stopped'
  /** The leg's dollars while it holds nothing. */
  cash: number
  pos?: Position
  mark?: Mark
  outSince?: number
  pausedAt?: number
  why?: string
}

interface Book {
  id: string
  cash: number
  pos?: Position
  mark?: Mark
  /** A fixed mandate's pools, each with its own capital. */
  legs?: LegBook[]
  trades: Trade[]
  log: { t: number; text: string }[]
  decidedAt: number
  /** What the agent is doing when it holds nothing. */
  status?: string
  /** Pools it left on a loss, and until when it stays out of them. */
  cooldown?: Record<string, number>
  /** Realised fees and result against holding, over closed positions. */
  feesUsd: number
  vsHoldUsd: number
}

export interface FleetAgentView {
  id: string
  chain: string
  name: string
  style: string
  equityUsd: number
  startUsd: number
  returnPct: number
  feesUsd: number
  vsHoldUsd: number
  trades: number
  wins: number
  status: string
  position: null | { pair: string; poolId: string; range: string; since: number; depositUsd: number; valueUsd: number; feesUsd: number; vsHoldUsd: number; inRangePct: number; rebalances: number; why: string }
  /** A fixed mandate's pools: each one's state, value and result. */
  legs?: { pair: string; poolId: string; status: LegBook['status']; range: string; since: number | null; depositUsd: number; valueUsd: number; feesUsd: number; vsHoldUsd: number; inRangePct: number | null; outSince: number | null; why: string | null }[]
  history: Trade[]
  log: { t: number; text: string }[]
}

export class Fleet {
  private books = new Map<string, Book>()
  private file = join(CONFIG.dataDir, 'fleet.json')
  private timers: ReturnType<typeof setInterval>[] = []
  private busy = false
  private startedAt = Date.now()

  private svc: PoolService

  constructor(svc: PoolService) {
    this.svc = svc
    this.load()
    for (const m of ACTIVE()) if (!this.books.has(m.id)) this.books.set(m.id, { id: m.id, cash: startOf(m), trades: [], log: [], decidedAt: 0, feesUsd: 0, vsHoldUsd: 0 })
    for (const m of ACTIVE()) {
      const b = this.books.get(m.id)!
      if (!m.legs) continue
      // a leg added to the mandate later starts with its own capital
      b.legs ??= []
      for (const l of m.legs) if (!b.legs.some((x) => x.entryId === l.entryId)) b.legs.push({ entryId: l.entryId, status: 'waiting', cash: l.usd })
      b.cash = 0
    }
  }

  start() {
    // the pool directory needs a few minutes of swaps before the first choice means anything
    this.timers.push(setInterval(() => void this.tick(), 60_000))
  }

  stop() {
    for (const t of this.timers) clearInterval(t)
    this.timers = []
    this.save()
  }

  // ------------------------------------------------------------------ the loop

  private async tick() {
    if (this.busy || Date.now() - this.startedAt < 4 * 60_000) return
    this.busy = true
    try {
      for (const [k, m] of ACTIVE().entries()) {
        const b = this.books.get(m.id)!
        if (m.legs) {
          if (Date.now() - this.startedAt >= (4 + k) * 60_000) for (const l of m.legs) await this.leg(m, b, l).catch((e) => this.note(b, `${l.pair}: could not review this round: ${msg(e)}`))
          continue
        }
        if (b.pos && (!b.mark || Date.now() - b.mark.at >= MARK_MS)) await this.markPos(m, b).catch((e) => this.note(b, `Could not value the position: ${msg(e)}`))
        if (b.pos) await this.maybeExit(m, b).catch((e) => this.note(b, `Could not review the position: ${msg(e)}`))
        // agents decide in turn, a few minutes apart, so the pool reads spread out
        const due = b.decidedAt ? Date.now() - b.decidedAt >= DECIDE_MS : Date.now() - this.startedAt >= (4 + k) * 60_000
        if (!b.pos && due) {
          b.decidedAt = Date.now()
          await this.choose(m, b).catch((e) => this.note(b, `Could not choose this round: ${msg(e)}`))
        }
      }
      this.save()
    } finally {
      this.busy = false
    }
  }

  // ------------------------------------------------------------------ choosing

  private candidates(m: Mandate): string[] {
    if (m.universe === 'picks') {
      return this.svc.listPicks().filter((p) => p.status === 'ready' && p.pool && p.answer?.report?.verdict === 'provide').map((p) => p.pool!.id)
    }
    const rows = (this.svc.search('', '', 400).rows as (PoolRow & { depositable: boolean })[]).filter(
      (r) => r.depositable && (r.volume24hUsd ?? 0) >= MIN_VOLUME_USD && (r.depth2pctUsd ?? 0) >= MIN_DEPTH_USD,
    )
    const by = (f: (r: PoolRow) => number) => [...rows].sort((a, b) => f(b) - f(a))
    if (m.universe === 'volume') return by((r) => r.volume24hUsd ?? 0).slice(0, 4).map((r) => r.id)
    if (m.universe === 'fees') return by((r) => r.feeApr20 ?? 0).slice(0, 4).map((r) => r.id)
    return by((r) => r.fees24hUsd ?? 0).filter((r) => (r.range24hPct ?? 99) < 1.5).slice(0, 3).map((r) => r.id)
  }

  /** The range this mandate takes from a pool's replay, or none. */
  private pickSpec(m: Mandate, a: StrategyAnswer): Summary | undefined {
    const rep = a.report
    if (!rep || rep.verdict !== 'provide' || RANK[rep.confidence] < RANK[m.minConfidence] || !rep.best) return undefined
    const ok = rep.ranked.filter((s) => s.windows.n > 0 && s.windows.medianVsHoldPct >= 0)
    if (m.choice === 'tight') {
      const t = ok.filter((s) => s.spec.width !== null && s.windows.beatHold / s.windows.n >= 0.5).sort((x, y) => x.spec.width! - y.spec.width!)[0]
      return t ?? rep.best
    }
    if (m.choice === 'wide') return ok.sort((x, y) => (y.spec.width ?? 99) - (x.spec.width ?? 99))[0] ?? rep.best
    if (m.choice === 'fees') return ok.sort((x, y) => y.whole.feeAprPct - x.whole.feeAprPct)[0] ?? rep.best
    return rep.best
  }

  /** Look again in a few minutes rather than the usual half hour. */
  private soon(b: Book, min: number) {
    b.decidedAt = Date.now() - DECIDE_MS + min * 60_000
  }

  /** The pool and range this mandate would take now. */
  private async rank(m: Mandate, b: Book, ids: string[]) {
    const held = new Set([...this.books.values()].filter((x) => x.id !== b.id && x.pos).map((x) => x.pos!.poolId))
    let best: { id: string; a: StrategyAnswer; s: Summary; score: number } | undefined
    let busy = false
    for (const id of ids) {
      if ((b.cooldown?.[id] ?? 0) > Date.now()) continue
      const pick = this.svc.listPicks().find((p) => p.pool?.id === id && p.answer?.status === 'ready')
      const a = pick?.answer ?? (await this.svc.strategyNow(id, REPORT_DAYS, START_USD))
      if (a.status !== 'ready') {
        busy ||= /busy/i.test(a.error ?? '')
        continue
      }
      const s = this.pickSpec(m, a)
      if (!s) continue
      // spread the fleet out: a pool another agent already holds counts a little less
      const base = m.choice === 'fees' ? s.whole.feeAprPct : s.score
      const score = held.has(id) ? base * (base > 0 ? 0.85 : 1.15) : base
      if (!best || score > best.score) best = { id, a, s, score }
    }
    return { best, busy }
  }

  private async choose(m: Mandate, b: Book) {
    if (m.universe === 'picks' && this.svc.listPicks().some((p) => p.status === 'loading')) {
      b.status = 'Waiting for Ratchet Picks to finish their replays'
      return this.soon(b, 3)
    }
    const ids = this.candidates(m)
    if (!ids.length) {
      b.status = 'No pool fits the mandate right now'
      return this.note(b, 'No pool fits the mandate right now; looking again in 30 minutes.')
    }
    b.status = 'Choosing'
    const { best, busy } = await this.rank(m, b, ids)
    if (!best && busy) {
      b.status = 'Waiting for the pool finder'
      return this.soon(b, 5)
    }
    if (!best) {
      b.status = 'Waiting for a pool that beats holding'
      return this.note(b, `Looked at ${ids.length} pool${ids.length > 1 ? 's' : ''}; none beat holding well enough for this mandate. Looking again in 30 minutes.`)
    }
    this.open(m, b, best.id, best.a, best.s)
  }

  private open(m: Mandate, b: Book, id: string, a: StrategyAnswer, s: Summary) {
    const meta = this.svc.dir.meta(id)
    const q = a.quote
    if (!meta || !q?.usd) {
      b.status = 'Waiting for a dollar price'
      return this.note(b, 'The pool has no dollar price yet; waiting.')
    }
    const t0 = token(meta.t0)
    const t1 = token(meta.t1)
    const quoteIs1 = isStable(meta.t1) || (!isStable(meta.t0) && (isNativeLike(meta.t1) || !isNativeLike(meta.t0)))
    const gasUsd = a.rebalanceGasUsd ?? 0.05
    const deposit = Math.max(0, b.cash - gasUsd)
    const pair = `${t0?.symbol ?? '?'}/${t1?.symbol ?? '?'}`
    const w = s.windows
    const why = `${s.spec.label}: replayed on the last ${a.days ?? REPORT_DAYS} days of real swaps it beat holding in ${w.beatHold} of ${w.n} day-long windows (median ${fmtPct(w.medianVsHoldPct)} a day).`
    b.pos = {
      poolId: id,
      meta,
      pair,
      spec: s.spec,
      t0: Math.floor(Date.now() / 1000),
      openedAt: Date.now(),
      depositUsd: deposit,
      depositQ: deposit / q.usd,
      quote: q.symbol,
      quoteUsd: q.usd,
      gasUsd,
      info: { d0: t0?.decimals ?? 18, d1: t1?.decimals ?? 18, fee: meta.fee, tickSpacing: meta.tickSpacing, quoteIs1 },
      why,
    }
    b.cash -= deposit + gasUsd
    b.mark = { at: Date.now(), valueUsd: deposit, feesUsd: 0, vsHoldUsd: 0, costsUsd: 0, inRangePct: 100, rebalances: 0 }
    this.note(b, `Entered ${pair} with $${deposit.toFixed(2)}. ${why}`)
    console.log(`[fleet] ${m.name}: entered ${pair} ${s.spec.label}`)
  }

  // ------------------------------------------------------------------ holding and leaving

  private async markPos(m: Mandate, b: Book) {
    const p = b.pos!
    const meta = this.svc.dir.meta(p.poolId) ?? p.meta
    if (!meta) throw new Error('the pool is no longer listed')
    // a day more than the position's age, so the swap that set the entry price is in the series
    const days = Math.min(14, Math.ceil((Date.now() / 1000 - p.t0) / 86_400) + 1)
    const series = await this.svc.hist.get(meta, days, MARK_MS)
    const qUsd = this.svc.dir.usd(p.info.quoteIs1 ? meta.t1 : meta.t0) ?? p.quoteUsd
    const r = run(series, p.info, p.spec, p.t0, Math.floor(Date.now() / 1000), p.depositQ, p.gasUsd / p.quoteUsd)
    // no swap since entry yet: the position is worth what went in, at today's price of that token
    if (!r) {
      b.mark = { at: Date.now(), valueUsd: p.depositQ * qUsd, feesUsd: 0, vsHoldUsd: 0, costsUsd: 0, inRangePct: 100, rebalances: 0 }
      return
    }
    b.mark = {
      at: Date.now(),
      valueUsd: r.valueQ * qUsd,
      feesUsd: r.feesQ * qUsd,
      vsHoldUsd: (r.valueQ - r.holdQ) * qUsd,
      costsUsd: r.costsQ * qUsd,
      inRangePct: (100 * r.inRangeSec) / r.totalSec,
      rebalances: r.rebalances,
    }
  }

  private async maybeExit(m: Mandate, b: Book) {
    const p = b.pos!
    const k = b.mark
    if (!k) return
    let why: string | undefined
    let stopped = false
    if (k.vsHoldUsd < -(m.stopVsHoldPct / 100) * p.depositUsd) {
      why = `Trailing holding by ${fmtUsd(-k.vsHoldUsd)}, past this mandate's ${m.stopVsHoldPct}% limit. Staying out of this pool for a day.`
      stopped = true
    }
    else if (m.maxHoldH !== null && Date.now() - (p.reviewedAt ?? p.openedAt) >= m.maxHoldH * 3600_000) {
      // time to choose again: stay put (and pay nothing) if the same pool and range still come first
      const { best, busy } = await this.rank(m, b, this.candidates(m))
      if (busy && !best) return
      if (best?.id === p.poolId && best.s.spec.id === p.spec.id) {
        p.reviewedAt = Date.now()
        return this.note(b, `${m.maxHoldH}-hour review: ${p.pair} at ${p.spec.label} still comes first, so the position stays.`)
      }
      why = best ? `${m.maxHoldH}-hour review: ${best.a.pool ? `${best.a.pool.token0.symbol}/${best.a.pool.token1.symbol}` : 'another pool'} at ${best.s.spec.label} now ranks first.` : `${m.maxHoldH}-hour review: no pool fits the mandate any more.`
    } else if (Date.now() - p.openedAt >= MAX_DAYS * 86_400_000) why = `Held ${MAX_DAYS} days; the weekly review chooses again.`
    else if (m.universe === 'picks') {
      const pick = this.svc.listPicks().find((x) => x.pool?.id === p.poolId)
      if (pick?.answer?.report?.verdict === 'avoid') why = 'The latest replay says holding now does better; left the pick.'
    }
    if (!why) return
    const exitUsd = Math.max(0, k.valueUsd - p.gasUsd)
    b.cash += exitUsd
    b.feesUsd += k.feesUsd
    b.vsHoldUsd += k.vsHoldUsd
    b.trades.unshift({ pair: p.pair, label: p.spec.label, openedAt: p.openedAt, closedAt: Date.now(), depositUsd: p.depositUsd, exitUsd, feesUsd: k.feesUsd, vsHoldUsd: k.vsHoldUsd, why })
    b.trades.splice(50)
    b.pos = undefined
    b.mark = undefined
    b.decidedAt = 0
    const now = Date.now()
    b.cooldown = Object.fromEntries(Object.entries(b.cooldown ?? {}).filter(([, until]) => until > now))
    if (stopped) b.cooldown[p.poolId] = now + 86_400_000
    this.note(b, `Left ${p.pair} with ${fmtUsd(exitUsd)} (fees ${fmtUsd(k.feesUsd)}). ${why}`)
    console.log(`[fleet] ${m.name}: left ${p.pair}: ${why}`)
  }

  // ------------------------------------------------------------------ fixed pools (Phase 1 on paper)

  /** One pool of a fixed mandate: value it; stop, pause or roll it; or put it back in. */
  private async leg(m: Mandate, b: Book, l: FixedLeg) {
    const g = b.legs!.find((x) => x.entryId === l.entryId)!
    if (g.status === 'stopped') return
    const meta = this.metaOf(l)
    if (g.pos) {
      if (!g.mark || Date.now() - g.mark.at >= MARK_MS) await this.markLeg(g, meta)
      const k = g.mark!
      const p = g.pos
      const stopDeposit = m.stopVsDepositPct ?? 100
      let why: string | undefined
      let next: LegBook['status'] = 'paused'
      if (k.valueUsd - p.gasUsd < p.depositUsd * (1 - stopDeposit / 100)) {
        why = `Stop: worth ${fmtUsd(k.valueUsd)} against ${fmtUsd(p.depositUsd)} put in, past the ${stopDeposit}% limit. It stays out until an owner looks at it.`
        next = 'stopped'
      } else if (k.vsHoldUsd < -(m.stopVsHoldPct / 100) * p.depositUsd) {
        why = `Stop: ${fmtUsd(-k.vsHoldUsd)} behind holding, past ${m.stopVsHoldPct}% of the deposit. It stays out until an owner looks at it.`
        next = 'stopped'
      } else if (Date.now() - p.openedAt >= 7 * 86_400_000 && k.vsHoldUsd - p.gasUsd < 0) {
        why = `Kill switch: behind holding after ${Math.floor((Date.now() - p.openedAt) / 86_400_000)} days (${fmtUsd(k.vsHoldUsd - p.gasUsd)} net).`
        next = 'stopped'
      } else if (g.outSince !== undefined && Date.now() - g.outSince >= l.pauseOutH * 3_600_000) {
        why = `Out of range ${l.pauseOutH} h: paused; back in after ${l.reenterAfterH} h if the volume floor holds.`
      } else if (Date.now() - p.openedAt >= LEG_MAX_DAYS * 86_400_000) {
        why = `${LEG_MAX_DAYS} days in: set again around the price (the replay window ends here).`
        next = 'waiting'
      }
      if (!why) return
      const exitUsd = Math.max(0, k.valueUsd - p.gasUsd)
      g.cash += exitUsd
      b.feesUsd += k.feesUsd
      b.vsHoldUsd += k.vsHoldUsd
      b.trades.unshift({ pair: p.pair, label: p.spec.label, openedAt: p.openedAt, closedAt: Date.now(), depositUsd: p.depositUsd, exitUsd, feesUsd: k.feesUsd, vsHoldUsd: k.vsHoldUsd, why })
      b.trades.splice(50)
      g.pos = undefined
      g.mark = undefined
      g.outSince = undefined
      g.status = next
      g.pausedAt = next === 'paused' ? Date.now() : undefined
      g.why = why
      return this.note(b, `${l.pair}: left with ${fmtUsd(exitUsd)} (fees ${fmtUsd(k.feesUsd)}). ${why}`)
    }
    if (g.status === 'paused' && Date.now() - (g.pausedAt ?? 0) < l.reenterAfterH * 3_600_000) return
    // the floor: the pool's real 24-hour volume (wash and one-caller round trips taken out)
    const row = this.svc.pool(l.pool) as (PoolRow & { realVolume24hUsd?: number | null }) | null
    const st = this.svc.status() as { ready?: boolean; coveredHours?: number }
    if (!row && !(st.ready && (st.coveredHours ?? 0) >= 23)) return void (g.why = 'Waiting for a full day of the pool directory')
    const vol = row ? (row.realVolume24hUsd ?? row.volume24hUsd ?? 0) : 0
    if (vol < l.volumeFloorUsd / 2) {
      const text = `Waiting: ${fmtUsd(vol)} of real volume in 24 h, under half the ${fmtUsd(l.volumeFloorUsd)} floor.`
      if (g.why !== text) this.note(b, `${l.pair}: ${text}`)
      g.why = text
      return
    }
    await this.openLeg(b, g, l, meta)
  }

  private metaOf(l: FixedLeg): PoolMeta {
    const have = this.svc.dir.meta(l.pool)
    if (have) return have
    const m: PoolMeta = { id: l.pool, kind: l.kind, t0: l.t0, t1: l.t1, fee: l.fee, dynamic: false, tickSpacing: l.tickSpacing, hooks: null }
    this.svc.dir.setMeta(m)
    return m
  }

  private async openLeg(b: Book, g: LegBook, l: FixedLeg, meta: PoolMeta) {
    const t0 = token(meta.t0)
    const t1 = token(meta.t1)
    const quoteIs1 = isStable(meta.t1) || (!isStable(meta.t0) && (isNativeLike(meta.t1) || !isNativeLike(meta.t0)))
    const q = quoteIs1 ? meta.t1 : meta.t0
    const qUsd = this.svc.dir.usd(q)
    if (!qUsd) return void (g.why = 'Waiting for a dollar price')
    const gasUsd = await this.svc.gasUsd(meta.kind).catch(() => 0.05)
    const deposit = Math.max(0, g.cash - gasUsd)
    // just under the half width, so the replay's range rounds to exactly ±halfTicks
    const spec: Spec = { id: `own-${l.halfTicks}`, label: `±${l.halfTicks} ticks (±${((1.0001 ** l.halfTicks - 1) * 100).toFixed(1)}%)`, width: 1.0001 ** (l.halfTicks - 0.5) - 1, rebalanceAfterSec: null }
    const why = `Phase 1 entry: ${spec.label} in the ${meta.kind} ${l.fee / 1e4}% pool, held without a timed re-centre.`
    g.pos = {
      poolId: l.pool,
      meta,
      pair: l.pair,
      spec,
      t0: Math.floor(Date.now() / 1000),
      openedAt: Date.now(),
      depositUsd: deposit,
      depositQ: deposit / qUsd,
      quote: token(q)?.symbol ?? '?',
      quoteUsd: qUsd,
      gasUsd,
      info: { d0: t0?.decimals ?? 18, d1: t1?.decimals ?? 18, fee: meta.fee, tickSpacing: meta.tickSpacing, quoteIs1 },
      why,
    }
    g.cash -= deposit + gasUsd
    g.status = 'active'
    g.pausedAt = undefined
    g.outSince = undefined
    g.why = why
    g.mark = { at: Date.now(), valueUsd: deposit, feesUsd: 0, vsHoldUsd: 0, costsUsd: 0, inRangePct: 100, rebalances: 0 }
    this.note(b, `${l.pair}: entered with ${fmtUsd(deposit)}. ${why}`)
  }

  private async markLeg(g: LegBook, meta: PoolMeta) {
    const p = g.pos!
    const days = Math.min(14, Math.ceil((Date.now() / 1000 - p.t0) / 86_400) + 1)
    const series = await this.svc.hist.get(meta, days, MARK_MS)
    const qUsd = this.svc.dir.usd(p.info.quoteIs1 ? meta.t1 : meta.t0) ?? p.quoteUsd
    const r = run(series, p.info, p.spec, p.t0, Math.floor(Date.now() / 1000), p.depositQ, p.gasUsd / p.quoteUsd)
    if (!r) {
      g.mark = { at: Date.now(), valueUsd: p.depositQ * qUsd, feesUsd: 0, vsHoldUsd: 0, costsUsd: 0, inRangePct: 100, rebalances: 0 }
      return
    }
    g.mark = { at: Date.now(), valueUsd: r.valueQ * qUsd, feesUsd: r.feesQ * qUsd, vsHoldUsd: (r.valueQ - r.holdQ) * qUsd, costsUsd: r.costsQ * qUsd, inRangePct: (100 * r.inRangeSec) / r.totalSec, rebalances: 0 }
    const out = outOfRangeSince(series, p.spec, p.info.tickSpacing, p.t0)
    g.outSince = out === null ? undefined : out * 1000
  }

  // ------------------------------------------------------------------ view and storage

  view(): { chain: string; agents: FleetAgentView[]; updatedAt: number } {
    const agents = ACTIVE().map((m) => {
      const b = this.books.get(m.id)!
      const p = b.pos
      const k = b.mark
      const legs = m.legs ? (b.legs ?? []) : []
      const legValue = legs.reduce((s, g) => s + g.cash + (g.pos ? (g.mark?.valueUsd ?? g.pos.depositUsd) : 0), 0)
      const legFees = legs.reduce((s, g) => s + (g.pos ? (g.mark?.feesUsd ?? 0) : 0), 0)
      const legVs = legs.reduce((s, g) => s + (g.pos ? (g.mark?.vsHoldUsd ?? 0) : 0), 0)
      const equity = b.cash + legValue + (p ? (k?.valueUsd ?? p.depositUsd) : 0)
      const inLegs = legs.filter((g) => g.pos).map((g) => g.pos!.pair)
      const status = p ? `In ${p.pair}` : m.legs ? (inLegs.length ? `In ${inLegs.join(' and ')}` : 'Out of its pools for now') : b.status ?? 'Warming up'
      const start = startOf(m)
      return {
        id: `${CONFIG.chain}-${m.id}`,
        chain: CONFIG.chain,
        name: m.name,
        style: m.style,
        equityUsd: equity,
        startUsd: start,
        returnPct: ((equity - start) / start) * 100,
        feesUsd: b.feesUsd + (k?.feesUsd ?? 0) + legFees,
        vsHoldUsd: b.vsHoldUsd + (k?.vsHoldUsd ?? 0) + legVs,
        trades: b.trades.length + (p ? 1 : 0) + inLegs.length,
        wins: b.trades.filter((t) => t.vsHoldUsd > 0).length,
        status,
        position: p
          ? { pair: p.pair, poolId: p.poolId, range: p.spec.label, since: p.openedAt, depositUsd: p.depositUsd, valueUsd: k?.valueUsd ?? p.depositUsd, feesUsd: k?.feesUsd ?? 0, vsHoldUsd: k?.vsHoldUsd ?? 0, inRangePct: k?.inRangePct ?? 100, rebalances: k?.rebalances ?? 0, why: p.why }
          : null,
        legs: m.legs
          ? m.legs.map((l) => {
              const g = legs.find((x) => x.entryId === l.entryId)
              return {
                pair: l.pair,
                poolId: l.pool,
                status: g?.status ?? 'waiting',
                range: `±${l.halfTicks} ticks (±${((1.0001 ** l.halfTicks - 1) * 100).toFixed(1)}%)`,
                since: g?.pos?.openedAt ?? null,
                depositUsd: g?.pos?.depositUsd ?? l.usd,
                valueUsd: g ? g.cash + (g.pos ? (g.mark?.valueUsd ?? g.pos.depositUsd) : 0) : l.usd,
                feesUsd: g?.pos ? (g.mark?.feesUsd ?? 0) : 0,
                vsHoldUsd: g?.pos ? (g.mark?.vsHoldUsd ?? 0) : 0,
                inRangePct: g?.pos ? (g.mark?.inRangePct ?? 100) : null,
                outSince: g?.outSince ?? null,
                why: g?.why ?? null,
              }
            })
          : undefined,
        history: b.trades.slice(0, 10),
        log: b.log.slice(0, 8),
      }
    })
    return { chain: CONFIG.chain, agents, updatedAt: Date.now() }
  }

  private note(b: Book, text: string) {
    if (b.log[0]?.text === text) {
      b.log[0].t = Date.now()
      return
    }
    b.log.unshift({ t: Date.now(), text })
    b.log.splice(40)
  }

  private load() {
    try {
      if (!existsSync(this.file)) return
      const raw = JSON.parse(readFileSync(this.file, 'utf8')) as { v: number; books: Book[] }
      for (const b of raw.books ?? []) if (ACTIVE().some((m) => m.id === b.id)) this.books.set(b.id, b)
    } catch (e) {
      console.error('[fleet] could not read the saved fleet, starting fresh:', msg(e))
    }
  }

  private save() {
    try {
      mkdirSync(CONFIG.dataDir, { recursive: true })
      writeFileSync(this.file + '.tmp', JSON.stringify({ v: 1, books: [...this.books.values()] }))
      renameSync(this.file + '.tmp', this.file)
    } catch (e) {
      console.error('[fleet] save failed:', msg(e))
    }
  }
}

const msg = (e: unknown) => String((e as Error)?.message ?? e).split('\n')[0].slice(0, 160)
const fmtUsd = (v: number) => `${v < 0 ? '-' : ''}$${Math.abs(v).toFixed(2)}`
const fmtPct = (v: number) => `${v >= 0 ? '+' : ''}${v.toFixed(2)}%`

/** When the price left a fixed range opened at t0 (unix seconds), or null while it is in range. */
export function outOfRangeSince(x: Series, spec: Spec, tickSpacing: number, t0: number): number | null {
  let i = 0
  while (i < x.t.length && x.t[i] < t0) i++
  const s0 = i > 0 ? x.s[i - 1] : x.s[i]
  if (s0 === undefined) return null
  const [tl, tu] = rangeTicks(spec, s0, tickSpacing)
  const [sa, sb] = [sqrtAt(tl), sqrtAt(tu)]
  let since: number | null = null
  for (; i < x.t.length; i++) {
    const inside = x.s[i] >= sa && x.s[i] <= sb
    if (inside) since = null
    else since ??= x.t[i]
  }
  return since
}
