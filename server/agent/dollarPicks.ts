// Dollar picks: Ratchet Picks whose pool pairs a token with the chain's stablecoin and holds no
// native coin (SPY/USDG on Robinhood Chain). The agent keeps its books in the native coin, so these
// are held by a book of their own, in dollars, beside it: same treasury, same wallet, the same rule
// for which picks qualify (the replay of real swaps says provide, with high confidence, a range
// narrower than full that beat holding even on its bad days).
//
// Money: the treasury's stablecoin first; native coin above DOLLAR_PICKS_KEEP_NATIVE_PCT of the
// treasury may be changed into dollars too, so gas, the prop AMM's operator and new launches always
// keep their share. Every transaction is simulated right before it is signed (trader.ts Exec), and
// the agent's lock is held for the whole plan, so the agent and this book never race for a nonce.
//
// The range: the replay judges each range over day-long windows, so a range with no re-centre rule
// is set again once it is a day old and has left the price; a pick with a rule follows its rule.
// Exits: the pick turns to avoid, the position falls 10% under the dollars put in, or an owner asks.
// Exits come before a re-centre every round (dollarRules.ts dollarStep), so a re-centre that keeps
// failing never keeps a position past its stop loss; a stop loss also alerts the owners (stopAlert).
// An owner's close shuts the pair, in every pool of it, until an owner allows it again (dollarAllow).
// DOLLAR_PICKS=off and AGENT_PICKS=off stop new picks only: open ones keep their exits and stop loss.
// Fees go to the burn as the agent's do: each hour the treasury sets the same amount of the native
// coin aside for the buyback (propProfit.ts), and the position keeps its coins.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { decodeEventLog, parseEther, toHex, type Address, type Hex } from 'viem'
import { publicPool } from '../propamm/admin.ts'
import { PROP } from '../propamm/config.ts'
import { addOtherFees, agent, otherFeesCounted, otherNativeReserved, stopAlert } from './agent.ts'
import { ADDR, NET, erc20Abi, positionManagerAbi, pub, stateViewAbi, treasury } from './chain.ts'
import { CONFIG } from './config.ts'
import { DOLLAR, allowMatches, dollarStep, dollarWanted, funding, migrateClosed, ownerBlocked, recentreDue, tokenShare, tokenUsd, toCurrencies, toSides, type ClosedPairs } from './dollarRules.ts'
import { amountsFor, feesOwed, liquidityForAmounts, sqrtAtTick, toRaw, units } from './math.ts'
import { toDollarFeed, type DollarFeed, type PickSpec } from './pickFeed.ts'
import { Exec, errText, isLive, pickTicks, settleUnsettled } from './trader.ts'
import type { HeldLive } from '../alerts.ts'
import { approvalTxs, burnTx, mintTx, quoteExactIn, slot0, swapTx, type PoolKey, type SimCall, type Tx } from './v4.ts'

// ------------------------------------------------------------------ the book

export interface DollarPos {
  id: string
  pair: string
  poolId: Hex
  key: PoolKey
  token: Address
  symbol: string
  decimals: number
  stableDecimals: number
  tokenIs0: boolean
  spec: PickSpec
  edgePct: number
  beatHold: number
  days: number
  status: 'active' | 'exited'
  openedAt: number
  closedAt?: number
  exitReason?: string
  /** Set by an owner's dollarExit: the next round takes it out. */
  exitAsked?: string
  tokenId?: string
  tickLower: number
  tickUpper: number
  liquidity: string
  fg0: string
  fg1: string
  /** When the current range was set. */
  rangeAt: number
  outSince?: number
  /** Dollars that left the wallet for this position. */
  depositUsd: number
  /** The coins it held once in place (whole units), to judge it against simply holding them. */
  hold: { token: number; stable: number }
  /** Coins kept beside the range (raw): what a mint did not take. They are the position's. */
  spareToken: string
  spareStable: string
  /** Fees taken out of the range so far (folded back in at each re-centre), dollars at the time. */
  feesUsd: number
  gasUsd: number
  rebalances: number
  exitUsd?: number
  last?: { at: number; tick: number; tokenUsd: number; valueUsd: number; owedUsd: number; inRange: boolean }
  txs: string[]
  log: { t: number; text: string; tx?: string }[]
}

/** A mint that was sent but whose receipt never came: its NFT is looked for once the send settles. */
interface Pending {
  at: number
  nextId: string
  liquidity: string
  pos: DollarPos
}

/** A token this book has traded. Only what the wallet holds past `baseline` (its balance before the
 *  first entry) and past the open positions' own spare coins is ever sold as a leftover: coins the
 *  treasury held for any other reason are never touched. */
interface Traded { token: Address; key: PoolKey; tokenIs0: boolean; symbol: string; decimals: number; baseline: string; tries: number; nextTry: number; lastError?: string; leftover?: string }

