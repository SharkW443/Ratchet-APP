import { Fragment, useMemo } from 'react'
import { Link } from 'react-router-dom'
import { Floor } from '../components/Floor'
import { BarChart, Card, FeedItem, Signed, Stat, aprText } from '../components/kit'
import { BuyButton } from '../components/Layout'
import { DollarPickCard, OwnLpCard as OwnLpPositionCard } from '../components/OtherPositions'
import { PoolCard } from '../components/PoolCard'
import { RatchetLpCard } from '../components/RatchetLpCard'
import { APP_NAME, CONTACTS, LAUNCH_VENUE, TOKEN } from '../lib/config'
import { fmtBurned, fmtNum, fmtPct, fmtUsd, timeAgo } from '../lib/format'
import { POLICY } from '../lib/policy'
import { useWorld } from '../lib/store'
import { OpensIn } from '../components/Countdown'
import { yearlyFeeRate } from '../lib/figures'
import { boughtBackUsd, burnedBy, dailyFees, DAY, deployedUsd, dollarPickRows, feesEarned, feesSince, HOUR, HISTORY_DAYS, multisigUsd, ownLpLiveRows, ownLpViews, poolsPnl as poolsPnlOf, propAmmUsd, ratchetLpView, totalFees, treasuryValue, waitingToBurn, type Position, type World } from '../lib/world'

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
  { title: 'The prop AMM hook, next', text: 'Phase 2. A Uniswap v4 hook for ETH and dollars where the agent is the only buyer and seller, quoting from the live price on Binance. It is deployed and owned by a 2-of-3 multisig, ready to quote again when routers can send it flow.' },
  { title: 'It fixes prices that drift', text: 'On Elysium, big swaps sometimes leave the public HYPE and dollar pool priced wrong for a few seconds. The agent trades it back to the right price and keeps the difference, only when that difference is bigger than the pool fee and the network cost.' },
]

/** Fees by strategy, open and closed positions alike: the agent's own, the treasury's market making in
 *  $RATCHET's pool and the dollar picks. A group with nothing opened yet is left out, except the agent's. */
function strategyMix(w: World) {
  const groups: { key: string; label: string; note: string; match: (p: Position) => boolean }[] = [
    { key: 'join', label: 'Existing pools', note: 'Money added to a pool that already trades', match: (p) => p.strategy === 'range' && p.kind === 'join' },
    { key: 'upOnly', label: 'New launches', note: 'Buys some of a new token and sells it bit by bit as the price rises', match: (p) => p.strategy === 'upOnly' },
  ]
  const all = w.positionOrder.map((id) => w.positions[id])
  const rows = groups.map((g) => {
    const list = all.filter(g.match)
    return { key: g.key, label: g.label, note: g.note, count: list.length, active: list.filter((p) => p.status === 'active').length, fees: list.reduce((s, p) => s + p.feesUsd, 0) }
  })
  // the books' own counts and fees cover every position, not just the rows the server sends
  const rlp = ratchetLpView(w)
  if (rlp?.position) {
    rows.push({ key: 'ratchet', label: `$${TOKEN} market making`, note: `Both sides of $${TOKEN}’s own pool; its $${TOKEN} fees burn at once`, count: rlp.book?.opened ?? 1, active: rlp.book?.active ?? (rlp.position.status === 'active' ? 1 : 0), fees: rlp.feesUsd ?? rlp.position.feesUsd })
  }
  const books = w.dollarPicks ?? []
  const picks = dollarPickRows(w)
  if (picks.length) {
    rows.push({
      key: 'dollar', label: 'Dollar picks', note: 'Treasury dollars in Ratchet Picks paired with a stablecoin',
      count: books.reduce((n, d) => n + (d.book?.opened ?? d.positions.length), 0),
      active: picks.filter((p) => p.status === 'active').length,
      fees: books.reduce((s, d) => s + d.feesUsd, 0),
    })
  }
  const own = ownLpLiveRows(w)
  if (own.length) {
    rows.push({
      key: 'own', label: 'Own liquidity', note: 'The treasury’s own ranges in plain Uniswap pools, approved by an owner',
      count: own.length, active: own.filter((p) => p.status !== 'closed').length, fees: own.reduce((s, p) => s + p.feesUsd, 0),
    })
  }
  const fees = rows.reduce((s, g) => s + g.fees, 0) || 1
  return rows.map((g) => ({ ...g, share: g.fees / fees }))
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
  const wait = waitingToBurn(w).byChain
  const pendingOn = (chain: string) => wait.find((c) => c.chain === chain)?.usd ?? 0
  const auto = burnAllRule(w)
  const money = (x: number) => fmtUsd(x, { compact: false })
  // Each chain away from $RATCHET's, by where its part is: already on its way across the bridge, given
  // back by the bridge (waiting for an owner), or still on that chain. The rest only crosses inside an
  // automatic burn, which needs the total of every chain over its threshold, and only once that
  // chain's vault reaches the bridge minimum.
  const awayNote = chains
    .filter((c) => !c.ratchetChain)
    .flatMap((c) => {
      const usd = pendingOn(c.chain)
      const transit = Math.max(0, Number(c.toBurn?.bridgingUsd) || 0)
      const refund = Math.max(0, Number(c.toBurn?.refundUsd) || 0)
      const rest = Math.max(0, usd - transit - refund)
      const out: string[] = []
      if (transit >= 0.005) out.push(`${money(transit)} on its way from ${c.chainName} across the bridge`)
      if (refund >= 0.005) out.push(`${money(refund)} the bridge gave back on ${c.chainName}, waiting for an owner`)
      if (rest >= 0.005) out.push(`${money(rest)} on ${c.chainName} ${auto.thresholdUsd > 0 && auto.bridgeMinUsd > 0 ? `crosses the bridge at the next automatic burn (from ${money(auto.bridgeMinUsd)})` : 'waits for the bridge'}`)
      return out
    })
    .join(' · ')
  if (!home) return { ready: false, note: awayNote || 'no fees yet' }
  const minUsd = (home.buybackMinEth ?? 0) * home.ethUsd
  const ready = home.feeVaultUsd >= minUsd
  // the market making's $RATCHET fees burn straight at the collect: they never reach the buyback vault
  const rlp = ratchetLpView(w)
  const direct = rlp?.chain === home.chain && rlp.position?.status === 'active' ? Math.max(0, rlp.position.owedRatchetUsd ?? 0) : 0
  const toward = Math.max(0, pendingOn(home.chain) - direct)
  const homeNote = ready
    ? `every ${POLICY.collectEveryHours}h, next in ${Math.max(1, Math.round(nextMs / 60_000))} min`
    : `buys once ${home.chainName} holds ${fmtUsd(minUsd, { compact: false })} in fees (${home.feeVaultUsd >= 0.005 ? `${fmtUsd(home.feeVaultUsd, { compact: false })} set aside` : 'none set aside yet'}, ${fmtUsd(toward, { compact: false })} on its way in all${direct >= 0.005 ? `; another ${fmtUsd(direct, { compact: false })} of $${TOKEN} fees burns directly` : ''})`
  const autoNote = auto.thresholdUsd > 0 ? `all of it burns by itself once it passes ${fmtUsd(auto.thresholdUsd, { compact: false })}` : ''
  return { ready, note: [homeNote, awayNote, autoNote].filter(Boolean).join(' · ') }
}

