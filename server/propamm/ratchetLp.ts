// $RATCHET market making (part of the prop AMM): the treasury keeps a range of liquidity in
// $RATCHET's own pool on Robinhood Chain, around the market price, and burns what it earns.
//
// Why there and not in the prop AMM's hook: the hook prices around an outside price (Binance) and
// gets no swaps from the routers; $RATCHET has neither. Its launch pool (QHooks, WETH/RATCHET, a 3%
// fee) has the flow: about $46k of swaps in its first 19 hours, 3% of it paid to the liquidity in
// range. Its hook lets anyone add liquidity. So the treasury provides there, as a market maker would.
//
// Opening, once: up to PROPAMM_RATCHET_LP_USD of the treasury's ETH above the gas reserve and the fees
// already waiting for the buyback (the owners chose $94 on 11 December 2026). The share the range
// needs in $RATCHET is bought in the same pool (its 3% fee included); the rest is wrapped; both go
// into a range of about ±30% around the price.
//
// Following the price: once the price has been outside the range for PROPAMM_RATCHET_LP_RECENTRE_MIN
// minutes, the range (by then all one coin) is taken out and put back next to the price on one side:
// ETH as bids just under the price after a rise, $RATCHET as asks just above it after a fall.
// Nothing is swapped, so following the price costs gas only and never sells $RATCHET into its pool.
//
// Fees: collected every PROPAMM_RATCHET_LP_COLLECT_HOURS (and before every re-centre or close). The
// $RATCHET part goes straight to the dead address; the ETH part is unwrapped and joins the buyback
// through propProfit.ts, like the other books' profit.
//
// No stop-loss: selling $RATCHET into its own pool on a fall would push it further down. An owner
// takes the position out with ratchetLpClose, a brake: every coin comes back to the treasury.
// Every transaction is simulated right before it is signed (trader.ts Exec), under the agent's lock.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { decodeEventLog, encodeFunctionData, parseAbi, parseEther, toHex, type Address, type Hex } from 'viem'
import { agent, otherNativeReserved } from '../agent/agent.ts'
import { ADDR, DEAD, NET, erc20Abi, positionManagerAbi, pub, stateViewAbi, treasury } from '../agent/chain.ts'
import { CONFIG } from '../agent/config.ts'
import { amountsFor, feesOwed, liquidityForAmounts, sqrtAtTick, units } from '../agent/math.ts'
import { findRatchetPool } from '../agent/ratchetPool.ts'
import { Exec, errText, isLive, pickTicks, settleUnsettled } from '../agent/trader.ts'
import { approvalTxs, burnTx, collectTx, mintTx, quoteExactIn, slot0, swapTx, type PoolKey, type SimCall, type Tx } from '../agent/v4.ts'
import { PROP } from './config.ts'

const wethAbi = parseAbi(['function deposit() payable', 'function withdraw(uint256)'])
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const usd = (x: number) => `$${x.toFixed(2)}`
const min = (a: bigint, b: bigint) => (a < b ? a : b)
const pos0 = (x: bigint) => (x > 0n ? x : 0n)
const slip = (q: bigint, pct: number) => (q * BigInt(Math.round((100 - pct) * 100))) / 10_000n
const bal = (token: Address, who: Address) => pub.readContract({ address: token, abi: erc20Abi, functionName: 'balanceOf', args: [who] }) as Promise<bigint>
const MIN_OPEN_USD = 10
const LOOP_MS = 60_000

export interface LpPos {
  id: string
  status: 'active' | 'closed'
  openedAt: number
  closedAt?: number
  closeReason?: string
  /** Set by an owner's ratchetLpClose: the next round takes it out. */
  closeAsked?: string
  tokenId?: string
  tickLower: number
  tickUpper: number
  liquidity: string
  fg0: string
  fg1: string
  /** What the range held when it was set: both coins, or one side of the price. */
  side: 'both' | 'eth' | 'ratchet'
  rangeAt: number
  outSince?: number
  depositEth: number
  depositUsd: number
  /** The coins it held once in place (whole units), to judge it against simply holding them. */
  hold: { eth: number; ratchet: number }
  /** Coins kept beside the range (raw, in the treasury): what a mint did not take. */
  spareWeth: string
  spareRatchet: string
  feesEth: number
  feesRatchet: number
  /** Fees collected so far, in dollars at the time; the ETH part is what goes to the buyback. */
  feesUsd: number
  feesEthUsd: number
  lastCollect: number
  gasUsd: number
  rebalances: number
  last?: { at: number; tick: number; ethUsd: number; ratchetUsd: number; eth: number; ratchet: number; valueUsd: number; owedUsd: number; owedEth: number; owedRatchet: number; inRange: boolean }
  exit?: { eth: number; ratchet: number; usd: number }
  txs: string[]
  log: { t: number; text: string; tx?: string }[]
}

interface Book {
  version: 1
  startedAt: number
  seq: number
  /** Set once the first position opens: a closed position is never opened again by itself. */
  opened: boolean
  positions: LpPos[]
  /** A mint sent without a receipt: its NFT is looked for once every send settles. */
  pending?: { at: number; nextId: string; liquidity: string; pos: LpPos }
}

