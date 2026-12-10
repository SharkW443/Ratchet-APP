import { ArrowLeft, ExternalLink } from 'lucide-react'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { Link, useParams } from 'react-router-dom'
import type { Address } from 'viem'
import { Card, PageHead, Stat, copy } from '../components/kit'
import { TxFlowView, useChainWallet, useTxFlow } from '../components/TxFlow'
import { Empty, toast } from '../components/ui'
import { getChain, type ChainId } from '../lib/chains'
import { fmtNum, fmtPrice, fmtUsd, shortAddr, timeAgo } from '../lib/format'
import { quoteTrade } from '../lib/indexMath'
import { INDEX_KEY, TOKEN_DECIMALS, indexKey, onFirstLauncher, poolState, type IndexAccount, type IndexDetail, type IndexPool } from '../lib/indexes'
import { claimCreatorTx, claimTx, tradeTx, type PoolKey } from '../lib/indexTx'
import { approvals, balance } from '../lib/lp'
import { signedPct, usePoolsApi } from '../lib/pools'
import { Weights } from './Indexes'
import { API } from '../lib/api'

const SLIPPAGE_PCT = 1
const num = (s: string) => Number(s.replace(/[$,\s]/g, ''))
const toRaw = (x: number, decimals: number) => BigInt(Math.floor(x * 10 ** Math.min(decimals, 12))) * 10n ** BigInt(Math.max(0, decimals - 12))
const human = (raw: bigint | string, decimals: number) => Number(BigInt(raw)) / 10 ** decimals

