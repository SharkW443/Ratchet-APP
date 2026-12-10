// The index launchpad on one chain, read from the launcher contract's events: every index, the
// assets the owner reviewed, the launch terms, the fees each index earned and who holds its token.
// Runs inside that chain's pool finder (server/pools/worker.ts), which prices the assets.
// Sends nothing and holds no keys. The launcher is INDEX_LAUNCHER_<CHAIN> if set, else the one this
// server deployed, else the treasury's planned launcher address once it has code. Until then it
// answers "not deployed" and checks again every minute. A second reader, given a fixed launcher and
// a tag, keeps showing the indexes of an earlier launcher after a new one is deployed: their keys
// carry the tag (v1-0), so they never clash with the new launcher's numbers.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { decodeEventLog, isAddress, parseAbi, type Address, type Hex, type Log } from 'viem'
import { ADDR, NET, pub, stateViewAbi } from '../agent/chain.ts'
import { CONFIG } from '../agent/config.ts'
import { INDEX_SUPPLY, poolHoldings, tokenInAsset, type IndexPoolState } from '../../src/lib/indexMath.ts'
import type { PoolService } from '../pools/service.ts'
import { clean, loadTokens, token, NATIVE } from '../pools/tokens.ts'
import { readDeployed } from './deployed.ts'
import { indexPoolKey, launcherAbi, plannedLauncher } from './launcher.ts'

const DEAD = '0x000000000000000000000000000000000000dead'
// The launchers deployed from the treasuries (docs/INDEXES.md), so a restart without the data
// folder does not search the chain for their deploy block.
const KNOWN_DEPLOYS: Record<string, bigint> = {
  '0x200d4df847203762e390d55078adae4a5c8c6acc': 134079251n, // Robinhood Chain
  '0xdff1392ec5ea2fe39bd6cbaed7ed1934647e6acc': 21031886n, // Elysium
}
const ZERO = NATIVE
const HOUR = 3600
const KEEP_HOURS = 24 * 7
const POLL_MS = 15_000
const transferAbi = parseAbi(['event Transfer(address indexed from, address indexed to, uint256 value)'])
const readAbi = parseAbi([
  'function feeBps() view returns (uint16)',
  'function protocolBps() view returns (uint16)',
  'function creationFee() view returns (uint256)',
  'function launchesPaused() view returns (bool)',
  'function treasury() view returns (address)',
  'function claimable(uint256 id, address account) view returns (uint256[])',
  'function creatorClaimable(uint256 id) view returns (uint256[])',
])
const liquidityAbi = parseAbi(['function getLiquidity(bytes32 poolId) view returns (uint128)'])

interface IndexRec {
  id: number
  token: string
  creator: string
  name: string
  symbol: string
  meta: string
  assets: string[]
  weightsBps: number[]
  poolIds: string[]
  feeBps: number
  protocolBps: number
  holdersBps: number
  block: number
  at: number
  tx: string
  /** Lifetime fees per pool, raw asset units, and the holders' part of them. */
  feesTotal: string[]
  feesHolders: string[]
  /** Fees per pool by hour (unix hour number), the last week only. */
  feeHours: Record<string, string[]>
  trades: number
}

interface Saved {
  v: 1
  launcher: string
  block: string
  indexes: IndexRec[]
  assets: Record<string, boolean>
  balances: Record<string, Record<string, string>>
}

const big = (s: string | undefined) => BigInt(s ?? '0')
const env = (k: string) => process.env[`${k}_${CONFIG.chain.toUpperCase()}`] || ''

export class IndexService {
  launcher: Address | null = null
  private block = 0n
  private indexes = new Map<number, IndexRec>()
  private assets = new Map<string, boolean>()
  /** token → holder → balance */
  private balances = new Map<string, Map<string, bigint>>()
  private byToken = new Map<string, number>()
  private terms = { feeBps: 100, protocolBps: 3000, creationFee: '0', paused: false, treasury: '' }
  private head = { block: 0n, at: 0, blockTime: 1 }
  private dir: string
  private file = ''
  private stopped = false
  private timer?: NodeJS.Timeout
  private step = 50_000n
  status = { ready: false, lastError: null as string | null }