interface Pool { id: Hex; key: PoolKey; ratchet: Address; decimals: number; ratchetIs0: boolean }

function mintedId(calls: SimCall[], to: Address) {
  for (const c of calls) {
    for (const l of c.logs) {
      if (l.address.toLowerCase() !== ADDR.positionManager.toLowerCase() || l.topics.length !== 4) continue
      try {
        const ev = decodeEventLog({ abi: positionManagerAbi, data: l.data, topics: l.topics as [Hex, ...Hex[]] })
        const a = ev.args as { from: Address; to: Address; id: bigint }
        if (ev.eventName === 'Transfer' && /^0x0{40}$/i.test(a.from) && a.to.toLowerCase() === to.toLowerCase()) return a.id
      } catch {} // another event of the PositionManager
    }
  }
  return undefined
}

/** One-sided range next to the price: ETH (bids) just under $RATCHET's price, or $RATCHET (asks)
 *  just over it, `span` ticks wide. Pure, for the tests. */
export function oneSidedTicks(tick: number, spacing: number, span: number, hold: 'eth' | 'ratchet', ratchetIs0: boolean): [number, number] {
  // the range holds only currency0 when it sits wholly above the tick, only currency1 at or below it
  const hold0 = (hold === 'ratchet') === ratchetIs0
  const s = Math.max(spacing, Math.ceil(span / spacing) * spacing)
  if (hold0) {
    const lo = Math.floor(tick / spacing) * spacing + spacing
    return [lo, lo + s]
  }
  const hi = Math.floor(tick / spacing) * spacing
  return [hi - s, hi]
}

/** ETH a part of `ethIn` should buy as $RATCHET so the range's mix comes out right after the pool's
 *  fee and price move (`cost`, 0–1, from a quote). `share` is the range's $RATCHET share by value. */
export function buyShare(ethIn: number, share: number, cost: number) {
  if (!(share > 0)) return 0
  if (share >= 1) return ethIn
  return (share * ethIn) / ((1 - cost) * (1 - share) + share)
}

export class RatchetLp {
  readonly enabled = PROP.ratchetLpUsd > 0
  status: 'off' | 'starting' | 'watching' | 'working' = 'off'
  reason = ''
  error: string | null = null
  private pool?: Pool
  private book: Book
  private file = join(CONFIG.dataDir, 'ratchet-lp.json')
  private timers: ReturnType<typeof setTimeout>[] = []
  private running = false
  private stopped = false
  private retryAt = 0

  constructor() {
    this.book = this.load()
  }

  start(firstAfterMs = 60_000) {
    if (!this.enabled) {
      this.reason = 'off (PROPAMM_RATCHET_LP_USD=0, or not the chain $RATCHET trades on)'
      return
    }
    this.status = 'starting'
    this.timers.push(setTimeout(() => void this.loop(), firstAfterMs))
    this.timers.push(setInterval(() => void this.loop(), LOOP_MS))
  }

  async stop() {
    this.stopped = true
    for (const t of this.timers) clearTimeout(t)
    this.timers = []
    for (let i = 0; this.running && i < 120; i++) await sleep(250)
    this.save()
  }

  private active() {
    return this.book.positions.find((p) => p.status === 'active')
  }

  /** One round: value the position; close, collect or re-centre what is due; open the first one. */
  async loop() {
    if (this.running || this.stopped || !this.enabled) return
    this.running = true
    try {
      if (!isLive()) {
        this.status = 'off'
        this.reason = 'trades real funds only, and the agent is not live'
        return
      }
      if (!this.pool) await this.findPool()
      if (!this.pool) return
      if (this.status === 'starting' || this.status === 'off') this.status = 'watching'
      if (this.book.pending) await this.locked(() => this.findPending())
      const p = this.active()
      if (p) {
        await this.value(p)
        if (p.closeAsked) await this.locked(() => this.close(p, p.closeAsked!))
        else if (this.recentreDue(p)) await this.locked(() => this.recentre(p)).then(async () => { if (p.status === 'active') await this.value(p) })
        else if (this.collectDue(p)) await this.locked(() => this.collect(p)).then(async () => { if (p.status === 'active') await this.value(p) })
      } else if (!this.book.opened && !this.book.pending && Date.now() >= this.retryAt) {
        await this.locked(() => this.open(PROP.ratchetLpUsd))
      }
      if (!this.active() && this.book.opened && !this.book.pending) this.reason = 'closed; ratchetLpOpen opens it again'
      this.error = null
    } catch (e) {
      this.error = errText(e)
      console.error('[ratchet lp]', this.error)
    } finally {
      this.running = false
      this.save()
    }
  }

