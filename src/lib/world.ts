// Simulated world for the demo: new tokens appear on each chain, the agent
// screens them with the rulebook in policy.ts, provides liquidity to the ones
// that pass, manages ranges, exits, collects fees and spends them on buying
// back and burning RATCH. The same step function builds the seeded history
// (10-minute steps) and runs live in the browser (one step per tick).
//
// The agent has three ways in:
//   join     add a two-sided range to the token's existing pool
//   create   open a direct pair that does not exist yet (e.g. TOKEN/USDC) as its only LP
//   up-only  at launch, buy some supply and place it single-sided in rungs above the price,
//            so the pool sells it into the quote asset on the way up; each rung is
//            withdrawn once the price clears it, so a pullback cannot buy it back

import { CHAINS, getChain, type ChainId } from './chains'
import { fmtAmount, fmtPct, fmtPrice, fmtUsd } from './format'
import {
  checkGates,
  FACTORS,
  GATES,
  POLICY,
  projectedApr,
  projectedCreateApr,
  rangeHalfWidth,
  scoreFactors,
  sizePct,
  totalScore,
  upOnlyTopPct,
  type FactorKey,
  type Gates,
  type Signals,
} from './policy'
import { mulberry32, normal, pick, randomAddress, type Rng } from './rng'
import { inRange, liquidityFor, positionAmounts } from './univ3'

export const DAY = 86_400_000
export const HOUR = 3_600_000
const MIN = 60_000

export interface PricePoint {
  t: number
  p: number
  /** USD volume traded in the pool during the step that ended at t. */
  v: number
}

export type Fate = 'gem' | 'steady' | 'fade' | 'rug'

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
  /** Hidden simulation state. Never shown or given to the chat agent. */
  sim: { fate: Fate; volRate: number; otherLiq: number; pool: string; anchor: number; rugAt?: number; rugged?: boolean }
}

export interface PositionEvent {
  t: number
  kind: 'open' | 'fill' | 'rebalance' | 'collect' | 'exit'
  text: string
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
}

export interface Buyback {
  id: string
  t: number
  usd: number
  ratch: number
  price: number
  positions: number
  tx: string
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
  treasury: { startUsd: number; idleUsd: number }
  ratch: { supply0: number; burned: number; price: number; L: number; history: { t: number; p: number; burned: number }[] }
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
}

// ---- names -----------------------------------------------------------------------

const HEADS = ['Moon', 'Turbo', 'Giga', 'Based', 'Frog', 'Robo', 'Neon', 'Lazy', 'Stonk', 'Degen', 'Chad', 'Sigma', 'Kek', 'Toshi', 'Pump', 'Zen', 'Fomo', 'Sats', 'Tendie', 'Yolo', 'Feather', 'Hood', 'Ely', 'Hyper', 'Gold', 'Ape', 'Duck', 'Mochi', 'Banana', 'Rocket', 'Pixel', 'Cosmo', 'Nugget', 'Waffle', 'Bonsai']
const TAILS = ['', 'Inu', 'Cat', 'Dog', 'AI', 'Hat', 'Man', 'Bot', 'Fi', 'Club', 'Labs', 'Coin', 'Pepe', 'King', 'Bros', 'Wif']

const SYLLABLES = ['ba', 'ko', 'ri', 'zu', 'mi', 'ta', 'no', 'lu', 'pe', 'xa', 'vo', 'ki', 'ra', 'do', 'fi', 'ge', 'su', 'ma', 'ne', 'to', 'ya', 'wo', 'zi', 'pu', 'chi', 'sha', 'kai', 'neo', 'bo', 'la', 'qu', 'mo']

function makeName(rng: Rng, taken: Set<string>) {
  for (let i = 0; i < 40; i++) {
    let name: string
    let symbol: string
    if (rng() < 0.45) {
      const head = pick(rng, HEADS)
      const tail = pick(rng, TAILS)
      name = tail ? `${head} ${tail}` : head
      symbol = (head + tail).toUpperCase().replace(/[^A-Z]/g, '')
      if (symbol.length > 6) symbol = (head.slice(0, 3) + (tail || head).slice(0, 3)).toUpperCase()
    } else {
      const n = rng() < 0.65 ? 2 : 3
      let word = ''
      for (let k = 0; k < n; k++) word += pick(rng, SYLLABLES)
      name = word[0].toUpperCase() + word.slice(1)
      symbol = word.toUpperCase().slice(0, 6)
    }
    if (!taken.has(symbol)) {
      taken.add(symbol)
      return { name, symbol }
    }
  }
  const n = Math.floor(rng() * 999)
  return { name: `Token ${n}`, symbol: `T${n}` }
}

// ---- helpers ---------------------------------------------------------------------

const range = (rng: Rng, a: number, b: number) => a + (b - a) * rng()
const logRange = (rng: Rng, a: number, b: number) => Math.exp(range(rng, Math.log(a), Math.log(b)))
const hourKey = (t: number) => Math.floor(t / HOUR)
const txHash = (rng: Rng) => randomAddress(rng) + randomAddress(rng).slice(2, 26)
const aprText = (x: number) => `${Math.round(x * 100).toLocaleString('en-US')}%`
const durText = (ms: number) => (ms < 2 * HOUR ? `${Math.max(1, Math.round(ms / MIN))} min` : ms < 2 * DAY ? `${Math.round(ms / HOUR)}h` : `${Math.round(ms / DAY)} days`)

function nextId(w: World, prefix: string) {
  w.seq += 1
  return `${prefix}${w.seq.toString(36)}`
}

function pushEvent(w: World, e: Omit<AgentEvent, 'id'>) {
  w.events.unshift({ ...e, id: nextId(w, 'e') })
  // Rejections are frequent; keep the log bounded but never let them push out real decisions.
  if (w.events.length > 900) {
    const lastReject = w.events.map((x) => x.kind).lastIndexOf('reject')
    w.events.splice(lastReject >= 0 ? lastReject : w.events.length - 1, 1)
  }
}