interface Book {
  version: 1
  startedAt: number
  seq: number
  positions: DollarPos[]
  pending?: Pending
  traded: Record<string, Traded>
  /** Pairs an owner took the book out of, by the token beside the dollars (dollarRules.ts): no pool of
   *  the pair is opened again until an owner allows it back with dollarAllow, so a close frees the
   *  dollars instead of re-buying the same pair in another pool. */
  closedPairs?: ClosedPairs
  /** Books written before a close shut the whole pair kept the closed pool ids (lower case -> when).
   *  Each becomes its pair's block once its pair is known (migrateClosed); until then it shuts its pool. */
  ownerClosed?: Record<string, number>
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const usd = (x: number) => `$${x.toFixed(2)}`
const slip = (q: bigint, pct: number) => (q * BigInt(Math.round((100 - pct) * 100))) / 10_000n
const min = (a: bigint, b: bigint) => (a < b ? a : b)
const pos0 = (x: bigint) => (x > 0n ? x : 0n)
const bal = (token: Address, who: Address) => pub.readContract({ address: token, abi: erc20Abi, functionName: 'balanceOf', args: [who] }) as Promise<bigint>
const scaleSqrt = (sqrtP: bigint, f: number) => (sqrtP * BigInt(Math.round(f * 1e12))) / 1_000_000_000_000n

function mintedIds(calls: SimCall[], to: Address) {
  const ids: bigint[] = []
  for (const c of calls) {
    for (const l of c.logs) {
      if (l.address.toLowerCase() !== ADDR.positionManager.toLowerCase() || l.topics.length !== 4) continue
      try {
        const ev = decodeEventLog({ abi: positionManagerAbi, data: l.data, topics: l.topics as [Hex, ...Hex[]] })
        const a = ev.args as { from: Address; to: Address; id: bigint }
        if (ev.eventName === 'Transfer' && /^0x0{40}$/i.test(a.from) && a.to.toLowerCase() === to.toLowerCase()) ids.push(a.id)
      } catch {} // another event of the PositionManager
    }
  }
  return ids
}

async function feeGrowthLast(p: { poolId: Hex; tickLower: number; tickUpper: number; tokenId?: string }) {
  if (!p.tokenId) return pub.readContract({ address: ADDR.stateView, abi: stateViewAbi, functionName: 'getFeeGrowthInside', args: [p.poolId, p.tickLower, p.tickUpper] })
  const r = await pub.readContract({ address: ADDR.stateView, abi: stateViewAbi, functionName: 'getPositionInfo', args: [p.poolId, ADDR.positionManager, p.tickLower, p.tickUpper, toHex(BigInt(p.tokenId), { size: 32 })] })
  return [r[1], r[2]] as const
}

type Meta = Pick<DollarPos, 'pair' | 'poolId' | 'key' | 'token' | 'symbol' | 'decimals' | 'stableDecimals' | 'tokenIs0'>

interface Placed {
  ok: boolean
  error?: string
  /** The step that failed: a mint sent without a receipt may still land. */
  stage?: 'swap' | 'mint' | 'check'
  /** Sent, outcome unknown: nothing else is sent until it settles. */
  unsettled?: boolean
  tokenId?: string
  tickLower: number
  tickUpper: number
  liquidity: bigint
  /** Coins in the range and beside it, raw. */
  inToken: bigint
  inStable: bigint
  spareToken: bigint
  spareStable: bigint
  price: number
  nextId?: bigint
  hashes: string[]
  gasWei: bigint
}

/** The stablecoin in the wallet that is another book's (the pool arbitrage's own), not to be spent here. */
let reservedStable: () => bigint = () => 0n
export function setReservedStable(read: () => bigint) {
  reservedStable = read
}

export class DollarPicks {
  /** New dollar picks: on wherever the agent provides to picks, except beside a pool arbitrage that
   *  trades the whole wallet's stablecoin (Elysium); on beside one with a book of its own, whose
   *  dollars it leaves alone (setReservedStable). DOLLAR_PICKS=off and AGENT_PICKS=off stop new picks
   *  only: open ones keep their exits, stop loss and re-centres, and leftovers are still sold. */
  readonly enabled: boolean
  status: 'off' | 'watching' | 'working' = 'off'
  reason = ''
  error: string | null = null
  private feeds: { at: number; list: DollarFeed[] } = { at: 0, list: [] }
  private book: Book
  private file = join(CONFIG.dataDir, 'dollar-picks.json')
  private timers: ReturnType<typeof setTimeout>[] = []
  private running = false
  private stopped = false
  private retry = new Map<string, number>()
  /** Positions whose pool could not be read this round: nothing is decided on an old reading. */
  private unread = new Set<string>()

  /** `entries` overrides the settings, for the rehearsals. */
  constructor(opts: { entries?: boolean } = {}) {
    this.enabled = opts.entries ?? (CONFIG.dollarPicks && CONFIG.picks && !(PROP.taker && !PROP.takerCapitalUsd))
    this.book = this.load()
  }

  /** Why no new dollar pick opens here, by the setting that says so. */
  private offWhy() {
    return !CONFIG.dollarPicks ? 'off (DOLLAR_PICKS=off)' : !CONFIG.picks ? 'off with the agent\'s picks (AGENT_PICKS=off)' : PROP.taker && !PROP.takerCapitalUsd ? 'off on a chain whose pool arbitrage trades the same dollars' : 'off'
  }

  /** Something to look after even with new picks off: an open position, a mint waiting to settle, or a
   *  token left to sell back into dollars. */
  private looksAfter() {
    return this.active().length > 0 || !!this.book.pending || Object.values(this.book.traded).some((t) => !!t.leftover)
  }

  /** The pick list as the hub sends it: every ready pick, sorted here into dollar picks. */
  setFeeds(raw: unknown[]) {
    const list = (raw ?? []).map((x) => toDollarFeed(x as Record<string, any>, NET.addr.stable)).filter((f): f is DollarFeed => !!f)
    this.feeds = { at: Date.now(), list }
  }

  /** For tests and rehearsals: a pick list as given. */
  setFeedList(list: DollarFeed[], at = Date.now()) {
    this.feeds = { at, list }
  }

  start(firstAfterMs = 90_000) {
    if (!this.enabled && !this.looksAfter()) {
      this.reason = this.offWhy()
      return
    }
    this.status = 'watching'
    // after the agent's first ticks have read the chain
    this.timers.push(setTimeout(() => void this.loop(), firstAfterMs))
    this.timers.push(setInterval(() => void this.loop(), DOLLAR.loopMs))
  }

  async stop() {
    this.stopped = true
    for (const t of this.timers) clearTimeout(t)
    this.timers = []
    for (let i = 0; this.running && i < 120; i++) await sleep(250)
    this.save()
  }

  /** One round: value the positions, take out or re-centre what must be, then maybe open one. With new
   *  picks off, the open positions are still looked after. */
  async loop() {
    if (this.running || this.stopped) return
    if (!this.enabled && !this.looksAfter()) {
      this.status = 'off'
      this.reason = this.offWhy()
      return
    }
    this.running = true
    try {
      if (!isLive()) {
        // nothing can be sent: the worker reports any open position as having no stop (/api/health)
        this.status = 'off'
        const n = this.active().length
        this.reason = `dollar picks trade real funds only, and the agent is not live${n ? `: ${n} open position${n > 1 ? 's have' : ' has'} no stop until it is` : ''}`
        return
      }
      if (this.book.pending) await this.locked(() => this.findPending())
      await this.value()
      this.countFees()
      await this.manage()
      await this.sweep()
      await this.maybeEnter()
      this.error = null
    } catch (e) {
      this.error = errText(e)
      console.error('[dollar picks]', this.error)
    } finally {
      this.running = false
      this.save()
    }
  }

  private active() {
    return this.book.positions.filter((p) => p.status === 'active')
  }

  /** The agent's lock, for a whole plan. Waits up to two minutes, else tries next round. */
  private async locked<T>(f: () => Promise<T>): Promise<T | undefined> {
    for (const end = Date.now() + 120_000; agent.busy && Date.now() < end; ) await sleep(250)
    if (agent.busy || this.stopped) return undefined
    agent.busy = true
    const was = this.status
    this.status = 'working'
    try {
      return await f()
    } finally {
      agent.busy = false
      this.status = was === 'off' ? 'off' : 'watching'
    }
  }

