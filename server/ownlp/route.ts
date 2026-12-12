// Entry and exit swaps for Phase 1, through Uniswap's Universal Router: V4_SWAP (a hookless v4 pool) and
// V3_SWAP_EXACT_IN (the 6-field input of Universal Router 2.1.1, as the pool arbitrage sends it). Each
// candidate venue is quoted for the exact amount (v4: the v4 quoter; v3: the same swap run through
// eth_simulateV1 from the treasury, or, with nothing to simulate from, the pool's own curve at its
// current liquidity), the one that pays most is used, and its min-out comes from that quote less the
// slippage allowed. Approvals are for the exact amount, through Permit2, for an hour.
import { encodeAbiParameters, encodeFunctionData, encodePacked, toHex, type Address } from 'viem'
import { ADDR, ETH, erc20Abi, pub, routerAbi } from '../agent/chain.ts'
import { poolId, quoteExactIn, simulate, swapTx, type PoolKey, type Tx } from '../agent/v4.ts'
import { entryCostBps, entryCostOk, entryFloorOut, entryGapBps, maxExitCostBps, type Entry, type RouteSpec } from './rules.ts'
import { exactApprovals, isNative, poolOf, rawPrice, readPool, v3PoolAddress, v3PoolAbi, type Pool } from './venues.ts'

const Q96 = 1n << 96n
const ZERO = '0x0000000000000000000000000000000000000000'
/** Slippage allowed under a fresh quote, percent (OWNLP_SLIPPAGE_PCT). */
export const SLIPPAGE_PCT = Math.min(5, Math.max(0.1, Number(process.env.OWNLP_SLIPPAGE_PCT) || 1))

export interface Leg {
  venue: 'v3' | 'v4'
  /** v4: the pool id; v3: the pool address. */
  pool: string
  fee: number
  key?: PoolKey
  zeroForOne: boolean
  tokenIn: string
  tokenOut: string
  amountIn: bigint
  out: bigint
  /** How the output was found: the v4 quoter, a simulated swap, or the pool's curve at its liquidity. */
  quotedBy: 'v4 quoter' | 'simulated swap' | 'pool curve'
  /** Mid price of the pool, tokenOut per tokenIn in raw units. */
  midRaw: number
  /** Entry swaps: the least it may pay out and stay within the owners' cap (the pool's fee + 0.3%
   *  against the position's pool), used as its minimum output when that is higher than the slippage's. */
  floor?: bigint
  /** Entry swaps: its cost against the position's pool's mid price and the cap, basis points. */
  costBps?: number
  capBps?: number
}

/** UR V3_SWAP_EXACT_IN: (recipient, amountIn, amountOutMin, path, payerIsUser, uint256[] per-hop limits). */
export function v3SwapTx(tokenIn: Address, tokenOut: Address, fee: number, amountIn: bigint, minOut: bigint, recipient: Address): Tx {
  const path = encodePacked(['address', 'uint24', 'address'], [tokenIn, fee, tokenOut])
  const input = encodeAbiParameters(
    [{ type: 'address' }, { type: 'uint256' }, { type: 'uint256' }, { type: 'bytes' }, { type: 'bool' }, { type: 'uint256[]' }],
    [recipient, amountIn, minOut, path, true, []],
  )
  const deadline = BigInt(Math.floor(Date.now() / 1000) + 300)
  return { label: 'v3 swap', to: ADDR.universalRouter as Address, value: 0n, data: encodeFunctionData({ abi: routerAbi, functionName: 'execute', args: [toHex(new Uint8Array([0x00])), [input], deadline] }) }
}

/** Output of a swap that stays within the pool's current tick range (constant liquidity), after the fee. */
export function curveOut(sqrtP: bigint, L: bigint, fee: number, zeroForOne: boolean, amountIn: bigint): bigint {
  if (L <= 0n || sqrtP <= 0n) return 0n
  const a = (amountIn * BigInt(1_000_000 - fee)) / 1_000_000n
  if (zeroForOne) {
    const next = (L * Q96 * sqrtP) / (L * Q96 + a * sqrtP)
    return (L * (sqrtP - next)) / Q96
  }
  const next = sqrtP + (a * Q96) / L
  return (L * Q96 * (next - sqrtP)) / next / sqrtP
}