  private pools: PoolService
  /** A launcher to read whatever the settings say (an earlier one, kept on the site). */
  private fixed: Address | null
  /** Put before every index number in keys: '' for the current launcher, 'v1-' for the first. */
  readonly tag: string

  constructor(pools: PoolService, opts: { launcher?: string; tag?: string } = {}) {
    this.pools = pools
    this.fixed = opts.launcher && isAddress(opts.launcher) ? (opts.launcher.toLowerCase() as Address) : null
    this.tag = opts.tag ?? ''
    this.dir = join(CONFIG.dataDir, 'indexes')
    mkdirSync(this.dir, { recursive: true })
  }

  /** The key the site and the chat use for an index of this launcher. */
  key(id: number) {
    return `${this.tag}${id}`
  }

  async start() {
    if (this.stopped) return
    this.launcher = await this.find().catch(() => null)
    if (!this.launcher) {
      this.timer = setTimeout(() => void this.start(), 60_000)
      return
    }
    console.log(`[indexes] ${CONFIG.chain}: reading the launcher at ${this.launcher}${this.tag ? ` (${this.tag.replace(/-$/, '')})` : ''}`)
    // one file per launcher, so two readers never write over each other
    this.file = join(this.dir, `${CONFIG.chain}-${this.launcher.slice(2, 10)}.json`)
    this.restore()
    // the block time, to date logs without asking for every block
    const head = await pub.getBlock()
    const back = head.number > 100_000n ? head.number - 100_000n : 0n
    const old = await pub.getBlock({ blockNumber: back })
    this.head = { block: head.number, at: Number(head.timestamp), blockTime: head.number > back ? (Number(head.timestamp) - Number(old.timestamp)) / Number(head.number - back) || 1 : 1 }
    if (!this.block) this.block = await this.deployBlock()
    void this.loop()
  }

  stop() {
    this.stopped = true
    if (this.timer) clearTimeout(this.timer)
  }

  /** Where the launcher is, if it is deployed. */
  private async find(): Promise<Address | null> {
    if (this.fixed) {
      const code = await pub.getCode({ address: this.fixed })
      return code && code !== '0x' ? this.fixed : null
    }
    const set = env('INDEX_LAUNCHER').toLowerCase()
    if (isAddress(set)) return set as Address
    const d = readDeployed()
    if (d && isAddress(d.launcher)) return d.launcher.toLowerCase() as Address
    if (!CONFIG.treasuryAddress) return null
    const planned = plannedLauncher(ADDR.poolManager, CONFIG.treasuryAddress as Address).address
    const code = await pub.getCode({ address: planned })
    return code && code !== '0x' ? (planned.toLowerCase() as Address) : null
  }

  // ---------- reading the chain ----------

  /** The block the launcher was deployed in: INDEX_LAUNCHER_BLOCK_<CHAIN>, else a search on its code. */
  private async deployBlock(): Promise<bigint> {
    const set = env('INDEX_LAUNCHER_BLOCK')
    if (/^\d+$/.test(set)) return BigInt(set)
    const d = readDeployed()
    if (d && d.launcher.toLowerCase() === this.launcher && /^\d+$/.test(d.block)) return BigInt(d.block)
    if (this.launcher && KNOWN_DEPLOYS[this.launcher]) return KNOWN_DEPLOYS[this.launcher]
    const head = await pub.getBlockNumber()
    try {
      let lo = 0n
      let hi = head
      while (lo < hi) {
        const mid = (lo + hi) / 2n
        const code = await pub.getCode({ address: this.launcher!, blockNumber: mid })
        if (code && code !== '0x') hi = mid
        else lo = mid + 1n
      }
      return lo
    } catch {
      // no archive state on this RPC: read the last 30 days
      return head - BigInt(Math.round((30 * 86_400) / 0.25)) > 0n ? head - BigInt(Math.round((30 * 86_400) / 0.25)) : 0n
    }
  }

