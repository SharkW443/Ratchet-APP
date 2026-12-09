// The chain this agent process runs on (CHAIN): clients, contract addresses and ABIs.
// Addresses come from Uniswap's own deployment list (@uniswap/sdk-core and
// @uniswap/universal-router-sdk) and were checked on chain for bytecode.
import { createPublicClient, createWalletClient, defineChain, http, parseAbi, type Address, type Hex } from 'viem'
import { privateKeyToAccount, type PrivateKeyAccount } from 'viem/accounts'
import { CONFIG, type ChainKey } from './config.ts'

interface Net {
  id: number
  name: string
  /** Gas coin; launch pools pair against it. */
  native: string
  nativeName: string
  rpc: string
  explorer: string
  addr: {
    poolManager: Address
    positionManager: Address
    stateView: Address
    v4Quoter: Address
    universalRouter: Address
    permit2: Address
    /** Wrapped native coin (WETH on Robinhood Chain, WHYPE on Elysium). */
    weth: Address
    /** The dollar stablecoin the native price is read against. */
    stable: Address
  }
  /** Fee tiers of the hookless native pools the agent trades. */
  launchFees: number[]
  /** Native/USD from the Uniswap v3 wrapped-native/stable pools that hold liquidity. */
  usd: { v3Factory: Address; stableDecimals: number; fees: number[]; min: number; max: number }
}

const NETS: Record<ChainKey, Net> = {
  robinhood: {
    id: 4663,
    name: 'Robinhood Chain',
    native: 'ETH',
    nativeName: 'Ether',
    rpc: 'https://rpc.mainnet.chain.robinhood.com',
    explorer: 'https://robinhoodchain.blockscout.com',
    addr: {
      poolManager: '0x8366a39cc670b4001a1121b8f6a443a643e40951',
      positionManager: '0x58daec3116aae6d93017baaea7749052e8a04fa7',
      stateView: '0xf3334192d15450cdd385c8b70e03f9a6bd9e673b',
      v4Quoter: '0x8dc178efb8111bb0973dd9d722ebeff267c98f94',
      universalRouter: '0x8876789976decbfcbbbe364623c63652db8c0904',
      permit2: '0x000000000022D473030F116dDEE9F6B43aC78BA3',
      weth: '0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73',
      stable: '0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168',
    },
    launchFees: [10_000],
    usd: { v3Factory: '0x1f7d7550b1b028f7571e69a784071f0205fd2efa', stableDecimals: 6, fees: [100, 500, 3000], min: 300, max: 50_000 },
  },
  // Kinetiq's Elysium (Arbitrum Orbit, gas in HYPE). Universal Router 2.1.2.
  elysium: {
    id: 99901,
    name: 'Elysium',
    native: 'HYPE',
    nativeName: 'HYPE',
    rpc: 'https://rpc.elysium.kinetiq.xyz',
    explorer: 'https://elyscan.live',
    addr: {
      poolManager: '0xE2e105d3F7209A9DA11f83cCf3E7398a753823F1',
      positionManager: '0x1d1C51b9d07fD27d36412A2b66CC23D19Eb3E518',
      stateView: '0x27eD73aE0652fdCf71d6793412A7525f32bE9dfE',
      v4Quoter: '0x379F556c5a748BD7Cc9baF0F7A344094Ac1814f5',
      universalRouter: '0xA13f7611115752DEB2B13813BDDE16A5073e4b45',
      permit2: '0x000000000022D473030F116dDEE9F6B43aC78BA3',
      weth: '0xbA876237B0F021A6c6D852d6c26E107997cC5E81',
      stable: '0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65',
    },
    launchFees: [5_000, 10_000],
    usd: { v3Factory: '0x1707327F626496A7b5b3872e7E4d2879Df7d7a9f', stableDecimals: 6, fees: [100, 500, 3000, 10_000], min: 1, max: 10_000 },
  },
}

export const NET = NETS[CONFIG.chain]
export const RPC_URL = CONFIG.rpcUrl || NET.rpc

export const chainDef = defineChain({
  id: NET.id,
  name: NET.name,
  nativeCurrency: { name: NET.nativeName, symbol: NET.native, decimals: 18 },
  rpcUrls: { default: { http: [RPC_URL] } },
  contracts: { multicall3: { address: '0xcA11bde05977b3631167028862bE2a173976CA11' } },
})

