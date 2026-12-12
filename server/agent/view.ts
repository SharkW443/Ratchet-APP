// The agent's state in the shape the dashboard renders (src/lib/world.ts types), in USD.
// Shapes match src/lib/world.ts (Token, Position, World); kept structural here so the
// server does not type-check the client's simulation module.
type Obj = Record<string, unknown>
type Token = Obj & { id: string; discoveredAt: number }
type Position = Obj
type PricePoint = { t: number; p: number; v: number }
type AgentEvent = Obj
type Buyback = Obj
type World = Obj
import { POLICY, type Gates, type Signals } from '../../src/lib/policy.ts'
import { keyProblem, NET, treasury } from './chain.ts'
import { CONFIG } from './config.ts'
import { activeLiquidityEth } from './market.ts'
import { priceFromTick, units } from './math.ts'
import { agent, pickStatus } from './agent.ts'
import { actor, isLive, liveBlocked } from './trader.ts'
import type { PoolRec, PosRec } from './state.ts'
import { holdOf, splitBurns } from './feeBooks.ts'
import { recentAlerts } from '../alerts.ts'

const CH = CONFIG.chain
// ids are prefixed by chain: the same pool id or token address can exist on both chains
const short = CH === 'robinhood' ? 'rh' : 'ely'
const tid = (poolId: string) => `${short}-${poolId}`
const pid = (id: string) => `${short}-${id}`

const NO_GATES: Gates = { verified: false, noMint: false, canSell: false, lowTax: false, lpSafe: false, deployerClean: true }
const hash = (s: string) => { let h = 2166136261; for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619); return h >>> 0 }

export interface LiveInfo {
  chain: string
  chainName: string
  /** Gas coin of the chain: ETH or HYPE. */
  native: string
  explorer: string
  /** RATCHET trades on this chain; elsewhere fees wait for the bridge. */
  ratchetChain: boolean
  mode: 'live' | 'paper'
  paused: boolean
  wallet: string | null
  walletEth: number
  /** Wrapped native coin and stablecoin in the treasury, counted in its idle value. */
  walletWrapped?: number
  walletStable?: number
  ethUsd: number
  feeVaultEth: number
  feeVaultUsd: number
  /** The vault buys $RATCHET once it holds this much of the gas coin. */
  buybackMinEth: number
  paperEth: number
  caps: { totalUsd: number; positionUsd: number }
  ratchetAddress: string | null
  ratchetPool: string | null
  review: boolean
  lastTickAt: number
  lastTickMs: number
  lastError: string | null
  liveBlocked: string | null
  /** Tokens the agent could not sell yet and keeps trying to (see sweepLeftovers in server/agent/agent.ts). */
  leftovers?: { symbol: string; since: number; tries: number; lastError: string | null }[]
  unsettled?: { hash: string; label: string; at: number }[]
  reconcile?: string | null
  /** Exits a stop rule took in the last 24 hours, newest first (server/alerts.ts); /api/health lists them. */
  alerts?: { t: number; title: string; detail: string; tx: string | null }[]
  /** Set by the worker: the live positions left with no stop running, and the setting that does it. */
  stopsOff?: string | null
  cursor: string
  watching: number
  /** Ratchet Picks the agent received and the ones it provides to. */
  picks: { updatedAt: number; providing: string[]; seen: string[] }
}

export type LiveWorld = World & { live: LiveInfo }

function signalsOf(p: PoolRec, E: number): Signals {
  return p.signals ?? { ageH: 0, liquidityUsd: activeLiquidityEth(p) * E, volume24h: 0, holders: 0, holderGrowth: 0, top10: 1, buyers24h: 0, sellers24h: 0, mentions24h: 0, vol: 0, taxPct: 0, routed: {} }
}