  private async loop() {
    while (!this.stopped) {
      try {
        await this.tick()
        this.status.ready = true
        this.status.lastError = null
      } catch (e) {
        const msg = (e as Error).message.split('\n')[0].slice(0, 200)
        if (msg !== this.status.lastError) console.error(`[indexes] ${CONFIG.chain}: ${(e as Error).message.split('\n').slice(0, 4).join(' | ')}`)
        this.status.lastError = msg
      }
      await new Promise((r) => (this.timer = setTimeout(r, POLL_MS)))
    }
  }

  private async tick() {
    const blk = await pub.getBlock()
    if (this.head.block && blk.number > this.head.block + 100n) {
      const bt = (Number(blk.timestamp) - this.head.at) / Number(blk.number - this.head.block)
      if (bt > 0) this.head.blockTime = this.head.blockTime * 0.8 + bt * 0.2
    }
    this.head = { ...this.head, block: blk.number, at: Number(blk.timestamp) }
    await this.readTerms()
    let changed = false
    while (this.block <= blk.number && !this.stopped) {
      const to = this.block + this.step - 1n > blk.number ? blk.number : this.block + this.step - 1n
      let logs: Log[]
      try {
        logs = await this.logs(this.block, to)
      } catch (e) {
        if (this.step > 500n) {
          this.step /= 4n
          continue
        }
        throw e
      }
      // A launch emits Launched last, after its token's first transfers and the first buy's fees:
      // book the launches first so those are not missed.
      const first = logs.filter((l) => this.isLaunch(l))
      for (const l of first) changed = this.apply(l) || changed
      for (const l of logs) if (!first.includes(l)) changed = this.apply(l) || changed
      this.block = to + 1n
      if (this.step < 50_000n) this.step *= 2n
    }
    if (changed) {
      await loadTokens([...this.assets.keys()].concat(...[...this.indexes.values()].map((x) => x.assets)))
      this.save()
    }
  }

  private async readTerms() {
    const l = this.launcher!
    const [fee, protocol, creation, paused, treasury] = await pub.multicall({
      contracts: [
        { address: l, abi: readAbi, functionName: 'feeBps' },
        { address: l, abi: readAbi, functionName: 'protocolBps' },
        { address: l, abi: readAbi, functionName: 'creationFee' },
        { address: l, abi: readAbi, functionName: 'launchesPaused' },
        { address: l, abi: readAbi, functionName: 'treasury' },
      ],
      allowFailure: false,
    })
    this.terms = { feeBps: Number(fee), protocolBps: Number(protocol), creationFee: String(creation), paused: Boolean(paused), treasury: String(treasury).toLowerCase() }
  }

  /** The launcher's events and every index token's transfers, in block order. */
  private async logs(from: bigint, to: bigint): Promise<Log[]> {
    const tokens = [...this.byToken.keys()] as Address[]
    const [a, b] = await Promise.all([
      pub.getLogs({ address: this.launcher!, fromBlock: from, toBlock: to }),
      tokens.length ? pub.getLogs({ address: tokens, event: transferAbi[0], fromBlock: from, toBlock: to }) : Promise.resolve([] as Log[]),
    ])
    // A token launched in this range sent its first transfers before we knew it: read them now.
    const fresh: Address[] = []
    for (const l of a) {
      try {
        const ev = decodeEventLog({ abi: launcherAbi, data: l.data, topics: l.topics }) as unknown as { eventName: string; args: { token: string } }
        if (ev.eventName === 'Launched') fresh.push(String(ev.args.token).toLowerCase() as Address)
      } catch {
        /* not ours to read */
      }
    }
    const c = fresh.length ? await pub.getLogs({ address: fresh, event: transferAbi[0], fromBlock: from, toBlock: to }) : []
    return [...a, ...b, ...c].sort((x, y) => Number((x.blockNumber ?? 0n) - (y.blockNumber ?? 0n)) || (x.logIndex ?? 0) - (y.logIndex ?? 0))
  }

