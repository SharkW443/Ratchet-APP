import { NavLink, Link, Outlet, useLocation } from 'react-router-dom'
import { useEffect } from 'react'
import { APP_NAME, CHAIN_NAME, DEMO_MODE, TWITTER_URL } from '../lib/config'
import { WalletButton } from './Wallet'
import { Toaster } from './ui'

const NAV = [
  { to: '/', label: 'Home', end: true },
  { to: '/build', label: 'Create' },
  { to: '/leaderboard', label: 'Leaderboard' },
  { to: '/docs', label: 'Docs' },
]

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
      {DEMO_MODE && (
        <div className="border-b border-line bg-card px-4 py-2 text-center text-[12px] text-muted">
          Demo market on {CHAIN_NAME}: prices, trades and wallets are simulated in your browser. Nothing here moves real funds.
        </div>
      )}
      <header className="mx-auto flex w-full max-w-[1240px] items-center justify-between gap-4 px-4 pb-2 pt-6 sm:px-8 md:pb-6">
        <Link to="/" aria-label={`${APP_NAME} home`}>
          <Wordmark className="text-[40px]" />
        </Link>
        <Nav className="hidden items-center gap-1 md:flex" />
        <WalletButton />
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

function Footer() {
  return (
    <footer className="relative mt-32 overflow-hidden pb-0 pt-10 text-center">
      <p className="label">
        {CHAIN_NAME} ©{new Date().getFullYear()}
      </p>
      <Wordmark className="mt-4 block text-[72px] sm:text-[96px]" />
      <p className="mx-auto mt-4 max-w-[220px] text-[15px] leading-snug text-muted">Create, trade and earn tokenized indexes.</p>
      <div className="mt-8 flex flex-col items-center gap-2">
        <a href={TWITTER_URL} target="_blank" rel="noreferrer" className="label !text-ink underline underline-offset-4 hover:!text-accent">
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
