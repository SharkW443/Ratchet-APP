// Uniswap v4 calldata: Universal Router swaps and PositionManager liquidity actions,
// plus eth_simulateV1, which runs a whole sequence of transactions on current mainnet
// state before anything is signed.
import { encodeAbiParameters, encodeFunctionData, keccak256, maxUint160, maxUint256, toHex, type Address, type Hex } from 'viem'
import { ADDR, ETH, erc20Abi, permit2Abi, positionManagerAbi, pub, quoterAbi, routerAbi, stateViewAbi } from './chain.ts'
import { CONFIG } from './config.ts'

export interface PoolKey {
  currency0: Address
  currency1: Address
  fee: number
  tickSpacing: number
  hooks: Address
}

const POOL_KEY = { type: 'tuple', components: [
  { name: 'currency0', type: 'address' },
  { name: 'currency1', type: 'address' },
  { name: 'fee', type: 'uint24' },
  { name: 'tickSpacing', type: 'int24' },
  { name: 'hooks', type: 'address' },
] } as const

export const poolId = (k: PoolKey): Hex =>
  keccak256(encodeAbiParameters([POOL_KEY], [{ ...k }]))

// v4-periphery Actions
const A = {
  DECREASE_LIQUIDITY: 0x01, MINT_POSITION: 0x02, BURN_POSITION: 0x03,
  SWAP_EXACT_IN_SINGLE: 0x06, SETTLE: 0x0b, SETTLE_ALL: 0x0c, SETTLE_PAIR: 0x0d,
  TAKE: 0x0e, TAKE_ALL: 0x0f, TAKE_PAIR: 0x11, CLOSE_CURRENCY: 0x12, SWEEP: 0x14,
}
// Universal Router commands
const C = { WRAP_ETH: 0x0b, V4_SWAP: 0x10 }
const ADDRESS_THIS: Address = '0x0000000000000000000000000000000000000002'

const actionBytes = (xs: number[]) => toHex(new Uint8Array(xs))
const deadline = () => BigInt(Math.floor(Date.now() / 1000) + 600)

export interface Tx { to: Address; data: Hex; value: bigint; label: string }

// ---------- swaps (Universal Router 2.1.1: the single-swap struct carries minHopPriceX36) ----------

function swapExactInSingle(key: PoolKey, zeroForOne: boolean, amountIn: bigint, minOut: bigint): Hex {
  return encodeAbiParameters(
    [{ type: 'tuple', components: [
      { name: 'poolKey', ...POOL_KEY },
      { name: 'zeroForOne', type: 'bool' },
      { name: 'amountIn', type: 'uint128' },
      { name: 'amountOutMinimum', type: 'uint128' },
      { name: 'minHopPriceX36', type: 'uint256' },
      { name: 'hookData', type: 'bytes' },
    ] }],
    [{ poolKey: { ...key }, zeroForOne, amountIn, amountOutMinimum: minOut, minHopPriceX36: 0n, hookData: '0x' }],
  )
}
const encCurAmt = (c: Address, n: bigint) => encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], [c, n])
const encCurAddrAmt = (c: Address, to: Address, n: bigint) => encodeAbiParameters([{ type: 'address' }, { type: 'address' }, { type: 'uint256' }], [c, to, n])

function v4SwapInput(actions: number[], params: Hex[]) {
  return encodeAbiParameters([{ type: 'bytes' }, { type: 'bytes[]' }], [actionBytes(actions), params])
}

/** Swap an exact amount of one pool currency for the other, delivered to `recipient` (default: the sender). */
export function swapTx(key: PoolKey, zeroForOne: boolean, amountIn: bigint, minOut: bigint, opts: { recipient?: Address; wrapFirst?: boolean } = {}): Tx {
  const cin = zeroForOne ? key.currency0 : key.currency1
  const cout = zeroForOne ? key.currency1 : key.currency0
  const take = opts.recipient
    ? { a: A.TAKE, p: encCurAddrAmt(cout, opts.recipient, 0n) }
    : { a: A.TAKE_ALL, p: encCurAmt(cout, minOut) }
  const commands: number[] = []
  const inputs: Hex[] = []
  if (opts.wrapFirst) {
    // WETH-quoted pool paid with native ETH: wrap inside the router, then settle from the router's balance.
    commands.push(C.WRAP_ETH)
    inputs.push(encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], [ADDRESS_THIS, amountIn]))
    const settle = encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }, { type: 'bool' }], [cin, 0n, false])
    commands.push(C.V4_SWAP)
    inputs.push(v4SwapInput([A.SWAP_EXACT_IN_SINGLE, A.SETTLE, take.a], [swapExactInSingle(key, zeroForOne, amountIn, minOut), settle, take.p]))
  } else {
    commands.push(C.V4_SWAP)
    inputs.push(v4SwapInput([A.SWAP_EXACT_IN_SINGLE, A.SETTLE_ALL, take.a], [swapExactInSingle(key, zeroForOne, amountIn, minOut), encCurAmt(cin, amountIn), take.p]))
  }
  const native = cin === ETH || opts.wrapFirst
  return {
    to: ADDR.universalRouter,
    data: encodeFunctionData({ abi: routerAbi, functionName: 'execute', args: [actionBytes(commands), inputs, deadline()] }),
    value: native ? amountIn : 0n,
    label: 'swap',
  }
}

