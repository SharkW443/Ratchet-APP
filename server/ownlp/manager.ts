// Phase 1 of the prop AMM: agent-managed own liquidity. The agent holds its own ranges in plain
// Uniswap pools (v4 with no hook, or v3) and manages them: marks each one every minute, applies the
// owners' rules (server/ownlp/rules.ts), collects the fees and hands them to the buyback as ETH
// (propProfit.ts, source 'ownLp'), pauses, re-centres one-sided without swapping, stops and re-enters.
// It generalises propamm/ratchetLp.ts (one position) to N positions, one per entry.
//
// OWNLP_MODE (a chain suffix wins, as for the prop AMM): off | paper | live, default paper.
//   paper: every entry on this chain is held on paper: a virtual range marked against the pool's real
//          price and fee growth (net of the protocol fee), with the same rules. Nothing new is sent.
//   live:  entries the owners approved (ownLpApprove, the exact pool, capital and range) can be opened
//          with ownLpOpen (or created with ownLpCreatePool); nothing opens by itself. The rest stay on
//          paper. Live also needs the agent live (AGENT_MODE=live and the treasury key).
//   Live positions still open while the mode is paper or off keep their brakes (stop, kill switch,
//   pause, collect, close), but nothing goes back into a pool (no re-centre, no re-entry) until the mode
//   is live again. While the agent is not live they are only marked (nothing can be sent) and an alert
//   says so.
// Every transaction is simulated right before it is signed (trader.ts Exec) under the agent's lock, and
// what each send is about to do is saved first (OwnPos.inFlight): after a restart, or a send that got no
// receipt, the next round reads from the chain what it did before the position is touched again.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { encodeFunctionData, parseAbi, type Address } from 'viem'
import { agent, stableKept, stopAlert } from '../agent/agent.ts'
import type { HeldLive } from '../alerts.ts'
import { ADDR, DEAD, ETH, NET, erc20Abi, positionManagerAbi, pub, treasury } from '../agent/chain.ts'
import { CONFIG } from '../agent/config.ts'
import { amountsFor, units } from '../agent/math.ts'
import { Exec, errText, isLive, settleUnsettled, type StepResult } from '../agent/trader.ts'
import { poolId, simulate, type Tx } from '../agent/v4.ts'
import { DEFAULT_ENTRIES, keepsOtherCoin, RATCHET_TOKEN } from './entries.ts'
import { bestLeg, legTxs, minOut, stableToNativeLeg, venuesOf, type Leg } from './route.ts'
import {
  allowed, approvalKey, askedEntryGapBps, ownerGapBps, BOOK, brakeOf, breakdown, centredTicks, collectDue, g2, gate, killReason, net7d, oneSidedTicks, pauseDue, profitBook as bookOf,
  createPriceOk, recentreCostOk, recentreDue, reenterOk, sizeFor, stopReason, volumeFloorUsd, volumeOk, widthOf,
  v4SwapFee, type Approval, type Entry, type Marks, type OwnLpAction, type OwnLpMode, type PoolSpec,
} from './rules.ts'
import {
  closeMins, closeTxOf, collectTxOf, createAndMintTxs, decimalsOf, feeGrowthGlobal, hopPrice, isNative, lpFeePips, mintedId, mintTxs, nfpmAbi, owedFees,
  planMint, poolOf, positionLiquidity, rawPrice, readPool, sqrtPriceX96Of, V3, v3PoolAddress, v4IdMatches, type MintPlan, type Pool,
} from './venues.ts'

const wethAbi = parseAbi(['function withdraw(uint256)', 'function deposit() payable'])
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const usd = (x: number) => `${x < 0 ? '-' : ''}$${Math.abs(x).toFixed(2)}`
const pos0 = (x: bigint) => (x > 0n ? x : 0n)
const min = (a: bigint, b: bigint) => (a < b ? a : b)
const max = (a: bigint, b: bigint) => (a > b ? a : b)
const median = (xs: number[]) => {
  const v = [...xs].sort((a, b) => a - b)
  const m = v.length >> 1
  return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2
}
const H = 3_600_000
const DAY = 86_400_000
const LOOP_MS = 60_000
const Q128 = 1n << 128n
const MAX_U256 = (1n << 256n) - 1n
/** Gas units measured on a Robinhood Chain fork (Phase 1 plan), for paper positions. */
const GAS = { v4: { mint: 275_000, collect: 146_000, close: 123_000, swap: 121_000 }, v3: { mint: 572_000, collect: 174_000, close: 259_000, swap: 177_000 } }

function modeOf(env: Record<string, string | undefined>): OwnLpMode {
  const v = (env[`OWNLP_MODE_${CONFIG.chain.toUpperCase()}`] ?? env.OWNLP_MODE ?? 'paper').trim().toLowerCase()
  return v === 'off' || v === 'live' ? v : 'paper'
}

/** A live send about to go out, saved before it is sent. A restart, or a send that got no receipt, leaves it
 *  here, and the next round reads from the chain what it did and books it before anything else is done to
 *  the position. */
export interface InFlight {
  at: number
  kind: 'swap' | 'spend' | 'mint' | 'collect' | 'takeOut'
  label: string
  /** The position's two coins in the treasury right before the send (raw currency0, currency1). */
  before: [string, string]
  /** swap and spend: the coin paid in and how much; a swap's coin out, its quote and its minimum. */
  tokenIn?: string
  amountIn?: string
  tokenOut?: string
  out?: string
  minOut?: string
  /** A change of fees into the native coin for the buyback (not one of the position's own swaps). */
  fees?: boolean
  /** mint: where its NFT will be found (v4: PositionManager's next id), its liquidity and range. */
  nextId?: string
  liquidity?: string
  tickLower?: number
  tickUpper?: number
  /** collect: the fees owed right before (raw). */
  owed?: [string, string]
  /** Sent, but no receipt came: nothing else is sent until it settles. */
  unsettled?: boolean
}

export interface OwnPos {
  id: string
  entryId: string
  paper: boolean
  venue: 'v3' | 'v4'
  /** The pool as it was when the position opened: every later action uses this, whatever the entry says now. */
  pool?: PoolSpec
  /** Being opened (ownLpOpen, ownLpCreatePool): its first range is not in place yet. */
  opening?: boolean
  inFlight?: InFlight
  status: 'active' | 'paused' | 'closed'
  openedAt: number
  closedAt?: number
  closeReason?: string
  /** Set by ownLpClose / ownLpPause: the next round does it. */
  closeAsked?: string
  pauseAsked?: string
  /** Paused by an owner: it never goes back in by itself (ownLpResume does). */
  manualPause?: boolean
  pausedAt?: number
  pauseReason?: string
  tokenId?: string
  tickLower: number
  tickUpper: number
  liquidity: string
  /** Coins the position holds beside the range (raw currency0, currency1); all of it while paused. */
  spare0: string
  spare1: string
  /** Paper: fees owed (raw) and the pool's fee growth at the last mark. */
  owed0: string
  owed1: string
  g0: string
  g1: string
  lastInRange?: boolean
  depositUsd: number
  /** The coins it held once in place (whole units), to judge it against simply holding them. */
  hold0: number
  hold1: number
  feesCollectedUsd: number
  /** Fees changed into the native coin (dollars when changed): what propProfit may give the burn. */
  feesToNativeUsd: number
  gasUsd: number
  /** Pool fees and impact paid on its own entry, re-entry and exit swaps, in dollars. */
  swapCostUsd: number
  lastCollect: number
  outSince?: number
  rebalances: number
  /** The out-of-range spell (its outSince) for which a re-centre was held back and said so. */
  recentreHeld?: number
  /** When a close found every venue off the market and began waiting for a fair sale (alerted once). */
  exitWait?: number
  recentres: { t: number; costUsd: number }[]
  snaps: { t: number; netVsHoldUsd: number }[]
  /** Fees earned while in range, for the G2 guard: dollars and in-range hours since the range was set. */
  rangeFeesUsd: number
  rangeInH: number
  last?: { at: number; tick: number; u0: number; u1: number; principalUsd: number; owedUsd: number; holdUsd: number; inRange: boolean; poolLiquidity: string; priceUsd: number | null }
  exit?: { usd: number; amount0: number; amount1: number }
  txs: string[]
  log: { t: number; text: string; tx?: string }[]
}

interface Book {
  version: 1
  startedAt: number
  /** When the first live position opened: the burn's book and the 14-day cap count from here. */
  liveStartedAt?: number
  seq: number
  positions: OwnPos[]
  approvals: Record<string, Approval>
  /** Entries the owners added with ownLpApprove (a pair, a pool or a pool to create). */
  added: Entry[]
  alerts: { t: number; text: string }[]
}

/** What the hub sends every 5 minutes: each entry pool's 24-hour row and 7-day replay, and the
 *  whole treasury's value (both chains) for the caps. */
export interface OwnLpContext {
  at: number
  treasuryUsd?: number
  deployedUsd?: { total: number; stock: number; elysium: number }
  /** When the hub took deployedUsd from the agents' views (each up to a minute old). */
  deployedAt?: number
  pools: Record<string, { volume24hUsd: number | null; realVolume24hUsd?: number | null; topSenderShare24h?: number | null; dailyVolPct?: number | null; replay?: { volumeUsdPerDay: number; feesUsdPerDay: number; ilUsdPerDay: number; gasUsdPerDay: number; netUsdPerDay: number; net10xLowerUsdPerDay: number } | null }>
}

export class OwnLp {
  readonly mode: OwnLpMode
  status: 'off' | 'starting' | 'watching' | 'working' = 'off'
  reason = ''
  error: string | null = null
  private book: Book
  private file = join(CONFIG.dataDir, 'ownlp.json')
  private timers: ReturnType<typeof setTimeout>[] = []
  private running = false
  private stopped = false
  /** True while this module holds the agent's lock (a live step under way). */
  private acting = false
  /** Positions this process is opening right now (the rest marked opening were cut short by a restart). */
  private openingNow = new Set<string>()
  /** The live positions the last round could not manage (the agent not live), so the alert is raised once. */
  private unmanaged = 0
  private ctx: OwnLpContext = { at: 0, pools: {} }
  private localTreasury: () => number = () => 0
  private othersReserved: (token: string) => bigint = () => 0n
  private gasPrice = { at: 0, wei: 0n }
  /** Why an entry has no paper position yet (the caps, the gap rule), for the status. */
  private waiting = new Map<string, string>()

  constructor(env: Record<string, string | undefined> = process.env) {
    this.mode = modeOf(env)
    this.book = this.load()
  }

  /** The treasury's value on this chain, used until the hub sends the whole treasury's. */
  setTreasury(read: () => number) {
    this.localTreasury = read
  }

  /** Coins other books keep in the same wallet (the pool arbitrage's dollars): never used here. */
  setOthersReserved(read: (token: string) => bigint) {
    this.othersReserved = read
  }

  setContext(c: OwnLpContext) {
    this.ctx = { ...c, at: Date.now(), deployedAt: c.deployedAt ?? Date.now() }
  }

  /** Entries on this chain: the plan's defaults, then the owners' own (an id they re-use replaces the default). */
  entries(): Entry[] {
    const all = new Map<string, Entry>()
    for (const e of [...DEFAULT_ENTRIES, ...this.book.added]) if (e.chain === CONFIG.chain) all.set(e.id, e)
    return [...all.values()]
  }

  entry(id: string) {
    return this.entries().find((e) => e.id === id)
  }

  /** A position's entry with the pool it opened in (an entry re-approved since cannot move it). */
  private entryOf(p: OwnPos): Entry | undefined {
    const e = this.entry(p.entryId)
    return e && p.pool ? { ...e, pool: p.pool } : e
  }

  /** Pool ids the hub should send replays for. */
  poolIds() {
    return this.entries().filter((e) => !e.create).map((e) => e.pool.id.toLowerCase())
  }

  start(firstAfterMs = 45_000) {
    const live = this.liveHeld().length
    if (this.mode === 'off' && !live) {
      this.reason = 'off (OWNLP_MODE=off)'
      return
    }
    if (this.mode !== 'live' && live) this.alert(`OWNLP_MODE=${this.mode} with ${live} live position${live > 1 ? 's' : ''} open: ${live > 1 ? 'they keep' : 'it keeps'} the brakes (stop, kill switch, pause, collect, close), but nothing goes back into a pool until OWNLP_MODE=live.`)
    this.status = 'starting'
    this.timers.push(setTimeout(() => void this.loop(), firstAfterMs))
    this.timers.push(setInterval(() => void this.loop(), LOOP_MS))
  }

  /** Stops the rounds. A live step under way (it holds the agent's lock) gets up to 29 s to finish and
   *  save; nothing new is sent once stopping, and what was in flight is saved for the next start. */
  async stop() {
    this.stopped = true
    for (const t of this.timers) clearTimeout(t)
    this.timers = []
    for (let i = 0; (this.running || this.acting) && i < 116; i++) await sleep(250)
    this.save()
  }

  private open() {
    return this.book.positions.filter((p) => p.status !== 'closed')
  }

  private liveHeld() {
    return this.open().filter((p) => !p.paper)
  }

  private liveOn() {
    return this.mode === 'live' && isLive()
  }

  // ------------------------------------------------------------------ the loop

  /** One round: settle what was in flight, mark every position, apply the rules; in paper, keep a paper
   *  position per entry. Off: only live positions still open are looked after (their brakes). */
  async loop() {
    if (this.running || this.stopped) return
    if (this.mode === 'off' && !this.liveHeld().length) return
    this.running = true
    try {
      if (this.status === 'starting') this.status = 'watching'
      const live = isLive()
      const unmanaged = live ? 0 : this.liveHeld().length
      if (unmanaged && unmanaged !== this.unmanaged) this.alert(`${unmanaged} live position${unmanaged > 1 ? 's are' : ' is'} held but the agent is not live: ${unmanaged > 1 ? 'they are' : 'it is'} only marked, with no stop, pause or close, until the agent is live again (AGENT_MODE=live and the treasury key). Close ${unmanaged > 1 ? 'them' : 'it'} from a live server if needed.`)
      this.unmanaged = unmanaged
      for (const p of this.open()) {
        if (p.paper && this.mode === 'off') continue
        const e = this.entryOf(p)
        if (!e) {
          this.alert(`${p.id}: its entry "${p.entryId}" is gone from this server's list; the position is not managed.`)
          continue
        }
        try {
          if (!p.paper) {
            // a send the books did not see finish, or an open a restart cut short: settle it first
            if (!live) {
              if (p.inFlight || p.opening) continue
            } else if (p.inFlight || (p.opening && !this.openingNow.has(p.id))) {
              await this.locked(() => this.settle(p, e))
              if (p.inFlight || p.opening || p.status === 'closed') continue
            } else if (p.opening) continue
          }
          if (await this.mark(p, e)) await this.decide(p, e)
        } catch (err) {
          this.note(p, `This round failed: ${errText(err)}`)
        }
      }
      // paper: every entry of an existing pool keeps a paper position (live ones open only by an owner)
      if (this.mode !== 'off') {
        for (const e of this.entries()) {
          if (e.create || this.open().some((p) => p.entryId === e.id)) continue
          if (this.book.positions.some((p) => p.entryId === e.id && p.paper && p.status === 'closed' && Date.now() - (p.closedAt ?? 0) < e.reenterAfterH * H)) continue
          await this.openPaper(e).catch((err) => console.error(`[ownlp] paper ${e.pair}: ${errText(err)}`))
        }
      }
      this.reason = this.summary()
      this.error = null
    } catch (e) {
      this.error = errText(e)
      console.error('[ownlp]', this.error)
    } finally {
      this.running = false
      this.save()
    }
  }

