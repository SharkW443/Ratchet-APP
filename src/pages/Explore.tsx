import { ArrowUpRight, ShieldAlert, ShieldCheck, TriangleAlert } from 'lucide-react'
import { useMemo, useState, type FormEvent } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { Card, ChainBadge, PageHead, Tag } from '../components/kit'
import { Empty, Select } from '../components/ui'
import { CHAINS, type ChainId } from '../lib/chains'
import { fmtNum, fmtUsd, timeAgo } from '../lib/format'
import { feeLabel, pct, poolName, signedPct, usePoolsApi, type FinderStatus, type Pick, type PoolRow, type SearchAnswer, type TokenHit } from '../lib/pools'
import { API } from '../lib/api'
import { reviewedPool } from '../lib/reviewedPools'

type Tab = 'picks' | 'search'
type Sort = 'fees' | 'volume' | 'depth' | 'apr'
const SORTS: { value: Sort; label: string }[] = [
  { value: 'fees', label: 'Sort · Fees 24h' },
  { value: 'volume', label: 'Sort · Volume 24h' },
  { value: 'depth', label: 'Sort · Depth' },
  { value: 'apr', label: 'Sort · Fee APR' },
]

export function Explore() {
  const [params, setParams] = useSearchParams()
  const tab: Tab = params.get('tab') === 'search' ? 'search' : 'picks'
  const setTab = (t: Tab) => setParams((p) => {
    p.set('tab', t)
    return p
  })
  return (
    <div>
      <PageHead eyebrow="Explore" title="Pools worth providing liquidity to">
        Ratchet Picks are pairs we chose, each with the range that held up best when replayed over the last week of its real swaps. Or search every pool that traded today on Robinhood Chain and Elysium, and replay any of them. Past results, not a promise.
      </PageHead>
      <div className="flex flex-wrap items-center gap-2" role="group" aria-label="View">
        <button className="chip" aria-pressed={tab === 'picks'} onClick={() => setTab('picks')}>
          Ratchet Picks
        </button>
        <button className="chip" aria-pressed={tab === 'search'} onClick={() => setTab('search')}>
          Find a pool
        </button>
      </div>
      <div className="mt-6">{tab === 'picks' ? <Picks /> : <Finder />}</div>
    </div>
  )
}

// ---- Ratchet Picks -------------------------------------------------------------

function Verdict({ v, status }: { v?: 'provide' | 'avoid' | 'thin'; status?: Pick['status'] }) {
  if (status === 'soon') return <Tag>Opens at launch</Tag>
  if (status === 'loading') return <Tag>Replaying…</Tag>
  if (status === 'none') return <Tag>No pool trading</Tag>
  if (status === 'error') return <Tag tone="down">Unavailable</Tag>
  if (v === 'provide') return <Tag tone="up">Provide</Tag>
  if (v === 'avoid') return <Tag tone="down">Hold instead</Tag>
  return <Tag title="Too few swaps to judge a range">Too little trading</Tag>
}

function PickCard({ p }: { p: Pick }) {
  const r = p.answer?.report
  const best = r?.best
  const to = p.pool ? `/explore/${p.chain}/${p.pool.id}` : undefined
  const own = p.pool ? reviewedPool(p.chain, p.pool.id, p.pool.hooks) : undefined
  return (
    <section className="panel flex flex-col p-5">
      <div className="flex items-start justify-between gap-3">
        <div>
          <p className="font-display text-[28px] leading-none">{p.pair}</p>
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <ChainBadge chain={p.chain} />
            {p.group === 'ratchet' && <Tag tone="accent">Ratchet</Tag>}
          </div>
        </div>
        <Verdict v={r?.verdict} status={p.status} />
      </div>
      <p className="mt-4 text-[14px] leading-relaxed text-muted">{p.note}</p>
      {p.pool && (
        <p className="mt-3 font-mono text-[11px] uppercase tracking-[0.08em] text-dim">
          Uniswap {p.pool.kind} · {feeLabel(p.pool)} · {p.pool.hooks ? 'hook' : 'no hook'} · {fmtUsd(p.pool.volume24hUsd ?? 0)} traded today
        </p>
      )}
      {best && r && (
        <>
          <p className="mt-4 text-[15px]">
            <span className="text-muted">Best range: </span>
            {best.spec.label}
          </p>
          <div className="mt-4 grid grid-cols-3 gap-3">
            <Mini label="Fee APR" value={pct(best.windows.medianFeeAprPct, 0)} hint="Median over the days replayed, while in range" />
            <Mini label="Vs holding / day" value={signedPct(best.windows.medianVsHoldPct)} tone={best.windows.medianVsHoldPct >= 0 ? 'up' : 'down'} hint="Median day: the position against simply holding the two tokens" />
            <Mini label="Days ahead" value={`${best.windows.beatHold}/${best.windows.n}`} hint="24-hour windows where the position beat holding" />
          </div>
          <p className="mt-3 text-[12px] text-dim">
            {r.confidence === 'high' ? 'High' : r.confidence === 'medium' ? 'Medium' : 'Low'} confidence · {r.days.toFixed(1)} days, {fmtNum(r.swaps, 0)} swaps replayed
          </p>
        </>
      )}
      {p.status === 'error' && <p className="mt-4 text-[13px] text-down">{p.error}</p>}
      <div className="mt-auto flex flex-wrap gap-2 pt-5">
        {own ? (
          <Link to={own.page} className="btn btn-primary inline-flex min-h-[40px] items-center gap-2 px-4 text-[13px]">
            Pool page and deposits <ArrowUpRight size={14} />
          </Link>
        ) : null}
        {to ? (
          <Link to={to} className="btn btn-ghost inline-flex min-h-[40px] items-center gap-2 px-4 text-[13px]">
            See the replay <ArrowUpRight size={14} />
          </Link>
        ) : null}
      </div>
    </section>
  )
}