/** What the position holds right now (exited: what it returned when closed), fees and filled rungs excluded. */
export function positionValue(pos: Position, token: Token) {
  if (pos.status === 'exited') return pos.exitValueUsd ?? 0
  if (pos.strategy === 'upOnly') {
    let v = 0
    for (const r of pos.rungs) if (!r.filledAt) v += positionAmounts(r.L, token.price, r.lo, r.hi).value
    return v
  }
  return positionAmounts(pos.L, token.price, pos.lo, pos.hi).value
}

/** Current value plus quote already taken out of filled rungs. */
export const positionWorth = (pos: Position, token: Token) => positionValue(pos, token) + pos.realizedUsd

/** Gain or loss on the principal, fees excluded (they all go to the burn). */
export const positionPnl = (pos: Position, token: Token) => positionWorth(pos, token) - pos.depositedUsd

/** What the starting amounts would be worth today had they been held instead. */
export function hodlValue(pos: Position, token: Token) {
  return pos.base.token * token.price + pos.base.usd
}

/** Fee APR the position would earn at today's volume, assuming the price stays in range. */
export function currentApr(pos: Position, token: Token) {
  const value = positionValue(pos, token)
  if (value <= 0) return 0
  const share = value / (value + pos.rivalLiq)
  return (token.signals.volume24h * pos.volShare * pos.feeTier * share * 365) / value
}

/** Our liquidity that is active at price p. */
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

// ---- candidates ------------------------------------------------------------------

const FATE_TRAITS: Record<Fate, { fail: number; lpFail: number; liq: [number, number]; turnover: [number, number]; holders: [number, number]; growth: [number, number]; top10: [number, number]; ratio: [number, number]; mentions: [number, number]; vol: number }> = {
  gem: { fail: 0.03, lpFail: 0.08, liq: [25_000, 160_000], turnover: [3, 9], holders: [350, 2400], growth: [0.5, 1.6], top10: [0.12, 0.34], ratio: [1.3, 2.3], mentions: [180, 2400], vol: 0.9 },
  steady: { fail: 0.04, lpFail: 0.1, liq: [20_000, 120_000], turnover: [1.5, 4.5], holders: [180, 1100], growth: [0.15, 0.6], top10: [0.18, 0.45], ratio: [0.95, 1.5], mentions: [40, 600], vol: 0.6 },
  fade: { fail: 0.1, lpFail: 0.22, liq: [9_000, 70_000], turnover: [0.6, 2.6], holders: [60, 420], growth: [0, 0.35], top10: [0.32, 0.72], ratio: [0.55, 1.15], mentions: [3, 160], vol: 0.8 },
  rug: { fail: 0.32, lpFail: 0.55, liq: [12_000, 90_000], turnover: [2, 7], holders: [90, 800], growth: [0.3, 1.1], top10: [0.3, 0.8], ratio: [1.1, 2.4], mentions: [40, 1600], vol: 1.0 },
}

function rollFate(rng: Rng): Fate {
  const r = rng()
  return r < 0.14 ? 'gem' : r < 0.36 ? 'steady' : r < 0.74 ? 'fade' : 'rug'
}

function makeCandidate(rng: Rng, t: number, taken: Set<string>): Token {
  const fate = rollFate(rng)
  const tr = FATE_TRAITS[fate]
  const chain = rng() < 0.5 ? CHAINS[0].id : CHAINS[1].id
  const fails = (p: number) => rng() < p
  const gates: Gates = {
    verified: !fails(tr.fail),
    noMint: !fails(tr.fail),
    canSell: !fails(fate === 'rug' ? 0.2 : 0.01),
    lowTax: !fails(tr.fail),
    lpSafe: !fails(tr.lpFail),
    deployerClean: !fails(fate === 'rug' ? 0.35 : 0.04),
  }
  // Fresh launches are caught within minutes; others surface later, once they show volume.
  const ageH = POLICY.observeMinutes / 60 + (rng() < 0.3 ? range(rng, 0, 1.4) : range(rng, 1, 10))
  const liquidityUsd = logRange(rng, tr.liq[0], tr.liq[1])
  const signals: Signals = {
    ageH,
    liquidityUsd,
    volume24h: liquidityUsd * logRange(rng, tr.turnover[0], tr.turnover[1]),
    holders: Math.round(logRange(rng, tr.holders[0], tr.holders[1])),
    holderGrowth: range(rng, tr.growth[0], tr.growth[1]),
    top10: range(rng, tr.top10[0], tr.top10[1]),
    buyers24h: 0,
    sellers24h: 0,
    mentions24h: Math.round(logRange(rng, tr.mentions[0], tr.mentions[1])),
    vol: tr.vol * range(rng, 0.7, 1.4),
    taxPct: gates.lowTax ? (rng() < 0.7 ? 0 : Math.round(range(rng, 1, 5))) : Math.round(range(rng, 8, 25)),
    routed: {},
  }
  // Volume that ends in another asset by hopping through the main pool. An asset that
  // already has a direct pool with the token routes nothing and is left out.
  for (const asset of getChain(chain).pairWith) {
    const r = rng()
    if (r < 0.3) continue
    signals.routed[asset] = r < 0.62 ? range(rng, 0.01, 0.1) : range(rng, 0.1, 0.42)
  }
  const trades = Math.round(signals.volume24h / logRange(rng, 90, 260))
  const ratio = range(rng, tr.ratio[0], tr.ratio[1])
  signals.buyers24h = Math.round(((trades * ratio) / (1 + ratio)) * 0.6)
  signals.sellers24h = Math.round((trades / (1 + ratio)) * 0.6)
  const { name, symbol } = makeName(rng, taken)
  const factors = scoreFactors(signals)
  const mcap = liquidityUsd * range(rng, 2.2, 4.5)
  const price = mcap / 1e9
  const address = randomAddress(rng)
  return {
    id: address,
    symbol,
    name,
    chain,
    address,
    deployer: randomAddress(rng),
    launchedAt: t - ageH * HOUR,
    discoveredAt: t,
    artSeed: Math.floor(rng() * 1e9),
    price,
    history: [],
    signals,
    gates,
    factors,
    score: totalScore(factors),
    verdict: 'rejected',
    reason: '',
    sim: {
      fate,
      volRate: signals.volume24h,
      otherLiq: liquidityUsd,
      pool: randomAddress(rng),
      anchor: Math.log(price),
      rugAt: fate === 'rug' ? t + logRange(rng, 3 * HOUR, 5 * DAY) : undefined,
    },
  }
}

