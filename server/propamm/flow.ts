// The flow a prop AMM would compete for: every swap in this chain's Uniswap pools of the gas coin
// against its dollar stablecoin, with its time, side, size and execution price, plus the fair price
// of the gas coin second by second from Binance's public market data.
import { encodeAbiParameters, keccak256, parseAbi, parseAbiItem, type Address, type Hex } from 'viem'
import { ADDR, ETH, NET, pub } from '../agent/chain.ts'

export interface Trade {
  /** Unix seconds (interpolated between sampled block times). */
  t: number
  block: bigint
  pool: string
  /** True when the trader bought the gas coin (paid stablecoin). */
  buy: boolean
  /** Gas coin and dollars that changed hands. */
  native: number
  usd: number
  /** Dollars per gas coin the trader got, fee included. */
  price: number
  /** Pool mid price after the swap. */
  mid: number
}

const v3Swap = parseAbiItem('event Swap(address indexed sender, address indexed recipient, int256 amount0, int256 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick)')
const v4Swap = parseAbiItem('event Swap(bytes32 indexed id, address indexed sender, int128 amount0, int128 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick, uint24 fee)')
const v3Abi = parseAbi(['function getPool(address, address, uint24) view returns (address)', 'function token0() view returns (address)'])
const ZERO: Address = '0x0000000000000000000000000000000000000000'
const V4_TIERS: [number, number][] = [
  [100, 1],
  [500, 10],
  [3000, 60],
  [10_000, 200],
]

const abs = (x: bigint) => (x < 0n ? -x : x)
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** getLogs over a block range, splitting it whenever the RPC says the answer is too big. */
async function logs<T>(get: (from: bigint, to: bigint) => Promise<T[]>, from: bigint, to: bigint): Promise<T[]> {
  const out: T[] = []
  let step = 50_000n
  let a = from
  while (a <= to) {
    const b = a + step - 1n > to ? to : a + step - 1n
    try {
      out.push(...(await get(a, b)))
      a = b + 1n
      if (step < 400_000n) step *= 2n
    } catch (e) {
      const m = String((e as { cause?: { message?: string } })?.cause?.message ?? e)
      if (/exceeds limit|too many|range/i.test(m) && step > 500n) step /= 4n
      else if (/429|Too Many Requests/i.test(m)) await sleep(3000)
      else throw e
    }
  }
  return out
}

/** Block number to unix seconds, from evenly spaced samples. */
async function blockClock(from: bigint, to: bigint, samples = 240) {
  const every = (to - from) / BigInt(samples) || 1n
  const nums: bigint[] = []
  for (let n = from; n < to; n += every) nums.push(n)
  nums.push(to)
  const pts: { n: number; t: number }[] = []
  for (const n of nums) {
    const b = await pub.getBlock({ blockNumber: n })
    pts.push({ n: Number(n), t: Number(b.timestamp) })
  }
  return (block: bigint) => {
    const n = Number(block)
    let i = pts.findIndex((p) => p.n >= n)
    if (i <= 0) return pts[Math.max(0, i)].t
    const [p, q] = [pts[i - 1], pts[i]]
    return p.t + ((q.t - p.t) * (n - p.n)) / Math.max(1, q.n - p.n)
  }
}

export interface Flow {
  trades: Trade[]
  pools: { name: string; trades: number; usd: number }[]
  from: number
  to: number
}

/** A pool of the gas coin against the stablecoin: a v3 pool contract, or a hookless v4 pool id. */
export interface FlowPool {
  name: string
  kind: 'v3' | 'v4'
  /** The v3 pool, or the PoolManager for v4. */
  address: Address
  id?: Hex
  stableIs0: boolean
}

export const swapEvents = { v3: v3Swap, v4: v4Swap }

