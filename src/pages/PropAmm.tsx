import { Check, Minus, X } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { Link, useLocation } from 'react-router-dom'
import { Card, ChainBadge, PageHead, Signed, Tag, useSize } from '../components/kit'
import { RatchetLpPanel } from '../components/RatchetLpPanel'
import { Empty } from '../components/ui'
import { getChain, type ChainId } from '../lib/chains'
import { fmtAmount, fmtPrice, fmtUsd, shortAddr, timeAgo } from '../lib/format'
import { API } from '../lib/api'
import type { OwnLpRow, OwnLpView, RatchetLpView } from '../lib/world'
import { Scouts } from './PropAmmScouts'

interface Fill {
  t: number
  side: 'buy' | 'sell'
  native: number
  usd: number
  price: number
  fair: number
  m5?: number
  m30?: number
  m120?: number
  ref: string
  test?: boolean
}
interface Markout {
  usd: number
  n: number
  bps: number
}
interface View {
  chain: ChainId
  chainName: string
  native: string
  mode: 'off' | 'shadow' | 'live'
  status: 'off' | 'starting' | 'quoting' | 'halted'
  reason: string
  pacing?: string
  /** When gas pacing holds the next quote back: when it goes out (ms). */
  nextQuoteAt?: number | null
  error: string | null
  symbol: string
  feed: { mid: number; source: string; ageSec: number | null; binanceSpreadBps: number }
  basis: number
  fair: number
  poolMid: number
  quote: { mid: number; bid: number; ask: number; bidUsd: number; askUsd: number; ageSec: number } | null
  config: { halfSpreadBps: number; pushBps: number; sizeUsd: number; maxAgeSec: number; heartbeatSec: number; skewBps: number; maxLossUsd: number; latencyMs: number | null; capitalUsd: number | null }
  hook: string | null
  operator: string | null
  readiness?: { label: string; ok: boolean; detail: string; optional?: boolean }[]
  inventory: { native: number; stable: number; nativeUsd: number; totalUsd: number }
  start: { native: number; stable: number; totalUsd: number }
  pnlUsd: number
  edgeUsd: number
  gasUsd: number
  gasPerPushUsd: number
  volumeUsd: number
  fills: number
  pushes: number
  markouts: { m5: Markout; m30: Markout; m120: Markout }
  flow: { trades: number; usd: number }
  startedAt: number
  perDay: { volumeUsd: number; pnlUsd: number }
  /** Profit this book has given the $RATCHET burn so far. */
  toBurnUsd?: number
  recent: Fill[]
  series: { t: number; fair: number; bid: number; ask: number }[]
  taker?: TakerView | null
  /** Hyperliquid as a shadow price source beside Binance (Elysium): recorded only, never traded on. */
  shadow?: ShadowView | null
  /** Quoting off (Phase 1): the coins kept in the hook for Phase 2, still counted in the treasury. */
  parked?: { hook: string; native: number; stable: number; totalUsd: number; paused: boolean; at: number } | null
  /** Phase 1, agent-managed own liquidity on this chain. */
  ownLp?: OwnLpView | null
  /** The treasury's market making in $RATCHET's own pool, on $RATCHET's chain. */
  ratchetLp?: RatchetLpView | null
}
interface ShadowView {
  source: string
  live: string
  startedAt: number
  days: number
  decisions: number
  diffUsd: number
  perDayUsd: number
  sdDayUsd: number | null
  seUsd: number | null
  significant: boolean
  verdict: string
}
interface TakerTrade {
  t: number
  side: 'buy' | 'sell'
  native: number
  usd: number
  price: number
  fair: number
  profitUsd: number
  gasUsd: number
  tx: string
}
interface WatchTradeView {
  t: number
  side: 'buy' | 'sell'
  usd: number
  devBps: number
  landedDevBps: number
  filled: boolean
  netUsd: number
}
interface TakerView {
  status: 'off' | 'starting' | 'setting up' | 'watching' | 'halted'
  reason: string
  error: string | null
  /** watch: it records what it would trade and sends nothing; it goes live once that record passes. */
  mode?: 'off' | 'watch' | 'live'
  auto?: boolean
  /** A book of its own made from the native coin; 0 = the wallet's wrapped coin and stablecoin. */
  capitalUsd?: number
  watch?: {
    startedAt: number
    seen: number
    fills: number
    reverts: number
    netUsd: number
    volumeUsd: number
    latencyMs: number
    minMinutes: number
    minFills: number
    verdict: { live: boolean; why: string }
    recent: WatchTradeView[]
  } | null
  pool: { address: string; feeBps: number } | null
  edgeBps: number
  maxTradeUsd: number
  maxLossUsd: number
  fair: number
  poolMid: number
  devBps: number
  inventory: { native: number; stable: number; totalUsd: number }
  start: { native: number; stable: number } | null
  pnlUsd: number
  profitUsd: number
  gasUsd: number
  trades: number
  reverts: number
  volumeUsd: number
  /** Profit this book has given the $RATCHET burn so far. */
  toBurnUsd?: number
  startedAt: number
  perDay: { pnlUsd: number }
  /** Its trades valued where the pool settled, 11 minutes after each; yardstickUsd is the smaller of that
   *  and the profit vs holding, the figure its loss limit and the burn go by. */
  settled?: { realizedUsd: number; yardstickUsd: number; settled: number; open: number; unsettled: number; legacyUsd: number } | null
  recent: TakerTrade[]
}

const PROPAMM_CACHE = 'ratchet:propamm:v1'
type PropAmmData = { now: number; chains: View[] }

/** Polls the prop AMM view every 2 s. The last good answer is kept in the browser, so a server
 *  restart shows the latest figures (marked with their time) rather than an empty page. */
function usePropAmm() {
  const [data, setData] = useState<PropAmmData | null>(() => {
    try {
      const c = JSON.parse(localStorage.getItem(PROPAMM_CACHE) ?? 'null') as PropAmmData | null
      return c?.chains?.length ? c : null
    } catch {
      return null
    }
  })
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    let alive = true
    let savedAt = 0
    const load = async () => {
      try {
        const res = await fetch(`${API}/api/propamm`, { cache: 'no-store' })
        if (!res.ok) throw new Error(String(res.status))
        const j = (await res.json()) as PropAmmData
        if (!j.chains?.length) throw new Error('starting')
        if (alive) {
          setData(j)
          setFailed(false)
        }
        if (Date.now() - savedAt > 30_000) {
          savedAt = Date.now()
          try {
            localStorage.setItem(PROPAMM_CACHE, JSON.stringify(j))
          } catch {
            // storage full or blocked
          }
        }
      } catch {
        if (alive) setFailed(true)
      }
    }
    void load()
    const t = setInterval(load, 2_000)
    return () => {
      alive = false
      clearInterval(t)
    }
  }, [])
  return { data, failed }
}

