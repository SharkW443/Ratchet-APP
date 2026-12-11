// Reads the chain: every new Uniswap v4 pool, every swap and liquidity change in the
// pools the agent tracks, and the ETH/USD price. All from PoolManager logs, no indexer.
import { erc20Abi as viemErc20, parseAbi, type Address, type Hex, type Log } from 'viem'
import { ADDR, ETH, erc20Abi, poolManagerEvents, pub, NET } from './chain.ts'
import { CONFIG } from './config.ts'
import { amountsFor, priceFromSqrt } from './math.ts'
import type { AgentState, Bucket, PoolRec } from './state.ts'

const BUCKET_MS = 5 * 60_000
const DAY = 86_400_000
/** Tokens that are not launches: stablecoins, wrapped majors and tokenized stocks are skipped. */
const SKIP = new Set([ADDR.weth, ADDR.stable].map((a) => a.toLowerCase()))
/** Only the standard launch tier for now: hookless, native ETH, 1% fee. */

const v3Abi = parseAbi([
  'function getPool(address, address, uint24) view returns (address)',
  'function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16, uint16, uint16, uint8, bool)',
  'function token0() view returns (address)', 'function liquidity() view returns (uint128)'])
let usdPools: Address[] | undefined

/** Native/USD from the deepest Uniswap v3 wrapped-native/stable pool (direct reads, no log scans). */
export async function refreshEthUsd(s: AgentState) {
  const u = NET.usd
  if (!usdPools) {
    const found = await Promise.all(u.fees.map((fee) => pub.readContract({ address: u.v3Factory, abi: v3Abi, functionName: 'getPool', args: [ADDR.weth, ADDR.stable, fee] })))
    usdPools = found.filter((a) => a !== ETH)
  }
  let best = { usd: 0, L: 0n }
  for (const pool of usdPools) {
    const [s0, t0, L] = await Promise.all([
      pub.readContract({ address: pool, abi: v3Abi, functionName: 'slot0' }),
      pub.readContract({ address: pool, abi: v3Abi, functionName: 'token0' }),
      pub.readContract({ address: pool, abi: v3Abi, functionName: 'liquidity' }),
    ])
    if (L === 0n) continue // an empty pool's price is meaningless
    const P = (Number(s0[0]) / 2 ** 96) ** 2
    const scale = 10 ** (18 - u.stableDecimals)
    const usd = t0.toLowerCase() === ADDR.weth.toLowerCase() ? P * scale : scale / P
    if (usd > u.min && usd < u.max && L > best.L) best = { usd, L }
  }
  if (best.usd) s.ethUsd = best.usd
}

type AnyFilter = { event?: (typeof poolManagerEvents)[number]; events?: typeof poolManagerEvents; args?: Record<string, unknown> }

/** getLogs on PoolManager that halves the block range when the node refuses (10k-log cap). */
async function getLogsSplit(f: AnyFilter, from: bigint, to: bigint, depth = 0): Promise<Log[]> {
  try {
    return (await pub.getLogs({ address: ADDR.poolManager, ...(f as object), fromBlock: from, toBlock: to } as never)) as Log[]
  } catch (e) {
    if (to - from < 50n || depth > 7) throw e
    const mid = from + (to - from) / 2n
    const a = await getLogsSplit(f, from, mid, depth + 1)
    const b = await getLogsSplit(f, mid + 1n, to, depth + 1)
    return [...a, ...b]
  }
}

/** Interpolated wall time (ms) of a block between two blocks with known timestamps. */
function timeOf(block: bigint, a: { n: bigint; t: number }, b: { n: bigint; t: number }) {
  if (b.n === a.n) return b.t
  return a.t + ((b.t - a.t) * Number(block - a.n)) / Number(b.n - a.n)
}

export async function startCursor(s: AgentState) {
  const latest = await pub.getBlockNumber()
  const cur = BigInt(s.cursor || '0')
  // ~34k blocks per hour on Robinhood Chain; measure instead of assuming.
  const back = await pub.getBlock({ blockNumber: latest - 100_000n })
  const head = await pub.getBlock({ blockNumber: latest })
  const perHour = (100_000 * 3600) / Math.max(1, Number(head.timestamp - back.timestamp))
  const floor = latest - BigInt(Math.round(perHour * CONFIG.backfillHours))
  if (cur < floor) s.cursor = floor.toString()
}

