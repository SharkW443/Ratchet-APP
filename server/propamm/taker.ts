// Pool arbitrage: the treasury trades the chain's own wrapped-native/stablecoin v3 pool back toward
// Binance's price whenever a swap leaves it further away than the pool's fee plus an edge.
//
// Why: the prop AMM's hook gets no outside trades (routers do not find it), while ordinary swaps in
// the public pools push their price around and nobody puts it back for seconds. Backtested on
// Elysium's 0.05% pool (December 2026, 4-hour windows): about $1.5–3 a day on $25 and $10–18 a
// day on $250; live it made about a third of that.
//
// Robinhood Chain: bots keep its 0.01% pool within about 1 bp of Binance, but its 0.05% pool trails
// Binance by about a second. A replay of 6 hours on exact block times found about 13 gaps an hour
// still open 0.7 s later. So there it starts in watch: it reads the pool and Binance exactly as it
// would live, and for each gap it checks the pool again when the trade would have landed, without
// sending anything. Once that record passes (an hour, enough trades that would have filled, more
// fills than reverts, a profit after gas) it goes live by itself, on a small book of its own.
//
// Fair is Binance's price times the chain's standing basis (the 10-minute median of the pools'
// price over Binance's). Every trade carries a minimum output that keeps it at or above fair after
// gas, so a gap that closed first makes it revert, which costs only gas.
//
// Inventory. Elysium: the treasury's wrapped coin and stablecoin (nothing else uses them there).
// Robinhood Chain (PROPAMM_TAKER_CAPITAL_USD): a book of its own, made once from the treasury's
// native coin (half wrapped, half changed into the stablecoin) and counted apart, so the agent's
// coin and the dollar picks' stablecoin in the same wallet are never traded or counted as profit.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { decodeEventLog, encodeAbiParameters, encodeFunctionData, encodePacked, keccak256, maxUint256, parseAbi, toHex, type Address, type Hex } from 'viem'
import { agent, otherNativeReserved, stopAlert } from '../agent/agent.ts'
import { ADDR, ETH, NET, chainDef, erc20Abi, permit2Abi, pub, routerAbi, treasury, wallet } from '../agent/chain.ts'
import { CONFIG } from '../agent/config.ts'
import { slot0, type Tx } from '../agent/v4.ts'
import { propammAdmin, run } from './admin.ts'
import { PROP } from './config.ts'
import { FairFeed } from './feed.ts'
import { hookAbi } from './hook.ts'
import type { PropAmm } from './quoter.ts'
import { bookFunding, lossHalt, planTrade, stopAlertDue, swapOut, watchVerdict, type TradePlan } from './takerRules.ts'

const factoryAbi = parseAbi(['function getPool(address, address, uint24) view returns (address)'])
const poolAbi = parseAbi([
  'function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16, uint16, uint16, uint8, bool)',
  'function liquidity() view returns (uint128)',
  'function token0() view returns (address)',
])
const transferAbi = parseAbi(['event Transfer(address indexed from, address indexed to, uint256 value)'])
const wethAbi = parseAbi(['function deposit() payable'])
const ZERO: Address = '0x0000000000000000000000000000000000000000'
const SD = NET.usd.stableDecimals
const Q96 = 2 ** 96
const SWAP_GAS = 220_000
const maxUint160 = (1n << 160n) - 1n
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

export type TakerMode = 'off' | 'watch' | 'live'

export interface TakerTrade {
  t: number
  /** buy = the treasury bought the coin (the pool was too cheap). */
  side: 'buy' | 'sell'
  native: number
  usd: number
  price: number
  fair: number
  /** Dollars over fair at the moment of the trade, after gas. */
  profitUsd: number
  gasUsd: number
  tx: string
}

/** A trade the watch would have sent, checked again when it would have landed. */
export interface WatchTrade {
  t: number
  side: 'buy' | 'sell'
  usd: number
  /** Distance from fair when seen, and when it would have landed, in bp. */
  devBps: number
  landedDevBps: number
  filled: boolean
  /** Dollars over fair after gas if filled; the revert's gas if not. */
  netUsd: number
}

interface Watch {
  startedAt: number
  seen: number
  fills: number
  reverts: number
  netUsd: number
  volumeUsd: number
  /** Its own pretend book, so sizes follow the inventory a live book would have. */
  inv?: { native: number; stable: number }
  recent: WatchTrade[]
}

interface Book {
  version: 1
  startedAt: number
  start?: { native: number; stable: number }
  /** Allocated mode: the coins that are the taker's (human units). */
  own?: { native: number; stable: number }
  trades: TakerTrade[]
  n: number
  profitUsd: number
  gasUsd: number
  volumeUsd: number
  reverts: number
  revertGasUsd: number
  watch?: Watch
}