  private summary() {
    const live = this.liveHeld().length
    const paper = this.open().filter((p) => p.paper).length
    if (live && !isLive()) return `${live} live held but the agent is not live: only marked, nothing sent; ${paper} on paper (${this.mode})`
    if (this.mode === 'live' && !isLive()) return `OWNLP_MODE=live but the agent is not live: ${paper} on paper, nothing sent`
    if (live && this.mode !== 'live') return `${live} live (brakes only: OWNLP_MODE=${this.mode}), ${paper} on paper`
    return `${live} live, ${paper} on paper (${this.mode})`
  }

  /** Brakes first in every state (an owner's close, the stop, the kill switch), then pause, re-centre,
   *  collect, re-enter: one action a round. A live position is acted on only while the agent is live;
   *  money goes back into a pool only in OWNLP_MODE=live with the agent not stopped. */
  private async decide(p: OwnPos, e: Entry) {
    const t = Date.now()
    const live = !p.paper
    // the agent stopped (PAUSED, stopAll) or its NFTs and books disagreeing: no new money into a pool
    const may = allowed({ paper: p.paper, mode: this.mode, agentLive: isLive(), agentPaused: !!(agent.s.paused || agent.s.reconcile) })
    if (!may.act) return
    const run = <T>(f: () => Promise<T>) => (live ? this.locked(f) : f())
    const m = this.marks(p)
    const kill = killReason(e, { openedAt: p.openedAt, net7dUsd: net7d(p.snaps, breakdown(m).netVsHoldUsd, t) }, t)
    const brake = brakeOf({ closeAsked: p.closeAsked, marks: m, kill })
    if (brake) {
      if (brake.rules && brake.why === kill) this.alert(`${e.pair}: ${kill}`)
      return run(() => this.close(p, e, brake.why, brake.rules))
    }
    if (p.status === 'active') {
      if (p.pauseAsked) return run(() => this.pause(p, e, p.pauseAsked!, true))
      const ctx = this.ctx.pools[e.pool.id.toLowerCase()]
      const floor = volumeFloorUsd(e, ctx?.replay)
      if (!volumeOk(ctx?.realVolume24hUsd ?? ctx?.volume24hUsd, floor)) return run(() => this.pause(p, e, `the pool's 24-hour volume (${usd(ctx?.realVolume24hUsd ?? ctx?.volume24hUsd ?? 0)}) fell under half its break-even (${usd(floor)})`))
      if (pauseDue(e, p, t)) return run(() => this.pause(p, e, `out of range for ${e.pauseOutH} h`))
      // a paused agent (PAUSED, stopAll) or OWNLP_MODE paper/off puts no money back in; collect, pause and close still run
      if (recentreDue(e, p, t) && may.addMoney) {
        const guard = g2(this.g2In(p, e, 0))
        const fees7 = this.fees7d(p)
        const costOk = recentreCostOk(p.recentres, fees7, guard.costUsd, t)
        if (guard.ok && costOk) return run(() => this.recentre(p, e, guard.costUsd))
        // held back: say why once per out-of-range spell (it pauses at pauseOutH if the price stays away)
        if (p.recentreHeld !== p.outSince) {
          p.recentreHeld = p.outSince
          this.note(p, !guard.ok
            ? `Out of range ${e.recentre.afterOutH} h, but a re-centre would not pay for itself: ${usd(guard.feesUsd)} of fees expected over ${guard.days.toFixed(1)} days less ${usd(guard.lvrUsd)} of LVR is under ${e.recentre.k} times its ${usd(guard.costUsd)} cost. It stays put and pauses after ${e.pauseOutH} h out of range.`
            : `Out of range ${e.recentre.afterOutH} h, but re-centring would take the last 7 days' re-centre costs past 25% of their ${usd(fees7)} of fees. It stays put and pauses after ${e.pauseOutH} h out of range.`)
        }
      }
      if (collectDue({ owedUsd: p.last?.owedUsd ?? 0, lastCollect: p.lastCollect }, t)) return run(() => this.collect(p, e))
      return
    }
    // paused: its coins wait beside the range
    if (p.pauseAsked) {
      // an owner's pause of a position the rules paused: it now waits for an owner's resume
      p.pauseAsked = undefined
      p.manualPause = true
      this.note(p, 'An owner paused it: it waits for ownLpResume and never goes back in by itself.')
      return
    }
    if (p.manualPause || !may.addMoney) return
    const ctx = this.ctx.pools[e.pool.id.toLowerCase()]
    const vOk = volumeOk(ctx?.realVolume24hUsd ?? ctx?.volume24hUsd, volumeFloorUsd(e, ctx?.replay))
    const ok = reenterOk(e, p, t, vOk, g2(this.g2In(p, e, 0.5)))
    if (ok.ok) return run(() => this.reenter(p, e, ok.why))
  }

  private marks(p: OwnPos): Marks {
    return { depositUsd: p.depositUsd, principalUsd: p.last?.principalUsd ?? p.depositUsd, feesCollectedUsd: p.feesCollectedUsd, feesOwedUsd: p.last?.owedUsd ?? 0, gasUsd: p.gasUsd, holdUsd: p.last?.holdUsd ?? p.depositUsd }
  }

  /** Fees of about the last 7 days (collected and owed, at the position's average rate past 7 days). */
  private fees7d(p: OwnPos) {
    const days = Math.max(1 / 24, (Date.now() - p.openedAt) / DAY)
    const total = p.feesCollectedUsd + (p.last?.owedUsd ?? 0)
    return days <= 7 ? total : (total / days) * 7
  }

  /** Inputs of the G2 guard: fees a day while in range (measured, else the replay's), the pool's
 *  volatility, and the cost: gas, plus the swap fee and impact on `swapShare` of the position. */
  private g2In(p: OwnPos, e: Entry, swapShare: number) {
    const ctx = this.ctx.pools[e.pool.id.toLowerCase()]
    const value = (p.last?.principalUsd ?? p.depositUsd) + (p.last?.owedUsd ?? 0)
    const measured = p.rangeInH >= 6 ? (p.rangeFeesUsd / p.rangeInH) * 24 : undefined
    const replayFees = ctx?.replay ? ctx.replay.feesUsdPerDay * (value / Math.max(1, p.depositUsd)) : undefined
    const g = GAS[e.pool.venue]
    return {
      positionUsd: value,
      feeUsdPerDayInRange: measured ?? replayFees ?? 0,
      dailyVolPct: ctx?.dailyVolPct ?? 3,
      halfTicks: e.halfTicks,
      gasUsd: this.gasUsdOf(g.close + g.collect + g.mint + (swapShare > 0 ? g.swap : 0)),
      swapShare,
      swapFee: e.routes[0]?.fee ?? e.pool.fee,
      impactBps: 5,
      k: e.recentre.k,
    }
  }

  // ------------------------------------------------------------------ marks

  /** Dollars per whole token0 and token1: the stablecoin is $1, the native coin (and WETH) the agent's
   *  price, the other side from the pool's price. */
  private prices(spec: PoolSpec, sqrtP: bigint): [number, number] {
    const known = (a: string) => (a.toLowerCase() === ADDR.stable.toLowerCase() ? 1 : isNative(a) || a.toLowerCase() === ADDR.weth.toLowerCase() ? agent.s.ethUsd || 0 : undefined)
    const P = rawPrice(sqrtP) * 10 ** (spec.d0 - spec.d1) // whole token1 per whole token0
    const k0 = known(spec.token0)
    const k1 = known(spec.token1)
    if (k0 !== undefined) return [k0, P > 0 ? k0 / P : 0]
    if (k1 !== undefined) return [k1 * P, k1]
    return [0, 0]
  }

  /** Values the position at the pool's price now. False (nothing is decided this round) while a dollar
   *  price it needs is missing: the native coin's before the agent has read it, or a pool with no price. */
  private async mark(p: OwnPos, e: Entry): Promise<boolean> {
    const pool = poolOf(e.pool)
    const st = await readPool(pool)
    if (!st.exists) throw new Error('the pool has no price')
    const [u0, u1] = this.prices(e.pool, st.sqrtP)
    if (!(u0 > 0 && u1 > 0 && Number.isFinite(u0) && Number.isFinite(u1))) {
      this.reason = `waiting for a dollar price of ${e.pair}'s coins (the ${NET.native} price is read by the agent)`
      return false
    }
    const L = BigInt(p.liquidity)
    const [a0, a1] = L > 0n ? amountsFor(st.sqrtP, p.tickLower, p.tickUpper, L) : [0n, 0n]
    const inRange = L > 0n && p.tickLower <= st.tick && st.tick < p.tickUpper
    let owed0 = 0n
    let owed1 = 0n
    if (!p.paper && p.tokenId) {
      ;[owed0, owed1] = await owedFees(pool, BigInt(p.tokenId), p.tickLower, p.tickUpper)
    } else if (p.paper && L > 0n) {
      // paper: our share of the pool's fee growth (net of the protocol fee) while the price was in range
      const [g0, g1] = await feeGrowthGlobal(pool)
      const frac = p.lastInRange && inRange ? 2n : p.lastInRange || inRange ? 1n : 0n
      const Lp = st.liquidity
      const add = (now: bigint, last: bigint) => (Lp > 0n ? (((((now - last) & MAX_U256) * L) / Q128) * Lp * frac) / ((Lp + L) * 2n) : 0n)
      p.owed0 = (BigInt(p.owed0) + add(g0, BigInt(p.g0 || g0.toString()))).toString()
      p.owed1 = (BigInt(p.owed1) + add(g1, BigInt(p.g1 || g1.toString()))).toString()
      p.g0 = g0.toString()
      p.g1 = g1.toString()
      owed0 = BigInt(p.owed0)
      owed1 = BigInt(p.owed1)
    }
    const d0 = e.pool.d0
    const d1 = e.pool.d1
    const principalUsd = units(a0 + BigInt(p.spare0), d0) * u0 + units(a1 + BigInt(p.spare1), d1) * u1
    const owedUsd = units(owed0, d0) * u0 + units(owed1, d1) * u1
    const t = Date.now()
    // fees while in range, for the G2 guard's measured rate
    if (p.last && inRange && p.last.inRange) {
      p.rangeInH += (t - p.last.at) / H
      p.rangeFeesUsd += Math.max(0, owedUsd - p.last.owedUsd)
    }
    if (p.status === 'active') {
      if (inRange) p.outSince = undefined
      else if (p.outSince === undefined) p.outSince = t
    }
    p.lastInRange = inRange
    const other = e.pool.token0.toLowerCase() === ADDR.stable.toLowerCase() || isNative(e.pool.token0) || e.pool.token0.toLowerCase() === ADDR.weth.toLowerCase() ? u1 : u0
    p.last = { at: t, tick: st.tick, u0, u1, principalUsd, owedUsd, holdUsd: p.hold0 * u0 + p.hold1 * u1, inRange, poolLiquidity: st.liquidity.toString(), priceUsd: other || null }
    // a daily snapshot of the net against holding, for the 7-day kill switch
    if (!p.snaps.length || t - p.snaps[p.snaps.length - 1].t >= DAY) {
      p.snaps.push({ t, netVsHoldUsd: breakdown(this.marks(p)).netVsHoldUsd })
      if (p.snaps.length > 10) p.snaps.splice(0, p.snaps.length - 10)
    }
    return true
  }

  // ------------------------------------------------------------------ helpers

  private async locked<T>(f: () => Promise<T>): Promise<T | undefined> {
    for (const end = Date.now() + 120_000; agent.busy && Date.now() < end && !this.stopped; ) await sleep(250)
    if (agent.busy || this.stopped) return undefined
    agent.busy = true
    this.acting = true
    this.status = 'working'
    try {
      return await f()
    } finally {
      agent.busy = false
      this.acting = false
      this.status = 'watching'
      this.save()
    }
  }

  /** The sender for a live position's steps. A live position is never acted on from a simulation: with
   *  the agent not live (AGENT_MODE=paper, a blocked key) this refuses rather than book a pretend step. */
  private exec(p: OwnPos) {
    const ex = new Exec(0n)
    if (!p.paper && !ex.live) throw new Error('the agent is not live: a live position is never acted on from a simulation')
    return ex
  }

  private coins(e: Entry, who: Address): Promise<[bigint, bigint]> {
    return Promise.all([this.bal(e.pool.token0, who), this.bal(e.pool.token1, who)])
  }

  /** Every live send of a position goes through here. Refused for a simulation or while stopping. The
   *  intent and the wallet's coins before it are saved before it goes out; without a receipt it stays
   *  (unsettled) for settle(). The caller books what landed and then calls landed(). */
  private async send(p: OwnPos, e: Entry, ex: Exec, txs: Tx[], it: Omit<InFlight, 'at' | 'before' | 'label'>): Promise<StepResult & { before: [bigint, bigint] }> {
    if (!ex.live) throw new Error('the agent is not live: a live position is never acted on from a simulation')
    if (this.stopped) throw new Error('the server is stopping: nothing new is sent')
    if (p.inFlight) throw new Error(`"${p.inFlight.label}" is still in flight`)
    const before = await this.coins(e, ex.from)
    const nonce = () => pub.getTransactionCount({ address: ex.from, blockTag: 'pending' })
    const n0 = await nonce()
    p.inFlight = { ...it, at: Date.now(), label: txs.at(-1)?.label ?? it.kind, before: [before[0].toString(), before[1].toString()] }
    this.save()
    let r: StepResult
    try {
      r = await ex.step(txs)
    } catch (err) {
      // failed before a hash came back: if nothing went out (the nonce did not move) it is forgotten;
      // otherwise the next round reads from the chain what it did
      if ((await nonce().catch(() => -1)) === n0) p.inFlight = undefined
      this.save()
      throw err
    }
    if (r.unsettled) p.inFlight.unsettled = true
    else if (!r.ok) p.inFlight = undefined
    this.save()
    return { ...r, before }
  }

  private landed(p: OwnPos) {
    p.inFlight = undefined
    this.save()
  }

  private note(p: OwnPos, text: string, tx?: string) {
    p.log.push({ t: Date.now(), text, tx })
    if (p.log.length > 40) p.log.splice(0, p.log.length - 40)
    console.log(`[ownlp] ${p.paper ? '(paper) ' : ''}${this.entryOf(p)?.pair ?? p.entryId}: ${text}`)
  }

  private alert(text: string) {
    this.book.alerts.push({ t: Date.now(), text })
    if (this.book.alerts.length > 20) this.book.alerts.splice(0, this.book.alerts.length - 20)
    console.error(`[ownlp] ALERT ${text}`)
  }

  private gasUsdOf(units_: number) {
    return (Number(this.gasPrice.wei || 20_000_000n) * units_ / 1e18) * (agent.s.ethUsd || 0)
  }

  private async refreshGasPrice() {
    if (Date.now() - this.gasPrice.at > 5 * 60_000) this.gasPrice = { at: Date.now(), wei: await pub.getGasPrice().catch(() => this.gasPrice.wei) }
  }

  private gasWeiUsd(wei: bigint) {
    return (Number(wei) / 1e18) * (agent.s.ethUsd || 0)
  }

  private bookCoin(e: Entry): string {
    if (e.book === 'usd') return ADDR.stable
    return isNative(e.pool.token0) || isNative(e.pool.token1) ? ETH : ADDR.weth
  }

  private bal(token: string, who: Address) {
    return isNative(token) ? pub.getBalance({ address: who }) : (pub.readContract({ address: token as Address, abi: erc20Abi, functionName: 'balanceOf', args: [who] }) as Promise<bigint>)
  }

  /** Dollars of in-range liquidity the pool holds over [tl, tu] (its L over our ticks). */
  private depthUsd(spec: PoolSpec, sqrtP: bigint, L: bigint, tl: number, tu: number) {
    const [a0, a1] = amountsFor(sqrtP, tl, tu, L)
    const [u0, u1] = this.prices(spec, sqrtP)
    return units(a0, spec.d0) * u0 + units(a1, spec.d1) * u1
  }