function Mini({ label, value, tone, hint }: { label: string; value: string; tone?: 'up' | 'down'; hint?: string }) {
  return (
    <div title={hint}>
      <p className="label">{label}</p>
      <p className={`num mt-1.5 text-[19px] ${tone === 'up' ? 'text-up' : tone === 'down' ? 'text-down' : ''}`}>{value}</p>
    </div>
  )
}

function Picks() {
  const { data, error } = usePoolsApi<{ picks: Pick[] }>(`${API}/api/pools/picks`, 20_000)
  const picks = data?.picks ?? []
  if (!picks.length) return error ? <Empty title="Ratchet Picks are not available">{error}</Empty> : <Empty title="Loading Ratchet Picks…" />
  const groups: { key: Pick['group']; title: string; text: string }[] = [
    { key: 'main', title: 'Main pairs', text: 'The pairs with steady trading on each chain.' },
    { key: 'ratchet', title: 'Ratchet ecosystem', text: 'Pairs that feed the Ratchet token and its burn.' },
  ]
  return (
    <div className="space-y-10">
      {groups.map((g) => {
        const list = picks.filter((p) => p.group === g.key)
        if (!list.length) return null
        return (
          <div key={g.key}>
            <h2 className="label !text-ink">{g.title}</h2>
            <p className="mt-1 text-[14px] text-muted">{g.text}</p>
            <div className="mt-4 grid gap-3 md:grid-cols-2 xl:grid-cols-3">
              {list.map((p) => (
                <PickCard key={`${p.chain}-${p.pair}`} p={p} />
              ))}
            </div>
          </div>
        )
      })}
      <p className="max-w-[760px] text-[13px] leading-relaxed text-dim">
        How a pick is made: every pool of the pair that a wallet can add to from this site is replayed over the last 7 days of its swaps with a $1,000 position, for ranges from very tight to full, left alone or re-centred when the price leaves them (paying the swap fee and gas). The pick is the range whose bad days were least bad, judged against simply holding the two tokens, and checked on the later days after being chosen on the earlier ones. Refreshed every two hours. Not advice.
      </p>
    </div>
  )
}

// ---- Finder ----------------------------------------------------------------------

function Verified({ ok }: { ok?: boolean }) {
  return ok ? (
    <ShieldCheck size={13} className="inline text-up" aria-label="Verified token" />
  ) : (
    <ShieldAlert size={13} className="inline text-dim" aria-label="Unverified token: check the address" />
  )
}

