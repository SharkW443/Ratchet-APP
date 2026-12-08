import { Search } from 'lucide-react'
import { useMemo, useState } from 'react'
import { Card, PageHead, PositionsTable, Stat, feeApr } from '../components/kit'
import { Empty, Select } from '../components/ui'
import { CHAINS, type ChainId } from '../lib/chains'
import { fmtUsd } from '../lib/format'
import { useWorld } from '../lib/store'
import { positionPnl, positionValue, type Position } from '../lib/world'

type Status = 'active' | 'exited' | 'all'
type Kind = 'all' | 'join' | 'create' | 'upOnly'
type Sort = 'fees' | 'apr' | 'pnl' | 'value' | 'newest'

const KINDS: { value: Kind; label: string }[] = [
  { value: 'all', label: 'All strategies' },
  { value: 'join', label: 'Joined pools' },
  { value: 'create', label: 'New pairs' },
  { value: 'upOnly', label: 'Up-only' },
]

const SORTS: { value: Sort; label: string }[] = [
  { value: 'fees', label: 'Most fees' },
  { value: 'apr', label: 'Highest fee APR' },
  { value: 'pnl', label: 'Best on principal' },
  { value: 'value', label: 'Largest' },
  { value: 'newest', label: 'Newest' },
]

const kindOf = (p: Position): Kind => (p.strategy === 'upOnly' ? 'upOnly' : p.kind)

export function Pools() {
  const { w, v } = useWorld()
  const [status, setStatus] = useState<Status>('active')
  const [chain, setChain] = useState<ChainId | 'all'>('all')
  const [kind, setKind] = useState<Kind>('all')
  const [sort, setSort] = useState<Sort>('fees')
  const [q, setQ] = useState('')

  const all = useMemo(() => w.positionOrder.map((id) => w.positions[id]), [w, v])
  const list = useMemo(() => {
    const query = q.trim().toLowerCase().replace(/^\$/, '')
    const key: Record<Sort, (p: Position) => number> = {
      fees: (p) => p.feesUsd,
      apr: (p) => feeApr(p, w.now),
      pnl: (p) => positionPnl(p, w.tokens[p.tokenId]) / p.depositedUsd,
      value: (p) => (p.status === 'active' ? positionValue(p, w.tokens[p.tokenId]) : p.depositedUsd),
      newest: (p) => p.openedAt,
    }
    return all
      .filter((p) => status === 'all' || p.status === status)
      .filter((p) => chain === 'all' || p.chain === chain)
      .filter((p) => kind === 'all' || kindOf(p) === kind)
      .filter((p) => {
        if (!query) return true
        const t = w.tokens[p.tokenId]
        return t.symbol.toLowerCase().includes(query) || t.name.toLowerCase().includes(query) || t.address.toLowerCase() === query
      })
      .sort((a, b) => key[sort](b) - key[sort](a))
  }, [all, status, chain, kind, sort, q, w, v])

  const exited = all.filter((p) => p.status === 'exited')
  const winners = exited.filter((p) => positionPnl(p, w.tokens[p.tokenId]) + p.feesUsd > 0).length
  const fees = all.reduce((s, p) => s + p.feesUsd, 0)
  const best = [...all].sort((a, b) => b.feesUsd - a.feesUsd)[0]

  return (
    <div>
      <PageHead eyebrow="Pools" title="Every position the agent has opened">
        Live and closed, with what went in, what it earned for the burn and how the principal did. Fees never go back to the treasury: each one is spent on buying back {`$RATCH`}.
      </PageHead>

      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Stat label="Positions opened" value={all.length} sub={`${all.length - exited.length} active, ${exited.length} closed`} />
        <Stat label="Fees earned" value={fmtUsd(fees)} sub="all of it bought and burned RATCH" accent />
        <Stat label="Closed with a profit" value={`${exited.length ? Math.round((winners / exited.length) * 100) : 0}%`} sub="principal change plus fees, on closed positions" />
        <Stat label="Top earner" value={best ? `$${w.tokens[best.tokenId].symbol}` : '—'} sub={best ? `${fmtUsd(best.feesUsd)} in fees` : undefined} />
      </div>

      <div className="mt-8 flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
        <div className="flex flex-wrap items-center gap-2" role="group" aria-label="Status">
          {(['active', 'exited', 'all'] as Status[]).map((s) => (
            <button key={s} className="chip" aria-pressed={status === s} onClick={() => setStatus(s)}>
              {s === 'active' ? 'Active' : s === 'exited' ? 'Closed' : 'All'}
            </button>
          ))}
          <span className="mx-1 hidden h-5 w-px bg-line-2 sm:block" aria-hidden="true" />
          <button className="chip" aria-pressed={chain === 'all'} onClick={() => setChain('all')}>
            All chains
          </button>
          {CHAINS.map((c) => (
            <button key={c.id} className="chip" aria-pressed={chain === c.id} onClick={() => setChain(c.id)}>
              <span className="h-2 w-2 rounded-full" style={{ background: c.color }} aria-hidden="true" />
              {c.name}
            </button>
          ))}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <label className="relative">
            <span className="sr-only">Search tokens</span>
            <Search size={15} className="pointer-events-none absolute left-3.5 top-1/2 -translate-y-1/2 text-dim" />
            <input className="field !min-h-[40px] !w-[200px] !rounded-full !py-1.5 !pl-9 !text-[14px]" placeholder="Search $TICKER" value={q} onChange={(e) => setQ(e.target.value)} />
          </label>
          <Select value={kind} options={KINDS} onChange={setKind} label="Strategy" />
          <Select value={sort} options={SORTS} onChange={setSort} label="Sort" align="right" />
        </div>
      </div>

      <Card pad={false} className="mt-4">
        {list.length ? (
          <PositionsTable list={list} w={w} />
        ) : (
          <div className="p-5">
            <Empty title="No positions match">Try another chain, strategy or status.</Empty>
          </div>
        )}
      </Card>
    </div>
  )
}
