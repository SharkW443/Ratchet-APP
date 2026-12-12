// Runs the chat agent's tools in the browser against the state the agent server publishes.
// Every tool is read-only.

import type { Pick, PoolRow, StrategyAnswer } from './pools'
import { INDEX_KEY, indexKey, type IndexDetail, type IndexSummary, type LaunchpadChain } from './indexes'
import type { AgentToolName } from './agentSpec'
import { CHAINS, getChain, type ChainId } from './chains'
import { pickPrincipal, rlpPrincipal, rlpVsHold } from './figures'
import { FACTORS, GATES, POLICY } from './policy'
import { getWorld } from './store'
import {
  boughtBackUsd,
  burnedBy,
  currentApr,
  DAY,
  deployedUsd,
  dollarPickRows,
  feesSince,
  hodlValue,
  HOUR,
  isInRange,
  feesEarned,
  multisigUsd,
  propAmmUsd,
  positionPnl,
  positionValue,
  positionWorth,
  spareUsd,
  STRATEGY_LABEL,
  totalFees,
  treasuryValue,
  waitingToBurn,
  type EventKind,
  type Position,
  type Token,
  type World,
} from './world'
import { API } from './api'

const r2 = (n: number) => Math.round(n * 100) / 100
const iso = (t: number) => new Date(t).toISOString()
const clampLimit = (n: unknown, max: number) => Math.max(1, Math.min(max, Math.floor(Number(n) || 10)))
const ticker = (s: unknown) => String(s ?? '').trim().replace(/^\$/, '').toUpperCase()

function feeApr(p: Position, now: number) {
  const days = Math.max(1 / 24, ((p.closedAt ?? now) - p.openedAt) / DAY)
  return (p.feesUsd / p.depositedUsd) * (365 / days)
}

function strategyKey(p: Position) {
  return p.strategy === 'upOnly' ? 'upOnly' : p.kind
}

function row(w: World, p: Position) {
  const tok = w.tokens[p.tokenId]
  return {
    id: p.id,
    token: `$${tok.symbol}`,
    pool: `${tok.symbol}/${p.pair}`,
    chain: getChain(p.chain).name,
    dex: p.dex,
    strategy: strategyKey(p),
    strategy_label: STRATEGY_LABEL[p.strategy] + (p.kind === 'create' ? ' (pair created by the agent)' : ''),
    status: p.status,
    in_range: p.status === 'active' ? isInRange(p, tok) : null,
    opened_at: iso(p.openedAt),
    closed_at: p.closedAt ? iso(p.closedAt) : null,
    deposited_usd: r2(p.depositedUsd),
    // the range and the coins it keeps beside it
    value_usd: p.status === 'active' ? r2(positionValue(p, tok) + spareUsd(p)) : null,
    kept_beside_range_usd: p.status === 'active' && spareUsd(p) >= 0.005 ? r2(spareUsd(p)) : undefined,
    fee_tokens_not_sold_usd: p.status === 'active' && (p.feeTokensUsd ?? 0) >= 0.005 ? r2(p.feeTokensUsd ?? 0) : undefined,
    taken_out_usd: r2(p.realizedUsd + (p.status === 'exited' ? (p.exitValueUsd ?? 0) : 0)),
    principal_change_usd: r2(positionPnl(p, tok)),
    principal_change_pct: r2((positionPnl(p, tok) / p.depositedUsd) * 100),
    fees_usd: r2(p.feesUsd),
    fee_apr_pct: Math.round(feeApr(p, w.now) * 100),
    score_now: p.score,
    score_at_entry: p.scoreAtEntry,
    exit_reason: p.exitReason ?? null,
  }
}

/** How near a position is to an exit rule, 0 (far) to 1 (at the line). */
function exitPressure(w: World, p: Position) {
  const tok = w.tokens[p.tokenId]
  const worth = positionWorth(p, tok)
  const stopGap = (worth / p.depositedUsd - (1 - POLICY.stopLossPct / 100)) / (POLICY.stopLossPct / 100)
  const scoreGap = (p.score - POLICY.exitScore) / (100 - POLICY.exitScore)
  const below = p.strategy === 'range' && p.outSince !== undefined && !p.outAbove ? (w.now - p.outSince) / (POLICY.belowRangeExitHours * HOUR) : 0
  return Math.max(1 - Math.min(stopGap, 1), 1 - Math.min(scoreGap, 1), below)
}

