// Visitor wallets: find the browser wallets installed (EIP-6963), keep only those that can join
// Robinhood Chain and Elysium, connect, and keep the wallet on one of those two networks.
import { create } from 'zustand'
import { CHAINS, type Chain, type ChainId } from './chains'

interface Eip1193 {
  request(args: { method: string; params?: unknown }): Promise<unknown>
  on?(event: string, fn: (...args: never[]) => void): void
  removeListener?(event: string, fn: (...args: never[]) => void): void
  isPhantom?: boolean
}
export interface WalletInfo {
  uuid: string
  name: string
  icon: string
  rdns: string
}
interface Detected {
  info: WalletInfo
  provider: Eip1193
}

/**
 * Wallets that can add a network the site asks for (EIP-3085), so they reach Robinhood Chain and
 * Elysium. Wallets with a fixed list of networks, such as Phantom, are left out.
 */
const SUPPORTED: Record<string, string> = {
  'io.metamask': 'MetaMask',
  'io.metamask.flask': 'MetaMask Flask',
  'io.rabby': 'Rabby',
  'com.coinbase.wallet': 'Coinbase Wallet',
  'com.okex.wallet': 'OKX Wallet',
  'me.rainbow': 'Rainbow',
  'com.trustwallet.app': 'Trust Wallet',
  'com.brave.wallet': 'Brave Wallet',
  'io.zerion.wallet': 'Zerion',
  'com.bitget.web3': 'Bitget Wallet',
}
/** The in-app browser of a phone wallet that does not announce itself. */
const INJECTED = 'injected'

/** Where to get a supported wallet, for visitors who have none. */
export const INSTALL = [
  { name: 'MetaMask', url: 'https://metamask.io/download/' },
  { name: 'Rabby', url: 'https://rabby.io/' },
  { name: 'Coinbase Wallet', url: 'https://www.coinbase.com/wallet/downloads' },
]
/** On a phone: open this site inside a wallet app's browser. */
export function openInApp(): { name: string; url: string }[] {
  const here = window.location.href
  const bare = here.replace(/^https?:\/\//, '')
  return [
    { name: 'MetaMask', url: `https://metamask.app.link/dapp/${bare}` },
    { name: 'Coinbase Wallet', url: `https://go.cb-w.com/dapp?cb_url=${encodeURIComponent(here)}` },
    { name: 'Trust Wallet', url: `https://link.trustwallet.com/open_url?coin_id=60&url=${encodeURIComponent(here)}` },
  ]
}
export const isPhone = () => /Android|iPhone|iPad|iPod/i.test(navigator.userAgent)

export const chainByEvmId = (id?: number): Chain | undefined => CHAINS.find((c) => c.chainId === id)
const hex = (n: number) => '0x' + n.toString(16)
const SAVED = 'ratchet.wallet'

interface WalletState {
  wallets: Detected[]
  /** rdns of the wallet being connected, while the wallet asks the visitor. */
  connecting?: string
  rdns?: string
  name?: string
  icon?: string
  address?: string
  chainId?: number
  error?: string
}
export const useWallet = create<WalletState>(() => ({ wallets: [] }))

/** The connected wallet's network, if it is one of ours. */
export const walletChain = (s: WalletState) => chainByEvmId(s.chainId)

let active: Detected | undefined
let unlisten = () => {}

function attach(d: Detected) {
  unlisten()
  active = d
  const onAccounts = (accs: string[]) => (accs[0] ? useWallet.setState({ address: accs[0] }) : forget())
  const onChain = (id: string) => useWallet.setState({ chainId: Number(id) })
  d.provider.on?.('accountsChanged', onAccounts as never)
  d.provider.on?.('chainChanged', onChain as never)
  unlisten = () => {
    d.provider.removeListener?.('accountsChanged', onAccounts as never)
    d.provider.removeListener?.('chainChanged', onChain as never)
  }
}

function forget() {
  unlisten()
  active = undefined
  localStorage.removeItem(SAVED)
  useWallet.setState({ connecting: undefined, rdns: undefined, name: undefined, icon: undefined, address: undefined, chainId: undefined })
}

const code = (e: unknown) => (e as { code?: number })?.code
const message = (e: unknown) => String((e as { message?: string })?.message ?? e).split('\n')[0]

/** Put the wallet on one of our networks, adding it to the wallet first if it is missing. */
export async function switchTo(id: ChainId): Promise<boolean> {
  const d = active
  const c = CHAINS.find((x) => x.id === id)
  if (!d || !c) return false
  try {
    await d.provider.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: hex(c.chainId) }] })
  } catch (e) {
    if (code(e) === 4001) {
      useWallet.setState({ error: `You declined to switch to ${c.name}.` })
      return false
    }
    try {
      await d.provider.request({
        method: 'wallet_addEthereumChain',
        params: [{ chainId: hex(c.chainId), chainName: c.name, nativeCurrency: { name: c.nativeName, symbol: c.quote, decimals: 18 }, rpcUrls: [c.rpc], blockExplorerUrls: c.explorer ? [c.explorer] : [] }],
      })
    } catch (e2) {
      const unsupported = code(e2) === 4100 || code(e2) === 4200 || code(e2) === -32601
      useWallet.setState({ error: code(e2) === 4001 ? `You declined to add ${c.name}.` : unsupported ? `${d.info.name} cannot add ${c.name}. Use MetaMask, Rabby or Coinbase Wallet.` : `${d.info.name} could not add ${c.name}: ${message(e2)}` })
      return false
    }
  }
  const now = Number(await d.provider.request({ method: 'eth_chainId' }).catch(() => 0))
  useWallet.setState({ chainId: now || c.chainId, error: undefined })
  return chainByEvmId(now || c.chainId)?.id === id
}