function tokenOf(p: PoolRec, E: number, full: boolean): Token {
  const keep = full ? p.buckets : p.buckets.slice(-144)
  const history: PricePoint[] = keep.map((b) => ({ t: b.t, p: b.p * E, v: b.v * E }))
  const sig = { ...signalsOf(p, E), ageH: (Date.now() - p.createdAt) / 3_600_000 }
  return {
    id: tid(p.id), symbol: p.symbol, name: p.name, chain: CH, address: p.token, deployer: p.creator,
    launchedAt: p.createdAt, discoveredAt: p.createdAt, artSeed: hash(p.token), price: p.price * E, history,
    signals: sig, gates: p.gates ?? NO_GATES,
    factors: p.factors ?? { volume: 0, holders: 0, flow: 0, liquidity: 0, attention: 0, yield: 0 },
    score: p.score ?? 0, verdict: p.verdict === 'entered' ? 'entered' : 'rejected', reason: (p.reason ?? '').replace(/\bBellows Pick/g, 'Ratchet Pick'),
    positionId: p.positionId ? pid(p.positionId) : undefined, rugged: p.rugged, checks: p.checks, review: p.review,
  }
}

function positionOf(pos: PosRec, p: PoolRec, E: number, mine: number): Position {
  const d = pos.decimals
  const rungs = pos.nfts.map((n) => {
    const lo = priceFromTick(n.tickUpper, d) * E
    const hi = priceFromTick(n.tickLower, d) * E
    const tokens = units(BigInt(n.tokensFull), d)
    const L = tokens / (1 / Math.sqrt(lo) - 1 / Math.sqrt(hi))
    return { lo, hi, L, tokens, filledAt: n.filledAt, outUsd: n.outUsd }
  })
  const range = pos.strategy === 'range'
  const liqUsd = activeLiquidityEth(p) * E
  const hold = holdOf(pos)
  const open = pos.status === 'active'
  const spareTok = open ? units(BigInt(pos.spareTokens), d) : 0
  const spareEth = open ? Number(BigInt(pos.spareEth ?? '0')) / 1e18 : 0
  const feeTok = open ? units(BigInt(pos.feeTokens), d) : 0
  return {
    id: pid(pos.id), tokenId: tid(pos.poolId), chain: CH, dex: 'Uniswap v4', strategy: pos.strategy, kind: 'join', pair: NET.native,
    poolAddress: pos.poolId, volShare: 1, rivalLiq: Math.max(0, liqUsd - mine),
    venue: { kind: 'join', joinApr: 0 }, feeTier: p.fee / 1e6, openedAt: pos.openedAt, closedAt: pos.closedAt, status: pos.status,
    scoreAtEntry: pos.scoreAtEntry, score: pos.score, thesis: pos.thesis.replace(/\bBellows Pick/g, 'Ratchet Pick'), depositedUsd: pos.depositedUsd,
    L: range ? rungs[0].L : 0, lo: range ? rungs[0].lo : rungs[0]?.lo ?? 0, hi: range ? rungs[0].hi : rungs[rungs.length - 1]?.hi ?? 0,
    rungs: range ? [] : rungs,
    entryPrice: pos.entryPriceEth * pos.ethUsdAtEntry,
    // the coins it held once in place at the opening, its native coin at today's price (the site values
    // the token leg at today's price too): what holding them instead would be worth now
    base: { token: hold.tokens, usd: hold.eth * E },
    hold: { tokens: hold.tokens, eth: hold.eth, usd: hold.tokens * p.price * E + hold.eth * E, estimated: hold.estimated },
    // coins the position keeps in the wallet beside its range: part of its value (positionValue + spareUsd)
    spareTokens: spareTok, spareEth: spareEth, spareUsd: (spareTok * p.price + spareEth) * E,
    // fee tokens collected and not sold yet: they go to the burn, not to the position's value
    feeTokens: feeTok, feeTokensUsd: feeTok * p.price * E,
    realizedUsd: pos.realizedUsd, feesUsd: pos.feesUsd, pendingUsd: pos.pendingUsd, collectedUsd: pos.collectedUsd,
    outSince: pos.outSince, outAbove: pos.outAbove, lastReview: pos.lastReview, rebalances: pos.rebalances,
    exitValueUsd: pos.exitValueUsd, exitReason: pos.exitReason,
    events: pos.events.map((e) => ({ t: e.t, kind: e.kind, text: e.text, tx: e.tx })),
    swaps: p.swaps.slice(-30).reverse().map((x) => ({ id: x.id, t: x.t, side: x.side, usd: x.eth * E, tokens: x.tokens, trader: x.trader })),
    paper: pos.paper, txs: pos.txs,
    pick: pos.pick ? { pair: pos.pick.pair, label: pos.pick.label, rebalanceAfterSec: pos.pick.rebalanceAfterSec, edgePct: pos.pick.edgePct } : undefined,
  }
}

