// Which pairs Ratchet's prop AMM should quote next, found the way the LP agent finds its pools:
// every busy pair on the chain is scanned, and its real swaps are replayed against a paper quote.
// For each swap in any pool of the pair, a router would have sent it to us if our quote (the pair's
// fair price ± our spread) beat what the trader really paid there: that pool's fee, the price move
// the swap caused and how far that pool sat from the fair price. The paper book fills such a swap
// from its own coins, and the result is judged the hard way: against simply holding the starting
// coins at the end price, so a book that only wins the swaps that then move against it shows a loss.
// The spread is chosen on the first half of the window and judged on the second half.
// Three scouts read the same replay with different mandates. Paper only: nothing here signs or sends.
import { CONFIG } from '../agent/config.ts'
import type { PoolMeta, PoolRow } from './directory.ts'
import type { Series } from './strategy.ts'
import { NATIVE, isNativeLike, isStable, token } from './tokens.ts'

// ------------------------------------------------------------------ the replay (pure)

/** One real swap, seen from the pair's base token. */
export interface Trade {
  /** Unix seconds. */
  t: number
  /** The trader bought the base token (paid the quote token). */
  buyBase: boolean
  /** Size in quote units, at the fair price. */
  sizeQ: number
  /** What the trader paid in that pool against the fair price, in basis points (fee, price move, and
   *  the pool's distance from fair; negative when that pool was cheaper than fair). */
  paidBp: number
  /** Fair price (quote per base) just before the swap. */
  fair: number
  /** The fair price our quote on chain would still carry: a few seconds older. */
  quoteFair: number
  /** The trader used about the cheapest pool there was. Flow tied to one pool (an app that always
   *  swaps there, whatever it costs) would not have come to us either, so only this flow counts. */
  routed: boolean
}

export interface BookOpts {
  /** Our half spread around fair, in basis points. */
  spreadBp: number
  /** Coins the book starts with, in quote units, half in each token. */
  capitalQ: number
  /** A router takes us only when we are cheaper by at least this much. */
  edgeBp: number
  /** Smaller fills are not worth a quote. */
  minFillQ: number
}

export interface BookResult {
  trades: number
  volumeQ: number
  /** Volume of the swaps that chose their pool by price. */
  routedQ: number
  fills: number
  wonQ: number
  /** What the fills earned over the fair price of their moment (negative when a stale quote was picked off). */
  spreadQ: number
  /** End value minus the value of simply holding the starting coins, both at the end price. */
  pnlQ: number
  seconds: number
}

/** How far the book leans its prices to win back the side it is short of (at most this share of the spread). */
const SKEW = 0.5

export function replayBook(trades: Trade[], endFair: number, o: BookOpts): BookResult {
  const out: BookResult = { trades: trades.length, volumeQ: 0, routedQ: 0, fills: 0, wonQ: 0, spreadQ: 0, pnlQ: 0, seconds: 0 }
  if (!trades.length || !(endFair > 0)) return out
  out.seconds = Math.max(1, trades[trades.length - 1].t - trades[0].t)
  const f0 = trades[0].fair
  let base = o.capitalQ / 2 / f0
  let quote = o.capitalQ / 2
  const [base0, quote0] = [base, quote]
  for (const x of trades) {
    out.volumeQ += x.sizeQ
    if (!x.routed) continue
    out.routedQ += x.sizeQ
    const inv = base * x.quoteFair
    const tilt = inv + quote > 0 ? (inv - quote) / (inv + quote) : 0
    // long the base token: sell it cheaper and buy it for less, so the flow evens the book out
    const ask = x.quoteFair * (1 + Math.max(0, o.spreadBp * (1 - SKEW * tilt)) / 1e4)
    const bid = x.quoteFair * (1 - Math.max(0, o.spreadBp * (1 + SKEW * tilt)) / 1e4)
    // what the trader would pay us, against the fair price of that moment
    const oursBp = (x.buyBase ? ask / x.fair - 1 : 1 - bid / x.fair) * 1e4
    if (oursBp + o.edgeBp > x.paidBp) continue
    if (x.buyBase) {
      const b = Math.min(x.sizeQ / ask, base)
      if (b * ask < o.minFillQ) continue
      base -= b
      quote += b * ask
      out.wonQ += b * x.fair
      out.spreadQ += b * (ask - x.fair)
    } else {
      const b = Math.min(x.sizeQ / x.fair, quote / bid)
      if (b * bid < o.minFillQ) continue
      base += b
      quote -= b * bid
      out.wonQ += b * x.fair
      out.spreadQ += b * (x.fair - bid)
    }
    out.fills++
  }
  out.pnlQ = base * endFair + quote - (base0 * endFair + quote0)
  return out
}

