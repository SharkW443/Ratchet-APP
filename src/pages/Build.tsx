import { ArrowLeft, ArrowUpRight, Check, Info, Loader2, Plus, Search, Upload, X } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { AssetIcon, AssetStack } from '../components/AssetIcon'
import { TopIndexCard } from '../components/IndexCards'
import { SPLIT_PARTS } from '../components/SplitBadge'
import { Modal, toast } from '../components/ui'
import { RequireWallet } from '../components/Wallet'
import { ASSET_CATEGORIES, ASSETS, SUGGESTED_MIXES, assetUsd, getAsset, type AssetCategory } from '../lib/assets'
import {
  createIndex,
  CREATION_FEE,
  DEFAULT_SPLIT,
  FEE_RATE,
  MAX_ASSETS,
  MIN_ASSETS,
  MIN_WEIGHT,
  PROTOCOL_SHARE,
  quoteBuy,
  START_MCAP,
  type FeeSplit,
} from '../lib/engine'
import { fmtAmount, fmtNum, fmtUsd } from '../lib/format'
import { useMarket } from '../lib/store'

const STEPS = ['Assets', 'Fees', 'Details', 'Review'] as const
const DRAFT_KEY = 'ratchet:draft:v1'

interface Draft {
  basket: { asset: string; weight: string }[]
  split: FeeSplit
  name: string
  ticker: string
  description: string
  image?: string
  website: string
  x: string
  creatorBuy: Record<string, string>
}

const EMPTY: Draft = {
  basket: SUGGESTED_MIXES[0].assets.map((asset) => ({ asset, weight: '' })),
  split: DEFAULT_SPLIT,
  name: '',
  ticker: '',
  description: '',
  website: '',
  x: '',
  creatorBuy: {},
}

function equalWeights(n: number) {
  const base = Math.floor(10000 / n) / 100
  const first = +(100 - base * (n - 1)).toFixed(2)
  return Array.from({ length: n }, (_, i) => String(i === 0 ? first : base))
}

function withEqual(assets: string[]) {
  const w = equalWeights(assets.length)
  return assets.map((asset, i) => ({ asset, weight: w[i] }))
}

function loadDraft(): Draft {
  try {
    const raw = localStorage.getItem(DRAFT_KEY)
    if (raw) return { ...EMPTY, ...(JSON.parse(raw) as Draft) }
  } catch {
    /* ignore */
  }
  return { ...EMPTY, basket: withEqual(SUGGESTED_MIXES[0].assets) }
}

const sum = (b: Draft['basket']) => b.reduce((s, x) => s + (Number(x.weight) || 0), 0)

// ---- Step 1: assets ---------------------------------------------------------

function AssetPicker({ open, onClose, selected, onSave }: { open: boolean; onClose: () => void; selected: string[]; onSave: (s: string[]) => void }) {
  const [cat, setCat] = useState<AssetCategory | 'All'>('All')
  const [q, setQ] = useState('')
  const [pick, setPick] = useState<string[]>(selected)
  useEffect(() => {
    if (open) setPick(selected)
  }, [open, selected])
  const list = ASSETS.filter((a) => (cat === 'All' || a.category === cat) && (a.symbol + a.name).toLowerCase().includes(q.toLowerCase()))
  const toggle = (s: string) => setPick((p) => (p.includes(s) ? p.filter((x) => x !== s) : p.length >= MAX_ASSETS ? p : [...p, s]))
  return (
    <Modal open={open} onClose={onClose} title="Add an asset">
      <div className="relative">
        <Search size={16} className="absolute left-3.5 top-1/2 -translate-y-1/2 text-dim" />
        <input className="field !pl-10" placeholder="Search assets" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search assets" />
      </div>
      <div className="mt-3 flex flex-wrap gap-1.5">
        {(['All', ...ASSET_CATEGORIES] as const).map((c) => (
          <button key={c} className="chip" aria-pressed={cat === c} onClick={() => setCat(c)}>
            {c}
          </button>
        ))}
      </div>
      <ul className="mt-3 max-h-[340px] divide-y divide-line overflow-y-auto">
        {list.map((a) => {
          const on = pick.includes(a.symbol)
          const full = !on && pick.length >= MAX_ASSETS
          return (
            <li key={a.symbol} className="flex items-center gap-3 py-2.5">
              <AssetIcon symbol={a.symbol} size={30} />
              <div className="min-w-0 flex-1">
                <p className="truncate font-medium">{a.name}</p>
                <p className="font-mono text-[11px] text-muted">
                  {a.symbol} · {a.category}
                </p>
              </div>
              <button className="chip" aria-pressed={on} disabled={full} onClick={() => toggle(a.symbol)} title={full ? `Up to ${MAX_ASSETS} assets` : undefined}>
                {on ? (
                  <>
                    <Check size={12} /> Added
                  </>
                ) : (
                  'Add'
                )}
              </button>
            </li>
          )
        })}
        {list.length === 0 && <li className="py-8 text-center text-sm text-muted">No asset matches “{q}”.</li>}
      </ul>
      <div className="mt-4 flex items-center justify-between gap-3">
        <span className="label">
          {pick.length} / {MAX_ASSETS} selected
        </span>
        <button
          className="btn btn-primary"
          onClick={() => {
            onSave(pick)
            onClose()
          }}
        >
          Save
        </button>
      </div>
    </Modal>
  )
}

