// Calldata for the index launchpad: launching an index, buying and selling an index token through
// Uniswap's Universal Router, and claiming fees. Pure functions (no wallet, no network), so the
// server's tests build exactly the transactions the site sends.
import { encodeAbiParameters, encodeFunctionData, parseAbi, toHex, type Address, type Hex } from 'viem'
import { getChain, type ChainId } from './chains'

export const NATIVE: Address = '0x0000000000000000000000000000000000000000'

export const launcherAbi = parseAbi([
  'struct LaunchParams { string name; string symbol; string meta; address creator; uint16 holdersBps; address[] assets; uint16[] weightsBps; int24[] startTicks; uint256[] buyAmounts; uint256[] minTokensOut; }',
  'function launch(LaunchParams p) payable returns (uint256 id, address token)',
  'function claim(uint256 id) returns (uint256[] amounts)',
  'function claimCreator(uint256 id) returns (uint256[] amounts)',
  'function claimable(uint256 id, address account) view returns (uint256[])',
  'function creatorClaimable(uint256 id) view returns (uint256[])',
  'function indexCount() view returns (uint256)',
])

export interface Tx {
  to: Address
  data: Hex
  value: bigint
  label: string
}

export interface PoolKey {
  currency0: Address
  currency1: Address
  fee: number
  tickSpacing: number
  hooks: Address
}

export interface LaunchInput {
  name: string
  symbol: string
  about: string
  creator: Address
  holdersBps: number
  assets: Address[]
  weightsBps: number[]
  startTicks: number[]
  /** Optional first buy in each pool (raw asset units) and the least tokens each must give. */
  buyAmounts: bigint[]
  minTokensOut: bigint[]
}

/** The launch itself. `value` is the creation fee plus any first buy paid in the gas coin. */
export function launchTx(launcher: Address, p: LaunchInput, creationFee: bigint): Tx {
  const buys = p.buyAmounts.some((x) => x > 0n)
  const nativeBuy = p.assets.reduce((s, a, k) => (a === NATIVE ? s + (p.buyAmounts[k] ?? 0n) : s), 0n)
  return {
    to: launcher,
    value: creationFee + nativeBuy,
    label: `Launch $${p.symbol}`,
    data: encodeFunctionData({
      abi: launcherAbi,
      functionName: 'launch',
      args: [
        {
          name: p.name,
          symbol: p.symbol,
          meta: p.about,
          creator: p.creator,
          holdersBps: p.holdersBps,
          assets: p.assets,
          weightsBps: p.weightsBps,
          startTicks: p.startTicks,
          buyAmounts: buys ? p.buyAmounts : [],
          minTokensOut: buys ? p.minTokensOut : [],
        },
      ],
    }),
  }
}

export const claimTx = (launcher: Address, id: number, symbol: string): Tx => ({
  to: launcher,
  value: 0n,
  label: `Claim your $${symbol} fee share`,
  data: encodeFunctionData({ abi: launcherAbi, functionName: 'claim', args: [BigInt(id)] }),
})

export const claimCreatorTx = (launcher: Address, id: number, symbol: string): Tx => ({
  to: launcher,
  value: 0n,
  label: `Pay out the $${symbol} creator share`,
  data: encodeFunctionData({ abi: launcherAbi, functionName: 'claimCreator', args: [BigInt(id)] }),
})

// ---------- trading through the Universal Router ----------

const POOL_KEY = {
  type: 'tuple',
  components: [
    { name: 'currency0', type: 'address' },
    { name: 'currency1', type: 'address' },
    { name: 'fee', type: 'uint24' },
    { name: 'tickSpacing', type: 'int24' },
    { name: 'hooks', type: 'address' },
  ],
} as const
// v4-periphery actions and the router's V4_SWAP command
const SWAP_EXACT_IN_SINGLE = 0x06
const SETTLE_ALL = 0x0c
const TAKE_ALL = 0x0f
const V4_SWAP = 0x10
const routerAbi = parseAbi(['function execute(bytes commands, bytes[] inputs, uint256 deadline) payable'])

/** Universal Router 2.1.x: the single-swap struct carries minHopPriceX36 (0 = no limit). */
function exactInSingle(key: PoolKey, zeroForOne: boolean, amountIn: bigint, minOut: bigint): Hex {
  return encodeAbiParameters(
    [
      {
        type: 'tuple',
        components: [
          { name: 'poolKey', ...POOL_KEY },
          { name: 'zeroForOne', type: 'bool' },
          { name: 'amountIn', type: 'uint128' },
          { name: 'amountOutMinimum', type: 'uint128' },
          { name: 'minHopPriceX36', type: 'uint256' },
          { name: 'hookData', type: 'bytes' },
        ],
      },
    ],
    [{ poolKey: { ...key }, zeroForOne, amountIn, amountOutMinimum: minOut, minHopPriceX36: 0n, hookData: '0x' }],
  )
}

const curAmt = (c: Address, n: bigint) => encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], [c, n])

/**
 * An exact-input trade in one index pool. A buy pays `amountIn` of the asset for at least `minOut`
 * tokens; a sell pays `amountIn` tokens for at least `minOut` of the asset. The hook's 1% comes off
 * the asset side, and is already in the quote.
 */
export function tradeTx(chain: ChainId, key: PoolKey, tokenIs0: boolean, side: 'buy' | 'sell', amountIn: bigint, minOut: bigint, symbol: string, deadlineSec = 1200): Tx {
  const zeroForOne = side === 'buy' ? !tokenIs0 : tokenIs0
  const cin = zeroForOne ? key.currency0 : key.currency1
  const cout = zeroForOne ? key.currency1 : key.currency0
  const actions = toHex(new Uint8Array([SWAP_EXACT_IN_SINGLE, SETTLE_ALL, TAKE_ALL]))
  const input = encodeAbiParameters([{ type: 'bytes' }, { type: 'bytes[]' }], [actions, [exactInSingle(key, zeroForOne, amountIn, minOut), curAmt(cin, amountIn), curAmt(cout, minOut)]])
  const deadline = BigInt(Math.floor(Date.now() / 1000) + deadlineSec)
  return {
    to: getChain(chain).v4.universalRouter as Address,
    value: cin === NATIVE ? amountIn : 0n,
    label: side === 'buy' ? `Buy $${symbol}` : `Sell $${symbol}`,
    data: encodeFunctionData({ abi: routerAbi, functionName: 'execute', args: [toHex(new Uint8Array([V4_SWAP])), [input], deadline] }),
  }
}
