import { Copy, ExternalLink, LogOut, Wallet } from 'lucide-react'
import { useEffect, useState } from 'react'
import { APP_NAME, TOKEN } from '../lib/config'
import { CHAINS, type Chain, type ChainId } from '../lib/chains'
import { fmtNum, fmtUsd, shortAddr } from '../lib/format'
import { useWorld } from '../lib/store'
import { connect, disconnect, INSTALL, isPhone, openInApp, switchTo, useWallet, walletCall, walletChain } from '../lib/wallet'
import { copy } from './kit'
import { Modal } from './ui'

const big = (h: unknown) => (typeof h === 'string' && h !== '0x' ? BigInt(h) : 0n)

/** What the connected wallet holds on the network it is on: the gas coin, and $BELLOWS on its chain. */
function useBalances() {
  const { address, chainId } = useWallet()
  const { w } = useWorld()
  const token = w.live?.bellowsAddress ?? null
  const [bal, setBal] = useState<{ native?: number; token?: number }>({})
  useEffect(() => {
    const chain = CHAINS.find((c) => c.chainId === chainId)
    setBal({})
    if (!address || !chain) return
    let dead = false
    const read = async () => {
      try {
        const wei = big(await walletCall('eth_getBalance', [address, 'latest']))
        let held: number | undefined
        if (token && chain.id === 'robinhood') {
          const raw = big(await walletCall('eth_call', [{ to: token, data: '0x70a08231' + address.slice(2).toLowerCase().padStart(64, '0') }, 'latest']))
          const decimals = Number(big(await walletCall('eth_call', [{ to: token, data: '0x313ce567' }, 'latest']).catch(() => '0x12')))
          held = Number(raw) / 10 ** decimals
        }
        if (!dead) setBal({ native: Number(wei) / 1e18, token: held })
      } catch {
        if (!dead) setBal({})
      }
    }
    void read()
    const t = setInterval(read, 20_000)
    return () => {
      dead = true
      clearInterval(t)
    }
  }, [address, chainId, token])
  return bal
}

function NetworkChoice({ value, onPick }: { value?: ChainId; onPick: (id: ChainId) => void }) {
  return (
    <div className="mt-2 grid grid-cols-2 gap-2">
      {CHAINS.map((c) => (
        <button key={c.id} type="button" className="chip !min-h-[44px] justify-center" aria-pressed={value === c.id} onClick={() => onPick(c.id)}>
          <span className="h-2 w-2 rounded-full ring-1 ring-black/40" style={{ background: c.color }} />
          {c.name}
        </button>
      ))}
    </div>
  )
}

function WalletIcon({ src, className = 'h-8 w-8' }: { src?: string; className?: string }) {
  return src ? (
    <img src={src} alt="" className={`${className} shrink-0 rounded-lg`} />
  ) : (
    <span className={`${className} flex shrink-0 items-center justify-center rounded-lg bg-card-3 text-muted`}>
      <Wallet size={16} />
    </span>
  )
}

function Picker() {
  const s = useWallet()
  const [target, setTarget] = useState<ChainId>('robinhood')
  const phone = isPhone()
  return (
    <div>
      <p className="text-[14px] leading-relaxed text-muted">
        {APP_NAME} runs on Robinhood Chain and Elysium. Only wallets that can join both networks are listed; your wallet is switched to the network you pick, and the network is added to it if it is missing.
      </p>
      <p className="label mt-5">Network</p>
      <NetworkChoice value={target} onPick={setTarget} />
      <p className="label mt-5">Wallet</p>
      {s.wallets.length ? (
        <ul className="mt-2 space-y-2">
          {s.wallets.map((d) => (
            <li key={d.info.rdns}>
              <button
                type="button"
                onClick={() => connect(d.info.rdns, target)}
                disabled={Boolean(s.connecting)}
                className="flex w-full items-center gap-3 rounded-xl border border-line-2 bg-card-2 px-4 py-3 text-left transition-colors hover:border-accent/60 disabled:opacity-60"
              >
                <WalletIcon src={d.info.icon} />
                <span className="font-medium">{d.info.name}</span>
                <span className="ml-auto font-mono text-[11px] uppercase tracking-[0.12em] text-muted">{s.connecting === d.info.rdns ? 'Check your wallet…' : 'Detected'}</span>
              </button>
            </li>
          ))}
        </ul>
      ) : phone ? (
        <div className="mt-2 rounded-xl border border-line-2 bg-card-2 p-4">
          <p className="text-[14px] text-muted">No wallet in this browser. Open {APP_NAME} inside your wallet app:</p>
          <div className="mt-3 flex flex-col gap-2">
            {openInApp().map((a) => (
              <a key={a.name} href={a.url} className="btn btn-ghost justify-between">
                {a.name} <ExternalLink size={14} />
              </a>
            ))}
          </div>
        </div>
      ) : (
        <div className="mt-2 rounded-xl border border-line-2 bg-card-2 p-4">
          <p className="text-[14px] text-muted">No supported wallet in this browser. Install one, then reload this page:</p>
          <div className="mt-3 flex flex-wrap gap-2">
            {INSTALL.map((a) => (
              <a key={a.name} href={a.url} target="_blank" rel="noreferrer" className="btn btn-ghost">
                {a.name} <ExternalLink size={14} />
              </a>
            ))}
          </div>
        </div>
      )}
      {s.error && <p className="mt-3 text-[13px] text-down">{s.error}</p>}
      <p className="mt-5 text-[12px] leading-relaxed text-dim">Phantom and other wallets with a fixed list of networks cannot reach these chains, so they are not shown.</p>
    </div>
  )
}

