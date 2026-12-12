// The treasury's positions beside the agent's own, drawn like them on the home and pools pages: the
// $RATCHET market making (its page is /pool/ratchet), the dollar picks (their panel is on /agent) and
// the live agent-managed own liquidity (its panel is on /propamm).
import { Link } from 'react-router-dom'
import type { ChainId } from '../lib/chains'
import { pickPrincipal, rlpPrincipal } from '../lib/figures'
import { fmtUsd, timeAgo } from '../lib/format'
import type { DollarPickRow, OwnLpRow, RatchetLpView } from '../lib/world'
import { Floor } from './Floor'
import { Tag, aprText, type OtherPosition } from './kit'
import { ChainTag, age } from './PoolCard'
import { TokenArt } from './TokenArt'

const DAY = 86_400_000

/** Fees over what went in, as a yearly rate over the time it has been open (at least an hour). */
const aprOf = (fees: number, deposit: number, openedAt: number, closedAt: number | null, now: number) => (deposit > 0 ? (fees / deposit) * (365 / Math.max(1 / 24, ((closedAt ?? now) - openedAt) / DAY)) : 0)

/** A stable picture for a token that has no screened record. */
const seedOf = (s: string) => [...s].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7) % 1000

const pctText = (x: number) => `${x > 0 ? '+' : x < 0 ? '−' : ''}${Math.abs(x * 100) >= 100 ? Math.round(Math.abs(x * 100)) : Math.abs(x * 100).toFixed(1)}%`

function statusTag(active: boolean, inRange: boolean | null) {
  if (!active) return <Tag>Exited</Tag>
  if (inRange === null) return <Tag>Measuring</Tag>
  return inRange ? <Tag tone="up">In range</Tag> : <Tag tone="down">Out of range</Tag>
}

/** The $RATCHET market making as a row of the positions table. */
export function rlpRow(v: RatchetLpView, chain: ChainId, now: number): OtherPosition | null {
  const p = v.position
  if (!p) return null
  const active = p.status === 'active'
  return {
    other: true,
    key: 'ratchet',
    to: '/pool/ratchet',
    symbol: 'RATCHET',
    pair: 'ETH',
    chain,
    artSeed: 7,
    tag: (
      <Tag tone="accent" title="The treasury provides both sides of $RATCHET's own pool; its fees go to the burn">
        Market making
      </Tag>
    ),
    kindText: "Market making in $RATCHET's own pool",
    depositUsd: p.depositUsd,
    valueUsd: active ? p.worthUsd - (p.owedUsd ?? 0) : null,
    feesUsd: p.feesUsd,
    apr: aprOf(p.feesUsd, p.depositUsd, p.openedAt, p.closedAt, now),
    principalUsd: rlpPrincipal(p),
    status: statusTag(active, active ? p.inRange : null),
    openedAt: p.openedAt,
  }
}

/** A dollar pick as a row of the positions table. */
export function pickRow(p: DollarPickRow & { chain: ChainId }, now: number): OtherPosition {
  const active = p.status === 'active'
  const [symbol, pair] = p.pair.split('/')
  return {
    other: true,
    key: `pick-${p.chain}-${p.id}`,
    to: '/agent',
    symbol: symbol ?? p.symbol,
    pair: pair ?? 'USD',
    chain: p.chain,
    artSeed: seedOf(p.pair),
    tag: (
      <Tag tone="accent" title="A Ratchet Pick paired with a stablecoin, held with the treasury's dollars">
        Dollar pick
      </Tag>
    ),
    kindText: `Dollar pick · ${p.range}`,
    depositUsd: p.depositUsd,
    valueUsd: active ? p.worthUsd - p.feesUsd : null,
    feesUsd: p.feesUsd,
    apr: aprOf(p.feesUsd, p.depositUsd, p.openedAt, p.closedAt, now),
    principalUsd: pickPrincipal(p),
    status: statusTag(active, p.inRange),
    openedAt: p.openedAt,
  }
}