/** Every pool the flow can come from on this chain. */
export async function flowPools(): Promise<FlowPool[]> {
  const out: FlowPool[] = []
  const stable = ADDR.stable.toLowerCase()
  for (const fee of NET.usd.fees) {
    const pool = await pub.readContract({ address: NET.usd.v3Factory, abi: v3Abi, functionName: 'getPool', args: [ADDR.weth, ADDR.stable, fee] })
    if (pool === ZERO) continue
    const t0 = (await pub.readContract({ address: pool, abi: v3Abi, functionName: 'token0' })).toLowerCase()
    out.push({ name: `v3 ${fee / 1e4}%`, kind: 'v3', address: pool, stableIs0: t0 === stable })
  }
  for (const [fee, tickSpacing] of V4_TIERS) {
    const id = keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'address' }, { type: 'uint24' }, { type: 'int24' }, { type: 'address' }], [ETH, ADDR.stable, fee, tickSpacing, ZERO])) as Hex
    out.push({ name: `v4 ${fee / 1e4}%`, kind: 'v4', address: ADDR.poolManager, id, stableIs0: false })
  }
  return out
}

/** A swap log as a trade, or null for dust. v3 amounts are what entered the pool (positive);
 *  v4 amounts are the trader's side (negative = paid). */
export function toTrade(pool: FlowPool, args: { amount0: bigint; amount1: bigint; sqrtPriceX96: bigint }, t: number, block: bigint): Trade | null {
  const sdec = NET.usd.stableDecimals
  const scale = 10 ** (18 - sdec)
  const r = (Number(args.sqrtPriceX96) / 2 ** 96) ** 2
  let s: bigint
  let n: bigint
  let buy: boolean
  let mid: number
  if (pool.kind === 'v3') {
    ;[s, n] = pool.stableIs0 ? [args.amount0, args.amount1] : [args.amount1, args.amount0]
    buy = s > 0n
    mid = pool.stableIs0 ? scale / r : r * scale
  } else {
    ;[n, s] = [args.amount0, args.amount1]
    buy = s < 0n
    mid = r * scale
  }
  const usd = Number(abs(s)) / 10 ** sdec
  const native = Number(abs(n)) / 1e18
  if (usd < 1 || native === 0) return null
  return { t, block, pool: pool.name, buy, native, usd, price: usd / native, mid }
}

/** Every native/stable swap in the last `hours`, oldest first. */
export async function loadFlow(hours: number): Promise<Flow> {
  const head = await pub.getBlock()
  const back = await pub.getBlock({ blockNumber: head.number - 20_000n })
  const blockTime = Number(head.timestamp - back.timestamp) / 20_000
  const from = head.number - BigInt(Math.round((hours * 3600) / blockTime))
  const clock = await blockClock(from, head.number)
  const trades: Trade[] = []
  const pools: Flow['pools'] = []
  for (const pool of await flowPools()) {
    const got =
      pool.kind === 'v3'
        ? await logs((a, b) => pub.getLogs({ address: pool.address, event: v3Swap, fromBlock: a, toBlock: b }), from, head.number)
        : await logs((a, b) => pub.getLogs({ address: ADDR.poolManager, event: v4Swap, args: { id: pool.id }, fromBlock: a, toBlock: b }), from, head.number)
    if (pool.kind === 'v4' && !got.length) continue
    let usdSum = 0
    for (const l of got) {
      const x = toTrade(pool, l.args as { amount0: bigint; amount1: bigint; sqrtPriceX96: bigint }, clock(l.blockNumber!), l.blockNumber!)
      if (!x) continue
      trades.push(x)
      usdSum += x.usd
    }
    pools.push({ name: pool.name, trades: got.length, usd: usdSum })
  }
  trades.sort((a, b) => (a.block < b.block ? -1 : a.block > b.block ? 1 : 0))
  return { trades, pools, from: clock(from), to: Number(head.timestamp) }
}

/** Binance 1-second closes of SYMBOL (e.g. ETHUSDT) from `from` to `to`, unix seconds. */
export async function loadFair(symbol: string, from: number, to: number): Promise<Map<number, number>> {
  const out = new Map<number, number>()
  for (let start = Math.floor(from) - 120; start <= to + 120; start += 1000) {
    const url = `https://data-api.binance.vision/api/v3/klines?symbol=${symbol}&interval=1s&startTime=${start * 1000}&limit=1000`
    const res = await fetch(url)
    if (!res.ok) throw new Error(`Binance ${res.status} for ${symbol}`)
    for (const k of (await res.json()) as [number, string, string, string, string][]) out.set(Math.floor(k[0] / 1000), Number(k[4]))
  }
  return out
}
