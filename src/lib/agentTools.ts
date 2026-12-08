// Runs the chat agent's tools in the browser against the live simulated world.
// Every tool is read-only, and none exposes the simulation's hidden state.

import type { AgentToolName } from './agentSpec'
import { CHAINS, getChain } from './chains'
import { FACTORS, GATES, POLICY } from './policy'
import { getWorld } from './store'
import {
  boughtBackUsd,
  currentApr,
  DAY,
  deployedUsd,
  feesSince,
  hodlValue,
  HOUR,
  isInRange,
  pendingFees,
  positionPnl,
  positionValue,
  STRATEGY_LABEL,
  totalFees,
  treasuryValue,
  type EventKind,
  type Position,
  type Token,
  type World,
} from './world'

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
    value_usd: p.status === 'active' ? r2(positionValue(p, tok)) : null,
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
  const worth = positionValue(p, tok) + p.realizedUsd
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
  const worth = positionValue(p, tok) + p.realizedUsd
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

const KIND_FILTER: Record<string, EventKind[] | null> = {
  all: null,
  entries: ['enter', 'create', 'launch'],
  profits: ['fill'],
  exits: ['exit', 'rebalance'],
  burns: ['buyback'],
  rejections: ['reject'],
}

export function runTool(name: AgentToolName | string, input: Record<string, unknown>): string {
  const w = getWorld()
  const all = w.positionOrder.map((id) => w.positions[id])
  switch (name) {
    case 'get_overview': {
      const treasury = treasuryValue(w)
      const count = (f: (p: Position) => boolean) => ({ opened: all.filter(f).length, active: all.filter((p) => f(p) && p.status === 'active').length })
      return JSON.stringify({
        as_of: iso(w.now),
        simulated_demo: true,
        treasury_usd: r2(treasury),
        treasury_start_usd: w.treasury.startUsd,
        deployed_usd: r2(deployedUsd(w)),
        idle_usd: r2(w.treasury.idleUsd),
        fees_24h_usd: r2(feesSince(w, w.now - DAY)),
        fees_all_time_usd: r2(totalFees(w)),
        fees_waiting_for_next_buyback_usd: r2(pendingFees(w)),
        ratch_bought_back_usd: r2(boughtBackUsd(w)),
        ratch_burned: Math.round(w.ratch.burned),
        ratch_burned_pct_of_supply: r2((w.ratch.burned / w.ratch.supply0) * 100),
        ratch_price_usd: w.ratch.price,
        positions: { join: count((p) => p.strategy === 'range' && p.kind === 'join'), create: count((p) => p.kind === 'create'), upOnly: count((p) => p.strategy === 'upOnly') },
        funnel: {
          contracts_seen: w.scanned,
          new_pools_screened: w.candidates,
          below_min_liquidity: w.rejectedByLiquidity,
          failed_safety_gates: w.rejectedByGate,
          scored_below_entry: w.rejectedByScore,
          qualified_but_no_room_under_caps: w.rejectedByCapacity,
          positions_opened: all.length,
          tokens_with_volume_routed_to_a_missing_pair: w.pairsChecked,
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
      return JSON.stringify({ count: list.length, positions: list.map((p) => ({ ...row(w, p), ...(sort === 'closest_to_exit' ? { exit_pressure: r2(exitPressure(w, p)) } : {}) })) })
    }
    case 'get_position': {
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
        vs_holding_usd: r2(positionValue(p, tok) + p.realizedUsd - hodlValue(p, tok)),
        pool_choice:
          p.strategy === 'range'
            ? {
                join_main_pool: `${tok.symbol}/${chain.quote}`,
                join_projected_apr_pct: Math.round(p.venue.joinApr * 100),
                best_new_pair: p.venue.pair ? `${tok.symbol}/${p.venue.pair}` : null,
                new_pair_projected_apr_pct: p.venue.createApr !== undefined ? Math.round(p.venue.createApr * 100) : null,
                new_pair_routed_share_pct: p.venue.routedShare !== undefined ? Math.round(p.venue.routedShare * 100) : null,
                chosen: p.kind,
              }
            : undefined,
        other_lps_usd: Math.round(p.rivalLiq),
        thesis: p.thesis,
        score_breakdown: Object.fromEntries(FACTORS.map((f) => [f.key, Math.round(tok.factors[f.key])])),
        exit_triggers: p.status === 'active' ? triggers(w, p, tok) : undefined,
        timeline: p.events.slice(-12).map((e) => ({ at: iso(e.t), kind: e.kind, text: e.text })),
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
          volume_routed_to_missing_pairs_pct: Object.fromEntries(Object.entries(s.routed).map(([k, v]) => [k, Math.round(v * 100)])),
        },
      })
    }
    case 'get_policy':
      return JSON.stringify({ gates: GATES, factors: FACTORS, rules: POLICY, chains: CHAINS })
    case 'list_buybacks':
      return JSON.stringify({
        buybacks: w.buybacks.slice(0, clampLimit(input.limit, 30)).map((b) => ({ at: iso(b.t), usd: r2(b.usd), ratch_burned: Math.round(b.ratch), avg_price_usd: b.price, pools: b.positions, tx: b.tx })),
      })
    default:
      return JSON.stringify({ error: `Unknown tool ${name}` })
  }
}
