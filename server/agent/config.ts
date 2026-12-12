// Everything the operator sets lives in environment variables (Railway → Variables).
// Secrets (the treasury key, the Anthropic key, the admin token) are never logged or sent to the browser.
//
// One agent process runs per chain (CHAIN=robinhood or CHAIN=elysium). A variable can be set
// for one chain with a suffix (MAX_TOTAL_USD_ELYSIUM) or for both without one (MAX_TOTAL_USD).
import { RATCHET_ADDRESS } from '../../src/lib/token.ts'
import { join } from 'node:path'

const env = process.env
const num = (v: string | undefined, d: number) => {
  const n = Number(v)
  return v !== undefined && v !== '' && Number.isFinite(n) ? n : d
}
const addr = (v: string | undefined) => (v && /^0x[0-9a-fA-F]{40}$/.test(v.trim()) ? (v.trim() as `0x${string}`) : undefined)

export type ChainKey = 'robinhood' | 'elysium'
const chain: ChainKey = env.CHAIN === 'elysium' ? 'elysium' : 'robinhood'
/** The chain $RATCHET trades on; buybacks run there only. */
/** RATCHET_CHAIN, RATCHET_ADDRESS and RATCHET_POOL_ID; the earlier BELLOWS_* names are still read. */
const tokenEnv = (name: string) => env['RATCHET_' + name] || env['BELLOWS_' + name] || undefined
const ratchetChain: ChainKey = tokenEnv('CHAIN') === 'elysium' ? 'elysium' : 'robinhood'
const suffix = '_' + chain.toUpperCase()
/** This chain's value if set, else the shared one. */
const pick = (name: string) => env[name + suffix] ?? env[name]
const onRatchetChain = chain === ratchetChain