function findPosition(w: World, q: unknown) {
  const s = String(q ?? '').trim()
  if (w.positions[s]) return w.positions[s]
  const t = ticker(s)
  const matches = w.positionOrder.map((id) => w.positions[id]).filter((p) => w.tokens[p.tokenId].symbol === t)
  return matches.find((p) => p.status === 'active') ?? matches[matches.length - 1]
}

function triggers(w: World, p: Position, tok: Token) {
  const worth = positionWorth(p, tok)
  const list: Record<string, unknown>[] = [
    { rule: `score >= ${POLICY.exitScore}`, now: p.score },
    { rule: `stop loss at -${POLICY.stopLossPct}%`, worth_usd: r2(worth), floor_usd: r2(p.depositedUsd * (1 - POLICY.stopLossPct / 100)) },
    { rule: `24h volume >= ${POLICY.minVolume24h} after the first day`, now_usd: Math.round(tok.signals.volume24h) },
  ]
  if (p.strategy === 'range') {
    list.push({ rule: `fee yield >= ${POLICY.minFeeAprPct}% a year after two days`, now_pct: Math.round(currentApr(p, tok) * 100) })
    list.push({
      rule: `re-centre after ${POLICY.rebalanceAfterMinutes / 60}h above range; exit after ${POLICY.belowRangeExitHours}h below range`,
      price_vs_range: isInRange(p, tok) ? 'inside' : p.outAbove ? 'above' : 'below',
      minutes_outside: p.outSince !== undefined ? Math.round((w.now - p.outSince) / 60_000) : 0,
    })
  } else {
    const next = p.rungs.findIndex((r) => !r.filledAt)
    list.push({ rule: `next rung within ${POLICY.upOnlyTimeoutH}h of opening`, next_rung: next < 0 ? null : next + 1, next_rung_starts_at: next < 0 ? null : p.rungs[next].lo, price: tok.price })
  }
  return list
}

/** The treasury's $RATCHET market making as the server reports it (/api/state propamm[].ratchetLp). */
interface RlpBurn { t: number; ratchet: number; usd: number; tx: string | null }
interface RlpPos {
  id?: string
  status: 'active' | 'closed'
  openedAt: number
  closedAt: number | null
  closeReason?: string | null
  depositUsd: number
  worthUsd: number
  owedUsd?: number
  feesUsd: number
  feesEthUsd?: number
  burnedRatchet?: number
  gasUsd: number
  pnlUsd: number
  vsHoldUsd: number | null
  entryCostUsd?: number | null
  entryCostPct?: number | null
  entryTx?: string | null
  inRange: boolean | null
  loPerM: number | null
  hiPerM: number | null
  pricePerM: number | null
  rebalances?: number
  outSince?: number | null
  tokenId?: string | null
  txs?: string[]
  log?: { t: number; text: string; tx?: string }[]
}
interface RlpView { status: string; reason?: string; pool: { id: string; feePct: number; hook: string } | null; feesUsd?: number; burnedRatchet?: number; feesEthUsd?: number; toBurnUsd?: number; ethFeesWaitingUsd?: number; burns?: RlpBurn[]; position: RlpPos | null }
type DeadBurn = { t: number; ratchet: number; kind: string; tx: string; usd: number | null }

function ratchetLpOf(w: World): { chain: string; v: RlpView } | null {
  for (const p of (w.propamm ?? []) as { chain: string; ratchetLp?: RlpView | null }[]) if (p.ratchetLp?.position) return { chain: p.chain, v: p.ratchetLp }
  return null
}

const RATCHET_IDS = new Set(['ratchet', 'rh-ratchet', 'RATCHET'])

