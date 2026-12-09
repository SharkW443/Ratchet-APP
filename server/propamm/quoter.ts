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
import { ADDR, NET, RPC_URL, chainDef, pub } from '../agent/chain.ts'
import { CONFIG } from '../agent/config.ts'
import { PROP, type PropMode } from './config.ts'
import { FairFeed } from './feed.ts'
import { flowPools, swapEvents, toTrade, type FlowPool, type Trade } from './flow.ts'
import { hookAbi, priceX96ToUsd, usdToPriceX96 } from './hook.ts'
import { hookAddress, operatorAccount } from './operator.ts'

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
  private file: string
  // live
  operator?: PrivateKeyAccount
  private sender?: ReturnType<typeof createWalletClient>
  private nonce?: number
  private inFlight = 0
  private onChain?: { priceX96: bigint; updatedAt: number; bidLeft: bigint; askLeft: bigint; paused: boolean; operator: Address; inv0: bigint; inv1: bigint; maxAge: number; opWei: bigint }
  private maxFeePerGas = 0n
  private waitUntil = 0
  /** Latest failure of each loop, cleared when that loop next succeeds. */
  private errors = new Map<string, string>()

  readonly hook = hookAddress()

  constructor() {
    if (this.mode === 'live' && !this.hook) {
      this.mode = 'shadow'
      this.errors.set('setup', 'live mode needs a deployed hook (PROPAMM_HOOK or the propammDeploy action); running in shadow')
    }
    this.file = join(CONFIG.dataDir, `propamm-${this.mode}.json`)
    this.book = this.load()
  }

  // ------------------------------------------------------------------ lifecycle

  async start() {
    if (PROP.mode === 'off') {
      this.status = 'off'
      return
    }
    this.feed.start()
    if (this.mode === 'live') this.setupOperator()
    this.pools = await retry(() => flowPools(), 'pool discovery')
    await retry(() => this.pickReferencePool(), 'reference pool')
    const head = await pub.getBlock()
    this.head = { number: head.number, time: Number(head.timestamp), blockMs: this.head.blockMs }
    if (!this.book.lastBlock || this.mode === 'shadow') this.book.lastBlock = head.number.toString()
    this.timers.push(setInterval(() => this.quoteLoop(), 250))
    this.timers.push(setInterval(() => void this.flowLoop().then(() => this.ok('flow'), (e) => this.fail('flow', e)), 2_000))
    this.timers.push(setInterval(() => void this.slowLoop().then(() => this.ok('chain read'), (e) => this.fail('chain read', e)), 10_000))
    this.timers.push(setInterval(() => this.save(), 30_000))
    void this.slowLoop().then(() => this.ok('chain read'), (e) => this.fail('chain read', e))
    console.log(`[propamm] ${this.mode} on ${NET.name}: ${PROP.symbol}, ±${PROP.halfSpreadBps} bp, push at ${PROP.pushBps} bp, ${this.pools.length} pools watched`)
  }

  stop() {
    for (const t of this.timers) clearInterval(t)
    this.feed.stop()
    this.save()
  }

  private fail(what: string, e: unknown) {
    this.errors.set(what, `${what}: ${(e as Error).message?.split('\n')[0] ?? e}`)
  }

  private ok(what: string) {
    this.errors.delete(what)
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
    const moved = last ? Math.max(Math.abs(bid / last.bid - 1), Math.abs(ask / last.ask - 1)) * 1e4 : Infinity
    const age = last ? (now - last.at) / 1000 : Infinity
    const left = this.mode === 'live' && this.onChain ? { bid: Number(this.onChain.bidLeft) / 1e18, ask: Number(this.onChain.askLeft) / 1e18 } : { bid: last?.bidLeft ?? 0, ask: last?.askLeft ?? 0 }
    const depleted = left.bid < bidLeft * 0.25 || left.ask < askLeft * 0.25
    if (moved >= PROP.pushBps || age >= PROP.heartbeatSec || (depleted && age >= 1)) {
      const p = { mid, bid, ask, bidBps, askBps, bidLeft, askLeft }
      if (this.mode === 'live') void this.postLive({ ...p, at: now })
      else this.postShadow({ ...p, at: now + PROP.latencyMs })
    }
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
    const loss = this.loss24h()
    if (loss > PROP.maxLossUsd) return `lost ${usd2(loss)} in 24 h, over the ${usd2(PROP.maxLossUsd)} limit`
    if (this.mode === 'live') {
      const c = this.onChain
      if (!c) return 'reading the hook'
      if (c.paused) return 'the hook is paused'
      if (this.operator && c.operator.toLowerCase() !== this.operator.address.toLowerCase()) return `the hook's operator is ${c.operator}, not this server's ${this.operator.address}`
      if (c.opWei < GAS_LIMIT * 2n * (this.maxFeePerGas || 1n)) return `the operator ${this.operator?.address} needs gas`
    }
    const inv = this.inventory()
    if (inv.native * fair + inv.stable < 1) return 'no inventory'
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
    const from = BigInt(this.book.lastBlock) + 1n
    if (from > n) return
    const to = n - from > 2_000n ? from + 2_000n : n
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
    this.book.hourly[h] = this.pnl()
    for (const k of Object.keys(this.book.hourly)) if (Number(k) < h - 48) delete this.book.hourly[k]
  }

  // ------------------------------------------------------------------ live

  private setupOperator() {
    this.operator = operatorAccount()
    // Quotes go out on their own connection so they never queue behind the agent's reads.
    this.sender = createWalletClient({ account: this.operator, chain: chainDef, transport: http(RPC_URL, { timeout: 10_000, retryCount: 1 }) })
    console.log(`[propamm] operator ${this.operator.address}`)
  }

  private async readHook() {
    if (!this.hook || !this.operator) return
    const h = { address: this.hook, abi: hookAbi } as const
    const [quote, sizes, inv, paused, operator, limits, opWei] = await Promise.all([
      pub.readContract({ ...h, functionName: 'quote' }) as Promise<[bigint, number, number, number]>,
      pub.readContract({ ...h, functionName: 'sizes' }) as Promise<[bigint, bigint]>,
      pub.readContract({ ...h, functionName: 'inventory' }) as Promise<[bigint, bigint]>,
      pub.readContract({ ...h, functionName: 'paused' }) as Promise<boolean>,
      pub.readContract({ ...h, functionName: 'operator' }) as Promise<Address>,
      pub.readContract({ ...h, functionName: 'limits' }) as Promise<[number, number, number, bigint, bigint]>,
      pub.getBalance({ address: this.operator.address }),
    ])
    this.onChain = { priceX96: quote[0], updatedAt: quote[1], bidLeft: sizes[0], askLeft: sizes[1], paused, operator, inv0: inv[0], inv1: inv[1], maxAge: limits[0], opWei }
    if (this.nonce === undefined && this.inFlight === 0) this.nonce = await pub.getTransactionCount({ address: this.operator.address, blockTag: 'pending' })
    // A fresh book in live mode starts from whatever the hook holds.
    if (!this.book.start.native && !this.book.start.stable && !this.book.fills) this.book.start = this.inventory()
  }

  private async postLive(p: Posted) {
    if (!this.sender || !this.operator || !this.hook || this.nonce === undefined || !this.onChain) return
    if (this.inFlight > 0 || Date.now() < this.waitUntil) return
    const c = this.onChain
    const lastMid = c.priceX96 ? priceX96ToUsd(c.priceX96, D0, D1) : 0
    const fresh = Date.now() / 1000 - c.updatedAt <= c.maxAge
    // The hook refuses a jump past maxJump while the old quote is live: pull it and wait it out.
    if (fresh && lastMid && Math.abs(p.mid / lastMid - 1) * 1e4 > PROP.maxJumpBps * 0.95) {
      this.waitUntil = (c.updatedAt + c.maxAge + 1) * 1000
      await this.send('cancelQuote', [])
      return
    }
    const args = [
      usdToPriceX96(p.mid, D0, D1),
      Math.min(5_000, Math.max(p.bidBps, PROP.minSpreadBps)),
      Math.min(5_000, Math.max(p.askBps, PROP.minSpreadBps)),
      BigInt(Math.floor(p.bidLeft * 1e9)) * 1_000_000_000n,
      BigInt(Math.floor(p.askLeft * 1e9)) * 1_000_000_000n,
    ]
    const ok = await this.send('setQuote', args)
    if (ok) {
      this.posted.push(p)
      if (this.posted.length > 2_000) this.posted.splice(0, this.posted.length - 2_000)
    }
  }

  private cancelling = false
  private async cancelLive() {
    const c = this.onChain
    if (this.cancelling || !c || (c.bidLeft === 0n && c.askLeft === 0n)) return
    if (Date.now() / 1000 - c.updatedAt > c.maxAge) return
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
          this.book.gasUsd += (Number(rc.gasUsed * rc.effectiveGasPrice) / 1e18) * this.feed.mid
          if (rc.status !== 'success') this.errors.set('send', `${fn} reverted (${hash})`)
          else this.ok('send')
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
        if (native > 0) this.record({ t, side: a0 < 0n ? 'buy' : 'sell', native, usd, price: usd / native, fair: this.fairAt(t / 1000) || this.fair(), ref: l.transactionHash ?? '' })
      } else if (ev.eventName === 'Deposited' || ev.eventName === 'Withdrawn') {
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

  view() {
    this.seedShadow()
    const fair = this.fair()
    const inv = this.inventory()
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
      reason: this.reason,
      error: [...this.errors.values()].join(' · ') || null,
      symbol: PROP.symbol,
      feed: { mid: this.feed.mid, source: this.feed.source, ageSec: Number.isFinite(this.feed.age()) ? this.feed.age() : null, binanceSpreadBps: this.feed.spreadBps },
      basis: this.basis,
      fair,
      poolMid: this.poolMid,
      quote: q ? { mid: q.mid, bid: q.bid, ask: q.ask, bidUsd: q.bidLeft * q.bid, askUsd: q.askLeft * q.ask, ageSec: (Date.now() - q.at) / 1000 } : null,
      config: { halfSpreadBps: PROP.halfSpreadBps, volMult: PROP.volMult, pushBps: PROP.pushBps, sizeUsd: PROP.sizeUsd, maxAgeSec: PROP.maxAgeSec, heartbeatSec: PROP.heartbeatSec, skewBps: PROP.skewBps, maxLossUsd: PROP.maxLossUsd, latencyMs: this.mode === 'shadow' ? PROP.latencyMs : null, capitalUsd: this.mode === 'shadow' ? PROP.shadowCapitalUsd : null },
      hook: this.hook ?? null,
      operator: this.operator?.address ?? null,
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
