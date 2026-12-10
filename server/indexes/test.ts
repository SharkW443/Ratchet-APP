// Tests the index launchpad against this chain's real Uniswap v4 PoolManager without sending anything.
// Each suite is one eth_simulateV1 request: deploy the token factory and the launcher (at a mined
// CREATE2 address that carries its hook bits) through the deployer a real launch would use, launch
// an index of the gas coin and the stablecoin, trade it through Uniswap's own test router in all
// four directions, and check every fee, holder share, claim and guard.
//   CHAIN=elysium npm run index-test
import { readFileSync } from 'node:fs'
import { decodeErrorResult, decodeFunctionResult, encodeAbiParameters, encodeDeployData, encodeFunctionData, getCreate2Address, keccak256, pad, parseAbi, toHex, type Abi, type Address, type Hex } from 'viem'
import { NET, RPC_URL, pub, stateViewAbi } from '../agent/chain.ts'
import { CONFIG } from '../agent/config.ts'
import { INDEX_TICK_SPACING as SP, feeSplit, startTick } from '../../src/lib/indexMath.ts'
import {
  CREATE2_DEPLOYER, NATIVE, SUPPLY, ZERO_SALT, deployCalldata, factoryAddress, factoryInitcode, indexPoolKey, launcherAbi, launcherInitcode,
  mineLauncherSalt, poolIdOf, tokenAbi, tokenAddress, type PoolKey,
} from './launcher.ts'

const art = (name: string) => JSON.parse(readFileSync(new URL(`../../contracts/out/test/${name}.json`, import.meta.url), 'utf8')) as { abi: Abi; bytecode: Hex }
const swapArt = art('PoolSwapTest')
const lpArt = art('PoolModifyLiquidityTest')

// Per chain: where the stablecoin keeps balances, and a test price of the gas coin in dollars.
const SETUP = { robinhood: { balanceSlot: 1n, price: 3000 }, elysium: { balanceSlot: 51n, price: 30 } }[CONFIG.chain]
const D1 = NET.usd.stableDecimals
const P = SETUP.price
const STABLE = NET.addr.stable.toLowerCase() as Address
const PM = NET.addr.poolManager
const MAX_CALLS = 29
const MAX = (1n << 256n) - 1n
const TOKEN_USD = 0.001 // a $1M index at launch

const who = (n: number) => pad(toHex(0xc0c000 + n), { size: 20 }) as Address
const OWNER = who(1)
const TREASURY = who(2)
const CREATOR = who(3)
const TRADER = who(4)
const TRADER2 = who(5)
const HOLDER2 = who(6)
const STRANGER = who(7)
const BALANCE_PROBE = who(0xba1) // returns the native balance of the address in calldata

const N = (usd: number) => (BigInt(Math.round((usd / P) * 1e9)) * 10n ** 18n) / 1_000_000_000n
const S = (usd: number) => BigInt(Math.round(usd * 10 ** D1))
const T = (whole: number) => BigInt(whole) * 10n ** 18n

const managerAbi = parseAbi([
  'function initialize((address currency0, address currency1, uint24 fee, int24 tickSpacing, address hooks) key, uint160 sqrtPriceX96) returns (int24)',
  'function balanceOf(address owner, uint256 id) view returns (uint256)',
  'error WrappedError(address target, bytes4 selector, bytes reason, bytes details)',
  'error PoolAlreadyInitialized()',
  'error CurrencyNotSettled()',
  'error HookAddressNotValid(address hooks)',
  'error InvalidHookResponse()',
  'error HookDeltaExceedsSwapAmount()',
  'error ERC6909InsufficientBalance()',
  'error PriceLimitAlreadyExceeded(uint160 sqrtPriceCurrentX96, uint160 sqrtPriceLimitX96)',
])
const erc20 = parseAbi(['function approve(address, uint256) returns (bool)', 'function balanceOf(address) view returns (uint256)', 'function transfer(address, uint256) returns (bool)'])
const errorAbi = [...launcherAbi, ...tokenAbi, ...managerAbi, ...swapArt.abi, ...lpArt.abi] as Abi
void TRADER2

// ------------------------------------------------------------------ addresses

