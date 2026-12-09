// Tests the prop AMM hook against this chain's real Uniswap v4 PoolManager without sending anything.
// Each suite is one eth_simulateV1 request over simulated blocks and times: deploy the hook at a
// mined CREATE2 address through the same deployer a real launch uses, open its pool, fund it, post
// quotes, trade through Uniswap's own test router in all four directions, and try every guard.
// The public RPC takes about 29 calls per request, so every suite repeats the setup it needs.
//   CHAIN=robinhood npm run propamm-hooktest
import { readFileSync } from 'node:fs'
import { decodeErrorResult, decodeFunctionResult, encodeAbiParameters, encodeDeployData, encodeFunctionData, getCreate2Address, keccak256, pad, parseAbi, toHex, type Abi, type Address, type Hex } from 'viem'
import { NET, RPC_URL, permit2Abi, pub, quoterAbi } from '../agent/chain.ts'
import { swapTx } from '../agent/v4.ts'
import { CONFIG } from '../agent/config.ts'
import { CREATE2_DEPLOYER, HOOK_FLAGS, NATIVE, deployCalldata, fill, hookAbi, hookInitcode, mineSalt, poolKey, sqrtPriceX96Of, usdToPriceX96, type PoolKey } from './hook.ts'

const art = (name: string) => JSON.parse(readFileSync(new URL(`../../contracts/out/test/${name}.json`, import.meta.url), 'utf8')) as { abi: Abi; bytecode: Hex }
const swapArt = art('PoolSwapTest')
const lpArt = art('PoolModifyLiquidityTest')

// Per chain: where the stablecoin keeps balances, a test price and a sanity band (dollars per coin).
const SETUP = {
  robinhood: { balanceSlot: 1n, price: 3000, band: [1000, 10_000] },
  elysium: { balanceSlot: 51n, price: 30, band: [5, 500] },
}[CONFIG.chain]
const D0 = 18
const D1 = NET.usd.stableDecimals
const P = SETUP.price
const MAX_CALLS = 29

const who = (n: number) => pad(toHex(0xb0b000 + n), { size: 20 }) as Address
const OWNER = who(1)
const OPERATOR = who(2)
const TRADER = who(3)
const STRANGER = who(4)
const RECEIVER = who(5)
const BALANCE_PROBE = who(0xba1) // returns the native balance of the address in calldata
const MAX = (1n << 256n) - 1n

/** Native coin worth `usd` dollars at the test price, and dollars in stablecoin raw units. */
const N = (usd: number) => (BigInt(Math.round((usd / P) * 1e9)) * 10n ** BigInt(D0)) / 1_000_000_000n
const S = (usd: number) => BigInt(Math.round(usd * 10 ** D1))
const X96 = (usd: number) => usdToPriceX96(usd, D0, D1)

const managerAbi = parseAbi([
  'function initialize((address currency0, address currency1, uint24 fee, int24 tickSpacing, address hooks) key, uint160 sqrtPriceX96) returns (int24)',
  'error WrappedError(address target, bytes4 selector, bytes reason, bytes details)',
  'error PoolAlreadyInitialized()',
  'error CurrencyNotSettled()',
  'error HookAddressNotValid(address hooks)',
  'error InvalidHookResponse()',
  'error HookDeltaExceedsSwapAmount()',
  'error ERC6909InsufficientBalance()',
  'error V4TooLittleReceived(uint256 minAmountOutReceived, uint256 amountReceived)',
])
const erc20 = parseAbi(['function approve(address, uint256) returns (bool)', 'function balanceOf(address) view returns (uint256)'])
const errorAbi = [...(hookAbi as Abi), ...managerAbi, ...swapArt.abi, ...lpArt.abi] as Abi

// ------------------------------------------------------------------ addresses