/** One pool's swaps, to be priced against the pair's fair price. */
export interface PoolTape {
  series: Series
  /** Raw decimals of token0 and token1. */
  d0: number
  d1: number
  /** The pair's base token is this pool's token0. */
  baseIs0: boolean
  /** Weight in the fair price: dollars of liquidity near the price. */
  weight: number
  /** The pool's fee in basis points, until a swap shows the one it charges now. */
  feeBp: number
  /** Liquidity within ±2% of the price, in quote units (a trade this size moves the price about 2%). */
  depthQ: number
}

/** Quote per base from a raw sqrt price (token1 per token0, in raw units). */
const priceOf = (s: number, p: PoolTape) => {
  const raw = s * s * 10 ** (p.d0 - p.d1)
  return p.baseIs0 ? raw : 1 / raw
}

/** A pool's price counts in the fair price only while it is fresh. */
const STALE_SEC = 15 * 60
/** How old the price behind a live quote is when a trader meets it (posting delay). */
export const QUOTE_LAG_SEC = 3
/** The window for the chain's standing basis over the outside price. */
const BASIS_SEC = 10 * 60
/** A trader "chose by price" when their pool cost at most this much more than the cheapest one. */
const ROUTED_SLACK_BP = 2
const ROUTED_SLACK_SHARE = 0.25

/** Merges the pools' swaps in time order and prices each against the fair price of that moment:
 *  the liquidity-weighted (geometric) mean of the pools' latest prices. Swaps before the deepest
 *  pools have traded once are only used to learn the price. */