  private gasUsd(wei: bigint) {
    return (Number(wei) / 1e18) * (agent.s.ethUsd || 0)
  }

  private note(p: DollarPos, text: string, tx?: string) {
    p.log.push({ t: Date.now(), text, tx })
    if (p.log.length > 40) p.log.splice(0, p.log.length - 40)
    console.log(`[dollar picks] ${p.pair}: ${text}`)
  }

  // ------------------------------------------------------------------ reading

  private async value() {
    this.unread.clear()
    for (const p of this.active()) {
      try {
        await this.valueOne(p)
      } catch (e) {
        // one pool that cannot be read never holds back the other positions' exits and stops
        this.unread.add(p.id)
        console.error(`[dollar picks] ${p.pair}: could not read its pool this round: ${errText(e)}`)
      }
    }
  }

  private async valueOne(p: DollarPos) {
    const sl = await slot0(p.poolId)
    const px = tokenUsd(sl.sqrtP, p)
    const L = BigInt(p.liquidity)
    const [tok, st] = toSides(amountsFor(sl.sqrtP, p.tickLower, p.tickUpper, L), p.tokenIs0)
    const [g0, g1] = await pub.readContract({ address: ADDR.stateView, abi: stateViewAbi, functionName: 'getFeeGrowthInside', args: [p.poolId, p.tickLower, p.tickUpper] })
    const [ft, fs] = toSides([feesOwed(L, g0, BigInt(p.fg0)), feesOwed(L, g1, BigInt(p.fg1))], p.tokenIs0)
    const owedUsd = units(ft, p.decimals) * px + units(fs, p.stableDecimals)
    const valueUsd = units(tok + BigInt(p.spareToken), p.decimals) * px + units(st + BigInt(p.spareStable), p.stableDecimals)
    const inRange = p.tickLower <= sl.tick && sl.tick < p.tickUpper
    if (inRange) p.outSince = undefined
    else if (p.outSince === undefined) p.outSince = Date.now()
    p.last = { at: Date.now(), tick: sl.tick, tokenUsd: px, valueUsd, owedUsd, inRange }
  }

  /** Each position's fees in the agent's hourly fee totals (the site's 24-hour and all-time fees and its
   *  chart), each dollar once, closed positions included. The first time, what a position already took
   *  out goes in the hour it closed (an open one's, now). */
  private countFees() {
    if (agent.s.mode !== 'live' || !treasury || agent.s.wallet !== treasury.address.toLowerCase()) return
    for (const p of this.book.positions) {
      const key = `picks:${this.book.startedAt}:${p.id}`
      if (!otherFeesCounted(key)) addOtherFees(key, p.feesUsd, p.status === 'exited' ? (p.closedAt ?? Date.now()) : Date.now())
      addOtherFees(key, p.feesUsd + (p.status === 'active' ? (p.last?.owedUsd ?? 0) : 0))
    }
  }

  private worth(p: DollarPos) {
    if (p.status === 'exited') return p.exitUsd ?? 0
    return (p.last?.valueUsd ?? p.depositUsd) + (p.last?.owedUsd ?? 0)
  }

  private holdUsd(p: DollarPos) {
    const px = p.last?.tokenUsd ?? 0
    return p.hold.token * px + p.hold.stable
  }

  /** Dollars in the open positions, fees owed included, and in tokens waiting to be sold. */
  valueUsd() {
    let s = 0
    for (const p of this.active()) s += this.worth(p)
    for (const tr of Object.values(this.book.traded)) {
      if (!tr.leftover) continue
      const p = this.book.positions.find((x) => x.token.toLowerCase() === tr.token.toLowerCase() && x.last)
      s += units(BigInt(tr.leftover), tr.decimals) * (p?.last?.tokenUsd ?? 0)
    }
    return s
  }

  /** What the treasury's value must add for this book: the positions and leftovers, less the dollars
   *  kept beside the ranges, which sit in the wallet and are counted there already. */
  treasuryUsd() {
    const spare = this.active().reduce((s, p) => s + units(BigInt(p.spareStable), p.stableDecimals), 0)
    return Math.max(0, this.valueUsd() - spare)
  }

  /** Open positions, for the worker's report of positions with no stop running (server/alerts.ts). */
  heldLive(): HeldLive[] {
    return this.active().map((p) => ({ label: `${p.pair} dollar pick (${p.id})`, usd: p.depositUsd }))
  }

  /** The position NFTs this book holds, so the agent's check of the treasury's NFTs counts them. */
  nftIds() {
    return this.active().map((p) => p.tokenId).filter((x): x is string => !!x)
  }

  /** Raw coins of `token` this book keeps in the wallet beside its ranges (its spare token and dollars):
   *  another book must not spend them. */
  reservedOf(token: string): bigint {
    const t = token.toLowerCase()
    let s = 0n
    for (const p of this.active()) {
      if (p.token.toLowerCase() === t) s += BigInt(p.spareToken)
      if (ADDR.stable.toLowerCase() === t) s += BigInt(p.spareStable)
    }
    return s
  }

  /** Every fee earned, taken out or still owed: what goes to the burn. */
  /** Every pick the book ever held, open and closed: how many, how many closed ahead (fees in), and the
   *  principal's gain or loss after gas, fees aside (they go to the burn; they came back inside worth). */
  private bookTotals() {
    let principalUsd = 0
    let active = 0
    let closed = 0
    let closedAhead = 0
    for (const p of this.book.positions) {
      const worth = this.worth(p)
      const fees = p.feesUsd + (p.status === 'active' ? (p.last?.owedUsd ?? 0) : 0)
      principalUsd += worth - fees - p.depositUsd - p.gasUsd
      if (p.status === 'active') active++
      else {
        closed++
        if (worth - p.depositUsd - p.gasUsd > 0) closedAhead++
      }
    }
    return { opened: this.book.positions.length, active, closed, closedAhead, principalUsd }
  }

  feesEarnedUsd() {
    return this.book.positions.reduce((s, p) => s + p.feesUsd + (p.status === 'active' ? (p.last?.owedUsd ?? 0) : 0), 0)
  }

  // ------------------------------------------------------------------ decisions

