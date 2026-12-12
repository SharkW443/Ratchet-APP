// Phase 1 of the prop AMM: agent-managed own liquidity. The agent joins (or, with the owners' go,
// creates) plain Uniswap pools with no custom hook, v4 or v3, and manages its own range in each.
// This file holds every decision as a pure function, with no chain access, so npm run unit-test can
// check them with numbers. server/ownlp/manager.ts feeds them from the chain.
//
// The owners' limits (plan of 11 December 2026, tested on every swap of a 7-day replay):
//   size       at most 25% of the treasury in one pool and 1% of the pool's in-range liquidity;
//              stock tokens at most 40%, Elysium at most 10%, all Phase 1 positions at most 50% of
//              the treasury for the first 14 days; nothing under $20.
//   stop       close to the book coin (USDG) at -15% against the dollars put in (fees included), or
//              -5% against simply holding the starting coins.
//   pause      24 h out of range (12 h for KNTQ): take the range out and hold the coins; put them back
//              after at least 24 h only if the volume floor and the re-centre guard both pass.
//   re-centre  never on a timer. After 12 h out of range (stock tokens), and only when the fees
//              expected until the next exit, less the expected LVR, pay k = 2 times the cost (gas,
//              swap fee, impact): the "G2" guard. Re-centre costs over 7 days stay under 25% of the
//              7 days' fees, or re-centring stops.
//   volume     pause when the pool's 24-hour volume falls under half its break-even volume.
//   collect    when the fees owed reach $2, or weekly; changed into ETH and handed to the buyback
//              through propProfit.ts (source 'ownLp').
//   kill       after 7 days: a 7-day realized net under 0, or under 30% of the backtest, closes it.
//   entry      an entry's cost (the fee and price impact of its opening swap, against the pool's mid
//              price) is at most the pool's fee + 0.3%, else no entry; the swap's minimum output holds
//              it to that when it lands (owners' rule of 12 December 2026).
//   create     a pool the engine creates starts within 3% of the reference price, else no pool; checked
//              before sending and again once created (owners' rule of 12 December 2026).
// Nothing opens live without an owner approving that exact position (ownLpApprove, second key).

export type Venue = 'v3' | 'v4'
export type OwnLpMode = 'off' | 'paper' | 'live'
export type ChainName = 'robinhood' | 'elysium'

/** A pool by address: the v4 pool id (and its key), or the v3 pool address. Never by symbol. */
export interface PoolSpec {
  venue: Venue
  /** v4: the pool id (bytes32). v3: the pool address. For a pool to be created, its future id/address. */
  id: string
  token0: string
  token1: string
  /** Hundredths of a basis point (10000 = 1%). */
  fee: number
  tickSpacing: number
  /** v4 hook: must be the zero address (Phase 1 is hookless). */
  hooks?: string
  d0: number
  d1: number
}

/** One hop of a reference price for a pool that does not exist yet: the mid price of an existing pool. */
export interface RefHop {
  venue: Venue
  /** v4 pool id or v3 pool address. */
  pool: string
  /** The hop goes from this token to the other one of the pool (native ETH and WETH count as one). */
  from: string
  to: string
  /** v4: the rest of the pool's key, so its id is checked against `from` and `to` (a v4 id alone does not
   *  say which coins it trades). v3 pools are asked for their token0 and token1. */
  key?: { fee: number; tickSpacing: number; hooks: string }
}

/** A pool that does not exist yet: created at the reference price, in the same transaction as the first mint. */
export interface CreateSpec {
  ref: RefHop[]
  /** Refuse when the key already exists at a price this far from the reference (someone initialised it first). */
  maxDeviationBps: number
  reason: string
}

/** Where entry and exit swaps may go (the cheapest that passes the gap rule is used). */
export interface RouteSpec { venue: Venue; fee: number; tickSpacing?: number; pool?: string }

