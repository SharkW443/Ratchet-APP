// Adding and removing Uniswap v4 liquidity from a visitor's own wallet. Calldata is built here,
// the whole sequence (approvals and the deposit) is simulated on the server on current chain
// state, and only then does the wallet ask the visitor to sign, one transaction at a time.
// Positions opened here are remembered in this browser so they can be closed here later.
import { decodeFunctionResult, encodeAbiParameters, encodeFunctionData, maxUint160, parseAbi, toHex, type Address, type Hex } from 'viem'
import { getChain, type ChainId } from './chains'
import type { PoolRow } from './pools'
import { walletCall } from './wallet'
import { API } from './api'

export const NATIVE: Address = '0x0000000000000000000000000000000000000000'

const erc20 = parseAbi([
  'function balanceOf(address) view returns (uint256)',
  'function allowance(address owner, address spender) view returns (uint256)',
  'function approve(address spender, uint256 amount) returns (bool)',
])
const permit2 = parseAbi([
  'function approve(address token, address spender, uint160 amount, uint48 expiration)',
  'function allowance(address user, address token, address spender) view returns (uint160 amount, uint48 expiration, uint48 nonce)',
])
const stateView = parseAbi(['function getSlot0(bytes32 poolId) view returns (uint160 sqrtPriceX96, int24 tick, uint24 protocolFee, uint24 lpFee)'])
const pm = parseAbi([
  'function modifyLiquidities(bytes unlockData, uint256 deadline) payable',
  'function getPositionLiquidity(uint256 tokenId) view returns (uint128)',
  'function ownerOf(uint256 tokenId) view returns (address)',
  'struct PoolKey { address currency0; address currency1; uint24 fee; int24 tickSpacing; address hooks; }',
  'function getPoolAndPositionInfo(uint256 tokenId) view returns (PoolKey poolKey, uint256 info)',
])

const POOL_KEY = { type: 'tuple', components: [
  { name: 'currency0', type: 'address' },
  { name: 'currency1', type: 'address' },
  { name: 'fee', type: 'uint24' },
  { name: 'tickSpacing', type: 'int24' },
  { name: 'hooks', type: 'address' },
] } as const

// v4-periphery Actions
const A = { DECREASE_LIQUIDITY: 0x01, MINT_POSITION: 0x02, BURN_POSITION: 0x03, SETTLE_PAIR: 0x0d, TAKE_PAIR: 0x11, SWEEP: 0x14 }
const DYNAMIC_FEE = 0x800000

export interface Key {
  currency0: Address
  currency1: Address
  fee: number
  tickSpacing: number
  hooks: Address
}
export interface Tx {
  to: Address
  data: Hex
  value: bigint
  label: string
}

export const keyOf = (p: PoolRow): Key => ({
  currency0: p.token0.address as Address,
  currency1: p.token1.address as Address,
  fee: p.dynamic ? DYNAMIC_FEE : p.fee,
  tickSpacing: p.tickSpacing,
  hooks: (p.hooks ?? NATIVE) as Address,
})

const deadline = () => BigInt(Math.floor(Date.now() / 1000) + 1200)

async function read<T>(to: string, data: Hex, decode: (r: Hex) => T): Promise<T> {
  const r = (await walletCall('eth_call', [{ to, data }, 'latest'])) as Hex
  return decode(r)
}

export async function balance(token: string, owner: Address): Promise<bigint> {
  if (token === NATIVE) return BigInt((await walletCall('eth_getBalance', [owner, 'latest'])) as string)
  return read(token, encodeFunctionData({ abi: erc20, functionName: 'balanceOf', args: [owner] }), (r) => decodeFunctionResult({ abi: erc20, functionName: 'balanceOf', data: r }))
}

export async function slot0(chain: ChainId, poolId: Hex) {
  const r = await read(getChain(chain).v4.stateView, encodeFunctionData({ abi: stateView, functionName: 'getSlot0', args: [poolId] }), (x) => decodeFunctionResult({ abi: stateView, functionName: 'getSlot0', data: x }))
  return { sqrtPriceX96: r[0], tick: r[1] }
}

