import { ArrowLeft, ShieldAlert, ShieldCheck } from 'lucide-react'
import { useState } from 'react'
import { Link, useParams } from 'react-router-dom'
import { Card, ChainBadge, PageHead, Stat, Tag, copy } from '../components/kit'
import { Empty } from '../components/ui'
import { getChain, type ChainId } from '../lib/chains'
import { fmtNum, fmtUsd, shortAddr } from '../lib/format'
import { feeLabel, pct, poolName, signedPct, usePoolsApi, type PoolRow, type StrategyAnswer, type Summary } from '../lib/pools'
import { AddLiquidity, MyPositions } from '../components/AddLiquidity'
import { API } from '../lib/api'
import { reviewedPool } from '../lib/reviewedPools'

const DAYS = [3, 7] as const

export function PoolReport() {
  const { chain = '', id = '' } = useParams()
  const [days, setDays] = useState<number>(7)
  const [usd, setUsd] = useState(1000)
  const [usdText, setUsdText] = useState('1000')
  const pool = usePoolsApi<PoolRow | null>(`${API}/api/pools/pool?chain=${chain}&id=${id}`, 30_000)
  const strat = usePoolsApi<StrategyAnswer>(`${API}/api/pools/strategy?chain=${chain}&id=${id}&days=${days}&usd=${usd}`, 2_500, (a) => a.status === 'loading')
  const p = pool.data ?? strat.data?.pool ?? null
  const c = (['robinhood', 'elysium'] as string[]).includes(chain) ? getChain(chain as ChainId) : null

  if (!c) return <div className="pt-10"><Empty title="Unknown chain" /></div>
  if (!p) {
    return (
      <div className="pt-10">
        <BackLink />
        <Empty title={pool.loading ? 'Loading the pool…' : 'Pool not found'}>{pool.loading ? '' : pool.error ?? 'Only pools that traded in the last 24 hours are indexed.'}</Empty>
      </div>
    )
  }
  const a = strat.data
  const r = a?.report
  const best = r?.best
  // a pool with a reviewed hook has its own page, which takes deposits in plain ETH
  const own = reviewedPool(p.chain, p.id, p.hooks)

  return (
    <div>
      <BackLink />
      <PageHead eyebrow={`Explore / ${c.name}`} title={poolName(p)}>
        <span className="flex flex-wrap items-center gap-2">
          <ChainBadge chain={c.id} />
          <Tag>Uniswap {p.kind}</Tag>
          <Tag>{feeLabel(p)}</Tag>
          {p.hooks ? <Tag tone="down" title={`Hook contract ${p.hooks}: it runs its own code on every swap`}>Hook {shortAddr(p.hooks)}</Tag> : <Tag tone="up">No hook</Tag>}
        </span>
        <span className="mt-3 flex flex-wrap gap-x-5 gap-y-1 text-[13px]">
          <TokenLine t={p.token0} ok={p.verified0} explorer={c.explorer} />
          <TokenLine t={p.token1} ok={p.verified1} explorer={c.explorer} />
          <button className="text-dim hover:text-ink" onClick={() => copy(p.id, p.kind === 'v4' ? 'Pool id' : 'Pool address')}>
            {p.kind === 'v4' ? 'Pool id' : 'Pool'} {shortAddr(p.id)}
          </button>
        </span>
      </PageHead>

      {own ? (
        <div className="mb-5 rounded-xl border border-accent/40 bg-accent/[0.06] px-4 py-3 text-[13px]">
          <p className="font-medium text-accent">This pool has its own page</p>
          <p className="mt-1 text-muted">
            Its hook was reviewed and deposits are on, paid in plain ETH, with the risks spelled out first.{' '}
            <Link to={own.page} className="text-ink underline underline-offset-2">
              Open the pool page and deposit →
            </Link>
          </p>
        </div>
      ) : null}

      {p.flags?.length ? (
        <div className="mb-5 rounded-xl border border-down/40 bg-down/10 px-4 py-3 text-[13px]" role="alert">
          <p className="font-medium text-down">This pool shows warning signs</p>
          <p className="mt-1 text-muted">
            {p.flags.map((f) => f[0].toUpperCase() + f.slice(1)).join('. ')}.{' '}
            {own
              ? `This pool was reviewed one by one: the ${(own.fee / 10_000).toFixed(0)}% fee is set by design, the depth near the price is thin, and the treasury provides liquidity here itself.`
              : 'Pools like this are often set up to trap deposits or fake their volume: check both token addresses before you trade or add liquidity.'}
          </p>
        </div>
      ) : null}

      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Stat label="Price" value={fmtNum(p.price, p.price >= 1000 ? 2 : 4)} sub={`${p.token1.symbol} per ${p.token0.symbol}`} />
        <Stat label="Volume 24h" value={p.volume24hUsd === null ? '–' : fmtUsd(p.volume24hUsd)} sub={`${fmtNum(p.swaps24h, 0)} swaps`} />
        <Stat label="Fees 24h" value={p.fees24hUsd === null ? '–' : fmtUsd(p.fees24hUsd)} sub="paid to liquidity providers" accent />
        <Stat label="Depth ±2%" value={p.depth2pctUsd === null ? '–' : fmtUsd(p.depth2pctUsd)} sub={`price moved ${pct(p.range24hPct, 1)} high to low today`} />
      </div>

      <div className="mt-8 flex flex-wrap items-end gap-3">
        <div className="flex gap-2" role="group" aria-label="History replayed">
          {DAYS.map((d) => (
            <button key={d} className="chip" aria-pressed={days === d} onClick={() => setDays(d)}>
              Last {d} days
            </button>
          ))}
        </div>
        <form
          className="flex items-end gap-2"
          onSubmit={(e) => {
            e.preventDefault()
            const n = Number(usdText.replace(/[$,\s]/g, ''))
            if (n >= 10 && n <= 1_000_000) setUsd(Math.round(n))
          }}
        >
          <label>
            <span className="label">Position size, $</span>
            <input className="field mt-1.5 !min-h-[38px] !w-[130px] !py-1.5 font-mono !text-[13px]" inputMode="decimal" value={usdText} onChange={(e) => setUsdText(e.target.value)} />
          </label>
          <button className="chip" type="submit">
            Replay
          </button>
        </form>
      </div>

      <div className="mt-4">
        {!a || a.status === 'loading' ? (
          <Card title="Replaying the pool’s swaps">
            <p className="text-[14px] text-muted">Reading {days} days of this pool’s swaps from the chain, then replaying every range over them. A busy pool takes a minute or two the first time; the result then appears here by itself.</p>
            <div className="mt-4 h-2 overflow-hidden rounded-full bg-card-2">
              {/* with no progress figure yet the bar pulses, so the wait does not look stuck */}
              <div className={`h-full bg-accent transition-all ${a?.progress ? '' : 'animate-pulse'}`} style={{ width: a?.progress ? `${Math.round(a.progress * 100)}%` : '35%' }} />
            </div>
          </Card>
        ) : a.status === 'error' ? (
          <Empty title="The replay did not run">{a.error ?? strat.error}</Empty>
        ) : r ? (
          <div className="grid gap-3 lg:grid-cols-[1.2fr_1fr]">
            <Card title="Verdict">
              <p className={`font-display text-[34px] leading-none ${r.verdict === 'provide' ? 'text-up' : r.verdict === 'avoid' ? 'text-down' : ''}`}>
                {r.verdict === 'provide' ? 'Provide liquidity' : r.verdict === 'avoid' ? 'Hold instead' : 'Not enough trading'}
              </p>
              <p className="mt-2 text-[13px] text-dim">
                {r.confidence[0].toUpperCase() + r.confidence.slice(1)} confidence · {r.days.toFixed(1)} days, {fmtNum(r.swaps, 0)} swaps · price moves {r.dailyVolPct.toFixed(1)}% a day
              </p>
              <ul className="mt-4 space-y-2 text-[14px] leading-relaxed">
                {r.reasons.map((x) => (
                  <li key={x} className="flex gap-2">
                    <span className="mt-2 h-1.5 w-1.5 shrink-0 rounded-full bg-accent" aria-hidden="true" />
                    {x}
                  </li>
                ))}
              </ul>
            </Card>
            {best && (
              <Card title="Best range">
                <p className="text-[17px]">{best.spec.label}</p>
                {r.suggestion && (
                  <p className="mt-2 text-[14px] text-muted">
                    {best.spec.width === null ? 'Covers every price, so it never goes out of range.' : <>Placed around today’s price: {fmtNum(r.suggestion.priceLower, 5)} to {fmtNum(r.suggestion.priceUpper, 5)} {p.token1.symbol} per {p.token0.symbol}</>}
                  </p>
                )}
                <div className="mt-4 grid grid-cols-2 gap-4">
                  <Metric label="Fee APR, median day" value={pct(best.windows.medianFeeAprPct, 0)} />
                  <Metric label="Vs holding, median day" value={signedPct(best.windows.medianVsHoldPct)} tone={best.windows.medianVsHoldPct} />
                  <Metric label="Worst day vs holding" value={signedPct(best.windows.worstVsHoldPct)} tone={best.windows.worstVsHoldPct} />
                  <Metric label="Time in range" value={pct(best.windows.medianInRangePct, 0)} />
                  <Metric label={`Whole ${best.whole.days.toFixed(1)} days vs holding`} value={signedPct(best.whole.vsHoldPct)} tone={best.whole.vsHoldPct} />
                  <Metric label="Re-centred" value={`${best.whole.rebalances}×`} />
                </div>
                {own ? (
                  <p className="mt-5 text-[13px] text-muted">
                    Deposits into this pool are made on{' '}
                    <Link to={own.page} className="text-ink underline underline-offset-2">
                      its own page
                    </Link>
                    , in plain ETH, whatever this replay says.
                  </p>
                ) : p.depositable && r.verdict === 'provide' && r.suggestion ? (
                  <div className="mt-5">
                    <AddLiquidity pool={p} suggestion={r.suggestion} />
                  </div>
                ) : (
                  <p className="mt-5 text-[12px] text-dim">
                    {!p.depositable ? (p.flags?.length ? 'Deposits from this site are off for pools with warning signs.' : p.hooks ? 'Deposits from this site are off for pools with a hook: the hook runs its own code on every swap and has not been reviewed.' : 'Deposits from this site work with Uniswap v4 pools; this is a v3 pool.') : r.verdict !== 'provide' ? 'Deposits are offered when the replay says providing beat holding.' : ''}
                  </p>
                )}
              </Card>
            )}
            {!own && (p.depositable || p.withdrawable) && (
              <div className="lg:col-span-2">
                <MyPositions pool={p} />
              </div>
            )}
            {r.ranked.length > 1 && (
              <Card title="Every range replayed" pad={false} className="lg:col-span-2">
                <RangesTable list={r.ranked} />
              </Card>
            )}
            <p className="text-[12px] leading-relaxed text-dim lg:col-span-2">
              Replayed with a {fmtUsd(a.depositUsd ?? 1000)} position counted in {a.quote?.symbol}. In range, it takes its share of each swap’s fee in proportion to its liquidity; its tokens follow the Uniswap curve as the price moves. Re-centring pays this pool’s fee on the part swapped, 0.05% slippage and {fmtUsd(a.rebalanceGasUsd ?? 0)} of gas. Every day is judged against holding the two tokens instead. Past results, not a promise; not advice.
            </p>
          </div>
        ) : null}
      </div>
    </div>
  )
}

