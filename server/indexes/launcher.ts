// The index launchpad contracts on chain: compiled artifacts, the CREATE2 addresses (the launcher
// is also a Uniswap v4 hook, so its address must carry its permission bits), and the address an
// index token will get.
import { readFileSync } from 'node:fs'
import { concat, encodeAbiParameters, encodeDeployData, getCreate2Address, keccak256, pad, toHex, type Abi, type Address, type Hex } from 'viem'
import { INDEX_TICK_SPACING } from '../../src/lib/indexMath.ts'

const art = (name: string) => JSON.parse(readFileSync(new URL(`../../contracts/out/${name}.json`, import.meta.url), 'utf8')) as { abi: Abi; bytecode: Hex }
const launcherArt = art('BellowsIndexLauncher')
const tokenArt = art('BellowsIndexToken')
const factoryArt = art('BellowsIndexTokenFactory')

export const launcherAbi = launcherArt.abi
export const tokenAbi = tokenArt.abi
export const factoryAbi = factoryArt.abi

/** Arachnid's deterministic deployer, present on both chains: calldata is salt ++ initcode. */
export const CREATE2_DEPLOYER: Address = '0x4e59b44847b379578588920cA78FbF26c0B4956C'
export const ZERO_SALT = pad('0x00', { size: 32 })
export const NATIVE: Address = '0x0000000000000000000000000000000000000000'
export const SUPPLY = 1_000_000_000n * 10n ** 18n

/** beforeInitialize | beforeAddLiquidity | beforeRemoveLiquidity | beforeSwap | afterSwap |
 *  beforeSwapReturnDelta | afterSwapReturnDelta (v4-core Hooks.sol). */
export const INDEX_FLAGS = (1 << 13) | (1 << 11) | (1 << 9) | (1 << 7) | (1 << 6) | (1 << 3) | (1 << 2)
const FLAG_MASK = (1 << 14) - 1

export const factoryInitcode = (): Hex => factoryArt.bytecode
export const factoryAddress = (): Address => getCreate2Address({ from: CREATE2_DEPLOYER, salt: ZERO_SALT, bytecodeHash: keccak256(factoryInitcode()) })

export const launcherInitcode = (poolManager: Address, factory: Address, owner: Address, treasury: Address): Hex =>
  encodeDeployData({ abi: launcherAbi, bytecode: launcherArt.bytecode, args: [poolManager, factory, owner, treasury] })

/** A salt whose CREATE2 address carries exactly the launcher's hook permission bits. */
export function mineLauncherSalt(initcode: Hex, start = 0n): { salt: Hex; address: Address } {
  const codeHash = keccak256(initcode)
  for (let i = start; ; i++) {
    const salt = pad(toHex(i), { size: 32 })
    const address = getCreate2Address({ from: CREATE2_DEPLOYER, salt, bytecodeHash: codeHash })
    if (Number(BigInt(address) & BigInt(FLAG_MASK)) === INDEX_FLAGS) return { salt, address }
  }
}

export const deployCalldata = (salt: Hex, initcode: Hex) => concat([salt, initcode])

/** Where index `id`, launched by `caller`, puts its token. */
export function tokenAddress(launcher: Address, factory: Address, id: bigint, caller: Address, name: string, symbol: string): Address {
  const inner = keccak256(encodeAbiParameters([{ type: 'uint256' }, { type: 'address' }], [id, caller]))
  const salt = keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'bytes32' }], [launcher, inner]))
  const initcode = encodeDeployData({ abi: tokenAbi, bytecode: tokenArt.bytecode, args: [name, symbol, launcher, SUPPLY] })
  return getCreate2Address({ from: factory, salt, bytecodeHash: keccak256(initcode) })
}

export interface PoolKey {
  currency0: Address
  currency1: Address
  fee: number
  tickSpacing: number
  hooks: Address
}

/** The pool of an index token against one asset. */
export function indexPoolKey(launcher: Address, token: Address, asset: Address): PoolKey {
  const tokenIs0 = BigInt(token) < BigInt(asset)
  return { currency0: tokenIs0 ? token : asset, currency1: tokenIs0 ? asset : token, fee: 0, tickSpacing: INDEX_TICK_SPACING, hooks: launcher }
}

export const poolIdOf = (k: PoolKey) =>
  keccak256(
    encodeAbiParameters(
      [{ type: 'address' }, { type: 'address' }, { type: 'uint24' }, { type: 'int24' }, { type: 'address' }],
      [k.currency0, k.currency1, k.fee, k.tickSpacing, k.hooks],
    ),
  )

const planCache = new Map<string, { factory: Address; initcode: Hex; salt: Hex; address: Address }>()

/** The launcher a treasury deploys on a chain (owner and fee treasury: the treasury wallet). Its
 *  address follows from the chain's PoolManager and the treasury alone, so the site can find it. */
export function plannedLauncher(poolManager: Address, treasury: Address) {
  const k = `${poolManager}:${treasury}`.toLowerCase()
  let p = planCache.get(k)
  if (!p) {
    const factory = factoryAddress()
    const initcode = launcherInitcode(poolManager, factory, treasury, treasury)
    p = { factory, initcode, ...mineLauncherSalt(initcode) }
    planCache.set(k, p)
  }
  return p
}
