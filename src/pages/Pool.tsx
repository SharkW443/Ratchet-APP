import { ArrowLeft, CandlestickChart, Check, Copy, LineChart as LineIcon, Minus } from 'lucide-react'
import { useState, type ReactNode } from 'react'
import { Link, useParams } from 'react-router-dom'
import { CandleChart, type ChartMode } from '../components/CandleChart'
import { Card, ChainBadge, KindTag, ScoreBar, Signed, StatusTag, aprText, copy, feeApr } from '../components/kit'
import { TokenArt } from '../components/TokenArt'
import { Empty } from '../components/ui'
import { getChain } from '../lib/chains'
import { fmtAmount, fmtDateTime, fmtPct, fmtPrice, fmtUsd, shortAddr, timeAgo } from '../lib/format'
import { FACTORS, GATES, POLICY } from '../lib/policy'
import { useWorld } from '../lib/store'
import { currentApr, DAY, HOUR, hodlValue, isInRange, positionPnl, positionWorth, spareUsd, STRATEGY_LABEL, type Position, type Token } from '../lib/world'

const INTERVALS = [
  { ms: 15 * 60_000, label: '15m' },
  { ms: HOUR, label: '1h' },
  { ms: 4 * HOUR, label: '4h' },
]

function Row({ k, children }: { k: string; children: ReactNode }) {
  return (
    <div className="flex items-baseline justify-between gap-4 border-t border-line py-2.5 text-[14px] first:border-t-0">
      <span className="text-muted">{k}</span>
      <span className="num text-right">{children}</span>
    </div>
  )
}

function Trigger({ ok, label, detail }: { ok: boolean; label: string; detail: string }) {
  return (
    <li className="flex gap-3 border-t border-line py-3 first:border-t-0">
      <span className={`mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full ${ok ? 'bg-up/15 text-up' : 'bg-down/15 text-down'}`} aria-label={ok ? 'Clear' : 'Triggered'}>
        {ok ? <Check size={12} /> : <Minus size={12} />}
      </span>
      <div>
        <p className="text-[14px]">{label}</p>
        <p className="text-[12px] text-dim">{detail}</p>
      </div>
    </li>
  )
}

