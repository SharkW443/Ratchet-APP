// The prop AMM's market maker. Every quarter second it prices the gas coin from Binance (adjusted
// by the measured gap to the chain's own pools), leans the price against its inventory, and posts a
// new bid and ask when the price it would show moved enough or the last quote is getting old.
//
// shadow: quotes go nowhere. Every real swap in the chain's native/stable pools is checked against
//   the quote that would have been on chain at that moment, with the configured posting delay; a
//   swap our price beats is booked as a fill against a simulated book.
// live: quotes are posted to the hook by the operator key and fills come from the hook's events.
//
// Either way every fill is marked out against the fair price 5 s, 30 s and 2 min later, and the
// book is valued against simply holding what it started with.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createWalletClient, decodeEventLog, http, parseAbi, type Address, type Hex, type Log } from 'viem'
import type { PrivateKeyAccount } from 'viem/accounts'
import { agent } from '../agent/agent.ts'
import { ADDR, NET, RPC_URL, chainDef, erc20Abi, pub, treasury } from '../agent/chain.ts'
import { CONFIG } from '../agent/config.ts'
import { MODE_SETTING, PROP, type PropMode } from './config.ts'
import { FairFeed } from './feed.ts'
import { flowPools, swapEvents, toTrade, type FlowPool, type Trade } from './flow.ts'
import { hookAbi, priceX96ToUsd, usdToPriceX96 } from './hook.ts'
import { propammAdmin, topUpOperator } from './admin.ts'
import { findHook, operatorAccount, operatorSource } from './operator.ts'

const D0 = 18
const D1 = NET.usd.stableDecimals
const SETQUOTE_GAS = 60_000n // execution plus the L1 data share, measured on chain
const GAS_LIMIT = 300_000n
const MARKOUTS = [5, 30, 120] as const
const v3PoolAbi = parseAbi(['function slot0() view returns (uint160 sqrtPriceX96, int24, uint16, uint16, uint16, uint8, bool)', 'function liquidity() view returns (uint128)'])

export interface Fill {
  t: number
  /** The trader's side: buy = the trader bought the gas coin from us. */
  side: 'buy' | 'sell'
  native: number
  usd: number
  price: number
  fair: number
  /** Dollars this fill made or lost, marked at fair 5 s / 30 s / 2 min later. */
  m5?: number
  m30?: number
  m120?: number
  /** Shadow: the pool the real trade went to. Live: the transaction. */
  ref: string
  /** Live: the treasury's own test trade. */
  test?: boolean
}

interface Posted {
  /** When it is live on chain (shadow: posted + latency), ms. */
  at: number
  mid: number
  bid: number
  ask: number
  bidBps: number
  askBps: number
  bidLeft: number
  askLeft: number
}

interface Book {
  version: 1
  mode: PropMode
  startedAt: number
  /** What the book started with plus deposits minus withdrawals, in coins and dollars. */
  start: { native: number; stable: number }
  inv: { native: number; stable: number }
  volumeUsd: number
  fills: number
  edgeUsd: number
  pushes: number
  gasUsd: number
  recent: Fill[]
  /** P&L against holding, sampled hourly, for the 24 h loss limit. */
  hourly: Record<string, number>
  lastBlock: string
  /** When the treasury last sent the operator gas, ms; at most a few a day. */
  topUps?: number[]
  /** Live: the hook whose test trades passed, and their results; a restart does not repeat them. */
  tests?: { hook: string; buy?: string; sell?: string }
}

const usd2 = (x: number) => `$${x.toFixed(2)}`

export class PropAmm {
  readonly feed = new FairFeed(PROP.symbol)
  mode: PropMode = PROP.mode
  status: 'off' | 'starting' | 'quoting' | 'halted' = 'starting'
  reason = ''
  basis = 1
  poolMid = 0
  private basisSamples: number[] = []
  private refPool?: { address: Address; stableIs0: boolean }
  private pools: FlowPool[] = []
  private posted: Posted[] = []
  private hist = new Map<number, number>() // second → fair (on-chain dollars)
  private series: { t: number; fair: number; bid: number; ask: number }[] = []
  private flowSeen = { trades: 0, usd: 0 }
  private head = { number: 0n, time: 0, blockMs: 250 }
  private gasPerPushUsd = 0
  private book: Book
  private timers: ReturnType<typeof setInterval>[] = []
  /** Set by stop(); a start() still awaiting its setup then never starts its loops. */
  private stopped = false
  private file: string
  // live
  operator?: PrivateKeyAccount
  private sender?: ReturnType<typeof createWalletClient>
  private nonce?: number
  private inFlight = 0
  private onChain?: { priceX96: bigint; updatedAt: number; bidLeft: bigint; askLeft: bigint; paused: boolean; operator: Address; inv0: bigint; inv1: bigint; maxAge: number; minSpread: number; maxJump: number; maxBid: bigint; maxAsk: bigint; minPrice: bigint; maxPrice: bigint; opWei: bigint }
  private maxFeePerGas = 0n
  /** Chain seconds before which nothing is posted (waiting out a quote after a jump). */
  private waitUntil = 0
  /** Chain clock minus ours, from the latest block: the hook judges quote age by block time. */
  private skewMs = 0
  /** Quotes that reverted on chain in a row; three pause posting for a minute. */
  private reverts = 0
  private revertPauseUntil = 0
  private toppingUp = false
  /** Latest failure of each loop, cleared when that loop next succeeds. */
  private errors = new Map<string, string>()
  /** What going live still needs, refreshed every 10 s. */
  private ready: { label: string; ok: boolean; detail: string; optional?: boolean }[] = []
  hook?: Address
  /** Off (PROPAMM_MODE=off, the default on Robinhood Chain in Phase 1): the hook stays deployed with its coins parked in it and is still
   *  read, so the treasury keeps counting them; nothing is posted. Kept apart from `hook`, which the
   *  pool arbitrage would otherwise trade from. */
  parked: { hook: Address; native: number; stable: number; paused: boolean; at: number } | null = null
  /** True once start() has looked the hook up, so `hook` being unset means there is none. */
  resolved = false
  /** Set once a hook is ready for a quoter that started in shadow: the worker restarts it live. */
  upgrade = false
  private activating = false
  private lastActivation = 0
  private activation = ''
  /** Live: gas paid per sent transaction, for pacing. */
  private gasLog: { at: number; usd: number }[] = []
  /** Live: why the next quote waits, when gas pacing holds it back. */
  private pacing = ''
  /** When pacing holds the next quote back: when it may go out (ms), else 0. */
  private paceNextAt = 0
  /** Live: this start's test trades, a side at a time. */
  private tests: Record<'buy' | 'sell', { tries: number; result?: string; ok?: boolean; retryAt?: number }> = { buy: { tries: 0 }, sell: { tries: 0 } }
  private testing = false
  private testTxs = new Set<string>()