const initcode = hookInitcode(NET.addr.poolManager, OWNER, OPERATOR)
const t0 = Date.now()
const { salt, address: HOOK } = mineSalt(initcode)
const mineMs = Date.now() - t0
const routerInit = (a: { abi: Abi; bytecode: Hex }) => encodeDeployData({ abi: a.abi, bytecode: a.bytecode, args: [NET.addr.poolManager] })
const ZERO_SALT = pad('0x00', { size: 32 })
const SWAP_ROUTER = getCreate2Address({ from: CREATE2_DEPLOYER, salt: ZERO_SALT, bytecodeHash: keccak256(routerInit(swapArt)) })
const LP_ROUTER = getCreate2Address({ from: CREATE2_DEPLOYER, salt: ZERO_SALT, bytecodeHash: keccak256(routerInit(lpArt)) })
const KEY: PoolKey = poolKey(HOOK, NET.addr.stable)
const STABLE = NET.addr.stable

// ------------------------------------------------------------------ scenario building

type Res = { status: string; returnData: Hex; gasUsed: string; error?: { message?: string; data?: Hex } }
interface Call {
  label: string
  from: Address
  to: Address
  data: Hex
  value?: bigint
  /** Error name the call must revert with; omitted means it must succeed. */
  expect?: string
  check?: (r: Res) => string | undefined
  gas?: boolean
  /** Setup steps are run but not listed. */
  quiet?: boolean
}
interface Suite {
  name: string
  blocks: { dt: number; calls: Call[] }[]
}

// The hook's books as the test expects them; every fill updates them. Reset per suite.
let q = { priceX96: 0n, bidBps: 0, askBps: 0 }
let bidLeft = 0n
let askLeft = 0n
let inv0 = 0n
let inv1 = 0n
let cur: Call[] = []
let suite: Suite

const eq = (name: string, got: bigint, want: bigint) => (got === want ? undefined : `${name}: got ${got}, want ${want}`)
const block = (dt: number) => {
  cur = []
  suite.blocks.push({ dt, calls: cur })
}
const call = (c: Call) => cur.push(c)
const hook = (from: Address, fn: string, args: unknown[] = [], extra: Partial<Call> = {}) =>
  call({ label: fn, from, to: HOOK, data: encodeFunctionData({ abi: hookAbi, functionName: fn, args }), ...extra })
const hookView = (fn: string, args: unknown[], want: (v: any) => string | undefined, label = fn) =>
  call({ label, from: STRANGER, to: HOOK, data: encodeFunctionData({ abi: hookAbi, functionName: fn, args }), check: (r) => want(decodeFunctionResult({ abi: hookAbi, functionName: fn, data: r.returnData })) })

function setQuote(from: Address, usd: number, bidBps: number, askBps: number, bidUsd: number, askUsd: number, expect?: string, label = 'setQuote', quiet = false) {
  hook(from, 'setQuote', [X96(usd), bidBps, askBps, N(bidUsd), N(askUsd)], { label, expect, gas: !expect, quiet })
  if (!expect) {
    q = { priceX96: X96(usd), bidBps, askBps }
    bidLeft = N(bidUsd)
    askLeft = N(askUsd)
  }
}

/** A swap through Uniswap's test router; when it should succeed, its BalanceDelta must match the hook's math. */
function swap(label: string, zeroForOne: boolean, amountSpecified: bigint, expect?: string) {
  const f = fill(q, zeroForOne, amountSpecified)
  const data = encodeFunctionData({
    abi: swapArt.abi,
    functionName: 'swap',
    args: [KEY, { zeroForOne, amountSpecified, sqrtPriceLimitX96: zeroForOne ? 4295128740n : 1461446703485210103287273052203988822378723970341n }, { takeClaims: false, settleUsingBurn: false }, '0x'],
  })
  const want0 = zeroForOne ? -f.amountIn : f.amountOut
  const want1 = zeroForOne ? f.amountOut : -f.amountIn
  call({
    label,
    from: TRADER,
    to: SWAP_ROUTER,
    data,
    value: zeroForOne ? f.amountIn : 0n,
    expect,
    gas: !expect,
    check: (r) => {
      const d = BigInt(r.returnData.slice(0, 66))
      return eq('amount0', BigInt.asIntN(128, d >> 128n), want0) ?? eq('amount1', BigInt.asIntN(128, d), want1)
    },
  })
  if (!expect) {
    if (zeroForOne) {
      bidLeft -= f.amountIn
      inv0 += f.amountIn
      inv1 -= f.amountOut
    } else {
      askLeft -= f.amountOut
      inv1 += f.amountIn
      inv0 -= f.amountOut
    }
  }
}