/** One Phase 1 position the agent may hold. Live needs an owner approval of this exact spec. */
export interface Entry {
  id: string
  chain: ChainName
  pair: string
  pool: PoolSpec
  create?: CreateSpec
  /** The coin it is funded from and closes to: 'usd' (the chain's stablecoin) or 'eth' (the native coin). */
  book: 'usd' | 'eth'
  /** stock: the issuer's tokenized stocks (one beacon); ratchet: $RATCHET pairs; crypto: the rest. */
  category: 'stock' | 'crypto' | 'ratchet'
  capUsd: number
  /** Half width of the range in ticks (a multiple of the tick spacing): ±600 ticks is ±6.2%. */
  halfTicks: number
  /** Venues for the entry and exit swaps of the non-book coin, besides the pool itself. */
  routes: RouteSpec[]
  /** An entry swap may cost the pool's own fee plus this much (basis points) against the pool's price;
   *  never more than BOOK.maxEntryGapBps (0.3%), the owners' rule. */
  maxEntryGapBps: number
  /** An owner's wider allowance for this one entry, basis points over the pool's fee (at most
   *  BOOK.ownerEntryGapMaxBps, 0.5%), set in its ownLpApprove and part of what the approval binds. For a
   *  pool too thin for the 0.3% rule at the size the owners chose. Absent: the 0.3% rule. */
  ownerEntryGapBps?: number
  /** Re-centre (one-sided, no swap) after this long out of range, if the G2 guard passes; k is its margin. */
  recentre: { afterOutH: number; k: number }
  /** Out of range this long: take the range out and hold the coins. */
  pauseOutH: number
  /** Put it back only after at least this long paused, and only if the volume floor and G2 pass. */
  reenterAfterH: number
  /** Half the break-even 24-hour volume in dollars, from the replay; replaced by the live replay when known. */
  volumeFloorUsd?: number
  /** Net dollars a day of the chosen range in the 7-day replay (protocol fee excluded): the kill switch's yardstick. */
  backtestNetUsdPerDay?: number
  /** Paper only until the owners lift it in their approval (paperOnlyOverride). */
  paperOnly?: boolean
  note?: string
}

export const BOOK = {
  maxPoolPct: 25,
  maxPoolSharePct: 1,
  maxStockPct: 40,
  maxElysiumPct: 10,
  maxTotalPct: 50,
  /** maxTotalPct holds for at least this many days from the first live position. */
  firstDays: 14,
  minUsd: 20,
  stop: { vsDepositPct: 15, vsHoldPct: 5 },
  collect: { minUsd: 2, everyDays: 7 },
  kill: { days: 7, minShareOfBacktest: 0.3 },
  recentreCostCapPct: 25,
  /** An exit sale (closing, or changing fee coins) may pay this much more than an entry swap under the
   *  pool's own price before the best venue counts as off the market (drained or pushed): basis points. */
  exitSlackBps: 500,
  /** Days of fees a re-centre may count on at most. */
  horizonDays: 7,
  /** The owners' entry rule: an entry's cost (the fee and price impact of its opening swap, against the
   *  pool's mid price) is at most the pool's fee plus this much (basis points), else no entry. An entry's
   *  own maxEntryGapBps may be tighter, never looser. */
  maxEntryGapBps: 30,
  /** The most an owner may widen one entry's allowance to (ownerEntryGapBps): 0.5% over the pool's fee. */
  ownerEntryGapMaxBps: 50,
  /** The owners' creation rule: a pool the engine creates starts within this far (basis points) of the
   *  reference price, else no pool. The reference must also agree this closely with a second source
   *  (the coin's own recent median price, or another pool of the same pair): a pushed one is refused. */
  createMaxDevBps: 300,
}

const H = 3_600_000
const DAY = 86_400_000

// ------------------------------------------------------------------ the approval of one exact position

/** What an owner approves: the pair, the pool (or the pool to create and its price reference), the
 *  capital and the range. Any change to these makes the approval stale. */
export function approvalKey(e: Entry) {
  const p = e.pool
  return JSON.stringify([e.chain, e.id, p.venue, p.id.toLowerCase(), p.token0.toLowerCase(), p.token1.toLowerCase(), p.fee, p.tickSpacing, (p.hooks ?? '0x0000000000000000000000000000000000000000').toLowerCase(), e.capUsd, e.halfTicks, e.create ? e.create.ref.map((r) => `${r.venue}:${r.pool.toLowerCase()}`).join('>') : null, ...(e.ownerEntryGapBps ? [`gap:${e.ownerEntryGapBps}`] : [])])
}

export interface Approval { key: string; at: number; capUsd: number; halfTicks: number; create: boolean; live: boolean }

export type OwnLpAction = 'approve' | 'open' | 'createPool' | 'resume' | 'close' | 'pause' | 'status' | 'plan'

