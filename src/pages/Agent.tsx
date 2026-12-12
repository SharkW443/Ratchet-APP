import { Check } from 'lucide-react'
import { useMemo, useState } from 'react'
import { AgentChat } from '../components/AgentChat'
import { DollarPicksCard } from '../components/DollarPicks'
import { Card, ChainBadge, FeedItem, PageHead } from '../components/kit'
import { RatchetLpPanel } from '../components/RatchetLpPanel'
import { fmtAmount, fmtNum, fmtUsd } from '../lib/format'
import { FACTORS, GATES, POLICY } from '../lib/policy'
import { useWorld } from '../lib/store'
import { dollarPickRows, ratchetLpView, type EventKind } from '../lib/world'
import { TOKEN } from '../lib/config'

const FILTERS: { key: string; label: string; kinds: EventKind[] | null }[] = [
  { key: 'all', label: 'All decisions', kinds: ['enter', 'create', 'launch', 'fill', 'rebalance', 'exit', 'alert', 'buyback'] },
  { key: 'entries', label: 'Entries', kinds: ['enter', 'create', 'launch'] },
  { key: 'profits', label: 'Profit taking', kinds: ['fill'] },
  { key: 'exits', label: 'Exits & re-centring', kinds: ['exit', 'alert', 'rebalance'] },
  { key: 'stops', label: 'Stops', kinds: ['alert'] },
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
  const kinds = FILTERS.find((f) => f.key === filter)?.kinds ?? null
  const log = w.events.filter((e) => !kinds || kinds.includes(e.kind))
  // the treasury's positions beside the agent's own: they do not count against its position cap
  const rlp = ratchetLpView(w)
  const rlpOpen = rlp?.position?.status === 'active'
  const picksOpen = dollarPickRows(w).filter((p) => p.status === 'active').length
  const beside = [...(rlpOpen ? [`$${TOKEN} market making`] : []), ...(picksOpen ? [`${picksOpen} dollar pick${picksOpen > 1 ? 's' : ''}`] : [])]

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
              <span className="font-medium">{!w.live ? 'Connecting' : w.live.paused ? 'Paused (exits still run)' : w.live.mode === 'live' ? 'Running · live funds' : 'Running · paper mode'}</span>
              <span className="text-dim">· cycle {fmtNum(w.cycle, 0)}</span>
            </div>
            <dl className="mt-4 grid grid-cols-2 gap-x-4 gap-y-3 text-[13px]">
              <div>
                <dt className="label">Watching</dt>
                <dd className="mt-1 space-y-2">
                  {(w.live?.chains ?? (w.live ? [w.live] : [])).map((c) => (
                    <div key={c.chain}>
                      <ChainBadge chain={c.chain} /> <span className="text-dim">· {c.mode === 'live' ? 'live' : 'paper'}</span>
                      {c.wallet && (
                        <>
                          <a className="block font-mono text-[12px] text-muted underline underline-offset-2" href={`${c.explorer}/address/${c.wallet}`} target="_blank" rel="noreferrer" title={`The treasury wallet on ${c.chainName}. The treasury's whole value is on the home page; this is only the ${c.native} in the wallet.`}>
                            treasury {c.wallet.slice(0, 6)}…{c.wallet.slice(-4)}
                          </a>
                          <span className="block font-mono text-[12px] text-dim">
                            {fmtAmount(c.walletEth, c.native)} in the wallet · {fmtUsd(c.walletEth * c.ethUsd, { compact: false })}
                          </span>
                        </>
                      )}
                    </div>
                  ))}
                </dd>
              </div>
              <div>
                <dt className="label">Reasoning</dt>
                <dd className="mt-1 font-mono text-[12px] text-muted">Claude{w.live && !w.live.review ? ' · entry review off' : ' · reviews every entry'}</dd>
              </div>
              <div>
                <dt className="label">Positions</dt>
                <dd className="mt-1">
                  {all.filter((p) => p.status === 'active').length} of {POLICY.maxPositions}
                  {beside.length > 0 && <span className="block text-[12px] text-dim">+ {beside.join(', ')}</span>}
                </dd>
              </div>
              <div>
                <dt className="label">Next buyback</dt>
                <dd className="mt-1">{w.live?.ratchetAddress ? `every ${POLICY.collectEveryHours}h` : `at launch · ${fmtUsd(w.live?.feeVaultUsd ?? 0)} waiting`}</dd>
              </div>
            </dl>
          </Card>
          <Card title="Screening funnel" right={<span className="label">since the agent started · bars on √ scale</span>}>
            <Funnel
              steps={[
                { label: 'New pools seen', value: w.scanned, note: 'Every Uniswap v4 pool created on Robinhood Chain and Elysium' },
                { label: 'Launch pools judged', value: w.candidates, note: `Hookless pools against ETH (1%) or HYPE (0.5% and 1%), judged after ${POLICY.observeMinutes} min of trading` },
                { label: 'Enough liquidity and trading', value: w.candidates - w.rejectedByLiquidity, note: `At least ${fmtUsd(POLICY.minLiquidityUsd).replace('.00', '')} of exit liquidity, 25 swaps and $3K of volume` },
                { label: 'Passed all safety gates', value: passedGates, note: `${fmtNum(w.rejectedByGate, 0)} failed at least one gate` },
                { label: `Scored ${POLICY.enterScore} or more`, value: passedGates - w.rejectedByScore, note: w.rejectedByCapacity ? `${fmtNum(w.rejectedByCapacity, 0)} of these waited for room under the treasury caps` : undefined },
                { label: 'Positions opened', value: all.length, note: `${all.filter((p) => p.strategy === 'upOnly').length} up-only at launch · ${all.filter((p) => p.strategy === 'range').length} two-sided` },
              ]}
            />
          </Card>
        </div>
      </div>

      {(w.dollarPicks ?? []).map((d) => (
        <div className="mt-3" key={d.chain}>
          <DollarPicksCard d={d} now={w.now} />
        </div>
      ))}

      {rlp?.position && (
        <div className="mt-3">
          <RatchetLpPanel view={rlp} now={w.now} />
        </div>
      )}

      <section className="mt-10" id="rules">
        <p className="label">Rulebook</p>
        <h2 className="mt-2 font-display text-[40px] leading-none">What it checks, and when it acts</h2>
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
              Weighted sum of the factors, each scored 0–100; bars show each weight (widest is 25%). Attention stays off until the X feed is connected and its weight is spread over the rest. Enters at {POLICY.enterScore}+, rescored every 30 minutes, exits under {POLICY.exitScore}.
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
                <span className="font-medium">Size.</span> <span className="text-muted">Hard caps: {fmtUsd(w.live?.caps.positionUsd ?? 250)} per position, scaled from {Math.round((POLICY.minPositionPct / POLICY.maxPositionPct) * 100)}% at score {POLICY.enterScore} to the full cap at 90+, and {fmtUsd(w.live?.caps.totalUsd ?? 2000)} across all positions. A new token gets at most {POLICY.newPoolMaxPct}% of the treasury's real value, and new tokens together at most {POLICY.newPoolTotalPct}%. At most {POLICY.maxPositions} positions, {POLICY.reservePct}% of the treasury always idle.</span>
              </li>
              <li>
                <span className="font-medium">Join.</span> <span className="text-muted">Two-sided range in the token’s pool, ±{POLICY.rangeVolMultiple}× daily volatility ({Math.round(POLICY.rangeMin * 100)}–{Math.round(POLICY.rangeMax * 100)}%). Re-centred only after {POLICY.rebalanceAfterMinutes / 60}h above it.</span>
              </li>
              <li>
                <span className="font-medium">Up-only at launch.</span> <span className="text-muted">Pool under {POLICY.upOnlyMaxAgeH}h old and score {POLICY.upOnlyMinScore}+: buy {Math.round((POLICY.upOnlySizePct / POLICY.maxPositionPct) * 100)}% of the position cap in supply (price impact under {POLICY.upOnlyMaxImpactPct}%), place it single-sided in {POLICY.upOnlyRungs} rungs from +{POLICY.upOnlyStartPct}% up to +{POLICY.upOnlyTopMinPct}–{POLICY.upOnlyTopMaxPct}% (set by volatility). Each rung is withdrawn once the price clears it.</span>
              </li>
              <li>
                <span className="font-medium">Exit.</span> <span className="text-muted">Rug signal (launch liquidity pulled, or {POLICY.rugDropPct}% under entry), stop loss at −{POLICY.stopLossPct}%, score under {POLICY.exitScore}, 24h volume under {fmtUsd(POLICY.minVolume24h)}, {POLICY.belowRangeExitHours}h below range, fee yield under {POLICY.minFeeAprPct}% a year after two days, or an up-only range with no fill in {POLICY.upOnlyTimeoutH}h.</span>
              </li>
              <li>
                <span className="font-medium">Burn.</span> <span className="text-muted">Fees are collected every {POLICY.collectEveryHours}h, swapped for ${TOKEN} in its pool and sent to the burn address in the same transaction. Until ${TOKEN}’s address is set they wait in the fee vault.</span>
              </li>
            </ul>
          </Card>
        </div>
      </section>

      <section className="mt-10" id="log">
        <div className="flex flex-wrap items-end justify-between gap-3">
          <div>
            <p className="label">Decision log</p>
            <h2 className="mt-2 font-display text-[40px] leading-none">Every call, with its reasoning</h2>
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