function BackLink() {
  return (
    <Link to="/explore?tab=search" className="mt-6 inline-flex items-center gap-1.5 text-[13px] text-muted hover:text-ink">
      <ArrowLeft size={14} /> Explore
    </Link>
  )
}

function TokenLine({ t, ok, explorer }: { t: PoolRow['token0']; ok?: boolean; explorer?: string }) {
  const native = /^0x0{40}$/.test(t.address)
  return (
    <span className="inline-flex items-center gap-1.5">
      {ok ? <ShieldCheck size={13} className="text-up" aria-label="Verified" /> : <ShieldAlert size={13} className="text-dim" aria-label="Unverified: check the address" />}
      <span className="text-ink">{t.symbol}</span>
      {native ? (
        <span className="text-dim">gas coin</span>
      ) : explorer ? (
        <a className="text-dim hover:text-ink" href={`${explorer}/token/${t.address}`} target="_blank" rel="noreferrer">
          {shortAddr(t.address)}
        </a>
      ) : (
        <span className="text-dim">{shortAddr(t.address)}</span>
      )}
    </span>
  )
}

function Metric({ label, value, tone }: { label: string; value: string; tone?: number }) {
  return (
    <div>
      <p className="label">{label}</p>
      <p className={`num mt-1.5 text-[19px] ${tone === undefined ? '' : tone >= 0 ? 'text-up' : 'text-down'}`}>{value}</p>
    </div>
  )
}