/** May this owner action run, and live or as paper. Close and pause are brakes: always allowed.
 *  Open, create and resume: off refuses; paper runs them as paper (a live request is refused); live
 *  needs the agent live, OWNLP_MODE=live and an approval of this exact spec that allows live. */
export function gate(a: { action: OwnLpAction; mode: OwnLpMode; entry?: Entry; approval?: Approval; agentLive: boolean; wantLive?: boolean }): { ok: boolean; live: boolean; why?: string } {
  if (a.action === 'close' || a.action === 'pause' || a.action === 'status' || a.action === 'plan') return { ok: true, live: a.mode === 'live' }
  if (a.mode === 'off') return { ok: false, live: false, why: 'own liquidity is off (OWNLP_MODE=off)' }
  if (!a.entry) return { ok: false, live: false, why: 'no such entry' }
  if (a.action === 'approve') return { ok: true, live: false }
  if (a.mode === 'paper') {
    if (a.wantLive) return { ok: false, live: false, why: 'OWNLP_MODE is paper: nothing is sent live. Set OWNLP_MODE=live first.' }
    if (a.action === 'createPool') return { ok: true, live: false, why: 'paper: the pool creation is simulated only' }
    return { ok: true, live: false }
  }
  if (!a.agentLive) return { ok: false, live: false, why: 'the agent is not live on this chain (AGENT_MODE=live and the treasury key are needed)' }
  if (!a.approval) return { ok: false, live: false, why: `${a.entry.pair} is not approved by the owners (ownLpApprove)` }
  if (a.approval.key !== approvalKey(a.entry)) return { ok: false, live: false, why: `the approval of ${a.entry.pair} was for another pool, capital or range; approve it again` }
  if (!a.approval.live) return { ok: false, live: false, why: `${a.entry.pair} is approved for paper only` }
  if (a.action === 'createPool' && !a.approval.create) return { ok: false, live: false, why: 'the approval does not cover creating the pool' }
  return { ok: true, live: true }
}

// ------------------------------------------------------------------ sizing

export interface SizeIn {
  /** The whole treasury's real value in dollars (both chains, every book). */
  treasuryUsd: number
  /** Dollars of the book coin free for this entry; Infinity for paper. */
  freeUsd: number
  /** Dollars already in Phase 1 positions: all, in stock tokens, on Elysium. */
  deployed: { totalUsd: number; stockUsd: number; elysiumUsd: number }
  /** Dollars of the pool's in-range liquidity over our range (what the same ticks hold for the pool's L). */
  inRangeDepthUsd: number
  /** Days since the first live Phase 1 position (the 50% book cap holds for the first 14). */
  bookAgeDays: number
  /** The book cap after the first 14 days (OWNLP_MAX_TOTAL_PCT); 50 unless the owners raise it. */
  laterTotalPct?: number
}

/** What a new position may get, or 0 and why. Every cap is the owners'. */
export function sizeFor(e: Entry, x: SizeIn): { size: number; why?: string; caps: Record<string, number> } {
  const share = BOOK.maxPoolSharePct / 100
  const totalPct = x.bookAgeDays < BOOK.firstDays ? BOOK.maxTotalPct : Math.max(BOOK.maxTotalPct, x.laterTotalPct ?? BOOK.maxTotalPct)
  const caps: Record<string, number> = {
    capital: e.capUsd,
    perPool: (x.treasuryUsd * BOOK.maxPoolPct) / 100,
    total: (x.treasuryUsd * totalPct) / 100 - x.deployed.totalUsd,
    free: x.freeUsd,
    // our l / (L + l) <= share  <=>  l <= L * share / (1 - share)
    poolShare: (x.inRangeDepthUsd * share) / (1 - share),
  }
  if (e.category === 'stock') caps.stockTokens = (x.treasuryUsd * BOOK.maxStockPct) / 100 - x.deployed.stockUsd
  if (e.chain === 'elysium') caps.elysium = (x.treasuryUsd * BOOK.maxElysiumPct) / 100 - x.deployed.elysiumUsd
  const size = Math.max(0, Math.min(...Object.values(caps)))
  if (size < BOOK.minUsd) {
    const [k] = Object.entries(caps).sort((a, b) => a[1] - b[1])[0]
    return { size: 0, why: `the ${k} limit leaves $${size.toFixed(2)}, under the $${BOOK.minUsd} smallest position`, caps }
  }
  return { size, caps }
}