  private isLaunch(l: Log) {
    if (l.address.toLowerCase() !== this.launcher) return false
    try {
      return (decodeEventLog({ abi: launcherAbi, data: l.data, topics: l.topics }) as unknown as { eventName: string }).eventName === 'Launched'
    } catch {
      return false
    }
  }

  private timeOf(block: bigint | null) {
    if (!block) return this.head.at
    return Math.round(this.head.at - Number(this.head.block - block) * this.head.blockTime)
  }

  /** Books one log. Returns whether anything changed. */
  private apply(l: Log): boolean {
    const addr = l.address.toLowerCase()
    if (addr !== this.launcher) {
      const id = this.byToken.get(addr)
      if (id === undefined) return false
      const ev = decodeEventLog({ abi: transferAbi, data: l.data, topics: l.topics })
      const { from, to, value } = ev.args
      const bal = this.balances.get(addr) ?? new Map<string, bigint>()
      this.balances.set(addr, bal)
      const f = from.toLowerCase()
      const t = to.toLowerCase()
      if (f !== ZERO) bal.set(f, (bal.get(f) ?? 0n) - value)
      bal.set(t, (bal.get(t) ?? 0n) + value)
      if ((bal.get(f) ?? 0n) <= 0n) bal.delete(f)
      return true
    }
    let ev: { eventName: string; args: Record<string, unknown> }
    try {
      ev = decodeEventLog({ abi: launcherAbi, data: l.data, topics: l.topics }) as unknown as typeof ev
    } catch {
      return false
    }
    const a = ev.args
    switch (ev.eventName) {
      case 'Launched': {
        const id = Number(a.id)
        const rec: IndexRec = {
          id,
          token: String(a.token).toLowerCase(),
          creator: String(a.creator).toLowerCase(),
          name: clean(String(a.name), 40),
          symbol: clean(String(a.symbol), 12),
          meta: '',
          assets: (a.assets as string[]).map((x) => x.toLowerCase()),
          weightsBps: (a.weightsBps as number[]).map(Number),
          poolIds: (a.poolIds as string[]).map((x) => x.toLowerCase()),
          feeBps: this.terms.feeBps,
          protocolBps: this.terms.protocolBps,
          holdersBps: 0,
          block: Number(l.blockNumber),
          at: this.timeOf(l.blockNumber),
          tx: String(l.transactionHash),
          feesTotal: (a.assets as string[]).map(() => '0'),
          feesHolders: (a.assets as string[]).map(() => '0'),
          feeHours: {},
          trades: 0,
        }
        this.indexes.set(id, rec)
        this.byToken.set(rec.token, id)
        return true
      }
      case 'LaunchTerms': {
        const rec = this.indexes.get(Number(a.id))
        if (!rec) return false
        rec.feeBps = Number(a.feeBps)
        rec.protocolBps = Number(a.protocolBps)
        rec.holdersBps = Number(a.holdersBps)
        rec.meta = clean(String(a.meta), 280)
        return true
      }
      case 'Fees': {
        const rec = this.indexes.get(Number(a.id))
        if (!rec) return false
        const k = Number(a.k)
        const total = a.total as bigint
        rec.feesTotal[k] = String(big(rec.feesTotal[k]) + total)
        rec.feesHolders[k] = String(big(rec.feesHolders[k]) + (a.holders as bigint))
        const h = String(Math.floor(this.timeOf(l.blockNumber) / HOUR))
        const row = rec.feeHours[h] ?? rec.assets.map(() => '0')
        row[k] = String(big(row[k]) + total)
        rec.feeHours[h] = row
        rec.trades++
        const cut = Math.floor(this.head.at / HOUR) - KEEP_HOURS
        for (const key of Object.keys(rec.feeHours)) if (Number(key) < cut) delete rec.feeHours[key]
        return true
      }
      case 'HolderShareToCreator': {
        // a sell's holder share that waited, then found too few holders: the creator's after all
        const rec = this.indexes.get(Number(a.id))
        if (!rec) return false
        const k = Number(a.k)
        const left = big(rec.feesHolders[k]) - (a.amount as bigint)
        rec.feesHolders[k] = String(left > 0n ? left : 0n)
        return true
      }
      case 'AssetReviewed':
        this.assets.set(String(a.asset).toLowerCase(), Boolean(a.allowed))
        return true
      default:
        return false
    }
  }

