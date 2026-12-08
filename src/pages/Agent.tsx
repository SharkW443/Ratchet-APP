import { Check } from 'lucide-react'
import { useMemo, useState } from 'react'
import { Link } from 'react-router-dom'
import { AgentChat } from '../components/AgentChat'
import { Card, ChainBadge, FeedItem, PageHead, aprText } from '../components/kit'
import { TokenArt } from '../components/TokenArt'
import { CHAINS } from '../lib/chains'
import { AGENT_MODEL } from '../lib/agentSpec'
import { fmtNum, fmtUsd } from '../lib/format'
import { FACTORS, GATES, POLICY } from '../lib/policy'
import { useWorld } from '../lib/store'
import type { EventKind } from '../lib/world'

const FILTERS: { key: string; label: string; kinds: EventKind[] | null }[] = [
  { key: 'all', label: 'All decisions', kinds: ['enter', 'create', 'launch', 'fill', 'rebalance', 'exit', 'buyback'] },
  { key: 'entries', label: 'Entries', kinds: ['enter', 'create', 'launch'] },
  { key: 'profits', label: 'Profit taking', kinds: ['fill'] },
  { key: 'exits', label: 'Exits & re-centring', kinds: ['exit', 'rebalance'] },
  { key: 'burns', label: 'Burns', kinds: ['buyback'] },
  { key: 'rejections', label: 'Passed on', kinds: ['reject'] },
  { key: 'everything', label: 'Everything', kinds: null },
]

function Funnel({ steps }: { steps: { label: string; value: number; note?: string }[] }) {
  const max = Math.max(1, steps[0].value)
  return (
    <ol className="space-y-3.5">
      {steps.map((s) => (
        <li key={s.label}>
          <div className="flex items-baseline justify-between gap-3 text-[14px]">
            <span>{s.label}</span>
            <span className="num font-mono text-[13px]">{fmtNum(s.value, 0)}</span>
          </div>
          <div className="mt-1.5 h-2 overflow-hidden rounded-full bg-card-3">
            <div className="h-full rounded-full bg-accent" style={{ width: `${Math.max(0.8, Math.sqrt(s.value / max) * 100)}%` }} />
          </div>
          {s.note && <p className="mt-1 text-[12px] text-dim">{s.note}</p>}
        </li>
      ))}
    </ol>
  )
}