export const CONFIG = {
  chain,
  ratchetChain,
  /** RPC_URL_ROBINHOOD / RPC_URL_ELYSIUM; the bare RPC_URL is read for Robinhood Chain only. */
  rpcUrl: env['RPC_URL' + suffix] || (chain === 'robinhood' ? env.RPC_URL : undefined) || '',
  /** Requests per second to the RPC. Public endpoints allow little; a paid RPC can take 25+. */
  rpcRps: num(pick('RPC_RPS'), 8),
  /** TREASURY_PRIVATE_KEY_ROBINHOOD / _ELYSIUM for a wallet per chain; the bare name serves both. */
  privateKey: (pick('TREASURY_PRIVATE_KEY') || '').trim(),
  /** Expected treasury address. When set, live mode refuses to start with a key for any other wallet. */
  treasuryAddress: addr(pick('TREASURY_ADDRESS')),
  /** 'live' sends transactions. Anything else simulates every transaction and sends nothing. */
  live: pick('AGENT_MODE') === 'live',
  /** Hard cap on capital in open positions on this chain, at cost. */
  maxTotalUsd: num(pick('MAX_TOTAL_USD'), 2_000),
  /** Hard cap per position, at cost. */
  maxPositionUsd: num(pick('MAX_POSITION_USD'), 250),
  minPositionUsd: num(pick('MIN_POSITION_USD'), chain === 'robinhood' ? 10 : 20),
  /** Native coin always left in the wallet for gas (ETH on Robinhood Chain, HYPE on Elysium). */
  gasReserveEth: num(pick('GAS_RESERVE'), chain === 'elysium' ? 0.05 : 0.002),
  maxSlippagePct: num(pick('MAX_SLIPPAGE_PCT'), 3),
  /** $RATCHET (src/lib/token.ts); RATCHET_ADDRESS overrides it. */
  ratchetAddress: onRatchetChain ? (addr(tokenEnv('ADDRESS')) ?? RATCHET_ADDRESS) : undefined,
  /** Optional: the RATCHET pool id, if it should not be discovered automatically. */
  ratchetPoolId: onRatchetChain && /^0x[0-9a-fA-F]{64}$/.test(tokenEnv('POOL_ID') ?? '') ? (tokenEnv('POOL_ID') as `0x${string}`) : undefined,
  buybackMinEth: num(env.BUYBACK_MIN_ETH, 0.002),
  buybackEveryHours: num(env.BUYBACK_EVERY_HOURS, 4),
  /** A buyback sends no more than this much below the quote it was sized on, or reverts. */
  buybackSlippagePct: num(env.BUYBACK_SLIPPAGE_PCT, 1),
  /** Each buyback is sized so it moves the price at most this much; the rest waits for the next try. */
  buybackMaxImpactPct: num(env.BUYBACK_MAX_IMPACT_PCT, 1),
  /** No buyback while the price is this much above the median of its last six hourly readings. */
  buybackMaxSpikePct: num(env.BUYBACK_MAX_SPIKE_PCT, 10),
  /** The automatic burn-all (server/hub.ts): once what waits to be burned on every chain together, the
   *  figure the home page shows, is MORE than this many dollars, every part that can be burned is
   *  collected, set aside and burned. 0 switches it off. The owner chose $3 on 12 December 2026. */
  burnAllUsd: num(env.BURN_ALL_USD, 3),
  /** The smallest collect, fee-token sale or USDG change a burn-all sends, so its gas stays a few
   *  percent of what it moves (a $RATCHET market-making collect costs about $0.006-0.007 in gas). */
  burnAllStepMinUsd: 0.25,
  /** A burn-all whose buyback keeps being refused by the spike check goes ahead after this many hours
   *  of refusals in a row (an ordinary buyback is never capped). */
  burnAllSpikeCapHours: 6,
  /** Elysium: fees cross to Robinhood Chain through Relay once the fee vault holds at least this many
   *  dollars (about 3.5% all-in at $1, more below it). */
  bridgeMinUsd: num(env.BRIDGE_MIN_USD, 1),
  /** Elysium: the burn-all bridges the fee vault by itself. AUTO_BRIDGE=off stops it (the owner can also
   *  stop it with the bridgeOff admin action, which is kept across restarts). */
  autoBridge: env.AUTO_BRIDGE !== 'off',
  adminToken: env.ADMIN_TOKEN || '',
  /** Each chain keeps its books in its own folder. */
  dataDir: join(env.DATA_DIR || './data', chain),
  pausedAtBoot: pick('PAUSED') === 'true' || pick('PAUSED') === '1',
  /** Hours of history read at first boot. */
  backfillHours: num(pick('BACKFILL_HOURS'), 6),
  /** Ask Claude to review each entry. When the key is set and the review fails, the entry waits. */
  review: Boolean(env.ANTHROPIC_API_KEY),
  tickMs: num(pick('TICK_MS'), 15_000),
  /** Allow two-sided ranges (they buy the token with half the size). Up-only launch ranges are always on. */
  enableRange: pick('ENABLE_RANGE') !== 'false',
  /** Provide liquidity to the Ratchet Picks whose replay of real swaps beats holding (AGENT_PICKS=off stops new ones). */
  picks: pick('AGENT_PICKS') !== 'off',
  startUsd: num(pick('TREASURY_START_USD'), 0),
  /** Dollar picks (server/agent/dollarPicks.ts): Ratchet Picks with no native coin in the pool, such as
   *  SPY/USDG, held with the treasury's dollars. DOLLAR_PICKS=off stops new ones. */
  dollarPicks: pick('DOLLAR_PICKS') !== 'off',
  /** Most dollars in one dollar pick; the per-position cap above also applies. */
  dollarPickMaxUsd: num(pick('DOLLAR_PICKS_MAX_USD'), 250),
  /** Share of the treasury always kept in the native coin (gas, the operator, new launches); only
   *  the native coin above it may be changed into dollars for a dollar pick. */
  dollarKeepNativePct: num(pick('DOLLAR_PICKS_KEEP_NATIVE_PCT'), 30),
}

export type Config = typeof CONFIG