  // ---------- saved between restarts ----------

  private save() {
    try {
      const body: Saved = {
        v: 1,
        launcher: this.launcher!,
        block: String(this.block),
        indexes: [...this.indexes.values()],
        assets: Object.fromEntries(this.assets),
        balances: Object.fromEntries([...this.balances].map(([t, m]) => [t, Object.fromEntries([...m].map(([h, v]) => [h, String(v)]))])),
      }
      writeFileSync(this.file + '.tmp', JSON.stringify(body))
      renameSync(this.file + '.tmp', this.file)
    } catch (e) {
      console.error('[indexes] could not save:', (e as Error).message)
    }
  }

  private restore() {
    // the file of this launcher, else the one file every launcher shared before there were two
    for (const f of [this.file, join(this.dir, `${CONFIG.chain}.json`)]) if (this.restoreFrom(f)) return
  }

  private restoreFrom(f: string): boolean {
    try {
      const s = JSON.parse(readFileSync(f, 'utf8')) as Saved
      if (s.v !== 1 || s.launcher !== this.launcher) return false
      this.block = BigInt(s.block)
      for (const r of s.indexes) {
        this.indexes.set(r.id, r)
        this.byToken.set(r.token, r.id)
      }
      for (const [k, v] of Object.entries(s.assets)) this.assets.set(k, v)
      for (const [t, m] of Object.entries(s.balances)) this.balances.set(t, new Map(Object.entries(m).map(([h, v]) => [h, BigInt(v)])))
      return true
    } catch {
      return false // nothing saved yet
    }
  }

  // ---------- answers ----------

  private assetInfo(a: string) {
    const t = token(a)
    const usd = this.pools.dir.usd(a)
    return { address: a, symbol: t?.symbol ?? a.slice(0, 8), name: t?.name ?? '', decimals: t?.decimals ?? 18, usd, native: a === NATIVE, stable: a === ADDR.stable.toLowerCase() }
  }

  private holders(rec: IndexRec): { count: number; top: { address: string; tokens: number; pct: number }[] } {
    const bal = this.balances.get(rec.token)
    if (!bal) return { count: 0, top: [] }
    const skip = new Set([ADDR.poolManager.toLowerCase(), this.launcher!, DEAD, ZERO])
    const rows = [...bal].filter(([h, v]) => v > 0n && !skip.has(h)).sort((x, y) => (y[1] > x[1] ? 1 : y[1] < x[1] ? -1 : 0))
    return {
      count: rows.length,
      top: rows.slice(0, 10).map(([address, v]) => ({ address, tokens: Number(v / 10n ** 12n) / 1e6, pct: (Number(v / 10n ** 12n) / 1e6 / INDEX_SUPPLY) * 100 })),
    }
  }

  /** Pool state of every pool of these indexes, in one multicall. */
  private async poolStates(recs: IndexRec[]) {
    const ids = recs.flatMap((r) => r.poolIds) as Hex[]
    if (!ids.length) return new Map<string, { sqrtPriceX96: bigint; tick: number; liquidity: bigint }>()
    const res = await pub.multicall({
      contracts: ids.flatMap((id) => [
        { address: ADDR.stateView, abi: stateViewAbi, functionName: 'getSlot0' as const, args: [id] },
        { address: ADDR.stateView, abi: liquidityAbi, functionName: 'getLiquidity' as const, args: [id] },
      ]),
      allowFailure: true,
    })
    const out = new Map<string, { sqrtPriceX96: bigint; tick: number; liquidity: bigint }>()
    ids.forEach((id, i) => {
      const s = res[i * 2]
      const l = res[i * 2 + 1]
      if (s.status !== 'success' || l.status !== 'success') return
      const slot = s.result as readonly [bigint, number, number, number]
      out.set(id, { sqrtPriceX96: slot[0], tick: Number(slot[1]), liquidity: l.result as bigint })
    })
    return out
  }

