// Tests contracts/RatchetVault.sol on a local fork of Robinhood Chain: the real Uniswap v4
// PoolManager, a mock token in a fresh ETH pool with outside liquidity, Uniswap's own test routers
// for the traders, and the vault deployed beside them. Nothing is sent to the real chain.
// Starts anvil itself (ANVIL=path/to/anvil, default "anvil" on the PATH) unless VAULT_RPC points at
// a fork already running.
//   npm run vault-compile && npm run vault-test
import { spawn, type ChildProcess } from 'node:child_process'
import { readFileSync } from 'node:fs'
import {
  BaseError,
  ContractFunctionRevertedError,
  createPublicClient,
  createWalletClient,
  decodeEventLog,
  encodeAbiParameters,
  http,
  keccak256,
  parseAbi,
  parseEther,
  zeroAddress,
  type Abi,
  type Address,
  type Hex,
} from 'viem'

const FORK_URL = process.env.VAULT_FORK_URL || 'https://rpc.mainnet.chain.robinhood.com'
const POOL_MANAGER: Address = '0x8366a39cc670b4001a1121b8f6a443a643e40951'
const STATE_VIEW: Address = '0xf3334192d15450cdd385c8b70e03f9a6bd9e673b'

type Artifact = { abi: Abi; bytecode: Hex }
const art = (path: string) => JSON.parse(readFileSync(new URL(`../../contracts/out/${path}.json`, import.meta.url), 'utf8')) as Artifact
const VAULT = art('RatchetVault')
const TOKEN = art('test/MockERC20')
const LP_ROUTER = art('test/PoolModifyLiquidityTest')
const SWAP_ROUTER = art('test/PoolSwapTest')

const managerAbi = parseAbi([
  'function initialize((address currency0, address currency1, uint24 fee, int24 tickSpacing, address hooks) key, uint160 sqrtPriceX96) returns (int24)',
  'error WrappedError(address target, bytes4 selector, bytes reason, bytes details)',
  'error CurrencyNotSettled()',
])
const stateViewAbi = parseAbi(['function getSlot0(bytes32 poolId) view returns (uint160 sqrtPriceX96, int24 tick, uint24 protocolFee, uint24 lpFee)'])
const errorAbi = [...VAULT.abi, ...managerAbi] as Abi

// ------------------------------------------------------------------ the fork

let anvil: ChildProcess | undefined
async function startFork(): Promise<string> {
  if (process.env.VAULT_RPC) return process.env.VAULT_RPC
  const port = 8600 + Math.floor(Math.random() * 300)
  anvil = spawn(process.env.ANVIL || 'anvil', ['--fork-url', FORK_URL, '--port', String(port), '--silent'], { stdio: 'ignore' })
  const url = `http://127.0.0.1:${port}`
  for (let i = 0; i < 60; i++) {
    await new Promise((r) => setTimeout(r, 500))
    const ok = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] }) }).then((r) => r.ok, () => false)
    if (ok) return url
  }
  throw new Error('anvil did not start; set ANVIL to its path or VAULT_RPC to a running fork')
}

const RPC = await startFork()
const pub = createPublicClient({ transport: http(RPC) })
const wallet = createWalletClient({ transport: http(RPC) })
const accounts = (await pub.request({ method: 'eth_accounts' })) as Address[]
const [OWNER, OPERATOR, FEE, ALICE, BOB, CAROL, TRADER, STRANGER, MARKET] = accounts
// On the real chain anvil's well-known test keys carry an EIP-7702 "sweeper" that forwards any ETH
// they receive; on the fork they are made plain accounts again.
for (const a of accounts) await pub.request({ method: 'anvil_setCode' as never, params: [a, '0x'] as never })

// ------------------------------------------------------------------ checks