function AssetsStep({ d, set }: { d: Draft; set: (p: Partial<Draft>) => void }) {
  const [picker, setPicker] = useState(false)
  const total = sum(d.basket)
  const left = +(100 - total).toFixed(2)
  const symbols = d.basket.map((b) => b.asset)
  const activeMix = SUGGESTED_MIXES.find((m) => m.assets.length === symbols.length && m.assets.every((a) => symbols.includes(a)))
  const setWeight = (i: number, w: string) => set({ basket: d.basket.map((b, k) => (k === i ? { ...b, weight: w.replace(',', '.').replace(/[^0-9.]/g, '') } : b)) })
  const save = (sel: string[]) => {
    const kept = d.basket.filter((b) => sel.includes(b.asset))
    const added = sel.filter((s) => !kept.some((b) => b.asset === s))
    const next = [...kept.map((b) => b.asset), ...added]
    set({ basket: kept.length === d.basket.length && added.length === 0 ? d.basket : withEqual(next) })
  }
  let bar = 0
  return (
    <>
      <h2 className="text-[24px] font-semibold">What goes in your index?</h2>
      <p className="mt-1 text-muted">
        Pick {MIN_ASSETS} to {MAX_ASSETS} assets and give each one a share of the basket.
      </p>
      <div className="mt-6 flex flex-wrap items-center justify-between gap-2">
        <p className="label">
          Your assets · {d.basket.length}/{MAX_ASSETS}
        </p>
        <div className="flex gap-1.5">
          <button className="chip" disabled={!d.basket.length} onClick={() => set({ basket: withEqual(symbols) })}>
            Split equally
          </button>
          <button className="chip" disabled={!d.basket.length} onClick={() => set({ basket: [] })}>
            Clear basket
          </button>
        </div>
      </div>
      <ul className="mt-2 divide-y divide-line">
        {d.basket.map((b, i) => {
          const a = getAsset(b.asset)
          const w = Number(b.weight) || 0
          return (
            <li key={b.asset} className="flex items-center gap-3 py-3">
              <AssetIcon symbol={b.asset} size={34} />
              <div className="min-w-0 flex-1">
                <p className="truncate font-medium">{a.name}</p>
                <p className="font-mono text-[11px] text-muted">{a.symbol}</p>
              </div>
              <label className={`flex h-11 w-[104px] items-center rounded-xl border bg-card-2 pr-3 ${w > 0 && w < MIN_WEIGHT ? 'border-down' : 'border-line-2'}`}>
                <input inputMode="decimal" value={b.weight} onChange={(e) => setWeight(i, e.target.value)} placeholder="0" className="w-full bg-transparent px-3 text-right text-[16px] outline-none num" aria-label={`${a.symbol} share in percent`} />
                <span className="font-mono text-[11px] text-muted">%</span>
              </label>
              <button className="flex h-10 w-10 items-center justify-center rounded-full text-muted hover:bg-card-2 hover:text-ink" onClick={() => set({ basket: d.basket.filter((_, k) => k !== i) })} aria-label={`Remove ${a.symbol}`}>
                <X size={17} />
              </button>
            </li>
          )
        })}
      </ul>
      <button className="mt-2 flex min-h-[48px] w-full items-center justify-center gap-2 rounded-xl border border-line bg-card-2/50 font-medium hover:bg-card-2 disabled:opacity-40" disabled={d.basket.length >= MAX_ASSETS} onClick={() => setPicker(true)}>
        <Plus size={17} /> Add an asset
      </button>

      <div className="mt-6">
        <div className="relative h-2.5 overflow-hidden rounded-full bg-card-3">
          {d.basket.map((b) => {
            const w = Math.min(Number(b.weight) || 0, Math.max(0, 100 - bar))
            const el = <span key={b.asset} className="absolute top-0 h-full" style={{ left: `${bar}%`, width: `${w}%`, background: getAsset(b.asset).color }} />
            bar += w
            return el
          })}
        </div>
        <div className="mt-2 flex justify-between font-mono text-[11px] uppercase tracking-wider">
          <span className={left === 0 ? 'text-muted' : 'text-down'}>{left === 0 ? 'Fully allocated' : left > 0 ? `${left}% left to allocate` : `Over by ${-left}%`}</span>
          <span className="num">{+total.toFixed(2)} / 100%</span>
        </div>
      </div>

      <p className="label mt-8">Suggested mixes</p>
      <div className="mt-3 grid grid-cols-1 gap-2 min-[480px]:grid-cols-2 sm:grid-cols-3">
        {SUGGESTED_MIXES.map((m) => {
          const on = m === activeMix
          return (
            <button key={m.name} onClick={() => set({ basket: withEqual(m.assets) })} className={`relative rounded-xl border p-3 text-left transition-colors ${on ? 'border-accent bg-accent text-accent-ink' : 'border-line bg-card-2/60 hover:bg-card-2'}`} aria-pressed={on}>
              {on && (
                <span className="absolute right-2.5 top-2.5 flex h-5 w-5 items-center justify-center rounded-full bg-accent-ink text-accent">
                  <Check size={12} strokeWidth={3} />
                </span>
              )}
              <AssetStack symbols={m.assets} size={22} />
              <p className="mt-2 font-semibold">{m.name}</p>
              <p className={`mt-1 font-mono text-[10.5px] uppercase leading-snug tracking-wide ${on ? 'text-accent-ink/80' : 'text-muted'}`}>{m.blurb}</p>
            </button>
          )
        })}
      </div>

      <div className="mt-6 flex gap-3 rounded-xl bg-card-2 p-4">
        <Info size={18} className="mt-0.5 shrink-0" />
        <div>
          <p className="font-semibold">Every asset gets its own pool.</p>
          <p className="mt-0.5 text-sm text-muted">
            Your index pairs directly with each asset: {d.basket.length || 'no'} selected asset{d.basket.length === 1 ? '' : 's'} mean {d.basket.length || 'no'} separate liquidity pool{d.basket.length === 1 ? '' : 's'}.
          </p>
        </div>
      </div>
      <AssetPicker open={picker} onClose={() => setPicker(false)} selected={symbols} onSave={save} />
    </>
  )
}

