import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { API } from '../lib/api'
import { fmtUsd } from '../lib/format'
import { RATCHET_ADDRESS } from '../lib/token'
import { aprText } from './kit'
import { Floor } from './Floor'
import { ChainTag, age } from './PoolCard'
import { TokenArt } from './TokenArt'

/** The treasury's range in $RATCHET's own pool (server/propamm/ratchetLp.ts), as /api/propamm reports it. */
export interface RatchetLpPos {
  status: 'active' | 'closed'
  openedAt: number
  closedAt: number | null
  closeReason?: string | null
  depositUsd: number
  depositEth?: number
  worthUsd: number
  /** Coins in the range now, and fees earned but not collected yet. */
  eth?: number | null
  ratchet?: number | null
  owedUsd?: number
  feesUsd: number
  burnedRatchet?: number
  gasUsd: number
  pnlUsd: number
  vsHoldUsd: number | null
  inRange: boolean | null
  loPerM: number | null
  hiPerM: number | null
  pricePerM: number | null
  rebalances?: number
  outSince?: number | null
  tokenId?: string | null
  tickLower?: number | null
  tickUpper?: number | null
  txs?: string[]
  log?: { t: number; text: string; tx?: string }[]
}
export interface RatchetLpView {
  status: string
  reason?: string
  pool: { id: string; feePct: number; hook: string } | null
  widthPct?: number
  recentreMin?: number
  collectHours?: number
  feesUsd?: number
  burnedRatchet?: number
  feesEthUsd?: number
  position: RatchetLpPos | null
}

export const POSITION_NFT = 'https://robinhoodchain.blockscout.com/token/0x58daec3116aae6d93017baaea7749052e8a04fa7/instance/'
export const TOKEN_PAGE = `https://robinhoodchain.blockscout.com/token/${RATCHET_ADDRESS}`

/** Reads the $RATCHET position from the prop AMM view every 15 s; null until there is one (with
 *  `any`, also a view that has no position yet). */
export function useRatchetLp(any = false) {
  const [view, setView] = useState<RatchetLpView | null>(null)
  useEffect(() => {
    let alive = true
    const load = async () => {
      try {
        const res = await fetch(`${API}/api/propamm`, { cache: 'no-store' })
        if (!res.ok) return
        const j = (await res.json()) as { chains?: { chain: string; ratchetLp?: RatchetLpView | null }[] }
        const v = j.chains?.find((c) => c.chain === 'robinhood')?.ratchetLp ?? null
        if (alive && v && (any || v.position)) setView(v)
      } catch {
        // keep the last answer
      }
    }
    void load()
    const t = setInterval(load, 15_000)
    return () => {
      alive = false
      clearInterval(t)
    }
  }, [any])
  return view
}

const pctText = (x: number) => `${x > 0 ? '+' : x < 0 ? '−' : ''}${Math.abs(x * 100) >= 100 ? Math.round(Math.abs(x * 100)) : Math.abs(x * 100).toFixed(1)}%`

