import { Copy, LogOut, Wallet as WalletIcon } from 'lucide-react'
import { useMemo, useState } from 'react'
import { Link } from 'react-router-dom'
import { ASSETS, assetUsd } from '../lib/assets'
import { CHAIN_NAME } from '../lib/config'
import { marketCap } from '../lib/engine'
import { fmtAmount, fmtUsd, shortAddr } from '../lib/format'
import { useMarket } from '../lib/store'
import { AssetIcon } from './AssetIcon'
import { TokenArt } from './TokenArt'
import { Modal, Select, toast, useOutside } from './ui'

const hasInjected = () => typeof window !== 'undefined' && !!(window as unknown as { ethereum?: unknown }).ethereum

export function ConnectModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const connect = useMarket((s) => s.connect)
  const [busy, setBusy] = useState(false)
  const go = async (kind: 'injected' | 'demo') => {
    setBusy(true)
    try {
      await connect(kind)
      toast('Wallet connected', kind === 'demo' ? 'Demo wallet funded with test balances.' : 'Trades stay simulated in demo mode.')
      onClose()
    } catch (e) {
      toast('Could not connect', (e as Error).message, 'error')
    } finally {
      setBusy(false)
    }
  }
  return (
    <Modal open={open} onClose={onClose} title="Connect wallet" width={420}>
      <div className="space-y-2">
        <button disabled={busy || !hasInjected()} onClick={() => go('injected')} className="flex min-h-[60px] w-full items-center gap-3 rounded-xl border border-line-2 bg-card-2 px-4 text-left hover:bg-card-3 disabled:opacity-50">
          <WalletIcon size={20} />
          <span className="flex-1">
            <span className="block font-medium">Browser wallet</span>
            <span className="block text-[13px] text-muted">{hasInjected() ? 'MetaMask, Rabby or any injected wallet' : 'No browser wallet detected'}</span>
          </span>
        </button>
        <button disabled={busy} onClick={() => go('demo')} className="flex min-h-[60px] w-full items-center gap-3 rounded-xl border border-line-2 bg-card-2 px-4 text-left hover:bg-card-3">
          <span className="flex h-5 w-5 items-center justify-center rounded-full bg-accent text-[11px] font-bold text-accent-ink">D</span>
          <span className="flex-1">
            <span className="block font-medium">Demo wallet</span>
            <span className="block text-[13px] text-muted">A throwaway address with test balances</span>
          </span>
        </button>
      </div>
      <p className="mt-4 text-[13px] text-muted">This build runs a simulated market. Connecting only reads your address; no transaction is ever sent.</p>
    </Modal>
  )
}

type CreationSort = 'mcap' | 'oldest' | 'newest'

