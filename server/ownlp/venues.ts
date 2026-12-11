// The pools Phase 1 provides liquidity in: Uniswap v4 with no hook (PositionManager) and Uniswap v3
// (NonfungiblePositionManager). Calldata and reads only; server/ownlp/manager.ts runs every
// transaction through trader.ts Exec (eth_simulateV1 right before signing) under the agent's lock.
// Proven on a Robinhood Chain fork (Phase 1 plan): v4 join/collect/burn, v4 create with
// PositionManager.multicall([initializePool, modifyLiquidities]), v3 NFPM mint/collect/close and
// NFPM.multicall([createAndInitializePoolIfNecessary, mint]) (the factory's createPool + initialize).
// Every mint carries amount caps (2% over what the range needs at the price read just before), every
// close carries minimums, and approvals are for the exact amount (ERC-20 -> NFPM for v3; ERC-20 ->
// Permit2 -> PositionManager or Universal Router for v4, expiring within the hour).
import { decodeEventLog, encodeFunctionData, maxUint128, parseAbi, toHex, type Address, type Hex } from 'viem'
import { ADDR, ETH, NET, erc20Abi, permit2Abi, positionManagerAbi, pub, stateViewAbi } from '../agent/chain.ts'
import { CONFIG } from '../agent/config.ts'
import { amountsFor, feesOwed, liquidityForAmounts } from '../agent/math.ts'
import { burnTx, collectTx, mintTx, poolId, slot0, type PoolKey, type SimCall, type Tx } from '../agent/v4.ts'
import { lpFeePips, type PoolSpec } from './rules.ts'

export { lpFeePips }

/** Uniswap v3 on each chain: the factory is the one the agent prices ETH from; the NFPM is Robinhood Chain's
 *  (checked on chain: its factory() and WETH9() match). Elysium's NFPM is not known: v3 is not offered there. */
export const V3: { factory: Address; nfpm?: Address } = {
  factory: NET.usd.v3Factory.toLowerCase() as Address,
  nfpm: CONFIG.chain === 'robinhood' ? '0x73991a25c818bf1f1128deaab1492d45638de0d3' : undefined,
}

export const nfpmAbi = parseAbi([
  'struct MintParams { address token0; address token1; uint24 fee; int24 tickLower; int24 tickUpper; uint256 amount0Desired; uint256 amount1Desired; uint256 amount0Min; uint256 amount1Min; address recipient; uint256 deadline; }',
  'struct DecreaseLiquidityParams { uint256 tokenId; uint128 liquidity; uint256 amount0Min; uint256 amount1Min; uint256 deadline; }',
  'struct CollectParams { uint256 tokenId; address recipient; uint128 amount0Max; uint128 amount1Max; }',
  'function createAndInitializePoolIfNecessary(address token0, address token1, uint24 fee, uint160 sqrtPriceX96) payable returns (address pool)',
  'function mint(MintParams params) payable returns (uint256 tokenId, uint128 liquidity, uint256 amount0, uint256 amount1)',
  'function decreaseLiquidity(DecreaseLiquidityParams params) payable returns (uint256 amount0, uint256 amount1)',
  'function collect(CollectParams params) payable returns (uint256 amount0, uint256 amount1)',
  'function burn(uint256 tokenId) payable',
  'function multicall(bytes[] data) payable returns (bytes[] results)',
  'function positions(uint256) view returns (uint96 nonce, address operator, address token0, address token1, uint24 fee, int24 tickLower, int24 tickUpper, uint128 liquidity, uint256 feeGrowthInside0LastX128, uint256 feeGrowthInside1LastX128, uint128 tokensOwed0, uint128 tokensOwed1)',
  'function ownerOf(uint256 tokenId) view returns (address)',
  'function balanceOf(address owner) view returns (uint256)',
  'function tokenOfOwnerByIndex(address owner, uint256 index) view returns (uint256)',
  'event Transfer(address indexed from, address indexed to, uint256 indexed tokenId)',
])
export const v3PoolAbi = parseAbi([
  'function token0() view returns (address)',
  'function token1() view returns (address)',
  'function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16 observationIndex, uint16 observationCardinality, uint16 observationCardinalityNext, uint8 feeProtocol, bool unlocked)',
  'function liquidity() view returns (uint128)',
  'function feeGrowthGlobal0X128() view returns (uint256)',
  'function feeGrowthGlobal1X128() view returns (uint256)',
  'function ticks(int24) view returns (uint128 liquidityGross, int128 liquidityNet, uint256 feeGrowthOutside0X128, uint256 feeGrowthOutside1X128, int56 tickCumulativeOutside, uint160 secondsPerLiquidityOutsideX128, uint32 secondsOutside, bool initialized)',
])
export const v3FactoryAbi = parseAbi(['function getPool(address, address, uint24) view returns (address)'])
const stateViewExtra = parseAbi(['function getFeeGrowthGlobals(bytes32 poolId) view returns (uint256 feeGrowthGlobal0, uint256 feeGrowthGlobal1)'])
const pmExtra = parseAbi([
  'struct PoolKey { address currency0; address currency1; uint24 fee; int24 tickSpacing; address hooks; }',
  'function initializePool(PoolKey key, uint160 sqrtPriceX96) payable returns (int24)',
  'function multicall(bytes[] data) payable returns (bytes[] results)',
])