  constructor() {
    this.file = join(CONFIG.dataDir, `propamm-${this.mode}.json`)
    this.book = this.load()
  }

  /** Live needs the hook and an operator key; without them the quoter runs in shadow and says why. */
  private async resolveLive() {
    this.hook = await retry(() => findHook(), 'hook lookup')
    const why = !operatorAccount() ? 'live mode needs the treasury key on this chain' : !this.hook ? 'live mode needs a deployed hook (run propammDeploy)' : ''
    if (this.mode !== 'live' || !why) return
    this.mode = 'shadow'
    // Waiting for the automatic deploy is not an error; the checklist says what it waits for.
    if (!(this.hook === undefined && operatorAccount() && PROP.autoDeploy)) this.errors.set('setup', `${why}; running in shadow`)
    this.file = join(CONFIG.dataDir, `propamm-${this.mode}.json`)
    this.book = this.load()
  }

  // ------------------------------------------------------------------ lifecycle

  async start() {
    if (PROP.mode === 'off') {
      this.status = 'off'
      this.reason = 'Phase 1: quoting is off; the hook is kept for Phase 2, its coins parked in it'
      this.resolved = true
      const read = () =>
        void this.readParked().then(
          () => this.errors.delete('parked'),
          (e: Error) => this.errors.set('parked', `could not read the parked hook: ${e.message.split('\n')[0].slice(0, 160)}`),
        )
      read()
      // on the wallet's 20 s cadence (worker.ts), so coins withdrawn from the hook are not shown twice
      this.timers.push(setInterval(read, 20_000))
      return
    }
    this.feed.start()
    await this.resolveLive()
    this.resolved = true
    if (this.mode === 'live') this.setupOperator()
    this.pools = await retry(() => flowPools(), 'pool discovery')
    await retry(() => this.pickReferencePool(), 'reference pool')
    const head = await pub.getBlock()
    this.head = { number: head.number, time: Number(head.timestamp), blockMs: this.head.blockMs }
    if (!this.book.lastBlock || this.mode === 'shadow') this.book.lastBlock = head.number.toString()
    this.timers.push(setInterval(() => this.quoteLoop(), 250))
    this.timers.push(setInterval(() => this.step('flow', () => this.flowLoop()), 2_000))
    this.timers.push(setInterval(() => this.step('chain read', () => this.slowLoop()), 10_000))
    this.timers.push(setInterval(() => this.save(), 30_000))
    if (this.stopped) {
      for (const t of this.timers) clearInterval(t)
      this.timers = []
      return
    }
    this.step('chain read', () => this.slowLoop())
    console.log(`[propamm] ${this.mode} on ${NET.name}: ${PROP.symbol}, ±${PROP.halfSpreadBps} bp, push at ${PROP.pushBps} bp, ${this.pools.length} pools watched`)
  }

  /** The hook's coins while quoting is off: read only, never posted to. */
  private async readParked() {
    const hook = await findHook()
    if (!hook) {
      this.parked = null
      return
    }
    const h = { address: hook, abi: hookAbi } as const
    const [inv, paused] = await Promise.all([pub.readContract({ ...h, functionName: 'inventory' }) as Promise<[bigint, bigint]>, pub.readContract({ ...h, functionName: 'paused' }) as Promise<boolean>])
    this.parked = { hook, native: Number(inv[0]) / 10 ** D0, stable: Number(inv[1]) / 10 ** D1, paused, at: Date.now() }
  }

  /** Stops quoting. Live: pulls the quote off the hook first, so nothing stale stays tradable. */
  async stop() {
    this.stopped = true
    for (const t of this.timers) clearInterval(t)
    this.timers = []
    this.feed.stop()
    this.save()
    this.status = 'off'
    if (this.mode !== 'live' || !this.sender || !this.operator || !this.hook) return
    const c = this.onChain
    const mine = this.lastPosted()
    const live = (c && (c.bidLeft > 0n || c.askLeft > 0n)) || (mine && Date.now() - mine.at < PROP.maxAgeSec * 1000)
    if (!live) return
    this.nonce ??= await pub.getTransactionCount({ address: this.operator.address, blockTag: 'pending' })
    this.inFlight = 0
    if (await this.send('cancelQuote', [])) console.log('[propamm] quote cancelled on the way out')
  }

  private fail(what: string, e: unknown) {
    this.errors.set(what, `${what}: ${(e as Error).message?.split('\n')[0] ?? e}`)
  }

  private ok(what: string) {
    this.errors.delete(what)
  }

  private running = new Set<string>()
  private failures = new Map<string, number>()
  /** Block span of one flow read; halved when the node times out on it, grown back after. */
  private flowSpan = 2_000n

  /** One run of a timed loop. A run still waiting on a slow node is not joined by another (they
   *  would only repeat its reads and take the agent's share of the RPC), and a single failed read
   *  is routine: it is reported once it fails three times in a row. */
  private step(what: string, run: () => Promise<void>) {
    if (this.running.has(what)) return
    this.running.add(what)
    void run()
      .then(
        () => {
          this.failures.delete(what)
          if (what === 'flow' && this.flowSpan < 2_000n) this.flowSpan = this.flowSpan * 2n > 2_000n ? 2_000n : this.flowSpan * 2n
          this.ok(what)
        },
        (e) => {
          const n = (this.failures.get(what) ?? 0) + 1
          this.failures.set(what, n)
          if (what === 'flow' && this.flowSpan > 50n) this.flowSpan /= 2n
          if (n >= 3) this.fail(what, e)
        },
      )
      .finally(() => this.running.delete(what))
  }

  // ------------------------------------------------------------------ prices

  /** Fair value in the chain's dollars: Binance times the measured basis. */
  fair() {
    return this.feed.mid * this.basis
  }

  private async pickReferencePool() {
    let best = 0n
    for (const p of this.pools.filter((x) => x.kind === 'v3')) {
      const l = await pub.readContract({ address: p.address, abi: v3PoolAbi, functionName: 'liquidity' })
      if (l > best) {
        best = l
        this.refPool = { address: p.address, stableIs0: p.stableIs0 }
      }
    }
  }

  /** The chain's own price and the gap to Binance, as a 15-minute median. */
  private async sampleBasis() {
    if (!this.refPool || !this.feed.mid) return
    const [sqrt] = await pub.readContract({ address: this.refPool.address, abi: v3PoolAbi, functionName: 'slot0' })
    const r = (Number(sqrt) / 2 ** 96) ** 2
    const scale = 10 ** (18 - D1)
    this.poolMid = this.refPool.stableIs0 ? scale / r : r * scale
    const ratio = this.poolMid / this.feed.mid
    if (!(ratio > 0.8 && ratio < 1.25)) return
    this.basisSamples.push(ratio)
    if (this.basisSamples.length > 90) this.basisSamples.shift()
    const sorted = [...this.basisSamples].sort((a, b) => a - b)
    this.basis = sorted[Math.floor(sorted.length / 2)]
  }