function assetsError(d: Draft) {
  if (d.basket.length < MIN_ASSETS) return `Pick at least ${MIN_ASSETS} assets.`
  if (d.basket.length > MAX_ASSETS) return `Pick at most ${MAX_ASSETS} assets.`
  if (d.basket.some((b) => (Number(b.weight) || 0) < MIN_WEIGHT)) return `Each asset needs at least ${MIN_WEIGHT}%.`
  if (Math.abs(sum(d.basket) - 100) > 0.001) return 'Shares must add up to 100%.'
  return null
}

// ---- Step 2: fees -------------------------------------------------------------

const PRESETS: { name: string; split: FeeSplit }[] = [
  { name: 'Default', split: { holders: 80, creator: 20, burn: 0, liquidity: 0 } },
  { name: 'Holders first', split: { holders: 95, creator: 5, burn: 0, liquidity: 0 } },
  { name: 'Deflationary', split: { holders: 50, creator: 10, burn: 40, liquidity: 0 } },
  { name: 'Liquidity builder', split: { holders: 60, creator: 10, burn: 0, liquidity: 30 } },
]

const PART_HELP: Record<keyof FeeSplit, string> = {
  holders: 'Paid to everyone holding the token, in each pool’s own asset.',
  creator: 'Sent to your wallet on every trade.',
  burn: 'Buys the token back and destroys it, raising the floor.',
  liquidity: 'Added under the price and locked forever.',
}