function weakest(f: Record<FactorKey, number>) {
  return FACTORS.reduce((a, b) => (f[b.key] < f[a.key] ? b : a), FACTORS[0])
}

/** The strongest observable reasons, for theses. Liquidity and yield read poorly on their own. */
function strongest(f: Record<FactorKey, number>, n: number) {
  return FACTORS.filter((x) => x.key !== 'liquidity' && x.key !== 'yield')
    .sort((a, b) => f[b.key] - f[a.key])
    .slice(0, n)
}

function factorPhrase(key: FactorKey, s: Signals) {
  switch (key) {
    case 'volume':
      return `${fmtUsd(s.volume24h)} traded in 24h on ${fmtUsd(s.liquidityUsd)} of liquidity`
    case 'holders':
      return `${Math.round(s.holders).toLocaleString('en-US')} holders, top 10 hold ${(s.top10 * 100).toFixed(0)}%`
    case 'flow':
      return `${Math.round(s.buyers24h)} buyers vs ${Math.round(s.sellers24h)} sellers`
    case 'liquidity':
      return `${fmtUsd(s.liquidityUsd)} of liquidity`
    case 'attention':
      return `${Math.round(s.mentions24h).toLocaleString('en-US')} mentions on X`
    case 'yield':
      return 'a high projected fee yield'
  }
}

// ---- treasury ----------------------------------------------------------------------

export function deployedUsd(w: World) {
  let s = 0
  for (const id of w.positionOrder) {
    const p = w.positions[id]
    if (p.status === 'active') s += positionValue(p, w.tokens[p.tokenId])
  }
  return s
}

export function treasuryValue(w: World) {
  return w.treasury.idleUsd + deployedUsd(w)
}

function chainDeployed(w: World, chain: ChainId) {
  let s = 0
  for (const id of w.positionOrder) {
    const p = w.positions[id]
    if (p.status === 'active' && p.chain === chain) s += positionValue(p, w.tokens[p.tokenId])
  }
  return s
}

const activeCount = (w: World) => w.positionOrder.filter((id) => w.positions[id].status === 'active').length

// ---- agent decisions -----------------------------------------------------------------

/**
 * Where to put the money for a two-sided range: the token's existing pool, or a direct
 * pair that does not exist yet. A new pair wins when enough volume already routes to
 * that asset in two hops and, as its only LP, we would earn more than our share of
 * the crowded main pool.
 */
export function chooseVenue(s: Signals, size: number): Venue {
  const joinApr = projectedApr(s, size)
  const best: Venue = { kind: 'join', joinApr }
  for (const pair in s.routed) {
    const apr = projectedCreateApr(s, pair, size)
    if (best.createApr === undefined || apr > best.createApr) Object.assign(best, { pair, createApr: apr, routedShare: s.routed[pair] })
  }
  if (best.createApr !== undefined && (best.routedShare ?? 0) >= POLICY.createMinRoutedShare && best.createApr > joinApr * POLICY.createAdvantage) best.kind = 'create'
  return best
}

/** True when a token is young and strong enough for an up-only range at launch. */
export const isLaunchEntry = (tok: Pick<Token, 'signals' | 'score'>) => tok.signals.ageH <= POLICY.upOnlyMaxAgeH && tok.score >= POLICY.upOnlyMinScore

/** Launch buy size: a share of the treasury, capped so it moves the price at most upOnlyMaxImpactPct. */
const launchSize = (total: number, poolLiq: number) => Math.min((total * POLICY.upOnlySizePct) / 100, ((poolLiq * POLICY.upOnlyMaxImpactPct) / 100) * 2)