/** Contract addresses in lower case: logs and receipts come back lower-cased, and several checks
 *  compare against them (a checksummed address never matched on Elysium). */
export const ADDR = Object.fromEntries(Object.entries(NET.addr).map(([k, v]) => [k, v.toLowerCase()])) as typeof NET.addr

export const ETH: Address = '0x0000000000000000000000000000000000000000'
export const DEAD: Address = '0x000000000000000000000000000000000000dEaD'
export const ZERO_HOOKS: Address = ETH

// Public RPCs rate-limit hard. Every request goes through a small limiter (RPC_RPS per
// second) and a 429 backs off and retries instead of failing the tick.
let nextSlot = 0
let backoffUntil = 0
const gap = 1000 / Math.max(1, CONFIG.rpcRps)
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const RATE_LIMITED = /rate limit|too many requests/i
async function limitedFetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  for (let attempt = 0; ; attempt++) {
    const now = Date.now()
    const at = Math.max(now, nextSlot, backoffUntil)
    nextSlot = at + gap
    if (at > now) await sleep(at - now)
    const res = await fetch(input, init)
    if (attempt >= 6) return res
    // Some providers (Conduit) answer a rate limit with HTTP 200 and a JSON-RPC error. Reads are
    // retried after the backoff; a batch carrying a transaction is not, so nothing is sent twice.
    const limited = res.status === 429 || (res.ok && !String(init?.body ?? '').includes('eth_sendRawTransaction') && RATE_LIMITED.test(await res.clone().text()))
    if (!limited) return res
    backoffUntil = Date.now() + Math.min(20_000, 500 * 2 ** attempt)
  }
}

export const transport = http(RPC_URL, { batch: { batchSize: 10, wait: 20 }, retryCount: 4, retryDelay: 400, timeout: 30_000, fetchFn: limitedFetch })
export const pub = createPublicClient({ chain: chainDef, transport, batch: { multicall: { batchSize: 32_768, wait: 20 } } })
// Owner actions (server/propamm/admin.ts, server/indexes/admin.ts) are rare and must not wait
// behind a slow tick's queue: their own unbatched client, with a longer timeout. They send signed
// raw transactions, so a retry re-sends the same transaction and can never send a second one.
// A rate limit is waited out for about a minute: the request was refused, so asking again is safe.
async function adminFetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  for (let wait = 1000; ; wait *= 2) {
    const res = await fetch(input, init)
    const limited = res.status === 429 || (res.ok && RATE_LIMITED.test(await res.clone().text()))
    if (!limited || wait > 32_000) return res
    await sleep(Math.min(30_000, Number(res.headers.get('retry-after')) * 1000 || wait))
  }
}
export const adminPub = createPublicClient({ chain: chainDef, transport: http(RPC_URL, { retryCount: 3, retryDelay: 1500, timeout: 150_000, fetchFn: adminFetch }) })

let account: PrivateKeyAccount | undefined
let problem: string | null = null
try {
  // wallets export the key with or without 0x; accept both
  const k = CONFIG.privateKey.replace(/^0x/i, '')
  if (/^[0-9a-fA-F]{40}$/.test(k)) problem = 'the private key variable holds a wallet address (40 hex characters), not its private key (64)'
  else if (k) account = privateKeyToAccount(`0x${k}` as Hex)
} catch {
  problem = 'the private key variable is not a valid private key (expected 64 hex characters)'
}
if (problem) console.error(`[agent] ${problem}; running without a wallet`)
else if (account && CONFIG.treasuryAddress && account.address.toLowerCase() !== CONFIG.treasuryAddress.toLowerCase()) {
  // paper mode keeps running, but say it now rather than only when live mode is refused
  problem = `the private key opens ${account.address}, not TREASURY_ADDRESS ${CONFIG.treasuryAddress}`
  console.error(`[agent] ${problem}`)
}
/** Why the configured key could not be used, shown on the dashboard. Never contains the key. */
export const keyProblem = problem
export const treasury = account
export const wallet = account ? createWalletClient({ chain: chainDef, transport, account }) : undefined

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

export const explorerTx = (hash: string) => `${NET.explorer}/tx/${hash}`