function Finder() {
  const [params, setParams] = useSearchParams()
  const chain = (params.get('chain') as ChainId) || 'elysium'
  const [a, setA] = useState(params.get('a') ?? '')
  const [b, setB] = useState(params.get('b') ?? '')
  const [sort, setSort] = useState<Sort>('fees')
  const query = { a: params.get('a') ?? '', b: params.get('b') ?? '', risky: params.get('risky') === '1' }
  const set = (patch: Record<string, string>) =>
    setParams((p) => {
      for (const [k, v] of Object.entries(patch)) v ? p.set(k, v) : p.delete(k)
      p.set('tab', 'search')
      return p
    })
  const search = usePoolsApi<SearchAnswer>(`${API}/api/pools/search?chain=${chain}&a=${encodeURIComponent(query.a)}&b=${encodeURIComponent(query.b)}&limit=100${query.risky ? '&risky=1' : ''}`, 60_000)
  const hidden = search.data?.hidden ?? 0
  const tokens = usePoolsApi<TokenHit[]>(`${API}/api/pools/tokens?chain=${chain}&limit=120`)
  const status = usePoolsApi<{ chains: FinderStatus[] }>(`${API}/api/pools/status`, 30_000)
  const st = status.data?.chains.find((c) => c.chain === chain)
  const picks = usePoolsApi<{ picks: Pick[] }>(`${API}/api/pools/picks`)
  const presets = (picks.data?.picks ?? []).filter((p) => p.chain === chain && p.status !== 'soon').map((p) => p.pair)

  const rows = useMemo(() => {
    const key: Record<Sort, (r: PoolRow) => number> = {
      fees: (r) => r.fees24hUsd ?? 0,
      volume: (r) => r.volume24hUsd ?? 0,
      depth: (r) => r.depth2pctUsd ?? 0,
      apr: (r) => r.feeApr5 ?? 0,
    }
    return [...(search.data?.rows ?? [])].sort((x, y) => key[sort](y) - key[sort](x))
  }, [search.data, sort])

  const submit = (e: FormEvent) => {
    e.preventDefault()
    set({ a: a.trim(), b: b.trim() })
  }

  return (
    <div>
      <form onSubmit={submit} className="flex flex-col gap-3 lg:flex-row lg:items-end">
        <div className="flex flex-wrap gap-2" role="group" aria-label="Chain">
          {CHAINS.map((c) => (
            <button type="button" key={c.id} className="chip" aria-pressed={chain === c.id} onClick={() => set({ chain: c.id })}>
              <span className="h-2 w-2 rounded-full" style={{ background: c.color }} aria-hidden="true" />
              {c.name}
            </button>
          ))}
        </div>
        <div className="flex flex-1 flex-wrap items-end gap-2">
          <label className="min-w-[150px] flex-1">
            <span className="label">Token</span>
            <input className="field mt-1.5 font-mono !text-[13px] uppercase" list="finder-tokens" placeholder="Symbol or address" value={a} onChange={(e) => setA(e.target.value)} />
          </label>
          <label className="min-w-[150px] flex-1">
            <span className="label">Paired with (optional)</span>
            <input className="field mt-1.5 font-mono !text-[13px] uppercase" list="finder-tokens" placeholder="Any" value={b} onChange={(e) => setB(e.target.value)} />
          </label>
          <button type="submit" className="btn btn-primary min-h-[44px] px-5 text-[13px]">
            Search
          </button>
        </div>
        <datalist id="finder-tokens">
          {(tokens.data ?? []).map((t) => (
            <option key={t.address} value={t.symbol}>
              {t.name} {t.verified ? '(verified)' : t.address}
            </option>
          ))}
        </datalist>
      </form>

      <div className="mt-4 flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2">
          {presets.map((pair) => (
            <button key={pair} className="chip" onClick={() => {
              const [x, y] = pair.split('/')
              setA(x)
              setB(y)
              set({ a: x, b: y })
            }}>
              {pair}
            </button>
          ))}
          {(query.a || query.b) && (
            <button className="chip" onClick={() => {
              setA('')
              setB('')
              set({ a: '', b: '' })
            }}>
              All pools
            </button>
          )}
        </div>
        <Select value={sort} options={SORTS} onChange={setSort} label="Sort" align="right" />
      </div>

      <p className="mt-3 text-[12px] text-dim">
        {st ? (st.ready ? `${fmtNum(st.pools, 0)} pools traded on ${CHAINS.find((c) => c.id === chain)?.name} ${st.coveredHours < 23.5 ? `in the last ${st.coveredHours.toFixed(1)} hours (the index is still reading the rest of the day)` : 'in the last 24 hours'}.` : 'The index is starting: the first pools show up within a minute.') : ''}
        {' '}Fee APR assumes the liquidity stays in range at ±5% of the price; open a pool to see what a replay says.
        {query.risky ? (
          <>
            {' '}Showing pools with warning signs too.{' '}
            <button className="text-accent underline-offset-2 hover:underline" onClick={() => set({ risky: '' })}>
              Hide them
            </button>
          </>
        ) : hidden ? (
          <>
            {' '}
            {fmtNum(hidden, 0)} {hidden === 1 ? 'pool is' : 'pools are'} hidden for warning signs (fees over 2%, a price that swung over 100% today, almost no liquidity, or no verified token).{' '}
            <button className="text-accent underline-offset-2 hover:underline" onClick={() => set({ risky: '1' })}>
              Show them
            </button>
          </>
        ) : null}
      </p>

      <Card pad={false} className="mt-3">
        {search.error && !search.data ? (
          <div className="p-5">
            <Empty title="The pool finder is not available">{search.error}</Empty>
          </div>
        ) : !rows.length ? (
          <div className="p-5">
            <Empty title={search.loading ? 'Searching…' : 'No pools found'}>{search.loading ? '' : 'Only pools that traded in the last 24 hours are listed. Try a symbol, or paste a token address.'}</Empty>
          </div>
        ) : (
          <PoolTable rows={rows} />
        )}
      </Card>
    </div>
  )
}