let passed = 0
let failed = 0
function check(name: string, ok: boolean, detail = '') {
  if (ok) passed++
  else failed++
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ` (${detail})` : ''}`)
}

/** Within `bps` basis points of the expected value. */
const near = (a: bigint, b: bigint, bps: bigint) => (a > b ? a - b : b - a) * 10_000n <= (b < 0n ? -b : b) * bps

const fmt = (wei: bigint) => (Number(wei) / 1e18).toFixed(6)

// ------------------------------------------------------------------ transactions

async function deploy(a: Artifact, args: unknown[] = [], from = OWNER): Promise<Address> {
  const hash = await wallet.deployContract({ abi: a.abi, bytecode: a.bytecode, args, account: from, chain: null })
  const r = await pub.waitForTransactionReceipt({ hash })
  if (!r.contractAddress) throw new Error('deploy failed')
  return r.contractAddress
}

async function send(address: Address, abi: Abi, functionName: string, args: unknown[], from: Address, value = 0n) {
  await pub.simulateContract({ address, abi, functionName, args, account: from, value })
  const hash = await wallet.writeContract({ address, abi, functionName, args, account: from, value, chain: null })
  const r = await pub.waitForTransactionReceipt({ hash })
  if (r.status !== 'success') throw new Error(`${functionName} reverted`)
  return r
}

/** The error a call would revert with, by name, or null when it would succeed. */
async function revertOf(address: Address, abi: Abi, functionName: string, args: unknown[], from: Address, value = 0n): Promise<string | null> {
  try {
    await pub.simulateContract({ address, abi: [...abi, ...errorAbi] as Abi, functionName, args, account: from, value })
    return null
  } catch (e) {
    const err = e instanceof BaseError ? e.walk((x) => x instanceof ContractFunctionRevertedError) : null
    if (err instanceof ContractFunctionRevertedError) return err.data?.errorName ?? err.reason ?? 'reverted'
    return (e as Error).message.split('\n')[0]
  }
}

const read = <T>(address: Address, abi: Abi, functionName: string, args: unknown[] = []) => pub.readContract({ address, abi, functionName, args }) as Promise<T>
const ethOf = (a: Address) => pub.getBalance({ address: a })

// ------------------------------------------------------------------ pool math

const Q96 = 1n << 96n
function isqrt(n: bigint) {
  if (n < 2n) return n
  let x = BigInt(Math.floor(Math.sqrt(Number(n))))
  for (;;) {
    const y = (x + n / x) >> 1n
    if (y >= x) return x
    x = y
  }
}
const sqrtAtTick = (tick: number) => BigInt(Math.floor(Math.sqrt(1.0001 ** tick) * 2 ** 48)) * (1n << 48n)
/** Tokens to wei at a pool price (token per ETH, as sqrtPriceX96). */
const tokenToEth = (amount: bigint, sqrtP: bigint) => (((amount * Q96) / sqrtP) * Q96) / sqrtP
/** The most liquidity a range can take from these amounts. */
function liquidityFor(sqrtP: bigint, a: bigint, b: bigint, eth: bigint, tok: bigint) {
  const l0 = (x: bigint, lo: bigint, hi: bigint) => (((x * lo) / Q96) * hi) / (hi - lo)
  const l1 = (y: bigint, lo: bigint, hi: bigint) => (y * Q96) / (hi - lo)
  if (sqrtP <= a) return l0(eth, a, b)
  if (sqrtP >= b) return l1(tok, a, b)
  const x = l0(eth, sqrtP, b)
  const y = l1(tok, a, sqrtP)
  return x < y ? x : y
}

// ------------------------------------------------------------------ setup

console.log(`fork of Robinhood Chain at ${RPC}`)
const token = await deploy(TOKEN)
const lpRouter = await deploy(LP_ROUTER, [POOL_MANAGER])
const swapRouter = await deploy(SWAP_ROUTER, [POOL_MANAGER])
const key = { currency0: zeroAddress, currency1: token, fee: 3000, tickSpacing: 60, hooks: zeroAddress } as const
const keyTuple = [key] as const
const poolId = keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'address' }, { type: 'uint24' }, { type: 'int24' }, { type: 'address' }], [key.currency0, key.currency1, key.fee, key.tickSpacing, key.hooks]))
const P0 = 1000n // tokens per ETH
await send(POOL_MANAGER, managerAbi, 'initialize', [key, isqrt(P0 << 192n)], OWNER)
const slot0 = async () => (await read<readonly [bigint, number, number, number]>(STATE_VIEW, stateViewAbi, 'getSlot0', [poolId]))
const price = async () => (await slot0())[0]

// outside liquidity: a market maker puts 100 ETH and 100,000 tokens across the whole range
const MAX_TICK = 887_220
for (const who of [MARKET, TRADER]) {
  await send(token, TOKEN.abi, 'mint', [who, 10n ** 30n], who)
  await send(token, TOKEN.abi, 'approve', [lpRouter, 2n ** 255n], who)
  await send(token, TOKEN.abi, 'approve', [swapRouter, 2n ** 255n], who)
}
await send(lpRouter, LP_ROUTER.abi, 'modifyLiquidity', [key, { tickLower: -MAX_TICK, tickUpper: MAX_TICK, liquidityDelta: 3_162_277_660_168_379_332_000n, salt: '0x' + '00'.repeat(32) }, '0x'], MARKET, parseEther('101'))

const MIN_LIMIT = 4295128740n
const MAX_LIMIT = 1461446703485210103287273052203988822378723970341n
/** A trader swaps through Uniswap's test router: ETH for tokens (pushes the token price up) or back. */
async function trade(ethForToken: boolean, amountIn: bigint) {
  await send(swapRouter, SWAP_ROUTER.abi, 'swap', [key, { zeroForOne: ethForToken, amountSpecified: -amountIn, sqrtPriceLimitX96: ethForToken ? MIN_LIMIT : MAX_LIMIT }, { takeClaims: false, settleUsingBurn: false }, '0x'], TRADER, ethForToken ? amountIn : 0n)
}

const vault = await deploy(VAULT, [POOL_MANAGER, OWNER, OPERATOR, FEE, parseEther('100')])
const v = (fn: string, args: unknown[], from: Address, value = 0n) => send(vault, VAULT.abi, fn, args, from, value)
const vr = <T>(fn: string, args: unknown[] = []) => read<T>(vault, VAULT.abi, fn, args)
const why = (fn: string, args: unknown[], from: Address, value = 0n) => revertOf(vault, VAULT.abi, fn, args, from, value)
const settledEvent = (r: Awaited<ReturnType<typeof send>>) => {
  for (const log of r.logs) {
    try {
      const e = decodeEventLog({ abi: VAULT.abi, data: log.data, topics: log.topics })
      if (e.eventName === 'Settled') return e.args as unknown as { nav: bigint; supply: bigint; deposits: bigint; shares: bigint; redeemed: bigint; paid: bigint; feeShares: bigint; pricePerShare: bigint }
    } catch {}
  }
  throw new Error('no Settled event')
}

// ------------------------------------------------------------------ the multisig sets it up

console.log('\n-- approving pools')
check('a stranger cannot approve a pool', (await why('addPool', keyTuple, STRANGER)) === 'NotOwner')
check('a pool without ETH on one side is refused', (await why('addPool', [{ ...key, currency0: token, currency1: '0x0000000000000000000000000000000000000001' }], OWNER)) === 'BadPool')
check('a hook that could take coins is refused', (await why('addPool', [{ ...key, hooks: '0x0000000000000000000000000000000000000008' }], OWNER)) === 'UnsafeHook')
check('a hook that could block withdrawals is refused', (await why('addPool', [{ ...key, hooks: '0x0000000000000000000000000000000000000200' }], OWNER)) === 'UnsafeHook')
check('a pool that does not exist is refused', (await why('addPool', [{ ...key, fee: 500, tickSpacing: 10 }], OWNER)) === 'PoolNotInitialized')
await v('addPool', keyTuple, OWNER)
check('the multisig approves the ETH/token pool', (await vr<bigint>('poolCount')) === 1n)
check('the same token cannot be listed twice', (await why('addPool', [{ ...key, fee: 10000, tickSpacing: 200 }], OWNER)) === 'TokenListed')

// ------------------------------------------------------------------ deposits

console.log('\n-- deposits')
check('ETH sent straight to the vault is refused', await wallet.sendTransaction({ account: ALICE, to: vault, value: parseEther('1'), chain: null }).then(() => false, () => true))
check('a deposit below the minimum is refused', (await why('requestDeposit', [], ALICE, parseEther('0.0001'))) === 'BelowMinimum')
check('a deposit over the cap is refused', (await why('requestDeposit', [], ALICE, parseEther('101'))) === 'OverCap')
await v('requestDeposit', [], ALICE, parseEther('1'))
await v('requestDeposit', [], BOB, parseEther('2'))
await v('requestDeposit', [], CAROL, parseEther('0.5'))
await v('cancelDeposit', [], CAROL)
check('a deposit can be taken back before it settles', (await vr<bigint>('pendingDeposits')) === parseEther('3'))
check('only the agent or the multisig can settle', (await why('settle', [], STRANGER)) === 'NotOperator')
let r = await v('settle', [], OPERATOR)
let s = settledEvent(r)
check('the first deposits get one share per wei', s.shares === parseEther('3'), fmt(s.shares))
await v('claim', [], ALICE)
await v('claim', [], BOB)
check('Alice and Bob claim their shares', (await vr<bigint>('balanceOf', [ALICE])) === parseEther('1') && (await vr<bigint>('balanceOf', [BOB])) === parseEther('2'))
check('the vault is worth what came in', (await vr<bigint>('totalAssets')) === parseEther('3'))

// ------------------------------------------------------------------ the agent invests

console.log('\n-- the agent invests')
check('a stranger cannot trade the vault', (await why('swap', [0n, true, parseEther('1'), 0n], STRANGER)) === 'NotOperator')
r = await v('swap', [0n, true, parseEther('1.5'), 1n], OPERATOR)
const tokHeld = await read<bigint>(token, TOKEN.abi, 'balanceOf', [vault])
check('the agent buys tokens with half the ETH', tokHeld > 1400n * 10n ** 18n, `${fmt(tokHeld)} tokens`)
check('a swap that gives less than the minimum reverts', (await why('swap', [0n, true, parseEther('0.1'), parseEther('1000')], OPERATOR)) === 'Slippage')
const sp = await price()
const tick = (await slot0())[1]
const lower = Math.floor((tick - 600) / 60) * 60
const upper = Math.ceil((tick + 600) / 60) * 60
const L = (liquidityFor(sp, sqrtAtTick(lower), sqrtAtTick(upper), parseEther('1.45'), tokHeld) * 97n) / 100n
await v('addLiquidity', [0n, lower, upper, L, parseEther('1.5'), tokHeld], OPERATOR)
const pos = await vr<{ liquidity: bigint }>('positionAt', [0n])
check('the agent opens a position in the vault’s name', pos.liquidity === L)
const nav1 = await vr<bigint>('totalAssets')
check('the vault is still worth about 3 ETH (the swap cost a pool fee)', near(nav1, parseEther('3'), 100n), fmt(nav1))
check('the agent cannot add liquidity in a range it was not given a pool for', (await why('addLiquidity', [1n, lower, upper, L, 0n, 0n], OPERATOR)) === 'NoSuchPool')

// queued ETH is out of the agent's reach
await v('requestDeposit', [], CAROL, parseEther('5'))
check('ETH waiting in the deposit queue cannot be spent by the agent', (await why('swap', [0n, true, parseEther('2'), 1n], OPERATOR)) === 'ReservedEthUsed')

// ------------------------------------------------------------------ traders pay fees; the token rises

console.log('\n-- trading in the pool')
for (let i = 0; i < 6; i++) {
  await trade(true, parseEther('3'))
  await trade(false, 2_500n * 10n ** 18n)
}
await trade(true, parseEther('8')) // the token price rises: the vault's tokens are worth more
const navBefore = await vr<bigint>('totalAssets')
check('the vault gained from the token rising', navBefore > nav1, `${fmt(nav1)} → ${fmt(navBefore)} ETH`)

// ------------------------------------------------------------------ settlement with the fee

console.log('\n-- settlement takes 20% of the gain for the burn')
const supply0 = await vr<bigint>('totalSupply')
const hwm0 = await vr<bigint>('highWaterMark')
r = await v('settle', [], OPERATOR)
s = settledEvent(r)
const V = 10n ** 9n
const preSupply = s.supply - s.feeShares
const priceBefore = ((s.nav + V) * 10n ** 18n) / (preSupply + V)
const fee = (((priceBefore - hwm0) * (preSupply + V)) / 10n ** 18n) * 2000n / 10_000n
const expectFeeShares = (fee * (preSupply + V)) / (s.nav + V - fee)
check('the settlement counted the shares outstanding', preSupply === supply0)
check('the fee recipient got shares worth exactly 20% of the gain', s.feeShares === expectFeeShares && s.feeShares > 0n, `${fmt(s.feeShares)} shares`)
check('the earned pool fees were collected into the vault first', s.nav >= navBefore, `${fmt(navBefore)} → ${fmt(s.nav)}`)
check('Carol’s queued 5 ETH turned into shares at the new price', s.deposits === parseEther('5') && near(s.shares, (parseEther('5') * (s.supply + V)) / (s.nav + V), 1n))
const hwm1 = await vr<bigint>('highWaterMark')
check('the high-water mark moved up to the price after the fee', hwm1 === s.pricePerShare && hwm1 > hwm0)
await v('claim', [], CAROL)
r = await v('settle', [], OPERATOR)
check('no new high, no new fee', settledEvent(r).feeShares === 0n)

// ------------------------------------------------------------------ withdrawals through the queue

console.log('\n-- withdrawing through the queue')
const aliceShares = await vr<bigint>('balanceOf', [ALICE])
await v('requestRedeem', [aliceShares], ALICE)
await v('requestRedeem', [10n ** 17n], BOB)
await v('cancelRedeem', [], BOB)
check('queued shares can be taken back', (await vr<bigint>('pendingRedeems')) === aliceShares)
// make free ETH short: the agent puts the rest of the free ETH to work first
const freeEth = async () => (await ethOf(vault)) - (await vr<bigint>('pendingDeposits')) - (await vr<bigint>('reservedEth'))
const freeNow = await freeEth()
const px0 = await price()
await v('swap', [0n, true, freeNow - parseEther('0.01'), 1n], OPERATOR)
const px1 = await price()
check('one big buy stops at the 3% price-impact limit', (await freeEth()) > parseEther('0.5') && near(((px0 - px1) * 20_000n) / px0, 300n, 100n), `${fmt(await freeEth())} ETH left, price moved ${Number((px0 - px1) * 2_000_000n / px0) / 100} bps of sqrt × 2`)
for (let i = 0; i < 12 && (await freeEth()) > parseEther('0.05'); i++) {
  await trade(false, 4_000n * 10n ** 18n) // traders sell tokens back, the price returns
  await v('swap', [0n, true, (await freeEth()) - parseEther('0.01'), 1n], OPERATOR)
}
const short = await why('settle', [], OPERATOR)
check('settling waits for the agent to free enough ETH', short === 'NotEnoughEth', String(short))
const posNow = await vr<{ liquidity: bigint }>('positionAt', [0n])
await v('removeLiquidity', [0n, posNow.liquidity, 0n, 0n], OPERATOR)
check('a position emptied by the agent is dropped', (await vr<bigint>('positionCount')) === 0n)
const allTok = await read<bigint>(token, TOKEN.abi, 'balanceOf', [vault])
await v('swap', [0n, false, allTok, 1n], OPERATOR)
const navR = await vr<bigint>('totalAssets')
const supR = await vr<bigint>('totalSupply')
r = await v('settle', [], OPERATOR)
s = settledEvent(r)
const owed = (aliceShares * (s.nav + V)) / (s.supply + V)
check('Alice’s shares were paid at the vault’s value', s.paid === owed, `${fmt(s.paid)} ETH for ${fmt(aliceShares)} shares`)
check('paid ETH matches her part of the vault', near(s.paid, (navR * aliceShares) / supR, 10n))
const before = await ethOf(ALICE)
const rc = await v('claim', [], ALICE)
const gas = rc.gasUsed * rc.effectiveGasPrice
check('Alice claims her ETH', (await ethOf(ALICE)) + gas - before === s.paid, fmt(s.paid))
check('her shares are gone', (await vr<bigint>('balanceOf', [ALICE])) === 0n)

// ------------------------------------------------------------------ the agent invests again, then the brakes

console.log('\n-- pausing')
await v('swap', [0n, true, parseEther('1'), 1n], OPERATOR)
const sp2 = await price()
const t2 = (await slot0())[1]
const lo2 = Math.floor((t2 - 1200) / 60) * 60
const hi2 = Math.ceil((t2 + 1200) / 60) * 60
const tok2 = await read<bigint>(token, TOKEN.abi, 'balanceOf', [vault])
const L2 = (liquidityFor(sp2, sqrtAtTick(lo2), sqrtAtTick(hi2), parseEther('1'), tok2) * 95n) / 100n
await v('addLiquidity', [0n, lo2, hi2, L2, parseEther('1.2'), tok2], OPERATOR)
check('a stranger cannot pause', (await why('pause', [], STRANGER)) === 'NotOperator')
await v('pause', [], OPERATOR)
check('the agent can pull the brake', await vr<boolean>('paused'))
check('the agent cannot release it', (await why('unpause', [], OPERATOR)) === 'NotOwner')
check('no deposits while paused', (await why('requestDeposit', [], CAROL, parseEther('1'))) === 'IsPaused')
check('no new positions while paused', (await why('addLiquidity', [0n, lo2, hi2, 1000n, parseEther('1'), tok2], OPERATOR)) === 'IsPaused')
check('no buying while paused', (await why('swap', [0n, true, parseEther('0.1'), 1n], OPERATOR)) === 'PoolNotAllowed')
check('selling back to ETH still works while paused', (await why('swap', [0n, false, 10n ** 18n, 1n], OPERATOR)) === null)
check('closing a position still works while paused', (await why('removeLiquidity', [0n, 1000n, 0n, 0n], OPERATOR)) === null)

// ------------------------------------------------------------------ leaving in kind

console.log('\n-- leaving at once, in kind (paused or not)')
const bobShares = await vr<bigint>('balanceOf', [BOB])
const supply = await vr<bigint>('totalSupply')
const navK = await vr<bigint>('totalAssets')
const spK = await price()
const liqK = (await vr<{ liquidity: bigint }>('positionAt', [0n])).liquidity
const bobEth0 = await ethOf(BOB)
const bobTok0 = await read<bigint>(token, TOKEN.abi, 'balanceOf', [BOB])
const half = bobShares / 2n
const rk = await v('exitInKind', [half, 0n], BOB)
const gotEth = (await ethOf(BOB)) + rk.gasUsed * rk.effectiveGasPrice - bobEth0
const gotTok = (await read<bigint>(token, TOKEN.abi, 'balanceOf', [BOB])) - bobTok0
const worth = gotEth + tokenToEth(gotTok, spK)
const fair = (navK * half) / supply
check('Bob leaves with ETH and tokens worth his exact part', near(worth, fair, 30n), `${fmt(worth)} vs ${fmt(fair)} ETH, ${fmt(gotEth)} ETH + ${fmt(gotTok)} tokens`)
const liqAfter = (await vr<{ liquidity: bigint }>('positionAt', [0n])).liquidity
check('the position shrank by exactly his part', liqAfter === liqK - (liqK * half) / supply)
check('his shares are burnt', (await vr<bigint>('balanceOf', [BOB])) === bobShares - half)

// a token that can't be sent: leaving still works by skipping its pool
await send(token, TOKEN.abi, 'setPaused', [true], OWNER)
const frozen = await why('exitInKind', [bobShares - half, 0n], BOB)
check('a frozen token stops a full in-kind exit', frozen !== null, String(frozen))
const bobEth1 = await ethOf(BOB)
const free = (await ethOf(vault)) - (await vr<bigint>('pendingDeposits')) - (await vr<bigint>('reservedEth'))
const sup2 = await vr<bigint>('totalSupply')
const rs = await v('exitInKind', [bobShares - half, 1n], BOB)
const got2 = (await ethOf(BOB)) + rs.gasUsed * rs.effectiveGasPrice - bobEth1
check('skipping that pool, Bob still leaves with his part of the free ETH', got2 === (free * (bobShares - half)) / sup2, fmt(got2))
await send(token, TOKEN.abi, 'setPaused', [false], OWNER)

// ------------------------------------------------------------------ the multisig's limits

console.log('\n-- the multisig')
check('the fee cannot pass 30%', (await why('setFee', [FEE, 3001], OWNER)) === 'BadSetting')
check('the agent cannot change the fee', (await why('setFee', [OPERATOR, 0], OPERATOR)) === 'NotOwner')
check('the agent cannot replace itself', (await why('setOperator', [STRANGER], OPERATOR)) === 'NotOwner')
await v('setPoolAllowed', [0n, false], OWNER)
await v('unpause', [], OWNER)
check('no buying in a pool the multisig closed', (await why('swap', [0n, true, parseEther('0.1'), 1n], OPERATOR)) === 'PoolNotAllowed')
check('but its tokens can still be sold', (await why('swap', [0n, false, 10n ** 18n, 1n], OPERATOR)) === null)
await v('transferOwnership', [STRANGER], OWNER)
check('ownership moves only when accepted', (await vr<Address>('owner')).toLowerCase() === OWNER.toLowerCase())
await v('acceptOwnership', [], STRANGER)
check('the new owner accepted', (await vr<Address>('owner')).toLowerCase() === STRANGER.toLowerCase())

// ------------------------------------------------------------------ nothing left behind

console.log('\n-- accounting')
const owedEth = (await vr<bigint>('reservedEth')) + (await vr<bigint>('pendingDeposits'))
check('the vault always holds the ETH it owes', (await ethOf(vault)) >= owedEth)
const feeShares = await vr<bigint>('balanceOf', [FEE])
check('the fee recipient can leave in kind like anyone', (await revertOf(vault, VAULT.abi, 'exitInKind', [feeShares, 0n], FEE)) === null)

// ------------------------------------------------------------------ a donation can't rob the next depositor

console.log('\n-- the first depositor inflating the share price')
const vault2 = await deploy(VAULT, [POOL_MANAGER, OWNER, OPERATOR, FEE, parseEther('100')])
const v2 = (fn: string, args: unknown[], from: Address, value = 0n) => send(vault2, VAULT.abi, fn, args, from, value)
const v2r = <T>(fn: string, args: unknown[] = []) => read<T>(vault2, VAULT.abi, fn, args)
await v2('addPool', keyTuple, OWNER)
await v2('requestDeposit', [], STRANGER, parseEther('0.001'))
await v2('settle', [], OPERATOR)
await v2('claim', [], STRANGER)
await send(token, TOKEN.abi, 'mint', [STRANGER, 20_000n * 10n ** 18n], STRANGER)
await send(token, TOKEN.abi, 'transfer', [vault2, 20_000n * 10n ** 18n], STRANGER) // tokens can't be refused
const donated = await v2r<bigint>('totalAssets')
await v2('requestDeposit', [], CAROL, parseEther('1'))
s = settledEvent(await v2('settle', [], OPERATOR))
await v2('claim', [], CAROL)
const carolShares = await v2r<bigint>('balanceOf', [CAROL])
const carolWorth = ((await v2r<bigint>('totalAssets')) * carolShares) / (await v2r<bigint>('totalSupply'))
check('after a donation worth many times the vault, the next 1 ETH deposit keeps its value', near(carolWorth, parseEther('1'), 1n), `${fmt(donated)} ETH donated → Carol holds ${fmt(carolWorth)} ETH`)
const strangerWorth = ((await v2r<bigint>('totalAssets')) * (await v2r<bigint>('balanceOf', [STRANGER]))) / (await v2r<bigint>('totalSupply'))
check('the donor gets back less than they gave (20% went to the burn)', strangerWorth < donated, fmt(strangerWorth))

console.log(`\n${passed} passed, ${failed} failed`)
anvil?.kill()
process.exit(failed ? 1 : 0)