function FeesStep({ d, set }: { d: Draft; set: (p: Partial<Draft>) => void }) {
  const total = d.split.holders + d.split.creator + d.split.burn + d.split.liquidity
  const ex = 1000
  const fee = ex * FEE_RATE
  const side = fee * (1 - PROTOCOL_SHARE)
  const setPart = (k: keyof FeeSplit, v: number) => set({ split: { ...d.split, [k]: Math.max(0, Math.min(100, Math.round(v))) } })
  return (
    <>
      <h2 className="text-[24px] font-semibold">Where do the fees go?</h2>
      <p className="mt-1 text-muted">
        Every trade pays {FEE_RATE * 100}%. {PROTOCOL_SHARE * 100}% of that goes to the protocol; you decide where the other {100 - PROTOCOL_SHARE * 100}% goes. The split is locked at launch.
      </p>
      <div className="mt-5 flex flex-wrap gap-1.5">
        {PRESETS.map((p) => {
          const on = SPLIT_PARTS.every((x) => p.split[x.key] === d.split[x.key])
          return (
            <button key={p.name} className="chip" aria-pressed={on} onClick={() => set({ split: p.split })}>
              {p.name}
            </button>
          )
        })}
      </div>
      <ul className="mt-5 space-y-3">
        {SPLIT_PARTS.map(({ key, label, color, Icon }) => (
          <li key={key} className="rounded-xl border border-line bg-card-2/60 p-3.5">
            <div className="flex items-center gap-3">
              <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg text-[#151515]" style={{ background: color }}>
                <Icon size={17} />
              </span>
              <div className="min-w-0 flex-1">
                <p className="font-medium">{label}</p>
                <p className="text-[13px] text-muted">{PART_HELP[key]}</p>
              </div>
              <label className="flex h-11 w-[92px] items-center rounded-xl border border-line-2 bg-card-2 pr-3">
                <input inputMode="numeric" value={d.split[key]} onChange={(e) => setPart(key, Number(e.target.value.replace(/\D/g, '')) || 0)} className="w-full bg-transparent px-3 text-right text-[16px] outline-none num" aria-label={`${label} share in percent`} />
                <span className="font-mono text-[11px] text-muted">%</span>
              </label>
            </div>
            <input type="range" min={0} max={100} value={d.split[key]} onChange={(e) => setPart(key, Number(e.target.value))} className="mt-3 w-full" aria-label={`${label} share slider`} />
          </li>
        ))}
      </ul>
      <div className="mt-3 flex justify-between font-mono text-[11px] uppercase tracking-wider">
        <span className={total === 100 ? 'text-muted' : 'text-down'}>{total === 100 ? 'Adds up' : total < 100 ? `${100 - total}% unassigned` : `Over by ${total - 100}%`}</span>
        <span className="num">{total} / 100%</span>
      </div>

      <div className="mt-6 rounded-xl bg-card-2 p-4">
        <p className="font-semibold">On a {fmtUsd(ex, { compact: false })} buy</p>
        <dl className="mt-2 space-y-1 text-sm">
          <div className="flex justify-between">
            <dt className="text-muted">Trading fee ({FEE_RATE * 100}%)</dt>
            <dd className="num">{fmtUsd(fee, { compact: false })}</dd>
          </div>
          <div className="flex justify-between">
            <dt className="text-muted">Protocol ({PROTOCOL_SHARE * 100}%)</dt>
            <dd className="num">{fmtUsd(fee * PROTOCOL_SHARE, { compact: false })}</dd>
          </div>
          {SPLIT_PARTS.filter((p) => d.split[p.key] > 0).map((p) => (
            <div key={p.key} className="flex justify-between">
              <dt className="text-muted">
                {p.label} ({d.split[p.key]}% of {100 - PROTOCOL_SHARE * 100}%)
              </dt>
              <dd className="num">{fmtUsd((side * d.split[p.key]) / 100, { compact: false })}</dd>
            </div>
          ))}
        </dl>
      </div>
    </>
  )
}

const feesError = (d: Draft) => (d.split.holders + d.split.creator + d.split.burn + d.split.liquidity !== 100 ? 'The split must add up to 100%.' : null)

// ---- Step 3: details ----------------------------------------------------------

async function resizeImage(file: File): Promise<string> {
  const url = URL.createObjectURL(file)
  try {
    const img = await new Promise<HTMLImageElement>((res, rej) => {
      const i = new Image()
      i.onload = () => res(i)
      i.onerror = () => rej(new Error('Could not read that image'))
      i.src = url
    })
    const size = 320
    const c = document.createElement('canvas')
    c.width = size
    c.height = size
    const ctx = c.getContext('2d')!
    const s = Math.min(img.width, img.height)
    ctx.drawImage(img, (img.width - s) / 2, (img.height - s) / 2, s, s, 0, 0, size, size)
    return c.toDataURL('image/jpeg', 0.86)
  } finally {
    URL.revokeObjectURL(url)
  }
}

function DetailsStep({ d, set }: { d: Draft; set: (p: Partial<Draft>) => void }) {
  const [drag, setDrag] = useState(false)
  const onFile = async (f?: File) => {
    if (!f) return
    if (!f.type.startsWith('image/')) return toast('That file is not an image', undefined, 'error')
    try {
      set({ image: await resizeImage(f) })
    } catch (e) {
      toast('Upload failed', (e as Error).message, 'error')
    }
  }
  return (
    <>
      <h2 className="text-[24px] font-semibold">Name your index</h2>
      <p className="mt-1 text-muted">This is what people see in the explorer and their wallets.</p>
      <div className="mt-6 grid gap-5 sm:grid-cols-[160px_minmax(0,1fr)]">
        <label
          onDragOver={(e) => {
            e.preventDefault()
            setDrag(true)
          }}
          onDragLeave={() => setDrag(false)}
          onDrop={(e) => {
            e.preventDefault()
            setDrag(false)
            onFile(e.dataTransfer.files[0])
          }}
          className={`relative flex aspect-square w-[160px] cursor-pointer flex-col items-center justify-center gap-2 overflow-hidden rounded-2xl border border-dashed text-center text-sm text-muted ${drag ? 'border-accent bg-accent/10' : 'border-line-2 bg-card-2 hover:bg-card-3'}`}
        >
          {d.image ? (
            <img src={d.image} alt="Index picture preview" className="absolute inset-0 h-full w-full object-cover" />
          ) : (
            <>
              <Upload size={20} />
              <span>
                Drop an image
                <br />
                or click to upload
              </span>
            </>
          )}
          <input type="file" accept="image/png,image/jpeg,image/webp,image/gif" className="sr-only" onChange={(e) => onFile(e.target.files?.[0])} />
        </label>
        <div className="space-y-4">
          <label className="block">
            <span className="label">Name</span>
            <input className="field mt-1.5" maxLength={32} value={d.name} onChange={(e) => set({ name: e.target.value })} placeholder="Flywheel" />
          </label>
          <label className="block">
            <span className="label">Ticker</span>
            <input className="field mt-1.5 font-mono uppercase" maxLength={10} value={d.ticker} onChange={(e) => set({ ticker: e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, '') })} placeholder="FLY" />
          </label>
          {d.image && (
            <button className="chip" onClick={() => set({ image: undefined })}>
              <X size={12} /> Remove picture
            </button>
          )}
        </div>
      </div>
      <label className="mt-5 block">
        <span className="flex justify-between">
          <span className="label">Description</span>
          <span className="label num">{d.description.length}/280</span>
        </span>
        <textarea className="field mt-1.5 min-h-[110px] resize-y" maxLength={280} value={d.description} onChange={(e) => set({ description: e.target.value })} placeholder="What is this basket for?" />
      </label>
      <div className="mt-4 grid gap-4 sm:grid-cols-2">
        <label className="block">
          <span className="label">Website (optional)</span>
          <input className="field mt-1.5" type="url" value={d.website} onChange={(e) => set({ website: e.target.value })} placeholder="https://" />
        </label>
        <label className="block">
          <span className="label">X profile (optional)</span>
          <input className="field mt-1.5" type="url" value={d.x} onChange={(e) => set({ x: e.target.value })} placeholder="https://x.com/…" />
        </label>
      </div>
    </>
  )
}