  /** Dollars in Phase 1 live positions: all, in stock tokens, on Elysium. The hub's figure covers both
   *  chains but was taken up to minutes ago from views up to a minute old: positions opened on this chain
   *  since then (and any being opened) are added to it, and it is never under this chain's own. */
  private deployed() {
    const live = this.liveHeld()
    const val = (p: OwnPos) => (p.last && !p.opening ? p.last.principalUsd + p.last.owedUsd : p.depositUsd)
    const sum = (xs: OwnPos[]) => xs.reduce((s, p) => s + val(p), 0)
    const stock = (xs: OwnPos[]) => xs.filter((p) => this.entry(p.entryId)?.category === 'stock')
    const ely = (x: number) => (CONFIG.chain === 'elysium' ? x : 0)
    const local = { totalUsd: sum(live), stockUsd: sum(stock(live)), elysiumUsd: ely(sum(live)) }
    const c = this.ctx.deployedUsd
    if (!c || Date.now() - this.ctx.at > 30 * 60_000) return local
    const since = (this.ctx.deployedAt ?? this.ctx.at) - 60_000
    const fresh = live.filter((p) => p.openedAt >= since)
    return {
      totalUsd: Math.max(c.total + sum(fresh), local.totalUsd),
      stockUsd: Math.max(c.stock + sum(stock(fresh)), local.stockUsd),
      elysiumUsd: Math.max(c.elysium + ely(sum(fresh)), local.elysiumUsd),
    }
  }

  private treasuryUsd_() {
    return this.ctx.treasuryUsd && Date.now() - this.ctx.at < 30 * 60_000 ? this.ctx.treasuryUsd : this.localTreasury()
  }

  /** Dollars of the book coin the treasury can put in: its balance less the gas reserve, the fees the
   *  agent owes the burn, what live positions keep beside their ranges and what other books keep. */
  private async freeUsd(e: Entry) {
    if (!treasury) return Infinity
    const coin = this.bookCoin(e)
    const raw = await this.bal(coin, treasury.address)
    const reserve = isNative(coin) ? BigInt(Math.round((CONFIG.gasReserveEth + 0.0004) * 1e18)) + BigInt(agent.s.feeEth || '0') : 0n
    const mine = this.reservedRaw(coin) + this.othersReserved(coin)
    return units(pos0(raw - reserve - mine), isNative(coin) || coin === ADDR.weth ? 18 : NET.usd.stableDecimals) * (e.book === 'usd' ? 1 : agent.s.ethUsd || 0)
  }

  /** Every cap for a new position of `e`. A pool still to be created has no one else's liquidity, so the
   *  1%-of-the-pool rule does not apply to it (inRangeDepthUsd Infinity); the treasury's caps do. */
  private caps(e: Entry, freeUsd: number, inRangeDepthUsd: number) {
    const firstLive = this.book.liveStartedAt ?? Date.now()
    return sizeFor(e, { treasuryUsd: this.treasuryUsd_(), freeUsd, deployed: this.deployed(), inRangeDepthUsd, bookAgeDays: (Date.now() - firstLive) / DAY, laterTotalPct: Number(process.env.OWNLP_MAX_TOTAL_PCT) || undefined })
  }

  /** Size for a new position of `e` at the pool's state now. `paper`: the book coin is not limited by the wallet. */
  private async sizeOf(e: Entry, paper: boolean) {
    const pool = poolOf(e.pool)
    const st = await readPool(pool)
    const [tl, tu] = centredTicks(st.tick, e.pool.tickSpacing, e.halfTicks)
    const freeUsd = paper ? Infinity : await this.freeUsd(e)
    return { st, tl, tu, size: this.caps(e, freeUsd, st.exists ? this.depthUsd(e.pool, st.sqrtP, st.liquidity, tl, tu) : 0) }
  }

  /** Raw coins of `token` that live positions keep beside their ranges (not free for anything else). */
  reservedRaw(token: string) {
    let s = 0n
    for (const p of this.liveHeld()) {
      const spec = this.entryOf(p)?.pool
      if (!spec) continue
      if (spec.token0.toLowerCase() === token.toLowerCase()) s += BigInt(p.spare0)
      if (spec.token1.toLowerCase() === token.toLowerCase()) s += BigInt(p.spare1)
    }
    return s
  }

  /** The stablecoin live positions keep beside their ranges: the dollar picks must not use it. */
  reservedStable() {
    return this.reservedRaw(ADDR.stable)
  }

  /** The native coin live positions keep beside their ranges (an ETH-book entry, all of it while paused):
   *  the agent's new entries, the dollar picks and the burn's set-aside must not use it. */
  reservedNative() {
    return this.reservedRaw(ETH)
  }

  /** The coin mix a centred range needs, as the share of the position's value in the non-book coin. */
  private otherShare(e: Entry, sqrtP: bigint, tl: number, tu: number) {
    const [a0, a1] = amountsFor(sqrtP, tl, tu, 10n ** 24n)
    const [u0, u1] = this.prices(e.pool, sqrtP)
    const v0 = units(a0, e.pool.d0) * u0
    const v1 = units(a1, e.pool.d1) * u1
    const bookIs0 = this.isBook0(e)
    return v0 + v1 > 0 ? (bookIs0 ? v1 : v0) / (v0 + v1) : 0.5
  }

  private isBook0(e: Entry) {
    const c = this.bookCoin(e).toLowerCase()
    const t0 = e.pool.token0.toLowerCase()
    return t0 === c || (isNative(c) && isNative(t0))
  }

  private newPos(e: Entry, paper: boolean, usdIn: number, tl: number, tu: number): OwnPos {
    const t = Date.now()
    return {
      id: `o${++this.book.seq}`, entryId: e.id, paper, venue: e.pool.venue, pool: { ...e.pool }, status: 'active', openedAt: t,
      tickLower: tl, tickUpper: tu, liquidity: '0', spare0: '0', spare1: '0', owed0: '0', owed1: '0', g0: '', g1: '',
      depositUsd: usdIn, hold0: 0, hold1: 0, feesCollectedUsd: 0, feesToNativeUsd: 0, gasUsd: 0, swapCostUsd: 0,
      lastCollect: t, rebalances: 0, recentres: [], snaps: [], rangeFeesUsd: 0, rangeInH: 0, txs: [], log: [],
    }
  }

  // ------------------------------------------------------------------ paper

  /** A paper position: the size the caps allow (the wallet does not limit paper), split at the price,
   *  the entry swap costed from a real quote, the range from the entry. */
  private async openPaper(e: Entry) {
    const pool = poolOf(e.pool)
    await this.refreshGasPrice()
    const { st, tl, tu, size } = await this.sizeOf(e, true)
    if (!st.exists) return void this.waiting.set(e.id, 'the pool has no price')
    if (!size.size) return void this.waiting.set(e.id, size.why ?? 'no size')
    const usdIn = size.size
    const share = this.otherShare(e, st.sqrtP, tl, tu)
    const [u0, u1] = this.prices(e.pool, st.sqrtP)
    if (!u0 || !u1) return void this.waiting.set(e.id, 'no dollar price for one of its coins')
    const bookIs0 = this.isBook0(e)
    const bookU = bookIs0 ? u0 : u1
    const bookD = bookIs0 ? e.pool.d0 : e.pool.d1
    // the entry swap through the cheapest route that passes the gap rule
    const spend = BigInt(Math.floor(((usdIn * share) / bookU) * 10 ** bookD))
    const b = spend > 0n ? await bestLeg(e, bookIs0 ? e.pool.token0 : e.pool.token1, spend, { forEntry: true }) : { leg: undefined, why: undefined, quotes: [] }
    if (spend > 0n && !b.leg) return void this.waiting.set(e.id, b.why ?? 'no route for the entry swap')
    this.waiting.delete(e.id)
    const got = b.leg?.out ?? 0n
    const bookLeft = BigInt(Math.floor(((usdIn * (1 - share)) / bookU) * 10 ** bookD))
    const [a0, a1] = bookIs0 ? [bookLeft, got] : [got, bookLeft]
    const m = planMint(st.sqrtP, tl, tu, a0, a1)
    const p = this.newPos(e, true, usdIn, tl, tu)
    p.liquidity = m.liquidity.toString()
    p.spare0 = pos0(a0 - m.amount0).toString()
    p.spare1 = pos0(a1 - m.amount1).toString()
    p.hold0 = units(a0, e.pool.d0)
    p.hold1 = units(a1, e.pool.d1)
    const [g0, g1] = await feeGrowthGlobal(pool)
    p.g0 = g0.toString()
    p.g1 = g1.toString()
    const g = GAS[e.pool.venue]
    p.gasUsd = this.gasUsdOf(g.mint + (spend > 0n ? (b.leg?.venue === 'v3' ? GAS.v3.swap : GAS.v4.swap) : 0))
    const otherU = bookIs0 ? u1 : u0
    const otherD = bookIs0 ? e.pool.d1 : e.pool.d0
    p.swapCostUsd = spend > 0n ? Math.max(0, units(spend, bookD) * bookU - units(got, otherD) * otherU) : 0
    this.book.positions.push(p)
    await this.mark(p, e)
    this.note(p, `Paper position opened with ${usd(usdIn)}: ${usd(units(spend, bookD) * bookU)} swapped through the ${b.leg?.venue ?? '-'} ${(b.leg?.fee ?? 0) / 1e4}% pool (${b.leg?.quotedBy ?? 'no swap'}), a range of ±${e.halfTicks} ticks (±${(widthOf(e.halfTicks) * 100).toFixed(1)}%). Nothing is sent.`)
  }

  // ------------------------------------------------------------------ live: open, create, re-enter

  /** Money goes into a pool (an open, a creation, an owner's resume) only while the agent is not stopped
   *  and its books agree with the chain. Brakes are never refused. */
  private refuseNewMoney() {
    if (agent.s.paused) throw new Error('the agent is paused (PAUSED or stopAll): no new money goes into a pool; the brakes still run')
    if (agent.s.reconcile) throw new Error(`the treasury's position NFTs and the books disagree (${agent.s.reconcile}): nothing new until they agree`)
  }

  /** The position's spare coins as [book coin, other coin], and a setter in the same order. */
  private sides(p: OwnPos, e: Entry) {
    const bookIs0 = this.isBook0(e)
    const get = (): [bigint, bigint] => (bookIs0 ? [BigInt(p.spare0), BigInt(p.spare1)] : [BigInt(p.spare1), BigInt(p.spare0)])
    const set = (book: bigint, other: bigint) => {
      ;[p.spare0, p.spare1] = (bookIs0 ? [book, other] : [other, book]).map((x) => pos0(x).toString())
    }
    return { bookIs0, get, set }
  }

  /** Swap the position's spare coins to the mix [tl, tu] needs at the price (either way, through the
   *  cheapest route that passes the gap rule), then put them in. The spare coins follow every step that
   *  lands, so a mint that fails leaves the position holding exactly what it has. */
  private async placeCentred(p: OwnPos, e: Entry, tl: number, tu: number, ex: Exec) {
    const pool = poolOf(e.pool)
    const me = ex.from
    const st = await readPool(pool)
    const sd = this.sides(p, e)
    const [u0, u1] = this.prices(e.pool, st.sqrtP)
    const bookU = sd.bookIs0 ? u0 : u1
    const otherU = sd.bookIs0 ? u1 : u0
    const bookD = sd.bookIs0 ? e.pool.d0 : e.pool.d1
    const otherD = sd.bookIs0 ? e.pool.d1 : e.pool.d0
    const bookToken = sd.bookIs0 ? e.pool.token0 : e.pool.token1
    const otherToken = sd.bookIs0 ? e.pool.token1 : e.pool.token0
    const out = { ok: false, error: '' as string | undefined, hashes: [] as string[], gasWei: 0n, unsettled: false }
    if (!(bookU > 0 && otherU > 0)) return { ...out, error: 'no dollar price for one of its coins' }
    const [book0, other0] = sd.get()
    const total = units(book0, bookD) * bookU + units(other0, otherD) * otherU
    const want = this.otherShare(e, st.sqrtP, tl, tu) * total
    const have = units(other0, otherD) * otherU
    const buy = want - have > 0.5
    if (buy || have - want > 0.5) {
      const [tIn, tOut, dIn, uIn, dOut, uOut] = buy ? [bookToken, otherToken, bookD, bookU, otherD, otherU] : [otherToken, bookToken, otherD, otherU, bookD, bookU]
      const raw = BigInt(Math.floor((Math.abs(want - have) / uIn) * 10 ** dIn))
      const cap = buy ? book0 : other0
      const b = await bestLeg(e, tIn, raw < cap ? raw : cap, { from: me, forEntry: true })
      if (!b.leg) return { ...out, error: b.why }
      const leg = b.leg
      const label = `swap ${usd(units(leg.amountIn, dIn) * uIn)} of ${buy ? 'the book coin into the other coin' : 'the other coin back into the book coin'} (${leg.venue} ${leg.fee / 1e4}%)`
      const s = await this.send(p, e, ex, await legTxs(leg, me, label), { kind: 'swap', tokenIn: tIn, amountIn: leg.amountIn.toString(), tokenOut: tOut, out: leg.out.toString(), minOut: minOut(leg).toString() })
      out.hashes.push(...s.hashes)
      out.gasWei += s.gasWei
      if (!s.ok) return { ...out, error: s.error, unsettled: !!s.unsettled }
      const now = await this.coins(e, me)
      const io = tOut.toLowerCase() === e.pool.token0.toLowerCase() ? 0 : 1
      const got = pos0(now[io] - s.before[io] + (isNative(tOut) ? s.gasWei : 0n))
      p.swapCostUsd += Math.max(0, units(leg.amountIn, dIn) * uIn - units(got, dOut) * uOut)
      if (buy) sd.set(book0 - leg.amountIn, other0 + got)
      else sd.set(book0 + got, other0 - leg.amountIn)
      this.landed(p)
    }
    const st2 = await readPool(pool)
    if (!(tl <= st2.tick && st2.tick < tu)) return { ...out, error: 'the price left the range before the mint' }
    const m = planMint(st2.sqrtP, tl, tu, BigInt(p.spare0), BigInt(p.spare1))
    if (m.liquidity <= 0n) return { ...out, error: 'too little to put in the range' }
    const placed = await this.mint(p, e, pool, m, ex, null)
    out.hashes.push(...placed.hashes)
    out.gasWei += placed.gasWei
    return { ...out, ok: placed.ok, error: placed.error, unsettled: placed.unsettled }
  }