export function buildTrades(pools: PoolTape[], outside?: (t: number) => number | undefined): { trades: Trade[]; endFair: number } {
  type Ev = { t: number; pool: number; i: number }
  const evs: Ev[] = []
  pools.forEach((p, k) => p.series.t.forEach((t, i) => evs.push({ t, pool: k, i })))
  evs.sort((a, b) => a.t - b.t || a.pool - b.pool || a.i - b.i)
  const total = pools.reduce((s, p) => s + p.weight, 0) || 1
  const last = pools.map((p) => ({ logP: NaN, t: -Infinity, feeBp: p.feeBp }))
  const fairAt = (t: number) => {
    let w = 0
    let sum = 0
    let newest = { logP: NaN, t: -Infinity }
    last.forEach((l, k) => {
      if (!Number.isFinite(l.logP)) return
      if (l.t > newest.t) newest = l
      if (t - l.t > STALE_SEC) return
      w += pools[k].weight
      sum += pools[k].weight * l.logP
    })
    if (w > 0) return Math.exp(sum / w)
    return Number.isFinite(newest.logP) ? Math.exp(newest.logP) : NaN
  }
  /** What a trade of `sizeQ` would have cost in pool k: its fee, its distance from fair, and about half the price move. */
  const costIn = (k: number, buyBase: boolean, sizeQ: number, fair: number) => {
    const l = last[k]
    if (!Number.isFinite(l.logP)) return Infinity
    const px = Math.exp(l.logP)
    const dev = (buyBase ? px / fair - 1 : 1 - px / fair) * 1e4
    const impact = pools[k].depthQ > 0 ? (sizeQ / pools[k].depthQ) * 100 : 1e4
    return l.feeBp + dev + impact
  }
  // with an outside price (Binance), fair is that price times the chain's standing basis, as the
  // live quoter has it: the median of the pools' price over the outside one in the last 10 minutes
  const ratios: { t: number; r: number }[] = []
  let basis = NaN
  let basisAt = -Infinity
  const withBasis = (t: number, chain: number) => {
    const o = outside?.(t)
    if (!(o && o > 0)) return chain
    if (chain > 0 && (!ratios.length || t - ratios[ratios.length - 1].t >= 5)) ratios.push({ t, r: chain / o })
    if (t - basisAt >= 30) {
      while (ratios.length && t - ratios[0].t > BASIS_SEC) ratios.shift()
      if (ratios.length) {
        const v = ratios.map((x) => x.r).sort((a, b) => a - b)
        basis = v[v.length >> 1]
      }
      basisAt = t
    }
    return basis > 0 ? o * basis : chain
  }
  const fairs: { t: number; v: number }[] = []
  let lagged = 0
  let known = 0
  const trades: Trade[] = []
  for (const e of evs) {
    const p = pools[e.pool]
    const s = p.series
    const post = s.s[e.i]
    const pre = e.i > 0 ? s.s[e.i - 1] : NaN
    const fair = withBasis(e.t, fairAt(e.t))
    if (fair > 0) fairs.push({ t: e.t, v: fair })
    while (lagged + 1 < fairs.length && fairs[lagged + 1].t <= e.t - QUOTE_LAG_SEC) lagged++
    const lagO = outside?.(e.t - QUOTE_LAG_SEC)
    const quoteFair = lagO && basis > 0 ? lagO * basis : fairs.length && fairs[lagged].t <= e.t - QUOTE_LAG_SEC ? fairs[lagged].v : fair
    const was = last[e.pool]
    if (!Number.isFinite(was.logP)) known += p.weight
    // the amounts that moved along the curve (raw), plus the fee on the side paid in
    const L = s.L[e.i]
    const ok = pre > 0 && post > 0 && pre !== post
    const a0 = ok ? L * Math.abs(1 / post - 1 / pre) : 0
    const a1 = ok ? L * Math.abs(post - pre) : 0
    const zeroForOne = post < pre
    const in0 = zeroForOne ? a0 + s.f0[e.i] : 0
    const in1 = zeroForOne ? 0 : a1 + s.f1[e.i]
    const out0 = zeroForOne ? 0 : a0
    const out1 = zeroForOne ? a1 : 0
    const [b0, b1] = [10 ** p.d0, 10 ** p.d1]
    // in base and quote units
    const baseIn = p.baseIs0 ? in0 / b0 : in1 / b1
    const baseOut = p.baseIs0 ? out0 / b0 : out1 / b1
    const quoteIn = p.baseIs0 ? in1 / b1 : in0 / b0
    const quoteOut = p.baseIs0 ? out1 / b1 : out0 / b0
    const buyBase = baseOut > 0
    const feeIn = zeroForOne ? s.f0[e.i] : s.f1[e.i]
    const feeBp = (zeroForOne ? in0 : in1) > 0 ? (feeIn / (zeroForOne ? in0 : in1)) * 1e4 : was.feeBp
    const valid = ok && fair > 0 && known >= total * 0.5 && (buyBase ? baseOut > 0 && quoteIn > 0 : baseIn > 0 && quoteOut > 0)
    if (valid) {
      const exec = buyBase ? quoteIn / baseOut : quoteOut / baseIn
      const paidBp = (buyBase ? exec / fair - 1 : 1 - exec / fair) * 1e4
      const sizeQ = buyBase ? quoteIn : baseIn * fair
      if (Number.isFinite(paidBp) && sizeQ > 0) {
        // the same yardstick for every pool, the trader's own included
        const own = costIn(e.pool, buyBase, sizeQ, fair)
        let best = Infinity
        for (let k = 0; k < pools.length; k++) best = Math.min(best, costIn(k, buyBase, sizeQ, fair))
        const routed = own <= best + Math.max(ROUTED_SLACK_BP, Math.abs(best) * ROUTED_SLACK_SHARE)
        trades.push({ t: e.t, buyBase, sizeQ, paidBp, fair, quoteFair, routed })
      }
    }
    if (post > 0) last[e.pool] = { logP: Math.log(priceOf(post, p)), t: e.t, feeBp: Number.isFinite(feeBp) ? feeBp : was.feeBp }
  }
  const tEnd = evs.length ? evs[evs.length - 1].t : 0
  return { trades, endFair: withBasis(tEnd, fairAt(tEnd)) }
}

export const SPREADS_BP = [2, 3, 5, 8, 12, 20, 30, 50]

export interface SpreadResult {
  spreadBp: number
  fillsDay: number
  wonUsdDay: number
  sharePct: number
  spreadUsdDay: number
  /** After the gas for quotes. */
  pnlUsdDay: number
}

