import { LayoutGrid, List, Search } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { useSearchParams } from 'react-router-dom'
import { Card, PageHead, PositionsTable, Stat, feeApr } from '../components/kit'
import { PoolCard } from '../components/PoolCard'
import { RatchetLpCard, RatchetLpNote, useRatchetLp } from '../components/RatchetLpCard'
import { Empty, Select } from '../components/ui'
import { CHAINS, type ChainId } from '../lib/chains'
import { RATCHET_ADDRESS, TOKEN } from '../lib/config'
import { fmtUsd } from '../lib/format'
import { useWorld } from '../lib/store'
import { positionPnl, positionValue, type Position } from '../lib/world'

type Status = 'active' | 'exited' | 'all'
type Kind = 'all' | 'join' | 'create' | 'upOnly'
type Sort = 'fees' | 'apr' | 'pnl' | 'value' | 'newest'

const KINDS: { value: Kind; label: string }[] = [
  { value: 'all', label: 'Strategy · All' },
  { value: 'join', label: 'Strategy · Range' },
  { value: 'upOnly', label: 'Strategy · Up-only' },
]

const SORTS: { value: Sort; label: string }[] = [
  { value: 'fees', label: 'Sort · Fees' },
  { value: 'apr', label: 'Sort · Fee APR' },
  { value: 'pnl', label: 'Sort · Principal' },
  { value: 'value', label: 'Sort · Size' },
  { value: 'newest', label: 'Sort · New' },
]

const kindOf = (p: Position): Kind => (p.strategy === 'upOnly' ? 'upOnly' : p.kind)

export function Pools() {
  const { w, v } = useWorld()
  const [params] = useSearchParams()
  const [status, setStatus] = useState<Status>('active')
  const [chain, setChain] = useState<ChainId | 'all'>('all')
  const [kind, setKind] = useState<Kind>('all')
  const [sort, setSort] = useState<Sort>('fees')
  const [view, setView] = useState<'grid' | 'table'>('grid')
  const [q, setQ] = useState(params.get('q') ?? '')
  useEffect(() => {
    const fromUrl = params.get('q')
    if (fromUrl !== null) {
      setQ(fromUrl)
      setStatus('all')
    }
  }, [params])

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

  // The treasury's market making in $RATCHET's own pool (propamm/ratchetLp.ts) lives outside the
  // agent's positions; it is shown first, and counted in the totals above.
  const rlp = useRatchetLp()
  const rp = rlp?.position ?? null
  const rq = q.trim().toLowerCase().replace(/^\$/, '')
  const showRlp =
    !!rp &&
    (status === 'all' || (status === 'active') === (rp.status === 'active')) &&
    (chain === 'all' || chain === 'robinhood') &&
    kind === 'all' &&
    (!rq || 'ratchet'.includes(rq) || rq === RATCHET_ADDRESS.toLowerCase())

  const exited = all.filter((p) => p.status === 'exited')
  const winners = exited.filter((p) => positionPnl(p, w.tokens[p.tokenId]) + p.feesUsd > 0).length
  const fees = all.reduce((s, p) => s + p.feesUsd, 0) + (rp?.feesUsd ?? 0)
  const best = [...all].sort((a, b) => b.feesUsd - a.feesUsd)[0]
  const rlpBest = !!rp && (!best || rp.feesUsd > best.feesUsd)
  const opened = all.length + (rp ? 1 : 0)
  const activeCount = all.length - exited.length + (rp?.status === 'active' ? 1 : 0)
  const closedCount = exited.length + (rp && rp.status !== 'active' ? 1 : 0)
  const chainOptions: { value: ChainId | 'all'; label: string }[] = [{ value: 'all', label: 'Chain · All' }, ...CHAINS.map((c) => ({ value: c.id, label: `Chain · ${c.name.replace(' Chain', '')}` }))]

  return (
    <div>
      <PageHead eyebrow="Pools" title="Every position the agent has opened">
        Live and closed, with what went in, what it earned for the burn and how the principal did. Fees never go back to the treasury: each one is spent on buying back ${TOKEN}.
      </PageHead>

      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Stat label="Positions opened" value={opened} sub={`${activeCount} active, ${closedCount} closed`} />
        <Stat label="Fees earned" value={fmtUsd(fees)} sub={`all of it buys and burns $${TOKEN}`} accent />
        <Stat label="Closed with a profit" value={`${exited.length ? Math.round((winners / exited.length) * 100) : 0}%`} sub="principal change plus fees, on closed positions" />
        <Stat
          label="Top earner"
          value={rlpBest ? '$RATCHET' : best ? `$${w.tokens[best.tokenId].symbol}` : '—'}
          sub={rlpBest && rp ? `${fmtUsd(rp.feesUsd)} in fees` : best ? `${fmtUsd(best.feesUsd)} in fees` : 'no positions yet'}
        />
      </div>

      <div className="mt-10 flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
        <div className="flex flex-wrap items-center gap-2" role="group" aria-label="Status">
          {(['all', 'active', 'exited'] as Status[]).map((s) => (
            <button key={s} className="chip" aria-pressed={status === s} onClick={() => setStatus(s)}>
              {s === 'active' ? (
                <>
                  <span className="h-2 w-2 rounded-full bg-up shadow-[0_0_8px_var(--color-up)]" /> Active
                </>
              ) : s === 'exited' ? (
                'Closed'
              ) : (
                'All'
              )}
            </button>
          ))}
          <Select value={chain} options={chainOptions} onChange={setChain} label="Chain" />
          <Select value={kind} options={KINDS} onChange={setKind} label="Strategy" />
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <label className="relative">
            <span className="sr-only">Search tokens</span>
            <Search size={15} className="pointer-events-none absolute left-3.5 top-1/2 -translate-y-1/2 text-dim" />
            <input className="field !min-h-[38px] !w-[210px] !py-1.5 !pl-9 font-mono !text-[12px] uppercase tracking-[0.1em]" placeholder="$ticker" value={q} onChange={(e) => setQ(e.target.value)} />
          </label>
          <Select value={sort} options={SORTS} onChange={setSort} label="Sort" align="right" />
          <button className="chip !px-2.5" onClick={() => setView(view === 'grid' ? 'table' : 'grid')} aria-label={view === 'grid' ? 'Show as a table' : 'Show as cards'} title={view === 'grid' ? 'Table' : 'Cards'}>
            {view === 'grid' ? <List size={15} /> : <LayoutGrid size={15} />}
          </button>
        </div>
      </div>

      <div className="mt-4">
        {!list.length && !showRlp ? (
          <Empty title={all.length ? 'No positions match' : 'No positions yet'}>{all.length ? 'Try another chain, strategy or status.' : 'The agent is screening new pools. Its decisions are in the log on the Agent page.'}</Empty>
        ) : view === 'grid' ? (
          <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
            {showRlp && rlp && <RatchetLpCard view={rlp} now={w.now} />}
            {list.map((p) => (
              <PoolCard key={p.id} pos={p} w={w} />
            ))}
          </div>
        ) : (
          <Card pad={false}>
            <PositionsTable list={list} w={w} />
          </Card>
        )}
        {showRlp && rlp && <RatchetLpNote view={rlp} />}
      </div>
    </div>
  )
}