function ratchetRow(r: { chain: string; v: RlpView }) {
  const p = r.v.position!
  const days = Math.max(1 / 24, ((p.closedAt ?? Date.now()) - p.openedAt) / DAY)
  return {
    id: 'ratchet',
    token: '$RATCHET',
    pool: '$RATCHET/ETH, its launch pool (QHooks)',
    chain: getChain(r.chain as ChainId).name,
    dex: 'Uniswap v4',
    strategy: 'ratchetMarketMaking',
    strategy_label: "The treasury's $RATCHET market making",
    status: p.status === 'active' ? 'active' : 'exited',
    in_range: p.status === 'active' ? p.inRange : null,
    opened_at: iso(p.openedAt),
    closed_at: p.closedAt ? iso(p.closedAt) : null,
    deposited_usd: r2(p.depositUsd),
    value_usd: p.status === 'active' ? r2(p.worthUsd - (p.owedUsd ?? 0)) : null,
    taken_out_usd: p.status === 'active' ? 0 : r2(p.worthUsd),
    // after gas and the opening's buy of $RATCHET, fees aside: the figure the site shows
    principal_change_usd: r2(rlpPrincipal(p)),
    principal_change_pct: r2((rlpPrincipal(p) / Math.max(1e-9, p.depositUsd)) * 100),
    fees_usd: r2(p.feesUsd),
    fee_apr_pct: Math.round((p.feesUsd / Math.max(1e-9, p.depositUsd)) * (365 / days) * 100),
    score_now: null,
    score_at_entry: null,
    exit_reason: p.closeReason ?? null,
  }
}

function marketMaking(r: { chain: string; v: RlpView } | null) {
  if (!r) return null
  const p = r.v.position!
  return {
    status: p.status,
    pool_fee_pct: r.v.pool?.feePct ?? null,
    deposit_usd: r2(p.depositUsd),
    worth_usd: r2(p.worthUsd),
    // fees aside, after gas and the opening's buy: the site's principal figure
    principal_change_usd: r2(rlpPrincipal(p)),
    // every fee it earned, collected (burned or set aside) and not, on top of its principal
    result_after_gas_with_fees_usd: r2(rlpPrincipal(p) + p.feesUsd),
    entry_cost_usd: p.entryCostUsd == null ? null : r2(p.entryCostUsd),
    entry_cost_pct: p.entryCostPct == null ? null : r2(p.entryCostPct),
    fees_usd: r2(p.feesUsd),
    owed_usd: r2(p.owedUsd ?? 0),
    burned_ratchet: Math.round(p.burnedRatchet ?? 0),
    eth_fees_usd: r2(r.v.feesEthUsd ?? 0),
    eth_fees_given_to_burn_usd: r2(r.v.toBurnUsd ?? 0),
    eth_fees_waiting_usd: r2(r.v.ethFeesWaitingUsd ?? 0),
    in_range: p.inRange,
    range_per_million_usd: !p.loPerM || !p.hiPerM ? null : { lo: r2(p.loPerM), hi: r2(p.hiPerM ?? 0), now: r2(p.pricePerM ?? 0) },
    // against holding the coins it bought, fees aside, after gas and the opening's buy (the site's figure)
    vs_hold_usd: rlpVsHold(p) === null ? null : r2(rlpVsHold(p)!),
    gas_usd: r2(p.gasUsd),
    re_centres: p.rebalances ?? 0,
  }
}

/** A dollar pick as a list_positions row (server/agent/dollarPicks.ts). */
function pickRowOf(w: World, p: ReturnType<typeof dollarPickRows>[number]) {
  const days = Math.max(1 / 24, ((p.closedAt ?? w.now) - p.openedAt) / DAY)
  const principal = pickPrincipal(p)
  return {
    id: `pick-${p.chain}-${p.id}`,
    token: `$${p.symbol}`,
    pool: p.pair,
    chain: getChain(p.chain).name,
    dex: 'Uniswap v4',
    strategy: 'dollarPick',
    strategy_label: `Dollar pick: a Ratchet Pick paired with a stablecoin, held with the treasury's dollars (${p.range})`,
    status: p.status,
    in_range: p.status === 'active' ? p.inRange : null,
    opened_at: iso(p.openedAt),
    closed_at: p.closedAt ? iso(p.closedAt) : null,
    deposited_usd: r2(p.depositUsd),
    value_usd: p.status === 'active' ? r2(p.worthUsd - p.feesUsd) : null,
    taken_out_usd: p.status === 'active' ? 0 : r2(p.worthUsd),
    // after gas, fees aside (its fees went into its range and came back with it; they go to the burn)
    principal_change_usd: r2(principal),
    principal_change_pct: r2((principal / Math.max(1e-9, p.depositUsd)) * 100),
    result_after_gas_with_fees_usd: r2(p.pnlUsd),
    fees_usd: r2(p.feesUsd),
    fee_apr_pct: Math.round((p.feesUsd / Math.max(1e-9, p.depositUsd)) * (365 / days) * 100),
    score_now: null,
    score_at_entry: null,
    exit_reason: p.exitReason ?? null,
  }
}

