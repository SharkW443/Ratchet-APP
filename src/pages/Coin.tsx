import { ArrowDownUp, ArrowLeft, CandlestickChart, ChevronDown, Copy, FileText, Globe, LineChart } from 'lucide-react'
import { useMemo, useState, type ReactNode } from 'react'
import { Link, useParams } from 'react-router-dom'
import { AssetIcon } from '../components/AssetIcon'
import { CandleChart, type ChartMode } from '../components/CandleChart'
import { SplitBadge, SPLIT_PARTS } from '../components/SplitBadge'
import { TokenArt } from '../components/TokenArt'
import { Delta, Empty, Select, toast, useOutside } from '../components/ui'
import { RequireWallet } from '../components/Wallet'
import { getAsset, assetUsd } from '../lib/assets'
import { APP_NAME } from '../lib/config'
import {
  baseLiquidity,
  changeSinceLaunch,
  circulating,
  floorPrice,
  marketCap,
  poolBaseLiquidity,
  poolVolume24h,
  PROTOCOL_SHARE,
  quoteBuy,
  quoteSell,
  SUPPLY,
  volume24h,
  type IndexToken,
} from '../lib/engine'
import { fmtAmount, fmtDateTime, fmtNum, fmtPct, fmtPrice, fmtUsd, shortAddr, timeAgo } from '../lib/format'
import { hashString } from '../lib/rng'
import { useMarket } from '../lib/store'

const copy = (text: string, what = 'Address') =>
  navigator.clipboard?.writeText(text).then(
    () => toast(`${what} copied`),
    () => toast('Copy failed', text, 'error'),
  )

function Card({ title, right, children, collapsible = false, defaultOpen = true }: { title: ReactNode; right?: ReactNode; children: ReactNode; collapsible?: boolean; defaultOpen?: boolean }) {
  const [open, setOpen] = useState(defaultOpen)
  return (
    <section className="rounded-2xl border border-line bg-card">
      <div className="flex items-center justify-between gap-3 px-4 py-4 sm:px-5">
        <div className="min-w-0">{title}</div>
        <div className="flex items-center gap-2">
          {right}
          {collapsible && (
            <button onClick={() => setOpen((o) => !o)} className="flex h-9 w-9 items-center justify-center rounded-full text-muted hover:bg-card-2" aria-expanded={open} aria-label={open ? 'Collapse' : 'Expand'}>
              <ChevronDown size={18} className={`transition-transform ${open ? 'rotate-180' : ''}`} />
            </button>
          )}
        </div>
      </div>
      {open && <div className="px-4 pb-5 sm:px-5">{children}</div>}
    </section>
  )
}

function distributed(i: IndexToken) {
  return i.holdersUsd + i.creatorUsd + i.burnUsd + i.lockedUsd
}

function FeesCell({ idx }: { idx: IndexToken }) {
  const [open, setOpen] = useState(false)
  const ref = useOutside<HTMLDivElement>(open, () => setOpen(false))
  const rows = [
    { label: 'Holders', v: idx.holdersUsd, pct: idx.split.holders },
    { label: 'Creator', v: idx.creatorUsd, pct: idx.split.creator },
    { label: 'Burned', v: idx.burnUsd, pct: idx.split.burn },
    { label: 'Liquidity', v: idx.lockedUsd, pct: idx.split.liquidity },
  ]
  return (
    <div ref={ref} className="relative col-span-2 bg-accent/10 sm:col-span-1">
      <button className="flex h-full w-full items-center justify-between gap-2 px-4 py-3 text-left" onClick={() => setOpen((o) => !o)} aria-expanded={open}>
        <span>
          <span className="label block">Distributed in fees</span>
          <span className="mt-1 block font-medium text-accent num">{fmtUsd(distributed(idx))}</span>
        </span>
        <span className="flex items-center gap-2">
          <ChevronDown size={14} className="text-muted" />
          <SplitBadge split={idx.split} />
        </span>
      </button>
      {open && (
        <div className="absolute left-0 top-full z-20 mt-2 w-[280px] rounded-xl border border-line-2 bg-card-2 p-3 shadow-xl">
          {rows.map((r) => (
            <div key={r.label} className="flex items-center justify-between py-1.5 text-sm">
              <span className="text-muted">
                {r.label} <span className="font-mono text-[11px]">{r.pct}%</span>
              </span>
              <span className="num">{fmtUsd(r.v, { compact: false })}</span>
            </div>
          ))}
          <div className="mt-1 flex items-center justify-between border-t border-line-2 pt-2 text-sm">
            <span className="text-muted">Protocol {PROTOCOL_SHARE * 100}% of fees</span>
            <span className="num">{fmtUsd(idx.protocolUsd, { compact: false })}</span>
          </div>
        </div>
      )}
    </div>
  )
}