const FACTORY = factoryAddress()
const initcode = launcherInitcode(PM, FACTORY, OWNER, TREASURY)
const t0 = Date.now()
const { salt, address: LAUNCHER } = mineLauncherSalt(initcode)
const FACTORY_ON_CHAIN = ((await pub.getCode({ address: factoryAddress() })) ?? '0x').length > 2
const mineMs = Date.now() - t0
const routerInit = (a: { abi: Abi; bytecode: Hex }) => encodeDeployData({ abi: a.abi, bytecode: a.bytecode, args: [PM] })
const SWAP_ROUTER = getCreate2Address({ from: CREATE2_DEPLOYER, salt: ZERO_SALT, bytecodeHash: keccak256(routerInit(swapArt)) })
const LP_ROUTER = getCreate2Address({ from: CREATE2_DEPLOYER, salt: ZERO_SALT, bytecodeHash: keccak256(routerInit(lpArt)) })
const NAME = 'Test Index'
const SYMBOL = 'TIDX'
const tokenOf = (id: bigint, caller = CREATOR) => tokenAddress(LAUNCHER, FACTORY, id, caller, NAME, SYMBOL)
const TOKEN = tokenOf(0n)
const KEY_N: PoolKey = indexPoolKey(LAUNCHER, TOKEN, NATIVE)
const KEY_S: PoolKey = indexPoolKey(LAUNCHER, TOKEN, STABLE)
const idOf = (c: Address) => BigInt(c)

// ------------------------------------------------------------------ scenario building

type Res = { status: string; returnData: Hex; gasUsed: string; error?: { message?: string; data?: Hex } }
interface Call {
  label: string
  from: Address
  to: Address
  data: Hex
  value?: bigint
  expect?: string
  check?: (r: Res) => string | undefined
  gas?: boolean
  quiet?: boolean
  /** Block of the suite it runs in, from 0. */
  block?: number
}
interface Suite {
  name: string
  calls: Call[]
}
let suite: Suite
let blockNo = 0
const call = (c: Call) => suite.calls.push({ ...c, block: blockNo })
/** Later calls run in the next block (a suite is still one eth_simulateV1 request). */
const nextBlock = () => void blockNo++
const eq = (name: string, got: bigint, want: bigint, tol = 0n) => (got - want <= tol && want - got <= tol ? undefined : `${name}: got ${got}, want ${want}${tol ? ` ±${tol}` : ''}`)
const fn = (abi: Abi, functionName: string, args: unknown[] = []) => encodeFunctionData({ abi, functionName, args })
const read = (abi: Abi, functionName: string, data: Hex) => decodeFunctionResult({ abi, functionName, data }) as any

const launcher = (from: Address, functionName: string, args: unknown[] = [], extra: Partial<Call> = {}) =>
  call({ label: functionName, from, to: LAUNCHER, data: fn(launcherAbi, functionName, args), ...extra })
const view = (label: string, to: Address, abi: Abi, functionName: string, args: unknown[], want: (v: any) => string | undefined) =>
  call({ label, from: STRANGER, to, data: fn(abi, functionName, args), check: (r) => want(read(abi, functionName, r.returnData)) })
const launcherView = (label: string, functionName: string, args: unknown[], want: (v: any) => string | undefined) => view(label, LAUNCHER, launcherAbi, functionName, args, want)

// what the launcher should hold, booked as the test goes
let claims = { n: 0n, s: 0n }
let protocol = { n: 0n, s: 0n }
let creator = { n: 0n, s: 0n }
let lastFee = 0n

function define(name: string, build: () => void): Suite {
  suite = { name, calls: [] }
  blockNo = 0
  claims = { n: 0n, s: 0n }
  protocol = { n: 0n, s: 0n }
  creator = { n: 0n, s: 0n }
  build()
  return suite
}

/** Routers, factory and launcher deployed; the gas coin and the stablecoin reviewed. */
function deployed(lpRouter = false) {
  call({ label: 'deploy swap router', from: OWNER, to: CREATE2_DEPLOYER, data: deployCalldata(ZERO_SALT, routerInit(swapArt)), quiet: true })
  if (lpRouter) call({ label: 'deploy liquidity router', from: OWNER, to: CREATE2_DEPLOYER, data: deployCalldata(ZERO_SALT, routerInit(lpArt)), quiet: true })
  // The live launchpad already deployed this factory at its CREATE2 address (same bytecode, same salt):
  // a second deploy there reverts, so the tests use the one on chain.
  if (!FACTORY_ON_CHAIN) call({ label: 'deploy token factory', from: OWNER, to: CREATE2_DEPLOYER, data: deployCalldata(ZERO_SALT, factoryInitcode()), quiet: true })
  call({ label: 'deploy launcher (CREATE2, hook bits in the address)', from: OWNER, to: CREATE2_DEPLOYER, data: deployCalldata(salt, initcode), gas: true, check: (r) => (r.returnData.toLowerCase() === LAUNCHER.toLowerCase() ? undefined : `deployed at ${r.returnData}`) })
  launcher(OWNER, 'setAsset', [NATIVE, true], { quiet: true })
  launcher(OWNER, 'setAsset', [STABLE, true], { quiet: true })
}

