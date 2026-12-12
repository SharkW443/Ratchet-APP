// One agent per chain, run as a child of the web server (server/hub.ts) with CHAIN set.
// It sends its dashboard state after every tick and runs admin actions it is sent.
import { addBridgeExpected, adminAction, agent, expectedWei, heldBeside, markBridgesCredited, setBridgesExpected, setBurnParts, setBuybackSources, setCollectForBurn, setNativeHeld, setOtherEquity, setOtherNfts, setPicks, setPropBooks, setReservedNative, setStableKept, stableKept, startAgent, stopAgent } from './agent/agent.ts'
import { DollarPicks, setReservedStable } from './agent/dollarPicks.ts'
import type { PickFeed } from './agent/pickFeed.ts'
import type { PropBook } from './agent/propProfit.ts'
import { burnLive, movableParts, type WaitingSources } from './agent/waiting.ts'
import { CONFIG } from './agent/config.ts'
import { buildWorld, setWalletTokens } from './agent/view.ts'
import { propammAdmin } from './propamm/admin.ts'
import { indexAdmin } from './indexes/admin.ts'
import { safeAdmin } from './safe/admin.ts'
import { PropAmm } from './propamm/quoter.ts'
import { ADDR, ETH, NET, erc20Abi, keyProblem, pub, treasury } from './agent/chain.ts'
import { SAFE_ADDRESS } from '../src/lib/safe.ts'
import { Taker } from './propamm/taker.ts'
import { PROP } from './propamm/config.ts'
import { RatchetLp } from './propamm/ratchetLp.ts'
import { OwnLp, type OwnLpContext } from './ownlp/manager.ts'
import { isLive, liveBlocked } from './agent/trader.ts'
import { stopsOffProblem, type HeldLive } from './alerts.ts'

type Msg = { type: 'admin'; id: number; action: string; args?: Record<string, unknown> } | { type: 'picks'; picks: PickFeed[]; raw?: unknown[] } | { type: 'ownlpContext'; context: OwnLpContext } | { type: 'sources'; otherChains: number } | { type: 'bridgesPending'; list: Record<string, unknown>[] } | { type: 'bridgeSent'; bridge: Record<string, unknown> } | { type: 'bridgesCredited'; ids: string[] } | { type: 'shutdown' }

let exiting = false
/** Set by the stopAll admin action: the prop AMM and the pool arbitrage stay stopped until the server restarts. */
let killed = false

