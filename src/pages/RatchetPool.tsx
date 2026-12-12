// $RATCHET's own pool: the treasury's market making there, the pool's real price and trading, and
// deposits from a visitor's wallet (src/components/RatchetDeposit.tsx).
import { ArrowLeft, CandlestickChart, Copy, LineChart as LineIcon } from 'lucide-react'
import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { Link } from 'react-router-dom'
import { CandleChart, type ChartMode } from '../components/CandleChart'
import { Card, ChainBadge, Signed, Tag, aprText, copy } from '../components/kit'
import { RatchetDeposit, RatchetPositions, RatchetRisks } from '../components/RatchetDeposit'
import { POSITION_NFT, useRatchetLp } from '../components/RatchetLpCard'
import { TokenArt } from '../components/TokenArt'
import { API } from '../lib/api'
import { getChain } from '../lib/chains'
import { fmtDateTime, fmtNum, fmtPct, fmtUsd, shortAddr, timeAgo } from '../lib/format'
import { usePoolsApi, type CandlesAnswer, type PoolRow } from '../lib/pools'
import { rlpPrincipal, rlpVsHold } from '../lib/figures'
import { RATCHET_POOL } from '../lib/reviewedPools'
import { useWorld } from '../lib/store'
import { DAY, HOUR, type PricePoint } from '../lib/world'

const P = RATCHET_POOL
const CHAIN = getChain(P.chain)
const INTERVALS = [
  { ms: 15 * 60_000, label: '15m' },
  { ms: HOUR, label: '1h' },
  { ms: 4 * HOUR, label: '4h' },
]
/** The launch hour took $RATCHET from about $2 to $50 per million: the charts start after it, so
 *  it does not flatten everything since. */
const CHART_START = P.createdAt + HOUR

const perM = (usdPerToken: number) => `$${(usdPerToken * 1e6).toFixed(usdPerToken * 1e6 >= 100 ? 0 : 2)}`
const axisPerM = (usdPerToken: number) => `${perM(usdPerToken)}/M`

function Row({ k, children }: { k: string; children: ReactNode }) {
  return (
    <div className="flex items-baseline justify-between gap-4 border-t border-line py-2.5 text-[14px] first:border-t-0">
      <span className="text-muted">{k}</span>
      <span className="num text-right">{children}</span>
    </div>
  )
}

/** Server candles as price points for CandleChart, which buckets them again on the same interval. */
function toPoints(list: NonNullable<CandlesAnswer['candles']>): PricePoint[] {
  const out: PricePoint[] = []
  for (const c of list) {
    out.push({ t: c.t, p: c.o, v: 0 }, { t: c.t + 1, p: c.h, v: 0 }, { t: c.t + 2, p: c.l, v: 0 }, { t: c.t + 3, p: c.c, v: c.v })
  }
  return out
}