// ---------- liquidity (PositionManager.modifyLiquidities) ----------

export interface MintSpec { tickLower: number; tickUpper: number; liquidity: bigint; amount0Max: bigint; amount1Max: bigint }

export function mintTx(key: PoolKey, mints: MintSpec[], owner: Address): Tx {
  const actions: number[] = []
  const params: Hex[] = []
  let eth = 0n
  for (const m of mints) {
    actions.push(A.MINT_POSITION)
    params.push(encodeAbiParameters(
      [POOL_KEY, { type: 'int24' }, { type: 'int24' }, { type: 'uint256' }, { type: 'uint128' }, { type: 'uint128' }, { type: 'address' }, { type: 'bytes' }],
      [{ ...key }, m.tickLower, m.tickUpper, m.liquidity, m.amount0Max, m.amount1Max, owner, '0x'],
    ))
    eth += m.amount0Max
  }
  actions.push(A.SETTLE_PAIR)
  params.push(encodeAbiParameters([{ type: 'address' }, { type: 'address' }], [key.currency0, key.currency1]))
  if (key.currency0 === ETH && eth > 0n) {
    actions.push(A.SWEEP)
    params.push(encodeAbiParameters([{ type: 'address' }, { type: 'address' }], [ETH, owner]))
  }
  return { to: ADDR.positionManager, data: modify(actions, params), value: key.currency0 === ETH ? eth : 0n, label: 'mint' }
}

/** Remove all liquidity, collect fees and burn the NFTs; proceeds go to `to`. */
export function burnTx(key: PoolKey, ids: { tokenId: bigint; amount0Min: bigint; amount1Min: bigint }[], to: Address): Tx {
  const actions: number[] = []
  const params: Hex[] = []
  for (const x of ids) {
    actions.push(A.BURN_POSITION)
    params.push(encodeAbiParameters([{ type: 'uint256' }, { type: 'uint128' }, { type: 'uint128' }, { type: 'bytes' }], [x.tokenId, x.amount0Min, x.amount1Min, '0x']))
  }
  actions.push(A.TAKE_PAIR)
  params.push(encodeAbiParameters([{ type: 'address' }, { type: 'address' }, { type: 'address' }], [key.currency0, key.currency1, to]))
  return { to: ADDR.positionManager, data: modify(actions, params), value: 0n, label: 'burn' }
}

/** Collect fees: decrease liquidity by zero on each position, then take both currencies. */
export function collectTx(key: PoolKey, tokenIds: bigint[], to: Address): Tx {
  const actions: number[] = []
  const params: Hex[] = []
  for (const id of tokenIds) {
    actions.push(A.DECREASE_LIQUIDITY)
    params.push(encodeAbiParameters([{ type: 'uint256' }, { type: 'uint256' }, { type: 'uint128' }, { type: 'uint128' }, { type: 'bytes' }], [id, 0n, 0n, 0n, '0x']))
  }
  actions.push(A.TAKE_PAIR)
  params.push(encodeAbiParameters([{ type: 'address' }, { type: 'address' }, { type: 'address' }], [key.currency0, key.currency1, to]))
  return { to: ADDR.positionManager, data: modify(actions, params), value: 0n, label: 'collect' }
}

function modify(actions: number[], params: Hex[]) {
  const unlock = encodeAbiParameters([{ type: 'bytes' }, { type: 'bytes[]' }], [actionBytes(actions), params])
  return encodeFunctionData({ abi: positionManagerAbi, functionName: 'modifyLiquidities', args: [unlock, deadline()] })
}

// ---------- approvals ----------

const MAX_EXPIRY = 2 ** 48 - 1