/** A mode an owner chose (or the watch earned), kept while the configured mode stays the same. */
interface ModeFile {
  mode: TakerMode
  auto: boolean
  why: string
  at: number
  configMode: TakerMode
}

/** Universal Router: an exact-in swap through one v3 pool, paid from the sender through Permit2.
 *  Router 2.1 reads a sixth field, the per-hop slippage limits; left empty, as one pool needs none
 *  (without it the router takes the path's length for that list's offset and reverts SliceOutOfBounds). */
export function v3SwapTx(tokenIn: Address, tokenOut: Address, fee: number, amountIn: bigint, minOut: bigint, recipient: Address): Tx {
  const path = encodePacked(['address', 'uint24', 'address'], [tokenIn, fee, tokenOut])
  const input = encodeAbiParameters(
    [{ type: 'address' }, { type: 'uint256' }, { type: 'uint256' }, { type: 'bytes' }, { type: 'bool' }, { type: 'uint256[]' }],
    [recipient, amountIn, minOut, path, true, []],
  )
  const deadline = BigInt(Math.floor(Date.now() / 1000) + 120)
  return { label: 'v3 swap', to: ADDR.universalRouter, value: 0n, data: encodeFunctionData({ abi: routerAbi, functionName: 'execute', args: [toHex(new Uint8Array([0x00])), [input], deadline] }) }
}

export class Taker {
  readonly enabled = PROP.taker && !!treasury && !!wallet
  /** Its coins are a book of their own (see the top of this file). */
  readonly allocated = PROP.takerCapitalUsd > 0
  status: 'off' | 'starting' | 'setting up' | 'watching' | 'halted' = 'off'
  reason = ''
  mode: TakerMode = 'off'
  /** Goes live by itself once the watch record passes. */
  auto = PROP.takerAutoLive
  private modeWhy = ''
  private errors = new Map<string, string>()
  readonly feed = new FairFeed(PROP.symbol)
  private timers: ReturnType<typeof setInterval>[] = []
  /** Set by stop(); a start() still awaiting its setup then never starts its loops. */
  private stopped = false
  private pool?: { address: Address; fee: number; nativeIs0: boolean }
  private basisPool?: { address: Address; nativeIs0: boolean }
  private v4Id?: Hex
  private ratios: { t: number; r: number }[] = []
  /** What a trade may spend, raw: the wallet's coins, or in allocated mode the book's within them. */
  private inv = { native: 0n, stable: 0n }
  private ready = false
  private ticking = false
  private slowRunning = false
  private ticks = 0
  private trading = false
  private pauseUntil = 0
  private revertsInRow = 0
  /** The loss limit (its stop) halts the trading: alerted once a halt, at most once an hour. */
  private stopAlerted = false
  private stopAlertAt = 0
  private maxFee = 0n
  private gasUsd = 0.005
  private last?: { mid: number; fair: number; dev: number; at: number }
  private book: Book
  private file = join(CONFIG.dataDir, 'taker.json')
  private modeFile = join(CONFIG.dataDir, 'taker-mode.json')

  private amm: () => PropAmm

  constructor(amm: () => PropAmm) {
    this.amm = amm
    this.book = this.load()
    if (this.enabled) {
      this.mode = PROP.takerMode
      const m = this.loadMode()
      if (m && m.configMode === PROP.takerMode) {
        this.mode = m.mode
        this.auto = m.auto
        this.modeWhy = m.why
      }
    }
  }