  private async findPool() {
    const ratchet = CONFIG.ratchetAddress as Address
    const p = await findRatchetPool(ratchet)
    if (!p || !p.quotable) {
      this.reason = 'no $RATCHET pool that can be traded was found'
      return
    }
    const decimals = Number(await pub.readContract({ address: ratchet, abi: erc20Abi, functionName: 'decimals' }))
    const ratchetIs0 = p.key.currency0.toLowerCase() === ratchet.toLowerCase()
    const other = ratchetIs0 ? p.key.currency1 : p.key.currency0
    if (other.toLowerCase() !== ADDR.weth.toLowerCase()) {
      this.reason = `the $RATCHET pool is against ${other}, not WETH; not handled`
      return
    }
    this.pool = { id: p.id, key: p.key, ratchet, decimals, ratchetIs0 }
    console.log(`[ratchet lp] pool ${p.id} (fee ${p.key.fee / 1e4}%, hook ${p.key.hooks})`)
  }

  private async locked<T>(f: () => Promise<T>): Promise<T | undefined> {
    for (const end = Date.now() + 120_000; agent.busy && Date.now() < end; ) await sleep(250)
    if (agent.busy || this.stopped) return undefined
    agent.busy = true
    this.status = 'working'
    try {
      return await f()
    } finally {
      agent.busy = false
      this.status = 'watching'
    }
  }

  private note(p: LpPos, text: string, tx?: string) {
    p.log.push({ t: Date.now(), text, tx })
    if (p.log.length > 40) p.log.splice(0, p.log.length - 40)
    console.log(`[ratchet lp] ${text}`)
  }

  private gasUsd(wei: bigint) {
    return (Number(wei) / 1e18) * (agent.s.ethUsd || 0)
  }

  // ------------------------------------------------------------------ prices and amounts

  /** ETH per $RATCHET at a sqrt price. */
  private ethPer(sqrtP: bigint) {
    const P = (Number(sqrtP) / 2 ** 96) ** 2 // currency1 per currency0, raw
    const pool = this.pool!
    return pool.ratchetIs0 ? P * 10 ** (pool.decimals - 18) : 10 ** (pool.decimals - 18) / P
  }

  /** [weth, ratchet] from [currency0, currency1], and back. */
  private sides(a: [bigint, bigint]): [bigint, bigint] {
    return this.pool!.ratchetIs0 ? [a[1], a[0]] : [a[0], a[1]]
  }

  private currencies(weth: bigint, ratchet: bigint): [bigint, bigint] {
    return this.pool!.ratchetIs0 ? [ratchet, weth] : [weth, ratchet]
  }

  private async value(p: LpPos) {
    const pool = this.pool!
    const sl = await slot0(pool.id)
    const E = agent.s.ethUsd || 0
    const ethPer = this.ethPer(sl.sqrtP)
    const L = BigInt(p.liquidity)
    const [w, r] = this.sides(amountsFor(sl.sqrtP, p.tickLower, p.tickUpper, L))
    const [g0, g1] = await pub.readContract({ address: ADDR.stateView, abi: stateViewAbi, functionName: 'getFeeGrowthInside', args: [pool.id, p.tickLower, p.tickUpper] })
    const [fw, fr] = this.sides([feesOwed(L, g0, BigInt(p.fg0)), feesOwed(L, g1, BigInt(p.fg1))])
    const eth = units(w + BigInt(p.spareWeth), 18)
    const ratchet = units(r + BigInt(p.spareRatchet), pool.decimals)
    const owedEth = units(fw, 18)
    const owedRatchet = units(fr, pool.decimals)
    const inRange = p.tickLower <= sl.tick && sl.tick < p.tickUpper
    if (inRange) p.outSince = undefined
    else if (p.outSince === undefined) p.outSince = Date.now()
    p.last = {
      at: Date.now(), tick: sl.tick, ethUsd: E, ratchetUsd: ethPer * E, eth, ratchet,
      valueUsd: (eth + ratchet * ethPer) * E, owedUsd: (owedEth + owedRatchet * ethPer) * E, owedEth, owedRatchet, inRange,
    }
  }

  private recentreDue(p: LpPos) {
    if (agent.s.paused || p.outSince === undefined) return false
    return Date.now() - p.outSince >= PROP.ratchetLpRecentreMin * 60_000
  }

  private collectDue(p: LpPos) {
    return Date.now() - p.lastCollect >= PROP.ratchetLpCollectHours * 3_600_000 && (p.last?.owedUsd ?? 0) >= 0.5
  }

  // ------------------------------------------------------------------ actions