const ZERO = '0x0000000000000000000000000000000000000000'
const MAX_U256 = (1n << 256n) - 1n
const deadline = () => BigInt(Math.floor(Date.now() / 1000) + 600)
export const isNative = (a: string) => a.toLowerCase() === ZERO
export const sameCoin = (a: string, b: string) => a.toLowerCase() === b.toLowerCase() || ((isNative(a) || a.toLowerCase() === ADDR.weth.toLowerCase()) && (isNative(b) || b.toLowerCase() === ADDR.weth.toLowerCase()))

/** A pool as the manager uses it. For v4 the key; for v3 the pool address. */
export interface Pool { spec: PoolSpec; key?: PoolKey; address?: Address }

export function poolOf(spec: PoolSpec): Pool {
  if (spec.venue === 'v4') {
    const key: PoolKey = { currency0: spec.token0 as Address, currency1: spec.token1 as Address, fee: spec.fee, tickSpacing: spec.tickSpacing, hooks: (spec.hooks ?? ZERO) as Address }
    if (key.hooks.toLowerCase() !== ZERO) throw new Error('Phase 1 pools have no hook')
    if (poolId(key).toLowerCase() !== spec.id.toLowerCase()) throw new Error(`the pool id ${spec.id} does not match its key`)
    return { spec, key }
  }
  return { spec, address: spec.id.toLowerCase() as Address }
}

/** Checks a v4 spec's id against its key without throwing (for an owner's new entry). */
export function v4IdMatches(spec: PoolSpec) {
  try {
    poolOf(spec)
    return true
  } catch {
    return false
  }
}

export async function v3PoolAddress(token0: string, token1: string, fee: number): Promise<Address> {
  return (await pub.readContract({ address: V3.factory, abi: v3FactoryAbi, functionName: 'getPool', args: [token0 as Address, token1 as Address, fee] })) as Address
}

// ------------------------------------------------------------------ reads

export interface PoolState { exists: boolean; sqrtP: bigint; tick: number; liquidity: bigint; protocolFee: number; lpFee: number }

/** The pool's price, in-range liquidity and fees. v4: StateView slot0 (protocolFee packs both directions,
 *  12 bits each); v3: slot0 (feeProtocol packs two 4-bit denominators). */
