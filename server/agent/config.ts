// Everything the operator sets lives in environment variables (Railway → Variables).
// Secrets (the treasury key, the Anthropic key, the admin token) are never logged or sent to the browser.
const env = process.env
const num = (v: string | undefined, d: number) => {
  const n = Number(v)
  return v !== undefined && v !== '' && Number.isFinite(n) ? n : d
}
const addr = (v: string | undefined) => (v && /^0x[0-9a-fA-F]{40}$/.test(v.trim()) ? (v.trim() as `0x${string}`) : undefined)

export const CONFIG = {
  rpcUrl: env.RPC_URL || 'https://rpc.mainnet.chain.robinhood.com',
  /** Requests per second to the RPC. The public endpoint allows little; a paid RPC can take 25+. */
  rpcRps: num(env.RPC_RPS, 8),
  privateKey: (env.TREASURY_PRIVATE_KEY || '').trim(),
  /** Expected treasury address. When set, live mode refuses to start with a key for any other wallet. */
  treasuryAddress: addr(env.TREASURY_ADDRESS),
  /** 'live' sends transactions. Anything else simulates every transaction and sends nothing. */
  live: env.AGENT_MODE === 'live',
  /** Hard cap on capital in open positions, at cost. */
  maxTotalUsd: num(env.MAX_TOTAL_USD, 2_000),
  /** Hard cap per position, at cost. */
  maxPositionUsd: num(env.MAX_POSITION_USD, 250),
  minPositionUsd: num(env.MIN_POSITION_USD, 20),
  /** ETH always left in the wallet for gas. */
  gasReserveEth: num(env.GAS_RESERVE_ETH, 0.002),
  maxSlippagePct: num(env.MAX_SLIPPAGE_PCT, 3),
  ratchAddress: addr(env.RATCH_ADDRESS),
  /** Optional: the RATCH pool id, if it should not be discovered automatically. */
  ratchPoolId: env.RATCH_POOL_ID && /^0x[0-9a-fA-F]{64}$/.test(env.RATCH_POOL_ID) ? (env.RATCH_POOL_ID as `0x${string}`) : undefined,
  buybackMinEth: num(env.BUYBACK_MIN_ETH, 0.002),
  buybackEveryHours: num(env.BUYBACK_EVERY_HOURS, 4),
  adminToken: env.ADMIN_TOKEN || '',
  dataDir: env.DATA_DIR || './data',
  pausedAtBoot: env.PAUSED === 'true' || env.PAUSED === '1',
  /** Hours of history read at first boot. */
  backfillHours: num(env.BACKFILL_HOURS, 6),
  /** Ask Claude to review each entry. When the key is set and the review fails, the entry waits. */
  review: Boolean(env.ANTHROPIC_API_KEY),
  tickMs: num(env.TICK_MS, 15_000),
  /** Allow two-sided ranges (they buy the token with half the size). Up-only launch ranges are always on. */
  enableRange: env.ENABLE_RANGE !== 'false',
}

export type Config = typeof CONFIG
