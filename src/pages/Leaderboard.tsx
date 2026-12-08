import { useMemo, useState } from 'react'
import { Link } from 'react-router-dom'
import { BasketBar } from '../components/BasketBar'
import { Age, RankBadge } from '../components/IndexCards'
import { SplitBadge } from '../components/SplitBadge'
import { TokenArt } from '../components/TokenArt'
import { Delta } from '../components/ui'
import { APP_NAME, CHAIN_NAME } from '../lib/config'
import { changeSinceLaunch, marketCap, volume24h, type IndexToken } from '../lib/engine'
import { fmtUsd } from '../lib/format'
import { useMarket } from '../lib/store'

type By = 'mcap' | 'volume' | 'fees'
const distributed = (i: IndexToken) => i.holdersUsd + i.creatorUsd + i.burnUsd + i.lockedUsd

export function Leaderboard() {
  const indexes = useMarket((s) => s.indexes)
  const ids = useMarket((s) => s.ids)
  const now = useMarket((s) => s.now)
  const [by, setBy] = useState<By>('mcap')
  const [limit, setLimit] = useState(20)
  const ranked = useMemo(() => {
    const list = ids.map((id) => indexes[id])
    const key = (i: IndexToken) => (by === 'mcap' ? marketCap(i) : by === 'volume' ? volume24h(i, now) : distributed(i))
    return list.sort((a, b) => key(b) - key(a))
  }, [ids, indexes, by, now])

  return (
    <div className="pt-4">
      <p className="text-[13px] text-muted">
        Built on top of <span className="text-ink">{CHAIN_NAME}</span>
      </p>
      <h1 className="mt-3 text-[34px] font-semibold tracking-tight sm:text-[40px]">{APP_NAME} Leaderboard</h1>
      <div className="mt-2 flex flex-wrap items-center justify-between gap-3">
        <p className="text-[15px] text-muted">The top indexes, ranked by {by === 'mcap' ? 'market cap' : by === 'volume' ? '24h volume' : 'fees distributed'}.</p>
        <div className="flex gap-1" role="group" aria-label="Rank by">
          {(
            [
              ['mcap', 'Market cap'],
              ['volume', '24h volume'],
              ['fees', 'Fees'],
            ] as [By, string][]
          ).map(([k, l]) => (
            <button key={k} className="chip min-h-[40px]" aria-pressed={by === k} onClick={() => setBy(k)}>
              {l}
            </button>
          ))}
        </div>
      </div>

      <ol className="mt-8 border-t border-line">
        {ranked.slice(0, limit).map((i, n) => (
          <li key={i.id} className="border-b border-line">
            <Link to={`/coin/${i.id}`} className="flex items-center gap-3 px-1 py-4 transition-colors hover:bg-card sm:gap-5 sm:px-2">
              <RankBadge rank={n + 1} size="lg" />
              <TokenArt image={i.image} seed={i.artSeed} ticker={i.ticker} className="h-14 w-14 shrink-0 rounded-xl sm:h-[72px] sm:w-[72px]" />
              <div className="min-w-0 flex-1">
                <p className="truncate font-semibold">{i.name}</p>
                <p className="text-[13px] text-muted">{i.ticker}</p>
                <p className="mt-1 hidden sm:block">
                  <span className="label">Age </span>
                  <Age t={i.createdAt} />
                </p>
                <div className="mt-1.5 hidden w-[180px] overflow-hidden rounded-[5px] sm:block">
                  <BasketBar basket={i.pools.map((p) => ({ asset: p.asset, weight: p.weight }))} height={22} showPct iconSize={14} />
                </div>
              </div>
              <div className="hidden items-center gap-2 md:flex">
                <div className="text-right">
                  <p className="label">{by === 'volume' ? '24h vol' : 'Fees'}</p>
                  <p className="text-[15px] font-semibold num">{fmtUsd(by === 'volume' ? volume24h(i, now) : distributed(i))}</p>
                </div>
                <SplitBadge split={i.split} size={30} />
              </div>
              <div className="w-[120px] shrink-0 text-right sm:w-[160px]">
                <p className="label">
                  Mcap <Delta value={changeSinceLaunch(i)} />
                </p>
                <p className="mt-1 font-serif text-[26px] leading-none num sm:text-[32px]">{fmtUsd(marketCap(i))}</p>
              </div>
            </Link>
          </li>
        ))}
      </ol>
      {ranked.length > limit && (
        <div className="mt-6 text-center">
          <button className="btn btn-ghost" onClick={() => setLimit((l) => l + 20)}>
            Show more
          </button>
        </div>
      )}
    </div>
  )
}