/** Cents matter here: a markout of $0.004 should not read as <$0.01. */
const fine = (x: number) => (Math.abs(x) < 1 ? `$${Math.abs(x).toFixed(3)}` : fmtUsd(x))
const bps = (x: number) => `${x >= 0 ? '' : '−'}${Math.abs(x).toFixed(1)} bp`
const price = (p: number) => (p >= 100 || p < 0.01 ? fmtPrice(p) : `$${p.toFixed(3)}`)
const signedFine = (x: number) => `${x >= 0 ? '+' : '−'}${fine(Math.abs(x))}`

export function PropAmm() {
  const { data, failed } = usePropAmm()
  const chains = data?.chains ?? []
  const rlp = chains.find((v) => v.ratchetLp?.position)
  // The operator's view (live checks, loss limits, errors) opens with ?ops: #/propamm?ops
  const ops = new URLSearchParams(useLocation().search).has('ops')
  return (
    <div>
      <PageHead eyebrow="Prop AMM" title={<>Agent-managed own liquidity now. The prop AMM hook next.</>}>
        <p>
          <span className="text-ink">Phase 1, now: Agent-managed own liquidity.</span> The agent runs its own ranges in plain Uniswap v4 pools. Every position is marked to the pool's real price each minute, its fees go to the $RATCHET burn, and strict entry and stop rules apply: an owner approves each exact position before it goes live, and every position stops at a set loss.
        </p>
        <p className="mt-3">
          <span className="text-ink">Phase 2, next: the prop AMM hook.</span> A Uniswap v4 hook that fills swaps at a bid and ask the agent posts from Binance's live price. It is deployed and owned by a 2-of-3 multisig, ready to quote again when routers can send it flow.
        </p>
      </PageHead>
      {!data && failed && <Empty title="The prop AMM reports from the agent server">It is not reachable right now.</Empty>}
      {data && failed && (
        <p className="mb-4 text-[13px] text-accent">
          Reconnecting to the agent server (it restarts on each update). Figures are from {new Date(data.now).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}.
        </p>
      )}
      {!data && !failed && <Empty title="Loading…" />}
      {data && !chains.length && <Empty title="Starting">The agent server is starting the market maker.</Empty>}
      <OwnLpPanel views={chains.map((v) => v.ownLp).filter((x): x is OwnLpView => !!x)} now={data?.now ?? Date.now()} ops={ops} />
      {rlp?.ratchetLp && (
        <>
          <p className="label mb-3 mt-6">The treasury's market making in $RATCHET's own pool</p>
          <RatchetLpPanel view={{ ...rlp.ratchetLp, chain: rlp.chain }} now={data?.now ?? Date.now()} />
        </>
      )}
      <p className="label mb-3 mt-6">Phase 2, next: the prop AMM hook</p>
      <div className="grid gap-4">
        {chains.map((v) => (
          <ChainPanel key={v.chain} v={v} now={data!.now} ops={ops} />
        ))}
      </div>
      <Scouts />
      <Card title="How the hook works" className="mt-4">
        <div className="grid gap-5 text-[14px] leading-relaxed text-muted md:grid-cols-3">
          <p>
            <span className="text-ink">Shadow.</span> Nothing is posted. Every real swap in the chain's ETH or HYPE pools against its dollar stablecoin is checked against the quote we would have had on chain at that moment, one posting delay late. When our price beats what the trader got, the fill is booked against a simulated book.
          </p>
          <p>
            <span className="text-ink">Live.</span> The hook holds the inventory; only its owner, a multisig where two of three people must approve, can withdraw it. A separate operator key posts quotes and holds nothing but gas. Each quote has a size per side and expires on its own after a few seconds, so a stalled server leaves nothing stale to pick off.
          </p>
          <p>
            <span className="text-ink">Measured against fair.</span> Every fill is marked against the fair price 5 seconds, 30 seconds and 2 minutes later. Profit is measured against simply holding the starting inventory, after gas. Only profit that holds up both ways (over fair at each trade and against holding) goes to the burn, and a loss is never paid out. Quoting stops on a 24-hour loss limit or when Binance and the chain disagree.
          </p>
        </div>
      </Card>
    </div>
  )
}

/** Time to the next quote, ticking each second between the page's 2 s refreshes. Times are the server's. */
function NextQuote({ at, now }: { at: number; now: number }) {
  const [, tick] = useState(0)
  const offset = useMemo(() => now - Date.now(), [now])
  useEffect(() => {
    const t = setInterval(() => tick((n) => n + 1), 1000)
    return () => clearInterval(t)
  }, [])
  const s = Math.max(0, Math.ceil((at - (Date.now() + offset)) / 1000))
  return (
    <span className="font-mono text-[12px] tabular-nums text-muted" title="Quotes are spaced out to keep the gas cost low.">
      {s > 0 ? `Next quote in ${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}` : 'Posting a quote'}
    </span>
  )
}

