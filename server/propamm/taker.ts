// Pool arbitrage: the treasury trades the chain's own wrapped-native/stablecoin v3 pool back toward
// Binance's price whenever a swap leaves it further away than the pool's fee plus an edge.
//
// Why: the prop AMM's hook gets no outside trades (routers do not find it), while ordinary swaps in
// the public pools push their price around and nobody puts it back for seconds. Backtested on
// Elysium's 0.05% pool (December 2026, 4-hour windows): about $1.5–3 a day on $25 and $10–18 a
// day on $250. On Robinhood Chain bots close every gap within a second, so it is off there.
//
// Fair is Binance's price times the chain's standing basis (the 10-minute median of the pools'
// price over Binance's). Every trade carries a minimum output that keeps it at or above fair after
// gas, so a gap that closed first makes it revert, which costs only gas. The inventory is the
// treasury's wrapped coin and stablecoin; its native coin stays the gas reserve.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { encodeAbiParameters, encodeFunctionData, encodePacked, keccak256, maxUint256, parseAbi, toHex, type Address, type Hex } from 'viem'
import { agent } from '../agent/agent.ts'
import { ADDR, ETH, NET, chainDef, erc20Abi, permit2Abi, pub, routerAbi, treasury, wallet } from '../agent/chain.ts'
import { CONFIG } from '../agent/config.ts'
import { slot0, type Tx } from '../agent/v4.ts'
import { propammAdmin, run } from './admin.ts'
import { PROP } from './config.ts'
import { FairFeed } from './feed.ts'
import { hookAbi } from './hook.ts'
import type { PropAmm } from './quoter.ts'

const factoryAbi = parseAbi(['function getPool(address, address, uint24) view returns (address)'])
const poolAbi = parseAbi([
  'function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16, uint16, uint16, uint8, bool)',
  'function liquidity() view returns (uint128)',
  'function token0() view returns (address)',
])
const wethAbi = parseAbi(['function deposit() payable'])
const ZERO: Address = '0x0000000000000000000000000000000000000000'
const SD = NET.usd.stableDecimals
const Q96 = 2 ** 96
const SWAP_GAS = 220_000
const maxUint160 = (1n << 160n) - 1n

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

interface Book {
  version: 1
  startedAt: number
  start?: { native: number; stable: number }
  trades: TakerTrade[]
  n: number
  profitUsd: number
  gasUsd: number
  volumeUsd: number
  reverts: number
  revertGasUsd: number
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
  status: 'off' | 'starting' | 'setting up' | 'watching' | 'halted' = 'off'
  reason = ''
  private errors = new Map<string, string>()
  readonly feed = new FairFeed(PROP.symbol)
  private timers: ReturnType<typeof setInterval>[] = []
  /** Set by stop(); a start() still awaiting its setup then never starts its loops. */
  private stopped = false
  private pool?: { address: Address; fee: number; nativeIs0: boolean }
  private v4Id?: Hex
  private ratios: { t: number; r: number }[] = []
  /** The treasury's wrapped coin and stablecoin, raw. */
  private inv = { native: 0n, stable: 0n }
  private ready = false
  private ticking = false
  private slowRunning = false
  private ticks = 0
  private trading = false
  private pauseUntil = 0
  private revertsInRow = 0
  private maxFee = 0n
  private gasUsd = 0.005
  private last?: { mid: number; fair: number; dev: number; at: number }
  private book: Book
  private file = join(CONFIG.dataDir, 'taker.json')

  private amm: () => PropAmm

