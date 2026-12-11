import { Fragment, useState } from 'react'
import { Card, ChainBadge, Signed, Tag } from '../components/kit'
import { Empty } from '../components/ui'
import { API } from '../lib/api'
import { fmtUsd, timeAgo } from '../lib/format'
import { usePoolsApi, type ScoutPair, type ScoutsAnswer, type ScoutsChain } from '../lib/pools'

const VERDICT: Record<ScoutPair['verdict'], { label: string; tone: 'up' | 'plain' | 'down' }> = {
  open: { label: 'Open', tone: 'up' },
  watch: { label: 'Watch', tone: 'plain' },
  skip: { label: 'Skip', tone: 'down' },
}

const source = (p: ScoutPair) => {
  if (p.ref.kind === 'none') return 'none'
  const s = [p.ref.base, p.ref.quote].filter((r) => r.kind !== 'stable').map((r) => (r.kind === 'stock' ? `${r.source} stock` : `Binance ${r.source}`))
  return s.join(' · ') || 'dollar'
}

/** Which price the replay itself used: the outside one, as a live quote would, or only the pools'. */
const replayedOn = (p: ScoutPair) => (p.replay ? (p.replay.priced === 'outside' ? 'replayed on it' : 'replayed on pool prices') : '')

/** Which pairs the next prop AMM pools should quote: the scouts' paper replays, per chain. */
export function Scouts() {
  const { data, error } = usePoolsApi<ScoutsAnswer>(`${API}/api/pools/scouts`, 60_000)
  const chains = (data?.scouts ?? []).filter((c): c is ScoutsChain => !('error' in c) || !!c.pairs)
  const ready = chains.filter((c) => c.pairs.length)
  return (
    <Card title="Next pools, chosen by the scouts" right={<span className="label">paper · nothing is sent</span>} className="mt-4" pad={false}>
      <p className="px-5 pb-4 text-[14px] leading-relaxed text-muted">
        The LP agent finds its pools by scanning every pool on the chain and replaying the real swaps. Three scouts do the same for the prop AMM's next pools. For every swap in the last two days, in every pool of a pair, they ask: did this trader pick the cheapest pool there was? Flow that always goes to one pool, whatever it costs, would not come to us either, so only traders who shop by price count. For those: would our quote, a few seconds old as it would be on chain, have been cheaper than what they really paid? If so, a router would have sent the swap to us, and a paper book with $250 of coins fills it. The book is judged against simply holding its coins, after the gas its quotes cost. The spread is chosen on the first day and tested on the second, so a pair is opened only if it made money on a day it was not tuned on. Crypto pairs are replayed on Binance's second-by-second price, as the live quote follows it; stock pairs, for now, on the pools' own prices, which is the cautious case (a quote following the stock market would see moves sooner). All of it assumes routers send us the swaps we would price better, which is the open problem of the first pool. A new pool is still approved by the multisig.
      </p>
      {!ready.length && (
        <div className="px-5 pb-5">
          <Empty title={error ? 'The scouts are not reachable' : 'The scouts are reading the chain'}>
            {error ??
              (chains.find((c) => c.progress)
                ? `Replaying pair ${chains.find((c) => c.progress)!.progress!.done} of ${chains.find((c) => c.progress)!.progress!.total}.`
                : 'They start a few minutes after the server, once the pool finder has read the chain.')}
          </Empty>
        </div>
      )}
      {ready.map((c) => (
        <ChainScouts key={c.chain} c={c} />
      ))}
    </Card>
  )
}

