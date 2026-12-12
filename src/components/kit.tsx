import {
  ArrowUpRight,
  Ban,
  ChevronDown,
  CircleDollarSign,
  Crosshair,
  Droplets,
  Flame,
  GitBranchPlus,
  LogOut,
  Rocket,
  ShieldAlert,
  type LucideIcon,
} from 'lucide-react'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Link } from 'react-router-dom'
import { getChain, type ChainId } from '../lib/chains'
import { fmtDateTime, fmtPct, fmtUsd, timeAgo } from '../lib/format'
import { isInRange, positionPnl, positionValue, spareUsd, STRATEGY_LABEL, type AgentEvent, type EventKind, type Position, type World } from '../lib/world'
import { TokenArt } from './TokenArt'
import { toast } from './ui'

export const copy = (text: string, what = 'Address') =>
  navigator.clipboard?.writeText(text).then(
    () => toast(`${what} copied`),
    () => toast('Copy failed', text, 'error'),
  )

// ---- containers ---------------------------------------------------------------

export function Card({ title, right, children, className = '', pad = true, collapsible = false, defaultOpen = true, id }: { title?: ReactNode; right?: ReactNode; children: ReactNode; className?: string; pad?: boolean; collapsible?: boolean; defaultOpen?: boolean; id?: string }) {
  const [open, setOpen] = useState(defaultOpen)
  return (
    <section id={id} className={`panel ${className}`}>
      {title && (
        <header className="flex min-h-[56px] items-center justify-between gap-3 px-5 pt-1">
          {collapsible ? (
            <button className="flex flex-1 items-center gap-2 text-left" onClick={() => setOpen((o) => !o)} aria-expanded={open}>
              <h2 className="label !text-ink">{title}</h2>
              <ChevronDown size={14} className={`text-muted transition-transform ${open ? '' : '-rotate-90'}`} />
            </button>
          ) : (
            <h2 className="label !text-ink">{title}</h2>
          )}
          {right}
        </header>
      )}
      {open && <div className={pad ? 'px-5 pb-5' : 'pb-2'}>{children}</div>}
    </section>
  )
}

export function Stat({ label, value, sub, accent = false, hint }: { label: string; value: ReactNode; sub?: ReactNode; accent?: boolean; hint?: string }) {
  return (
    <div className="panel px-5 py-4" title={hint}>
      <p className="label">{label}</p>
      <p className={`num mt-3 font-display text-[34px] leading-none sm:text-[40px] ${accent ? 'text-accent' : ''}`} style={accent ? { textShadow: '0 0 28px rgb(var(--accent-rgb) / 0.35)' } : undefined}>{value}</p>
      {sub && <p className="mt-2 text-[13px] text-muted">{sub}</p>}
    </div>
  )
}

export function PageHead({ eyebrow, title, children }: { eyebrow: string; title: ReactNode; children?: ReactNode }) {
  return (
    <div className="pb-8 pt-8 sm:pt-12">
      <p className="label">
        Ratchet / <span className="text-accent">{eyebrow}</span>
      </p>
      <h1 className="mt-4 max-w-[980px] font-display text-[44px] leading-[0.96] sm:text-[68px]">{title}</h1>
      {children && <div className="mt-5 max-w-[680px] text-[16px] leading-relaxed text-muted">{children}</div>}
    </div>
  )
}

// ---- badges ---------------------------------------------------------------------

export function ChainBadge({ chain, short = false }: { chain: ChainId; short?: boolean }) {
  const c = getChain(chain)
  return (
    <span className="inline-flex items-center gap-1.5 whitespace-nowrap font-mono text-[11px] uppercase tracking-[0.06em] text-muted">
      <span className="h-2 w-2 rounded-full" style={{ background: c.color }} aria-hidden="true" />
      {short ? c.name.split(' ')[0] : c.name}
    </span>
  )
}