  private summarize(rec: IndexRec, states: Awaited<ReturnType<IndexService['poolStates']>>) {
    const hourNow = Math.floor(this.head.at / HOUR)
    const { rows } = this.pools.dir.list()
    let priceUsd = 0
    let priced = 0
    let raisedUsd = 0
    let fees24hUsd = 0
    let feesUsd = 0
    let holdersEarnedUsd = 0
    const pools = rec.assets.map((asset, k) => {
      const info = this.assetInfo(asset)
      const key = indexPoolKey(this.launcher!, rec.token as Address, asset as Address)
      const st = states.get(rec.poolIds[k])
      const state: IndexPoolState | null = st
        ? { sqrtPriceX96: st.sqrtPriceX96, liquidity: st.liquidity, tokenIs0: key.currency0 === rec.token, assetDecimals: info.decimals, allocation: (INDEX_SUPPLY * rec.weightsBps[k]) / 10_000 }
        : null
      const inAsset = state ? tokenInAsset(state) : null
      const held = state ? poolHoldings(state) : null
      const usd = info.usd
      const tokenUsd = inAsset !== null && usd !== null ? inAsset * usd : null
      const unit = 10 ** info.decimals
      let fee24 = 0n
      for (let h = hourNow - 23; h <= hourNow; h++) fee24 += big(rec.feeHours[String(h)]?.[k])
      const toUsd = (raw: bigint) => (usd !== null ? (Number(raw) / unit) * usd : 0)
      if (tokenUsd !== null) {
        priceUsd += tokenUsd * rec.weightsBps[k]
        priced += rec.weightsBps[k]
      }
      const raised = held && usd !== null ? (held.assetIn / unit) * usd : 0
      raisedUsd += raised
      fees24hUsd += toUsd(fee24)
      feesUsd += toUsd(big(rec.feesTotal[k]))
      holdersEarnedUsd += toUsd(big(rec.feesHolders[k]))
      const row = rows.find((r) => r.id === rec.poolIds[k])
      return {
        k,
        asset: info,
        weightPct: rec.weightsBps[k] / 100,
        poolId: rec.poolIds[k],
        key,
        tokenIs0: key.currency0 === rec.token,
        sqrtPriceX96: st ? String(st.sqrtPriceX96) : null,
        liquidity: st ? String(st.liquidity) : null,
        tick: st?.tick ?? null,
        tokenInAsset: inAsset,
        tokenUsd,
        launchTokenUsd: held && usd !== null ? held.launchTokenInAsset * usd : null,
        tokensLeft: held ? held.tokensLeft / 1e18 : null,
        assetIn: held ? held.assetIn / unit : null,
        raisedUsd: raised,
        volume24hUsd: rec.feeBps ? (toUsd(fee24) * 10_000) / rec.feeBps : 0,
        fees24hUsd: toUsd(fee24),
        change24hPct: row?.change24hPct ?? null,
      }
    })
    const price = priced ? priceUsd / priced : null
    const launchPrice = pools.every((p) => p.launchTokenUsd !== null) ? pools.reduce((s, p) => s + (p.launchTokenUsd ?? 0) * p.weightPct, 0) / 100 : null
    return {
      chain: CONFIG.chain,
      id: rec.id,
      key: this.key(rec.id),
      launcher: this.launcher!,
      token: rec.token,
      name: rec.name,
      symbol: rec.symbol,
      about: rec.meta,
      creator: rec.creator,
      launchedAt: rec.at * 1000,
      launchTx: rec.tx,
      feePct: rec.feeBps / 100,
      split: { protocolPct: rec.protocolBps / 100, holdersPct: ((10_000 - rec.protocolBps) * rec.holdersBps) / 1e6, creatorPct: ((10_000 - rec.protocolBps) * (10_000 - rec.holdersBps)) / 1e6 },
      priceUsd: price,
      launchPriceUsd: launchPrice,
      sinceLaunchPct: price !== null && launchPrice ? (price / launchPrice - 1) * 100 : null,
      fdvUsd: price !== null ? price * INDEX_SUPPLY : null,
      raisedUsd,
      volume24hUsd: rec.feeBps ? (fees24hUsd * 10_000) / rec.feeBps : 0,
      fees24hUsd,
      feesUsd,
      holdersEarnedUsd,
      trades: rec.trades,
      holders: this.holders(rec).count,
      pools,
    }
  }