export interface PairReplay {
  days: number
  trades: number
  volumeUsdDay: number
  /** What traders paid on average, volume-weighted, in basis points against the fair price. */
  paidBp: number
  /** Share of the volume that chose its pool by price (the rest is tied to one pool and would not come to us). */
  routedPct: number
  /** What the traders who chose by price paid, volume-weighted. */
  routedPaidBp: number
  /** The fair price came from outside (Binance, as a live quote would) or only from the pools themselves. */
  priced: 'outside' | 'chain'
  /** The spread that did best on the first half, and how it then did on the second half. */
  chosen: SpreadResult | null
  later: SpreadResult | null
  /** Every spread over the whole window. */
  whole: SpreadResult[]
}

/** Replays a pair's trades at every spread. `quoteUsd` turns quote units into dollars. */
export function replayPair(trades: Trade[], endFair: number, o: { quoteUsd: number; capitalUsd: number; gasUsdDay: number; edgeBp?: number; priced?: PairReplay['priced'] }): PairReplay {
  const q = o.quoteUsd
  const book = (spreadBp: number): BookOpts => ({ spreadBp, capitalQ: o.capitalUsd / q, edgeBp: o.edgeBp ?? 1, minFillQ: 1 / q })
  const summarize = (r: BookResult, spreadBp: number): SpreadResult => {
    const perDay = 86_400 / r.seconds
    return {
      spreadBp,
      fillsDay: r.fills * perDay,
      wonUsdDay: r.wonQ * q * perDay,
      sharePct: r.volumeQ ? (r.wonQ / r.volumeQ) * 100 : 0,
      spreadUsdDay: r.spreadQ * q * perDay,
      pnlUsdDay: r.pnlQ * q * perDay - o.gasUsdDay,
    }
  }
  const volumeQ = trades.reduce((s, x) => s + x.sizeQ, 0)
  const seconds = trades.length > 1 ? trades[trades.length - 1].t - trades[0].t : 0
  const paidBp = volumeQ ? trades.reduce((s, x) => s + x.paidBp * x.sizeQ, 0) / volumeQ : 0
  const routed = trades.filter((x) => x.routed)
  const routedQ = routed.reduce((s, x) => s + x.sizeQ, 0)
  const routedPct = volumeQ ? (routedQ / volumeQ) * 100 : 0
  const routedPaidBp = routedQ ? routed.reduce((s, x) => s + x.paidBp * x.sizeQ, 0) / routedQ : 0
  const base: PairReplay = { days: seconds / 86_400, trades: trades.length, volumeUsdDay: seconds ? (volumeQ * q * 86_400) / seconds : 0, paidBp, routedPct, routedPaidBp, priced: o.priced ?? 'chain', chosen: null, later: null, whole: [] }
  if (trades.length < 40 || seconds < 3600) return base
  const mid = trades[0].t + seconds / 2
  const k = trades.findIndex((x) => x.t >= mid)
  const first = trades.slice(0, k)
  const second = trades.slice(k)
  const firstEnd = second.length ? second[0].fair : endFair
  base.whole = SPREADS_BP.map((h) => summarize(replayBook(trades, endFair, book(h)), h))
  const early = SPREADS_BP.map((h) => summarize(replayBook(first, firstEnd, book(h)), h))
  const pick = early.reduce((a, b) => (b.pnlUsdDay > a.pnlUsdDay ? b : a))
  base.chosen = pick
  base.later = summarize(replayBook(second, endFair, book(pick.spreadBp)), pick.spreadBp)
  return base
}

// ------------------------------------------------------------------ outside prices

/** Crypto the quoter can price from Binance, by symbol. */
const CRYPTO: Record<string, string> = { ETH: 'ETHUSDT', WETH: 'ETHUSDT', BTC: 'BTCUSDT', WBTC: 'BTCUSDT', cbBTC: 'BTCUSDT', UBTC: 'BTCUSDT', HYPE: 'HYPEUSDT', WHYPE: 'HYPEUSDT', SOL: 'SOLUSDT' }
const STABLES = new Set(['USDG', 'USDC', 'USDT', 'USDT0', 'USDe', 'DAI'])
/** Listed US stocks and ETFs: a price exists while their market is open. Private companies are not
 *  here: their tokens have no outside price to quote around. */