function triggers(pos: Position, tok: Token, now: number) {
  const worth = positionWorth(pos, tok)
  const stop = pos.depositedUsd * (1 - POLICY.stopLossPct / 100)
  const held = now - pos.openedAt
  const out = pos.outSince !== undefined ? now - pos.outSince : 0
  if (pos.pick) {
    const r = pos.pick.rebalanceAfterSec
    const rule = r === null ? 'It is never re-centred: the replay found waiting better.' : `Re-centres after ${r < 3600 ? `${r / 60} min` : `${r / 3600} h`} out of range, in either direction.`
    return [
      { ok: true, label: 'The replay still beats holding', detail: `${pos.pick.label}: a median ${fmtPct(pos.pick.edgePct / 100)} a day over holding both coins, from real swaps. The pick is replayed every two hours; the agent leaves if it stops beating holding.` },
      { ok: worth >= stop, label: `Stop loss at −${POLICY.stopLossPct}%`, detail: `Worth ${fmtUsd(worth)} against a floor of ${fmtUsd(stop)}.` },
      pos.outSince === undefined
        ? { ok: true, label: 'Price inside the range', detail: rule }
        : { ok: false, label: 'Price outside the range', detail: `Out for ${Math.round(out / 60_000)} min. ${rule}` },
    ]
  }
  const list = [
    { ok: pos.score >= POLICY.exitScore, label: `Score stays at or above ${POLICY.exitScore}`, detail: `Now ${pos.score}/100, rescored every 30 minutes (${pos.scoreAtEntry} at entry).` },
    { ok: worth >= stop, label: `Stop loss at −${POLICY.stopLossPct}%`, detail: `Worth ${fmtUsd(worth)} against a floor of ${fmtUsd(stop)}.` },
    { ok: held < DAY || tok.signals.volume24h >= POLICY.minVolume24h, label: `24h volume above ${fmtUsd(POLICY.minVolume24h)}`, detail: `Now ${fmtUsd(tok.signals.volume24h)}${held < DAY ? '; checked after the first day' : ''}.` },
    { ok: !tok.rugged && tok.price > pos.entryPrice * (1 - POLICY.rugDropPct / 100), label: `No rug: a pulled pool or a ${POLICY.rugDropPct}% drop from entry exits at once`, detail: tok.rugged ? 'Launch liquidity was pulled from the pool.' : `Price is ${fmtPct(tok.price / pos.entryPrice - 1)} from entry. Liquidity changes are read from every block.` },
  ]
  if (pos.strategy === 'range') {
    const apr = currentApr(pos, tok)
    list.push({ ok: held < 2 * DAY || apr >= POLICY.minFeeAprPct / 100, label: `Fee yield above ${POLICY.minFeeAprPct}% a year`, detail: `${Math.round(apr * 100).toLocaleString('en-US')}% at today’s volume${held < 2 * DAY ? '; checked after two days' : ''}. Below it, the capital moves to newer pools.` })
    list.push(
      pos.outSince === undefined
        ? { ok: true, label: 'Price inside the range', detail: `Re-centres after ${POLICY.rebalanceAfterMinutes / 60}h above it; exits after ${POLICY.belowRangeExitHours}h below it.` }
        : pos.outAbove
          ? { ok: true, label: 'Price above the range', detail: `Out for ${Math.round(out / 60_000)} min. Re-centres at ${POLICY.rebalanceAfterMinutes / 60}h to keep earning on the way up.` }
          : { ok: false, label: 'Price below the range', detail: `Out for ${Math.round(out / 60_000)} min, holding all ${tok.symbol}. Exits at ${POLICY.belowRangeExitHours}h rather than chasing it down.` },
    )
  } else {
    const next = pos.rungs.findIndex((r) => !r.filledAt)
    list.push({
      ok: held < POLICY.upOnlyTimeoutH * HOUR || next < 0 || tok.price >= pos.rungs[next].lo,
      label: `Next rung reached within ${POLICY.upOnlyTimeoutH}h`,
      detail: next < 0 ? 'All rungs filled.' : `Rung ${next + 1} starts at ${fmtPrice(pos.rungs[next].lo)}; price is ${fmtPrice(tok.price)}.`,
    })
  }
  return list
}

