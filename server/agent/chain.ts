// Robinhood Chain: clients, contract addresses and ABIs.
// Addresses come from Uniswap's own deployment list (@uniswap/sdk-core and
// @uniswap/universal-router-sdk) and were checked on chain for bytecode.
import { createPublicClient, createWalletClient, defineChain, http, parseAbi, type Address, type Hex } from 'viem'
import { privateKeyToAccount, type PrivateKeyAccount } from 'viem/accounts'
import { CONFIG } from './config.ts'

export const robinhood = defineChain({
  id: 4663,
  name: 'Robinhood Chain',
  nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
  rpcUrls: { default: { http: [CONFIG.rpcUrl] } },
  contracts: { multicall3: { address: '0xcA11bde05977b3631167028862bE2a173976CA11' } },
})

export const ADDR = {
  poolManager: '0x8366a39cc670b4001a1121b8f6a443a643e40951',
  positionManager: '0x58daec3116aae6d93017baaea7749052e8a04fa7',
  stateView: '0xf3334192d15450cdd385c8b70e03f9a6bd9e673b',
  v4Quoter: '0x8dc178efb8111bb0973dd9d722ebeff267c98f94',
  universalRouter: '0x8876789976decbfcbbbe364623c63652db8c0904',
  permit2: '0x000000000022D473030F116dDEE9F6B43aC78BA3',
  weth: '0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73',
  usdg: '0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168',
} as const satisfies Record<string, Address>

export const ETH: Address = '0x0000000000000000000000000000000000000000'
export const DEAD: Address = '0x000000000000000000000000000000000000dEaD'
export const ZERO_HOOKS: Address = ETH

// Public RPCs rate-limit hard. Every request goes through a small limiter (RPC_RPS per
// second) and a 429 backs off and retries instead of failing the tick.
let nextSlot = 0
let backoffUntil = 0
const gap = 1000 / Math.max(1, CONFIG.rpcRps)
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
async function limitedFetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  for (let attempt = 0; ; attempt++) {
    const now = Date.now()
    const at = Math.max(now, nextSlot, backoffUntil)
    nextSlot = at + gap
    if (at > now) await sleep(at - now)
    const res = await fetch(input, init)
    if (res.status !== 429 || attempt >= 6) return res
    backoffUntil = Date.now() + Math.min(20_000, 500 * 2 ** attempt)
  }
}

export const transport = http(CONFIG.rpcUrl, { batch: { batchSize: 10, wait: 20 }, retryCount: 4, retryDelay: 400, timeout: 30_000, fetchFn: limitedFetch })
export const pub = createPublicClient({ chain: robinhood, transport, batch: { multicall: { batchSize: 32_768, wait: 20 } } })

let account: PrivateKeyAccount | undefined
try {
  if (CONFIG.privateKey) account = privateKeyToAccount(CONFIG.privateKey as Hex)
} catch {
  console.error('[agent] TREASURY_PRIVATE_KEY is not a valid private key; running watch-only')
}
export const treasury = account
export const wallet = account ? createWalletClient({ chain: robinhood, transport, account }) : undefined

export const erc20Abi = parseAbi([
  'function name() view returns (string)',
  'function symbol() view returns (string)',
  'function decimals() view returns (uint8)',
  'function totalSupply() view returns (uint256)',
  'function balanceOf(address) view returns (uint256)',
  'function allowance(address owner, address spender) view returns (uint256)',
  'function approve(address spender, uint256 amount) returns (bool)',
  'function transfer(address to, uint256 amount) returns (bool)',
  'function owner() view returns (address)',
  'event Transfer(address indexed from, address indexed to, uint256 value)',
])

export const permit2Abi = parseAbi([
  'function approve(address token, address spender, uint160 amount, uint48 expiration)',
  'function allowance(address user, address token, address spender) view returns (uint160 amount, uint48 expiration, uint48 nonce)',
])

export const stateViewAbi = parseAbi([
  'function getSlot0(bytes32 poolId) view returns (uint160 sqrtPriceX96, int24 tick, uint24 protocolFee, uint24 lpFee)',
  'function getLiquidity(bytes32 poolId) view returns (uint128)',
  'function getPositionInfo(bytes32 poolId, address owner, int24 tickLower, int24 tickUpper, bytes32 salt) view returns (uint128 liquidity, uint256 feeGrowthInside0LastX128, uint256 feeGrowthInside1LastX128)',
  'function getFeeGrowthInside(bytes32 poolId, int24 tickLower, int24 tickUpper) view returns (uint256 feeGrowthInside0X128, uint256 feeGrowthInside1X128)',
])

export const positionManagerAbi = parseAbi([
  'function modifyLiquidities(bytes unlockData, uint256 deadline) payable',
  'function nextTokenId() view returns (uint256)',
  'function getPositionLiquidity(uint256 tokenId) view returns (uint128)',
  'function ownerOf(uint256 tokenId) view returns (address)',
  'event Transfer(address indexed from, address indexed to, uint256 indexed id)',
])

export const routerAbi = parseAbi(['function execute(bytes commands, bytes[] inputs, uint256 deadline) payable'])

export const quoterAbi = parseAbi([
  'struct PoolKey { address currency0; address currency1; uint24 fee; int24 tickSpacing; address hooks; }',
  'struct QuoteExactSingleParams { PoolKey poolKey; bool zeroForOne; uint128 exactAmount; bytes hookData; }',
  'function quoteExactInputSingle(QuoteExactSingleParams params) returns (uint256 amountOut, uint256 gasEstimate)',
])

export const poolManagerEvents = parseAbi([
  'event Initialize(bytes32 indexed id, address indexed currency0, address indexed currency1, uint24 fee, int24 tickSpacing, address hooks, uint160 sqrtPriceX96, int24 tick)',
  'event Swap(bytes32 indexed id, address indexed sender, int128 amount0, int128 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick, uint24 fee)',
  'event ModifyLiquidity(bytes32 indexed id, address indexed sender, int24 tickLower, int24 tickUpper, int256 liquidityDelta, bytes32 salt)',
])

export const explorerTx = (hash: string) => `https://robinhoodchain.blockscout.com/tx/${hash}`