// ------------------------------------------------------------------ the G2 guard: re-centre or re-enter only when it pays

/** Expected days until the price leaves a ±w band from its centre, for a driftless walk with daily
 *  volatility `dailyVolPct`: E[tau] = (ln(1 + w) / sigma)^2, capped at the horizon. */
export function daysInRange(w: number, dailyVolPct: number) {
  const a = Math.log(1 + w)
  const s = Math.max(1e-6, dailyVolPct / 100)
  return Math.min(BOOK.horizonDays, (a / s) ** 2)
}

/** Half width as a fraction of the price for ±halfTicks. */
export const widthOf = (halfTicks: number) => 1.0001 ** halfTicks - 1

/** Expected LVR in dollars a day of a range of half width w centred on the price: for concentrated
 *  liquidity LVR / value = sigma^2 / (8 (1 - 1/sqrt(1 + w))) a day (sigma^2 / 8 for a full range). */
export function lvrUsdPerDay(positionUsd: number, w: number, dailyVolPct: number) {
  const s = dailyVolPct / 100
  const c = 1 - 1 / Math.sqrt(1 + Math.max(1e-6, w))
  return (positionUsd * s * s) / (8 * c)
}

export interface G2In {
  positionUsd: number
  /** Fees a day while in range: measured live while it held a range, else the replay's. */
  feeUsdPerDayInRange: number
  dailyVolPct: number
  halfTicks: number
  /** Gas of the move: take out + put in (v4 ~520k gas, v3 ~1.0M on a Robinhood Chain fork). */
  gasUsd: number
  /** Share of the position that has to be swapped: 0 for a one-sided re-centre, about 0.5 to re-enter centred. */
  swapShare: number
  /** Pool fee of the swap leg (hundredths of a bp) and its price impact. */
  swapFee: number
  impactBps: number
  k: number
}

/** (fees expected until the next exit - expected LVR) >= k * (gas + swap fee + impact). Also judged
 *  with a tenth of the fees: the owners' 10x-lower-volume case. */
export function g2(x: G2In) {
  const w = widthOf(x.halfTicks)
  const days = daysInRange(w, x.dailyVolPct)
  const fees = x.feeUsdPerDayInRange * days
  const lvr = lvrUsdPerDay(x.positionUsd, w, x.dailyVolPct) * days
  const cost = x.gasUsd + x.swapShare * x.positionUsd * (x.swapFee / 1e6 + x.impactBps / 1e4)
  return {
    ok: fees - lvr >= x.k * cost,
    okAt10xLowerVolume: fees / 10 - lvr >= x.k * cost,
    days,
    feesUsd: fees,
    lvrUsd: lvr,
    costUsd: cost,
    ratio: cost > 0 ? (fees - lvr) / cost : Infinity,
  }
}

/** Re-centring is due: out of range for afterOutH at least (never on a timer). */
export function recentreDue(e: Entry, p: { outSince?: number }, t: number) {
  return p.outSince !== undefined && t - p.outSince >= e.recentre.afterOutH * H
}

/** Re-centre costs over the last 7 days stay under 25% of the fees of those 7 days. */
export function recentreCostOk(recentres: { t: number; costUsd: number }[], fees7dUsd: number, nextCostUsd: number, t: number) {
  const spent = recentres.filter((r) => t - r.t <= 7 * DAY).reduce((s, r) => s + r.costUsd, 0)
  return spent + nextCostUsd <= (BOOK.recentreCostCapPct / 100) * Math.max(0, fees7dUsd)
}

// ------------------------------------------------------------------ volume floor

/** Half the 24-hour volume at which the range's fees just pay its IL and gas, from a replay
 *  (fees scale with volume; IL and gas do not), or the entry's own figure. */
export function volumeFloorUsd(e: Entry, replay?: { volumeUsdPerDay: number; feesUsdPerDay: number; ilUsdPerDay: number; gasUsdPerDay: number } | null) {
  if (replay && replay.feesUsdPerDay > 0 && replay.volumeUsdPerDay > 0) {
    const breakEven = replay.volumeUsdPerDay * (Math.max(0, replay.ilUsdPerDay) + Math.max(0, replay.gasUsdPerDay)) / replay.feesUsdPerDay
    return breakEven / 2
  }
  return e.volumeFloorUsd ?? 0
}