  private fairAt(sec: number) {
    for (let s = Math.floor(sec); s > sec - 10; s--) {
      const v = this.hist.get(s)
      if (v) return v
    }
    return 0
  }

  // ------------------------------------------------------------------ quoting

  private quoteLoop() {
    const now = Date.now()
    const fair = this.fair()
    if (!fair) return
    this.seedShadow()
    const sec = Math.floor(now / 1000)
    this.hist.set(sec, fair)
    if (this.hist.size > 900) for (const k of [...this.hist.keys()].slice(0, this.hist.size - 900)) this.hist.delete(k)
    this.markouts(now)

    const halt = this.haltReason(fair)
    if (halt) {
      if (this.status !== 'halted' || this.reason !== halt) console.log(`[propamm] halted: ${halt}`)
      this.status = 'halted'
      this.reason = halt
      if (this.mode === 'live') void this.cancelLive()
      return
    }
    if (this.status !== 'quoting') console.log('[propamm] quoting')
    this.status = 'quoting'
    this.reason = ''

    const inv = this.inventory()
    const nativeUsd = inv.native * fair
    const total = nativeUsd + inv.stable
    // Lean against inventory: long the coin → lower price (sell more, buy less), and the reverse.
    const imbalance = total > 0 ? (nativeUsd - inv.stable) / total : 0
    const mid = fair * (1 - (imbalance * PROP.skewBps) / 1e4)
    // A quote reaches the chain a moment late; while the price runs, the side it runs toward is the
    // one that gets picked off. Widen that side by the last 3 seconds' move.
    const before = this.hist.get(sec - 3)
    const runBps = before ? ((fair - before) / before) * 1e4 : 0
    const bidBps = Math.round(PROP.halfSpreadBps + PROP.volMult * Math.max(0, -runBps))
    const askBps = Math.round(PROP.halfSpreadBps + PROP.volMult * Math.max(0, runBps))
    const bid = mid * (1 - bidBps / 1e4)
    const ask = mid * (1 + askBps / 1e4)
    const bidLeft = Math.max(0, Math.min(PROP.sizeUsd, inv.stable * 0.98) / bid)
    const askLeft = Math.max(0, Math.min(PROP.sizeUsd / ask, inv.native * 0.98))

    const last = this.lastPosted()
    // Measured on the mid: the fast-move widening comes and goes with every tick and would re-post
    // the quote for nothing; it is applied whenever a quote does go out.
    const moved = last ? Math.abs(mid / last.mid - 1) * 1e4 : Infinity
    const age = last ? (now - last.at) / 1000 : Infinity
    const left = this.mode === 'live' && this.onChain ? { bid: Number(this.onChain.bidLeft) / 1e18, ask: Number(this.onChain.askLeft) / 1e18 } : { bid: last?.bidLeft ?? 0, ask: last?.askLeft ?? 0 }
    const depleted = left.bid < bidLeft * 0.25 || left.ask < askLeft * 0.25
    // Live, a quote is re-posted shortly before the hook would let it expire.
    const heartbeat = this.mode === 'live' && this.onChain ? Math.max(PROP.heartbeatSec, this.onChain.maxAge - 10) : PROP.heartbeatSec
    if (moved >= PROP.pushBps || age >= heartbeat || (depleted && age >= 1)) {
      const p = { mid, bid, ask, bidBps, askBps, bidLeft, askLeft }
      if (this.mode === 'live') {
        // A live quote the price has run through is replaced at once, budget allowing.
        const urgent = age < (this.onChain?.maxAge ?? 0) && moved >= PROP.halfSpreadBps
        this.pacing = this.pace(age, urgent)
        if (!this.pacing) void this.postLive({ ...p, at: now })
      } else this.postShadow({ ...p, at: now + PROP.latencyMs })
    } else if (this.pacing && age < (this.onChain?.maxAge ?? 0)) this.pacing = ''
    if (sec % 5 === 0 && this.series.at(-1)?.t !== sec) {
      const q = this.activeAt(now)
      this.series.push({ t: sec, fair, bid: q?.bid ?? 0, ask: q?.ask ?? 0 })
      if (this.series.length > 180) this.series.shift()
    }
  }

  private haltReason(fair: number): string {
    if (this.feed.age() > 5) return `no price from Binance for ${Math.round(this.feed.age())} s`
    if (this.poolMid && Math.abs(this.poolMid / fair - 1) * 100 > PROP.maxDeviationPct) {
      return `Binance and the chain's pools disagree by ${(Math.abs(this.poolMid / fair - 1) * 100).toFixed(2)}%`
    }
    // Live P&L comes from the hook's inventory: until it is read, there is no loss to judge.
    if (this.mode === 'live' && !this.onChain) return 'reading the hook'
    const loss = this.loss24h()
    const limit = this.lossLimit()
    if (loss > limit) return `lost ${usd2(loss)} in 24 h, over the ${usd2(limit)} limit`
    if (this.mode === 'live') {
      const c = this.onChain!
      if (c.paused) return 'the hook is paused'
      if (Date.now() < this.revertPauseUntil) return `quotes reverted on chain; trying again in ${Math.ceil((this.revertPauseUntil - Date.now()) / 1000)} s`
      const x96 = usdToPriceX96(fair, D0, D1)
      if (c.minPrice && (x96 < c.minPrice || x96 > c.maxPrice)) return `the price is outside the hook's band of ${usd2(priceX96ToUsd(c.minPrice, D0, D1))} to ${usd2(priceX96ToUsd(c.maxPrice, D0, D1))}; widen it with propammLimits`
      if (this.operator && c.operator.toLowerCase() !== this.operator.address.toLowerCase()) return `the hook's operator is ${c.operator}, not this server's ${this.operator.address}`
      if (c.opWei < GAS_LIMIT * 2n * (this.maxFeePerGas || 1n)) return `the operator ${this.operator?.address} needs gas`
    }
    const inv = this.inventory()
    if (inv.native * fair + inv.stable < 1) return PROP.taker && PROP.takerUseHook ? 'no inventory: its coins now trade in the pool arbitrage' : 'no inventory'
    return ''
  }

  private lastPosted() {
    return this.posted.at(-1)
  }

  /** The quote that was live on chain at `ms`, if any. */
  private activeAt(ms: number): Posted | undefined {
    for (let i = this.posted.length - 1; i >= 0; i--) {
      const p = this.posted[i]
      if (p.at <= ms) return ms - p.at <= PROP.maxAgeSec * 1000 ? p : undefined
    }
    return undefined
  }

  private postShadow(p: Posted) {
    this.posted.push(p)
    if (this.posted.length > 2_000) this.posted.splice(0, this.posted.length - 2_000)
    this.book.pushes++
    this.book.gasUsd += this.gasPerPushUsd
  }