function Connected() {
  const s = useWallet()
  const { w } = useWorld()
  const chain: Chain | undefined = walletChain(s)
  const bal = useBalances()
  const chains = w.live?.chains?.length ? w.live.chains : w.live ? [w.live] : []
  const nativeUsd = chains.find((c) => c.chain === chain?.id)?.ethUsd ?? 0
  const token = w.live?.bellowsAddress
  const usd = (n: number | undefined, price: number) => (n == null ? '…' : price > 0 ? fmtUsd(n * price) : '—')
  return (
    <div>
      <div className="flex items-center gap-3 rounded-xl border border-line-2 bg-card-2 p-4">
        <WalletIcon src={s.icon} className="h-10 w-10" />
        <div className="min-w-0">
          <p className="font-mono text-[15px]">{shortAddr(s.address!)}</p>
          <p className="text-[12px] text-muted">{s.name}</p>
        </div>
        <button type="button" onClick={() => copy(s.address!)} className="ml-auto flex h-9 w-9 items-center justify-center rounded-full text-muted hover:bg-card-3 hover:text-ink" aria-label="Copy address">
          <Copy size={15} />
        </button>
      </div>
      <p className="label mt-5">Network</p>
      <NetworkChoice value={chain?.id} onPick={(id) => void switchTo(id)} />
      {!chain && <p className="mt-3 text-[13px] text-down">Your wallet is on a network {APP_NAME} does not use. Pick Robinhood Chain or Elysium.</p>}
      {chain && (
        <dl className="mt-5 grid grid-cols-2 gap-2">
          <div className="panel px-4 py-3">
            <dt className="label">Balance</dt>
            <dd className="num mt-2 text-[22px] leading-none">{usd(bal.native, nativeUsd)}</dd>
            <dd className="mt-1.5 text-[12px] text-dim">on {chain.name}</dd>
          </div>
          <div className="panel px-4 py-3">
            <dt className="label">${TOKEN}</dt>
            {!token ? (
              <dd className="mt-2 text-[14px] text-muted">At launch</dd>
            ) : chain.id !== 'robinhood' ? (
              <dd className="mt-2 text-[14px] text-muted">Switch to Robinhood Chain</dd>
            ) : (
              <>
                <dd className="num mt-2 text-[22px] leading-none">{usd(bal.token, w.bellows.price)}</dd>
                <dd className="mt-1.5 text-[12px] text-dim">{bal.token == null ? '' : `${fmtNum(bal.token)} ${TOKEN}`}</dd>
              </>
            )}
          </div>
        </dl>
      )}
      {s.error && <p className="mt-3 text-[13px] text-down">{s.error}</p>}
      <div className="mt-5 flex flex-wrap gap-2">
        {chain?.explorer && (
          <a href={`${chain.explorer}/address/${s.address}`} target="_blank" rel="noreferrer" className="btn btn-ghost">
            Explorer <ExternalLink size={14} />
          </a>
        )}
        <button type="button" onClick={() => void disconnect()} className="btn btn-ghost">
          <LogOut size={14} /> Disconnect
        </button>
      </div>
    </div>
  )
}

/** Header button: connect a wallet, or show the connected one and its network. With `cta`, a
 *  larger button with that text while no wallet is connected (used inside pages). */
export function WalletButton({ cta }: { cta?: string } = {}) {
  const s = useWallet()
  const [open, setOpen] = useState(false)
  const chain = walletChain(s)
  const wrong = Boolean(s.address) && !chain
  if (cta && !s.address) {
    return (
      <>
        <button type="button" onClick={() => setOpen(true)} className="btn btn-primary min-h-[44px] px-5 text-[13px]">
          <Wallet size={15} /> {cta}
        </button>
        <Modal open={open} onClose={() => setOpen(false)} title="Connect a wallet" width={460}>
          <Picker />
        </Modal>
      </>
    )
  }
  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        className={`btn btn-ghost !min-h-[38px] !px-3.5 !text-[12px] ${wrong ? '!border-down/60 !text-down' : ''}`}
        title={s.address ? `${s.name} · ${chain ? chain.name : 'wrong network'}` : 'Connect a wallet'}
      >
        {s.address ? chain ? <span className="h-2 w-2 rounded-full" style={{ background: chain.color }} /> : null : <Wallet size={14} />}
        {!s.address ? 'Connect' : wrong ? 'Wrong network' : shortAddr(s.address)}
      </button>
      <Modal open={open} onClose={() => setOpen(false)} title={s.address ? 'Your wallet' : 'Connect a wallet'} width={460}>
        {s.address ? <Connected /> : <Picker />}
      </Modal>
    </>
  )
}