const checkInventory = (label = 'inventory') => {
  const [w0, w1] = [inv0, inv1]
  hookView('inventory', [], ([a, b]) => eq('native', a, w0) ?? eq('stable', b, w1), label)
}
const checkSizes = () => {
  const [b, a] = [bidLeft, askLeft]
  hookView('sizes', [], ([x, y]) => eq('bidLeft', x, b) ?? eq('askLeft', y, a), 'sizes left')
}
const limits = (maxAge: number) => [{ maxAge, minSpreadBps: 2, maxJumpBps: 100, maxBidSize: N(2000), maxAskSize: N(2000) }, X96(SETUP.band[0]), X96(SETUP.band[1])]
const init = (from: Address, key: PoolKey, expect?: string, label = 'initialize pool', quiet = false) =>
  call({ label, from, to: NET.addr.poolManager, data: encodeFunctionData({ abi: managerAbi, functionName: 'initialize', args: [key, sqrtPriceX96Of(X96(P))] }), expect, quiet })

/** Routers and hook deployed, pool initialized. */
function deployed(lpRouter = false) {
  call({ label: 'deploy swap router', from: OWNER, to: CREATE2_DEPLOYER, data: deployCalldata(ZERO_SALT, routerInit(swapArt)), quiet: true })
  if (lpRouter) call({ label: 'deploy liquidity router', from: OWNER, to: CREATE2_DEPLOYER, data: deployCalldata(ZERO_SALT, routerInit(lpArt)), quiet: true })
  call({ label: 'deploy hook (CREATE2)', from: OWNER, to: CREATE2_DEPLOYER, data: deployCalldata(salt, initcode), gas: true, check: (r) => (r.returnData.toLowerCase() === HOOK.toLowerCase() ? undefined : `deployed at ${r.returnData}`) })
}

/** Deployed, limits set, $3,000 of native and $5,000 of stablecoin deposited, a 5 bp quote live. */
function funded() {
  deployed()
  init(OWNER, KEY, undefined, 'initialize pool', true)
  hook(OWNER, 'setLimits', limits(30), { quiet: true })
  hook(OWNER, 'deposit', [NATIVE, N(3000)], { value: N(3000), quiet: true })
  call({ label: 'owner approves', from: OWNER, to: STABLE, data: encodeFunctionData({ abi: erc20, functionName: 'approve', args: [HOOK, MAX] }), quiet: true })
  hook(OWNER, 'deposit', [STABLE, S(5000)], { quiet: true })
  call({ label: 'trader approves', from: TRADER, to: STABLE, data: encodeFunctionData({ abi: erc20, functionName: 'approve', args: [SWAP_ROUTER, MAX] }), quiet: true })
  inv0 = N(3000)
  inv1 = S(5000)
  setQuote(OPERATOR, P, 5, 5, 1500, 1500, undefined, 'setQuote', true)
}

function define(name: string, build: () => void): Suite {
  suite = { name, blocks: [] }
  q = { priceX96: 0n, bidBps: 0, askBps: 0 }
  bidLeft = askLeft = inv0 = inv1 = 0n
  block(1)
  build()
  return suite
}

// ------------------------------------------------------------------ suites