type InitArgs = { id: Hex; currency0: Address; currency1: Address; fee: number; tickSpacing: number; hooks: Address; sqrtPriceX96: bigint; tick: number }
/** Hookless, native ETH, 1% fee, not a stablecoin or wrapped major. */
const isLaunchPool = (a: InitArgs) => a.hooks === ETH && a.currency0 === ETH && NET.launchFees.includes(a.fee) && !SKIP.has(a.currency1.toLowerCase())

let span = 20_000n
const MAX_SPAN = 120_000n

type PmLog = Log & { eventName: string; args: Record<string, unknown> }
const byOrder = (a: Log, b: Log) => Number((a.blockNumber ?? 0n) - (b.blockNumber ?? 0n)) || (a.logIndex ?? 0) - (b.logIndex ?? 0)

/** Swaps for the pools we track, in batches of pool ids. */
async function swapLogs(ids: Hex[], from: bigint, to: bigint) {
  const out: Log[] = []
  for (let i = 0; i < ids.length; i += 100) {
    out.push(...(await getLogsSplit({ event: poolManagerEvents[1], args: { id: ids.slice(i, i + 100) } }, from, to)))
  }
  return out
}

/** Read new PoolManager logs since the cursor and fold them into the tracked pools. */
export async function ingest(s: AgentState, now: number) {
  const latest = await pub.getBlockNumber()
  const from = BigInt(s.cursor) + 1n
  if (from > latest) return { blocks: 0, logs: 0, behind: 0 }
  const to = latest - from > span ? from + span : latest
  const [ba, bb] = await Promise.all([pub.getBlock({ blockNumber: from }), pub.getBlock({ blockNumber: to })])
  const ta = { n: from, t: Number(ba.timestamp) * 1000 }
  const tb = { n: to, t: Number(bb.timestamp) * 1000 }
  let lifecycle: Log[]
  try {
    lifecycle = await pub.getLogs({ address: ADDR.poolManager, events: [poolManagerEvents[0], poolManagerEvents[2]], fromBlock: from, toBlock: to } as never) as Log[]
    if (lifecycle.length < 4000 && span < MAX_SPAN) span = (span * 3n) / 2n
  } catch {
    span = span / 2n > 500n ? span / 2n : 500n
    return { blocks: 0, logs: 0, behind: Number(latest - from) }
  }
  // pools created in this range join the tracked set before their swaps are read
  const created = (lifecycle as PmLog[])
    .filter((l) => l.eventName === 'Initialize' && isLaunchPool(l.args as InitArgs))
    .map((l) => (l.args as InitArgs).id)
  const tracked = [...new Set([...Object.values(s.pools).filter((p) => p.status !== 'dropped').map((p) => p.id), ...created])]
  const swaps = tracked.length ? await swapLogs(tracked, from, to) : []
  const logs = [...lifecycle, ...swaps].sort(byOrder)
  const newPools: PoolRec[] = []
  const ownSalts = new Set<string>()
  for (const pos of Object.values(s.positions)) for (const n of pos.nfts) if (n.tokenId) ownSalts.add('0x' + BigInt(n.tokenId).toString(16).padStart(64, '0'))
  for (const raw of logs) {
    const l = raw as PmLog
    const t = timeOf(l.blockNumber!, ta, tb)
    if (l.eventName === 'Initialize') {
      s.counters.scanned++
      const a = l.args as InitArgs
      if (!isLaunchPool(a)) continue
      if (s.pools[a.id]) continue
      const p: PoolRec = {
        id: a.id, token: a.currency1, fee: a.fee, tickSpacing: a.tickSpacing,
        createdBlock: l.blockNumber!.toString(), createdAt: t, creator: l.transactionHash ?? '',
        symbol: '?', name: '?', decimals: 18, totalSupply: '0',
        sqrtP: a.sqrtPriceX96.toString(), tick: a.tick, liquidity: '0', price: 0,
        buckets: [], swaps: [], liqAdded: '0', liqRemoved: '0', removals: 0, ranges: {}, liqNet: '0', liqPeak: '0', rugged: false,
        status: 'watch', evaluations: 0,
      }
      s.pools[a.id] = p
      newPools.push(p)
      s.counters.candidates++
    } else if (l.eventName === 'Swap') {
      const a = l.args as { id: Hex; amount0: bigint; amount1: bigint; sqrtPriceX96: bigint; liquidity: bigint; tick: number }
      const p = s.pools[a.id]
      if (!p || p.status === 'dropped') continue
      p.sqrtP = a.sqrtPriceX96.toString()
      p.tick = a.tick
      p.liquidity = a.liquidity.toString()
      p.price = priceFromSqrt(a.sqrtPriceX96, p.decimals)
      // Deltas are the swapper's: paying ETH (amount0 < 0) is a buy of the token.
      const eth = Math.abs(Number(a.amount0)) / 1e18
      const tokens = Math.abs(Number(a.amount1)) / 10 ** p.decimals
      const buy = a.amount0 < 0n
      addToBucket(p, t, eth, buy)
      p.swaps.push({ id: l.transactionHash ?? '', t, side: buy ? 'buy' : 'sell', eth, tokens, trader: '' })
      if (p.swaps.length > 40) p.swaps.splice(0, p.swaps.length - 40)
    } else if (l.eventName === 'ModifyLiquidity') {
      const a = l.args as { id: Hex; tickLower: number; tickUpper: number; liquidityDelta: bigint; salt: Hex }
      const p = s.pools[a.id]
      if (!p || ownSalts.has(a.salt.toLowerCase())) continue
      if (a.liquidityDelta > 0n) p.liqAdded = (BigInt(p.liqAdded) + a.liquidityDelta).toString()
      else if (a.liquidityDelta < 0n) {
        p.liqRemoved = (BigInt(p.liqRemoved) - a.liquidityDelta).toString()
        p.removals++
      }
      const k = `${a.tickLower}:${a.tickUpper}`
      const next = BigInt(p.ranges[k] ?? '0') + a.liquidityDelta
      if (next > 0n) p.ranges[k] = next.toString()
      else delete p.ranges[k]
      const net = BigInt(p.liqNet) + a.liquidityDelta
      p.liqNet = net.toString()
      if (net > BigInt(p.liqPeak)) p.liqPeak = net.toString()
    }
  }
  s.cursor = to.toString()
  if (newPools.length) await describe(newPools)
  prune(s, now)
  return { blocks: Number(to - from + 1n), logs: logs.length, behind: Number(latest - to) }
}