function WalletPanel({ onClose }: { onClose: () => void }) {
  const wallet = useMarket((s) => s.wallet)!
  const balances = useMarket((s) => s.balances)
  const positions = useMarket((s) => s.positions)
  const indexes = useMarket((s) => s.indexes)
  const ids = useMarket((s) => s.ids)
  const disconnect = useMarket((s) => s.disconnect)
  const [sort, setSort] = useState<CreationSort>('mcap')

  const holdings = useMemo(
    () =>
      Object.entries(positions)
        .filter(([id, p]) => indexes[id] && (p.balance > 0 || Object.values(p.claimable).some((v) => v > 0)))
        .map(([id, p]) => {
          const idx = indexes[id]
          const claimUsd = Object.entries(p.claimable).reduce((s, [a, v]) => s + v * assetUsd(a), 0)
          return { idx, value: p.balance * idx.price, claimUsd }
        })
        .sort((a, b) => b.value - a.value),
    [positions, indexes],
  )
  const creations = useMemo(() => {
    const list = ids.map((id) => indexes[id]).filter((i) => i.creator === wallet.address)
    if (sort === 'mcap') return list.sort((a, b) => marketCap(b) - marketCap(a))
    if (sort === 'oldest') return list.sort((a, b) => a.createdAt - b.createdAt)
    return list.sort((a, b) => b.createdAt - a.createdAt)
  }, [ids, indexes, wallet.address, sort])
  const total = ASSETS.reduce((s, a) => s + (balances[a.symbol] ?? 0) * a.usd, 0) + holdings.reduce((s, h) => s + h.value, 0)

  return (
    <div className="absolute right-0 top-full z-40 mt-2 w-[min(380px,calc(100vw-32px))] rounded-2xl border border-line-2 bg-card p-4 shadow-2xl">
      <div className="flex items-center justify-between gap-2">
        <p className="label">Your wallet · {CHAIN_NAME}</p>
        <button
          className="chip !min-h-[28px]"
          onClick={() => {
            disconnect()
            onClose()
          }}
        >
          <LogOut size={12} /> Disconnect
        </button>
      </div>
      <button
        className="mt-2 flex items-center gap-2 font-mono text-sm hover:text-accent"
        onClick={() => {
          navigator.clipboard?.writeText(wallet.address).then(() => toast('Address copied'), () => toast('Copy failed', wallet.address, 'error'))
        }}
      >
        {shortAddr(wallet.address)} <Copy size={13} />
      </button>
      <p className="mt-3 font-serif text-[34px] leading-none num">{fmtUsd(total, { compact: false })}</p>

      <div className="mt-4 grid grid-cols-2 gap-1.5">
        {ASSETS.filter((a) => (balances[a.symbol] ?? 0) > 0).map((a) => (
          <div key={a.symbol} className="flex items-center gap-2 rounded-lg bg-card-2 px-2.5 py-2">
            <AssetIcon symbol={a.symbol} size={18} />
            <span className="truncate text-[13px] num">{fmtAmount(balances[a.symbol], a.symbol)}</span>
          </div>
        ))}
      </div>

      <div className="mt-5">
        <p className="label mb-2">Your holdings</p>
        {holdings.length === 0 ? (
          <p className="text-[13px] text-muted">No index tokens yet.</p>
        ) : (
          <ul className="max-h-[180px] space-y-1 overflow-y-auto">
            {holdings.map(({ idx, value, claimUsd }) => (
              <li key={idx.id}>
                <Link to={`/coin/${idx.id}`} onClick={onClose} className="flex items-center gap-2.5 rounded-lg px-1.5 py-1.5 hover:bg-card-2">
                  <TokenArt image={idx.image} seed={idx.artSeed} ticker={idx.ticker} className="h-8 w-8 rounded-md" />
                  <span className="flex-1 truncate text-sm">{idx.ticker}</span>
                  {claimUsd > 0.005 && <span className="rounded bg-split-holders/15 px-1.5 py-0.5 font-mono text-[11px] text-split-holders">+{fmtUsd(claimUsd)}</span>}
                  <span className="text-sm num">{fmtUsd(value)}</span>
                </Link>
              </li>
            ))}
          </ul>
        )}
      </div>

      <div className="mt-5">
        <div className="mb-2 flex items-center justify-between">
          <p className="label">Your creations</p>
          <Select<CreationSort>
            label="Sort creations"
            align="right"
            value={sort}
            onChange={setSort}
            options={[
              { value: 'mcap', label: 'Highest MCAP' },
              { value: 'oldest', label: 'Oldest' },
              { value: 'newest', label: 'Newest' },
            ]}
          />
        </div>
        {creations.length === 0 ? (
          <p className="text-[13px] text-muted">
            Nothing launched yet.{' '}
            <Link to="/build" onClick={onClose} className="text-ink underline underline-offset-2">
              Create your index
            </Link>
          </p>
        ) : (
          <ul className="max-h-[180px] space-y-1 overflow-y-auto">
            {creations.map((idx) => (
              <li key={idx.id}>
                <Link to={`/coin/${idx.id}`} onClick={onClose} className="flex items-center gap-2.5 rounded-lg px-1.5 py-1.5 hover:bg-card-2">
                  <TokenArt image={idx.image} seed={idx.artSeed} ticker={idx.ticker} className="h-8 w-8 rounded-md" />
                  <span className="flex-1 truncate text-sm">{idx.name}</span>
                  <span className="label">earned {fmtUsd(idx.creatorUsd)}</span>
                  <span className="text-sm num">{fmtUsd(marketCap(idx))}</span>
                </Link>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  )
}

export function WalletButton() {
  const wallet = useMarket((s) => s.wallet)
  const [connectOpen, setConnectOpen] = useState(false)
  const [panel, setPanel] = useState(false)
  const ref = useOutside<HTMLDivElement>(panel, () => setPanel(false))
  if (!wallet)
    return (
      <>
        <button className="btn btn-ghost" onClick={() => setConnectOpen(true)}>
          Connect wallet
        </button>
        <ConnectModal open={connectOpen} onClose={() => setConnectOpen(false)} />
      </>
    )
  return (
    <div ref={ref} className="relative">
      <button className="btn btn-ghost font-mono !text-[14px]" onClick={() => setPanel((p) => !p)} aria-expanded={panel}>
        <span className="h-2 w-2 rounded-full bg-up" />
        {shortAddr(wallet.address)}
      </button>
      {panel && <WalletPanel onClose={() => setPanel(false)} />}
    </div>
  )
}

/** Button that asks to connect when no wallet is present, otherwise renders its children. */
export function RequireWallet({ children, label = 'Connect wallet', className = 'btn btn-primary w-full' }: { children: React.ReactNode; label?: string; className?: string }) {
  const wallet = useMarket((s) => s.wallet)
  const [open, setOpen] = useState(false)
  if (wallet) return <>{children}</>
  return (
    <>
      <button className={className} onClick={() => setOpen(true)}>
        {label}
      </button>
      <ConnectModal open={open} onClose={() => setOpen(false)} />
    </>
  )
}
