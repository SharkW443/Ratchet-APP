import { Link } from 'react-router-dom'
import { getChain } from '../lib/chains'
import { fmtAmount, fmtUsd, timeAgo } from '../lib/format'
import { isInRange, positionPnl, spareUsd, type Position, type World } from '../lib/world'
import { Floor } from './Floor'
import { aprText, feeApr } from './kit'
import { TokenArt } from './TokenArt'

/** Short age like 3h or 2d. */
export const age = (t: number, now: number) => {
  const m = Math.max(0, (now - t) / 60_000)
  return m < 60 ? `${Math.round(m)}m` : m < 60 * 48 ? `${Math.round(m / 60)}h` : `${Math.round(m / 1440)}d`
}

export function ChainTag({ chain }: { chain: Position['chain'] }) {
  const c = getChain(chain)
  return (
    <span className="tag">
      <span className="h-2 w-2 rounded-full" style={{ background: c.color, boxShadow: `0 0 8px ${c.color}` }} />
      {c.name.replace(' Chain', '')}
    </span>
  )
}

/** One position as a card: chain and strategy on top, figures on the horizon, token and result below. */
const pctText = (x: number) => `${x > 0.0005 ? '+' : x < -0.0005 ? '−' : ''}${Math.abs(x * 100) >= 100 ? Math.round(Math.abs(x * 100)) : Math.abs(x * 100).toFixed(1)}%`

export function PoolCard({ pos, w }: { pos: Position; w: World }) {
  const tok = w.tokens[pos.tokenId]
  const pnl = positionPnl(pos, tok)
  const pct = pnl / Math.max(1e-9, pos.depositedUsd)
  const active = pos.status === 'active'
  const inRange = active && isInRange(pos, tok)
  // coins a mint did not take, kept in the wallet beside the range: part of the position's value
  const spare = spareUsd(pos)
  const spareText = [(pos.spareTokens ?? 0) > 0 ? fmtAmount(pos.spareTokens ?? 0, tok.symbol) : '', (pos.spareEth ?? 0) > 0 ? fmtAmount(pos.spareEth ?? 0, pos.pair) : ''].filter(Boolean).join(' + ')
  return (
    <Link
      to={`/pool/${pos.id}`}
      className="group relative block overflow-hidden rounded-[16px] border border-white/[0.07] bg-[#050506] transition-colors hover:border-accent/50"
    >
      <div className="relative aspect-[16/10]">
        <Floor horizon={0.66} intensity={active ? 1 : 0.5} />
        <div className="absolute inset-x-0 top-[16%] flex justify-center">
          <span
            className="font-slab select-none text-[clamp(40px,6vw,72px)] leading-none text-transparent opacity-80 transition-opacity group-hover:opacity-100"
            style={{ WebkitTextStroke: '1.5px var(--color-accent)', textShadow: '0 0 24px rgb(var(--accent-rgb) / 0.45)' }}
          >
            {tok.symbol.slice(0, 8)}
          </span>
        </div>
        <div className="absolute left-3 right-3 top-3 flex items-center gap-1.5">
          <ChainTag chain={pos.chain} />
          <span className="tag">{pos.strategy === 'upOnly' ? 'New launch' : 'Price range'}</span>
          <span className="tag text-muted">{age(pos.openedAt, w.now)}</span>
          {pos.paper && <span className="tag text-muted">Paper</span>}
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
            <span className="num">{fmtUsd(pos.depositedUsd)}</span>
          </span>
          <span className="pill" title="What it put in against its worth, after gas, fees aside">
            <span>Result</span>
            <span className="num">{pctText(pct)}</span>
          </span>
          <span className="pill">
            <span>Yearly rate</span>
            <span className="num">{aprText(feeApr(pos, w.now))}</span>
          </span>
          {spare >= 0.01 && (
            <span className="pill" title={`Kept beside the range: ${spareText}. It counts in the position's value.`}>
              <span>Left over</span>
              <span className="num">{fmtUsd(spare)}</span>
            </span>
          )}
        </div>
      </div>
      <div className="relative flex items-end justify-between gap-3 border-t border-white/[0.06] bg-gradient-to-b from-black/40 to-black px-4 pb-4 pt-3">
        <span className="flex min-w-0 items-center gap-3">
          <TokenArt seed={tok.artSeed} ticker={tok.symbol} className="h-10 w-10 shrink-0 rounded-full ring-1 ring-white/15" />
          <span className="min-w-0">
            <span className="block truncate text-[16px] font-semibold tracking-[-0.02em]">{tok.name}</span>
            <span className="block truncate font-mono text-[11px] uppercase tracking-[0.08em] text-accent">${tok.symbol}</span>
          </span>
        </span>
        <span className="shrink-0 text-right" title="Fees this position earned: every dollar buys and burns $RATCHET">
          <span className="label block !text-[9px]">{active ? 'Fees earned' : `Fees earned · closed ${timeAgo(pos.closedAt ?? w.now, w.now)}`}</span>
          <span className="num block font-display text-[26px] leading-none text-up">{fmtUsd(pos.feesUsd, { compact: false })}</span>
        </span>
        {active && <span className="glow-line absolute inset-x-6 bottom-0 h-px opacity-70" />}
      </div>
    </Link>
  )
}
