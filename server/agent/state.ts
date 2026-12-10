// The agent's memory, saved as one JSON file (Railway: put DATA_DIR on a volume).
// bigints are stored as decimal strings.
import { mkdirSync, readFileSync, renameSync, writeFileSync, copyFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Address, Hex } from 'viem'
import type { FactorKey, Gates, Signals } from '../../src/lib/policy.ts'
import { CONFIG } from './config.ts'

export interface Bucket { t: number; p: number; v: number; n: number; b: number }
export interface SwapRec { id: string; t: number; side: 'buy' | 'sell'; eth: number; tokens: number; trader: string }

export interface Checks {
  at: number
  codeClean: boolean
  noMint: boolean
  canSell: boolean
  taxPct: number
  lpSafe: boolean
  lpNote: string
  owner: string
  proxy: boolean
  notes: string[]
  holders: number
  holderGrowth: number
  top10: number
  buyers24h: number
  sellers24h: number
}

export interface PoolRec {
  id: Hex
  token: Address
  fee: number
  tickSpacing: number
  createdBlock: string
  createdAt: number
  creator: string
  symbol: string
  name: string
  decimals: number
  totalSupply: string
  sqrtP: string
  tick: number
  liquidity: string
  /** Token price in ETH. */
  price: number
  buckets: Bucket[]
  swaps: SwapRec[]
  liqAdded: string
  liqRemoved: string
  removals: number
  /** Net liquidity per range ("tickLower:tickUpper"), rebuilt from every ModifyLiquidity since the pool opened. Our own positions excluded. */
  ranges: Record<string, string>
  liqNet: string
  liqPeak: string
  rugged: boolean
  status: 'watch' | 'entered' | 'dropped'
  evaluations: number
  evaluatedAt?: number
  firstVerdictAt?: number
  verdict?: 'entered' | 'rejected'
  reason?: string
  signals?: Signals
  gates?: Gates
  factors?: Record<FactorKey, number>
  score?: number
  checks?: Checks
  positionId?: string
  review?: { approve: boolean; thesis: string; concerns: string; model: string; at: number }
  /** An established pool from the Ratchet Picks, not a launch: no launch gates or rug checks. */
  pick?: boolean
}

export interface Nft {
  tokenId?: string
  tickLower: number
  tickUpper: number
  liquidity: string
  fg0: string
  fg1: string
  /** Amount of token (raw) the NFT holds when it is all token. */
  tokensFull: string
  filledAt?: number
  outEth?: number
  outUsd?: number
}

export interface PosEvent { t: number; kind: 'open' | 'fill' | 'rebalance' | 'collect' | 'exit'; text: string; tx?: string }

export interface PosRec {
  id: string
  poolId: Hex
  token: Address
  symbol: string
  decimals: number
  strategy: 'upOnly' | 'range'
  status: 'active' | 'exited'
  paper: boolean
  openedAt: number
  closedAt?: number
  nfts: Nft[]
  entryPriceEth: number
  ethUsdAtEntry: number
  depositedEth: number
  depositedUsd: number
  base: { tokens: number; eth: number }
  realizedEth: number
  realizedUsd: number
  /** Fees collected, valued when collected. */
  collectedUsd: number
  collectedEth: number
  /** Fee tokens collected but not yet sold (raw). */
  feeTokens: string
  /** Principal tokens outside the LP (rounding left from the buy, dust from fills), sold at exit. */
  spareTokens: string
  pendingUsd: number
  feesUsd: number
  scoreAtEntry: number
  score: number
  thesis: string
  outSince?: number
  outAbove?: boolean
  lastReview: number
  rebalances: number
  /** Ratchet Pick positions: the replayed range they follow (server/pools/strategy.ts). */
  pick?: PickPlan
  exitReason?: string
  exitValueUsd?: number
  exitValueEth?: number
  events: PosEvent[]
  txs: string[]
}

