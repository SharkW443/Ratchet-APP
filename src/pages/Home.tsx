import { Fragment, useMemo } from 'react'
import { Link } from 'react-router-dom'
import { Floor } from '../components/Floor'
import { BarChart, Card, FeedItem, Signed, Stat, aprText } from '../components/kit'
import { BuyButton } from '../components/Layout'
import { PoolCard } from '../components/PoolCard'
import { APP_NAME, CONTACTS, LAUNCH_VENUE, TOKEN } from '../lib/config'
import { fmtBurned, fmtNum, fmtPct, fmtUsd, timeAgo } from '../lib/format'
import { POLICY } from '../lib/policy'
import { useWorld } from '../lib/store'
import { OpensIn } from '../components/Countdown'
import { boughtBackUsd, dailyFees, DAY, deployedUsd, feesSince, HOUR, HISTORY_DAYS, multisigUsd, feesEarned, feesWaiting, ownLpViews, positionPnl, propAmmUsd, totalFees, treasuryValue, type Position, type World } from '../lib/world'

const STEPS = [
  { title: 'Watch', text: 'It sees every new token pool on Robinhood Chain and Elysium the moment it opens.' },
  { title: 'Check', text: 'Six safety checks, including a test buy and sell to prove the token can really be sold. Then a score from 0 to 100 based on trading, holders and fees. Claude, an AI model, double-checks every decision to go in.' },
  { title: 'Earn', text: 'If a token passes, the agent adds money to its pool so people can trade, and earns a share of every trade’s fee. It pulls the money out when the pool stops being worth it.' },
  { title: 'Burn', text: `Every few hours it collects the fees, buys $${TOKEN} with them and burns it, all in one transaction anyone can check.` },
]

const PLAIN = [
  { title: 'An AI agent with its own money', text: 'Ratchet is an AI agent with its own treasury. It runs by itself, day and night, on Robinhood Chain and Elysium.' },
  { title: 'It earns trading fees', text: 'It puts money into trading pools, the places where people swap one token for another. Every swap pays a small fee, and the agent gets a share of it.' },
  { title: `Fees burn $${TOKEN}`, text: `It uses the fees to buy $${TOKEN} and burn it: the tokens go to an address nobody controls and are gone for good. Fewer tokens, so every holder owns a bigger share.` },
  { title: 'All out in the open', text: 'Every position, decision and burn is on the blockchain and shown on this site. The agent only uses its own treasury, never your money, and each chain has a spending cap.' },
]

const PROP = [
  { title: 'Agent-managed own liquidity', text: 'Phase 1. The agent holds its own ranges in plain Uniswap pools on Robinhood Chain, such as USDG/PLTR, and manages them by the owners’ rules: nothing opens until an owner approves that exact position, it stops at a set loss, pauses when the price runs away, and sends the fees to the burn.' },
  { title: 'Its own prices, next', text: 'Phase 2. A pool of its own for ETH and dollars where it is the only buyer and seller, quoting from the live price on Binance. It comes back once routers send swaps to it; until then its coins stay parked in the hook and still count in the treasury.' },
  { title: 'It fixes prices that drift', text: 'On Elysium, big swaps sometimes leave the public HYPE and dollar pool priced wrong for a few seconds. The agent trades it back to the right price and keeps the difference, only when that difference is bigger than the pool fee and the network cost.' },
]