  /** The launchpad on this chain: terms, reviewed assets and every index, busiest first. */
  async list() {
    if (!this.launcher) return { chain: CONFIG.chain, deployed: false, indexes: [] }
    const recs = [...this.indexes.values()]
    const states = await this.poolStates(recs)
    const indexes = recs.map((r) => this.summarize(r, states)).sort((a, b) => b.volume24hUsd - a.volume24hUsd || b.raisedUsd - a.raisedUsd || b.id - a.id)
    return {
      chain: CONFIG.chain,
      deployed: true,
      ready: this.status.ready,
      lastError: this.status.lastError,
      launcher: this.launcher,
      native: NET.native,
      terms: { feePct: this.terms.feeBps / 100, protocolPct: this.terms.protocolBps / 100, creationFee: this.terms.creationFee, paused: this.terms.paused },
      assets: [...this.assets].filter(([, ok]) => ok).map(([a]) => this.assetInfo(a)),
      indexes,
    }
  }

  /** One index in full, with its top holders. */
  async get(id: number) {
    if (!this.launcher) throw new Error('the index launchpad is not deployed on this chain yet')
    const rec = this.indexes.get(id)
    if (!rec) throw new Error(`no index ${this.key(id)} on ${CONFIG.chain}`)
    const states = await this.poolStates([rec])
    return { ...this.summarize(rec, states), topHolders: this.holders(rec).top }
  }

  /** What an account holds of an index and the fees it can claim (raw asset units, per pool). */
  async account(id: number, who: string) {
    if (!this.launcher) throw new Error('the index launchpad is not deployed on this chain yet')
    const rec = this.indexes.get(id)
    if (!rec) throw new Error(`no index ${this.key(id)} on ${CONFIG.chain}`)
    if (!isAddress(who)) throw new Error('account must be an address')
    const res = await pub.multicall({
      contracts: [
        { address: this.launcher, abi: readAbi, functionName: 'claimable', args: [BigInt(id), who as Address] },
        { address: this.launcher, abi: readAbi, functionName: 'creatorClaimable', args: [BigInt(id)] },
        { address: rec.token as Address, abi: parseAbi(['function balanceOf(address) view returns (uint256)']), functionName: 'balanceOf', args: [who as Address] },
      ],
      allowFailure: false,
    })
    const claim = res[0] as readonly bigint[]
    const creator = res[1] as readonly bigint[]
    const isCreator = who.toLowerCase() === rec.creator
    const assets = rec.assets.map((a) => this.assetInfo(a))
    const usdOf = (xs: readonly bigint[]) => xs.reduce((s, v, k) => s + (assets[k].usd !== null ? (Number(v) / 10 ** assets[k].decimals) * assets[k].usd! : 0), 0)
    return {
      balance: String(res[2]),
      claimable: claim.map(String),
      claimableUsd: usdOf(claim),
      creator: isCreator ? { claimable: creator.map(String), claimableUsd: usdOf(creator) } : null,
    }
  }
}