/** A dollar pick drawn like the agent's own positions; its details are in the dollar picks panel. */
export function DollarPickCard({ p, now }: { p: DollarPickRow & { chain: ChainId }; now: number }) {
  const r = pickRow(p, now)
  const active = p.status === 'active'
  const inRange = active && p.inRange === true
  const pct = r.principalUsd / Math.max(1e-9, p.depositUsd)
  return (
    <Link to="/agent" className="group relative block overflow-hidden rounded-[16px] border border-white/[0.07] bg-[#050506] transition-colors hover:border-accent/50">
      <div className="relative aspect-[16/10]">
        <Floor horizon={0.66} intensity={active ? 1 : 0.5} />
        <div className="absolute inset-x-0 top-[16%] flex justify-center">
          <span
            className="font-slab select-none text-[clamp(40px,6vw,72px)] leading-none text-transparent opacity-80 transition-opacity group-hover:opacity-100"
            style={{ WebkitTextStroke: '1.5px var(--color-accent)', textShadow: '0 0 24px rgb(var(--accent-rgb) / 0.45)' }}
          >
            {r.symbol.slice(0, 8)}
          </span>
        </div>
        <div className="absolute left-3 right-3 top-3 flex items-center gap-1.5">
          <ChainTag chain={p.chain} />
          <span className="tag">Dollar pick</span>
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
          <span className="pill" title="What it put in against its worth, after gas, fees aside">
            <span>Result</span>
            <span className="num">{pctText(pct)}</span>
          </span>
          <span className="pill">
            <span>Yearly rate</span>
            <span className="num">{aprText(r.apr)}</span>
          </span>
        </div>
      </div>
      <div className="relative flex items-end justify-between gap-3 border-t border-white/[0.06] bg-gradient-to-b from-black/40 to-black px-4 pb-4 pt-3">
        <span className="flex min-w-0 items-center gap-3">
          <TokenArt seed={r.artSeed} ticker={r.symbol} className="h-10 w-10 shrink-0 rounded-full ring-1 ring-white/15" />
          <span className="min-w-0">
            <span className="block truncate text-[16px] font-semibold tracking-[-0.02em]">{p.pair}</span>
            <span className="block truncate font-mono text-[11px] uppercase tracking-[0.08em] text-accent">{p.range}</span>
          </span>
        </span>
        <span className="shrink-0 text-right" title="Fees this position earned: every dollar buys and burns $RATCHET">
          <span className="label block !text-[9px]">{active ? 'Fees earned' : `Fees earned · closed ${timeAgo(p.closedAt ?? now, now)}`}</span>
          <span className="num block font-display text-[26px] leading-none text-up">{fmtUsd(p.feesUsd, { compact: false })}</span>
        </span>
        {active && <span className="glow-line absolute inset-x-6 bottom-0 h-px opacity-70" />}
      </div>
    </Link>
  )
}

const QUOTES = new Set(['WETH', 'ETH', 'USDG', 'USDC', 'HYPE', 'WHYPE'])

/** A pair as [the token, what it trades against]: WETH/TA is TA against WETH. */
const sidesOf = (pair: string): [string, string] => {
  const [a, b] = pair.split('/')
  if (!b) return [a, 'USD']
  return QUOTES.has(a.toUpperCase()) && !QUOTES.has(b.toUpperCase()) ? [b, a] : [a, b]
}

/** A live own-liquidity position as a row of the positions table. Its result is what it is worth
 *  against what went in, after gas, fees aside (they go to the burn). */