function strategyMix(w: World) {
  const groups: { key: string; label: string; note: string; match: (p: Position) => boolean }[] = [
    { key: 'join', label: 'Existing pools', note: 'Money added to a pool that already trades', match: (p) => p.strategy === 'range' && p.kind === 'join' },
    { key: 'upOnly', label: 'New launches', note: 'Buys some of a new token and sells it bit by bit as the price rises', match: (p) => p.strategy === 'upOnly' },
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
function HorizonStat({ label, value, sub, accent = false }: { label: string; value: string; sub?: string; accent?: boolean }) {
  return (
    <div className="rounded-[12px] border border-white/10 bg-black/75 px-4 py-3 backdrop-blur-sm">
      <p className={`num font-display text-[30px] leading-none sm:text-[40px] ${accent ? 'text-accent' : ''}`} style={accent ? { textShadow: '0 0 24px rgb(var(--accent-rgb) / 0.5)' } : undefined}>
        {value}
      </p>
      <p className="label mt-2 text-right !text-[10px]">{label}</p>
      {sub && (
        <p className="mt-1 text-right font-mono text-[10px] text-muted">
          {/* on a narrow screen the line breaks between the parts, never inside one */}
          {sub.split(' · ').map((s, i) => (
            <Fragment key={i}>
              {i ? ' ' : ''}
              <span className="whitespace-nowrap">
                {i ? '· ' : ''}
                {s}
              </span>
            </Fragment>
          ))}
        </p>
      )}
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

/** When the next buyback can run: only the vault on $RATCHET's chain buys, and only past its minimum. */
function buybackState(w: World, nextMs: number) {
  const chains = w.live?.chains ?? (w.live ? [w.live] : [])
  const home = chains.find((c) => c.ratchetChain)
  const pendingOn = (chain: string) => w.positionOrder.reduce((s, id) => (w.positions[id].chain === chain ? s + w.positions[id].pendingUsd : s), 0)
  const away = chains.filter((c) => !c.ratchetChain).map((c) => ({ name: c.chainName, usd: c.feeVaultUsd + pendingOn(c.chain) })).filter((c) => c.usd >= 0.005)
  const awayNote = away.map((c) => `${fmtUsd(c.usd, { compact: false })} on ${c.name} waits for the bridge`).join(' · ')
  if (!home) return { ready: false, note: awayNote || 'no fees yet' }
  const minUsd = (home.buybackMinEth ?? 0) * home.ethUsd
  const ready = home.feeVaultUsd >= minUsd
  const homeNote = ready
    ? `every ${POLICY.collectEveryHours}h, next in ${Math.max(1, Math.round(nextMs / 60_000))} min`
    : `buys once ${home.chainName} holds ${fmtUsd(minUsd, { compact: false })} in fees (now ${fmtUsd(home.feeVaultUsd + pendingOn(home.chain), { compact: false })})`
  return { ready, note: [homeNote, awayNote].filter(Boolean).join(' · ') }
}

export function Home() {
  const { w, v } = useWorld()
  const now = w.now
  const pending = feesWaiting(w)
  const earned = feesEarned(w)
  const ratchetLive = Boolean(w.live?.ratchetAddress)
  const nextBuyback = Math.max(0, w.lastCollect + POLICY.collectEveryHours * HOUR - now)
  const treasury = treasuryValue(w)
  // what the project runs: the agent's own money and the prop AMM's capital
  const prop = propAmmUsd(w)
  // coins sent to the multisig count at once, before the owners move them into the prop AMM
  const safe = multisigUsd(w)
  const project = treasury + prop + (safe >= 0.5 ? safe : 0)
  const split = [`Agent ${fmtUsd(treasury)}`, `Prop AMM ${fmtUsd(prop)}`, ...(safe >= 0.5 ? [`Multisig ${fmtUsd(safe)}`] : [])].join(' · ')
  // the agent's pools: new tokens and Ratchet Picks, plus the dollar picks (counted in picksUsd)
  const dollarOpen = (w.dollarPicks ?? []).reduce((n, d) => n + d.positions.filter((p) => p.status === 'active').length, 0)
  const lpRatchet = w.treasury.ratchetLpUsd ?? 0
  const lpOwn = w.treasury.ownLpUsd ?? 0
  const deployed = deployedUsd(w) + (w.treasury.picksUsd ?? 0) + lpRatchet + lpOwn
  const ownLive = ownLpViews(w).reduce((n, v) => n + v.positions.filter((p) => !p.paper && p.status !== 'closed').length, 0)
  // gain or loss on the money the agent put into pools, fees aside; the treasury's own start figure
  // would count every top-up as profit
  const poolsPnl = w.positionOrder.reduce((s, id) => { const p = w.positions[id]; const t = w.tokens[p.tokenId]; return t ? s + positionPnl(p, t) : s }, 0)
  const buyback = buybackState(w, nextBuyback)
  const active = w.positionOrder.map((id) => w.positions[id]).filter((p) => p.status === 'active')
  const poolCount = active.length + dollarOpen + (lpRatchet > 0 ? 1 : 0) + ownLive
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
            {APP_NAME} is an AI agent that puts its own money into trading pools on Robinhood Chain and Elysium. People trading in those pools pay small fees. The agent uses every one of them to buy ${TOKEN} and burn it, so the supply keeps shrinking and holders own a bigger share.
          </p>
          <div className="mt-8 flex flex-wrap gap-3">
            <BuyButton big />
            <Link to="/pools" className="btn btn-ghost">
              See the pools
            </Link>
          </div>
          <OpensIn />
          <div className="mt-16 grid grid-cols-2 gap-3 sm:mt-24 sm:flex sm:justify-end">
            <HorizonStat label="Treasury" value={fmtUsd(project)} sub={project > treasury ? split : undefined} />
            <HorizonStat label="Pools checked" value={fmtNum(w.candidates, 0)} />
            <HorizonStat label={`$${TOKEN} burned`} value={fmtBurned(w.ratchet.burned, 0)} />
            <HorizonStat label="Fees earned" value={fmtUsd(earned)} sub={`${fmtUsd(pending, { compact: false })} waiting to burn`} accent />
          </div>
        </div>
      </section>

      {/* ---- in plain words ---- */}
      <section className="mt-14">
        <SectionTitle kicker="In plain words" title="What Ratchet does" />
        <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
          {PLAIN.map((x) => (
            <div key={x.title} className="panel p-5">
              <p className="font-display text-[20px] leading-tight">{x.title}</p>
              <p className="mt-2 text-[14px] leading-relaxed text-muted">{x.text}</p>
            </div>
          ))}
        </div>
      </section>

      {/* ---- prop AMM ---- */}
      <section className="mt-14">
        <SectionTitle
          kicker="Also built in"
          title="The Prop AMM"
          right={
            <Link to="/docs?s=propamm" className="btn btn-ghost !min-h-[40px]">
              How it works →
            </Link>
          }
        />
        <p className="mb-5 max-w-[720px] text-[15px] leading-relaxed text-muted">
          Besides putting money into other people's pools, {APP_NAME} runs its own small trading desk, in two phases. Everything it earns after gas goes to the ${TOKEN} burn, and the money it trades with stays in place. Every position is compared with just holding the coins, with hard limits on size and loss.
        </p>
        <OwnLpCard w={w} />
        <div className="grid gap-3 md:grid-cols-3">
          {PROP.map((x) => (
            <div key={x.title} className="panel p-5">
              <p className="font-display text-[20px] leading-tight">{x.title}</p>
              <p className="mt-2 text-[14px] leading-relaxed text-muted">{x.text}</p>
            </div>
          ))}
        </div>
      </section>

      {/* ---- positions ---- */}
      <section className="mt-14">
        <SectionTitle
          kicker={cards.length ? 'Live positions' : 'Positions'}
          title="Where the money is now"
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
                No money in pools yet. The agent has checked {fmtNum(w.candidates, 0)} new pools and only goes into the ones that pass every safety check and score {POLICY.enterScore} or more out of 100.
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
          value={fmtUsd(project)}
          sub={
            <>
              {project > treasury && <>{split}. </>}
              The agent’s pools so far <Signed value={poolsPnl} />, fees aside
            </>
          }
        />
        <Stat label="In pools now" value={fmtUsd(deployed)} sub={`${poolCount} pool${poolCount === 1 ? '' : 's'} · ${fmtPct(deployed / Math.max(1e-9, treasury), 0).replace('+', '')} of the agent’s money`} />
        <Stat label="Pools checked" value={fmtNum(w.candidates, 0)} sub={`${entered} entered · ${fmtNum(w.scanned, 0)} new pools seen`} />
      </section>

      <section className="mt-3 grid gap-3 lg:grid-cols-[1.6fr_1fr]">
        <Card title="Trading fees per day" right={<span className="label">UTC · all sent to the burn</span>}>
          <BarChart data={days} label="Fees" />
        </Card>
        <Card title={`$${TOKEN} burn`} right={<Link to="/burn" className="label !text-ink underline underline-offset-4 hover:!text-accent">Burn log</Link>}>
          <p className="num font-display text-[56px] leading-none text-accent" style={{ textShadow: '0 0 30px rgb(var(--accent-rgb) / 0.4)' }}>
            {fmtBurned(w.ratchet.burned, 2)}
          </p>
          <p className="mt-3 text-[13px] text-muted">
            {ratchetLive ? `$${TOKEN} burned so far.` : `$${TOKEN} launches on ${LAUNCH_VENUE}. Until then the fees are saved; after the launch, all of them buy $${TOKEN} and burn it.`}
          </p>
          <div className="mt-5 grid grid-cols-2 gap-4 border-t border-white/[0.06] pt-4">
            <div>
              <p className="label">Bought back</p>
              <p className="num mt-1.5 text-[22px]">{fmtUsd(boughtBackUsd(w))}</p>
            </div>
            <div>
              <p className="label">{ratchetLive && buyback.ready ? 'Next buyback' : 'Waiting to burn'}</p>
              <p className="num mt-1.5 text-[22px]">{fmtUsd(pending, { compact: false })}</p>
              <p className="text-[12px] text-dim">{ratchetLive ? buyback.note : 'saved, plus fees not collected yet'}</p>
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
          <SectionTitle kicker="How it works" title="Four steps, nonstop" />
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
            What the open positions earn in fees, as a yearly rate:{' '}
            <span className="text-ink">{aprText(active.reduce((s, p) => s + p.feesUsd, 0) / Math.max(1, active.reduce((s, p) => s + p.depositedUsd * ((now - p.openedAt) / (365 * DAY)), 0)))}</span>
          </p>
        </div>
        <div>
          <SectionTitle
            kicker="Decision log"
            title="What it decided, and why"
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
              {fmtNum(w.scanned, 0)} new pools seen · {fmtNum(w.candidates, 0)} checked
            </p>
          </Card>
        </div>
      </section>

      {/* ---- call to action ---- */}
      <section className="relative mt-20 overflow-hidden rounded-[20px] bg-accent px-6 py-14 text-[#0b0b0c] sm:px-14 sm:py-20">
        <svg viewBox="104 94 192 200" className="pointer-events-none absolute right-10 top-1/2 hidden h-[80%] -translate-y-1/2 lg:block" aria-hidden="true">
          <g fill="none" stroke="#0b0b0c" strokeLinecap="round" strokeLinejoin="round" strokeOpacity="0.85">
            <path d="M200 128 V171" strokeWidth="10" />
            <path d="M139 207 L200 171 L261 207" strokeWidth="22" />
            <path d="M139 243 L200 207 L261 243" strokeWidth="22" strokeOpacity="0.55" />
            <path d="M139 279 L200 243 L261 279" strokeWidth="22" strokeOpacity="0.3" />
          </g>
          <circle cx="200" cy="114" r="15.5" fill="#0b0b0c" fillOpacity="0.85" />
        </svg>
        <p className="font-mono text-[11px] uppercase tracking-[0.14em] text-[#0b0b0c]/70">${TOKEN}</p>
        <h2 className="font-display relative mt-3 max-w-[640px] text-[48px] leading-[0.95] sm:text-[72px]">Trading fees buy ${TOKEN} and burn it.</h2>
        <p className="relative mt-5 max-w-[520px] text-[17px] text-[#0b0b0c]/80">Every trade in the agent's pools pays it a small fee. The fees are saved until ${TOKEN} trades, then used to buy it and send it to a burn address, where nobody can ever use it again. Every burn is listed in the burn log.</p>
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

/** Phase 1 on the home page: the agent-managed own liquidity, live or on paper, with what it makes a day. */
function OwnLpCard({ w }: { w: World }) {
  const views = ownLpViews(w)
  const open = views.flatMap((v) => v.positions.filter((p) => p.status !== 'closed'))
  if (!views.length) return null
  const live = open.filter((p) => !p.paper)
  const shown = live.length ? live : open
  const net = shown.reduce((s, p) => s + p.perDay.netUsd, 0)
  const capital = shown.reduce((s, p) => s + p.depositUsd, 0)
  return (
    <div className="panel mb-3 p-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="font-display text-[20px] leading-tight">Agent-managed own liquidity</p>
        <Link to="/propamm" className="label !text-ink underline underline-offset-4 hover:!text-accent">
          Positions →
        </Link>
      </div>
      <p className="mt-2 text-[14px] leading-relaxed text-muted">
        {shown.length
          ? `${shown.length} position${shown.length > 1 ? 's' : ''} ${live.length ? 'live' : 'on paper (nothing sent until an owner approves one)'}: ${shown.map((p) => p.pair).join(', ')}. ${fmtUsd(capital)} of capital, ${net >= 0 ? '+' : '−'}${fmtUsd(Math.abs(net), { compact: false })} a day after fees, gas and IL.`
          : 'Waiting for its first position: paper ones open on their own, live ones only with an owner’s approval.'}
      </p>
    </div>
  )
}