interface LaunchOpts {
  assets?: Address[]
  weights?: number[]
  ticks?: number[]
  buys?: bigint[]
  mins?: bigint[]
  holdersBps?: number
  value?: bigint
  name?: string
  from?: Address
}
const TICK_N = startTick(TOKEN_USD, P, 18)
const TICK_S = startTick(TOKEN_USD, 1, D1)
function launchParams(o: LaunchOpts = {}) {
  return {
    name: o.name ?? NAME,
    symbol: SYMBOL,
    meta: '{"description":"test"}',
    creator: CREATOR,
    holdersBps: o.holdersBps ?? 8000,
    assets: o.assets ?? [NATIVE, STABLE],
    weightsBps: o.weights ?? [5000, 5000],
    startTicks: o.ticks ?? [TICK_N, TICK_S],
    buyAmounts: o.buys ?? [],
    minTokensOut: o.mins ?? [],
  }
}
const launch = (label: string, o: LaunchOpts = {}, expect?: string, extra: Partial<Call> = {}) =>
  launcher(o.from ?? CREATOR, 'launch', [launchParams(o)], { label, value: o.value ?? 0n, expect, gas: !expect, ...extra })

/** A swap through Uniswap's test router. side: buy or sell the index token; exact: which side is fixed. */
function swap(label: string, key: PoolKey, asset: Address, side: 'buy' | 'sell', exactIn: boolean, amount: bigint, from = TRADER, expect?: string) {
  const tokenIs0 = key.currency0.toLowerCase() === TOKEN.toLowerCase()
  const zeroForOne = side === 'buy' ? !tokenIs0 : tokenIs0
  const value = asset === NATIVE && side === 'buy' ? (exactIn ? amount : N(1000)) : 0n
  const data = fn(swapArt.abi, 'swap', [
    key,
    { zeroForOne, amountSpecified: exactIn ? -amount : amount, sqrtPriceLimitX96: zeroForOne ? 4295128740n : 1461446703485210103287273052203988822378723970341n },
    { takeClaims: false, settleUsingBurn: false },
    '0x',
  ])
  const a = asset === NATIVE ? 'n' : 's'
  call({
    label, from, to: SWAP_ROUTER, data, value, expect, gas: !expect,
    check: (r) => {
      const d = BigInt(r.returnData.slice(0, 66))
      const d0 = BigInt.asIntN(128, d >> 128n)
      const d1 = BigInt.asIntN(128, d)
      const [assetD, tokenD] = tokenIs0 ? [d1, d0] : [d0, d1]
      // the fee the hook should have taken, from what the trader paid or got
      if (side === 'buy') {
        if (!(tokenD > 0n && assetD < 0n)) return `buy moved ${tokenD} tokens and ${assetD} of the asset`
        if (exactIn) {
          lastFee = (amount * 100n) / 10_000n
          if (-assetD !== amount) return `paid ${-assetD}, asked to pay ${amount}`
        } else {
          if (tokenD !== amount) return `got ${tokenD} tokens, asked for ${amount}`
          // paid = in + 1% of in
          lastFee = solve(-assetD, 101n, (fee) => fee === ((-assetD - fee) * 100n) / 10_000n)
        }
      } else {
        if (!(tokenD < 0n && assetD > 0n)) return `sale moved ${tokenD} tokens and ${assetD} of the asset`
        if (exactIn) {
          if (-tokenD !== amount) return `sold ${-tokenD}, asked to sell ${amount}`
          // received = out - 1% of out
          lastFee = solve(assetD, 99n, (fee) => fee === ((assetD + fee) * 100n) / 10_000n)
        } else {
          if (assetD !== amount) return `got ${assetD}, asked for ${amount}`
          lastFee = (amount * 100n) / 10_000n
        }
      }
      return undefined
    },
  })
  // the launcher's Uniswap claims must have grown by exactly that fee
  if (!expect) call({
    label: `  fee kept as claims (1%)`, from: STRANGER, to: PM, data: fn(managerAbi as Abi, 'balanceOf', [LAUNCHER, idOf(asset)]),
    check: (r) => {
      const now = BigInt(r.returnData)
      const grew = now - claims[a]
      claims[a] = now
      return eq('claims grew by', grew, lastFee)
    },
  })
}

/** The fee that satisfies `ok`, near total/div. */
function solve(total: bigint, div: bigint, ok: (fee: bigint) => boolean): bigint {
  const guess = total / div
  for (let f = guess > 3n ? guess - 3n : 0n; f <= guess + 3n; f++) if (ok(f)) return f
  return -1n
}

