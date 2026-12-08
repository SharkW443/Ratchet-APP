import { create } from 'zustand'
import { assetUsd } from './assets'
import {
  applyTrade,
  CREATION_FEE,
  circulating,
  createIndex,
  marketCap,
  quoteBuy,
  type BasketItem,
  type FeeSplit,
  type IndexLinks,
  type IndexToken,
  type Trade,
  type TradeOutcome,
} from './engine'
import { hashString, normal, randomAddress } from './rng'
import { seedMarket } from './seed'

export interface Position {
  balance: number
  costUsd: number
  claimable: Record<string, number>
  claimedUsd: number
}

export interface Wallet {
  address: string
  kind: 'injected' | 'demo'
}

export interface LaunchDraft {
  name: string
  ticker: string
  description: string
  image?: string
  links: IndexLinks
  split: FeeSplit
  basket: BasketItem[]
  /** Optional creator first buy, in units of each pool's asset. */
  creatorBuy: Record<string, number>
}

interface MarketState {
  now: number
  indexes: Record<string, IndexToken>
  ids: string[]
  feed: Trade[]
  traders: string[]
  wallet: Wallet | null
  balances: Record<string, number>
  positions: Record<string, Position>
  connect: (kind: 'injected' | 'demo') => Promise<void>
  disconnect: () => void
  buy: (id: string, asset: string, amount: number) => Trade
  sell: (id: string, tokens: number, asset: string) => Trade
  claim: (id: string) => number
  launch: (draft: LaunchDraft) => string
  tick: () => void
}

const STORAGE_KEY = 'ratchet:v1'
const FEED_CAP = 40

export const DEMO_BALANCES: Record<string, number> = {
  HYPE: 40,
  kHYPE: 12,
  KNTQ: 20_000,
  ETH: 1.2,
  UBTC: 0.04,
  USDC: 2_500,
  PURR: 8_000,
}

interface Saved {
  wallet: Wallet | null
  balances: Record<string, number>
  positions: Record<string, Position>
  created: IndexToken[]
}

function load(): Saved | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    return raw ? (JSON.parse(raw) as Saved) : null
  } catch {
    return null
  }
}

let saveTimer: ReturnType<typeof setTimeout> | undefined
function scheduleSave(s: MarketState) {
  clearTimeout(saveTimer)
  saveTimer = setTimeout(() => {
    try {
      const created = s.wallet ? s.ids.map((id) => s.indexes[id]).filter((i) => i.creator === s.wallet!.address && i.id.startsWith('u')) : []
      const saved: Saved = { wallet: s.wallet, balances: s.balances, positions: s.positions, created }
      localStorage.setItem(STORAGE_KEY, JSON.stringify(saved))
    } catch {
      /* storage may be unavailable; the demo still works for this visit */
    }
  }, 1500)
}

const emptyPosition = (): Position => ({ balance: 0, costUsd: 0, claimable: {}, claimedUsd: 0 })

/** Credits the connected wallet's share of a trade's holder and creator fees. */
function settleFees(
  out: TradeOutcome,
  wallet: Wallet | null,
  positions: Record<string, Position>,
  balances: Record<string, number>,
) {
  if (!wallet) return { positions, balances }
  const id = out.next.id
  const asset = out.trade.asset
  const pos = positions[id]
  if (pos && pos.balance > 0 && out.circulatingBefore > 0) {
    const share = Math.min(1, pos.balance / out.circulatingBefore)
    positions = {
      ...positions,
      [id]: { ...pos, claimable: { ...pos.claimable, [asset]: (pos.claimable[asset] ?? 0) + out.holderAsset * share } },
    }
  }
  if (out.next.creator === wallet.address && out.creatorAsset > 0) {
    balances = { ...balances, [asset]: (balances[asset] ?? 0) + out.creatorAsset }
  }
  return { positions, balances }
}

let seq = 0
const nextId = (p: string) => `${p}${Date.now().toString(36)}${(seq++).toString(36)}`

function init() {
  const now = Date.now()
  const { indexes, traders } = seedMarket(now)
  const saved = load()
  const all = [...indexes, ...(saved?.created ?? [])]
  const map: Record<string, IndexToken> = {}
  for (const i of all) map[i.id] = i
  const feed = all
    .flatMap((i) => i.trades.slice(0, 8))
    .sort((a, b) => b.t - a.t)
    .slice(0, FEED_CAP)
  return {
    now,
    indexes: map,
    ids: all.map((i) => i.id),
    feed,
    traders,
    wallet: saved?.wallet ?? null,
    balances: saved?.balances ?? {},
    positions: saved?.positions ?? {},
  }
}

