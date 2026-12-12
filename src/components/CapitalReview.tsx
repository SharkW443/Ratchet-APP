import { Card, Tag } from './kit'
import { fmtUsd } from '../lib/format'
import { REVIEW, REVIEW_AT, type ReviewLine } from '../lib/capitalReview'

const HOUR = 3_600_000
/** Under this a position's fees a day are too early to rate. */
const RATE_AFTER = 6 * HOUR

export interface ReviewRow {
  key: string
  name: string
  strategy: string
  sizeUsd: number
  feesUsd: number
  openedAt: number
  pnlPct: number
}

type Flag = { tone: 'up' | 'down' | 'plain'; text: string; why: string }

/** Fees a day since it opened, and that as a yearly rate on the money in it; null while too new. */
function rate(r: ReviewRow, now: number) {
  const age = now - r.openedAt
  if (age < RATE_AFTER) return null
  const perDay = r.feesUsd / (age / (24 * HOUR))
  return { perDay, yearly: r.sizeUsd > 0 ? (perDay * 365) / r.sizeUsd : 0 }
}

/** Low yield for its size: it holds more than an even share of the money in positions and its fee
 *  rate is in the bottom third of the rated positions. Earning well: a fee rate of 100% a year or more. */
export function flags(rows: ReviewRow[], now: number): Record<string, Flag> {
  const rated = rows.map((r) => ({ r, k: rate(r, now) })).filter((x) => x.k) as { r: ReviewRow; k: { perDay: number; yearly: number } }[]
  const total = rows.reduce((s, r) => s + r.sizeUsd, 0)
  const even = rows.length ? total / rows.length : 0
  const sorted = [...rated].sort((a, b) => a.k.yearly - b.k.yearly)
  const bottom = new Set(sorted.slice(0, Math.max(1, Math.floor(sorted.length / 3))).map((x) => x.r.key))
  const out: Record<string, Flag> = {}
  for (const r of rows) {
    const k = rated.find((x) => x.r.key === r.key)?.k
    if (!k) out[r.key] = { tone: 'plain', text: 'Too new', why: 'Open under 6 hours: too early to rate its fees.' }
    else if (r.sizeUsd > even && bottom.has(r.key)) out[r.key] = { tone: 'down', text: 'Low yield for its size', why: 'It holds more than an even share of the money in positions, and its fee rate is in the bottom third.' }
    else if (k.yearly >= 1) out[r.key] = { tone: 'up', text: 'Earning well', why: 'Its fees run at 100% a year or more of the money in it.' }
    else out[r.key] = { tone: 'plain', text: 'Fair', why: 'Neither among the lowest fee rates for its size nor above 100% a year.' }
  }
  return out
}

const pct = (x: number) => `${x > 0.0005 ? '+' : x < -0.0005 ? '−' : ''}${Math.abs(x * 100) >= 100 ? Math.round(Math.abs(x * 100)).toLocaleString('en-US') : Math.abs(x * 100).toFixed(1)}%`
const yearly = (x: number) => `${Math.round(x * 100).toLocaleString('en-US')}%`
const usd = (x: number) => fmtUsd(x, { compact: false })
const signed = (x: number) => (x < 0 ? `−${usd(-x)}` : `+${usd(x)}`)

const VERDICT: Record<ReviewLine['verdict'], { tone: 'up' | 'down' | 'plain' | 'accent'; text: string }> = {
  keep: { tone: 'plain', text: 'Keep' },
  add: { tone: 'up', text: 'Add to it' },
  reduce: { tone: 'down', text: 'Reduce' },
  close: { tone: 'down', text: 'Close if it stays negative' },
  deploy: { tone: 'accent', text: 'Put to work' },
}

/** Is the money in the right pools? The open positions by the money in them, with the fees each made
 *  a day since it opened, beside the treasury's idle money; then the agent's dated review. */