  // ------------------------------------------------------------------ flow and fills

  private async flowLoop() {
    const head = await pub.getBlock()
    const n = head.number
    if (this.head.number && n > this.head.number) {
      const dt = (Number(head.timestamp) - this.head.time) * 1000
      const db = Number(n - this.head.number)
      if (dt > 0 && db > 0) this.head.blockMs = this.head.blockMs * 0.9 + (dt / db) * 0.1
    }
    this.head = { number: n, time: Number(head.timestamp), blockMs: this.head.blockMs }
    this.skewMs = Number(head.timestamp) * 1000 - Date.now()
    const from = BigInt(this.book.lastBlock) + 1n
    if (from > n) return
    const to = n - from > this.flowSpan ? from + this.flowSpan : n
    // Block times are whole seconds; place each block by its distance from the head instead.
    const timeOf = (b: bigint) => this.head.time * 1000 + 500 - Number(n - b) * this.head.blockMs

    const v3 = this.pools.filter((p) => p.kind === 'v3')
    const v4 = this.pools.filter((p) => p.kind === 'v4')
    const [l3, l4, lh] = await Promise.all([
      pub.getLogs({ address: v3.map((p) => p.address), event: swapEvents.v3, fromBlock: from, toBlock: to }),
      pub.getLogs({ address: ADDR.poolManager, event: swapEvents.v4, args: { id: v4.map((p) => p.id!) }, fromBlock: from, toBlock: to }),
      this.mode === 'live' && this.hook ? pub.getLogs({ address: this.hook, fromBlock: from, toBlock: to }) : Promise.resolve([] as Log[]),
    ])
    const trades: Trade[] = []
    for (const l of l3) {
      const pool = v3.find((p) => p.address.toLowerCase() === l.address.toLowerCase())
      const x = pool && toTrade(pool, l.args as never, timeOf(l.blockNumber!), l.blockNumber!)
      if (x) trades.push(x)
    }
    for (const l of l4) {
      const pool = v4.find((p) => p.id === (l.args as { id: Hex }).id)
      const x = pool && toTrade(pool, l.args as never, timeOf(l.blockNumber!), l.blockNumber!)
      if (x) trades.push(x)
    }
    trades.sort((a, b) => a.t - b.t)
    for (const x of trades) {
      this.flowSeen.trades++
      this.flowSeen.usd += x.usd
      if (this.mode === 'shadow') this.shadowFill(x)
    }
    if (lh.length) this.hookLogs(lh as Log[], timeOf)
    this.book.lastBlock = to.toString()
    if (this.mode === 'live') await this.readHook()
  }

  /** Would our quote have beaten the price this trader got? Then book that fill. */
  private shadowFill(x: Trade) {
    const q = this.activeAt(x.t)
    if (!q) return
    const fair = this.fairAt(x.t / 1000)
    if (!fair) return
    let units: number
    let price: number
    if (x.buy) {
      if (!(q.ask < x.price)) return
      units = Math.min(x.native, q.askLeft, this.book.inv.native)
      price = q.ask
      if (units * price < 1) return
      q.askLeft -= units
      this.book.inv.native -= units
      this.book.inv.stable += units * price
    } else {
      if (!(q.bid > x.price)) return
      units = Math.min(x.native, q.bidLeft, this.book.inv.stable / q.bid)
      price = q.bid
      if (units * price < 1) return
      q.bidLeft -= units
      this.book.inv.native += units
      this.book.inv.stable -= units * price
    }
    this.record({ t: x.t, side: x.buy ? 'buy' : 'sell', native: units, usd: units * price, price, fair, ref: x.pool })
  }

  private record(f: Fill) {
    this.book.fills++
    this.book.volumeUsd += f.usd
    this.book.edgeUsd += f.side === 'buy' ? (f.price - f.fair) * f.native : (f.fair - f.price) * f.native
    this.book.recent.unshift(f)
    if (this.book.recent.length > 200) this.book.recent.pop()
  }

  private markouts(now: number) {
    for (const f of this.book.recent) {
      if (now - f.t > 130_000 && f.m120 !== undefined) break
      for (const s of MARKOUTS) {
        const k = `m${s}` as 'm5' | 'm30' | 'm120'
        if (f[k] !== undefined || now < f.t + s * 1000) continue
        const later = this.fairAt(f.t / 1000 + s)
        if (later) f[k] = f.side === 'buy' ? (f.price - later) * f.native : (later - f.price) * f.native
      }
    }
  }

  // ------------------------------------------------------------------ accounting

  inventory() {
    if (this.mode === 'live' && this.onChain) return { native: Number(this.onChain.inv0) / 10 ** D0, stable: Number(this.onChain.inv1) / 10 ** D1 }
    return this.book.inv
  }

  /** Dollars made against holding the starting inventory, after gas. */
  pnl() {
    const fair = this.fair()
    const inv = this.inventory()
    if (!fair) return 0
    return (inv.native - this.book.start.native) * fair + (inv.stable - this.book.start.stable) - this.book.gasUsd
  }

  /** The 24-hour loss limit: PROPAMM_MAX_LOSS_USD, and at most PROPAMM_MAX_LOSS_PCT of the book
   *  (but never under $1, so an emptied book reads as empty rather than as a loss). */
  lossLimit() {
    const fair = this.fair()
    const book = this.book.start.native * fair + this.book.start.stable
    return book > 0 ? Math.min(PROP.maxLossUsd, Math.max(1, (book * PROP.maxLossPct) / 100)) : PROP.maxLossUsd
  }

  /** Live gas pacing: '' when a quote may go out now, else why it waits. */
  private pace(age: number, urgent: boolean) {
    const now = Date.now()
    while (this.gasLog.length && now - this.gasLog[0].at > 3_600_000) this.gasLog.shift()
    this.paceNextAt = 0
    if (!this.gasLog.length) return ''
    const perDay = (this.lossLimit() * PROP.gasBudgetPct) / 100
    const hour = this.gasLog.reduce((a, g) => a + g.usd, 0)
    if (hour >= perDay / 24) {
      // The hour frees up as its oldest sends drop out of it.
      let left = hour
      for (const g of this.gasLog) {
        left -= g.usd
        if (left < perDay / 24) {
          this.paceNextAt = g.at + 3_600_000
          break
        }
      }
      return `gas budget for the hour spent (${usd2(hour)} of ${usd2(perDay / 24)}); quoting resumes as it frees up`
    }
    if (urgent) return ''
    const recent = this.gasLog.slice(-20)
    const gap = recent.reduce((a, g) => a + g.usd, 0) / recent.length / (perDay / 86_400)
    if (age >= gap) return ''
    this.paceNextAt = now + Math.ceil(gap - age) * 1000
    return `posting every ${Math.round(gap)} s to keep gas under ${usd2(perDay)} a day; next in ${Math.ceil(gap - age)} s`
  }