export async function readPool(p: Pool, blockNumber?: bigint): Promise<PoolState> {
  if (p.spec.venue === 'v4') {
    const [s, L] = await Promise.all([
      pub.readContract({ address: ADDR.stateView, abi: stateViewAbi, functionName: 'getSlot0', args: [p.spec.id as Hex], blockNumber }),
      pub.readContract({ address: ADDR.stateView, abi: stateViewAbi, functionName: 'getLiquidity', args: [p.spec.id as Hex], blockNumber }),
    ])
    return { exists: s[0] > 0n, sqrtP: s[0], tick: s[1], protocolFee: s[2], lpFee: s[3], liquidity: L }
  }
  const code = await pub.getCode({ address: p.address! })
  if (!code || code === '0x') return { exists: false, sqrtP: 0n, tick: 0, liquidity: 0n, protocolFee: 0, lpFee: p.spec.fee }
  const [s, L] = await Promise.all([
    pub.readContract({ address: p.address!, abi: v3PoolAbi, functionName: 'slot0', blockNumber }),
    pub.readContract({ address: p.address!, abi: v3PoolAbi, functionName: 'liquidity', blockNumber }),
  ])
  return { exists: s[0] > 0n, sqrtP: s[0], tick: s[1], protocolFee: s[5], lpFee: p.spec.fee, liquidity: L }
}

/** Fee growth per unit of liquidity over the whole pool (Q128), net of the protocol fee. */
export async function feeGrowthGlobal(p: Pool): Promise<[bigint, bigint]> {
  if (p.spec.venue === 'v4') return (await pub.readContract({ address: ADDR.stateView, abi: stateViewExtra, functionName: 'getFeeGrowthGlobals', args: [p.spec.id as Hex] })) as [bigint, bigint]
  const [a, b] = await Promise.all([
    pub.readContract({ address: p.address!, abi: v3PoolAbi, functionName: 'feeGrowthGlobal0X128' }),
    pub.readContract({ address: p.address!, abi: v3PoolAbi, functionName: 'feeGrowthGlobal1X128' }),
  ])
  return [a, b]
}

/** Fees a minted position is owed now (raw currency0, currency1), from fee growth inside its range. */
export async function owedFees(p: Pool, tokenId: bigint, tickLower: number, tickUpper: number): Promise<[bigint, bigint]> {
  if (p.spec.venue === 'v4') {
    const [info, inside] = await Promise.all([
      pub.readContract({ address: ADDR.stateView, abi: stateViewAbi, functionName: 'getPositionInfo', args: [p.spec.id as Hex, ADDR.positionManager, tickLower, tickUpper, toHex(tokenId, { size: 32 })] }),
      pub.readContract({ address: ADDR.stateView, abi: stateViewAbi, functionName: 'getFeeGrowthInside', args: [p.spec.id as Hex, tickLower, tickUpper] }),
    ])
    return [feesOwed(info[0], inside[0], info[1]), feesOwed(info[0], inside[1], info[2])]
  }
  const pos = (await pub.readContract({ address: V3.nfpm!, abi: nfpmAbi, functionName: 'positions', args: [tokenId] })) as readonly unknown[]
  const L = pos[7] as bigint
  const [g0, g1] = await v3FeeGrowthInside(p, tickLower, tickUpper)
  return [(pos[10] as bigint) + feesOwed(L, g0, pos[8] as bigint), (pos[11] as bigint) + feesOwed(L, g1, pos[9] as bigint)]
}

/** v3 fee growth inside [tl, tu] now, as the pool computes it. */
async function v3FeeGrowthInside(p: Pool, tl: number, tu: number): Promise<[bigint, bigint]> {
  const a = p.address!
  const [s, lo, hi, g0, g1] = await Promise.all([
    pub.readContract({ address: a, abi: v3PoolAbi, functionName: 'slot0' }),
    pub.readContract({ address: a, abi: v3PoolAbi, functionName: 'ticks', args: [tl] }),
    pub.readContract({ address: a, abi: v3PoolAbi, functionName: 'ticks', args: [tu] }),
    pub.readContract({ address: a, abi: v3PoolAbi, functionName: 'feeGrowthGlobal0X128' }),
    pub.readContract({ address: a, abi: v3PoolAbi, functionName: 'feeGrowthGlobal1X128' }),
  ])
  const tick = s[1]
  const inside = (global: bigint, oLo: bigint, oHi: bigint) => {
    const below = tick >= tl ? oLo : (global - oLo) & MAX_U256
    const above = tick < tu ? oHi : (global - oHi) & MAX_U256
    return (global - below - above) & MAX_U256
  }
  return [inside(g0, lo[2], hi[2]), inside(g1, lo[3], hi[3])]
}