export function CapitalReview({ rows, idleUsd, now }: { rows: ReviewRow[]; idleUsd: number; now: number }) {
  const sorted = [...rows].sort((a, b) => b.sizeUsd - a.sizeUsd)
  const f = flags(rows, now)
  const total = rows.reduce((s, r) => s + r.sizeUsd, 0) + Math.max(0, idleUsd)
  const share = (x: number) => (total > 0 ? `${Math.round((x / total) * 100)}%` : '—')
  return (
    <Card id="review" title="Is the money in the right pools?" className="mt-10" pad={false}>
      <p className="px-5 pt-4 text-[13px] leading-relaxed text-muted">
        Live: each open position by the money in it, the fees it made a day since it opened, and that as a yearly rate on its money. A position is flagged <span className="text-down">low yield for its size</span> when it holds more than an even share of the money in positions and its fee rate is in the bottom third. Fees are the earnings only: the result column is the principal's change, fees aside.
      </p>
      <div className="mt-3 max-w-full overflow-x-auto">
        <table className="w-full min-w-[760px] text-left text-[13px]">
          <thead>
            <tr className="label border-y border-white/[0.06] !text-[10px]">
              <th className="px-5 py-2 font-normal">Position</th>
              <th className="px-3 py-2 text-right font-normal">Money in it</th>
              <th className="px-3 py-2 text-right font-normal">Share</th>
              <th className="px-3 py-2 text-right font-normal">Fees a day</th>
              <th className="px-3 py-2 text-right font-normal">Fee rate a year</th>
              <th className="px-3 py-2 text-right font-normal">Result</th>
              <th className="px-5 py-2 font-normal">Verdict</th>
            </tr>
          </thead>
          <tbody>
            {sorted.map((r) => {
              const k = rate(r, now)
              const flag = f[r.key]
              return (
                <tr key={r.key} className="border-b border-white/[0.04]">
                  <td className="px-5 py-2.5">
                    <span className="block font-semibold">{r.name}</span>
                    <span className="block font-mono text-[10px] uppercase tracking-[0.08em] text-dim">{r.strategy}</span>
                  </td>
                  <td className="num px-3 py-2.5 text-right">{usd(r.sizeUsd)}</td>
                  <td className="num px-3 py-2.5 text-right text-muted">{share(r.sizeUsd)}</td>
                  <td className="num px-3 py-2.5 text-right text-up">{k ? usd(k.perDay) : <span className="text-dim">{usd(r.feesUsd)} so far</span>}</td>
                  <td className="num px-3 py-2.5 text-right">{k ? yearly(k.yearly) : '—'}</td>
                  <td className={`num px-3 py-2.5 text-right ${r.pnlPct > 0.0005 ? 'text-up' : r.pnlPct < -0.0005 ? 'text-down' : 'text-muted'}`}>{pct(r.pnlPct)}</td>
                  <td className="px-5 py-2.5">
                    <Tag tone={flag.tone} title={flag.why}>
                      {flag.text}
                    </Tag>
                  </td>
                </tr>
              )
            })}
            <tr className="border-b border-white/[0.04]">
              <td className="px-5 py-2.5">
                <span className="block font-semibold">Idle in the treasury</span>
                <span className="block font-mono text-[10px] uppercase tracking-[0.08em] text-dim">Not in any pool</span>
              </td>
              <td className="num px-3 py-2.5 text-right">{usd(idleUsd)}</td>
              <td className="num px-3 py-2.5 text-right text-muted">{share(idleUsd)}</td>
              <td className="num px-3 py-2.5 text-right text-dim">$0.00</td>
              <td className="num px-3 py-2.5 text-right text-dim">0%</td>
              <td className="num px-3 py-2.5 text-right text-dim">—</td>
              <td className="px-5 py-2.5">
                <Tag tone="down" title="Money that is in no pool earns no fees. Part of it stays as gas.">
                  Earns nothing
                </Tag>
              </td>
            </tr>
          </tbody>
        </table>
      </div>

      <div className="border-t border-white/[0.06] px-5 pb-5 pt-5">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h3 className="text-[15px] font-semibold">The agent's review</h3>
          <span className="label !text-[10px]">{new Date(REVIEW_AT).toISOString().slice(0, 16).replace('T', ' ')} UTC · a snapshot, not updated live</span>
        </div>
        <p className="mt-2 text-[13px] leading-relaxed text-muted">
          Each pool's recent real swaps replayed at the position's own size, in dollars a day: fees earned, gas and impermanent loss apart, then the net, and the net again at a tenth of the volume. Replays of a few days of swaps are estimates, not promises; a meme coin's next week can look nothing like its last.
        </p>
        <div className="mt-4 grid grid-cols-1 gap-3 lg:grid-cols-2">
          {REVIEW.map((x) => {
            const v = VERDICT[x.verdict]
            return (
              <div key={x.name} className="min-w-0 rounded-[12px] border border-white/[0.06] bg-black/30 p-4">
                <div className="flex flex-wrap items-start justify-between gap-x-3 gap-y-2">
                  <span className="min-w-0 break-words">
                    <span className="block font-semibold">{x.name}</span>
                    <span className="block font-mono text-[10px] uppercase tracking-[0.08em] text-dim">
                      {x.where} · {usd(x.inUsd)}
                    </span>
                  </span>
                  <Tag tone={v.tone}>{v.text}</Tag>
                </div>
                {x.replay && (
                  <div className="mt-3 grid grid-cols-3 gap-2 font-mono text-[11px] sm:grid-cols-5">
                    {(
                      [
                        ['Fees', `+${usd(x.replay.feesUsd)}`, 'text-up'],
                        ['Gas', x.replay.gasUsd < 0.01 ? 'under $0.01' : `−${usd(x.replay.gasUsd)}`, 'text-muted'],
                        ['IL', `−${usd(x.replay.ilUsd)}`, 'text-muted'],
                        ['Net a day', signed(x.replay.netUsd), x.replay.netUsd >= 0 ? 'text-up' : 'text-down'],
                        ['At 1/10 volume', signed(x.replay.net10xLowerUsd), x.replay.net10xLowerUsd >= 0 ? 'text-up' : 'text-down'],
                      ] as const
                    ).map(([k, val, c]) => (
                      <span key={k}>
                        <span className="label block !text-[9px]">{k}</span>
                        <span className={`num ${c}`}>{val}</span>
                      </span>
                    ))}
                  </div>
                )}
                {x.replay && (
                  <p className="mt-1 font-mono text-[10px] text-dim">
                    {yearly((x.replay.netUsd * 365) / x.inUsd)} a year net, {yearly((x.replay.net10xLowerUsd * 365) / x.inUsd)} at a tenth of the volume
                  </p>
                )}
                <p className="mt-2 text-[12.5px] leading-relaxed text-muted">{x.text}</p>
              </div>
            )
          })}
        </div>
      </div>
    </Card>
  )
}
