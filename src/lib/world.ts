// The agent's world as the dashboard sees it: what the server sends from /api/state
// (server/agent/view.ts builds it per chain from live chain data; server/hub.ts merges them), plus the helpers
// that value positions from it. Prices are USD per token.

import type { ChainId } from './chains'
import type { FactorKey, Gates, Signals } from './policy'
import { inRange, positionAmounts } from './univ3'

export const DAY = 86_400_000
export const HOUR = 3_600_000

export interface PricePoint {
  t: number
  p: number
  /** USD volume traded in the pool during the step that ended at t. */
  v: number
}

export interface Token {
  id: string
  symbol: string
  name: string
  chain: ChainId
  address: string
  deployer: string
  launchedAt: number
  discoveredAt: number
  artSeed: number
  price: number
  history: PricePoint[]
  signals: Signals
  gates: Gates
  factors: Record<FactorKey, number>
  score: number
  verdict: 'entered' | 'rejected'
  reason: string
  positionId?: string
  /** Launch liquidity pulled from the pool. */
  rugged?: boolean
  /** Hard checks read from the chain (contract, sell simulation, liquidity lock, holders). */
  checks?: TokenChecks
  /** Claude's review of the entry, when one ran. */
  review?: { approve: boolean; thesis: string; concerns: string; model: string; at: number }
}

export interface PositionEvent {
  t: number
  kind: 'open' | 'fill' | 'rebalance' | 'collect' | 'exit'
  text: string
  tx?: string
}