export async function positionLiquidity(p: Pool, tokenId: bigint): Promise<bigint> {
  if (p.spec.venue === 'v4') return pub.readContract({ address: ADDR.positionManager, abi: positionManagerAbi, functionName: 'getPositionLiquidity', args: [tokenId] })
  const pos = (await pub.readContract({ address: V3.nfpm!, abi: nfpmAbi, functionName: 'positions', args: [tokenId] })) as readonly unknown[]
  return pos[7] as bigint
}

/** The NFT a mint gave `to`, from the simulated or sent calls' logs (ERC-721 Transfer from zero). */
export function mintedId(p: Pool, calls: SimCall[], to: Address): bigint | undefined {
  const nft = (p.spec.venue === 'v4' ? ADDR.positionManager : V3.nfpm ?? '').toLowerCase()
  for (const c of calls) {
    for (const l of c.logs) {
      if (l.address.toLowerCase() !== nft || l.topics.length !== 4) continue
      try {
        const ev = decodeEventLog({ abi: positionManagerAbi, data: l.data, topics: l.topics as [Hex, ...Hex[]] })
        const a = ev.args as { from: Address; to: Address; id: bigint }
        if (ev.eventName === 'Transfer' && /^0x0{40}$/i.test(a.from) && a.to.toLowerCase() === to.toLowerCase()) return a.id
      } catch {} // another event
    }
  }
  return undefined
}

// ------------------------------------------------------------------ approvals, exact amounts

/** Exactly `amount` of `token` for `spender`: 'nfpm' (v3, plain ERC-20 approve) or the v4 PositionManager /
 *  Universal Router (ERC-20 approve to Permit2, then a Permit2 allowance that expires in an hour). A
 *  non-zero allowance that is too small is set to zero first (some tokens refuse a change otherwise). */
export async function exactApprovals(token: string, owner: Address, spender: 'nfpm' | 'positionManager' | 'universalRouter', amount: bigint): Promise<Tx[]> {
  if (amount <= 0n || isNative(token)) return []
  const t = token as Address
  const out: Tx[] = []
  const erc20 = async (to: Address, label: string) => {
    const have = (await pub.readContract({ address: t, abi: erc20Abi, functionName: 'allowance', args: [owner, to] })) as bigint
    if (have >= amount) return
    if (have > 0n) out.push({ to: t, value: 0n, label: `reset the ${label} allowance`, data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [to, 0n] }) })
    out.push({ to: t, value: 0n, label: `approve exactly ${amount} for ${label}`, data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [to, amount] }) })
  }
  if (spender === 'nfpm') {
    if (!V3.nfpm) throw new Error(`no Uniswap v3 position manager known on ${NET.name}`)
    await erc20(V3.nfpm, 'the v3 position manager')
    return out
  }
  await erc20(ADDR.permit2 as Address, 'Permit2')
  const to = (spender === 'positionManager' ? ADDR.positionManager : ADDR.universalRouter) as Address
  const p2 = (await pub.readContract({ address: ADDR.permit2 as Address, abi: permit2Abi, functionName: 'allowance', args: [owner, t, to] })) as readonly [bigint, number, number]
  if (p2[0] < amount || p2[1] < Date.now() / 1000 + 600) {
    out.push({ to: ADDR.permit2 as Address, value: 0n, label: `let the ${spender === 'positionManager' ? 'v4 position manager' : 'Universal Router'} take exactly ${amount} for an hour`, data: encodeFunctionData({ abi: permit2Abi, functionName: 'approve', args: [t, to, amount, Math.floor(Date.now() / 1000) + 3600] }) })
  }
  return out
}