  /** Open: buy the range's $RATCHET share in the pool, wrap the rest, put both in a range around the price. */
  private async open(wantUsd: number) {
    const pool = this.pool!
    const me = treasury!.address
    const E = agent.s.ethUsd
    if (!E) return void (this.reason = `waiting for the ${NET.native} price`)
    if (agent.s.reconcile) return void (this.reason = 'the treasury\'s position NFTs and the books disagree: not opening')
    const wei = await pub.getBalance({ address: me })
    // the gas reserve, the fees waiting for the buyback, the native coin another book keeps and the gas
    // of this plan stay in the wallet
    const keep = parseEther(String(CONFIG.gasReserveEth)) + BigInt(agent.s.feeEth || '0') + otherNativeReserved() + parseEther('0.0004')
    const ethIn = min(pos0(wei - keep), parseEther((wantUsd / E).toFixed(18)))
    const inUsd = (Number(ethIn) / 1e18) * E
    if (inUsd < MIN_OPEN_USD) return void (this.reason = `the treasury has ${usd(inUsd)} of ${NET.native} free; at least ${usd(MIN_OPEN_USD)} is needed`)
    const ex = new Exec(0n)
    const hashes: string[] = []
    let gasWei = 0n
    const failed = (why: string) => {
      this.retryAt = Date.now() + 15 * 60_000
      this.reason = `opening failed: ${why}; trying again in 15 min`
      console.error(`[ratchet lp] ${this.reason}`)
    }
    let sl = await slot0(pool.id)
    const [tl, tu] = pickTicks(sl.tick, pool.key.tickSpacing, PROP.ratchetLpWidthPct / 100)
    const ethPer = this.ethPer(sl.sqrtP)
    // the range's $RATCHET share by value, at a price that is $RATCHET's dearer by `up`
    const shareAt = (up: number) => {
      const sp = BigInt(Math.round(Number(sl.sqrtP) * Math.sqrt(pool.ratchetIs0 ? 1 + up : 1 / (1 + up))))
      const [uw, ur] = this.sides(amountsFor(sp, tl, tu, 10n ** 24n))
      const rVal = units(ur, pool.decimals) * this.ethPer(sp)
      return rVal / (rVal + units(uw, 18))
    }
    const buyZeroForOne = !pool.ratchetIs0 // paying WETH
    const ethF = Number(ethIn) / 1e18
    const costOf = async (eth: number) => {
      const w = parseEther(eth.toFixed(18))
      const q = await quoteExactIn(pool.key, buyZeroForOne, w)
      return Math.min(0.2, Math.max(0, 1 - (units(q, pool.decimals) * ethPer) / eth))
    }
    // the fee alone (a tiny buy), then the fee and the price impact of the real buy. The buy moves the
    // price about twice its average impact, and a ±30% range's coin mix moves ~7x the price: size the
    // buy for the price after it, or most of the impact is left over as idle $RATCHET.
    const share0 = shareAt(0)
    const feeCost = await costOf(Math.max(ethF * share0 * 0.01, 1e-9))
    const cost = await costOf(buyShare(ethF, share0, feeCost))
    const share = shareAt(2 * Math.max(0, cost - feeCost))
    const buyEth = parseEther(buyShare(ethF, share, cost).toFixed(18))
    // wrap first: if anything after fails, the coins are WETH and come straight back
    const w0 = await bal(ADDR.weth, me)
    const s1 = await ex.step([{ to: ADDR.weth, value: ethIn, data: encodeFunctionData({ abi: wethAbi, functionName: 'deposit' }), label: `wrap ${(Number(ethIn) / 1e18).toFixed(6)} ${NET.native}` }])
    hashes.push(...s1.hashes)
    gasWei += s1.gasWei
    if (!s1.ok) return failed(s1.error ?? 'wrapping failed')
    const wrapped = pos0((await bal(ADDR.weth, me)) - w0)
    const q = await quoteExactIn(pool.key, buyZeroForOne, buyEth)
    const r0 = await bal(pool.ratchet, me)
    const w1 = await bal(ADDR.weth, me)
    const approvals = [...(await approvalTxs(ADDR.weth, me)), ...(await approvalTxs(pool.ratchet, me))]
    const s2 = await ex.step([...approvals, { ...swapTx(pool.key, buyZeroForOne, buyEth, slip(q, 2)), label: `buy ${usd((Number(buyEth) / 1e18) * E)} of $RATCHET in its pool` }])
    hashes.push(...s2.hashes)
    gasWei += s2.gasWei
    const bought = s2.ok ? pos0((await bal(pool.ratchet, me)) - r0) : 0n
    const weth = s2.ok ? pos0(wrapped - pos0(w1 - (await bal(ADDR.weth, me)))) : wrapped
    const t = Date.now()
    const pos: LpPos = {
      id: `r${++this.book.seq}`, status: 'active', openedAt: t,
      tickLower: tl, tickUpper: tu, liquidity: '0', fg0: '0', fg1: '0', side: 'both', rangeAt: t,
      depositEth: ethF, depositUsd: inUsd,
      hold: { eth: units(weth, 18), ratchet: units(bought, pool.decimals) },
      spareWeth: weth.toString(), spareRatchet: bought.toString(),
      feesEth: 0, feesRatchet: 0, feesUsd: 0, feesEthUsd: 0, lastCollect: t, gasUsd: 0, rebalances: 0,
      txs: hashes, log: [],
    }
    // from here the coins are the position's, in or beside the range
    this.book.opened = true
    this.book.positions.push(pos)
    if (!s2.ok) {
      pos.gasUsd = this.gasUsd(gasWei)
      this.note(pos, `Buying $RATCHET failed (${s2.error}); the wrapped ETH comes back.`)
      return this.close(pos, 'Opening failed half way.', ex)
    }
    sl = await slot0(pool.id)
    const placed = await this.place(pos, tl, tu, weth, bought, 'both', ex)
    pos.txs.push(...placed.hashes)
    gasWei += placed.gasWei
    pos.gasUsd = this.gasUsd(gasWei)
    if (!placed.ok) {
      if (placed.unsettled) return void (this.reason = `the mint was sent without a receipt yet: ${placed.error}`)
      this.note(pos, `Putting the coins in the range failed (${placed.error}). They stay in the treasury as the position's; closing.`)
      return this.close(pos, 'Opening failed half way.', ex)
    }
    this.reason = ''
    this.note(pos, `Opened with ${usd(inUsd)} of the treasury's ${NET.native}: ${usd(units(bought, pool.decimals) * ethPer * E)} became $RATCHET in its own pool, both in a range from ${usd(this.ethPer(sqrtAtTick(pool.ratchetIs0 ? tl : tu)) * E * 1e6)} to ${usd(this.ethPer(sqrtAtTick(pool.ratchetIs0 ? tu : tl)) * E * 1e6)} per million $RATCHET.`, hashes.at(-1) ?? placed.hashes.at(-1))
  }