// The prop AMM runs beside the agent: in shadow until its hook is deployed and funded, then live.
let amm = new PropAmm()
// Pool arbitrage beside it, on the same treasury (see propamm/taker.ts).
const taker = new Taker(() => amm)
// Ratchet Picks with no native coin in the pool (SPY/USDG), held with the treasury's dollars.
const dollars = new DollarPicks()
// Market making in $RATCHET's own pool with the treasury's ETH (propamm/ratchetLp.ts).
const ratchetLp = new RatchetLp()
// Phase 1 of the prop AMM: agent-managed own liquidity in plain pools (ownlp/manager.ts). Paper by
// default; a live position opens only by an owner action on an approved entry.
const ownLp = new OwnLp()
// what each book keeps in the wallet beside its ranges is not free for the others
ownLp.setOthersReserved((token) => taker.reservedOf(token) + dollars.reservedOf(token) + ratchetLp.reservedOf(token) + heldBeside(token))
setOtherNfts(() => [...dollars.nftIds(), ...ratchetLp.nftIds(), ...ownLp.v4NftIds()])
setReservedStable(() => taker.reservedStable() + ownLp.reservedStable())
setReservedNative(() => ownLp.reservedNative())
// the automatic burn-all: the market making's collect
setCollectForBurn((minUsd) => ratchetLp.collectForBurn(minUsd))
// the dollars every other book keeps (the dollar picks' open positions, the pool arbitrage, own liquidity,
// the $RATCHET market making): the burn-all changes the dollar picks' fees into the native coin only out of
// the rest, and capital the owners move (bridgeCapital) never takes them (agent.ts stableKept adds the
// agent's own)
setStableKept(() => dollars.reservedOf(ADDR.stable) + taker.reservedStable() + ownLp.reservedStable() + ratchetLp.reservedOf(ADDR.stable))
// the native coin they keep: an addition to a pick (pickAdd) and the bridge of the fee vault never take it
setNativeHeld(() => taker.reservedOf(ETH) + dollars.reservedOf(ETH) + ratchetLp.reservedOf(ETH))
// the wallet's wrapped coin and dollars, read every 20 s below, and the dollar picks: new-pool
// positions are sized on the whole treasury
let wallet = { wrapped: 0, stable: 0 }
setOtherEquity(() => wallet.wrapped * (agent.s.ethUsd || 0) + wallet.stable + dollars.treasuryUsd() + ratchetLp.treasuryUsd() + ownLp.treasuryUsd())
// until the hub sends the whole treasury's value (both chains), the caps use this chain's
ownLp.setTreasury(() => {
  const E = agent.s.ethUsd || 0
  const positions = agent.s.positionOrder.map((id) => agent.s.positions[id]).filter((p) => p?.status === 'active').reduce((s, p) => s + p.depositedUsd, 0)
  // the native coin the agent's positions keep beside their ranges is in their deposits already
  return (Number(agent.walletWei - heldBeside(ETH)) / 1e18) * E + wallet.wrapped * E + wallet.stable + positions + dollars.treasuryUsd() + ratchetLp.treasuryUsd() + ownLp.treasuryUsd()
})
// The positions whose fees feed this chain's buyback, beside the agent's own: the dollar picks, the
// $RATCHET market making, live own liquidity, and (from the hub) the positions on the other chains.
let otherChains = 0
setBuybackSources(() => {
  const d = (dollars.view()?.positions ?? []).filter((p) => p.status === 'active').length
  const r = ratchetLp.view()?.position?.status === 'active' ? 1 : 0
  const o = ((ownLp.view()?.positions ?? []) as { paper?: boolean; status?: string }[]).filter((p) => !p.paper && p.status !== 'closed').length
  return d + r + o + otherChains
})
// A quoter that started in shadow restarts live once its hook is deployed (by hand or by itself).
setInterval(() => {
  if (!amm.upgrade || exiting || killed) return
  const old = amm
  old.upgrade = false
  void old.stop().then(() => {
    amm = new PropAmm()
    return amm.start()
  }).catch((e: Error) => console.error('[propamm] could not restart live:', e.message))
}, 5_000)
// Their profit goes to the buyback vault every hour (server/agent/propProfit.ts).
const propBookList = () => {
  const books: PropBook[] = []
  const q = amm.profitBook()
  if (q) books.push({ source: 'quoter', ...q })
  const t = taker.profitBook()
  if (t) books.push({ source: 'taker', ...t })
  const d = dollars.profitBook()
  if (d) books.push({ source: 'picks', ...d })
  const r = ratchetLp.profitBook()
  if (r) books.push({ source: 'ratchetLp', ...r })
  const o = ownLp.profitBook()
  if (o) books.push({ source: 'ownLp', ...o })
  return books
}
setPropBooks(propBookList)
/** What a book has given the burn so far, while it is still the current book. */
const given = (source: 'quoter' | 'taker' | 'picks' | 'ratchetLp' | 'ownLp', startedAt?: number) => {
  const g = agent.s.propGiven?.[source]
  return g && g.startedAt === startedAt ? g.usd : 0
}
/** What waits to be burned on this chain and what the automatic burn-all can move now
 *  (server/agent/waiting.ts): read from these books. */
const burnSources: WaitingSources = {
  books: propBookList,
  ratchetLp: () => {
    const r = ratchetLp.view()?.position
    return r?.status === 'active' ? { owedUsd: r.owedUsd ?? 0, canCollect: ratchetLp.canCollectForBurn() } : null
  },
  // the same reading of what other books keep as the change itself (agent.ts changePicksDue)
  freeStableUsd: () => wallet.stable - Number(stableKept()) / 10 ** NET.usd.stableDecimals,
}
// when a burn-all ends it notes what each part still holds (agent.ts noteBurnAllLeft)
setBurnParts(() => movableParts(burnSources))
setInterval(() => {
  try {
    const v = amm.view()
    const t = taker.view()
    const o = ownLp.view()
    const r = ratchetLp.view()
    // toBurnUsd: its ETH fees set aside for the burn so far; ethFeesWaitingUsd: unwrapped and not yet
    const rlp = r ? { ...r, toBurnUsd: given('ratchetLp', r.startedAt), ethFeesWaitingUsd: Math.max(0, r.feesEthUsd - given('ratchetLp', r.startedAt)) } : r
    process.send?.({ type: 'propamm', view: { ...v, toBurnUsd: given('quoter', v.startedAt), taker: t ? { ...t, toBurnUsd: given('taker', t.startedAt) } : t, ratchetLp: rlp, ownLp: o ? { ...o, toBurnUsd: given('ownLp', o.startedAt) } : null, shadow: taker.shadowView() } })
  } catch (e) {
    console.error('[worker] could not send prop AMM state:', (e as Error).message)
  }
}, 1_000)

