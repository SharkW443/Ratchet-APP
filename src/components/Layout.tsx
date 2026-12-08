import { NavLink, Link, Outlet, useLocation } from 'react-router-dom'
import { useEffect } from 'react'
import { Flame } from 'lucide-react'
import { APP_NAME, LAUNCH_URL, LAUNCH_VENUE, TOKEN, X_URL } from '../lib/config'
import { CHAINS } from '../lib/chains'
import { fmtUsd } from '../lib/format'
import type { LiveInfo } from '../lib/world'
import { useFeedStatus, useWorld } from '../lib/store'
import { Toaster } from './ui'

const NAV = [
  { to: '/', label: 'Home', end: true },
  { to: '/pools', label: 'Pools' },
  { to: '/agent', label: 'Agent' },
  { to: '/burn', label: 'Burn' },
  { to: '/docs', label: 'Docs' },
]

function TokenButton() {
  const inner = (
    <>
      <Flame size={16} />
      <span>
        ${TOKEN}
        <span className="hidden sm:inline"> on {LAUNCH_VENUE}</span>
      </span>
    </>
  )
  return LAUNCH_URL ? (
    <a href={LAUNCH_URL} target="_blank" rel="noreferrer" className="btn btn-accent !min-h-[40px] !px-4">
      {inner}
    </a>
  ) : (
    <Link to="/burn" className="btn btn-accent !min-h-[40px] !px-4" title={`$${TOKEN} launches on ${LAUNCH_VENUE} soon`}>
      {inner}
    </Link>
  )
}

export function Wordmark({ className = '' }: { className?: string }) {
  return <span className={`font-serif leading-none tracking-[-0.01em] ${className}`}>{APP_NAME}</span>
}

function Nav({ className = '' }: { className?: string }) {
  return (
    <nav className={className} aria-label="Main">
      {NAV.map((n) => (
        <NavLink
          key={n.to}
          to={n.to}
          end={n.end}
          className={({ isActive }) => `inline-flex min-h-[40px] items-center rounded-full px-4 text-[15px] transition-colors ${isActive ? 'bg-card-2 font-semibold text-ink' : 'text-muted hover:text-ink'}`}
        >
          {n.label}
        </NavLink>
      ))}
    </nav>
  )
}

export function Layout() {
  const { pathname } = useLocation()
  useEffect(() => {
    window.scrollTo(0, 0)
  }, [pathname])
  return (
    <div className="flex min-h-screen flex-col">
      <a href="#main" className="sr-only focus:not-sr-only focus:fixed focus:left-4 focus:top-4 focus:z-50 focus:rounded-lg focus:bg-ink focus:px-3 focus:py-2 focus:text-[#111]">
        Skip to content
      </a>
      <StatusBar />
      <header className="mx-auto flex w-full max-w-[1240px] items-center justify-between gap-4 px-4 pb-2 pt-6 sm:px-8 md:pb-6">
        <Link to="/" aria-label={`${APP_NAME} home`}>
          <Wordmark className="text-[40px]" />
        </Link>
        <Nav className="hidden items-center gap-1 md:flex" />
        <TokenButton />
      </header>
      <Nav className="scrollbar-none mx-auto flex w-full max-w-[1240px] gap-1 overflow-x-auto px-3 pb-4 md:hidden" />
      <main id="main" className="mx-auto w-full max-w-[1240px] flex-1 px-4 sm:px-8">
        <Outlet />
      </main>
      <Footer />
      <Toaster />
    </div>
  )
}

/** One line on what the agent is doing with money right now. */
function StatusBar() {
  const status = useFeedStatus()
  const { w } = useWorld()
  const live = w.live
  let text: string
  let tone = 'text-muted'
  if (status === 'offline') {
    text = 'Agent offline: cannot reach the agent server. Figures below are from the last update.'
    tone = 'text-down'
  } else if (!live) text = 'Connecting to the agent…'
  else {
    const chains = live.chains?.length ? live.chains : [live]
    const one = (c: LiveInfo) =>
      c.mode === 'live'
        ? `${c.chainName}: live, real funds, capped at ${fmtUsd(c.caps.totalUsd)} (${fmtUsd(c.caps.positionUsd)} a position)${c.paused ? ', new entries paused' : ''}`
        : `${c.chainName}: paper mode${c.liveBlocked ? ` (live refused: ${c.liveBlocked})` : ''}, every trade simulated on current chain state, no funds move${c.paused ? ', new entries paused' : ''}`
    text = chains.map(one).join(' · ')
    if (chains.some((c) => c.liveBlocked)) tone = 'text-down'
    else if (chains.some((c) => c.mode === 'live')) tone = chains.some((c) => c.paused) ? 'text-accent' : 'text-ink'
  }
  return <div className={`border-b border-line bg-card px-4 py-2 text-center text-[12px] ${tone}`}>{text}</div>
}

function Footer() {
  return (
    <footer className="relative mt-32 overflow-hidden pb-0 pt-10 text-center">
      <p className="label">
        {CHAINS.map((c) => c.name).join(' · ')} ©{new Date().getFullYear()}
      </p>
      <Wordmark className="mt-4 block text-[72px] sm:text-[96px]" />
      <p className="mx-auto mt-4 max-w-[300px] text-[15px] leading-snug text-muted">An AI agent that provides liquidity to new tokens and burns ${TOKEN} with every fee.</p>
      <div className="mt-8 flex flex-col items-center gap-2">
        <a href={X_URL} target="_blank" rel="noreferrer" className="label !text-ink underline underline-offset-4 hover:!text-accent">
          Follow us on X
        </a>
        <Link to="/docs" className="label !text-ink underline underline-offset-4 hover:!text-accent">
          View our docs
        </Link>
      </div>
      <div aria-hidden="true" className="pointer-events-none mt-10 select-none font-serif text-[clamp(120px,30vw,420px)] leading-[0.72] text-card-3">
        {APP_NAME}
      </div>
    </footer>
  )
}