function ChainPanel({ v, now, ops }: { v: View; now: number; ops: boolean }) {
  const statusTone = v.status === 'quoting' ? 'up' : v.status === 'halted' ? 'down' : 'plain'
  const q = v.quote
  const hours = Math.max(1 / 60, (now - v.startedAt) / 3_600_000)
  // the treasury's own test trades are real but are not customers: keep them out of the fill count
  const tests = v.recent.filter((f) => f.test).length
  const testUsd = v.recent.filter((f) => f.test).reduce((s, f) => s + f.usd, 0)
  const outside = Math.max(0, v.fills - tests)
  // Between quotes (gas pacing spaces them out), say when the next one goes up.
  const wait = v.nextQuoteAt ? Math.max(1, Math.ceil((v.nextQuoteAt - now) / 1000)) : null
  const noQuote = v.status === 'quoting' ? (wait ? `Next quote in ${wait} s` : 'Next quote shortly') : 'No quote'
  // Phase 2 is next: the hook stands by (no quote board), with what it holds and who owns it.
  if (v.mode === 'off') {
    const hook = v.parked?.hook ?? v.hook
    const note = hook ? hookNote(v.chain, hook) : null
    const holds = v.parked?.totalUsd ?? 0
    return (
      <section className="panel">
        <header className="flex flex-wrap items-center gap-3 px-5 pb-3 pt-5">
          <ChainBadge chain={v.chain} />
          <Tag tone="accent">Phase 2</Tag>
          {hook && <Tag title="Deployed, posting no bid or ask until routers can send it flow.">Standing by</Tag>}
        </header>
        {hook ? (
          <div className="px-5 pb-4 text-[13px] leading-relaxed text-muted">
            <p className="text-[14px] text-ink">Hook: standing by{note ? ', owned by the multisig' : ''}.</p>
            <p className="mt-1">
              The prop AMM hook is deployed on {v.chainName}
              {note ? `, owned by a ${note.owner} with its code unchanged` : ''}. It is ready to quote again when routers can send it flow.{' '}
              {holds >= 0.01
                ? `It holds ${fmtAmount(v.parked!.native, v.native)} and ${fmtUsd(v.parked!.stable, { compact: false })}, worth ${fmtUsd(holds, { compact: false })}${v.parked!.paused ? ', with the hook paused' : ''}; only its owner can withdraw it.`
                : note
                  ? `On ${note.date} the multisig switched its operator off and moved its coins back to the treasury, so it holds $0 today.`
                  : 'It holds $0 today.'}
            </p>
          </div>
        ) : (
          <p className="px-5 pb-4 text-[13px] leading-relaxed text-muted">No hook is deployed on this chain yet.</p>
        )}
        {hook && (
          <div className="grid gap-3 border-t border-line px-5 py-4 text-[13px] sm:grid-cols-2 sm:gap-x-6">
            <Row k="Hook" v={<a className="underline underline-offset-2" href={`${explorer(v.chain)}/address/${hook}`} target="_blank" rel="noreferrer">{shortAddr(hook)}</a>} />
            {note && <Row k="Owner" v={note.owner} />}
            <Row k="Holds" v={v.parked ? `${fmtUsd(holds, { compact: false })} · read ${timeAgo(v.parked.at, now)} ago` : '—'} />
            {note && holds < 0.01 && <Row k="Operator" v={`Switched off by the multisig, ${note.date}`} />}
            {note && holds < 0.01 && (
              <Row
                k="Multisig transactions"
                v={
                  <span className="flex flex-wrap justify-end gap-x-3">
                    {note.txs.map((tx) => (
                      <a key={tx} className="underline underline-offset-2" href={`${explorer(v.chain)}/tx/${tx}`} target="_blank" rel="noreferrer">
                        {shortAddr(tx)}
                      </a>
                    ))}
                  </span>
                }
              />
            )}
          </div>
        )}
        {ops && v.error && <p className="px-5 pb-4 text-[12px] text-dim">Last error: {v.error}</p>}
        {v.taker && <TakerPanel t={v.taker} shadow={v.shadow} chain={v.chain} native={v.native} now={now} ops={ops} />}
      </section>
    )
  }
  // Its coins went to the pool arbitrage: visitors see what runs, not an empty quote board.
  if (!ops && v.taker && v.status === 'halted' && v.inventory.totalUsd < 1) {
    return (
      <section className="panel">
        <header className="flex flex-wrap items-center gap-3 px-5 pb-3 pt-5">
          <ChainBadge chain={v.chain} />
          <Tag tone="accent">Phase 2</Tag>
          <Tag title="Deployed, posting no bid or ask while its coins run the pool arbitrage.">Standing by</Tag>
        </header>
        <p className="px-5 pb-4 text-[13px] leading-relaxed text-muted">
          <span className="text-ink">Hook: standing by.</span> Its coins now run the pool arbitrage below on {v.chainName}; the hook is ready to quote again when routers can send it flow.
          {v.hook && (
            <>
              {' '}
              Address:{' '}
              <a className="underline underline-offset-2" href={`${explorer(v.chain)}/address/${v.hook}`} target="_blank" rel="noreferrer">
                {shortAddr(v.hook)}
              </a>
              .
            </>
          )}
        </p>
        <TakerPanel t={v.taker} shadow={v.shadow} chain={v.chain} native={v.native} now={now} ops={ops} />
      </section>
    )
  }
  return (
    <section className="panel">
      <header className="flex flex-wrap items-center justify-between gap-3 px-5 pb-2 pt-5">
        <div className="flex flex-wrap items-center gap-3">
          <ChainBadge chain={v.chain} />
          <Tag tone={v.mode === 'live' ? 'accent' : 'plain'} title={v.mode === 'shadow' ? 'Nothing is posted; fills are simulated against real swaps.' : undefined}>
            {v.mode}
          </Tag>
          <Tag tone={statusTone}>{v.status === 'halted' ? 'Stopped' : v.status}</Tag>
          {ops && v.reason && <span className="text-[13px] text-down">{v.reason}</span>}
          {/* visitors see a countdown; the operator's view keeps the full pacing sentence */}
          {ops ? !v.reason && v.pacing && <span className="text-[13px] text-muted">{v.pacing}</span> : v.status === 'quoting' && v.nextQuoteAt && <NextQuote at={v.nextQuoteAt} now={now} />}
        </div>
        <span className="font-mono text-[11px] uppercase tracking-[0.08em] text-dim">
          {v.native}/USD · running {hours < 1 ? `${Math.round(hours * 60)} min` : `${hours.toFixed(1)} h`}
        </span>
      </header>

      <div className="grid gap-px border-y border-line bg-line sm:grid-cols-3">
        <QuoteCell label="Our bid" value={q ? price(q.bid) : '—'} sub={q ? `${fmtUsd(q.bidUsd)} to buy` : noQuote} />
        <QuoteCell
          label="Fair"
          value={v.fair ? price(v.fair) : '—'}
          sub={
            <>
              Binance {v.symbol} {v.feed.source === 'stream' ? 'stream' : v.feed.source}
              {v.basis !== 1 ? ` × ${v.basis.toFixed(4)}` : ''}
            </>
          }
          accent
        />
        <QuoteCell label="Our ask" value={q ? price(q.ask) : '—'} sub={q ? `${fmtUsd(q.askUsd)} to sell · ${q.ageSec.toFixed(1)}s old` : noQuote} />
      </div>

      <div className="grid grid-cols-2 gap-px bg-line md:grid-cols-4">
        <Metric label="Profit vs holding" value={<Signed value={v.pnlUsd} f={fine} />} sub={`${v.perDay.pnlUsd >= 0 ? '+' : '−'}${fmtUsd(Math.abs(v.perDay.pnlUsd))} a day at this pace`} hint="Inventory now minus the starting inventory, both at today's price, minus gas." />
        <Metric
          label="Fills from traders"
          value={<span className="num">{outside.toLocaleString('en-US')}</span>}
          sub={`${outside ? `${fmtUsd(v.volumeUsd - testUsd)} traded` : 'None yet'}${tests ? ` · ${tests} test trade${tests > 1 ? 's' : ''} not counted` : ''}`}
          hint={tests ? `Not counted: ${tests} test trade${tests > 1 ? 's' : ''} of about $1 the treasury made itself to check the hook works (${fmtUsd(testUsd)}).` : undefined}
        />
        <Metric
          label="Markout, 30 s"
          value={outside ? <Signed value={v.markouts.m30.usd} f={fine} /> : '—'}
          sub={outside && v.markouts.m30.n ? `${bps(v.markouts.m30.bps)} on ${v.markouts.m30.n} fills` : 'No fills from traders yet'}
          hint="What fills were worth 30 seconds later, at the fair price then. Negative means faster traders picked off a stale quote."
        />
        <Metric label="Gas" value={<span className="num">{fmtUsd(v.gasUsd)}</span>} sub={`${v.pushes.toLocaleString('en-US')} quotes · ${v.gasPerPushUsd ? `$${v.gasPerPushUsd.toFixed(4)}` : '—'} each`} />
      </div>

      <div className="grid gap-4 p-5 lg:grid-cols-[1.4fr_1fr]">
        <div>
          <p className="label mb-3">Fair price and our quote, last 15 minutes</p>
          <QuoteChart series={v.series} />
        </div>
        <div className="grid content-start gap-3 text-[13px]">
          <Row k="Inventory" v={`${fmtAmount(v.inventory.native, v.native)} + ${fmtUsd(v.inventory.stable, { compact: false })}`} />
          <Row k="Worth now" v={fmtUsd(v.inventory.totalUsd, { compact: false })} />
          <Row k={v.mode === 'shadow' ? 'Simulated capital' : 'Deposited'} v={`${fmtAmount(v.start.native, v.native)} + ${fmtUsd(v.start.stable, { compact: false })}`} />
          <Row k="Edge at fill" v={<Signed value={v.edgeUsd} f={fine} />} />
          {v.mode === 'live' && <Row k="Profit given to the burn" v={fine(v.toBurnUsd ?? 0)} />}
          <Row k="Markout 5 s · 2 min" v={<><Signed value={v.markouts.m5.usd} f={fine} /> · <Signed value={v.markouts.m120.usd} f={fine} /></>} />
          <Row k="Swaps seen on chain" v={`${v.flow.trades.toLocaleString('en-US')} · ${fmtUsd(v.flow.usd)}`} />
          <Row k="Spread" v={`±${v.config.halfSpreadBps} bp, re-quoted at ${v.config.pushBps} bp or every ${v.config.heartbeatSec}s`} />
          <Row k="Quote size" v={`${fmtUsd(v.config.sizeUsd)} a side, live ${v.config.maxAgeSec}s`} />
          {v.config.latencyMs != null && <Row k="Posting delay assumed" v={`${(v.config.latencyMs / 1000).toFixed(1)} s`} />}
          {ops && <Row k="Loss limit" v={`${fmtUsd(v.config.maxLossUsd)} in 24 h`} />}
          {v.hook && <Row k="Hook" v={<a className="underline underline-offset-2" href={`${explorer(v.chain)}/address/${v.hook}`} target="_blank" rel="noreferrer">{shortAddr(v.hook)}</a>} />}
          {ops && v.error && <p className="text-[12px] text-dim">Last error: {v.error}</p>}
        </div>
      </div>

      {ops && <Readiness items={v.readiness} live={v.mode === 'live'} />}
      <FillsTable v={v} now={now} />
      {v.taker && <TakerPanel t={v.taker} shadow={v.shadow} chain={v.chain} native={v.native} now={now} ops={ops} />}
    </section>
  )
}