export const volumeOk = (volume24hUsd: number | null | undefined, floorUsd: number) => volume24hUsd === null || volume24hUsd === undefined || volume24hUsd >= floorUsd

// ------------------------------------------------------------------ marks, stop, pause, collect, kill

export interface Marks {
  depositUsd: number
  /** The range and the coins beside it, at the pool price now (no fees). */
  principalUsd: number
  /** Fees taken out so far (dollars when taken) and fees owed now. */
  feesCollectedUsd: number
  feesOwedUsd: number
  gasUsd: number
  /** The coins it started with (as placed), held, at today's prices. */
  holdUsd: number
}

/** Dollars apart, the way the owners asked: fees, gas, IL (holding minus the principal: the price
 *  moves, the losses to arbitrage), net against holding and net against the deposit. */
export function breakdown(m: Marks) {
  const fees = m.feesCollectedUsd + m.feesOwedUsd
  const il = m.holdUsd - m.principalUsd
  return { feesUsd: fees, gasUsd: m.gasUsd, ilUsd: il, netVsHoldUsd: fees - m.gasUsd - il, netUsd: m.principalUsd + fees - m.gasUsd - m.depositUsd }
}

/** The brakes, checked first in every round whatever the position's state (in its range, or paused with
 *  all its coins beside it): an owner's close, the stop, the kill switch. A stop or kill also withdraws
 *  the owners' approval. */
export function brakeOf(x: { closeAsked?: string; marks: Marks; kill: string | null }): { why: string; rules: boolean } | null {
  if (x.closeAsked) return { why: x.closeAsked, rules: false }
  const stop = stopReason(x.marks)
  if (stop) return { why: stop, rules: true }
  if (x.kill) return { why: x.kill, rules: true }
  return null
}

/** What a round may do with a position besides the brakes (stop, kill, close, pause, collect, which run
 *  in every mode). A live position is acted on only while the agent is live: otherwise it is only marked,
 *  since nothing could be sent. Money goes back into a pool (re-centre, re-entry) only in OWNLP_MODE=live
 *  with the agent not stopped (PAUSED, stopAll); paper positions follow paper mode. */
export function allowed(x: { paper: boolean; mode: OwnLpMode; agentLive: boolean; agentPaused: boolean }): { act: boolean; addMoney: boolean } {
  if (x.paper) return { act: x.mode !== 'off', addMoney: x.mode !== 'off' }
  if (!x.agentLive) return { act: false, addMoney: false }
  return { act: true, addMoney: x.mode === 'live' && !x.agentPaused }
}

/** Stop: worth 15% less than the dollars put in (fees counted), or 5% of the deposit behind holding. */
export function stopReason(m: Marks): string | null {
  const b = breakdown(m)
  const worth = m.depositUsd + b.netUsd
  if (worth < m.depositUsd * (1 - BOOK.stop.vsDepositPct / 100)) return `Stop: worth $${worth.toFixed(2)} against $${m.depositUsd.toFixed(2)} put in (fees included), past the ${BOOK.stop.vsDepositPct}% limit.`
  if (b.netVsHoldUsd < -(BOOK.stop.vsHoldPct / 100) * m.depositUsd) return `Stop: $${(-b.netVsHoldUsd).toFixed(2)} behind holding the starting coins (fees $${b.feesUsd.toFixed(2)}, IL $${b.ilUsd.toFixed(2)}, gas $${b.gasUsd.toFixed(2)}), past ${BOOK.stop.vsHoldPct}% of $${m.depositUsd.toFixed(2)}.`
  return null
}

export const pauseDue = (e: Entry, p: { outSince?: number }, t: number) => p.outSince !== undefined && t - p.outSince >= e.pauseOutH * H

/** A paused position goes back in only after reenterAfterH, with the volume floor and G2 passing. */
export function reenterOk(e: Entry, p: { pausedAt?: number }, t: number, volume: boolean, guard: { ok: boolean }) {
  if (p.pausedAt === undefined) return { ok: false, why: 'not paused' }
  if (t - p.pausedAt < e.reenterAfterH * H) return { ok: false, why: `paused ${((t - p.pausedAt) / H).toFixed(1)} h of the ${e.reenterAfterH} h wait` }
  if (!volume) return { ok: false, why: 'the 24-hour volume is under the floor' }
  if (!guard.ok) return { ok: false, why: 'the fees expected, less LVR, do not pay twice the cost of going back in' }
  return { ok: true, why: 'the wait is over and both the volume floor and the re-centre guard pass' }
}