const LISTED = new Set(
  'SPY QQQ IWM DIA GLD SLV TLT NVDA AAPL MSFT GOOGL GOOG AMZN META TSLA AMD AVGO MU INTC ORCL NFLX PLTR COIN HOOD MSTR CRCL GME AMC SMCI ARM TSM BABA UBER SHOP SNOW CRWD PANW JPM BAC GS V MA PYPL SQ XYZ DIS NKE SBUX BA XOM CVX PFE LLY UNH WMT COST KO PEP MCD IBM QCOM TXN ADBE CRM NOW ABNB RIVN LCID SOFI RBLX DKNG MARA RIOT CLSK IBIT ETHA BITO'.split(' '),
)

export type RefKind = 'stable' | 'crypto' | 'stock' | 'none'

export interface Ref {
  kind: RefKind
  /** Binance symbol, stock ticker, or the stablecoin's symbol. */
  source: string
}

/** The outside price a live quote would follow. `real` says the token is the one that carries its
 *  symbol on this chain (Ratchet vouches for it, or it trades nearly all of that symbol's volume). */
export function refOf(addr: string, real: boolean): Ref {
  if (isStable(addr)) return { kind: 'stable', source: token(addr)?.symbol ?? 'USD' }
  const sym = token(addr)?.symbol ?? ''
  if (isNativeLike(addr)) return { kind: 'crypto', source: CRYPTO[sym] ?? CRYPTO[CONFIG.chain === 'elysium' ? 'HYPE' : 'ETH'] }
  if (!real) return { kind: 'none', source: '' }
  if (STABLES.has(sym)) return { kind: 'stable', source: sym }
  if (CRYPTO[sym]) return { kind: 'crypto', source: CRYPTO[sym] }
  if (LISTED.has(sym.toUpperCase())) return { kind: 'stock', source: sym.toUpperCase() }
  return { kind: 'none', source: '' }
}

// ------------------------------------------------------------------ the scouts

export interface Scout {
  id: 'stocks' | 'crypto' | 'hunter'
  name: string
  mandate: string
}

export const SCOUTS: Scout[] = [
  { id: 'stocks', name: 'Stock scout', mandate: 'Tokenized US stocks and ETFs against the dollar, where pools charge traders the most. Quotes would follow the stock price and widen while its market is closed.' },
  { id: 'crypto', name: 'Crypto scout', mandate: 'Crypto pairs it can price from Binance, the way the ETH/USDG book works today.' },
  { id: 'hunter', name: 'Gap hunter', mandate: 'Whatever the other two leave: any pair with an outside price on both sides, crosses included (one stock against another, a stock against ETH).' },
]

export interface PairView {
  pair: string
  base: { address: string; symbol: string }
  quote: { address: string; symbol: string }
  ref: { kind: RefKind; base: Ref; quote: Ref }
  pools: { id: string; kind: string; feeBp: number; dynamic: boolean; volume24hUsd: number; depth2pctUsd: number | null }[]
  volume24hUsd: number
  swaps24h: number
  replay: PairReplay | null
  verdict: 'open' | 'watch' | 'skip'
  reasons: string[]
  scout: Scout['id'] | null
}

export interface ScoutsView {
  chain: string
  status: 'loading' | 'ready' | 'error'
  progress?: { done: number; total: number }
  error?: string
  capitalUsd: number
  gasUsdDay: number
  days: number
  scouts: (Scout & { picks: string[] })[]
  pairs: PairView[]
  updatedAt: number
}

/** Rules for a pair to be opened: profitable on the half it was not tuned on, and on the whole
 *  window, with enough fills to mean something. */
const OPEN_MIN_FILLS_DAY = 20
const OPEN_MIN_PNL_DAY = 0.5

