import { ChevronDown } from 'lucide-react'
import { Fragment, useMemo, useState, type ReactNode } from 'react'
import { Link } from 'react-router-dom'
import { Card, ChainBadge, PageHead, Stat, Tag } from '../components/kit'
import { Empty } from '../components/ui'
import { fmtDateTime, fmtUsd, timeAgo } from '../lib/format'
import { signedPct, usePoolsApi, type FleetAgent, type FleetAnswer } from '../lib/pools'
import { API } from '../lib/api'

const signedUsd = (n: number) => (Math.abs(n) < 0.005 ? '$0.00' : `${n > 0 ? '+' : '−'}${fmtUsd(Math.abs(n), { compact: false })}`)
const tone = (n: number) => (n > 0.005 ? 'text-up' : n < -0.005 ? 'text-down' : '')

export function Fleet() {
  const { data, error } = usePoolsApi<FleetAnswer>(`${API}/api/pools/fleet`, 30_000)
  const [open, setOpen] = useState<string | null>(null)
  const agents = useMemo(() => (data?.fleets ?? []).flatMap((f) => f.agents ?? []).sort((a, b) => b.equityUsd - a.equityUsd || b.vsHoldUsd - a.vsHoldUsd), [data])
  const down = (data?.fleets ?? []).filter((f) => 'error' in f)
  const total = agents.reduce((s, a) => s + a.equityUsd, 0)
  const start = agents.reduce((s, a) => s + a.startUsd, 0)
  const vsHold = agents.reduce((s, a) => s + a.vsHoldUsd, 0)
  const fees = agents.reduce((s, a) => s + a.feesUsd, 0)
  const inPool = agents.filter((a) => a.position || a.legs?.some((l) => l.status === 'active')).length
  const now = Date.now()

  return (
    <div>
      <PageHead eyebrow="Agent fleet" title={<>A fleet of agents. Each one picks its own liquidity.</>}>
        Six mandates on each chain, each with its own rules for which pools to look at, how wide a range to take and when to leave, and on Robinhood Chain a seventh that runs Phase 1's own-liquidity rules in fixed pools. Every agent starts with $1,000 of paper money (the Phase 1 one with the capital it would hold for real). Each position is valued on the pool's real swaps from the moment it was taken, with the same replay that scores Ratchet Picks. Nothing here is signed or sent: this is the track record a mandate builds before it gets real funds.
      </PageHead>

      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Stat label="Fleet equity" value={fmtUsd(total, { compact: false })} sub={start ? `from ${fmtUsd(start, { compact: false })} · ${signedPct(((total - start) / start) * 100)}` : 'starting'} accent />
        <Stat label="Against holding" value={<span className={`whitespace-nowrap ${tone(vsHold)}`}>{signedUsd(vsHold)}</span>} sub="what LPing added over just holding the two tokens" hint="Positive means providing liquidity did better than holding the same tokens would have." />
        <Stat label="Fees earned" value={fmtUsd(fees, { compact: false })} sub="paper fees from real swaps" />
        <Stat label="In a pool now" value={`${inPool} of ${agents.length || 12}`} sub="the rest wait for a pool that beats holding" />
      </div>

      {down.length > 0 && <p className="mt-3 text-[13px] text-muted">Not answering right now: {down.map((f) => f.chain).join(', ')}. The other chain's agents are shown.</p>}

      <Card className="mt-3" title="Leaderboard" right={<span className="label">paper · $1,000 each</span>} pad={false}>
        {!agents.length ? (
          <div className="px-5 pb-5">
            <Empty title={error ? 'The fleet is not reachable' : 'The fleet is starting'}>{error ?? 'The agents choose their first pools a few minutes after the pool finder starts.'}</Empty>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[860px] text-[14px]">
              <thead>
                <tr className="label text-left">
                  <th className="w-10 px-5 py-2.5 font-normal">#</th>
                  <th className="px-3 py-2.5 font-normal">Agent</th>
                  <th className="px-3 py-2.5 text-right font-normal">Equity</th>
                  <th className="px-3 py-2.5 text-right font-normal">Return</th>
                  <th className="px-3 py-2.5 text-right font-normal">Vs holding</th>
                  <th className="px-3 py-2.5 text-right font-normal">Fees</th>
                  <th className="px-3 py-2.5 text-right font-normal">Trades</th>
                  <th className="px-5 py-2.5 font-normal">Now</th>
                </tr>
              </thead>
              <tbody>
                {agents.map((a, i) => (
                  <Fragment key={a.id}>
                    <tr className="cursor-pointer border-t border-line hover:bg-white/[0.02]" onClick={() => setOpen(open === a.id ? null : a.id)} aria-expanded={open === a.id}>
                      <td className="num px-5 py-3 text-muted">{i + 1}</td>
                      <td className="px-3 py-3">
                        <div className="flex items-center gap-2">
                          <ChevronDown size={14} className={`shrink-0 text-muted transition-transform ${open === a.id ? '' : '-rotate-90'}`} />
                          <span className="whitespace-nowrap font-medium">{a.name}</span>
                          <span className="shrink-0">
                            <ChainBadge chain={a.chain} short />
                          </span>
                        </div>
                      </td>
                      <td className="num px-3 py-3 text-right">{fmtUsd(a.equityUsd, { compact: false })}</td>
                      <td className={`num px-3 py-3 text-right ${tone(a.returnPct)}`}>{signedPct(a.returnPct)}</td>
                      <td className={`num px-3 py-3 text-right ${tone(a.vsHoldUsd)}`}>{signedUsd(a.vsHoldUsd)}</td>
                      <td className="num px-3 py-3 text-right">{fmtUsd(a.feesUsd, { compact: false })}</td>
                      <td className="num px-3 py-3 text-right">
                        {a.trades}
                        {a.trades - (a.position ? 1 : 0) - (a.legs?.filter((l) => l.status === 'active').length ?? 0) > 0 && <span className="text-muted"> · {a.wins} beat holding</span>}
                      </td>
                      <td className="px-5 py-3">
                        {a.position ? (
                          <Tag tone="accent">{a.position.pair}</Tag>
                        ) : a.legs?.some((l) => l.status === 'active') ? (
                          <span className="flex flex-wrap gap-1">
                            {a.legs
                              .filter((l) => l.status === 'active')
                              .map((l) => (
                                <Tag key={l.poolId} tone="accent">
                                  {l.pair}
                                </Tag>
                              ))}
                          </span>
                        ) : (
                          <span className="text-[13px] text-muted">{a.status}</span>
                        )}
                      </td>
                    </tr>
                    {open === a.id && (
                      <tr className="border-t border-line bg-white/[0.015]">
                        <td colSpan={8} className="px-5 py-4">
                          <AgentDetail a={a} now={now} />
                        </td>
                      </tr>
                    )}
                  </Fragment>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      <Card className="mt-3" title="How the fleet works">
        <div className="grid gap-4 text-[14px] leading-relaxed text-muted md:grid-cols-3">
          <p>
            <span className="text-ink">Its own choice.</span> Each agent reads the pool finder, keeps only the pools its mandate allows and replays the candidate ranges on the last days of real swaps. It enters only where a range beat simply holding the two tokens, and pools another agent already holds count a little less, so the fleet spreads out.
          </p>
          <p>
            <span className="text-ink">Measured forward.</span> From the moment it enters, the position earns its share of each real swap's fee while the price is in its range, and its tokens move along the pool's curve. Re-centring pays the pool fee, slippage and gas. Nothing is backfilled after the fact.
          </p>
          <p>
            <span className="text-ink">Its own exits.</span> An agent leaves when it trails holding by more than its mandate allows, when its time review finds a better pool or range, or when the replay turns against the pool. Every position is reviewed after a week. The <Link to="/agent" className="underline underline-offset-2">main agent</Link> runs separately with the treasury's funds.
          </p>
        </div>
      </Card>
    </div>
  )
}

function AgentDetail({ a, now }: { a: FleetAgent; now: number }) {
  const p = a.position
  return (
    <div className="grid gap-5 lg:grid-cols-[1.2fr_1fr]">
      <div>
        <p className="text-[14px] text-muted">{a.style}</p>
        {a.legs && (
          <ul className="mt-4 space-y-3">
            {a.legs.map((l) => (
              <li key={l.poolId} className="rounded-xl border border-line p-4">
                <div className="flex flex-wrap items-center gap-2">
                  <Link to={`/explore/${a.chain}/${l.poolId}`} className="font-medium underline underline-offset-2">
                    {l.pair}
                  </Link>
                  <Tag>{l.range}</Tag>
                  <Tag tone={l.status === 'active' ? 'up' : l.status === 'stopped' ? 'down' : 'plain'}>{l.status === 'active' ? (l.outSince ? 'out of range' : 'in range') : l.status}</Tag>
                  {l.since && (
                    <span className="text-[13px] text-muted" title={fmtDateTime(l.since)}>
                      since {timeAgo(l.since, now)} ago
                    </span>
                  )}
                </div>
                <div className="mt-3 grid grid-cols-2 gap-3 text-[13px] sm:grid-cols-4">
                  <Fig label="Value" value={fmtUsd(l.valueUsd, { compact: false })} sub={`in ${fmtUsd(l.depositUsd, { compact: false })}`} />
                  <Fig label="Fees" value={fmtUsd(l.feesUsd, { compact: false })} />
                  <Fig label="Vs holding" value={<span className={tone(l.vsHoldUsd)}>{signedUsd(l.vsHoldUsd)}</span>} />
                  <Fig label="In range" value={l.inRangePct === null ? '—' : `${l.inRangePct.toFixed(0)}%`} />
                </div>
                {l.why && <p className="mt-3 text-[13px] text-muted">{l.why}</p>}
              </li>
            ))}
          </ul>
        )}
        {a.legs ? null : p ? (
          <div className="mt-4 rounded-xl border border-line p-4">
            <div className="flex flex-wrap items-center gap-2">
              <Link to={`/explore/${a.chain}/${p.poolId}`} className="font-medium underline underline-offset-2">
                {p.pair}
              </Link>
              <Tag>{p.range}</Tag>
              <span className="text-[13px] text-muted" title={fmtDateTime(p.since)}>
                since {timeAgo(p.since, now)} ago
              </span>
            </div>
            <div className="mt-3 grid grid-cols-2 gap-3 text-[13px] sm:grid-cols-4">
              <Fig label="Value" value={fmtUsd(p.valueUsd, { compact: false })} sub={`in ${fmtUsd(p.depositUsd, { compact: false })}`} />
              <Fig label="Fees" value={fmtUsd(p.feesUsd, { compact: false })} />
              <Fig label="Vs holding" value={<span className={tone(p.vsHoldUsd)}>{signedUsd(p.vsHoldUsd)}</span>} />
              <Fig label="In range" value={`${p.inRangePct.toFixed(0)}%`} sub={p.rebalances ? `${p.rebalances} re-centre${p.rebalances > 1 ? 's' : ''}` : undefined} />
            </div>
            <p className="mt-3 text-[13px] text-muted">{p.why}</p>
          </div>
        ) : (
          <p className="mt-4 text-[14px]">{a.status}.</p>
        )}
        {a.history.length > 0 && (
          <div className="mt-4">
            <p className="label">Closed positions</p>
            <ul className="mt-2 space-y-2 text-[13px]">
              {a.history.map((t) => (
                <li key={t.closedAt} className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
                  <span className="font-medium">{t.pair}</span>
                  <span className="text-muted">{t.label}</span>
                  <span className={tone(t.exitUsd - t.depositUsd)}>{signedUsd(t.exitUsd - t.depositUsd)}</span>
                  <span className="text-muted">fees {fmtUsd(t.feesUsd, { compact: false })} · vs holding <span className={tone(t.vsHoldUsd)}>{signedUsd(t.vsHoldUsd)}</span></span>
                  <span className="basis-full text-muted">{t.why}</span>
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>
      <div>
        <p className="label">Decision log</p>
        {a.log.length ? (
          <ul className="mt-2 space-y-2 text-[13px]">
            {a.log.map((l) => (
              <li key={l.t + l.text} className="flex gap-3">
                <span className="num w-10 shrink-0 text-muted" title={fmtDateTime(l.t)}>
                  {timeAgo(l.t, now)}
                </span>
                <span>{l.text}</span>
              </li>
            ))}
          </ul>
        ) : (
          <p className="mt-2 text-[13px] text-muted">No decisions yet.</p>
        )}
      </div>
    </div>
  )
}

function Fig({ label, value, sub }: { label: string; value: ReactNode; sub?: string }) {
  return (
    <div>
      <p className="label">{label}</p>
      <p className="num mt-1 text-[15px] text-ink">{value}</p>
      {sub && <p className="text-muted">{sub}</p>}
    </div>
  )
}