// What the multisig holds on this chain, every 20 s: coins sent to it count in the site's treasury
// as soon as they land, before the owners move them into the prop AMM.
const readSafe = async () => {
  const [native, stable] = await Promise.all([
    pub.getBalance({ address: SAFE_ADDRESS }),
    pub.readContract({ address: NET.addr.stable, abi: erc20Abi, functionName: 'balanceOf', args: [SAFE_ADDRESS] }) as Promise<bigint>,
  ])
  const nativeAmt = Number(native) / 1e18
  const stableAmt = Number(stable) / 10 ** NET.usd.stableDecimals
  const price = agent.s.ethUsd || 0
  process.send?.({ type: 'safe', view: { chain: process.env.CHAIN, native: nativeAmt, stable: stableAmt, usd: price ? nativeAmt * price + stableAmt : null, at: Date.now() } })
}
// The treasury's wrapped coin and dollars (the pool arbitrage trades with them), for its value on the site,
// and on the chain $RATCHET trades on, the $RATCHET no position keeps beside its range (what a closed
// $RATCHET position left in the treasury), which would be counted nowhere else.
const readWallet = async () => {
  if (!treasury) return
  const R = CONFIG.ratchetAddress
  const [wrapped, stable, ratchet] = (await Promise.all([
    pub.readContract({ address: NET.addr.weth, abi: erc20Abi, functionName: 'balanceOf', args: [treasury.address] }),
    pub.readContract({ address: NET.addr.stable, abi: erc20Abi, functionName: 'balanceOf', args: [treasury.address] }),
    R ? pub.readContract({ address: R, abi: erc20Abi, functionName: 'balanceOf', args: [treasury.address] }) : 0n,
  ])) as [bigint, bigint, bigint]
  wallet = { wrapped: Number(wrapped) / 1e18, stable: Number(stable) / 10 ** NET.usd.stableDecimals }
  let ratchetUsd = 0
  if (R && ratchet > 0n) {
    const kept = ratchetLp.reservedOf(R) + ownLp.reservedRaw(R) + heldBeside(R)
    const free = ratchet > kept ? ratchet - kept : 0n
    ratchetUsd = (Number(free) / 10 ** (agent.s.ratchet?.decimals ?? 18)) * (agent.s.ratchet?.price || ratchetLp.ratchetUsd())
  }
  setWalletTokens({ ...wallet, ratchetUsd })
}
setTimeout(() => void readWallet().catch(() => {}), 3_000)
setInterval(() => void readWallet().catch((e: Error) => console.error('[worker] could not read the treasury tokens:', e.message)), 20_000)
setTimeout(() => void readSafe().catch(() => {}), 5_000)
setInterval(() => void readSafe().catch((e: Error) => console.error('[worker] could not read the multisig:', e.message)), 20_000)

/** Every live position on this chain, in every book: the agent's own (its live books), the dollar picks,
 *  the $RATCHET market making and live own liquidity. */
function heldLive(): HeldLive[] {
  const own = agent.s.mode === 'live' ? agent.s.positionOrder.map((id) => agent.s.positions[id]).filter((p) => p && p.status === 'active' && !p.paper) : []
  return [...own.map((p) => ({ label: `${p.pick?.pair ?? p.symbol} (${p.id})`, usd: p.depositedUsd })), ...dollars.heldLive(), ...ratchetLp.heldLive(), ...ownLp.heldLive()]
}

/** A setting that leaves live positions with no stop running (only an agent that is not live can: every
 *  book's own off switch stops new entries only), for /api/health. */
const stopsOff = () => stopsOffProblem({ agentModeLive: CONFIG.live, liveBlocked: liveBlocked() ?? (agent.halted || keyProblem || null), isLive: isLive(), held: heldLive() })