export function verdictOf(p: Pick<PairView, 'ref' | 'replay'>): { verdict: PairView['verdict']; reasons: string[] } {
  const reasons: string[] = []
  if (p.ref.kind === 'none') return { verdict: 'skip', reasons: ['no outside price to quote around (a private company, or a token Ratchet does not know)'] }
  const r = p.replay
  if (!r || !r.chosen || !r.later) return { verdict: 'skip', reasons: ['too few swaps to replay'] }
  const best = r.whole.find((x) => x.spreadBp === r.chosen!.spreadBp)!
  if (r.later.pnlUsdDay <= 0) reasons.push(`lost money on the later half at the spread chosen on the earlier one (${r.chosen.spreadBp} bp)`)
  if (best.pnlUsdDay <= 0) reasons.push('lost money over the whole window')
  if (r.later.fillsDay < OPEN_MIN_FILLS_DAY) reasons.push(`few swaps would have come to us (${Math.round(r.later.fillsDay)} a day)`)
  // context, not a reason to refuse: a few large swaps can pay well where the average one pays little
  const notes: string[] = []
  if (r.routedPct < 50) notes.push(`${Math.round(100 - r.routedPct)}% of the volume is tied to one pool and would not come to us`)
  if (r.priced === 'chain') notes.push('priced from the pools themselves: a live quote following the outside price would see moves sooner, so this is the cautious case')
  if (!reasons.length && r.later.pnlUsdDay >= OPEN_MIN_PNL_DAY) return { verdict: 'open', reasons: [`won ${r.later.sharePct.toFixed(1)}% of the volume at ${r.chosen.spreadBp} bp on the half it was not tuned on`, ...notes] }
  if (best.pnlUsdDay > 0 || r.later.pnlUsdDay > 0) return { verdict: 'watch', reasons: [...(reasons.length ? reasons : ['profitable, but small']), ...notes] }
  return { verdict: 'skip', reasons: [...reasons, ...notes] }
}

/** Gives each scout its best pairs, in order: a pair goes to the first scout whose mandate fits. */
export function assign(pairs: PairView[], perScout = 2): Record<Scout['id'], string[]> {
  const out: Record<Scout['id'], string[]> = { stocks: [], crypto: [], hunter: [] }
  const score = (p: PairView) => (p.verdict === 'open' ? 1e6 : p.verdict === 'watch' ? 1e3 : -1e9) + (p.replay?.later?.pnlUsdDay ?? -1e6)
  const ranked = [...pairs].filter((p) => p.verdict !== 'skip').sort((a, b) => score(b) - score(a))
  const fits = (s: Scout['id'], p: PairView) => {
    const kinds = [p.ref.base.kind, p.ref.quote.kind]
    if (s === 'stocks') return kinds.includes('stock') && kinds.includes('stable')
    if (s === 'crypto') return !kinds.includes('stock')
    return true
  }
  for (const p of ranked) {
    const s = (['stocks', 'crypto', 'hunter'] as const).find((id) => fits(id, p) && out[id].length < perScout)
    if (s) {
      out[s].push(p.pair)
      p.scout = s
    }
  }
  return out
}

// ------------------------------------------------------------------ the scan (reads the chain through the pool finder)

export interface ScanDeps {
  rows: () => PoolRow[]
  meta: (id: string) => PoolMeta | undefined
  usd: (addr: string) => number | null
  history: (meta: PoolMeta, days: number) => Promise<Series>
  /** Ratchet vouches for this token. */
  verified: (addr: string) => boolean
  /** One-second prices of a Binance symbol (unix second → price), for pairs a live quote would price from Binance. */
  outside?: (symbol: string, from: number, to: number) => Promise<Map<number, number>>
}

export const SCOUT_DAYS = 2
const MIN_PAIR_VOLUME_USD = 100_000
const MAX_PAIRS = 14
const MAX_POOLS_PER_PAIR = 6
const MIN_POOL_SHARE = 0.02

const key = (a: string) => (isNativeLike(a) ? NATIVE : a)