  /** Mint m (or create the pool at sqrtCreate and mint) from the position's spare coins; record the NFT
   *  and what stays beside the range. */
  private async mint(p: OwnPos, e: Entry, pool: Pool, m: MintPlan, ex: Exec, sqrtCreate: bigint | null) {
    const me = ex.from
    const out = { ok: false, unsettled: false, error: '' as string | undefined, hashes: [] as string[], gasWei: 0n }
    const nextId = e.pool.venue === 'v4' ? await pub.readContract({ address: ADDR.positionManager, abi: positionManagerAbi, functionName: 'nextTokenId' }) : 0n
    const txs = sqrtCreate !== null ? await createAndMintTxs(pool, sqrtCreate, m, me) : await mintTxs(pool, m, me)
    const r = await this.send(p, e, ex, txs, { kind: 'mint', nextId: nextId.toString(), liquidity: m.liquidity.toString(), tickLower: m.tickLower, tickUpper: m.tickUpper })
    out.hashes = r.hashes
    out.gasWei = r.gasWei
    if (!r.ok) return { ...out, unsettled: !!r.unsettled, error: r.error ?? 'the mint failed' }
    // the NFT from the receipt's logs (else looked for on chain); if neither finds it, the next round looks again
    const id = mintedId(pool, r.calls, me) ?? (await this.findMinted(e, p.inFlight!))
    if (id === undefined) throw new Error('the mint landed but its NFT was not found yet; the next round looks for it')
    const [L, [c0, c1]] = await Promise.all([positionLiquidity(pool, id), this.coins(e, me)])
    // native ETH also pays gas: count only what the mint can have taken
    let used0 = pos0(r.before[0] - c0 - (isNative(e.pool.token0) ? r.gasWei : 0n))
    const used1 = pos0(r.before[1] - c1)
    if (isNative(e.pool.token0) && used0 > m.max0) used0 = m.max0
    p.tokenId = id.toString()
    p.tickLower = m.tickLower
    p.tickUpper = m.tickUpper
    p.liquidity = L.toString()
    p.spare0 = pos0(BigInt(p.spare0) - used0).toString()
    p.spare1 = pos0(BigInt(p.spare1) - used1).toString()
    p.outSince = undefined
    p.rangeFeesUsd = 0
    p.rangeInH = 0
    this.landed(p)
    out.ok = true
    return out
  }

  /** Book a new live position before its first send: it holds the coins it was given from then on (no
   *  other book can spend them) and is saved before each step. Returns a function that drops it again if
   *  nothing of it was sent. */
  private startOpening(p: OwnPos) {
    p.opening = true
    this.openingNow.add(p.id)
    this.book.positions.push(p)
    this.save()
    const given = [p.spare0, p.spare1].join()
    return {
      untouched: () => !p.inFlight && !p.tokenId && [p.spare0, p.spare1].join() === given,
      drop: () => {
        this.book.positions = this.book.positions.filter((x) => x !== p)
        this.save()
      },
      done: () => this.openingNow.delete(p.id),
    }
  }