function detailsError(d: Draft) {
  if (d.name.trim().length < 2) return 'Give your index a name.'
  if (d.ticker.length < 2) return 'The ticker needs 2 to 10 letters or digits.'
  for (const u of [d.website, d.x]) if (u && !/^https?:\/\/\S+\.\S+/.test(u)) return 'Links must start with http:// or https://'
  return null
}

// ---- Step 4: review -----------------------------------------------------------

function ReviewStep({ d, set, ack, setAck }: { d: Draft; set: (p: Partial<Draft>) => void; ack: boolean; setAck: (v: boolean) => void }) {
  const balances = useMarket((s) => s.balances)
  const wallet = useMarket((s) => s.wallet)
  const preview = useMemo(
    () =>
      createIndex({
        id: 'preview',
        address: '0x0',
        name: d.name || 'Your index',
        ticker: d.ticker || 'TICKER',
        description: d.description,
        image: d.image,
        artSeed: 7,
        creator: '0x0',
        createdAt: Date.now(),
        links: {},
        split: d.split,
        basket: d.basket.map((b) => ({ asset: b.asset, weight: Number(b.weight) })),
      }),
    [d],
  )
  // Creator buys run in pool order at launch, each moving the shared price.
  let sim = { L: preview.L, price: preview.price }
  const buys = d.basket.map((b) => {
    const amt = Number(d.creatorBuy[b.asset]) || 0
    if (!(amt > 0)) return { asset: b.asset, amt, tokens: 0 }
    const q = quoteBuy(sim, amt * assetUsd(b.asset))
    sim = { L: sim.L, price: q.newPrice }
    return { asset: b.asset, amt, tokens: q.tokens }
  })
  const totalTokens = buys.reduce((s, b) => s + b.tokens, 0)
  return (
    <>
      <h2 className="text-[24px] font-semibold">Review and launch</h2>
      <p className="mt-1 text-muted">Launching is one transaction. If any part fails, nothing is created.</p>
      <div className="mt-6 grid gap-6 sm:grid-cols-[240px_minmax(0,1fr)]">
        <div className="pointer-events-none">
          <TopIndexCard idx={preview} />
        </div>
        <dl className="space-y-3 text-sm">
          <div>
            <dt className="label">Pools</dt>
            <dd className="mt-1.5 space-y-1">
              {d.basket.map((b) => (
                <div key={b.asset} className="flex items-center gap-2">
                  <AssetIcon symbol={b.asset} size={18} />
                  <span className="flex-1">
                    {d.ticker || 'TICKER'} / {b.asset}
                  </span>
                  <span className="num">{b.weight}%</span>
                </div>
              ))}
            </dd>
          </div>
          <div>
            <dt className="label">Fee split (of the {100 - PROTOCOL_SHARE * 100}% creator side)</dt>
            <dd className="mt-1.5">{SPLIT_PARTS.filter((p) => d.split[p.key] > 0).map((p) => `${p.label} ${d.split[p.key]}%`).join(' · ')}</dd>
          </div>
          <div>
            <dt className="label">Supply and opening value</dt>
            <dd className="mt-1.5">1,000,000,000 tokens, all placed in the pools. Every pool opens at a {fmtUsd(START_MCAP)} valuation.</dd>
          </div>
          <div>
            <dt className="label">Creation fee</dt>
            <dd className="mt-1.5 num">
              {CREATION_FEE.amount} {CREATION_FEE.asset} ({fmtUsd(CREATION_FEE.amount * assetUsd(CREATION_FEE.asset), { compact: false })})
            </dd>
          </div>
        </dl>
      </div>

      <div className="mt-8 rounded-xl border border-line p-4">
        <p className="font-semibold">Creator buy (optional)</p>
        <p className="mt-0.5 text-sm text-muted">Buy your own token in the same transaction, before anyone else can. No limit, no allowlist.</p>
        <ul className="mt-3 space-y-2">
          {buys.map((b) => (
            <li key={b.asset} className="flex flex-wrap items-center gap-3">
              <AssetIcon symbol={b.asset} size={24} />
              <label className="flex h-11 min-w-[160px] flex-1 items-center rounded-xl border border-line-2 bg-card-2 pr-3">
                <input
                  inputMode="decimal"
                  value={d.creatorBuy[b.asset] ?? ''}
                  onChange={(e) => set({ creatorBuy: { ...d.creatorBuy, [b.asset]: e.target.value.replace(',', '.').replace(/[^0-9.]/g, '') } })}
                  placeholder="0"
                  className="w-full bg-transparent px-3 text-[16px] outline-none num"
                  aria-label={`Creator buy in ${b.asset}`}
                />
                <span className="font-mono text-[11px] text-muted">{b.asset}</span>
              </label>
              <span className="w-[150px] text-right text-[13px] text-muted num">
                {b.tokens > 0 ? `≈ ${fmtNum(b.tokens)} ${d.ticker || 'tokens'}` : wallet ? `bal ${fmtAmount(balances[b.asset] ?? 0)}` : ''}
              </span>
            </li>
          ))}
        </ul>
        {totalTokens > 0 && (
          <p className="mt-3 text-sm text-muted">
            You receive about <span className="text-ink num">{fmtNum(totalTokens)}</span> {d.ticker} ({((totalTokens / 1e9) * 100).toFixed(2)}% of supply). Minimum per pool is set 1% below the estimate; launch cancels if it isn’t met.
          </p>
        )}
      </div>

      <label className="mt-5 flex cursor-pointer items-start gap-3 text-sm text-muted">
        <input type="checkbox" checked={ack} onChange={(e) => setAck(e.target.checked)} className="mt-0.5 h-4 w-4 accent-[var(--color-accent)]" />
        <span>I understand the basket, fee split and details are permanent once launched, and that new tokens are risky.</span>
      </label>
    </>
  )
}

