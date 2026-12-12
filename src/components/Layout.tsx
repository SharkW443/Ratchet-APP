import { ArrowLeftRight, BookOpen, Bot, Compass, Flame, Layers, LayoutGrid, Search, Users } from 'lucide-react'
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent, type Ref } from 'react'
import { Link, NavLink, Outlet, useLocation, useNavigate } from 'react-router-dom'
import { APP_NAME, CONTACTS, LAUNCH_URL, LAUNCH_VENUE, TOKEN, X_URL } from '../lib/config'
import { CHAINS, getChain } from '../lib/chains'
import { fmtUsd } from '../lib/format'
import { activeRatchetLp, type LiveInfo } from '../lib/world'
import { useDataTime, useFeedStatus, useWorld } from '../lib/store'
import { TokenArt } from './TokenArt'
import { WalletButton } from './WalletButton'
import { useOpening } from './Countdown'
import { Toaster } from './ui'

const NAV = [
  { to: '/explore', label: 'Explore', icon: Compass },
  { to: '/indexes', label: 'Indexes', icon: Layers },
  { to: '/pools', label: 'Pools', icon: LayoutGrid },
  { to: '/propamm', label: 'Prop AMM', icon: ArrowLeftRight },
  { to: '/agent', label: 'Agent', icon: Bot },
  { to: '/fleet', label: 'Fleet', icon: Users },
  { to: '/burn', label: `$${TOKEN}`, icon: Flame },
  { to: '/docs', label: 'Docs', icon: BookOpen },
]

/** The mark: three chevrons stepping up, fading as they go down, under a beacon. */
export function Mark({ className = 'h-6 w-6' }: { className?: string }) {
  return (
    <svg viewBox="104 94 192 200" className={className} style={{ filter: 'drop-shadow(0 0 5px rgb(57 255 106 / 0.55))' }} aria-hidden="true">
      <g fill="none" stroke="#39ff6a" strokeLinecap="round" strokeLinejoin="round">
        <path d="M200 128 V171" strokeWidth="10" />
        <path d="M139 207 L200 171 L261 207" strokeWidth="22" />
        <path d="M139 243 L200 207 L261 243" strokeWidth="22" strokeOpacity="0.75" />
        <path d="M139 279 L200 243 L261 279" strokeWidth="22" strokeOpacity="0.5" />
      </g>
      <circle cx="200" cy="114" r="15.5" fill="#39ff6a" />
    </svg>
  )
}

/** The brand name: never machine-translated (Chrome's translation turned it into a common noun). */
export function Wordmark({ className = '' }: { className?: string }) {
  return (
    <span translate="no" className={`notranslate font-slab leading-none text-accent ${className}`}>
      {APP_NAME}
    </span>
  )
}

export function BuyButton({ big = false }: { big?: boolean }) {
  const cls = big ? 'btn btn-accent' : 'btn btn-glow !min-h-[38px] !px-3.5 !text-[12px]'
  return LAUNCH_URL ? (
    <a href={LAUNCH_URL} target="_blank" rel="noreferrer" className={`notranslate ${cls}`} translate="no">
      Buy ${TOKEN} →
    </a>
  ) : (
    <Link to="/burn" className={`notranslate ${cls}`} translate="no" title={`$${TOKEN} launches on ${LAUNCH_VENUE}`}>
      ${TOKEN} on {LAUNCH_VENUE} →
    </Link>
  )
}

/** The main nav. Its labels are product names (Pools, Prop AMM, $RATCHET...): never machine-translated.
 *  hidden: kept in the layout only to be measured (see useHeaderFit), out of reach of keyboards and readers. */
function NavItems({ className = '', ref, hidden = false, icons = true }: { className?: string; ref?: Ref<HTMLElement>; hidden?: boolean; icons?: boolean }) {
  return (
    <nav ref={ref} className={`notranslate ${className}`} translate="no" aria-label="Main" aria-hidden={hidden || undefined} inert={hidden || undefined}>
      {NAV.map((n) => (
        <NavLink
          key={n.to}
          to={n.to}
          className={({ isActive }) => `relative inline-flex h-[40px] shrink-0 items-center gap-2 whitespace-nowrap px-3 font-mono text-[12.5px] uppercase tracking-[0.12em] transition-colors ${isActive ? 'text-ink' : 'text-muted hover:text-ink'}`}
        >
          {({ isActive }) => (
            <>
              {icons && <n.icon size={14} strokeWidth={1.75} className="hidden min-[1500px]:block" />}
              {n.label}
              {isActive && <span className="glow-line absolute inset-x-2 -bottom-[3px] h-[2px]" />}
            </>
          )}
        </NavLink>
      ))}
    </nav>
  )
}