export function Tag({ children, tone = 'plain', title }: { children: ReactNode; tone?: 'plain' | 'accent' | 'up' | 'down'; title?: string }) {
  const cls = {
    plain: 'border-line-2 text-muted',
    accent: 'border-accent/40 text-accent',
    up: 'border-up/40 text-up',
    down: 'border-down/40 text-down',
  }[tone]
  return (
    <span title={title} className={`inline-flex h-6 items-center whitespace-nowrap rounded-full border px-2.5 font-mono text-[10px] uppercase tracking-[0.06em] ${cls}`}>
      {children}
    </span>
  )
}

export function KindTag({ pos }: { pos: Position }) {
  if (pos.pick) return <Tag tone="accent" title="An established pool from the Ratchet Picks, in the range a replay of its real swaps chose">Ratchet Pick</Tag>
  if (pos.strategy === 'upOnly') return <Tag tone="accent" title="Bought at launch and placed single-sided above the price">Up-only</Tag>
  if (pos.kind === 'create') return <Tag tone="accent" title="The agent created this pair; it did not exist before">New pair</Tag>
  return <Tag title="Liquidity added to the token's existing pool">Joined</Tag>
}

export function StatusTag({ pos, w }: { pos: Position; w: World }) {
  if (pos.status === 'exited') return pos.exitReason === 'Range filled.' ? <Tag tone="up">Filled</Tag> : <Tag>Exited</Tag>
  const tok = w.tokens[pos.tokenId]
  if (pos.strategy === 'upOnly') {
    const filled = pos.rungs.filter((r) => r.filledAt).length
    return isInRange(pos, tok) ? <Tag tone="up">Selling · {filled}/{pos.rungs.length}</Tag> : <Tag>Waiting · {filled}/{pos.rungs.length}</Tag>
  }
  return isInRange(pos, tok) ? <Tag tone="up">In range</Tag> : <Tag tone="down">Out of range</Tag>
}

export function TokenCell({ pos, w, sub = true }: { pos: Position; w: World; sub?: boolean }) {
  const tok = w.tokens[pos.tokenId]
  return (
    <span className="flex items-center gap-3">
      <TokenArt seed={tok.artSeed} ticker={tok.symbol} className="h-9 w-9 shrink-0 rounded-lg" />
      <span className="min-w-0">
        <span className="block truncate font-medium">
          ${tok.symbol}
          <span className="text-dim">/{pos.pair}</span>
        </span>
        {sub && <ChainBadge chain={pos.chain} short />}
      </span>
    </span>
  )
}

export const signed = (n: number, f: (x: number) => string = fmtUsd) => (Math.abs(n) < 0.005 ? f(0) : (n > 0 ? '+' : '−') + f(Math.abs(n)))

export function Signed({ value, f = fmtUsd, className = '' }: { value: number; f?: (x: number) => string; className?: string }) {
  const cls = value > 0.005 ? 'text-up' : value < -0.005 ? 'text-down' : 'text-muted'
  return <span className={`num ${cls} ${className}`}>{signed(value, f)}</span>
}

/** Fee APR over the life of a position, from the fees it has earned. */
export function feeApr(pos: Position, now: number) {
  const days = Math.max(1 / 24, ((pos.closedAt ?? now) - pos.openedAt) / 86_400_000)
  return (pos.feesUsd / pos.depositedUsd) * (365 / days)
}

export const aprText = (x: number) => `${Math.round(x * 100).toLocaleString('en-US')}%`

// ---- agent feed -------------------------------------------------------------------

export const EVENT_META: Record<EventKind, { icon: LucideIcon; label: string; color: string }> = {
  enter: { icon: Droplets, label: 'Joined pool', color: 'var(--color-ink)' },
  create: { icon: GitBranchPlus, label: 'New pair', color: 'var(--color-accent)' },
  launch: { icon: Rocket, label: 'Launch', color: 'var(--color-accent)' },
  fill: { icon: CircleDollarSign, label: 'Profit', color: 'var(--color-up)' },
  rebalance: { icon: Crosshair, label: 'Re-centred', color: 'var(--color-muted)' },
  exit: { icon: LogOut, label: 'Exit', color: 'var(--color-down)' },
  buyback: { icon: Flame, label: 'Burn', color: 'var(--color-accent)' },
  reject: { icon: Ban, label: 'Passed', color: 'var(--color-dim)' },
  alert: { icon: ShieldAlert, label: 'Stop', color: 'var(--color-down)' },
}