const KIND_FILTER: Record<string, EventKind[] | null> = {
  all: null,
  entries: ['enter', 'create', 'launch'],
  profits: ['fill'],
  exits: ['exit', 'alert', 'rebalance'],
  stops: ['alert'],
  burns: ['buyback'],
  rejections: ['reject'],
}

export function runTool(name: AgentToolName | string, input: Record<string, unknown>): string {
  const w = getWorld()
  const all = w.positionOrder.map((id) => w.positions[id])
  switch (name) {
    case 'get_overview': {
      const treasury = treasuryValue(w)
      // what waits to be burned, as the home and burn pages show it
      const waiting = waitingToBurn(w)
      const by = w.ratchet.burned > 0 ? burnedBy(w) : null
      const picks = dollarPickRows(w)
      const rlp = ratchetLpOf(w)
      const count = (f: (p: Position) => boolean) => ({ opened: all.filter(f).length, active: all.filter((p) => f(p) && p.status === 'active').length })
      return JSON.stringify({
        as_of: iso(w.now),
        mode: w.live?.mode ?? 'unknown',
        new_entries_paused: w.live?.paused ?? null,
        caps_usd: w.live?.caps ?? null,
        fee_vault_usd: w.live ? r2(w.live.feeVaultUsd) : null,
        ratchet_address: w.live?.ratchetAddress ?? null,
        treasury_usd: r2(treasury),
        project_total_usd: r2(treasury + propAmmUsd(w) + multisigUsd(w)),
        treasury_start_usd: w.treasury.startUsd,
        deployed_usd: r2(deployedUsd(w) + (w.treasury.picksUsd ?? 0) + (w.treasury.ratchetLpUsd ?? 0) + (w.treasury.ownLpUsd ?? 0)),
        ratchet_market_making_usd: r2(w.treasury.ratchetLpUsd ?? 0),
        agent_managed_own_liquidity_usd: r2(w.treasury.ownLpUsd ?? 0),
        dollar_picks_usd: r2(w.treasury.picksUsd ?? 0),
        idle_usd: r2(w.treasury.idleUsd),
        fees_24h_usd: r2(feesSince(w, w.now - DAY)),
        fees_all_time_usd: r2(totalFees(w)),
        fees_earned_all_pools_usd: r2(feesEarned(w)),
        // the server's count, as the home and burn pages show it: fee vault, fees in the ranges, fee tokens
        // not sold, the market making's fees and every book's profit not yet set aside
        fees_waiting_for_next_buyback_usd: r2(waiting.totalUsd),
        fees_waiting_by_chain_usd: Object.fromEntries(waiting.byChain.map((c) => [getChain(c.chain).name, r2(c.usd)])),
        ratchet_bought_back_usd: r2(boughtBackUsd(w)),
        ratchet_burned: Math.round(w.ratchet.burned),
        ratchet_burned_pct_of_supply: r2((w.ratchet.burned / w.ratchet.supply0) * 100),
        ratchet_burned_by: by ? { buybacks: Math.round(by.buybacks), fees_burned_directly: Math.round(by.fees), from_fees: Math.round(by.buybacks + by.fees), sent_by_other_wallets: Math.round(by.others) } : null,
        ratchet_price_usd: w.ratchet.price,
        ratchet_market_making: marketMaking(ratchetLpOf(w)),
        positions: {
          join: count((p) => p.strategy === 'range' && p.kind === 'join'),
          create: count((p) => p.kind === 'create'),
          upOnly: count((p) => p.strategy === 'upOnly'),
          ratchet_market_making: { opened: rlp ? 1 : 0, active: rlp?.v.position?.status === 'active' ? 1 : 0 },
          dollar_picks: { opened: picks.length, active: picks.filter((p) => p.status === 'active').length },
        },
        funnel: {
          contracts_seen: w.scanned,
          new_pools_screened: w.candidates,
          below_min_liquidity: w.rejectedByLiquidity,
          failed_safety_gates: w.rejectedByGate,
          scored_below_entry: w.rejectedByScore,
          qualified_but_no_room_under_caps: w.rejectedByCapacity,
          positions_opened: all.length,
        },
      })
    }
    case 'list_positions': {
      const status = String(input.status ?? 'active')
      const strategy = String(input.strategy ?? 'all')
      const sort = String(input.sort_by ?? 'fees')
      const key: Record<string, (p: Position) => number> = {
        fees: (p) => p.feesUsd,
        apr: (p) => feeApr(p, w.now),
        pnl: (p) => positionPnl(p, w.tokens[p.tokenId]) / p.depositedUsd,
        newest: (p) => p.openedAt,
        closest_to_exit: (p) => (p.status === 'active' ? exitPressure(w, p) : -1),
      }
      const list = all
        .filter((p) => status === 'all' || p.status === status)
        .filter((p) => strategy === 'all' || strategyKey(p) === strategy)
        .sort((a, b) => (key[sort] ?? key.fees)(b) - (key[sort] ?? key.fees)(a))
        .slice(0, clampLimit(input.limit, 25))
      const rows: Record<string, unknown>[] = list.map((p) => ({ ...row(w, p), ...(sort === 'closest_to_exit' ? { exit_pressure: r2(exitPressure(w, p)) } : {}) }))
      // the treasury's $RATCHET market making and the dollar picks, beside the agent's positions
      const rlp = ratchetLpOf(w)
      if (rlp && strategy === 'all') {
        const rr = ratchetRow(rlp)
        if (status === 'all' || rr.status === status) rows.push(rr)
      }
      if (strategy === 'all') for (const d of dollarPickRows(w)) if (status === 'all' || d.status === status) rows.push(pickRowOf(w, d))
      return JSON.stringify({ count: rows.length, positions: rows })
    }
    case 'get_position': {
      const rlp = ratchetLpOf(w)
      if (rlp && RATCHET_IDS.has(String(input.position ?? '').trim().replace(/^\$/, ''))) {
        const p = rlp.v.position!
        return JSON.stringify({
          ...ratchetRow(rlp),
          ...marketMaking(rlp),
          pool_id: rlp.v.pool?.id ?? null,
          hook: rlp.v.pool?.hook ?? null,
          position_nft: p.tokenId ?? null,
          entry_tx: p.entryTx ?? null,
          out_of_range_since: p.outSince ? iso(p.outSince) : null,
          thesis: "The treasury provides both sides of $RATCHET's launch pool, as a market maker would; its fees go to the $RATCHET burn.",
          fee_burns: (rlp.v.burns ?? []).slice(0, 10).map((b) => ({ at: iso(b.t), ratchet_burned: Math.round(b.ratchet), usd: r2(b.usd), tx: b.tx })),
          transactions: p.txs ?? [],
          timeline: (p.log ?? []).slice(0, 12).map((e) => ({ at: iso(e.t), text: e.text, tx: e.tx ?? null })),
        })
      }
      const p = findPosition(w, input.position)
      if (!p) return JSON.stringify({ error: `No position found for "${String(input.position)}". Use list_positions to see ids.` })
      const tok = w.tokens[p.tokenId]
      const chain = getChain(p.chain)
      return JSON.stringify({
        ...row(w, p),
        price_now: tok.price,
        entry_price: p.entryPrice,
        range: { lo: p.lo, hi: p.hi },
        rungs: p.strategy === 'upOnly' ? p.rungs.map((r, k) => ({ rung: k + 1, lo: r.lo, hi: r.hi, tokens: Math.round(r.tokens), filled: Boolean(r.filledAt), sold_for_usd: r.outUsd ? r2(r.outUsd) : null })) : undefined,
        vs_holding_usd: r2(positionWorth(p, tok) - hodlValue(p, tok)),
        pool: `${tok.symbol}/${chain.quote} on ${chain.dex}`,
        paper: Boolean(p.paper),
        transactions: p.txs ?? [],
        other_lps_usd: Math.round(p.rivalLiq),
        thesis: p.thesis,
        score_breakdown: Object.fromEntries(FACTORS.map((f) => [f.key, Math.round(tok.factors[f.key])])),
        exit_triggers: p.status === 'active' ? triggers(w, p, tok) : undefined,
        timeline: p.events.slice(-12).map((e) => ({ at: iso(e.t), kind: e.kind, text: e.text, tx: e.tx ?? null })),
      })
    }
    case 'list_decisions': {
      const kinds = KIND_FILTER[String(input.kind ?? 'all')] ?? null
      const list = w.events.filter((e) => !kinds || kinds.includes(e.kind)).slice(0, clampLimit(input.limit, 30))
      return JSON.stringify({
        decisions: list.map((e) => ({
          at: iso(e.t),
          kind: e.kind,
          title: e.title,
          reasoning: e.detail,
          chain: e.chain ? getChain(e.chain).name : null,
          position_id: e.positionId ?? null,
          tx: e.tx ?? null,
        })),
      })
    }
    case 'get_token_screening': {
      const t = ticker(input.ticker)
      const id = [...w.tokenOrder].reverse().find((x) => w.tokens[x].symbol === t)
      if (!id) return JSON.stringify({ error: `$${t} is not among the recently screened tokens.` })
      const tok = w.tokens[id]
      const s = tok.signals
      return JSON.stringify({
        token: `$${tok.symbol}`,
        name: tok.name,
        chain: getChain(tok.chain).name,
        discovered_at: iso(tok.discoveredAt),
        pool_age_hours_at_discovery: r2(s.ageH - (w.now - tok.discoveredAt) / HOUR),
        verdict: tok.verdict,
        reason: tok.reason,
        position_id: tok.positionId ?? null,
        score: tok.score,
        factors: Object.fromEntries(FACTORS.map((f) => [f.key, Math.round(tok.factors[f.key])])),
        gates: Object.fromEntries(GATES.map((g) => [g.key, tok.gates[g.key]])),
        rugged: Boolean(tok.rugged),
        checks: tok.checks ?? null,
        review: tok.review ?? null,
        signals: {
          liquidity_usd: Math.round(s.liquidityUsd),
          volume_24h_usd: Math.round(s.volume24h),
          holders: Math.round(s.holders),
          holder_growth_24h_pct: Math.round(s.holderGrowth * 100),
          top10_share_pct: Math.round(s.top10 * 100),
          buyers_24h: Math.round(s.buyers24h),
          sellers_24h: Math.round(s.sellers24h),
          mentions_24h: Math.round(s.mentions24h),
          daily_volatility_pct: Math.round(s.vol * 100),
          tax_pct: s.taxPct,
        },
      })
    }
    case 'get_policy':
      return JSON.stringify({ gates: GATES, factors: FACTORS, rules: POLICY, chains: CHAINS })
    case 'list_buybacks': {
      const n = clampLimit(input.limit, 30)
      // $RATCHET burned straight from fees (the market making's $RATCHET half), from the chain's own record
      // of transfers to the burn address, else from the market making's book
      const dead = (w.ratchet as World['ratchet'] & { burns?: DeadBurn[] | null }).burns
      const direct = dead
        ? dead.filter((b) => b.kind === 'marketMaking' || b.kind === 'fees').map((b) => ({ at: iso(b.t), ratchet_burned: Math.round(b.ratchet), usd: b.usd === null ? null : r2(b.usd), source: b.kind === 'marketMaking' ? '$RATCHET market making fees' : 'fees', tx: b.tx }))
        : (ratchetLpOf(w)?.v.burns ?? []).map((b) => ({ at: iso(b.t), ratchet_burned: Math.round(b.ratchet), usd: r2(b.usd), source: '$RATCHET market making fees', tx: b.tx }))
      return JSON.stringify({
        buybacks: w.buybacks.slice(0, n).map((b) => ({ at: iso(b.t), usd: r2(b.usd), ratchet_burned: Math.round(b.ratchet), avg_price_usd: b.price, pools: b.positions, tx: b.tx })),
        direct_burns: direct.slice(0, n),
      })
    }
    default:
      return JSON.stringify({ error: `Unknown tool ${name}` })
  }
}