export interface PickPlan {
  pair: string
  specId: string
  label: string
  /** Half width of the range as a fraction of the price. */
  width: number
  /** Re-centre after this long out of range; null = never. */
  rebalanceAfterSec: number | null
  /** The replay's median gain over holding, % a day, when chosen. */
  edgePct: number
}

export interface BuybackRec { id: string; t: number; eth: number; usd: number; ratchet: number; price: number; positions: number; tx: string; paper: boolean }
export interface EventRec { id: string; t: number; kind: 'enter' | 'create' | 'launch' | 'fill' | 'rebalance' | 'exit' | 'buyback' | 'reject'; title: string; detail: string; tokenId?: string; positionId?: string; tx?: string }

export interface AgentState {
  version: 1
  /** Mode and wallet these books belong to; a change starts new books. */
  mode?: 'paper' | 'live'
  wallet?: string
  startedAt: number
  cursor: string
  ethUsd: number
  ethUsdPool?: Hex
  pools: Record<string, PoolRec>
  positions: Record<string, PosRec>
  positionOrder: string[]
  events: EventRec[]
  buybacks: BuybackRec[]
  feeHours: Record<number, number>
  counters: { scanned: number; candidates: number; rejectedByGate: number; rejectedByScore: number; rejectedByLiquidity: number; rejectedByCapacity: number }
  rugList: string[]
  /** Paper ETH balance (dry mode) in wei; in live mode the wallet balance is read instead. */
  paperEth: string
  /** Fee ETH (wei) waiting for a RATCHET buyback. */
  feeEth: string
  startUsd: number
  paused: boolean
  lastCollect: number
  lastBuyback: number
  ratchet?: { address: string; poolId?: Hex; c0: string; c1: string; fee: number; tickSpacing: number; hooks: string; decimals: number; supply: number; burned: number; price: number; history: { t: number; p: number; burned: number }[] }
  seq: number
  cycle: number
  lastError?: string
}

const file = () => join(CONFIG.dataDir, 'agent-state.json')

export function loadState(): AgentState | undefined {
  try {
    return migrate(JSON.parse(readFileSync(file(), 'utf8')))
  } catch {
    return undefined
  }
}

/** Books saved while the project was called Bellows name the token's fields `bellows`. */
function migrate(s: AgentState & { bellows?: AgentState['ratchet'] }): AgentState {
  if (s.bellows && !s.ratchet) s.ratchet = s.bellows
  delete s.bellows
  for (const b of s.buybacks ?? []) {
    const old = b as BuybackRec & { bellows?: number }
    if (old.bellows !== undefined && old.ratchet === undefined) old.ratchet = old.bellows
    delete old.bellows
  }
  return s
}

/** Keep a copy of the current state file next to it, under a new name. */
export function archiveState(tag: string) {
  try {
    copyFileSync(file(), join(CONFIG.dataDir, `agent-state.${tag}.json`))
  } catch {
    // nothing saved yet
  }
}

export function saveState(s: AgentState) {
  mkdirSync(CONFIG.dataDir, { recursive: true })
  const tmp = file() + '.tmp'
  writeFileSync(tmp, JSON.stringify(s))
  renameSync(tmp, file())
}

export function freshState(): AgentState {
  return {
    version: 1,
    startedAt: Date.now(),
    cursor: '0',
    ethUsd: 0,
    pools: {},
    positions: {},
    positionOrder: [],
    events: [],
    buybacks: [],
    feeHours: {},
    counters: { scanned: 0, candidates: 0, rejectedByGate: 0, rejectedByScore: 0, rejectedByLiquidity: 0, rejectedByCapacity: 0 },
    rugList: [],
    paperEth: '0',
    feeEth: '0',
    startUsd: 0,
    paused: CONFIG.pausedAtBoot,
    lastCollect: Date.now(),
    lastBuyback: Date.now(),
    seq: 0,
    cycle: 0,
  }
}