export function FeedItem({ e, now, expand = false }: { e: AgentEvent; now: number; expand?: boolean }) {
  // a kind this page does not know yet (a newer server) shows plainly rather than breaking the feed
  const m = EVENT_META[e.kind] ?? EVENT_META.reject
  const [open, setOpen] = useState(expand)
  const Icon = m.icon
  // the treasury's market making in $RATCHET's own pool has its own page, not an agent position id
  const to = e.positionId ? `/pool/${e.positionId}` : /\$RATCHET market-making/i.test(e.title) ? '/pool/ratchet' : null
  const title = to ? (
    <Link to={to} className="hover:underline">
      {e.title}
    </Link>
  ) : (
    e.title
  )
  return (
    <li className="flex gap-3 border-t border-line py-3.5 first:border-t-0">
      <span className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-card-2" style={{ color: m.color }} aria-hidden="true">
        <Icon size={15} />
      </span>
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5">
          <p className="text-[15px] font-medium leading-snug">{title}</p>
          <span className="label !text-dim" title={fmtDateTime(e.t)}>
            {timeAgo(e.t, now)}
          </span>
        </div>
        <div className="mt-1 flex items-center gap-2">
          <span className="font-mono text-[10px] uppercase tracking-[0.06em]" style={{ color: m.color }}>
            {m.label}
          </span>
          {e.chain && <ChainBadge chain={e.chain} short />}
          {e.tx && e.chain && getChain(e.chain).explorer && (
            <a href={`${getChain(e.chain).explorer}/tx/${e.tx}`} target="_blank" rel="noreferrer" className="font-mono text-[10px] uppercase tracking-[0.06em] text-dim underline underline-offset-2 hover:text-ink">
              tx
            </a>
          )}
        </div>
        <p className={`mt-1.5 text-[13px] leading-relaxed text-muted ${open ? '' : 'line-clamp-2'}`}>{e.detail}</p>
        {e.detail.length > 150 && (
          <button className="mt-1 font-mono text-[10px] uppercase tracking-[0.06em] text-dim hover:text-ink" onClick={() => setOpen((o) => !o)} aria-expanded={open}>
            {open ? 'Less' : 'Full reasoning'}
          </button>
        )}
      </div>
    </li>
  )
}

// ---- charts -----------------------------------------------------------------------

export function useSize<T extends HTMLElement>() {
  const ref = useRef<T>(null)
  const [w, setW] = useState(0)
  useEffect(() => {
    const el = ref.current
    if (!el) return
    const kitResize = new ResizeObserver(([e]) => setW(e.contentRect.width))
    kitResize.observe(el)
    return () => kitResize.disconnect()
  }, [])
  return [ref, w] as const
}

/** Single-series bars with a hover tooltip. Today's bar is drawn lighter: the day is not over. */
// small figures keep their cents, so ticks of $0.50 and $1 don't both read "$1"
const axisUsd = (n: number) =>
  n >= 1000 ? `$${(n / 1000).toFixed(n >= 10_000 ? 0 : 1)}K` : n >= 10 || Number.isInteger(n) ? `$${Math.round(n)}` : `$${n.toFixed(Math.max(2, 1 - Math.floor(Math.log10(n))))}`

/** A round step (1, 2, 2.5 or 5 times a power of ten) at or above x. */
function niceStep(x: number) {
  if (!(x > 0)) return 0.5
  const p = 10 ** Math.floor(Math.log10(x))
  const f = x / p
  return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 2.5 ? 2.5 : f <= 5 ? 5 : 10) * p
}