  /** Put coins the position holds (raw) into [tl, tu]. What the mint does not take stays as its spare. */
  private async place(p: LpPos, tl: number, tu: number, weth: bigint, ratchet: bigint, side: LpPos['side'], ex: Exec) {
    const pool = this.pool!
    const me = ex.from
    const out = { ok: false, unsettled: false, error: '' as string | undefined, hashes: [] as string[], gasWei: 0n }
    const sl = await slot0(pool.id)
    if (side === 'both' && !(tl <= sl.tick && sl.tick < tu)) return { ...out, error: 'the price left the range before the mint' }
    const [a0, a1] = this.currencies(weth, ratchet)
    const L = (liquidityForAmounts(sl.sqrtP, tl, tu, a0, a1) * 995n) / 1000n
    if (L <= 0n) return { ...out, error: 'too little to put in the range' }
    const need = amountsFor(sl.sqrtP, tl, tu, L)
    const max0 = min(need[0] + need[0] / 50n + 1n, a0)
    const max1 = min(need[1] + need[1] / 50n + 1n, a1)
    const approvals: Tx[] = [...(await approvalTxs(ADDR.weth, me)), ...(await approvalTxs(pool.ratchet, me))]
    const [w0, r0] = await Promise.all([bal(ADDR.weth, me), bal(pool.ratchet, me)])
    const nextId = await pub.readContract({ address: ADDR.positionManager, abi: positionManagerAbi, functionName: 'nextTokenId' })
    const r = await ex.step([...approvals, { ...mintTx(pool.key, [{ tickLower: tl, tickUpper: tu, liquidity: L, amount0Max: max0, amount1Max: max1 }], me), label: 'put $RATCHET and ETH in the range' }])
    out.hashes = r.hashes
    out.gasWei = r.gasWei
    if (!r.ok) {
      if (r.unsettled) {
        // the mint may yet land: its NFT is looked for once the send settles
        this.book.pending = { at: Date.now(), nextId: String(nextId), liquidity: L.toString(), pos: { ...p, tickLower: tl, tickUpper: tu, side } }
        this.book.positions = this.book.positions.filter((x) => x !== p)
      }
      return { ...out, unsettled: !!r.unsettled, error: r.error ?? 'the mint failed' }
    }
    const [w1, r1] = await Promise.all([bal(ADDR.weth, me), bal(pool.ratchet, me)])
    const usedW = pos0(w0 - w1)
    const usedR = pos0(r0 - r1)
    p.tokenId = mintedId(r.calls, me)?.toString()
    p.tickLower = tl
    p.tickUpper = tu
    p.side = side
    p.liquidity = L.toString()
    // what the mint did not take stays beside the range; a coin not offered (one-sided) is kept as it was
    p.spareWeth = (pos0(weth - usedW) + (weth === 0n ? BigInt(p.spareWeth) : 0n)).toString()
    p.spareRatchet = (pos0(ratchet - usedR) + (ratchet === 0n ? BigInt(p.spareRatchet) : 0n)).toString()
    const [g0, g1] = await this.feeGrowthLast(p)
    p.fg0 = g0.toString()
    p.fg1 = g1.toString()
    p.rangeAt = Date.now()
    p.outSince = undefined
    out.ok = true
    return out
  }

  private async feeGrowthLast(p: LpPos) {
    const pool = this.pool!
    if (!p.tokenId) return pub.readContract({ address: ADDR.stateView, abi: stateViewAbi, functionName: 'getFeeGrowthInside', args: [pool.id, p.tickLower, p.tickUpper] })
    const r = await pub.readContract({ address: ADDR.stateView, abi: stateViewAbi, functionName: 'getPositionInfo', args: [pool.id, ADDR.positionManager, p.tickLower, p.tickUpper, toHex(BigInt(p.tokenId), { size: 32 })] })
    return [r[1], r[2]] as const
  }