function SearchBox() {
  const nav = useNavigate()
  const [q, setQ] = useState('')
  const submit = (e: FormEvent) => {
    e.preventDefault()
    nav(`/pools${q.trim() ? `?q=${encodeURIComponent(q.trim())}` : ''}`)
  }
  return (
    <form onSubmit={submit} className="relative hidden min-w-0 max-w-[560px] flex-1 min-[1400px]:block" role="search">
      <label className="sr-only" htmlFor="site-search">
        Search pools
      </label>
      <Search size={15} className="pointer-events-none absolute left-3.5 top-1/2 -translate-y-1/2 text-dim" />
      <input
        id="site-search"
        className="h-[38px] w-full min-w-0 rounded-[10px] border border-white/10 bg-white/[0.05] pl-10 pr-3 font-mono text-[12px] uppercase tracking-[0.12em] text-ink outline-none placeholder:text-dim focus:border-accent/60"
        placeholder="Search pools by $ticker…"
        value={q}
        onChange={(e) => setQ(e.target.value)}
      />
    </form>
  )
}

/** Live or paper, in one dot in the header. */
function ModeBadge() {
  const { w } = useWorld()
  const status = useFeedStatus()
  const chains = w.live?.chains?.length ? w.live.chains : w.live ? [w.live] : []
  const live = chains.some((c) => c.mode === 'live')
  const off = status === 'offline'
  const waiting = status === 'reconnecting'
  const text = off ? 'Offline' : waiting ? 'Reconnecting' : !chains.length ? 'Connecting' : live ? 'Live' : 'Paper'
  return (
    <Link to="/agent" translate="no" className="notranslate hidden h-[38px] shrink-0 items-center gap-2 whitespace-nowrap rounded-[10px] border border-white/10 bg-white/[0.04] px-3 font-mono text-[11.5px] uppercase tracking-[0.12em] text-ink lg:inline-flex" title="Agent status">
      <span className="relative flex h-2 w-2">
        {!off && !waiting && <span className={`absolute inline-flex h-full w-full animate-ping rounded-full opacity-60 ${live ? 'bg-up' : 'bg-accent'}`} />}
        <span className={`relative inline-flex h-2 w-2 rounded-full ${off ? 'bg-down' : waiting ? 'bg-accent' : live ? 'bg-up' : 'bg-accent'}`} />
      </span>
      {text}
    </Link>
  )
}

/** Whether the main nav fits on the header's one row between the logo and the controls on the right,
 *  measured on the nav's real width, so a longer label (a forced translation, say) moves the nav to its
 *  own row below instead of running under the controls. search: the search box where there is room, else a button to the pools search. */