/** A minimal pool record rebuilt from a position, for pools the state no longer keeps. */
function stubPool(pos: PosRec): PoolRec {
  return {
    id: pos.poolId, token: pos.token, fee: 0, tickSpacing: 0, createdBlock: '0', createdAt: pos.openedAt, creator: '',
    symbol: pos.symbol, name: pos.symbol, decimals: pos.decimals, totalSupply: '0', sqrtP: '0', tick: 0, liquidity: '0',
    price: pos.entryPriceEth, buckets: [], swaps: [], liqAdded: '0', liqRemoved: '0', removals: 0, ranges: {},
    liqNet: '0', liqPeak: '0', rugged: false, status: 'dropped', evaluations: 0, verdict: 'entered',
    reason: pos.thesis, score: pos.scoreAtEntry, positionId: pos.id, pick: !!pos.pick,
  }
}

/** Wrapped native coin and stablecoin the treasury holds beside its native balance: the pool
 *  arbitrage trades with them (see server/propamm/taker.ts). Read by the worker every 20 s. */
let walletTokens = { wrapped: 0, stable: 0, ratchetUsd: 0 }
/** `ratchetUsd`: the treasury's $RATCHET (on the chain it trades on) that no position keeps beside its
 *  range, at the pool's price: it would be counted nowhere else. */
export function setWalletTokens(t: { wrapped: number; stable: number; ratchetUsd?: number }) {
  walletTokens = { ratchetUsd: 0, ...t }
}