export const collectDue = (p: { owedUsd: number; lastCollect: number }, t: number) => p.owedUsd >= BOOK.collect.minUsd || (p.owedUsd > 0.01 && t - p.lastCollect >= BOOK.collect.everyDays * DAY)

/** Kill switch, once a position has run 7 days: its realized net over the last 7 days is under 0,
 *  or under 30% of what the backtest made in 7 days. */
export function killReason(e: Entry, p: { openedAt: number; net7dUsd: number }, t: number): string | null {
  if (t - p.openedAt < BOOK.kill.days * DAY) return null
  if (p.net7dUsd < 0) return `Kill switch: lost $${(-p.net7dUsd).toFixed(2)} net over the last 7 days.`
  const bt = (e.backtestNetUsdPerDay ?? 0) * 7
  if (bt > 0 && p.net7dUsd < BOOK.kill.minShareOfBacktest * bt) return `Kill switch: made $${p.net7dUsd.toFixed(2)} net over 7 days, under ${BOOK.kill.minShareOfBacktest * 100}% of the backtest's $${bt.toFixed(2)}.`
  return null
}

/** Net (fees - gas - IL) over the last 7 days from daily snapshots of the running totals. */
export function net7d(snaps: { t: number; netVsHoldUsd: number }[], nowNet: number, t: number) {
  const old = [...snaps].reverse().find((s) => t - s.t >= 7 * DAY) ?? snaps[0]
  return old ? nowNet - old.netVsHoldUsd : nowNet
}

// ------------------------------------------------------------------ the burn

/** For propProfit.ts (source 'ownLp'): fees collected and changed into the native coin, after gas,
 *  and how far the book is ahead of holding, its own swaps' fees and impact counted (entry, re-entry,
 *  exit: holding would not have paid them). profitDue() pays the smaller, so fees never burn while IL
 *  or swap costs eat them. */
export function profitBook(positions: (Marks & { feesToNativeUsd: number; swapCostUsd?: number })[], startedAt: number) {
  const realized = positions.reduce((s, p) => s + p.feesToNativeUsd - p.gasUsd, 0)
  const vsHold = positions.reduce((s, p) => s + breakdown(p).netVsHoldUsd - (p.swapCostUsd ?? 0), 0)
  return { startedAt, realizedUsd: realized, vsHoldUsd: vsHold }
}

// ------------------------------------------------------------------ entry gap, join or create

/** What an entry swap costs against the position's own pool, in basis points: how much less coin it
 *  gives than the amount in is worth at the pool's mid price (the route's fee, its impact and any gap
 *  between the two pools' prices). Raw amounts; ownOutPerIn is the pool's mid, raw out per raw in. */
export const entryCostBps = (amountIn: number, out: number, ownOutPerIn: number) =>
  amountIn > 0 && ownOutPerIn > 0 ? Math.max(0, (1 - out / (amountIn * ownOutPerIn)) * 1e4) : Infinity

/** The gap allowance of an entry, in basis points: its own maxEntryGapBps, never past the owners' 0.3%;
 *  or the wider allowance an owner approved for it (ownerEntryGapBps), never past 0.5%. */
export const entryGapBps = (e: Entry) =>
  e.ownerEntryGapBps ? Math.min(BOOK.ownerEntryGapMaxBps, Math.max(0, Number(e.ownerEntryGapBps) || 0)) : Math.min(BOOK.maxEntryGapBps, Math.max(0, Number(e.maxEntryGapBps) || 0))

/** An owner's wider allowance for one entry: a whole number of basis points from 1 to 0.5%, or none. */
export function ownerGapBps(v: unknown): number | undefined {
  if (v === undefined || v === null || v === '') return undefined
  const g = Number(v)
  if (!Number.isInteger(g) || g < 1 || g > BOOK.ownerEntryGapMaxBps) throw new Error(`entry.ownerEntryGapBps: a whole number of basis points from 1 to ${BOOK.ownerEntryGapMaxBps}`)
  return g
}