// ------------------------------------------------------------------ liquidity transactions

export interface MintPlan { tickLower: number; tickUpper: number; liquidity: bigint; amount0: bigint; amount1: bigint; max0: bigint; max1: bigint }

/** The liquidity two amounts buy in [tl, tu] at sqrtP (shaved 0.5%), what it needs, and caps 2% over that. */
export function planMint(sqrtP: bigint, tl: number, tu: number, a0: bigint, a1: bigint): MintPlan {
  const L = (liquidityForAmounts(sqrtP, tl, tu, a0, a1) * 995n) / 1000n
  const [n0, n1] = amountsFor(sqrtP, tl, tu, L)
  const cap = (n: bigint, have: bigint) => {
    const c = n + n / 50n + 1n
    return c < have ? c : have
  }
  return { tickLower: tl, tickUpper: tu, liquidity: L, amount0: n0, amount1: n1, max0: cap(n0, a0), max1: cap(n1, a1) }
}

function v3MintData(p: Pool, m: MintPlan, owner: Address): Hex {
  return encodeFunctionData({ abi: nfpmAbi, functionName: 'mint', args: [{
    token0: p.spec.token0 as Address, token1: p.spec.token1 as Address, fee: p.spec.fee, tickLower: m.tickLower, tickUpper: m.tickUpper,
    amount0Desired: m.amount0, amount1Desired: m.amount1, amount0Min: (m.amount0 * 98n) / 100n, amount1Min: (m.amount1 * 98n) / 100n,
    recipient: owner, deadline: deadline(),
  }] })
}

/** Mint a range into an existing pool, with the approvals it needs for exactly the capped amounts. */
export async function mintTxs(p: Pool, m: MintPlan, owner: Address, label = 'put the coins in the range'): Promise<Tx[]> {
  if (p.spec.venue === 'v4') {
    const approvals = [...(await exactApprovals(p.spec.token0, owner, 'positionManager', m.max0)), ...(await exactApprovals(p.spec.token1, owner, 'positionManager', m.max1))]
    return [...approvals, { ...mintTx(p.key!, [{ tickLower: m.tickLower, tickUpper: m.tickUpper, liquidity: m.liquidity, amount0Max: m.max0, amount1Max: m.max1 }], owner), label }]
  }
  if (!V3.nfpm) throw new Error(`no Uniswap v3 position manager known on ${NET.name}`)
  const approvals = [...(await exactApprovals(p.spec.token0, owner, 'nfpm', m.amount0)), ...(await exactApprovals(p.spec.token1, owner, 'nfpm', m.amount1))]
  return [...approvals, { to: V3.nfpm, value: 0n, data: v3MintData(p, m, owner), label }]
}

/** Create the pool at sqrtPriceX96 and mint the first range in the same transaction. v4:
 *  PositionManager.multicall([initializePool, modifyLiquidities]); v3: NFPM.multicall([createAndInitializePoolIfNecessary,
 *  mint]). If someone initialised the key first at another price, initializePool returns quietly. For a
 *  two-sided range, or a price inside or past a one-sided range, the mint's amount caps then make the whole
 *  call revert; a price on the far side of a one-sided range needs the same coin, so the manager reads
 *  slot0 right before sending and refuses, and reads it again after and takes the range out if it differs. */
