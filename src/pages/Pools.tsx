import { LayoutGrid, List, Search } from 'lucide-react'
import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { useSearchParams } from 'react-router-dom'
import { Card, PageHead, PositionsTable, Stat, feeApr, type TableRow } from '../components/kit'
import { DollarPickCard, OwnLpCard, ownLpRow, pickRow, rlpRow } from '../components/OtherPositions'
import { PoolCard } from '../components/PoolCard'
import { CapitalReview, type ReviewRow } from '../components/CapitalReview'
import { RatchetLpCard, RatchetLpNote } from '../components/RatchetLpCard'
import { Empty, Select } from '../components/ui'
import { CHAINS, type ChainId } from '../lib/chains'
import { RATCHET_ADDRESS, TOKEN } from '../lib/config'
import { fmtUsd } from '../lib/format'
import { useWorld } from '../lib/store'
import { dollarPickRows, feesEarned, ownLpLiveRows, positionCounts, positionPnl, positionValue, ratchetLpView, spareUsd, type Position } from '../lib/world'

type Status = 'active' | 'exited' | 'all'
type Kind = 'all' | 'join' | 'create' | 'upOnly' | 'mm' | 'dollar' | 'own'
type Sort = 'fees' | 'apr' | 'pnl' | 'value' | 'newest'

const KINDS: { value: Kind; label: string }[] = [
  { value: 'all', label: 'Strategy · All' },
  { value: 'join', label: 'Strategy · Range' },
  { value: 'upOnly', label: 'Strategy · Up-only' },
  { value: 'mm', label: 'Strategy · Market making' },
  { value: 'dollar', label: 'Strategy · Dollar pick' },
  { value: 'own', label: 'Strategy · Own liquidity' },
]

