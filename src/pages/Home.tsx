import { ArrowRight, Flame, Radar, ScanSearch, Droplets } from 'lucide-react'
import { useMemo } from 'react'
import { Link } from 'react-router-dom'
import { BarChart, Card, FeedItem, PositionsTable, Signed, Stat, aprText } from '../components/kit'
import { LAUNCH_VENUE, TOKEN } from '../lib/config'
import { fmtNum, fmtPct, fmtUsd, timeAgo } from '../lib/format'
import { POLICY } from '../lib/policy'
import { useWorld } from '../lib/store'
import { boughtBackUsd, dailyFees, DAY, deployedUsd, feesSince, HOUR, HISTORY_DAYS, pendingFees, totalFees, treasuryValue, type Position, type World } from '../lib/world'

const STEPS = [
  { icon: Radar, title: 'Watch', text: 'Every new Uniswap v4 pool on Robinhood Chain and Elysium, read straight from each chain as it is created.' },
  { icon: ScanSearch, title: 'Screen', text: 'Six safety gates, including a real buy-and-sell simulation, then a 0–100 score from volume, holders, buyer flow, liquidity and fee yield. Claude reviews every entry.' },
  { icon: Droplets, title: 'Provide', text: 'At launch it buys some supply and lays it out in up-only rungs that sell into ETH as the price climbs; older pools get a two-sided range.' },
  { icon: Flame, title: 'Burn', text: `Every few hours it collects the trading fees, buys ${TOKEN} and sends it to the burn address.` },
]

function strategyMix(w: World) {
  const groups: { key: string; label: string; note: string; match: (p: Position) => boolean }[] = [
    { key: 'join', label: 'Joined pools', note: 'Two-sided range in the token’s existing pool', match: (p) => p.strategy === 'range' && p.kind === 'join' },
    { key: 'upOnly', label: 'Up-only at launch', note: 'Bought supply sold into the quote asset on the way up', match: (p) => p.strategy === 'upOnly' },
  ]
  const all = w.positionOrder.map((id) => w.positions[id])
  const fees = all.reduce((s, p) => s + p.feesUsd, 0) || 1
  return groups.map((g) => {
    const list = all.filter(g.match)
    const f = list.reduce((s, p) => s + p.feesUsd, 0)
    return { ...g, count: list.length, active: list.filter((p) => p.status === 'active').length, fees: f, share: f / fees }
  })
}