export async function createAndMintTxs(p: Pool, sqrtPriceX96: bigint, m: MintPlan, owner: Address): Promise<Tx[]> {
  if (p.spec.venue === 'v4') {
    const approvals = [...(await exactApprovals(p.spec.token0, owner, 'positionManager', m.max0)), ...(await exactApprovals(p.spec.token1, owner, 'positionManager', m.max1))]
    const mint = mintTx(p.key!, [{ tickLower: m.tickLower, tickUpper: m.tickUpper, liquidity: m.liquidity, amount0Max: m.max0, amount1Max: m.max1 }], owner)
    const init = encodeFunctionData({ abi: pmExtra, functionName: 'initializePool', args: [{ ...p.key! }, sqrtPriceX96] })
    return [...approvals, { to: ADDR.positionManager as Address, value: mint.value, label: 'create the pool and put the first range in it', data: encodeFunctionData({ abi: pmExtra, functionName: 'multicall', args: [[init, mint.data]] }) }]
  }
  if (!V3.nfpm) throw new Error(`no Uniswap v3 position manager known on ${NET.name}`)
  const approvals = [...(await exactApprovals(p.spec.token0, owner, 'nfpm', m.amount0)), ...(await exactApprovals(p.spec.token1, owner, 'nfpm', m.amount1))]
  const create = encodeFunctionData({ abi: nfpmAbi, functionName: 'createAndInitializePoolIfNecessary', args: [p.spec.token0 as Address, p.spec.token1 as Address, p.spec.fee, sqrtPriceX96] })
  return [...approvals, { to: V3.nfpm, value: 0n, label: 'create the pool and put the first range in it', data: encodeFunctionData({ abi: nfpmAbi, functionName: 'multicall', args: [[create, v3MintData(p, m, owner)]] }) }]
}

/** Take the fees owed out, to `to`. */
export function collectTxOf(p: Pool, tokenId: bigint, to: Address): Tx {
  if (p.spec.venue === 'v4') return { ...collectTx(p.key!, [tokenId], to), label: 'collect the range\'s fees' }
  return { to: V3.nfpm!, value: 0n, label: 'collect the range\'s fees', data: encodeFunctionData({ abi: nfpmAbi, functionName: 'collect', args: [{ tokenId, recipient: to, amount0Max: maxUint128, amount1Max: maxUint128 }] }) }
}

/** Take the whole range out (fees included) and burn its NFT, with minimum amounts. */
export function closeTxOf(p: Pool, tokenId: bigint, liquidity: bigint, min0: bigint, min1: bigint, to: Address): Tx {
  if (p.spec.venue === 'v4') return { ...burnTx(p.key!, [{ tokenId, amount0Min: min0, amount1Min: min1 }], to), label: 'take the range out' }
  const dec = encodeFunctionData({ abi: nfpmAbi, functionName: 'decreaseLiquidity', args: [{ tokenId, liquidity, amount0Min: min0, amount1Min: min1, deadline: deadline() }] })
  const col = encodeFunctionData({ abi: nfpmAbi, functionName: 'collect', args: [{ tokenId, recipient: to, amount0Max: maxUint128, amount1Max: maxUint128 }] })
  const burn = encodeFunctionData({ abi: nfpmAbi, functionName: 'burn', args: [tokenId] })
  return { to: V3.nfpm!, value: 0n, label: 'take the range out', data: encodeFunctionData({ abi: nfpmAbi, functionName: 'multicall', args: [[dec, col, burn]] }) }
}

/** Minimums for taking out L: the amounts at the price moved `pct` either way, less 0.1%. */
export function closeMins(sqrtP: bigint, tl: number, tu: number, L: bigint, pct = 5): [bigint, bigint] {
  const scale = (f: number) => (sqrtP * BigInt(Math.round(Math.sqrt(f) * 1e12))) / 1_000_000_000_000n
  const shave = (v: bigint) => (v * 999n) / 1000n
  return [shave(amountsFor(scale(1 + pct / 100), tl, tu, L)[0]), shave(amountsFor(scale(1 - pct / 100), tl, tu, L)[1])]
}

// ------------------------------------------------------------------ prices

/** Raw price (currency1 per currency0) of a sqrt price. */
export const rawPrice = (sqrtP: bigint) => (Number(sqrtP) / 2 ** 96) ** 2