// ---- pool finder tools (async: they ask the server's pool finder) ----

const POOL_TOOLS = new Set(['search_pools', 'get_pool_strategy', 'get_ratchet_picks', 'list_indexes', 'get_index'])
const r4 = (x: number | null | undefined) => (x === null || x === undefined || !Number.isFinite(x) ? null : Math.round(x * 10_000) / 10_000)

async function getJson(url: string) {
  const res = await fetch(url, { cache: 'no-store' })
  const body = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(body?.detail ?? body?.error ?? `server answered ${res.status}`)
  return body
}

function poolBrief(p: PoolRow) {
  return {
    pool_id: p.id,
    chain: p.chain,
    pair: `${p.token0.symbol}/${p.token1.symbol}`,
    token0: { symbol: p.token0.symbol, address: p.token0.address, verified: p.verified0 ?? null },
    token1: { symbol: p.token1.symbol, address: p.token1.address, verified: p.verified1 ?? null },
    type: `Uniswap ${p.kind}`,
    fee: p.dynamic ? 'dynamic' : `${p.fee / 1e4}%`,
    hook: p.hooks,
    price_token1_per_token0: r4(p.price),
    volume_24h_usd: r4(p.volume24hUsd),
    fees_24h_usd: r4(p.fees24hUsd),
    depth_2pct_usd: r4(p.depth2pctUsd),
    fee_apr_if_in_range_5pct: r4(p.feeApr5),
    price_range_24h_pct: r4(p.range24hPct),
    deposit_from_site: p.depositable ?? false,
    warnings: p.flags?.length ? p.flags : undefined,
    page: `#/explore/${p.chain}/${p.id}`,
  }
}

