// The agent's world as the dashboard sees it: what the server sends from /api/state
// (server/agent/view.ts builds it per chain from live chain data; server/hub.ts merges them), plus the helpers
// that value positions from it. Prices are USD per token.

import { CHAINS, type ChainId } from './chains'
import { burnSplit, pickPrincipal, rlpPrincipal, toBurnOnChain } from './figures'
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
  /** The coins it held once in place at the opening (the native coin at today's price), for the
   *  comparison with holding. */
  base: { token: number; usd: number }
  /** The same coins with both at today's price; `estimated` when they were not written down then. */
  hold?: { tokens: number; eth: number; usd: number; estimated: boolean }
  /** Coins it keeps in the wallet beside its range (a mint's change): part of its value. */
  spareTokens?: number
  spareEth?: number
  spareUsd?: number
  /** Fee tokens it collected and has not sold yet: they go to the burn, not to its value. */
  feeTokens?: number
  feeTokensUsd?: number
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

/** `alert`: a stop rule took a live position out (or halted the pool arbitrage); the owners were alerted. */
export type EventKind = 'enter' | 'create' | 'launch' | 'fill' | 'rebalance' | 'exit' | 'buyback' | 'reject' | 'alert'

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
  /** What waits to be burned. One chain's figure has its parts; the merged state has every chain's
   *  total. Absent from a server older than these figures. */
  toBurn?: ToBurnView
  /** The automatic burn-all: what waits to be burned is burned by itself once it passes `thresholdUsd`
   *  (0: off); Elysium's part crosses the bridge once it reaches `bridgeMinUsd`. */
  burnAll?: BurnAllView
}

export interface ToBurnView {
  totalUsd: number
  byChain?: Record<string, number>
  vaultUsd?: number
  agentOwedUsd?: number
  feeTokensUsd?: number
  ratchetLpOwedUsd?: number
  booksUsd?: number
  /** Elysium: fees on their way across the bridge, and fees the bridge gave back. */
  bridgingUsd?: number
  refundUsd?: number
  /** The part the automatic burn-all can move to the burn now. */
  clearableUsd?: number
}

export interface BurnAllView {
  thresholdUsd: number
  lastBurnAll?: number | null
  pending?: { since: number; lastTry: number; tries: number } | null
  off?: { at: number; why: string } | null
  bridgeOff?: { at: number; why: string } | null
  autoBridge?: boolean
  bridgeMinUsd?: number
  running?: boolean
}

/** One transfer to the burn address: a buyback, fees the treasury burned as they came (the market
 *  making's $RATCHET half), or another wallet's. */
export interface DeadBurn {
  t: number
  ratchet: number
  kind: 'buyback' | 'fees' | 'marketMaking' | 'other'
  from: string
  tx: string
  usd: number | null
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
  treasury: { startUsd: number; idleUsd: number; picksUsd?: number; ratchetLpUsd?: number; ownLpUsd?: number; spareUsd?: number }
  /** burnedBy and burns come from the token's transfers to the burn address (null until read). */
  ratchet: { supply0: number; burned: number; price: number; L: number; history: { t: number; p: number; burned: number }[]; burnedBy?: { buybacks: number; fees: number; others: number } | null; burns?: DeadBurn[] | null }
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
  propamm?: { chain: string; mode?: string; inventory?: { totalUsd?: number } | null; parked?: { totalUsd?: number } | null; ownLp?: OwnLpView | null; ratchetLp?: RatchetLpView | null }[]
  /** What the multisig holds on each chain: coins sent to it before they go into the prop AMM. */
  multisig?: { chain: string; native: number; stable: number; usd: number | null; at: number }[]
  /** Ratchet Picks with no native coin in the pool, held in dollars, per chain. */
  dollarPicks?: DollarPicksView[]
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
  /** Every pick, open and closed (positions holds the open ones and the last ten closed). */
  book?: BookTotals
  startedAt: number
  toBurnUsd: number
  leftovers: { symbol: string; tries: number; lastError: string | null }[]
  positions: DollarPickRow[]
}