  /** Exits first (an owner's, the pick turning to avoid, the stop loss), then a re-centre: a re-centre
   *  that keeps failing never keeps a position past its stop. A position whose pool could not be read
   *  this round waits for the next; one that fails does not stop the others. */
  private async manage() {
    const t = Date.now()
    const fresh = t - this.feeds.at < DOLLAR.feedFreshMs
    for (const p of this.active()) {
      if (!p.last || this.unread.has(p.id)) continue
      try {
        const f = fresh ? this.feeds.list.find((x) => x.poolId.toLowerCase() === p.poolId.toLowerCase()) : undefined
        const step = dollarStep({ exitAsked: p.exitAsked, worthUsd: this.worth(p), depositUsd: p.depositUsd, feed: f, recentreDue: recentreDue(p, t), paused: agent.s.paused })
        if (step?.act === 'exit') await this.locked(() => this.exit(p, step.why, step.stop))
        else if (step?.act === 'recentre') await this.locked(() => this.recentre(p, f))
      } catch (e) {
        this.note(p, `This round failed, tried again next round: ${errText(e)}`)
      }
    }
  }

  private async maybeEnter() {
    const t = Date.now()
    if (!this.enabled) {
      const n = this.active().length
      return void (this.reason = `${this.offWhy()}: no new dollar picks${n ? `; the ${n} open keep${n > 1 ? '' : 's'} its exits and stop loss` : ''}`)
    }
    if (agent.s.paused) return void (this.reason = 'the agent is paused: no new positions')
    if (agent.s.reconcile) return void (this.reason = 'the treasury\'s position NFTs and the books disagree: no new positions')
    if (this.book.pending) return void (this.reason = 'waiting for an earlier mint to settle')
    if (t - this.feeds.at >= DOLLAR.feedFreshMs) return void (this.reason = 'waiting for a fresh pick list')
    const held = new Set(this.active().map((p) => p.poolId.toLowerCase()))
    if (held.size >= DOLLAR.maxPositions) return void (this.reason = `${held.size} dollar picks open, the most allowed`)
    const f = this.feeds.list
      .filter(dollarWanted)
      .filter((x) => !held.has(x.poolId.toLowerCase()) && (this.retry.get(x.poolId.toLowerCase()) ?? 0) <= t)
      .filter((x) => !this.blocked(x))
      .sort((a, b) => (b.score ?? 0) - (a.score ?? 0))[0]
    if (!f) {
      const shut = [...new Set(this.feeds.list.filter((x) => this.blocked(x)).map((x) => x.pair))]
      if (shut.length && !held.size) return void (this.reason = `closed by an owner, not reopened in any of its pools until an owner allows it (dollarAllow): ${shut.join(', ')}`)
      const seen = this.feeds.list.map((x) => `${x.pair} ${x.verdict} (${x.confidence})`).join(', ')
      return void (this.reason = held.size ? 'holding; no other dollar pick qualifies' : `no dollar pick qualifies${seen ? `: ${seen}` : ''}`)
    }
    await this.locked(() => this.enter(f))
  }

  // ------------------------------------------------------------------ actions

  private async enter(f: DollarFeed) {
    const me = treasury!.address
    const E = agent.s.ethUsd
    if (!E) return void (this.reason = `waiting for the ${NET.native} price`)
    const [wei, stableRaw] = await Promise.all([pub.getBalance({ address: me }), bal(ADDR.stable, me)])
    // the native coin set aside for the buyback or kept by another book, and the dollars other positions
    // keep beside their range, are not free
    const nativeUsd = (Number(pos0(wei - BigInt(agent.s.feeEth) - otherNativeReserved())) / 1e18) * E
    const ownStable = this.active().reduce((s, p) => s + BigInt(p.spareStable), 0n)
    const stableUsd = units(pos0(stableRaw - ownStable - reservedStable()), f.stableDecimals)
    const agentUsd = agent.s.positionOrder.map((id) => agent.s.positions[id]).filter((p) => p?.status === 'active').reduce((s, p) => s + p.depositedUsd, 0)
    const equityUsd = nativeUsd + stableUsd + this.valueUsd() + agentUsd
    const fund = funding({ native: NET.native, stableUsd, nativeUsd, equityUsd, keepNativePct: CONFIG.dollarKeepNativePct, gasUsd: CONFIG.gasReserveEth * E + 3, maxUsd: Math.min(CONFIG.dollarPickMaxUsd, CONFIG.maxPositionUsd), minUsd: DOLLAR.minUsd })
    if (!fund.size) return void (this.reason = fund.why)
    const ex = new Exec(0n)
    const hashes: string[] = []
    let gasWei = 0n
    const failed = (error: string) => {
      this.retry.set(f.poolId.toLowerCase(), Date.now() + DOLLAR.retryMs)
      this.reason = `entry into ${f.pair} failed: ${error}; trying again in ${DOLLAR.retryMs / 60_000} min`
      console.error(`[dollar picks] ${this.reason}`)
    }
    const k = f.token.toLowerCase()
    if (!this.book.traded[k]) this.book.traded[k] = { token: f.token, key: f.key, tokenIs0: f.tokenIs0, symbol: f.symbol, decimals: f.decimals, baseline: (await bal(f.token, me)).toString(), tries: 0, nextTry: 0 }
    let budget = toRaw(fund.fromStable, f.stableDecimals)
    if (fund.fromNative >= 1) {
      const amt = parseEther((fund.fromNative / E).toFixed(18))
      const pool = await publicPool(amt)
      if (!pool) return failed(`no pool to change ${NET.native} into dollars`)
      const before = await bal(ADDR.stable, me)
      const r = await ex.step([{ ...swapTx(pool.key, true, amt, slip(pool.out, DOLLAR.slippagePct)), label: `change ${usd(fund.fromNative)} of ${NET.native} into dollars` }])
      hashes.push(...r.hashes)
      gasWei += r.gasWei
      if (!r.ok) return failed(r.error ?? 'the change into dollars failed')
      budget += pos0((await bal(ADDR.stable, me)) - before)
    }
    const o = await this.place(f, 0n, budget, f.spec!.width!, ex)
    hashes.push(...o.hashes)
    gasWei += o.gasWei
    const t = Date.now()
    const pos: DollarPos = {
      id: `d${++this.book.seq}`,
      pair: f.pair, poolId: f.poolId, key: f.key, token: f.token, symbol: f.symbol, decimals: f.decimals, stableDecimals: f.stableDecimals, tokenIs0: f.tokenIs0,
      spec: f.spec!, edgePct: f.edgePct ?? 0, beatHold: f.beatHold, days: f.days,
      status: 'active', openedAt: t,
      tokenId: o.tokenId, tickLower: o.tickLower, tickUpper: o.tickUpper, liquidity: o.liquidity.toString(), fg0: '0', fg1: '0', rangeAt: t,
      depositUsd: units(budget, f.stableDecimals),
      hold: { token: units(o.inToken + o.spareToken, f.decimals), stable: units(o.inStable + o.spareStable, f.stableDecimals) },
      spareToken: o.spareToken.toString(), spareStable: o.spareStable.toString(),
      feesUsd: 0, gasUsd: this.gasUsd(gasWei), rebalances: 0,
      txs: hashes, log: [],
    }
    if (o.unsettled && o.stage === 'mint') {
      // the mint may yet land: find its NFT once the send settles, then book the position
      this.book.pending = { at: t, nextId: String(o.nextId ?? 0n), liquidity: o.liquidity.toString(), pos }
      this.reason = `the mint for ${f.pair} was sent without a receipt yet: ${o.error}`
      return
    }
    if (!o.ok) {
      // whatever was bought goes back into dollars (now, or as a leftover once its send settles)
      if (o.spareToken > 0n) await this.sell(f, o.spareToken, ex)
      return failed(o.error ?? 'unknown error')
    }
    const [g0, g1] = await feeGrowthLast(pos)
    pos.fg0 = g0.toString()
    pos.fg1 = g1.toString()
    this.book.positions.push(pos)
    this.reason = ''
    this.note(pos, `Opened ${f.spec!.label} with ${usd(pos.depositUsd)}${fund.fromNative >= 1 ? ` (${usd(fund.fromNative)} of it changed from ${NET.native})` : ''}. Replayed on real swaps, this range beat holding on ${f.beatHold} of ${f.days} days, a median ${(f.edgePct ?? 0).toFixed(2)}% a day.`, hashes.at(-1))
  }

