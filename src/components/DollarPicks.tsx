import { Check } from 'lucide-react'
import { fmtPrice, fmtUsd, shortAddr, timeAgo } from '../lib/format'
import type { ChainId } from '../lib/chains'
import type { DollarPickRow, DollarPicksView } from '../lib/world'
import { Card, ChainBadge, Signed, Tag } from './kit'

const fine = (x: number) => (Math.abs(x) < 1 ? `$${Math.abs(x).toFixed(3)}` : fmtUsd(x, { compact: false }))
const pct = (x: number | null) => (x == null ? '—' : `${x >= 0 ? '+' : '−'}${Math.abs(x).toFixed(2)}%`)

/** The treasury's dollars at work in the Ratchet Picks that pair a token with a stablecoin. */
export function DollarPicksCard({ d, now }: { d: DollarPicksView; now: number }) {
  const open = d.positions.filter((p) => p.status === 'active')
  const closed = d.positions.filter((p) => p.status === 'exited')
  const tone = d.status === 'working' ? 'up' : d.status === 'off' ? 'plain' : 'accent'
  return (
    <Card
      title="Dollar picks"
      right={
        <span className="flex items-center gap-2">
          <ChainBadge chain={d.chain as ChainId} short />
          <Tag tone={tone}>{d.status}</Tag>
        </span>
      }
      pad={false}
    >
      <p className="px-5 pt-4 text-[13px] leading-relaxed text-muted">
        The treasury's dollars back the Ratchet Picks that pair a token with a stablecoin, when the replay on real swaps says provide with high confidence and the range beat holding. Up to {fmtUsd(d.maxUsd)} a position, two at most. It keeps {d.keepNativePct}% of the treasury in the native coin for gas and launches, re-centres when the price leaves the range, and exits when the pick turns to avoid or the position falls {d.stopLossPct}% under its deposit. Fees earned go to the burn like any other profit.
      </p>
      {d.reason && <p className="px-5 pt-2 text-[13px] text-dim">{d.reason}</p>}
      <div className="mt-4 grid grid-cols-2 gap-px border-y border-line bg-line md:grid-cols-4">
        <Cell label="Working now" value={fmtUsd(d.valueUsd, { compact: false })} sub={`${open.length} open · ${d.book?.closed ?? closed.length} closed`} />
        <Cell label="Fees earned" value={<Signed value={d.feesUsd} f={fine} />} sub={d.startedAt ? `since ${new Date(d.startedAt).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}` : ''} />
        <Cell label="Given to the burn" value={fine(d.toBurnUsd ?? 0)} sub="From fees earned" />
        <Cell label="Picks read" value={<span className="num">{d.picks.length}</span>} sub={d.picksAt ? `${timeAgo(d.picksAt, now)} ago · ${d.picks.filter((p) => p.wanted).length} qualify` : 'Waiting for the pool finder'} />
      </div>
      {d.positions.length > 0 && (
        <div className="overflow-x-auto px-5 py-4">
          <table className="w-full text-[13px]">
            <thead>
              <tr className="text-left font-mono text-[10.5px] uppercase tracking-[0.08em] text-dim">
                <th className="py-2 font-normal">Pair</th>
                <th className="py-2 font-normal">Range</th>
                <th className="py-2 text-right font-normal">Deposit</th>
                <th className="py-2 text-right font-normal" title="Worth now (or what came back), and the result after gas with its fees in; the Pools page shows the principal, fees aside">
                  Worth · with fees
                </th>
                <th className="hidden py-2 text-right font-normal sm:table-cell">Fees</th>
                <th className="py-2 text-right font-normal">vs holding</th>
                <th className="hidden py-2 pl-4 font-normal md:table-cell">Last</th>
              </tr>
            </thead>
            <tbody>
              {d.positions.map((p) => (
                <PickRow key={p.id} p={p} now={now} />
              ))}
            </tbody>
          </table>
        </div>
      )}
      {d.picks.length > 0 && (
        <div className="border-t border-line px-5 py-4">
          <p className="label mb-2">Stablecoin picks the agent reads</p>
          <ul className="grid gap-x-6 gap-y-1.5 text-[13px] md:grid-cols-2">
            {d.picks.map((p) => (
              <li key={p.pair} className="flex items-center justify-between gap-3">
                <span className="flex items-center gap-1.5">
                  {p.wanted ? <Check className="h-3.5 w-3.5 text-up" aria-label="qualifies" /> : <span className="inline-block h-3.5 w-3.5" />}
                  {p.pair}
                </span>
                <span className="text-muted">
                  {p.verdict} · {p.confidence}
                  {p.label ? ` · ${p.label}` : ''}
                  {p.days ? ` · beat holding ${p.beatHold}/${p.days} days` : ''}
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}
      {d.error && <p className="border-t border-line px-5 py-3 text-[12px] text-dim">Last error: {d.error}</p>}
    </Card>
  )
}

function PickRow({ p, now }: { p: DollarPickRow; now: number }) {
  const last = p.log[0]
  const tx = p.txs[p.txs.length - 1]
  return (
    <tr className="border-t border-line align-top">
      <td className="py-2">
        <span className="font-medium">{p.pair}</span>
        <span className="block text-[12px] text-dim">
          {p.status === 'active' ? `opened ${timeAgo(p.openedAt, now)} ago` : `closed · ${p.exitReason ?? 'by the owner'}`}
          {p.rebalances ? ` · re-centred ${p.rebalances}×` : ''}
        </span>
      </td>
      <td className="py-2">
        {p.lo != null && p.hi != null ? (
          <>
            <span className="num">
              {fmtPrice(p.lo)}–{fmtPrice(p.hi)}
            </span>
            <span className={`block text-[12px] ${p.inRange ? 'text-up' : 'text-muted'}`}>
              {p.price ? `${fmtPrice(p.price)} · ` : ''}
              {p.inRange == null ? 'measuring' : p.inRange ? 'in range' : 'out of range'}
            </span>
          </>
        ) : (
          <span className="text-muted">{p.range}</span>
        )}
      </td>
      <td className="num py-2 text-right">{fmtUsd(p.depositUsd, { compact: false })}</td>
      <td className="py-2 text-right">
        <span className="num">{fmtUsd(p.worthUsd, { compact: false })}</span>
        <span className="block text-[12px]" title={`After gas, fees included. Principal, fees aside: ${p.pnlUsd - p.feesUsd >= 0 ? '+' : '−'}${fine(p.pnlUsd - p.feesUsd)}`}>
          <Signed value={p.pnlUsd} f={fine} /> <span className="text-dim">with fees</span>
        </span>
      </td>
      <td className="num hidden py-2 text-right sm:table-cell">{fine(p.feesUsd)}</td>
      <td className="py-2 text-right">{p.vsHoldUsd == null ? <span className="text-muted">—</span> : <Signed value={p.vsHoldUsd} f={fine} />}</td>
      <td className="hidden max-w-[260px] py-2 pl-4 text-[12px] text-muted md:table-cell">
        {last ? `${timeAgo(last.t, now)} · ${last.text}` : `replayed ${pct(p.edgePct)} a day`}
        {tx && (
          <a className="ml-1 underline underline-offset-2" href={tx} target="_blank" rel="noreferrer">
            {shortAddr(tx.split('/').pop() ?? tx)}
          </a>
        )}
      </td>
    </tr>
  )
}

function Cell({ label, value, sub }: { label: string; value: React.ReactNode; sub: string }) {
  return (
    <div className="bg-card px-5 py-4">
      <p className="label">{label}</p>
      <p className="mt-2 font-display text-[24px] leading-none">{value}</p>
      <p className="mt-2 text-[12px] text-muted">{sub}</p>
    </div>
  )
}