let sent = -1
setInterval(() => {
  if (agent.lastTickAt === sent || !process.send) return
  sent = agent.lastTickAt
  try {
    const world = buildWorld() as ReturnType<typeof buildWorld> & { treasury: Record<string, number>; dollarPicks?: unknown[]; ratchet: { burns: { tx: string; kind: string; usd: number | null }[] | null }; live: Record<string, unknown> }
    // the dollar picks are the treasury's too: their positions count in its value
    const d = dollars.view()
    world.treasury.picksUsd = dollars.treasuryUsd()
    world.treasury.ratchetLpUsd = ratchetLp.treasuryUsd()
    world.treasury.ownLpUsd = ownLp.treasuryUsd()
    world.dollarPicks = d ? [{ chain: process.env.CHAIN ?? '', ...d, toBurnUsd: given('picks', d.startedAt) }] : []
    const burn = burnLive(burnSources)
    const toBurnNow = burn.toBurn
    Object.assign(world.live, burn)
    world.live.stopsOff = stopsOff()
    // what the books made and have not set aside yet (the market making's unwrapped ETH fees, a closed
    // pick's last fees) sits in the treasury's coins and in what waits to be burned: count it once,
    // with the burn
    // and bridged fees that may have landed and are not credited yet are counted on Elysium until then
    world.treasury.idleUsd = Math.max(0, (world.treasury.idleUsd || 0) - toBurnNow.booksUsd - (Number(expectedWei()) / 1e18) * (agent.s.ethUsd || 0))
    // the market making's fee burns carry their dollars, valued when burned
    if (world.ratchet.burns) {
      const byTx = new Map(ratchetLp.burns().filter((b) => b.tx).map((b) => [b.tx!.toLowerCase(), b]))
      for (const b of world.ratchet.burns) {
        const m = byTx.get(b.tx.toLowerCase())
        if (m && b.usd === null) b.usd = m.usd
        if (m && b.kind === 'fees') b.kind = 'marketMaking'
      }
    }
    process.send({ type: 'world', world })
  } catch (e) {
    console.error('[worker] could not send state:', (e as Error).message)
  }
}, 1_000)

process.on('message', (m: Msg) => {
  if (m?.type === 'shutdown') return shutdown()
  if (m?.type === 'ownlpContext') return ownLp.setContext(m.context)
  // from the hub only, never from an admin request: the bridges Elysium sent (Robinhood Chain keeps
  // their ETH aside and may credit only these), and the ones Robinhood Chain credited (Elysium stops
  // counting them)
  if (m?.type === 'bridgesPending') return setBridgesExpected(Array.isArray(m.list) ? m.list : [])
  if (m?.type === 'bridgeSent') return addBridgeExpected(m.bridge && typeof m.bridge === 'object' ? m.bridge : {})
  if (m?.type === 'bridgesCredited') return markBridgesCredited(Array.isArray(m.ids) ? m.ids : [])
  if (m?.type === 'sources') {
    otherChains = Math.max(0, Number(m.otherChains) || 0)
    return
  }
  if (m?.type === 'picks') {
    dollars.setFeeds(m.raw ?? [])
    return setPicks(m.picks)
  }
  if (m?.type !== 'admin') return
  const args = m.args ?? {}
  const run = m.action === 'stopAll' ? stopAll() : m.action.startsWith('dollar') ? dollarAdmin(m.action, args) : m.action.startsWith('taker') ? takerAdmin(m.action, args) : m.action.startsWith('ratchetLp') ? ratchetLpAdmin(m.action, args) : m.action.startsWith('ownLp') ? ownLp.admin(m.action, args) : m.action.startsWith('propamm') ? propammAdmin(amm, m.action, args) : m.action.startsWith('index') ? indexAdmin(m.action, args) : m.action.startsWith('safe') ? safeAdmin(amm, m.action, args) : adminAction(m.action, args as Parameters<typeof adminAction>[1])
  run.then(
    (value) => process.send?.({ type: 'result', id: m.id, ok: true, value }),
    (e: Error) => process.send?.({ type: 'result', id: m.id, ok: false, error: e.message }),
  ).finally(() => {
    // an action may have moved the books (a bridge sent, fees credited): report at once, not after the next tick
    sent = -1
  })
})

/** The pool arbitrage. takerStatus: its view. takerWatch / takerOff: the brakes (watch only, or
 *  nothing), kept across restarts. takerLive: trade for real now, without waiting for the watch record
 *  (an owner action: needs "send": true and ADMIN_OWNER_ACTIONS=on; without them, the plan). */