  /** Put coins on hand (raw) into a range around the price: only the difference to the range's mix
   *  is swapped, in the pick's own pool. Leftovers stay beside the range as the position's. */
  private async place(m: Meta, tokenIn: bigint, stableIn: bigint, width: number, ex: Exec): Promise<Placed> {
    const me = ex.from
    let sl = await slot0(m.poolId)
    const [tl, tu] = pickTicks(sl.tick, m.key.tickSpacing, width)
    const out: Placed = { ok: false, tickLower: tl, tickUpper: tu, liquidity: 0n, inToken: 0n, inStable: 0n, spareToken: tokenIn, spareStable: stableIn, price: tokenUsd(sl.sqrtP, m), hashes: [], gasWei: 0n }
    const fail = (error: string, stage: Placed['stage'], unsettled = false): Placed => ({ ...out, ok: false, error, stage, unsettled })
    let tok = tokenIn
    let st = stableIn
    let approvals: Tx[] = [...(await approvalTxs(ADDR.stable as Address, me)), ...(await approvalTxs(m.token, me))]
    const share = tokenShare(sl.sqrtP, tl, tu, m)
    const haveTok = units(tok, m.decimals) * out.price
    const haveSt = units(st, m.stableDecimals)
    const wantTok = share * (haveTok + haveSt)
    if (wantTok > haveTok * 1.002 + 0.01 && haveSt > 0.01) {
      const amountIn = min(toRaw(Math.min(wantTok - haveTok, haveSt), m.stableDecimals), st)
      const zeroForOne = !m.tokenIs0 // paying the stablecoin
      const q = await quoteExactIn(m.key, zeroForOne, amountIn)
      const before = await bal(m.token, me)
      const r = await ex.step([...approvals, { ...swapTx(m.key, zeroForOne, amountIn, slip(q, DOLLAR.slippagePct)), label: `buy ${usd(units(amountIn, m.stableDecimals))} of ${m.symbol}` }])
      out.hashes.push(...r.hashes)
      out.gasWei += r.gasWei
      if (!r.ok) return fail(r.error ?? 'the swap failed', 'swap', r.unsettled)
      approvals = []
      tok += pos0((await bal(m.token, me)) - before)
      st -= amountIn
    } else if (haveTok > wantTok * 1.002 + 0.01 && haveTok > 0) {
      const sell = (tok * BigInt(Math.round(((haveTok - wantTok) / haveTok) * 1_000_000))) / 1_000_000n
      const zeroForOne = m.tokenIs0 // paying the token
      const q = await quoteExactIn(m.key, zeroForOne, sell)
      const before = await bal(ADDR.stable as Address, me)
      const r = await ex.step([...approvals, { ...swapTx(m.key, zeroForOne, sell, slip(q, DOLLAR.slippagePct)), label: `sell ${m.symbol} for ${usd(units(q, m.stableDecimals))}` }])
      out.hashes.push(...r.hashes)
      out.gasWei += r.gasWei
      if (!r.ok) return fail(r.error ?? 'the swap failed', 'swap', r.unsettled)
      approvals = []
      st += pos0((await bal(ADDR.stable as Address, me)) - before)
      tok -= sell
    }
    out.spareToken = tok
    out.spareStable = st
    sl = await slot0(m.poolId)
    if (!(tl <= sl.tick && sl.tick < tu)) return fail('the price left the range while swapping', 'check')
    const [a0, a1] = toCurrencies(tok, st, m.tokenIs0)
    const L = (liquidityForAmounts(sl.sqrtP, tl, tu, a0, a1) * 995n) / 1000n
    if (L <= 0n) return fail('too little to put in the range', 'check')
    const need = amountsFor(sl.sqrtP, tl, tu, L)
    const max0 = min(need[0] + need[0] / 50n + 1n, a0)
    const max1 = min(need[1] + need[1] / 50n + 1n, a1)
    const [bt0, bs0] = await Promise.all([bal(m.token, me), bal(ADDR.stable as Address, me)])
    out.nextId = await pub.readContract({ address: ADDR.positionManager, abi: positionManagerAbi, functionName: 'nextTokenId' })
    out.liquidity = L
    const r2 = await ex.step([...approvals, { ...mintTx(m.key, [{ tickLower: tl, tickUpper: tu, liquidity: L, amount0Max: max0, amount1Max: max1 }], me), label: `put ${m.pair} in its range` }])
    out.hashes.push(...r2.hashes)
    out.gasWei += r2.gasWei
    if (!r2.ok) return fail(r2.error ?? 'the mint failed', 'mint', r2.unsettled)
    const [bt1, bs1] = await Promise.all([bal(m.token, me), bal(ADDR.stable as Address, me)])
    out.inToken = pos0(bt0 - bt1)
    out.inStable = pos0(bs0 - bs1)
    out.spareToken = pos0(tok - out.inToken)
    out.spareStable = pos0(st - out.inStable)
    out.tokenId = mintedIds(r2.calls, me)[0]?.toString()
    out.price = tokenUsd(sl.sqrtP, m)
    out.ok = true
    return out
  }

