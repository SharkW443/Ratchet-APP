import { X } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import { AssetIcon } from '../components/AssetIcon'
import { IndexRowCard, TopIndexCard } from '../components/IndexCards'
import { Empty, Select, useOutside } from '../components/ui'
import { ASSETS } from '../lib/assets'
import { CHAIN_DESCRIPTION, CHAIN_NAME } from '../lib/config'
import { lastBuyAt, marketCap, tvl, volume24h, volumeSince, type IndexToken } from '../lib/engine'
import { fmtUsd } from '../lib/format'
import { useMarket } from '../lib/store'

function useIndexList() {
  const indexes = useMarket((s) => s.indexes)
  const ids = useMarket((s) => s.ids)
  return useMemo(() => ids.map((id) => indexes[id]), [ids, indexes])
}

function Stats({ list }: { list: IndexToken[] }) {
  const now = useMarket((s) => s.now)
  const cells = [
    ['TVL', fmtUsd(list.reduce((s, i) => s + tvl(i), 0))],
    ['24h volume', fmtUsd(list.reduce((s, i) => s + volume24h(i, now), 0))],
    ['Distributed in fees', fmtUsd(list.reduce((s, i) => s + i.holdersUsd + i.creatorUsd + i.burnUsd + i.lockedUsd, 0))],
    ['Tokens created', String(list.length)],
    ['Total volume', fmtUsd(list.reduce((s, i) => s + i.volumeUsd, 0))],
    ['Unique creators', String(new Set(list.map((i) => i.creator)).size)],
  ]
  return (
    <dl className="grid grid-cols-2 overflow-hidden rounded-2xl border border-line bg-card" style={{ gap: 1, background: 'var(--color-line)' }}>
      {cells.map(([k, v]) => (
        <div key={k} className="bg-card px-4 py-3.5">
          <dt className="label">{k}</dt>
          <dd className="mt-1.5 text-[19px] font-medium num">{v}</dd>
        </div>
      ))}
    </dl>
  )
}

type Sort = 'newest' | 'recent' | 'oldest' | 'volume' | 'mcap'
type Window = 'all' | '24h' | '7d'