/** A book's every position, open and closed, as the server counts it: how many, how many closed ahead
 *  (fees in), and the principal's gain or loss after gas, fees aside. */
export interface BookTotals {
  opened: number
  active: number
  closed: number
  closedAhead: number
  principalUsd: number
}

/** A fee burn of the $RATCHET market making: the $RATCHET half of its fees, sent to the burn address
 *  when collected, in dollars then. */
export interface RatchetLpBurn {
  t: number
  ratchet: number
  usd: number
  tx: string | null
}

/** The treasury's range in $RATCHET's own pool (server/propamm/ratchetLp.ts), as the server reports it. */
export interface RatchetLpPos {
  status: 'active' | 'closed'
  openedAt: number
  closedAt: number | null
  closeReason?: string | null
  depositUsd: number
  depositEth?: number
  /** Active: the range and the coins beside it, with its fees not collected yet. Closed: what came back. */
  worthUsd: number
  /** Coins in the range and beside it now. */
  eth?: number | null
  ratchet?: number | null
  /** Fees earned and not collected yet, and their $RATCHET half (burned straight at the collect, never
   *  in the buyback vault). */
  owedUsd?: number
  owedRatchetUsd?: number
  /** Every fee, collected or not. */
  feesUsd: number
  /** Its ETH fees collected, which go to the burn through the buyback. */
  feesEthUsd?: number
  burnedRatchet?: number
  gasUsd: number
  /** What the opening's buy of $RATCHET in its own pool cost against the pool's price (its fee, the
   *  hook's cut and the price it moved). Already inside pnlUsd and vsHoldUsd. */
  entryCostUsd?: number | null
  entryCostEth?: number | null
  entryCostPct?: number | null
  /** The same cost as the $RATCHET it did not get, at today's price: what vsHoldUsd charges. */
  entryCostNowUsd?: number | null
  entryTx?: string | null
  /** Worth less what went in and gas, fees included. */
  pnlUsd: number
  holdUsd?: number | null
  /** Worth against holding the coins it bought, after gas and the opening's buy. */
  vsHoldUsd: number | null
  spareEth?: number
  spareRatchet?: number
  burns?: RatchetLpBurn[]
  inRange: boolean | null
  ratchetUsd?: number | null
  loPerM: number | null
  hiPerM: number | null
  pricePerM: number | null
  rebalances?: number
  outSince?: number | null
  /** Since when the range has neither held the price nor sat beside it, where a re-centre would set it. */
  awaySince?: number | null
  tokenId?: string | null
  tickLower?: number | null
  tickUpper?: number | null
  exit?: { eth: number; ratchet: number; usd: number } | null
  txs?: string[]
  log?: { t: number; text: string; tx?: string }[]
}