  private loss24h() {
    const now = this.pnl()
    const hours = Object.keys(this.book.hourly).map(Number).sort((a, b) => a - b)
    const cutoff = Math.floor(Date.now() / 3_600_000) - 24
    const base = hours.find((h) => h >= cutoff)
    const ref = base !== undefined ? this.book.hourly[base] : 0
    return Math.max(0, ref - now)
  }

  private async slowLoop() {
    await this.sampleBasis()
    const block = await pub.getBlock()
    const fee = block.baseFeePerGas ?? (await pub.getGasPrice())
    this.maxFeePerGas = fee * 2n + 1n
    if (this.feed.mid) this.gasPerPushUsd = (Number(fee * SETQUOTE_GAS) / 1e18) * this.feed.mid
    const h = Math.floor(Date.now() / 3_600_000)
    if (this.mode !== 'live' || this.onChain) this.book.hourly[h] = this.pnl()
    for (const k of Object.keys(this.book.hourly)) if (Number(k) < h - 48) delete this.book.hourly[k]
    if (this.mode === 'live') void this.topUp()
    if (this.mode === 'live') void this.testTrades()
    await this.readiness()
    void this.activate()
  }

  /** Live, once per hook: the treasury buys from the hook's ask and sells to its bid for
   *  PROPAMM_TEST_TRADE_USD each, through the Universal Router, while a fresh quote is up.
   *  The results are saved, so a restart with the same storage does not trade again. */
  private async testTrades() {
    if (!this.book.tests && this.hook) {
      // Books saved before results were kept: test fills already in the history count as passed.
      const fill = (side: 'buy' | 'sell') => this.book.recent.find((f) => f.test && f.side === side)
      const [b, s] = [fill('buy'), fill('sell')]
      if (b && s) this.book.tests = { hook: this.hook, buy: `${b.side} ${usd2(b.usd)} · ${NET.explorer}/tx/${b.ref}`, sell: `${s.side} ${usd2(s.usd)} · ${NET.explorer}/tx/${s.ref}` }
    }
    const done = this.book.tests
    if (done && this.hook && done.hook.toLowerCase() === this.hook.toLowerCase()) {
      for (const side of ['buy', 'sell'] as const) {
        const t = this.tests[side]
        if (!t.ok && done[side]) Object.assign(t, { ok: true, result: `${done[side]} (passed on an earlier start)` })
      }
    }
    const c = this.onChain
    const fair = this.fair()
    if (!PROP.testTradeUsd || this.testing || this.status !== 'quoting' || !c || !fair) return
    if (c.maxAge - (this.chainSec() - c.updatedAt) < 30) return // let the next quote come; it must outlive the trade
    for (const side of ['buy', 'sell'] as const) {
      const t = this.tests[side]
      if (t.ok || t.tries >= 3 || Date.now() < (t.retryAt ?? 0)) continue
      // The trader's buy takes the hook's ask; a sell hits its bid.
      const posted = (Number(side === 'buy' ? c.askLeft : c.bidLeft) / 1e18) * fair
      if (posted < 0.1) {
        t.result = `waiting for the hook to quote ${side === 'buy' ? 'an ask' : 'a bid'}`
        continue
      }
      const usd = Math.floor(Math.min(PROP.testTradeUsd, posted * 0.9) * 100) / 100
      this.testing = true
      t.tries++
      try {
        const r = (await propammAdmin(this, 'propammTestTrade', { side, usd, send: true })) as { txs?: string[]; plan?: { step: string }[] }
        const hashes = (r.txs ?? []).map((u) => u.split('/tx/').pop()!.toLowerCase())
        for (const h of hashes) this.testTxs.add(h)
        for (const f of this.book.recent) if (this.testTxs.has(f.ref.toLowerCase())) f.test = true
        t.ok = true
        t.result = `${r.plan?.at(-1)?.step ?? side} · ${r.txs?.at(-1) ?? ''}`
        if (this.hook) {
          const same = this.book.tests?.hook.toLowerCase() === this.hook.toLowerCase()
          this.book.tests = { ...(same ? this.book.tests : {}), hook: this.hook, [side]: t.result }
        }
        console.log(`[propamm] test trade: ${t.result}`)
        this.ok('test trade')
      } catch (e) {
        const msg = (e as Error).message?.split('\n')[0] ?? String(e)
        if (/cannot spare|too little/.test(msg)) {
          // Short of coins: nothing was sent. Look again in 5 minutes; coins may have arrived.
          t.tries--
          t.retryAt = Date.now() + 300_000
          t.result = `${msg}; checking again every 5 minutes`
        } else {
          t.result = `failed: ${msg}`
          this.fail('test trade', e)
        }
      } finally {
        this.testing = false
      }
      return // one side per pass, each on a fresh quote
    }
  }

  /** PROPAMM_MODE=live with no hook yet: deploy and fund one, once, when the treasury can pay. */
  private async activate() {
    if (this.mode !== 'shadow' || PROP.mode !== 'live' || this.upgrade || this.activating) return
    if (Date.now() - this.lastActivation < 60_000) return
    const op = operatorAccount()
    const fair = this.fair()
    if (!treasury || !op || !fair || this.feed.age() > 5) return
    this.lastActivation = Date.now()
    this.activating = true
    try {
      const existing = await findHook()
      if (existing) {
        // Deployed already (by hand or an earlier run): go live with whatever it holds; never refill it.
        this.hook = existing
        this.upgrade = true
        return
      }
      if (!PROP.autoDeploy) return
      const plan = await this.fundingPlan(fair)
      if (typeof plan === 'string') {
        this.activation = plan
        return
      }
      this.activation = `deploying the hook, then moving ${usd2(plan.nativeUsd)} of ${NET.native} and ${usd2(plan.stableUsd)} of stablecoin into it`
      console.log(`[propamm] ${this.activation}`)
      const dep = (await propammAdmin(this, 'propammDeploy', { send: true, maxAge: PROP.autoMaxAgeSec })) as { hook: Address }
      this.hook = dep.hook
      await retry(() => propammAdmin(this, 'propammFund', { ...plan, send: true }), 'funding the hook')
      this.activation = `deployed and funded at ${new Date().toISOString()}`
      console.log(`[propamm] hook ${dep.hook} deployed and funded; going live`)
      this.ok('activation')
      this.upgrade = true
    } catch (e) {
      this.fail('activation', e)
      this.activation = `could not activate: ${(e as Error).message?.split('\n')[0]}`
    } finally {
      this.activating = false
    }
  }