function RangesTable({ list }: { list: Summary[] }) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-[14px]">
        <thead>
          <tr className="label text-left">
            <th className="px-5 py-3 font-normal">Range</th>
            <th className="px-3 py-3 text-right font-normal">Days ahead</th>
            <th className="px-3 py-3 text-right font-normal">Median day</th>
            <th className="px-3 py-3 text-right font-normal">Worst day</th>
            <th className="px-3 py-3 text-right font-normal">Fee APR</th>
            <th className="px-5 py-3 text-right font-normal">In range</th>
          </tr>
        </thead>
        <tbody>
          {list.map((s, i) => (
            <tr key={s.spec.id} className="border-t border-line">
              <td className="px-5 py-2.5">
                {s.spec.label}
                {i === 0 && <span className="ml-2 font-mono text-[10px] uppercase tracking-[0.08em] text-accent">best</span>}
              </td>
              <td className="num px-3 py-2.5 text-right">
                {s.windows.beatHold}/{s.windows.n}
              </td>
              <td className={`num px-3 py-2.5 text-right ${s.windows.medianVsHoldPct >= 0 ? 'text-up' : 'text-down'}`}>{signedPct(s.windows.medianVsHoldPct)}</td>
              <td className={`num px-3 py-2.5 text-right ${s.windows.worstVsHoldPct >= 0 ? 'text-up' : 'text-down'}`}>{signedPct(s.windows.worstVsHoldPct)}</td>
              <td className="num px-3 py-2.5 text-right">{pct(s.windows.medianFeeAprPct, 0)}</td>
              <td className="num px-5 py-2.5 text-right">{pct(s.windows.medianInRangePct, 0)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}