// ---- Wizard ---------------------------------------------------------------------

export function Build() {
  const [d, setD] = useState<Draft>(loadDraft)
  const [step, setStep] = useState(0)
  const [ack, setAck] = useState(false)
  const [launching, setLaunching] = useState<string | null>(null)
  const launch = useMarket((s) => s.launch)
  const balances = useMarket((s) => s.balances)
  const navigate = useNavigate()
  const set = (p: Partial<Draft>) => setD((x) => ({ ...x, ...p }))

  useEffect(() => {
    try {
      localStorage.setItem(DRAFT_KEY, JSON.stringify(d))
    } catch {
      /* draft just isn't remembered */
    }
  }, [d])
  useEffect(() => {
    window.scrollTo({ top: 0, behavior: 'smooth' })
  }, [step])

  const errors = [assetsError(d), feesError(d), detailsError(d), null]
  const firstBad = errors.findIndex((e) => e)
  const buyNeeds = d.basket.map((b) => ({ asset: b.asset, amt: Number(d.creatorBuy[b.asset]) || 0 }))
  const balanceError =
    (balances[CREATION_FEE.asset] ?? 0) < CREATION_FEE.amount + (Number(d.creatorBuy[CREATION_FEE.asset]) || 0)
      ? `You need ${CREATION_FEE.amount} ${CREATION_FEE.asset} for the creation fee${Number(d.creatorBuy[CREATION_FEE.asset]) ? ' plus your creator buy' : ''}.`
      : buyNeeds.find((b) => b.amt > (balances[b.asset] ?? 0))
        ? `Not enough ${buyNeeds.find((b) => b.amt > (balances[b.asset] ?? 0))!.asset} for the creator buy.`
        : null

  const doLaunch = async () => {
    const steps = ['Confirm in wallet', 'Deploying token and pools', 'Seeding liquidity', 'Locking liquidity']
    try {
      for (const s of steps) {
        setLaunching(s)
        await new Promise((r) => setTimeout(r, 550))
      }
      const id = launch({
        name: d.name,
        ticker: d.ticker,
        description: d.description,
        image: d.image,
        links: { website: d.website || undefined, x: d.x || undefined },
        split: d.split,
        basket: d.basket.map((b) => ({ asset: b.asset, weight: Number(b.weight) })),
        creatorBuy: Object.fromEntries(buyNeeds.filter((b) => b.amt > 0).map((b) => [b.asset, b.amt])),
      })
      try {
        localStorage.removeItem(DRAFT_KEY)
      } catch {
        /* ignore */
      }
      toast(`${d.ticker} is live`, `${d.basket.length} pools opened. Share the page and start earning on every trade.`)
      navigate(`/coin/${id}`)
    } catch (e) {
      toast('Launch failed', (e as Error).message, 'error')
    } finally {
      setLaunching(null)
    }
  }

  return (
    <div className="pt-4">
      <div className="text-center">
        <h1 className="text-[34px] font-semibold tracking-tight sm:text-[40px]">Create your token index</h1>
        <p className="mx-auto mt-2 max-w-[300px] text-muted">Pick the assets and give each one a share of the basket.</p>
      </div>

      <div className="mx-auto mt-10 max-w-[720px]">
        <ol className="grid grid-cols-4 gap-2">
          {STEPS.map((s, i) => {
            const reachable = i <= step || (firstBad === -1 ? true : i <= firstBad)
            return (
              <li key={s}>
                <button className="w-full text-center disabled:cursor-not-allowed" disabled={!reachable} onClick={() => setStep(i)} aria-current={i === step ? 'step' : undefined}>
                  <span className={`label block ${i === step ? '!text-ink' : ''}`}>{s}</span>
                  <span className={`mt-2 block h-2.5 rounded-full ${i === step ? 'bg-accent' : i < step ? 'bg-ink/70' : 'bg-card-3'}`} />
                </button>
              </li>
            )
          })}
        </ol>

        <div className="mt-3 rounded-2xl border border-line bg-card p-5 sm:p-6">
          {step === 0 && <AssetsStep d={d} set={set} />}
          {step === 1 && <FeesStep d={d} set={set} />}
          {step === 2 && <DetailsStep d={d} set={set} />}
          {step === 3 && <ReviewStep d={d} set={set} ack={ack} setAck={setAck} />}

          <div className="mt-8 flex flex-wrap items-center justify-between gap-3">
            {step > 0 ? (
              <button className="btn btn-ghost" onClick={() => setStep((s) => s - 1)}>
                <ArrowLeft size={16} /> Back
              </button>
            ) : (
              <span />
            )}
            <div className="flex flex-wrap items-center justify-end gap-3">
              {(errors[step] || (step === 3 && balanceError)) && <p className="text-sm text-down">{errors[step] ?? balanceError}</p>}
              {step < 3 ? (
                <button className="btn btn-primary" disabled={!!errors[step]} onClick={() => setStep((s) => s + 1)}>
                  Continue <ArrowUpRight size={16} />
                </button>
              ) : (
                <RequireWallet className="btn btn-primary" label="Connect wallet to launch">
                  <button className="btn btn-primary" disabled={firstBad !== -1 || !ack || !!balanceError || !!launching} onClick={doLaunch}>
                    Launch index <ArrowUpRight size={16} />
                  </button>
                </RequireWallet>
              )}
            </div>
          </div>
        </div>
      </div>

      <Modal open={!!launching} onClose={() => {}} title="Launching your index" width={380}>
        <div className="flex items-center gap-3 py-2">
          <Loader2 className="animate-spin text-accent" size={22} />
          <span>{launching}…</span>
        </div>
      </Modal>
    </div>
  )
}