export function buildWorld(): LiveWorld {
  const st = agent.s
  const E = st.ethUsd || 0
  const tokens: Record<string, Token> = {}
  const positions: Record<string, Position> = {}
  for (const id of st.positionOrder) {
    const pos = st.positions[id]
    if (!pos) continue
    // a closed position whose pool record was pruned still shows, from what the position kept
    const p = st.pools[pos.poolId] ?? stubPool(pos)
    tokens[tid(p.id)] = tokenOf(p, E, true)
    const mineEst = pos.status === 'active' ? pos.depositedUsd : 0
    positions[pid(id)] = positionOf(pos, p, E, mineEst)
  }
  const decided = Object.values(st.pools)
    .filter((p) => p.verdict === 'rejected' && !tokens[tid(p.id)])
    .sort((a, b) => (b.firstVerdictAt ?? 0) - (a.firstVerdictAt ?? 0))
    .slice(0, 100)
  for (const p of decided) tokens[tid(p.id)] = tokenOf(p, E, false)
  const tokenOrder = Object.values(tokens).sort((a, b) => a.discoveredAt - b.discoveredAt).map((t) => t.id)
  // newest first, as the dashboard expects; rejections never push real decisions out
  const kept = [...st.events.filter((e) => e.kind !== 'reject').slice(-400), ...st.events.filter((e) => e.kind === 'reject').slice(-200)]
  const events: AgentEvent[] = kept
    .sort((a, b) => b.t - a.t)
    // events logged before the rename still say "Bellows Pick"
    .map((e) => ({ ...e, title: e.title.replace(/\bBellows Pick/g, 'Ratchet Pick'), id: pid(String(e.id)), tokenId: e.tokenId ? tid(e.tokenId) : undefined, positionId: e.positionId ? pid(e.positionId) : undefined, chain: CH }))
  const buybacks: Buyback[] = [...st.buybacks].reverse().map((b) => ({ id: pid(b.id), t: b.t, usd: b.usd, ratchet: b.ratchet, price: b.price, positions: b.positions, tx: b.tx, ...(b.paper ? { paper: true } : {}) }))
  const feeEth = Number(BigInt(st.feeEth)) / 1e18
  const balEth = isLive() ? Number(agent.walletWei) / 1e18 : Number(BigInt(st.paperEth)) / 1e18
  // the native coin positions keep beside their ranges is theirs: counted in treasury.spareUsd
  const spareUsd = Object.values(positions).reduce((a, x) => a + (Number(x.spareUsd) || 0), 0)
  const spareNative = Object.values(positions).reduce((a, x) => a + (Number(x.spareEth) || 0), 0)
  const idleEth = Math.max(0, balEth - feeEth - spareNative)
  const r = st.ratchet
  // only once a pass over the token's logs reached the head: a cut-short first pass would miss burns
  const split = r?.burns && r.burnsDone ? splitBurns(r.burns, st.buybacks.filter((b) => !b.paper).map((b) => b.tx), treasury?.address) : null
  const boughtBy = new Map(st.buybacks.filter((b) => !b.paper).map((b) => [b.tx.toLowerCase(), b]))
  return {
    now: Date.now(),
    startedAt: st.startedAt,
    tokens, tokenOrder, positions, positionOrder: st.positionOrder.map(pid).filter((id) => positions[id]),
    buybacks, events,
    // the native coin outside the fee vault, plus the wrapped coin and dollars the treasury also holds
    treasury: { startUsd: st.startUsd, idleUsd: idleEth * E + (isLive() ? walletTokens.wrapped * E + walletTokens.stable + walletTokens.ratchetUsd : 0), spareUsd },
    ratchet: {
      supply0: r?.supply ?? 0, burned: r?.burned ?? 0, price: r?.price ?? 0, L: 0, history: r?.history ?? [],
      // where the burned supply came from, once the token's logs are read (null before)
      burnedBy: split,
      // every transfer to the burn address, newest first: a buyback, fees the treasury burned as they
      // came (the worker adds the dollars of the market making's), or anyone else
      burns: split
        ? [...r!.burns!].sort((a, b) => b.t - a.t).slice(0, 100).map((d) => {
            const b = boughtBy.get(d.tx.toLowerCase())
            const kind = b ? 'buyback' : treasury && d.from === treasury.address.toLowerCase() ? 'fees' : 'other'
            return { t: d.t, ratchet: d.amount, kind, from: d.from, tx: d.tx, usd: b ? b.usd : null }
          })
        : null,
    },
    feeHours: st.feeHours,
    // pools that reached a verdict, so each funnel step is a subset of the one above
    scanned: st.counters.scanned,
    candidates: st.counters.rejectedByGate + st.counters.rejectedByScore + st.counters.rejectedByLiquidity + st.counters.rejectedByCapacity + st.positionOrder.length,
    rejectedByGate: st.counters.rejectedByGate, rejectedByScore: st.counters.rejectedByScore,
    rejectedByLiquidity: st.counters.rejectedByLiquidity, rejectedByCapacity: st.counters.rejectedByCapacity,
    pairsChecked: 0, lastCollect: st.lastCollect, cycle: st.cycle, seq: st.seq,
    live: {
      chain: CH,
      chainName: NET.name,
      native: NET.native,
      explorer: NET.explorer,
      ratchetChain: CONFIG.chain === CONFIG.ratchetChain,
      mode: isLive() ? 'live' : 'paper',
      paused: st.paused,
      wallet: treasury?.address ?? null,
      walletEth: Number(agent.walletWei) / 1e18,
      walletWrapped: walletTokens.wrapped,
      walletStable: walletTokens.stable,
      ethUsd: E,
      feeVaultEth: feeEth,
      feeVaultUsd: feeEth * E,
      buybackMinEth: CONFIG.buybackMinEth,
      paperEth: isLive() ? 0 : balEth,
      caps: { totalUsd: CONFIG.maxTotalUsd, positionUsd: CONFIG.maxPositionUsd },
      ratchetAddress: CONFIG.ratchetAddress ?? null,
      ratchetPool: r?.poolId ?? null,
      review: CONFIG.review,
      lastTickAt: agent.lastTickAt,
      lastTickMs: agent.lastTickMs,
      lastError: st.lastError ?? null,
      liveBlocked: liveBlocked() ?? keyProblem,
      leftovers: Object.entries(st.leftovers ?? {}).map(([id, l]) => ({ symbol: st.pools[id]?.symbol ?? id.slice(0, 10), since: l.since, tries: l.tries, lastError: l.lastError ?? null })),
      unsettled: (st.unsettled ?? []).map((u) => ({ hash: u.hash, label: u.label, at: u.at })),
      reconcile: st.reconcile ?? null,
      alerts: recentAlerts(st.events, Date.now()).map((e) => ({ t: e.t, title: e.title, detail: e.detail, tx: e.tx ?? null })),
      cursor: st.cursor,
      watching: Object.values(st.pools).filter((p) => p.status === 'watch' && !p.verdict).length,
      picks: pickStatus(),
    },
  }
}

export const actorAddress = actor
export const policyView = POLICY