function useHeaderFit() {
  const row = useRef<HTMLDivElement>(null)
  const logo = useRef<HTMLAnchorElement>(null)
  const nav = useRef<HTMLElement>(null)
  const ctrl = useRef<HTMLDivElement>(null)
  const [fit, setFit] = useState<{ inline: boolean; search: 'box' | 'icon' | 'none'; icons: boolean }>(() => ({ inline: typeof window === 'undefined' || window.innerWidth >= 1280, search: 'box', icons: false }))
  useLayoutEffect(() => {
    const els = [row.current, logo.current, nav.current, ctrl.current]
    if (els.some((e) => !e)) return
    const [r, l, n, c] = els as HTMLElement[]
    const check = () => {
      const cs = getComputedStyle(r)
      const gap = parseFloat(cs.columnGap) || 0
      const inner = r.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight)
      // the logo (and its margin), the controls, the gaps between them and some air before the controls
      const room = inner - l.offsetWidth - 4 - c.offsetWidth - 3 * gap - 24
      // the nav's width without its icons (drawn from 1500 px, and only where the search box still has room)
      let iconsW = 0
      for (const e of n.querySelectorAll('svg')) iconsW += e.getBoundingClientRect().width ? e.getBoundingClientRect().width + 8 : 0
      const need = n.scrollWidth - iconsW
      const inline = need <= room
      const left = room - need
      const search = !inline || left >= 180 ? 'box' : left >= 40 ? 'icon' : 'none'
      const icons = inline && left - NAV.length * 22 >= 180
      setFit((f) => (f.inline === inline && f.search === search && f.icons === icons ? f : { inline, search, icons }))
    }
    check()
    const ro = new ResizeObserver(check)
    for (const e of els) ro.observe(e!)
    // text swapped in place (a browser's translation) changes the nav's width
    const mo = new MutationObserver(check)
    mo.observe(n, { subtree: true, childList: true, characterData: true })
    return () => {
      ro.disconnect()
      mo.disconnect()
    }
  }, [])
  return { fit, row, logo, nav, ctrl }
}

export function Layout() {
  const { open } = useOpening()
  const { pathname } = useLocation()
  const { fit, row, logo, nav, ctrl } = useHeaderFit()
  useEffect(() => {
    window.scrollTo(0, 0)
  }, [pathname])
  return (
    <div className="flex min-h-screen flex-col pb-[34px]">
      <a href="#main" className="sr-only focus:not-sr-only focus:fixed focus:left-4 focus:top-4 focus:z-50 focus:rounded-lg focus:bg-ink focus:px-3 focus:py-2 focus:text-[#111]">
        Skip to content
      </a>
      <StatusBar />
      <header translate="no" className="notranslate sticky top-0 z-40 border-b border-white/[0.05] bg-black/80 backdrop-blur-md">
        <div ref={row} className="relative mx-auto flex h-[64px] w-full max-w-[1440px] items-center gap-3 px-4 sm:px-6">
          <Link ref={logo} to="/" aria-label={`${APP_NAME} home`} className="mr-1 flex shrink-0 items-center gap-2.5">
            <Mark className="h-7 w-7" />
            <Wordmark className="text-[18px] sm:text-[20px]" />
          </Link>
          {/* On this row while it fits; otherwise only measured here and shown on its own row below.
              overflow-hidden: even mid-resize it is clipped rather than drawn under the controls. */}
          <NavItems
            ref={nav}
            hidden={!fit.inline}
            icons={fit.icons}
            className={fit.inline ? 'flex min-w-0 items-center overflow-hidden' : 'pointer-events-none invisible absolute left-0 top-0 flex max-w-0 items-center overflow-hidden'}
          />
          {/* Takes what is left (the search box, where there is room); the controls never shrink. */}
          <div className="flex min-w-0 flex-1 items-center justify-end overflow-hidden">
            {open && fit.search === 'box' && <SearchBox />}
            {open && fit.search === 'icon' && (
              <Link to="/pools" aria-label="Search pools" title="Search pools" className="hidden h-[38px] w-[38px] shrink-0 place-items-center rounded-[10px] border border-white/10 bg-white/[0.05] text-muted hover:text-ink min-[1400px]:grid">
                <Search size={15} />
              </Link>
            )}
          </div>
          <div ref={ctrl} className="flex shrink-0 items-center gap-2">
            <ModeBadge />
            {open && <WalletButton />}
            <div className="hidden lg:block">
              <BuyButton />
            </div>
          </div>
        </div>
        {!fit.inline && <NavItems className="scrollbar-none mx-auto flex w-full max-w-[1440px] overflow-x-auto px-2 pb-1 sm:px-4" />}
      </header>
      <main id="main" className="mx-auto w-full max-w-[1440px] flex-1 px-4 sm:px-6">
        <Outlet />
      </main>
      <Footer />
      <Ticker />
      <Toaster />
    </div>
  )
}