/** The venues an entry may swap its two coins through: its own pool and its listed routes. */
export async function venuesOf(e: Entry, includeOwn: boolean): Promise<Pool[]> {
  const out: Pool[] = []
  if (includeOwn) out.push(poolOf(e.pool))
  for (const r of e.routes) {
    const p = await routePool(e, r)
    if (p) out.push(p)
  }
  return out
}

async function routePool(e: Entry, r: RouteSpec): Promise<Pool | undefined> {
  const { token0, token1, d0, d1 } = e.pool
  if (r.venue === 'v3') {
    if (isNative(token0) || isNative(token1)) return undefined
    const a = r.pool ?? (await v3PoolAddress(token0, token1, r.fee))
    if (!a || a.toLowerCase() === ZERO) return undefined
    return { spec: { venue: 'v3', id: a.toLowerCase(), token0, token1, fee: r.fee, tickSpacing: r.tickSpacing ?? 1, d0, d1 }, address: a.toLowerCase() as Address }
  }
  const key: PoolKey = { currency0: token0 as Address, currency1: token1 as Address, fee: r.fee, tickSpacing: r.tickSpacing ?? 60, hooks: ZERO as Address }
  return { spec: { venue: 'v4', id: poolId(key), token0, token1, fee: r.fee, tickSpacing: key.tickSpacing, hooks: ZERO, d0, d1 }, key }
}

/** Quote one venue for amountIn of tokenIn. `from` holds the coins when a v3 swap is simulated. */
export async function quoteLeg(p: Pool, tokenIn: string, amountIn: bigint, from?: Address): Promise<Leg | undefined> {
  const zeroForOne = tokenIn.toLowerCase() === p.spec.token0.toLowerCase()
  const tokenOut = zeroForOne ? p.spec.token1 : p.spec.token0
  const st = await readPool(p).catch(() => undefined)
  if (!st?.exists) return undefined
  const mid = rawPrice(st.sqrtP)
  const midRaw = zeroForOne ? mid : 1 / mid
  if (p.spec.venue === 'v4') {
    const out = await quoteExactIn(p.key!, zeroForOne, amountIn).catch(() => 0n)
    return out > 0n ? { venue: 'v4', pool: p.spec.id, fee: p.spec.fee, key: p.key, zeroForOne, tokenIn, tokenOut, amountIn, out, quotedBy: 'v4 quoter', midRaw } : undefined
  }
  // v3: a real swap from the treasury when it holds the coins, else the curve at the current liquidity
  if (from) {
    try {
      const approvals = await exactApprovals(tokenIn, from, 'universalRouter', amountIn)
      const bal = { to: tokenOut as Address, value: 0n, label: 'balance', data: encodeFunctionData({ abi: erc20Abi, functionName: 'balanceOf', args: [from] }) }
      const sim = await simulate(from, [bal, ...approvals, v3SwapTx(tokenIn as Address, tokenOut as Address, p.spec.fee, amountIn, 0n, from), bal])
      if (sim.every((c) => c.status)) {
        const out = BigInt(sim.at(-1)!.returnData) - BigInt(sim[0].returnData)
        if (out > 0n) return { venue: 'v3', pool: p.spec.id, fee: p.spec.fee, zeroForOne, tokenIn, tokenOut, amountIn, out, quotedBy: 'simulated swap', midRaw }
      }
    } catch {} // falls back to the curve
  }
  const out = curveOut(st.sqrtP, st.liquidity, p.spec.fee, zeroForOne, amountIn)
  return out > 0n ? { venue: 'v3', pool: p.spec.id, fee: p.spec.fee, zeroForOne, tokenIn, tokenOut, amountIn, out, quotedBy: 'pool curve', midRaw } : undefined
}

/** The venue that pays most for amountIn of tokenIn (the position's own pool and its listed routes), or
 *  why none can be used. For an entry, the best quote may cost at most the pool's own fee plus its gap
 *  allowance (at most 0.3%, the owners' rule) against the pool's mid price (the routes' fees, impact and
 *  price gap all count), and its minimum output keeps it within that when it lands. For an exit
 *  (closing, fee coins), at most that plus 5%: past it every venue is off the market and `offMarket` is
 *  set, so the caller keeps the coins rather than give them away. */