function bookFee(a: 'n' | 's', fee: bigint, holdersGetIt: boolean) {
  const s = feeSplit(fee, 3000, 8000)
  protocol[a] += s.protocol
  creator[a] += s.creator + (holdersGetIt ? 0n : s.holders)
}

const nativeBalance = (label: string, who: Address, want: () => bigint, tol = 0n) =>
  call({ label, from: STRANGER, to: BALANCE_PROBE, data: pad(who, { size: 32 }), check: (r) => eq('native balance', BigInt(r.returnData), want(), tol) })
const tokenBalance = (label: string, token: Address, who: Address, want: (b: bigint) => string | undefined) =>
  call({ label, from: STRANGER, to: token, data: fn(erc20 as Abi, 'balanceOf', [who]), check: (r) => want(BigInt(r.returnData)) })
const approve = (from: Address, token: Address, spender: Address) =>
  call({ label: 'approve', from, to: token, data: fn(erc20 as Abi, 'approve', [spender, MAX]), quiet: true })

// ------------------------------------------------------------------ suites

let traderTokens = 0n
const RICH = 10n ** 24n

const suites: Suite[] = [
  define('launch: token, pools and locked liquidity', () => {
    deployed()
    launch('launch a $1M index of the gas coin and the stablecoin, 50/50')
    launcherView('index terms written once', 'getIndex', [0n], ([token, cr, fee, prot, hold, assets, eligible]) => {
      if (token.toLowerCase() !== TOKEN.toLowerCase()) return `token ${token}, predicted ${TOKEN}`
      if (cr.toLowerCase() !== CREATOR.toLowerCase()) return `creator ${cr}`
      if (fee !== 100 || prot !== 3000 || hold !== 8000) return `terms ${fee}/${prot}/${hold}`
      if (assets.length !== 2) return `${assets.length} assets`
      return eq('eligible supply', eligible, 0n)
    })
    tokenBalance('the pools hold the whole supply', TOKEN, PM, (b) => (SUPPLY - b < 10n ** 9n ? undefined : `pools hold ${b}`))
    tokenBalance('the launcher keeps only rounding dust', TOKEN, LAUNCHER, (b) => (b < 10n ** 9n ? undefined : `launcher holds ${b}`))
    view('token supply is fixed at 1 billion', TOKEN, tokenAbi, 'totalSupply', [], (v) => eq('supply', v, SUPPLY))
    launcherView('pool key of the gas-coin pool', 'poolKeyOf', [0n, 0n], (k) => (poolIdOf(k) === poolIdOf(KEY_N) ? undefined : 'key differs'))
    // the launch price: the asset per token, rounded up to the spacing in the token's favour
    const tickN = KEY_N.currency0 === NATIVE ? Math.floor(-TICK_N / SP) * SP : Math.ceil(TICK_N / SP) * SP
    view('gas-coin pool opens at the launch price', NET.addr.stateView, stateViewAbi as Abi, 'getSlot0', [poolIdOf(KEY_N)], ([, tick]) => (tick === tickN ? undefined : `tick ${tick}, want ${tickN}`))
    const sTokenIs0 = KEY_S.currency0.toLowerCase() === TOKEN.toLowerCase()
    const tickS = sTokenIs0 ? Math.ceil(TICK_S / SP) * SP : Math.floor(-TICK_S / SP) * SP
    view(`stablecoin pool opens at the launch price (token is currency${sTokenIs0 ? 0 : 1})`, NET.addr.stateView, stateViewAbi as Abi, 'getSlot0', [poolIdOf(KEY_S)], ([, tick]) => (tick === tickS ? undefined : `tick ${tick}, want ${tickS}`))
    approve(TRADER, STABLE, SWAP_ROUTER)
    swap('buy with $100 of the gas coin', KEY_N, NATIVE, 'buy', true, N(100))
    tokenBalance('the buyer got about $100 of tokens, less the 1% fee', TOKEN, TRADER, (b) => {
      traderTokens = b
      const usd = Number(b / 10n ** 18n) * TOKEN_USD
      return usd > 98 && usd < 99.1 ? undefined : `$${usd.toFixed(2)} of tokens`
    })
    launcherView('the only holder now counts for fee shares', 'getIndex', [0n], (v) => eq('eligible supply', v[6], traderTokens))
    // the first buy's holder share had no holder yet, so it went to the creator
    launcherView('fee split: protocol 30%, rest to the creator (no holders yet)', 'creatorClaimable', [0n], (v) => {
      bookFee('n', claims.n, false)
      return eq('creator', v[0], creator.n)
    })
    launcherView('protocol share booked', 'protocolOwed', [NATIVE], (v) => eq('protocol', v, protocol.n))
    swap('buy with $100 of the stablecoin', KEY_S, STABLE, 'buy', true, S(100))
    tokenBalance('price matches across pools (~$100 more of tokens)', TOKEN, TRADER, (b) => {
      const usd = Number((b - traderTokens) / 10n ** 18n) * TOKEN_USD
      return usd > 98 && usd < 99.1 ? undefined : `$${usd.toFixed(2)} of tokens`
    })
  }),

  define('trading in all four directions', () => {
    deployed()
    launch('launch', {}, undefined, { quiet: true })
    approve(TRADER, STABLE, SWAP_ROUTER)
    approve(TRADER, TOKEN, SWAP_ROUTER)
    swap('buy: exact $50 of the gas coin in', KEY_N, NATIVE, 'buy', true, N(50))
    swap('buy: exact 20,000 tokens out, paid in the gas coin', KEY_N, NATIVE, 'buy', false, T(20_000))
    swap('sell: exact 10,000 tokens in, for the gas coin', KEY_N, NATIVE, 'sell', true, T(10_000))
    swap('sell: tokens for exactly $5 of the gas coin out', KEY_N, NATIVE, 'sell', false, N(5))
    swap('buy: exact $50 of the stablecoin in', KEY_S, STABLE, 'buy', true, S(50))
    swap('buy: exact 20,000 tokens out, paid in the stablecoin', KEY_S, STABLE, 'buy', false, T(20_000))
    swap('sell: exact 10,000 tokens in, for the stablecoin', KEY_S, STABLE, 'sell', true, T(10_000))
    swap('sell: tokens for exactly $5 of the stablecoin out', KEY_S, STABLE, 'sell', false, S(5))
    swap('asking for more than the pool holds fails whole, fee and all', KEY_S, STABLE, 'sell', false, S(10_000), TRADER, 'PartialFill')
  }),

  define('holder shares, transfers and claims', () => {
    deployed()
    launch('launch', {}, undefined, { quiet: true })
    // holders share fees once 0.1% of the supply (1M tokens, $1,000 at launch) is held
    swap('trader buys $1,500 of tokens (first holder, over the 0.1% threshold)', KEY_N, NATIVE, 'buy', true, N(1500))
    let before = 0n
    swap('a second trader buys $100: its holder share goes to the first holder', KEY_N, NATIVE, 'buy', true, N(100), TRADER2)
    launcherView('the first holder can claim the whole holder share', 'claimable', [0n, TRADER], (v) => {
      const s = feeSplit(lastFee, 3000, 8000)
      // the first buy had no holder yet: its holder share went to the creator
      bookFee('n', claims.n - lastFee, false)
      bookFee('n', lastFee, true)
      before = v[0]
      return eq('claimable', v[0], s.holders, 1n)
    })
    call({ label: 'trader sends 500,000 of its ~1,485,000 tokens to another wallet', from: TRADER, to: TOKEN, data: fn(erc20 as Abi, 'transfer', [HOLDER2, T(500_000)]), gas: true })
    launcherView('what was earned before the transfer stays with the sender', 'claimable', [0n, TRADER], (v) => eq('claimable', v[0], before))
    launcherView('the receiver starts at zero', 'claimable', [0n, HOLDER2], (v) => eq('claimable', v[0], 0n))
    swap('second trader buys $50 more: three holders share the fee', KEY_N, NATIVE, 'buy', true, N(50), TRADER2)
    const shares: bigint[] = []
    launcherView('claimable: trader', 'claimable', [0n, TRADER], (v) => (shares.push(v[0]), undefined))
    launcherView('claimable: other wallet', 'claimable', [0n, HOLDER2], (v) => (shares.push(v[0]), undefined))
    launcherView('claimable: second trader; the three new shares add up to the holder share', 'claimable', [0n, TRADER2], (v) => {
      shares.push(v[0])
      const s = feeSplit(lastFee, 3000, 8000)
      bookFee('n', lastFee, true)
      return eq('sum of new shares', shares[0] - before + shares[1] + shares[2], s.holders, 3n)
    })
    let paid = 0n
    let held = 0n
    call({ label: 'trader balance before claiming', from: STRANGER, to: BALANCE_PROBE, data: pad(TRADER, { size: 32 }), quiet: true, check: (r) => ((held = BigInt(r.returnData)), undefined) })
    launcher(TRADER, 'claim', [0n], { label: 'trader claims', gas: true, check: (r) => ((paid = read(launcherAbi, 'claim', r.returnData)[0]), paid === shares[0] ? undefined : `paid ${paid}, claimable was ${shares[0]}`) })
    nativeBalance('the trader received its share in the gas coin', TRADER, () => held + paid)
    launcherView('nothing left to claim', 'claimable', [0n, TRADER], (v) => eq('claimable', v[0], 0n))
    launcher(STRANGER, 'claimCreator', [0n], { label: 'anyone can trigger the creator payout', gas: true })
    nativeBalance('the creator, not the caller, was paid', CREATOR, () => RICH + creator.n)
    launcher(STRANGER, 'claimProtocol', [NATIVE], { label: 'protocol payout to the treasury', gas: true })
    nativeBalance('the treasury was paid the protocol share', TREASURY, () => RICH + protocol.n)
    call({
      label: 'the launcher still holds every unclaimed share', from: STRANGER, to: PM, data: fn(managerAbi as Abi, 'balanceOf', [LAUNCHER, 0n]),
      check: (r) => {
        const left = BigInt(r.returnData)
        const owed = shares[1] + shares[2]
        return left >= owed && left - owed < 10n ? undefined : `claims ${left}, holders still owed ${owed}`
      },
    })
  }),

  define('dust bought right after launch earns nothing', () => {
    deployed()
    launch('launch', {}, undefined, { quiet: true })
    swap('a wallet buys 1 token right after launch', KEY_N, NATIVE, 'buy', false, T(1), HOLDER2)
    launcherView('1 token counts, under the 0.1% threshold', 'getIndex', [0n], (v) => eq('eligible supply', v[6], T(1)))
    swap('another wallet buys $100', KEY_N, NATIVE, 'buy', true, N(100))
    launcherView('the dust wallet gets no holder share', 'claimable', [0n, HOLDER2], (v) => eq('claimable', v[0], 0n))
    launcherView('the creator gets it, as with no holders', 'creatorClaimable', [0n], (v) => {
      bookFee('n', claims.n - lastFee, false)
      bookFee('n', lastFee, false)
      return eq('creator', v[0], creator.n)
    })
    let held = 0n
    swap('a third wallet buys $1,500: now over the threshold', KEY_N, NATIVE, 'buy', true, N(1500), TRADER2)
    launcherView('eligible supply', 'getIndex', [0n], (v) => ((held = v[6]), held > SUPPLY / 1000n ? undefined : `only ${held} held`))
    swap('the second wallet buys $100 more', KEY_N, NATIVE, 'buy', true, N(100))
    launcherView('the dust wallet earns only in proportion to its 1 token', 'claimable', [0n, HOLDER2], (v) => eq('claimable', v[0], (feeSplit(lastFee, 3000, 8000).holders * T(1)) / held, 1n))
  }),

  define('a seller gets no share of its own sell fee', () => {
    deployed()
    launch('launch', {}, undefined, { quiet: true })
    approve(TRADER, TOKEN, SWAP_ROUTER)
    swap('trader buys $2,000', KEY_N, NATIVE, 'buy', true, N(2000))
    swap('another holder buys $1,000', KEY_N, NATIVE, 'buy', true, N(1000), HOLDER2)
    let owed = 0n
    let bt = 0n
    let bh = 0n
    launcherView('the trader earned the second buy\'s holder share', 'claimable', [0n, TRADER], (v) => ((owed = v[0]), eq('claimable', v[0], feeSplit(lastFee, 3000, 8000).holders, 1n)))
    tokenBalance('trader balance', TOKEN, TRADER, (b) => ((bt = b), undefined))
    tokenBalance('other holder balance', TOKEN, HOLDER2, (b) => ((bh = b), undefined))
    let pending = 0n
    swap('trader sells 1,500,000 tokens for the gas coin', KEY_N, NATIVE, 'sell', true, T(1_500_000))
    launcherView('same block: the seller earns nothing from its own sell', 'claimable', [0n, TRADER], (v) => ((pending = feeSplit(lastFee, 3000, 8000).holders), eq('claimable', v[0], owed)))
    launcherView('same block: nor does the other holder yet', 'claimable', [0n, HOLDER2], (v) => eq('claimable', v[0], 0n))
    call({ label: 'the seller moves 1 token in the same block, to force a payout', from: TRADER, to: TOKEN, data: fn(erc20 as Abi, 'transfer', [STRANGER, T(1)]) })
    launcherView('still nothing: the share waits for a later second', 'claimable', [0n, TRADER], (v) => eq('claimable', v[0], owed))
    nextBlock()
    const all = () => bt - T(1_500_000) - T(1) + bh + T(1)
    launcherView('next block, 2 s later: the seller shares only by what it still holds', 'claimable', [0n, TRADER], (v) => eq('claimable', v[0], owed + (pending * (bt - T(1_500_000) - T(1))) / all(), 2n))
    launcherView('next block: the other holder by what it holds', 'claimable', [0n, HOLDER2], (v) => eq('claimable', v[0], (pending * bh) / all(), 2n))
    let paid = 0n
    launcher(HOLDER2, 'claim', [0n], { label: 'the other holder claims (shares the pot out on chain)', gas: true, check: (r) => ((paid = read(launcherAbi, 'claim', r.returnData)[0]), eq('paid', paid, (pending * bh) / all(), 2n)) })
    launcherView('the seller\'s share is the same after the payout', 'claimable', [0n, TRADER], (v) => eq('claimable', v[0], owed + (pending * (bt - T(1_500_000) - T(1))) / all(), 2n))
  }),

  define('guards', () => {
    deployed(true)
    launcher(STRANGER, 'setAsset', [STRANGER, true], { label: 'a stranger reviews an asset', expect: 'NotOwner' })
    launch('one asset', { assets: [NATIVE], weights: [10000], ticks: [TICK_N] }, 'AssetCount')
    launch('weights that do not add to 100%', { weights: [6000, 3000] }, 'WeightsNotFull')
    launch('a weight under 5%', { weights: [9700, 300] }, 'WeightTooSmall')
    launch('the same asset twice', { assets: [STABLE, STABLE], ticks: [TICK_S, TICK_S] }, 'DuplicateAsset')
    launch('an asset nobody reviewed', { assets: [NATIVE, NET.addr.weth], ticks: [TICK_N, TICK_N] }, 'AssetNotAllowed')
    launch('a first buy without the coins for it', { buys: [N(10), 0n], mins: [0n, 0n] }, 'WrongValue')
    launch('a holders share over 100%', { holdersBps: 10_001 }, 'BadShare')
    launch('launch', {}, undefined, { quiet: true })
    call({ label: 'someone else opens a pool on the launcher hook', from: STRANGER, to: PM, data: fn(managerAbi as Abi, 'initialize', [{ ...KEY_N, tickSpacing: 60 }, 79228162514264337593543950336n]), expect: 'NotLauncher' })
    const lp = (label: string, delta: bigint, expect: string) =>
      call({ label, from: STRANGER, to: LP_ROUTER, value: N(1), data: fn(lpArt.abi, 'modifyLiquidity', [KEY_N, { tickLower: -887200, tickUpper: 887200, liquidityDelta: delta, salt: ZERO_SALT }, '0x']), expect })
    lp('someone else adds liquidity to an index pool', 10n ** 12n, 'NotLauncher')
    lp('anyone removes the locked liquidity', -(10n ** 12n), 'LiquidityLocked')
    launcher(STRANGER, 'onTransfer', [STRANGER, TRADER, 1n], { label: 'a stranger fakes a token transfer', expect: 'NotToken' })
    launcher(STRANGER, 'beforeSwap', [STRANGER, KEY_N, { zeroForOne: true, amountSpecified: -1n, sqrtPriceLimitX96: 0n }, '0x'], { label: 'a stranger calls the swap hook', expect: 'NotPoolManager' })
    launcher(OWNER, 'setTerms', [300, 3000, 0n], { label: 'owner sets a fee over the 2% cap', expect: 'BadTerms' })
    launcher(OWNER, 'setTerms', [100, 6000, 0n], { label: 'owner sets a protocol share over the 50% cap', expect: 'BadTerms' })
    launcher(OWNER, 'pauseLaunches', [true], { label: 'owner pauses new launches' })
    launch('launch while paused', { name: 'Second' }, 'Paused')
    swap('trading goes on while launches are paused', KEY_N, NATIVE, 'buy', true, N(10))
  }),

  define('first buy at launch and the creation fee', () => {
    deployed()
    const fee = N(5)
    launcher(OWNER, 'setTerms', [100, 3000, fee], { label: 'owner sets a $5 creation fee' })
    approve(CREATOR, STABLE, LAUNCHER)
    const buys = [N(50), S(50)]
    launch('first buy asking for more tokens than it gets', { buys, mins: [T(100_000_000), 0n], value: fee + N(50) }, 'BuyTooSmall')
    launch('launch without the creation fee', { buys, mins: [0n, 0n], value: N(50) }, 'WrongValue')
    launch('launch with a $50 + $50 first buy', { buys, mins: [T(40_000), T(40_000)], value: fee + N(50) })
    tokenBalance('the creator holds the first buy (~$99 of tokens)', TOKEN, CREATOR, (b) => {
      traderTokens = b
      const usd = Number(b / 10n ** 18n) * TOKEN_USD
      return usd > 97 && usd < 99.1 ? undefined : `$${usd.toFixed(2)} of tokens`
    })
    launcherView('and counts as a holder', 'getIndex', [0n], (v) => eq('eligible supply', v[6], traderTokens))
    // the first buy pays the same 1% as any other buy; no holders yet, so the holder share goes to the creator
    launcherView('the first buys paid the 1% fee (creator share)', 'creatorClaimable', [0n], (v) => {
      const cut = (x: bigint) => x / 100n - (x / 100n) * 3000n / 10000n
      return eq('creator native', v[0], cut(buys[0])) ?? eq('creator stable', v[1], cut(buys[1]))
    })
    launcherView('and the protocol share', 'protocolOwed', [STABLE], (v) => eq('protocol stable', v, (buys[1] / 100n) * 3000n / 10000n))
    nativeBalance('the treasury got the creation fee', TREASURY, () => RICH + fee)
    tokenBalance('the pools still hold the rest of the supply', TOKEN, PM, (b) => eq('pool tokens', b + traderTokens, SUPPLY, 10n ** 9n))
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
const rich = toHex(RICH)
const stateOverrides = {
  [OWNER]: { balance: rich },
  [TREASURY]: { balance: rich },
  [CREATOR]: { balance: rich },
  [TRADER]: { balance: rich },
  [TRADER2]: { balance: rich },
  [HOLDER2]: { balance: rich },
  [STRANGER]: { balance: rich },
  [BALANCE_PROBE]: { code: '0x6000353160005260206000f3' as Hex },
  [STABLE]: { stateDiff: { [slot(CREATOR)]: pad(toHex(S(1_000_000))), [slot(TRADER)]: pad(toHex(S(1_000_000))), [slot(TRADER2)]: pad(toHex(S(1_000_000))) } },
}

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

console.log(`${NET.name}: PoolManager ${PM}, stablecoin ${STABLE}`)
console.log(`launcher ${LAUNCHER} (flags 0x${(0x2acc).toString(16)}), salt mined in ${mineMs} ms; factory ${FACTORY}; index token ${TOKEN}; fork of block ${head.number}`)

let fails = 0
let steps = 0
const gas = new Map<string, number>()
for (const s of suites) {
  if (s.calls.length > MAX_CALLS) throw new Error(`suite "${s.name}" has ${s.calls.length} calls; the RPC takes ${MAX_CALLS}`)
  const blocks = Math.max(...s.calls.map((c) => c.block ?? 0)) + 1
  const out = await simulate(Array.from({ length: blocks }, (_, b) => ({
    blockOverrides: { time: toHex(head.timestamp + 1n + BigInt(b) * 2n), number: toHex(head.number + 1n + BigInt(b)) },
    ...(b === 0 ? { stateOverrides } : {}),
    calls: s.calls.filter((c) => (c.block ?? 0) === b).map((c) => ({ from: c.from, to: c.to, data: c.data, value: toHex(c.value ?? 0n), gas: toHex(15_000_000n) })),
  })))
  // each call's result, by its block and its place in that block
  const seen = new Map<number, number>()
  const resultOf = (c: Call) => {
    const b = c.block ?? 0
    const j = seen.get(b) ?? 0
    seen.set(b, j + 1)
    return out[b]?.calls[j]
  }
  // the test's books restart with each suite, and checks run in order
  claims = { n: 0n, s: 0n }
  protocol = { n: 0n, s: 0n }
  creator = { n: 0n, s: 0n }
  console.log(`\n■ ${s.name}`)
  s.calls.forEach((c) => {
    const r = resultOf(c)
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
        problem = `could not read the result: ${(e as Error).message.split('\n')[0]}`
      }
    }
    steps++
    if (problem) fails++
    if (c.gas && r?.status === '0x1' && !gas.has(c.label)) gas.set(c.label, Number(r.gasUsed))
    if (c.quiet && !problem) return
    const note = c.expect && !problem ? ` → ${c.expect}` : ''
    console.log(`  ${problem ? 'FAIL' : 'ok  '} ${c.label}${note}${problem ? `  ← ${problem}` : ''}`)
  })
  await new Promise((r) => setTimeout(r, 1_500))
}

console.log(`\ngas used:`)
for (const [k, v] of gas) console.log(`  ${k}: ${v.toLocaleString()}`)
console.log(fails ? `\n${fails} of ${steps} steps FAILED` : `\nall ${steps} steps passed across ${suites.length} suites`)
process.exit(fails ? 1 : 0)