/** Groups the chain's pools by pair (the gas coin and its wrapped form count as one), busiest first. */
export function pairsOf(rows: PoolRow[], verified: (a: string) => boolean) {
  // which address carries each symbol: fakes copy symbols, but not the volume
  const bySym = new Map<string, Map<string, number>>()
  for (const r of rows)
    for (const t of [r.token0, r.token1]) {
      const m = bySym.get(t.symbol) ?? new Map<string, number>()
      m.set(key(t.address), (m.get(key(t.address)) ?? 0) + (r.volume24hUsd ?? 0))
      bySym.set(t.symbol, m)
    }
  const real = (a: string, sym: string) => {
    if (verified(a) || isNativeLike(a)) return true
    const m = bySym.get(sym)
    const total = m ? [...m.values()].reduce((s, v) => s + v, 0) : 0
    return total > 0 && (m!.get(key(a)) ?? 0) / total >= 0.9
  }
  const groups = new Map<string, PoolRow[]>()
  for (const r of rows) {
    const [a, b] = [key(r.token0.address), key(r.token1.address)].sort()
    if (a === b) continue
    const g = groups.get(`${a}|${b}`) ?? []
    g.push(r)
    groups.set(`${a}|${b}`, g)
  }
  return [...groups.entries()]
    .map(([k, pools]) => {
      const [a, b] = k.split('|')
      // the dollar side is the quote; else the gas coin; else the pair's second token
      const quoteAddr = isStable(a) ? a : isStable(b) ? b : isNativeLike(a) ? a : isNativeLike(b) ? b : b
      const baseAddr = quoteAddr === a ? b : a
      const sym = (x: string) => token(x)?.symbol ?? x.slice(0, 8)
      const volume = pools.reduce((s, p) => s + (p.volume24hUsd ?? 0), 0)
      const swaps = pools.reduce((s, p) => s + p.swaps24h, 0)
      const baseRef = refOf(baseAddr, real(baseAddr, sym(baseAddr)))
      const quoteRef = refOf(quoteAddr, real(quoteAddr, sym(quoteAddr)))
      const kind: RefKind = baseRef.kind === 'none' || quoteRef.kind === 'none' ? 'none' : [baseRef.kind, quoteRef.kind].includes('stock') ? 'stock' : [baseRef.kind, quoteRef.kind].includes('crypto') ? 'crypto' : 'stable'
      return { baseAddr, quoteAddr, base: sym(baseAddr), quote: sym(quoteAddr), pools: pools.sort((x, y) => (y.volume24hUsd ?? 0) - (x.volume24hUsd ?? 0)), volume, swaps, ref: { kind, base: baseRef, quote: quoteRef } }
    })
    .sort((x, y) => y.volume - x.volume)
}

/** The pair's outside price over the tapes' window (quote per base), when Binance prices both sides. */
async function outsideOf(deps: ScanDeps, ref: PairView['ref'], tapes: PoolTape[]) {
  if (!deps.outside || ref.base.kind === 'stock' || ref.quote.kind === 'stock' || (ref.base.kind !== 'crypto' && ref.quote.kind !== 'crypto')) return undefined
  const ts = tapes.flatMap((x) => [x.series.t[0], x.series.t[x.series.t.length - 1]]).filter((t) => Number.isFinite(t))
  if (!ts.length) return undefined
  const [from, to] = [Math.min(...ts), Math.max(...ts)]
  const load = async (r: Ref) => (r.kind === 'crypto' ? await cachedOutside(deps, r.source, from, to) : null)
  const [b, q] = [await load(ref.base), await load(ref.quote)]
  const at = (m: Map<number, number> | null, t: number) => {
    if (!m) return 1
    for (let k = Math.floor(t), n = 0; n < 6; k--, n++) {
      const v = m.get(k)
      if (v) return v
    }
    return undefined
  }
  return (t: number) => {
    const x = at(b, t)
    const y = at(q, t)
    return x && y ? x / y : undefined
  }
}

const outsideCache = new Map<string, { from: number; to: number; m: Map<number, number> }>()
async function cachedOutside(deps: ScanDeps, symbol: string, from: number, to: number) {
  const c = outsideCache.get(symbol)
  if (c && c.from <= from && c.to >= to) return c.m
  const m = await deps.outside!(symbol, from, to)
  outsideCache.set(symbol, { from, to, m })
  return m
}