/** The gap allowance an owner's new entry asks for, in basis points: none given (missing, empty or not a
 *  number) is the owners' 0.3%; an explicit amount is kept, 0 included, within 0 and 0.3%. */
export function askedEntryGapBps(v: unknown): number {
  const g = v === undefined || v === null || (typeof v === 'string' && v.trim() === '') ? NaN : Number(v)
  return Number.isFinite(g) ? Math.min(BOOK.maxEntryGapBps, Math.max(0, g)) : BOOK.maxEntryGapBps
}

/** The most an entry swap may cost: what swapping inside the pool itself costs (its fee) plus the gap
 *  allowance (at most 0.3%, the owners' rule). Past that there is no entry: it waits for the pools to line up. */
export const maxEntryCostBps = (e: Entry) => e.pool.fee / 100 + entryGapBps(e)

/** The owners' entry rule on a quote: the opening swap's cost (fee and price impact against the pool's
 *  mid price, entryCostBps) at most the pool's fee plus 0.3%. */
export function entryCostOk(e: Entry, costBps: number): { ok: boolean; capBps: number; why?: string } {
  const capBps = maxEntryCostBps(e)
  if (costBps <= capBps) return { ok: true, capBps }
  return { ok: false, capBps, why: `the entry swap would cost ${Number.isFinite(costBps) ? `${(costBps / 100).toFixed(2)}%` : 'everything'} against the pool's price, more than its fee plus ${(entryGapBps(e) / 100).toFixed(2)}% (${(capBps / 100).toFixed(2)}%)` }
}

/** The least an entry swap may pay out, raw: what keeps its cost within capBps of the pool's mid price
 *  (ownOutPerIn, raw out per raw in) when it lands. Set as the swap's minimum output, so a swap that would
 *  land past the owners' cap reverts instead of entering. Never above the quote it was chosen on. */
export function entryFloorOut(amountIn: bigint, ownOutPerIn: number, capBps: number, quoted: bigint): bigint {
  if (!(ownOutPerIn > 0) || !(capBps >= 0) || amountIn <= 0n) return 0n
  const f = Number(amountIn) * ownOutPerIn * (1 - capBps / 1e4)
  if (!(f > 0) || !Number.isFinite(f)) return 0n
  // rounded up, so what lands never costs more than the cap; a quote already inside it is the most asked
  const floor = BigInt(Math.ceil(f))
  return floor < quoted ? floor : quoted
}

/** The owners' creation rule: a pool the engine creates starts within 3% (createMaxDevBps) of the
 *  reference price, else no pool. Prices in the same units (token1 per token0, whole units). */
export function createPriceOk(startPrice: number, refPrice: number): { ok: boolean; devBps: number; why?: string } {
  if (!(startPrice > 0) || !(refPrice > 0) || !Number.isFinite(startPrice) || !Number.isFinite(refPrice)) return { ok: false, devBps: Infinity, why: 'no starting or reference price' }
  const devBps = Math.abs(startPrice / refPrice - 1) * 1e4
  // 1e-6 bp of slack for floating point: 103 against 100 is 3%, not 3.0000000000000027%
  if (devBps <= BOOK.createMaxDevBps + 1e-6) return { ok: true, devBps }
  return { ok: false, devBps, why: `the pool would start ${(devBps / 100).toFixed(2)}% away from the reference price, more than ${(BOOK.createMaxDevBps / 100).toFixed(0)}%` }
}

/** The most an exit sale may cost against the pool's own price: the entry's cap plus 5%. A real fall
 *  moves every venue together and passes; a venue paying far less than the pool's price is off the
 *  market (a drained or pushed pool), and selling into it would give the coins away: they wait. */
export const maxExitCostBps = (e: Entry) => maxEntryCostBps(e) + BOOK.exitSlackBps

/** Range ticks around the current tick, snapped to the spacing: ±halfTicks. */
export function centredTicks(tick: number, spacing: number, halfTicks: number): [number, number] {
  const c = Math.round(tick / spacing) * spacing
  const h = Math.max(spacing, Math.round(halfTicks / spacing) * spacing)
  return [c - h, c + h]
}

/** One-sided range next to the price holding only currency0 (wholly above the tick) or only
 *  currency1 (at or below it), `span` ticks wide: a re-centre with no swap. */