/** The treasury's market making in $RATCHET's own pool, drawn like the agent's other positions. */
export function RatchetLpCard({ view, now }: { view: RatchetLpView; now: number }) {
  const p = view.position
  if (!p) return null
  const active = p.status === 'active'
  const inRange = active && p.inRange
  const days = Math.max(1 / 24, ((p.closedAt ?? now) - p.openedAt) / 86_400_000)
  const apr = p.depositUsd > 0 ? (p.feesUsd / p.depositUsd) * (365 / days) : 0
  const pct = p.pnlUsd / Math.max(1e-9, p.depositUsd)
  return (
    <Link to="/pool/ratchet" className="group relative block overflow-hidden rounded-[16px] border border-accent/30 bg-[#050506] transition-colors hover:border-accent/60">
      <div className="relative aspect-[16/10]">
        <Floor horizon={0.66} intensity={active ? 1 : 0.5} />
        <div className="absolute inset-x-0 top-[16%] flex justify-center">
          <span
            className="font-slab select-none text-[clamp(40px,6vw,72px)] leading-none text-transparent opacity-80 transition-opacity group-hover:opacity-100"
            style={{ WebkitTextStroke: '1.5px var(--color-accent)', textShadow: '0 0 24px rgb(var(--accent-rgb) / 0.45)' }}
          >
            RATCHET
          </span>
        </div>
        <div className="absolute left-3 right-3 top-3 flex items-center gap-1.5">
          <ChainTag chain="robinhood" />
          <span className="tag">Market making</span>
          <span className="tag text-muted">{age(p.openedAt, now)}</span>
          <span
            className={`ml-auto flex h-6 w-6 items-center justify-center rounded-full border ${inRange ? 'border-up/70' : 'border-white/20'} bg-black/70`}
            title={active ? (inRange ? 'In range: earning fees' : 'Out of range: not earning') : 'Closed'}
          >
            <span className={`h-2 w-2 rounded-full ${inRange ? 'bg-up shadow-[0_0_8px_var(--color-up)]' : active ? 'bg-down' : 'bg-dim'}`} />
          </span>
        </div>
        <div className="absolute bottom-[calc(34%+10px)] left-3 right-3 flex flex-wrap gap-1.5">
          <span className="pill">
            <span>In</span>
            <span className="num">{fmtUsd(p.depositUsd)}</span>
          </span>
          <span className="pill pill-accent">
            <span>Fees → burn</span>
            <span className="num">{fmtUsd(p.feesUsd)}</span>
          </span>
          <span className="pill">
            <span>Yearly rate</span>
            <span className="num">{aprText(apr)}</span>
          </span>
        </div>
      </div>
      <div className="relative flex items-end justify-between gap-3 border-t border-white/[0.06] bg-gradient-to-b from-black/40 to-black px-4 pb-4 pt-3">
        <span className="flex min-w-0 items-center gap-3">
          <TokenArt seed={7} ticker="RATCHET" className="h-10 w-10 shrink-0 rounded-full ring-1 ring-white/15" />
          <span className="min-w-0">
            <span className="block truncate text-[16px] font-semibold tracking-[-0.02em]">$RATCHET's own pool</span>
            <span className="block truncate font-mono text-[11px] uppercase tracking-[0.08em] text-accent">
              ETH / $RATCHET · {view.pool?.feePct ?? 3}% fee
            </span>
          </span>
        </span>
        <span className="shrink-0 text-right">
          <span className="label block !text-[9px]">{active ? 'Result so far' : 'Closed'}</span>
          <span className={`num block font-display text-[26px] leading-none ${pct > 0.0005 ? 'text-up' : pct < -0.0005 ? 'text-down' : 'text-ink'}`}>{pctText(pct)}</span>
        </span>
        {active && <span className="glow-line absolute inset-x-6 bottom-0 h-px opacity-70" />}
      </div>
    </Link>
  )
}

/** One line under the card: the range, the price, and how it compares with holding the coins. */
export function RatchetLpNote({ view }: { view: RatchetLpView }) {
  const p = view.position
  if (!p) return null
  const per = (x: number | null) => `$${(x ?? 0).toFixed(2)}`
  return (
    <p className="mt-2 text-[13px] leading-relaxed text-muted">
      The treasury provides both sides of {'$'}RATCHET's launch pool, in a range from {per(p.loPerM)} to {per(p.hiPerM)} per million {'$'}RATCHET (now {per(p.pricePerM)}). Worth {fmtUsd(p.worthUsd)} with its fees
      {p.vsHoldUsd === null ? '' : `, ${p.vsHoldUsd >= 0 ? '+' : '−'}${fmtUsd(Math.abs(p.vsHoldUsd))} against holding the same coins`}; gas so far {fmtUsd(p.gasUsd)}. Its fees go to the {'$'}RATCHET burn.
    </p>
  )
}