  /** What automatic funding would move: up to PROPAMM_AUTO_FUND_USD a side, keeping the gas reserve. */
  private async fundingPlan(fair: number): Promise<{ nativeUsd: number; stableUsd: number; gasUsd: number } | string> {
    const [wei, raw, block] = await Promise.all([
      pub.getBalance({ address: treasury!.address }),
      pub.readContract({ address: ADDR.stable, abi: erc20Abi, functionName: 'balanceOf', args: [treasury!.address] }),
      pub.getBlock(),
    ])
    const fee = Number(block.baseFeePerGas ?? (await pub.getGasPrice())) * 2
    const deployGas = (3_800_000 * fee) / 1e18 // deploy, open, limits, approve, deposits, at twice the base fee
    const spare = Number(wei) / 1e18 - CONFIG.gasReserveEth - deployGas
    const gasUsd = PROP.operatorGasUsd
    const floor = (x: number) => Math.floor(Math.max(0, x) * 100) / 100
    const nativeUsd = floor(Math.min(PROP.autoFundUsd, spare * fair - gasUsd))
    const stableUsd = floor(Math.min(PROP.autoFundUsd, Number(raw) / 10 ** D1))
    if (nativeUsd + stableUsd < 5 || spare * fair < gasUsd) {
      return `waiting for funds: the treasury ${treasury!.address} needs ${NET.native} for gas and at least $5 more in ${NET.native} or stablecoin beyond its ${CONFIG.gasReserveEth} ${NET.native} reserve`
    }
    return { nativeUsd, stableUsd, gasUsd }
  }

  /** Live: the treasury refills the operator's gas when it runs low, at most 4 times a day. */
  private async topUp() {
    const c = this.onChain
    const fair = this.fair()
    if (!c || !fair || this.toppingUp || PROP.operatorGasUsd <= 0) return
    if ((Number(c.opWei) / 1e18) * fair >= PROP.operatorGasUsd / 3) return
    const day = Date.now() - 86_400_000
    const recent = (this.book.topUps ?? []).filter((t) => t > day)
    if (recent.length >= 4) {
      this.errors.set('gas', `the operator ran low on gas ${recent.length} times today; refill it by hand (propammFund gasUsd)`)
      return
    }
    this.toppingUp = true
    try {
      await topUpOperator(PROP.operatorGasUsd, fair)
      this.book.topUps = [...recent, Date.now()]
      this.ok('gas')
      console.log(`[propamm] sent $${PROP.operatorGasUsd} of gas to the operator`)
    } catch (e) {
      this.fail('gas', e)
    } finally {
      this.toppingUp = false
    }
  }

  /** The checklist the dashboard shows for going live. */
  private async readiness() {
    if (!this.hook && Date.now() - this.lookedForHook > 60_000) {
      this.lookedForHook = Date.now()
      this.hook = await findHook().catch(() => undefined)
    }
    const op = operatorAccount()
    const fair = this.fair()
    const onRailway = !!process.env.RAILWAY_PROJECT_ID
    const volume = process.env.RAILWAY_VOLUME_MOUNT_PATH
    const items: typeof this.ready = [
      { label: 'Treasury key on this chain', ok: !!treasury, detail: treasury ? treasury.address : 'TREASURY_PRIVATE_KEY is not set for this chain' },
      { label: 'Operator key', ok: !!op, detail: op ? `${op.address} (${operatorSource() === 'variable' ? 'from PROPAMM_OPERATOR_KEY' : 'derived from the treasury key'})` : 'comes from the treasury key' },
    ]
    let inv: [bigint, bigint] | undefined
    let paused = false
    if (this.hook) {
      const h = { address: this.hook, abi: hookAbi } as const
      ;[inv, paused] = await Promise.all([pub.readContract({ ...h, functionName: 'inventory' }) as Promise<[bigint, bigint]>, pub.readContract({ ...h, functionName: 'paused' }) as Promise<boolean>])
    }
    const auto = PROP.mode === 'live' && PROP.autoDeploy
    items.push({ label: 'Hook deployed', ok: !!this.hook, detail: this.hook ?? (this.activation || (auto ? 'deploys itself once the treasury can pay' : 'run propammDeploy')) })
    const held = inv && fair ? (Number(inv[0]) / 10 ** D0) * fair + Number(inv[1]) / 10 ** D1 : 0
    items.push({ label: 'Hook funded', ok: held >= 1, detail: inv ? `${usd2(held)} held` : 'run propammFund after the deploy' })
    if (this.hook) items.push({ label: 'Hook not paused', ok: !paused, detail: paused ? 'run propammUnpause' : 'trading' })
    if (op) {
      const gas = (Number(await pub.getBalance({ address: op.address })) / 1e18) * (fair || 0)
      items.push({ label: 'Operator has gas', ok: gas >= PROP.operatorGasUsd / 3, detail: `${usd2(gas)} · refilled from the treasury in live mode` })
    }
    if (this.mode === 'live' && PROP.testTradeUsd) {
      const t = this.tests
      const line = (s: 'buy' | 'sell') => `${s === 'buy' ? 'Buy' : 'Sell'}: ${t[s].result ?? 'waiting for a fresh quote'}`
      items.push({ label: `Test trades ($${PROP.testTradeUsd} through the Universal Router)`, ok: !!t.buy.ok && !!t.sell.ok, optional: true, detail: `${line('buy')} · ${line('sell')}` })
    }
    items.push({ label: 'Mode set to live', ok: this.mode === 'live', detail: this.mode === 'live' ? 'live' : PROP.mode === 'live' ? (this.errors.get('setup') ?? 'waiting') : `set ${MODE_SETTING}=live` })
    items.push({ label: 'Storage kept across deploys', ok: !onRailway || !!volume, optional: true, detail: !onRailway ? 'local disk' : volume ? `volume at ${volume}` : 'no volume: the dashboard history resets on each deploy (funds and keys are not affected)' })
    this.ready = items
  }
  private lookedForHook = 0

  // ------------------------------------------------------------------ live

  private setupOperator() {
    this.operator = operatorAccount()!
    // Quotes go out on their own connection so they never queue behind the agent's reads.
    this.sender = createWalletClient({ account: this.operator, chain: chainDef, transport: http(RPC_URL, { timeout: 10_000, retryCount: 1 }) })
    console.log(`[propamm] operator ${this.operator.address}`)
  }