const suites: Suite[] = [
  define('deployment, pool and access control', () => {
    deployed(true)
    hookView('owner', [], (v) => (v.toLowerCase() === OWNER.toLowerCase() ? undefined : `owner ${v}`))
    hookView('operator', [], (v) => (v.toLowerCase() === OPERATOR.toLowerCase() ? undefined : `operator ${v}`))
    init(STRANGER, KEY, 'InitializerNotOwner', 'initialize by a stranger')
    init(OWNER, KEY)
    init(OWNER, { ...KEY, fee: 500, tickSpacing: 10 }, 'AlreadyInitialized', 'initialize a second pool')
    call({
      label: 'add liquidity by a stranger',
      from: STRANGER,
      to: LP_ROUTER,
      data: encodeFunctionData({ abi: lpArt.abi, functionName: 'modifyLiquidity', args: [KEY, { tickLower: -600, tickUpper: 600, liquidityDelta: 10n ** 18n, salt: ZERO_SALT }, '0x'] }),
      expect: 'LiquidityNotAllowed',
    })
    setQuote(OPERATOR, P, 5, 5, 1000, 1000, 'PriceOutOfBand', 'setQuote before limits')
    swap('swap before any quote', true, -N(300), 'StaleQuote')
    hook(STRANGER, 'setLimits', limits(30), { label: 'setLimits by a stranger', expect: 'NotOwner' })
    hook(OWNER, 'setLimits', limits(0), { label: 'setLimits with maxAge 0', expect: 'InvalidLimits' })
    hook(OWNER, 'setLimits', limits(30))
    hook(STRANGER, 'deposit', [NATIVE, N(3000)], { label: 'deposit by a stranger', value: N(3000), expect: 'NotOwner' })
    hook(OWNER, 'deposit', [NATIVE, N(3000)], { label: 'deposit native, wrong value', value: N(1000), expect: 'WrongValue' })
    hook(OWNER, 'deposit', [NATIVE, N(3000)], { label: 'deposit native', value: N(3000), gas: true })
    call({ label: 'owner approves the stablecoin', from: OWNER, to: STABLE, data: encodeFunctionData({ abi: erc20, functionName: 'approve', args: [HOOK, MAX] }) })
    hook(OWNER, 'deposit', [STABLE, S(5000)], { label: 'deposit stablecoin', gas: true })
    hook(OWNER, 'deposit', [NET.addr.weth, 1n], { label: 'deposit another token', expect: 'WrongCurrency' })
    inv0 = N(3000)
    inv1 = S(5000)
    checkInventory('inventory after deposits')
    setQuote(STRANGER, P, 5, 5, 1000, 1000, 'NotOperator', 'setQuote by a stranger')
    setQuote(OPERATOR, P, 1, 5, 1000, 1000, 'SpreadOutOfRange', 'setQuote under the spread floor')
    setQuote(OPERATOR, P, 5, 5, 1000, 2500, 'SizeOverLimit', 'setQuote over the size cap')
    setQuote(OPERATOR, SETUP.band[1] * 1.5, 5, 5, 1000, 1000, 'PriceOutOfBand', 'setQuote outside the band')
    call({
      label: 'beforeSwap called directly',
      from: STRANGER,
      to: HOOK,
      data: encodeFunctionData({ abi: hookAbi, functionName: 'beforeSwap', args: [STRANGER, KEY, { zeroForOne: true, amountSpecified: -1n, sqrtPriceLimitX96: 0n }, '0x'] }),
      expect: 'NotPoolManager',
    })
    hook(STRANGER, 'unlockCallback', [encodeAbiParameters([{ type: 'bool' }, { type: 'address' }, { type: 'uint256' }, { type: 'address' }], [false, STABLE, 1n, STRANGER])], { label: 'unlockCallback called directly', expect: 'NotPoolManager' })
  }),

  define('fills in all four directions', () => {
    funded()
    setQuote(OPERATOR, P, 5, 5, 1500, 1500, undefined, 'setQuote (warm slots)')
    {
      const f = fill(q, true, -N(300))
      hookView('quoteSwap', [true, -N(300)], ([i, o]) => eq('in', i, f.amountIn) ?? eq('out', o, f.amountOut), 'quoteSwap matches the swap')
    }
    swap('sell native, exact in ($300)', true, -N(300))
    swap('sell native, exact out ($100)', true, S(100))
    swap('buy native, exact in ($300)', false, -S(300))
    swap('buy native, exact out ($50)', false, N(50))
    checkSizes()
    checkInventory('inventory after four trades')
    swap('sell more than the bid size', true, -N(1400), 'SizeExceeded')
    swap('buy more than the ask size', false, N(1400), 'SizeExceeded')
    swap('a trade too small to pay anything', true, -1n, 'ZeroAmount')
    setQuote(OPERATOR, P * 1.02, 5, 5, 1500, 1500, 'JumpTooLarge', 'setQuote 2% away while live')
    setQuote(OPERATOR, P * 1.005, 5, 5, 1500, 1500, undefined, 'setQuote 0.5% away')
    swap('trade the moved quote', false, -S(200))
    checkInventory('inventory after the move')
  }),

  define('quote age', () => {
    funded()
    block(20)
    swap('trade 20 s after the quote', true, -N(100))
    setQuote(OPERATOR, P * 1.02, 5, 5, 1500, 1500, 'JumpTooLarge', 'setQuote 2% away, still live')
    block(11)
    swap('trade 31 s after the quote', true, -N(100), 'StaleQuote')
    hook(STRANGER, 'quoteSwap', [true, -N(100)], { label: 'quoteSwap on a stale quote', expect: 'StaleQuote' })
    setQuote(OPERATOR, P * 1.03, 5, 5, 1500, 1500, undefined, 'setQuote 3% away once stale')
    swap('trade the new quote', false, -S(100))
    checkInventory()
  }),

  define('pause, cancel and hand-offs', () => {
    funded()
    hook(OPERATOR, 'pause', [], { label: 'operator pauses' })
    swap('trade while paused', false, -S(100), 'IsPaused')
    hook(OPERATOR, 'unpause', [], { label: 'operator unpauses', expect: 'NotOwner' })
    hook(OWNER, 'unpause', [], { label: 'owner unpauses' })
    swap('trade after unpause', false, -S(100))
    hook(OPERATOR, 'cancelQuote', [], { label: 'operator cancels the quote', gas: true })
    bidLeft = askLeft = 0n
    swap('trade a cancelled quote', false, -S(100), 'SizeExceeded')
    hook(OWNER, 'setOperator', [STRANGER], { label: 'owner replaces the operator' })
    setQuote(OPERATOR, P, 5, 5, 1500, 1500, 'NotOperator', 'old operator posts')
    setQuote(STRANGER, P, 5, 5, 1500, 1500, undefined, 'new operator posts')
    hook(OWNER, 'setOperator', [OPERATOR], { label: 'owner restores the operator' })
    hook(OWNER, 'transferOwnership', [STRANGER])
    hook(OPERATOR, 'acceptOwnership', [], { label: 'acceptOwnership by the wrong address', expect: 'NotPendingOwner' })
    hook(STRANGER, 'acceptOwnership', [], { label: 'new owner accepts' })
    hook(OWNER, 'unpause', [], { label: 'old owner acts', expect: 'NotOwner' })
    hook(STRANGER, 'transferOwnership', [OWNER], { label: 'ownership handed back' })
    hook(OWNER, 'acceptOwnership', [], { label: 'owner accepts it back' })
    hookView('owner', [], (v) => (v.toLowerCase() === OWNER.toLowerCase() ? undefined : `owner ${v}`))
  }),

  define('withdrawals', () => {
    funded()
    swap('a trade before withdrawing', false, -S(300))
    hook(STRANGER, 'withdraw', [NATIVE, 1n, STRANGER], { label: 'withdraw by a stranger', expect: 'NotOwner' })
    hook(OWNER, 'withdraw', [NATIVE, N(1000), RECEIVER], { label: 'withdraw native', gas: true })
    inv0 -= N(1000)
    call({ label: 'receiver got the native coin', from: STRANGER, to: BALANCE_PROBE, data: pad(RECEIVER, { size: 32 }), check: (r) => eq('balance', BigInt(r.returnData), N(1000)) })
    const out = inv1 - S(10)
    hook(OWNER, 'withdraw', [STABLE, out, RECEIVER], { label: 'withdraw all but $10 of stablecoin', gas: true })
    inv1 = S(10)
    call({ label: 'receiver got the stablecoin', from: STRANGER, to: STABLE, data: encodeFunctionData({ abi: erc20, functionName: 'balanceOf', args: [RECEIVER] }), check: (r) => eq('balance', BigInt(r.returnData), out) })
    hook(OWNER, 'withdraw', [STABLE, S(11), RECEIVER], { label: 'withdraw more than held', expect: 'InsufficientInventory' })
    hook(STRANGER, 'quoteSwap', [true, -N(100)], { label: 'quoteSwap beyond inventory', expect: 'InsufficientInventory' })
    swap('trade beyond inventory', true, -N(100), 'InsufficientInventory')
    checkInventory('inventory at the end')
  }),

  define("Uniswap's own quoter and Universal Router", () => {
    funded()
    const sell = fill(q, true, -N(300))
    const buy = fill(q, false, -S(300))
    const quote = (label: string, zeroForOne: boolean, amount: bigint, want: bigint) =>
      call({
        label,
        from: STRANGER,
        to: NET.addr.v4Quoter,
        data: encodeFunctionData({ abi: quoterAbi, functionName: 'quoteExactInputSingle', args: [{ poolKey: { ...KEY }, zeroForOne, exactAmount: amount, hookData: '0x' }] }),
        check: (r) => eq('amountOut', decodeFunctionResult({ abi: quoterAbi, functionName: 'quoteExactInputSingle', data: r.returnData })[0], want),
      })
    quote('V4Quoter prices a $300 sale', true, N(300), sell.amountOut)
    quote('V4Quoter prices a $300 purchase', false, S(300), buy.amountOut)
    const ur = (label: string, tx: { to: Address; data: Hex; value: bigint }, expect?: string) => call({ label, from: TRADER, to: tx.to, data: tx.data, value: tx.value, expect, gas: !expect })
    ur('router sale asking 1 unit more than quoted', swapTx(KEY, true, N(300), sell.amountOut + 1n), 'V4TooLittleReceived')
    ur('Universal Router sells $300 of native', swapTx(KEY, true, N(300), sell.amountOut))
    call({ label: 'trader received the quoted stablecoin', from: STRANGER, to: STABLE, data: encodeFunctionData({ abi: erc20, functionName: 'balanceOf', args: [TRADER] }), check: (r) => eq('balance', BigInt(r.returnData), S(1_000_000) + sell.amountOut) })
    call({ label: 'trader approves Permit2', from: TRADER, to: STABLE, data: encodeFunctionData({ abi: erc20, functionName: 'approve', args: [NET.addr.permit2, MAX] }) })
    call({ label: 'Permit2 allows the router', from: TRADER, to: NET.addr.permit2, data: encodeFunctionData({ abi: permit2Abi, functionName: 'approve', args: [STABLE, NET.addr.universalRouter, (1n << 160n) - 1n, 2 ** 48 - 1] }) })
    ur('Universal Router buys native with $300', swapTx(KEY, false, S(300), buy.amountOut))
    call({ label: 'trader received the quoted native coin', from: STRANGER, to: BALANCE_PROBE, data: pad(TRADER, { size: 32 }), check: (r) => eq('balance', BigInt(r.returnData), 10n ** 24n - N(300) + buy.amountOut) })
    inv0 += N(300) - buy.amountOut
    inv1 += S(300) - sell.amountOut
    checkInventory('hook inventory after router trades')
  }),
]