function ChainScouts({ c }: { c: ScoutsChain }) {
  const [open, setOpen] = useState<string | null>(null)
  const byPair = new Map(c.pairs.map((p) => [p.pair, p]))
  return (
    <div className="border-t border-line">
      <div className="flex flex-wrap items-center gap-3 px-5 pt-4">
        <ChainBadge chain={c.chain} />
        <span className="text-[13px] text-muted">
          {c.pairs.length} pairs read{c.updatedAt ? ` · ${timeAgo(c.updatedAt, Date.now())}` : c.progress ? ` · reading ${c.progress.done} of ${c.progress.total}` : ''} · quotes cost about {fmtUsd(c.gasUsdDay, { compact: false })} a day in gas per pool
        </span>
      </div>
      <div className="grid gap-3 px-5 py-4 md:grid-cols-3">
        {c.scouts.map((s) => (
          <div key={s.id} className="rounded-lg border border-line px-4 py-3">
            <div className="text-[15px] text-ink">{s.name}</div>
            <p className="mt-1 text-[13px] leading-snug text-muted">{s.mandate}</p>
            <div className="mt-3 grid gap-1.5">
              {!s.picks.length && <span className="text-[13px] text-muted">Nothing worth a pool yet.</span>}
              {s.picks.map((name) => {
                const p = byPair.get(name)
                const l = p?.replay?.later
                return (
                  <div key={name} className="flex items-center justify-between gap-2 text-[14px]">
                    <span className="text-ink">{name}</span>
                    <span className="flex items-center gap-2">
                      {l && <Signed value={l.pnlUsdDay} />}
                      {p && <Tag tone={VERDICT[p.verdict].tone}>{VERDICT[p.verdict].label}</Tag>}
                    </span>
                  </div>
                )
              })}
            </div>
          </div>
        ))}
      </div>
      <div className="overflow-x-auto">
        <table className="w-full min-w-[960px] text-[14px]">
          <thead>
            <tr className="label text-left">
              <th className="px-5 py-2.5 font-normal">Pair</th>
              <th className="px-3 py-2.5 font-normal">Outside price</th>
              <th className="px-3 py-2.5 text-right font-normal">Volume 24h</th>
              <th className="px-3 py-2.5 text-right font-normal" title="Share of the volume whose trader picked the cheapest pool there was">Shops by price</th>
              <th className="px-3 py-2.5 text-right font-normal" title="What those traders paid on average: fee, price move and the pool's distance from the fair price">They pay</th>
              <th className="px-3 py-2.5 text-right font-normal" title="Our half spread, chosen on the first day">Our spread</th>
              <th className="px-3 py-2.5 text-right font-normal" title="On the second day, the one the spread was not chosen on">Swaps won / day</th>
              <th className="px-3 py-2.5 text-right font-normal" title="Against holding the book's coins, after the quotes' gas, on the second day">Profit / day</th>
              <th className="px-5 py-2.5 font-normal">Verdict</th>
            </tr>
          </thead>
          <tbody>
            {c.pairs.map((p) => {
              const r = p.replay
              const l = r?.later
              const isOpen = open === p.pair
              return (
                <Fragment key={p.pair}>
                  <tr className="cursor-pointer border-t border-line hover:bg-white/[0.02]" onClick={() => setOpen(isOpen ? null : p.pair)}>
                    <td className="px-5 py-2.5 text-ink">{p.pair}</td>
                    <td className="px-3 py-2.5 text-muted">
                      {source(p)}
                      {replayedOn(p) && <div className="text-[12px]">{replayedOn(p)}</div>}
                    </td>
                    <td className="num px-3 py-2.5 text-right">{fmtUsd(p.volume24hUsd)}</td>
                    <td className="num px-3 py-2.5 text-right">{r ? `${r.routedPct.toFixed(0)}%` : '–'}</td>
                    <td className="num px-3 py-2.5 text-right">{r ? `${r.routedPaidBp.toFixed(1)} bp` : '–'}</td>
                    <td className="num px-3 py-2.5 text-right">{r?.chosen ? `${r.chosen.spreadBp} bp` : '–'}</td>
                    <td className="num px-3 py-2.5 text-right">{l ? Math.round(l.fillsDay).toLocaleString() : '–'}</td>
                    <td className="px-3 py-2.5 text-right">{l ? <Signed value={l.pnlUsdDay} /> : '–'}</td>
                    <td className="px-5 py-2.5">
                      <Tag tone={VERDICT[p.verdict].tone}>{VERDICT[p.verdict].label}</Tag>
                    </td>
                  </tr>
                  {isOpen && (
                    <tr className="border-t border-line bg-white/[0.015]">
                      <td colSpan={9} className="whitespace-normal px-5 py-3 text-[13px] leading-relaxed text-muted">
                        <div>{p.reasons.join(' · ')}</div>
                        {l && <div className="mt-2">On the second day: {Math.round(l.fillsDay).toLocaleString()} swaps a day, {l.sharePct.toFixed(2)}% of the volume, {fmtUsd(l.wonUsdDay)} a day traded with us.</div>}
                        {r && r.whole.length > 0 && (
                          <div className="mt-2 flex flex-wrap gap-x-3">
                            <span>Every spread over both days:</span>
                            {r.whole.map((w) => (
                              <span key={w.spreadBp} className="whitespace-nowrap">
                                {w.spreadBp} bp <Signed value={w.pnlUsdDay} /> ({Math.round(w.fillsDay)} swaps)
                              </span>
                            ))}
                          </div>
                        )}
                        <div className="mt-2 flex flex-wrap gap-x-3">
                          <span>Pools read:</span>
                          {p.pools.map((x) => (
                            <span key={x.id} className="whitespace-nowrap">
                              {x.kind} {x.feeBp} bp{x.dynamic ? ' (dynamic)' : ''}, {fmtUsd(x.volume24hUsd)} a day
                            </span>
                          ))}
                        </div>
                      </td>
                    </tr>
                  )}
                </Fragment>
              )
            })}
          </tbody>
        </table>
      </div>
    </div>
  )
}
