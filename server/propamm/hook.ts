// The prop AMM hook on chain: its compiled artifact, the CREATE2 address mining that puts the
// hook's permission bits in its address, the pool key, and price conversions.
import { readFileSync } from 'node:fs'
import { concat, encodeAbiParameters, encodeDeployData, getCreate2Address, keccak256, pad, toHex, type Abi, type Address, type Hex } from 'viem'

const artifact = JSON.parse(readFileSync(new URL('../../contracts/out/BellowsPropAMM.json', import.meta.url), 'utf8')) as {
  abi: Abi
  bytecode: Hex
}
export const hookAbi = artifact.abi
export const hookBytecode = artifact.bytecode

/** Arachnid's deterministic deployer, present on both chains: calldata is salt ++ initcode. */
export const CREATE2_DEPLOYER: Address = '0x4e59b44847b379578588920cA78FbF26c0B4956C'
/** beforeInitialize | beforeAddLiquidity | beforeSwap | beforeSwapReturnDelta (v4-core Hooks.sol). */
export const HOOK_FLAGS = (1 << 13) | (1 << 11) | (1 << 7) | (1 << 3)
const FLAG_MASK = (1 << 14) - 1
export const Q96 = 1n << 96n
export const NATIVE: Address = '0x0000000000000000000000000000000000000000'

export function hookInitcode(poolManager: Address, owner: Address, operator: Address): Hex {
  return encodeDeployData({ abi: hookAbi, bytecode: hookBytecode, args: [poolManager, owner, operator] })
}

/** Finds a salt whose CREATE2 address carries exactly the hook's permission bits. */
export function mineSalt(initcode: Hex, start = 0n): { salt: Hex; address: Address } {
  const codeHash = keccak256(initcode)
  for (let i = start; ; i++) {
    const salt = pad(toHex(i), { size: 32 })
    const address = getCreate2Address({ from: CREATE2_DEPLOYER, salt, bytecodeHash: codeHash })
    if ((Number(BigInt(address) & BigInt(FLAG_MASK))) === HOOK_FLAGS) return { salt, address }
  }
}

/** Calldata for the deployer: salt followed by initcode. */
export const deployCalldata = (salt: Hex, initcode: Hex) => concat([salt, initcode])

export interface PoolKey {
  currency0: Address
  currency1: Address
  fee: number
  tickSpacing: number
  hooks: Address
}

/** The hook's pool: native coin against the chain's dollar stablecoin. The curve is never used,
 *  so the fee is zero and the tick spacing is the smallest. */
export const poolKey = (hook: Address, stable: Address): PoolKey => ({ currency0: NATIVE, currency1: stable, fee: 0, tickSpacing: 1, hooks: hook })

export const poolIdOf = (k: PoolKey) =>
  keccak256(
    encodeAbiParameters(
      [{ type: 'address' }, { type: 'address' }, { type: 'uint24' }, { type: 'int24' }, { type: 'address' }],
      [k.currency0, k.currency1, k.fee, k.tickSpacing, k.hooks],
    ),
  )

/** Dollars per whole native coin to the hook's price: stable raw units per native raw unit × 2^96. */
export function usdToPriceX96(usd: number, nativeDecimals: number, stableDecimals: number): bigint {
  const micro = BigInt(Math.round(usd * 1e9))
  return (micro * 10n ** BigInt(stableDecimals) * Q96) / (10n ** BigInt(nativeDecimals) * 1_000_000_000n)
}

export function priceX96ToUsd(priceX96: bigint, nativeDecimals: number, stableDecimals: number): number {
  const scaled = (priceX96 * 10n ** BigInt(nativeDecimals) * 1_000_000_000n) / (Q96 * 10n ** BigInt(stableDecimals))
  return Number(scaled) / 1e9
}

function isqrt(n: bigint): bigint {
  if (n < 2n) return n
  let x = BigInt(Math.floor(Math.sqrt(Number(n))))
  while (x * x > n) x--
  while ((x + 1n) * (x + 1n) <= n) x++
  return x
}

/** The pool's (unused) curve price, set at initialize to match the quote. */
export const sqrtPriceX96Of = (priceX96: bigint) => isqrt(priceX96 << 96n)

/** What the hook pays, mirroring BellowsPropAMM._fill exactly (rounding included). */
export function fill(q: { priceX96: bigint; bidBps: number; askBps: number }, zeroForOne: boolean, amountSpecified: bigint) {
  const exactIn = amountSpecified < 0n
  const specified = exactIn ? -amountSpecified : amountSpecified
  const ceilDiv = (a: bigint, b: bigint) => (a + b - 1n) / b
  if (zeroForOne) {
    const bid = (q.priceX96 * BigInt(10_000 - q.bidBps)) / 10_000n
    return exactIn ? { amountIn: specified, amountOut: (specified * bid) / Q96 } : { amountIn: ceilDiv(specified * Q96, bid), amountOut: specified }
  }
  const ask = ceilDiv(q.priceX96 * BigInt(10_000 + q.askBps), 10_000n)
  return exactIn ? { amountIn: specified, amountOut: (specified * Q96) / ask } : { amountIn: ceilDiv(specified * ask, Q96), amountOut: specified }
}