export function Pool() {
  const { id } = useParams()
  const { w } = useWorld()
  const pos = id ? w.positions[id] : undefined
  const span = pos ? (pos.closedAt ?? w.now) - pos.openedAt : 0
  const [iv, setIv] = useState(span < 10 * HOUR ? 15 * 60_000 : span < 5 * DAY ? HOUR : 4 * HOUR)
  const [mode, setMode] = useState<ChartMode>('candles')
  if (!pos) {
    return (
      <div className="pt-10">
        <Empty title="Position not found">
          <Link to="/pools" className="underline">
            Back to all pools
          </Link>
        </Empty>
      </div>
    )
  }
  const tok = w.tokens[pos.tokenId]
  const chain = getChain(pos.chain)
  const now = w.now
  const pnl = positionPnl(pos, tok)
  const hodl = hodlValue(pos, tok)
  const active = pos.status === 'active'
  // its worth: the range, what it took out, and the coins it keeps beside the range
  const worth = positionWorth(pos, tok)
  const spare = spareUsd(pos)
  const vsHodl = worth - hodl
  const feeTokens = active ? (pos.feeTokensUsd ?? 0) : 0
  const held = (pos.closedAt ?? now) - pos.openedAt
  const band =
    pos.strategy === 'upOnly'
      ? { lo: pos.lo, hi: pos.hi, levels: pos.rungs.slice(1).map((r) => r.lo), label: `UP-ONLY RANGE · ${pos.rungs.length} RUNGS` }
      : { lo: pos.lo, hi: pos.hi, label: 'OUR RANGE' }

  return (
    <div className="pt-6">
      <Link to="/pools" className="label inline-flex items-center gap-1.5 hover:!text-ink">
        <ArrowLeft size={13} /> All pools
      </Link>

      <header className="mt-5 flex flex-col gap-5 md:flex-row md:items-end md:justify-between">
        <div className="flex items-center gap-4">
          <TokenArt seed={tok.artSeed} ticker={tok.symbol} className="h-16 w-16 shrink-0 rounded-2xl" />
          <div>
            <h1 className="font-display text-[44px] leading-none sm:text-[56px]">
              ${tok.symbol}
              <span className="text-dim">/{pos.pair}</span>
            </h1>
            <div className="mt-2 flex flex-wrap items-center gap-2">
              <ChainBadge chain={pos.chain} />
              <span className="text-dim">·</span>
              <span className="font-mono text-[11px] uppercase tracking-[0.06em] text-muted">
                {pos.dex} · {pos.feeTier * 100}% fee
              </span>
              <KindTag pos={pos} />
              <StatusTag pos={pos} w={w} />
            </div>
          </div>
        </div>
        <div className="flex flex-wrap gap-2">
          {/* anyone can open their own position in the same pool, from their wallet, on the pool's report */}
          <Link to={`/explore/${pos.chain}/${pos.poolAddress}`} className="btn btn-primary !min-h-[36px] px-4 text-[12px]">
            Add liquidity yourself →
          </Link>
          <button className="chip !min-h-[36px]" onClick={() => copy(tok.address, 'Token address')}>
            Token {shortAddr(tok.address)} <Copy size={12} />
          </button>
          <button className="chip !min-h-[36px]" onClick={() => copy(pos.poolAddress, pos.dex === 'Uniswap v4' ? 'Pool id' : 'Pool address')}>
            Pool {shortAddr(pos.poolAddress)} <Copy size={12} />
          </button>
        </div>
      </header>

      <section className="mt-6 grid grid-cols-2 gap-3 md:grid-cols-3 lg:grid-cols-6">
        {[
          { k: 'Deposited', v: fmtUsd(pos.depositedUsd), s: `${timeAgo(pos.openedAt, now)}` },
          { k: active ? 'Value now' : 'Returned', v: fmtUsd(worth), s: pos.realizedUsd > 0 ? `${fmtUsd(pos.realizedUsd)} already taken out` : active ? (spare >= 0.005 ? `${fmtUsd(spare, { compact: false })} of it beside the range` : 'if withdrawn now') : `closed ${timeAgo(pos.closedAt!, now)}` },
          { k: 'Principal', v: <Signed value={pnl} />, s: fmtPct(pnl / pos.depositedUsd) },
          { k: 'Fees → burn', v: <span className="text-accent">{fmtUsd(pos.feesUsd)}</span>, s: `${fmtUsd(pos.pendingUsd + feeTokens, { compact: false })} waiting for the next buyback` },
          { k: 'Fee APR', v: aprText(feeApr(pos, now)), s: `over ${held < DAY ? `${Math.max(1, Math.round(held / HOUR))}h` : `${(held / DAY).toFixed(1)} days`}` },
          { k: 'vs holding', v: <Signed value={vsHodl} />, s: pos.strategy === 'upOnly' ? 'against keeping the bought supply' : `the coins it held at the opening${pos.hold?.estimated ? ' (estimated)' : ''}, fees excluded` },
        ].map((x) => (
          <div key={x.k} className="panel px-4 py-3.5">
            <p className="label">{x.k}</p>
            <p className="num mt-2 font-display text-[28px] leading-none">{x.v}</p>
            <p className="mt-1.5 text-[12px] text-dim">{x.s}</p>
          </div>
        ))}
      </section>

      <Card
        className="mt-3"
        title={`${tok.symbol} price · ${fmtPrice(tok.price)}`}
        right={
          <div className="flex items-center gap-1.5">
            {INTERVALS.map((i) => (
              <button key={i.ms} className="chip !min-h-[30px] !px-2.5" aria-pressed={iv === i.ms} onClick={() => setIv(i.ms)}>
                {i.label}
              </button>
            ))}
            <button className="chip !min-h-[30px] !px-2.5" onClick={() => setMode((m) => (m === 'candles' ? 'line' : 'candles'))} aria-label={mode === 'candles' ? 'Show line chart' : 'Show candles'}>
              {mode === 'candles' ? <LineIcon size={13} /> : <CandlestickChart size={13} />}
            </button>
          </div>
        }
      >
        <CandleChart history={tok.history} start={pos.openedAt} interval={iv} now={active ? now : (pos.closedAt ?? now) + iv} mode={mode} band={band} />
        <p className="mt-2 text-[12px] text-dim">
          Shaded: {pos.strategy === 'upOnly' ? 'where the bought supply sits. Below it the position holds tokens; each rung the price clears is sold and withdrawn.' : 'the range our liquidity covers. Fees are earned only while the price is inside it.'} Volume bars are this pool’s.
        </p>
      </Card>

      <div className="mt-3 grid gap-3 lg:grid-cols-[1.4fr_1fr]">
        <div className="space-y-3">
          <Card title="Why the agent opened it" right={<span className="label">{fmtDateTime(pos.openedAt)}</span>}>
            <p className="text-[15px] leading-relaxed">{pos.thesis}</p>
          </Card>

          {pos.strategy === 'upOnly' && (
            <Card title="Rungs" right={<span className="label">{STRATEGY_LABEL.upOnly}</span>} pad={false}>
              <table className="w-full text-[14px]">
                <thead>
                  <tr className="label text-left">
                    <th className="px-5 py-2.5 font-normal">#</th>
                    <th className="px-3 py-2.5 font-normal">Price band</th>
                    <th className="px-3 py-2.5 text-right font-normal">Tokens</th>
                    <th className="px-5 py-2.5 text-right font-normal">State</th>
                  </tr>
                </thead>
                <tbody>
                  {pos.rungs.map((r, k) => {
                    const live = !r.filledAt && active && tok.price >= r.lo && tok.price <= r.hi
                    return (
                      <tr key={k} className="border-t border-line">
                        <td className="px-5 py-2.5 font-mono text-dim">{k + 1}</td>
                        <td className="num px-3 py-2.5">
                          {fmtPrice(r.lo)} – {fmtPrice(r.hi)} <span className="text-dim">(+{Math.round((r.hi / pos.entryPrice - 1) * 100)}%)</span>
                        </td>
                        <td className="num px-3 py-2.5 text-right">{fmtAmount(r.tokens)}</td>
                        <td className="px-5 py-2.5 text-right">
                          {r.filledAt ? (
                            <span className="text-up">Sold for {fmtUsd(r.outUsd ?? 0)}</span>
                          ) : live ? (
                            <span className="text-accent">Selling now</span>
                          ) : !active ? (
                            <span className="text-dim">Closed</span>
                          ) : (
                            <span className="text-muted">Waiting</span>
                          )}
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </Card>
          )}

          <Card title="Score" right={<span className="label">{pos.score}/100 now · {pos.scoreAtEntry} at entry</span>}>
            <div className="grid gap-4 sm:grid-cols-2">
              {FACTORS.map((f) => (
                <ScoreBar key={f.key} label={f.label} value={tok.factors[f.key]} weight={f.weight} reads={f.reads} />
              ))}
            </div>
            <div className="mt-5 flex flex-wrap gap-2">
              {GATES.map((g) => (
                <span key={g.key} className="inline-flex items-center gap-1.5 rounded-full border border-line-2 px-2.5 py-1 text-[12px] text-muted" title={g.why}>
                  <Check size={12} className="text-up" /> {g.label}
                </span>
              ))}
            </div>
          </Card>

          <Card title="Timeline" collapsible>
            <ol className="relative ml-2 border-l border-line-2">
              {[...pos.events].reverse().map((e, k) => (
                <li key={k} className="relative pb-4 pl-5 last:pb-0">
                  <span className={`absolute -left-[5px] top-1.5 h-2.5 w-2.5 rounded-full ${e.kind === 'exit' ? 'bg-down' : e.kind === 'fill' ? 'bg-up' : e.kind === 'collect' ? 'bg-accent' : 'bg-muted'}`} aria-hidden="true" />
                  <p className="label !text-dim">{fmtDateTime(e.t)}</p>
                  <p className="mt-1 text-[14px] leading-relaxed">{e.text}</p>
                  {e.tx && chain.explorer && (
                    <a href={`${chain.explorer}/tx/${e.tx}`} target="_blank" rel="noreferrer" className="label mt-1 inline-block underline underline-offset-4">
                      View transaction
                    </a>
                  )}
                </li>
              ))}
            </ol>
          </Card>
        </div>

        <div className="space-y-3">
          <Card title={active ? 'Exit triggers' : 'Why it closed'}>
            {active ? (
              <ul>
                {triggers(pos, tok, now).map((t) => (
                  <Trigger key={t.label} {...t} />
                ))}
              </ul>
            ) : (
              <p className="text-[15px] leading-relaxed">{pos.events[pos.events.length - 1]?.text ?? pos.exitReason}</p>
            )}
          </Card>

          <Card title="Pool">
            <Row k="Pair">
              {tok.symbol}/{pos.pair}
            </Row>
            <Row k="Venue">
              {chain.name} · {chain.dex} · {Math.round(pos.feeTier * 10000) / 100}%
            </Row>
            <Row k="Mode">{pos.paper ? 'paper (simulated, no funds moved)' : 'live'}</Row>
            <Row k="Strategy">{STRATEGY_LABEL[pos.strategy]}</Row>
            <Row k="Range">
              {fmtPrice(pos.lo)} – {fmtPrice(pos.hi)}
            </Row>
            <Row k="Entry price">{fmtPrice(pos.entryPrice)}</Row>
            <Row k="In range">{active ? (isInRange(pos, tok) ? 'yes' : 'no') : '—'}</Row>
            <Row k="Other LPs">{fmtUsd(pos.rivalLiq)}</Row>
            {pos.strategy === 'range' && <Row k="Re-centred">{pos.rebalances}×</Row>}
            {active && spare >= 0.005 && (
              <Row k="Kept beside the range">
                {[(pos.spareTokens ?? 0) > 0 ? fmtAmount(pos.spareTokens ?? 0, tok.symbol) : '', (pos.spareEth ?? 0) > 0 ? fmtAmount(pos.spareEth ?? 0, pos.pair) : ''].filter(Boolean).join(' + ')} · {fmtUsd(spare, { compact: false })}
              </Row>
            )}
            {active && feeTokens >= 0.005 && (
              <Row k="Fee tokens not sold yet">
                {fmtAmount(pos.feeTokens ?? 0, tok.symbol)} · {fmtUsd(feeTokens, { compact: false })}, for the burn
              </Row>
            )}
          </Card>

          <Card title="Recent swaps" pad={false}>
            {pos.swaps.length ? (
              <table className="w-full text-[13px]">
                <tbody>
                  {pos.swaps.slice(0, 14).map((s) => (
                    <tr key={s.id} className="border-t border-line first:border-t-0">
                      <td className={`px-5 py-2 font-mono text-[11px] uppercase ${s.side === 'buy' ? 'text-up' : 'text-down'}`}>{s.side}</td>
                      <td className="num px-2 py-2 text-right">{fmtUsd(s.usd, { compact: false })}</td>
                      <td className="px-2 py-2 font-mono text-[11px] text-dim">{shortAddr(s.trader)}</td>
                      <td className="px-5 py-2 text-right text-dim">{timeAgo(s.t, now)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            ) : (
              <p className="px-5 pb-3 text-[13px] text-muted">No swaps yet.</p>
            )}
          </Card>
        </div>
      </div>
    </div>
  )
}