export function Home() {
  const { w, v } = useWorld()
  const now = w.now
  const burnedPct = w.ratch.supply0 ? w.ratch.burned / w.ratch.supply0 : 0
  const pending = pendingFees(w) + (w.live?.feeVaultUsd ?? 0)
  const ratchLive = Boolean(w.live?.ratchAddress)
  const nextBuyback = Math.max(0, w.lastCollect + POLICY.collectEveryHours * HOUR - now)
  const treasury = treasuryValue(w)
  const deployed = deployedUsd(w)
  const active = w.positionOrder.map((id) => w.positions[id]).filter((p) => p.status === 'active')
  const fees24 = feesSince(w, now - DAY)
  const feesAll = totalFees(w)
  const days = useMemo(() => dailyFees(w, HISTORY_DAYS).map((d) => ({ t: d.t, v: d.usd })), [w, v])
  const mix = useMemo(() => strategyMix(w), [w, v])
  const top = [...active].sort((a, b) => b.feesUsd - a.feesUsd).slice(0, 8)
  const feed = w.events.filter((e) => e.kind !== 'reject').slice(0, 8)
  const entered = w.positionOrder.length

  return (
    <div>
      <section className="grid gap-6 pb-10 pt-6 sm:pt-10 lg:grid-cols-[1.25fr_1fr] lg:items-end">
        <div>
          <p className="label flex items-center gap-2">
            <span className="relative flex h-2 w-2">
              <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-up opacity-60" />
              <span className="relative inline-flex h-2 w-2 rounded-full bg-up" />
            </span>
            {!w.live ? 'Connecting' : w.live.mode === 'live' ? 'Agent live' : 'Agent live · paper mode'} · cycle {fmtNum(w.cycle, 0)}
          </p>
          <h1 className="mt-4 font-serif text-[52px] leading-[0.95] tracking-[-0.01em] sm:text-[80px]">
            Liquidity for new tokens. Every fee burns <span className="text-accent">${TOKEN}</span>.
          </h1>
          <p className="mt-5 max-w-[580px] text-[17px] leading-relaxed text-muted">
            An AI agent screens every new pool, puts treasury capital into the ones worth it and pulls out of the ones that are not. The trading fees those pools earn all go to buying back and burning {TOKEN}. Revenue comes from volume, not from launching tokens.
          </p>
          <div className="mt-7 flex flex-wrap gap-3">
            <Link to="/pools" className="btn btn-primary">
              See the pools <ArrowRight size={16} />
            </Link>
            <Link to="/agent" className="btn btn-ghost">
              How the agent decides
            </Link>
          </div>
        </div>

        <div className="rounded-2xl border border-line bg-card p-5 sm:p-6">
          <div className="flex items-center justify-between">
            <p className="label">{TOKEN} burned</p>
            <Link to="/burn" className="label !text-ink underline underline-offset-4 hover:!text-accent">
              Burn log
            </Link>
          </div>
          <p className="num mt-3 font-serif text-[64px] leading-none text-accent sm:text-[76px]">{fmtNum(w.ratch.burned, 2)}</p>
          <div className="mt-4 h-2 overflow-hidden rounded-full bg-card-3" role="img" aria-label={`${(burnedPct * 100).toFixed(2)}% of supply burned`}>
            <div className="h-full rounded-full bg-accent" style={{ width: `${Math.max(1, Math.min(100, burnedPct * 100 * 5))}%` }} />
          </div>
          <p className="mt-2 text-[13px] text-muted">
            {ratchLive ? `${(burnedPct * 100).toFixed(2)}% of the ${fmtNum(w.ratch.supply0, 0)} supply · bar scaled to 20%` : `${TOKEN} launches on ${LAUNCH_VENUE}; fees build up in the vault until its address is set, then every one of them buys and burns.`}
          </p>
          <div className="mt-5 grid grid-cols-2 gap-4 border-t border-line pt-4">
            <div>
              <p className="label">Bought back</p>
              <p className="num mt-1.5 text-[22px]">{fmtUsd(boughtBackUsd(w))}</p>
            </div>
            <div>
              <p className="label">{ratchLive ? 'Next buyback' : 'Fees waiting to burn'}</p>
              <p className="num mt-1.5 text-[22px]">{fmtUsd(pending, { compact: false })}</p>
              <p className="text-[12px] text-dim">
                {ratchLive ? `collected every ${POLICY.collectEveryHours}h, next in ${Math.max(1, Math.round(nextBuyback / 60_000))} min` : 'in the fee vault and in open positions'}
              </p>
            </div>
          </div>
        </div>
      </section>

      <section className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Stat label="Fees, last 24h" value={fmtUsd(fees24)} sub={`${fmtUsd(feesAll)} since launch, all burned`} accent />
        <Stat
          label="Treasury"
          value={fmtUsd(treasury)}
          sub={
            <>
              <Signed value={treasury - w.treasury.startUsd} /> on {fmtUsd(w.treasury.startUsd)} principal
            </>
          }
        />
        <Stat label="Deployed" value={fmtUsd(deployed)} sub={`${active.length} of ${POLICY.maxPositions} positions · ${fmtPct(deployed / treasury, 0).replace('+', '')} of treasury`} />
        <Stat label="Pools screened" value={fmtNum(w.candidates, 0)} sub={`${entered} entered (${((entered / Math.max(1, w.candidates)) * 100).toFixed(1)}%) · ${fmtNum(w.scanned, 0)} new pools seen`} />
      </section>

      <section className="mt-3 grid gap-3 lg:grid-cols-[1.6fr_1fr]">
        <Card title="Trading fees per day" right={<span className="label">UTC · all sent to the burn</span>}>
          <BarChart data={days} label="Fees" />
        </Card>
        <Card title="Where the fees come from">
          <ul className="space-y-5">
            {mix.map((m) => (
              <li key={m.key}>
                <div className="flex items-baseline justify-between gap-3">
                  <span className="font-medium">{m.label}</span>
                  <span className="num font-mono text-[13px]">{fmtUsd(m.fees)}</span>
                </div>
                <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-card-3">
                  <div className="h-full rounded-full bg-accent" style={{ width: `${Math.max(1, m.share * 100)}%` }} />
                </div>
                <p className="mt-1.5 text-[12px] text-dim">
                  {m.note} · {m.count} opened, {m.active} active
                </p>
              </li>
            ))}
          </ul>
        </Card>
      </section>

      <section className="mt-10">
        <div className="mb-4 flex items-end justify-between gap-4">
          <div>
            <p className="label">Live positions</p>
            <h2 className="mt-2 font-serif text-[36px] leading-none">Pools the agent is in</h2>
          </div>
          <Link to="/pools" className="btn btn-ghost !min-h-[40px]">
            All pools <ArrowRight size={15} />
          </Link>
        </div>
        <Card pad={false}>
          <PositionsTable list={top} w={w} compact />
        </Card>
      </section>

      <section className="mt-10 grid gap-3 lg:grid-cols-[1fr_1.4fr]">
        <div>
          <p className="label">How it works</p>
          <h2 className="mt-2 font-serif text-[36px] leading-none">Four steps, every cycle</h2>
          <ol className="mt-6 space-y-3">
            {STEPS.map((s, k) => (
              <li key={s.title} className="flex gap-4 rounded-2xl border border-line bg-card p-4">
                <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-card-2 text-accent">
                  <s.icon size={18} />
                </span>
                <div>
                  <p className="font-medium">
                    <span className="font-mono text-[12px] text-dim">0{k + 1}</span> {s.title}
                  </p>
                  <p className="mt-1 text-[14px] leading-relaxed text-muted">{s.text}</p>
                </div>
              </li>
            ))}
          </ol>
          <p className="mt-4 text-[13px] text-muted">
            Typical fee APR on an active position right now:{' '}
            <span className="text-ink">{aprText(active.reduce((s, p) => s + p.feesUsd, 0) / Math.max(1, active.reduce((s, p) => s + p.depositedUsd * ((now - p.openedAt) / (365 * DAY)), 0)))}</span>.
          </p>
        </div>
        <Card
          title="Agent decisions"
          right={
            <Link to="/agent#log" className="label !text-ink underline underline-offset-4 hover:!text-accent">
              Full log
            </Link>
          }
        >
          <ul aria-live="polite">
            {feed.map((e) => (
              <FeedItem key={e.id} e={e} now={now} />
            ))}
          </ul>
          <p className="mt-2 text-[12px] text-dim">Last scan {timeAgo(now, now)} · {fmtNum(w.scanned, 0)} contracts seen</p>
        </Card>
      </section>
    </div>
  )
}