export interface TokenChecks {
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

export interface Swap {
  id: string
  t: number
  side: 'buy' | 'sell'
  usd: number
  tokens: number
  trader: string
}

export type Strategy = 'range' | 'upOnly'

export const STRATEGY_LABEL: Record<Strategy, string> = { range: 'Two-sided range', upOnly: 'Up-only range' }

/** One slice of an up-only range. Holds tokens below `lo`, quote above `hi`. */
export interface Rung {
  lo: number
  hi: number
  L: number
  tokens: number
  filledAt?: number
  outUsd?: number
}

export interface Venue {
  kind: 'join' | 'create'
  /** Best new pair the agent found, whether or not it chose it. */
  pair?: string
  joinApr: number
  createApr?: number
  routedShare?: number
}

export interface Position {
  id: string
  tokenId: string
  chain: ChainId
  dex: string
  strategy: Strategy
  /** 'join': the token's existing pool. 'create': a pair that did not exist until the agent opened it. */
  kind: 'join' | 'create'
  /** A Ratchet Pick: an established pool, in the range a replay of its real swaps chose. */
  pick?: { pair: string; label: string; rebalanceAfterSec: number | null; edgePct: number }
  /** Asset on the other side of the pool, e.g. ETH or USDC. */
  pair: string
  poolAddress: string
  /** Share of the token's total volume that trades through this pool. */
  volShare: number
  /** Liquidity from other LPs in this pool, in USD. */
  rivalLiq: number
  /** What the agent compared when it chose the pool. */
  venue: Venue
  feeTier: number
  openedAt: number
  closedAt?: number
  status: 'active' | 'exited'
  scoreAtEntry: number
  score: number
  thesis: string
  depositedUsd: number
  /** Two-sided range: liquidity and bounds. Up-only: L is 0 and lo/hi span all rungs. */
  L: number
  lo: number
  hi: number
  rungs: Rung[]
  entryPrice: number
  /** Amounts at the last (re)open, for the comparison with holding. */
  base: { token: number; usd: number }
  /** Quote withdrawn from filled rungs, already back in the treasury. */
  realizedUsd: number
  feesUsd: number
  pendingUsd: number
  collectedUsd: number
  outSince?: number
  /** Which side the price left the range on. */
  outAbove?: boolean
  lastReview: number
  rebalances: number
  exitValueUsd?: number
  exitReason?: string
  events: PositionEvent[]
  swaps: Swap[]
  /** Paper position: simulated against live chain state, no funds moved. */
  paper?: boolean
  txs?: string[]
}

export interface Buyback {
  id: string
  t: number
  usd: number
  ratchet: number
  price: number
  positions: number
  tx: string
  /** A paper buyback: nothing was bought or burned on chain. */
  paper?: boolean
}

export type EventKind = 'enter' | 'create' | 'launch' | 'fill' | 'rebalance' | 'exit' | 'buyback' | 'reject'

export interface AgentEvent {
  id: string
  t: number
  kind: EventKind
  title: string
  detail: string
  chain?: ChainId
  tokenId?: string
  positionId?: string
  tx?: string
}

export interface LiveInfo {
  chain: ChainId
  chainName: string
  /** Gas coin: ETH or HYPE. */
  native: string
  explorer: string
  /** $RATCHET trades on this chain; on the others fees wait for the bridge. */
  ratchetChain: boolean
  /** Every chain's own status, when more than one runs. */
  chains?: LiveInfo[]
  mode: 'live' | 'paper'
  paused: boolean
  wallet: string | null
  walletEth: number
  /** Wrapped native coin and stablecoin in the treasury, counted in its idle value. */
  walletWrapped?: number
  walletStable?: number
  ethUsd: number
  /** Fees waiting for the next RATCHET buyback. */
  feeVaultEth: number
  feeVaultUsd: number
  /** The vault buys $RATCHET once it holds this much of the gas coin. */
  buybackMinEth?: number
  paperEth: number
  caps: { totalUsd: number; positionUsd: number }
  ratchetAddress: string | null
  ratchetPool: string | null
  review: boolean
  lastTickAt: number
  lastTickMs: number
  lastError: string | null
  /** Why live mode was asked for but refused (the agent then runs in paper mode). */
  liveBlocked: string | null
  /** Tokens the agent could not sell yet and keeps trying to (see sweepLeftovers in server/agent/agent.ts). */
  leftovers?: { symbol: string; since: number; tries: number; lastError: string | null }[]
  unsettled?: { hash: string; label: string; at: number }[]
  reconcile?: string | null
  cursor: string
  watching: number
}

export interface World {
  now: number
  startedAt: number
  tokens: Record<string, Token>
  /** Ids of entered tokens and the most recent rejected ones, oldest first. */
  tokenOrder: string[]
  positions: Record<string, Position>
  positionOrder: string[]
  buybacks: Buyback[]
  events: AgentEvent[]
  /** picksUsd: the dollar picks' positions (server/agent/dollarPicks.ts), outside the wallet.
   *  ownLpUsd: Phase 1's live agent-managed own liquidity (server/ownlp/manager.ts), outside the wallet. */
  treasury: { startUsd: number; idleUsd: number; picksUsd?: number; ratchetLpUsd?: number; ownLpUsd?: number }
  ratchet: { supply0: number; burned: number; price: number; L: number; history: { t: number; p: number; burned: number }[] }
  /** Fees earned per hour bucket (key: hour index since epoch). */
  feeHours: Record<number, number>
  scanned: number
  candidates: number
  rejectedByGate: number
  rejectedByScore: number
  rejectedByLiquidity: number
  /** Qualified, but turned away by the position count, reserve or chain cap. */
  rejectedByCapacity: number
  /** New pairs evaluated (tokens with volume routing to an asset they had no pool with). */
  pairsChecked: number
  lastCollect: number
  cycle: number
  seq: number
  /** Agent status from the server; absent until the first state arrives. */
  live?: LiveInfo
  /** The prop AMM on each chain, as the server sends it; only its mode and its hook's coins are read here.
   *  parked: with quoting off (Phase 1), the coins kept in the hook for Phase 2. */
  propamm?: { chain: string; mode?: string; inventory?: { totalUsd?: number } | null; parked?: { totalUsd?: number } | null; ownLp?: OwnLpView | null; ratchetLp?: RatchetLpFees | null }[]
  /** What the multisig holds on each chain: coins sent to it before they go into the prop AMM. */
  multisig?: { chain: string; native: number; stable: number; usd: number | null; at: number }[]
  /** Ratchet Picks with no native coin in the pool, held in dollars, per chain. */
  dollarPicks?: DollarPicksView[]
}

/** The fee figures of the treasury's market making in $RATCHET's own pool (server/propamm/ratchetLp.ts). */
export interface RatchetLpFees {
  /** Every fee it earned, collected or not: the $RATCHET half (burned as it comes) and the ETH half. */
  feesUsd?: number
  /** The ETH half of the collected fees, in dollars. */
  feesEthUsd?: number
  /** ETH fees already set aside for the burn, when the server reports it. */
  toBurnUsd?: number
  /** ETH fees collected and not yet set aside, when the server reports it. */
  ethFeesWaitingUsd?: number
  position?: { status?: string; owedUsd?: number } | null
}

/** One position of Phase 1, agent-managed own liquidity (server/ownlp/manager.ts). */
export interface OwnLpRow {
  id: string
  entryId: string
  pair: string
  pool: string
  venue: 'v3' | 'v4'
  feePct: number
  category: 'stock' | 'crypto' | 'ratchet'
  /** Paper: marked on the pool's real price and fees, nothing sent. */
  paper: boolean
  status: 'active' | 'paused' | 'closed'
  depositUsd: number
  worthUsd: number
  feesUsd: number
  gasUsd: number
  ilUsd: number
  swapCostUsd: number
  netVsHoldUsd: number
  netUsd: number
  perDay: { feesUsd: number; gasUsd: number; ilUsd: number; netUsd: number; netAprPct: number }
  inRange: boolean | null
  outSince: number | null
  rangeLoUsd: number | null
  rangeHiUsd: number | null
  priceUsd: number | null
  halfWidthPct: number | null
  rebalances: number
  openedAt: number
  closedAt: number | null
  why: string | null
  tokenId: string | null
  txs: string[]
  log: { t: number; text: string; tx?: string }[]
}

export interface OwnLpView {
  chain: string
  mode: 'off' | 'paper' | 'live'
  live: boolean
  status: string
  reason: string
  error: string | null
  startedAt: number
  toBurnUsd: number
  entries: { id: string; pair: string; pool: string; venue: string; feePct: number; capUsd: number; halfWidthPct: number; create: boolean; paperOnly: boolean; approved: boolean; approvedLive: boolean; note: string | null; waiting?: string | null }[]
  alerts: { t: number; text: string }[]
  positions: OwnLpRow[]
}

export interface DollarPickRow {
  id: string
  pair: string
  symbol: string
  status: 'active' | 'exited'
  range: string
  openedAt: number
  closedAt: number | null
  exitReason: string | null
  depositUsd: number
  worthUsd: number
  feesUsd: number
  gasUsd: number
  pnlUsd: number
  vsHoldUsd: number | null
  inRange: boolean | null
  price: number | null
  lo: number | null
  hi: number | null
  rebalances: number
  edgePct: number
  txs: string[]
  log: { t: number; text: string; tx?: string }[]
}

export interface DollarPicksView {
  chain: string
  status: 'off' | 'watching' | 'working'
  reason: string
  error: string | null
  maxUsd: number
  keepNativePct: number
  stopLossPct: number
  picksAt: number
  picks: { pair: string; verdict: string; confidence: string; label: string | null; edgePct: number | null; beatHold: number; days: number; wanted: boolean }[]
  valueUsd: number
  feesUsd: number
  startedAt: number
  toBurnUsd: number
  leftovers: { symbol: string; tries: number; lastError: string | null }[]
  positions: DollarPickRow[]
}


export function positionValue(pos: Position, token: Token) {
  if (pos.status === 'exited') return pos.exitValueUsd ?? 0
  if (pos.strategy === 'upOnly') {
    let v = 0
    for (const r of pos.rungs) if (!r.filledAt) v += positionAmounts(r.L, token.price, r.lo, r.hi).value
    return v
  }
  return positionAmounts(pos.L, token.price, pos.lo, pos.hi).value
}

export const positionWorth = (pos: Position, token: Token) => positionValue(pos, token) + pos.realizedUsd

/** Gain or loss on the principal, fees excluded (they all go to the burn). */
export const positionPnl = (pos: Position, token: Token) => positionWorth(pos, token) - pos.depositedUsd

/** What the starting amounts would be worth today had they been held instead. */

export function hodlValue(pos: Position, token: Token) {
  return pos.base.token * token.price + pos.base.usd
}

export function currentApr(pos: Position, token: Token) {
  const value = positionValue(pos, token)
  if (value <= 0) return 0
  const share = value / (value + pos.rivalLiq)
  return (token.signals.volume24h * pos.volShare * pos.feeTier * share * 365) / value
}

function activeL(pos: Position, p: number) {
  if (pos.strategy === 'upOnly') {
    let L = 0
    for (const r of pos.rungs) if (!r.filledAt && inRange(p, r.lo, r.hi)) L += r.L
    return L
  }
  return inRange(p, pos.lo, pos.hi) ? pos.L : 0
}

export function isInRange(pos: Position, token: Token) {
  return activeL(pos, token.price) > 0
}

export function deployedUsd(w: World) {
  let s = 0
  for (const id of w.positionOrder) {
    const p = w.positions[id]
    if (p.status === 'active') s += positionValue(p, w.tokens[p.tokenId])
  }
  return s
}

export function treasuryValue(w: World) {
  return w.treasury.idleUsd + (w.treasury.picksUsd ?? 0) + (w.treasury.ratchetLpUsd ?? 0) + (w.treasury.ownLpUsd ?? 0) + deployedUsd(w)
}

/** The coins in the prop AMM hooks: the multisig's capital, kept apart from the agent's treasury. A
 *  live hook's inventory, and a hook whose quoting is off (Phase 1) with its coins parked in it. */
export function propAmmUsd(w: World) {
  let s = 0
  for (const p of w.propamm ?? []) {
    if (p.mode === 'live') s += Number(p.inventory?.totalUsd) || 0
    else if (p.mode === 'off') s += Number(p.parked?.totalUsd) || 0
  }
  return s
}

/** Phase 1's own-liquidity books on every chain that has one. */
export function ownLpViews(w: World): OwnLpView[] {
  return (w.propamm ?? []).map((p) => p.ownLp).filter((v): v is OwnLpView => !!v)
}

/** Coins sitting in the multisig (native coin and dollars), counted as soon as they land. */
export function multisigUsd(w: World) {
  let s = 0
  for (const m of w.multisig ?? []) s += Number(m.usd) || 0
  return s
}

export function feesSince(w: World, since: number) {
  let s = 0
  const from = hourKey(since)
  for (const k in w.feeHours) if (Number(k) >= from) s += w.feeHours[k]
  return s
}

export function totalFees(w: World) {
  let s = 0
  for (const k in w.feeHours) s += w.feeHours[k]
  return s
}

const n = (x: unknown) => (Number.isFinite(Number(x)) ? Number(x) : 0)

/** Every fee the treasury's real pool positions have earned, collected or not: the agent's positions,
 *  the market making in $RATCHET's own pool, the dollar picks and live own liquidity. Paper is left
 *  out. Each book refreshes its fees on its own loop (15 to 60 seconds), so a fee shows here within
 *  about a minute of the swap that paid it. A new kind of position belongs here too. */
export function feesEarned(w: World) {
  let s = 0
  for (const id of w.positionOrder) {
    const p = w.positions[id]
    if (!p.paper) s += n(p.feesUsd)
  }
  for (const m of w.propamm ?? []) s += n(m.ratchetLp?.feesUsd)
  for (const d of w.dollarPicks ?? []) s += n(d.feesUsd)
  for (const o of ownLpViews(w)) for (const p of o.positions) if (!p.paper) s += n(p.feesUsd)
  return s
}

/** The part of feesEarned that is not burned yet: the fee vaults on every chain, fees still in the
 *  pools, the market making's ETH fees not yet set aside, and what the dollar picks and live own
 *  liquidity have not given to the burn yet. */
export function feesWaiting(w: World) {
  let s = 0
  const chains = w.live?.chains ?? (w.live ? [w.live] : [])
  for (const c of chains) s += n(c.feeVaultUsd)
  for (const id of w.positionOrder) {
    const p = w.positions[id]
    if (!p.paper && p.status === 'active') s += n(p.pendingUsd)
  }
  for (const m of w.propamm ?? []) {
    const r = m.ratchetLp
    if (!r) continue
    if (r.position?.status === 'active') s += n(r.position.owedUsd)
    s += r.ethFeesWaitingUsd !== undefined ? n(r.ethFeesWaitingUsd) : Math.max(0, n(r.feesEthUsd) - n(r.toBurnUsd))
  }
  for (const d of w.dollarPicks ?? []) s += Math.max(0, n(d.feesUsd) - n(d.toBurnUsd))
  for (const o of ownLpViews(w)) s += Math.max(0, o.positions.reduce((a, p) => a + (p.paper ? 0 : n(p.feesUsd)), 0) - n(o.toBurnUsd))
  return s
}

export function pendingFees(w: World) {
  let s = 0
  for (const id of w.positionOrder) s += w.positions[id].pendingUsd
  return s
}

export function dailyFees(w: World, days: number) {
  const out: { t: number; usd: number }[] = []
  const today = Math.floor(w.now / DAY)
  for (let d = today - days + 1; d <= today; d++) {
    let usd = 0
    for (let h = d * 24; h < d * 24 + 24; h++) usd += w.feeHours[h] ?? 0
    out.push({ t: d * DAY, usd })
  }
  return out
}

export function boughtBackUsd(w: World) {
  return w.buybacks.reduce((s, b) => s + b.usd, 0)
}

export const ratchetSupply = (w: World) => w.ratchet.supply0 - w.ratchet.burned

const hourKey = (t: number) => Math.floor(t / HOUR)
/** Days of fee history shown on the home page. */
export const HISTORY_DAYS = 21