function Flags({ flags }: { flags?: string[] }) {
  if (!flags?.length) return null
  const text = `Warning: ${flags.join('; ')}`
  return (
    <span className="ml-1 inline-flex align-[-2px] text-down" title={text}>
      <TriangleAlert size={13} aria-label={text} />
    </span>
  )
}

function PoolTable({ rows }: { rows: PoolRow[] }) {
  const now = Date.now()
  return (
    <>
      <div className="hidden overflow-x-auto md:block">
        <table className="w-full text-[14px]">
          <thead>
            <tr className="label text-left">
              <th className="px-5 py-3 font-normal">Pool</th>
              <th className="px-3 py-3 font-normal">Type</th>
              <th className="px-3 py-3 text-right font-normal">Price</th>
              <th className="px-3 py-3 text-right font-normal">Volume 24h</th>
              <th className="px-3 py-3 text-right font-normal">Fees 24h</th>
              <th className="px-3 py-3 text-right font-normal">Depth ±2%</th>
              <th className="px-3 py-3 text-right font-normal">Fee APR ±5%</th>
              <th className="px-3 py-3 text-right font-normal">Range 24h</th>
              <th className="px-5 py-3 text-right font-normal">Last swap</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => {
              const to = `/explore/${r.chain}/${r.id}`
              return (
                <tr key={r.id} className="group border-t border-line hover:bg-card-2/60">
                  <td className="px-5 py-3">
                    <Link to={to} className="block font-medium">
                      {r.token0.symbol} <Verified ok={r.verified0} />
                      <span className="text-dim"> / </span>
                      {r.token1.symbol} <Verified ok={r.verified1} />
                      <Flags flags={r.flags} />
                    </Link>
                  </td>
                  <td className="px-3 py-3">
                    <span className="font-mono text-[11px] uppercase tracking-[0.06em] text-muted">
                      {r.kind} · {feeLabel(r)}
                      {r.hooks ? ' · hook' : ''}
                    </span>
                  </td>
                  <td className="num px-3 py-3 text-right" title={`1 ${r.token0.symbol} = ${r.price} ${r.token1.symbol}`}>
                    {fmtNum(r.price, 4)}
                  </td>
                  <td className="num px-3 py-3 text-right">{r.volume24hUsd === null ? '–' : fmtUsd(r.volume24hUsd)}</td>
                  <td className="num px-3 py-3 text-right text-accent">{r.fees24hUsd === null ? '–' : fmtUsd(r.fees24hUsd)}</td>
                  <td className="num px-3 py-3 text-right">{r.depth2pctUsd === null ? '–' : fmtUsd(r.depth2pctUsd)}</td>
                  <td className="num px-3 py-3 text-right">{pct(r.feeApr5, 0)}</td>
                  <td className={`num px-3 py-3 text-right ${(r.range24hPct ?? 0) > 20 ? 'text-down' : ''}`}>{pct(r.range24hPct, 1)}</td>
                  <td className="whitespace-nowrap px-5 py-3 text-right text-muted">
                    <Link to={to} className="inline-flex items-center gap-1 group-hover:text-ink">
                      {timeAgo(r.lastSwapAt * 1000, now)}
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
        {rows.map((r) => (
          <li key={r.id}>
            <Link to={`/explore/${r.chain}/${r.id}`} className="block px-5 py-4">
              <div className="flex items-center justify-between gap-3">
                <span className="font-medium">
                  {poolName(r)} <Verified ok={r.verified0 && r.verified1} />
                  <Flags flags={r.flags} />
                </span>
                <span className="font-mono text-[11px] uppercase text-muted">
                  {r.kind} · {feeLabel(r)}
                </span>
              </div>
              <div className="mt-3 grid grid-cols-3 gap-2 text-[13px]">
                <div>
                  <p className="label">Fees 24h</p>
                  <p className="num mt-1 text-accent">{r.fees24hUsd === null ? '–' : fmtUsd(r.fees24hUsd)}</p>
                </div>
                <div>
                  <p className="label">Depth ±2%</p>
                  <p className="num mt-1">{r.depth2pctUsd === null ? '–' : fmtUsd(r.depth2pctUsd)}</p>
                </div>
                <div>
                  <p className="label">Range 24h</p>
                  <p className="num mt-1">{pct(r.range24hPct, 1)}</p>
                </div>
              </div>
            </Link>
          </li>
        ))}
      </ul>
    </>
  )
}