function addToBucket(p: PoolRec, t: number, eth: number, buy: boolean) {
  const k = Math.floor(t / BUCKET_MS) * BUCKET_MS
  let b: Bucket | undefined = p.buckets[p.buckets.length - 1]
  if (!b || b.t !== k) {
    b = { t: k, p: p.price, v: 0, n: 0, b: 0 }
    p.buckets.push(b)
    const keep = p.status === 'entered' ? 7 * 288 : 2 * 288
    if (p.buckets.length > keep) p.buckets.splice(0, p.buckets.length - keep)
  }
  b.p = p.price
  b.v += eth
  b.n++
  if (buy) b.b++
}

/** Token metadata and the pool creator for new pools (one multicall). */
async function describe(pools: PoolRec[]) {
  const calls = pools.flatMap((p) => [
    { address: p.token, abi: erc20Abi, functionName: 'symbol' as const },
    { address: p.token, abi: erc20Abi, functionName: 'name' as const },
    { address: p.token, abi: viemErc20, functionName: 'decimals' as const },
    { address: p.token, abi: erc20Abi, functionName: 'totalSupply' as const },
  ])
  const res = await pub.multicall({ contracts: calls, allowFailure: true })
  pools.forEach((p, i) => {
    const [sym, name, dec, sup] = res.slice(i * 4, i * 4 + 4)
    p.symbol = sym.status === 'success' ? String(sym.result).slice(0, 24) : '?'
    p.name = name.status === 'success' ? String(name.result).slice(0, 48) : p.symbol
    p.decimals = dec.status === 'success' ? Number(dec.result) : 18
    p.totalSupply = sup.status === 'success' ? String(sup.result) : '0'
    p.price = priceFromSqrt(BigInt(p.sqrtP), p.decimals)
  })
  // creator: the sender of the transaction that initialized the pool
  await Promise.all(pools.map(async (p) => {
    try {
      const tx = await pub.getTransaction({ hash: p.creator as Hex })
      p.creator = tx.from
    } catch {
      p.creator = ''
    }
  }))
}

