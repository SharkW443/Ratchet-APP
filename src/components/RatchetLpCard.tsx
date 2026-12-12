import { Link } from 'react-router-dom'
import { rlpPrincipal, rlpVsHold } from '../lib/figures'
import { fmtUsd } from '../lib/format'
import { useWorld } from '../lib/store'
import { RATCHET_ADDRESS } from '../lib/token'
import { ratchetLpView, type RatchetLpView } from '../lib/world'
import { aprText } from './kit'
import { Floor } from './Floor'
import { ChainTag, age } from './PoolCard'
import { TokenArt } from './TokenArt'

export type { RatchetLpPos, RatchetLpView } from '../lib/world'

export const POSITION_NFT = 'https://robinhoodchain.blockscout.com/token/0x58daec3116aae6d93017baaea7749052e8a04fa7/instance/'
export const TOKEN_PAGE = `https://robinhoodchain.blockscout.com/token/${RATCHET_ADDRESS}`

/** The $RATCHET market making from the dashboard state (/api/state carries the prop AMM views); null
 *  until there is a position (with `any`, also a view that has no position yet). */
export function useRatchetLp(any = false): RatchetLpView | null {
  const { w } = useWorld()
  const v = ratchetLpView(w)
  return v && (any || v.position) ? v : null
}

const pctText = (x: number) => `${x > 0 ? '+' : x < 0 ? '−' : ''}${Math.abs(x * 100) >= 100 ? Math.round(Math.abs(x * 100)) : Math.abs(x * 100).toFixed(1)}%`

/** The treasury's market making in $RATCHET's own pool, drawn like the agent's other positions. */
export function RatchetLpCard({ view, now }: { view: RatchetLpView; now: number }) {
  const p = view.position
  if (!p) return null
  const active = p.status === 'active'
  const inRange = active && p.inRange
  // beside the price after a re-centre it is placed and ready: only away from it does it wait to move
  const beside = active && !p.inRange && p.awaySince == null
  const live = inRange || beside
  const days = Math.max(1 / 24, ((p.closedAt ?? now) - p.openedAt) / 86_400_000)
  const apr = p.depositUsd > 0 ? (p.feesUsd / p.depositUsd) * (365 / days) : 0
  // its principal after gas, fees aside like the agent's positions: the opening's buy is inside
  const pct = rlpPrincipal(p) / Math.max(1e-9, p.depositUsd)
  const entry = p.entryCostUsd ?? null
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
            className={`ml-auto flex h-6 w-6 items-center justify-center rounded-full border ${live ? 'border-up/70' : active ? 'border-[#f5b942]/70' : 'border-white/20'} bg-black/70`}
            title={active ? (inRange ? 'In range: earning fees' : beside ? 'Beside the price: placed and ready to trade' : `Open, re-centring next to the price${view.recentre?.nextAt ? ` from ${new Date(view.recentre.nextAt).toISOString().slice(11, 16)} UTC` : ''}`) : 'Closed'}
          >
            <span className={`h-2 w-2 rounded-full ${live ? 'bg-up shadow-[0_0_8px_var(--color-up)]' : active ? 'bg-[#f5b942]' : 'bg-dim'}`} />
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
        <span className="shrink-0 text-right" title={`What it put in against its worth now, after gas${entry !== null ? ` and the ${fmtUsd(entry, { compact: false })} its opening buy of $RATCHET cost` : ''}, fees aside`}>
          <span className="label block !text-[9px]">{active ? 'Result so far' : 'Closed'}</span>
          <span className={`num block font-display text-[26px] leading-none ${pct > 0.0005 ? 'text-up' : pct < -0.0005 ? 'text-down' : 'text-ink'}`}>{pctText(pct)}</span>
          {entry !== null && <span className="label mt-1 block !text-[9px] !text-dim">incl. {fmtUsd(entry, { compact: false })} entry cost</span>}
        </span>
        {active && <span className="glow-line absolute inset-x-6 bottom-0 h-px opacity-70" />}
      </div>
    </Link>
  )
}

/** One line under the card: the range, the price, the opening's cost and how it compares with holding. */
export function RatchetLpNote({ view }: { view: RatchetLpView }) {
  const p = view.position
  if (!p) return null
  const per = (x: number | null) => `$${(x ?? 0).toFixed(2)}`
  const entry = p.entryCostUsd ?? null
  const signedUsd = (x: number) => `${x >= 0 ? '+' : '−'}${fmtUsd(Math.abs(x), { compact: false })}`
  // fees aside, as on the pool page: they go to the burn, not back to the treasury
  const owed = p.status === 'active' ? (p.owedUsd ?? 0) : 0
  const vsHold = rlpVsHold(p)
  return (
    <p className="mt-2 text-[13px] leading-relaxed text-muted">
      The treasury provides both sides of {'$'}RATCHET's launch pool
      {p.loPerM && p.hiPerM ? `, in a range from ${per(p.loPerM)} to ${per(p.hiPerM)} per million $RATCHET${p.pricePerM ? ` (now ${per(p.pricePerM)})` : ''}` : ''}. Worth {fmtUsd(p.worthUsd - owed, { compact: false })} with its fees aside
      {vsHold === null ? '' : `, ${signedUsd(vsHold)} against holding the coins it bought, after gas${entry !== null ? ' and the buy' : ''}`}; gas so far {fmtUsd(p.gasUsd, { compact: false })}.
      {entry !== null ? ` Its opening buy of ${'$'}RATCHET in the pool cost ${fmtUsd(entry, { compact: false })} (${(p.entryCostPct ?? 0).toFixed(2)}%) against the pool's price, for its ${view.pool?.feePct ?? 3}% fee, the launchpad's cut and the price it moved; the result counts it.` : ''} Its fees go to the {'$'}RATCHET burn.
    </p>
  )
}