/** Scans the chain's busiest pairs and replays each one that has an outside price. */
export async function scan(deps: ScanDeps, o: { capitalUsd: number; gasUsdDay: number; days?: number; onProgress?: (done: number, total: number, partial: PairView[]) => void }): Promise<PairView[]> {
  const days = o.days ?? SCOUT_DAYS
  const groups = pairsOf(deps.rows(), deps.verified).filter((g) => g.volume >= MIN_PAIR_VOLUME_USD)
  const priced = groups.filter((g) => g.ref.kind !== 'none').slice(0, MAX_PAIRS)
  // the busiest pairs with no outside price are listed too, with the reason they are left out
  const unpriced = groups.filter((g) => g.ref.kind === 'none').slice(0, 6)
  const out: PairView[] = []
  const view = (g: (typeof groups)[number], replay: PairReplay | null): PairView => {
    const base = {
      pair: `${g.base}/${g.quote}`,
      base: { address: g.baseAddr, symbol: g.base },
      quote: { address: g.quoteAddr, symbol: g.quote },
      ref: g.ref,
      pools: g.pools.slice(0, MAX_POOLS_PER_PAIR).map((p) => ({ id: p.id, kind: p.kind, feeBp: p.fee / 100, dynamic: p.dynamic, volume24hUsd: p.volume24hUsd ?? 0, depth2pctUsd: p.depth2pctUsd })),
      volume24hUsd: g.volume,
      swaps24h: g.swaps,
      replay,
      scout: null,
    }
    return { ...base, ...verdictOf(base) }
  }
  let done = 0
  for (const g of priced) {
    try {
      const pools = g.pools.filter((p) => (p.volume24hUsd ?? 0) >= g.volume * MIN_POOL_SHARE).slice(0, MAX_POOLS_PER_PAIR)
      const quoteUsd = isStable(g.quoteAddr) ? 1 : deps.usd(g.quoteAddr) ?? 0
      const tapes: PoolTape[] = []
      for (const p of pools) {
        const meta = deps.meta(p.id)
        if (!meta || !(quoteUsd > 0)) continue
        const series = await deps.history(meta, days)
        const depth = p.depth2pctUsd ?? 0
        tapes.push({ series, d0: token(meta.t0)?.decimals ?? p.token0.decimals, d1: token(meta.t1)?.decimals ?? p.token1.decimals, baseIs0: key(meta.t0) === g.baseAddr, weight: Math.max(1, depth), feeBp: meta.fee / 100, depthQ: depth / quoteUsd })
      }
      const outside = await outsideOf(deps, g.ref, tapes)
      const { trades, endFair } = buildTrades(tapes, outside)
      out.push(view(g, quoteUsd > 0 ? replayPair(trades, endFair, { quoteUsd, capitalUsd: o.capitalUsd, gasUsdDay: o.gasUsdDay, priced: outside ? 'outside' : 'chain' }) : null))
    } catch (e) {
      out.push({ ...view(g, null), verdict: 'skip', reasons: [`could not read its swaps: ${(e as Error).message.split('\n')[0].slice(0, 120)}`] })
    }
    done++
    o.onProgress?.(done, priced.length, [...out])
  }
  for (const g of unpriced) out.push(view(g, null))
  return out
}

// ------------------------------------------------------------------ the service

/** What one more book's quotes cost a day in gas (about what the ETH/USDG book spends). */
const GAS_USD_DAY = Number(process.env.PROPSCOUT_GAS_USD_DAY ?? 1)
/** Coins each new book would start with. */
const CAPITAL_USD = Number(process.env.PROPSCOUT_CAPITAL_USD ?? 250)
const EVERY_MS = 6 * 3600_000

export class PropScouts {
  private state: ScoutsView = { chain: CONFIG.chain, status: 'loading', capitalUsd: CAPITAL_USD, gasUsdDay: GAS_USD_DAY, days: SCOUT_DAYS, scouts: SCOUTS.map((s) => ({ ...s, picks: [] })), pairs: [], updatedAt: 0 }
  private timers: NodeJS.Timeout[] = []
  private running = false

  private deps: ScanDeps
  constructor(deps: ScanDeps) {
    this.deps = deps
  }

  start() {
    // after the picks and the fleet have had their first read of the pools they need
    this.timers.push(setTimeout(() => void this.refresh(), 6 * 60_000))
    this.timers.push(setInterval(() => void this.refresh(), EVERY_MS))
  }

  stop() {
    for (const t of this.timers) clearTimeout(t)
  }

  view(): ScoutsView {
    return this.state
  }

  async refresh() {
    if (this.running) return
    this.running = true
    try {
      const pairs = await scan(this.deps, {
        capitalUsd: CAPITAL_USD,
        gasUsdDay: GAS_USD_DAY,
        onProgress: (done, total, partial) => {
          if (this.state.status !== 'ready') this.state = { ...this.state, progress: { done, total }, pairs: partial }
        },
      })
      const picks = assign(pairs)
      this.state = { ...this.state, status: 'ready', progress: undefined, error: undefined, scouts: SCOUTS.map((s) => ({ ...s, picks: picks[s.id] })), pairs, updatedAt: Date.now() }
      const open = pairs.filter((p) => p.verdict === 'open').map((p) => p.pair)
      console.log(`[scouts] ${CONFIG.chain}: ${pairs.length} pairs read; open ${open.join(', ') || 'none'}`)
    } catch (e) {
      console.error('[scouts]', (e as Error).message)
      if (this.state.status !== 'ready') this.state = { ...this.state, status: 'error', error: (e as Error).message.split('\n')[0].slice(0, 200) }
    } finally {
      this.running = false
    }
  }
}