function reportBrief(a: StrategyAnswer) {
  const r = a.report
  if (!r) return null
  const b = r.best
  return {
    verdict: r.verdict,
    confidence: r.confidence,
    days_replayed: r4(r.days),
    swaps_replayed: r.swaps,
    daily_price_move_pct: r4(r.dailyVolPct),
    counted_in: a.quote?.symbol,
    position_usd: a.depositUsd,
    best: b ? {
      range: b.spec.label,
      days_ahead_of_holding: `${b.windows.beatHold}/${b.windows.n}`,
      median_day_vs_holding_pct: r4(b.windows.medianVsHoldPct),
      worst_day_vs_holding_pct: r4(b.windows.worstVsHoldPct),
      median_fee_apr_pct: r4(b.windows.medianFeeAprPct),
      median_time_in_range_pct: r4(b.windows.medianInRangePct),
      whole_period_vs_holding_pct: r4(b.whole.vsHoldPct),
      rebalances_whole_period: b.whole.rebalances,
    } : null,
    out_of_sample: r.outOfSample ? { chosen_on_earlier_days: r.outOfSample.spec.label, later_days: r.outOfSample.n, later_days_ahead: r.outOfSample.beatHold, later_median_day_pct: r4(r.outOfSample.medianVsHoldPct) } : null,
    range_now: r.suggestion ? { price_lower: r4(r.suggestion.priceLower), price_upper: r4(r.suggestion.priceUpper) } : null,
    reasons: r.reasons,
    other_ranges: r.ranked.slice(1, 5).map((x) => ({ range: x.spec.label, days_ahead: `${x.windows.beatHold}/${x.windows.n}`, median_day_pct: r4(x.windows.medianVsHoldPct), worst_day_pct: r4(x.windows.worstVsHoldPct) })),
  }
}