  private async readHook() {
    if (!this.hook || !this.operator) return
    const h = { address: this.hook, abi: hookAbi } as const
    const [quote, sizes, inv, paused, operator, limits, opWei, minPrice, maxPrice] = await Promise.all([
      pub.readContract({ ...h, functionName: 'quote' }) as Promise<[bigint, number, number, number]>,
      pub.readContract({ ...h, functionName: 'sizes' }) as Promise<[bigint, bigint]>,
      pub.readContract({ ...h, functionName: 'inventory' }) as Promise<[bigint, bigint]>,
      pub.readContract({ ...h, functionName: 'paused' }) as Promise<boolean>,
      pub.readContract({ ...h, functionName: 'operator' }) as Promise<Address>,
      pub.readContract({ ...h, functionName: 'limits' }) as Promise<[number, number, number, bigint, bigint]>,
      pub.getBalance({ address: this.operator.address }),
      pub.readContract({ ...h, functionName: 'minPriceX96' }) as Promise<bigint>,
      pub.readContract({ ...h, functionName: 'maxPriceX96' }) as Promise<bigint>,
    ])
    this.onChain = { priceX96: quote[0], updatedAt: quote[1], bidLeft: sizes[0], askLeft: sizes[1], paused, operator, inv0: inv[0], inv1: inv[1], maxAge: limits[0], minSpread: limits[1], maxJump: limits[2], maxBid: limits[3], maxAsk: limits[4], minPrice, maxPrice, opWei }
    if (this.nonce === undefined && this.inFlight === 0) this.nonce = await pub.getTransactionCount({ address: this.operator.address, blockTag: 'pending' })
    // A fresh book in live mode starts from whatever the hook holds.
    if (!this.book.start.native && !this.book.start.stable && !this.book.fills) this.book.start = this.inventory()
  }

  /** Now on the chain's clock, in seconds (an underestimate: block times are whole seconds). */
  private chainSec() {
    return (Date.now() + this.skewMs) / 1000
  }

  private async postLive(p: Posted) {
    if (!this.sender || !this.operator || !this.hook || this.nonce === undefined || !this.onChain) return
    if (this.inFlight > 0 || this.chainSec() < this.waitUntil) return
    const c = this.onChain
    // The hook checks the jump against its stored price: our last post once it is in, else what we read.
    const mine = this.lastPosted()
    const lastMid = mine && Date.now() - mine.at < 5_000 ? mine.mid : c.priceX96 ? priceX96ToUsd(c.priceX96, D0, D1) : 0
    const fresh = this.chainSec() - c.updatedAt <= c.maxAge || (mine !== undefined && Date.now() - mine.at < c.maxAge * 1000)
    // The hook refuses a jump past maxJump while the old quote is live: pull it and wait it out.
    const maxJump = c.maxJump ? Math.min(PROP.maxJumpBps, c.maxJump) : PROP.maxJumpBps
    if (fresh && lastMid && Math.abs(p.mid / lastMid - 1) * 1e4 > maxJump * 0.95) {
      // Wait out the newest quote on the hook: ours if it landed after the last read.
      const lastAt = Math.max(c.updatedAt, mine ? Math.ceil((mine.at + this.skewMs) / 1000) + 1 : 0)
      this.waitUntil = lastAt + c.maxAge + 2
      await this.send('cancelQuote', [])
      return
    }
    const args = [
      usdToPriceX96(p.mid, D0, D1),
      Math.min(5_000, Math.max(p.bidBps, PROP.minSpreadBps, c.minSpread)),
      Math.min(5_000, Math.max(p.askBps, PROP.minSpreadBps, c.minSpread)),
      min(BigInt(Math.floor(p.bidLeft * 1e9)) * 1_000_000_000n, c.maxBid),
      min(BigInt(Math.floor(p.askLeft * 1e9)) * 1_000_000_000n, c.maxAsk),
    ]
    const ok = await this.send('setQuote', args)
    if (ok) {
      // What the hook holds now, until the next read confirms it.
      Object.assign(c, { priceX96: args[0] as bigint, updatedAt: Math.ceil(this.chainSec()) + 1, bidLeft: args[3] as bigint, askLeft: args[4] as bigint })
      this.posted.push(p)
      if (this.posted.length > 2_000) this.posted.splice(0, this.posted.length - 2_000)
    }
  }

  private cancelling = false
  private async cancelLive() {
    const c = this.onChain
    if (this.cancelling || !c || (c.bidLeft === 0n && c.askLeft === 0n)) return
    if (this.chainSec() - c.updatedAt > c.maxAge) return
    this.cancelling = true
    try {
      if (await this.send('cancelQuote', [])) {
        c.bidLeft = 0n
        c.askLeft = 0n
      }
    } finally {
      this.cancelling = false
    }
  }

  /** Signs and sends one hook call from the operator with a locally tracked nonce. */
  private async send(fn: 'setQuote' | 'cancelQuote', args: unknown[]): Promise<boolean> {
    const nonce = this.nonce!
    this.nonce = nonce + 1
    this.inFlight++
    try {
      const hash = await this.sender!.writeContract({
        account: this.operator!,
        chain: chainDef,
        address: this.hook!,
        abi: hookAbi,
        functionName: fn,
        args,
        nonce,
        gas: GAS_LIMIT,
        maxFeePerGas: this.maxFeePerGas || 1_000_000_000n,
        maxPriorityFeePerGas: 0n,
      })
      this.book.pushes++
      void pub.waitForTransactionReceipt({ hash, timeout: 60_000 }).then(
        (rc) => {
          const paid = (Number(rc.gasUsed * rc.effectiveGasPrice) / 1e18) * this.feed.mid
          this.book.gasUsd += paid
          this.gasLog.push({ at: Date.now(), usd: paid })
          if (rc.status === 'success') {
            this.reverts = 0
            this.ok('send')
            return
          }
          this.errors.set('send', `${fn} reverted (${hash})`)
          if (++this.reverts >= 3) {
            this.reverts = 0
            this.revertPauseUntil = Date.now() + 60_000
            this.nonce = undefined
          }
        },
        () => {
          this.errors.set('send', `${fn} not confirmed (${hash})`)
          this.nonce = undefined
        },
      )
      return true
    } catch (e) {
      this.errors.set('send', `${fn}: ${(e as Error).message?.split('\n')[0] ?? e}`)
      this.nonce = undefined // read it again before the next send
      return false
    } finally {
      this.inFlight--
    }
  }

  private hookLogs(logs: Log[], timeOf: (b: bigint) => number) {
    for (const l of logs) {
      let ev: { eventName: string; args: Record<string, unknown> }
      try {
        ev = decodeHookLog(l)
      } catch {
        continue
      }
      if (ev.eventName === 'HookSwap') {
        const a0 = ev.args.amount0 as bigint
        const a1 = ev.args.amount1 as bigint
        const native = Number(a0 < 0n ? -a0 : a0) / 10 ** D0
        const usd = Number(a1 < 0n ? -a1 : a1) / 10 ** D1
        const t = timeOf(l.blockNumber!)
        const ref = l.transactionHash ?? ''
        if (native > 0) this.record({ t, side: a0 < 0n ? 'buy' : 'sell', native, usd, price: usd / native, fair: this.fairAt(t / 1000) || this.fair(), ref, ...(this.testTxs.has(ref.toLowerCase()) ? { test: true } : {}) })
      } else if ((ev.eventName === 'Deposited' || ev.eventName === 'Withdrawn') && (this.book.start.native || this.book.start.stable || this.book.fills)) {
        // Before the first read of the hook the starting inventory is unknown; that read includes it.
        const sign = ev.eventName === 'Deposited' ? 1 : -1
        const isNative = (ev.args.currency as string).toLowerCase() === '0x0000000000000000000000000000000000000000'
        const amt = Number(ev.args.amount as bigint) / 10 ** (isNative ? D0 : D1)
        if (isNative) this.book.start.native += sign * amt
        else this.book.start.stable += sign * amt
      }
    }
  }