// ------------------------------------------------------------------ run

function errName(data: Hex | undefined): string {
  if (!data || data === '0x') return 'revert (no data)'
  try {
    const e = decodeErrorResult({ abi: errorAbi, data })
    if (e.errorName === 'WrappedError') return errName((e.args as unknown[])[2] as Hex)
    if (e.errorName === 'Error') return `Error(${(e.args as unknown[])[0]})`
    return e.errorName
  } catch {
    return `unknown ${data.slice(0, 10)}`
  }
}

const head = await pub.getBlock()
const slot = (a: Address) => keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], [a, SETUP.balanceSlot]))
const rich = toHex(10n ** 24n)
const stateOverrides = {
  [OWNER]: { balance: rich },
  [TRADER]: { balance: rich },
  [STRANGER]: { balance: rich },
  [OPERATOR]: { balance: rich },
  [BALANCE_PROBE]: { code: '0x6000353160005260206000f3' as Hex },
  [STABLE]: { stateDiff: { [slot(OWNER)]: pad(toHex(S(1_000_000))), [slot(TRADER)]: pad(toHex(S(1_000_000))) } },
}

/** eth_simulateV1 straight over HTTP, with patience for the public RPC's rate limit. */
async function simulate(blockStateCalls: unknown): Promise<{ calls: Res[] }[]> {
  for (let attempt = 1; ; attempt++) {
    const res = await fetch(RPC_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_simulateV1', params: [{ blockStateCalls, validation: false }, toHex(head.number)] }),
      signal: AbortSignal.timeout(120_000),
    })
    const text = await res.text()
    let j: { result?: { calls: Res[] }[]; error?: { message: string } } = {}
    try {
      j = JSON.parse(text)
    } catch {}
    if (j.result) return j.result
    const why = j.error?.message ?? `HTTP ${res.status} ${text.slice(0, 120)}`
    if (attempt >= 5 || !/429|too many/i.test(why)) throw new Error(`eth_simulateV1: ${why}`)
    await new Promise((r) => setTimeout(r, attempt * 5_000))
  }
}