/** What the agent is doing with money right now, one line per chain. */
function StatusBar() {
  const status = useFeedStatus()
  const dataAt = useDataTime()
  const { w } = useWorld()
  const live = w.live
  const asOf = dataAt ? ` Figures are from ${new Date(dataAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}.` : ''
  let text: string
  let short: string
  let tone = 'text-muted'
  if (status === 'offline') {
    text = `Agent offline: cannot reach the agent server.${asOf}`
    short = 'Agent offline'
    tone = 'text-down'
  } else if (status === 'reconnecting') {
    text = dataAt ? `Reconnecting to the agent server (it restarts on each update).${asOf}` : 'Connecting to the agent…'
    short = 'Reconnecting…'
    tone = 'text-accent'
  } else if (!live) text = short = 'Connecting to the agent…'
  else {
    const chains = live.chains?.length ? live.chains : [live]
    const one = (c: LiveInfo) =>
      c.mode === 'live'
        ? `${c.chainName}: live, real funds, capped at ${fmtUsd(c.caps.totalUsd)} (${fmtUsd(c.caps.positionUsd)} a position)${c.paused ? ', new entries paused' : ''}`
        : `${c.chainName}: paper mode${c.liveBlocked ? ` (live refused: ${c.liveBlocked})` : ''}, trades simulated on current chain state, no funds move${c.paused ? ', new entries paused' : ''}`
    text = chains.map(one).join('  ·  ')
    short = chains.map((c) => `${c.chainName.replace(' Chain', '')}: ${c.mode === 'live' ? 'live funds' : 'paper'}${c.paused ? ', paused' : ''}`).join(' · ')
    if (chains.some((c) => c.liveBlocked)) tone = 'text-down'
    else if (chains.some((c) => c.mode === 'live')) tone = chains.some((c) => c.paused) ? 'text-accent' : 'text-ink/80'
  }
  return (
    <div className={`border-b border-white/[0.05] bg-[#060607] px-4 py-1.5 text-center font-mono text-[10.5px] uppercase tracking-[0.1em] ${tone}`}>
      <span className="hidden sm:inline">{text}</span>
      <Link to="/agent" className="sm:hidden">
        {short}
      </Link>
    </div>
  )
}

/** Running strip along the bottom: the newest pools the agent has looked at, after the treasury's own
 *  market making in $RATCHET's pool while it is open. */
function Ticker() {
  const { w, v } = useWorld()
  const items = useMemo(() => {
    const ids = [...w.tokenOrder].reverse().slice(0, 24)
    return ids.map((id) => w.tokens[id]).filter(Boolean)
  }, [w, v])
  const rlp = activeRatchetLp(w)
  if (!items.length && !rlp) return null
  const row = (dup: boolean) => [
    ...(rlp
      ? [
          <Link key={`${dup ? 'b' : 'a'}ratchet`} to="/pool/ratchet" className="flex shrink-0 items-center gap-2 px-5 font-mono text-[11px] uppercase tracking-[0.08em] text-muted hover:text-ink" tabIndex={dup ? -1 : 0}>
            <TokenArt seed={7} ticker={TOKEN} className="h-4 w-4 rounded-full" />
            <span translate="no" className="notranslate text-accent">{TOKEN}</span>
            <span>market making</span>
            <span>{fmtUsd(rlp.worthUsd - (rlp.owedUsd ?? 0))}</span>
            <span className={rlp.inRange || rlp.awaySince == null ? 'text-up' : 'text-[#f5b942]'}>{rlp.inRange ? 'In range' : rlp.awaySince == null ? 'Beside the price' : 'Re-centring'}</span>
            <span className="h-1.5 w-1.5 rounded-full" style={{ background: getChain('robinhood').color }} />
          </Link>,
        ]
      : []),
    ...items.map((t, k) => (
      <Link key={`${dup ? 'b' : 'a'}${t.id}`} to={t.positionId ? `/pool/${t.positionId}` : '/agent#log'} className="flex shrink-0 items-center gap-2 px-5 font-mono text-[11px] uppercase tracking-[0.08em] text-muted hover:text-ink" tabIndex={dup ? -1 : 0}>
        <span className="text-dim">{k + 1}</span>
        <TokenArt seed={t.artSeed} ticker={t.symbol} className="h-4 w-4 rounded-full" />
        <span translate="no" className="notranslate text-ink">{t.symbol.slice(0, 12)}</span>
        {t.signals.liquidityUsd >= 1 && <span>LIQ {fmtUsd(t.signals.liquidityUsd)}</span>}
        {t.signals.volume24h >= 1 && <span>VOL {fmtUsd(t.signals.volume24h)}</span>}
        <span className={t.verdict === 'entered' ? 'text-up' : t.rugged ? 'text-down' : 'text-dim'}>{t.verdict === 'entered' ? 'In' : t.rugged ? 'Rug' : 'Passed'}</span>
        <span className="h-1.5 w-1.5 rounded-full" style={{ background: getChain(t.chain).color }} />
      </Link>
    )),
  ]
  return (
    <div className="fixed inset-x-0 bottom-0 z-30 h-[34px] overflow-hidden border-t border-white/[0.06] bg-black/90 backdrop-blur" aria-label="Pools the agent looked at most recently">
      <div className="marquee flex h-full w-max items-center">
        {row(false)}
        <span aria-hidden="true" className="flex">
          {row(true)}
        </span>
      </div>
    </div>
  )
}