/** Phase 1, agent-managed own liquidity: each position the agent holds, with what it earns and costs per
 *  day, and the entries waiting for an owner's approval. Live positions hold real funds; paper ones are
 *  simulated on the pool's real prices with no funds, and are shown apart so they never read as money. */
function OwnLpPanel({ views, now, ops }: { views: OwnLpView[]; now: number; ops: boolean }) {
  if (!views.length) return null
  const rows = views.flatMap((v) => v.positions.map((p) => ({ ...p, chain: v.chain as ChainId })))
  const open = rows.filter((p) => p.status !== 'closed')
  const live = open.filter((p) => !p.paper)
  const paper = open.filter((p) => p.paper)
  const closed = rows.filter((p) => p.status === 'closed')
  const waiting = views.flatMap((v) => v.entries.filter((e) => !v.positions.some((p) => p.entryId === e.id && p.status !== 'closed' && !p.paper)).map((e) => ({ ...e, chain: v.chain as ChainId, mode: v.mode })))
  return (
    <Card title="Phase 1, now: Agent-managed own liquidity" pad={false}>
      <div className="flex flex-wrap gap-2 px-5 pb-3">
        {views.map((v) => (
          <Tag key={v.chain} tone={v.live ? 'accent' : 'plain'} title={v.reason}>
            {getChain(v.chain as ChainId).name} · {v.mode === 'paper' ? 'simulated' : v.mode}
          </Tag>
        ))}
      </div>
      <p className="px-5 pb-4 text-[13px] leading-relaxed text-muted">
        The agent's own ranges in plain Uniswap pools, with no hook in between. Each one is marked every minute on the pool's real price and fees, net of the protocol's cut. Fees are collected at $2 (or weekly) and changed into ETH for the $RATCHET burn. Entry and stop rules: a live position opens only once an owner approves that exact position; it pauses after 24 hours out of range and goes back in after 24 hours only if the pool's real volume and the cost check pass; it stops at −15% of the dollars put in or −5% against holding.
      </p>
      {live.length > 0 && <OwnLpTable rows={live} now={now} />}
      {paper.length > 0 && (
        <div className="border-t border-line">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-2 px-5 pb-3 pt-4">
            <span className="inline-flex h-7 items-center rounded-full border border-dashed border-accent/60 px-3 font-mono text-[11px] uppercase tracking-[0.08em] text-accent">Simulated — no funds</span>
            <span className="text-[13px] text-muted">
              {live.length ? '' : 'No live position yet; each one opens only with an owner’s approval. '}
              These follow the same rules on the pool's real prices and fees, with nothing deposited. Daily net and yearly rate show after 24 hours of data.
            </span>
          </div>
          <OwnLpTable rows={paper} now={now} />
        </div>
      )}
      {!open.length && <p className="border-t border-line px-5 py-4 text-[13px] text-muted">No position yet: simulated positions open within a few minutes of a start; live ones only by an owner's action.</p>}
      {waiting.length > 0 && (
        <div className="border-t border-line px-5 py-4">
          <p className="label mb-2">Entries</p>
          <ul className="space-y-1.5 text-[13px]">
            {waiting.map((e) => (
              <li key={`${e.chain}-${e.id}`} className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
                <span className="font-medium">{e.pair}</span>
                <span className="text-muted">
                  {e.create ? 'new hookless pool' : `${e.venue} ${e.feePct}%`} · {fmtUsd(e.capUsd)} · ±{e.halfWidthPct.toFixed(1)}%
                </span>
                <Tag tone={e.approved ? 'up' : 'plain'}>{e.approved ? (e.approvedLive ? 'approved' : 'approved, simulated only') : e.paperOnly ? 'simulated only' : 'awaiting approval'}</Tag>
                {e.waiting && <span className="basis-full text-muted">Waiting: {e.waiting}</span>}
                {e.note && <span className="basis-full text-muted">{e.note}</span>}
              </li>
            ))}
          </ul>
        </div>
      )}
      {closed.length > 0 && (
        <div className="border-t border-line px-5 py-4">
          <p className="label mb-2">Closed in the last 7 days</p>
          <ul className="space-y-1.5 text-[13px]">
            {closed.map((p) => (
              <li key={`${p.chain}-${p.id}`} className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
                <span className="font-medium">{p.pair}</span>
                {p.paper && <Tag>Simulated — no funds</Tag>}
                <span className="text-muted">
                  {fmtUsd(p.depositUsd, { compact: false })} in · fees {fmtUsd(p.feesUsd, { compact: false })} · net <Signed value={p.netVsHoldUsd} f={fine} /> vs holding
                </span>
                {p.why && <span className="basis-full text-muted">{p.why}</span>}
              </li>
            ))}
          </ul>
        </div>
      )}
      {ops &&
        views.map((v) =>
          v.error || v.alerts.length ? (
            <div key={v.chain} className="border-t border-line px-5 py-3 text-[12px] text-dim">
              {v.error && <p>Last error ({v.chain}): {v.error}</p>}
              {v.alerts.map((a) => (
                <p key={a.t} className="text-down">
                  {timeAgo(a.t, now)} ago: {a.text}
                </p>
              ))}
            </div>
          ) : null,
        )}
    </Card>
  )
}

/** Hours of data a simulated position needs before its daily net and yearly rate mean anything. */
const PAPER_MIN_HOURS = 24

function OwnLpTable({ rows, now }: { rows: (OwnLpRow & { chain: ChainId })[]; now: number }) {
  const paper = rows.some((p) => p.paper)
  return (
    <div className="overflow-x-auto border-t border-line">
      <table className="w-full min-w-[980px] text-[13px]">
        <thead className="text-left text-dim">
          <tr className="border-b border-line">
            <th className="px-5 py-2 font-normal">Pair · pool</th>
            <th className="px-3 py-2 font-normal">{paper ? 'Simulated capital' : 'Capital'}</th>
            <th className="px-3 py-2 font-normal">Range</th>
            <th className="px-3 py-2 font-normal">Price</th>
            <th className="px-3 py-2 text-right font-normal">Fees/day</th>
            <th className="px-3 py-2 text-right font-normal">Gas/day</th>
            <th className="px-3 py-2 text-right font-normal">IL/day</th>
            <th className="px-3 py-2 text-right font-normal">Net/day</th>
            <th className="px-3 py-2 text-right font-normal">%/yr</th>
            <th className="px-5 py-2 font-normal">Status</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((p) => (
            <OwnLpLine key={`${p.chain}-${p.id}`} p={p} chain={p.chain} now={now} />
          ))}
        </tbody>
      </table>
    </div>
  )
}