// ---------- amounts ----------

const Q96 = 2 ** 96
export const sqrtAtTick = (t: number) => Math.exp((t * Math.log(1.0001)) / 2)

/** Raw token amounts per unit of liquidity at sqrt price s (raw) in [sa, sb]. */
export function perUnit(s: number, sa: number, sb: number): [number, number] {
  const c = Math.min(Math.max(s, sa), sb)
  return [1 / c - 1 / sb, c - sa]
}

export interface Plan {
  liquidity: bigint
  amount0: bigint
  amount1: bigint
  /** The most the deposit may take, 1% above the amounts (the price can move before it lands). */
  amount0Max: bigint
  amount1Max: bigint
}

/** Liquidity and token amounts for `usd` dollars in [tickLower, tickUpper] at sqrt price X96. */
export function planDeposit(p: PoolRow, sqrtPriceX96: bigint, tickLower: number, tickUpper: number, usd: number): Plan | null {
  const s = Number(sqrtPriceX96) / Q96
  const [u0, u1] = perUnit(s, sqrtAtTick(tickLower), sqrtAtTick(tickUpper))
  const usd0 = p.token0.usd
  const usd1 = p.token1.usd
  if (usd0 === null || usd1 === null) return null
  const perL = (u0 / 10 ** p.token0.decimals) * usd0 + (u1 / 10 ** p.token1.decimals) * usd1
  if (!(perL > 0)) return null
  const L = Math.floor((usd / perL) * 0.999)
  const a0 = BigInt(Math.ceil(L * u0))
  const a1 = BigInt(Math.ceil(L * u1))
  return { liquidity: BigInt(L), amount0: a0, amount1: a1, amount0Max: (a0 * 101n) / 100n + 1n, amount1Max: (a1 * 101n) / 100n + 1n }
}

// ---------- transactions ----------

function modify(actions: number[], params: Hex[]) {
  const unlock = encodeAbiParameters([{ type: 'bytes' }, { type: 'bytes[]' }], [toHex(new Uint8Array(actions)), params])
  return encodeFunctionData({ abi: pm, functionName: 'modifyLiquidities', args: [unlock, deadline()] })
}

export function mintTx(chain: ChainId, key: Key, tickLower: number, tickUpper: number, plan: Plan, owner: Address): Tx {
  const actions = [A.MINT_POSITION, A.SETTLE_PAIR]
  const params: Hex[] = [
    encodeAbiParameters(
      [POOL_KEY, { type: 'int24' }, { type: 'int24' }, { type: 'uint256' }, { type: 'uint128' }, { type: 'uint128' }, { type: 'address' }, { type: 'bytes' }],
      [{ ...key }, tickLower, tickUpper, plan.liquidity, plan.amount0Max, plan.amount1Max, owner, '0x'],
    ),
    encodeAbiParameters([{ type: 'address' }, { type: 'address' }], [key.currency0, key.currency1]),
  ]
  const native = key.currency0 === NATIVE
  if (native) {
    // send a little more than needed and take the rest back in the same transaction
    actions.push(A.SWEEP)
    params.push(encodeAbiParameters([{ type: 'address' }, { type: 'address' }], [NATIVE, owner]))
  }
  return { to: getChain(chain).v4.positionManager as Address, data: modify(actions, params), value: native ? plan.amount0Max : 0n, label: 'Deposit' }
}