function StatsBar({ idx, now }: { idx: IndexToken; now: number }) {
  const cells: [string, string][] = [
    ['24h volume', fmtUsd(volume24h(idx, now))],
    ['Base liq.', fmtUsd(baseLiquidity(idx))],
    ['ATH', fmtUsd(idx.ath * (SUPPLY - idx.burned))],
    ['Age', timeAgo(idx.createdAt, now)],
  ]
  return (
    <div className="mt-6 grid grid-cols-2 overflow-visible rounded-2xl border border-line bg-line sm:grid-cols-5" style={{ gap: 1 }}>
      <FeesCell idx={idx} />
      {cells.map(([k, v]) => (
        <div key={k} className="bg-card px-4 py-3 first:rounded-l-2xl last:rounded-r-2xl">
          <p className="label">{k}</p>
          <p className="mt-1 font-medium num">{v}</p>
        </div>
      ))}
    </div>
  )
}

const INTERVALS = [
  { value: '5m', label: '5M', ms: 5 * 60_000 },
  { value: '1h', label: '1H', ms: 3_600_000 },
  { value: '6h', label: '6H', ms: 6 * 3_600_000 },
  { value: '1d', label: '1D', ms: 86_400_000 },
] as const
type IntervalKey = (typeof INTERVALS)[number]['value']