/** One position on this page: the agent's own, the $RATCHET market making, a dollar pick or live own liquidity. */
interface Item {
  key: string
  status: 'active' | 'exited'
  chain: ChainId
  kind: Kind
  /** Lower-case words a search matches (an address only whole): ticker, name, address. */
  words: string[]
  name: string
  fees: number
  apr: number
  /** Principal change over what went in, fees aside; `won`: principal plus fees above zero. */
  pnlPct: number
  won: boolean
  /** What it is worth now while open, what went in once closed. */
  size: number
  openedAt: number
  row: TableRow
  card: ReactNode
}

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
  // The treasury's market making in $RATCHET's own pool (propamm/ratchetLp.ts) and the dollar picks
  // (agent/dollarPicks.ts) live outside the agent's positions; they are listed and counted with them.
  const items = useMemo(() => {
    const out: Item[] = all.map((p: Position) => {
      const t = w.tokens[p.tokenId]
      const pnl = positionPnl(p, t)
      return {
        key: p.id, status: p.status, chain: p.chain, kind: kindOf(p), words: [t.symbol.toLowerCase(), t.name.toLowerCase(), t.address.toLowerCase()], name: `$${t.symbol}`,
        fees: p.feesUsd, apr: feeApr(p, w.now), pnlPct: pnl / p.depositedUsd, won: pnl + p.feesUsd > 0,
        size: p.status === 'active' ? positionValue(p, t) + spareUsd(p) : p.depositedUsd, openedAt: p.openedAt, row: p, card: <PoolCard key={p.id} pos={p} w={w} />,
      }
    })
    const rlp = ratchetLpView(w)
    const rr = rlp ? rlpRow(rlp, rlp.chain as ChainId, w.now) : null
    if (rlp && rr) {
      out.push({
        key: rr.key, status: rlp.position!.status === 'active' ? 'active' : 'exited', chain: rr.chain, kind: 'mm', words: ['ratchet', RATCHET_ADDRESS.toLowerCase()], name: `$${TOKEN}`,
        fees: rr.feesUsd, apr: rr.apr, pnlPct: rr.principalUsd / Math.max(1e-9, rr.depositUsd), won: rr.principalUsd + rr.feesUsd > 0,
        size: rr.valueUsd ?? rr.depositUsd, openedAt: rr.openedAt, row: rr, card: <RatchetLpCard key={rr.key} view={rlp} now={w.now} />,
      })
    }
    for (const p of dollarPickRows(w)) {
      const r = pickRow(p, w.now)
      out.push({
        key: r.key, status: p.status, chain: p.chain, kind: 'dollar', words: [p.symbol.toLowerCase(), p.pair.toLowerCase()], name: p.pair,
        fees: r.feesUsd, apr: r.apr, pnlPct: r.principalUsd / Math.max(1e-9, r.depositUsd), won: r.principalUsd + r.feesUsd > 0,
        size: r.valueUsd ?? r.depositUsd, openedAt: r.openedAt, row: r, card: <DollarPickCard key={r.key} p={p} now={w.now} />,
      })
    }
    for (const p of ownLpLiveRows(w)) {
      const r = ownLpRow(p, w.now)
      const [a, b] = p.pair.toLowerCase().split('/')
      out.push({
        key: r.key, status: p.status === 'closed' ? 'exited' : 'active', chain: p.chain, kind: 'own', words: [a, b ?? '', p.pair.toLowerCase(), p.pool.toLowerCase()], name: `$${r.symbol}`,
        fees: r.feesUsd, apr: r.apr, pnlPct: r.principalUsd / Math.max(1e-9, r.depositUsd), won: r.principalUsd + r.feesUsd > 0,
        size: r.valueUsd ?? r.depositUsd, openedAt: r.openedAt, row: r, card: <OwnLpCard key={r.key} p={p} now={w.now} />,
      })
    }
    return out
  }, [all, w, v])
  const list = useMemo(() => {
    const query = q.trim().toLowerCase().replace(/^\$/, '')
    const key: Record<Sort, (p: Item) => number> = {
      fees: (p) => p.fees,
      apr: (p) => p.apr,
      pnl: (p) => p.pnlPct,
      value: (p) => p.size,
      newest: (p) => p.openedAt,
    }
    return items
      .filter((p) => status === 'all' || p.status === status)
      .filter((p) => chain === 'all' || p.chain === chain)
      .filter((p) => kind === 'all' || p.kind === kind)
      .filter((p) => !query || p.words.some((x) => (x.startsWith('0x') && x.length === 42 ? x === query : x.includes(query))))
      .sort((a, b) => key[sort](b) - key[sort](a))
  }, [items, status, chain, kind, sort, q])
  const rlp = ratchetLpView(w)
  const showRlp = list.some((p) => p.kind === 'mm')
  const reviewRows: ReviewRow[] = useMemo(
    () =>
      items
        .filter((p) => p.status === 'active')
        .map((p) => ({ key: p.key, name: p.name, strategy: `${CHAINS.find((c) => c.id === p.chain)?.name.replace(' Chain', '') ?? p.chain} · ${(KINDS.find((k) => k.value === p.kind)?.label ?? '').replace('Strategy · ', '')}`, sizeUsd: p.size, feesUsd: p.fees, openedAt: p.openedAt, pnlPct: p.pnlPct })),
    [items],
  )

  // the books' own counts and fees: the server sends only the latest rows of the dollar picks and the
  // market making, so the list can be shorter than the totals
  const counts = positionCounts(w)
  const fees = feesEarned(w)
  const best = [...items].sort((a, b) => b.fees - a.fees)[0]
  const opened = counts.opened
  const activeCount = counts.active
  const closedCount = counts.closed
  const winners = counts.closedAhead
  const chainOptions: { value: ChainId | 'all'; label: string }[] = [{ value: 'all', label: 'Chain · All' }, ...CHAINS.map((c) => ({ value: c.id, label: `Chain · ${c.name.replace(' Chain', '')}` }))]

  return (
    <div>
      <PageHead eyebrow="Pools" title="Every position the agent has opened">
        Live and closed, with what went in, what it earned for the burn and how the principal did. Fees never go back to the treasury: each one is spent on buying back ${TOKEN}.
      </PageHead>

      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Stat label="Positions opened" value={opened} sub={`${activeCount} active, ${closedCount} closed`} />
        <Stat label="Fees earned" value={fmtUsd(fees)} sub={`all of it buys and burns $${TOKEN}`} accent />
        <Stat label="Closed with a profit" value={`${closedCount ? Math.round((winners / closedCount) * 100) : 0}%`} sub={`principal change plus fees, on ${closedCount} closed position${closedCount === 1 ? '' : 's'}`} />
        <Stat label="Top earner" value={best ? <span className={best.name.length > 6 ? 'text-[24px] sm:text-[40px]' : ''}>{best.name}</span> : '—'} sub={best ? `${fmtUsd(best.fees)} in fees` : 'no positions yet'} />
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
        {!list.length ? (
          <Empty title={items.length ? 'No positions match' : 'No positions yet'}>{items.length ? 'Try another chain, strategy or status.' : 'The agent is screening new pools. Its decisions are in the log on the Agent page.'}</Empty>
        ) : view === 'grid' ? (
          <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">{list.map((p) => p.card)}</div>
        ) : (
          <Card pad={false}>
            <PositionsTable list={list.map((p) => p.row)} w={w} />
          </Card>
        )}
        {showRlp && rlp && <RatchetLpNote view={rlp} />}
      </div>

      <CapitalReview rows={reviewRows} idleUsd={w.treasury.idleUsd} now={w.now} />
    </div>
  )
}