  /** Take a range out (principal and fees) into the wallet. */
  private async takeOut(p: DollarPos, ex: Exec) {
    const me = ex.from
    const sl = await slot0(p.poolId)
    const L = BigInt(p.liquidity)
    const x = DOLLAR.exitSlippagePct / 100
    // currency0 falls as the price rises and currency1 rises with it, so each minimum comes from the opposite edge
    const up = scaleSqrt(sl.sqrtP, Math.sqrt(1 + x))
    const down = scaleSqrt(sl.sqrtP, Math.sqrt(1 - x))
    const shave = (v: bigint) => (v * 999n) / 1000n
    const [g0, g1] = await pub.readContract({ address: ADDR.stateView, abi: stateViewAbi, functionName: 'getFeeGrowthInside', args: [p.poolId, p.tickLower, p.tickUpper] })
    const [ft, fs] = toSides([feesOwed(L, g0, BigInt(p.fg0)), feesOwed(L, g1, BigInt(p.fg1))], p.tokenIs0)
    const px = tokenUsd(sl.sqrtP, p)
    const feesUsd = units(ft, p.decimals) * px + units(fs, p.stableDecimals)
    const [bt0, bs0] = await Promise.all([bal(p.token, me), bal(ADDR.stable as Address, me)])
    const r = await ex.step([{ ...burnTx(p.key, [{ tokenId: BigInt(p.tokenId!), amount0Min: shave(amountsFor(up, p.tickLower, p.tickUpper, L)[0]), amount1Min: shave(amountsFor(down, p.tickLower, p.tickUpper, L)[1]) }], me), label: `take ${p.pair} out of its range` }])
    if (!r.ok) return { ok: false as const, error: r.error ?? 'the burn failed', unsettled: r.unsettled, hashes: r.hashes, gasWei: r.gasWei }
    const [bt1, bs1] = await Promise.all([bal(p.token, me), bal(ADDR.stable as Address, me)])
    return { ok: true as const, token: pos0(bt1 - bt0), stable: pos0(bs1 - bs0), feesUsd, price: px, hashes: r.hashes, gasWei: r.gasWei }
  }

  /** Sell a token for dollars in its pick's pool; what cannot be sold now waits as a leftover. */
  private async sell(m: { token: Address; key: PoolKey; tokenIs0: boolean; symbol: string; decimals: number }, amount: bigint, ex: Exec) {
    const me = ex.from
    const held = await bal(m.token, me)
    if (amount > held) amount = held
    if (amount <= 0n) return { ok: true, stable: 0n, hashes: [] as string[], gasWei: 0n }
    // what a failed sale leaves in the wallet is found and sold again by sweep()
    try {
      const q = await quoteExactIn(m.key, m.tokenIs0, amount)
      const before = await bal(ADDR.stable as Address, me)
      const r = await ex.step([...(await approvalTxs(m.token, me)), { ...swapTx(m.key, m.tokenIs0, amount, slip(q, DOLLAR.slippagePct)), label: `sell ${m.symbol} for ${usd(Number(q) / 10 ** NET.usd.stableDecimals)}` }])
      if (!r.ok) return { ok: false, stable: 0n, hashes: r.hashes, gasWei: r.gasWei, error: r.error ?? 'the sale failed' }
      return { ok: true, stable: pos0((await bal(ADDR.stable as Address, me)) - before), hashes: r.hashes, gasWei: r.gasWei }
    } catch (e) {
      return { ok: false, stable: 0n, hashes: [] as string[], gasWei: 0n, error: errText(e) }
    }
  }

  private async recentre(p: DollarPos, f?: DollarFeed) {
    if (f && dollarWanted(f) && f.spec) p.spec = f.spec
    const outMin = Math.round((Date.now() - (p.outSince ?? Date.now())) / 60_000)
    const ex = new Exec(0n)
    const c = await this.takeOut(p, ex)
    p.txs.push(...c.hashes)
    p.gasUsd += this.gasUsd(c.gasWei)
    if (!c.ok) {
      if (c.unsettled) this.note(p, `Re-centre sent, waiting for its receipt: ${c.error}`)
      else this.note(p, `Re-centre failed, will retry: ${c.error}`)
      return
    }
    p.feesUsd += c.feesUsd
    const tok = c.token + BigInt(p.spareToken)
    const st = c.stable + BigInt(p.spareStable)
    p.tokenId = undefined
    p.liquidity = '0'
    const o = await this.place(p, tok, st, p.spec.width!, ex)
    p.txs.push(...o.hashes)
    p.gasUsd += this.gasUsd(o.gasWei)
    if (!o.ok) {
      // the old range is out; what is on hand goes back into dollars and the pick closes
      p.spareToken = o.spareToken.toString()
      p.spareStable = o.spareStable.toString()
      return this.close(p, `Re-centre failed (${o.error}); left the pick in dollars.`, ex)
    }
    p.tokenId = o.tokenId
    p.tickLower = o.tickLower
    p.tickUpper = o.tickUpper
    p.liquidity = o.liquidity.toString()
    p.spareToken = o.spareToken.toString()
    p.spareStable = o.spareStable.toString()
    const [g0, g1] = await feeGrowthLast(p)
    p.fg0 = g0.toString()
    p.fg1 = g1.toString()
    p.rangeAt = Date.now()
    p.outSince = undefined
    p.rebalances++
    this.note(p, `Re-centred around ${usd(o.price)} (${p.spec.label}) after ${outMin} min out of range; ${usd(c.feesUsd)} of fees folded in.`, o.hashes.at(-1))
  }

  private async exit(p: DollarPos, why: string, stop = false) {
    const ex = new Exec(0n)
    if (p.tokenId) {
      const c = await this.takeOut(p, ex)
      p.txs.push(...c.hashes)
      p.gasUsd += this.gasUsd(c.gasWei)
      if (!c.ok) {
        this.note(p, `${c.unsettled ? 'Exit sent, waiting for its receipt' : 'Exit failed, will retry'}: ${c.error}`)
        return
      }
      p.feesUsd += c.feesUsd
      p.spareToken = (BigInt(p.spareToken) + c.token).toString()
      p.spareStable = (BigInt(p.spareStable) + c.stable).toString()
      p.tokenId = undefined
      p.liquidity = '0'
    }
    await this.close(p, why, ex)
    if (stop && p.status === 'exited') {
      const pnl = (p.exitUsd ?? 0) - p.depositUsd - p.gasUsd
      stopAlert({ title: `Stop loss closed the ${p.pair} dollar pick`, detail: `${why} ${usd(p.exitUsd ?? 0)} back of ${usd(p.depositUsd)} put in (${pnl >= 0 ? '+' : '−'}${usd(Math.abs(pnl))} after gas); the dollars stay in the treasury.`, tx: p.txs.at(-1) })
    }
  }

