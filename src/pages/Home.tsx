import { useMemo } from 'react'
import { Link } from 'react-router-dom'
import { Floor } from '../components/Floor'
import { BarChart, Card, FeedItem, Signed, Stat, aprText } from '../components/kit'
import { BuyButton } from '../components/Layout'
import { PoolCard } from '../components/PoolCard'
import { APP_NAME, CONTACTS, LAUNCH_VENUE, TOKEN } from '../lib/config'
import { fmtNum, fmtPct, fmtUsd, timeAgo } from '../lib/format'
import { POLICY } from '../lib/policy'
import { useWorld } from '../lib/store'
import { OpensIn } from '../components/Countdown'
import { boughtBackUsd, dailyFees, DAY, deployedUsd, feesSince, HOUR, HISTORY_DAYS, pendingFees, totalFees, treasuryValue, type Position, type World } from '../lib/world'

const STEPS = [
  { title: 'Watch', text: 'Every new Uniswap v4 pool on Robinhood Chain and Elysium, read straight from each chain in the block it is created.' },
  { title: 'Screen', text: 'Six safety gates, including a real buy-and-sell simulation, then a 0–100 score from volume, holders, buyer flow, liquidity and fee yield. Claude reviews every entry.' },
  { title: 'Provide', text: 'At launch it buys some supply and lays it out in up-only rungs that sell as the price climbs; older pools get a two-sided range.' },
  { title: 'Burn', text: `Every few hours it collects the trading fees, buys $${TOKEN} and sends it to the burn address in the same transaction.` },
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

/** A figure sitting on the horizon line. */
function HorizonStat({ label, value, accent = false }: { label: string; value: string; accent?: boolean }) {
  return (
    <div className="rounded-[12px] border border-white/10 bg-black/75 px-4 py-3 backdrop-blur-sm">
      <p className={`num font-display text-[30px] leading-none sm:text-[40px] ${accent ? 'text-accent' : ''}`} style={accent ? { textShadow: '0 0 24px rgb(var(--accent-rgb) / 0.5)' } : undefined}>
        {value}
      </p>
      <p className="label mt-2 text-right !text-[10px]">{label}</p>
    </div>
  )
}

function SectionTitle({ kicker, title, right }: { kicker: string; title: string; right?: React.ReactNode }) {
  return (
    <div className="mb-5 flex flex-wrap items-end justify-between gap-4">
      <div>
        <p className="label">{kicker}</p>
        <h2 className="font-slab mt-2 text-[34px] leading-none sm:text-[44px]">{title}</h2>
      </div>
      {right}
    </div>
  )
}

export function Home() {
  const { w, v } = useWorld()
  const now = w.now
  const pending = pendingFees(w) + (w.live?.feeVaultUsd ?? 0)
  const ratchetLive = Boolean(w.live?.ratchetAddress)
  const nextBuyback = Math.max(0, w.lastCollect + POLICY.collectEveryHours * HOUR - now)
  const treasury = treasuryValue(w)
  const deployed = deployedUsd(w)
  const active = w.positionOrder.map((id) => w.positions[id]).filter((p) => p.status === 'active')
  const fees24 = feesSince(w, now - DAY)
  const feesAll = totalFees(w)
  const days = useMemo(() => dailyFees(w, HISTORY_DAYS).map((d) => ({ t: d.t, v: d.usd })), [w, v])
  const mix = useMemo(() => strategyMix(w), [w, v])
  const cards = [...active].sort((a, b) => b.feesUsd - a.feesUsd).slice(0, 6)
  const recent = cards.length ? cards : w.positionOrder.map((id) => w.positions[id]).slice(-3).reverse()
  const feed = w.events.filter((e) => e.kind !== 'reject').slice(0, 7)
  const lastDecision = w.events[0]
  const entered = w.positionOrder.length
  const mode = !w.live ? 'Connecting' : w.live.mode === 'live' ? 'Live funds' : 'Paper mode'

  return (
    <div>
      {/* ---- hero ---- */}
      <section className="relative -mx-4 overflow-hidden sm:-mx-6">
        <Floor horizon={0.74} className="opacity-95" />
        <div className="relative mx-auto max-w-[1440px] px-4 pb-10 pt-14 sm:px-10 sm:pt-20">
          <p className="label">
            Ratchet / <span className="text-accent">Agent</span> · {mode} · cycle {fmtNum(w.cycle, 0)}
          </p>
          <h1 className="font-display mt-5 text-[64px] leading-[0.92] sm:text-[104px]">
            Fees in.
            <br />
            Supply out.
          </h1>
          <Link to="/docs" className="mt-7 inline-block font-mono text-[12.5px] uppercase tracking-[0.14em] text-ink hover:text-accent">
            Agentic Market-Making at its finest →
          </Link>
          <p className="mt-4 max-w-[620px] text-[16px] leading-relaxed text-muted">
            {APP_NAME} is an agentic market-making solution that simultaneously manages multiple LP positions across Robinhood Chain and Elysium. Generated fees are used to buy back and burn ${TOKEN} while rewarding holders.
          </p>
          <div className="mt-8 flex flex-wrap gap-3">
            <BuyButton big />
            <Link to="/pools" className="btn btn-ghost">
              See the pools
            </Link>
          </div>
          <OpensIn />
          <div className="mt-16 grid grid-cols-2 gap-3 sm:mt-24 sm:flex sm:justify-end">
            <HorizonStat label="Treasury" value={fmtUsd(treasury)} />
            <HorizonStat label="Pools judged" value={fmtNum(w.candidates, 0)} />
            <HorizonStat label={`$${TOKEN} burned`} value={fmtNum(w.ratchet.burned, 0)} />
            <HorizonStat label="Fees → burn" value={fmtUsd(feesAll + (w.live?.feeVaultUsd ?? 0))} accent />
          </div>
        </div>
      </section>

      {/* ---- positions ---- */}
      <section className="mt-14">
        <SectionTitle
          kicker={cards.length ? 'Live positions' : 'Positions'}
          title="In the pools"
          right={
            <Link to="/pools" className="btn btn-ghost !min-h-[40px]">
              All pools →
            </Link>
          }
        />
        {recent.length ? (
          <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
            {recent.map((p) => (
              <PoolCard key={p.id} pos={p} w={w} />
            ))}
          </div>
        ) : (
          <div className="relative overflow-hidden rounded-[16px] border border-white/[0.07] bg-[#050506]">
            <Floor horizon={0.7} intensity={0.8} />
            <div className="relative flex min-h-[300px] flex-col items-center justify-start px-6 pb-32 pt-12 text-center">
              <p className="font-slab text-[40px] leading-none text-transparent sm:text-[64px]" style={{ WebkitTextStroke: '1.5px var(--color-accent)', textShadow: '0 0 30px rgb(var(--accent-rgb) / 0.4)' }}>
                Screening
              </p>
              <p className="mt-6 max-w-[560px] text-[15px] text-muted">
                No open positions yet. The agent has judged {fmtNum(w.candidates, 0)} new pools and enters only the ones that pass every safety gate and score {POLICY.enterScore}+.
              </p>
              {lastDecision && (
                <p className="label mt-4 max-w-[640px] !normal-case !tracking-[0.04em]">
                  Last decision {timeAgo(lastDecision.t, now)}: {lastDecision.title}. {lastDecision.detail}
                </p>
              )}
            </div>
          </div>
        )}
      </section>

      {/* ---- figures ---- */}
      <section className="mt-12 grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Stat label="Fees, last 24h" value={fmtUsd(fees24)} sub={`${fmtUsd(feesAll)} since launch, all to the burn`} accent />
        <Stat
          label="Treasury"
          value={fmtUsd(treasury)}
          sub={
            <>
              <Signed value={treasury - w.treasury.startUsd} /> on {fmtUsd(w.treasury.startUsd)} principal
            </>
          }
        />
        <Stat label="Deployed" value={fmtUsd(deployed)} sub={`${active.length} of ${POLICY.maxPositions} positions · ${fmtPct(deployed / Math.max(1e-9, treasury), 0).replace('+', '')} of treasury`} />
        <Stat label="Pools judged" value={fmtNum(w.candidates, 0)} sub={`${entered} entered · ${fmtNum(w.scanned, 0)} new pools seen`} />
      </section>

      <section className="mt-3 grid gap-3 lg:grid-cols-[1.6fr_1fr]">
        <Card title="Trading fees per day" right={<span className="label">UTC · all sent to the burn</span>}>
          <BarChart data={days} label="Fees" />
        </Card>
        <Card title={`$${TOKEN} burn`} right={<Link to="/burn" className="label !text-ink underline underline-offset-4 hover:!text-accent">Burn log</Link>}>
          <p className="num font-display text-[56px] leading-none text-accent" style={{ textShadow: '0 0 30px rgb(var(--accent-rgb) / 0.4)' }}>
            {fmtNum(w.ratchet.burned, 2)}
          </p>
          <p className="mt-3 text-[13px] text-muted">
            {ratchetLive ? `$${TOKEN} burned so far.` : `$${TOKEN} launches on ${LAUNCH_VENUE}. Fees build up in the vault until its address is set; then every one of them buys and burns.`}
          </p>
          <div className="mt-5 grid grid-cols-2 gap-4 border-t border-white/[0.06] pt-4">
            <div>
              <p className="label">Bought back</p>
              <p className="num mt-1.5 text-[22px]">{fmtUsd(boughtBackUsd(w))}</p>
            </div>
            <div>
              <p className="label">{ratchetLive ? 'Next buyback' : 'Waiting to burn'}</p>
              <p className="num mt-1.5 text-[22px]">{fmtUsd(pending, { compact: false })}</p>
              <p className="text-[12px] text-dim">{ratchetLive ? `every ${POLICY.collectEveryHours}h, next in ${Math.max(1, Math.round(nextBuyback / 60_000))} min` : 'in the vault and open positions'}</p>
            </div>
          </div>
          <ul className="mt-5 space-y-4 border-t border-white/[0.06] pt-4">
            {mix.map((m) => (
              <li key={m.key}>
                <div className="flex items-baseline justify-between gap-3 text-[14px]">
                  <span>{m.label}</span>
                  <span className="num font-mono text-[12px]">{fmtUsd(m.fees)}</span>
                </div>
                <div className="mt-2 h-1 overflow-hidden rounded-full bg-card-3">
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

      {/* ---- how it works ---- */}
      <section className="mt-16 grid gap-3 lg:grid-cols-[1fr_1.3fr]">
        <div>
          <SectionTitle kicker="How it works" title="Every cycle" />
          <ol className="grid gap-3">
            {STEPS.map((s, k) => (
              <li key={s.title} className="panel flex gap-5 p-5">
                <span className="font-slab w-14 shrink-0 text-[40px] leading-none text-accent" style={{ textShadow: '0 0 20px rgb(var(--accent-rgb) / 0.4)' }}>
                  0{k + 1}
                </span>
                <div>
                  <p className="font-display text-[20px] leading-tight">{s.title}</p>
                  <p className="mt-1.5 text-[14px] leading-relaxed text-muted">{s.text}</p>
                </div>
              </li>
            ))}
          </ol>
          <p className="mt-4 text-[13px] text-muted">
            Fee APR on active positions right now:{' '}
            <span className="text-ink">{aprText(active.reduce((s, p) => s + p.feesUsd, 0) / Math.max(1, active.reduce((s, p) => s + p.depositedUsd * ((now - p.openedAt) / (365 * DAY)), 0)))}</span>
          </p>
        </div>
        <div>
          <SectionTitle
            kicker="Decision log"
            title="Agent decisions"
            right={
              <Link to="/agent#log" className="btn btn-ghost !min-h-[40px]">
                Full log →
              </Link>
            }
          />
          <Card>
            <ul aria-live="polite" className="pt-1">
              {(feed.length ? feed : w.events.slice(0, 7)).map((e) => (
                <FeedItem key={e.id} e={e} now={now} />
              ))}
            </ul>
            <p className="label mt-2 !text-dim">
              {fmtNum(w.scanned, 0)} new pools seen · {fmtNum(w.candidates, 0)} judged
            </p>
          </Card>
        </div>
      </section>

      {/* ---- call to action ---- */}
      <section className="relative mt-20 overflow-hidden rounded-[20px] bg-accent px-6 py-14 text-[#0b0b0c] sm:px-14 sm:py-20">
        <svg viewBox="0 0 32 32" className="pointer-events-none absolute -right-4 top-1/2 hidden h-[125%] -translate-y-1/2 lg:block" aria-hidden="true">
          <g fill="none" stroke="#0b0b0c" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
            <path d="M3 4 L12 16 L3 28" strokeOpacity="0.16" />
            <path d="M9 7.5 L15.8 16 L9 24.5" strokeOpacity="0.4" />
            <path d="M15 11 L19.6 16 L15 21" />
            <path d="M19.6 16 H23" />
          </g>
          <circle cx="27" cy="16" r="2.6" fill="#0b0b0c" />
        </svg>
        <p className="font-mono text-[11px] uppercase tracking-[0.14em] text-[#0b0b0c]/70">${TOKEN}</p>
        <h2 className="font-display relative mt-3 max-w-[640px] text-[48px] leading-[0.95] sm:text-[72px]">LP fees buy back and burn ${TOKEN}.</h2>
        <p className="relative mt-5 max-w-[520px] text-[17px] text-[#0b0b0c]/80">The agent's liquidity positions earn trading fees. They collect in a fee vault, and once ${TOKEN} trades the vault buys it back and sends it to the burn address. Every buyback is in the burn log.</p>
        <div className="relative mt-8 flex flex-wrap gap-3">
          <Link to="/burn" className="btn border-black bg-[#0b0b0c] text-ink shadow-[0_3px_0_#000,0_10px_24px_-10px_rgb(0_0_0/0.8)] hover:bg-[#1a1b1e]">
            See the burn log →
          </Link>
          <Link to="/docs" className="btn border-black/30 text-[#0b0b0c] hover:bg-black/10">
            Read the docs
          </Link>
        </div>
      </section>

      {/* ---- contact ---- */}
      <section className="mt-16">
        <SectionTitle kicker="Contact" title="Talk to the team" />
        <div className="grid gap-3 md:grid-cols-3">
          {CONTACTS.map((c) => (
            <a key={c.email} href={`mailto:${c.email}`} className="panel block p-5 transition-colors hover:border-accent/40">
              <p className="label">{c.label}</p>
              <p className="mt-2 break-all font-mono text-[15px] text-ink">{c.email}</p>
              <p className="mt-1.5 text-[14px] leading-relaxed text-muted">{c.note}</p>
            </a>
          ))}
        </div>
      </section>
    </div>
  )
}