  /** Take the fees out of the range: $RATCHET to the dead address, ETH unwrapped for the buyback. */
  private async collect(p: LpPos, ex = new Exec(0n)) {
    const pool = this.pool!
    const me = ex.from
    if (!p.tokenId) return true
    const [w0, r0] = await Promise.all([bal(ADDR.weth, me), bal(pool.ratchet, me)])
    const c = await ex.step([{ ...collectTx(pool.key, [BigInt(p.tokenId)], me), label: 'collect the range\'s fees' }])
    p.txs.push(...c.hashes)
    p.gasUsd += this.gasUsd(c.gasWei)
    if (!c.ok) {
      this.note(p, `Collecting fees failed: ${c.error}`)
      return false
    }
    p.lastCollect = Date.now()
    const [w1, r1] = await Promise.all([bal(ADDR.weth, me), bal(pool.ratchet, me)])
    const fw = pos0(w1 - w0)
    const fr = pos0(r1 - r0)
    const [g0, g1] = await this.feeGrowthLast(p)
    p.fg0 = g0.toString()
    p.fg1 = g1.toString()
    const E = agent.s.ethUsd || 0
    const sl = await slot0(pool.id)
    const ethPer = this.ethPer(sl.sqrtP)
    const txs: Tx[] = []
    if (fr > 0n) txs.push({ to: pool.ratchet, value: 0n, data: encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [DEAD, fr] }), label: `burn ${units(fr, pool.decimals).toFixed(0)} $RATCHET of fees` })
    if (fw > 0n) txs.push({ to: ADDR.weth, value: 0n, data: encodeFunctionData({ abi: wethAbi, functionName: 'withdraw', args: [fw] }), label: `unwrap ${units(fw, 18).toFixed(6)} ${NET.native} of fees` })
    let burned = 0
    let ethUsd = 0
    if (txs.length) {
      const b = await ex.step(txs)
      p.txs.push(...b.hashes)
      p.gasUsd += this.gasUsd(b.gasWei)
      if (!b.ok) {
        // the fees stay in the treasury as the position's spare coins
        p.spareWeth = (BigInt(p.spareWeth) + fw).toString()
        p.spareRatchet = (BigInt(p.spareRatchet) + fr).toString()
        this.note(p, `Burning the fees failed (${b.error}); they stay beside the range.`)
      } else {
        burned = units(fr, pool.decimals)
        ethUsd = units(fw, 18) * E
      }
    }
    p.feesEth += units(fw, 18)
    p.feesRatchet += units(fr, pool.decimals)
    p.feesUsd += units(fw, 18) * E + units(fr, pool.decimals) * ethPer * E
    p.feesEthUsd += ethUsd
    if (fw > 0n || fr > 0n) this.note(p, `Collected ${usd(units(fw, 18) * E + units(fr, pool.decimals) * ethPer * E)} of fees: burned ${burned.toFixed(0)} $RATCHET, and ${usd(ethUsd)} of ${NET.native} joins the buyback.`, c.hashes.at(-1))
    return true
  }

  /** Take the range out (it holds its principal only: fees are collected first). Returns what came out, raw. */
  private async takeOut(p: LpPos, ex: Exec) {
    const pool = this.pool!
    const me = ex.from
    if (!p.tokenId) return { ok: true as const, weth: 0n, ratchet: 0n }
    if (!(await this.collect(p, ex))) return { ok: false as const, error: 'collecting fees failed' }
    const sl = await slot0(pool.id)
    const L = BigInt(p.liquidity)
    // 5% either way: currency0 falls as the price rises and currency1 rises with it
    const scale = (f: number) => (sl.sqrtP * BigInt(Math.round(Math.sqrt(f) * 1e12))) / 1_000_000_000_000n
    const shave = (v: bigint) => (v * 999n) / 1000n
    const [w0, r0] = await Promise.all([bal(ADDR.weth, me), bal(pool.ratchet, me)])
    const r = await ex.step([{ ...burnTx(pool.key, [{ tokenId: BigInt(p.tokenId), amount0Min: shave(amountsFor(scale(1.05), p.tickLower, p.tickUpper, L)[0]), amount1Min: shave(amountsFor(scale(0.95), p.tickLower, p.tickUpper, L)[1]) }], me), label: 'take the range out' }])
    p.txs.push(...r.hashes)
    p.gasUsd += this.gasUsd(r.gasWei)
    if (!r.ok) return { ok: false as const, error: r.error ?? 'the burn failed', unsettled: r.unsettled }
    const [w1, r1] = await Promise.all([bal(ADDR.weth, me), bal(pool.ratchet, me)])
    p.tokenId = undefined
    p.liquidity = '0'
    return { ok: true as const, weth: pos0(w1 - w0), ratchet: pos0(r1 - r0) }
  }

  /** The price left the range: take it out and set it next to the price on one side, without swapping. */
  private async recentre(p: LpPos) {
    const pool = this.pool!
    const outMin = Math.round((Date.now() - (p.outSince ?? Date.now())) / 60_000)
    const ex = new Exec(0n)
    const o = await this.takeOut(p, ex)
    if (!o.ok) return void this.note(p, `Re-centre failed, will retry: ${o.error}`)
    const weth = o.weth + BigInt(p.spareWeth)
    const ratchet = o.ratchet + BigInt(p.spareRatchet)
    p.spareWeth = weth.toString()
    p.spareRatchet = ratchet.toString()
    const sl = await slot0(pool.id)
    const ethPer = this.ethPer(sl.sqrtP)
    const wVal = units(weth, 18)
    const rVal = units(ratchet, pool.decimals) * ethPer
    const hold: 'eth' | 'ratchet' = wVal >= rVal ? 'eth' : 'ratchet'
    const span = Math.ceil(Math.log(1 + PROP.ratchetLpWidthPct / 100) / Math.log(1.0001))
    const [tl, tu] = oneSidedTicks(sl.tick, pool.key.tickSpacing, span, hold, pool.ratchetIs0)
    const placed = await this.place(p, tl, tu, hold === 'eth' ? weth : 0n, hold === 'ratchet' ? ratchet : 0n, hold, ex)
    p.txs.push(...placed.hashes)
    p.gasUsd += this.gasUsd(placed.gasWei)
    if (!placed.ok) {
      if (placed.unsettled) return void (this.reason = `the re-centre's mint was sent without a receipt yet: ${placed.error}`)
      return void this.note(p, `Re-centre: the range is out but putting it back failed (${placed.error}); the coins wait beside it and it tries again next round.`)
    }
    // the other coin (a small rest) stays beside the range
    p.rebalances++
    const E = agent.s.ethUsd || 0
    this.note(p, `The price was out of the range for ${outMin} min. Set it again next to the price, without swapping: ${hold === 'eth' ? `${units(weth, 18).toFixed(4)} ${NET.native} as bids just under` : `${units(ratchet, pool.decimals).toFixed(0)} $RATCHET as asks just over`} $RATCHET's price (${usd(ethPer * E * 1e6)} per million).`, placed.hashes.at(-1))
  }

  /** Take the position out: every coin back to the treasury, the ETH unwrapped; $RATCHET stays there. */
  private async close(p: LpPos, why: string, ex = new Exec(0n)) {
    const pool = this.pool!
    const o = await this.takeOut(p, ex)
    if (!o.ok) return void this.note(p, `Closing failed, will retry: ${o.error}`)
    const weth = o.weth + BigInt(p.spareWeth)
    const ratchet = o.ratchet + BigInt(p.spareRatchet)
    if (weth > 0n) {
      const u = await ex.step([{ to: ADDR.weth, value: 0n, data: encodeFunctionData({ abi: wethAbi, functionName: 'withdraw', args: [weth] }), label: `unwrap ${units(weth, 18).toFixed(6)} ${NET.native}` }])
      p.txs.push(...u.hashes)
      p.gasUsd += this.gasUsd(u.gasWei)
    }
    const sl = await slot0(pool.id)
    const E = agent.s.ethUsd || 0
    const ethPer = this.ethPer(sl.sqrtP)
    p.spareWeth = '0'
    p.spareRatchet = '0'
    p.status = 'closed'
    p.closedAt = Date.now()
    p.closeReason = why
    p.closeAsked = undefined
    p.exit = { eth: units(weth, 18), ratchet: units(ratchet, pool.decimals), usd: (units(weth, 18) + units(ratchet, pool.decimals) * ethPer) * E }
    this.note(p, `${why} Back in the treasury: ${p.exit.eth.toFixed(5)} ${NET.native} and ${p.exit.ratchet.toFixed(0)} $RATCHET, ${usd(p.exit.usd)} in all, of ${usd(p.depositUsd)} put in; fees earned ${usd(p.feesUsd)}.`, p.txs.at(-1))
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
      if (L.toString() === pd.liquidity) {
        found = id
        break
      }
    }
    const p = pd.pos
    this.book.pending = undefined
    this.book.positions.push(p)
    if (found === undefined) {
      // the mint never landed: the coins are still in the treasury, beside a range with nothing in it
      p.tokenId = undefined
      p.liquidity = '0'
      this.note(p, 'The mint did not land; its coins stay in the treasury beside the range. Closing.')
      return this.close(p, 'The mint did not land.')
    }
    p.tokenId = found.toString()
    p.liquidity = pd.liquidity
    const [g0, g1] = await this.feeGrowthLast(p)
    p.fg0 = g0.toString()
    p.fg1 = g1.toString()
    this.note(p, `The range is in place (its mint landed late; NFT #${found}).`)
  }

  // ------------------------------------------------------------------ owners

  /** ratchetLpClose: take it out at the next round (a brake). */
  askClose(why = 'An owner closed it.') {
    const p = this.active()
    if (!p) throw new Error('no $RATCHET position is open')
    p.closeAsked = why
    setTimeout(() => void this.loop(), 0)
    return { asked: p.id, note: 'It is taken out at the next round, within a minute; every coin comes back to the treasury.' }
  }

  /** ratchetLpOpen: open again after a close, with up to `usdAmount` of the treasury's ETH. */
  async openNow(usdAmount: number) {
    if (!this.enabled) throw new Error('$RATCHET market making is off on this chain')
    if (this.active() || this.book.pending) throw new Error('a $RATCHET position is already open')
    if (!this.pool) await this.findPool()
    if (!this.pool) throw new Error(this.reason)
    await this.locked(() => this.open(usdAmount))
    this.save()
    return this.view()
  }

  // ------------------------------------------------------------------ accounting and view

  /** The position NFT, so the agent's check of the treasury's NFTs counts it. */
  nftIds() {
    const p = this.active()
    return p?.tokenId ? [p.tokenId] : []
  }

  /** Raw coins of `token` this position keeps in the wallet beside its range (spare WETH and $RATCHET):
   *  another book must not spend them. */
  reservedOf(token: string): bigint {
    const p = this.active()
    if (!p) return 0n
    const t = token.toLowerCase()
    if (t === ADDR.weth.toLowerCase()) return BigInt(p.spareWeth)
    if (t === String(CONFIG.ratchetAddress).toLowerCase()) return BigInt(p.spareRatchet)
    return 0n
  }

  private worth(p: LpPos) {
    if (p.status === 'closed') return p.exit?.usd ?? 0
    return (p.last?.valueUsd ?? p.depositUsd) + (p.last?.owedUsd ?? 0)
  }

  /** What the treasury's value must add for this position: the range, its fees owed and its spare
   *  $RATCHET. Its spare WETH sits in the wallet and is counted there already. */
  treasuryUsd() {
    const p = this.active()
    if (!p) return 0
    const spareW = units(BigInt(p.spareWeth), 18) * (p.last?.ethUsd ?? agent.s.ethUsd ?? 0)
    return Math.max(0, this.worth(p) - spareW)
  }

  /** For the burn (propProfit.ts): the ETH fees collected and unwrapped. The $RATCHET fees are burned
   *  directly and are not counted here. */
  profitBook() {
    if (!this.enabled || !this.book.positions.length) return null
    const eth = this.book.positions.reduce((s, p) => s + p.feesEthUsd, 0)
    return { startedAt: this.book.startedAt, realizedUsd: eth, vsHoldUsd: eth }
  }

  view() {
    if (!this.enabled && !this.book.positions.length) return null
    const p = this.active() ?? this.book.positions.at(-1)
    const pool = this.pool
    const E = agent.s.ethUsd || 0
    const perM = (tick: number) => (pool ? this.ethPer(sqrtAtTick(tick)) * E * 1e6 : 0)
    const holdUsd = p?.last ? (p.hold.eth + p.hold.ratchet * (p.last.ratchetUsd / (p.last.ethUsd || 1))) * p.last.ethUsd : null
    return {
      status: this.status,
      reason: this.reason,
      error: this.error,
      pool: pool ? { id: pool.id, feePct: pool.key.fee / 1e4, hook: pool.key.hooks } : null,
      targetUsd: PROP.ratchetLpUsd,
      widthPct: PROP.ratchetLpWidthPct,
      recentreMin: PROP.ratchetLpRecentreMin,
      collectHours: PROP.ratchetLpCollectHours,
      startedAt: this.book.startedAt,
      feesUsd: this.book.positions.reduce((s, x) => s + x.feesUsd + (x.status === 'active' ? (x.last?.owedUsd ?? 0) : 0), 0),
      burnedRatchet: this.book.positions.reduce((s, x) => s + x.feesRatchet, 0),
      feesEthUsd: this.book.positions.reduce((s, x) => s + x.feesEthUsd, 0),
      position: p
        ? {
            id: p.id,
            status: p.status,
            side: p.side,
            openedAt: p.openedAt,
            closedAt: p.closedAt ?? null,
            closeReason: p.closeReason ?? null,
            depositUsd: p.depositUsd,
            depositEth: p.depositEth,
            worthUsd: this.worth(p),
            eth: p.last?.eth ?? null,
            ratchet: p.last?.ratchet ?? null,
            owedUsd: p.status === 'active' ? (p.last?.owedUsd ?? 0) : 0,
            feesUsd: p.feesUsd + (p.status === 'active' ? (p.last?.owedUsd ?? 0) : 0),
            burnedRatchet: p.feesRatchet,
            gasUsd: p.gasUsd,
            pnlUsd: this.worth(p) - p.depositUsd - p.gasUsd,
            vsHoldUsd: p.status === 'active' && holdUsd !== null ? this.worth(p) - holdUsd - p.gasUsd : null,
            inRange: p.status === 'active' ? (p.last?.inRange ?? null) : null,
            ratchetUsd: p.last?.ratchetUsd ?? null,
            loPerM: p.status === 'active' ? Math.min(perM(p.tickLower), perM(p.tickUpper)) : null,
            hiPerM: p.status === 'active' ? Math.max(perM(p.tickLower), perM(p.tickUpper)) : null,
            pricePerM: p.last ? p.last.ratchetUsd * 1e6 : null,
            // the range itself, so the site can offer visitors the same one
            tickLower: p.status === 'active' ? p.tickLower : null,
            tickUpper: p.status === 'active' ? p.tickUpper : null,
            outSince: p.outSince ?? null,
            rebalances: p.rebalances,
            tokenId: p.tokenId ?? null,
            exit: p.exit ?? null,
            txs: p.txs.slice(-6).map((h) => `${NET.explorer}/tx/${h}`),
            log: p.log.slice(-10).reverse(),
          }
        : null,
    }
  }

  private load(): Book {
    const fresh: Book = { version: 1, startedAt: Date.now(), seq: 0, opened: false, positions: [] }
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