function ChartCard({ idx, now }: { idx: IndexToken; now: number }) {
  const age = now - idx.createdAt
  const [iv, setIv] = useState<IntervalKey>(age < 86_400_000 ? '5m' : age < 7 * 86_400_000 ? '1h' : '6h')
  const [mode, setMode] = useState<ChartMode>('candles')
  const interval = INTERVALS.find((i) => i.value === iv)!.ms
  const totalVol = idx.pools.reduce((s, p) => s + p.volumeUsd, 0)
  const volShare = idx.pools.map((p) => ({ asset: p.asset, weight: totalVol ? (p.volumeUsd / totalVol) * 100 : p.weight }))

  return (
    <section className="rounded-2xl border border-line bg-card p-4 sm:p-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2.5">
          <span className="text-[22px] font-semibold num">{fmtUsd(marketCap(idx))}</span>
          <span className="rounded-md bg-up/15 px-1.5 py-0.5">
            <Delta value={changeSinceLaunch(idx)} className="text-[12px]" />
          </span>
          <Select<IntervalKey> label="Candle interval" value={iv} onChange={setIv} options={INTERVALS.map((i) => ({ value: i.value, label: i.label }))} />
        </div>
        <div className="flex rounded-full border border-line-2 bg-card-2 p-1" role="group" aria-label="Chart type">
          {(
            [
              ['candles', CandlestickChart, 'Candles'],
              ['line', LineChart, 'Line'],
            ] as const
          ).map(([m, Icon, label]) => (
            <button key={m} onClick={() => setMode(m)} aria-pressed={mode === m} aria-label={label} className={`flex h-9 w-10 items-center justify-center rounded-full ${mode === m ? 'bg-card-3 text-ink' : 'text-muted'}`}>
              <Icon size={17} />
            </button>
          ))}
        </div>
      </div>
      <div className="mt-4">
        <CandleChart idx={idx} interval={interval} now={now} mode={mode} />
      </div>

      <div className="mt-5">
        <div className="flex overflow-hidden rounded-t-lg" style={{ gap: 2 }}>
          {volShare.map((b) => {
            const a = getAsset(b.asset)
            return (
              <div key={b.asset} className="hatch flex h-[52px] items-center gap-2.5 overflow-hidden px-3" style={{ width: `${Math.max(b.weight, 8)}%`, background: a.color, color: a.ink }}>
                <AssetIcon symbol={b.asset} size={28} />
                <span className="leading-tight">
                  <span className="block text-[17px] font-semibold num">{b.weight.toFixed(1)}%</span>
                  <span className="block font-mono text-[10px] uppercase">{b.asset}</span>
                </span>
              </div>
            )
          })}
        </div>
        <div className="flex overflow-hidden rounded-b-lg" style={{ gap: 2, marginTop: 2 }}>
          {idx.pools.map((p) => (
            <div key={p.asset} className="flex h-6 items-center justify-center font-mono text-[10px] font-medium uppercase" style={{ width: `${Math.max(volShare.find((v) => v.asset === p.asset)!.weight, 8)}%`, background: getAsset(p.asset).color, color: getAsset(p.asset).ink }}>
              {p.weight}% at launch
            </div>
          ))}
        </div>
        <p className="mt-2 text-[12px] text-dim">Top: share of trading volume by pool. Bottom: share of supply each pool received at launch.</p>
      </div>

      <ul className="mt-5 divide-y divide-line">
        {idx.pools.map((p) => {
          const a = getAsset(p.asset)
          return (
            <li key={p.asset} className="flex items-center gap-3 py-3">
              <span className="h-9 w-1 rounded-full" style={{ background: a.color }} />
              <AssetIcon symbol={p.asset} size={30} />
              <div className="min-w-0 flex-1">
                <p className="truncate font-medium">
                  {a.name} <span className="text-muted">({p.weight}%)</span>
                </p>
                <p className="font-mono text-[11px] text-muted">
                  {idx.ticker} / {a.symbol}
                </p>
              </div>
              <div className="text-right">
                <p className="text-[15px] font-semibold num">{fmtUsd(poolVolume24h(idx, p.asset, now))}</p>
                <p className="label">24h volume</p>
              </div>
              <div className="w-[84px] text-right">
                <p className="text-[15px] font-semibold num">{fmtUsd(poolBaseLiquidity(p, idx))}</p>
                <p className="label">Base liq.</p>
              </div>
            </li>
          )
        })}
      </ul>
    </section>
  )
}