function screen(w: World, rng: Rng, t: number, taken: Set<string>) {
  const tok = makeCandidate(rng, t, taken)
  w.candidates += 1
  const s = tok.signals
  if (Object.keys(s.routed).length) w.pairsChecked += 1
  const failed = checkGates(tok.gates)
  let reject: string | null = null
  if (s.liquidityUsd < POLICY.minLiquidityUsd) {
    reject = `Liquidity ${fmtUsd(s.liquidityUsd)} is below the ${fmtUsd(POLICY.minLiquidityUsd)} minimum.`
    w.rejectedByLiquidity += 1
  } else if (failed.length) {
    reject = `Failed safety gate: ${failed.map((g) => g.label.toLowerCase()).join(', ')}.`
    w.rejectedByGate += 1
  } else if (tok.score < POLICY.enterScore) {
    const weak = weakest(tok.factors)
    reject = `Score ${tok.score}/100, below ${POLICY.enterScore}. Weakest: ${weak.label.toLowerCase()} (${Math.round(tok.factors[weak.key])}): ${factorPhrase(weak.key, s)}.`
    w.rejectedByScore += 1
  }

  const total = treasuryValue(w)
  const launch = isLaunchEntry(tok)
  const size = launch ? launchSize(total, s.liquidityUsd) : (total * sizePct(tok.score)) / 100
  if (!reject) {
    if (activeCount(w) >= POLICY.maxPositions) reject = `Score ${tok.score}/100 qualifies, but the agent already runs ${POLICY.maxPositions} positions.`
    else if (w.treasury.idleUsd - size < (total * POLICY.reservePct) / 100) reject = `Score ${tok.score}/100 qualifies, but entering would dip into the ${POLICY.reservePct}% reserve.`
    else if (chainDeployed(w, tok.chain) + size > (total * POLICY.maxChainPct) / 100) reject = `Score ${tok.score}/100 qualifies, but ${getChain(tok.chain).name} is at its ${POLICY.maxChainPct}% cap.`
    if (reject) w.rejectedByCapacity += 1
  }

  if (reject) {
    tok.reason = reject
    w.tokens[tok.id] = tok
    w.tokenOrder.push(tok.id)
    pushEvent(w, { t, kind: 'reject', title: `Passed on $${tok.symbol}`, detail: reject, chain: tok.chain, tokenId: tok.id })
    pruneRejected(w)
    return
  }
  if (launch) openUpOnly(w, rng, tok, size, t)
  else openRange(w, rng, tok, size, t, chooseVenue(s, size))
}

function pruneRejected(w: World) {
  const rejected = w.tokenOrder.filter((id) => w.tokens[id].verdict === 'rejected')
  if (rejected.length <= 400) return
  const drop = new Set(rejected.slice(0, rejected.length - 400))
  w.tokenOrder = w.tokenOrder.filter((id) => !drop.has(id))
  for (const id of drop) delete w.tokens[id]
}

function basePosition(w: World, tok: Token, t: number): Pick<Position, 'id' | 'tokenId' | 'chain' | 'dex' | 'feeTier' | 'openedAt' | 'status' | 'scoreAtEntry' | 'score' | 'feesUsd' | 'pendingUsd' | 'collectedUsd' | 'realizedUsd' | 'lastReview' | 'rebalances' | 'swaps'> {
  return {
    id: nextId(w, 'p'),
    tokenId: tok.id,
    chain: tok.chain,
    dex: getChain(tok.chain).dex,
    feeTier: POLICY.feeTier,
    openedAt: t,
    status: 'active',
    scoreAtEntry: tok.score,
    score: tok.score,
    feesUsd: 0,
    pendingUsd: 0,
    collectedUsd: 0,
    realizedUsd: 0,
    lastReview: t,
    rebalances: 0,
    swaps: [],
  }
}

function register(w: World, tok: Token, pos: Position, t: number, kind: EventKind, title: string) {
  tok.verdict = 'entered'
  tok.reason = pos.thesis
  tok.positionId = pos.id
  tok.history = [{ t, p: tok.price, v: 0 }]
  w.tokens[tok.id] = tok
  w.tokenOrder.push(tok.id)
  w.positions[pos.id] = pos
  w.positionOrder.push(pos.id)
  w.treasury.idleUsd -= pos.depositedUsd
  pushEvent(w, { t, kind, title, detail: pos.thesis, chain: tok.chain, tokenId: tok.id, positionId: pos.id })
}

function openRange(w: World, rng: Rng, tok: Token, size: number, t: number, venue: Venue) {
  const chain = getChain(tok.chain)
  const s = tok.signals
  const k = rangeHalfWidth(s.vol)
  const lo = tok.price / (1 + k)
  const hi = tok.price * (1 + k)
  const L = liquidityFor(size, tok.price, lo, hi)
  const a = positionAmounts(L, tok.price, lo, hi)
  const create = venue.kind === 'create' && venue.pair !== undefined
  const pair = create ? venue.pair! : chain.quote
  const rangeText = `range ${fmtPrice(lo)} to ${fmtPrice(hi)} (±${Math.round(k * 100)}%, set from ${Math.round(s.vol * 100)}% daily volatility)`
  const why = `Score ${tok.score}/100: ${strongest(tok.factors, 2).map((b) => factorPhrase(b.key, s)).join('; ')}. All ${GATES.length} safety gates pass.`
  const routedUsd = s.volume24h * (venue.routedShare ?? 0)
  const thesis = create
    ? `${why} No direct ${tok.symbol}/${pair} pool exists on ${chain.name}, yet ${Math.round((venue.routedShare ?? 0) * 100)}% of its volume (${fmtUsd(routedUsd)}/day) ends in ${pair} after two hops through ${tok.symbol}/${chain.quote}. Created the ${POLICY.feeTier * 100}% ${tok.symbol}/${pair} pool on ${chain.dex} and seeded it with ${fmtUsd(size)} as its only LP, ${rangeText}. Projected fee APR ${aprText(venue.createApr ?? 0)}, against ${aprText(venue.joinApr)} for joining ${tok.symbol}/${chain.quote}.`
    : `${why} Added ${fmtUsd(size)} to the ${POLICY.feeTier * 100}% ${tok.symbol}/${pair} pool on ${chain.dex}, ${rangeText}. Projected fee APR ${aprText(venue.joinApr)}.${venue.createApr !== undefined ? ` A new ${tok.symbol}/${venue.pair} pair would earn ${aprText(venue.createApr)}, which does not beat it.` : ''}`
  const pos: Position = {
    ...basePosition(w, tok, t),
    strategy: 'range',
    kind: create ? 'create' : 'join',
    pair,
    poolAddress: create ? randomAddress(rng) : tok.sim.pool,
    volShare: create ? (venue.routedShare ?? 0) * POLICY.createCapture : 1,
    rivalLiq: create ? 0 : s.liquidityUsd * 0.7,
    venue,
    thesis,
    depositedUsd: size,
    L,
    lo,
    hi,
    rungs: [],
    entryPrice: tok.price,
    base: { token: a.token, usd: a.usd },
    events: [{ t, kind: 'open', text: create ? `Created the ${tok.symbol}/${pair} pool and seeded it with ${fmtUsd(size)} at ${fmtPrice(tok.price)}.` : `Added ${fmtUsd(size)} to ${tok.symbol}/${pair} at ${fmtPrice(tok.price)}.` }],
  }
  register(w, tok, pos, t, create ? 'create' : 'enter', create ? `Created the $${tok.symbol}/${pair} pool` : `Provided liquidity to $${tok.symbol}/${pair}`)
}