  constructor(amm: () => PropAmm) {
    this.amm = amm
    this.book = this.load()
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
    // The busiest v4 pool joins the basis, so one pool's own drift does not become "fair".
    this.v4Id = keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'address' }, { type: 'uint24' }, { type: 'int24' }, { type: 'address' }], [ETH, ADDR.stable, 3000, 60, ZERO]))
    console.log(`[taker] ${NET.name}: v3 ${PROP.takerPoolFee / 1e4}% pool ${address}, edge ${PROP.takerEdgeBps} bp, at most ${usd(PROP.takerMaxTradeUsd)} a trade`)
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

  // ------------------------------------------------------------------ setup and housekeeping

  private async slow() {
    const block = await pub.getBlock()
    const fee = block.baseFeePerGas ?? (await pub.getGasPrice())
    this.maxFee = fee * 2n + 1n
    if (this.feed.mid) this.gasUsd = ((Number(fee) * SWAP_GAS) / 1e18) * this.feed.mid
    if (!this.ready) await this.setup()
    if (this.ready) await this.readInventory()
  }

  /** Each start: the prop AMM hook's coins come back to the treasury and the Universal Router may
   *  spend both coins through Permit2. Only the very first setup wraps the native coin above the gas
   *  reserve: after that, native coin in the wallet is the LP agent's, sent for its positions. */
  private async setup() {
    const fair = this.feed.mid
    if (!fair || this.feed.age() > 5 || !this.pool) return
    this.status = 'setting up'
    const amm = this.amm()
    if (PROP.takerUseHook && !amm.resolved) {
      this.reason = 'waiting for the prop AMM to find its hook'
      return
    }
    if (PROP.takerUseHook && amm.hook) {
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
    const keep = BigInt(Math.ceil((CONFIG.gasReserveEth + 2 / fair) * 1e18)) // reserve plus $2 for gas
    if (!this.book.start && wei > keep && (Number(wei - keep) / 1e18) * fair >= 1) {
      txs.push({ label: `wrap ${(Number(wei - keep) / 1e18).toFixed(6)} ${NET.native}`, to: ADDR.weth, value: wei - keep, data: encodeFunctionData({ abi: wethAbi, functionName: 'deposit' }) })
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
    if (txs.length) {
      console.log(`[taker] setup: ${txs.map((t) => t.label).join(', ')}`)
      this.reason = txs.map((t) => t.label).join(', ')
      await run(txs, true)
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
    this.inv = { native: n, stable: s }
  }

  private held() {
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
    if (!this.ready || this.ticking || this.trading || !this.pool) return
    this.ticking = true
    try {
      const fair0 = this.feed.mid
      if (!fair0 || this.feed.age() > 2) return this.halt('no fresh Binance price')
      const p = this.pool
      const withV4 = this.v4Id && this.ticks++ % 5 === 0 // the basis is a 10-minute median; a sample every 5 s is plenty
      const [s0, L, v4] = await Promise.all([
        pub.readContract({ address: p.address, abi: poolAbi, functionName: 'slot0' }),
        pub.readContract({ address: p.address, abi: poolAbi, functionName: 'liquidity' }),
        withV4 ? slot0(this.v4Id!).catch(() => undefined) : Promise.resolve(undefined),
      ])
      const now = Date.now()
      const { mid, s } = this.priceOf(s0[0], p.nativeIs0)
      this.ratios.push({ t: now, r: mid / fair0 })
      if (v4 && v4.liquidity > 0n) this.ratios.push({ t: now, r: this.priceOf(v4.sqrtP, true).mid / fair0 })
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
      if (why) return this.halt(why)
      if (this.status !== 'watching') console.log('[taker] watching')
      this.status = 'watching'
      this.reason = ''
      const fee = p.fee / 1e6
      const edge = PROP.takerEdgeBps / 1e4
      this.errors.delete('tick')
      if (Math.abs(dev) <= fee + edge) return
      await this.trade(dev > 0 ? 'sell' : 'buy', s, Number(L), fair, fee, edge)
    } catch (e) {
      this.errors.set('tick', msg(e))
    } finally {
      this.ticking = false
    }
  }

  private haltReason(dev: number, fair: number) {
    if (Math.abs(dev) > 0.03) return `the pool is ${(dev * 100).toFixed(1)}% from Binance; waiting for them to agree`
    if (Date.now() < this.pauseUntil) return `${this.book.reverts} trades reverted; paused until ${new Date(this.pauseUntil).toISOString().slice(11, 16)} UTC`
    const pnl = this.pnl(fair)
    if (pnl < -PROP.takerMaxLossUsd) return `down ${usd(-pnl)} against holding, over the ${usd(PROP.takerMaxLossUsd)} limit`
    const h = this.held()
    if (h.native * fair + h.stable < 1) return 'no wrapped coin or stablecoin in the treasury'
    return ''
  }

  private halt(why: string) {
    if (this.status !== 'halted' || this.reason !== why) console.log(`[taker] halted: ${why}`)
    this.status = 'halted'
    this.reason = why
  }

  /** Trades the pool back toward fair·(1 ± (fee + edge)), within the inventory and the size cap. */
  private async trade(side: 'buy' | 'sell', s0: number, L: number, fair: number, fee: number, edge: number) {
    const p = this.pool!
    const sell = side === 'sell'
    const st = Math.sqrt(fair * (sell ? 1 + fee + edge : 1 - fee - edge) * 10 ** (SD - 18))
    let amountIn: number
    let out: number
    if (sell) {
      // Coin in: 1/sqrtP rises by amountIn·(1 − fee)/L; stablecoin out: L·(s0 − s1).
      const want = (L * (1 / st - 1 / s0)) / (1 - fee)
      amountIn = Math.min(want, Number(this.inv.native), (PROP.takerMaxTradeUsd / fair) * 1e18)
      const s1 = 1 / (1 / s0 + (amountIn * (1 - fee)) / L)
      out = L * (s0 - s1)
    } else {
      const want = (L * (st - s0)) / (1 - fee)
      amountIn = Math.min(want, Number(this.inv.stable), PROP.takerMaxTradeUsd * 10 ** SD)
      const s1 = s0 + (amountIn * (1 - fee)) / L
      out = L * (1 / s0 - 1 / s1)
    }
    const inUsd = sell ? (amountIn / 1e18) * fair : amountIn / 10 ** SD
    const outUsd = sell ? out / 10 ** SD : (out / 1e18) * fair
    const expected = outUsd - inUsd - this.gasUsd
    if (inUsd < 1 || expected < 0.002) return
    // Never below fair after gas: the floor that makes a closed gap revert instead of losing.
    const floorUsd = inUsd + this.gasUsd
    const minOut = sell ? BigInt(Math.ceil(floorUsd * 10 ** SD)) : BigInt(Math.ceil((floorUsd / fair) * 1e18))
    const amt = BigInt(Math.floor(amountIn))
    const [tin, tout] = sell ? [ADDR.weth, ADDR.stable] : [ADDR.stable, ADDR.weth]
    const tx = v3SwapTx(tin, tout, p.fee, amt, minOut, treasury!.address)
    if (agent.busy) return // the agent or an owner action holds the treasury's nonce; next tick
    agent.busy = true
    this.trading = true
    const before = { ...this.inv }
    try {
      try {
        await pub.call({ account: treasury!.address, to: tx.to, data: tx.data })
      } catch {
        return // the gap closed while we looked
      }
      const hash = await wallet!.sendTransaction({ account: treasury!, chain: chainDef, to: tx.to, data: tx.data, value: 0n, gas: BigInt(SWAP_GAS * 2), maxFeePerGas: this.maxFee || undefined, maxPriorityFeePerGas: 0n })
      const rc = await pub.waitForTransactionReceipt({ hash, timeout: 30_000 })
      const gasUsd = (Number(rc.gasUsed * rc.effectiveGasPrice) / 1e18) * fair
      this.book.gasUsd += gasUsd
      await this.readInventory()
      if (rc.status !== 'success') {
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
      const dn = Math.abs(Number(this.inv.native - before.native)) / 1e18
      const ds = Math.abs(Number(this.inv.stable - before.stable)) / 10 ** SD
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

  private save() {
    try {
      mkdirSync(CONFIG.dataDir, { recursive: true })
      writeFileSync(`${this.file}.tmp`, JSON.stringify(this.book))
      renameSync(`${this.file}.tmp`, this.file)
    } catch (e) {
      this.errors.set('save', msg(e))
    }
  }

  /** For the burn (server/agent/propProfit.ts): null until the starting coins and a fair price are known. */
  profitBook() {
    if (!this.enabled || this.status === 'off' || !this.book.start || !this.last?.fair) return null
    return { startedAt: this.book.startedAt, realizedUsd: this.book.profitUsd - this.book.revertGasUsd, vsHoldUsd: this.pnl() }
  }

  view() {
    if (!this.enabled) return null
    const fair = this.last?.fair ?? 0
    const h = this.held()
    const hours = Math.max(0.25, (Date.now() - this.book.startedAt) / 3_600_000)
    return {
      status: this.status,
      reason: this.reason,
      error: [...this.errors.values()].at(-1) ?? null,
      pool: this.pool ? { address: this.pool.address, feeBps: this.pool.fee / 100 } : null,
      edgeBps: PROP.takerEdgeBps,
      maxTradeUsd: PROP.takerMaxTradeUsd,
      maxLossUsd: PROP.takerMaxLossUsd,
      fair,
      poolMid: this.last?.mid ?? 0,
      devBps: this.last ? this.last.dev * 1e4 : 0,
      inventory: { native: h.native, stable: h.stable, totalUsd: h.native * fair + h.stable },
      start: this.book.start ?? null,
      pnlUsd: this.pnl(),
      profitUsd: this.book.profitUsd,
      gasUsd: this.book.gasUsd,
      trades: this.book.n,
      reverts: this.book.reverts,
      volumeUsd: this.book.volumeUsd,
      startedAt: this.book.startedAt,
      perDay: { pnlUsd: (this.pnl() / hours) * 24 },
      recent: this.book.trades.slice(-15).reverse(),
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