export function IndexPage() {
  const { chain, id } = useParams()
  const url = chain && id && INDEX_KEY.test(id) ? `${API}/api/indexes/index?chain=${chain}&id=${id}` : null
  const { data: x, error } = usePoolsApi<IndexDetail>(url, 15_000)
  if (!url) return <Empty title="No such index" />
  if (!x) return error ? <Empty title="This index is not available">{error}</Empty> : <Empty title="Loading the index…" />
  const ch = getChain(x.chain)
  return (
    <div>
      <Link to="/indexes" className="mb-4 inline-flex items-center gap-1.5 text-[13px] text-muted hover:text-ink">
        <ArrowLeft size={14} /> All indexes
      </Link>
      <PageHead eyebrow={`Index #${x.id}${onFirstLauncher(x) ? ' · first launchpad' : ''} · ${ch.name}`} title={<>${x.symbol} <span className="text-muted">· {x.name}</span></>}>
        {x.about || `An index of ${x.pools.map((p) => p.asset.symbol).join(', ')}.`}
      </PageHead>
      <div className="mb-6 max-w-[560px]">
        <Weights x={x} />
      </div>
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <Stat label="Price" value={x.priceUsd !== null ? fmtPrice(x.priceUsd) : '–'} sub={x.sinceLaunchPct !== null ? `${signedPct(x.sinceLaunchPct, 1)} since launch` : undefined} accent />
        <Stat label="Value of the supply" value={x.fdvUsd !== null ? fmtUsd(x.fdvUsd, { compact: true }) : '–'} sub="1 billion tokens" />
        <Stat label="Paid into the pools" value={fmtUsd(x.raisedUsd, { compact: true })} sub="assets buyers brought in, still in the pools" />
        <Stat label="Volume 24h" value={fmtUsd(x.volume24hUsd, { compact: true })} sub={`${fmtNum(x.trades, 0)} trades · ${x.holders} holder${x.holders === 1 ? '' : 's'}`} />
      </div>

      <div className="mt-6 grid gap-4 lg:grid-cols-[1fr_400px]">
        <div className="space-y-4">
          <Card title="Pools" pad={false}>
            <div className="overflow-x-auto">
              <table className="w-full text-[13px]">
                <thead>
                  <tr className="label text-left">
                    <th className="px-4 py-2.5 font-normal">Pool</th>
                    <th className="px-4 py-2.5 text-right font-normal">Weight</th>
                    <th className="px-4 py-2.5 text-right font-normal">Price here</th>
                    <th className="px-4 py-2.5 text-right font-normal">Paid in</th>
                    <th className="px-4 py-2.5 text-right font-normal">Tokens left</th>
                    <th className="px-4 py-2.5 text-right font-normal">Volume 24h</th>
                  </tr>
                </thead>
                <tbody>
                  {x.pools.map((p) => (
                    <tr key={p.k} className="border-t border-line">
                      <td className="px-4 py-2.5">
                        <Link to={`/explore/${x.chain}/${p.poolId}`} className="hover:underline">
                          ${x.symbol}/{p.asset.symbol}
                        </Link>
                      </td>
                      <td className="num px-4 py-2.5 text-right">{+p.weightPct.toFixed(2)}%</td>
                      <td className="num px-4 py-2.5 text-right">{p.tokenUsd !== null ? fmtPrice(p.tokenUsd) : p.tokenInAsset !== null ? `${fmtNum(p.tokenInAsset, 8)} ${p.asset.symbol}` : '–'}</td>
                      <td className="num px-4 py-2.5 text-right">{p.assetIn !== null ? `${fmtNum(p.assetIn, 4)} ${p.asset.symbol}` : '–'}</td>
                      <td className="num px-4 py-2.5 text-right">{p.tokensLeft !== null ? `${fmtNum(p.tokensLeft / 1e6, 2)}M` : '–'}</td>
                      <td className="num px-4 py-2.5 text-right">{fmtUsd(p.volume24hUsd)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <p className="px-4 pb-4 pt-2 text-[12px] leading-relaxed text-dim">
              Each pool prices the token on its own. Buying where it is cheapest pulls the prices together. A pool can only buy back as many tokens as were sold into it: selling stops at the launch price.
            </p>
          </Card>

          <Card title="Fees">
            <p className="text-[14px] leading-relaxed">
              Every trade pays {x.feePct}% in the pool's asset: {fmtNum(x.split.protocolPct, 1)}% to the Ratchet treasury for $RATCHET buybacks, {fmtNum(x.split.holdersPct, 1)}% to holders by the share of tokens they hold, {fmtNum(x.split.creatorPct, 1)}% to the creator.
            </p>
            <div className="mt-4 grid gap-3 sm:grid-cols-3">
              <Stat label="Fees 24h" value={fmtUsd(x.fees24hUsd)} />
              <Stat label="Fees since launch" value={fmtUsd(x.feesUsd)} />
              <Stat label="Earned by holders" value={fmtUsd(x.holdersEarnedUsd)} />
            </div>
            <p className="mt-3 text-[12px] text-dim">Pools and wallets the launchpad holds for others (Uniswap, the launchpad itself) do not count as holders. While no one holds the token, the holders' part goes to the creator.</p>
          </Card>

          <Card title="Top holders">
            {x.topHolders.length ? (
              <ul className="space-y-1.5 text-[13px]">
                {x.topHolders.map((h) => (
                  <li key={h.address} className="flex items-center justify-between gap-3">
                    <button className="font-mono text-muted hover:text-ink" onClick={() => copy(h.address)} title="Copy the address">
                      {shortAddr(h.address)}
                      {h.address === x.creator ? ' · creator' : ''}
                    </button>
                    <span className="num">
                      {fmtNum(h.tokens, 0)} <span className="text-dim">({fmtNum(h.pct, 3)}%)</span>
                    </span>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-[13px] text-muted">Nobody holds ${x.symbol} yet.</p>
            )}
          </Card>

          <Card title="On chain">
            <ul className="space-y-1.5 text-[13px]">
              <Row label="Token" value={x.token} chain={x.chain} />
              <Row label="Launchpad (Uniswap v4 hook)" value={x.launcher} chain={x.chain} />
              <Row label="Creator" value={x.creator} chain={x.chain} />
              <li className="text-muted">
                Launched {timeAgo(x.launchedAt, Date.now())} ago
                {ch.explorer && (
                  <a className="ml-2 inline-flex items-center gap-1 hover:text-ink" href={`${ch.explorer}/tx/${x.launchTx}`} target="_blank" rel="noreferrer">
                    transaction <ExternalLink size={12} />
                  </a>
                )}
              </li>
            </ul>
          </Card>
        </div>

        <div className="space-y-4 lg:sticky lg:top-4 lg:self-start">
          <Trade x={x} />
          <Rewards x={x} />
        </div>
      </div>
    </div>
  )
}

function Row({ label, value, chain }: { label: string; value: string; chain: ChainId }) {
  const ex = getChain(chain).explorer
  return (
    <li className="flex flex-wrap items-center justify-between gap-2">
      <span className="text-muted">{label}</span>
      <span className="flex items-center gap-2 font-mono">
        <button onClick={() => copy(value)} title="Copy the address" className="hover:text-ink">
          {shortAddr(value)}
        </button>
        {ex && (
          <a href={`${ex}/address/${value}`} target="_blank" rel="noreferrer" className="text-muted hover:text-ink" aria-label={`${label} on the explorer`}>
            <ExternalLink size={12} />
          </a>
        )}
      </span>
    </li>
  )
}

/** The cheapest pool for a buy (lowest token price in dollars), the dearest for a sell. */
function bestPool(x: IndexDetail, side: 'buy' | 'sell'): number {
  const priced = x.pools.filter((p) => p.tokenUsd !== null && poolState(p))
  if (!priced.length) return x.pools[0]?.k ?? 0
  return priced.reduce((b, p) => ((side === 'buy' ? p.tokenUsd! < b.tokenUsd! : p.tokenUsd! > b.tokenUsd!) ? p : b)).k
}

function Trade({ x }: { x: IndexDetail }) {
  const [side, setSide] = useState<'buy' | 'sell'>('buy')
  const [k, setK] = useState<number | null>(null)
  const [amountText, setAmountText] = useState('')
  const { gate, owner } = useChainWallet(x.chain, 'Connect a wallet to trade')
  const flow = useTxFlow(x.chain)
  const pool: IndexPool = x.pools.find((p) => p.k === (k ?? bestPool(x, side))) ?? x.pools[0]
  const [bal, setBal] = useState<{ asset: bigint; token: bigint } | null>(null)

  const refresh = useCallback(async () => {
    if (!owner) return
    try {
      const [asset, token] = await Promise.all([balance(pool.asset.address, owner), balance(x.token, owner)])
      setBal({ asset, token })
    } catch {
      setBal(null)
    }
  }, [owner, pool.asset.address, x.token])
  useEffect(() => void refresh(), [refresh])

  const st = poolState(pool)
  const amount = num(amountText)
  const inDecimals = side === 'buy' ? pool.asset.decimals : TOKEN_DECIMALS
  const raw = amount > 0 ? toRaw(amount, inDecimals) : 0n
  const q = useMemo(() => (st && raw > 0n ? quoteTrade(st, side, Number(raw), x.feePct * 100) : null), [st, raw, side, x.feePct])
  const outDecimals = side === 'buy' ? TOKEN_DECIMALS : pool.asset.decimals
  const out = q ? q.out / 10 ** outDecimals : 0
  const outSymbol = side === 'buy' ? `$${x.symbol}` : pool.asset.symbol
  const minOut = q ? BigInt(Math.floor(q.out * (1 - SLIPPAGE_PCT / 100))) : 0n
  const usdIn = side === 'buy' ? (pool.asset.usd !== null ? amount * pool.asset.usd : null) : pool.tokenUsd !== null ? amount * pool.tokenUsd : null

  const review = () =>
    void flow.review(owner!, async () => {
      if (!st || !q || raw <= 0n) throw new Error('Enter an amount.')
      if (q.partial) throw new Error(`This pool can only buy back part of that: it holds ${fmtNum(pool.assetIn ?? 0, 6)} ${pool.asset.symbol}. Sell less, or in another pool.`)
      const have = side === 'buy' ? bal?.asset : bal?.token
      if (have !== undefined && have < raw) throw new Error(`You hold ${fmtNum(human(have, inDecimals), 6)} ${side === 'buy' ? pool.asset.symbol : `$${x.symbol}`}.`)
      const tin = (side === 'buy' ? pool.asset.address : x.token) as Address
      const router = getChain(x.chain).v4.universalRouter as Address
      return [
        ...(await approvals(x.chain, tin, side === 'buy' ? pool.asset.symbol : x.symbol, owner!, raw, router)),
        tradeTx(x.chain, pool.key as PoolKey, pool.tokenIs0, side, raw, minOut, x.symbol),
      ]
    })

  const sign = () =>
    void flow.go(owner!, () => {
      toast(side === 'buy' ? 'Bought' : 'Sold', `$${x.symbol}`)
      setAmountText('')
      void refresh()
      window.dispatchEvent(new Event('ratchet:index'))
      return side === 'buy' ? `Bought $${x.symbol}. From now on you earn a share of its trading fees.` : `Sold $${x.symbol}.`
    })

  return (
    <Card title="Trade">
      <div className="flex gap-2" role="group" aria-label="Side">
        {(['buy', 'sell'] as const).map((s) => (
          <button key={s} className="chip" aria-pressed={side === s} onClick={() => { setSide(s); setK(null); flow.reset() }}>
            {s === 'buy' ? 'Buy' : 'Sell'}
          </button>
        ))}
      </div>
      <label className="mt-4 block">
        <span className="label">{side === 'buy' ? 'Pay with' : 'Receive'}</span>
        <select className="field mt-1.5 !min-h-[40px] w-full" value={pool.k} onChange={(e) => { setK(Number(e.target.value)); flow.reset() }}>
          {x.pools.map((p) => (
            <option key={p.k} value={p.k}>
              {p.asset.symbol} · token at {p.tokenUsd !== null ? fmtPrice(p.tokenUsd) : '–'}
              {p.k === bestPool(x, side) ? (side === 'buy' ? ' · cheapest' : ' · best price') : ''}
            </option>
          ))}
        </select>
      </label>
      <label className="mt-3 block">
        <span className="label">{side === 'buy' ? `Amount of ${pool.asset.symbol}` : `Amount of $${x.symbol}`}</span>
        <input className="field mt-1.5 w-full font-mono" inputMode="decimal" value={amountText} placeholder="0" onChange={(e) => { setAmountText(e.target.value); flow.reset() }} />
      </label>
      {bal && (
        <p className="mt-1.5 flex items-center justify-between text-[12px] text-dim">
          <span>
            You hold {fmtNum(human(bal.asset, pool.asset.decimals), 6)} {pool.asset.symbol} and {fmtNum(human(bal.token, TOKEN_DECIMALS), 2)} ${x.symbol}
          </span>
          {side === 'sell' && bal.token > 0n && (
            <button className="underline hover:text-ink" onClick={() => setAmountText(String(human(bal.token, TOKEN_DECIMALS)))}>
              max
            </button>
          )}
        </p>
      )}
      {q && (
        <div className="mt-3 space-y-1 rounded-lg border border-line p-3 text-[13px]">
          <p>
            You get about <span className="num">{fmtNum(out, side === 'buy' ? 2 : 6)}</span> {outSymbol}
            {usdIn !== null && <span className="text-dim"> (for {fmtUsd(usdIn)})</span>}
          </p>
          <p className="text-muted">
            Fee {fmtNum(q.fee / 10 ** pool.asset.decimals, 6)} {pool.asset.symbol} ({x.feePct}%) · price moves {fmtNum(q.impactPct, 2)}% · at least {fmtNum(Number(minOut) / 10 ** outDecimals, side === 'buy' ? 2 : 6)} {outSymbol}
          </p>
          {q.partial && <p className="text-down">This pool cannot take that many tokens back: it only pays out what buyers paid in.</p>}
        </div>
      )}
      <div className="mt-4">
        {gate ?? (
          <button className="btn btn-primary min-h-[44px] w-full px-5 text-[13px]" disabled={!q || flow.busy} onClick={review}>
            Review and simulate
          </button>
        )}
      </div>
      <TxFlowView flow={flow} onSign={sign} />
      <p className="mt-3 text-[11.5px] leading-relaxed text-dim">
        Trades go through Uniswap's Universal Router straight to the index pool, with at most {SLIPPAGE_PCT}% less than quoted. Approvals are for this amount only.
      </p>
    </Card>
  )
}

function Rewards({ x }: { x: IndexDetail }) {
  const { gate, owner } = useChainWallet(x.chain, 'Connect to see your share')
  const flow = useTxFlow(x.chain)
  const [acct, setAcct] = useState<IndexAccount | null>(null)
  const [err, setErr] = useState<string | null>(null)

  const load = useCallback(async () => {
    if (!owner) return
    try {
      const res = await fetch(`${API}/api/indexes/account?chain=${x.chain}&id=${indexKey(x)}&account=${owner}`, { cache: 'no-store' })
      const body = await res.json()
      if (!res.ok) throw new Error(body?.error ?? `The server answered ${res.status}`)
      setAcct(body as IndexAccount)
      setErr(null)
    } catch (e) {
      setErr((e as Error).message)
    }
  }, [owner, x.chain, x.id, x.key])
  useEffect(() => {
    void load()
    const t = setInterval(() => void load(), 20_000)
    const on = () => void load()
    window.addEventListener('ratchet:index', on)
    return () => {
      clearInterval(t)
      window.removeEventListener('ratchet:index', on)
    }
  }, [load])

  const list = (xs: string[]) =>
    x.pools
      .map((p) => ({ p, v: BigInt(xs[p.k] ?? '0') }))
      .filter((r) => r.v > 0n)
      .map((r) => `${fmtNum(human(r.v, r.p.asset.decimals), 6)} ${r.p.asset.symbol}`)
      .join(' + ')
  const has = (xs?: string[]) => Boolean(xs?.some((v) => BigInt(v) > 0n))

  return (
    <Card title="Your fee share">
      {gate ? (
        <div>{gate}</div>
      ) : !acct ? (
        <p className="text-[13px] text-muted">{err ?? 'Loading…'}</p>
      ) : (
        <div className="space-y-3 text-[13px]">
          <p>
            You hold <span className="num">{fmtNum(human(acct.balance, TOKEN_DECIMALS), 2)}</span> ${x.symbol}
            {x.priceUsd !== null && <span className="text-dim"> ({fmtUsd(human(acct.balance, TOKEN_DECIMALS) * x.priceUsd)})</span>}.
          </p>
          <p>
            Ready to claim: {has(acct.claimable) ? <span className="num">{list(acct.claimable)}</span> : 'nothing yet'}
            {acct.claimableUsd > 0 && <span className="text-dim"> ({fmtUsd(acct.claimableUsd)})</span>}
          </p>
          {acct.creator && (
            <p>
              Creator share: {has(acct.creator.claimable) ? <span className="num">{list(acct.creator.claimable)}</span> : 'nothing yet'}
              {acct.creator.claimableUsd > 0 && <span className="text-dim"> ({fmtUsd(acct.creator.claimableUsd)})</span>}
            </p>
          )}
          <div className="flex flex-wrap gap-2">
            <button className="btn btn-primary min-h-[40px] px-4 text-[13px]" disabled={!has(acct.claimable) || flow.busy} onClick={() => void flow.review(owner!, async () => [claimTx(x.launcher as Address, x.id, x.symbol)])}>
              Claim
            </button>
            {acct.creator && (
              <button className="btn btn-ghost min-h-[40px] px-4 text-[13px]" disabled={!has(acct.creator.claimable) || flow.busy} onClick={() => void flow.review(owner!, async () => [claimCreatorTx(x.launcher as Address, x.id, x.symbol)])}>
                Pay out creator share
              </button>
            )}
          </div>
          <TxFlowView
            flow={flow}
            onSign={() =>
              void flow.go(owner!, () => {
                toast('Claimed', `$${x.symbol} fees`)
                void load()
                return 'Paid to your wallet.'
              })
            }
          />
        </div>
      )}
      <p className="mt-3 text-[11.5px] leading-relaxed text-dim">Fees pile up per asset while you hold. Moving tokens to another wallet moves your share of future fees with them; what you already earned stays claimable here.</p>
    </Card>
  )
}
