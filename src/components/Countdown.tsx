import { useEffect, useState } from 'react'
import { Link, Outlet } from 'react-router-dom'
import { APP_NAME, OPENS_AT, TOKEN } from '../lib/config'
import { Floor } from './Floor'
import { API } from '../lib/api'

// Before OPENS_AT the home page and the docs are open to everyone; the app's own pages
// (Explore, Indexes, Pools, Agent, Fleet, Burn, Prop AMM) and the wallet show a countdown instead,
// or "coming soon" while no opening date is set.

const PREVIEW_KEY = 'ratchet:preview'

/** The team can use the app before it opens: any link with "preview" in it unlocks this browser. */
function previewing() {
  try {
    if (/[?&#]preview\b/.test(window.location.href)) localStorage.setItem(PREVIEW_KEY, '1')
    return localStorage.getItem(PREVIEW_KEY) === '1'
  } catch {
    return false
  }
}

/** How far the visitor's clock is off from the server's, so the app opens at the same moment for everyone. */
let offset = 0
let offsetAsked = false
function askOffset(done: () => void) {
  if (offsetAsked) return
  offsetAsked = true
  const sent = Date.now()
  fetch(`${API}/api/health`, { cache: 'no-store' })
    .then((r) => {
      const server = Date.parse(r.headers.get('date') ?? '')
      if (Number.isFinite(server)) offset = server - (sent + Date.now()) / 2
      done()
    })
    .catch(() => undefined)
}

const preview = previewing()

/** Whether the app is open, and the milliseconds left until it is. Ticks only while it is closed. */
export function useOpening() {
  const [now, setNow] = useState(() => Date.now())
  const left = OPENS_AT === null ? Infinity : OPENS_AT - (now + offset)
  const open = preview || left <= 0
  useEffect(() => {
    if (open || OPENS_AT === null) return
    askOffset(() => setNow(Date.now()))
    const t = setInterval(() => setNow(Date.now()), 250)
    return () => clearInterval(t)
  }, [open])
  return { open, left }
}

const pad = (n: number) => String(n).padStart(2, '0')
const openingTime = () => new Date(OPENS_AT ?? 0).toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit', timeZoneName: 'short' })

function parts(left: number): [string, string][] {
  const s = Math.max(0, Math.ceil(left / 1000))
  return [
    [pad(Math.floor(s / 3600)), 'Hours'],
    [pad(Math.floor((s % 3600) / 60)), 'Minutes'],
    [pad(s % 60), 'Seconds'],
  ]
}

const label = (p: [string, string][]) => `Opens in ${p.map(([v, l]) => `${v} ${l.toLowerCase()}`).join(' ')}`

/** Route wrapper for the app's pages: the page once the app is open, the countdown until then. */
export function AppGate() {
  const { open, left } = useOpening()
  if (open) return <Outlet />
  if (OPENS_AT === null) return <ComingSoon />
  const p = parts(left)
  return (
    <section className="relative -mx-4 overflow-hidden sm:-mx-6">
      <Floor horizon={0.78} className="opacity-90" />
      <div className="relative mx-auto flex min-h-[70vh] max-w-[1440px] flex-col justify-center px-4 pb-24 pt-14 sm:px-10">
        <p className="label">
          {APP_NAME} / <span className="text-accent">Opening</span>
        </p>
        <h1 className="font-display mt-5 max-w-[900px] text-[44px] leading-[0.95] sm:text-[72px]">The app opens soon.</h1>
        <p className="mt-5 max-w-[620px] text-[16px] leading-relaxed text-muted">
          Explore, the index launchpad, the pools and the agent's chat open with the app. Until then, read how {APP_NAME} works.
        </p>
        <div className="mt-10 flex gap-3 sm:gap-5" role="timer" aria-live="off" aria-label={label(p)}>
          {p.map(([v, l]) => (
            <div key={l} className="panel min-w-[92px] px-4 py-4 text-center sm:min-w-[132px] sm:px-6 sm:py-5">
              <p className="num font-display text-[44px] leading-none text-accent sm:text-[72px]">{v}</p>
              <p className="label mt-3">{l}</p>
            </div>
          ))}
        </div>
        <p className="mt-6 font-mono text-[12px] uppercase tracking-[0.14em] text-muted">The app opens {openingTime()}</p>
        <div className="mt-8 flex flex-wrap gap-3">
          <Link to="/docs" className="btn btn-accent">
            How it works
          </Link>
          <Link to="/" className="btn btn-ghost">
            Home
          </Link>
        </div>
      </div>
    </section>
  )
}

/** The app's pages while no opening date is set: they open with the $RATCHET launch. */
function ComingSoon() {
  return (
    <section className="relative -mx-4 overflow-hidden sm:-mx-6">
      <Floor horizon={0.78} className="opacity-90" />
      <div className="relative mx-auto flex min-h-[70vh] max-w-[1440px] flex-col justify-center px-4 pb-24 pt-14 sm:px-10">
        <p className="label">
          {APP_NAME} / <span className="text-accent">Coming soon</span>
        </p>
        <h1 className="font-display mt-5 max-w-[900px] text-[44px] leading-[0.95] sm:text-[72px]">The app is coming soon.</h1>
        <p className="mt-5 max-w-[620px] text-[16px] leading-relaxed text-muted">
          It opens when ${TOKEN} launches. Then you can see where the agent's money is, follow every decision it makes, browse the pools it rates and ask it questions. Until then, read how {APP_NAME} works.
        </p>
        <div className="mt-8 flex flex-wrap gap-3">
          <Link to="/docs" className="btn btn-accent">
            How it works
          </Link>
          <Link to="/" className="btn btn-ghost">
            Home
          </Link>
        </div>
      </div>
    </section>
  )
}

/** A one-line countdown for the home page ("coming soon" with no date); nothing once the app is open. */
export function OpensIn() {
  const { open, left } = useOpening()
  if (open) return null
  if (OPENS_AT === null)
    return (
      <p className="mt-8 inline-flex items-center gap-3 rounded-full border border-accent/40 bg-black/60 px-4 py-2 font-mono text-[12.5px] uppercase tracking-[0.14em] text-muted">
        <span className="h-2 w-2 rounded-full bg-accent shadow-[0_0_10px_rgb(var(--accent-rgb)/0.8)]" />
        App <span className="text-accent">coming soon</span>
      </p>
    )
  const p = parts(left)
  return (
    <p className="mt-8 inline-flex items-center gap-3 rounded-full border border-accent/40 bg-black/60 px-4 py-2 font-mono text-[12.5px] uppercase tracking-[0.14em] text-muted" role="timer" aria-live="off" aria-label={label(p)}>
      <span className="h-2 w-2 rounded-full bg-accent shadow-[0_0_10px_rgb(var(--accent-rgb)/0.8)]" />
      App opens in <span className="num text-accent">{p.map(([v]) => v).join(':')}</span>
    </p>
  )
}