  /** The range is out: sell the position's token for dollars and book what came back. */
  private async close(p: DollarPos, why: string, ex: Exec) {
    const tok = BigInt(p.spareToken)
    let st = BigInt(p.spareStable)
    let leftUsd = 0
    if (tok > 0n) {
      const s = await this.sell(p, tok, ex)
      p.txs.push(...s.hashes)
      p.gasUsd += this.gasUsd(s.gasWei)
      if (s.ok) st += s.stable
      else leftUsd = units(tok, p.decimals) * (p.last?.tokenUsd ?? 0)
    }
    p.spareToken = '0'
    p.spareStable = '0'
    p.status = 'exited'
    p.closedAt = Date.now()
    p.exitReason = why
    p.exitAsked = undefined
    p.exitUsd = units(st, p.stableDecimals) + leftUsd
    const pnl = p.exitUsd - p.depositUsd - p.gasUsd
    this.note(p, `${why} ${usd(p.exitUsd)} back of ${usd(p.depositUsd)} put in (${pnl >= 0 ? '+' : '−'}${usd(Math.abs(pnl))} after gas; fees earned ${usd(p.feesUsd)}).${leftUsd ? ` ${p.symbol} worth ${usd(leftUsd)} could not be sold yet and is tried again each minute.` : ''}`, p.txs.at(-1))
  }

  /** Tokens a failed sale (or a late send) left in the wallet: sold for dollars, under the lock, with
   *  a growing wait between tries. Only what is past the baseline and the open positions' spare coins. */
  private async sweep() {
    if (this.book.pending) return
    for (const tr of Object.values(this.book.traded)) {
      const me = treasury!.address
      const held = await bal(tr.token, me)
      const own = this.active().filter((p) => p.token.toLowerCase() === tr.token.toLowerCase()).reduce((s, p) => s + BigInt(p.spareToken), 0n)
      const base = BigInt(tr.baseline)
      // coins the treasury sent away lower the baseline; nothing is ever sold below it
      if (held - own < base) tr.baseline = pos0(held - own).toString()
      const extra = pos0(held - own - BigInt(tr.baseline))
      const px = this.book.positions.find((p) => p.token.toLowerCase() === tr.token.toLowerCase() && p.last)?.last?.tokenUsd ?? 0
      if (units(extra, tr.decimals) * px < 0.5) {
        tr.leftover = undefined
        tr.tries = 0
        continue
      }
      tr.leftover = extra.toString()
      if (Date.now() < tr.nextTry) continue
      await this.locked(async () => {
        const s = await this.sell(tr, extra, new Exec(0n))
        if (s.ok) {
          console.log(`[dollar picks] sold ${tr.symbol} left in the wallet for ${usd(units(s.stable, NET.usd.stableDecimals))}`)
          tr.leftover = undefined
          tr.tries = 0
          tr.lastError = undefined
        } else {
          tr.tries++
          tr.lastError = s.error
          tr.nextTry = Date.now() + Math.min(60, 2 ** tr.tries) * 60_000
        }
      })
    }
  }

  /** A mint sent without a receipt: once every send has settled, look for its NFT. */
  private async findPending() {
    const pd = this.book.pending!
    const wait = await settleUnsettled()
    if (wait) return void (this.reason = wait)
    const me = treasury!.address.toLowerCase()
    const next = await pub.readContract({ address: ADDR.positionManager, abi: positionManagerAbi, functionName: 'nextTokenId' })
    let found: bigint | undefined
    for (let id = BigInt(pd.nextId); id < next && id < BigInt(pd.nextId) + 50n; id++) {
      const owner = await pub.readContract({ address: ADDR.positionManager, abi: positionManagerAbi, functionName: 'ownerOf', args: [id] }).catch(() => '')
      if (String(owner).toLowerCase() !== me) continue
      const L = await pub.readContract({ address: ADDR.positionManager, abi: positionManagerAbi, functionName: 'getPositionLiquidity', args: [id] }).catch(() => 0n)
      if (L.toString() === pd.liquidity && !this.book.positions.some((p) => p.tokenId === id.toString())) {
        found = id
        break
      }
    }
    const p = pd.pos
    this.book.pending = undefined
    if (found === undefined) {
      // the mint never landed: the coins are still in the wallet, and sweep() turns the token back into dollars
      console.log(`[dollar picks] the mint for ${p.pair} did not land; its coins stay in the treasury`)
      return
    }
    p.tokenId = found.toString()
    p.liquidity = pd.liquidity
    // what the mint took is not known exactly: the position's spare token is what the wallet holds past the baseline
    const tr = this.book.traded[p.token.toLowerCase()]
    const others = this.active().filter((x) => x.token.toLowerCase() === p.token.toLowerCase()).reduce((s, x) => s + BigInt(x.spareToken), 0n)
    const held = await bal(p.token, treasury!.address)
    p.spareToken = min(BigInt(p.spareToken), pos0(held - others - BigInt(tr?.baseline ?? '0'))).toString()
    p.spareStable = '0'
    const [g0, g1] = await feeGrowthLast(p)
    p.fg0 = g0.toString()
    p.fg1 = g1.toString()
    this.book.positions.push(p)
    this.note(p, `Opened ${p.spec.label} with ${usd(p.depositUsd)} (its mint landed late; NFT #${found}).`)
  }

  /** Pools and pairs the book knows (positions it held, picks listed now), to read an owner's block. */
  private known() {
    return [...this.book.positions, ...this.feeds.list].map((x) => ({ poolId: x.poolId, token: x.token, pair: x.pair }))
  }

  /** Turns the closed pool ids of a book written before pairs were blocked into their pairs' blocks. */
  private migrateClosed() {
    if (!this.book.ownerClosed || !Object.keys(this.book.ownerClosed).length) return
    const m = migrateClosed(this.book.ownerClosed, this.book.closedPairs, this.known())
    this.book.closedPairs = m.pairs
    this.book.ownerClosed = Object.keys(m.legacy).length ? m.legacy : undefined
  }