function openUpOnly(w: World, rng: Rng, tok: Token, size: number, t: number) {
  const chain = getChain(tok.chain)
  const s = tok.signals
  const impact = size / (2 * Math.max(5_000, tok.sim.otherLiq))
  const avg = tok.price * (1 + impact)
  const tokens = (size * (1 - POLICY.feeTier)) / avg
  tok.price *= 1 + 2 * impact
  const topPct = upOnlyTopPct(s.vol)
  const start = avg * (1 + POLICY.upOnlyStartPct / 100)
  const top = avg * (1 + topPct / 100)
  const n = POLICY.upOnlyRungs
  const rungs: Rung[] = []
  for (let i = 0; i < n; i++) {
    const lo = start * (top / start) ** (i / n)
    const hi = start * (top / start) ** ((i + 1) / n)
    const amt = tokens / n
    rungs.push({ lo, hi, tokens: amt, L: amt / (1 / Math.sqrt(lo) - 1 / Math.sqrt(hi)) })
  }
  // Selling every rung at its midpoint price: what a full fill returns, before fees.
  const fullFill = rungs.reduce((acc, r) => acc + r.L * (Math.sqrt(r.hi) - Math.sqrt(r.lo)), 0)
  const age = s.ageH * HOUR
  const thesis = `Caught at launch: the ${tok.symbol}/${chain.quote} pool on ${chain.name} was ${durText(age)} old. Score ${tok.score}/100: ${strongest(tok.factors, 2).map((b) => factorPhrase(b.key, s)).join('; ')}. All ${GATES.length} safety gates pass. Bought ${fmtUsd(size)} of supply (${fmtAmount(tokens)} ${tok.symbol}, ${((tokens / 1e9) * 100).toFixed(2)}% of supply) at ${fmtPrice(avg)}, ${(impact * 100).toFixed(1)}% price impact. Placed it single-sided in ${n} rungs from ${fmtPrice(start)} to ${fmtPrice(top)} (+${topPct}%, set from ${Math.round(s.vol * 100)}% daily volatility). As the price climbs, the pool sells the tokens into ${chain.quote} and pays fees on every rung it crosses; each rung is withdrawn as soon as the price clears it, so a pullback cannot buy the tokens back. A full fill returns ${fmtUsd(fullFill)} (${fmtPct(fullFill / size - 1)}) plus fees. Exits early on a rug, the ${POLICY.stopLossPct}% stop loss, a score under ${POLICY.exitScore}, or no fill after ${POLICY.upOnlyTimeoutH}h.`
  const pos: Position = {
    ...basePosition(w, tok, t),
    strategy: 'upOnly',
    kind: 'join',
    pair: chain.quote,
    poolAddress: tok.sim.pool,
    volShare: 1,
    rivalLiq: s.liquidityUsd * 0.7,
    venue: { kind: 'join', joinApr: projectedApr(s, size) },
    thesis,
    depositedUsd: size,
    L: 0,
    lo: start,
    hi: top,
    rungs,
    entryPrice: avg,
    base: { token: tokens, usd: 0 },
    events: [{ t, kind: 'open', text: `Bought ${fmtAmount(tokens)} ${tok.symbol} for ${fmtUsd(size)} and placed them in ${n} rungs up to +${topPct}%.` }],
  }
  void rng
  register(w, tok, pos, t, 'launch', `Up-only range on $${tok.symbol} at launch`)
}

function exit(w: World, pos: Position, tok: Token, t: number, reason: string) {
  const value = positionValue(pos, tok)
  pos.status = 'exited'
  pos.closedAt = t
  pos.exitValueUsd = value
  pos.exitReason = reason
  w.treasury.idleUsd += value
  const pnl = value + pos.realizedUsd - pos.depositedUsd
  const taken = pos.realizedUsd > 0 ? ` (plus ${fmtUsd(pos.realizedUsd)} taken out as rungs filled)` : ''
  const text = `${reason} Withdrew ${fmtUsd(value)}${taken}: ${fmtPct(pnl / pos.depositedUsd)} on principal, with ${fmtUsd(pos.feesUsd)} earned in fees.`
  pos.events.push({ t, kind: 'exit', text })
  pushEvent(w, { t, kind: 'exit', title: `Pulled out of $${tok.symbol}`, detail: text, chain: tok.chain, tokenId: tok.id, positionId: pos.id })
}

