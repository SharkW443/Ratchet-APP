import { ArrowUpRight, Plus } from 'lucide-react'
import { Link } from 'react-router-dom'
import { ChainBadge, PageHead, Tag } from '../components/kit'
import { Empty } from '../components/ui'
import { getChain } from '../lib/chains'
import { fmtPrice, fmtUsd, timeAgo } from '../lib/format'
import { indexKey, type IndexSummary, type LaunchpadChain } from '../lib/indexes'
import { signedPct, usePoolsApi } from '../lib/pools'
import { API } from '../lib/api'

export function Indexes() {
  const { data, error } = usePoolsApi<{ chains: LaunchpadChain[] }>(`${API}/api/indexes`, 20_000)
  const chains = data?.chains ?? []
  const live = chains.filter((c) => c.deployed)
  const list = live.flatMap((c) => c.indexes).sort((a, b) => b.volume24hUsd - a.volume24hUsd || b.raisedUsd - a.raisedUsd)
  return (
    <div>
      <PageHead eyebrow="Indexes" title="One token, a basket of assets">
        An index token trades in one pool per asset, each holding a set share of the token supply. Every trade pays 1% in the asset, and part of it goes to everyone who holds the token. The liquidity is locked forever: nobody can pull it, not even the creator. The launchpad contracts have not had an external audit yet. Launch and trade only what you can afford to lose.
      </PageHead>
      <div className="flex flex-wrap items-center gap-3">
        <Link to="/indexes/new" className="btn btn-primary inline-flex min-h-[44px] items-center gap-2 px-5 text-[13px]">
          <Plus size={15} /> Launch an index
        </Link>
        {chains.map((c) => (
          <span key={c.chain} className="inline-flex items-center gap-2 text-[13px] text-muted">
            <ChainBadge chain={c.chain} short />
            {c.deployed ? `${c.indexes.length} index${c.indexes.length === 1 ? '' : 'es'}` : 'opens soon'}
          </span>
        ))}
      </div>
      <div className="mt-8">
        {!data && !error ? (
          <Empty title="Loading indexes…" />
        ) : error && !data ? (
          <Empty title="Indexes are not available">{error}</Empty>
        ) : !live.length ? (
          <Soon />
        ) : !list.length ? (
          <Empty title="No index yet">Be the first: pick the assets, their weights and the starting value, and launch from your wallet.</Empty>
        ) : (
          <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
            {list.map((x) => (
              <IndexCard key={`${x.chain}-${indexKey(x)}`} x={x} />
            ))}
          </div>
        )}
      </div>
      <HowItWorks />
    </div>
  )
}

function Soon() {
  return (
    <section className="panel p-6">
      <p className="font-display text-[26px] leading-none">The index launchpad opens soon</p>
      <p className="mt-3 max-w-[720px] text-[14px] leading-relaxed text-muted">
        The contracts are written and tested against the real Uniswap v4 on Robinhood Chain and Elysium. They are not deployed yet. This page lists every index as soon as they are.
      </p>
    </section>
  )
}

export function Weights({ x }: { x: Pick<IndexSummary, 'pools'> }) {
  return (
    <div>
      <div className="flex h-2 overflow-hidden rounded-full bg-line" aria-hidden="true">
        {x.pools.map((p, i) => (
          <span key={p.k} style={{ width: `${p.weightPct}%`, opacity: 1 - i * 0.17 }} className="h-full border-r-2 border-bg bg-accent last:border-r-0" />
        ))}
      </div>
      <p className="mt-2 font-mono text-[11px] uppercase tracking-[0.08em] text-muted">{x.pools.map((p) => `${p.asset.symbol} ${+p.weightPct.toFixed(2)}%`).join(' · ')}</p>
    </div>
  )
}

function IndexCard({ x }: { x: IndexSummary }) {
  return (
    <Link to={`/indexes/${x.chain}/${indexKey(x)}`} className="panel group flex flex-col p-5 transition-colors hover:border-line-2">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="truncate font-display text-[26px] leading-none">${x.symbol}</p>
          <p className="mt-1.5 truncate text-[14px] text-muted">{x.name}</p>
        </div>
        <ChainBadge chain={x.chain} short />
      </div>
      <div className="mt-4">
        <Weights x={x} />
      </div>
      <div className="mt-4 grid grid-cols-3 gap-3">
        <Mini label="Price" value={x.priceUsd !== null ? fmtPrice(x.priceUsd) : '–'} sub={x.sinceLaunchPct !== null ? `${signedPct(x.sinceLaunchPct, 1)} since launch` : undefined} />
        <Mini label="Value" value={x.fdvUsd !== null ? fmtUsd(x.fdvUsd, { compact: true }) : '–'} sub="1B tokens" />
        <Mini label="Volume 24h" value={fmtUsd(x.volume24hUsd, { compact: true })} sub={`${x.holders} holder${x.holders === 1 ? '' : 's'}`} />
      </div>
      <div className="mt-auto flex items-center justify-between pt-5 text-[12px] text-dim">
        <span>
          Launched {timeAgo(x.launchedAt, Date.now())} ago on {getChain(x.chain).name}
        </span>
        <span className="inline-flex items-center gap-1 text-muted group-hover:text-ink">
          Open <ArrowUpRight size={13} />
        </span>
      </div>
    </Link>
  )
}

function Mini({ label, value, sub }: { label: string; value: string; sub?: string }) {
  return (
    <div>
      <p className="label">{label}</p>
      <p className="num mt-1.5 text-[18px]">{value}</p>
      {sub && <p className="mt-0.5 text-[11.5px] text-dim">{sub}</p>}
    </div>
  )
}

function HowItWorks() {
  const steps = [
    ['Pick the basket', 'Two to five assets the launchpad reviewed, each at least 5% of the index. Weights decide how much of the 1 billion tokens each pool starts with.'],
    ['Set the starting value', 'The dollar value of the whole supply at launch sets the opening price in every pool. Pools start with tokens only: the first buyers bring the assets in.'],
    ['Share the fees', 'Every trade pays 1% in the asset. The Ratchet treasury takes 30% for $RATCHET buybacks; the creator chooses how the rest splits between holders and themselves. Holders claim their part any time.'],
    ['Locked for good', 'Liquidity cannot be removed, the supply is fixed, and the token has no owner. What you see on chain is all there is.'],
  ]
  return (
    <section className="mt-12">
      <h2 className="label !text-ink">How an index works</h2>
      <div className="mt-4 grid gap-3 md:grid-cols-2 xl:grid-cols-4">
        {steps.map(([t, d], i) => (
          <div key={t} className="panel p-5">
            <Tag>{`Step ${i + 1}`}</Tag>
            <p className="mt-3 text-[16px]">{t}</p>
            <p className="mt-2 text-[13.5px] leading-relaxed text-muted">{d}</p>
          </div>
        ))}
      </div>
      <p className="mt-4 max-w-[760px] text-[13px] leading-relaxed text-dim">
        An index token is not a fund: nobody rebalances it and it gives no claim on the assets in its pools. Its price in each pool moves with trading in that pool. Fee shares depend on trading volume, which can be zero.
      </p>
    </section>
  )
}