/** Ask the wallet for an account, then move it to `target` unless it already sits on one of ours. */
export async function connect(rdns: string, target: ChainId = 'robinhood') {
  const d = useWallet.getState().wallets.find((w) => w.info.rdns === rdns)
  if (!d) return
  useWallet.setState({ connecting: rdns, error: undefined })
  try {
    const accs = (await d.provider.request({ method: 'eth_requestAccounts' })) as string[]
    if (!accs?.[0]) throw new Error('The wallet returned no account.')
    const chainId = Number(await d.provider.request({ method: 'eth_chainId' }))
    attach(d)
    useWallet.setState({ rdns, name: d.info.name, icon: d.info.icon, address: accs[0], chainId })
    if (chainByEvmId(chainId)?.id !== target) await switchTo(target)
    localStorage.setItem(SAVED, rdns)
  } catch (e) {
    useWallet.setState({ error: code(e) === 4001 ? 'You declined the connection in your wallet.' : message(e) })
  } finally {
    useWallet.setState({ connecting: undefined })
  }
}

export async function disconnect() {
  const d = active
  forget()
  // Wallets that support it also drop the site's permission; the others just forget us here.
  await d?.provider.request({ method: 'wallet_revokePermissions', params: [{ eth_accounts: {} }] }).catch(() => {})
}

/** Reconnect without a prompt when the visitor connected this wallet before. */
async function restore(d: Detected) {
  if ((localStorage.getItem(SAVED) ?? localStorage.getItem('bellows.wallet')) !== d.info.rdns || useWallet.getState().address) return
  const accs = (await d.provider.request({ method: 'eth_accounts' }).catch(() => [])) as string[]
  if (!accs?.[0]) return
  const chainId = Number(await d.provider.request({ method: 'eth_chainId' }).catch(() => 0))
  attach(d)
  useWallet.setState({ rdns: d.info.rdns, name: d.info.name, icon: d.info.icon, address: accs[0], chainId })
}

function add(d: Detected) {
  const { wallets } = useWallet.getState()
  if (wallets.some((w) => w.info.rdns === d.info.rdns)) return
  useWallet.setState({ wallets: [...wallets, d] })
  void restore(d)
}

if (typeof window !== 'undefined') {
  window.addEventListener('eip6963:announceProvider', (e: Event) => {
    const d = (e as CustomEvent<Detected>).detail
    if (d?.info?.rdns && d.provider && SUPPORTED[d.info.rdns]) add({ info: { ...d.info, name: SUPPORTED[d.info.rdns] }, provider: d.provider })
  })
  window.dispatchEvent(new Event('eip6963:requestProvider'))
  // Phone wallet browsers that do not announce themselves still inject window.ethereum.
  setTimeout(() => {
    const eth = (window as unknown as { ethereum?: Eip1193 }).ethereum
    if (!useWallet.getState().wallets.length && eth && !eth.isPhantom) {
      add({ info: { uuid: INJECTED, name: 'Browser wallet', icon: '', rdns: INJECTED }, provider: eth })
    }
  }, 600)
}

/** Read-only calls through the connected wallet, on the network it is on. */
export async function walletCall(method: string, params: unknown[]): Promise<unknown> {
  if (!active) throw new Error('No wallet connected')
  return active.provider.request({ method, params })
}