  /** ownLpOpen (live): the approved entry, sized by every cap, through the cheapest route, into a centred range. */
  private async openLive(e: Entry, wantUsd?: number) {
    this.refuseNewMoney()
    // checked again under the agent's lock: two opens of one entry never both go through
    if (this.liveHeld().some((p) => p.entryId === e.id)) throw new Error(`${e.pair} already has a live position`)
    await this.refreshGasPrice()
    const { st, tl, tu, size } = await this.sizeOf(e, false)
    if (!st.exists) throw new Error(`${e.pair}: the pool does not exist (use ownLpCreatePool)`)
    if (!size.size) throw new Error(`${e.pair}: ${size.why}`)
    const usdIn = Math.min(size.size, wantUsd && wantUsd > 0 ? wantUsd : Infinity)
    if (usdIn < BOOK.minUsd) throw new Error(`${e.pair}: $${usdIn.toFixed(2)} is under the $${BOOK.minUsd} smallest position`)
    const bookIs0 = this.isBook0(e)
    const [u0, u1] = this.prices(e.pool, st.sqrtP)
    if (!(u0 > 0 && u1 > 0)) throw new Error(`${e.pair}: no dollar price for one of its coins yet`)
    const bookRaw = BigInt(Math.floor((usdIn / (bookIs0 ? u0 : u1)) * 10 ** (bookIs0 ? e.pool.d0 : e.pool.d1)))
    const ex = new Exec(0n)
    if (!ex.live) throw new Error('the agent is not live: nothing can be sent')
    const p = this.newPos(e, false, usdIn, tl, tu)
    this.sides(p, e).set(bookRaw, 0n)
    const o = this.startOpening(p)
    let r: Awaited<ReturnType<OwnLp['placeCentred']>>
    try {
      r = await this.placeCentred(p, e, tl, tu, ex)
    } catch (err) {
      if (o.untouched()) o.drop()
      throw err
    } finally {
      o.done()
    }
    p.txs.push(...r.hashes)
    p.gasUsd += this.gasWeiUsd(r.gasWei)
    if (!r.ok && o.untouched()) {
      o.drop()
      throw new Error(`${e.pair}: ${r.error}`)
    }
    this.book.liveStartedAt ??= Date.now()
    if (!r.ok) {
      if (p.inFlight) return { ok: false, id: p.id, note: `sent without a receipt yet (${r.error}): the next round reads from the chain what it did, then finishes the open or closes it back to ${e.book === 'usd' ? 'dollars' : NET.native}` }
      // a swap went through but the mint did not: the position holds what it bought, and closes
      p.opening = undefined
      this.note(p, `Opening failed half way (${r.error}); closing back to ${e.book === 'usd' ? 'dollars' : NET.native}.`)
      await this.close(p, e, 'Opening failed half way.')
      return { ok: false, id: p.id, error: r.error }
    }
    p.opening = undefined
    this.setHold(p, e, st.sqrtP)
    await this.mark(p, e)
    this.note(p, `Opened live with ${usd(usdIn)} of the treasury's ${e.book === 'usd' ? 'dollars' : NET.native}: a range of ±${e.halfTicks} ticks (±${(widthOf(e.halfTicks) * 100).toFixed(1)}%) in the ${e.pool.venue} ${e.pool.fee / 1e4}% pool${p.tokenId ? `, NFT #${p.tokenId}` : ''}.`, p.txs.at(-1))
    return { ok: true, id: p.id, depositUsd: usdIn, tokenId: p.tokenId ?? null, txs: p.txs.map((h) => `${NET.explorer}/tx/${h}`) }
  }

  /** What the position started with, as placed (the range at the price and the coins beside it): its yardstick against holding. */
  private setHold(p: OwnPos, e: Entry, sqrtP: bigint) {
    const [a0, a1] = BigInt(p.liquidity) > 0n ? amountsFor(sqrtP, p.tickLower, p.tickUpper, BigInt(p.liquidity)) : [0n, 0n]
    p.hold0 = units(a0 + BigInt(p.spare0), e.pool.d0)
    p.hold1 = units(a1 + BigInt(p.spare1), e.pool.d1)
  }

  /** The reference price of a pool to create (token1 per token0, whole units), from its hops, and how it
   *  was checked against a second source. */
  private async refPrice(e: Entry) {
    const ref = await this.refOf(e)
    return { ref, check: await this.checkRef(e, ref) }
  }

  /** The reference price from the entry's hops alone (token1 per token0, whole units). */
  private async refOf(e: Entry) {
    let price = 1
    let at = ''
    for (const h of e.create!.ref) {
      if (at && !sameCoinLoose(at, h.from)) throw new Error('the reference hops do not chain')
      price *= await hopPrice(h)
      at = h.to
    }
    // price is (last "to") per (first "from"); orient it as token1 per token0
    const first = e.create!.ref[0].from
    return sameCoinLoose(first, e.pool.token0) ? price : 1 / price
  }

  /** A pool's price in whole units (token1 per token0) from its sqrt price. */
  private wholePrice(e: Entry, sqrtP: bigint) {
    return rawPrice(sqrtP) * 10 ** (e.pool.d0 - e.pool.d1)
  }

  /** A reference pushed just before a creation would seed the pool at a wrong price, and an arbitrageur
   *  would take the first range. It must agree within 3% (BOOK.createMaxDevBps, the owners' creation
   *  rule) with a second source: $RATCHET's median price over the last 6 hours (the agent's hourly
   *  reading), or another pool of the same pair (the entry's routes). Refused past that. */
  private async checkRef(e: Entry, ref: number): Promise<string> {
    const tol = BOOK.createMaxDevBps
    const off = (a: number, b: number) => Math.abs(a / b - 1) * 1e4
    const bookIs0 = this.isBook0(e)
    const otherToken = (bookIs0 ? e.pool.token1 : e.pool.token0).toLowerCase()
    if (otherToken === RATCHET_TOKEN) {
      const [u0, u1] = this.prices(e.pool, sqrtPriceX96Of(ref, e.pool.d0, e.pool.d1))
      const implied = bookIs0 ? u1 : u0
      const recent = (agent.s.ratchet?.history ?? []).filter((h) => Date.now() - h.t < 6 * H && h.p > 0).map((h) => h.p)
      if (implied > 0 && recent.length >= 2) {
        const med = median(recent)
        const d = off(implied, med)
        if (d > tol) throw new Error(`the reference prices $RATCHET at $${implied.toPrecision(4)}, ${(d / 100).toFixed(2)}% from its median of $${med.toPrecision(4)} over the last 6 hours (at most ${(tol / 100).toFixed(2)}%): refused, the reference pool may have been pushed`)
        return `within ${(d / 100).toFixed(2)}% of $RATCHET's 6-hour median ($${med.toPrecision(4)})`
      }
    }
    for (const route of await venuesOf(e, false)) {
      const st = await readPool(route).catch(() => undefined)
      if (!st?.exists || st.liquidity === 0n) continue
      const second = rawPrice(st.sqrtP) * 10 ** (e.pool.d0 - e.pool.d1)
      const d = off(ref, second)
      if (d > tol) throw new Error(`the reference price is ${(d / 100).toFixed(2)}% from the ${route.spec.venue} ${route.spec.fee / 1e4}% pool's (at most ${(tol / 100).toFixed(2)}%): refused, one of them may have been pushed`)
      return `within ${(d / 100).toFixed(2)}% of the ${route.spec.venue} ${route.spec.fee / 1e4}% pool's price`
    }
    return 'no second source to check it against (no recent $RATCHET price, no other pool of the pair)'
  }

  /** ownLpCreatePool (live): the pool at the reference price and its first range in one transaction. The
   *  book coin funds it; the other coin too if the treasury holds it, else the range sits on one side. */
  private async createLive(e: Entry, wantUsd?: number, send = true) {
    const pool = poolOf(e.pool)
    const me = (treasury?.address ?? '0x9a9e700000000000000000000000000000009a9e') as Address
    if (e.pool.venue === 'v3') {
      const a = await v3PoolAddress(e.pool.token0, e.pool.token1, e.pool.fee)
      if (!/^0x0{40}$/i.test(a)) throw new Error(`the v3 pool exists already at ${a}: join it (ownLpOpen) instead`)
    }
    const st = await readPool(pool).catch(() => ({ exists: false, sqrtP: 0n, tick: 0, liquidity: 0n, protocolFee: 0, lpFee: 0 }))
    const { ref, check } = await this.refPrice(e)
    const sqrtRef = sqrtPriceX96Of(ref, e.pool.d0, e.pool.d1)
    // the owners' creation rule: the pool starts within 3% of the reference price, else no pool
    const startPrice = this.wholePrice(e, sqrtRef)
    const start = createPriceOk(startPrice, ref)
    if (!start.ok) throw new Error(`${e.pair}: ${start.why}: no pool`)
    if (st.exists) {
      const dev = Math.abs(rawPrice(st.sqrtP) / rawPrice(sqrtRef) - 1) * 1e4
      throw new Error(dev <= e.create!.maxDeviationBps ? 'the pool exists already at the reference price: join it with ownLpOpen' : `someone created this pool first at a price ${(dev / 100).toFixed(2)}% away from the reference: refused`)
    }
    const tick = Math.floor(Math.log(rawPrice(sqrtRef)) / Math.log(1.0001))
    const [ctl, ctu] = centredTicks(tick, e.pool.tickSpacing, e.halfTicks)
    const [u0, u1] = this.prices(e.pool, sqrtRef)
    if (!(u0 > 0 && u1 > 0)) throw new Error(`${e.pair}: no dollar price for one of its coins yet`)
    const bookIs0 = this.isBook0(e)
    // the treasury's caps (per pool, all of Phase 1, stock tokens, Elysium) and the wallet's free book coin
    const size = this.caps(e, await this.freeUsd(e), Infinity)
    if (!size.size) throw new Error(`${e.pair}: ${size.why}`)
    const usdIn = Math.min(size.size, wantUsd && wantUsd > 0 ? wantUsd : Infinity)
    const bookRaw = BigInt(Math.floor((usdIn / (bookIs0 ? u0 : u1)) * 10 ** (bookIs0 ? e.pool.d0 : e.pool.d1)))
    const otherToken = bookIs0 ? e.pool.token1 : e.pool.token0
    const otherU = bookIs0 ? u1 : u0
    const otherD = bookIs0 ? e.pool.d1 : e.pool.d0
    const otherHeld = treasury ? pos0((await this.bal(otherToken, me)) - this.reservedRaw(otherToken) - this.othersReserved(otherToken)) : 0n
    // two-sided only with the other coin already in the treasury (never bought for this), and only as
    // much of it as half the deposit is worth: the rest of the treasury's holding is not the position's
    const half = otherU > 0 ? BigInt(Math.floor((usdIn / 2 / otherU) * 10 ** otherD)) : 0n
    const otherUse = otherHeld < half ? otherHeld : half
    const twoSided = half > 0n && otherUse * 2n >= half
    let tl = ctl
    let tu = ctu
    let a0: bigint
    let a1: bigint
    if (twoSided) {
      ;[a0, a1] = bookIs0 ? [bookRaw / 2n, otherUse] : [otherUse, bookRaw / 2n]
    } else {
      ;[tl, tu] = oneSidedTicks(tick, e.pool.tickSpacing, 2 * e.halfTicks, bookIs0)
      ;[a0, a1] = bookIs0 ? [bookRaw, 0n] : [0n, bookRaw]
    }
    const m = planMint(sqrtRef, tl, tu, a0, a1)
    const txs = await createAndMintTxs(pool, sqrtRef, m, me)
    const plan = { pair: e.pair, pool: e.pool.id, venue: e.pool.venue, feePct: e.pool.fee / 1e4, referencePrice: ref, referenceCheck: check, startPrice, startVsReferencePct: start.devBps / 100, maxStartVsReferencePct: BOOK.createMaxDevBps / 100, sqrtPriceX96: sqrtRef.toString(), range: [tl, tu], oneSided: !twoSided, depositUsd: usdIn, caps: finiteCaps(size.caps), steps: txs.map((t) => t.label) }
    if (!send) {
      if (!treasury) return { sent: false, plan, simulated: 'not simulated: there is no treasury key on this server to simulate from' }
      const sim = await simulate(me, txs).catch((err) => [{ status: false, error: errText(err), gasUsed: 0n }] as { status: boolean; error?: string; gasUsed: bigint }[])
      const bad = sim.findIndex((c) => !c.status)
      return { sent: false, plan, simulated: bad < 0 ? `ok, ${sim.reduce((s, c) => s + Number(c.gasUsed), 0)} gas` : `would revert at "${txs[bad]?.label ?? 'call'}": ${sim[bad].error ?? 'no reason'}` }
    }
    this.refuseNewMoney()
    if (this.liveHeld().some((p) => p.entryId === e.id)) throw new Error(`${e.pair} already has a live position`)
    const ex = new Exec(0n)
    if (!ex.live) throw new Error('the agent is not live: nothing can be sent')
    // the key must still be free right before sending, and the reference (read again, with its second
    // source) still within 3% of the price the pool would start at
    if ((await readPool(pool)).exists) throw new Error('the pool was created by someone else meanwhile: refused')
    const refNow = (await this.refPrice(e)).ref
    const startNow = createPriceOk(startPrice, refNow)
    if (!startNow.ok) throw new Error(`${e.pair}: the reference moved since the plan; ${startNow.why}: no pool`)
    const p = this.newPos(e, false, units(a0, e.pool.d0) * u0 + units(a1, e.pool.d1) * u1, tl, tu)
    p.spare0 = a0.toString()
    p.spare1 = a1.toString()
    const o = this.startOpening(p)
    let placed: Awaited<ReturnType<OwnLp['mint']>>
    try {
      placed = await this.mint(p, e, pool, m, ex, sqrtRef)
    } catch (err) {
      if (o.untouched()) o.drop()
      throw err
    } finally {
      o.done()
    }
    p.txs.push(...placed.hashes)
    p.gasUsd += this.gasWeiUsd(placed.gasWei)
    if (!placed.ok) {
      if (p.inFlight) {
        this.book.liveStartedAt ??= Date.now()
        return { sent: true, plan, id: p.id, note: `sent without a receipt yet (${placed.error}): the next round reads from the chain whether the pool and its range are in place` }
      }
      o.drop()
      throw new Error(`creating the pool failed: ${placed.error}`)
    }
    p.opening = undefined
    this.book.liveStartedAt ??= Date.now()
    // someone may have initialised the key between the check and the send: then our initializePool did
    // nothing and the range went into their pool at their price. Take it straight out if so.
    const after = await readPool(pool)
    const devAfter = Math.abs(rawPrice(after.sqrtP) / rawPrice(sqrtRef) - 1) * 1e4
    if (devAfter > e.create!.maxDeviationBps) {
      this.alert(`${e.pair}: the new pool was found at a price ${(devAfter / 100).toFixed(2)}% away from the reference right after creating it; the range is taken out.`)
      await this.close(p, e, 'The pool was at another price right after creation: taken out.', true)
      return { sent: true, plan, id: p.id, error: 'the pool was at another price: the range was taken out', txs: p.txs.map((h) => `${NET.explorer}/tx/${h}`) }
    }
    // the owners' creation rule once more, on the chain: the pool's starting price against the reference
    // read again now (it may have moved while the creation was in flight)
    const refAfter = await this.refOf(e).catch(() => null)
    const startAfter = refAfter === null ? null : createPriceOk(this.wholePrice(e, after.sqrtP), refAfter)
    if (startAfter && !startAfter.ok) {
      this.alert(`${e.pair}: the new pool started ${(startAfter.devBps / 100).toFixed(2)}% away from the reference price read right after creating it (at most ${(BOOK.createMaxDevBps / 100).toFixed(0)}%); the range is taken out.`)
      await this.close(p, e, `The pool started ${(startAfter.devBps / 100).toFixed(2)}% away from the reference price: taken out.`, true)
      return { sent: true, plan, id: p.id, error: 'the pool started more than 3% from the reference price: the range was taken out', txs: p.txs.map((h) => `${NET.explorer}/tx/${h}`) }
    }
    this.setHold(p, e, sqrtRef)
    await this.mark(p, e)
    this.note(p, `Created the hookless ${e.pool.venue} ${e.pool.fee / 1e4}% ${e.pair} pool at the reference price (${check}) and put ${usd(p.depositUsd)} in its first range${twoSided ? '' : ' (one side of the price)'}.`, p.txs.at(-1))
    return { sent: true, plan, id: p.id, txs: p.txs.map((h) => `${NET.explorer}/tx/${h}`) }
  }

  // ------------------------------------------------------------------ manage: collect, take out, pause, re-centre, close

  /** Fees out of the range, changed into ETH for the buyback ($RATCHET fees to the dead address). The fees
   *  are the position's (beside its range) until each change lands. */
  private async collect(p: OwnPos, e: Entry, ex?: Exec) {
    const owedUsd = p.last?.owedUsd ?? 0
    if (p.paper) {
      // paper: the fees are counted as changed into ETH at a 0.3% swap cost and the gas it would take
      const gas = this.gasUsdOf(GAS[e.pool.venue].collect + GAS.v4.swap)
      p.feesCollectedUsd += owedUsd
      p.feesToNativeUsd += owedUsd * 0.997
      p.gasUsd += gas
      p.owed0 = '0'
      p.owed1 = '0'
      p.lastCollect = Date.now()
      if (p.last) p.last.owedUsd = 0
      if (owedUsd > 0) this.note(p, `Collected ${usd(owedUsd)} of fees on paper, counted as changed into ${NET.native} for the burn.`)
      return true
    }
    if (!p.tokenId) return true
    const pool = poolOf(e.pool)
    const x = ex ?? this.exec(p)
    const me = x.from
    const owed = await owedFees(pool, BigInt(p.tokenId), p.tickLower, p.tickUpper)
    const c = await this.send(p, e, x, [collectTxOf(pool, BigInt(p.tokenId), me)], { kind: 'collect', owed: [owed[0].toString(), owed[1].toString()] })
    p.txs.push(...c.hashes)
    p.gasUsd += this.gasWeiUsd(c.gasWei)
    if (!c.ok) {
      this.note(p, `Collecting fees failed: ${c.error}`)
      return false
    }
    const [c0, c1] = await this.coins(e, me)
    const f0 = pos0(c0 - c.before[0] + (isNative(e.pool.token0) ? c.gasWei : 0n))
    const f1 = pos0(c1 - c.before[1])
    const u0 = p.last?.u0 ?? 0
    const u1 = p.last?.u1 ?? 0
    const usdNow = units(f0, e.pool.d0) * u0 + units(f1, e.pool.d1) * u1
    p.lastCollect = Date.now()
    p.feesCollectedUsd += usdNow
    // the native coin is the buyback's at once; the other fee coins wait beside the range until changed
    if (!isNative(e.pool.token0)) p.spare0 = (BigInt(p.spare0) + f0).toString()
    p.spare1 = (BigInt(p.spare1) + f1).toString()
    this.landed(p)
    const native = await this.toNative(p, e, [[e.pool.token0, f0, e.pool.d0, u0], [e.pool.token1, f1, e.pool.d1, u1]], x)
    p.feesToNativeUsd += native
    if (usdNow > 0) this.note(p, `Collected ${usd(usdNow)} of fees; ${usd(native)} of it is now ${NET.native} for the buyback.`, c.hashes.at(-1))
    // a change sent without a receipt: nothing else is sent until it settles
    return !p.inFlight
  }

  /** Change fee coins (beside the range since the collect) into the native coin: other tokens first into
   *  the stablecoin through the entry's cheapest route, then the stablecoin through the busiest hookless
   *  ETH/USDG pool; WETH unwrapped; $RATCHET burned. Returns the dollars of native coin it came to. What
   *  fails to change stays beside the range as the position's. */
  private async toNative(p: OwnPos, e: Entry, coins: [string, bigint, number, number][], ex: Exec) {
    const me = ex.from
    const E = agent.s.ethUsd || 0
    let native = 0
    let stable = 0n
    const ix = (token: string) => (token.toLowerCase() === e.pool.token0.toLowerCase() ? 0 : 1)
    const move = (token: string, raw: bigint) => {
      if (ix(token) === 0) p.spare0 = pos0(BigInt(p.spare0) + raw).toString()
      else p.spare1 = pos0(BigInt(p.spare1) + raw).toString()
    }
    const booked = (s: { hashes: string[]; gasWei: bigint }) => {
      p.txs.push(...s.hashes)
      p.gasUsd += this.gasWeiUsd(s.gasWei)
    }
    for (const [token, raw, d, u] of coins) {
      if (raw <= 0n) continue
      if (isNative(token)) {
        native += units(raw, 18) * E
        continue
      }
      if (token.toLowerCase() === RATCHET_TOKEN) {
        const b = await this.send(p, e, ex, [{ to: token as Address, value: 0n, label: `burn ${units(raw, d).toFixed(0)} $RATCHET of fees`, data: encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [DEAD, raw] }) }], { kind: 'spend', tokenIn: token, amountIn: raw.toString(), fees: true })
        booked(b)
        if (b.unsettled) return native
        if (b.ok) {
          move(token, -raw)
          this.landed(p)
        }
        continue
      }
      if (token.toLowerCase() === ADDR.weth.toLowerCase()) {
        const w = await this.send(p, e, ex, [{ to: ADDR.weth as Address, value: 0n, label: 'unwrap the fees', data: encodeFunctionData({ abi: wethAbi, functionName: 'withdraw', args: [raw] }) }], { kind: 'spend', tokenIn: token, amountIn: raw.toString(), tokenOut: ETH, out: raw.toString(), minOut: raw.toString(), fees: true })
        booked(w)
        if (w.unsettled) return native
        if (w.ok) {
          move(token, -raw)
          native += units(raw, 18) * E
          this.landed(p)
        }
        continue
      }
      if (token.toLowerCase() === ADDR.stable.toLowerCase()) {
        stable += raw
        continue
      }
      // another token: into the stablecoin first (worth at least $0.25 to bother)
      if (units(raw, d) * u < 0.25) continue
      const b = await bestLeg(e, token, raw, { from: me, forEntry: false })
      if (!b.leg || !(b.leg.tokenOut.toLowerCase() === ADDR.stable.toLowerCase())) continue
      const s = await this.send(p, e, ex, await legTxs(b.leg, me, `change the fees' ${units(raw, d).toPrecision(4)} into dollars`), { kind: 'swap', tokenIn: token, amountIn: raw.toString(), tokenOut: ADDR.stable, out: b.leg.out.toString(), minOut: minOut(b.leg).toString(), fees: true })
      booked(s)
      if (s.unsettled) return native
      if (!s.ok) continue
      const now = await this.coins(e, me)
      const got = pos0(now[ix(ADDR.stable)] - s.before[ix(ADDR.stable)])
      move(token, -raw)
      move(ADDR.stable, got)
      this.landed(p)
      stable += got
    }
    if (stable > 0n && units(stable, NET.usd.stableDecimals) >= 0.25) {
      const leg = await stableToNativeLeg(stable)
      if (!leg) return native
      const n0 = await pub.getBalance({ address: me })
      const s = await this.send(p, e, ex, await legTxs(leg, me, `change ${usd(units(stable, NET.usd.stableDecimals))} of fees into ${NET.native}`), { kind: 'swap', tokenIn: ADDR.stable, amountIn: stable.toString(), tokenOut: ETH, out: leg.out.toString(), minOut: minOut(leg).toString(), fees: true })
      booked(s)
      if (s.ok) {
        const got = pos0((await pub.getBalance({ address: me })) - n0 + s.gasWei)
        move(ADDR.stable, -stable)
        native += units(got, 18) * E
        this.landed(p)
      }
    }
    return native
  }

  /** Who holds a position NFT: its owner (lower case), '' if it is gone (burned), null if it cannot be read. */
  private async nftOwner(e: Entry, id: bigint): Promise<string | null> {
    const address = (e.pool.venue === 'v4' ? ADDR.positionManager : V3.nfpm) as Address
    return pub.readContract({ address, abi: positionManagerAbi, functionName: 'ownerOf', args: [id] }).then((a) => String(a).toLowerCase(), (err) => (/NOT_MINTED|nonexistent|invalid token/i.test(errText(err)) ? '' : null))
  }

  /** Take the whole range out (fees first). The coins stay beside it as the position's. */
  private async takeOut(p: OwnPos, e: Entry, ex: Exec) {
    if (p.paper) {
      if (p.liquidity === '0') return { ok: true as const }
      if (p.last?.owedUsd) await this.collect(p, e)
      const st = await readPool(poolOf(e.pool))
      const [a0, a1] = amountsFor(st.sqrtP, p.tickLower, p.tickUpper, BigInt(p.liquidity))
      p.spare0 = (BigInt(p.spare0) + a0).toString()
      p.spare1 = (BigInt(p.spare1) + a1).toString()
      p.liquidity = '0'
      p.gasUsd += this.gasUsdOf(GAS[e.pool.venue].close)
      return { ok: true as const }
    }
    if (!p.tokenId) {
      p.liquidity = '0'
      return { ok: true as const }
    }
    // an NFT the treasury no longer holds can never be collected or taken out: say so once, not every minute
    const owner = await this.nftOwner(e, BigInt(p.tokenId))
    if (owner !== null && owner !== ex.from.toLowerCase()) {
      this.alert(`${e.pair}: NFT #${p.tokenId} is ${owner ? `held by ${owner}` : 'gone'}, not the treasury's; it is dropped from the books. Check the treasury.`)
      this.note(p, `NFT #${p.tokenId} is not the treasury's any more; nothing to take out.`)
      p.tokenId = undefined
      p.liquidity = '0'
      return { ok: true as const }
    }
    if (!(await this.collect(p, e, ex))) return { ok: false as const, error: 'collecting fees failed' }
    const pool = poolOf(e.pool)
    const me = ex.from
    const [st, L] = await Promise.all([readPool(pool), positionLiquidity(pool, BigInt(p.tokenId))])
    const [min0, min1] = closeMins(st.sqrtP, p.tickLower, p.tickUpper, L)
    const r = await this.send(p, e, ex, [closeTxOf(pool, BigInt(p.tokenId), L, min0, min1, me)], { kind: 'takeOut' })
    p.txs.push(...r.hashes)
    p.gasUsd += this.gasWeiUsd(r.gasWei)
    if (!r.ok) return { ok: false as const, error: r.error ?? 'taking the range out failed' }
    const [c0, c1] = await this.coins(e, me)
    p.spare0 = (BigInt(p.spare0) + pos0(c0 - r.before[0] + (isNative(e.pool.token0) ? r.gasWei : 0n))).toString()
    p.spare1 = (BigInt(p.spare1) + pos0(c1 - r.before[1])).toString()
    p.tokenId = undefined
    p.liquidity = '0'
    this.landed(p)
    return { ok: true as const }
  }

  /** Pause: the range comes out and the coins wait beside it. A brake when an owner asks for it. */
  private async pause(p: OwnPos, e: Entry, why: string, manual = false) {
    const ex = this.exec(p)
    const o = await this.takeOut(p, e, ex)
    if (!o.ok) return void this.note(p, `Pausing failed, will retry: ${o.error}`)
    p.status = 'paused'
    p.pausedAt = Date.now()
    p.pauseReason = why
    p.pauseAsked = undefined
    p.manualPause = manual
    p.outSince = undefined
    this.note(p, `Paused: ${why}. The range is out; its coins wait${manual ? ' until an owner resumes it (ownLpResume)' : ` at least ${e.reenterAfterH} h and go back in only if the volume floor and the re-centre guard pass`}.`)
  }

  /** Back in, centred on the price, after a pause (the rules') or by an owner (ownLpResume). */
  private async reenter(p: OwnPos, e: Entry, why: string) {
    const pool = poolOf(e.pool)
    const st = await readPool(pool)
    const [tl, tu] = centredTicks(st.tick, e.pool.tickSpacing, e.halfTicks)
    const bookIs0 = this.isBook0(e)
    const bookRaw = BigInt(bookIs0 ? p.spare0 : p.spare1)
    const otherRaw = BigInt(bookIs0 ? p.spare1 : p.spare0)
    if (p.paper) {
      // paper: swap to the mix at a real quote, then a virtual range
      const [u0, u1] = this.prices(e.pool, st.sqrtP)
      const value = units(BigInt(p.spare0), e.pool.d0) * u0 + units(BigInt(p.spare1), e.pool.d1) * u1
      const bookU = bookIs0 ? u0 : u1
      const otherU = bookIs0 ? u1 : u0
      const bookD = bookIs0 ? e.pool.d0 : e.pool.d1
      const otherD = bookIs0 ? e.pool.d1 : e.pool.d0
      const want = this.otherShare(e, st.sqrtP, tl, tu) * value
      const have = units(otherRaw, otherD) * otherU
      let book = bookRaw
      let other = otherRaw
      if (want > have + 0.5) {
        const spend = BigInt(Math.floor(((want - have) / bookU) * 10 ** bookD))
        const b = await bestLeg(e, bookIs0 ? e.pool.token0 : e.pool.token1, spend < book ? spend : book, { forEntry: true })
        if (!b.leg) return void this.note(p, `Not going back in yet: ${b.why}`)
        book -= b.leg.amountIn
        other += b.leg.out
        p.swapCostUsd += Math.max(0, units(b.leg.amountIn, bookD) * bookU - units(b.leg.out, otherD) * otherU)
        p.gasUsd += this.gasUsdOf(b.leg.venue === 'v3' ? GAS.v3.swap : GAS.v4.swap)
      } else if (have > want + 0.5) {
        const sell = BigInt(Math.floor(((have - want) / otherU) * 10 ** otherD))
        const b = await bestLeg(e, bookIs0 ? e.pool.token1 : e.pool.token0, sell < other ? sell : other, { forEntry: true })
        if (!b.leg) return void this.note(p, `Not going back in yet: ${b.why}`)
        other -= b.leg.amountIn
        book += b.leg.out
        p.swapCostUsd += Math.max(0, units(b.leg.amountIn, otherD) * otherU - units(b.leg.out, bookD) * bookU)
        p.gasUsd += this.gasUsdOf(b.leg.venue === 'v3' ? GAS.v3.swap : GAS.v4.swap)
      }
      const [a0, a1] = bookIs0 ? [book, other] : [other, book]
      const m = planMint(st.sqrtP, tl, tu, a0, a1)
      p.liquidity = m.liquidity.toString()
      p.tickLower = tl
      p.tickUpper = tu
      p.spare0 = pos0(a0 - m.amount0).toString()
      p.spare1 = pos0(a1 - m.amount1).toString()
      const [g0, g1] = await feeGrowthGlobal(pool)
      p.g0 = g0.toString()
      p.g1 = g1.toString()
      p.lastInRange = true
      p.gasUsd += this.gasUsdOf(GAS[e.pool.venue].mint)
    } else {
      const ex = this.exec(p)
      // the spare coins are swapped to the mix (either way, at the gap rule) and put in; each step that
      // lands is booked at once, so a mint that fails leaves it paused with exactly what it holds
      const r = await this.placeCentred(p, e, tl, tu, ex)
      p.txs.push(...r.hashes)
      p.gasUsd += this.gasWeiUsd(r.gasWei)
      if (!r.ok) return void this.note(p, `Not going back in yet: ${r.error}`)
    }
    p.status = 'active'
    p.pausedAt = undefined
    p.pauseReason = undefined
    p.manualPause = false
    p.outSince = undefined
    p.rangeFeesUsd = 0
    p.rangeInH = 0
    await this.mark(p, e)
    this.note(p, `Back in a range of ±${e.halfTicks} ticks around the price: ${why}.`, p.txs.at(-1))
  }

  /** Out of range long enough and the G2 guard passes: take it out and put it back next to the price on
   *  one side, with no swap (the coin it now holds), as the $RATCHET market making does. */
  private async recentre(p: OwnPos, e: Entry, costUsd: number) {
    const pool = poolOf(e.pool)
    const ex = this.exec(p)
    const o = await this.takeOut(p, e, ex)
    if (!o.ok) return void this.note(p, `Re-centre failed, will retry: ${o.error}`)
    const st = await readPool(pool)
    const [u0, u1] = this.prices(e.pool, st.sqrtP)
    const v0 = units(BigInt(p.spare0), e.pool.d0) * u0
    const v1 = units(BigInt(p.spare1), e.pool.d1) * u1
    const hold0 = v0 >= v1
    const [tl, tu] = oneSidedTicks(st.tick, e.pool.tickSpacing, 2 * e.halfTicks, hold0)
    const a0 = hold0 ? BigInt(p.spare0) : 0n
    const a1 = hold0 ? 0n : BigInt(p.spare1)
    const m = planMint(st.sqrtP, tl, tu, a0, a1)
    if (p.paper) {
      p.liquidity = m.liquidity.toString()
      p.tickLower = tl
      p.tickUpper = tu
      p.spare0 = pos0(BigInt(p.spare0) - m.amount0).toString()
      p.spare1 = pos0(BigInt(p.spare1) - m.amount1).toString()
      const [g0, g1] = await feeGrowthGlobal(pool)
      p.g0 = g0.toString()
      p.g1 = g1.toString()
      p.lastInRange = false
      p.gasUsd += this.gasUsdOf(GAS[e.pool.venue].mint)
    } else {
      const placed = await this.mint(p, e, pool, m, ex, null)
      p.txs.push(...placed.hashes)
      p.gasUsd += this.gasWeiUsd(placed.gasWei)
      if (!placed.ok) return void this.note(p, `Re-centre: the range is out but putting it back failed (${placed.error}); the coins wait beside it.`)
    }
    p.rebalances++
    p.recentres.push({ t: Date.now(), costUsd })
    if (p.recentres.length > 30) p.recentres.splice(0, p.recentres.length - 30)
    p.outSince = undefined
    await this.mark(p, e)
    this.note(p, `Out of range ${e.recentre.afterOutH} h or more and the re-centre pays for itself: set again next to the price on one side, without swapping (${hold0 ? 'token0' : 'token1'} only).`, p.txs.at(-1))
  }

  /** Close: the range out, fees collected, and the other coin sold back to the book coin (never
   *  $RATCHET: it stays in the treasury). A stop or kill also withdraws the owners' approval. A live close
   *  is done only once the other coin is sold (or is dust under $0.25): with no fair venue, or a sale that
   *  fails, it waits paused with its coins beside it and tries the sale again every round. */
  private async close(p: OwnPos, e: Entry, why: string, dropApproval = false) {
    const ex = this.exec(p)
    const o = await this.takeOut(p, e, ex)
    if (!o.ok) return void this.note(p, `Closing failed, will retry: ${o.error}`)
    // the stop or the kill switch took a live range out: the owners hear of it at once (once: a close
    // that has to wait for its sale comes back as a close already asked, not as the rule again)
    if (dropApproval && !p.paper) stopAlert({ title: `Stop: took the ${e.pair} own-liquidity range out`, detail: `${why} The range is out and its coins are back in the treasury (the other coin is sold back as soon as a fair sale is found); it is not opened again until the owners approve it again.`, tx: p.txs.at(-1) })
    // a stop or kill withdraws the approval as soon as the range is out, even if the sale has to wait
    if (dropApproval && !p.paper && this.book.approvals[e.id]) {
      delete this.book.approvals[e.id]
      this.alert(`${e.pair}: closed by the rules (${why}); its approval is withdrawn until the owners approve it again.`)
    }
    const sd = this.sides(p, e)
    const bookToken = sd.bookIs0 ? e.pool.token0 : e.pool.token1
    const otherToken = sd.bookIs0 ? e.pool.token1 : e.pool.token0
    let [bookRaw, otherRaw] = sd.get()
    const st = await readPool(poolOf(e.pool))
    const [u0, u1] = this.prices(e.pool, st.sqrtP)
    const bookU = sd.bookIs0 ? u0 : u1
    const otherU = sd.bookIs0 ? u1 : u0
    const bookD = sd.bookIs0 ? e.pool.d0 : e.pool.d1
    const otherD = sd.bookIs0 ? e.pool.d1 : e.pool.d0
    const wait = (reason: string) => {
      // the range is out; the coins stay in the treasury as the position's and every round tries the sale again
      p.status = 'paused'
      p.pausedAt ??= Date.now()
      p.pauseReason = `closing, waiting for a fair sale: ${reason}`
      p.closeAsked = why
      p.outSince = undefined
      if (p.exitWait === undefined) {
        p.exitWait = Date.now()
        this.alert(`${e.pair}: closing (${why}) waits: ${reason}. The range is out and its coins stay in the treasury; the sale is tried again every round.`)
        this.note(p, `Closing waits for a fair sale: ${reason}. The range is out; the coins stay in the treasury and the sale is tried every round.`, p.txs.at(-1))
      }
    }
    if (otherRaw > 0n && !keepsOtherCoin(e) && units(otherRaw, otherD) * otherU >= 0.25) {
      const b = await bestLeg(e, otherToken, otherRaw, { from: p.paper ? undefined : ex.from, forEntry: false })
      if (!b.leg) {
        // every venue pays far under the pool's price (drained or pushed), or none quotes: selling would
        // give the coins away, so a live close waits; paper counts them at the pool's price
        if (!p.paper) return wait(b.why ?? 'no venue quotes the sale')
        this.note(p, `No venue to sell back (${b.why}); counted at the pool's price (paper).`)
      } else if (p.paper) {
        p.swapCostUsd += Math.max(0, units(otherRaw, otherD) * otherU - units(b.leg.out, bookD) * bookU)
        p.gasUsd += this.gasUsdOf(b.leg.venue === 'v3' ? GAS.v3.swap : GAS.v4.swap)
        bookRaw += b.leg.out
        otherRaw = 0n
      } else {
        const me = ex.from
        const leg = b.leg
        const s = await this.send(p, e, ex, await legTxs(leg, me, `sell the ${e.pair.split('/').find((x) => !/USD|ETH/.test(x)) ?? 'other coin'} back (${leg.venue} ${leg.fee / 1e4}%)`), { kind: 'swap', tokenIn: otherToken, amountIn: leg.amountIn.toString(), tokenOut: bookToken, out: leg.out.toString(), minOut: minOut(leg).toString() })
        p.txs.push(...s.hashes)
        p.gasUsd += this.gasWeiUsd(s.gasWei)
        if (!s.ok) return wait(s.unsettled ? `the sale was sent and has no receipt yet (${s.error})` : `the sale failed (${s.error})`)
        const now = await this.coins(e, me)
        const bi = sd.bookIs0 ? 0 : 1
        const got = pos0(now[bi] - s.before[bi] + (isNative(bookToken) ? s.gasWei : 0n))
        p.swapCostUsd += Math.max(0, units(leg.amountIn, otherD) * otherU - units(got, bookD) * bookU)
        bookRaw += got
        otherRaw -= leg.amountIn
        sd.set(bookRaw, otherRaw)
        this.landed(p)
      }
    }
    const exitUsd = units(bookRaw, bookD) * bookU + units(otherRaw, otherD) * otherU
    p.exit = { usd: exitUsd, amount0: units(sd.bookIs0 ? bookRaw : otherRaw, e.pool.d0), amount1: units(sd.bookIs0 ? otherRaw : bookRaw, e.pool.d1) }
    p.spare0 = '0'
    p.spare1 = '0'
    p.status = 'closed'
    p.closedAt = Date.now()
    p.closeReason = why
    p.closeAsked = undefined
    p.pauseReason = undefined
    p.opening = undefined
    if (p.exitWait !== undefined) this.alert(`${e.pair}: the waiting close went through: ${usd(exitUsd)} back in the treasury.`)
    p.exitWait = undefined
    if (p.last) p.last.principalUsd = exitUsd
    this.note(p, `${why} Back in the treasury${p.paper ? ' (paper)' : ''}: ${usd(exitUsd)} of ${usd(p.depositUsd)} put in; fees ${usd(p.feesCollectedUsd)}, gas ${usd(p.gasUsd)}.`, p.txs.at(-1))
  }

  // ------------------------------------------------------------------ what was in flight

  /** The NFT a mint gave the treasury, looked for on chain: v4 from PositionManager's next id at the
   *  time, v3 among the treasury's NFPM NFTs. Only one no position holds, with the range and liquidity planned. */
  private async findMinted(e: Entry, it: InFlight): Promise<bigint | undefined> {
    const me = treasury!.address
    const known = new Set(this.book.positions.map((x) => x.tokenId).filter(Boolean) as string[])
    if (e.pool.venue === 'v4') {
      const from = BigInt(it.nextId ?? '0')
      const next = await pub.readContract({ address: ADDR.positionManager, abi: positionManagerAbi, functionName: 'nextTokenId' })
      for (let id = from; id < next && id < from + 50n; id++) {
        if (known.has(id.toString())) continue
        const owner = await pub.readContract({ address: ADDR.positionManager, abi: positionManagerAbi, functionName: 'ownerOf', args: [id] }).catch(() => '')
        if (String(owner).toLowerCase() !== me.toLowerCase()) continue
        const L = await pub.readContract({ address: ADDR.positionManager, abi: positionManagerAbi, functionName: 'getPositionLiquidity', args: [id] }).catch(() => 0n)
        if (L.toString() === it.liquidity) return id
      }
      return undefined
    }
    if (!V3.nfpm) return undefined
    const nfpm = { address: V3.nfpm, abi: nfpmAbi } as const
    const n = await pub.readContract({ ...nfpm, functionName: 'balanceOf', args: [me] })
    const want = BigInt(it.liquidity ?? '0')
    for (let i = n; i > 0n && i > n - 30n; i--) {
      const id = await pub.readContract({ ...nfpm, functionName: 'tokenOfOwnerByIndex', args: [me, i - 1n] })
      if (known.has(id.toString())) continue
      const pos = (await pub.readContract({ ...nfpm, functionName: 'positions', args: [id] })) as readonly unknown[]
      const L = pos[7] as bigint
      const same = String(pos[2]).toLowerCase() === e.pool.token0.toLowerCase() && String(pos[3]).toLowerCase() === e.pool.token1.toLowerCase() && Number(pos[4]) === e.pool.fee && Number(pos[5]) === it.tickLower && Number(pos[6]) === it.tickUpper
      // the v3 position manager sets the liquidity from the amounts at the price it meets: within 2% of the plan
      if (same && L > 0n && L * 100n >= want * 98n && L * 100n <= want * 102n) return id
    }
    return undefined
  }

  /** A send the books did not see finish (no receipt yet, or the server restarted while it was out), or
   *  an open a restart cut short. Once every send has settled, what happened is read from the chain and
   *  booked: a mint by its NFT, a take-out by its NFT being gone, a collect by the fees no longer owed, a
   *  swap or spend by the wallet's coins against the ones saved before it (judged on the coin only this
   *  position trades where it can be). Then an open whose range is not in place closes to the book coin. */
  private async settle(p: OwnPos, e: Entry) {
    const it = p.inFlight
    if (it) {
      const wait = await settleUnsettled()
      if (wait) return void (this.reason = wait)
      const me = treasury!.address
      const now = await this.coins(e, me)
      const d: bigint[] = [now[0] - BigInt(it.before[0]), now[1] - BigInt(it.before[1])]
      const spare = [BigInt(p.spare0), BigInt(p.spare1)]
      const ix = (t?: string): number => (!t ? -1 : t.toLowerCase() === e.pool.token0.toLowerCase() ? 0 : t.toLowerCase() === e.pool.token1.toLowerCase() ? 1 : -1)
      const pool = poolOf(e.pool)
      let text: string
      if (it.kind === 'mint') {
        const id = await this.findMinted(e, it)
        if (id === undefined) text = `"${it.label}" did not land; its coins stay beside the range.`
        else {
          p.tokenId = id.toString()
          p.liquidity = (await positionLiquidity(pool, id)).toString()
          p.tickLower = it.tickLower!
          p.tickUpper = it.tickUpper!
          for (const i of [0, 1]) spare[i] -= min(pos0(-d[i]), spare[i])
          p.outSince = undefined
          p.rangeFeesUsd = 0
          p.rangeInH = 0
          text = `"${it.label}" landed late: the range is in place (NFT #${id}).`
        }
      } else if (it.kind === 'takeOut') {
        const owner = p.tokenId ? await this.nftOwner(e, BigInt(p.tokenId)) : ''
        if (owner === null) throw new Error(`could not read NFT #${p.tokenId}`)
        const L = owner ? await positionLiquidity(pool, BigInt(p.tokenId!)) : 0n
        if (L > 0n) text = `"${it.label}" did not land; the range is still in place.`
        else {
          for (const i of [0, 1]) spare[i] += pos0(d[i])
          p.tokenId = undefined
          p.liquidity = '0'
          text = `"${it.label}" landed: what came out of the range waits beside it.`
        }
      } else if (it.kind === 'collect') {
        const was = (it.owed ?? ['0', '0']).map(BigInt)
        const left = p.tokenId ? await owedFees(pool, BigInt(p.tokenId), p.tickLower, p.tickUpper) : [0n, 0n]
        if (!(was[0] + was[1] > 0n && left[0] * 2n <= was[0] && left[1] * 2n <= was[1])) text = `"${it.label}" did not land; the fees are still owed.`
        else {
          const f = [0, 1].map((i) => min(pos0(d[i]), was[i]))
          for (const i of [0, 1]) if (!isNative(i ? e.pool.token1 : e.pool.token0)) spare[i] += f[i]
          const usdNow = units(f[0], e.pool.d0) * (p.last?.u0 ?? 0) + units(f[1], e.pool.d1) * (p.last?.u1 ?? 0)
          p.feesCollectedUsd += usdNow
          p.lastCollect = Date.now()
          text = `"${it.label}" landed: ${usd(usdNow)} of fees wait beside the range.`
        }
      } else {
        // a swap or a spend: did the coin go out (or the other coin come in)?
        const i = ix(it.tokenIn)
        const o = ix(it.tokenOut)
        const bi = this.isBook0(e) ? 0 : 1
        const amountIn = BigInt(it.amountIn ?? '0')
        const minOut_ = BigInt(it.minOut ?? '0')
        let landed = false
        if (o >= 0 && o !== bi) landed = d[o] > 0n && d[o] * 100n >= minOut_ * 99n
        else if (i >= 0) landed = -d[i] * 100n >= amountIn * 99n
        if (!landed) text = `"${it.label}" did not land; nothing changed hands.`
        else {
          if (i >= 0) spare[i] -= min(amountIn, spare[i])
          // what came out: measured where no gas or other book blurs it, else the quote's minimum
          const outCap = (BigInt(it.out ?? '0') * 102n) / 100n
          const got = o >= 0 && !isNative(it.tokenOut!) ? max(minOut_, min(d[o], outCap)) : minOut_
          if (it.fees && it.tokenOut && isNative(it.tokenOut)) p.feesToNativeUsd += units(got, 18) * (agent.s.ethUsd || 0)
          else if (o >= 0) spare[o] += got
          text = `"${it.label}" landed late; booked from the wallet's coins.`
        }
      }
      p.spare0 = pos0(spare[0]).toString()
      p.spare1 = pos0(spare[1]).toString()
      p.inFlight = undefined
      this.note(p, text)
      this.save()
    }
    if (p.opening && !this.openingNow.has(p.id)) {
      p.opening = undefined
      if (p.tokenId && BigInt(p.liquidity) > 0n) {
        this.setHold(p, e, (await readPool(poolOf(e.pool))).sqrtP)
        await this.mark(p, e)
        this.note(p, `Its first range is in place (NFT #${p.tokenId}): opened.`)
      } else {
        this.note(p, `Its open was cut short before the range was in place; closing back to ${e.book === 'usd' ? 'dollars' : NET.native}.`)
        await this.close(p, e, 'The open was cut short.')
      }
      this.save()
    }
  }

  // ------------------------------------------------------------------ owners

  /** Owner actions (worker.ts ownLpAdmin). Without send: true, the plan (every step simulated where it can be). */
  async admin(action: string, args: Record<string, unknown>) {
    const id = String(args.id ?? '')
    const send = args.send === true
    if (action === 'ownLpStatus') return this.view() ?? { status: 'off', reason: this.reason }
    if (action === 'ownLpApprove') return this.approve(args, send)
    if (action === 'ownLpFund') return this.fund(args, send)
    const e = this.entry(id)
    const kind: Record<string, OwnLpAction> = { ownLpOpen: 'open', ownLpCreatePool: 'createPool', ownLpResume: 'resume', ownLpClose: 'close', ownLpPause: 'pause', ownLpPlan: 'plan' }
    const act = kind[action]
    if (!act) throw new Error(`unknown action ${action}`)
    const g = gate({ action: act, mode: this.mode, entry: e, approval: e ? this.book.approvals[e.id] : undefined, agentLive: isLive(), wantLive: args.live === true })
    if (act === 'close' || act === 'pause') return this.brake(act, id, typeof args.why === 'string' ? args.why : undefined, send)
    if (!e) throw new Error(`no entry "${id}"; entries on ${NET.name}: ${this.entries().map((x) => x.id).join(', ') || 'none'}`)
    if (act === 'plan') return this.plan(e)
    if (!g.ok) throw new Error(g.why)
    if (!send) return { sent: false, live: g.live, plan: await this.plan(e, act), note: 'Add "send": true to do it (an owner action: ADMIN_OWNER_ACTIONS=on).' }
    if (act === 'createPool') {
      if (!g.live) return this.createLive(e, Number(args.usd) || undefined, false)
      return this.locked(() => this.createLive(e, Number(args.usd) || undefined, true)).then((r) => r ?? { sent: false, error: 'the agent is busy; try again in a minute' })
    }
    if (act === 'open') {
      if (this.liveHeld().some((p) => p.entryId === e.id)) throw new Error(`${e.pair} already has a live position`)
      if (!g.live) {
        // paper: (re)open its paper position now
        for (const p of this.open().filter((x) => x.entryId === e.id && x.paper)) await this.close(p, e, 'Replaced by an owner\'s paper open.')
        await this.openPaper(e)
        this.save()
        return { sent: false, paper: true, view: this.view() }
      }
      // a live open replaces the entry's paper position
      for (const p of this.open().filter((x) => x.entryId === e.id && x.paper)) await this.close(p, e, 'Replaced by the live position.')
      const r = await this.locked(() => this.openLive(e, Number(args.usd) || undefined))
      this.save()
      return r ?? { ok: false, error: 'the agent is busy; try again in a minute' }
    }
    // resume
    // a position whose close waits for a fair sale is closing, not paused: it never goes back in
    const paused = this.open().filter((p) => p.entryId === e.id && p.status === 'paused' && !p.closeAsked)
    if (!paused.length) throw new Error(this.open().some((p) => p.entryId === e.id && p.closeAsked) ? `${e.pair} is closing (its sale waits for a fair price); it cannot be resumed` : `${e.pair} has no paused position`)
    for (const p of paused) {
      if (!p.paper && !g.live) throw new Error(g.why ?? 'live resume refused')
      if (!p.paper) this.refuseNewMoney()
      const pe = this.entryOf(p) ?? e
      await (p.paper ? this.reenter(p, pe, 'an owner resumed it') : this.locked(() => this.reenter(p, pe, 'an owner resumed it')))
    }
    this.save()
    return { resumed: paused.map((p) => p.id), view: this.view() }
  }

  /** ownLpFund: changes `usd` of the treasury's free dollars into WETH, the book coin of an ETH-book entry
   *  in a v3 pool (v3 pools hold WETH, never the native coin). The stablecoin goes through the hookless
   *  ETH/stablecoin v4 pool that pays most, with the usual slippage, and the least it can pay is wrapped.
   *  Only dollars no other book keeps (stableKept); refused when the quote is more than 1% off the
   *  agent's price of the native coin. Without send: the plan, simulated. args: { usd, send } */
  private async fund(args: Record<string, unknown>, send: boolean) {
    const want = Number(args.usd)
    if (!(want >= 1 && want <= 500)) throw new Error('usd: between $1 and $500')
    if (!treasury) throw new Error('no treasury wallet')
    this.refuseNewMoney()
    const me = treasury.address
    const d = NET.usd.stableDecimals
    const amountIn = BigInt(Math.round(want * 10 ** d))
    const kept = stableKept()
    const free = pos0((await this.bal(ADDR.stable, me)) - kept)
    if (amountIn > free) throw new Error(`only ${usd(units(free, d))} of the treasury's dollars are free (the other books keep ${usd(units(kept, d))})`)
    const leg = await stableToNativeLeg(amountIn)
    if (!leg) throw new Error(`no ${NET.native}/stablecoin pool quotes it`)
    const E = agent.s.ethUsd || 0
    const paid = units(leg.out, 18) * E
    const off = E > 0 ? 1 - paid / want : 1
    if (Math.abs(off) > 0.01) throw new Error(`the quote pays ${usd(paid)} of ${NET.native} for ${usd(want)}, ${(off * 100).toFixed(2)}% off the agent's price: refused`)
    const min = minOut(leg)
    const swap = await legTxs(leg, me, `change ${usd(want)} of dollars into ${NET.native}`)
    const wrap = (wei: bigint): Tx => ({ to: ADDR.weth as Address, value: wei, label: `wrap ${units(wei, 18).toFixed(6)} ${NET.native}`, data: encodeFunctionData({ abi: wethAbi, functionName: 'deposit' }) })
    const plan = { usd: want, quoteEth: units(leg.out, 18), quoteUsd: paid, leastEth: units(min, 18), pool: leg.pool, feePct: leg.fee / 1e4 }
    if (!send) {
      const txs = [...swap, wrap(min)]
      const sim = await simulate(me, txs)
      return { sent: false, plan, simulated: txs.map((t, i) => ({ step: t.label, ok: sim[i]?.status ?? false, error: sim[i]?.error })), note: 'Add "send": true to do it (an owner action: ADMIN_OWNER_ACTIONS=on).' }
    }
    if (!isLive()) throw new Error('the agent is not live: nothing can be sent')
    // the swap first; then exactly the native coin it paid is wrapped (never the wallet's own)
    const r = await this.locked(async () => {
      const w0 = await this.bal(ADDR.weth, me)
      const n0 = await pub.getBalance({ address: me })
      const a = await new Exec(0n).step(swap)
      if (!a.ok) return { ok: false, error: a.error, hashes: a.hashes, gasWei: a.gasWei, got: 0n }
      const paidIn = pos0((await pub.getBalance({ address: me })) - n0 + a.gasWei)
      const b = paidIn > 0n ? await new Exec(0n).step([wrap(paidIn)]) : { ok: false, error: 'the swap paid nothing', hashes: [], gasWei: 0n }
      const got = pos0((await this.bal(ADDR.weth, me)) - w0)
      return { ok: b.ok, error: b.ok ? undefined : `swapped, but the wrap failed: ${b.error} (the ${NET.native} stays in the wallet)`, hashes: [...a.hashes, ...b.hashes], gasWei: a.gasWei + b.gasWei, got }
    })
    if (!r) return { ok: false, error: 'the agent is busy; try again in a minute' }
    return { ok: r.ok, error: r.error, plan, wethGot: units(r.got, 18), wethGotUsd: units(r.got, 18) * E, gasUsd: this.gasWeiUsd(r.gasWei), txs: r.hashes.map((h) => `${NET.explorer}/tx/${h}`) }
  }

  /** ownLpClose / ownLpPause: brakes, always allowed, on one position, an entry, or "all". */
  private async brake(act: 'close' | 'pause', id: string, why: string | undefined, send: boolean) {
    const list = this.open().filter((p) => id === 'all' || p.id === id || p.entryId === id)
    if (!list.length) throw new Error(`nothing open for "${id}"`)
    const text = why ?? (act === 'close' ? 'An owner closed it.' : 'an owner paused it')
    if (!send) return { sent: false, plan: list.map((p) => ({ id: p.id, pair: this.entryOf(p)?.pair, paper: p.paper, step: act === 'close' ? 'collect, take the range out, sell the other coin back to the book coin' : 'collect and take the range out; the coins wait beside it' })), note: 'Add "send": true; brakes need no second key.' }
    for (const p of list) {
      if (act === 'close') p.closeAsked = text
      else p.pauseAsked = text
    }
    setTimeout(() => void this.loop(), 0)
    return { asked: list.map((p) => p.id), note: `It is done at the next round, within a minute${act === 'close' ? '; every coin comes back to the treasury' : ''}.` }
  }

  /** ownLpApprove: the owners' go for one exact position (pair, pool or pool to create, capital, range).
   *  args: { id } for a known entry, or { entry: {...} } for a new one; paperOnlyOverride lifts paper-only. */
  private async approve(args: Record<string, unknown>, send: boolean) {
    let e = this.entry(String(args.id ?? ''))
    let added: Entry | undefined
    if (args.entry && typeof args.entry === 'object') {
      // the coins' decimals come from the chain (a USDG pair priced with 18 decimals would be off by 10^12)
      const given = args.entry as Record<string, unknown>
      added = await withDecimals(validEntry(given))
      const gp = (given.pool ?? {}) as Record<string, unknown>
      for (const [k, d] of [['d0', added.pool.d0], ['d1', added.pool.d1]] as const) {
        if (gp[k] !== undefined && Number(gp[k]) !== d) throw new Error(`entry.pool.${k}: the token has ${d} decimals on chain, not ${String(gp[k])}`)
      }
      e = added
    }
    if (!e) throw new Error(`no entry "${String(args.id ?? '')}"; give { id } of a known entry or { entry: {...} } for a new one`)
    const g = gate({ action: 'approve', mode: this.mode, entry: e, agentLive: isLive() })
    if (!g.ok) throw new Error(g.why)
    const live = !e.paperOnly || args.paperOnlyOverride === true
    const a: Approval = { key: approvalKey(e), at: Date.now(), capUsd: e.capUsd, halfTicks: e.halfTicks, create: !!e.create, live }
    const what = { pair: e.pair, chain: e.chain, pool: e.pool.id, venue: e.pool.venue, feePct: e.pool.fee / 1e4, capUsd: e.capUsd, range: `±${e.halfTicks} ticks (±${(widthOf(e.halfTicks) * 100).toFixed(1)}%)`, create: e.create ? { reference: e.create.ref, reason: e.create.reason } : null, live }
    // an open live position keeps the pool it opened in; its entry is not changed under it
    if (added && this.liveHeld().some((p) => p.entryId === added!.id) && approvalKey(added) !== approvalKey(this.entry(added.id) ?? added)) throw new Error(`a live ${added.pair} position of "${added.id}" is open: close it before changing its entry`)
    if (!send) return { sent: false, approves: what, note: 'Add "send": true to approve exactly this (an owner action). Opening is a separate step (ownLpOpen or ownLpCreatePool).' }
    if (added) this.book.added = [...this.book.added.filter((x) => x.id !== added!.id), added]
    this.book.approvals[e.id] = a
    this.save()
    return { approved: what, at: new Date(a.at).toISOString() }
  }

  /** What it would do now for an entry: caps and size, the route and gap, the range; sends nothing. */
  async plan(e: Entry, action: OwnLpAction = 'plan') {
    if (e.create && (action === 'createPool' || action === 'plan')) return this.createLive(e, undefined, false).catch((err) => ({ error: errText(err) }))
    const { st, tl, tu, size } = await this.sizeOf(e, !this.liveOn())
    const share = st.exists ? this.otherShare(e, st.sqrtP, tl, tu) : 0
    const [u0, u1] = st.exists ? this.prices(e.pool, st.sqrtP) : [0, 0]
    const bookIs0 = this.isBook0(e)
    const usdIn = size.size || e.capUsd
    const spend = st.exists ? BigInt(Math.floor(((usdIn * share) / ((bookIs0 ? u0 : u1) || 1)) * 10 ** (bookIs0 ? e.pool.d0 : e.pool.d1))) : 0n
    const b = spend > 0n ? await bestLeg(e, bookIs0 ? e.pool.token0 : e.pool.token1, spend, { from: treasury?.address, forEntry: true }).catch((err) => ({ leg: undefined, why: errText(err), quotes: [] as Leg[] })) : null
    const ctx = this.ctx.pools[e.pool.id.toLowerCase()]
    return {
      action,
      mode: this.mode,
      pair: e.pair,
      pool: e.pool.id,
      approved: this.book.approvals[e.id] ? { ...this.book.approvals[e.id], current: this.book.approvals[e.id].key === approvalKey(e) } : null,
      size: { usd: size.size, why: size.why ?? null, caps: finiteCaps(size.caps) },
      range: { tickLower: tl, tickUpper: tu, halfWidthPct: widthOf(e.halfTicks) * 100 },
      entrySwap: b ? (b.leg ? { venue: b.leg.venue, feePct: b.leg.fee / 1e4, inUsd: usdIn * share, quotedBy: b.leg.quotedBy, costPct: (b.leg.costBps ?? 0) / 100, maxCostPct: (b.leg.capBps ?? 0) / 100 } : { refused: b.why }) : null,
      protocolFeeCut: st.exists ? { lpFeePips: st.lpFee, protocolFee: st.protocolFee, lpKeepsPips: [true, false].map((z) => Math.round(lpFeePips(e.pool.venue, e.pool.venue === 'v4' ? v4SwapFee(st.lpFee, z ? st.protocolFee & 0xfff : (st.protocolFee >> 12) & 0xfff) : st.lpFee, st.protocolFee, z))) } : null,
      volume24hUsd: ctx?.volume24hUsd ?? null,
      realVolume24hUsd: ctx?.realVolume24hUsd ?? null,
      volumeFloorUsd: volumeFloorUsd(e, ctx?.replay),
      replay: ctx?.replay ?? null,
    }
  }

  // ------------------------------------------------------------------ accounting and view

  /** Live positions still open, for the worker's report of positions with no stop running (server/alerts.ts). */
  heldLive(): HeldLive[] {
    return this.liveHeld().map((p) => ({ label: `${this.entryOf(p)?.pair ?? p.entryId} own liquidity (${p.id})`, usd: p.depositUsd }))
  }

  /** Live v4 NFTs, so the agent's check of the treasury's NFTs counts them (v3 NFTs live in the NFPM). */
  v4NftIds() {
    return this.open().filter((p) => !p.paper && p.venue === 'v4' && p.tokenId).map((p) => p.tokenId!)
  }

  /** What the treasury's value must add for the live positions: the ranges, fees owed and coins beside
   *  them that the wallet does not count already (the stablecoin, WETH and the native coin it does). */
  treasuryUsd() {
    let s = 0
    for (const p of this.liveHeld()) {
      if (!p.last) continue
      const e = this.entryOf(p)
      if (!e) continue
      const counted = (t: string) => t.toLowerCase() === ADDR.stable.toLowerCase() || t.toLowerCase() === ADDR.weth.toLowerCase() || isNative(t)
      const spareCounted = (counted(e.pool.token0) ? units(BigInt(p.spare0), e.pool.d0) * p.last.u0 : 0) + (counted(e.pool.token1) ? units(BigInt(p.spare1), e.pool.d1) * p.last.u1 : 0)
      s += Math.max(0, p.last.principalUsd + p.last.owedUsd - spareCounted)
    }
    return s
  }

  /** For the burn (propProfit.ts): live positions only, whatever OWNLP_MODE is now (fees collected while
   *  paper or off still reach the burn); paper earns nothing to burn. */
  profitBook() {
    const live = this.book.positions.filter((p) => !p.paper)
    if (!live.length) return null
    // with no live position open, what remains goes to the burn whatever its size
    return { ...bookOf(live.map((p) => ({ ...this.marks(p), feesToNativeUsd: p.feesToNativeUsd, swapCostUsd: p.swapCostUsd })), this.book.liveStartedAt ?? this.book.startedAt), idle: live.every((p) => p.status === 'closed') }
  }

  view() {
    if (this.mode === 'off' && !this.book.positions.length) return null
    const t = Date.now()
    const rows = this.book.positions.filter((p) => p.status !== 'closed' || t - (p.closedAt ?? 0) < 7 * DAY).map((p) => {
      const e = this.entryOf(p)
      const m = this.marks(p)
      const b = breakdown(m)
      const days = Math.max(1 / 24, ((p.closedAt ?? t) - p.openedAt) / DAY)
      const price = (tick: number) => {
        if (!e || !p.last) return null
        const P = 1.0001 ** tick * 10 ** (e.pool.d0 - e.pool.d1)
        // dollars per the non-book coin at that tick
        const stableOr0 = e.pool.token0.toLowerCase() === ADDR.stable.toLowerCase() || isNative(e.pool.token0) || e.pool.token0.toLowerCase() === ADDR.weth.toLowerCase()
        return stableOr0 ? (P > 0 ? p.last.u0 / P : null) : p.last.u1 * P
      }
      const lo = price(p.tickLower)
      const hi = price(p.tickUpper)
      // entry, re-entry and exit swaps cost real money that holding would not have: counted in the net
      const net = b.netVsHoldUsd - p.swapCostUsd
      return {
        id: p.id,
        entryId: p.entryId,
        pair: e?.pair ?? p.entryId,
        pool: e?.pool.id ?? '',
        venue: p.venue,
        feePct: (e?.pool.fee ?? 0) / 1e4,
        category: e?.category ?? 'crypto',
        paper: p.paper,
        status: p.status,
        depositUsd: p.depositUsd,
        worthUsd: p.status === 'closed' ? (p.exit?.usd ?? 0) : m.principalUsd + m.feesOwedUsd,
        feesUsd: b.feesUsd,
        gasUsd: b.gasUsd,
        ilUsd: b.ilUsd,
        swapCostUsd: p.swapCostUsd,
        netVsHoldUsd: net,
        netUsd: b.netUsd,
        perDay: { feesUsd: b.feesUsd / days, gasUsd: b.gasUsd / days, ilUsd: b.ilUsd / days, netUsd: net / days, netAprPct: p.depositUsd ? ((net / days) / p.depositUsd) * 36_500 : 0 },
        inRange: p.status === 'active' ? (p.last?.inRange ?? null) : null,
        outSince: p.outSince ?? null,
        rangeLoUsd: lo !== null && hi !== null ? Math.min(lo, hi) : null,
        rangeHiUsd: lo !== null && hi !== null ? Math.max(lo, hi) : null,
        priceUsd: p.last?.priceUsd ?? null,
        halfWidthPct: e ? widthOf(e.halfTicks) * 100 : null,
        rebalances: p.rebalances,
        openedAt: p.openedAt,
        closedAt: p.closedAt ?? null,
        why: p.closeReason ?? p.pauseReason ?? null,
        /** A send the books wait on (no receipt yet, or cut short by a restart), or an open under way. */
        pending: p.inFlight ? `${p.inFlight.label}: ${p.inFlight.unsettled ? 'sent, waiting for its receipt' : 'being sent'}` : p.opening ? 'opening' : null,
        tokenId: p.tokenId ?? null,
        txs: p.txs.slice(-6).map((h) => `${NET.explorer}/tx/${h}`),
        log: p.log.slice(-8).reverse(),
      }
    })
    return {
      chain: CONFIG.chain as string,
      mode: this.mode,
      live: this.liveOn(),
      status: this.status,
      reason: this.reason,
      error: this.error,
      startedAt: this.book.liveStartedAt ?? this.book.startedAt,
      toBurnUsd: 0,
      poolIds: this.poolIds(),
      entries: this.entries().map((e) => ({ id: e.id, pair: e.pair, pool: e.pool.id, venue: e.pool.venue, token0: e.pool.token0, token1: e.pool.token1, fee: e.pool.fee, tickSpacing: e.pool.tickSpacing, halfTicks: e.halfTicks, feePct: e.pool.fee / 1e4, capUsd: e.capUsd, halfWidthPct: widthOf(e.halfTicks) * 100, create: !!e.create, paperOnly: !!e.paperOnly, approved: !!this.book.approvals[e.id] && this.book.approvals[e.id].key === approvalKey(e), approvedLive: !!this.book.approvals[e.id]?.live, note: e.note ?? null, waiting: this.waiting.get(e.id) ?? null })),
      alerts: this.book.alerts.slice(-5).reverse(),
      positions: rows,
    }
  }

  private load(): Book {
    const fresh: Book = { version: 1, startedAt: Date.now(), seq: 0, positions: [], approvals: {}, added: [], alerts: [] }
    try {
      return { ...fresh, ...(JSON.parse(readFileSync(this.file, 'utf8')) as Book) }
    } catch {
      return fresh
    }
  }

  private save() {
    try {
      mkdirSync(CONFIG.dataDir, { recursive: true })
      writeFileSync(`${this.file}.tmp`, JSON.stringify(this.book))
      renameSync(`${this.file}.tmp`, this.file)
    } catch (e) {
      this.error = `could not save the book: ${errText(e)}`
    }
  }
}