function TradesCard({ idx, now }: { idx: IndexToken; now: number }) {
  const me = useMarket((s) => s.wallet?.address)
  const [limit, setLimit] = useState(25)
  const trades = idx.trades.slice(0, limit)
  return (
    <Card
      collapsible
      title={
        <>
          <h2 className="text-[20px] font-semibold">Recent trades</h2>
          <p className="label mt-1">{idx.ticker} · all pools</p>
        </>
      }
    >
      {trades.length === 0 ? (
        <Empty title="No trades yet">The first buy will show up here.</Empty>
      ) : (
        <div className="-mx-4 overflow-x-auto sm:-mx-5">
          <table className="w-full min-w-[620px] text-[13px]">
            <thead>
              <tr className="label text-left">
                <th className="px-4 py-2 font-normal sm:px-5">Type</th>
                <th className="py-2 text-right font-normal">Value</th>
                <th className="py-2 text-right font-normal">{idx.ticker}</th>
                <th className="py-2 pl-6 font-normal">Amount</th>
                <th className="py-2 font-normal">Wallet</th>
                <th className="px-4 py-2 text-right font-normal sm:px-5">Time</th>
              </tr>
            </thead>
            <tbody>
              {trades.map((t) => (
                <tr key={t.id} className={`border-t border-line ${now - t.t < 3000 ? 'flash' : ''}`}>
                  <td className={`px-4 py-3 font-mono font-medium uppercase sm:px-5 ${t.side === 'buy' ? 'text-up' : 'text-down'}`}>{t.side}</td>
                  <td className="py-3 text-right font-mono num">{fmtUsd(t.usd, { compact: false })}</td>
                  <td className="py-3 text-right font-mono num">{fmtNum(t.tokens)}</td>
                  <td className="py-3 pl-6">
                    <span className="inline-flex items-center gap-1.5 font-mono num">
                      <AssetIcon symbol={t.asset} size={16} />
                      {fmtAmount(t.assetAmount)} <span className="text-muted">{t.asset}</span>
                    </span>
                  </td>
                  <td className="py-3 font-mono uppercase text-muted">{t.account === me ? <span className="rounded bg-accent/15 px-1.5 py-0.5 text-accent">You</span> : shortAddr(t.account)}</td>
                  <td className="whitespace-nowrap px-4 py-3 text-right font-mono uppercase text-muted sm:px-5">{timeAgo(t.t, now)} ago</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <div className="mt-3 flex items-center justify-between">
        <p className="label">
          Showing 1–{trades.length} of {idx.trades.length} recent trades
        </p>
        {idx.trades.length > limit && (
          <button className="chip" onClick={() => setLimit((l) => l + 25)}>
            Show more
          </button>
        )}
      </div>
    </Card>
  )
}

function ClaimCard({ idx }: { idx: IndexToken }) {
  const wallet = useMarket((s) => s.wallet)
  const pos = useMarket((s) => s.positions[idx.id])
  const claim = useMarket((s) => s.claim)
  const entries = Object.entries(pos?.claimable ?? {}).filter(([, v]) => v > 0)
  const total = entries.reduce((s, [a, v]) => s + v * assetUsd(a), 0)
  const assets = idx.pools.map((p) => p.asset)
  return (
    <Card collapsible title={<h2 className="text-[20px] font-semibold">Claim fees</h2>} right={<span className="font-mono text-sm text-muted num">{wallet ? fmtUsd(total, { compact: false }) : '—'}</span>}>
      {!wallet ? (
        <p className="text-sm text-muted">
          Hold {idx.ticker} to earn {idx.split.holders}% of the creator side of every trade’s fee, paid in {assets.join(', ')}. Connect a wallet to see your rewards.
        </p>
      ) : (
        <>
          <div className="grid grid-cols-2 gap-2 text-sm">
            <div className="rounded-xl bg-card-2 p-3">
              <p className="label">Your balance</p>
              <p className="mt-1 font-medium num">{fmtNum(pos?.balance ?? 0)}</p>
              <p className="text-[12px] text-muted num">{fmtUsd((pos?.balance ?? 0) * idx.price)}</p>
            </div>
            <div className="rounded-xl bg-card-2 p-3">
              <p className="label">Share of holders</p>
              <p className="mt-1 font-medium num">{pos?.balance ? fmtPct(pos.balance / Math.max(circulating(idx), pos.balance), 2).replace('+', '') : '0%'}</p>
              <p className="text-[12px] text-muted num">claimed {fmtUsd(pos?.claimedUsd ?? 0)}</p>
            </div>
          </div>
          <ul className="mt-3 space-y-1.5">
            {assets.map((a) => {
              const v = pos?.claimable[a] ?? 0
              return (
                <li key={a} className="flex items-center gap-2 text-sm">
                  <AssetIcon symbol={a} size={18} />
                  <span className="flex-1 font-mono num">{fmtAmount(v, a)}</span>
                  <span className="text-muted num">{fmtUsd(v * assetUsd(a), { compact: false })}</span>
                </li>
              )
            })}
          </ul>
          <button
            className="btn btn-primary mt-4 w-full"
            disabled={total <= 0}
            onClick={() => {
              const usd = claim(idx.id)
              toast('Fees claimed', `${fmtUsd(usd, { compact: false })} sent to your wallet in ${entries.map(([a]) => a).join(', ')}.`)
            }}
          >
            {total > 0 ? `Claim ${fmtUsd(total, { compact: false })}` : 'Nothing to claim yet'}
          </button>
          <p className="mt-2 text-[12px] text-dim">Rewards accrue on every trade, never expire and need no staking.</p>
        </>
      )}
    </Card>
  )
}

type Slip = 'auto' | '0.5' | '1' | '2' | 'custom'

function AssetPick({ value, options, onChange }: { value: string; options: string[]; onChange: (a: string) => void }) {
  const [open, setOpen] = useState(false)
  const ref = useOutside<HTMLDivElement>(open, () => setOpen(false))
  const balances = useMarket((s) => s.balances)
  return (
    <div ref={ref} className="relative">
      <button className="flex min-h-[40px] items-center gap-2 rounded-full border border-line-2 bg-card-3 px-3 text-sm font-semibold" onClick={() => setOpen((o) => !o)} aria-expanded={open} aria-label="Choose pool asset">
        <AssetIcon symbol={value} size={20} />
        {value}
        <ChevronDown size={14} />
      </button>
      {open && (
        <ul className="absolute left-0 z-30 mt-2 w-[220px] rounded-xl border border-line-2 bg-card-2 p-1 shadow-xl">
          {options.map((a) => (
            <li key={a}>
              <button
                className="flex min-h-[44px] w-full items-center gap-2.5 rounded-lg px-2.5 text-left text-sm hover:bg-card-3"
                onClick={() => {
                  onChange(a)
                  setOpen(false)
                }}
              >
                <AssetIcon symbol={a} size={20} />
                <span className="flex-1">{a}</span>
                <span className="font-mono text-[11px] text-muted">{fmtAmount(balances[a] ?? 0)}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

function TradeCard({ idx }: { idx: IndexToken }) {
  const wallet = useMarket((s) => s.wallet)
  const balances = useMarket((s) => s.balances)
  const pos = useMarket((s) => s.positions[idx.id])
  const buy = useMarket((s) => s.buy)
  const sell = useMarket((s) => s.sell)
  const [side, setSide] = useState<'buy' | 'sell'>('buy')
  const [asset, setAsset] = useState(idx.pools[0].asset)
  const [amt, setAmt] = useState('')
  const [slip, setSlip] = useState<Slip>('auto')
  const [custom, setCustom] = useState('')
  const assets = idx.pools.map((p) => p.asset)
  const slipPct = slip === 'auto' ? 0.5 : slip === 'custom' ? Math.min(50, Math.max(0.05, Number(custom) || 0.5)) : Number(slip)

  const amount = Number(amt) || 0
  const u = assetUsd(asset)
  const tokenBal = pos?.balance ?? 0
  const payBal = side === 'buy' ? (balances[asset] ?? 0) : tokenBal
  const quote = useMemo(() => {
    if (!(amount > 0)) return null
    if (side === 'buy') {
      const q = quoteBuy(idx, amount * u)
      return { out: q.tokens, outUsd: q.tokens * q.newPrice, impact: q.impact, fee: q.fee }
    }
    const q = quoteSell(idx, amount)
    return { out: q.usdOut / u, outUsd: q.usdOut, impact: q.impact, fee: q.fee }
  }, [amount, side, idx, u])
  const minOut = quote ? quote.out * (1 - slipPct / 100) : 0
  const rate = side === 'buy' ? (quote ? quote.out / amount : u / idx.price) : quote ? quote.out / amount : idx.price / u
  const over = amount > payBal * (1 + 1e-9)

  const submit = () => {
    try {
      if (side === 'buy') {
        const fresh = quoteBuy(useMarket.getState().indexes[idx.id], amount * u)
        if (fresh.tokens < minOut) throw new Error('Price moved past your slippage. Try again.')
        const t = buy(idx.id, asset, amount)
        toast(`Bought ${fmtNum(t.tokens)} ${idx.ticker}`, `Paid ${fmtAmount(amount, asset)} through the ${asset} pool.`)
      } else {
        const fresh = quoteSell(useMarket.getState().indexes[idx.id], amount)
        if (fresh.usdOut / u < minOut) throw new Error('Price moved past your slippage. Try again.')
        const t = sell(idx.id, amount, asset)
        toast(`Sold ${fmtNum(amount)} ${idx.ticker}`, `Received ${fmtAmount(t.assetAmount, asset)}.`)
      }
      setAmt('')
    } catch (e) {
      toast('Trade failed', (e as Error).message, 'error')
    }
  }

  const tokenChip = (
    <span className="flex min-h-[40px] items-center gap-2 rounded-full border border-line-2 bg-card-3 px-3 text-sm font-semibold">
      <TokenArt image={idx.image} seed={idx.artSeed} ticker={idx.ticker} className="h-5 w-5 rounded-full" />
      {idx.ticker}
    </span>
  )

  const box = (label: string, value: ReactNode, usd: number, chip: ReactNode, bal: number, balLabel: string) => (
    <div className="rounded-2xl border border-line-2 bg-card-2 p-3.5">
      <p className="label">{label}</p>
      <div className="mt-1">{value}</div>
      <p className="mt-1 text-[12px] text-muted num">{fmtUsd(usd, { compact: false })}</p>
      <div className="mt-3 flex items-center justify-between gap-2">
        {chip}
        <span className="label">
          Balance {wallet ? fmtAmount(bal) : '—'} {wallet ? balLabel : ''}
        </span>
      </div>
    </div>
  )

  const button = !(amount > 0) ? (
    <button className="btn btn-primary w-full" disabled>
      Enter an amount
    </button>
  ) : over ? (
    <button className="btn btn-primary w-full" disabled>
      Insufficient {side === 'buy' ? asset : idx.ticker} balance
    </button>
  ) : (
    <button className={`btn w-full ${side === 'buy' ? 'btn-primary' : 'btn-accent'}`} onClick={submit}>
      {side === 'buy' ? `Buy ${idx.ticker}` : `Sell ${idx.ticker}`}
    </button>
  )

  return (
    <section className="rounded-2xl border border-line bg-card p-4 sm:p-5">
      <h2 className="flex items-center gap-2 text-[20px] font-semibold">
        Trade {idx.ticker} <span className="h-2 w-2 rounded-full bg-up" title="Live" />
      </h2>
      <div className="relative mt-4 space-y-2">
        {box(
          'You pay',
          <input
            inputMode="decimal"
            value={amt}
            onChange={(e) => setAmt(e.target.value.replace(',', '.').replace(/[^0-9.]/g, ''))}
            placeholder="0"
            aria-label="Amount to pay"
            className="w-full bg-transparent font-serif text-[34px] leading-tight outline-none placeholder:text-dim num"
          />,
          side === 'buy' ? amount * u : amount * idx.price,
          side === 'buy' ? <AssetPick value={asset} options={assets} onChange={setAsset} /> : tokenChip,
          payBal,
          side === 'buy' ? asset : idx.ticker,
        )}
        <button
          className="absolute left-1/2 top-1/2 z-10 flex h-10 w-10 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-xl border border-line-2 bg-card-3 text-muted hover:text-ink"
          onClick={() => {
            setSide((s) => (s === 'buy' ? 'sell' : 'buy'))
            setAmt('')
          }}
          aria-label="Switch between buying and selling"
        >
          <ArrowDownUp size={17} />
        </button>
        {box(
          'You receive (estimate)',
          <p className="font-serif text-[34px] leading-tight text-ink num">{quote ? fmtNum(quote.out) : '0'}</p>,
          quote?.outUsd ?? 0,
          side === 'buy' ? tokenChip : <AssetPick value={asset} options={assets} onChange={setAsset} />,
          side === 'buy' ? tokenBal : (balances[asset] ?? 0),
          side === 'buy' ? idx.ticker : asset,
        )}
      </div>

      <div className="mt-3 grid grid-cols-4 gap-1.5">
        {[25, 50, 75, 100].map((p) => (
          <button key={p} className="chip justify-center" disabled={!wallet || payBal <= 0} onClick={() => setAmt(String(+(payBal * (p / 100)).toPrecision(8)))}>
            {p}%
          </button>
        ))}
      </div>

      <p className="label mt-5">Slippage · {slip === 'auto' ? 'auto ' : ''}{slipPct}%</p>
      <div className="mt-2 flex flex-wrap gap-1.5">
        {(['auto', '0.5', '1', '2', 'custom'] as Slip[]).map((s) => (
          <button key={s} className="chip" aria-pressed={slip === s} onClick={() => setSlip(s)}>
            {s === 'custom' ? 'Custom %' : s === 'auto' ? 'Auto' : `${s}%`}
          </button>
        ))}
        {slip === 'custom' && (
          <input value={custom} onChange={(e) => setCustom(e.target.value.replace(/[^0-9.]/g, ''))} placeholder="%" aria-label="Custom slippage percent" className="field !min-h-[32px] !w-20 !rounded-full !py-1 !text-sm" />
        )}
      </div>

      <dl className="mt-5 space-y-1.5 font-mono text-[11px] uppercase tracking-wider">
        {(
          [
            ['Rate', `1 ${side === 'buy' ? asset : idx.ticker} = ${fmtNum(rate)} ${side === 'buy' ? idx.ticker : asset}`],
            ['Price impact', quote ? fmtPct(quote.impact, 2) : '—'],
            ['Trading fee', `1% ${APP_NAME} fee${quote ? ` · ${fmtUsd(quote.fee, { compact: false })}` : ''}`],
            ['Minimum received', quote ? `${fmtNum(minOut)} ${side === 'buy' ? idx.ticker : asset}` : '—'],
          ] as [string, string][]
        ).map(([k, v]) => (
          <div key={k} className="flex justify-between gap-3">
            <dt className="text-muted">{k}</dt>
            <dd className={`text-right text-ink num ${k === 'Price impact' && quote && Math.abs(quote.impact) > 0.05 ? '!text-down' : ''}`}>{v}</dd>
          </div>
        ))}
      </dl>

      <div className="mt-5">
        <RequireWallet>{button}</RequireWallet>
      </div>
    </section>
  )
}

function ContractCard({ idx }: { idx: IndexToken }) {
  const poolAddr = (asset: string) => {
    const h = hashString(idx.address + asset).toString(16).padStart(8, '0')
    return `0x${(h + idx.address.slice(10)).slice(0, 40)}`
  }
  const rows: [string, ReactNode][] = [
    ['Token', <button className="font-mono hover:text-accent" onClick={() => copy(idx.address)}>{shortAddr(idx.address)}</button>],
    ['Creator', <span className="font-mono">{shortAddr(idx.creator)}</span>],
    ...idx.pools.map((p): [string, ReactNode] => [`${idx.ticker} / ${p.asset} pool`, <button className="font-mono hover:text-accent" onClick={() => copy(poolAddr(p.asset), 'Pool address')}>{shortAddr(poolAddr(p.asset))}</button>]),
    ['Total supply', `${fmtNum(SUPPLY - idx.burned)} (${fmtNum(idx.burned)} burned)`],
    ['Circulating', fmtNum(circulating(idx))],
    ['Floor price', fmtPrice(floorPrice(idx))],
    ['Locked liquidity', fmtUsd(idx.lockedUsd, { compact: false })],
    ['Fee split', `Protocol 30% · ${SPLIT_PARTS.filter((p) => idx.split[p.key] > 0).map((p) => `${p.label} ${(idx.split[p.key] * 0.7).toFixed(0)}%`).join(' · ')}`],
    ['Launched', fmtDateTime(idx.createdAt)],
  ]
  return (
    <Card collapsible defaultOpen={false} title={<h2 className="text-[20px] font-semibold">Contract details</h2>}>
      <dl className="divide-y divide-line text-sm">
        {rows.map(([k, v]) => (
          <div key={k} className="flex justify-between gap-4 py-2.5">
            <dt className="text-muted">{k}</dt>
            <dd className="text-right">{v}</dd>
          </div>
        ))}
      </dl>
      <p className="mt-3 text-[12px] text-dim">No owner, no minting, no upgrades on the token. Pool liquidity has no withdraw function.</p>
    </Card>
  )
}

export function Coin() {
  const { id = '' } = useParams()
  const idx = useMarket((s) => s.indexes[id])
  const now = useMarket((s) => s.now)
  if (!idx)
    return (
      <div className="pt-10">
        <Empty title="Index not found">
          <Link to="/" className="underline">
            Back to all indexes
          </Link>
        </Empty>
      </div>
    )
  return (
    <div className="pt-2">
      <Link to="/" className="inline-flex min-h-[40px] items-center gap-1.5 text-sm text-muted hover:text-ink">
        <ArrowLeft size={15} /> All indexes
      </Link>

      <div className="mt-3 flex flex-wrap items-end justify-between gap-5">
        <div className="flex min-w-0 items-start gap-4">
          <TokenArt image={idx.image} seed={idx.artSeed} ticker={idx.ticker} className="h-16 w-16 shrink-0 rounded-xl sm:h-[72px] sm:w-[72px]" />
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
              <h1 className="text-[20px] font-semibold">
                {idx.name} <span className="font-normal text-muted">({idx.ticker})</span>
              </h1>
              {idx.links.x && (
                <a href={idx.links.x} target="_blank" rel="noreferrer" className="text-muted hover:text-ink" aria-label="X profile">
                  <span className="text-[14px] font-semibold leading-none">𝕏</span>
                </a>
              )}
              {idx.links.website && (
                <a href={idx.links.website} target="_blank" rel="noreferrer" className="text-muted hover:text-ink" aria-label="Website">
                  <Globe size={15} />
                </a>
              )}
              <button onClick={() => copy(idx.address, 'Contract address')} className="inline-flex items-center gap-1 font-mono text-[12px] text-muted hover:text-ink">
                <FileText size={14} />
                {idx.address.slice(0, 4)}…{idx.address.slice(-4)}
                <Copy size={12} />
              </button>
            </div>
            <p className="mt-1 max-w-[640px] text-[15px] text-muted">{idx.description || 'No description.'}</p>
            <p className="mt-1 font-mono text-[12px] text-dim">Created by {shortAddr(idx.creator)}</p>
          </div>
        </div>
        <div className="text-right">
          <p className="label">Market cap</p>
          <p className="font-serif text-[48px] leading-none num sm:text-[56px]">{fmtUsd(marketCap(idx))}</p>
        </div>
      </div>

      <StatsBar idx={idx} now={now} />

      <div className="mt-6 grid gap-5 lg:grid-cols-[minmax(0,1fr)_380px]">
        <div className="order-2 space-y-5 lg:order-1">
          <ChartCard idx={idx} now={now} />
          <TradesCard idx={idx} now={now} />
        </div>
        <div className="order-1 space-y-5 lg:order-2">
          <ClaimCard idx={idx} />
          <TradeCard key={idx.id} idx={idx} />
          <ContractCard idx={idx} />
        </div>
      </div>
    </div>
  )
}