export async function approvalTxs(token: Address, owner: Address): Promise<Tx[]> {
  const out: Tx[] = []
  const [erc, pm, ur] = await Promise.all([
    pub.readContract({ address: token, abi: erc20Abi, functionName: 'allowance', args: [owner, ADDR.permit2] }),
    pub.readContract({ address: ADDR.permit2, abi: permit2Abi, functionName: 'allowance', args: [owner, token, ADDR.positionManager] }),
    pub.readContract({ address: ADDR.permit2, abi: permit2Abi, functionName: 'allowance', args: [owner, token, ADDR.universalRouter] }),
  ])
  const now = Math.floor(Date.now() / 1000)
  if (erc < maxUint256 / 2n) out.push({ to: token, value: 0n, label: 'approve', data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [ADDR.permit2, maxUint256] }) })
  for (const [spender, a] of [[ADDR.positionManager, pm], [ADDR.universalRouter, ur]] as const) {
    if (a[0] < maxUint160 / 2n || a[1] < now + 86_400 * 30) {
      out.push({ to: ADDR.permit2, value: 0n, label: 'permit2', data: encodeFunctionData({ abi: permit2Abi, functionName: 'approve', args: [token, spender, maxUint160, MAX_EXPIRY] }) })
    }
  }
  return out
}

// ---------- reads ----------

export async function quoteExactIn(key: PoolKey, zeroForOne: boolean, amountIn: bigint, blockNumber?: bigint): Promise<bigint> {
  const { result } = await pub.simulateContract({
    blockNumber,
    address: ADDR.v4Quoter,
    abi: quoterAbi,
    functionName: 'quoteExactInputSingle',
    args: [{ poolKey: { ...key }, zeroForOne, exactAmount: amountIn, hookData: '0x' }],
  })
  return result[0]
}

/** The hookless v4 pool of the gas coin and the stablecoin that pays the most for `amountIn`: of the
 *  gas coin for the stablecoin (zeroForOne, the default), or of the stablecoin for the gas coin. */
export async function publicPool(amountIn: bigint, zeroForOne = true) {
  let best: { key: PoolKey; out: bigint } | undefined
  for (const [fee, tickSpacing] of [[100, 1], [500, 10], [3000, 60], [10_000, 200]]) {
    const key: PoolKey = { currency0: ETH, currency1: ADDR.stable, fee, tickSpacing, hooks: ETH }
    try {
      const out = await quoteExactIn(key, zeroForOne, amountIn)
      if (out > (best?.out ?? 0n)) best = { key, out }
    } catch {} // no pool at this fee, or too little in it
  }
  return best
}

export async function slot0(id: Hex, blockNumber?: bigint) {
  const [s, L] = await Promise.all([
    pub.readContract({ address: ADDR.stateView, abi: stateViewAbi, functionName: 'getSlot0', args: [id], blockNumber }),
    pub.readContract({ address: ADDR.stateView, abi: stateViewAbi, functionName: 'getLiquidity', args: [id], blockNumber }),
  ])
  return { sqrtP: s[0], tick: s[1], lpFee: s[3], liquidity: L }
}

// ---------- eth_simulateV1 ----------

export interface SimCall { status: boolean; returnData: Hex; logs: { address: Address; topics: Hex[]; data: Hex }[]; gasUsed: bigint; error?: string }

/** Run txs in order on current state, as `from`. State carries over between calls. */
/** `block` pins the simulation to one block (tests that must see the same state twice); default latest. */
export async function simulate(from: Address, txs: Tx[], overrides: Record<string, { balance?: bigint }> = {}, client: { request: typeof pub.request } = pub, block?: bigint): Promise<SimCall[]> {
  const stateOverrides: Record<string, { balance?: Hex }> = {}
  for (const [a, o] of Object.entries(overrides)) stateOverrides[a] = { balance: o.balance !== undefined ? toHex(o.balance) : undefined }
  const res = (await client.request({
    method: 'eth_simulateV1' as 'eth_call',
    params: [{
      blockStateCalls: [{ stateOverrides, calls: txs.map((t) => ({ from, to: t.to, data: t.data, value: toHex(t.value) })) }],
      validation: false,
    }, block !== undefined ? toHex(block) : 'latest'] as never,
  })) as unknown as { calls: { status: Hex; returnData: Hex; logs: SimCall['logs']; gasUsed: Hex; error?: { message: string; data?: Hex } }[] }[]
  return res[0].calls.map((c) => ({
    status: c.status === '0x1',
    returnData: c.returnData,
    logs: c.logs ?? [],
    gasUsed: BigInt(c.gasUsed),
    // the revert data (a custom error's selector) says more than "execution reverted"
    error: c.error ? [c.error.message, c.error.data].filter(Boolean).join(' ') : undefined,
  }))
}

export const balanceOfCall = (token: Address, who: Address): Tx => ({
  to: token, value: 0n, label: 'balanceOf',
  data: encodeFunctionData({ abi: erc20Abi, functionName: 'balanceOf', args: [who] }),
})

export const slippageMin = (x: bigint, pct = CONFIG.maxSlippagePct) => (x * BigInt(Math.round((100 - pct) * 100))) / 10_000n