function fillRungs(w: World, pos: Position, tok: Token, t: number) {
  const n = pos.rungs.length
  for (let i = 0; i < n; i++) {
    const r = pos.rungs[i]
    if (r.filledAt || tok.price <= r.hi) continue
    const out = r.L * (Math.sqrt(r.hi) - Math.sqrt(r.lo))
    r.filledAt = t
    r.outUsd = out
    pos.realizedUsd += out
    w.treasury.idleUsd += out
    const done = pos.rungs.every((x) => x.filledAt)
    const text = `Rung ${i + 1}/${n} filled: the pool sold ${fmtAmount(r.tokens)} ${tok.symbol} for ${fmtUsd(out)} of ${pos.pair} between ${fmtPrice(r.lo)} and ${fmtPrice(r.hi)}. Withdrew it.`
    pos.events.push({ t, kind: 'fill', text })
    if (!done) {
      pushEvent(w, { t, kind: 'fill', title: `Took profit on $${tok.symbol}, rung ${i + 1}/${n}`, detail: text, chain: tok.chain, tokenId: tok.id, positionId: pos.id })
      continue
    }
    const pnl = pos.realizedUsd - pos.depositedUsd
    const summary = `All ${n} rungs filled. The ${fmtAmount(pos.base.token)} ${tok.symbol} bought at ${fmtPrice(pos.entryPrice)} were sold into ${pos.pair} on the way up for ${fmtUsd(pos.realizedUsd)} (${fmtPct(pnl / pos.depositedUsd)}), plus ${fmtUsd(pos.feesUsd)} in fees. Position closed.`
    pos.status = 'exited'
    pos.closedAt = t
    pos.exitValueUsd = 0
    pos.exitReason = 'Range filled.'
    pos.events.push({ t, kind: 'exit', text: summary })
    pushEvent(w, { t, kind: 'fill', title: `Range filled on $${tok.symbol}`, detail: summary, chain: tok.chain, tokenId: tok.id, positionId: pos.id })
    return
  }
}

function rebalance(w: World, pos: Position, tok: Token, t: number) {
  const value = positionValue(pos, tok)
  const k = rangeHalfWidth(tok.signals.vol)
  pos.lo = tok.price / (1 + k)
  pos.hi = tok.price * (1 + k)
  pos.L = liquidityFor(value, tok.price, pos.lo, pos.hi)
  const a = positionAmounts(pos.L, tok.price, pos.lo, pos.hi)
  pos.base = { token: a.token, usd: a.usd }
  pos.outSince = undefined
  pos.outAbove = undefined
  pos.rebalances += 1
  const text = `Price held above the range for ${POLICY.rebalanceAfterMinutes / 60}h, so the position was all ${pos.pair}. Re-centred ${fmtUsd(value)} on ${fmtPrice(tok.price)}: new range ${fmtPrice(pos.lo)} to ${fmtPrice(pos.hi)}.`
  pos.events.push({ t, kind: 'rebalance', text })
  pushEvent(w, { t, kind: 'rebalance', title: `Re-centred $${tok.symbol}`, detail: text, chain: tok.chain, tokenId: tok.id, positionId: pos.id })
}

function review(w: World, pos: Position, tok: Token, t: number) {
  pos.lastReview = t
  tok.factors = scoreFactors(tok.signals, pos.depositedUsd)
  tok.score = totalScore(tok.factors)
  pos.score = tok.score
  const held = t - pos.openedAt
  if (pos.score < POLICY.exitScore) {
    const weak = weakest(tok.factors)
    return exit(w, pos, tok, t, `Score fell to ${pos.score}/100 (exit below ${POLICY.exitScore}); weakest is ${weak.label.toLowerCase()}: ${factorPhrase(weak.key, tok.signals)}.`)
  }
  if (held > DAY && tok.signals.volume24h < POLICY.minVolume24h)
    return exit(w, pos, tok, t, `24h volume dropped to ${fmtUsd(tok.signals.volume24h)}, under the ${fmtUsd(POLICY.minVolume24h)} floor.`)
  if (pos.strategy === 'range' && held > 2 * DAY) {
    const apr = currentApr(pos, tok)
    if (apr < POLICY.minFeeAprPct / 100)
      return exit(w, pos, tok, t, `Fee yield fell to ${aprText(apr)} a year, under the ${POLICY.minFeeAprPct}% floor; freeing the capital for newer pools.`)
  }
  if (pos.strategy === 'upOnly' && held > POLICY.upOnlyTimeoutH * HOUR) {
    const next = pos.rungs.findIndex((r) => !r.filledAt)
    if (next >= 0 && tok.price < pos.rungs[next].lo) {
      const filled = pos.rungs.length - pos.rungs.filter((r) => !r.filledAt).length
      return exit(w, pos, tok, t, filled ? `${filled} of ${pos.rungs.length} rungs filled; the price has stalled below rung ${next + 1} after ${POLICY.upOnlyTimeoutH}h, so the rest is closed.` : `No rung reached after ${POLICY.upOnlyTimeoutH}h; the launch thesis did not play out.`)
    }
  }
}

function collectAndBurn(w: World, rng: Rng, t: number) {
  let total = 0
  let n = 0
  for (const id of w.positionOrder) {
    const p = w.positions[id]
    if (p.pendingUsd > 0) {
      total += p.pendingUsd
      p.collectedUsd += p.pendingUsd
      if (p.pendingUsd > 0.01) n += 1
      p.pendingUsd = 0
    }
  }
  w.lastCollect = t
  if (total < 1) return
  const r = w.ratch
  const s0 = Math.sqrt(r.price)
  const s1 = s0 + total / r.L
  const bought = r.L * (1 / s0 - 1 / s1)
  r.price = s1 * s1
  r.burned += bought
  r.history.push({ t, p: r.price, burned: r.burned })
  const bb: Buyback = { id: nextId(w, 'b'), t, usd: total, ratch: bought, price: total / bought, positions: n, tx: txHash(rng) }
  w.buybacks.unshift(bb)
  if (w.buybacks.length > 400) w.buybacks.pop()
  pushEvent(w, {
    t,
    kind: 'buyback',
    title: `Bought back and burned ${Math.round(bought).toLocaleString('en-US')} RATCH`,
    detail: `Collected ${fmtUsd(total, { compact: false })} in trading fees from ${n} pool${n === 1 ? '' : 's'}, swapped it for RATCH at ${fmtPrice(bb.price)} and sent it to the burn address.`,
  })
}

// ---- market step ---------------------------------------------------------------------