export async function bestLeg(e: Entry, tokenIn: string, amountIn: bigint, o: { from?: Address; forEntry: boolean }): Promise<{ leg?: Leg; why?: string; quotes: Leg[]; offMarket?: boolean }> {
  const pools = await venuesOf(e, true)
  const quotes = (await Promise.all(pools.map((p) => quoteLeg(p, tokenIn, amountIn, o.from)))).filter((q): q is Leg => !!q)
  if (!quotes.length) return { why: 'no venue quotes this swap', quotes }
  const leg = quotes.sort((a, b) => (b.out > a.out ? 1 : b.out < a.out ? -1 : 0))[0]
  const ownSt = await readPool(poolOf(e.pool))
  // a pool with no price (never the case for a position's own pool) gives no yardstick
  if (ownSt.sqrtP === 0n) return o.forEntry ? { why: "the position's pool has no price", quotes } : { leg, quotes }
  const ownMid = tokenIn.toLowerCase() === e.pool.token0.toLowerCase() ? rawPrice(ownSt.sqrtP) : 1 / rawPrice(ownSt.sqrtP)
  const cost = entryCostBps(Number(leg.amountIn), Number(leg.out), ownMid)
  if (o.forEntry) {
    const ok = entryCostOk(e, cost)
    if (!ok.ok) return { why: `the cheapest entry swap (${leg.venue} ${leg.fee / 1e4}%) costs ${(cost / 100).toFixed(2)}% against the pool's price, more than its fee plus ${(entryGapBps(e) / 100).toFixed(2)}% (${(ok.capBps / 100).toFixed(2)}%): no entry, waiting for the pools to line up`, quotes }
    leg.costBps = cost
    leg.capBps = ok.capBps
    leg.floor = entryFloorOut(leg.amountIn, ownMid, ok.capBps, leg.out)
  } else {
    const cap = maxExitCostBps(e)
    if (!(cost <= cap)) return { why: `the best sale (${leg.venue} ${leg.fee / 1e4}%) pays ${(cost / 100).toFixed(2)}% under the pool's price, more than ${(cap / 100).toFixed(2)}%: that venue is off the market`, quotes, offMarket: true }
  }
  return { leg, quotes }
}

/** The swap's minimum output: the quote less the slippage allowed, and for an entry never under the
 *  floor that keeps its cost within the owners' cap. */
export const minOut = (leg: Leg, pct = SLIPPAGE_PCT) => {
  const slip = (leg.out * BigInt(Math.round((100 - pct) * 100))) / 10_000n
  return leg.floor !== undefined && leg.floor > slip ? leg.floor : slip
}

/** The transactions of one leg: the exact approval to the Universal Router and the swap. */
export async function legTxs(leg: Leg, from: Address, label: string): Promise<Tx[]> {
  const min = minOut(leg)
  const approvals = isNative(leg.tokenIn) ? [] : await exactApprovals(leg.tokenIn, from, 'universalRouter', leg.amountIn)
  if (leg.venue === 'v4') return [...approvals, { ...swapTx(leg.key!, leg.zeroForOne, leg.amountIn, min), label }]
  return [...approvals, { ...v3SwapTx(leg.tokenIn as Address, leg.tokenOut as Address, leg.fee, leg.amountIn, min, from), label }]
}

/** The hookless ETH/stablecoin v4 pool that pays the most native coin for `amountIn` of the stablecoin. */
export async function stableToNativeLeg(amountIn: bigint): Promise<Leg | undefined> {
  let best: Leg | undefined
  for (const [fee, tickSpacing] of [[100, 1], [500, 10], [3000, 60], [10_000, 200]]) {
    const key: PoolKey = { currency0: ETH, currency1: ADDR.stable as Address, fee, tickSpacing, hooks: ETH }
    const out = await quoteExactIn(key, false, amountIn).catch(() => 0n)
    if (out > (best?.out ?? 0n)) {
      best = { venue: 'v4', pool: poolId(key), fee, key, zeroForOne: false, tokenIn: ADDR.stable, tokenOut: ETH, amountIn, out, quotedBy: 'v4 quoter', midRaw: 0 }
    }
  }
  return best
}

/** v3 pool mid (token1 per token0, raw), for a reference hop. */
export async function v3Mid(address: Address) {
  const s = await pub.readContract({ address, abi: v3PoolAbi, functionName: 'slot0' })
  return rawPrice(s[0])
}