function Footer() {
  const cols: { title: string; links: { label: string; to?: string; href?: string }[] }[] = [
    { title: 'Ratchet', links: [{ label: 'Home', to: '/' }, { label: 'Explore pools', to: '/explore' }, { label: 'Ratchet Picks', to: '/explore' }, { label: 'Indexes', to: '/indexes' }, { label: 'Agent positions', to: '/pools' }, { label: 'Agent', to: '/agent' }, { label: 'Agent fleet', to: '/fleet' }, { label: 'Decision log', to: '/agent#log' }] },
    { title: `$${TOKEN}`, links: [{ label: LAUNCH_URL ? `Buy $${TOKEN}` : `Launch on ${LAUNCH_VENUE}`, ...(LAUNCH_URL ? { href: LAUNCH_URL } : { to: '/burn' }) }, { label: 'Burn log', to: '/burn' }] },
    { title: 'Learn', links: [{ label: 'How it works', to: '/docs' }, { label: 'Ask the agent', to: '/agent' }] },
    { title: 'Networks', links: CHAINS.map((c) => ({ label: c.name, href: c.explorer })) },
    { title: 'Contact', links: CONTACTS.map((c) => ({ label: c.email, href: `mailto:${c.email}` })) },
  ]
  return (
    <footer className="mx-auto mt-28 w-full max-w-[1440px] px-4 pb-10 sm:px-6">
      <div className="grid gap-10 border-t border-white/[0.06] pt-12 sm:grid-cols-2 md:grid-cols-[1.4fr_repeat(5,1fr)]">
        <div>
          <div className="flex items-center gap-2.5">
            <Mark className="h-8 w-8" />
            <Wordmark className="text-[28px]" />
          </div>
          <p className="mt-4 max-w-[300px] text-[15px] leading-snug text-muted">Agentic Market-Making at its finest. An AI agent earns trading fees on Robinhood Chain and Elysium and uses them to buy and burn ${TOKEN}.</p>
          <div className="mt-6 flex gap-5 text-[15px]">
            {X_URL && (
              <a href={X_URL} target="_blank" rel="noreferrer" className="text-muted hover:text-ink">
                X
              </a>
            )}
            <Link to="/docs" className="text-muted hover:text-ink">
              Docs
            </Link>
          </div>
        </div>
        {cols.map((c) => (
          <div key={c.title}>
            <p className="label">{c.title}</p>
            <ul className="mt-4 space-y-3 text-[15px]">
              {c.links.map((l) =>
                l.href ? (
                  <li key={l.label}>
                    <a href={l.href} {...(l.href.startsWith('mailto:') ? {} : { target: '_blank', rel: 'noreferrer' })} className="break-all text-ink/80 hover:text-ink">
                      {l.label}
                    </a>
                  </li>
                ) : (
                  <li key={l.label}>
                    <Link to={l.to!} className="text-ink/80 hover:text-ink">
                      {l.label}
                    </Link>
                  </li>
                ),
              )}
            </ul>
          </div>
        ))}
      </div>
      <p className="label mt-12 !text-dim">
        © {new Date().getFullYear()} {APP_NAME} · Not financial advice
      </p>
    </footer>
  )
}