/** The automatic burn-all's rule as the server reports it: the total that starts one (0: off) and the
 *  vault Elysium bridges at. A server older than it reports none. */
function burnAllRule(w: World) {
  const chains = w.live?.chains ?? (w.live ? [w.live] : [])
  const home = chains.find((c) => c.ratchetChain)
  const away = chains.find((c) => !c.ratchetChain)
  const thresholdUsd = Number(w.live?.burnAll?.thresholdUsd ?? home?.burnAll?.thresholdUsd ?? 0) || 0
  const bridgeOn = Boolean(away?.burnAll?.autoBridge) && !away?.burnAll?.bridgeOff
  return { thresholdUsd: home?.burnAll?.off ? 0 : thresholdUsd, bridgeMinUsd: bridgeOn ? Number(away?.burnAll?.bridgeMinUsd) || 0 : 0 }
}

export function Home() {
  const { w, v } = useWorld()
  const now = w.now
  // the fee vault, fees still in the ranges, fee tokens not sold, and every book's fees not yet set aside:
  // the same figure as the burn page and the chat
  const pending = waitingToBurn(w).totalUsd
  const rule = burnAllRule(w)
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
  const picksOpen = dollarPickRows(w).filter((p) => p.status === 'active')
  const dollarOpen = picksOpen.length
  const rlp = ratchetLpView(w)
  const rlpOpen = rlp?.position?.status === 'active' ? rlp : null
  const lpRatchet = w.treasury.ratchetLpUsd ?? 0
  const lpOwn = w.treasury.ownLpUsd ?? 0
  const deployed = deployedUsd(w) + (w.treasury.picksUsd ?? 0) + lpRatchet + lpOwn
  const ownLive = ownLpViews(w).reduce((n, v) => n + v.positions.filter((p) => !p.paper && p.status !== 'closed').length, 0)
  // gain or loss on the money put into pools (the agent's, the market making, the dollar picks, open
  // and closed), fees aside; the treasury's own start figure would count every top-up as profit
  const poolsPnl = poolsPnlOf(w)
  const buyback = buybackState(w, nextBuyback)
  const active = w.positionOrder.map((id) => w.positions[id]).filter((p) => p.status === 'active')
  const poolCount = active.length + dollarOpen + (rlpOpen ? 1 : 0) + ownLive
  const fees24 = feesSince(w, now - DAY)
  const feesAll = totalFees(w)
  const days = useMemo(() => dailyFees(w, HISTORY_DAYS).map((d) => ({ t: d.t, v: d.usd })), [w, v])
  const mix = useMemo(() => strategyMix(w), [w, v])
  // the market making and the dollar picks first while they are open, then the agent's best earners
  const ownOpen = ownLpLiveRows(w).filter((p) => p.status !== 'closed')
  const others = (rlpOpen ? 1 : 0) + picksOpen.length + ownOpen.length
  const cards = [...active].sort((a, b) => b.feesUsd - a.feesUsd).slice(0, Math.max(0, 6 - others))
  const recent = cards.length || others ? cards : w.positionOrder.map((id) => w.positions[id]).slice(-3).reverse()
  // the $RATCHET at the burn address: from fees (buybacks and fees burned as they came) or sent by others
  const by = burnedBy(w)
  const fromFees = by.buybacks + by.fees
  const burnSub = w.ratchet.burned > 0 && by.others >= 1 ? `${fmtNum(fromFees, 1)} from fees · ${fmtNum(by.others, 2)} sent by others` : undefined
  // the open positions' fees over the dollar-years they have been open
  const openRate = yearlyFeeRate(
    [
      ...active.map((p) => ({ feesUsd: p.feesUsd, depositUsd: p.depositedUsd, openedAt: p.openedAt })),
      ...(rlpOpen?.position ? [{ feesUsd: rlpOpen.position.feesUsd, depositUsd: rlpOpen.position.depositUsd, openedAt: rlpOpen.position.openedAt }] : []),
      ...picksOpen.map((p) => ({ feesUsd: p.feesUsd, depositUsd: p.depositUsd, openedAt: p.openedAt })),
    ],
    now,
  )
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
            <HorizonStat label={`$${TOKEN} burned`} value={fmtBurned(w.ratchet.burned, 0)} sub={burnSub} />
            <HorizonStat label="Fees earned" value={fmtUsd(earned)} sub={`${fmtUsd(pending, { compact: false })} waiting to burn${rule.thresholdUsd > 0 ? ` · burns by itself past ${fmtUsd(rule.thresholdUsd, { compact: false })}` : ''}`} accent />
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
        <p className="mt-4 text-[14px] leading-relaxed text-muted">
          Next on the roadmap: Solana, with paper agents on Meteora pools first.{' '}
          <Link to="/docs?s=roadmap" className="text-ink underline underline-offset-4">
            Roadmap →
          </Link>
        </p>
      </section>

      {/* ---- positions ---- */}
      <section className="mt-14">
        <SectionTitle
          kicker={cards.length || others ? 'Live positions' : 'Positions'}
          title="Where the money is now"
          right={
            <Link to="/pools" className="btn btn-ghost !min-h-[40px]">
              All pools →
            </Link>
          }
        />
        {recent.length || others ? (
          <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
            {rlpOpen && <RatchetLpCard view={rlpOpen} now={now} />}
            {picksOpen.map((p) => (
              <DollarPickCard key={`${p.chain}-${p.id}`} p={p} now={now} />
            ))}
            {ownOpen.map((p) => (
              <OwnLpPositionCard key={`own-${p.chain}-${p.id}`} p={p} now={now} />
            ))}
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
            {ratchetLive
              ? by.others >= 1
                ? `$${TOKEN} burned so far: ${Math.round(fromFees).toLocaleString('en-US')} from fees (bought back, or burned as they came), and ${Math.round(by.others).toLocaleString('en-US')} sent to the burn address directly by other wallets.`
                : `$${TOKEN} burned so far.`
              : `$${TOKEN} launches on ${LAUNCH_VENUE}. Until then the fees are saved; after the launch, all of them buy $${TOKEN} and burn it.`}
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
            <span className="text-ink">{aprText(openRate)}</span>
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
  // Simulated positions: no dollar figures as if they were money, and no daily net before a full day of data.
  const hours = Math.min(...shown.map((p) => (w.now - p.openedAt) / HOUR))
  const simulated = `Simulated — no funds: ${shown.length} position${shown.length > 1 ? 's' : ''} (${shown.map((p) => p.pair).join(', ')}) run on the pools' real prices with nothing deposited; live ones open only with an owner’s approval. ${hours >= 24 ? `Simulated net: ${net >= 0 ? '+' : '−'}${fmtUsd(Math.abs(net), { compact: false })} a day after fees, gas and IL.` : `Collecting data (${Math.max(0, Math.floor(hours))}h of 24h).`}`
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
          ? live.length
            ? `${shown.length} position${shown.length > 1 ? 's' : ''} live: ${shown.map((p) => p.pair).join(', ')}. ${fmtUsd(capital)} of capital, ${net >= 0 ? '+' : '−'}${fmtUsd(Math.abs(net), { compact: false })} a day after fees, gas and IL.`
            : simulated
          : 'Waiting for its first position: simulated ones open on their own, live ones only with an owner’s approval.'}
      </p>
    </div>
  )
}