  async start() {
    if (!this.enabled) return
    this.status = 'starting'
    this.feed.start()
    const address = await pub.readContract({ address: NET.usd.v3Factory, abi: factoryAbi, functionName: 'getPool', args: [ADDR.weth, ADDR.stable, PROP.takerPoolFee] })
    if (address === ZERO) {
      this.status = 'off'
      this.reason = `no ${PROP.takerPoolFee / 1e4}% v3 pool on this chain`
      return
    }
    const t0 = await pub.readContract({ address, abi: poolAbi, functionName: 'token0' })
    this.pool = { address, fee: PROP.takerPoolFee, nativeIs0: t0.toLowerCase() === ADDR.weth.toLowerCase() }
    if (PROP.takerBasisFee && PROP.takerBasisFee !== PROP.takerPoolFee) {
      const b = await pub.readContract({ address: NET.usd.v3Factory, abi: factoryAbi, functionName: 'getPool', args: [ADDR.weth, ADDR.stable, PROP.takerBasisFee] })
      if (b !== ZERO) {
        const b0 = await pub.readContract({ address: b, abi: poolAbi, functionName: 'token0' })
        this.basisPool = { address: b, nativeIs0: b0.toLowerCase() === ADDR.weth.toLowerCase() }
      }
    }
    // The busiest v4 pool joins the basis, so one pool's own drift does not become "fair".
    this.v4Id = keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'address' }, { type: 'uint24' }, { type: 'int24' }, { type: 'address' }], [ETH, ADDR.stable, 3000, 60, ZERO]))
    console.log(`[taker] ${NET.name}: ${this.mode}, v3 ${PROP.takerPoolFee / 1e4}% pool ${address}${this.basisPool ? `, basis also from the ${PROP.takerBasisFee / 1e4}% pool` : ''}, edge ${PROP.takerEdgeBps} bp, at most ${usd(PROP.takerMaxTradeUsd)} a trade${this.allocated ? `, its own ${usd(PROP.takerCapitalUsd)} book` : ''}`)
    // Once a second: the public RPC counts every call, and gaps in this pool last seconds.
    if (this.stopped) return
    this.timers.push(setInterval(() => void this.tick(), 1_000))
    this.timers.push(
      setInterval(() => {
        // a read still waiting on a slow node is not joined by another
        if (this.slowRunning) return
        this.slowRunning = true
        void this.slow()
          .then(() => this.errors.delete('slow'), (e) => this.errors.set('slow', msg(e)))
          .finally(() => (this.slowRunning = false))
      }, 15_000),
    )
    this.timers.push(setInterval(() => this.save(), 30_000))
    void this.slow().catch((e) => this.errors.set('slow', msg(e)))
  }

  async stop() {
    this.stopped = true
    for (const t of this.timers) clearInterval(t)
    this.timers = []
    this.feed.stop()
    this.save()
    if (this.enabled) {
      this.status = 'off'
      this.reason = 'stopped'
    }
  }

  /** Switch between off, watch and live. Kept across restarts while the configured mode is unchanged. */
  setMode(mode: TakerMode, why: string, auto = false) {
    if (!this.enabled) throw new Error('the pool arbitrage is not running on this chain')
    this.mode = mode
    this.auto = auto
    this.modeWhy = why
    this.ready = false // live: setup runs again (approvals, and the book on its first start)
    if (mode === 'watch' && !this.book.watch) this.book.watch = this.freshWatch()
    this.status = mode === 'off' ? 'off' : 'starting'
    this.reason = why
    console.log(`[taker] ${mode}: ${why}`)
    try {
      mkdirSync(CONFIG.dataDir, { recursive: true })
      const f: ModeFile = { mode, auto, why, at: Date.now(), configMode: PROP.takerMode }
      writeFileSync(this.modeFile, JSON.stringify(f))
    } catch (e) {
      this.errors.set('save', msg(e))
    }
    this.save()
    return this.view()
  }

  /** Stablecoin the dollar picks must leave alone: the taker's own, in allocated live mode. */
  reservedStable(): bigint {
    if (!this.enabled || !this.allocated || !this.book.own) return 0n
    return BigInt(Math.floor(this.book.own.stable * 10 ** SD))
  }

  /** Raw coins of `token` that are the taker's own book in allocated live mode (its WETH and stablecoin):
   *  another book must not spend them. */
  reservedOf(token: string): bigint {
    if (!this.enabled || !this.allocated || !this.book.own) return 0n
    const t = token.toLowerCase()
    if (t === ADDR.stable.toLowerCase()) return this.reservedStable()
    if (t === ADDR.weth.toLowerCase()) return BigInt(Math.floor(this.book.own.native * 1e18))
    return 0n
  }

  // ------------------------------------------------------------------ setup and housekeeping

  private async slow() {
    const block = await pub.getBlock()
    const fee = block.baseFeePerGas ?? (await pub.getGasPrice())
    this.maxFee = fee * 2n + 1n
    if (this.feed.mid) this.gasUsd = ((Number(fee) * SWAP_GAS) / 1e18) * this.feed.mid
    if (this.mode === 'watch') {
      if (!this.book.watch) this.book.watch = this.freshWatch()
      this.ready = true
      const v = watchVerdict(this.book.watch, Date.now(), PROP.takerWatchMin, PROP.takerWatchMinFills)
      if (v.live && this.auto) this.setMode('live', `went live by itself: ${v.why}`, false)
      return
    }
    if (this.mode !== 'live') return
    if (!this.ready) await this.setup()
    if (this.ready) await this.readInventory()
  }

  private freshWatch(): Watch {
    return { startedAt: Date.now(), seen: 0, fills: 0, reverts: 0, netUsd: 0, volumeUsd: 0, recent: [] }
  }

  /** Each live start: approvals for the Universal Router through Permit2. Elysium: the prop AMM hook's
   *  coins come back to the treasury, and the very first setup wraps the native coin above the gas
   *  reserve. Allocated mode: the very first setup makes the taker's own book from the native coin. */
  private async setup() {
    const fair = this.feed.mid
    if (!fair || this.feed.age() > 5 || !this.pool) return
    this.status = 'setting up'
    const amm = this.amm()
    if (PROP.takerUseHook && !this.allocated && !amm.resolved) {
      this.reason = 'waiting for the prop AMM to find its hook'
      return
    }
    if (PROP.takerUseHook && !this.allocated && amm.hook) {
      const [n, s] = (await pub.readContract({ address: amm.hook, abi: hookAbi, functionName: 'inventory' })) as [bigint, bigint]
      // once the multisig owns the hook, only its owners can take the coins out
      const owner = (await pub.readContract({ address: amm.hook, abi: hookAbi, functionName: 'owner' })) as string
      if ((Number(n) / 1e18) * fair + Number(s) / 10 ** SD >= 1 && owner.toLowerCase() === treasury!.address.toLowerCase()) {
        console.log('[taker] moving the prop AMM hook\'s coins back to the treasury')
        this.reason = 'moving the prop AMM hook\'s coins to the treasury'
        await propammAdmin(amm, 'propammWithdraw', { send: true })
      }
    }
    const me = treasury!.address
    const txs: Tx[] = []
    const wei = await pub.getBalance({ address: me })
    let fund: { wrapWei: bigint; sellWei: bigint; usd: number } | null = null
    if (this.allocated && !this.book.start) {
      // the native coin above the gas reserve, the coin set aside for the burn, what another book keeps
      // and a $3 cushion
      const keep = BigInt(Math.ceil((CONFIG.gasReserveEth + 3 / fair) * 1e18)) + BigInt(agent.s.feeEth || '0') + otherNativeReserved()
      const freeUsd = wei > keep ? (Number(wei - keep) / 1e18) * fair : 0
      const use = bookFunding(PROP.takerCapitalUsd, freeUsd)
      if (!use) return this.halt(`its book needs at least $10 of free ${NET.native}; ${usd(freeUsd)} is free`)
      const wrapWei = BigInt(Math.floor((use / fair) * 1e18))
      fund = { wrapWei, sellWei: wrapWei / 2n, usd: use }
      txs.push({ label: `wrap ${(Number(wrapWei) / 1e18).toFixed(6)} ${NET.native} for its ${usd(use)} book`, to: ADDR.weth, value: wrapWei, data: encodeFunctionData({ abi: wethAbi, functionName: 'deposit' }) })
    } else if (!this.allocated) {
      const keep = BigInt(Math.ceil((CONFIG.gasReserveEth + 2 / fair) * 1e18)) // reserve plus $2 for gas
      if (!this.book.start && wei > keep && (Number(wei - keep) / 1e18) * fair >= 1) {
        txs.push({ label: `wrap ${(Number(wei - keep) / 1e18).toFixed(6)} ${NET.native}`, to: ADDR.weth, value: wei - keep, data: encodeFunctionData({ abi: wethAbi, functionName: 'deposit' }) })
      }
    }
    const now = Math.floor(Date.now() / 1000)
    for (const token of [ADDR.weth, ADDR.stable]) {
      const [erc, p2] = await Promise.all([
        pub.readContract({ address: token, abi: erc20Abi, functionName: 'allowance', args: [me, ADDR.permit2] }),
        pub.readContract({ address: ADDR.permit2, abi: permit2Abi, functionName: 'allowance', args: [me, token, ADDR.universalRouter] }),
      ])
      const name = token === ADDR.weth ? `wrapped ${NET.native}` : 'the stablecoin'
      if (erc < maxUint256 / 2n) txs.push({ label: `approve ${name} for Permit2`, to: token, value: 0n, data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [ADDR.permit2, maxUint256] }) })
      if (p2[0] < maxUint160 / 2n || p2[1] < now + 7 * 86_400) {
        txs.push({ label: `let the Universal Router spend ${name}`, to: ADDR.permit2, value: 0n, data: encodeFunctionData({ abi: permit2Abi, functionName: 'approve', args: [token, ADDR.universalRouter, maxUint160, now + 30 * 86_400] }) })
      }
    }
    if (fund) {
      // half the book into the stablecoin through the pool it trades, at no less than 99% of fair
      const minOut = BigInt(Math.floor((Number(fund.sellWei) / 1e18) * fair * 0.99 * 10 ** SD))
      txs.push({ ...v3SwapTx(ADDR.weth, ADDR.stable, this.pool.fee, fund.sellWei, minOut, me), label: `change half the book into the stablecoin` })
    }
    if (txs.length) {
      console.log(`[taker] setup: ${txs.map((t) => t.label).join(', ')}`)
      this.reason = txs.map((t) => t.label).join(', ')
      const res = (await run(txs, true)) as { txs?: string[] }
      if (fund) {
        // the stablecoin the change brought in, from the swap's own transfer to the treasury
        const hash = (res.txs ?? []).at(-1)?.split('/').pop() as Hex | undefined
        const rc = hash ? await pub.getTransactionReceipt({ hash }) : null
        let got = 0n
        for (const lg of rc?.logs ?? []) {
          if (lg.address.toLowerCase() !== ADDR.stable.toLowerCase()) continue
          try {
            const ev = decodeEventLog({ abi: transferAbi, data: lg.data, topics: lg.topics })
            if ((ev.args.to as string).toLowerCase() === me.toLowerCase()) got += ev.args.value as bigint
          } catch {}
        }
        if (!got) throw new Error('the change into the stablecoin left no trace; the book was not started')
        this.book.own = { native: Number(fund.wrapWei - fund.sellWei) / 1e18, stable: Number(got) / 10 ** SD }
        this.book.start = { ...this.book.own }
        this.book.startedAt = Date.now()
        console.log(`[taker] its book: ${this.book.own.native.toFixed(6)} wrapped ${NET.native} and ${usd(this.book.own.stable)}`)
      }
    }
    await this.readInventory()
    if (!this.book.start) this.book.start = this.held()
    this.ready = true
    this.status = 'starting'
    this.reason = ''
    this.save()
  }

  private async readInventory() {
    const me = treasury!.address
    const [n, s] = await Promise.all([
      pub.readContract({ address: ADDR.weth, abi: erc20Abi, functionName: 'balanceOf', args: [me] }),
      pub.readContract({ address: ADDR.stable, abi: erc20Abi, functionName: 'balanceOf', args: [me] }),
    ])
    if (this.allocated) {
      const own = this.book.own ?? { native: 0, stable: 0 }
      const on = BigInt(Math.floor(own.native * 1e18))
      const os = BigInt(Math.floor(own.stable * 10 ** SD))
      this.inv = { native: n < on ? n : on, stable: s < os ? s : os }
    } else {
      this.inv = { native: n, stable: s }
    }
  }

  private held() {
    if (this.allocated) return this.book.own ? { ...this.book.own } : { native: 0, stable: 0 }
    const dust = (x: number) => (x < 1e-9 ? 0 : x) // a sale of the whole balance can leave a few wei
    return { native: dust(Number(this.inv.native) / 1e18), stable: dust(Number(this.inv.stable) / 10 ** SD) }
  }

  // ------------------------------------------------------------------ the loop

  /** Pool price in dollars per coin from a sqrt price, and its square root in raw stable per raw coin. */
  private priceOf(sqrtPX96: bigint, nativeIs0: boolean) {
    const r = Number(sqrtPX96) / Q96
    const s = nativeIs0 ? r : 1 / r
    return { mid: s * s * 10 ** (18 - SD), s }
  }

  private basis() {
    const cut = Date.now() - 600_000
    while (this.ratios.length && this.ratios[0].t < cut) this.ratios.shift()
    if (this.ratios.length < 30) return 0
    const xs = this.ratios.map((x) => x.r).sort((a, b) => a - b)
    return xs[Math.floor(xs.length / 2)]
  }

  private async tick() {
    if (!this.ready || this.ticking || this.trading || !this.pool || this.mode === 'off') return
    this.ticking = true
    try {
      const fair0 = this.feed.mid
      if (!fair0 || this.feed.age() > 2) return this.halt('no fresh Binance price')
      const p = this.pool
      const withV4 = this.v4Id && this.ticks++ % 5 === 0 // the basis is a 10-minute median; a sample every 5 s is plenty
      const [s0, L, v4, b0] = await Promise.all([
        pub.readContract({ address: p.address, abi: poolAbi, functionName: 'slot0' }),
        pub.readContract({ address: p.address, abi: poolAbi, functionName: 'liquidity' }),
        withV4 ? slot0(this.v4Id!).catch(() => undefined) : Promise.resolve(undefined),
        this.basisPool ? pub.readContract({ address: this.basisPool.address, abi: poolAbi, functionName: 'slot0' }).catch(() => undefined) : Promise.resolve(undefined),
      ])
      const now = Date.now()
      const { mid, s } = this.priceOf(s0[0], p.nativeIs0)
      this.ratios.push({ t: now, r: mid / fair0 })
      if (v4 && v4.liquidity > 0n) this.ratios.push({ t: now, r: this.priceOf(v4.sqrtP, true).mid / fair0 })
      if (b0 && this.basisPool) this.ratios.push({ t: now, r: this.priceOf(b0[0], this.basisPool.nativeIs0).mid / fair0 })
      const basis = this.basis()
      if (!basis) {
        this.status = 'starting'
        this.reason = 'measuring the chain\'s basis to Binance (25 s)'
        return
      }
      const fair = fair0 * basis
      const dev = mid / fair - 1
      this.last = { mid, fair, dev, at: now }
      const why = this.haltReason(dev, fair)
      if (why) return this.halt(why.why, why.stop)
      this.stopAlerted = false
      if (this.status !== 'watching') console.log(`[taker] watching${this.mode === 'watch' ? ' (no trades sent)' : ''}`)
      this.status = 'watching'
      this.reason = this.mode === 'watch' ? this.watchReason() : ''
      const fee = p.fee / 1e6
      const edge = PROP.takerEdgeBps / 1e4
      this.errors.delete('tick')
      if (Math.abs(dev) <= fee + edge) return
      const side = dev > 0 ? 'sell' : 'buy'
      if (this.mode === 'watch') return await this.watchTrade(side, s, Number(L), fair, basis, dev, fee, edge)
      await this.trade(side, s, Number(L), fair, fee, edge)
    } catch (e) {
      this.errors.set('tick', msg(e))
    } finally {
      this.ticking = false
    }
  }

  private watchReason() {
    const w = this.book.watch
    if (!w) return ''
    const v = watchVerdict(w, Date.now(), PROP.takerWatchMin, PROP.takerWatchMinFills)
    return `watch only, nothing sent: ${v.live ? (this.auto ? 'passed; going live' : 'passed; an owner keeps it in watch') : v.why}`
  }

  /** Why it trades nothing now, and whether that is its stop (the loss limit), or null. */
  private haltReason(dev: number, fair: number): { why: string; stop: boolean } | null {
    if (Math.abs(dev) > 0.03) return { why: `the pool is ${(dev * 100).toFixed(1)}% from Binance; waiting for them to agree`, stop: false }
    if (this.mode === 'watch') return null
    if (Date.now() < this.pauseUntil) return { why: `${this.book.reverts} trades reverted; paused until ${new Date(this.pauseUntil).toISOString().slice(11, 16)} UTC`, stop: false }
    const loss = lossHalt(this.pnl(fair), PROP.takerMaxLossUsd)
    if (loss) return { why: loss, stop: true }
    const h = this.held()
    if (h.native * fair + h.stable < 1) return { why: this.allocated ? 'its book holds nothing' : 'no wrapped coin or stablecoin in the treasury', stop: false }
    return null
  }

  private halt(why: string, stop = false) {
    if (this.status !== 'halted' || this.reason !== why) console.log(`[taker] halted: ${why}`)
    this.status = 'halted'
    this.reason = why
    if (!stop) return
    // its stop: the owners hear of it once per halt (at most once an hour); it sends nothing while past the limit
    if (stopAlertDue({ stopped: true, alerted: this.stopAlerted, lastAlertAt: this.stopAlertAt }, Date.now())) {
      this.stopAlertAt = Date.now()
      stopAlert({ title: 'Stop: the pool arbitrage halted at its loss limit', detail: `It is ${why}. It sends no trade while past the limit; its coins stay in the treasury. An owner can keep it in watch only (takerWatch) or off (takerOff).` })
    }
    this.stopAlerted = true
  }

  private plan(side: 'buy' | 'sell', s0: number, L: number, fair: number, fee: number, edge: number, inv: { native: number; stable: number }): TradePlan | null {
    return planTrade({ side, s0, L, fair, fee, edge, native: inv.native, stable: inv.stable, maxUsd: PROP.takerMaxTradeUsd, gasUsd: this.gasUsd, stableDec: SD })
  }

  /** Watch: the trade it would send now, then the pool as it is when that trade would have landed. */
  private async watchTrade(side: 'buy' | 'sell', s0: number, L: number, fair: number, basis: number, dev: number, fee: number, edge: number) {
    const w = this.book.watch ?? (this.book.watch = this.freshWatch())
    if (!w.inv) w.inv = { native: (PROP.takerCapitalUsd || 50) / 2 / fair, stable: (PROP.takerCapitalUsd || 50) / 2 }
    const plan = this.plan(side, s0, L, fair, fee, edge, { native: w.inv.native * 1e18, stable: w.inv.stable * 10 ** SD })
    if (!plan) return
    this.trading = true
    try {
      await sleep(PROP.takerWatchLatencyMs)
      const p = this.pool!
      const [s1, L1] = await Promise.all([
        pub.readContract({ address: p.address, abi: poolAbi, functionName: 'slot0' }),
        pub.readContract({ address: p.address, abi: poolAbi, functionName: 'liquidity' }),
      ])
      const { mid, s } = this.priceOf(s1[0], p.nativeIs0)
      const fair1 = (this.feed.mid || fair / basis) * basis
      const out = swapOut(side, plan.amountIn, s, Number(L1), fee)
      const filled = out >= plan.minOut
      const sell = side === 'sell'
      const inUsd = sell ? (plan.amountIn / 1e18) * fair1 : plan.amountIn / 10 ** SD
      const outUsd = sell ? out / 10 ** SD : (out / 1e18) * fair1
      const netUsd = filled ? outUsd - inUsd - this.gasUsd : -this.gasUsd * 0.4 // a revert stops early
      w.seen++
      if (filled) {
        w.fills++
        w.volumeUsd += inUsd
        if (sell) w.inv = { native: w.inv.native - plan.amountIn / 1e18, stable: w.inv.stable + out / 10 ** SD }
        else w.inv = { native: w.inv.native + out / 1e18, stable: w.inv.stable - plan.amountIn / 10 ** SD }
      } else w.reverts++
      w.netUsd += netUsd
      w.recent.push({ t: Date.now(), side, usd: inUsd, devBps: dev * 1e4, landedDevBps: (mid / fair1 - 1) * 1e4, filled, netUsd })
      if (w.recent.length > 50) w.recent.splice(0, w.recent.length - 50)
      console.log(`[taker] watch: would ${side} $${inUsd.toFixed(2)} at ${(dev * 1e4).toFixed(1)} bp; ${PROP.takerWatchLatencyMs} ms later ${filled ? `fills, ${netUsd >= 0 ? '+' : ''}$${netUsd.toFixed(4)} after gas` : 'the gap had closed: it would revert'}`)
    } finally {
      this.trading = false
    }
  }

  /** Trades the pool back toward fair·(1 ± (fee + edge)), within the inventory and the size cap. */
  private async trade(side: 'buy' | 'sell', s0: number, L: number, fair: number, fee: number, edge: number) {
    const p = this.pool!
    const sell = side === 'sell'
    const plan = this.plan(side, s0, L, fair, fee, edge, { native: Number(this.inv.native), stable: Number(this.inv.stable) })
    if (!plan) return
    const amt = BigInt(Math.floor(plan.amountIn))
    // Never below fair after gas: the floor that makes a closed gap revert instead of losing.
    const minOut = BigInt(Math.ceil(plan.minOut))
    const [tin, tout] = sell ? [ADDR.weth, ADDR.stable] : [ADDR.stable, ADDR.weth]
    const tx = v3SwapTx(tin, tout, p.fee, amt, minOut, treasury!.address)
    if (agent.busy) return // the agent or an owner action holds the treasury's nonce; next tick
    agent.busy = true
    this.trading = true
    const me = treasury!.address
    try {
      if (PROP.takerPrecheck) {
        try {
          await pub.call({ account: me, to: tx.to, data: tx.data })
        } catch {
          return // the gap closed while we looked
        }
      }
      const bal = () =>
        Promise.all([
          pub.readContract({ address: ADDR.weth, abi: erc20Abi, functionName: 'balanceOf', args: [me] }),
          pub.readContract({ address: ADDR.stable, abi: erc20Abi, functionName: 'balanceOf', args: [me] }),
        ])
      const before = this.allocated ? await bal() : null
      const before0 = { ...this.inv }
      const hash = await wallet!.sendTransaction({ account: treasury!, chain: chainDef, to: tx.to, data: tx.data, value: 0n, gas: BigInt(SWAP_GAS * 2), maxFeePerGas: this.maxFee || undefined, maxPriorityFeePerGas: 0n })
      const rc = await pub.waitForTransactionReceipt({ hash, timeout: 30_000, pollingInterval: 250 })
      const gasUsd = (Number(rc.gasUsed * rc.effectiveGasPrice) / 1e18) * fair
      this.book.gasUsd += gasUsd
      if (rc.status !== 'success') {
        await this.readInventory()
        this.book.reverts++
        this.book.revertGasUsd += gasUsd
        this.errors.set('trade', `${side} reverted (${hash})`)
        if (++this.revertsInRow >= 3) {
          this.revertsInRow = 0
          this.pauseUntil = Date.now() + 300_000
        }
        return
      }
      this.revertsInRow = 0
      this.errors.delete('trade')
      let dn: number
      let ds: number
      if (before) {
        // the wallet moved only by this trade while it held the lock
        const after = await bal()
        dn = Math.abs(Number(after[0] - before[0])) / 1e18
        ds = Math.abs(Number(after[1] - before[1])) / 10 ** SD
        const own = this.book.own ?? { native: 0, stable: 0 }
        this.book.own = sell ? { native: own.native - dn, stable: own.stable + ds } : { native: own.native + dn, stable: own.stable - ds }
        await this.readInventory()
      } else {
        await this.readInventory()
        dn = Math.abs(Number(this.inv.native - before0.native)) / 1e18
        ds = Math.abs(Number(this.inv.stable - before0.stable)) / 10 ** SD
      }
      const profitUsd = (sell ? ds - dn * fair : dn * fair - ds) - gasUsd
      const t: TakerTrade = { t: Date.now(), side, native: dn, usd: ds, price: ds / dn, fair, profitUsd, gasUsd, tx: hash }
      this.book.trades.push(t)
      if (this.book.trades.length > 200) this.book.trades.splice(0, this.book.trades.length - 200)
      this.book.n++
      this.book.profitUsd += profitUsd
      this.book.volumeUsd += ds
      console.log(`[taker] ${side === 'sell' ? 'sold' : 'bought'} ${dn.toFixed(4)} ${NET.native} at $${t.price.toFixed(4)} (fair $${fair.toFixed(4)}): ${profitUsd >= 0 ? '+' : ''}$${profitUsd.toFixed(4)} after gas`)
    } catch (e) {
      this.errors.set('trade', msg(e))
      this.revertsInRow++
    } finally {
      agent.busy = false
      this.trading = false
    }
  }

  // ------------------------------------------------------------------ accounting and view

  /** Dollars against holding the starting coins, both at today's fair price, after gas. */
  pnl(fair = this.last?.fair ?? this.feed.mid) {
    const a = this.book.start
    if (!a || !fair) return 0
    const h = this.held()
    return (h.native - a.native) * fair + (h.stable - a.stable) - this.book.gasUsd
  }

  private load(): Book {
    const fresh: Book = { version: 1, startedAt: Date.now(), trades: [], n: 0, profitUsd: 0, gasUsd: 0, volumeUsd: 0, reverts: 0, revertGasUsd: 0 }
    try {
      return { ...fresh, ...(JSON.parse(readFileSync(this.file, 'utf8')) as Book) }
    } catch {
      return fresh
    }
  }

  private loadMode(): ModeFile | null {
    try {
      return JSON.parse(readFileSync(this.modeFile, 'utf8')) as ModeFile
    } catch {
      return null
    }
  }

  private save() {
    try {
      mkdirSync(CONFIG.dataDir, { recursive: true })
      writeFileSync(`${this.file}.tmp`, JSON.stringify(this.book))
      renameSync(`${this.file}.tmp`, this.file)
    } catch (e) {
      this.errors.set('save', msg(e))
    }
  }

  /** For the burn (server/agent/propProfit.ts): null until it trades live with known starting coins. */
  profitBook() {
    if (!this.enabled || this.status === 'off' || this.mode !== 'live' || !this.book.start || !this.last?.fair) return null
    return { startedAt: this.book.startedAt, realizedUsd: this.book.profitUsd - this.book.revertGasUsd, vsHoldUsd: this.pnl() }
  }

  view() {
    if (!this.enabled) return null
    const fair = this.last?.fair ?? 0
    const h = this.held()
    const live = !!this.book.start
    const hours = Math.max(0.25, (Date.now() - this.book.startedAt) / 3_600_000)
    const w = this.book.watch
    return {
      status: this.status,
      reason: this.reason,
      error: [...this.errors.values()].at(-1) ?? null,
      mode: this.mode,
      modeWhy: this.modeWhy,
      auto: this.auto,
      capitalUsd: PROP.takerCapitalUsd,
      pool: this.pool ? { address: this.pool.address, feeBps: this.pool.fee / 100 } : null,
      edgeBps: PROP.takerEdgeBps,
      maxTradeUsd: PROP.takerMaxTradeUsd,
      maxLossUsd: PROP.takerMaxLossUsd,
      fair,
      poolMid: this.last?.mid ?? 0,
      devBps: this.last ? this.last.dev * 1e4 : 0,
      inventory: { native: h.native, stable: h.stable, totalUsd: h.native * fair + h.stable },
      start: this.book.start ?? null,
      pnlUsd: live ? this.pnl() : 0,
      profitUsd: this.book.profitUsd,
      gasUsd: this.book.gasUsd,
      trades: this.book.n,
      reverts: this.book.reverts,
      volumeUsd: this.book.volumeUsd,
      startedAt: this.book.startedAt,
      perDay: { pnlUsd: live ? (this.pnl() / hours) * 24 : 0 },
      recent: this.book.trades.slice(-15).reverse(),
      watch: w
        ? {
            startedAt: w.startedAt,
            seen: w.seen,
            fills: w.fills,
            reverts: w.reverts,
            netUsd: w.netUsd,
            volumeUsd: w.volumeUsd,
            latencyMs: PROP.takerWatchLatencyMs,
            minMinutes: PROP.takerWatchMin,
            minFills: PROP.takerWatchMinFills,
            verdict: watchVerdict(w, Date.now(), PROP.takerWatchMin, PROP.takerWatchMinFills),
            recent: w.recent.slice(-10).reverse(),
          }
        : null,
    }
  }
}

const usd = (x: number) => `$${x.toFixed(2)}`
/** viem's short message alone ("RPC Request failed.") hides the node's reason; keep its details. */
const msg = (e: unknown) => {
  const x = e as { shortMessage?: string; details?: string; message?: string }
  const head = x?.shortMessage ?? (x?.message ?? String(e)).split('\n')[0]
  return (x?.details && !head.includes(x.details) ? `${head} ${x.details}` : head).slice(0, 300)
}