export interface RatchetLpView {
  status: string
  reason?: string
  error?: string | null
  pool: { id: string; feePct: number; hook: string } | null
  widthPct?: number
  recentreMin?: number
  /** Most re-centres in any 24 hours, and the backoff now: the run, the wait, the day's count. */
  recentresPerDay?: number
  recentre?: { streak: number; last24h: number; perDay: number; waitMin: number; nextAt: number | null; heldSince: number | null; why: string | null }
  collectHours?: number
  startedAt?: number
  feesUsd?: number
  burnedRatchet?: number
  feesEthUsd?: number
  /** Its ETH fees set aside for the burn so far, and those unwrapped and not set aside yet. */
  toBurnUsd?: number
  ethFeesWaitingUsd?: number
  burns?: RatchetLpBurn[]
  /** Every position, open and closed (position is the latest). */
  book?: BookTotals
  position: RatchetLpPos | null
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

/** Coins an open position keeps in the wallet beside its range, in dollars: part of its value. */
export const spareUsd = (pos: Position) => (pos.status === 'active' ? Number(pos.spareUsd) || 0 : 0)

export const positionWorth = (pos: Position, token: Token) => positionValue(pos, token) + pos.realizedUsd + spareUsd(pos)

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

/** The agent's open positions: their ranges and the coins they keep beside them. */
export function deployedUsd(w: World) {
  let s = 0
  for (const id of w.positionOrder) {
    const p = w.positions[id]
    if (p.status === 'active') s += positionValue(p, w.tokens[p.tokenId]) + spareUsd(p)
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

/** Live own-liquidity positions (paper left out), open and closed, with their chain. */
export function ownLpLiveRows(w: World) {
  return ownLpViews(w).flatMap((v) => v.positions.filter((p) => !p.paper).map((p) => ({ ...p, chain: v.chain as ChainId })))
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

export function pendingFees(w: World) {
  let s = 0
  for (const id of w.positionOrder) s += w.positions[id].pendingUsd
  return s
}

/** The treasury's $RATCHET market making (on $RATCHET's chain), with or without a position. */
export function ratchetLpView(w: World): (RatchetLpView & { chain: string }) | null {
  for (const p of w.propamm ?? []) if (p.ratchetLp) return { ...p.ratchetLp, chain: p.chain }
  return null
}

/** Its position while it is open. */
export function activeRatchetLp(w: World) {
  const p = ratchetLpView(w)?.position
  return p?.status === 'active' ? p : null
}

/** Every dollar pick, open and closed, with its chain. */
export function dollarPickRows(w: World) {
  return (w.dollarPicks ?? []).flatMap((d) => d.positions.map((p) => ({ ...p, chain: d.chain as ChainId })))
}


/** The gain or loss on what the treasury put into pools, fees aside (they all go to the burn): the
 *  agent's positions, the market making (after gas and its opening buy) and the dollar picks (after
 *  gas), open and closed. */
export function poolsPnl(w: World) {
  let s = 0
  for (const id of w.positionOrder) {
    const p = w.positions[id]
    const t = w.tokens[p.tokenId]
    if (t) s += positionPnl(p, t)
  }
  // the books' own totals cover every position, not just the rows sent
  const rlp = ratchetLpView(w)
  if (rlp?.book) s += rlp.book.principalUsd
  else if (rlp?.position) s += rlpPrincipal(rlp.position)
  for (const d of w.dollarPicks ?? []) s += d.book ? d.book.principalUsd : d.positions.reduce((a, p) => a + pickPrincipal(p), 0)
  for (const p of ownLpLiveRows(w)) s += n(p.netUsd)
  return s
}

/** How many positions the treasury opened in pools, open and closed, and how many closed ahead (fees
 *  in): the agent's (all sent), and the market making's and the dollar picks' from their books' own
 *  counts when the server sends them (it sends only the latest rows). */
export function positionCounts(w: World) {
  let opened = 0
  let active = 0
  let closed = 0
  let closedAhead = 0
  for (const id of w.positionOrder) {
    const p = w.positions[id]
    const t = w.tokens[p.tokenId]
    opened++
    if (p.status === 'active') active++
    else {
      closed++
      if (t && positionPnl(p, t) + p.feesUsd > 0) closedAhead++
    }
  }
  const add = (b: BookTotals) => {
    opened += b.opened
    active += b.active
    closed += b.closed
    closedAhead += b.closedAhead
  }
  const rlp = ratchetLpView(w)
  if (rlp?.book) add(rlp.book)
  else if (rlp?.position) {
    const p = rlp.position
    add({ opened: 1, active: p.status === 'active' ? 1 : 0, closed: p.status === 'active' ? 0 : 1, closedAhead: p.status !== 'active' && rlpPrincipal(p) + p.feesUsd > 0 ? 1 : 0, principalUsd: 0 })
  }
  for (const d of w.dollarPicks ?? []) {
    if (d.book) add(d.book)
    else for (const p of d.positions) add({ opened: 1, active: p.status === 'active' ? 1 : 0, closed: p.status === 'active' ? 0 : 1, closedAhead: p.status !== 'active' && p.pnlUsd > 0 ? 1 : 0, principalUsd: 0 })
  }
  for (const p of ownLpLiveRows(w)) add({ opened: 1, active: p.status !== 'closed' ? 1 : 0, closed: p.status === 'closed' ? 1 : 0, closedAhead: p.status === 'closed' && n(p.netUsd) + n(p.feesUsd) > 0 ? 1 : 0, principalUsd: 0 })
  return { opened, active, closed, closedAhead }
}

/** What waits to be burned, on every chain and on each. The server's own count when it sends one (the
 *  fee vault, fees still in the ranges, fee tokens not sold, the market making's fees, every book's
 *  profit not yet set aside); before that, the same parts the site can see. */
export function waitingToBurn(w: World): { totalUsd: number; byChain: { chain: ChainId; name: string; ratchetChain: boolean; usd: number }[] } {
  const all = w.live?.chains ?? (w.live ? [w.live] : [])
  // paper vaults hold simulated fees: list them only while no chain is live
  const chains = all.filter((c, _, a) => c.mode === 'live' || !a.some((x) => x.mode === 'live'))
  const rlp = ratchetLpView(w)
  const byChain = chains.map((c) => {
    let usd = c.toBurn?.totalUsd ?? w.live?.toBurn?.byChain?.[c.chain]
    if (usd === undefined) {
      let owed = 0
      let feeTokens = 0
      for (const id of w.positionOrder) {
        const p = w.positions[id]
        if (p.chain !== c.chain) continue
        owed += p.pendingUsd
        if (p.status === 'active') feeTokens += Number(p.feeTokensUsd) || 0
      }
      const pos = rlp?.chain === c.chain ? rlp.position : null
      usd = toBurnOnChain({
        vaultUsd: c.feeVaultUsd,
        agentOwedUsd: owed,
        feeTokensUsd: feeTokens,
        rlp: pos && rlp ? { owedUsd: pos.status === 'active' ? (pos.owedUsd ?? 0) : 0, ethFeesUsd: rlp.feesEthUsd ?? 0, givenUsd: rlp.toBurnUsd ?? 0 } : null,
        picks: (w.dollarPicks ?? []).filter((d) => d.chain === c.chain).map((d) => ({ feesUsd: d.feesUsd, givenUsd: d.toBurnUsd ?? 0 })),
      })
    }
    return { chain: c.chain, name: c.chainName || CHAINS.find((x) => x.id === c.chain)?.name || c.chain, ratchetChain: c.ratchetChain, usd: Math.max(0, usd) }
  })
  const sum = byChain.reduce((s, c) => s + c.usd, 0)
  return { totalUsd: chains.length ? sum : Math.max(0, w.live?.toBurn?.totalUsd ?? 0), byChain }
}

/** Fee burns: the $RATCHET the treasury sent to the burn address as fees came in (the market making's
 *  $RATCHET half), newest first. From the token's own transfers when the server read them, else from
 *  the market making's book. */
export function feeBurns(w: World): { t: number; ratchet: number; usd: number | null; tx: string | null; source: 'marketMaking' | 'fees' }[] {
  const dead = w.ratchet.burns
  if (dead) return dead.filter((b) => b.kind === 'fees' || b.kind === 'marketMaking').map((b) => ({ t: b.t, ratchet: b.ratchet, usd: b.usd, tx: b.tx, source: b.kind === 'marketMaking' ? 'marketMaking' : 'fees' }))
  return (ratchetLpView(w)?.burns ?? []).map((b) => ({ t: b.t, ratchet: b.ratchet, usd: b.usd, tx: b.tx, source: 'marketMaking' }))
}

/** Where the $RATCHET at the burn address came from: buybacks, fees burned directly, other wallets. */
export function burnedBy(w: World) {
  if (w.ratchet.burnedBy) return w.ratchet.burnedBy
  const buybacks = w.buybacks.filter((b) => !b.paper).reduce((s, b) => s + b.ratchet, 0)
  const fees = (w.propamm ?? []).reduce((s, p) => s + (p.ratchetLp?.burnedRatchet ?? 0), 0)
  return burnSplit(w.ratchet.burned, buybacks, fees)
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