/** Drop pools nobody trades and old ones the agent passed on, so the state stays small. */
function prune(s: AgentState, now: number) {
  for (const p of Object.values(s.pools)) {
    if (p.status !== 'watch') continue
    const age = now - p.createdAt
    const lastTrade = p.buckets.length ? p.buckets[p.buckets.length - 1].t : p.createdAt
    if (age > 2 * DAY || (age > 3 * 3_600_000 && now - lastTrade > 2 * 3_600_000)) {
      if (p.verdict) p.status = 'dropped'
      else delete s.pools[p.id]
    }
  }
  // keep the most recent 120 decided-but-dropped pools for the dashboard; never a pool one of our
  // positions sat in, or that position (and its result) would vanish from the site
  const held = new Set(Object.values(s.positions).map((x) => x.poolId))
  const dropped = Object.values(s.pools).filter((p) => p.status === 'dropped').sort((a, b) => b.createdAt - a.createdAt)
  for (const p of dropped.slice(120)) if (!held.has(p.id)) delete s.pools[p.id]
  for (const p of dropped) p.buckets = p.buckets.slice(-72)
}

/** Volume (ETH), swaps and buys over the last `ms`. */
export function windowStats(p: PoolRec, now: number, ms = DAY) {
  let v = 0, n = 0, b = 0
  for (let i = p.buckets.length - 1; i >= 0 && p.buckets[i].t >= now - ms; i--) {
    v += p.buckets[i].v
    n += p.buckets[i].n
    b += p.buckets[i].b
  }
  return { vEth: v, swaps: n, buys: b }
}

/** Daily volatility from 5-minute closes (fraction), or undefined with too few points. */
export function dailyVol(p: PoolRec, now: number) {
  const xs = p.buckets.filter((b) => b.t >= now - DAY).map((b) => b.p).filter((x) => x > 0)
  if (xs.length < 8) return undefined
  const r: number[] = []
  for (let i = 1; i < xs.length; i++) r.push(Math.log(xs[i] / xs[i - 1]))
  const m = r.reduce((a, b) => a + b, 0) / r.length
  const sd = Math.sqrt(r.reduce((a, b) => a + (b - m) ** 2, 0) / Math.max(1, r.length - 1))
  return sd * Math.sqrt(288)
}

/**
 * Exit liquidity in ETH: twice the ETH actually in the pool (what sellers can be paid from),
 * capped by the full value locked. Launch supply sitting above the price does not count.
 */
export function activeLiquidityEth(p: PoolRec) {
  const sp = BigInt(p.sqrtP || '0')
  if (sp === 0n) return 0
  let eth = 0
  let tok = 0
  for (const [k, L] of Object.entries(p.ranges ?? {})) {
    const [lo, hi] = k.split(':').map(Number)
    const [a0, a1] = amountsFor(sp, lo, hi, BigInt(L))
    eth += Number(a0) / 1e18
    tok += Number(a1) / 10 ** p.decimals
  }
  return Math.min(eth + tok * p.price, 2 * eth)
}

/** Pool drained: net liquidity under 30% of its peak (our own positions excluded). */
export const isDrained = (p: PoolRec) => {
  const peak = BigInt(p.liqPeak ?? '0')
  return peak > 0n && BigInt(p.liqNet ?? '0') * 10n < peak * 3n
}