/** Caps for an owner's plan: a cap that does not apply (the wallet on paper, the pool share of a pool to
 *  create) is Infinity, which JSON would show as null; it is left out. */
const finiteCaps = (caps: Record<string, number>) => Object.fromEntries(Object.entries(caps).filter(([, v]) => Number.isFinite(v)))

const sameCoinLoose = (a: string, b: string) => {
  const w = ADDR.weth.toLowerCase()
  const n = (x: string) => (isNative(x) ? w : x.toLowerCase())
  return n(a) === n(b)
}

const isAddr = (v: unknown): v is string => typeof v === 'string' && /^0x[0-9a-fA-F]{40}$/.test(v)

/** An owner's new entry, checked: a hookless pool by address, a stable or native side, a sane range and capital. */
export function validEntry(x: Record<string, unknown>): Entry {
  const pool = x.pool as Record<string, unknown> | undefined
  if (typeof x.id !== 'string' || !/^[a-z0-9-]{3,40}$/.test(x.id)) throw new Error('entry.id: 3-40 lower-case letters, digits or dashes')
  if (!pool || (pool.venue !== 'v3' && pool.venue !== 'v4')) throw new Error('entry.pool.venue must be v3 or v4')
  if (!isAddr(pool.token0) || !isAddr(pool.token1) || pool.token0.toLowerCase() >= pool.token1.toLowerCase()) throw new Error('entry.pool.token0 < token1, both addresses')
  const fee = Number(pool.fee)
  const ts = Number(pool.tickSpacing)
  if (!Number.isInteger(fee) || fee <= 0 || fee >= 100_000 || !Number.isInteger(ts) || ts <= 0) throw new Error('entry.pool.fee and tickSpacing must be positive integers')
  const hooks = typeof pool.hooks === 'string' ? pool.hooks : '0x0000000000000000000000000000000000000000'
  if (!/^0x0{40}$/i.test(hooks)) throw new Error('Phase 1 pools have no hook')
  const known = (a: string) => a.toLowerCase() === ADDR.stable.toLowerCase() || a.toLowerCase() === ADDR.weth.toLowerCase() || /^0x0{40}$/.test(a)
  if (!known(pool.token0) && !known(pool.token1)) throw new Error('one side of the pool must be the stablecoin, WETH or the native coin (its dollar price)')
  if (pool.venue === 'v3' && !V3.nfpm) throw new Error(`no Uniswap v3 position manager known on ${NET.name}`)
  const capUsd = Number(x.capUsd)
  if (!(capUsd >= BOOK.minUsd && capUsd <= 5_000)) throw new Error(`entry.capUsd between $${BOOK.minUsd} and $5,000`)
  const halfTicks = Number(x.halfTicks)
  if (!Number.isInteger(halfTicks) || halfTicks < ts || halfTicks % ts !== 0) throw new Error('entry.halfTicks: a multiple of the tick spacing')
  const spec: PoolSpec = { venue: pool.venue, id: String(pool.id ?? '').toLowerCase(), token0: pool.token0.toLowerCase(), token1: pool.token1.toLowerCase(), fee, tickSpacing: ts, hooks: '0x0000000000000000000000000000000000000000', d0: Number(pool.d0 ?? 18), d1: Number(pool.d1 ?? 18) }
  if (spec.venue === 'v4' && !v4IdMatches(spec)) throw new Error('entry.pool.id does not match its key (currency0, currency1, fee, tickSpacing, no hook)')
  if (spec.venue === 'v3' && !isAddr(spec.id)) throw new Error('entry.pool.id: the v3 pool address (for a pool to create, the factory address it will have is checked on creation)')
  const create = x.create as Record<string, unknown> | undefined
  const ref = Array.isArray(create?.ref)
    ? (create!.ref as Record<string, unknown>[]).map((h) => {
        const k = h.key as Record<string, unknown> | undefined
        const venue = h.venue === 'v3' ? ('v3' as const) : ('v4' as const)
        // a v4 id alone does not say which coins it trades: the key lets the reference be checked
        if (venue === 'v4' && !(k && Number.isInteger(Number(k.fee)) && Number.isInteger(Number(k.tickSpacing)))) throw new Error('entry.create.ref: a v4 hop needs its key { fee, tickSpacing, hooks }')
        const hop = { venue, pool: String(h.pool), from: String(h.from).toLowerCase(), to: String(h.to).toLowerCase(), key: venue === 'v4' ? { fee: Number(k!.fee), tickSpacing: Number(k!.tickSpacing), hooks: (isAddr(k!.hooks) ? k!.hooks : '0x0000000000000000000000000000000000000000').toLowerCase() } : undefined }
        if (hop.key) {
          // the reference may have a hook (the $RATCHET launch pool does); its id must be its coins' and key's
          const [c0, c1] = hop.from < hop.to ? [hop.from, hop.to] : [hop.to, hop.from]
          const id = poolId({ currency0: c0 as Address, currency1: c1 as Address, fee: hop.key.fee, tickSpacing: hop.key.tickSpacing, hooks: hop.key.hooks as Address })
          if (id.toLowerCase() !== hop.pool.toLowerCase()) throw new Error(`entry.create.ref: ${hop.pool} is not the pool its key names for ${hop.from}/${hop.to} (${id})`)
        }
        return hop
      })
    : undefined
  return {
    id: x.id,
    chain: CONFIG.chain as Entry['chain'],
    pair: typeof x.pair === 'string' ? x.pair.slice(0, 40) : x.id,
    pool: spec,
    create: create && ref?.length ? { ref, maxDeviationBps: Math.min(200, Number(create.maxDeviationBps) || 50), reason: String(create.reason ?? 'new pool').slice(0, 200) } : undefined,
    book: x.book === 'eth' ? 'eth' : 'usd',
    category: x.category === 'stock' ? 'stock' : x.category === 'ratchet' ? 'ratchet' : 'crypto',
    capUsd,
    halfTicks,
    routes: Array.isArray(x.routes) ? (x.routes as Record<string, unknown>[]).map((r) => ({ venue: r.venue === 'v3' ? ('v3' as const) : ('v4' as const), fee: Number(r.fee), tickSpacing: r.tickSpacing !== undefined ? Number(r.tickSpacing) : undefined })) : [],
    // the owners' rule: an entry's cost at most the pool's fee + 0.3%; an entry may ask for less, never more
    maxEntryGapBps: askedEntryGapBps(x.maxEntryGapBps),
    ownerEntryGapBps: ownerGapBps(x.ownerEntryGapBps),
    recentre: { afterOutH: 12, k: 2 },
    pauseOutH: Number(x.pauseOutH) === 12 ? 12 : 24,
    reenterAfterH: 24,
    volumeFloorUsd: Number(x.volumeFloorUsd) || undefined,
    backtestNetUsdPerDay: Number(x.backtestNetUsdPerDay) || undefined,
    paperOnly: x.paperOnly === true,
    note: typeof x.note === 'string' ? x.note.slice(0, 200) : undefined,
  }
}

/** Decimals for an owner's new entry are read on chain when not given. */
export async function withDecimals(e: Entry): Promise<Entry> {
  return { ...e, pool: { ...e.pool, d0: await decimalsOf(e.pool.token0), d1: await decimalsOf(e.pool.token1) } }
}

export type OwnLpView = NonNullable<ReturnType<OwnLp['view']>>
export type { Tx }