  // ------------------------------------------------------------------ persistence and view

  private load(): Book {
    const fresh: Book = {
      version: 1,
      mode: this.mode,
      startedAt: Date.now(),
      start: { native: 0, stable: 0 },
      inv: { native: 0, stable: 0 },
      volumeUsd: 0,
      fills: 0,
      edgeUsd: 0,
      pushes: 0,
      gasUsd: 0,
      recent: [],
      hourly: {},
      lastBlock: '',
    }
    try {
      const b = JSON.parse(readFileSync(this.file, 'utf8')) as Book
      if (b.version === 1 && b.mode === this.mode) return { ...fresh, ...b }
    } catch {}
    return fresh
  }

  private save() {
    try {
      mkdirSync(CONFIG.dataDir, { recursive: true })
      writeFileSync(this.file + '.tmp', JSON.stringify(this.book))
      renameSync(this.file + '.tmp', this.file)
    } catch (e) {
      this.fail('save', e)
    }
  }

  /** Shadow books start once the first price arrives: half the capital in each currency. */
  seedShadow() {
    if (this.mode !== 'shadow' || this.book.start.native || this.book.start.stable || !this.fair()) return
    const half = PROP.shadowCapitalUsd / 2
    this.book.start = { native: half / this.fair(), stable: half }
    this.book.inv = { ...this.book.start }
    this.book.startedAt = Date.now()
  }

  /** For the burn (server/agent/propProfit.ts): live books only, once the hook has been read. */
  profitBook() {
    if (this.mode !== 'live' || !this.onChain || !this.fair()) return null
    return { startedAt: this.book.startedAt, realizedUsd: this.book.edgeUsd - this.book.gasUsd, vsHoldUsd: this.pnl() }
  }

  view() {
    this.seedShadow()
    // off: the parked hook's coins, valued at the agent's price of the native coin
    const parked = this.mode === 'off' ? this.parked : null
    const fair = this.fair() || (parked ? agent.s.ethUsd || 0 : 0)
    const inv = parked ? { native: parked.native, stable: parked.stable } : this.inventory()
    const q = this.activeAt(Date.now())
    const recent = this.book.recent
    const sum = (k: 'm5' | 'm30' | 'm120') => {
      const xs = recent.filter((f) => f[k] !== undefined)
      return { usd: xs.reduce((a, f) => a + (f[k] as number), 0), n: xs.length, bps: xs.length ? (xs.reduce((a, f) => a + (f[k] as number), 0) / xs.reduce((a, f) => a + f.usd, 0)) * 1e4 : 0 }
    }
    const hours = Math.max(1 / 60, (Date.now() - this.book.startedAt) / 3_600_000)
    return {
      chain: CONFIG.chain,
      chainName: NET.name,
      native: NET.native,
      mode: this.mode,
      status: this.status,
      pacing: this.status === 'quoting' ? this.pacing : '',
      nextQuoteAt: this.status === 'quoting' && this.pacing && this.paceNextAt > Date.now() ? this.paceNextAt : null,
      reason: this.reason,
      error: [...this.errors.values()].join(' · ') || null,
      symbol: PROP.symbol,
      feed: { mid: this.feed.mid, source: this.feed.source, ageSec: Number.isFinite(this.feed.age()) ? this.feed.age() : null, binanceSpreadBps: this.feed.spreadBps },
      basis: this.basis,
      fair,
      poolMid: this.poolMid,
      quote: q ? { mid: q.mid, bid: q.bid, ask: q.ask, bidUsd: q.bidLeft * q.bid, askUsd: q.askLeft * q.ask, ageSec: (Date.now() - q.at) / 1000 } : null,
      config: { halfSpreadBps: PROP.halfSpreadBps, volMult: PROP.volMult, pushBps: PROP.pushBps, sizeUsd: PROP.sizeUsd, maxAgeSec: PROP.maxAgeSec, heartbeatSec: PROP.heartbeatSec, skewBps: PROP.skewBps, maxLossUsd: this.lossLimit(), latencyMs: this.mode === 'shadow' ? PROP.latencyMs : null, capitalUsd: this.mode === 'shadow' ? PROP.shadowCapitalUsd : null },
      hook: this.hook ?? parked?.hook ?? null,
      /** Off: the hook's coins stay in it for Phase 2 and count in the treasury; no quote is posted. */
      parked: parked ? { hook: parked.hook, native: parked.native, stable: parked.stable, totalUsd: parked.native * fair + parked.stable, paused: parked.paused, at: parked.at } : null,
      operator: this.operator?.address ?? operatorAccount()?.address ?? null,
      readiness: this.ready,
      inventory: { native: inv.native, stable: inv.stable, nativeUsd: inv.native * fair, totalUsd: inv.native * fair + inv.stable },
      start: { ...this.book.start, totalUsd: this.book.start.native * fair + this.book.start.stable },
      pnlUsd: this.pnl(),
      edgeUsd: this.book.edgeUsd,
      gasUsd: this.book.gasUsd,
      gasPerPushUsd: this.gasPerPushUsd,
      volumeUsd: this.book.volumeUsd,
      fills: this.book.fills,
      pushes: this.book.pushes,
      markouts: { m5: sum('m5'), m30: sum('m30'), m120: sum('m120') },
      flow: { trades: this.flowSeen.trades, usd: this.flowSeen.usd },
      startedAt: this.book.startedAt,
      perDay: { volumeUsd: (this.book.volumeUsd / hours) * 24, pnlUsd: (this.pnl() / hours) * 24 },
      recent: recent.slice(0, 40),
      series: this.series,
    }
  }
}

const min = (a: bigint, b: bigint) => (a < b ? a : b)

function decodeHookLog(l: Log) {
  return decodeEventLog({ abi: hookAbi, data: l.data, topics: l.topics }) as unknown as { eventName: string; args: Record<string, unknown> }
}

async function retry<T>(f: () => Promise<T>, what: string): Promise<T> {
  for (let i = 0; ; i++) {
    try {
      return await f()
    } catch (e) {
      if (i >= 5) throw e
      console.error(`[propamm] ${what} failed (${(e as Error).message?.split('\n')[0]}); retrying`)
      await new Promise((r) => setTimeout(r, 2_000 * (i + 1)))
    }
  }
}

export type PropAmmView = ReturnType<PropAmm['view']>