function AssetFilter({ selected, onChange }: { selected: string[]; onChange: (s: string[]) => void }) {
  const [open, setOpen] = useState(false)
  const ref = useOutside<HTMLDivElement>(open, () => setOpen(false))
  const toggle = (sym: string) => onChange(selected.includes(sym) ? selected.filter((s) => s !== sym) : [...selected, sym])
  return (
    <div ref={ref} className="relative">
      <button className="chip min-h-[40px] min-w-[150px] justify-between !px-3.5" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
        {selected.length ? `${selected.length} asset${selected.length > 1 ? 's' : ''}` : 'All assets'}
        <span aria-hidden="true">▾</span>
      </button>
      {open && (
        <div className="absolute right-0 z-30 mt-2 w-[260px] rounded-xl border border-line-2 bg-card-2 p-2 shadow-xl">
          <div className="flex items-center justify-between px-1.5 pb-2">
            <span className="label">
              {selected.length} / {ASSETS.length} selected
            </span>
            <button className="label hover:!text-ink" onClick={() => onChange([])}>
              Clear assets
            </button>
          </div>
          <ul className="max-h-[300px] overflow-y-auto">
            {ASSETS.map((a) => (
              <li key={a.symbol}>
                <label className="flex min-h-[40px] cursor-pointer items-center gap-2.5 rounded-lg px-1.5 hover:bg-card-3">
                  <input type="checkbox" className="h-4 w-4 accent-[var(--color-accent)]" checked={selected.includes(a.symbol)} onChange={() => toggle(a.symbol)} />
                  <AssetIcon symbol={a.symbol} size={20} />
                  <span className="text-sm">{a.symbol}</span>
                  <span className="ml-auto truncate text-[12px] text-dim">{a.name}</span>
                </label>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  )
}

function Explore({ list }: { list: IndexToken[] }) {
  const now = useMarket((s) => s.now)
  const [q, setQ] = useState('')
  const [sort, setSort] = useState<Sort>('newest')
  const [win, setWin] = useState<Window>('all')
  const [assets, setAssets] = useState<string[]>([])
  const [limit, setLimit] = useState(12)
  const input = useRef<HTMLInputElement>(null)

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement
      if (e.key === '/' && !/INPUT|TEXTAREA/.test(t.tagName)) {
        e.preventDefault()
        input.current?.focus()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  const filtered = useMemo(() => {
    const term = q.trim().toLowerCase()
    const since = win === '24h' ? now - 86_400_000 : win === '7d' ? now - 7 * 86_400_000 : 0
    const out = list.filter((i) => {
      if (i.createdAt < since) return false
      if (assets.length && !i.pools.some((p) => assets.includes(p.asset))) return false
      if (!term) return true
      return i.name.toLowerCase().includes(term) || i.ticker.toLowerCase().includes(term) || i.pools.some((p) => p.asset.toLowerCase().includes(term))
    })
    const by: Record<Sort, (a: IndexToken, b: IndexToken) => number> = {
      newest: (a, b) => b.createdAt - a.createdAt,
      oldest: (a, b) => a.createdAt - b.createdAt,
      recent: (a, b) => lastBuyAt(b) - lastBuyAt(a),
      volume: (a, b) => (since ? volumeSince(b, since) - volumeSince(a, since) : b.volumeUsd - a.volumeUsd),
      mcap: (a, b) => marketCap(b) - marketCap(a),
    }
    return out.sort(by[sort])
  }, [list, q, sort, win, assets, now])

  const clear = () => {
    setQ('')
    setAssets([])
    setWin('all')
  }

  return (
    <section id="explore" className="mt-20 scroll-mt-6">
      <div className="flex flex-wrap items-end justify-between gap-4 border-b border-line pb-5">
        <div>
          <h2 className="text-[32px] font-semibold leading-tight tracking-tight">Explore</h2>
          <p className="mt-1 max-w-[260px] text-[15px] leading-snug text-muted">Find indexes by name, ticker or the assets inside them.</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Select<Sort>
            label="Sort indexes"
            value={sort}
            onChange={setSort}
            options={[
              { value: 'newest', label: 'Newest' },
              { value: 'recent', label: 'Recent buys' },
              { value: 'oldest', label: 'Oldest' },
              { value: 'volume', label: 'Volume' },
              { value: 'mcap', label: 'Market cap' },
            ]}
          />
          <AssetFilter selected={assets} onChange={setAssets} />
          <div className="flex gap-1" role="group" aria-label="Launched within">
            {(['all', '24h', '7d'] as Window[]).map((w) => (
              <button key={w} className="chip min-h-[40px]" aria-pressed={win === w} onClick={() => setWin(w)}>
                {w}
              </button>
            ))}
          </div>
        </div>
      </div>

      <label className="mt-5 flex items-center gap-3 border-b border-line pb-5">
        <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-line-2 bg-card font-mono text-sm text-muted" aria-hidden="true">
          /
        </span>
        <input
          ref={input}
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder="Search for tokens or assets…"
          aria-label="Search for tokens or assets"
          className="w-full bg-transparent font-serif text-[28px] text-ink outline-none placeholder:text-dim sm:text-[34px]"
        />
        {q && (
          <button onClick={() => setQ('')} className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-muted hover:bg-card-2" aria-label="Clear search">
            <X size={18} />
          </button>
        )}
      </label>

      <div className="mt-6">
        {filtered.length === 0 ? (
          <Empty title="No indexes found">
            <button className="chip mt-2" onClick={clear}>
              Clear filters
            </button>
          </Empty>
        ) : (
          <>
            <div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3">
              {filtered.slice(0, limit).map((i) => (
                <IndexRowCard key={i.id} idx={i} />
              ))}
            </div>
            {filtered.length > limit && (
              <div className="mt-6 text-center">
                <button className="btn btn-ghost" onClick={() => setLimit((l) => l + 12)}>
                  Show more ({filtered.length - limit})
                </button>
              </div>
            )}
          </>
        )}
      </div>
    </section>
  )
}

export function Home() {
  const list = useIndexList()
  const top = useMemo(() => {
    const proto = list.find((i) => i.protocolToken)
    const rest = list.filter((i) => !i.protocolToken).sort((a, b) => marketCap(b) - marketCap(a))
    return { proto, ranked: rest.slice(0, proto ? 7 : 8) }
  }, [list])

  return (
    <>
      <section className="grid items-start gap-10 pt-4 lg:grid-cols-[1fr_minmax(0,560px)]">
        <div className="max-w-[460px]">
          <p className="text-[13px] text-muted">
            Built on top of <span className="text-ink">{CHAIN_NAME}</span>
          </p>
          <h1 className="mt-3 text-balance text-[34px] font-semibold leading-[1.08] tracking-tight sm:text-[40px]">One token, many pools. The index launchpad for {CHAIN_NAME}.</h1>
          <p className="mt-4 text-[16px] leading-relaxed text-muted">
            Pair a single token with up to five assets on {CHAIN_DESCRIPTION}. Every trade pays its holders in a basket of real assets.
          </p>
          <div className="mt-7 flex flex-wrap gap-3">
            <Link to="/build" className="btn btn-primary">
              Create your index
            </Link>
            <Link to="/docs" className="btn btn-ghost">
              View docs
            </Link>
          </div>
        </div>
        <Stats list={list} />
      </section>

      <section className="mt-20">
        <div className="mb-6 flex items-center gap-3">
          <h2 className="text-[32px] font-semibold tracking-tight">Top indexes</h2>
          <Link to="/leaderboard" className="chip">
            View all
          </Link>
        </div>
        <div className="grid grid-cols-1 gap-4 min-[480px]:grid-cols-2 lg:grid-cols-4">
          {top.proto && <TopIndexCard idx={top.proto} />}
          {top.ranked.map((i, n) => (
            <TopIndexCard key={i.id} idx={i} rank={n + 1} />
          ))}
        </div>
      </section>

      <Explore list={list} />
    </>
  )
}
