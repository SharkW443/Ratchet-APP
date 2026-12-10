import { useEffect, useState, type ReactNode } from 'react'
import { APP_NAME, OPENS_AT, TOKEN } from '../lib/config'
import { Floor } from './Floor'
import { Mark, Wordmark } from './Layout'

const PREVIEW_KEY = 'ratchet:preview'

/** The team can look at the app before it opens: any link with "preview" in it unlocks this browser. */
function previewing() {
  try {
    if (/[?&#]preview\b/.test(window.location.href)) localStorage.setItem(PREVIEW_KEY, '1')
    return localStorage.getItem(PREVIEW_KEY) === '1'
  } catch {
    return false
  }
}

/** Seconds the visitor's clock is off from the server's, so the app opens at the same moment for everyone. */
function useServerOffset() {
  const [offset, setOffset] = useState(0)
  useEffect(() => {
    const sent = Date.now()
    fetch('./api/health', { cache: 'no-store' })
      .then((r) => {
        const server = Date.parse(r.headers.get('date') ?? '')
        if (Number.isFinite(server)) setOffset(server - (sent + Date.now()) / 2)
      })
      .catch(() => undefined)
  }, [])
  return offset
}

/** Shows the countdown until OPENS_AT, then the app, without a reload. */
export function OpeningGate({ children }: { children: ReactNode }) {
  const [preview] = useState(previewing)
  const offset = useServerOffset()
  const [now, setNow] = useState(() => Date.now())
  const open = preview || now + offset >= OPENS_AT
  useEffect(() => {
    if (open) return
    const t = setInterval(() => setNow(Date.now()), 250)
    return () => clearInterval(t)
  }, [open])
  if (open) return <>{children}</>
  return <Countdown left={OPENS_AT - (now + offset)} />
}

const pad = (n: number) => String(n).padStart(2, '0')

function Countdown({ left }: { left: number }) {
  const s = Math.max(0, Math.ceil(left / 1000))
  const parts: [string, string][] = [
    [pad(Math.floor(s / 3600)), 'Hours'],
    [pad(Math.floor((s % 3600) / 60)), 'Minutes'],
    [pad(s % 60), 'Seconds'],
  ]
  const at = new Date(OPENS_AT).toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit', timeZoneName: 'short' })
  return (
    <main className="relative flex min-h-screen flex-col overflow-hidden bg-black">
      <Floor horizon={0.72} className="opacity-95" />
      <header className="relative mx-auto flex w-full max-w-[1440px] items-center gap-2.5 px-4 pt-6 sm:px-10">
        <Mark className="h-7 w-7" />
        <Wordmark className="text-[20px]" />
      </header>
      <section className="relative mx-auto flex w-full max-w-[1440px] flex-1 flex-col justify-center px-4 pb-24 sm:px-10">
        <p className="label">
          {APP_NAME} / <span className="text-accent">Opening</span>
        </p>
        <h1 className="font-display mt-5 max-w-[900px] text-[52px] leading-[0.95] sm:text-[88px]">Agentic Market-Making at its finest.</h1>
        <p className="mt-6 max-w-[620px] text-[16px] leading-relaxed text-muted">
          {APP_NAME} is an agentic market-making solution that simultaneously manages multiple LP positions across EVM chains and Solana. Generated fees are used to buy back and burn ${TOKEN} while rewarding holders.
        </p>
        <div className="mt-10 flex gap-3 sm:gap-5" role="timer" aria-live="off" aria-label={`Opens in ${parts.map(([v, l]) => `${v} ${l.toLowerCase()}`).join(' ')}`}>
          {parts.map(([v, l]) => (
            <div key={l} className="panel min-w-[92px] px-4 py-4 text-center sm:min-w-[132px] sm:px-6 sm:py-5">
              <p className="num font-display text-[44px] leading-none text-accent sm:text-[72px]">{v}</p>
              <p className="label mt-3">{l}</p>
            </div>
          ))}
        </div>
        <p className="mt-6 font-mono text-[12px] uppercase tracking-[0.14em] text-muted">The app opens {at}</p>
      </section>
    </main>
  )
}