function OwnLpLine({ p, chain, now }: { p: OwnLpRow; chain: ChainId; now: number }) {
  const d = p.perDay
  const statusText = p.status === 'paused' ? 'Paused' : p.inRange === false ? `Out of range${p.outSince ? ` ${timeAgo(p.outSince, now)}` : ''}` : 'In range'
  // A simulated position's daily net and yearly rate wait for a full day of data.
  const hours = Math.max(0, (now - p.openedAt) / 3_600_000)
  const collecting = p.paper && hours < PAPER_MIN_HOURS
  return (
    <tr className={`border-b border-line last:border-0 align-top ${p.paper ? 'text-muted' : ''}`}>
      <td className="px-5 py-2.5">
        <span className="flex items-center gap-2">
          <ChainBadge chain={chain} />
          <span className="font-medium text-ink">{p.pair}</span>
        </span>
        <span className="text-dim">
          {p.venue} {p.feePct}% ·{' '}
          <Link to={`/explore/${chain}/${p.pool}`} className="underline underline-offset-2" title={p.pool}>
            {shortAddr(p.pool)}
          </Link>
        </span>
      </td>
      <td className="px-3 py-2.5 num">
        {fmtUsd(p.depositUsd, { compact: false })}
        <span className="block text-dim">
          {p.paper ? 'simulated, ' : ''}now {fmtUsd(p.worthUsd, { compact: false })}
        </span>
      </td>
      <td className="px-3 py-2.5 num">
        {p.rangeLoUsd !== null && p.rangeHiUsd !== null ? `${price(p.rangeLoUsd)} – ${price(p.rangeHiUsd)}` : '—'}
        {p.halfWidthPct !== null && <span className="block text-dim">±{p.halfWidthPct.toFixed(1)}%</span>}
      </td>
      <td className="px-3 py-2.5 num">{p.priceUsd ? price(p.priceUsd) : '—'}</td>
      <td className="px-3 py-2.5 text-right num">{fine(d.feesUsd)}</td>
      <td className="px-3 py-2.5 text-right num">{fine(d.gasUsd)}</td>
      <td className="px-3 py-2.5 text-right num">{fine(d.ilUsd)}</td>
      {collecting ? (
        <td colSpan={2} className="px-3 py-2.5 text-right text-dim" title="Daily net and yearly rate show once the position has a full day of data.">
          Collecting data ({Math.floor(hours)}h of {PAPER_MIN_HOURS}h)
        </td>
      ) : (
        <>
          <td className="px-3 py-2.5 text-right">
            <Signed value={d.netUsd} f={fine} />
          </td>
          <td className="px-3 py-2.5 text-right num">{`${d.netAprPct >= 0 ? '' : '−'}${Math.abs(d.netAprPct).toFixed(0)}%`}</td>
        </>
      )}
      <td className="px-5 py-2.5">
        <span className="flex flex-wrap gap-1.5">
          {p.paper ? <Tag title="Simulated on the pool's real prices and fees; no funds are deposited.">Simulated — no funds</Tag> : <Tag tone="accent">live</Tag>}
          <Tag tone={p.status === 'paused' ? 'down' : p.inRange === false ? 'down' : 'up'}>{statusText}</Tag>
        </span>
        {p.why && p.status === 'paused' && <span className="mt-1 block text-dim">{p.why}</span>}
      </td>
    </tr>
  )
}

/** What going live on this chain still needs, as the agent server sees it. */
function Readiness({ items, live }: { items?: View['readiness']; live: boolean }) {
  if (!items?.length) return null
  const required = items.filter((i) => !i.optional)
  const done = required.filter((i) => i.ok).length
  return (
    <div className="border-t border-line px-5 py-4">
      <p className="label mb-3">
        {live ? 'Live checks' : 'Going live'} · {done} of {required.length} done
      </p>
      <ul className="grid gap-x-6 gap-y-2 text-[13px] md:grid-cols-2">
        {items.map((i) => (
          <li key={i.label} className="flex min-w-0 items-start gap-2">
            <span className={`mt-[3px] shrink-0 ${i.ok ? 'text-up' : i.optional ? 'text-dim' : 'text-down'}`} aria-label={i.ok ? 'done' : i.optional ? 'optional' : 'to do'}>
              {i.ok ? <Check size={14} /> : i.optional ? <Minus size={14} /> : <X size={14} />}
            </span>
            <span className="min-w-0">
              <span className="text-ink">{i.label}</span>
              {i.optional && !i.ok && <span className="text-dim"> (optional)</span>}
              <span className="block break-words text-dim">{i.detail}</span>
            </span>
          </li>
        ))}
      </ul>
    </div>
  )
}

