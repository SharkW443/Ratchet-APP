import { Link } from 'react-router-dom'
import { changeSinceLaunch, marketCap, type IndexToken } from '../lib/engine'
import { fmtUsd, timeAgo } from '../lib/format'
import { useMarket } from '../lib/store'
import { BasketBar } from './BasketBar'
import { SplitBadge } from './SplitBadge'
import { TokenArt } from './TokenArt'
import { Delta } from './ui'

export function Age({ t }: { t: number }) {
  const now = useMarket((s) => s.now)
  const fresh = now - t < 10 * 60_000
  return <span className={`label ${fresh ? '!text-accent' : ''}`}>{fresh ? 'Just now' : `${timeAgo(t, now)} ago`}</span>
}

function Figures({ idx, big = false }: { idx: IndexToken; big?: boolean }) {
  return (
    <div className="flex items-end justify-between gap-3">
      <div className="min-w-0">
        <p className="label">
          Mcap <Delta value={changeSinceLaunch(idx)} />
        </p>
        <p className={`font-serif leading-none num ${big ? 'mt-1 text-[30px]' : 'mt-1 text-[26px]'}`}>{fmtUsd(marketCap(idx))}</p>
      </div>
      <div className="flex shrink-0 items-end gap-2">
        <div className="text-right">
          <p className="label">Fees</p>
          <p className="mt-0.5 text-[15px] font-semibold num">{fmtUsd(idx.holdersUsd + idx.creatorUsd + idx.burnUsd + idx.lockedUsd)}</p>
        </div>
        <SplitBadge split={idx.split} />
      </div>
    </div>
  )
}

const basketOf = (idx: IndexToken) => idx.pools.map((p) => ({ asset: p.asset, weight: p.weight }))

export function RankBadge({ rank, size = 'md' }: { rank: number; size?: 'md' | 'lg' }) {
  const first = rank === 1
  return (
    <span
      className={`inline-flex items-center justify-center rounded-md border font-semibold num ${size === 'lg' ? 'h-9 w-8 text-xl' : 'h-8 w-7 text-lg'} ${
        first ? 'border-accent bg-accent text-accent-ink shadow-[0_3px_0_#a8430d]' : 'border-line-2 bg-card-2 text-ink shadow-[0_3px_0_#0b0b0b]'
      }`}
    >
      {rank}
    </span>
  )
}

export function TopIndexCard({ idx, rank }: { idx: IndexToken; rank?: number }) {
  return (
    <Link
      to={`/coin/${idx.id}`}
      className={`group block overflow-hidden rounded-2xl border bg-card transition-transform hover:-translate-y-0.5 ${idx.protocolToken ? 'border-accent' : 'border-line'}`}
    >
      <div className="relative">
        <TokenArt image={idx.image} seed={idx.artSeed} ticker={idx.ticker} className="aspect-square w-full" />
        <div className="absolute right-3 top-3">
          {idx.protocolToken ? <span className="rounded-md bg-accent px-2 py-1 text-[11px] font-semibold text-accent-ink">Protocol token</span> : rank ? <RankBadge rank={rank} /> : null}
        </div>
      </div>
      <div className="space-y-3 p-3">
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0">
            <p className="truncate text-[15px] font-semibold">{idx.name}</p>
            <p className="text-[13px] text-muted">{idx.ticker}</p>
          </div>
          <Age t={idx.createdAt} />
        </div>
        <Figures idx={idx} />
      </div>
      <BasketBar basket={basketOf(idx)} height={28} />
    </Link>
  )
}

export function IndexRowCard({ idx }: { idx: IndexToken }) {
  return (
    <Link to={`/coin/${idx.id}`} className="block overflow-hidden rounded-2xl border border-line bg-card transition-colors hover:border-line-2 hover:bg-card-2">
      <div className="flex">
        <TokenArt image={idx.image} seed={idx.artSeed} ticker={idx.ticker} className="h-[104px] w-[104px] shrink-0" />
        <div className="flex min-w-0 flex-1 flex-col justify-between gap-2 p-3">
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0">
              <p className="truncate text-[15px] font-semibold">{idx.name}</p>
              <p className="text-[13px] text-muted">{idx.ticker}</p>
            </div>
            <Age t={idx.createdAt} />
          </div>
          <Figures idx={idx} />
        </div>
      </div>
      <BasketBar basket={basketOf(idx)} height={26} />
    </Link>
  )
}