export function Agent() {
  const { w, v } = useWorld()
  const [filter, setFilter] = useState('all')
  const [shown, setShown] = useState(20)
  const all = useMemo(() => w.positionOrder.map((id) => w.positions[id]), [w, v])
  const passedGates = w.candidates - w.rejectedByLiquidity - w.rejectedByGate
  const pairs = all.filter((p) => p.strategy === 'range' && p.venue.createApr !== undefined).reverse()
  const kinds = FILTERS.find((f) => f.key === filter)?.kinds ?? null
  const log = w.events.filter((e) => !kinds || kinds.includes(e.kind))

  return (
    <div>
      <PageHead eyebrow="The agent" title="It reads every new pool, so the treasury only backs the ones worth it.">
        Below are its rules, the numbers behind each decision and its full log. Every figure comes from the same rulebook the agent runs on. You can also ask it directly.
      </PageHead>

      <div className="grid gap-3 lg:grid-cols-[1.5fr_1fr]">
        <Card title="Ask the agent" right={<span className="label">Claude · read-only</span>} pad={false}>
          <AgentChat />
        </Card>
        <div className="space-y-3">
          <Card title="Status">
            <div className="flex items-center gap-2">
              <span className="relative flex h-2.5 w-2.5">
                <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-up opacity-60" />
                <span className="relative inline-flex h-2.5 w-2.5 rounded-full bg-up" />
              </span>
              <span className="font-medium">Running</span>
              <span className="text-dim">· cycle {fmtNum(w.cycle, 0)}</span>
            </div>
            <dl className="mt-4 grid grid-cols-2 gap-x-4 gap-y-3 text-[13px]">
              <div>
                <dt className="label">Watching</dt>
                <dd className="mt-1 space-y-1">
                  {CHAINS.map((c) => (
                    <div key={c.id}>
                      <ChainBadge chain={c.id} /> <span className="text-dim">· {c.dex}</span>
                    </div>
                  ))}
                </dd>
              </div>
              <div>
                <dt className="label">Reasoning</dt>
                <dd className="mt-1 font-mono text-[12px] text-muted">{AGENT_MODEL}</dd>
              </div>
              <div>
                <dt className="label">Positions</dt>
                <dd className="mt-1">
                  {all.filter((p) => p.status === 'active').length} of {POLICY.maxPositions}
                </dd>
              </div>
              <div>
                <dt className="label">Next buyback</dt>
                <dd className="mt-1">every {POLICY.collectEveryHours}h or at {fmtUsd(POLICY.collectMinUsd)}</dd>
              </div>
            </dl>
          </Card>
          <Card title="Screening funnel" right={<span className="label">last 21 days · bars on √ scale</span>}>
            <Funnel
              steps={[
                { label: 'Contracts seen', value: w.scanned, note: 'Every token and pool deployment on both chains' },
                { label: 'New pools screened', value: w.candidates, note: `After ${POLICY.observeMinutes} min of trading and ${fmtUsd(POLICY.minLiquidityUsd)} liquidity` },
                { label: 'Passed all safety gates', value: passedGates, note: `${fmtNum(w.rejectedByGate, 0)} failed at least one gate` },
                { label: `Scored ${POLICY.enterScore} or more`, value: passedGates - w.rejectedByScore, note: w.rejectedByCapacity ? `${fmtNum(w.rejectedByCapacity, 0)} of these waited for room under the treasury caps` : undefined },
                { label: 'Positions opened', value: all.length, note: `${all.filter((p) => p.kind === 'create').length} new pairs · ${all.filter((p) => p.strategy === 'upOnly').length} up-only at launch` },
              ]}
            />
          </Card>
        </div>
      </div>

      <Card className="mt-3" title="Pair finder" right={<span className="label">join the pool or create a new pair?</span>} pad={false}>
        <p className="max-w-[820px] px-5 pb-4 text-[14px] leading-relaxed text-muted">
          Many new tokens only have a pool against the chain’s main asset, so a trader going to USDC pays two pool fees through two hops. When at least {Math.round(POLICY.createMinRoutedShare * 100)}% of a token’s volume already takes that route, the agent prices a direct pair: it assumes {Math.round(POLICY.createCapture * 100)}% of the routed volume would move to it, and it would be the only LP at first. If that beats joining the crowded main pool by {POLICY.createAdvantage}×, it creates the pair.
        </p>
        <div className="overflow-x-auto">
          <table className="w-full min-w-[760px] text-[14px]">
            <thead>
              <tr className="label text-left">
                <th className="px-5 py-2.5 font-normal">Token</th>
                <th className="px-3 py-2.5 font-normal">Missing pair</th>
                <th className="px-3 py-2.5 text-right font-normal">Volume routed</th>
                <th className="px-3 py-2.5 text-right font-normal">Join main pool</th>
                <th className="px-3 py-2.5 text-right font-normal">Create pair</th>
                <th className="px-5 py-2.5 font-normal">Decision</th>
              </tr>
            </thead>
            <tbody>
              {pairs.slice(0, 10).map((p) => {
                const tok = w.tokens[p.tokenId]
                const created = p.kind === 'create'
                return (
                  <tr key={p.id} className="border-t border-line">
                    <td className="px-5 py-2.5">
                      <Link to={`/pool/${p.id}`} className="flex items-center gap-2.5 hover:underline">
                        <TokenArt seed={tok.artSeed} ticker={tok.symbol} className="h-7 w-7 rounded-md" />${tok.symbol}
                        <ChainBadge chain={p.chain} short />
                      </Link>
                    </td>
                    <td className="px-3 py-2.5 font-mono text-[13px]">
                      {tok.symbol}/{p.venue.pair}
                    </td>
                    <td className="num px-3 py-2.5 text-right">{Math.round((p.venue.routedShare ?? 0) * 100)}%</td>
                    <td className={`num px-3 py-2.5 text-right ${created ? 'text-dim' : ''}`}>{aprText(p.venue.joinApr)}</td>
                    <td className={`num px-3 py-2.5 text-right ${created ? 'text-accent' : 'text-dim'}`}>{aprText(p.venue.createApr ?? 0)}</td>
                    <td className="px-5 py-2.5">
                      {created ? (
                        <span className="inline-flex items-center gap-1.5 text-accent">
                          <Check size={14} /> Created {tok.symbol}/{p.venue.pair}
                        </span>
                      ) : (
                        <span className="text-muted">
                          Joined {tok.symbol}/{p.pair}
                          {(p.venue.routedShare ?? 0) < POLICY.createMinRoutedShare ? ' · too little routed' : ''}
                        </span>
                      )}
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
        <p className="px-5 pt-3 text-[12px] text-dim">APRs are the agent’s projections at entry. {w.pairsChecked.toLocaleString('en-US')} screened tokens had volume routing to a pair that did not exist.</p>
      </Card>

      <section className="mt-10" id="rules">
        <p className="label">Rulebook</p>
        <h2 className="mt-2 font-serif text-[40px] leading-none">What it checks, and when it acts</h2>
        <div className="mt-6 grid gap-3 lg:grid-cols-3">
          <Card title="1 · Safety gates">
            <p className="mb-3 text-[13px] text-muted">All six must pass. One failure and the token is skipped, whatever its numbers.</p>
            <ul className="space-y-2.5">
              {GATES.map((g) => (
                <li key={g.key} className="flex gap-2.5 text-[14px]">
                  <Check size={15} className="mt-0.5 shrink-0 text-up" />
                  <span>
                    {g.label}
                    <span className="block text-[12px] text-dim">{g.why}</span>
                  </span>
                </li>
              ))}
            </ul>
          </Card>
          <Card title="2 · Score, 0–100">
            <p className="mb-4 text-[13px] text-muted">
              Weighted sum of six factors, each scored 0–100; bars show each weight (widest is 25%). Enters at {POLICY.enterScore}+, rescored every hour, exits under {POLICY.exitScore}.
            </p>
            <div className="space-y-3.5">
              {FACTORS.map((f) => (
                <div key={f.key}>
                  <div className="flex items-baseline justify-between gap-3 text-[14px]">
                    <span>{f.label}</span>
                    <span className="num font-mono text-[12px] text-muted">{f.weight}%</span>
                  </div>
                  <div className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-card-3">
                    <div className="h-full rounded-full bg-accent" style={{ width: `${f.weight * 4}%` }} />
                  </div>
                  <p className="mt-1 text-[12px] text-dim">{f.reads}</p>
                </div>
              ))}
            </div>
          </Card>
          <Card title="3 · Size, place, exit">
            <ul className="space-y-3 text-[14px] leading-relaxed">
              <li>
                <span className="font-medium">Size.</span> <span className="text-muted">{POLICY.minPositionPct}% of the treasury at score {POLICY.enterScore}, rising to {POLICY.maxPositionPct}% at 90+. At most {POLICY.maxChainPct}% on one chain, {POLICY.maxPositions} positions, and {POLICY.reservePct}% always idle.</span>
              </li>
              <li>
                <span className="font-medium">Join.</span> <span className="text-muted">Two-sided range in the token’s pool, ±{POLICY.rangeVolMultiple}× daily volatility ({Math.round(POLICY.rangeMin * 100)}–{Math.round(POLICY.rangeMax * 100)}%). Re-centred only after {POLICY.rebalanceAfterMinutes / 60}h above it.</span>
              </li>
              <li>
                <span className="font-medium">Create.</span> <span className="text-muted">A direct pair when routed volume makes it pay better than joining (see the pair finder).</span>
              </li>
              <li>
                <span className="font-medium">Up-only at launch.</span> <span className="text-muted">Pool under {POLICY.upOnlyMaxAgeH}h old and score {POLICY.upOnlyMinScore}+: buy {POLICY.upOnlySizePct}% of the treasury in supply (price impact under {POLICY.upOnlyMaxImpactPct}%), place it single-sided in {POLICY.upOnlyRungs} rungs from +{POLICY.upOnlyStartPct}% up to +{POLICY.upOnlyTopMinPct}–{POLICY.upOnlyTopMaxPct}% (set by volatility). Each rung is withdrawn once the price clears it.</span>
              </li>
              <li>
                <span className="font-medium">Exit.</span> <span className="text-muted">Rug signal ({POLICY.rugDropPct}% drop), stop loss at −{POLICY.stopLossPct}%, score under {POLICY.exitScore}, 24h volume under {fmtUsd(POLICY.minVolume24h)}, {POLICY.belowRangeExitHours}h below range, fee yield under {POLICY.minFeeAprPct}% a year after two days, or an up-only range with no fill in {POLICY.upOnlyTimeoutH}h.</span>
              </li>
              <li>
                <span className="font-medium">Burn.</span> <span className="text-muted">Fees are collected every {POLICY.collectEveryHours}h (or once {fmtUsd(POLICY.collectMinUsd)} is waiting), swapped for RATCH and burned.</span>
              </li>
            </ul>
          </Card>
        </div>
      </section>

      <section className="mt-10" id="log">
        <div className="flex flex-wrap items-end justify-between gap-3">
          <div>
            <p className="label">Decision log</p>
            <h2 className="mt-2 font-serif text-[40px] leading-none">Every call, with its reasoning</h2>
          </div>
          <div className="flex flex-wrap gap-2" role="group" aria-label="Filter decisions">
            {FILTERS.map((f) => (
              <button
                key={f.key}
                className="chip"
                aria-pressed={filter === f.key}
                onClick={() => {
                  setFilter(f.key)
                  setShown(20)
                }}
              >
                {f.label}
              </button>
            ))}
          </div>
        </div>
        <Card className="mt-4">
          <ul>
            {log.slice(0, shown).map((e) => (
              <FeedItem key={e.id} e={e} now={w.now} />
            ))}
          </ul>
          {shown < log.length && (
            <button className="btn btn-ghost mt-3 w-full" onClick={() => setShown((s) => s + 30)}>
              Show more ({log.length - shown} older)
            </button>
          )}
        </Card>
      </section>
    </div>
  )
}