async function takerAdmin(action: string, args: Record<string, unknown>) {
  if (action === 'takerStatus') return taker.view() ?? { status: 'off', reason: 'the pool arbitrage is off on this chain' }
  if (action === 'takerWatch') return taker.setMode('watch', 'an owner switched it to watch only', false)
  if (action === 'takerOff') return taker.setMode('off', 'an owner switched it off', false)
  if (action === 'takerLive') {
    if (args.send !== true) return { sent: false, plan: `trade for real now${taker.allocated ? `, on a book of its own of up to $${PROP.takerCapitalUsd} made from the treasury's native coin` : ''}`, note: 'pass "send": true to switch' }
    return taker.setMode('live', 'an owner switched it on', false)
  }
  throw new Error(`unknown action ${action}`)
}

/** ratchetLpStatus: the $RATCHET position. ratchetLpClose: take it out, every coin back to the treasury
 *  (a brake). ratchetLpOpen {usd}: open again after a close (an owner action: the plan unless "send": true). */
async function ratchetLpAdmin(action: string, args: Record<string, unknown>) {
  if (action === 'ratchetLpStatus') return ratchetLp.view() ?? { status: 'off', reason: '$RATCHET market making is off on this chain' }
  if (action === 'ratchetLpClose') return ratchetLp.askClose(typeof args.why === 'string' ? args.why : undefined)
  if (action === 'ratchetLpOpen') {
    const amount = Number(args.usd ?? PROP.ratchetLpUsd)
    if (!(amount > 0)) throw new Error('give "usd", the dollars of the treasury\'s ETH to use')
    if (args.send !== true) return { sent: false, plan: `open a $RATCHET position with up to $${amount} of the treasury's ETH: buy the range's $RATCHET share in its pool, wrap the rest, put both in a range of ±${PROP.ratchetLpWidthPct}% around the price`, note: 'pass "send": true to open' }
    return ratchetLp.openNow(amount)
  }
  throw new Error(`unknown action ${action}`)
}

/** dollarStatus: the dollar picks' book. dollarExit {id}: take one out (its id, or its pair); its pool is
 *  not opened again until dollarAllow {id} (the pool id or the pair). */
async function dollarAdmin(action: string, args: Record<string, unknown>) {
  if (action === 'dollarStatus') return dollars.view() ?? { status: 'off', reason: 'dollar picks are off on this chain' }
  if (action === 'dollarExit') return dollars.askExit(String(args.id ?? ''))
  if (action === 'dollarAllow') return dollars.allow(String(args.id ?? ''))
  throw new Error(`unknown action ${action}`)
}

/** Emergency stop for this chain: the prop AMM cancels its live quote and stops, the pool arbitrage
 *  stops, and the agent opens no new positions. Open positions are kept and their exits still run. */
async function stopAll() {
  killed = true
  const [q, t] = await Promise.allSettled([amm.stop(), taker.stop()])
  // the dollar picks open nothing while the agent is paused; their exits still run
  const paused = await adminAction('pause', {}).then(() => true, () => false)
  return {
    propamm: q.status === 'fulfilled' ? 'stopped' : `stop failed: ${(q.reason as Error)?.message}`,
    taker: t.status === 'fulfilled' ? 'stopped' : `stop failed: ${(t.reason as Error)?.message}`,
    agent: paused ? 'paused: no new positions; exits still run' : 'could not pause (halted or shutting down)',
    note: 'Until the server restarts. To keep them off after a restart, set PROPAMM_MODE=off, PROPAMM_TAKER=off and PAUSED=true.',
  }
}

// The server is stopping or went away: stop too, so no orphan agent keeps trading. The prop AMM
// pulls its quote off the hook and the taker stops at once; an agent tick in the middle of a plan
// (a swap, then a mint) gets up to AGENT_STOP_MS to finish the step it is on and save its books.
// The hub waits a little longer (server/hub.ts) and Railway longer still (railway.json drainingSeconds).
const AGENT_STOP_MS = 30_000
function shutdown() {
  if (exiting) return
  exiting = true
  const done = () => process.exit(0)
  setTimeout(done, AGENT_STOP_MS + 3_000).unref()
  Promise.allSettled([amm.stop(), taker.stop(), dollars.stop(), ratchetLp.stop(), ownLp.stop(), stopAgent(AGENT_STOP_MS)]).then(done, done)
}
process.on('disconnect', shutdown)
process.on('SIGTERM', shutdown)

void startAgent()
amm.start().catch((e: Error) => console.error('[propamm] did not start:', e.message))
taker.start().catch((e: Error) => console.error('[taker] did not start:', e.message))
dollars.start()
ratchetLp.start()
ownLp.start()