function indexBrief(x: IndexSummary) {
  return {
    chain: x.chain,
    index_id: indexKey(x),
    symbol: x.symbol,
    name: x.name,
    about_by_creator: x.about || undefined,
    assets: x.pools.map((p) => `${p.asset.symbol} ${r4(p.weightPct)}%`).join(', '),
    price_usd: r4(x.priceUsd === null ? null : Number(x.priceUsd.toPrecision(6))),
    supply_value_usd: r4(x.fdvUsd),
    paid_into_pools_usd: r4(x.raisedUsd),
    volume_24h_usd: r4(x.volume24hUsd),
    fees_24h_usd: r4(x.fees24hUsd),
    fee_pct: x.feePct,
    fee_split_pct: { ratchet_treasury: x.split.protocolPct, holders: r4(x.split.holdersPct), creator: r4(x.split.creatorPct) },
    holders: x.holders,
    launched_at: new Date(x.launchedAt).toISOString(),
    page: `#/indexes/${x.chain}/${indexKey(x)}`,
  }
}

export function isAsyncTool(name: string) {
  return POOL_TOOLS.has(name)
}

export async function runAsyncTool(name: string, input: Record<string, unknown>): Promise<string> {
  const str = (v: unknown) => (typeof v === 'string' ? v.trim().slice(0, 80) : '')
  const chain = str(input.chain)
  switch (name) {
    case 'search_pools': {
      const n = Math.min(20, Math.max(1, Number(input.limit) || 10))
      const body = await getJson(`${API}/api/pools/search?chain=${encodeURIComponent(chain)}&a=${encodeURIComponent(str(input.token))}&b=${encodeURIComponent(str(input.paired_with))}&limit=${n}`)
      return JSON.stringify({
        chain,
        hours_covered: r4(body.coveredHours),
        pools_found: body.total,
        pools_hidden_for_warning_signs: body.hidden ?? 0,
        note: 'Symbols match verified tokens first; look-alike tokens and pools with absurd fees, wild prices or no depth are left out.',
        pools: (body.rows as PoolRow[]).map(poolBrief),
      })
    }
    case 'get_pool_strategy': {
      const days = Number(input.days) === 3 ? 3 : 7
      const url = `${API}/api/pools/strategy?chain=${encodeURIComponent(chain)}&id=${encodeURIComponent(str(input.pool_id))}&days=${days}`
      let a: StrategyAnswer = await getJson(url)
      for (let i = 0; i < 30 && a.status === 'loading'; i++) {
        await new Promise((r) => setTimeout(r, 3000))
        a = await getJson(url)
      }
      if (a.status === 'loading') return JSON.stringify({ status: 'still loading', progress_pct: Math.round((a.progress ?? 0) * 100), note: 'The pool finder is still reading this pool\'s swaps. Ask again in a minute.' })
      if (a.status === 'error') return JSON.stringify({ status: 'error', error: a.error })
      return JSON.stringify({ pool: a.pool ? poolBrief(a.pool) : null, replay: reportBrief(a) })
    }
    case 'list_indexes': {
      const body = await getJson(`${API}/api/indexes`)
      return JSON.stringify({
        note: 'Index tokens are launched by visitors, not chosen by Ratchet. Names and descriptions are written by their creators.',
        chains: (body.chains as LaunchpadChain[]).map((c) =>
          c.deployed
            ? {
                chain: c.chain,
                launchpad: 'live',
                terms: c.terms ? { fee_pct: c.terms.feePct, ratchet_treasury_share_pct: c.terms.protocolPct, launches_paused: c.terms.paused } : undefined,
                assets_allowed: (c.assets ?? []).map((a) => a.symbol),
                indexes: c.indexes.map(indexBrief),
              }
            : { chain: c.chain, launchpad: 'not deployed yet: opens soon' },
        ),
      })
    }
    case 'get_index': {
      const id = String(input.index_id ?? '').trim()
      if (!INDEX_KEY.test(id)) return JSON.stringify({ error: 'index_id must be the index_id from list_indexes, such as "0" or "v1-0"' })
      const x: IndexDetail = await getJson(`${API}/api/indexes/index?chain=${encodeURIComponent(chain)}&id=${id}`)
      return JSON.stringify({
        ...indexBrief(x),
        fees_since_launch_usd: r4(x.feesUsd),
        earned_by_holders_usd: r4(x.holdersEarnedUsd),
        trades: x.trades,
        pools: x.pools.map((p) => ({
          pair: `$${x.symbol}/${p.asset.symbol}`,
          weight_pct: r4(p.weightPct),
          token_price_usd_here: p.tokenUsd === null ? null : Number(p.tokenUsd.toPrecision(6)),
          asset_paid_in: r4(p.assetIn),
          asset_paid_in_usd: r4(p.raisedUsd),
          tokens_left: r4(p.tokensLeft),
          volume_24h_usd: r4(p.volume24hUsd),
        })),
        top_holders: x.topHolders.slice(0, 5).map((h) => ({ address: h.address, share_of_supply_pct: r4(h.pct), is_creator: h.address === x.creator })),
        token: x.token,
        creator: x.creator,
      })
    }
    case 'get_ratchet_picks': {
      const body = await getJson(`${API}/api/pools/picks`)
      return JSON.stringify({
        note: 'Pools and ranges chosen by replaying the last 7 days of swaps; past results, not a promise.',
        picks: (body.picks as Pick[]).map((p) => ({ chain: p.chain, pair: p.pair, group: p.group, status: p.status, why_this_pair: p.note, pool: p.pool ? poolBrief(p.pool) : null, replay: p.answer ? reportBrief(p.answer) : null })),
      })
    }
    default:
      return JSON.stringify({ error: `Unknown tool ${name}` })
  }
}