/** Pull of the price back toward its fair value, per day. */
const REVERSION = 3

function fateDrift(tok: Token, t: number) {
  const ageD = (t - tok.launchedAt) / DAY
  switch (tok.sim.fate) {
    case 'gem':
      return { drift: ageD < 4 ? 0.45 : -0.05, volGrowth: ageD < 3 ? 0.12 : -0.1, liqGrowth: ageD < 4 ? 0.08 : 0 }
    case 'steady':
      return { drift: 0.02, volGrowth: -0.06, liqGrowth: 0.01 }
    case 'fade':
      return { drift: -0.3, volGrowth: -0.55, liqGrowth: -0.15 }
    case 'rug':
      return { drift: 0.15, volGrowth: 0, liqGrowth: 0.02 }
  }
}

function marketStep(w: World, rng: Rng, pos: Position, tok: Token, t: number, dt: number, live: boolean, traders: string[]) {
  const s = tok.signals
  const d = fateDrift(tok, t)
  const p0 = tok.price
  // Price oscillates around a fair value that trends with the token's fate. Volatility
  // is highest at launch and settles as the token matures.
  tok.sim.anchor += d.drift * dt
  const ageD = (t - tok.launchedAt) / DAY
  s.vol = FATE_TRAITS[tok.sim.fate].vol * (0.35 + 0.65 * Math.exp(-ageD / 3)) * (tok.sim.rugged ? 0.5 : 1)
  let ret = REVERSION * (tok.sim.anchor - Math.log(p0)) * dt + s.vol * Math.sqrt(dt) * normal(rng)
  let rugNow = false
  if (tok.sim.rugAt && !tok.sim.rugged && t >= tok.sim.rugAt) {
    ret = Math.log(range(rng, 0.05, 0.14))
    tok.sim.anchor += ret
    tok.sim.rugged = true
    tok.sim.otherLiq *= 0.04
    tok.sim.volRate *= 0.05
    rugNow = true
  }
  tok.sim.volRate *= Math.exp(d.volGrowth * dt)
  let stepVol = tok.sim.volRate * dt * Math.max(0.1, 1 + 0.6 * normal(rng))
  let swap: Swap | null = null
  if (live && rng() < 0.55) {
    // One visible swap per tick in a few pools, sized like a real retail trade.
    const usd = Math.exp(normal(rng) * 0.9) * Math.min(160, tok.sim.volRate / 1500 + 20) * Math.max(0.2, pos.volShare)
    const side: Swap['side'] = rng() < 0.52 + d.drift * 0.1 ? 'buy' : 'sell'
    ret += ((side === 'buy' ? 1 : -1) * usd) / Math.max(5_000, tok.sim.otherLiq * 2)
    stepVol += usd / Math.max(0.2, pos.volShare)
    swap = { id: nextId(w, 's'), t, side, usd, tokens: 0, trader: pick(rng, traders) }
  }
  tok.price = p0 * Math.exp(ret)
  if (swap) swap.tokens = swap.usd / tok.price
  tok.sim.otherLiq *= Math.sqrt(tok.price / p0) * Math.exp(d.liqGrowth * dt)

  // Signals the agent can observe.
  const decay = Math.exp(-dt)
  s.volume24h = s.volume24h * decay + stepVol
  s.liquidityUsd = tok.sim.otherLiq
  s.ageH += dt * 24
  const growth = tok.sim.fate === 'gem' ? 0.5 : tok.sim.fate === 'steady' ? 0.12 : tok.sim.fate === 'fade' ? -0.08 : tok.sim.rugged ? -0.4 : 0.3
  s.holders = Math.max(5, s.holders * Math.exp(growth * dt))
  s.holderGrowth = s.holderGrowth * decay + growth * (1 - decay)
  s.top10 = Math.min(0.95, Math.max(0.08, s.top10 + (tok.sim.fate === 'gem' ? -0.02 : tok.sim.fate === 'fade' || tok.sim.rugged ? 0.05 : 0) * dt))
  const trades = stepVol / 150
  const buyShare = Math.max(0.15, Math.min(0.85, 0.5 + ret * 2))
  s.buyers24h = s.buyers24h * decay + trades * buyShare * 0.6
  s.sellers24h = s.sellers24h * decay + trades * (1 - buyShare) * 0.6
  s.mentions24h = Math.max(0, s.mentions24h * decay + (stepVol / 400) * (tok.sim.fate === 'fade' ? 0.3 : 1))

  // Other LPs: in the main pool they track its liquidity; in a pool we created they
  // arrive over a couple of days once aggregators pick it up.
  if (pos.kind === 'join') pos.rivalLiq = tok.sim.otherLiq * 0.7
  else pos.rivalLiq += (tok.sim.otherLiq * 0.25 - pos.rivalLiq) * (1 - Math.exp(-dt / 2))

  // Fees: our share of the liquidity active at this price. Rivals are spread over ±200%.
  const ourL = activeL(pos, tok.price)
  if (ourL > 0) {
    const rivalL = liquidityFor(pos.rivalLiq, tok.price, tok.price / 3, tok.price * 3)
    const fee = stepVol * pos.volShare * pos.feeTier * (ourL / (ourL + rivalL))
    pos.feesUsd += fee
    pos.pendingUsd += fee
    const hk = hourKey(t)
    w.feeHours[hk] = (w.feeHours[hk] ?? 0) + fee
  }
  if (pos.strategy === 'range') {
    if (ourL > 0) pos.outSince = undefined
    else if (pos.outSince === undefined || pos.outAbove !== tok.price > pos.hi) {
      pos.outSince = t
      pos.outAbove = tok.price > pos.hi
    }
  }

  const poolVol = stepVol * pos.volShare
  tok.history.push({ t, p: tok.price, v: poolVol })
  if (tok.history.length > 5000) tok.history.splice(0, tok.history.length - 5000)

  if (swap) {
    pos.swaps.unshift(swap)
  } else if (!live && poolVol > 1) {
    const n = 1 + Math.floor(rng() * 3)
    for (let i = 0; i < n; i++) {
      const usd = (poolVol / n) * range(rng, 0.5, 1.5)
      pos.swaps.unshift({ id: nextId(w, 's'), t: t - Math.floor(rng() * 9 * MIN), side: rng() < 0.5 + ret * 3 ? 'buy' : 'sell', usd, tokens: usd / tok.price, trader: pick(rng, traders) })
    }
  }
  if (pos.swaps.length > 50) pos.swaps.length = 50

  // Guardrails that act immediately.
  if (rugNow || ret < Math.log(1 - POLICY.rugDropPct / 100)) {
    return exit(w, pos, tok, t, `Rug signal: price fell ${Math.round((1 - tok.price / p0) * 100)}% in one step and pool liquidity was pulled.`)
  }
  if (pos.strategy === 'upOnly') {
    fillRungs(w, pos, tok, t)
    if (pos.status !== 'active') return
  }
  if (positionWorth(pos, tok) < pos.depositedUsd * (1 - POLICY.stopLossPct / 100)) {
    return exit(w, pos, tok, t, `Stop loss: the position was worth ${Math.round((positionWorth(pos, tok) / pos.depositedUsd) * 100)}% of what went in.`)
  }
  if (pos.strategy === 'range' && pos.outSince !== undefined) {
    const out = t - pos.outSince
    if (pos.outAbove && out >= POLICY.rebalanceAfterMinutes * MIN) rebalance(w, pos, tok, t)
    else if (!pos.outAbove && out >= POLICY.belowRangeExitHours * HOUR)
      return exit(w, pos, tok, t, `Price stayed below the range for ${POLICY.belowRangeExitHours}h, leaving the position all ${tok.symbol}; exiting rather than chasing it down.`)
  }
  if (t - pos.lastReview >= HOUR) review(w, pos, tok, t)
}