/** Mid price of `to` per `from` (whole units) in a pool, for a reference hop. The pool must trade exactly
 *  those two coins: a v3 pool is asked for its token0 and token1; a v4 id is checked against the key
 *  the hop gives (its fee, tick spacing and hook, with `from` and `to` as the currencies). */
export async function hopPrice(hop: { venue: 'v3' | 'v4'; pool: string; from: string; to: string; key?: { fee: number; tickSpacing: number; hooks: string } }): Promise<number> {
  const a = hop.from.toLowerCase()
  const b = hop.to.toLowerCase()
  let t0: string
  let t1: string
  let sqrtP: bigint
  if (hop.venue === 'v4') {
    if (!hop.key) throw new Error(`the v4 reference pool ${hop.pool} needs its key (fee, tickSpacing, hooks) so its coins can be checked`)
    ;[t0, t1] = a < b ? [a, b] : [b, a]
    const id = poolId({ currency0: t0 as Address, currency1: t1 as Address, fee: hop.key.fee, tickSpacing: hop.key.tickSpacing, hooks: hop.key.hooks as Address })
    if (id.toLowerCase() !== hop.pool.toLowerCase()) throw new Error(`the reference pool ${hop.pool} is not the ${hop.from}/${hop.to} pool its key names (${id})`)
    sqrtP = (await slot0(hop.pool as Hex)).sqrtP
  } else {
    // v3 pools hold WETH, never the native coin: a hop may name either
    const c = { address: hop.pool as Address, abi: v3PoolAbi } as const
    const [s, x0, x1] = await Promise.all([pub.readContract({ ...c, functionName: 'slot0' }), pub.readContract({ ...c, functionName: 'token0' }), pub.readContract({ ...c, functionName: 'token1' })])
    const on = (x: string) => (isNative(x) ? ADDR.weth.toLowerCase() : x)
    const [p0, p1] = [String(x0).toLowerCase(), String(x1).toLowerCase()]
    if (on(a) === p0 && on(b) === p1) [t0, t1] = [a, b]
    else if (on(a) === p1 && on(b) === p0) [t0, t1] = [b, a]
    else throw new Error(`the reference pool ${hop.pool} trades ${p0}/${p1}, not ${hop.from}/${hop.to}`)
    sqrtP = s[0]
  }
  const [d0, d1] = await Promise.all([decimalsOf(t0), decimalsOf(t1)])
  if (sqrtP === 0n) throw new Error(`reference pool ${hop.pool} has no price`)
  const p = rawPrice(sqrtP) * 10 ** (d0 - d1) // t1 per t0, whole units
  return a === t0 ? p : 1 / p
}

const decimals = new Map<string, number>()
export async function decimalsOf(token: string): Promise<number> {
  const k = token.toLowerCase()
  if (isNative(k)) return 18
  const d = decimals.get(k) ?? Number(await pub.readContract({ address: k as Address, abi: erc20Abi, functionName: 'decimals' }))
  decimals.set(k, d)
  return d
}

const MIN_SQRT_PRICE = 4295128739n
const MAX_SQRT_PRICE = 1461446703485210103287273052203988822378723970342n

/** sqrtPriceX96 for `price` (whole token1 per whole token0). sqrt(raw) * 2^96 in one step: a double keeps
 *  53 bits of it whatever its size (rounding sqrt(raw) * 2^48 first would lose most of them for a coin
 *  worth a tiny fraction of a cent against a 6-decimal stablecoin). */
export function sqrtPriceX96Of(price: number, d0: number, d1: number): bigint {
  const raw = price * 10 ** (d1 - d0)
  const x = Math.sqrt(raw) * 2 ** 96
  if (!Number.isFinite(x) || !(x > 0)) throw new Error(`no sqrt price for a price of ${price}`)
  const s = BigInt(Math.round(x))
  if (s < MIN_SQRT_PRICE || s >= MAX_SQRT_PRICE) throw new Error(`a price of ${price} is outside what a Uniswap pool can hold`)
  return s
}

export const NATIVE: Address = ETH