export function ownLpRow(p: OwnLpRow & { chain: ChainId }, now: number): OtherPosition {
  const active = p.status !== 'closed'
  const [symbol, pair] = sidesOf(p.pair)
  return {
    other: true,
    key: `own-${p.chain}-${p.id}`,
    to: '/propamm',
    symbol,
    pair,
    chain: p.chain,
    artSeed: seedOf(p.pair),
    tag: (
      <Tag tone="accent" title="Agent-managed own liquidity: the treasury's own range in a plain Uniswap pool, approved by an owner; its fees go to the burn">
        Own liquidity
      </Tag>
    ),
    kindText: `Own liquidity · ${p.venue} ${p.feePct}%`,
    depositUsd: p.depositUsd,
    valueUsd: active ? p.worthUsd : null,
    feesUsd: p.feesUsd,
    apr: aprOf(p.feesUsd, p.depositUsd, p.openedAt, p.closedAt, now),
    principalUsd: p.netUsd,
    status: p.status === 'paused' ? <Tag tone="down">Paused</Tag> : statusTag(active, active ? p.inRange : null),
    openedAt: p.openedAt,
  }
}

/** A live own-liquidity position drawn like the agent's own; its details are on the Prop AMM page. */
export function OwnLpCard({ p, now }: { p: OwnLpRow & { chain: ChainId }; now: number }) {
  const r = ownLpRow(p, now)
  const active = p.status !== 'closed'
  const inRange = p.status === 'active' && p.inRange === true
  const pct = p.netUsd / Math.max(1e-9, p.depositUsd)
  return (
    <Link to="/propamm" className="group relative block overflow-hidden rounded-[16px] border border-white/[0.07] bg-[#050506] transition-colors hover:border-accent/50">
      <div className="relative aspect-[16/10]">
        <Floor horizon={0.66} intensity={active ? 1 : 0.5} />
        <div className="absolute inset-x-0 top-[16%] flex justify-center">
          <span
            className="font-slab select-none text-[clamp(40px,6vw,72px)] leading-none text-transparent opacity-80 transition-opacity group-hover:opacity-100"
            style={{ WebkitTextStroke: '1.5px var(--color-accent)', textShadow: '0 0 24px rgb(var(--accent-rgb) / 0.45)' }}
          >
            {r.symbol.slice(0, 8)}
          </span>
        </div>
        <div className="absolute left-3 right-3 top-3 flex items-center gap-1.5">
          <ChainTag chain={p.chain} />
          <span className="tag">Own liquidity</span>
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
          <span className="pill">
            <span>Now</span>
            <span className="num">{fmtUsd(active ? p.worthUsd : p.depositUsd + p.netUsd)}</span>
          </span>
          <span className="pill" title="What it put in against its worth, after gas, fees aside">
            <span>Result</span>
            <span className="num">{pctText(pct)}</span>
          </span>
        </div>
      </div>
      <div className="relative flex items-end justify-between gap-3 border-t border-white/[0.06] bg-gradient-to-b from-black/40 to-black px-4 pb-4 pt-3">
        <span className="flex min-w-0 items-center gap-3">
          <TokenArt seed={r.artSeed} ticker={r.symbol} className="h-10 w-10 shrink-0 rounded-full ring-1 ring-white/15" />
          <span className="min-w-0">
            <span className="block truncate text-[16px] font-semibold tracking-[-0.02em]">{p.pair}</span>
            <span className="block truncate font-mono text-[11px] uppercase tracking-[0.08em] text-accent">
              {p.venue} {p.feePct}% pool{p.halfWidthPct ? ` · ±${p.halfWidthPct >= 1000 ? Math.round(p.halfWidthPct).toLocaleString('en-US') : p.halfWidthPct.toFixed(1)}%` : ''}
            </span>
          </span>
        </span>
        <span className="shrink-0 text-right" title="Fees this position earned: every dollar buys and burns $RATCHET">
          <span className="label block !text-[9px]">{active ? 'Fees earned' : `Fees earned · closed ${timeAgo(p.closedAt ?? now, now)}`}</span>
          <span className="num block font-display text-[26px] leading-none text-up">{fmtUsd(p.feesUsd, { compact: false })}</span>
        </span>
        {active && <span className="glow-line absolute inset-x-6 bottom-0 h-px opacity-70" />}
      </div>
    </Link>
  )
}