function ratchStep(w: World, rng: Rng, t: number, dt: number) {
  const r = w.ratch
  r.price *= Math.exp(0.12 * Math.sqrt(dt) * normal(rng) - 0.015 * dt)
  r.history.push({ t, p: r.price, burned: r.burned })
  if (r.history.length > 6000) r.history.splice(0, r.history.length - 6000)
}

export interface StepOptions {
  live: boolean
  /** Expected new candidates in this step. */
  candidates: number
  scanned: number
  traders: string[]
  taken: Set<string>
}

export function step(w: World, rng: Rng, t: number, dt: number, o: StepOptions) {
  w.now = t
  w.cycle += 1
  for (const id of w.positionOrder) {
    const pos = w.positions[id]
    if (pos.status !== 'active') continue
    marketStep(w, rng, pos, w.tokens[pos.tokenId], t, dt, o.live, o.traders)
  }
  w.scanned += Math.round(o.scanned * (0.5 + rng()))
  let n = o.candidates
  while (n > 0) {
    if (n >= 1 || rng() < n) screen(w, rng, t - Math.floor(rng() * dt * DAY * 0.9), o.taken)
    n -= 1
  }
  let pending = 0
  for (const id of w.positionOrder) pending += w.positions[id].pendingUsd
  if (t - w.lastCollect >= POLICY.collectEveryHours * HOUR || pending >= POLICY.collectMinUsd) collectAndBurn(w, rng, t)
  ratchStep(w, rng, t, dt)
}

// ---- seeding ----------------------------------------------------------------------------

export const HISTORY_DAYS = 21
const STEP = 10 * MIN

export interface Sim {
  world: World
  rng: Rng
  traders: string[]
  taken: Set<string>
}

export function createSim(now: number, seed = 0x0ddba11): Sim {
  const rng = mulberry32(seed)
  const traders = Array.from({ length: 90 }, () => randomAddress(rng))
  const taken = new Set<string>(['RATCH'])
  const start = now - HISTORY_DAYS * DAY
  const ratchPrice = 0.0021
  const w: World = {
    now: start,
    startedAt: start,
    tokens: {},
    tokenOrder: [],
    positions: {},
    positionOrder: [],
    buybacks: [],
    events: [],
    treasury: { startUsd: 400_000, idleUsd: 400_000 },
    ratch: { supply0: 1e9, burned: 0, price: ratchPrice, L: 4e6, history: [{ t: start, p: ratchPrice, burned: 0 }] },
    feeHours: {},
    scanned: 0,
    candidates: 0,
    rejectedByGate: 0,
    rejectedByScore: 0,
    rejectedByLiquidity: 0,
    rejectedByCapacity: 0,
    pairsChecked: 0,
    lastCollect: start,
    cycle: 0,
    seq: 0,
  }
  const dt = STEP / DAY
  for (let t = start + STEP; t <= now; t += STEP) {
    step(w, rng, t, dt, { live: false, candidates: 95 * dt, scanned: 1300 * dt, traders, taken })
  }
  w.now = now
  return { world: w, rng, traders, taken }
}

/** One live step of `ms` real milliseconds. Mutates the world in place. */
export function liveStep(sim: Sim, ms: number) {
  const now = Date.now()
  step(sim.world, Math.random, now, ms / DAY, {
    live: true,
    // The demo scanner surfaces a candidate every ~40s so the log moves while you watch.
    candidates: ms / 40_000,
    scanned: (1300 * ms) / DAY + 0.4,
    traders: sim.traders,
    taken: sim.taken,
  })
}

// ---- aggregates for the dashboard -----------------------------------------------------------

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

export const ratchSupply = (w: World) => w.ratch.supply0 - w.ratch.burned