/** Withdraws everything, collects the fees and burns the position NFT, paying both tokens to `to`. */
export function closeTx(chain: ChainId, key: Key, tokenId: bigint, min0: bigint, min1: bigint, to: Address): Tx {
  const params: Hex[] = [
    encodeAbiParameters([{ type: 'uint256' }, { type: 'uint128' }, { type: 'uint128' }, { type: 'bytes' }], [tokenId, min0, min1, '0x']),
    encodeAbiParameters([{ type: 'address' }, { type: 'address' }, { type: 'address' }], [key.currency0, key.currency1, to]),
  ]
  return { to: getChain(chain).v4.positionManager as Address, data: modify([A.BURN_POSITION, A.TAKE_PAIR], params), value: 0n, label: 'Withdraw and close' }
}

/** Approvals a deposit (or, with the Universal Router as `spender`, a trade) needs: the token to
 *  Permit2, and Permit2 to the contract that takes it. */
export async function approvals(chain: ChainId, token: Address, symbol: string, owner: Address, amount: bigint, spender?: Address): Promise<Tx[]> {
  if (token === NATIVE || amount === 0n) return []
  const v4 = getChain(chain).v4
  const c = { permit2: v4.permit2, positionManager: spender ?? v4.positionManager }
  const who = spender ? 'Uniswap' : 'the position manager'
  const out: Tx[] = []
  const erc = await read(token, encodeFunctionData({ abi: erc20, functionName: 'allowance', args: [owner, c.permit2 as Address] }), (r) => decodeFunctionResult({ abi: erc20, functionName: 'allowance', data: r }))
  // exact amounts, never unlimited: nothing stays approved beyond this deposit
  if (erc < amount) out.push({ to: token, value: 0n, label: `Allow ${symbol} for Uniswap`, data: encodeFunctionData({ abi: erc20, functionName: 'approve', args: [c.permit2 as Address, amount] }) })
  const p2 = await read(c.permit2, encodeFunctionData({ abi: permit2, functionName: 'allowance', args: [owner, token, c.positionManager as Address] }), (r) => decodeFunctionResult({ abi: permit2, functionName: 'allowance', data: r }))
  const now = Math.floor(Date.now() / 1000)
  if (p2[0] < amount || p2[1] < now + 3600) {
    // this amount, for 30 days
    out.push({ to: c.permit2 as Address, value: 0n, label: `Let ${who} take ${symbol}`, data: encodeFunctionData({ abi: permit2, functionName: 'approve', args: [token, c.positionManager as Address, amount > maxUint160 ? maxUint160 : amount, now + 30 * 86_400] }) })
  }
  return out
}

/** A plain ERC20 approval of exactly `amount`, when `spender` may not already take that much. */
export async function directApproval(token: Address, symbol: string, owner: Address, spender: Address, amount: bigint, who: string): Promise<Tx[]> {
  if (token === NATIVE || amount === 0n) return []
  const now = await read(token, encodeFunctionData({ abi: erc20, functionName: 'allowance', args: [owner, spender] }), (r) => decodeFunctionResult({ abi: erc20, functionName: 'allowance', data: r }))
  if (now >= amount) return []
  return [{ to: token, value: 0n, label: `Allow ${who} to take ${symbol}`, data: encodeFunctionData({ abi: erc20, functionName: 'approve', args: [spender, amount] }) }]
}

// ---------- simulation and sending ----------

export interface SimResult {
  ok: boolean
  calls: { label: string; ok: boolean; error?: string; gasUsed?: number }[]
  error?: string
}