/** Pool arbitrage: the treasury trades the chain's v3 pool back toward fair when a swap leaves it too far. */
function TakerPanel({ t, shadow, chain, native, now, ops }: { t: TakerView; shadow?: ShadowView | null; chain: ChainId; native: string; now: number; ops: boolean }) {
  const watchOnly = t.mode === 'watch'
  const tone = watchOnly ? 'accent' : t.status === 'watching' ? 'up' : t.status === 'halted' ? 'down' : 'plain'
  const band = (t.pool?.feeBps ?? 0) + t.edgeBps
  const w = t.watch
  return (
    <div className="border-t border-line">
      <div className="flex flex-wrap items-center gap-3 px-5 pb-3 pt-4">
        <p className="label">Pool arbitrage</p>
        <Tag tone={tone}>{t.mode === 'off' ? 'Off' : watchOnly ? 'Watch only' : t.status === 'halted' ? 'Stopped' : t.status}</Tag>
        {/* in watch, its reason is the Goes live verdict below */}
        {t.reason && (ops || !watchOnly) && <span className={`text-[13px] ${t.status === 'halted' ? 'text-down' : 'text-muted'}`}>{t.reason}</span>}
      </div>
      <p className="px-5 pb-4 text-[13px] leading-relaxed text-muted">
        The treasury trades the {t.pool ? `${(t.pool.feeBps / 100).toFixed(2)}%` : ''} {native} pool back toward fair whenever a swap leaves it more than {band} bp away (the pool's fee plus {t.edgeBps} bp), at most {fmtUsd(t.maxTradeUsd)} a trade. Each trade carries a minimum output that keeps it above fair after gas, so a gap that closed first only reverts. Each trade is valued again 11 minutes later, where the pool settled. It stops {fmtUsd(t.maxLossUsd)} down on the lower of that result and its profit against holding, and the burn gets only what both show.
        {(t.capitalUsd ?? 0) > 0 && ` Here it trades a book of its own of up to ${fmtUsd(t.capitalUsd!)}, made once from the treasury's ${native} (half wrapped, half in dollars) and counted apart from the agent's coins and the dollar picks.`}
      </p>
      {w && (
        <div className="px-5 pb-4">
          <p className="text-[13px] leading-relaxed text-muted">
            {watchOnly ? 'Watching first, nothing sent. ' : 'It watched first. '}For every gap it works out the trade it would send, then reads the pool again {(w.latencyMs / 1000).toFixed(1)} s later, when that trade would have landed: if the gap had closed, the trade would have reverted. {t.auto || !watchOnly ? `It goes live by itself after ${w.minMinutes} minutes once at least ${w.minFills} trades would have filled, no more reverted than filled, and they made money after gas.` : 'An owner keeps it in watch.'}
          </p>
          <div className="mt-3 grid grid-cols-2 gap-px border border-line bg-line md:grid-cols-4">
            <Metric label="Would have filled" value={<span className="num">{w.fills}</span>} sub={`of ${w.seen} gaps · ${fmtUsd(w.volumeUsd)}`} />
            <Metric label="Would have reverted" value={<span className="num">{w.reverts}</span>} sub="The gap closed first" />
            <Metric label="After gas" value={<Signed value={w.netUsd} f={fine} />} sub={`in ${Math.max(1, Math.round((now - w.startedAt) / 60_000))} minutes`} />
            <Metric label="Goes live" value={<span>{w.verdict.live || !watchOnly ? 'Yes' : 'Not yet'}</span>} sub={watchOnly ? w.verdict.why : 'It trades for real'} />
          </div>
          {watchOnly && w.recent.length > 0 && (
            <ul className="mt-3 space-y-1 text-[12.5px] text-muted">
              {w.recent.slice(0, 6).map((x, k) => (
                <li key={`${x.t}-${k}`}>
                  {timeAgo(x.t, now)} · would {x.side === 'buy' ? 'buy' : 'sell'} {fmtUsd(x.usd, { compact: false })} at {x.devBps.toFixed(1)} bp from fair · {x.filled ? <span className="text-up">fills, {signedFine(x.netUsd)}</span> : <span>gap closed ({x.landedDevBps.toFixed(1)} bp), reverts</span>}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
      <div className="grid grid-cols-2 gap-px border-y border-line bg-line md:grid-cols-4">
        <Metric label="Profit vs holding" value={<Signed value={t.pnlUsd} f={fine} />} sub={t.trades ? `${t.perDay.pnlUsd >= 0 ? '+' : '−'}${fmtUsd(Math.abs(t.perDay.pnlUsd))} a day at this pace` : 'No trades yet'} hint="Wrapped coin and stablecoin now minus at the start, both at today's fair price, minus gas. Moves with the price while the inventory is lopsided." />
        <Metric label="Trades" value={<span className="num">{t.trades.toLocaleString('en-US')}</span>} sub={`${fmtUsd(t.volumeUsd)}${t.reverts ? ` · ${t.reverts} reverted` : ''}`} />
        <Metric label="Edge at trade" value={<Signed value={t.profitUsd} f={fine} />} sub="Over fair, after gas" hint="What each trade made against the fair price at that moment, after its gas." />
        <Metric label="Pool vs fair" value={<span className="num">{t.fair ? bps(t.devBps) : '—'}</span>} sub={t.poolMid ? `${price(t.poolMid)} vs ${price(t.fair)}` : 'Measuring'} />
      </div>
      <div className="grid gap-3 px-5 py-4 text-[13px] md:grid-cols-2 md:gap-x-6">
        <Row k="Inventory" v={`${fmtAmount(t.inventory.native, `W${native}`)} + ${fmtUsd(t.inventory.stable, { compact: false })}`} />
        <Row k="Worth now" v={fmtUsd(t.inventory.totalUsd, { compact: false })} />
        {t.start && <Row k="At the start" v={`${fmtAmount(t.start.native, `W${native}`)} + ${fmtUsd(t.start.stable, { compact: false })}`} />}
        <Row k="Gas" v={fine(t.gasUsd)} />
        {t.settled && <Row k="Trades where the pool settled" v={<span title={`${t.settled.settled} trades settled, ${t.settled.open} waiting 11 minutes${t.settled.unsettled ? `, ${t.settled.unsettled} without enough readings counted at their gas` : ''}. Trades from before this measure count ${signedFine(t.settled.legacyUsd)}.`}>{signedFine(t.settled.realizedUsd)}</span>} />}
        {t.settled && t.start && <Row k="Counted for the limit and the burn" v={signedFine(t.settled.yardstickUsd)} />}
        <Row k="Profit given to the burn" v={fine(t.toBurnUsd ?? 0)} />
        {t.pool && <Row k="Pool" v={<a className="underline underline-offset-2" href={`${explorer(chain)}/address/${t.pool.address}`} target="_blank" rel="noreferrer">{shortAddr(t.pool.address)}</a>} />}
        {ops && t.error && <p className="text-[12px] text-dim md:col-span-2">Last error: {t.error}</p>}
      </div>
      {shadow && <p className="px-5 pb-4 text-[12.5px] text-muted" title={`Hyperliquid's price is recorded beside Binance's and never traded on. Both decisions are valued where the pool settled. ${shadow.decisions} decisions${shadow.seUsd !== null && shadow.sdDayUsd !== null ? `; spread of a day ±${fine(shadow.sdDayUsd)}, standard error ±${fine(shadow.seUsd)}` : ''}. The source changes only if Hyperliquid wins by $0.10/day or more at 2 standard errors over 5 days or more, and an owner approves.`}>{shadowLine(shadow)}</p>}
      {t.recent.length > 0 && (
        <div className="overflow-x-auto px-5 pb-5">
          <p className="label mb-2">Latest trades</p>
          <table className="w-full text-[13px]">
            <thead>
              <tr className="text-left font-mono text-[10.5px] uppercase tracking-[0.08em] text-dim">
                <th className="py-2 font-normal">When</th>
                <th className="py-2 font-normal">Side</th>
                <th className="py-2 text-right font-normal">Size</th>
                <th className="py-2 text-right font-normal">Price</th>
                <th className="hidden py-2 text-right font-normal sm:table-cell">Fair</th>
                <th className="py-2 text-right font-normal">Over fair</th>
                <th className="hidden py-2 pl-4 font-normal md:table-cell">Transaction</th>
              </tr>
            </thead>
            <tbody>
              {t.recent.slice(0, 10).map((x, k) => (
                <tr key={`${x.t}-${k}`} className="border-t border-line">
                  <td className="whitespace-nowrap py-2 text-muted">{timeAgo(x.t, now)}</td>
                  <td className="py-2">
                    {x.side === 'buy' ? 'Bought' : 'Sold'}
                    <span className="hidden sm:inline"> {native}</span>
                  </td>
                  <td className="num py-2 text-right">{fmtUsd(x.usd, { compact: false })}</td>
                  <td className="num py-2 text-right">{price(x.price)}</td>
                  <td className="num hidden py-2 text-right text-muted sm:table-cell">{price(x.fair)}</td>
                  <td className="py-2 text-right">
                    <Signed value={x.profitUsd} f={fine} />
                  </td>
                  <td className="hidden py-2 pl-4 text-muted md:table-cell">
                    <a className="underline underline-offset-2" href={`${explorer(chain)}/tx/${x.tx}`} target="_blank" rel="noreferrer">
                      {shortAddr(x.tx)}
                    </a>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  )
}

/** One line: "Hyperliquid shadow: +$0.12/day vs Binance over 1.3 days, not yet significant". */
function shadowLine(s: ShadowView) {
  if (!s.decisions) return `${s.source} shadow: watching beside ${s.live}, no settled decisions yet`
  const d = `${s.perDayUsd >= 0 ? '+' : '−'}$${Math.abs(s.perDayUsd).toFixed(2)}/day`
  const tail = s.significant ? "significant; switching needs an owner's approval" : s.days < 5 ? 'not yet significant' : 'not significant, Binance stays'
  return `${s.source} shadow: ${d} vs ${s.live} over ${s.days.toFixed(1)} days, ${tail}`
}

const explorer = (c: ChainId) => (c === 'robinhood' ? 'https://robinhoodchain.blockscout.com' : 'https://elyscan.live')

/** What the server does not report about a standing-by hook: who owns it and the multisig's last moves.
 *  Robinhood Chain: on 12 Dec 2026 the 2-of-3 multisig switched the hook's operator off and moved its
 *  coins back to the treasury (two Safe transactions); the hook's code is unchanged and the multisig still owns it. */
const HOOK_NOTES: { chain: ChainId; hook: string; owner: string; date: string; txs: string[] }[] = [
  {
    chain: 'robinhood',
    hook: '0x66Cb3e1a47DE2A9fab3A913C3E0A3649f194E888',
    owner: '2-of-3 multisig',
    date: '12 Dec 2026',
    txs: ['0x9ccaca854ac5351bca3ef02bd7194dcc0e4852d60a728e8230a39a1e5fe2e7d4', '0x1b8d253025f72cfb3223a5fe360f7d8e810fd206dd01c7a4e6e562f45ddc9554'],
  },
]
const hookNote = (chain: ChainId, hook: string) => HOOK_NOTES.find((n) => n.chain === chain && n.hook.toLowerCase() === hook.toLowerCase()) ?? null

function QuoteCell({ label, value, sub, accent = false }: { label: string; value: string; sub: React.ReactNode; accent?: boolean }) {
  return (
    <div className="bg-card px-5 py-4">
      <p className="label">{label}</p>
      <p className={`num mt-2 font-display text-[30px] leading-none sm:text-[34px] ${accent ? 'text-accent' : ''}`}>{value}</p>
      <p className="mt-2 text-[12.5px] text-muted">{sub}</p>
    </div>
  )
}

function Metric({ label, value, sub, hint }: { label: string; value: React.ReactNode; sub: string; hint?: string }) {
  return (
    <div className="bg-card px-5 py-4" title={hint}>
      <p className="label">{label}</p>
      <p className="mt-2 font-display text-[24px] leading-none">{value}</p>
      <p className="mt-2 text-[12px] text-muted">{sub}</p>
    </div>
  )
}

function Row({ k, v }: { k: string; v: React.ReactNode }) {
  return (
    <div className="flex items-baseline justify-between gap-4 border-b border-line pb-2">
      <span className="shrink-0 text-muted">{k}</span>
      <span className="num min-w-0 text-right text-ink">{v}</span>
    </div>
  )
}

/** Fair price as a line, our bid–ask as a band around it. One axis, both in dollars. */
function QuoteChart({ series }: { series: View['series'] }) {
  const [ref, w] = useSize<HTMLDivElement>()
  const [hover, setHover] = useState<number | null>(null)
  const height = 200
  const pts = useMemo(() => series.filter((p) => p.fair > 0), [series])
  if (pts.length < 2) return <div ref={ref} className="grid h-[200px] place-items-center text-[13px] text-dim">Collecting prices…</div>
  const axisW = 74
  const top = 10
  const bottom = 22
  const plotW = Math.max(0, w - axisW)
  const plotH = height - top - bottom
  let min = Infinity
  let max = -Infinity
  for (const p of pts) for (const v of [p.fair, p.bid, p.ask]) if (v > 0) {
    min = Math.min(min, v)
    max = Math.max(max, v)
  }
  const pad = (max - min) * 0.12 || max * 0.001
  min -= pad
  max += pad
  const t0 = pts[0].t
  const t1 = pts[pts.length - 1].t
  const x = (t: number) => ((t - t0) / Math.max(1, t1 - t0)) * plotW
  const y = (v: number) => top + (1 - (v - min) / (max - min)) * plotH
  const quoted = pts.filter((p) => p.bid > 0 && p.ask > 0)
  const band = quoted.length > 1 ? quoted.map((p, k) => `${k ? 'L' : 'M'}${x(p.t).toFixed(1)},${y(p.ask).toFixed(1)}`).join('') + [...quoted].reverse().map((p) => `L${x(p.t).toFixed(1)},${y(p.bid).toFixed(1)}`).join('') + 'Z' : ''
  const line = pts.map((p, k) => `${k ? 'L' : 'M'}${x(p.t).toFixed(1)},${y(p.fair).toFixed(1)}`).join('')
  const h = hover != null ? pts[hover] : null
  const ticks = [min + pad, (min + max) / 2, max - pad]
  return (
    <div ref={ref} className="relative w-full select-none" style={{ height }}>
      {w > 0 && (
        <svg
          width={w}
          height={height}
          role="img"
          aria-label={`Fair price ${price(pts[pts.length - 1].fair)} with our bid and ask`}
          onMouseLeave={() => setHover(null)}
          onMouseMove={(e) => {
            const r = e.currentTarget.getBoundingClientRect()
            const t = t0 + ((e.clientX - r.left) / Math.max(1, plotW)) * (t1 - t0)
            let best = 0
            for (let k = 0; k < pts.length; k++) if (Math.abs(pts[k].t - t) < Math.abs(pts[best].t - t)) best = k
            setHover(e.clientX - r.left <= plotW ? best : null)
          }}
        >
          {ticks.map((v, k) => (
            <g key={k}>
              <line x1={0} x2={plotW} y1={y(v)} y2={y(v)} stroke="var(--color-line)" strokeDasharray="2 4" />
              <text x={plotW + 8} y={y(v)} dy="0.32em" fill="var(--color-dim)" fontSize="11" fontFamily="var(--font-mono)">
                {price(v)}
              </text>
            </g>
          ))}
          {[0, 0.5, 1].map((f) => (
            <text key={f} x={Math.min(plotW - 22, Math.max(22, f * plotW))} y={height - 5} textAnchor="middle" fill="var(--color-dim)" fontSize="11" fontFamily="var(--font-mono)">
              {new Date((t0 + f * (t1 - t0)) * 1000).toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', hour12: false })}
            </text>
          ))}
          {band && <path d={band} fill="var(--color-accent)" opacity={0.14} />}
          <path d={line} fill="none" stroke="var(--color-accent)" strokeWidth={2} strokeLinejoin="round" />
          {h && (
            <g pointerEvents="none">
              <line x1={x(h.t)} x2={x(h.t)} y1={top} y2={top + plotH} stroke="var(--color-muted)" strokeDasharray="3 3" />
              <circle cx={x(h.t)} cy={y(h.fair)} r={4.5} fill="var(--color-accent)" stroke="var(--color-card)" strokeWidth={2} />
            </g>
          )}
        </svg>
      )}
      <div className="absolute left-0 top-0 flex gap-4 font-mono text-[11px] text-muted">
        <span className="flex items-center gap-1.5"><span className="h-[2px] w-3 bg-accent" />Fair</span>
        <span className="flex items-center gap-1.5"><span className="h-2.5 w-3 rounded-[2px] bg-accent/20" />Our bid–ask</span>
      </div>
      {h && (
        <div className="pointer-events-none absolute top-6 rounded-lg border border-line-2 bg-card-2/95 px-3 py-2 font-mono text-[11px] text-muted shadow-lg" style={{ left: Math.min(Math.max(0, x(h.t) - 70), Math.max(0, plotW - 170)) }}>
          <div className="text-ink">{new Date(h.t * 1000).toLocaleTimeString('en-US', { hour12: false })}</div>
          <div>Fair <span className="text-ink">{price(h.fair)}</span></div>
          {h.bid > 0 && <div>Bid <span className="text-ink">{price(h.bid)}</span> · Ask <span className="text-ink">{price(h.ask)}</span></div>}
        </div>
      )}
    </div>
  )
}

function FillsTable({ v, now }: { v: View; now: number }) {
  if (!v.recent.length) return <p className="px-5 pb-5 text-[13px] text-dim">No fills yet. {v.mode === 'shadow' ? 'A fill is booked when a real swap on chain got a worse price than our quote.' : ''}</p>
  return (
    <div className="overflow-x-auto px-5 pb-5">
      <p className="label mb-2">Latest fills{v.mode === 'shadow' ? ' (simulated)' : ''}</p>
      <table className="w-full text-[13px]">
        <thead>
          <tr className="text-left font-mono text-[10.5px] uppercase tracking-[0.08em] text-dim">
            <th className="py-2 font-normal">When</th>
            <th className="py-2 font-normal">Trader</th>
            <th className="py-2 text-right font-normal">Size</th>
            <th className="py-2 text-right font-normal">Our price</th>
            <th className="hidden py-2 text-right font-normal sm:table-cell">Fair</th>
            <th className="py-2 text-right font-normal">30 s later</th>
            <th className="hidden py-2 pl-4 font-normal md:table-cell">{v.mode === 'shadow' ? 'Real trade went to' : 'Transaction'}</th>
          </tr>
        </thead>
        <tbody>
          {v.recent.slice(0, 15).map((f, k) => (
            <tr key={`${f.t}-${k}`} className="border-t border-line">
              <td className="whitespace-nowrap py-2 text-muted">{timeAgo(f.t, now)}</td>
              <td className="py-2">
                {f.side === 'buy' ? 'Bought' : 'Sold'}
                <span className="hidden sm:inline"> {v.native}</span>
                {f.test && <span className="ml-1.5 rounded border border-line-2 px-1 text-[11px] text-muted" title="The treasury's own test trade">test</span>}
              </td>
              <td className="num py-2 text-right">{fmtUsd(f.usd, { compact: false })}</td>
              <td className="num py-2 text-right">{price(f.price)}</td>
              <td className="num hidden py-2 text-right text-muted sm:table-cell">{price(f.fair)}</td>
              <td className="py-2 text-right">{f.m30 === undefined ? <span className="text-dim">…</span> : <Signed value={f.m30} f={fine} />}</td>
              <td className="hidden py-2 pl-4 text-muted md:table-cell">
                {v.mode === 'shadow' ? f.ref : <a className="underline underline-offset-2" href={`${explorer(v.chain)}/tx/${f.ref}`} target="_blank" rel="noreferrer">{shortAddr(f.ref)}</a>}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}