console.log(`${NET.name}: PoolManager ${NET.addr.poolManager}, stablecoin ${STABLE}`)
console.log(`hook ${HOOK} (flags 0x${HOOK_FLAGS.toString(16)}), salt mined in ${mineMs} ms; fork of block ${head.number}`)

let fails = 0
let steps = 0
const gas = new Map<string, number>()
for (const s of suites) {
  const n = s.blocks.reduce((k, b) => k + b.calls.length, 0)
  if (n > MAX_CALLS) throw new Error(`suite "${s.name}" has ${n} calls; the RPC takes ${MAX_CALLS}`)
  let time = head.timestamp
  const blockStateCalls = s.blocks.map((b, i) => {
    time += BigInt(b.dt)
    return {
      blockOverrides: { time: toHex(time), number: toHex(head.number + BigInt(i + 1)) },
      ...(i === 0 ? { stateOverrides } : {}),
      calls: b.calls.map((c) => ({ from: c.from, to: c.to, data: c.data, value: toHex(c.value ?? 0n), gas: toHex(10_000_000n) })),
    }
  })
  const out = await simulate(blockStateCalls)
  console.log(`\n■ ${s.name}`)
  let elapsed = 0
  s.blocks.forEach((b, i) => {
    if (i > 0) console.log(`  — ${(elapsed += b.dt)} s later`)
    b.calls.forEach((c, j) => {
      const r = out[i]?.calls[j]
      let problem: string | undefined
      if (!r) problem = 'no result'
      else if (c.expect) {
        if (r.status === '0x1') problem = `succeeded, expected ${c.expect}`
        else {
          const name = errName((r.error?.data ?? r.returnData) as Hex)
          if (name !== c.expect) problem = `reverted with ${name}, expected ${c.expect}`
        }
      } else if (r.status !== '0x1') problem = `reverted: ${errName((r.error?.data ?? r.returnData) as Hex)}`
      else {
        try {
          problem = c.check?.(r)
        } catch (e) {
          problem = `could not read the result: ${(e as Error).message.split("\n")[0]}`
        }
      }
      steps++
      if (problem) fails++
      if (c.gas && r?.status === '0x1' && !gas.has(c.label)) gas.set(c.label, Number(r.gasUsed))
      if (c.quiet && !problem) return
      const note = c.expect && !problem ? ` → ${c.expect}` : ''
      console.log(`  ${problem ? 'FAIL' : 'ok  '} ${c.label}${note}${problem ? `  ← ${problem}` : ''}`)
    })
  })
  await new Promise((r) => setTimeout(r, 1_500))
}

console.log(`\ngas used:`)
for (const [k, v] of gas) console.log(`  ${k}: ${v.toLocaleString()}`)
console.log(fails ? `\n${fails} of ${steps} steps FAILED` : `\nall ${steps} steps passed across ${suites.length} suites`)
process.exit(fails ? 1 : 0)