/** Runs the transactions in order on current chain state, as `from`, on the server. Nothing is sent. */
export async function simulateOnServer(chain: ChainId, from: Address, txs: Tx[]): Promise<SimResult> {
  const res = await fetch(`${API}/api/pools/simulate`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ chain, from, txs: txs.map((t) => ({ to: t.to, data: t.data, value: toHex(t.value), label: t.label })) }),
  })
  const body = await res.json().catch(() => ({}))
  if (!res.ok) return { ok: false, calls: [], error: body?.error ?? `The server answered ${res.status}` }
  return body as SimResult
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** Sends one transaction from the wallet and waits for it to land. Returns its receipt. */
export async function send(from: Address, tx: Tx): Promise<{ hash: Hex; logs: { address: string; topics: Hex[]; data: Hex }[] }> {
  const hash = (await walletCall('eth_sendTransaction', [{ from, to: tx.to, data: tx.data, value: toHex(tx.value) }])) as Hex
  for (let i = 0; i < 180; i++) {
    const r = (await walletCall('eth_getTransactionReceipt', [hash]).catch(() => null)) as { status: Hex; logs: { address: string; topics: Hex[]; data: Hex }[] } | null
    if (r) {
      if (r.status !== '0x1') throw new Error(`${tx.label} failed on chain (${hash.slice(0, 10)}…)`)
      return { hash, logs: r.logs }
    }
    await sleep(1000)
  }
  throw new Error(`${tx.label} did not land in 3 minutes; check your wallet (${hash.slice(0, 10)}…)`)
}

/** The position NFT minted in a deposit's receipt. */
export function mintedId(chain: ChainId, logs: { address: string; topics: Hex[] }[], owner: Address): bigint | null {
  const TRANSFER = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef'
  const pmAddr = getChain(chain).v4.positionManager.toLowerCase()
  const zero = '0x' + '0'.repeat(64)
  for (const l of logs) {
    if (l.address.toLowerCase() !== pmAddr || l.topics[0] !== TRANSFER || l.topics[1] !== zero) continue
    if (BigInt(l.topics[2]) !== BigInt(owner)) continue
    return BigInt(l.topics[3])
  }
  return null
}

// ---------- positions remembered in this browser ----------

export interface SavedPosition {
  chain: ChainId
  tokenId: string
  poolId: string
  pair: string
  owner: string
  openedAt: number
}
const SAVED = 'ratchet:positions:v1'

export function savedPositions(): SavedPosition[] {
  try {
    return JSON.parse(localStorage.getItem(SAVED) ?? localStorage.getItem('bellows:positions:v1') ?? '[]') as SavedPosition[]
  } catch {
    return []
  }
}
export function savePosition(p: SavedPosition) {
  const list = savedPositions().filter((x) => !(x.chain === p.chain && x.tokenId === p.tokenId))
  localStorage.setItem(SAVED, JSON.stringify([p, ...list].slice(0, 100)))
}
export function forgetPosition(chain: ChainId, tokenId: string) {
  localStorage.setItem(SAVED, JSON.stringify(savedPositions().filter((x) => !(x.chain === chain && x.tokenId === tokenId))))
}

export interface LivePosition {
  tokenId: bigint
  owner: string
  liquidity: bigint
  key: Key
  tickLower: number
  tickUpper: number
}

/** A position NFT read from the PositionManager. */
export async function readPosition(chain: ChainId, tokenId: bigint): Promise<LivePosition> {
  const c = getChain(chain).v4
  const [info, liq, owner] = await Promise.all([
    read(c.positionManager, encodeFunctionData({ abi: pm, functionName: 'getPoolAndPositionInfo', args: [tokenId] }), (r) => decodeFunctionResult({ abi: pm, functionName: 'getPoolAndPositionInfo', data: r })),
    read(c.positionManager, encodeFunctionData({ abi: pm, functionName: 'getPositionLiquidity', args: [tokenId] }), (r) => decodeFunctionResult({ abi: pm, functionName: 'getPositionLiquidity', data: r })),
    read(c.positionManager, encodeFunctionData({ abi: pm, functionName: 'ownerOf', args: [tokenId] }), (r) => decodeFunctionResult({ abi: pm, functionName: 'ownerOf', data: r })),
  ])
  const [key, packed] = info
  const int24 = (x: bigint) => {
    const v = Number(x & 0xffffffn)
    return v >= 0x800000 ? v - 0x1000000 : v
  }
  return { tokenId, owner, liquidity: liq, key: { ...key, fee: Number(key.fee), tickSpacing: Number(key.tickSpacing) } as Key, tickLower: int24(packed >> 8n), tickUpper: int24(packed >> 32n) }
}