  /** Whether an owner's close keeps this pick shut (its pair, in any pool). */
  private blocked(f: { poolId: string; token: string }) {
    this.migrateClosed()
    return ownerBlocked(f, this.book.closedPairs, this.book.ownerClosed)
  }

  /** An owner's request: take a dollar pick out at the next round. The close is of the pair: every open
   *  position of it is taken out, and no pool of it is opened again until an owner allows it. */
  askExit(id: string, why = 'An owner closed it.') {
    const want = id.trim().toLowerCase()
    const hit = this.active().find((x) => x.id === id.trim() || x.pair.toLowerCase() === want)
    if (!hit) throw new Error(`no open dollar pick ${id}; open: ${this.active().map((x) => `${x.id} ${x.pair}`).join(', ') || 'none'}`)
    const tok = hit.token.toLowerCase()
    const all = this.active().filter((x) => x.token.toLowerCase() === tok)
    for (const p of all) p.exitAsked = why
    this.migrateClosed()
    this.book.closedPairs = { ...this.book.closedPairs, [tok]: { pair: hit.pair, at: Date.now() } }
    this.save()
    setTimeout(() => void this.loop(), 0)
    const ids = all.map((p) => p.id)
    return { asked: ids.join(', '), pair: hit.pair, note: `${ids.length > 1 ? `Every open position of ${hit.pair} (${ids.join(', ')}) is` : 'It is'} taken out at the next round, within a minute. Its dollars stay in the treasury: ${hit.pair} is not opened again, in any of its pools, until an owner allows it (dollarAllow ${hit.pair}).` }
  }

  /** Lets the book open a pair an owner closed: its pair ("SPY/USDG"), its token, or any pool id of it. */
  allow(id: string) {
    this.migrateClosed()
    const want = id.trim().toLowerCase()
    const known = this.known()
    const toks = allowMatches(id, this.book.closedPairs, known)
    // pool ids of a book written before pairs were blocked whose pair is not known yet
    const legacy = Object.keys(this.book.ownerClosed ?? {}).filter((pid) => pid === want || toks.some((t) => known.some((k) => k.token.toLowerCase() === t && k.poolId.toLowerCase() === pid)))
    if (!toks.length && !legacy.length) throw new Error(`no pair closed by an owner matches ${id}; closed: ${this.ownerClosedPairs().join(', ') || 'none'}`)
    const pairs = { ...this.book.closedPairs }
    const names = toks.map((t) => pairs[t].pair)
    for (const t of toks) delete pairs[t]
    this.book.closedPairs = pairs
    const rest = { ...this.book.ownerClosed }
    for (const pid of legacy) delete rest[pid]
    this.book.ownerClosed = Object.keys(rest).length ? rest : undefined
    this.save()
    return { allowed: (names.length ? names : legacy).join(', '), note: 'The book may open it again, in any of its pools, when it is a pick.' }
  }

  /** Pairs an owner closed (a pool id for a block whose pair is not known yet). */
  ownerClosedPairs() {
    this.migrateClosed()
    return [...Object.values(this.book.closedPairs ?? {}).map((c) => c.pair), ...Object.keys(this.book.ownerClosed ?? {})]
  }

  // ------------------------------------------------------------------ accounting and view

  /** For the burn (propProfit.ts): fees earned, counted as the agent counts its own. */
  profitBook() {
    // with new picks off, the fees of the picks it held still go to the burn
    if (!this.book.positions.length) return null
    const fees = this.feesEarnedUsd()
    // with no pick open, what its closed picks earned and did not give yet goes in whatever its size
    return { startedAt: this.book.startedAt, realizedUsd: fees, vsHoldUsd: fees, idle: !this.active().length && !this.book.pending }
  }

  view() {
    if (!this.enabled && !this.book.positions.length) return null
    const rows = [...this.active(), ...this.book.positions.filter((p) => p.status === 'exited').slice(-10).reverse()]
    return {
      status: this.status,
      reason: this.reason,
      ownerClosed: this.ownerClosedPairs(),
      error: this.error,
      maxUsd: Math.min(CONFIG.dollarPickMaxUsd, CONFIG.maxPositionUsd),
      keepNativePct: CONFIG.dollarKeepNativePct,
      stopLossPct: DOLLAR.stopLossPct,
      picksAt: this.feeds.at,
      picks: this.feeds.list.map((f) => ({ pair: f.pair, verdict: f.verdict, confidence: f.confidence, label: f.spec?.label ?? null, edgePct: f.edgePct, beatHold: f.beatHold, days: f.days, wanted: dollarWanted(f) })),
      valueUsd: this.valueUsd(),
      feesUsd: this.feesEarnedUsd(),
      // every pick, open and closed, beyond the rows sent: the site's totals and counts read these
      book: this.bookTotals(),
      startedAt: this.book.startedAt,
      leftovers: Object.values(this.book.traded).filter((t) => t.leftover).map((t) => ({ symbol: t.symbol, tries: t.tries, lastError: t.lastError ?? null })),
      positions: rows.map((p) => {
        const worth = this.worth(p)
        const px = p.last?.tokenUsd ?? 0
        return {
          id: p.id,
          pair: p.pair,
          symbol: p.symbol,
          status: p.status,
          range: p.spec.label,
          openedAt: p.openedAt,
          closedAt: p.closedAt ?? null,
          exitReason: p.exitReason ?? null,
          depositUsd: p.depositUsd,
          worthUsd: worth,
          feesUsd: p.feesUsd + (p.status === 'active' ? (p.last?.owedUsd ?? 0) : 0),
          gasUsd: p.gasUsd,
          pnlUsd: worth - p.depositUsd - p.gasUsd,
          vsHoldUsd: p.status === 'active' && px ? worth - this.holdUsd(p) - p.gasUsd : null,
          inRange: p.status === 'active' ? (p.last?.inRange ?? null) : null,
          price: px || null,
          lo: p.status === 'active' ? Math.min(tokenUsd(sqrtAtTick(p.tickLower), p), tokenUsd(sqrtAtTick(p.tickUpper), p)) : null,
          hi: p.status === 'active' ? Math.max(tokenUsd(sqrtAtTick(p.tickLower), p), tokenUsd(sqrtAtTick(p.tickUpper), p)) : null,
          rebalances: p.rebalances,
          edgePct: p.edgePct,
          txs: p.txs.slice(-6).map((h) => `${NET.explorer}/tx/${h}`),
          log: p.log.slice(-8).reverse(),
        }
      }),
    }
  }

  private load(): Book {
    const fresh: Book = { version: 1, startedAt: Date.now(), seq: 0, positions: [], traded: {} }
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