export function BarChart({ data, height = 220, fmt = (n: number) => fmtUsd(n), axisFmt = axisUsd, label, partialLast = true }: { data: { t: number; v: number }[]; height?: number; fmt?: (n: number) => string; axisFmt?: (n: number) => string; label: string; partialLast?: boolean }) {
  const [ref, w] = useSize<HTMLDivElement>()
  const [hover, setHover] = useState<number | null>(null)
  const axisW = 52
  const top = 10
  const bottom = 24
  const plotW = Math.max(0, w - axisW)
  const plotH = height - top - bottom
  // two round steps that clear the tallest bar, so the axis labels are distinct round figures
  const step = niceStep((Math.max(0, ...data.map((d) => d.v)) * 1.04) / 2)
  const max = 2 * step
  const slot = plotW / Math.max(1, data.length)
  const barW = Math.max(2, slot - 2)
  const y = (v: number) => top + plotH - (v / max) * plotH
  const ticks = [0, step, max]
  const every = Math.max(1, Math.round(data.length / (w < 520 ? 4 : 7)))
  const h = hover != null ? data[hover] : null
  return (
    <div ref={ref} className="relative w-full select-none" style={{ height }}>
      {w > 0 && (
        <svg width={w} height={height} role="img" aria-label={label} onMouseLeave={() => setHover(null)}>
          {ticks.map((v, k) => (
            <g key={k}>
              <line x1={0} x2={plotW} y1={y(v)} y2={y(v)} stroke="var(--color-line)" strokeDasharray={k ? '2 4' : undefined} />
              <text x={plotW + 8} y={y(v)} dy="0.32em" fill="var(--color-dim)" fontSize="11" fontFamily="var(--font-mono)">
                {axisFmt(v)}
              </text>
            </g>
          ))}
          {data.map((d, k) => {
            const x = k * slot + 1
            const bh = Math.max(d.v > 0 ? 2 : 0, top + plotH - y(d.v))
            const r = Math.min(4, barW / 2, bh)
            const yt = top + plotH - bh
            const path = `M${x},${top + plotH}V${yt + r}Q${x},${yt} ${x + r},${yt}H${x + barW - r}Q${x + barW},${yt} ${x + barW},${yt + r}V${top + plotH}Z`
            const partial = partialLast && k === data.length - 1
            return (
              <g key={d.t} onMouseEnter={() => setHover(k)}>
                <rect x={k * slot} y={top} width={slot} height={plotH} fill="transparent" />
                {bh > 0 && <path d={path} fill="var(--color-accent)" opacity={hover === null || hover === k ? (partial ? 0.45 : 1) : 0.35} />}
                {partial ? (
                  // the day still running is named, so its short bar doesn't read as a stalled chart
                  <text x={x + barW / 2} y={height - 6} textAnchor="middle" fill="var(--color-ink)" fontSize="11" fontFamily="var(--font-mono)">
                    Today
                  </text>
                ) : (
                  k % every === 0 &&
                  !(partialLast && data.length - 1 - k < Math.max(2, Math.ceil(every * 0.6))) && (
                    <text x={x + barW / 2} y={height - 6} textAnchor="middle" fill="var(--color-dim)" fontSize="11" fontFamily="var(--font-mono)">
                      {new Date(d.t).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' })}
                    </text>
                  )
                )}
              </g>
            )
          })}
        </svg>
      )}
      {h && hover != null && (
        <div className="pointer-events-none absolute top-0 rounded-lg border border-line-2 bg-card-2/95 px-3 py-2 font-mono text-[11px] text-muted shadow-lg" style={{ left: Math.min(Math.max(0, hover * slot - 40), Math.max(0, plotW - 150)) }}>
          <div className="text-ink">
            {new Date(h.t).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' })}
            {partialLast && hover === data.length - 1 ? ' · today so far (UTC)' : ''}
          </div>
          <div>
            {label}: <span className="text-ink">{fmt(h.v)}</span>
          </div>
        </div>
      )}
    </div>
  )
}

/** Single-series line with area fill, crosshair and tooltip. */
export function LineChart({ data, height = 220, fmt, label, color = 'var(--color-accent)', fmtTime = fmtDateTime }: { data: { t: number; v: number }[]; height?: number; fmt: (n: number) => string; label: string; color?: string; fmtTime?: (t: number) => string }) {
  const [ref, w] = useSize<HTMLDivElement>()
  const [hover, setHover] = useState<number | null>(null)
  const axisW = 72
  const top = 12
  const bottom = 24
  const plotW = Math.max(0, w - axisW)
  const plotH = height - top - bottom
  if (!data.length) return <div ref={ref} style={{ height }} />
  let min = Infinity
  let max = -Infinity
  for (const d of data) {
    min = Math.min(min, d.v)
    max = Math.max(max, d.v)
  }
  const pad = (max - min) * 0.1 || Math.abs(max) * 0.05 || 1
  min -= pad
  max += pad
  const t0 = data[0].t
  const t1 = data[data.length - 1].t
  const x = (t: number) => ((t - t0) / Math.max(1, t1 - t0)) * plotW
  const y = (v: number) => top + (1 - (v - min) / (max - min)) * plotH
  // Thin the path to roughly one point per pixel.
  const stride = Math.max(1, Math.floor(data.length / Math.max(1, plotW)))
  const pts = data.filter((_, k) => k % stride === 0 || k === data.length - 1)
  const path = pts.map((d, k) => `${k ? 'L' : 'M'}${x(d.t).toFixed(1)},${y(d.v).toFixed(1)}`).join('')
  const ticks = [min + pad, (min + max) / 2, max - pad]
  const h = hover != null ? pts[hover] : null
  const days = (t1 - t0) / 86_400_000
  return (
    <div ref={ref} className="relative w-full select-none" style={{ height }}>
      {w > 0 && (
        <svg
          width={w}
          height={height}
          role="img"
          aria-label={`${label}, latest ${fmt(data[data.length - 1].v)}`}
          onMouseLeave={() => setHover(null)}
          onMouseMove={(e) => {
            const r = e.currentTarget.getBoundingClientRect()
            const t = t0 + ((e.clientX - r.left) / Math.max(1, plotW)) * (t1 - t0)
            let best = 0
            for (let k = 0; k < pts.length; k++) if (Math.abs(pts[k].t - t) < Math.abs(pts[best].t - t)) best = k
            setHover(e.clientX - r.left <= plotW ? best : null)
          }}
        >
          {ticks.map((v, k) => (
            <g key={k}>
              <line x1={0} x2={plotW} y1={y(v)} y2={y(v)} stroke="var(--color-line)" strokeDasharray="2 4" />
              <text x={plotW + 8} y={y(v)} dy="0.32em" fill="var(--color-dim)" fontSize="11" fontFamily="var(--font-mono)">
                {fmt(v)}
              </text>
            </g>
          ))}
          {[0, 0.25, 0.5, 0.75, 1].map((f) => (
            <text key={f} x={Math.min(plotW - 24, Math.max(24, f * plotW))} y={height - 6} textAnchor="middle" fill="var(--color-dim)" fontSize="11" fontFamily="var(--font-mono)">
              {new Date(t0 + f * (t1 - t0)).toLocaleDateString('en-US', days > 2 ? { month: 'short', day: 'numeric' } : { hour: '2-digit', minute: '2-digit', hour12: false })}
            </text>
          ))}
          <path d={`${path}L${plotW},${top + plotH}L0,${top + plotH}Z`} fill={color} opacity={0.08} />
          <path d={path} fill="none" stroke={color} strokeWidth={2} strokeLinejoin="round" />
          {h && (
            <g pointerEvents="none">
              <line x1={x(h.t)} x2={x(h.t)} y1={top} y2={top + plotH} stroke="var(--color-muted)" strokeDasharray="3 3" />
              <circle cx={x(h.t)} cy={y(h.v)} r={4.5} fill={color} stroke="var(--color-card)" strokeWidth={2} />
            </g>
          )}
        </svg>
      )}
      {h && hover != null && (
        <div className="pointer-events-none absolute top-0 rounded-lg border border-line-2 bg-card-2/95 px-3 py-2 font-mono text-[11px] text-muted shadow-lg" style={{ left: Math.min(Math.max(0, x(h.t) - 70), Math.max(0, plotW - 170)) }}>
          <div className="text-ink">{fmtTime(h.t)}</div>
          <div>
            {label}: <span className="text-ink">{fmt(h.v)}</span>
          </div>
        </div>
      )}
    </div>
  )
}

/** Horizontal bar for a 0–100 factor score, with its weight. */
export function ScoreBar({ label, value, weight, reads }: { label: string; value: number; weight: number; reads?: string }) {
  return (
    <div>
      <div className="flex items-baseline justify-between gap-3 text-[13px]">
        <span title={reads}>
          {label} <span className="text-dim">· weight {weight}</span>
        </span>
        <span className="num font-mono text-[12px]">{Math.round(value)}</span>
      </div>
      <div className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-card-3">
        <div className="h-full rounded-full bg-accent" style={{ width: `${Math.max(2, Math.min(100, value))}%` }} />
      </div>
    </div>
  )
}

// ---- positions table ------------------------------------------------------------

/** A position the table lists beside the agent's own: the treasury's $RATCHET market making or a
 *  dollar pick. Its own page or panel is `to`. */
export interface OtherPosition {
  other: true
  key: string
  to: string
  symbol: string
  pair: string
  chain: ChainId
  artSeed: number
  tag: ReactNode
  /** For the phone list: the strategy in words. */
  kindText: string
  depositUsd: number
  /** Worth now while open (fees owed aside); null once closed. */
  valueUsd: number | null
  feesUsd: number
  apr: number
  /** Gain or loss on what went in, fees aside. */
  principalUsd: number
  status: ReactNode
  openedAt: number
}

export type TableRow = Position | OtherPosition
const isOther = (r: TableRow): r is OtherPosition => 'other' in r

function OtherCell({ r, sub = true }: { r: OtherPosition; sub?: boolean }) {
  return (
    <span className="flex items-center gap-3">
      <TokenArt seed={r.artSeed} ticker={r.symbol} className="h-9 w-9 shrink-0 rounded-lg" />
      <span className="min-w-0">
        <span className="block truncate font-medium">
          ${r.symbol}
          <span className="text-dim">/{r.pair}</span>
        </span>
        {sub && <ChainBadge chain={r.chain} short />}
      </span>
    </span>
  )
}

export function PositionsTable({ list, w, compact = false }: { list: TableRow[]; w: World; compact?: boolean }) {
  return (
    <>
      <div className="hidden overflow-x-auto md:block">
        <table className="w-full text-[14px]">
          <thead>
            <tr className="label text-left">
              <th className="px-5 py-3 font-normal">Pool</th>
              <th className="px-3 py-3 font-normal">Strategy</th>
              <th className="px-3 py-3 text-right font-normal">Deposited</th>
              {!compact && <th className="px-3 py-3 text-right font-normal">Value</th>}
              <th className="px-3 py-3 text-right font-normal">Fees → burn</th>
              <th className="px-3 py-3 text-right font-normal">Fee APR</th>
              <th className="px-3 py-3 text-right font-normal">Principal</th>
              <th className="px-3 py-3 font-normal">Status</th>
              <th className="px-5 py-3 text-right font-normal">Opened</th>
            </tr>
          </thead>
          <tbody>
            {list.map((r) => {
              if (isOther(r)) {
                return (
                  <tr key={r.key} className="group border-t border-line hover:bg-card-2/60">
                    <td className="px-5 py-3">
                      <Link to={r.to} className="block">
                        <OtherCell r={r} />
                      </Link>
                    </td>
                    <td className="px-3 py-3">{r.tag}</td>
                    <td className="num px-3 py-3 text-right">{fmtUsd(r.depositUsd)}</td>
                    {!compact && <td className="num px-3 py-3 text-right">{r.valueUsd !== null ? fmtUsd(r.valueUsd) : <span className="text-dim">—</span>}</td>}
                    <td className="num px-3 py-3 text-right text-accent">{fmtUsd(r.feesUsd)}</td>
                    <td className="num px-3 py-3 text-right">{aprText(r.apr)}</td>
                    <td className="px-3 py-3 text-right">
                      <Signed value={r.principalUsd} />
                      <span className="block text-[11px] text-dim">{fmtPct(r.principalUsd / Math.max(1e-9, r.depositUsd))}</span>
                    </td>
                    <td className="px-3 py-3">{r.status}</td>
                    <td className="whitespace-nowrap px-5 py-3 text-right text-muted">
                      <Link to={r.to} className="inline-flex items-center gap-1 group-hover:text-ink">
                        {timeAgo(r.openedAt, w.now)}
                        <ArrowUpRight size={13} />
                      </Link>
                    </td>
                  </tr>
                )
              }
              const p = r
              const tok = w.tokens[p.tokenId]
              const pnl = positionPnl(p, tok)
              return (
                <tr key={p.id} className="group border-t border-line hover:bg-card-2/60">
                  <td className="px-5 py-3">
                    <Link to={`/pool/${p.id}`} className="block">
                      <TokenCell pos={p} w={w} />
                    </Link>
                  </td>
                  <td className="px-3 py-3">
                    <KindTag pos={p} />
                  </td>
                  <td className="num px-3 py-3 text-right">{fmtUsd(p.depositedUsd)}</td>
                  {!compact && <td className="num px-3 py-3 text-right">{p.status === 'active' ? fmtUsd(positionValue(p, tok) + spareUsd(p)) : <span className="text-dim">—</span>}</td>}
                  <td className="num px-3 py-3 text-right text-accent">{fmtUsd(p.feesUsd)}</td>
                  <td className="num px-3 py-3 text-right">{aprText(feeApr(p, w.now))}</td>
                  <td className="px-3 py-3 text-right">
                    <Signed value={pnl} />
                    <span className="block text-[11px] text-dim">{fmtPct(pnl / p.depositedUsd)}</span>
                  </td>
                  <td className="px-3 py-3">
                    <StatusTag pos={p} w={w} />
                  </td>
                  <td className="whitespace-nowrap px-5 py-3 text-right text-muted">
                    <Link to={`/pool/${p.id}`} className="inline-flex items-center gap-1 group-hover:text-ink">
                      {timeAgo(p.openedAt, w.now)}
                      <ArrowUpRight size={13} />
                    </Link>
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>
      <ul className="divide-y divide-line md:hidden">
        {list.map((r) => {
          const other = isOther(r)
          const tok = other ? null : w.tokens[r.tokenId]
          const pnl = other ? r.principalUsd : positionPnl(r, tok!)
          return (
            <li key={other ? r.key : r.id}>
              <Link to={other ? r.to : `/pool/${r.id}`} className="block px-5 py-4">
                <div className="flex items-center justify-between gap-3">
                  {other ? <OtherCell r={r} /> : <TokenCell pos={r} w={w} />}
                  {other ? r.status : <StatusTag pos={r} w={w} />}
                </div>
                <div className="mt-3 grid grid-cols-3 gap-2 text-[13px]">
                  <div>
                    <p className="label">Deposited</p>
                    <p className="num mt-1">{fmtUsd(other ? r.depositUsd : r.depositedUsd)}</p>
                  </div>
                  <div>
                    <p className="label">Fees</p>
                    <p className="num mt-1 text-accent">{fmtUsd(r.feesUsd)}</p>
                  </div>
                  <div>
                    <p className="label">Principal</p>
                    <Signed value={pnl} className="mt-1 block" />
                  </div>
                </div>
                <p className="mt-2 text-[12px] text-dim">
                  {other ? r.kindText : `${STRATEGY_LABEL[r.strategy]} · ${r.kind === 'create' ? 'pair created by the agent' : 'existing pool'}`} · opened {timeAgo(r.openedAt, w.now)}
                </p>
              </Link>
            </li>
          )
        })}
      </ul>
    </>
  )
}