export function oneSidedTicks(tick: number, spacing: number, span: number, hold0: boolean): [number, number] {
  const s = Math.max(spacing, Math.ceil(span / spacing) * spacing)
  if (hold0) {
    const lo = Math.floor(tick / spacing) * spacing + spacing
    return [lo, lo + s]
  }
  const hi = Math.floor(tick / spacing) * spacing
  return [hi - s, hi]
}

export interface Tier { venue: Venue; fee: number; exists: boolean; id?: string; realVolume24hUsd: number; replayNetUsdPerDay?: number; replayNet10xUsdPerDay?: number; confidence?: 'high' | 'medium' | 'low' }

/** Join the existing pool with the most real volume whose replay pays even at 10x lower volume. A new
 *  pool only with a reason and the owners' explicit create approval: a new pool starts with no flow. */
export function joinOrCreate(tiers: Tier[], want?: { venue: Venue; fee: number; reason: string }, routingSeen = false) {
  const ok = tiers.filter((t) => t.exists && (t.replayNetUsdPerDay ?? -1) > 0 && (t.replayNet10xUsdPerDay ?? -1) > -0.05 && t.confidence !== 'low').sort((a, b) => b.realVolume24hUsd - a.realVolume24hUsd)
  if (ok.length) return { decision: 'join' as const, tier: ok[0], why: `the ${ok[0].venue} ${ok[0].fee / 1e4}% pool has the most real volume ($${Math.round(ok[0].realVolume24hUsd).toLocaleString('en-US')} a day) and its replay pays at 10x lower volume too` }
  if (!want) return { decision: 'reject' as const, why: 'no existing pool pays at 10x lower volume, and no new tier is proposed' }
  if (tiers.some((t) => t.exists && t.venue === want.venue && t.fee === want.fee)) return { decision: 'reject' as const, why: 'the proposed tier already exists and does not pay' }
  if (!routingSeen) return { decision: 'reject' as const, why: `a new ${want.venue} ${want.fee / 1e4}% pool (${want.reason}) gets no flow until routers index it; not seen on this chain yet` }
  return { decision: 'create' as const, want, why: want.reason }
}

/** Real volume: drop round trips by one sender within the hour (a sender that buys and sells back
 *  is not organic flow) and report the largest single sender's share. Public routers count as many
 *  traders and are never treated as one sender. Amounts are dollars per sender and hour. */
export function realVolume(hours: { by: Record<string, [number, number]> }[], routers: Set<string>) {
  let total = 0
  let roundTrips = 0
  const bySender = new Map<string, number>()
  for (const h of hours) {
    for (const [sender, [buy, sell]] of Object.entries(h.by)) {
      total += buy + sell
      if (routers.has(sender.toLowerCase())) continue
      roundTrips += 2 * Math.min(buy, sell)
      bySender.set(sender, (bySender.get(sender) ?? 0) + buy + sell)
    }
  }
  const top = Math.max(0, ...bySender.values())
  return { volumeUsd: total, realVolumeUsd: Math.max(0, total - roundTrips), topSenderShare: total > 0 ? top / total : 0 }
}

/** The fee a liquidity provider keeps from a swap, in pips (millionths of the amount in), once the
 *  protocol takes its cut. v4: the Swap event's fee includes the protocol fee, a 12-bit value per
 *  direction in slot0's protocolFee (low bits zeroForOne), so LPs keep fee - protocolFee. v3: slot0's
 *  feeProtocol is a 4-bit divisor per direction (low bits token0 in), so LPs keep fee - fee / divisor. */
export function lpFeePips(venue: Venue, fee: number, protocolFee: number, zeroForOne: boolean) {
  if (venue === 'v4') {
    const pf = zeroForOne ? protocolFee & 0xfff : (protocolFee >> 12) & 0xfff
    return Math.max(0, fee - pf)
  }
  const fp = zeroForOne ? protocolFee % 16 : protocolFee >> 4
  return fp > 0 ? fee - fee / fp : fee
}

/** A v4 pool's total swap fee (what its Swap event reports) from its LP fee and one direction's
 *  protocol fee, as the PoolManager computes it. */
export const v4SwapFee = (lpFee: number, protocolFeeDir: number) => (protocolFeeDir ? protocolFeeDir + lpFee - Math.floor((protocolFeeDir * lpFee) / 1e6) : lpFee)