export const useMarket = create<MarketState>()((set, get) => ({
  ...init(),

  async connect(kind) {
    let address: string | undefined
    if (kind === 'injected') {
      const eth = (window as unknown as { ethereum?: { request: (a: { method: string }) => Promise<string[]> } }).ethereum
      if (!eth) throw new Error('No browser wallet found')
      const accounts = await eth.request({ method: 'eth_requestAccounts' })
      address = accounts[0]?.toLowerCase()
      if (!address) throw new Error('The wallet returned no account')
    } else {
      address = randomAddress(Math.random)
    }
    const s = get()
    const balances = Object.keys(s.balances).length ? s.balances : { ...DEMO_BALANCES, RCH: Math.round(600 / assetUsd('RCH')) }
    set({ wallet: { address, kind }, balances })
    scheduleSave(get())
  },

  disconnect() {
    set({ wallet: null })
    scheduleSave(get())
  },

  buy(id, asset, amount) {
    const s = get()
    if (!s.wallet) throw new Error('Connect a wallet first')
    if (!(amount > 0)) throw new Error('Enter an amount')
    if ((s.balances[asset] ?? 0) < amount - 1e-12) throw new Error(`Not enough ${asset}`)
    const idx = s.indexes[id]
    const out = applyTrade(idx, { side: 'buy', asset, usd: amount * assetUsd(asset), account: s.wallet.address, t: Date.now(), id: nextId('t') })
    let balances = { ...s.balances, [asset]: (s.balances[asset] ?? 0) - amount }
    let positions = s.positions
    ;({ positions, balances } = settleFees(out, s.wallet, positions, balances))
    const pos = positions[id] ?? emptyPosition()
    positions = { ...positions, [id]: { ...pos, balance: pos.balance + out.trade.tokens, costUsd: pos.costUsd + out.trade.usd } }
    set({ indexes: { ...s.indexes, [id]: out.next }, balances, positions, feed: [out.trade, ...s.feed].slice(0, FEED_CAP), now: Date.now() })
    scheduleSave(get())
    return out.trade
  },

  sell(id, tokens, asset) {
    const s = get()
    if (!s.wallet) throw new Error('Connect a wallet first')
    const pos = s.positions[id] ?? emptyPosition()
    if (!(tokens > 0)) throw new Error('Enter an amount')
    if (tokens > pos.balance * (1 + 1e-9)) throw new Error('Not enough tokens')
    const amount = Math.min(tokens, pos.balance)
    const idx = s.indexes[id]
    const out = applyTrade(idx, { side: 'sell', asset, tokens: amount, account: s.wallet.address, t: Date.now(), id: nextId('t') })
    let balances = { ...s.balances, [asset]: (s.balances[asset] ?? 0) + out.trade.assetAmount }
    let positions = s.positions
    ;({ positions, balances } = settleFees(out, s.wallet, positions, balances))
    const p = positions[id] ?? pos
    const left = Math.max(0, p.balance - amount)
    positions = { ...positions, [id]: { ...p, balance: left, costUsd: p.balance > 0 ? (p.costUsd * left) / p.balance : 0 } }
    set({ indexes: { ...s.indexes, [id]: out.next }, balances, positions, feed: [out.trade, ...s.feed].slice(0, FEED_CAP), now: Date.now() })
    scheduleSave(get())
    return out.trade
  },

  claim(id) {
    const s = get()
    const pos = s.positions[id]
    if (!s.wallet || !pos) return 0
    let usd = 0
    const balances = { ...s.balances }
    for (const [asset, amt] of Object.entries(pos.claimable)) {
      balances[asset] = (balances[asset] ?? 0) + amt
      usd += amt * assetUsd(asset)
    }
    set({ balances, positions: { ...s.positions, [id]: { ...pos, claimable: {}, claimedUsd: pos.claimedUsd + usd } } })
    scheduleSave(get())
    return usd
  },

  launch(draft) {
    const s = get()
    if (!s.wallet) throw new Error('Connect a wallet first')
    const fee = CREATION_FEE
    if ((s.balances[fee.asset] ?? 0) < fee.amount) throw new Error(`The creation fee is ${fee.amount} ${fee.asset}`)
    for (const [asset, amt] of Object.entries(draft.creatorBuy)) {
      const need = amt + (asset === fee.asset ? fee.amount : 0)
      if (amt > 0 && (s.balances[asset] ?? 0) < need) throw new Error(`Not enough ${asset} for the creator buy`)
    }
    const id = nextId('u')
    const now = Date.now()
    let idx = createIndex({
      id,
      address: randomAddress(Math.random),
      name: draft.name.trim(),
      ticker: draft.ticker.trim().toUpperCase(),
      description: draft.description.trim(),
      image: draft.image,
      artSeed: hashString(draft.ticker + now),
      creator: s.wallet.address,
      createdAt: now,
      links: draft.links,
      split: draft.split,
      basket: draft.basket,
    })
    let balances = { ...s.balances, [fee.asset]: (s.balances[fee.asset] ?? 0) - fee.amount }
    let positions = { ...s.positions, [id]: emptyPosition() }
    const feed = [...s.feed]
    let t = now + 1
    for (const { asset } of draft.basket) {
      const amt = draft.creatorBuy[asset] ?? 0
      if (!(amt > 0)) continue
      const out = applyTrade(idx, { side: 'buy', asset, usd: amt * assetUsd(asset), account: s.wallet.address, t: t++, id: nextId('t') })
      idx = out.next
      balances = { ...balances, [asset]: (balances[asset] ?? 0) - amt }
      ;({ positions, balances } = settleFees(out, s.wallet, positions, balances))
      const pos = positions[id]
      positions = { ...positions, [id]: { ...pos, balance: pos.balance + out.trade.tokens, costUsd: pos.costUsd + out.trade.usd } }
      feed.unshift(out.trade)
    }
    set({ indexes: { ...s.indexes, [id]: idx }, ids: [...s.ids, id], balances, positions, feed: feed.slice(0, FEED_CAP), now: Date.now() })
    scheduleSave(get())
    return id
  },

  tick() {
    const s = get()
    const now = Date.now()
    const list = s.ids.map((id) => s.indexes[id])
    // Bigger and newer indexes trade more often; the user's own get extra flow so creators see activity.
    const weights = list.map((i) => {
      let w = Math.sqrt(marketCap(i)) / 40
      if (now - i.createdAt < 3_600_000) w *= 2
      if (s.wallet && i.creator === s.wallet.address) w *= 4
      return w
    })
    const total = weights.reduce((a, b) => a + b, 0)
    let r = Math.random() * total
    let k = 0
    while (k < list.length - 1 && (r -= weights[k]) > 0) k++
    const idx = list[k]
    const pool = idx.pools[Math.floor(Math.random() * idx.pools.length)]
    const usd = Math.exp(normal(Math.random) * 0.9) * 70
    const userHeld = s.positions[idx.id]?.balance ?? 0
    const sellable = Math.max(0, circulating(idx) - userHeld) * 0.4
    let side: 'buy' | 'sell' = Math.random() < 0.53 ? 'buy' : 'sell'
    let tokens = Math.min(usd / idx.price, sellable)
    if (side === 'sell' && tokens * idx.price < 1) side = 'buy'
    if (side === 'buy') tokens = quoteBuy(idx, usd).tokens
    const account = s.traders[Math.floor(Math.random() * s.traders.length)]
    const out = applyTrade(idx, { side, asset: pool.asset, usd, tokens, account, t: now, id: nextId('t') })
    const { positions, balances } = settleFees(out, s.wallet, s.positions, s.balances)
    set({ indexes: { ...s.indexes, [idx.id]: out.next }, positions, balances, feed: [out.trade, ...s.feed].slice(0, FEED_CAP), now })
    if (s.wallet && (positions !== s.positions || balances !== s.balances)) scheduleSave(get())
  },
}))

let timer: ReturnType<typeof setInterval> | undefined
/** Starts the simulated order flow. Pauses while the tab is hidden. */
export function startLiveMarket() {
  if (timer) return
  timer = setInterval(() => {
    if (typeof document !== 'undefined' && document.hidden) return
    useMarket.getState().tick()
  }, 2200)
}