export function RatchetPool() {
  const { w } = useWorld()
  const now = w.now || Date.now()
  const view = useRatchetLp(true)
  const p = view?.position ?? null
  const pool = usePoolsApi<PoolRow | null>(`${API}/api/pools/pool?chain=${P.chain}&id=${P.id}`, 30_000)
  const [iv, setIv] = useState(HOUR)
  const [mode, setMode] = useState<ChartMode>('candles')
  const candles = usePoolsApi<CandlesAnswer>(`${API}/api/pools/candles?chain=${P.chain}&id=${P.id}&interval=${iv / 1000}`, 15_000)
  const row = pool.data ?? null
  const live = w.live?.chains?.find((c) => c.chain === P.chain) ?? (w.live?.chain === P.chain ? w.live : undefined)
  const ethUsd = row?.token0.usd ?? (live?.ethUsd || null)
  const list = candles.data?.status === 'ready' ? (candles.data.candles ?? []) : []
  // the chart starts on the first whole bucket after the launch hour: a bucket that holds any of it
  // would carry the launch spike and flatten everything after it
  const chartStart = Math.ceil(CHART_START / iv) * iv
  const history = useMemo(() => toPoints(list.filter((c) => c.t >= chartStart)), [list, chartStart])
  const last = list.length ? list[list.length - 1].c : null
  const priceUsd = last ?? (p?.pricePerM ? p.pricePerM / 1e6 : (row?.token1.usd ?? null))

  // the dollar price's change over a day, from the swaps on the server (the same whichever interval
  // the chart shows; the pool's own price is RATCHET per WETH and moves the other way). Kept while
  // another interval loads. A pool younger than a day is measured from its launch.
  const [change, setChange] = useState<{ pct: number; since: boolean } | null>(null)
  const c24 = candles.data?.status === 'ready' ? candles.data.change24h : undefined
  useEffect(() => {
    if (c24) setChange({ pct: c24.pct, since: c24.since || Date.now() - P.createdAt < DAY })
  }, [c24])

  const active = p?.status === 'active'
  const inRange = active && p?.inRange === true
  const held = p ? (p.closedAt ?? now) - p.openedAt : 0
  const owed = active ? (p?.owedUsd ?? 0) : 0
  // after gas, fees aside; the ETH put in is counted before the opening's buy of $RATCHET, so that
  // buy's cost (the pool fee, the launchpad's cut and the price it moved) is inside
  const principal = p ? rlpPrincipal(p) : 0
  const entry = p?.entryCostUsd ?? null
  // against holding the coins it bought at the opening, fees aside, after gas and that buy
  const vsHold = p ? rlpVsHold(p) : null
  const after = `after gas${entry !== null ? ` and the ${fmtUsd(entry, { compact: false })} opening buy` : ''}`
  // holding is valued at today's prices, so the buy's cost is too: the $RATCHET it did not get, at today's price
  const entryNow = p?.entryCostNowUsd ?? null
  const afterNow = `after gas${entryNow !== null ? ` and the opening buy (${fmtUsd(entryNow, { compact: false })} at today's $RATCHET price)` : entry !== null ? ` and the ${fmtUsd(entry, { compact: false })} opening buy` : ''}`
  const apr = p && p.depositUsd > 0 ? (p.feesUsd / p.depositUsd) * ((365 * DAY) / Math.max(HOUR, held)) : 0
  const band = p && active && p.loPerM && p.hiPerM ? { lo: p.loPerM / 1e6, hi: p.hiPerM / 1e6, label: 'OUR RANGE' } : undefined
  const scrollToDeposit = () => document.getElementById('deposit')?.scrollIntoView({ behavior: 'smooth', block: 'start' })
  const dash = '—'

  return (
    <div className="pt-6">
      <Link to="/pools" className="label inline-flex items-center gap-1.5 hover:!text-ink">
        <ArrowLeft size={13} /> All pools
      </Link>

      <header className="mt-5 flex flex-col gap-5 md:flex-row md:items-end md:justify-between">
        <div className="flex items-center gap-4">
          <TokenArt seed={7} ticker="RATCHET" className="h-12 w-12 shrink-0 rounded-2xl sm:h-16 sm:w-16" />
          <div className="min-w-0">
            <h1 className="font-display text-[36px] leading-none sm:text-[56px]">
              $RATCHET
              <span className="text-dim">/ETH</span>
            </h1>
            <div className="mt-2 flex flex-wrap items-center gap-2">
              <ChainBadge chain={P.chain} />
              <span className="text-dim">·</span>
              <span className="font-mono text-[11px] uppercase tracking-[0.06em] text-muted">Uniswap v4 · {P.fee / 1e4}% fee</span>
              <Tag tone="accent" title="The treasury provides both sides of this pool; its fees buy and burn $RATCHET">
                Treasury market making
              </Tag>
              {p ? active ? inRange ? <Tag tone="up">In range</Tag> : <Tag tone="down">Out of range</Tag> : <Tag>Closed</Tag> : null}
            </div>
          </div>
        </div>
        <div className="flex flex-wrap gap-2">
          <button className="btn btn-primary !min-h-[36px] px-4 text-[12px]" onClick={scrollToDeposit}>
            Add liquidity yourself →
          </button>
          <button className="chip !min-h-[36px]" onClick={() => copy(P.currency1, 'Token address')}>
            Token {shortAddr(P.currency1)} <Copy size={12} />
          </button>
          <button className="chip !min-h-[36px]" onClick={() => copy(P.id, 'Pool id')}>
            Pool {shortAddr(P.id)} <Copy size={12} />
          </button>
        </div>
      </header>

      <section className="mt-6 grid grid-cols-2 gap-3 md:grid-cols-3 lg:grid-cols-6">
        {[
          { k: 'Deposited', v: p ? fmtUsd(p.depositUsd) : dash, s: p ? `${timeAgo(p.openedAt, now)} ago, from the treasury` : 'no position yet' },
          { k: active || !p ? 'Value now' : 'Returned', v: p ? fmtUsd(p.worthUsd - owed) : dash, s: !p ? '' : active ? 'in the range and beside it, fees aside' : `closed ${timeAgo(p.closedAt ?? now, now)} ago` },
          { k: 'Principal', v: p ? <Signed value={principal} /> : dash, s: p ? `${fmtPct(principal / Math.max(1e-9, p.depositUsd), 2)} ${after}` : '' },
          { k: 'Fees → burn', v: p ? <span className="text-accent">{fmtUsd(p.feesUsd)}</span> : dash, s: p ? `${fmtUsd(owed, { compact: false })} waiting for the next collection` : '' },
          { k: 'Fee APR', v: p ? aprText(apr) : dash, s: p ? `over ${held < DAY ? `${Math.max(1, Math.round(held / HOUR))}h` : `${(held / DAY).toFixed(1)} days`}` : '' },
          { k: 'vs holding', v: vsHold !== null ? <Signed value={vsHold} /> : dash, s: `the coins it bought, fees aside, ${afterNow}` },
        ].map((x) => (
          <div key={x.k} className="panel px-4 py-3.5">
            <p className="label">{x.k}</p>
            <p className="num mt-2 font-display text-[28px] leading-none">{x.v}</p>
            <p className="mt-1.5 text-[12px] text-dim">{x.s || ' '}</p>
          </div>
        ))}
      </section>

      <Card
        className="mt-3"
        title={`RATCHET price · ${priceUsd ? `${perM(priceUsd)} per million` : dash}`}
        right={
          <div className="flex shrink-0 items-center gap-1.5">
            {INTERVALS.map((i) => (
              <button key={i.ms} className="chip !min-h-[30px] !px-2.5" aria-pressed={iv === i.ms} onClick={() => setIv(i.ms)}>
                {i.label}
              </button>
            ))}
            <button className="chip !min-h-[30px] !px-2.5" onClick={() => setMode((m) => (m === 'candles' ? 'line' : 'candles'))} aria-label={mode === 'candles' ? 'Show line chart' : 'Show candles'}>
              {mode === 'candles' ? <LineIcon size={13} /> : <CandlestickChart size={13} />}
            </button>
          </div>
        }
      >
        {history.length ? (
          <CandleChart history={history} start={chartStart} interval={iv} now={Date.now()} mode={mode} band={band} fmt={axisPerM} label="RATCHET price per million" />
        ) : (
          <div className="flex h-[340px] items-center justify-center text-center text-[14px] text-muted sm:h-[380px]">
            {candles.data?.status === 'error' ? `The chart is not available: ${candles.data.error}` : candles.error ? `The chart is not available: ${candles.error}` : 'Reading this pool’s swaps from the chain…'}
          </div>
        )}
        <p className="mt-2 text-[12px] text-dim">
          Dollars per million $RATCHET, from every swap in this pool. {band ? 'Shaded: the range the treasury’s liquidity covers; it earns fees only while the price is inside it. ' : ''}Volume bars are this pool’s. The launch hour is left out (the first four hours on the 4h chart) so its spike does not flatten the rest.
        </p>
      </Card>

      <div className="mt-3 grid gap-3 lg:grid-cols-[1.4fr_1fr]">
        <div className="space-y-3">
          <Card title="How the treasury makes this market" right={p ? <span className="label">{fmtDateTime(p.openedAt)}</span> : undefined}>
            <p className="text-[15px] leading-relaxed">
              The treasury puts ETH into $RATCHET’s own launch pool: it buys the $RATCHET half in the pool and holds both coins in a range of ±{view?.widthPct ?? 30}% around the price, so buyers and sellers find liquidity near the price. When the price leaves the range it sets it again next to the price, on one side and without selling: after {view?.recentreMin ?? 30} minutes the first time, then after waits of 4 and 12 times that while the price keeps running, and never more than {view?.recentresPerDay ?? 4} times in 24 hours, so following the price cannot run up the gas. Every {view?.collectHours ?? 4} hours it collects the fees: the $RATCHET part is burned at once, and the ETH part is set aside in the buyback vault within the hour, so it burns with the next $RATCHET buyback.
              {entry !== null && p ? ` Its opening bought the $RATCHET half in this pool, which cost ${fmtUsd(entry, { compact: false })} (${(p.entryCostPct ?? 0).toFixed(2)}%) against the pool's price: the ${P.fee / 1e4}% fee, the launchpad's cut and the price it moved. The principal and the comparison with holding count it.` : ''}
            </p>
            {view?.reason ? <p className="mt-3 text-[13px] text-muted">Now: {view.reason}</p> : null}
            {!view && <p className="mt-3 text-[13px] text-muted">Waiting for the treasury’s figures.</p>}
          </Card>

          <Card title="Activity" collapsible>
            {p?.log?.length ? (
              <ol className="relative ml-2 border-l border-line-2">
                {p.log.map((e, k) => (
                  <li key={k} className="relative pb-4 pl-5 last:pb-0">
                    <span className={`absolute -left-[5px] top-1.5 h-2.5 w-2.5 rounded-full ${/collect/i.test(e.text) ? 'bg-accent' : /fail|closed|clos/i.test(e.text) ? 'bg-down' : 'bg-up'}`} aria-hidden="true" />
                    <p className="label !text-dim">{fmtDateTime(e.t)}</p>
                    <p className="mt-1 text-[14px] leading-relaxed">{e.text}</p>
                    {e.tx && (
                      <a href={`${CHAIN.explorer}/tx/${e.tx}`} target="_blank" rel="noreferrer" className="label mt-1 inline-block underline underline-offset-4">
                        View transaction
                      </a>
                    )}
                  </li>
                ))}
              </ol>
            ) : (
              <p className="text-[14px] text-muted">Nothing yet.</p>
            )}
            {p?.txs?.length ? (
              <div className="mt-4 border-t border-line pt-3">
                <p className="label">Latest transactions</p>
                <ul className="mt-2 flex flex-wrap gap-x-4 gap-y-1">
                  {p.txs.map((u) => (
                    <li key={u}>
                      <a href={u} target="_blank" rel="noreferrer" className="font-mono text-[12px] text-dim underline underline-offset-2 hover:text-ink">
                        {shortAddr(u.split('/').pop() ?? u)}
                      </a>
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
          </Card>
        </div>

        <div className="space-y-3">
          <Card title="Pool, last 24 hours">
            {row ? (
              <>
                <Row k="Volume">{row.volume24hUsd === null ? dash : fmtUsd(row.volume24hUsd)}</Row>
                <Row k="Fees to liquidity providers">{row.fees24hUsd === null ? dash : fmtUsd(row.fees24hUsd)}</Row>
                <Row k="Swaps">{fmtNum(row.swaps24h, 0)}</Row>
                <Row k="Liquidity within 2% of the price">{row.depth2pctUsd === null ? dash : fmtUsd(row.depth2pctUsd)}</Row>
                <Row k={change?.since ? '$RATCHET price since launch' : '$RATCHET price, 24h'}>{change ? <span className={change.pct >= 0 ? 'text-up' : 'text-down'}>{fmtPct(change.pct)}</span> : dash}</Row>
                <Row k="High to low">{row.range24hPct === null ? dash : `${fmtNum(row.range24hPct, 0)}%`}</Row>
              </>
            ) : (
              <p className="text-[14px] text-muted">{pool.loading ? 'Loading…' : 'The pool finder has no trading for this pool in the last 24 hours.'}</p>
            )}
          </Card>

          <Card title="Pool">
            <Row k="Pair">WETH/RATCHET, paid in plain ETH</Row>
            <Row k="Venue">
              {CHAIN.name} · Uniswap v4 · {P.fee / 1e4}%
            </Row>
            <Row k="Launchpad’s cut">{P.hookCutPct}% of each swap’s output</Row>
            <Row k="Hook">
              <a href={`${CHAIN.explorer}/address/${P.hooks}`} target="_blank" rel="noreferrer" className="underline underline-offset-2" title="QHooks launchpad hook, reviewed: no owner, no pause, no upgrade, no liquidity callbacks">
                QHooks {shortAddr(P.hooks)}
              </a>
            </Row>
            <Row k="Launched">{new Date(P.createdAt).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })}</Row>
            <Row k="Token">
              <a href={`${CHAIN.explorer}/token/${P.currency1}`} target="_blank" rel="noreferrer" className="underline underline-offset-2">
                {shortAddr(P.currency1)}
              </a>
            </Row>
          </Card>

          <Card title="Treasury position">
            {p ? (
              <>
                <Row k="Range">{p.loPerM && p.hiPerM ? `${perM(p.loPerM / 1e6)} – ${perM(p.hiPerM / 1e6)} per million` : dash}</Row>
                <Row k="Price">{p.pricePerM ? `${perM(p.pricePerM / 1e6)} per million` : dash}</Row>
                <Row k="In range">{active ? (inRange ? 'yes' : 'no') : dash}</Row>
                <Row k="Holds">{p.eth != null && p.ratchet != null ? `${fmtNum(p.eth, 4)} ETH + ${fmtNum(p.ratchet, 0)} $RATCHET` : dash}</Row>
                <Row k="$RATCHET burned from its fees">{fmtNum(p.burnedRatchet ?? 0, 0)}</Row>
                {view?.toBurnUsd !== undefined && (
                  <Row k="ETH fees set aside for the burn">
                    {view.toBurnUsd >= 0.005 ? fmtUsd(view.toBurnUsd, { compact: false }) : 'none yet'}
                    {(view.ethFeesWaitingUsd ?? 0) >= 0.005 ? ` · ${fmtUsd(view.ethFeesWaitingUsd ?? 0, { compact: false })} waiting` : ''}
                  </Row>
                )}
                {entry !== null && (
                  <Row k="Opening buy of $RATCHET">
                    {p.entryTx ? (
                      <a href={`${CHAIN.explorer}/tx/${p.entryTx}`} target="_blank" rel="noreferrer" className="underline underline-offset-2">
                        {fmtUsd(entry, { compact: false })} ({(p.entryCostPct ?? 0).toFixed(2)}%)
                      </a>
                    ) : (
                      `${fmtUsd(entry, { compact: false })} (${(p.entryCostPct ?? 0).toFixed(2)}%)`
                    )}
                    {entryNow !== null && Math.abs(entryNow - entry) >= 0.005 ? ` · ${fmtUsd(entryNow, { compact: false })} at today's price` : ''}
                  </Row>
                )}
                <Row k="Re-centred">{p.rebalances ?? 0}×</Row>
                <Row k="Gas so far">{fmtUsd(p.gasUsd, { compact: false })}</Row>
                <Row k="Position NFT">
                  {p.tokenId ? (
                    <a href={`${POSITION_NFT}${p.tokenId}`} target="_blank" rel="noreferrer" className="underline underline-offset-2">
                      #{p.tokenId}
                    </a>
                  ) : (
                    dash
                  )}
                </Row>
              </>
            ) : (
              <p className="text-[14px] text-muted">{view ? 'The treasury has no position here right now.' : 'Waiting for the treasury’s figures.'}</p>
            )}
          </Card>
        </div>
      </div>

      <section id="deposit" className="scroll-mt-24 pt-12">
        <h2 className="font-display text-[34px] leading-none sm:text-[44px]">Provide liquidity with your wallet</h2>
        <p className="mt-3 max-w-[720px] text-[15px] leading-relaxed text-muted">
          Put ETH into this pool beside the treasury and earn the 3% fee on the trades that pass through your range. You pay in plain ETH; the site buys the $RATCHET half for you, and you can collect fees or withdraw at any time. This pool’s hook was reviewed one by one before deposits were turned on here; it is the only pool with a hook that takes deposits on this site.
        </p>
        <div className="mt-6 grid gap-3 lg:grid-cols-[1.2fr_1fr]">
          <div className="space-y-3">
            <Card title="Before you deposit">
              <RatchetRisks depthUsd={row?.depth2pctUsd ?? null} />
            </Card>
            <RatchetDeposit ethUsd={ethUsd} tick={row?.tick ?? null} treasury={p && active && p.tickLower != null && p.tickUpper != null ? { tickLower: p.tickLower, tickUpper: p.tickUpper } : null} depthUsd={row?.depth2pctUsd ?? null} />
          </div>
          <div>
            <RatchetPositions ethUsd={ethUsd} />
          </div>
        </div>
        <p className="mt-4 text-[12px] leading-relaxed text-dim">Past results are not a promise; nothing here is advice. Fees are earned only while the price is inside your range.</p>
      </section>
    </div>
  )
}
