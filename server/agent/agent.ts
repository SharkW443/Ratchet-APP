// The agent loop: read the chain, score new pools, enter, manage, collect, buy back RATCHET.
import { BaseError, createPublicClient, formatEther, http, MethodNotFoundRpcError, MethodNotSupportedRpcError, parseAbiItem, parseEther, TransactionNotFoundError, TransactionReceiptNotFoundError, type Address, type Hex } from 'viem'
import { checkGates, POLICY, rangeHalfWidth, scoreFactors, sizePct, totalScore, upOnlyTopPct, type Gates, type Signals } from '../../src/lib/policy.ts'
import { capacityFor, exitDecision, pickStep, plannedSizeUsd, rangeStep } from './rules.ts'
import { ADDR, DEAD, ETH, erc20Abi, positionManagerAbi, pub, treasury, NET } from './chain.ts'
import { runChecks, ethBalanceCall } from './checks.ts'
import { CONFIG } from './config.ts'
import { activeLiquidityEth, dailyVol, ingest, isDrained, refreshEthUsd, startCursor, windowStats } from './market.ts'
import { amountsFor, priceFromSqrt, priceFromTick, units } from './math.ts'
import { findRatchetPool } from './ratchetPool.ts'
import { claimIndexFees } from '../indexes/fees.ts'
import { reviewEntry } from './review.ts'
import { freshState, loadState, saveState, type AgentState, type BridgeRec, type CapitalTransfer, type EventRec, type Leftover, type PoolRec, type PosRec, type SendRec, archiveState } from './state.ts'
import { actor, buyAndBurn, closeNfts, Exec, collectFees, errText, isLive, keyOf, openBetween, openRange, openUpOnly, owedFees, pickTicks, restoreUnsettled, retried, sellTokens, settled, transientError, unsettledTxs, walletEth, blockLive, liveBlocked, type Opened, type StepResult } from './trader.ts'
import type { PickFeed } from './pickFeed.ts'
import { profitDue, type PropBook } from './propProfit.ts'
import { bridgeCreditable, bridgeCredit, bridgeDue, bridgeOfFill, depositOf, feeRoom, feeWeiToSet, givenWeiOf, inTransit, newFees, picksChange, refundOf, sendOutcome, spikeOk, spikeStreak, swapOutOf, type FillTx, type SendRead } from './feeBooks.ts'
import { PROP } from '../propamm/config.ts'
import { approvalTxs, poolId, publicPool, quoteExactIn, slot0, swapTx, type PoolKey, simulate, type Tx } from './v4.ts'
import { arrivedOf, capitalStage, readerFor, relayCapitalQuote, relayQuote, relayStatus, RELAY_STABLE, statusHashes, TREASURIES } from './relay.ts'
import { addAmountWei, addToPick, arrivalFlag, capitalSendRefusal, depositOutcome, freeNative, holdsWei, pickAddRefusal, bookArrival, remeasureDue, useHolds, type NativeBooks } from './capital.ts'
import { SAFE_ADDRESS } from '../../src/lib/safe.ts'
import { sendStopAlert } from '../alerts.ts'

const HOUR = 3_600_000
/** Every amount the agent writes down is in US dollars. */
const usd = (x: number) => `$${x.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
const DAY = 86_400_000
const REEVAL_MS = 30 * 60_000
const CHECKS_TTL = 2 * HOUR
const DEEP_PER_TICK = 2

export const agent = {
  s: (loadState() ?? freshState()) as AgentState,
  status: 'starting' as string,
  lastTickAt: 0,
  lastTickMs: 0,
  walletWei: 0n,
  busy: false,
  timer: undefined as ReturnType<typeof setInterval> | undefined,
  /** Set when the worker is shutting down: no new tick starts and a running one ends at the next step. */
  stopping: false,
  /** Why the agent holds still: live was asked for, the saved books are live, but live cannot start. */
  halted: '',
}

const s = () => agent.s
const now = () => Date.now()
const toWei = (eth: number) => parseEther(eth.toFixed(18))
const eth = (wei: bigint | string) => Number(formatEther(BigInt(wei)))

function event(e: Omit<EventRec, 'id' | 't'>, t = now()) {
  const st = s()
  st.events.push({ id: `e${++st.seq}`, t, ...e })
  if (st.events.length > 1500) st.events.splice(0, st.events.length - 1500)
}

/** An entry in the decision log from another book on this chain (the $RATCHET market making). It has
 *  no position id: the site links it by its title. */
export function logEvent(e: Omit<EventRec, 'id' | 't'>, t = now()) {
  event(e, t)
}

/** A stop rule took a live position out (the agent's own, a dollar pick, agent-managed own liquidity) or
 *  halted the pool arbitrage: an `alert` in the decision log, listed in /api/health for 24 hours, and
 *  posted at once to the owners' webhook (ALERT_WEBHOOK_URL; fire and forget, 5 s at most: the loop
 *  that took the exit never waits on it). */
export function stopAlert(a: { title: string; detail: string; tx?: string; positionId?: string; tokenId?: string }, t = now()) {
  event({ kind: 'alert', ...a }, t)
  sendStopAlert({ title: a.title, detail: a.detail, chain: CONFIG.chain, tx: a.tx ?? null, explorer: NET.explorer })
}

function addFeeHour(t: number, usd: number) {
  if (!(usd > 0)) return
  const k = Math.floor(t / HOUR)
  s().feeHours[k] = (s().feeHours[k] ?? 0) + usd
}

/** Fees of another book's position (the $RATCHET market making, a dollar pick) for the hourly fee totals
 *  the site's 24-hour and all-time figures and its chart read. `totalUsd` is all it earned so far,
 *  collected and owed; only the increase since the last call is added, in the hour of `t`, so a call
 *  every round never counts a dollar twice. `key` names the book and position ("ratchetLp:r1"). */
export function addOtherFees(key: string, totalUsd: number, t = now()) {
  const st = s()
  st.otherFees ??= {}
  const add = newFees(totalUsd, st.otherFees[key])
  if (add > 0) {
    addFeeHour(t, add)
    st.otherFees[key] = totalUsd
  }
  return add
}

/** Whether another book's position was counted in the fee hours before (its backlog goes in once). */
export const otherFeesCounted = (key: string) => s().otherFees?.[key] !== undefined

const key = (p: PoolRec): PoolKey => keyOf(p.token, p.fee, p.tickSpacing)
const activePositions = () => s().positionOrder.map((id) => s().positions[id]).filter((p) => p.status === 'active')

/** The Ratchet Picks on this chain, as the hub last sent them (server/hub.ts). */
let picks: { at: number; list: PickFeed[] } = { at: 0, list: [] }
export function setPicks(list: PickFeed[]) {
  picks = { at: now(), list }
}
const PICKS_FRESH_MS = 6 * HOUR

/** Position NFTs held by the treasury for the dollar picks (server/agent/dollarPicks.ts): known to the
 *  books, so the check of the treasury's NFTs counts them. */
let otherNfts: () => string[] = () => []
export function setOtherNfts(read: () => string[]) {
  otherNfts = read
}

/** Treasury dollars outside the agent's own books: the wrapped coin and stablecoin in the wallet and the
 *  dollar picks. New-pool positions are sized on the whole treasury (rules.ts capacityFor). */
let otherEquity: () => number = () => 0
export function setOtherEquity(read: () => number) {
  otherEquity = read
}

/** Native coin in the wallet that another book keeps (agent-managed own liquidity's spare coins beside
 *  its ranges, server/ownlp/manager.ts): not idle, so no new entry or burn set-aside takes it. */
let reservedNative: () => bigint = () => 0n
export function setReservedNative(read: () => bigint) {
  reservedNative = read
}
/** Native coin books other than the agent's and own liquidity's keep in the wallet (the pool arbitrage,
 *  the dollar picks, the $RATCHET market making): pickAdd and the bridge of the fee vault never take it.
 *  Set by the worker. */
let nativeHeld: () => bigint = () => 0n
export function setNativeHeld(read: () => bigint) {
  nativeHeld = read
}
/** Raw stablecoin the other books keep in the wallet (the dollar picks' open positions, the pool
 *  arbitrage, own liquidity, the $RATCHET market making), set by the worker. */
let otherStableKept: () => bigint = () => 0n
export function setStableKept(read: () => bigint) {
  otherStableKept = read
}
/** Raw stablecoin no move of the treasury's dollars may take: every other book's (setStableKept) and what
 *  the agent's own positions keep beside their ranges (heldBeside). The one reading of it: the burn-all
 *  changes the dollar picks' fees into the native coin only out of the rest (changePicksDue, and the
 *  worker's count of what it can move), and bridgeCapital moves only the rest less those fees
 *  (picksDueStableRaw). */
export const stableKept = () => otherStableKept() + heldBeside(ADDR.stable)
/** Raw stablecoin of the dollar picks' fees owed to the burn and not changed into it yet: the burn's, so
 *  capital the owners move never takes it. Live only. */
function picksDueStableRaw() {
  if (!isLive()) return 0n
  const b = propBooks().find((x) => x.source === 'picks')
  if (!b) return 0n
  const due = profitDue(b, s().propGiven?.picks)
  return due > 0 ? BigInt(Math.ceil(due * 10 ** NET.usd.stableDecimals)) : 0n
}
/** Native coin (wei) taken out of the fee vault for a send whose outcome is not known yet (a buyback, a
 *  bridge deposit still 'sending'): it may still be in the wallet, and goes back to the vault if it never
 *  left, so nothing else may spend it meanwhile. */
function feesInFlightWei() {
  const st = s()
  let w = 0n
  for (const x of st.sends ?? []) w += BigInt(x.wei || '0')
  for (const b of st.bridges ?? []) if (b.status === 'sending') w += BigInt(b.sentWei || '0')
  return w
}
/** Native coin (wei) the agent's own live positions keep in the wallet beside their ranges: what a
 *  mint handed back, which goes back in at the next re-centre. With it, the native coin the owners are
 *  moving in for a pick (capitalHolds), held from every book until pickAdd puts it in. */
function spareNativeWei() {
  let w = capitalInWei()
  for (const p of activePositions()) if (p.spareEth) w += BigInt(p.spareEth)
  return w
}
const capitalInWei = () => (isLive() ? holdsWei(s().capitalHolds) : 0n)
/** Native coin (wei) that came into the wallet as a book's fees (the $RATCHET market making's
 *  unwrapped ETH) and is not set aside in the vault yet: the burn's from the moment it arrives, so no
 *  entry, pick or other book spends it while it waits for the hourly booking, and the treasury's value
 *  leaves it out (it shows in what waits to be burned). */
export function unbookedFeeWei() {
  if (!isLive()) return 0n
  let w = 0n
  for (const b of propBooks()) {
    if (b.feeWei === undefined) continue
    const g = s().propGiven?.[b.source]
    const left = b.feeWei - givenWeiOf(g && g.startedAt === b.startedAt ? g : undefined, b.realizedUsd, b.feeWei)
    if (left > 0n) w += left
  }
  return w
}
/** The native coin other books keep in the wallet (and the agent's positions beside their ranges, and
 *  fees waiting to be set aside), for the dollar picks' sizing and the other books' openings. */
export const otherNativeReserved = () => reservedNative() + spareNativeWei() + unbookedFeeWei() + expectedWei()
/** Robinhood Chain: native coin on its way from Elysium's fee vault through Relay and not credited yet
 *  (what Relay quoted). It is the burn's from the deposit on: kept out of every book's reach until the
 *  credit moves it into the vault (creditBridge). */
export function expectedWei() {
  let w = 0n
  for (const e of Object.values(s().bridgesExpected ?? {})) {
    try { w += BigInt(e.quotedOutWei) } catch {}
  }
  return w
}

/** Raw coins of `token` (the zero address: the native coin) that the agent keeps in the wallet for its
 *  positions: spare and fee tokens beside their ranges, tokens an exit could not sell yet, the native
 *  coin a mint handed back, and native coin that came in as fees and waits to be set aside. Another
 *  book must not spend them. */
export function heldBeside(token: string) {
  const t = token.toLowerCase()
  if (t === ETH.toLowerCase()) return spareNativeWei() + unbookedFeeWei() + expectedWei()
  let w = 0n
  for (const p of activePositions()) if (p.token.toLowerCase() === t) w += BigInt(p.spareTokens) + BigInt(p.feeTokens)
  for (const [id, l] of Object.entries(s().leftovers ?? {})) if (s().pools[id]?.token.toLowerCase() === t) w += BigInt(l.amount)
  return w
}

/** Positions on this chain beside the agent's own (the dollar picks, the $RATCHET market making, live
 *  own liquidity) and on the other chains, whose fees feed the buyback: its "positions" count. */
let otherSources: () => number = () => 0
export function setBuybackSources(read: () => number) {
  otherSources = read
}

/** The prop AMM books on this chain, as the worker reads them (server/worker.ts). */
let propBooks: () => PropBook[] = () => []
export function setPropBooks(read: () => PropBook[]) {
  propBooks = read
}
/** Smaller amounts of new prop AMM profit wait for the next hour. */
const PROP_MIN_USD = 0.25
/** A book with no open position books what remains down to this. */
const IDLE_MIN_USD = 0.01
/** Fees that came into the wallet as native coin are set aside even from the gas reserve, down to this
 *  share of it: the hard floor every book leaves for gas. */
const FEE_FLOOR_SHARE = 0.25
export const feeFloorWei = () => toWei(CONFIG.gasReserveEth * FEE_FLOOR_SHARE)
const picksFresh = () => now() - picks.at < PICKS_FRESH_MS
/** After a failed pick entry, wait this long before trying that pool again. */
const pickRetry = new Map<string, number>()

/** ETH the agent may still put to work: wallet (or paper) balance minus fees owed to the buyback, the gas
 *  reserve, the native coin other books keep in the wallet, the positions' spare native coin and native
 *  coin that came in as fees and is not set aside yet. */
function idleWei() {
  const st = s()
  const bal = isLive() ? agent.walletWei - toWei(CONFIG.gasReserveEth) - reservedNative() - spareNativeWei() - unbookedFeeWei() - expectedWei() : BigInt(st.paperEth)
  const r = bal - BigInt(st.feeEth)
  return r > 0n ? r : 0n
}

// ---------------------------------------------------------------- startup

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** The node answered and said it does not offer the method: waiting will not help. */
const unsupported = (e: unknown) =>
  (e instanceof BaseError && Boolean(e.walk((x) => x instanceof MethodNotFoundRpcError || x instanceof MethodNotSupportedRpcError))) ||
  /method not found|not supported|does not exist|is not available|unknown method|not whitelisted/i.test(errText(e))

/** Live mode only starts with the right key, on the right chain, with an RPC that can simulate.
 *  An RPC that is down or slow at boot is waited for (it is not a reason to leave live mode):
 *  only a wrong key, a wrong chain or a node without eth_simulateV1 blocks live. */
async function liveGuards() {
  if (!treasury) return blockLive('AGENT_MODE=live but TREASURY_PRIVATE_KEY is missing or invalid')
  if (CONFIG.treasuryAddress && treasury.address.toLowerCase() !== CONFIG.treasuryAddress.toLowerCase())
    return blockLive(`the private key is for ${treasury.address}, not TREASURY_ADDRESS ${CONFIG.treasuryAddress}`)
  for (let i = 0; !agent.stopping; i++) {
    try {
      const id = await pub.getChainId()
      if (id !== NET.id) return blockLive(`the RPC is on chain ${id}, not ${NET.name} (${NET.id})`)
      const r = await simulate(treasury.address, [ethBalanceCall(treasury.address)])
      if (!r[0]) throw new Error('the probe returned no result')
      if (!r[0].status) return blockLive(`the RPC simulated a balance read and it failed: ${r[0].error ?? 'no reason given'}`)
      return
    } catch (e) {
      if (unsupported(e)) return blockLive(`the RPC cannot simulate transactions (eth_simulateV1): ${errText(e).slice(0, 160)}`)
      const wait = Math.min(60_000, 5_000 * 2 ** Math.min(i, 4))
      agent.status = 'waiting for the RPC'
      console.error(`[agent] the RPC did not answer at startup (${errText(e).slice(0, 160)}); trying again in ${wait / 1000}s`)
      await sleep(wait)
    }
  }
}

export async function startAgent() {
  if (CONFIG.live) await liveGuards()
  if (agent.stopping) return
  const mode = isLive() ? 'live' : 'paper'
  const who = actor().toLowerCase()
  const old = s()
  if (CONFIG.live && liveBlocked() && old.mode === 'live') {
    // Live was asked for and these are live books, but live cannot start. Paper mode would archive
    // them and forget the open positions, so hold still: no trading, books untouched, until fixed.
    agent.halted = liveBlocked()!
    agent.status = 'halted'
    old.lastError = `Live mode could not start: ${agent.halted}. The live books are kept and the agent does not trade until this is fixed and the server restarts.`
    console.error(`[agent] halted: ${agent.halted}`)
    saveState(old)
    agent.lastTickAt = now()
    return
  }
  const openLive = old.mode === 'live' ? old.positionOrder.map((id) => old.positions[id]).filter((p) => p && p.status === 'active' && !p.paper) : []
  if (!CONFIG.live && openLive.length) {
    // AGENT_MODE is not live, but the saved books are live and hold open positions. Paper books would
    // archive them: no stop would ever run on them again, not even once live is back. Hold still with
    // the books untouched; the worker names the positions left without a stop in /api/health.
    const n = openLive.length
    agent.halted = `AGENT_MODE is not live and the live books hold ${n} open position${n > 1 ? 's' : ''} (${openLive.map((p) => `${p.pick?.pair ?? p.symbol} ${p.id}`).join(', ')})`
    agent.status = 'halted'
    old.lastError = `${agent.halted}: nothing can be sent, so no stop runs on ${n > 1 ? 'them' : 'it'}. The live books are kept; set AGENT_MODE=live to manage ${n > 1 ? 'them' : 'it'} again.`
    console.error(`[agent] halted: ${agent.halted}`)
    saveState(old)
    agent.lastTickAt = now()
    return
  }
  if ((old.mode && old.mode !== mode) || (old.wallet && old.wallet !== who)) {
    // New mode or wallet: archive the old books and start clean, so paper positions,
    // paper fees and the paper principal never reach a live wallet.
    archiveState(`${old.mode ?? 'old'}-${Date.now()}`)
    const fresh = freshState()
    fresh.rugList = old.rugList ?? []
    fresh.ethUsd = old.ethUsd
    agent.s = fresh
    event({ kind: 'reject', title: `Started ${mode} books`, detail: `Switched from ${old.mode ?? 'earlier'} books (${old.wallet ?? 'unknown wallet'}) to ${mode} for ${actor()}. The old history is archived on the server.` })
    console.log(`[agent] mode or wallet changed (${old.mode}/${old.wallet} -> ${mode}/${who}): old state archived, new books started`)
  }
  const st = s()
  st.mode = mode
  st.wallet = who
  st.paused = st.paused || CONFIG.pausedAtBoot
  if (isLive()) restoreUnsettled(st.unsettled)
  settled.notify = (u, outcome) => {
    const what = {
      landed: 'landed late. Its effect is on chain but was not booked; check the wallet against the books.',
      reverted: 'reverted on chain; nothing changed but gas.',
      replaced: 'was replaced by another transaction with the same nonce; it will not land.',
      dropped: 'was dropped by the network; it will not land.',
    }[outcome]
    event({ kind: 'reject', title: `Unsettled transaction ${outcome}`, detail: `${u.label} (${u.hash}) ${what}`, tx: u.hash })
  }
  await startCursor(st)
  agent.status = mode
  console.log(`[agent] ${agent.status} mode as ${actor()} · caps $${CONFIG.maxTotalUsd} total / $${CONFIG.maxPositionUsd} per position · RATCHET ${CONFIG.ratchetAddress ?? 'not set'}`)
  if (liveBlocked()) console.error(`[agent] live mode refused, running in paper mode: ${liveBlocked()}`)
  saveState(st)
  const loop = () => void tick()
  loop()
  agent.timer = setInterval(loop, CONFIG.tickMs)
}

async function tick() {
  if (agent.busy || agent.stopping) return
  agent.busy = true
  const t0 = now()
  const st = s()
  try {
    if (st.cycle % 4 === 0 || !st.ethUsd) await refreshEthUsd(st)
    if (!st.ethUsd) throw new Error(`waiting for the ${NET.native}/USD price`)
    agent.walletWei = await walletEth()
    initBooks()
    // catch up in slices; a long backfill spreads over several ticks
    for (let i = 0; i < 8 && !agent.stopping; i++) {
      const t1 = now()
      const r = await ingest(st, now())
      if (r.behind > 2_000) console.log(`[agent] catching up: ${r.blocks} blocks, ${r.logs} logs in ${now() - t1}ms, ${r.behind} blocks behind`)
      if (r.behind < 200) break
    }
    flagRugs()
    const steps: (() => Promise<unknown>)[] = [
      // sends of the burn's money left open by a restart, and bridges on their way
      async () => { if (st.sends?.length) await resolveSends() },
      async () => { if ((st.bridges ?? []).some((b) => b.status === 'sending' || b.status === 'sent')) await resolveBridges() },
      async () => { if (!reconciled || st.cycle % 30 === 0 || st.reconcile) { await reconcile(); reconciled = true } },
      recoverRefunds,
      managePositions,
      sweepLeftovers,
      async () => { if (!st.paused && !st.reconcile) await enterPicks() },
      async () => { if (!st.paused && !st.reconcile) await evaluatePools() },
      () => maybeCollect(),
      () => maybeBookPropProfit(),
      maybeBuyback,
      async () => { if (st.cycle % 20 === 0) await refreshRatchet() },
      capitalDue,
    ]
    for (const step of steps) {
      if (agent.stopping) return
      await step()
    }
    st.cycle++
    st.lastError = undefined
  } catch (e) {
    st.lastError = (e as Error).message.split('\n')[0].slice(0, 300)
    console.error('[agent] tick error:', st.lastError)
  } finally {
    agent.lastTickAt = now()
    agent.lastTickMs = agent.lastTickAt - t0
    agent.busy = false
    st.unsettled = unsettledTxs()
    try { saveState(st) } catch (e) { console.error('[agent] save failed', (e as Error).message) }
  }
}

/** Shutdown: start no new tick, let a running one finish its step (a send waits for its receipt),
 *  then save. Gives up after `ms`; the hub and Railway allow a little more than that. */
export async function stopAgent(ms: number) {
  agent.stopping = true
  if (agent.timer) clearInterval(agent.timer)
  agent.timer = undefined
  const until = now() + ms
  while (agent.busy && now() < until) await sleep(200)
  if (agent.busy) console.error(`[agent] shutdown: a tick was still running after ${ms / 1000}s`)
  else console.log('[agent] shutdown: no tick running, books saved')
  s().unsettled = unsettledTxs()
  try { saveState(s()) } catch (e) { console.error('[agent] save failed', (e as Error).message) }
}

function initBooks() {
  const st = s()
  if (!isLive() && st.paperEth === '0') {
    // Paper treasury: the real wallet balance if there is one, else enough to fill the caps.
    const w = agent.walletWei > 0n ? agent.walletWei : toWei((CONFIG.maxTotalUsd * 1.25) / st.ethUsd)
    st.paperEth = w.toString()
  }
  if (!st.startUsd) {
    const fromEnv = CONFIG.startUsd
    const bal = isLive() ? agent.walletWei : BigInt(st.paperEth)
    if (fromEnv > 0) st.startUsd = fromEnv
    else if (bal > 0n) st.startUsd = eth(bal) * st.ethUsd
  }
}

// ---------------------------------------------------------------- discovery and decisions

function flagRugs() {
  const st = s()
  for (const p of Object.values(st.pools)) {
    // a pick is an established pool: its liquidity before we started watching is unknown
    if (p.rugged || p.pick) continue
    if (isDrained(p)) {
      p.rugged = true
      if (p.creator && !st.rugList.includes(p.creator.toLowerCase())) st.rugList.push(p.creator.toLowerCase())
    }
  }
}

function signalsOf(p: PoolRec, t: number): Signals {
  const st = s()
  const w = windowStats(p, t)
  const c = p.checks
  return {
    ageH: (t - p.createdAt) / HOUR,
    liquidityUsd: activeLiquidityEth(p) * st.ethUsd,
    volume24h: w.vEth * st.ethUsd,
    holders: c?.holders ?? 0,
    holderGrowth: c?.holderGrowth ?? 0,
    top10: c?.top10 ?? 1,
    buyers24h: c?.buyers24h ?? w.buys,
    sellers24h: c?.sellers24h ?? w.swaps - w.buys,
    mentions24h: 0,
    vol: dailyVol(p, t) ?? 0.8,
    taxPct: c?.taxPct ?? 0,
    routed: {},
  }
}

function gatesOf(p: PoolRec): Gates {
  const c = p.checks
  return {
    verified: Boolean(c?.codeClean),
    noMint: Boolean(c?.noMint),
    canSell: Boolean(c?.canSell),
    lowTax: (c?.taxPct ?? 100) <= POLICY.maxTaxPct,
    lpSafe: Boolean(c?.lpSafe) && !p.rugged,
    deployerClean: !s().rugList.includes((p.creator || '').toLowerCase()),
  }
}

type Verdict = 'gate' | 'score' | 'liquidity' | 'capacity'

function reject(p: PoolRec, why: Verdict, reason: string, t: number) {
  const st = s()
  const first = !p.verdict
  p.verdict = 'rejected'
  p.reason = reason
  if (!first) return
  p.firstVerdictAt = t
  if (why === 'gate') st.counters.rejectedByGate++
  else if (why === 'score') st.counters.rejectedByScore++
  else if (why === 'liquidity') st.counters.rejectedByLiquidity++
  else st.counters.rejectedByCapacity++
  event({ kind: 'reject', title: `Passed on ${p.symbol}`, detail: reason, tokenId: p.id }, t)
}

const plannedSize = (score: number, launch: boolean) => plannedSizeUsd(score, launch, CONFIG.maxPositionUsd)

function capacity(wanted: number, kind: 'newPool' | 'pick'): { size: number; why?: string } {
  const act = activePositions()
  const deployedUsd = act.reduce((a, p) => a + p.depositedUsd, 0)
  const idleUsd = eth(idleWei()) * s().ethUsd
  let other = 0
  try {
    other = Math.max(0, otherEquity() || 0)
  } catch {}
  return capacityFor({
    wanted,
    openPositions: act.length,
    deployedUsd,
    idleUsd,
    maxTotalUsd: CONFIG.maxTotalUsd,
    maxPositionUsd: CONFIG.maxPositionUsd,
    minPositionUsd: CONFIG.minPositionUsd,
    native: NET.native,
    kind,
    equityUsd: idleUsd + deployedUsd + other,
    newPoolDeployedUsd: act.filter((p) => !p.pick).reduce((a, p) => a + p.depositedUsd, 0),
  })
}

async function evaluatePools() {
  const st = s()
  const t = now()
  let deep = 0
  const due = Object.values(st.pools)
    .filter((p) => p.status === 'watch' && t - p.createdAt >= POLICY.observeMinutes * 60_000)
    .filter((p) => !p.evaluatedAt || (p.verdict === 'rejected' && t - p.evaluatedAt >= REEVAL_MS && t - p.createdAt < DAY))
    .sort((a, b) => (a.evaluatedAt ?? 0) - (b.evaluatedAt ?? 0))
  for (const p of due) {
    if (deep >= DEEP_PER_TICK) break
    p.evaluations++
    p.evaluatedAt = t
    const sl = await slot0(p.id).catch(() => undefined)
    if (sl) {
      p.sqrtP = sl.sqrtP.toString()
      p.tick = sl.tick
      p.liquidity = sl.liquidity.toString()
      p.price = priceFromSqrt(sl.sqrtP, p.decimals)
    }
    if (p.rugged) { reject(p, 'gate', 'Launch liquidity was pulled from the pool.', t); p.status = 'dropped'; continue }
    const sig = signalsOf(p, t)
    p.signals = sig
    if (sig.liquidityUsd < POLICY.minLiquidityUsd) { reject(p, 'liquidity', `Liquidity $${Math.round(sig.liquidityUsd).toLocaleString('en-US')} is under the $${POLICY.minLiquidityUsd.toLocaleString('en-US')} floor.`, t); continue }
    const w = windowStats(p, t)
    if (w.swaps < 25 || sig.volume24h < 3_000) { reject(p, 'liquidity', `Too little trading so far: ${w.swaps} swaps, $${Math.round(sig.volume24h).toLocaleString('en-US')} volume.`, t); continue }
    if (!p.checks || t - p.checks.at > CHECKS_TTL) {
      deep++
      const t1 = now()
      p.checks = await runChecks(p, key(p), t, treasury?.address)
      console.log(`[agent] checked ${p.symbol} in ${now() - t1}ms: sell ${p.checks.canSell ? 'ok' : 'FAIL'}, tax ${p.checks.taxPct.toFixed(2)}%, lp ${p.checks.lpSafe ? 'locked' : 'pullable'}, holders ${p.checks.holders}`)
    }
    const signals = signalsOf(p, t)
    const launch = signals.ageH <= POLICY.upOnlyMaxAgeH
    const gates = gatesOf(p)
    const size0 = plannedSize(80, launch)
    const factors = scoreFactors(signals, size0)
    const score = totalScore(factors)
    Object.assign(p, { signals, gates, factors, score })
    const failed = checkGates(gates)
    if (failed.length) { reject(p, 'gate', `Failed: ${failed.map((g) => g.label.toLowerCase()).join(', ')}.${p.checks?.notes.length ? ' ' + p.checks.notes.slice(0, 3).join('; ') + '.' : ''}`, t); continue }
    if (score < POLICY.enterScore) { reject(p, 'score', `Score ${score} is under the ${POLICY.enterScore} needed to enter.`, t); continue }
    const upOnly = launch && score >= POLICY.upOnlyMinScore
    if (!upOnly && !CONFIG.enableRange) { reject(p, 'score', 'Qualified for a two-sided range, which is switched off.', t); continue }
    const cap = capacity(plannedSize(score, upOnly), 'newPool')
    if (!cap.size) { reject(p, 'capacity', `Qualified (score ${score}) but ${cap.why}.`, t); continue }
    const vol = signals.vol
    const plan = upOnly
      ? { strategy: 'up-only launch range', sizeUsd: Math.round(cap.size), rungs: POLICY.upOnlyRungs, fromPct: POLICY.upOnlyStartPct, toPct: upOnlyTopPct(vol) }
      : { strategy: 'two-sided range', sizeUsd: Math.round(cap.size), halfWidthPct: Math.round(rangeHalfWidth(vol) * 100) }
    let thesis = upOnly
      ? `Launch entry: bought ${p.symbol} and laid it out in ${POLICY.upOnlyRungs} rungs from +${POLICY.upOnlyStartPct}% to +${upOnlyTopPct(vol)}%; each rung turns into ${NET.native} as the price climbs through it.`
      : `Two-sided range of ±${Math.round(rangeHalfWidth(vol) * 100)}% around the price, sized for score ${score}.`
    if (CONFIG.review) {
      try {
        const r = await reviewEntry({ token: { symbol: p.symbol, name: p.name, address: p.token }, pool: { fee: '1%', ageHours: +signals.ageH.toFixed(2) }, signals: { ...signals, routed: undefined }, checks: p.checks, score, factors, plan })
        p.review = r
        if (!r.approve) { reject(p, 'gate', `Vetoed by review: ${r.concerns}`, t); continue }
        if (r.thesis) thesis = r.thesis
      } catch (e) {
        p.reason = 'Qualified; waiting for the review to answer: ' + (e as Error).message.slice(0, 120)
        p.evaluatedAt = t - REEVAL_MS + 5 * 60_000
        continue
      }
    }
    await enter(p, upOnly ? 'upOnly' : 'range', cap.size, score, thesis, t)
  }
}

async function enter(p: PoolRec, strategy: 'upOnly' | 'range', sizeUsd: number, score: number, thesis: string, t: number) {
  const st = s()
  const vol = p.signals?.vol ?? 0.8
  const ethIn = toWei(sizeUsd / st.ethUsd)
  const o = strategy === 'upOnly'
    ? await openUpOnly(p.id, key(p), p.decimals, ethIn, { startPct: POLICY.upOnlyStartPct, topPct: upOnlyTopPct(vol), rungs: POLICY.upOnlyRungs, maxImpactPct: POLICY.upOnlyMaxImpactPct }, BigInt(st.paperEth)).catch((e: Error) => ({ ok: false as const, error: e.message.split('\n')[0], hashes: [] as string[] }))
    : await openRange(p.id, key(p), p.decimals, ethIn, rangeHalfWidth(vol), BigInt(st.paperEth)).catch((e: Error) => ({ ok: false as const, error: e.message.split('\n')[0], hashes: [] as string[] }))
  if (!o.ok || !('nfts' in o)) {
    p.reason = `Entry failed: ${o.error}`
    p.evaluatedAt = t
    event({ kind: 'reject', title: `Entry into ${p.symbol} failed`, detail: o.error ?? 'unknown error', tokenId: p.id }, t)
    if (isLive()) await sweepToken(p)
    return
  }
  const spentEth = eth(putIn(o))
  const pos = bookOpen(p, o, strategy, score, thesis, t, strategy === 'upOnly' ? `Bought ${fmt(units(o.tokensBought, p.decimals))} ${p.symbol} for ${usd(spentEth * st.ethUsd)} and placed ${o.nfts.length} rungs.` : `Opened a two-sided range with ${usd(spentEth * st.ethUsd)}.`)
  event({ kind: strategy === 'upOnly' ? 'launch' : 'enter', title: `${strategy === 'upOnly' ? 'Launch position' : 'Entered'} ${p.symbol}`, detail: `${usd(sizeUsd)} · score ${score}${pos.paper ? ' · paper' : ''}`, tokenId: p.id, positionId: pos.id, tx: o.hashes[0] }, t)
}

/** Native coin a mint handed back that the position keeps beside its range: live only (a paper book's
 *  rest simply stays in its paper balance). */
const spareOf = (o: Opened) => (isLive() && o.ethSpare > 0n ? o.ethSpare : 0n)
/** What an opening took from the treasury's free native coin: what it spent and what it keeps beside. */
const putIn = (o: Opened) => o.ethSpent + spareOf(o)

/** Write down a position the trader just opened, and mark its pool entered. */
function bookOpen(p: PoolRec, o: Opened, strategy: 'upOnly' | 'range', score: number, thesis: string, t: number, openText: string): PosRec {
  const st = s()
  const id = `p${++st.seq}`
  const spentEth = eth(putIn(o))
  const spare = o.tokensBought - o.tokensInLp
  const pos: PosRec = {
    id, poolId: p.id, token: p.token, symbol: p.symbol, decimals: p.decimals, strategy, status: 'active', paper: !isLive(),
    openedAt: t, nfts: o.nfts, entryPriceEth: o.priceEth, ethUsdAtEntry: st.ethUsd,
    depositedEth: spentEth, depositedUsd: spentEth * st.ethUsd,
    base: { tokens: units(o.tokensInLp, p.decimals), eth: eth(o.ethInLp) },
    // what it held once in place: every token bought and the native coin not swapped, in the range or beside it
    hold: { tokens: units(o.tokensBought, p.decimals), eth: eth(o.ethInLp + spareOf(o)) },
    realizedEth: 0, realizedUsd: 0, collectedUsd: 0, collectedEth: 0, feeTokens: '0', spareTokens: (spare > 0n ? spare : 0n).toString(),
    spareEth: spareOf(o).toString(),
    pendingUsd: 0, feesUsd: 0, scoreAtEntry: score, score, thesis, lastReview: t, rebalances: 0,
    events: [{ t, kind: 'open', text: openText, tx: o.hashes[0] }],
    txs: o.hashes,
  }
  if (!isLive()) st.paperEth = (BigInt(st.paperEth) - o.ethSpent).toString()
  st.positions[id] = pos
  st.positionOrder.push(id)
  p.status = 'entered'
  p.positionId = id
  if (!p.verdict) p.firstVerdictAt = t
  p.verdict = 'entered'
  p.reason = thesis
  return pos
}

/** After a failed live entry, sell back whatever token the buy left in the wallet. */
async function sweepToken(p: PoolRec) {
  const bal = await pub.readContract({ address: p.token, abi: erc20Abi, functionName: 'balanceOf', args: [actor()] }).catch(() => 0n)
  if (bal > 0n) await sellBack(p, bal)
}

/** Sell back tokens a failed entry bought; what does not sell now is retried by sweepLeftovers. */
async function sellBack(p: PoolRec, amount: bigint) {
  const r = await sellTokens(key(p), amount, BigInt(s().paperEth)).catch((e: Error) => ({ ok: false as const, error: errText(e) }))
  if (!r.ok) addLeftover(p, amount, 0, now(), r.error)
}

function addLeftover(p: PoolRec, amount: bigint, feeShare: number, t: number, error?: string, positionId?: string) {
  const st = s()
  st.leftovers ??= {}
  const had = st.leftovers[p.id]
  st.leftovers[p.id] = {
    amount: ((had ? BigInt(had.amount) : 0n) + amount).toString(),
    feeShare: had ? Math.min(had.feeShare, feeShare) : feeShare,
    positionId: positionId ?? had?.positionId,
    since: had?.since ?? t,
    tries: had?.tries ?? 0,
    nextAt: t + LEFTOVER_FIRST_WAIT,
    lastError: error,
  }
  st.pools[p.id] ??= p
}

const LEFTOVER_FIRST_WAIT = 5 * 60_000
const LEFTOVER_MAX_WAIT = 12 * HOUR
/** After this many failed tries the operator is told once; the agent keeps trying twice a day. */
const LEFTOVER_WARN_TRIES = 8

/** Retry the sale of every leftover that is due. Live, the wallet balance caps each sale. */
async function sweepLeftovers() {
  const st = s()
  const t = now()
  for (const [id, l] of Object.entries(st.leftovers ?? {})) {
    if (agent.stopping) return
    if (l.nextAt > t) continue
    const p = st.pools[id]
    if (!p) { delete st.leftovers![id]; continue }
    const sold = await sellTokens(key(p), BigInt(l.amount), BigInt(st.paperEth)).catch((e: Error) => ({ ok: false as const, error: errText(e), eth: 0n, hashes: [] as string[] }))
    if (sold.ok) {
      delete st.leftovers![id]
      const feePart = toWei(eth(sold.eth) * l.feeShare)
      st.feeEth = (BigInt(st.feeEth) + feePart).toString()
      if (!isLive()) st.paperEth = (BigInt(st.paperEth) + sold.eth).toString()
      const principal = eth(sold.eth) - eth(feePart)
      const pos = l.positionId ? st.positions[l.positionId] : undefined
      if (pos) {
        pos.spareTokens = '0'
        pos.exitValueEth = (pos.exitValueEth ?? 0) + principal
        pos.exitValueUsd = (pos.exitValueEth ?? 0) * st.ethUsd
        pos.txs.push(...sold.hashes)
        pos.events.push({ t, kind: 'exit', text: `Sold the tokens left from the exit for ${usd(eth(sold.eth) * st.ethUsd)}.`, tx: sold.hashes[0] })
      }
      event({ kind: 'exit', title: `Sold leftover ${p.symbol}`, detail: `${usd(eth(sold.eth) * st.ethUsd)} after ${l.tries + 1} ${l.tries ? 'tries' : 'try'}.`, tokenId: p.id, positionId: pos?.id, tx: sold.hashes[0] }, t)
      continue
    }
    l.tries++
    l.lastError = sold.error
    l.nextAt = t + Math.min(LEFTOVER_MAX_WAIT, LEFTOVER_FIRST_WAIT * 2 ** l.tries)
    if (l.tries === LEFTOVER_WARN_TRIES)
      event({ kind: 'reject', title: `${p.symbol} tokens still unsold`, detail: `${LEFTOVER_WARN_TRIES} sales failed (${sold.error ?? 'no reason'}). The agent keeps trying twice a day; the operator may need to sell them by hand.`, tokenId: p.id }, t)
  }
}

const fmt = (x: number) => (x >= 1e9 ? (x / 1e9).toFixed(2) + 'B' : x >= 1e6 ? (x / 1e6).toFixed(2) + 'M' : x >= 1e3 ? (x / 1e3).toFixed(1) + 'K' : x.toFixed(2))

// ---------------------------------------------------------------- managing positions

async function managePositions() {
  const st = s()
  const t = now()
  for (const pos of activePositions()) {
    const p = st.pools[pos.poolId]
    if (!p) continue
    try {
      const sl = await slot0(p.id)
      p.sqrtP = sl.sqrtP.toString()
      p.tick = sl.tick
      p.liquidity = sl.liquidity.toString()
      p.price = priceFromSqrt(sl.sqrtP, p.decimals)
      await refreshFees(pos, p, t)
      if (pos.pick) {
        await reviewPick(pos, p, t)
        continue
      }
      if (t - pos.lastReview > REEVAL_MS) {
        pos.lastReview = t
        const sig = signalsOf(p, t)
        p.signals = sig
        p.factors = scoreFactors(sig, pos.depositedUsd)
        p.score = totalScore(p.factors)
        pos.score = p.score
      }
      await reviewExits(pos, p, t)
    } catch (e) {
      console.error(`[agent] position ${pos.id}:`, (e as Error).message.split('\n')[0])
    }
  }
}

async function refreshFees(pos: PosRec, p: PoolRec, t: number) {
  const st = s()
  const owed = await owedFees(p.id, pos.nfts)
  const f0 = owed.reduce((a, x) => a + x[0], 0n)
  const f1 = owed.reduce((a, x) => a + x[1], 0n)
  pos.pendingUsd = (eth(f0) + units(f1, p.decimals) * p.price) * st.ethUsd
  const total = pos.collectedUsd + pos.pendingUsd
  if (total > pos.feesUsd) addFeeHour(t, total - pos.feesUsd)
  pos.feesUsd = Math.max(pos.feesUsd, total)
}

/** The position's principal now: its ranges at the pool's price and the coins it keeps beside them
 *  (spare tokens, and the native coin a mint handed back). Fees are counted apart. */
function valueUsd(pos: PosRec, p: PoolRec) {
  const sp = BigInt(p.sqrtP)
  let e = eth(pos.spareEth ?? '0')
  let tok = units(BigInt(pos.spareTokens), p.decimals)
  for (const n of pos.nfts) {
    if (n.filledAt !== undefined) continue
    const a = amountsFor(sp, n.tickLower, n.tickUpper, BigInt(n.liquidity))
    e += eth(a[0])
    tok += units(a[1], p.decimals)
  }
  return (e + tok * p.price) * s().ethUsd
}

async function reviewExits(pos: PosRec, p: PoolRec, t: number) {
  const st = s()
  // up-only: withdraw every rung the price has cleared (all ETH: pool tick below the rung's lower tick)
  if (pos.strategy === 'upOnly') {
    for (const n of pos.nfts) {
      if (n.filledAt === undefined && p.tick < n.tickLower) await fillRung(pos, p, pos.nfts.indexOf(n), t)
    }
    if (pos.nfts.every((n) => n.filledAt !== undefined)) return exit(pos, p, `All rungs filled: the position is fully in ${NET.native}.`, t)
    if (pos.nfts.every((n) => n.filledAt === undefined) && t - pos.openedAt > POLICY.upOnlyTimeoutH * HOUR && p.tick >= pos.nfts[0].tickUpper) {
      return exit(pos, p, `Timeout: the first rung was not reached in ${POLICY.upOnlyTimeoutH}h.`, t)
    }
  }
  const why = exitDecision(
    {
      rugged: Boolean(p.rugged),
      priceEth: p.price,
      entryPriceEth: pos.entryPriceEth,
      worthUsd: valueUsd(pos, p) + pos.realizedUsd + pos.feesUsd,
      depositedUsd: pos.depositedUsd,
      poolAgeH: (t - p.createdAt) / HOUR,
      score: pos.score,
      volume24hUsd: p.signals?.volume24h ?? 0,
      openedAt: pos.openedAt,
      feesUsd: pos.feesUsd,
    },
    t,
  )
  if (pos.strategy === 'upOnly') return why ? exit(pos, p, why.why, t, { stop: why.stop }) : undefined
  // a two-sided range: the rules' exits (the stop among them) before any re-centre (rules.ts rangeStep)
  const n = pos.nfts[0]
  const above = p.tick < n.tickLower
  const below = p.tick >= n.tickUpper
  if (above || below) {
    if (!pos.outSince || pos.outAbove !== above) { pos.outSince = t; pos.outAbove = above }
  } else pos.outSince = undefined
  const step = rangeStep({ exit: why, above, below, outForMs: pos.outSince ? t - pos.outSince : 0, paused: st.paused })
  if (step?.act === 'exit') return exit(pos, p, step.why, t, { stop: step.stop })
  if (step?.act === 'recentre') return rebalance(pos, p, t)
}

function bookFees(pos: PosRec, p: PoolRec, fee0: bigint, fee1: bigint) {
  const st = s()
  st.feeEth = (BigInt(st.feeEth) + fee0).toString()
  if (!isLive()) st.paperEth = (BigInt(st.paperEth) + fee0).toString()
  pos.feeTokens = (BigInt(pos.feeTokens) + fee1).toString()
  const usd = (eth(fee0) + units(fee1, p.decimals) * p.price) * st.ethUsd
  pos.collectedUsd += usd
  pos.collectedEth += eth(fee0) + units(fee1, p.decimals) * p.price
  pos.pendingUsd = 0
}

async function fillRung(pos: PosRec, p: PoolRec, i: number, t: number) {
  const st = s()
  const n = pos.nfts[i]
  const c = await closeNfts(p.id, key(p), [n], BigInt(st.paperEth))
  if (!c.ok) { pos.events.push({ t, kind: 'fill', text: `Rung ${i + 1} withdrawal failed: ${c.error}` }); return }
  n.filledAt = t
  n.outEth = eth(c.eth)
  n.outUsd = n.outEth * st.ethUsd
  pos.realizedEth += n.outEth
  pos.realizedUsd += n.outUsd
  if (!isLive()) st.paperEth = (BigInt(st.paperEth) + c.eth).toString()
  pos.spareTokens = (BigInt(pos.spareTokens) + c.tokens).toString()
  bookFees(pos, p, c.fee0, c.fee1)
  pos.txs.push(...c.hashes)
  pos.events.push({ t, kind: 'fill', text: `Rung ${i + 1} filled: withdrew ${usd(n.outUsd)}.`, tx: c.hashes[0] })
  event({ kind: 'fill', title: `${p.symbol} rung ${i + 1} filled`, detail: `${usd(n.outUsd)} back to the treasury`, tokenId: p.id, positionId: pos.id, tx: c.hashes[0] }, t)
}

async function exit(pos: PosRec, p: PoolRec, reason: string, t: number, opts: { rebalance?: boolean; stop?: boolean } = {}) {
  const st = s()
  const active = pos.nfts.filter((n) => n.filledAt === undefined)
  // nothing left in the pool (every rung filled): no burn to send, only tokens to sell
  const c = active.length ? await closeNfts(p.id, key(p), active, BigInt(st.paperEth)) : { ok: true, error: undefined, eth: 0n, tokens: 0n, fee0: 0n, fee1: 0n, hashes: [] as string[] }
  if (!c.ok) {
    pos.events.push({ t, kind: 'exit', text: `Exit failed, will retry: ${c.error}` })
    return
  }
  // the NFTs are burned: never treat them as open again, whatever happens below
  for (const n of active) n.filledAt = t
  pos.txs.push(...c.hashes)
  bookFees(pos, p, c.fee0, c.fee1)
  if (!isLive()) st.paperEth = (BigInt(st.paperEth) + c.eth).toString()
  const feeTok = BigInt(pos.feeTokens)
  const tokens = c.tokens + BigInt(pos.spareTokens) + feeTok
  const sold = tokens > 0n
    ? await sellTokens(key(p), tokens, BigInt(st.paperEth)).catch((e: Error) => ({ ok: false as const, error: errText(e), eth: 0n, hashes: [] as string[] }))
    : { ok: true as const, error: undefined, eth: 0n, hashes: [] as string[] }
  const soldEth = sold.ok ? sold.eth : 0n
  const feeShare = tokens > 0n ? Number(feeTok) / Number(tokens) : 0
  const feePart = toWei(eth(soldEth) * feeShare)
  st.feeEth = (BigInt(st.feeEth) + feePart).toString()
  if (!isLive()) st.paperEth = (BigInt(st.paperEth) + soldEth).toString()
  // the native coin the position kept beside its range is back in the treasury's hands with the rest
  const principalEth = eth(c.eth) + eth(soldEth) - eth(feePart) + eth(pos.spareEth ?? '0')
  pos.spareEth = '0'
  pos.feeTokens = '0'
  pos.spareTokens = sold.ok ? '0' : tokens.toString()
  pos.txs.push(...sold.hashes)
  if (opts.rebalance) return principalEth
  pos.status = 'exited'
  pos.closedAt = t
  pos.exitReason = reason + (sold.ok ? '' : ` Tokens could not be sold yet (${sold.error}); the agent keeps trying.`)
  if (!sold.ok && tokens > 0n) addLeftover(p, tokens, feeShare, t, sold.error, pos.id)
  pos.exitValueEth = principalEth
  pos.exitValueUsd = principalEth * st.ethUsd
  pos.pendingUsd = 0
  p.status = 'dropped'
  pos.events.push({ t, kind: 'exit', text: `${reason} Took out ${usd(principalEth * st.ethUsd)}.`, tx: c.hashes[0] ?? sold.hashes[0] })
  event({ kind: 'exit', title: `Exited ${p.symbol}`, detail: reason, tokenId: p.id, positionId: pos.id, tx: c.hashes[0] ?? sold.hashes[0] }, t)
  // a stop rule's exit of a live position also alerts the owners
  if (opts.stop && !pos.paper) {
    const pnl = principalEth * st.ethUsd + pos.realizedUsd - pos.depositedUsd
    stopAlert({ title: `Stop: exited ${pos.pick?.pair ?? p.symbol}`, detail: `${reason} Took out ${usd(principalEth * st.ethUsd)} of ${usd(pos.depositedUsd)} put in (${pnl >= 0 ? '+' : '−'}${usd(Math.abs(pnl))} before fees; ${usd(pos.feesUsd)} of fees earned).${sold.ok ? '' : ' Its tokens could not be sold yet; the agent keeps trying.'}`, tokenId: p.id, positionId: pos.id, tx: sold.hashes.at(-1) ?? c.hashes.at(-1) }, t)
  }
  return principalEth
}

/** Price ran above a two-sided range: close it and re-open around the new price with the same ETH. */
async function rebalance(pos: PosRec, p: PoolRec, t: number) {
  const st = s()
  const back = await exit(pos, p, 'Re-centring above the range.', t, { rebalance: true })
  if (back === undefined) return
  const vol = p.signals?.vol ?? 0.8
  const balance = () => pub.readContract({ address: p.token, abi: erc20Abi, functionName: 'balanceOf', args: [actor()] })
  const before = isLive() ? await balance().catch(() => undefined) : 0n
  const o = await openRange(p.id, key(p), p.decimals, toWei(back), rangeHalfWidth(vol), BigInt(st.paperEth)).catch((e: Error) => ({ ok: false as const, error: errText(e), hashes: [] as string[] }))
  if (!o.ok || !('nfts' in o)) {
    // tokens the exit could not sell, and whatever the failed re-open bought, go to the leftovers
    const spare = BigInt(pos.spareTokens)
    if (spare > 0n) addLeftover(p, spare, 0, t, o.error, pos.id)
    if (isLive()) {
      const after = await balance().catch(() => undefined)
      const bought = before !== undefined && after !== undefined ? after - before : 'tokensBought' in o ? o.tokensBought : 0n
      if (bought > 0n) await sellBack(p, bought)
    }
    pos.txs.push(...o.hashes)
    pos.status = 'exited'
    pos.closedAt = t
    pos.exitReason = `Re-centre failed, position closed in ${NET.native}: ${o.error}`
    pos.exitValueEth = back
    pos.exitValueUsd = back * st.ethUsd
    event({ kind: 'exit', title: `Exited ${p.symbol}`, detail: pos.exitReason, tokenId: p.id, positionId: pos.id }, t)
    return
  }
  if (!isLive()) st.paperEth = (BigInt(st.paperEth) - o.ethSpent).toString()
  pos.nfts = o.nfts
  pos.base = { tokens: units(o.tokensInLp, p.decimals), eth: eth(o.ethInLp) }
  pos.spareTokens = (BigInt(pos.spareTokens) + o.tokensBought - o.tokensInLp).toString()
  pos.spareEth = spareOf(o).toString()
  pos.rebalances++
  pos.outSince = undefined
  pos.txs.push(...o.hashes)
  pos.events.push({ t, kind: 'rebalance', text: `Re-centred on ${(o.priceEth * st.ethUsd).toPrecision(4)} USD.`, tx: o.hashes[0] })
  event({ kind: 'rebalance', title: `Re-centred ${p.symbol}`, detail: 'Price ran above the range; moved it up.', tokenId: p.id, positionId: pos.id, tx: o.hashes[0] }, t)
}

/** Once, for a live range opened before the native coin a mint hands back stayed the position's
 *  (state.ts marks it oldRefunds): what each of its re-centre mints handed back went to the free
 *  balance. Measured on the chain (the treasury's balance in the block before each mint and in its
 *  block, gas added back, feeBooks.ts refundOf) and given back to the position beside its range, where
 *  it counts in its value and goes back in at the next re-centre. The first mint is the opening's: what
 *  it handed back was never in the deposit. A failed read tries again ten minutes later. */
async function recoverRefunds() {
  if (!isLive()) return
  const me = actor().toLowerCase()
  for (const pos of activePositions()) {
    const due = pos.oldRefunds
    if (!due || due.wei !== undefined || now() - (due.triedAt ?? 0) < 10 * 60_000) continue
    due.triedAt = now()
    try {
      let mints = 0
      let sum = 0n
      for (const h of pos.txs.slice(0, due.upTo)) {
        const tx = await retried(() => pub.getTransaction({ hash: h as Hex }))
        if (tx.from.toLowerCase() !== me || tx.to?.toLowerCase() !== ADDR.positionManager.toLowerCase() || tx.value === 0n) continue
        if (mints++ === 0) continue
        const rc = await retried(() => pub.getTransactionReceipt({ hash: h as Hex }))
        if (rc.status !== 'success') continue
        const [before, after] = await retried(() => Promise.all([pub.getBalance({ address: actor(), blockNumber: rc.blockNumber - 1n }), pub.getBalance({ address: actor(), blockNumber: rc.blockNumber })]))
        sum += refundOf(tx.value, before, after, rc.gasUsed * rc.effectiveGasPrice)
      }
      // only what the free balance still holds (fresh reading): coin spent since is not there to give back
      agent.walletWei = await retried(() => walletEth())
      const room = idleWei()
      const back = sum < room ? sum : room
      due.wei = sum.toString()
      if (back > 0n) {
        pos.spareEth = (BigInt(pos.spareEth ?? '0') + back).toString()
        const part = back < sum ? ` (${eth(back).toFixed(6)} of the ${eth(sum).toFixed(6)} still free)` : ''
        const text = `${eth(back).toFixed(6)} ${NET.native} (${usd(eth(back) * s().ethUsd)}) that ${mints - 1} earlier re-centres handed back sat in the treasury's free balance${part}; it is the position's again, beside its range, and goes back in at the next re-centre.`
        pos.events.push({ t: now(), kind: 'rebalance', text })
        console.log(`[agent] ${pos.symbol}: ${text}`)
      }
    } catch (e) {
      console.error(`[agent] ${pos.symbol}: could not read what its earlier mints handed back, trying again later: ${errText(e)}`)
    }
  }
}

// ---------------------------------------------------------------- Ratchet Picks

/** A pick the agent will provide to: the replay of real swaps says provide, with high confidence,
 *  a range narrower than full that beat holding even on its bad days. The chain's stablecoin is
 *  left out while the pool arbitrage trades it from the same wallet. */
function pickWanted(f: PickFeed) {
  if (f.verdict !== 'provide' || f.confidence !== 'high' || !f.spec || f.spec.width === null) return false
  if (!((f.score ?? 0) > 0)) return false
  if (PROP.taker && f.token.toLowerCase() === ADDR.stable.toLowerCase()) return false
  return true
}

/** What the agent knows of the picks, for the dashboard: when they last came and which it takes. */
export function pickStatus() {
  return { updatedAt: picks.at, providing: picks.list.filter(pickWanted).map((f) => f.pair), seen: picks.list.map((f) => `${f.pair}: ${f.verdict} (${f.confidence})`) }
}

async function enterPicks() {
  if (!CONFIG.picks || !picksFresh()) return
  const t = now()
  const held = new Set(activePositions().map((p) => p.poolId.toLowerCase()))
  const wanted = picks.list.filter(pickWanted).sort((a, b) => (b.score ?? 0) - (a.score ?? 0))
  for (const f of wanted) {
    const id = f.poolId.toLowerCase()
    if (held.has(id) || (pickRetry.get(id) ?? 0) > t) continue
    const cap = capacity(CONFIG.maxPositionUsd, 'pick')
    if (!cap.size) return
    await enterPick(f, cap.size, t)
    return // one entry a tick; the next pick gets what is left
  }
}

const failedOpen = (e: Error, onHand = 0n, ethOnHand = 0n): Opened => ({ ok: false, error: errText(e), transient: transientError(e), nfts: [], ethSpent: 0n, tokensBought: onHand, tokensInLp: 0n, ethInLp: 0n, ethSpare: ethOnHand, priceEth: 0, hashes: [], gasWei: 0n })

async function enterPick(f: PickFeed, sizeUsd: number, t: number) {
  const st = s()
  const spec = f.spec!
  const sl = await slot0(f.poolId)
  const p: PoolRec = st.pools[f.poolId] ?? {
    id: f.poolId, token: f.token, fee: f.fee, tickSpacing: f.tickSpacing, createdBlock: '0', createdAt: t, creator: '',
    symbol: f.symbol, name: f.name, decimals: f.decimals, totalSupply: '0', sqrtP: '0', tick: 0, liquidity: '0', price: 0,
    buckets: [], swaps: [], liqAdded: '0', liqRemoved: '0', removals: 0, ranges: {}, liqNet: '0', liqPeak: '0', rugged: false,
    status: 'dropped', evaluations: 0,
  }
  Object.assign(p, { pick: true, rugged: false, sqrtP: sl.sqrtP.toString(), tick: sl.tick, liquidity: sl.liquidity.toString(), price: priceFromSqrt(sl.sqrtP, f.decimals) })
  const [lo, hi] = pickTicks(sl.tick, f.tickSpacing, spec.width!)
  const ethIn = toWei(sizeUsd / st.ethUsd)
  const live = isLive()
  const balance = () => pub.readContract({ address: f.token, abi: erc20Abi, functionName: 'balanceOf', args: [actor()] })
  const before = live ? await balance() : 0n
  const o = await openBetween(p.id, key(p), p.decimals, ethIn, 0n, lo, hi, BigInt(st.paperEth)).catch((e: Error) => failedOpen(e))
  if (!o.ok) {
    // a node that dropped a request is asked again soon; a refusal on the merits waits longer
    const wait = o.transient ? 5 : 30
    pickRetry.set(f.poolId.toLowerCase(), t + wait * 60_000)
    event({ kind: 'reject', title: `Entry into ${f.pair} (Ratchet Pick) failed`, detail: `${o.error ?? 'unknown error'}. Trying again in ${wait} minutes.`, tokenId: p.id }, t)
    if (live) {
      // sell back only what this entry bought; other coins in the wallet are not the agent's
      const after = await balance().catch(() => before)
      if (after > before) await sellBack(p, after - before)
    }
    return
  }
  st.pools[p.id] = p
  const thesis = `Ratchet Pick ${f.pair}: ${spec.label}. Replayed on real swaps, this range beat holding ${NET.native} and ${f.symbol} on ${f.beatHold} of ${f.days} days, a median ${(f.edgePct ?? 0).toFixed(2)}% a day.`
  const pos = bookOpen(p, o, 'range', 0, thesis, t, `Opened ${spec.label} with ${usd(eth(putIn(o)) * st.ethUsd)}.`)
  pos.pick = { pair: f.pair, specId: spec.id, label: spec.label, width: spec.width!, rebalanceAfterSec: spec.rebalanceAfterSec, edgePct: f.edgePct ?? 0 }
  event({ kind: 'enter', title: `Entered ${f.pair} (Ratchet Pick)`, detail: `${usd(sizeUsd)} · ${spec.label}${pos.paper ? ' · paper' : ''}`, tokenId: p.id, positionId: pos.id, tx: o.hashes[0] }, t)
}

async function reviewPick(pos: PosRec, p: PoolRec, t: number) {
  const st = s()
  const plan = pos.pick!
  const f = picksFresh() ? picks.list.find((x) => x.poolId.toLowerCase() === p.id.toLowerCase()) : undefined
  const n = pos.nfts[0]
  const above = p.tick < n.tickLower
  const below = p.tick >= n.tickUpper
  if (above || below) {
    if (!pos.outSince || pos.outAbove !== above) { pos.outSince = t; pos.outAbove = above }
  } else pos.outSince = undefined
  // the stop before the re-centre, every tick (rules.ts pickStep): a re-centre that keeps failing never
  // keeps the position past its stop
  const step = pickStep({
    avoid: f?.verdict === 'avoid',
    worthUsd: valueUsd(pos, p) + pos.realizedUsd + pos.feesUsd,
    depositedUsd: pos.depositedUsd,
    outForMs: pos.outSince ? t - pos.outSince : null,
    rebalanceAfterSec: plan.rebalanceAfterSec,
    paused: st.paused,
  })
  if (step?.act === 'exit') return exit(pos, p, step.why, t, { stop: step.stop })
  if (step?.act === 'recentre') return recentrePick(pos, p, t, f)
}

/** Out of range long enough: move the range back around the price, following the latest replay.
 *  Live, only the difference to the new mix is swapped; paper books close at pool math, sell the
 *  tokens at a quote and open again (a little dearer than live, never cheaper). */
async function recentrePick(pos: PosRec, p: PoolRec, t: number, f?: PickFeed, why?: string) {
  const st = s()
  if (f && pickWanted(f) && f.spec) pos.pick = { ...pos.pick!, specId: f.spec.id, label: f.spec.label, width: f.spec.width!, rebalanceAfterSec: f.spec.rebalanceAfterSec, edgePct: f.edgePct ?? pos.pick!.edgePct }
  const plan = pos.pick!
  const outMin = Math.round((t - (pos.outSince ?? t)) / 60_000)
  const sl = await slot0(p.id)
  const [lo, hi] = pickTicks(sl.tick, p.tickSpacing, plan.width)
  let o: Opened
  if (isLive()) {
    const active = pos.nfts.filter((n) => n.filledAt === undefined)
    const c = await closeNfts(p.id, key(p), active, BigInt(st.paperEth))
    if (!c.ok) {
      pos.events.push({ t, kind: 'rebalance', text: `Re-centre failed, will retry: ${c.error}` })
      return
    }
    bookFees(pos, p, c.fee0, c.fee1)
    pos.txs.push(...c.hashes)
    for (const n of active) n.filledAt = t
    // everything the position holds goes back in: the closed range, and the coins it kept beside it
    // (spare tokens, and the native coin the last mint handed back)
    const tokensIn = c.tokens + BigInt(pos.spareTokens)
    const ethIn = c.eth + BigInt(pos.spareEth ?? '0')
    pos.spareTokens = tokensIn.toString()
    pos.spareEth = ethIn.toString()
    o = await openBetween(p.id, key(p), p.decimals, ethIn, tokensIn, lo, hi, BigInt(st.paperEth)).catch((e: Error) => failedOpen(e, tokensIn, ethIn))
    pos.txs.push(...o.hashes)
    if (!o.ok) {
      // the old range is closed; what is on hand goes back to the native coin
      pos.spareTokens = o.tokensBought.toString()
      pos.spareEth = o.ethSpare.toString()
      return exit(pos, p, `Re-centre failed (${o.error}); left the pick in ${NET.native}.`, t)
    }
    const left = o.tokensBought - o.tokensInLp
    pos.spareTokens = (left > 0n ? left : 0n).toString()
    pos.spareEth = o.ethSpare.toString()
  } else {
    const back = await exit(pos, p, 'Re-centring.', t, { rebalance: true })
    if (back === undefined) return
    o = await openBetween(p.id, key(p), p.decimals, toWei(back), 0n, lo, hi, BigInt(st.paperEth)).catch((e: Error) => failedOpen(e))
    if (!o.ok) {
      pos.status = 'exited'
      pos.closedAt = t
      pos.exitReason = `Re-centre failed, position closed in ${NET.native}: ${o.error}`
      pos.exitValueEth = back
      pos.exitValueUsd = back * st.ethUsd
      p.status = 'dropped'
      event({ kind: 'exit', title: `Exited ${plan.pair}`, detail: pos.exitReason, tokenId: p.id, positionId: pos.id }, t)
      return
    }
    st.paperEth = (BigInt(st.paperEth) - o.ethSpent).toString()
    const left = o.tokensBought - o.tokensInLp
    pos.spareTokens = (BigInt(pos.spareTokens) + (left > 0n ? left : 0n)).toString()
    pos.txs.push(...o.hashes)
  }
  pos.nfts = o.nfts
  pos.base = { tokens: units(o.tokensInLp, p.decimals), eth: eth(o.ethInLp) }
  pos.rebalances++
  pos.outSince = undefined
  pos.events.push({ t, kind: 'rebalance', text: `Re-centred around ${(o.priceEth * st.ethUsd).toPrecision(4)} USD (${plan.label}).`, tx: o.hashes[0] })
  event({ kind: 'rebalance', title: `Re-centred ${plan.pair}`, detail: why ?? `The price was out of the range for ${outMin} min; moved it back around the price.`, tokenId: p.id, positionId: pos.id, tx: o.hashes[0] }, t)
}

// ---------------------------------------------------------------- reconciliation

/** Live: the PositionManager NFTs the treasury holds must be the ones the books call open. An NFT the
 *  books do not know (a mint that landed late, books restored from an old copy) or a booked one the
 *  treasury no longer holds stops new entries until the two agree again; exits keep running. Runs at
 *  start and every 30 ticks, and every tick while they disagree. A read that fails proves nothing. */
let reconciled = false
export async function reconcile() {
  const st = s()
  if (!isLive()) { st.reconcile = undefined; return }
  const me = actor().toLowerCase()
  const booked = activePositions().flatMap((pos) => pos.nfts.filter((n) => n.filledAt === undefined).map((n) => ({ pos, id: n.tokenId })))
  let held: bigint
  try {
    held = await pub.readContract({ address: ADDR.positionManager, abi: erc20Abi, functionName: 'balanceOf', args: [actor()] })
  } catch {
    return
  }
  const gone: string[] = []
  let ours = 0
  for (const b of booked) {
    if (!b.id) { gone.push(`an NFT of ${b.pos.id} with no token id`); continue }
    const owner = await pub.readContract({ address: ADDR.positionManager, abi: positionManagerAbi, functionName: 'ownerOf', args: [BigInt(b.id)] }).then((o) => o.toLowerCase(), (e: Error) => (/revert|NOT_MINTED|nonexistent/i.test(errText(e)) ? 'none' : undefined))
    if (owner === undefined) return
    if (owner === me) ours++
    else gone.push(`#${b.id} (${b.pos.id})`)
  }
  // the dollar picks' NFTs are the treasury's too; one that is no longer held is their book's concern
  for (const id of otherNfts()) {
    const owner = await pub.readContract({ address: ADDR.positionManager, abi: positionManagerAbi, functionName: 'ownerOf', args: [BigInt(id)] }).then((o) => o.toLowerCase(), () => 'none')
    if (owner === me) ours++
  }
  const unknown = Number(held) - ours
  const issues: string[] = []
  if (unknown > 0) issues.push(`the treasury holds ${unknown} position NFT${unknown > 1 ? 's' : ''} the books do not list`)
  if (gone.length) issues.push(`the books list ${gone.join(', ')} as open but the treasury does not hold ${gone.length > 1 ? 'them' : 'it'}`)
  const text = issues.length ? `${issues.join('; ')}. No new positions until the books and the chain agree; exits still run.` : undefined
  if (text && text !== st.reconcile) {
    console.error(`[agent] books and chain disagree: ${text}`)
    event({ kind: 'reject', title: 'Books and chain disagree', detail: text })
  } else if (!text && st.reconcile) {
    event({ kind: 'enter', title: 'Books and chain agree again', detail: 'New positions are allowed again.' })
  }
  st.reconcile = text
}

// ---------------------------------------------------------------- fees and buyback

/** Every few hours: collect each position's fees once worth the minimum, and sell the fee tokens once
 *  worth a dollar. A burn-all (`force`) collects now, whatever the hour, every position owing at least
 *  CONFIG.burnAllStepMinUsd and sells every position's fee tokens worth that much: smaller ones would
 *  cost too large a share in gas, so they wait (and the burn-all does not count them, feeBooks.ts
 *  burnAllDue). */
async function maybeCollect(force = false) {
  const st = s()
  const t = now()
  if (!force && t - st.lastCollect < POLICY.collectEveryHours * HOUR) return
  if (!force) st.lastCollect = t
  const collectMin = force ? CONFIG.burnAllStepMinUsd : POLICY.collectMinUsd
  const sellMin = force ? CONFIG.burnAllStepMinUsd : 1
  for (const pos of activePositions()) {
    if (agent.stopping) return
    const collectIt = pos.pendingUsd >= collectMin
    if (!collectIt && !force) continue
    const p = st.pools[pos.poolId]
    let c: Awaited<ReturnType<typeof collectFees>> | undefined
    if (collectIt) {
      c = await collectFees(p.id, key(p), pos.nfts, BigInt(st.paperEth)).catch((e: Error) => ({ ok: false as const, error: errText(e), fee0: 0n, fee1: 0n, hashes: [] as string[], eth: 0n, tokens: 0n, gasWei: 0n }))
      if (!c.ok) { pos.events.push({ t, kind: 'collect', text: `Collect failed: ${c.error}` }); continue }
      bookFees(pos, p, c.fee0, c.fee1)
    }
    const feeTok = BigInt(pos.feeTokens)
    if (feeTok > 0n && units(feeTok, p.decimals) * p.price * st.ethUsd >= sellMin) {
      const sold = await sellTokens(key(p), feeTok, BigInt(st.paperEth)).catch((e: Error) => ({ ok: false as const, error: errText(e), eth: 0n, hashes: [] as string[] }))
      pos.txs.push(...sold.hashes)
      if (sold.ok) {
        st.feeEth = (BigInt(st.feeEth) + sold.eth).toString()
        if (!isLive()) st.paperEth = (BigInt(st.paperEth) + sold.eth).toString()
        pos.feeTokens = '0'
      }
    }
    if (c) {
      pos.events.push({ t, kind: 'collect', text: `Collected ${usd((eth(c.fee0) + units(c.fee1, p.decimals) * p.price) * st.ethUsd)} of fees${force ? ' for the burn-all' : ''}.`, tx: c.hashes[0] })
      pos.txs.push(...c.hashes)
    }
  }
  // the index launchpad's protocol share burns with these fees
  const ix = await claimIndexFees(st.ethUsd, BigInt(st.paperEth)).catch((e: Error) => ({ wei: 0n, hashes: [] as string[], error: e.message.split('\n')[0] }))
  if (ix?.wei) {
    st.feeEth = (BigInt(st.feeEth) + ix.wei).toString()
    event({ kind: 'buyback', title: `Collected ${usd(eth(ix.wei) * st.ethUsd)} of index fees`, detail: "The treasury's share of index trading fees; it burns with the next buyback.", tx: ix.hashes[0] }, t)
  }
  if (ix?.error) {
    event({ kind: 'buyback', title: 'Collecting index fees failed', detail: ix.error }, t)
  }
}

/** Every hour the prop AMM's new profit joins the buyback vault (server/agent/propProfit.ts). The
 *  treasury sets that much of the native coin aside for the burn; the hook's or the arbitrage's own
 *  coins stay where they are as its capital, and its owners can still take them back. Live only:
 *  a simulated book has no profit to give. Exported for the fork rehearsals.
 *
 *  A burn-all (`force`) books the FEE books now, whatever the hour, down to the dust minimum: the
 *  $RATCHET market making's unwrapped ETH fees and the dollar picks' fees. The books valued at market
 *  (the prop AMM, the pool arbitrage, own liquidity) keep their hourly turn and their $0.25 minimum,
 *  since what they show between turns can still move with prices.
 *
 *  The dollar picks earn dollars (USDG and the token, changed to USDG when they close), never native
 *  coin: their fees are paid to the burn by changing that many of those dollars into native coin, at a
 *  burn-all, once worth CONFIG.burnAllStepMinUsd (changePicksDue). The treasury's own native coin never
 *  pays for them. */
export async function maybeBookPropProfit(force = false) {
  const st = s()
  const t = now()
  if (!isLive() || !st.ethUsd) return
  // each book on its own hour: one that is not ready yet does not wait for another's turn
  const last = st.lastPropBook && typeof st.lastPropBook === 'object' ? st.lastPropBook : {}
  st.lastPropBook = last
  for (const b of propBooks()) {
    if (agent.stopping) return
    const feeBook = b.feeWei !== undefined || b.source === 'picks'
    const now1 = force && feeBook
    if (!now1 && t - (last[b.source] ?? 0) < HOUR) continue
    last[b.source] = t
    const given = st.propGiven?.[b.source]
    const same = given && given.startedAt === b.startedAt ? given : undefined
    const due = profitDue(b, given)
    // a book with nothing open earns no more: what remains goes in whatever its size
    const min = now1 || b.idle ? IDLE_MIN_USD : PROP_MIN_USD
    if (due < min) continue
    if (b.source === 'picks') {
      if (force) await changePicksDue(b.startedAt, due, same?.usd ?? 0, t)
      continue
    }
    let wei: bigint
    let usdIn: number
    let room: bigint
    let givenWei = 0n
    if (b.feeWei !== undefined) {
      // fees that came into the wallet as native coin (the market making's unwrapped ETH): that coin is
      // the burn's, so it is set aside even out of the gas reserve, down to the hard floor, and never
      // past what came in less what was already given. The balance is read again here: the tick's
      // entries may have spent native coin since its first reading.
      agent.walletWei = await walletEth()
      room = feeRoom(agent.walletWei, feeFloorWei(), BigInt(st.feeEth) + reservedNative() + spareNativeWei() + expectedWei())
      givenWei = givenWeiOf(same, b.realizedUsd, b.feeWei)
      ;({ wei, usd: usdIn } = feeWeiToSet({ dueUsd: due, feeWei: b.feeWei, givenWei, availWei: room }))
    } else {
      // only what the wallet holds past the gas reserve and the fees already waiting
      room = idleWei()
      const want = toWei(due / st.ethUsd)
      wei = want < room ? want : room
      usdIn = eth(wei) * st.ethUsd
    }
    if (usdIn < min) {
      console.log(`[agent] ${b.source} profit ${usd(due)} waits: the treasury has ${usd(eth(room) * st.ethUsd)} of ${NET.native} to set aside`)
      continue
    }
    st.feeEth = (BigInt(st.feeEth) + wei).toString()
    const before = same ? same.usd : 0
    st.propGiven = { ...st.propGiven, [b.source]: { startedAt: b.startedAt, usd: before + usdIn, ...(b.feeWei !== undefined ? { wei: (givenWei + wei).toString() } : {}) } }
    const what = b.source === 'quoter' ? 'prop AMM profit' : b.source === 'taker' ? 'pool arbitrage profit' : b.source === 'ratchetLp' ? '$RATCHET market-making fees' : 'agent-managed own liquidity fees'
    const where = b.source === 'quoter' ? 'in the hook' : b.source === 'taker' ? 'in the treasury' : 'in its range'
    const later = CONFIG.ratchetAddress ? 'It burns with the next buyback.' : `It burns once ${NET.name}'s fees are bridged to Robinhood Chain.`
    const detail = b.source === 'ratchetLp'
      ? `The ${NET.native} half of the fees it collected, unwrapped into the treasury, past what it already gave; the $RATCHET half was burned when collected. Its capital stays ${where}. ${later}`
      : `${b.source === 'ownLp' ? 'Fees earned' : 'New profit after gas'}, past what it already gave. Its capital stays ${where}; the treasury set the same amount aside. ${later}`
    event({ kind: 'buyback', title: `Added ${usd(usdIn)} of ${what} to the burn`, detail }, t)
  }
}

/** The dollar picks' fees paid to the burn at a burn-all: `dueUsd` of the treasury's free stablecoin (the
 *  wallet's, less what the other books keep) changed into native coin in the public v4 pool that pays the
 *  most, within 1% of its quote, straight into the fee vault. Only once worth CONFIG.burnAllStepMinUsd,
 *  so the gas (about half a cent on Robinhood Chain) stays a small share. The change is written down
 *  before it is signed (st.sends), so an outcome only known after a restart is still booked once. */
async function changePicksDue(startedAt: number, dueUsd: number, givenUsd: number, t: number) {
  const st = s()
  if (!isLive() || !st.ethUsd) return
  // an earlier change whose outcome is not known yet (a crash, a receipt that never came) may still
  // land and pay the same due: nothing more is changed until resolveSends has settled it
  if ((st.sends ?? []).some((x) => x.kind === 'picksSwap')) {
    console.log('[agent] dollar-pick fees wait: an earlier change of them has no known outcome yet')
    return
  }
  const me = actor()
  const dec = NET.usd.stableDecimals
  const bal = (await pub.readContract({ address: ADDR.stable, abi: erc20Abi, functionName: 'balanceOf', args: [me] })) as bigint
  const kept = stableKept()
  const raw = picksChange(dueUsd, bal > kept ? bal - kept : 0n, dec, CONFIG.burnAllStepMinUsd)
  if (raw === 0n) {
    console.log(`[agent] dollar-pick fees ${usd(dueUsd)} wait: under ${usd(CONFIG.burnAllStepMinUsd)}, or the treasury's free dollars do not cover them`)
    return
  }
  const pool = await publicPool(raw, false)
  if (!pool) {
    console.error('[agent] dollar-pick fees wait: no public pool changes the stablecoin into the native coin')
    return
  }
  // a pool that pays much less than the price would turn the fees into less than they are
  if (eth(pool.out) * st.ethUsd < dueUsd * 0.97) {
    console.error(`[agent] dollar-pick fees wait: the pool pays ${usd(eth(pool.out) * st.ethUsd)} for ${usd(dueUsd)}`)
    return
  }
  const minOut = (pool.out * 99n) / 100n
  const approvals = await approvalTxs(ADDR.stable, me)
  if (approvals.length) {
    const a = await new Exec(0n).step(approvals).catch((e: Error) => ({ ok: false, error: errText(e) }) as Pick<StepResult, 'ok' | 'error'>)
    if (!a.ok) {
      event({ kind: 'buyback', title: 'Changing dollar-pick fees failed', detail: `Approving the stablecoin failed: ${a.error ?? 'unknown error'}. The fees stay in the treasury's dollars.` }, t)
      return
    }
  }
  const id = poolId(pool.key)
  const rec: SendRec = { kind: 'picksSwap', at: t, wei: '0', usd: dueUsd, minOutWei: minOut.toString(), hashes: [], auto: true, startedAt, poolId: id }
  st.sends = [...(st.sends ?? []), rec]
  saveState(st)
  const before = await walletEth()
  let r: StepResult | undefined
  let threw = ''
  try {
    r = await new Exec(0n, { onSigned: (hash, nonce) => { rec.hashes.push(hash); rec.nonce = nonce; saveState(st) } })
      .step([{ ...swapTx(pool.key, false, raw, minOut), label: `change ${usd(dueUsd)} of dollar-pick fees into ${NET.native}` }])
  } catch (e) {
    threw = errText(e)
  }
  const done = () => { st.sends = (st.sends ?? []).filter((x) => x !== rec) }
  if (r?.ok) {
    // What the change paid in, from its own receipt: the PoolManager's Swap log of this pool. Not the
    // wallet's balance before and after, which would also take in any native coin that reached the
    // wallet meanwhile (a bridge fill, fees another book unwrapped, a lagging node's older balance)
    // and book that as pick fees. The swap reverts under minOut, so it paid at least that. With no log
    // (never seen), the balance's rise with the gas added back, held between minOut and the quote.
    const paid = swapOutOf(r.calls.flatMap((c) => c.logs), ADDR.poolManager, id, false)
    let got: bigint
    if (paid !== undefined) got = paid >= minOut ? paid : minOut
    else {
      const rise = (await walletEth()) - before + r.gasWei
      got = rise < minOut ? minOut : rise > pool.out ? pool.out : rise
    }
    done()
    st.feeEth = (BigInt(st.feeEth) + got).toString()
    st.propGiven = { ...st.propGiven, picks: { startedAt, usd: givenUsd + dueUsd } }
    event({ kind: 'buyback', title: `Added ${usd(dueUsd)} of dollar pick fees to the burn`, detail: `Fees the dollar picks earned, held in the treasury as dollars: ${usd(dueUsd)} of them changed into ${eth(got).toPrecision(4)} ${NET.native} for the fee vault by the automatic burn-all.`, tx: r.hashes.at(-1) }, t)
    return
  }
  if (rec.hashes.length && (threw || r?.unsettled)) {
    event({ kind: 'buyback', title: 'Changing dollar-pick fees: outcome not known yet', detail: `${threw || r?.error || 'no receipt'}. It is booked once the chain says what became of it.`, tx: rec.hashes.at(-1) }, t)
    return
  }
  done()
  event({ kind: 'buyback', title: 'Changing dollar-pick fees failed', detail: `${threw || r?.error || 'unknown error'}. The fees stay in the treasury's dollars for the next burn-all.`, tx: rec.hashes.at(-1) }, t)
}

/** What the agent's positions owe the burn and have not yet collected or sold, for the "waiting to burn"
 *  figure: their fees still in the ranges, and the fee tokens collected and not sold, in dollars; and
 *  each of them apart by name (`parts`: "pos:<id>:fees", "pos:<id>:tokens"), since a burn-all only
 *  collects or sells a part worth its minimum, and one it could not move waits for new fees
 *  (feeBooks.ts clearableNow). */
export function owedToBurn() {
  const st = s()
  let owed = 0
  let feeTokens = 0
  const parts: Record<string, number> = {}
  for (const pos of activePositions()) {
    owed += pos.pendingUsd
    parts[`pos:${pos.id}:fees`] = pos.pendingUsd
    const p = st.pools[pos.poolId]
    if (p) {
      const f = units(BigInt(pos.feeTokens), pos.decimals) * p.price * st.ethUsd
      feeTokens += f
      parts[`pos:${pos.id}:tokens`] = f
    }
  }
  return { owedUsd: owed, feeTokensUsd: feeTokens, parts }
}

/** Native coin (wei) the wallet can set aside now for fees that came into it as native coin (the market
 *  making's unwrapped ETH), as a burn-all would (maybeBookPropProfit), from the last wallet reading: what
 *  the worker counts as movable of that book's due. */
export const feeRoomWei = () => (isLive() ? feeRoom(agent.walletWei, feeFloorWei(), BigInt(s().feeEth) + reservedNative() + spareNativeWei() + expectedWei()) : 0n)

async function refreshRatchet() {
  const st = s()
  const ratchet = CONFIG.ratchetAddress
  if (!ratchet) return
  if (!st.ratchet || st.ratchet.address.toLowerCase() !== ratchet.toLowerCase() || !st.ratchet.poolId) {
    const p = await findRatchetPool(ratchet)
    const decimals = await pub.readContract({ address: ratchet, abi: erc20Abi, functionName: 'decimals' }).catch(() => 18)
    st.ratchet = { address: ratchet, poolId: p?.id, c0: p?.key.currency0 ?? '', c1: p?.key.currency1 ?? '', fee: p?.key.fee ?? 0, tickSpacing: p?.key.tickSpacing ?? 0, hooks: p?.key.hooks ?? ETH, decimals, supply: 0, burned: 0, price: 0, history: st.ratchet?.history ?? [] }
  }
  const r = st.ratchet
  const [supply, burned, burned0] = await Promise.all([
    pub.readContract({ address: ratchet, abi: erc20Abi, functionName: 'totalSupply' }),
    pub.readContract({ address: ratchet, abi: erc20Abi, functionName: 'balanceOf', args: [DEAD] }),
    pub.readContract({ address: ratchet, abi: erc20Abi, functionName: 'balanceOf', args: [ETH] }).catch(() => 0n),
  ])
  r.supply = units(supply, r.decimals)
  r.burned = units(burned + burned0, r.decimals)
  await scanBurns(r).catch((e: Error) => console.error('[agent] reading the $RATCHET burns:', errText(e).slice(0, 200)))
  if (r.poolId) {
    const sl = await slot0(r.poolId)
    const P = (Number(sl.sqrtP) / 2 ** 96) ** 2
    const ratchetIs1 = r.c1.toLowerCase() === ratchet.toLowerCase()
    const ethPer = ratchetIs1 ? 10 ** (r.decimals - 18) / P : P * 10 ** (r.decimals - 18)
    r.price = ethPer * st.ethUsd
  }
  const t = now()
  const last = r.history[r.history.length - 1]
  if (!last || t - last.t >= HOUR) r.history.push({ t, p: r.price, burned: r.burned })
  if (r.history.length > 24 * 120) r.history.splice(0, r.history.length - 24 * 120)
}

const transferEvent = parseAbiItem('event Transfer(address indexed from, address indexed to, uint256 value)')
/** eth_getLogs spans at most this many blocks on Robinhood Chain's public RPC, and only with one value
 *  in each topic position (two receivers in one query are held to 100,000 blocks). */
const LOG_SPAN = 9_000_000n

/** Every $RATCHET transfer to the burn address (or the zero address), read from the token's logs: from
 *  the first block on the first call, then from where the last call stopped. One query per receiver.
 *  `burnsDone` is set once a pass reached the head, so a first pass cut short by the node never shows
 *  as a split with the burns missing. The site splits the burned supply by where it came from
 *  (feeBooks.ts splitBurns). */
async function scanBurns(r: NonNullable<AgentState['ratchet']>) {
  const head = await pub.getBlockNumber()
  let from = r.burnsFrom !== undefined ? BigInt(r.burnsFrom) : 0n
  const list = r.burns ?? []
  while (from <= head) {
    const to = from + LOG_SPAN - 1n < head ? from + LOG_SPAN - 1n : head
    const logs = []
    for (const receiver of [DEAD, ETH]) logs.push(...(await pub.getLogs({ address: r.address as Address, event: transferEvent, args: { to: receiver }, fromBlock: from, toBlock: to })))
    const times = new Map<bigint, number>()
    for (const l of logs) {
      if (l.blockNumber === null || !l.transactionHash) continue
      // a window read again after a failure half way never adds a transfer twice
      if (list.some((d) => d.tx === l.transactionHash && d.log === l.logIndex)) continue
      if (!times.has(l.blockNumber)) times.set(l.blockNumber, Number((await pub.getBlock({ blockNumber: l.blockNumber })).timestamp) * 1000)
      list.push({ t: times.get(l.blockNumber)!, block: String(l.blockNumber), from: String(l.args.from).toLowerCase(), amount: units(l.args.value ?? 0n, r.decimals), tx: l.transactionHash, log: l.logIndex ?? undefined })
    }
    r.burns = list
    from = to + 1n
    r.burnsFrom = String(from)
  }
  r.burnsDone = true
}

/** Every few hours, once the vault passes the minimum, buy back and burn. A burn-all whose buyback has
 *  not finished (burnAllPending: refused by the spike check, cut short by the impact limit, held by the
 *  gas floor) is tried again every 15 minutes while the vault holds at least CONFIG.burnAllStepMinUsd,
 *  whatever the total waiting does meanwhile, and ends once the vault is under that. The owner's
 *  burnAllOff holds it. */
async function maybeBuyback() {
  const st = s()
  const t = now()
  if (!CONFIG.ratchetAddress || st.paused) return
  const p = st.burnAllPending
  // switched off (BURN_ALL_USD=0, or the owner's burnAllOff): a pending burn-all ends here, so a flag
  // saved before the switch can never buy on its own later
  if (p && (st.burnAllOff || !(CONFIG.burnAllUsd > 0))) {
    endBurnAll()
  } else if (p) {
    if (eth(BigInt(st.feeEth)) * st.ethUsd < CONFIG.burnAllStepMinUsd) {
      endBurnAll()
      return
    }
    if (t - p.lastTry < 15 * 60_000) return
    p.lastTry = t
    p.tries++
    await buyback(t, 'auto')
    return
  }
  if (t - st.lastBuyback < CONFIG.buybackEveryHours * HOUR) return
  if (BigInt(st.feeEth) < toWei(CONFIG.buybackMinEth)) return
  await buyback(t, 'tick')
}

interface BuybackResult { ok: boolean; error?: string; burned?: number; spentEth?: number; spentUsd?: number; tx?: string; feeVault: number; pending?: boolean }

/** Buys $RATCHET with what the fee vault holds and burns it. The tick calls it every few hours once
 *  the vault passes the minimum ('tick'); the operator can force one now ('operator', buybackNow), and
 *  the automatic burn-all runs one ('auto'): both skip only the wait and the minimum. The spike check,
 *  the impact limit and the slippage limit still apply; only a burn-all's buyback refused by the spike
 *  check for CONFIG.burnAllSpikeCapHours in a row goes ahead (feeBooks.ts spikeOk).
 *
 *  Live, the vault is debited and the send written down (st.sends) BEFORE the swap is signed, and each
 *  hash before its broadcast: a crash at any point can never spend the same fees twice, and
 *  resolveSends settles what was left open after a restart. */
async function buyback(t: number, how: 'tick' | 'operator' | 'auto'): Promise<BuybackResult> {
  const st = s()
  const vault = () => eth(BigInt(st.feeEth))
  const fee = BigInt(st.feeEth)
  const token = CONFIG.ratchetAddress
  if (!token) return { ok: false, error: `$RATCHET does not trade on ${NET.name}`, feeVault: vault() }
  const auto = how === 'auto'
  st.lastBuyback = t
  await refreshRatchet()
  const r = st.ratchet
  if (!r?.poolId) { st.lastError = '$RATCHET pool not found yet; fees stay in the vault'; return { ok: false, error: st.lastError, feeVault: vault() } }
  // try again in 15 minutes instead of waiting the full interval
  const retrySoon = () => { st.lastBuyback = t - Math.max(0, CONFIG.buybackEveryHours * HOUR - 15 * 60_000) }
  // the owner's switch or BURN_ALL_USD=0 set while this burn-all was on its way: it buys nothing
  if (auto && (st.burnAllOff || !(CONFIG.burnAllUsd > 0))) {
    endBurnAll()
    return { ok: false, error: 'the automatic burn-all was switched off', feeVault: vault() }
  }
  // Do not buy into a spike: compare with the hourly readings before this one. Only refusals in a row
  // count toward a burn-all's cap: a run whose latest refusal is over 45 minutes old (a pause, a
  // restart, the switch off and on) starts again (feeBooks.ts spikeStreak).
  const since = auto ? spikeStreak(st.spikeSince, st.spikeLast, t) : undefined
  const spike = spikeOk(r.price, r.history.map((h) => h.p), { pct: CONFIG.buybackMaxSpikePct, burnAll: auto, spikeSince: since, capHours: CONFIG.burnAllSpikeCapHours, now: t })
  if (!spike.ok) {
    retrySoon()
    if (auto) {
      st.spikeSince = since ?? t
      st.spikeLast = t
    }
    const why = `$RATCHET at ${r.price.toPrecision(4)} is over ${CONFIG.buybackMaxSpikePct}% above its 6-hour median ${spike.ref.toPrecision(4)}`
    console.log(`[agent] buyback waits: ${why}`)
    return { ok: false, error: `buyback waits: ${why}`, feeVault: vault(), pending: auto }
  }
  // the refusals in a row are over
  if (auto) {
    st.spikeSince = undefined
    st.spikeLast = undefined
  }
  const key: PoolKey = { currency0: r.c0 as Address, currency1: r.c1 as Address, fee: r.fee, tickSpacing: r.tickSpacing, hooks: r.hooks as Address }
  // live, never past what the wallet holds now less the hard floor kept for gas
  let maxIn = fee
  if (isLive()) {
    agent.walletWei = await walletEth()
    const free = agent.walletWei - feeFloorWei()
    if (free < maxIn) maxIn = free > 0n ? free : 0n
    if (maxIn <= 0n) {
      retrySoon()
      return { ok: false, error: `buyback waits: the wallet holds ${eth(agent.walletWei)} ${NET.native}, not more than the gas floor`, feeVault: vault(), pending: auto }
    }
  }
  const rec: SendRec = { kind: 'buyback', at: t, wei: '0', hashes: [], auto }
  let recorded = false
  let threw = ''
  const res = await buyAndBurn(key, token, maxIn, BigInt(st.paperEth), {
    before: (amountIn) => {
      if (!isLive()) return
      // written down and taken out of the vault before anything is signed
      const cur = BigInt(st.feeEth)
      const take = amountIn < cur ? amountIn : cur
      rec.wei = take.toString()
      st.feeEth = (cur - take).toString()
      st.sends = [...(st.sends ?? []), rec]
      recorded = true
      saveState(st)
    },
    onSigned: (hash, nonce) => {
      rec.hashes.push(hash)
      rec.nonce = nonce
      saveState(st)
    },
  }).catch((e: Error) => {
    threw = errText(e)
    return { ok: false as const, error: threw, burned: 0n, spent: 0n, hashes: [] as string[], unsettled: false }
  })
  const used = res.spent
  const done = () => { st.sends = (st.sends ?? []).filter((x) => x !== rec) }
  if (!res.ok) {
    if (recorded) {
      if (rec.hashes.length && (threw || res.unsettled)) {
        // signed and maybe broadcast, outcome unknown: the fees stay out of the vault until the chain
        // says what became of it (resolveSends)
        event({ kind: 'buyback', title: 'Buyback sent, outcome not known yet', detail: `${res.error ?? 'unknown error'}. The fees it used stay out of the vault until the swap settles; if it never lands they go back.`, tx: rec.hashes.at(-1) }, t)
        return { ok: false, error: res.error ?? 'unknown error', tx: rec.hashes.at(-1), feeVault: vault(), pending: auto }
      }
      // nothing was broadcast, or it reverted on chain: the fees go back to the vault
      st.feeEth = (BigInt(st.feeEth) + BigInt(rec.wei)).toString()
      done()
    } else if (!isLive() && res.hashes.length) {
      st.feeEth = (BigInt(st.feeEth) > used ? BigInt(st.feeEth) - used : 0n).toString()
    }
    if (auto) retrySoon()
    event({ kind: 'buyback', title: 'Buyback failed', detail: `${res.error ?? 'unknown error'} The fees stay in the vault${auto ? ' and the burn-all tries again in 15 minutes' : ''}.`, tx: res.hashes[0] }, t)
    return { ok: false, error: res.error ?? 'unknown error', tx: res.hashes[0], feeVault: vault(), pending: auto }
  }
  if (recorded) {
    // the vault was debited by the size before the send; what the swap did not use (none today) goes back
    const back = BigInt(rec.wei) > used ? BigInt(rec.wei) - used : 0n
    if (back > 0n) st.feeEth = (BigInt(st.feeEth) + back).toString()
    done()
  } else {
    st.feeEth = (BigInt(st.feeEth) > used ? BigInt(st.feeEth) - used : 0n).toString()
  }
  if (BigInt(st.feeEth) >= toWei(CONFIG.buybackMinEth)) retrySoon()
  if (!isLive()) st.paperEth = (BigInt(st.paperEth) - used).toString()
  const burned = units(res.burned, r.decimals)
  const spentUsd = eth(used) * st.ethUsd
  // every position whose fees fed the vault: the agent's own, the other books' on this chain and the
  // positions on the other chains whose fees are bridged here
  st.buybacks.push({ id: `b${++st.seq}`, t, eth: eth(used), usd: spentUsd, ratchet: burned, price: burned > 0 ? spentUsd / burned : 0, positions: activePositions().length + otherSources(), tx: res.hashes[0] ?? '', paper: !isLive(), ...(auto ? { auto: true } : {}) })
  const who = how === 'operator' ? ', started by the operator' : auto ? `, burned automatically once what waited passed ${usd(CONFIG.burnAllUsd)}${spike.capped ? ` (after ${CONFIG.burnAllSpikeCapHours} hours of spike-check refusals in a row)` : ''}` : ''
  event({ kind: 'buyback', title: `Bought back and burned ${fmt(burned)} RATCHET`, detail: `${usd(spentUsd)} of fees${who}${isLive() ? '' : ' · paper'}`, tx: res.hashes[0] }, t)
  // a burn-all is done once the vault is too small for another buyback step
  if (auto && st.burnAllPending && vault() * st.ethUsd < CONFIG.burnAllStepMinUsd) endBurnAll()
  await refreshRatchet()
  return { ok: true, burned, spentEth: eth(used), spentUsd, tx: res.hashes[0], feeVault: vault() }
}

/** A burn-all's buyback is over (done, switched off, or replaced by a new burn-all): nothing pending, and
 *  its run of spike-check refusals is forgotten, so it can never shorten a later burn-all's 6 hours. */
function endBurnAll() {
  const st = s()
  st.burnAllPending = undefined
  st.spikeSince = undefined
  st.spikeLast = undefined
}

/** Waits for the tick to finish, then runs `f` with the agent to itself. */
async function alone<T>(f: () => Promise<T>): Promise<T> {
  for (let i = 0; agent.busy && i < 600; i++) await new Promise((r) => setTimeout(r, 250))
  if (agent.busy) throw new Error('the agent is busy; try again in a minute')
  agent.busy = true
  try {
    return await f()
  } finally {
    agent.busy = false
    try { saveState(s()) } catch (e) { console.error('[agent] save failed', (e as Error).message) }
  }
}

/** Fees earned on a chain where $RATCHET does not trade go to the $RATCHET chain's treasury through
 *  Relay; that treasury credits them once Relay and both chains confirm the fill (creditBridge) and they
 *  burn at its next buyback. Without "send": true, the plan and a simulation. */
async function bridgeFees(args: { amount?: number; send?: boolean }) {
  const st = s()
  const { from, dest } = bridgeEnds()
  if (args.send !== true) {
    const fee = BigInt(st.feeEth)
    const value = args.amount !== undefined ? toWei(Number(args.amount)) : fee
    if (value <= 0n) throw new Error('the fee vault is empty')
    if (value > fee) throw new Error(`only ${eth(fee)} ${NET.native} of fees are in the vault`)
    const q = await relayQuote(from.address, from.chainId, dest.address, dest.chainId, value)
    const [sim] = await simulate(from.address, [{ to: q.to, data: q.data, value: q.value, label: 'bridge' }])
    return { plan: { from: from.address, to: dest.address, sent: eth(value), sentUsd: q.inUsd, arrivesWei: q.outWei.toString(), arrives: Number(q.outWei) / 1e18, arrivesUsd: q.outUsd, leastWei: q.minOutWei.toString(), feeUsd: q.feeUsd, depositTo: q.to, requestId: q.requestId, status: q.status }, simulated: sim.status ? `ok, ${sim.gasUsed} gas` : `would revert: ${sim.error ?? 'no reason'}`, note: 'Add "send": true to send it. Robinhood Chain credits it by itself once Relay and both chains confirm the fill.' }
  }
  // quote, check and send with the agent to itself, so the vault and the wallet cannot move in between
  return alone(async () => {
    await resolveBridges()
    const open = bridgeDue({ vaultUsd: Infinity, minUsd: 0, on: true, bridges: st.bridges ?? [] })
    if (!open.go) throw new Error(`${open.why}; one bridge at a time`)
    const fee = BigInt(st.feeEth)
    const value = args.amount !== undefined ? toWei(Number(args.amount)) : fee
    if (value <= 0n) throw new Error('the fee vault is empty')
    if (value > fee) throw new Error(`only ${eth(fee)} ${NET.native} of fees are in the vault`)
    return bridgeOut(value, now(), false)
  })
}

/** The treasury the fees leave from and the one they go to, or an error off the bridging chain. */
function bridgeEnds() {
  if (CONFIG.ratchetAddress) throw new Error(`${NET.name} is the $RATCHET chain: its fees burn here (buybackNow)`)
  const from = TREASURIES[CONFIG.chain as keyof typeof TREASURIES]
  const dest = TREASURIES[CONFIG.ratchetChain as keyof typeof TREASURIES]
  if (!from || !dest || from === dest) throw new Error('no treasury to bridge to')
  if (!isLive() || actor().toLowerCase() !== from.address.toLowerCase()) throw new Error(`bridging runs only live, from the treasury ${from.address}`)
  return { from, dest }
}

/** Sends `value` of the fee vault across Relay, with the agent to itself. The bridge is written down
 *  and the vault debited BEFORE the deposit is signed, and each hash before its broadcast: whatever
 *  happens next, the same fees can never be bridged twice. A deposit that never left (nothing signed,
 *  refused by the simulation, reverted on chain) puts the fees back; one whose outcome is unknown stays
 *  "sending" until the chain says (resolveBridges). */
async function bridgeOut(value: bigint, t: number, auto: boolean) {
  const st = s()
  const { from, dest } = bridgeEnds()
  agent.walletWei = await walletEth()
  // never the coin another book keeps, nor capital the owners are moving in for a pick (capitalHolds, in
  // spareNativeWei): only the vault's own fees cross
  const keep = toWei(CONFIG.gasReserveEth) + reservedNative() + spareNativeWei() + unbookedFeeWei() + nativeHeld()
  if (value + keep > agent.walletWei) throw new Error(`the wallet holds ${eth(agent.walletWei)} ${NET.native}, too little for ${eth(value)} plus the gas reserve and what the other books keep`)
  const q = await relayQuote(from.address, from.chainId, dest.address, dest.chainId, value)
  const tx = { to: q.to, data: q.data, value: q.value, label: `bridge ${eth(value).toPrecision(4)} ${NET.native} of fees to ${CONFIG.ratchetChain} via Relay` }
  const plan = { from: from.address, to: dest.address, sent: eth(value), sentUsd: q.inUsd, arrivesWei: q.outWei.toString(), arrives: Number(q.outWei) / 1e18, arrivesUsd: q.outUsd, leastWei: q.minOutWei.toString(), feeUsd: q.feeUsd, depositTo: q.to, requestId: q.requestId, status: q.status }
  const rec: BridgeRec = { requestId: q.requestId, status: 'sending', at: t, sentWei: value.toString(), sentUsd: q.inUsd, quotedOutWei: q.outWei.toString(), minOutWei: q.minOutWei.toString(), outUsd: q.outUsd, hashes: [], ...(auto ? { auto: true } : {}) }
  st.feeEth = (BigInt(st.feeEth) - value).toString()
  st.bridges = [...(st.bridges ?? []), rec].slice(-200)
  saveState(st)
  let r: StepResult | undefined
  let threw = ''
  try {
    r = await new Exec(0n, { onSigned: (hash, nonce) => { rec.hashes.push(hash); rec.nonce = nonce; saveState(st) } }).step([tx])
  } catch (e) {
    threw = errText(e)
  }
  const to = CONFIG.ratchetChain === 'robinhood' ? 'Robinhood Chain' : 'Elysium'
  // what the hub passes on to Robinhood Chain at once, so it keeps the coming ETH aside from the moment
  // the deposit leaves (Relay pays a second or so later), not at the next minute's report
  const view = () => ({ requestId: rec.requestId, status: rec.status, depositTx: rec.depositTx, depositId: rec.depositId, quotedOutWei: rec.quotedOutWei, minOutWei: rec.minOutWei, outUsd: rec.outUsd, sentUsd: rec.sentUsd, at: rec.at })
  if (r?.ok) {
    rec.status = 'sent'
    rec.depositTx = r.hashes.at(-1)
    rec.depositId = depositOf(r.calls.at(-1)?.logs ?? [])?.depositId
    event({ kind: 'buyback', title: `Sent ${usd(q.inUsd)} of fees to the bridge`, detail: `Fees earned on ${NET.name}, bridged through Relay to the treasury on ${to} (about ${usd(q.outUsd)} arrives)${auto ? ' by the automatic burn-all' : ''}. They burn there once Relay and both chains confirm the fill.`, tx: rec.depositTx }, t)
    return { ok: true, hashes: r.hashes, plan, bridge: view(), feeVault: eth(st.feeEth) }
  }
  if (rec.hashes.length && (threw || r?.unsettled)) {
    event({ kind: 'buyback', title: 'Bridge deposit sent, outcome not known yet', detail: `${threw || r?.error || 'no receipt'}. The fees stay out of the vault until the chain says what became of the deposit; if it never lands they go back.`, tx: rec.hashes.at(-1) }, t)
    return { ok: false, pending: true, error: threw || r?.error, hashes: rec.hashes, plan, bridge: view() }
  }
  rec.status = 'failed'
  rec.doneAt = now()
  st.feeEth = (BigInt(st.feeEth) + value).toString()
  event({ kind: 'buyback', title: 'Bridging fees failed', detail: `${threw || r?.error || 'unknown error'}. Nothing left the treasury; the fees are back in the vault.`, tx: rec.hashes.at(-1) }, t)
  return { ok: false, error: threw || r?.error, hashes: rec.hashes, plan, bridge: undefined }
}

// ---------------------------------------------------------------- the automatic burn-all

/** The $RATCHET market making's collect for a burn-all (propamm/ratchetLp.ts collectForBurn), set by
 *  the worker. */
let collectForBurn: (minUsd: number) => Promise<{ ok: boolean; usd: number } | null> = async () => null
export function setCollectForBurn(f: (minUsd: number) => Promise<{ ok: boolean; usd: number } | null>) {
  collectForBurn = f
}

/** Whether a failed read is the node's positive answer "no such transaction" (`kind`), as opposed to a
 *  read that failed (a 429, a timeout, a node behind): only the first is evidence about a send. */
const notFound = (e: unknown, kind: typeof TransactionReceiptNotFoundError | typeof TransactionNotFoundError) =>
  e instanceof kind || (e instanceof BaseError && Boolean(e.walk((x) => x instanceof kind)))

/** What the chain says about a send written down before its broadcast (feeBooks.ts sendOutcome), and
 *  the successful hash and its logs when it landed. Every read keeps a failure apart from a "not found":
 *  a receipt read that failed counts as 'error' and makes the outcome pending, never failed, since a
 *  failed send puts its money back in the vault. `gone`: its nonce is taken by another transaction and
 *  the node positively knows no receipt for any of its hashes (read again after the nonce was seen
 *  taken); the caller keeps the time this was first seen (`goneAt`) and it counts only once it has
 *  held for a few minutes. */
async function outcomeOf(hashes: string[], nonce: number | undefined, at: number, goneAt?: number) {
  const receipts: SendRead[] = []
  let landed: { hash: string; logs: { address: string; topics: readonly string[]; data: string }[] } | undefined
  const read = async () => {
    receipts.length = 0
    for (const h of hashes) {
      try {
        const rc = await pub.getTransactionReceipt({ hash: h as Hex })
        receipts.push(rc.status === 'success' ? 'success' : 'reverted')
        if (rc.status === 'success') landed = { hash: h, logs: rc.logs }
      } catch (e) {
        receipts.push(notFound(e, TransactionReceiptNotFoundError) ? null : 'error')
      }
    }
  }
  await read()
  let gone = false
  let known: boolean | undefined = false
  if (hashes.length && !landed && receipts.some((x) => x === null || x === 'error')) {
    const used = await pub.getTransactionCount({ address: actor(), blockTag: 'latest' }).catch(() => undefined)
    if (used !== undefined && nonce !== undefined && used > nonce) {
      // it may have landed between the two reads; read after the nonce was seen taken, every hash must
      // be positively unknown (or reverted) for the nonce to count as gone
      await read()
      gone = !landed && receipts.every((x) => x === null || x === 'reverted')
    }
    for (const h of hashes) {
      try {
        await pub.getTransaction({ hash: h as Hex })
        known = true
      } catch (e) {
        if (!notFound(e, TransactionNotFoundError) && known === false) known = undefined
      }
    }
  }
  const firstGone = gone ? (goneAt ?? now()) : undefined
  return { out: sendOutcome({ hashes: hashes.length, receipts, nonceUsed: gone, nonceGoneMs: firstGone !== undefined ? now() - firstGone : 0, known, ageMs: now() - at }), landed, goneAt: firstGone }
}

/** After a restart (and before every burn-all), settles the sends written down before their broadcast
 *  whose outcome was not known: a buyback that landed is recorded, one that never can is put back in
 *  the vault; a change of dollar-pick fees that landed pays their due, one that did not leaves the
 *  dollars where they are. */
export async function resolveSends() {
  const st = s()
  if (!isLive() || !st.sends?.length) return
  for (const rec of [...st.sends]) {
    if (agent.stopping) return
    const { out, landed, goneAt } = await outcomeOf(rec.hashes, rec.nonce, rec.at, rec.goneAt)
    rec.goneAt = goneAt
    if (out === 'pending') continue
    st.sends = (st.sends ?? []).filter((x) => x !== rec)
    const t = now()
    if (rec.kind === 'buyback') {
      if (out === 'failed') {
        st.feeEth = (BigInt(st.feeEth) + BigInt(rec.wei)).toString()
        event({ kind: 'buyback', title: 'Buyback did not land', detail: `The swap ${rec.hashes.length ? 'never landed' : 'was never sent'}; its ${usd(eth(rec.wei) * st.ethUsd)} of fees are back in the vault.`, tx: rec.hashes.at(-1) }, t)
        continue
      }
      const r = st.ratchet
      let burned = 0
      for (const l of landed?.logs ?? []) {
        if (!r || l.address.toLowerCase() !== r.address.toLowerCase() || l.topics[0] !== '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef') continue
        if (`0x${(l.topics[2] ?? '').slice(26)}`.toLowerCase() !== DEAD.toLowerCase()) continue
        burned += units(BigInt(l.data), r.decimals)
      }
      const spentUsd = eth(rec.wei) * st.ethUsd
      st.buybacks.push({ id: `b${++st.seq}`, t: rec.at, eth: eth(rec.wei), usd: spentUsd, ratchet: burned, price: burned > 0 ? spentUsd / burned : 0, positions: activePositions().length + otherSources(), tx: landed!.hash, paper: false, ...(rec.auto ? { auto: true } : {}) })
      event({ kind: 'buyback', title: `Bought back and burned ${fmt(burned)} RATCHET`, detail: `${usd(spentUsd)} of fees${rec.auto ? ', burned automatically' : ''}; recorded once its outcome was read from the chain.`, tx: landed!.hash }, t)
    } else {
      if (out === 'failed') {
        event({ kind: 'buyback', title: 'Changing dollar-pick fees did not land', detail: 'Nothing changed hands; the fees stay in the treasury\'s dollars for the next burn-all.', tx: rec.hashes.at(-1) }, t)
        continue
      }
      // what its own Swap log paid (never what else reached the wallet); with no such log, its least
      const least = BigInt(rec.minOutWei ?? '0')
      const paid = rec.poolId ? swapOutOf(landed!.logs, ADDR.poolManager, rec.poolId, false) : undefined
      const got = paid !== undefined && paid >= least ? paid : least
      st.feeEth = (BigInt(st.feeEth) + got).toString()
      const g = st.propGiven?.picks
      if (rec.startedAt !== undefined) st.propGiven = { ...st.propGiven, picks: { startedAt: rec.startedAt, usd: (g && g.startedAt === rec.startedAt ? g.usd : 0) + (rec.usd ?? 0) } }
      event({ kind: 'buyback', title: `Added ${usd(rec.usd ?? 0)} of dollar pick fees to the burn`, detail: `Changed into ${eth(got).toPrecision(4)} ${NET.native} for the fee vault; recorded once its outcome was read from the chain.`, tx: landed!.hash }, t)
    }
  }
}

/** Elysium: moves each bridge on. A deposit whose outcome was not known is read from the chain (landed:
 *  sent; never can land: its fees go back to the vault). A sent one asks Relay, at most once a minute:
 *  filled on Robinhood Chain (arrived, still counted until Robinhood Chain credits it), or refunded (the
 *  automatic bridge stops until an owner books the refund and switches it back on). */
export async function resolveBridges() {
  const st = s()
  if (!isLive() || CONFIG.ratchetAddress) return
  for (const b of st.bridges ?? []) {
    const t = now()
    if (b.status === 'sending') {
      if (agent.stopping) return
      const { out, landed, goneAt } = await outcomeOf(b.hashes, b.nonce, b.at, b.goneAt)
      b.goneAt = goneAt
      if (out === 'landed') {
        b.status = 'sent'
        b.depositTx = landed!.hash
        b.depositId = depositOf(landed!.logs)?.depositId
        event({ kind: 'buyback', title: `Sent ${usd(b.sentUsd)} of fees to the bridge`, detail: 'The bridge deposit landed; recorded once its outcome was read from the chain.', tx: b.depositTx }, t)
      } else if (out === 'failed') {
        b.status = 'failed'
        b.doneAt = t
        st.feeEth = (BigInt(st.feeEth) + BigInt(b.sentWei)).toString()
        event({ kind: 'buyback', title: 'Bridge deposit did not land', detail: `Nothing left the treasury; its ${usd(b.sentUsd)} of fees are back in the vault.`, tx: b.hashes.at(-1) }, t)
      }
      continue
    }
    if (b.status !== 'sent' || t - (b.checkedAt ?? 0) < 60_000) continue
    b.checkedAt = t
    const r = await relayStatus(b.requestId).catch(() => undefined)
    if (r?.status === 'success') {
      b.status = 'arrived'
      b.fillTx = r.txHashes?.[0]
    } else if (r?.status === 'refund') {
      b.status = 'refund'
      b.doneAt = t
      st.bridgeOff ??= { at: t, why: `Relay refunded the bridge ${b.requestId}` }
      event({ kind: 'reject', title: `Relay refunded ${usd(b.sentUsd)} of bridged fees`, detail: 'The fees came back to the treasury on Elysium (Relay refunds in its own coin). The automatic bridge is off until an owner books the refund (bridgeRefundBooked) and switches it back on (bridgeOn).' }, t)
    } else if (r?.status === 'failure' && r.refundFailReason && !b.note) {
      b.note = `Relay: the fill and the refund failed (${r.refundFailReason})`
      st.bridgeOff ??= { at: t, why: b.note }
      event({ kind: 'reject', title: 'A bridge of fees is stuck at Relay', detail: `${b.note}. The automatic bridge is off until an owner looks at it.` }, t)
    }
  }
}

/** Elysium: the hub says which bridges Robinhood Chain credited (by request id): they leave what waits
 *  to be burned here, since they are in Robinhood Chain's vault now. */
export function markBridgesCredited(ids: string[]) {
  const st = s()
  const done = new Set(ids.map((x) => String(x).toLowerCase()))
  for (const b of st.bridges ?? []) {
    if (!done.has(b.requestId.toLowerCase()) || !(b.status === 'sending' || b.status === 'sent' || b.status === 'arrived')) continue
    b.status = 'credited'
    b.doneAt = now()
  }
}

/** A bridge Elysium sent, as the hub passes it on from Elysium's own books (or from Elysium's answer the
 *  moment its deposit went out), checked: a Relay request id, still on its way, amounts that make sense.
 *  Undefined for anything else. */
function expectedOf(b: { requestId?: string; status?: string; depositTx?: string; depositId?: string; quotedOutWei?: string; minOutWei?: string; outUsd?: number; at?: number; fillTx?: string }): NonNullable<AgentState['bridgesExpected']>[string] | undefined {
  const st = s()
  const id = String(b.requestId ?? '').toLowerCase()
  if (!/^0x[0-9a-f]{64}$/.test(id) || !['sending', 'sent', 'arrived'].includes(String(b.status))) return undefined
  // credited already, under its request id or by its fill (an owner's booking)
  if (Object.values(st.bridgedIn ?? {}).some((c) => c.requestId?.toLowerCase() === id)) return undefined
  if (typeof b.fillTx === 'string' && st.bridgedIn?.[b.fillTx.toLowerCase()]) return undefined
  try {
    const quoted = BigInt(String(b.quotedOutWei))
    const least = BigInt(String(b.minOutWei))
    if (quoted <= 0n || least <= 0n || least > quoted) return undefined
    return { requestId: id, depositTx: typeof b.depositTx === 'string' && /^0x[0-9a-fA-F]{64}$/.test(b.depositTx) ? b.depositTx : undefined, depositId: typeof b.depositId === 'string' ? b.depositId : undefined, quotedOutWei: quoted.toString(), minOutWei: least.toString(), outUsd: Number(b.outUsd) || 0, at: Number(b.at) || now(), note: st.bridgesExpected?.[id]?.note }
  } catch {
    return undefined
  }
}

/** How long a bridge pushed the moment its deposit went out is kept aside while Elysium's next report
 *  does not list it yet (Elysium reports after its next tick). */
const PUSHED_GRACE_MS = 10 * 60_000

/** Robinhood Chain: the bridges Elysium has sent and Robinhood Chain has not credited, as the hub passes
 *  them on from Elysium's own books every minute (never from an admin request). Their ETH is kept out of
 *  every book's reach until the credit, and only these can be credited (creditBridge). A bridge the hub
 *  pushed a moment ago (addBridgeExpected) stays while Elysium's report has not caught up with it. */
export function setBridgesExpected(list: { requestId?: string; status?: string; depositTx?: string; depositId?: string; quotedOutWei?: string; minOutWei?: string; outUsd?: number; at?: number; fillTx?: string }[]) {
  const st = s()
  if (!CONFIG.ratchetAddress) return
  const next: NonNullable<AgentState['bridgesExpected']> = {}
  const listed = new Set<string>()
  for (const b of list) {
    listed.add(String(b.requestId ?? '').toLowerCase())
    const e = expectedOf(b)
    if (e) next[e.requestId] = e
  }
  for (const [id, e] of Object.entries(st.bridgesExpected ?? {})) {
    // Elysium's report lists it (on its way or not any more): the report decides
    if (listed.has(id) || e.pushedAt === undefined || now() - e.pushedAt > PUSHED_GRACE_MS) continue
    if (expectedOf({ ...e, status: 'sent' })) next[id] = e
  }
  st.bridgesExpected = next
}

/** Robinhood Chain: one bridge whose deposit just went out on Elysium, pushed by the hub from Elysium's
 *  answer: its ETH is kept aside at once, before the minute's report (Relay fills about a second after
 *  the deposit). Only the hub sends it. */
export function addBridgeExpected(b: { requestId?: string; status?: string; depositTx?: string; depositId?: string; quotedOutWei?: string; minOutWei?: string; outUsd?: number; at?: number }) {
  const st = s()
  if (!CONFIG.ratchetAddress) return
  const e = expectedOf(b)
  if (!e) return
  const old = st.bridgesExpected?.[e.requestId]
  st.bridgesExpected = { ...st.bridgesExpected, [e.requestId]: { ...e, depositTx: e.depositTx ?? old?.depositTx, depositId: e.depositId ?? old?.depositId, pushedAt: now() } }
}

/** Elysium's chain, read from Robinhood Chain to check who sent a bridge deposit (Relay's status does
 *  not say). RPC_URL_ELYSIUM, or Elysium's public RPC. */
let elysiumClient: ReturnType<typeof createPublicClient> | undefined
const elysiumPub = () => (elysiumClient ??= createPublicClient({ transport: http(process.env.RPC_URL_ELYSIUM || 'https://rpc.elysium.kinetiq.xyz', { retryCount: 3, retryDelay: 1500, timeout: 30_000 }) }))

/** A transaction on this chain as a bridge fill: its receipt status, receiver, value and calldata. */
export async function readFill(hash: string): Promise<FillTx | undefined> {
  const [tx, rc] = await Promise.all([pub.getTransaction({ hash: hash as Hex }), pub.getTransactionReceipt({ hash: hash as Hex })]).catch(() => [undefined, undefined] as const)
  if (!tx || !rc) return undefined
  return { hash: tx.hash, ok: rc.status === 'success', to: tx.to ?? undefined, value: tx.value, input: tx.input }
}

/** Robinhood Chain: books a bridge's fill in the fee vault once every check passes (feeBooks.ts
 *  bridgeCredit): Relay says it succeeded, from Elysium, for the deposit Elysium wrote down, sent by the
 *  Elysium treasury (read on Elysium), filled once into this treasury within what Relay guaranteed and
 *  quoted, never credited before. Each request and each fill is credited once. Only a bridge the hub
 *  passed on from Elysium's books can be credited. Without "send": true, the checks alone. */
async function creditBridge(args: { requestId?: string; send?: boolean }) {
  const st = s()
  if (!CONFIG.ratchetAddress) throw new Error(`bridged fees are credited on the $RATCHET chain, not ${NET.name}`)
  const me = TREASURIES[CONFIG.chain as keyof typeof TREASURIES]
  const origin = Object.values(TREASURIES).find((x) => x !== me)
  if (!me || !origin || !isLive() || actor().toLowerCase() !== me.address.toLowerCase()) throw new Error(`bridged fees are credited only live, in the treasury ${me?.address ?? ''}`)
  const id = String(args.requestId ?? '').toLowerCase()
  const exp = st.bridgesExpected?.[id]
  if (!exp) throw new Error('no bridge with that request id is on its way from Elysium')
  if (!exp.depositTx) return { credited: false, why: 'its deposit has not landed on Elysium yet' }
  const status = await relayStatus(exp.requestId).catch(() => undefined)
  const depositFrom = await elysiumPub().getTransaction({ hash: exp.depositTx as Hex }).then((x) => x.from, () => undefined)
  const fillHash = status?.status === 'success' && status.txHashes?.length === 1 ? status.txHashes[0] : undefined
  const fill = fillHash ? await readFill(fillHash) : undefined
  const check = () => bridgeCredit({ expected: { requestId: exp.requestId, depositTx: exp.depositTx!, depositId: exp.depositId, quotedOutWei: BigInt(exp.quotedOutWei), minOutWei: BigInt(exp.minOutWei) }, status, depositFrom, fill, credited: st.bridgedIn ?? {}, from: origin, to: { chainId: me.chainId, address: actor() } })
  const c = check()
  if (!c.ok) {
    if (c.final && exp.note !== c.why) {
      exp.note = c.why
      event({ kind: 'reject', title: 'Bridged fees not credited', detail: `${c.why}. An owner should check the request ${exp.requestId}; if its fill did pay this treasury, book it with feesArrived (or feesArrivedOverride for a fill paid through a contract) giving the fill's hash and "requestId": "${exp.requestId}", which also closes the bridge on Elysium.` })
    }
    return { credited: false, why: c.why, final: Boolean(c.final) }
  }
  if (args.send !== true) return { credited: false, wouldCredit: eth(c.wei), fillTx: c.fillTx, note: 'Add "send": true to book it in the fee vault.' }
  return alone(async () => {
    // checked again with the agent to itself: a fill is booked once
    const again = check()
    if (!again.ok || !st.bridgesExpected?.[id]) return { credited: false, why: again.ok ? 'credited already' : again.why }
    // Only what the wallet still holds of it is booked. Relay pays about a second after the deposit and
    // the coin is kept aside only from when the hub passes the bridge on: another book may have spent it
    // in between, and booking it anyway would make the buyback burn treasury capital.
    agent.walletWei = await walletEth()
    const others = expectedWei() - BigInt(exp.quotedOutWei)
    const kept = BigInt(st.feeEth) + reservedNative() + spareNativeWei() + unbookedFeeWei() + (others > 0n ? others : 0n)
    const wei = bridgeCreditable({ fillWei: again.wei, walletWei: agent.walletWei, floorWei: feeFloorWei(), keptWei: kept })
    const short = again.wei - wei
    st.feeEth = (BigInt(st.feeEth) + wei).toString()
    st.bridgedIn = { ...st.bridgedIn, [again.fillTx.toLowerCase()]: { requestId: exp.requestId, fillTx: again.fillTx, wei: wei.toString(), at: now(), depositTx: exp.depositTx, ...(short > 0n ? { shortWei: short.toString() } : {}) } }
    delete st.bridgesExpected![id]
    const shortNote = short > 0n ? ` Only ${usd(eth(wei) * st.ethUsd)} of the ${usd(eth(again.wei) * st.ethUsd)} it paid is still in the wallet beside what every book keeps there: the rest was spent before it could be kept aside, so it is not booked (the buyback never burns the treasury's own ETH).` : ''
    event({ kind: 'buyback', title: `${usd(eth(wei) * st.ethUsd)} of bridged fees arrived`, detail: `Fees earned on Elysium, bridged through Relay; Relay and both chains confirmed the fill. They burn with the next buyback.${shortNote}`, tx: again.fillTx })
    saveState(st)
    return { credited: true, wei: wei.toString(), eth: eth(wei), ...(short > 0n ? { shortWei: short.toString() } : {}), fillTx: again.fillTx, feeVault: eth(st.feeEth) }
  })
}

/** What each part a burn-all could move holds now (dollars by part name), as the worker counts it for the
 *  hub (server/worker.ts); saved when a burn-all ends (st.burnAllLeft), see feeBooks.ts clearableNow. */
let burnParts: () => Record<string, number> = () => ({})
export function setBurnParts(f: () => Record<string, number>) {
  burnParts = f
}
/** A burn-all ran to its end: what every part still holds is written down, so a part it could not move
 *  counts toward the next one only once new fees grow it. */
function noteBurnAllLeft(t: number) {
  try {
    s().burnAllLeft = { at: t, parts: burnParts() }
  } catch (e) {
    console.error('[agent] could not note what the burn-all left:', errText(e).slice(0, 200))
  }
}
/** Why a burn-all under way must stop before its next step, or '': the server shutting down, the owner's
 *  switch (burnAllOff, set while it runs: the admin action does not wait for it), BURN_ALL_USD=0, or the
 *  agent paused. */
function burnAllHalt() {
  const st = s()
  if (agent.stopping) return 'the server is shutting down'
  if (st.burnAllOff) return `switched off by an owner: ${st.burnAllOff.why}`
  if (!(CONFIG.burnAllUsd > 0)) return 'the automatic burn-all is off (BURN_ALL_USD=0)'
  if (st.paused) return 'the agent was paused'
  return ''
}

/** Robinhood Chain: the automatic burn-all, sent by the hub once what waits to be burned on every chain
 *  passes CONFIG.burnAllUsd (or by the operator with "send": true). With the agent to itself, step by
 *  step, stopping between steps when the server shuts down or the owner switches it off: settle any send
 *  left open by a restart; collect every position's fees and sell their fee tokens worth
 *  CONFIG.burnAllStepMinUsd each; collect the $RATCHET market making's fees; set the fee books aside (the
 *  dollar picks' fees changed from their dollars); then one buyback of the whole vault, burned to the
 *  dead address. A buyback that cannot finish now stays pending (maybeBuyback tries again every 15
 *  minutes). At most one an hour. */
async function burnAll(args: { send?: boolean }) {
  const st = s()
  if (!CONFIG.ratchetAddress) throw new Error(`$RATCHET does not trade on ${NET.name}: its burn-all is burnAllSweep (collect and bridge)`)
  if (!isLive()) throw new Error('the burn-all runs only live')
  if (!(CONFIG.burnAllUsd > 0)) throw new Error('the automatic burn-all is off (BURN_ALL_USD=0)')
  if (st.burnAllOff) throw new Error(`the automatic burn-all is off: ${st.burnAllOff.why} (burnAllOn switches it back on)`)
  if (st.paused) throw new Error('the agent is paused: no buyback until it resumes')
  if (args.send !== true) return { plan: 'collect every fee worth $0.25 or more, set the fee books aside, change the dollar picks\' fees into ETH, then buy back and burn the whole fee vault', feeVaultUsd: eth(st.feeEth) * st.ethUsd, lastBurnAll: st.lastBurnAll ?? null, note: 'Add "send": true to run it now.' }
  return alone(async () => {
    const t = now()
    if (st.lastBurnAll && t - st.lastBurnAll < HOUR) throw new Error('the last burn-all started less than an hour ago')
    const why0 = burnAllHalt()
    if (why0) throw new Error(`the burn-all did not start: ${why0}`)
    st.lastBurnAll = t
    // a new burn-all replaces any earlier pending one, and its spike-check refusals count from its own
    endBurnAll()
    saveState(st)
    const steps: string[] = []
    const vaultUsd = () => eth(st.feeEth) * st.ethUsd
    const stop = (why: string) => {
      steps.push(`stopped: ${why}`)
      return { ok: false, stopped: true, why, steps, feeVaultUsd: vaultUsd() }
    }
    await resolveSends()
    if (st.sends?.length) steps.push(`${st.sends.length} earlier send(s) still settling`)
    if (burnAllHalt()) return stop(burnAllHalt())
    agent.walletWei = await walletEth()
    const v0 = vaultUsd()
    await maybeCollect(true)
    steps.push(`positions collected: vault ${usd(v0)} -> ${usd(vaultUsd())}`)
    if (burnAllHalt()) return stop(burnAllHalt())
    const rlp = await collectForBurn(CONFIG.burnAllStepMinUsd).catch((e: Error) => ({ ok: false, usd: 0, error: errText(e) }))
    if (rlp) steps.push(`$RATCHET market making ${rlp.ok ? `collected ${usd(rlp.usd)}` : 'collect failed'}`)
    if (burnAllHalt()) return stop(burnAllHalt())
    const v1 = vaultUsd()
    await maybeBookPropProfit(true)
    steps.push(`fee books set aside: vault ${usd(v1)} -> ${usd(vaultUsd())}`)
    if (burnAllHalt()) return stop(burnAllHalt())
    if (vaultUsd() < CONFIG.burnAllStepMinUsd) {
      steps.push(`the vault holds ${usd(vaultUsd())}, under ${usd(CONFIG.burnAllStepMinUsd)}: nothing to buy back`)
      noteBurnAllLeft(t)
      return { ok: true, steps, feeVaultUsd: vaultUsd() }
    }
    st.burnAllPending = { since: t, lastTry: t, tries: 1 }
    const b = await buyback(t, 'auto')
    steps.push(b.ok ? `bought back and burned ${fmt(b.burned ?? 0)} RATCHET with ${usd(b.spentUsd ?? 0)}` : `buyback waits: ${b.error}`)
    if (!b.ok && !b.pending) endBurnAll()
    if (b.ok && vaultUsd() < CONFIG.burnAllStepMinUsd) endBurnAll()
    noteBurnAllLeft(t)
    return { ok: b.ok, steps, burned: b.burned ?? 0, tx: b.tx ?? null, feeVaultUsd: vaultUsd(), pending: Boolean(st.burnAllPending) }
  })
}

/** Elysium: its part of the burn-all, sent by the hub before Robinhood Chain's: settle the bridges, collect
 *  every fee worth CONFIG.burnAllStepMinUsd, set the fee books aside, then bridge the vault to Robinhood
 *  Chain once it holds CONFIG.bridgeMinUsd (unless AUTO_BRIDGE=off or the owner's bridgeOff). It stops
 *  between steps like burnAll; the owner's bridgeOff is read again right before the bridge. */
async function burnAllSweep(args: { send?: boolean }) {
  const st = s()
  bridgeEnds()
  if (!(CONFIG.burnAllUsd > 0)) throw new Error('the automatic burn-all is off (BURN_ALL_USD=0)')
  if (st.burnAllOff) throw new Error(`the automatic burn-all is off on ${NET.name}: ${st.burnAllOff.why}`)
  if (args.send !== true) return { plan: `collect every fee worth $0.25 or more, set the fee books aside, then bridge the vault to Robinhood Chain once it holds ${usd(CONFIG.bridgeMinUsd)}`, feeVaultUsd: eth(st.feeEth) * st.ethUsd, autoBridge: CONFIG.autoBridge && !st.bridgeOff, note: 'Add "send": true to run it now.' }
  return alone(async () => {
    const t = now()
    if (st.lastBurnAll && t - st.lastBurnAll < HOUR) throw new Error('the last burn-all on this chain started less than an hour ago')
    st.lastBurnAll = t
    saveState(st)
    const steps: string[] = []
    const stop = (why: string) => {
      steps.push(`stopped: ${why}`)
      return { ok: false, stopped: true, why, bridged: false, steps, feeVaultUsd: eth(st.feeEth) * st.ethUsd }
    }
    // pausing holds new positions only; the sweep moves fees, so it does not stop for a pause
    const halt = () => (burnAllHalt() === 'the agent was paused' ? '' : burnAllHalt())
    await resolveBridges()
    if (halt()) return stop(halt())
    agent.walletWei = await walletEth()
    await maybeCollect(true)
    if (halt()) return stop(halt())
    await maybeBookPropProfit(true)
    if (halt()) return stop(halt())
    const vaultUsd = eth(st.feeEth) * st.ethUsd
    steps.push(`fees collected and set aside: vault ${usd(vaultUsd)}`)
    const due = bridgeDue({ vaultUsd, minUsd: CONFIG.bridgeMinUsd, on: CONFIG.autoBridge && !st.bridgeOff, bridges: st.bridges ?? [] })
    if (!due.go) {
      steps.push(`no bridge: ${due.why}`)
      noteBurnAllLeft(t)
      return { ok: true, bridged: false, steps, feeVaultUsd: vaultUsd }
    }
    const r = await bridgeOut(BigInt(st.feeEth), t, true)
    steps.push(r.ok ? `bridged ${usd(r.plan.sentUsd)}, about ${usd(r.plan.arrivesUsd)} arrives` : `bridge ${r.pending ? 'sent, outcome not known yet' : `failed: ${r.error}`}`)
    noteBurnAllLeft(t)
    return { ok: r.ok, bridged: r.ok, requestId: r.plan.requestId, bridge: r.bridge ?? null, steps, feeVaultUsd: eth(st.feeEth) * st.ethUsd }
  })
}

/** What the burn-all shows the hub and the site: its last start, a buyback waiting to finish, the owner's
 *  switches, and on Elysium the bridges (newest last) and on Robinhood Chain the requests credited. */
export function burnAllView() {
  const st = s()
  const open = (st.bridges ?? []).filter((b) => b.status === 'sending' || b.status === 'sent' || b.status === 'arrived' || b.status === 'refund')
  return {
    thresholdUsd: CONFIG.burnAllUsd,
    lastBurnAll: st.lastBurnAll ?? null,
    pending: st.burnAllPending ?? null,
    spikeSince: st.spikeSince ?? null,
    off: st.burnAllOff ?? null,
    bridgeOff: st.bridgeOff ?? null,
    autoBridge: !CONFIG.ratchetAddress && CONFIG.autoBridge,
    bridgeMinUsd: CONFIG.bridgeMinUsd,
    sends: (st.sends ?? []).map((x) => ({ kind: x.kind, at: x.at, hashes: x.hashes })),
    bridges: [...open, ...(st.bridges ?? []).filter((b) => !open.includes(b)).slice(-10)],
    credited: Object.values(st.bridgedIn ?? {}).map((c) => c.requestId).filter((x): x is string => Boolean(x)),
    // every fill booked, by hash: a bridge credited by its fill alone (an owner's booking) is closed too
    creditedFills: Object.keys(st.bridgedIn ?? {}),
    expected: Object.keys(st.bridgesExpected ?? {}),
  }
}

/** Elysium: the fees on their way across the bridge or refunded, for what waits to be burned. */
export function bridgeParts() {
  return inTransit((s().bridges ?? []).map((b) => ({ requestId: b.requestId, status: b.status, outUsd: b.outUsd, sentUsd: b.sentUsd })))
}

// ---------------------------------------------------------------- capital the owners move


const outName = (to: 'hype' | 'usdc') => (to === 'usdc' ? 'USDC' : 'HYPE')
const outCurrency = (to: 'hype' | 'usdc') => (to === 'usdc' ? RELAY_STABLE[TREASURIES.elysium.chainId] : ETH) as Address

/** bridgeCapital {usd, to?: 'hype' | 'usdc', send?, again?}: moves `usd` of the Robinhood Chain treasury's
 *  USDG to the Elysium treasury through Relay, paid there in HYPE (the default; USDC is a plan only, as
 *  nothing on Elysium holds arriving USDC from the pool arbitrage). Capital, not fees: the fee vault, the
 *  fees waiting to be set aside and the burn's books are not touched, and only USDG no other book keeps is
 *  moved. Relay's quote is checked (relay.ts checkRelayCapitalQuote: the two treasuries, the two chains,
 *  USDG in for exactly the amount, the coin asked out, an approval of exactly that to the deposit's
 *  target, Relay's depository, the deposit paying for the quoted order, which pays and refunds only the
 *  treasuries, at least 99.5% guaranteed, at most 1% in fees), both transactions are simulated, then sent
 *  under the agent's lock with a fresh quote. Before anything is broadcast the move is written down as
 *  'sending', so a restart never loses it; a second move is refused while one is unsettled or was sent in
 *  the last half hour, unless "again": true. The move stays pending until Relay's fill is seen on Elysium
 *  (capitalDue), with what really arrived. Nothing spends what arrives on its own: the hub holds it on
 *  Elysium until pickAdd puts it in. {check: true}: asks Relay about the open moves now.
 *  An owner action: without "send": true it returns the plan. */
async function bridgeCapital(args: Record<string, unknown>) {
  const st = s()
  if (CONFIG.chain !== 'robinhood') throw new Error("bridgeCapital runs on Robinhood Chain: it moves that treasury's USDG to Elysium")
  if (args.check === true) {
    // where the moves sent so far stand: Relay's status, and what arrived on Elysium (under the lock, so
    // the tick's own check never books the same arrival twice)
    return alone(async () => {
      for (const c of (st.capital ?? []).filter((x) => x.status === 'pending' || x.status === 'sending' || remeasureDue(x))) await checkCapital(c)
      return { transfers: capitalView() }
    })
  }
  const from = TREASURIES.robinhood
  if (!isLive() || actor().toLowerCase() !== from.address.toLowerCase()) throw new Error(`moving capital runs only live, from the treasury ${from.address}. Nothing was sent.`)
  const to = String(args.to ?? 'hype')
  if (to !== 'hype' && to !== 'usdc') throw new Error('"to" is "hype" (the default) or "usdc". Nothing was sent.')
  if (to === 'usdc' && args.send === true) throw new Error('moving capital as USDC is a plan only: nothing on Elysium holds arriving USDC, and the pool arbitrage would trade it. Move it as HYPE. Nothing was sent.')
  const usdIn = Number(args.usd)
  if (!Number.isFinite(usdIn) || usdIn <= 0) throw new Error('give "usd", the USDG to move (for example 50). Nothing was sent.')
  const dec = NET.usd.stableDecimals
  const amountIn = BigInt(Math.round(usdIn * 10 ** dec))
  const dollars = (x: bigint) => usd(Number(x) / 10 ** dec)
  // set once anything may have been broadcast: an error before it means surely nothing left
  let broadcast = false
  const run = async () => {
    if (args.send === true) {
      const refused = capitalSendRefusal(st.capital ?? [], now(), args.again === true)
      if (refused) throw new Error(refused)
      const waiting = unsettledTxs()
      if (waiting.length) throw new Error(`a transaction sent earlier has no receipt yet (${waiting[0].hash}); try again once it settles`)
    }
    const bal = (await pub.readContract({ address: NET.addr.stable, abi: erc20Abi, functionName: 'balanceOf', args: [from.address] })) as bigint
    // every other book's dollars and the agent's own (stableKept, the same reading the burn-all's change of
    // the dollar picks' fees uses), and those fees themselves, which are the burn's
    const picksDue = picksDueStableRaw()
    const kept = stableKept() + picksDue
    const free = bal > kept ? bal - kept : 0n
    if (amountIn > free) throw new Error(`only ${dollars(free)} of the treasury's ${dollars(bal)} USDG is free (the rest is other books'${picksDue > 0n ? `, and ${dollars(picksDue)} of dollar pick fees waiting for the burn` : ''})`)
    const q = await relayCapitalQuote(amountIn, to)
    const txs: Tx[] = [
      { ...q.approve, label: `let Relay's depository take exactly ${dollars(amountIn)} of USDG` },
      { ...q.deposit, label: `move ${dollars(amountIn)} of USDG to the Elysium treasury via Relay` },
    ]
    const sim = await simulate(from.address, txs)
    const bad = sim.findIndex((c) => !c.status)
    if (bad >= 0) throw new Error(`${txs[bad].label} would revert: ${sim[bad].error ?? 'no reason'}`)
    const gas = sim.reduce((a, c) => a + c.gasUsed, 0n)
    const gasWei = gas * (await pub.getGasPrice())
    // gas is the only native coin it uses; never the fees the wallet holds for the burn
    agent.walletWei = await walletEth()
    const feeBooks = BigInt(st.feeEth) + unbookedFeeWei() + expectedWei() + feesInFlightWei()
    if (agent.walletWei - (gasWei * 3n) / 2n < feeBooks) throw new Error(`the wallet's ${eth(agent.walletWei)} ${NET.native} cannot pay the gas without touching the fees it holds for the burn`)
    const out = (x: bigint) => Number(x) / 10 ** q.outDecimals
    const plan = {
      from: from.address, to: TREASURIES.elysium.address, route: `USDG on Robinhood Chain to ${outName(to)} on Elysium, through Relay`,
      sends: { usdg: Number(amountIn) / 10 ** dec, usd: q.inUsd },
      quotedOut: { [outName(to)]: out(q.outRaw), usd: q.outUsd, raw: q.outRaw.toString() },
      minimumOut: { [outName(to)]: out(q.minOutRaw), usd: (q.outUsd * Number(q.minOutRaw)) / Number(q.outRaw), raw: q.minOutRaw.toString() },
      relayFeesUsd: q.feeUsd, lostUsd: q.lostUsd, gasUsd: eth(gasWei) * st.ethUsd, seconds: q.seconds, requestId: q.requestId, orderId: q.orderId, status: q.status,
      refunds: q.refunds,
      usdgFree: Number(free) / 10 ** dec,
      txs: txs.map((x) => ({ to: x.to, label: x.label, data: x.data, value: '0' })),
      simulated: `ok, ${gas} gas for ${txs.length} transactions`,
    }
    if (args.send !== true) return { plan, open: capitalSendRefusal(st.capital ?? [], now(), false), pending: capitalView(), note: to === 'usdc' ? 'A plan only: USDC cannot be sent yet, as nothing on Elysium would hold it.' : 'Add "send": true to send it (an owner action: ADMIN_OWNER_ACTIONS=on). The HYPE that arrives waits in the Elysium treasury for pickAdd.' }
    const t = now()
    // written down before anything is broadcast: a restart from here on still knows the move (by
    // Relay's request id) and asks Relay what became of it
    const tr: CapitalTransfer = {
      requestId: q.requestId, orderId: q.orderId, inTx: '', to, amountIn: amountIn.toString(), amountInUsd: q.inUsd,
      expectedOut: q.outRaw.toString(), minOut: q.minOutRaw.toString(), outDecimals: q.outDecimals, expectedOutUsd: q.outUsd, feeUsd: q.feeUsd,
      refunds: q.refunds, holdKey: typeof args.holdKey === 'string' ? args.holdKey : undefined, createdAt: t, status: 'sending',
    }
    st.capital = [...(st.capital ?? []), tr]
    try {
      saveState(st)
    } catch (e) {
      st.capital = st.capital.filter((x) => x !== tr)
      throw e
    }
    broadcast = true
    let r: Awaited<ReturnType<Exec['step']>>
    try {
      r = await new Exec(BigInt(st.paperEth)).step(txs)
    } catch (e) {
      // a send that failed may still have reached the node: kept as 'sending' until Relay says
      tr.error = errText(e)
      event({ kind: 'reject', title: 'Moving capital: outcome not known yet', detail: `Sending ${dollars(amountIn)} of USDG to Elysium failed part way (${tr.error.slice(0, 160)}). The deposit may have gone: the agent asks Relay about request ${q.requestId} until it knows, and no other move is sent meanwhile.` }, t)
      console.error(`[agent] capital: sending ${q.requestId} failed part way, outcome unknown: ${tr.error}`)
      try { saveState(st) } catch {}
      return { ok: false, sent: 'unknown', error: tr.error, transfer: capitalOne(tr), plan }
    }
    const o = depositOutcome(r)
    tr.approveTx = r.hashes[0]
    tr.inTx = r.hashes[1] ?? ''
    if (o.sent === false) {
      // the deposit did not go: nothing left the treasury; an approval that landed is taken back
      tr.status = 'unsent'
      tr.error = r.error
      let reset: string | undefined
      if (o.approved === true) {
        const zero = { to: q.approve.to, data: ('0x095ea7b3' + q.deposit.to.slice(2).toLowerCase().padStart(64, '0') + '0'.repeat(64)) as Hex, value: 0n, label: "take back Relay's USDG allowance" }
        const z = await new Exec(BigInt(st.paperEth)).step([zero]).catch((e: unknown) => ({ ok: false, error: errText(e), hashes: [] as string[] }))
        reset = z.ok ? z.hashes[0] : `could not take the allowance back (${z.error ?? 'error'}): ${dollars(amountIn)} stays approved to ${q.deposit.to}`
      } else if (o.approved === 'unknown') reset = `the approval has no receipt yet: if it lands, ${dollars(amountIn)} stays approved to ${q.deposit.to} until it is taken back`
      event({ kind: 'reject', title: 'Moving capital failed', detail: `${r.error ?? 'unknown error'} Nothing left the treasury.${reset ? ` Allowance: ${reset}.` : ''}`, tx: r.hashes.at(-1) }, t)
      console.error(`[agent] capital: ${q.requestId} not sent: ${r.error ?? 'unknown error'}`)
      try { saveState(st) } catch {}
      return { ok: false, sent: false, error: r.error, hashes: r.hashes, allowanceReset: reset, transfer: capitalOne(tr), plan }
    }
    tr.status = 'pending'
    if (o.sent === 'unknown') tr.error = r.error
    event({ kind: 'exit', title: `Sent ${dollars(amountIn)} of capital to Elysium`, detail: `An owner moved ${dollars(amountIn)} of the treasury's USDG through Relay to the Elysium treasury, to arrive as about ${out(q.outRaw).toFixed(6)} ${outName(to)} (${usd(q.outUsd)}, at least ${out(q.minOutRaw).toFixed(6)}). Capital, not fees: nothing is booked for the burn.${o.sent === 'unknown' ? ` The deposit has no receipt yet (${r.error ?? ''}); Relay is asked until it fills.` : ''}`, tx: tr.inTx }, t)
    console.log(`[agent] capital: sent ${dollars(amountIn)} USDG to Elysium as ${outName(to)} (Relay ${q.requestId}, deposit ${tr.inTx})`)
    try { saveState(st) } catch {}
    // Relay fills in seconds: wait up to a minute for it, the tick checks after that
    for (let i = 0; i < 20 && o.sent === true && tr.status === 'pending'; i++) {
      await sleep(3_000)
      await checkCapital(tr)
    }
    try { saveState(st) } catch {}
    return { ok: r.ok, sent: o.sent, error: r.error, hashes: r.hashes, transfer: capitalOne(tr), plan }
  }
  if (args.send !== true) return run()
  try {
    return await alone(run)
  } catch (e) {
    // the hub lets the HYPE held on Elysium go only on this mark
    if (!broadcast) throw new Error(`${errText(e)}. Nothing was sent.`)
    throw e
  }
}

const capitalOne = (c: CapitalTransfer) => {
  const out = (x?: string) => (x === undefined ? null : Number(BigInt(x)) / 10 ** c.outDecimals)
  return { requestId: c.requestId, orderId: c.orderId ?? null, status: c.status, relay: c.relay ?? null, to: outName(c.to), sentUsd: c.amountInUsd, expected: out(c.expectedOut), minimum: out(c.minOut), arrived: out(c.amountOut), outTx: c.outTx ?? null, measured: c.measured ?? null, flag: c.flag ?? null, error: c.error ?? null, inTx: c.inTx || null, holdKey: c.holdKey ?? null, createdAt: c.createdAt, arrivedAt: c.arrivedAt ?? null }
}
const capitalView = () => (s().capital ?? []).slice(-5).map(capitalOne)

/** Where a refund landed: its transaction looked up on both chains, with the coin Relay's order refunds
 *  there; or, when it cannot be found, every route the order allowed. */
async function refundWhere(c: CapitalTransfer, hashes: string[]) {
  const coin = (chain: string) => {
    const r = (c.refunds ?? []).find((x) => x.chainId === chain)
    return r ? (r.currency.toLowerCase() === RELAY_STABLE[TREASURIES.elysium.chainId] ? 'USDC' : r.currency.toLowerCase() === RELAY_STABLE[TREASURIES.robinhood.chainId] ? 'USDG' : r.currency) : 'its coin'
  }
  for (const h of hashes) {
    if (await pub.getTransactionReceipt({ hash: h as Hex }).catch(() => undefined)) return `to the Robinhood Chain treasury in ${coin('robinhood')} (${h})`
    if (await readerFor(TREASURIES.elysium.chainId).getTransactionReceipt({ hash: h as Hex }).catch(() => undefined)) return `to the Elysium treasury in ${coin('elysium')} (${h})`
  }
  const routes = (c.refunds ?? []).map((r) => `${r.chainId === 'elysium' ? 'the Elysium treasury' : 'the Robinhood Chain treasury'} in ${coin(r.chainId)}`)
  return `to one of the order's refund routes (${routes.join(' or ') || 'the treasury'}); Relay shows no refund transaction yet`
}

/** Asks Relay where an open move stands; once its fill is on Elysium, books what really arrived. */
async function checkCapital(c: CapitalTransfer) {
  try {
    // Relay's one status read (relay.ts relayStatus); no answer counts as not seen yet
    const a = await relayStatus(c.requestId)
    const r = { status: a?.status ?? 'unknown', failReason: a?.failReason, refundFailReason: a?.refundFailReason, ...statusHashes(a ?? {}) }
    c.relay = r.status
    c.checkedAt = now()
    const stage = capitalStage(r)
    // a fill seen before whose arrival could not be measured: looked at once more, only as a fill
    const again = remeasureDue(c)
    if (again && stage !== 'filled') {
      if (stage !== 'unseen') c.remeasuredAt = now()
      return
    }
    if (c.status === 'sending') {
      if (stage === 'unseen') {
        if (now() - c.createdAt > 6 * HOUR && !c.unseenTold) {
          c.unseenTold = true
          event({ kind: 'reject', title: 'Relay has not seen a capital deposit', detail: `Relay has no deposit for the move of ${usd(c.amountInUsd)} (request ${c.requestId}) after 6 hours. Check the treasury's transactions to Relay's depository: if none landed, nothing left, and "again": true sends a new move.` })
        }
        return
      }
      c.status = 'pending'
      if (!c.inTx && r.inTxHashes[0]) c.inTx = r.inTxHashes[0]
      console.log(`[agent] capital: Relay has the deposit for ${c.requestId} (${r.status})`)
    }
    if (stage === 'refunded' || stage === 'failed') {
      c.status = stage
      const where = stage === 'refunded' ? await refundWhere(c, r.txHashes) : ''
      const text = stage === 'refunded'
        ? `Relay could not fill the move of ${usd(c.amountInUsd)} to Elysium (${r.failReason ?? 'no reason given'}) and refunded it ${where}. The HYPE held for it on Elysium is let go there.`
        : `Relay's fill of the move of ${usd(c.amountInUsd)} to Elysium failed (${r.failReason ?? 'no reason given'}) and no refund will follow on its own (${r.refundFailReason}): the owners must ask Relay about request ${c.requestId}. The HYPE held for it on Elysium is let go there.`
      event({ kind: 'reject', title: stage === 'refunded' ? 'Moving capital was refunded' : 'Moving capital failed at Relay', detail: text, tx: r.txHashes[0] ?? c.inTx })
      console.error(`[agent] capital: ${text}`)
      return
    }
    if (stage !== 'filled' || !r.txHashes.length) return
    // a fill through a contract is measured by the treasury's balance change across its block, when no
    // other transaction of the treasury (or the multisig) is in that block (relay.ts blockChange)
    const got = await arrivedOf(readerFor(TREASURIES.elysium.chainId), r.txHashes as Hex[], TREASURIES.elysium.address, outCurrency(c.to), c.orderId, [SAFE_ADDRESS])
    const flag = arrivalFlag(got.raw, BigInt(c.minOut), BigInt(c.expectedOut), got.exact)
    if (!bookArrival(c, got, flag, again, now())) {
      // measured again and still not on its own: the owners' to check, as before; nothing asks again
      console.error(`[agent] capital: ${c.requestId} measured again, still not on its own (${got.how}); for the owners to check`)
      return
    }
    const amt = Number(got.raw) / 10 ** c.outDecimals
    const exp = Number(BigInt(c.expectedOut)) / 10 ** c.outDecimals
    const measured = got.byBalance ? ` Relay's fill paid through a contract, so it was measured as the treasury's balance change across the fill's block, the only transaction of ours there${again ? ' (measured again after it was first flagged)' : ''}.` : ''
    const text = `${amt.toFixed(6)} ${outName(c.to)} arrived in the Elysium treasury for the ${usd(c.amountInUsd)} of USDG sent (Relay quoted ${exp.toFixed(6)}, at least ${(Number(BigInt(c.minOut)) / 10 ** c.outDecimals).toFixed(6)}).${measured}${flag ? ` For the owners to check: ${flag}.` : ''} It waits there for the owners; nothing spends it on its own.`
    event({ kind: flag ? 'reject' : 'enter', title: `Capital arrived on Elysium: ${amt.toFixed(4)} ${outName(c.to)}${flag ? ' (check it)' : ''}`, detail: text, tx: c.outTx })
    console.log(`[agent] capital: ${text} (fill ${got.fills.join(', ')}, ${got.how})`)
  } catch (e) {
    console.error(`[agent] capital: checking ${c.requestId} failed, trying again later: ${errText(e).slice(0, 200)}`)
  }
}

/** Every minute while a move is open (every 15 minutes after its first hour), where it stands; and, on
 *  the receiving chain, whether a move something is held for was refunded. */
let capitalCheckedAt = 0
let holdsCheckedAt = 0
async function capitalDue() {
  await holdsDue()
  const due = (s().capital ?? []).filter((c) => c.status === 'pending' || c.status === 'sending' || remeasureDue(c))
  if (!due.length) return
  const wait = due.every((c) => now() - c.createdAt > HOUR) ? 15 * 60_000 : 60_000
  if (now() - capitalCheckedAt < wait) return
  capitalCheckedAt = now()
  for (const c of due) await checkCapital(c)
}

/** A hold on capital coming in goes when Relay refunds its move (or fails it with no refund to come):
 *  the coin will not arrive, and holding it would keep every book here from coin it does have. */
async function holdsDue() {
  const st = s()
  const due = (st.capitalHolds ?? []).filter((h) => h.requestId && !h.filled)
  if (!due.length) return
  const wait = due.every((h) => now() - h.at > HOUR) ? 15 * 60_000 : 60_000
  if (now() - holdsCheckedAt < wait) return
  holdsCheckedAt = now()
  for (const h of due) {
    try {
      const stage = capitalStage((await relayStatus(h.requestId!)) ?? {})
      if (stage === 'filled') h.filled = true
      if (stage !== 'refunded' && stage !== 'failed') continue
      st.capitalHolds = (st.capitalHolds ?? []).filter((x) => x.key !== h.key)
      const text = `Relay ${stage === 'refunded' ? 'refunded' : 'failed with no refund to come'} the move of capital to this treasury (request ${h.requestId}), so the ${eth(h.wei).toFixed(6)} ${NET.native} (${usd(h.usd)}) held for it is free again.`
      event({ kind: 'reject', title: 'Capital held for the owners let go', detail: text })
      console.log(`[agent] capital: ${text}`)
    } catch (e) {
      console.error(`[agent] capital: asking Relay about the hold ${h.key} failed, trying again later: ${errText(e).slice(0, 200)}`)
    }
  }
  if (!st.capitalHolds?.length) st.capitalHolds = undefined
  try { saveState(st) } catch {}
}

/** capitalIncoming (sent by the hub on the receiving chain around bridgeCapital): holds native coin for
 *  one move of capital, so nothing spends it before pickAdd puts it in. {usd, key}: holds that many
 *  dollars of it under `key`; {key, requestId}: names Relay's request for the hold, so it goes on its own
 *  if Relay refunds the move; {key, cancel: true}: takes that hold back (nothing was sent);
 *  {release: true, key?}: lets one hold, or all of them, go (an owner decided otherwise); {check: true}:
 *  asks Relay now about the moves held for; {}: lists them. Not an owner action: it only ever holds coin
 *  back, or lets it go when Relay says it will not come. */
async function capitalIncoming(args: Record<string, unknown>) {
  const st = s()
  if (args.check === true) {
    holdsCheckedAt = 0
    await alone(holdsDue)
  }
  let holds = [...(st.capitalHolds ?? [])]
  const was = holdsWei(holds)
  const key = args.key === undefined || args.key === null ? undefined : String(args.key)
  const find = () => {
    const h = holds.find((x) => x.key === key)
    if (!key || !h) throw new Error(`no hold "${key ?? ''}"; held: ${holds.map((x) => x.key).join(', ') || 'none'}`)
    return h
  }
  if (args.release === true) holds = key ? holds.filter((x) => x.key !== find().key) : []
  else if (args.cancel === true) holds = holds.filter((x) => x.key !== find().key)
  else if (args.requestId !== undefined) {
    const id = String(args.requestId)
    if (!/^0x[0-9a-fA-F]{64}$/.test(id)) throw new Error('"requestId" is Relay\'s request id (0x and 64 hex digits)')
    find().requestId = id
  } else if (args.usd !== undefined) {
    const n = Number(args.usd)
    if (!Number.isFinite(n) || n <= 0) throw new Error('give "usd", the dollars of native coin to hold')
    if (!(st.ethUsd > 0)) throw new Error(`no ${NET.native} price yet`)
    const k = key ?? `owner-${now()}`
    if (holds.some((x) => x.key === k)) throw new Error(`a hold "${k}" exists already`)
    const wei = toWei(n / st.ethUsd)
    holds.push({ key: k, wei: wei.toString(), usd: n, at: now() })
  }
  st.capitalHolds = holds.length ? holds : undefined
  saveState(st)
  const next = holdsWei(holds)
  if (next !== was) console.log(`[agent] capital: holding ${eth(next).toFixed(6)} ${NET.native} for the owners (was ${eth(was).toFixed(6)})`)
  return { held: eth(next), heldUsd: eth(next) * st.ethUsd, holds: holds.map((h) => ({ key: h.key, [NET.native]: eth(h.wei), usd: h.usd, requestId: h.requestId ?? null, filled: !!h.filled, at: h.at })), note: next > 0n ? 'held from every book until pickAdd puts it in, Relay refunds its move, or capitalIncoming {"release": true, "key": ...}' : 'nothing held' }
}

/** The native coin in the wallet, and every book's share of it, for pickAdd. */
function nativeBooks(): NativeBooks {
  const st = s()
  if (!isLive()) return { walletWei: BigInt(st.paperEth), gasReserveWei: 0n, feeVaultWei: BigInt(st.feeEth), unbookedFeeWei: 0n, positionsSpareWei: 0n, ownLpWei: 0n, otherBooksWei: 0n }
  let spare = 0n
  for (const p of activePositions()) if (p.spareEth) spare += BigInt(p.spareEth)
  // the vault, with fees taken out of it for a send whose outcome is not known yet and bridged fees on
  // their way to it (Robinhood Chain): the burn's either way
  return { walletWei: agent.walletWei, gasReserveWei: toWei(CONFIG.gasReserveEth), feeVaultWei: BigInt(st.feeEth) + feesInFlightWei() + expectedWei(), unbookedFeeWei: unbookedFeeWei(), positionsSpareWei: spare, ownLpWei: reservedNative(), otherBooksWei: nativeHeld() }
}

/** About what a re-centre (close, one swap, approvals, mint) burns, in gas units: for the plan's cost only. */
const RECENTRE_GAS = 1_000_000n

/** pickAdd {id, hype | usd, send?}: adds the treasury's free native coin to an open Ratchet Pick and
 *  re-centres it at once around the price, at the pick's width, with everything it holds (recentrePick:
 *  close and open again, live or paper). Free is the wallet less the gas reserve, the fees waiting for the
 *  burn and those waiting to be set aside, what every open position keeps beside its range, and what own
 *  liquidity and the other books keep; native coin the owners moved in for it (capitalIncoming) is free for
 *  it. Refused when the position is not an open pick, the agent is paused, or the books and the chain
 *  disagree. The deposit and what holding would hold grow by the amount, so it is neither profit nor loss.
 *  An owner action: without "send": true it returns the plan. */
async function pickAdd(args: Record<string, unknown>) {
  const st = s()
  const want = String(args.id ?? '').replace(/^[a-z]+-/, '')
  if (!st.positions[want]) throw new Error(`no position "${String(args.id ?? '')}"; open picks: ${activePositions().filter((p) => p.pick).map((p) => p.id).join(', ') || 'none'}`)
  const look = async () => {
    const pos = st.positions[want]
    const p = st.pools[pos.poolId]
    if (!p) throw new Error(`the pool of ${pos.id} is not in the books`)
    const wei = addAmountWei({ hype: args.hype, usd: args.usd }, st.ethUsd)
    if (isLive()) agent.walletWei = await walletEth()
    const books = nativeBooks()
    const { freeWei, lines } = freeNative(books)
    const refused = pickAddRefusal({ pos, paused: st.paused, reconcile: st.reconcile, amountWei: wei, freeWei, native: NET.native })
    const sl = await slot0(p.id)
    Object.assign(p, { sqrtP: sl.sqrtP.toString(), tick: sl.tick, liquidity: sl.liquidity.toString(), price: priceFromSqrt(sl.sqrtP, p.decimals) })
    return { pos, p, sl, wei, books, freeWei, lines, refused }
  }
  const E = () => st.ethUsd
  const snap = (pos: PosRec, p: PoolRec) => {
    const live = pos.nfts.filter((n) => n.filledAt === undefined)
    const n = live[0]
    return {
      status: pos.status,
      liquidity: live.reduce((a, x) => a + BigInt(x.liquidity), 0n).toString(),
      range: n ? { lowUsd: priceFromTick(n.tickUpper, p.decimals) * E(), highUsd: priceFromTick(n.tickLower, p.decimals) * E() } : null,
      valueUsd: pos.status === 'active' ? valueUsd(pos, p) : pos.exitValueUsd ?? 0,
      depositedUsd: pos.depositedUsd, depositedEth: pos.depositedEth,
      spareEth: eth(pos.spareEth ?? '0'), spareTokens: units(BigInt(pos.spareTokens), pos.decimals),
      hold: pos.hold ?? null,
    }
  }
  const run = async () => {
    const t = now()
    // the plan does not reconcile (it would act on the books); it reports the last disagreement, if any
    if (isLive() && args.send === true) await reconcile()
    const { pos, p, sl, wei, freeWei, lines, refused, books } = await look()
    const coins = eth(wei)
    const free = { wallet: eth(books.walletWei), less: lines.map((l) => ({ what: l.what, [NET.native]: eth(l.wei), usd: eth(l.wei) * E() })), held: eth(capitalInWei()), free: eth(freeWei), freeUsd: eth(freeWei) * E() }
    if (args.send !== true) {
      // the re-centre: everything the position holds, around the price now, at the pick's width
      const [lo, hi] = pickTicks(sl.tick, p.tickSpacing, pos.pick?.width ?? 0.01)
      let ethW = BigInt(pos.spareEth ?? '0') + wei
      let tok = BigInt(pos.spareTokens)
      for (const n of pos.nfts) {
        if (n.filledAt !== undefined) continue
        const [a0, a1] = amountsFor(sl.sqrtP, n.tickLower, n.tickUpper, BigInt(n.liquidity))
        ethW += a0
        tok += a1
      }
      const px = p.price
      const [b0, b1] = amountsFor(sl.sqrtP, lo, hi, 10n ** 18n)
      const frac = (units(b1, p.decimals) * px) / (units(b1, p.decimals) * px + eth(b0))
      const haveTok = units(tok, p.decimals) * px
      const wantTok = frac * (eth(ethW) + haveTok)
      let swap: Record<string, unknown> = { none: 'the mix is already right' }
      if (wantTok > haveTok * 1.002) {
        const inWei = toWei(wantTok - haveTok)
        const got = await quoteExactIn(key(p), true, inWei).catch(() => undefined)
        swap = { buys: p.symbol, with: { [NET.native]: eth(inWei), usd: eth(inWei) * E() }, quotedOut: got !== undefined ? units(got, p.decimals) : null, costUsd: got !== undefined ? (eth(inWei) - units(got, p.decimals) * px) * E() : null }
      } else if (haveTok > wantTok * 1.002) {
        const sell = (tok * BigInt(Math.round(((haveTok - wantTok) / haveTok) * 1e6))) / 1_000_000n
        const got = await quoteExactIn(key(p), false, sell).catch(() => undefined)
        swap = { sells: p.symbol, amount: units(sell, p.decimals), usd: units(sell, p.decimals) * px * E(), quotedOut: got !== undefined ? eth(got) : null, costUsd: got !== undefined ? (units(sell, p.decimals) * px - eth(got)) * E() : null }
      }
      const gasUsd = eth(RECENTRE_GAS * (await pub.getGasPrice())) * E()
      return {
        refused, position: pos.id, pair: pos.pick?.pair ?? null,
        adds: { [NET.native]: coins, usd: coins * E() }, free,
        depositedAfterUsd: pos.depositedUsd + coins * E(), depositedNowUsd: pos.depositedUsd,
        recentre: {
          width: pos.pick?.label ?? null, priceUsd: px * E(),
          range: { lowUsd: priceFromTick(hi, p.decimals) * E(), highUsd: priceFromTick(lo, p.decimals) * E(), ticks: [lo, hi] },
          puts: { [NET.native]: eth(ethW), [p.symbol]: units(tok, p.decimals), usd: (eth(ethW) + haveTok) * E() },
          swap, gasUsd, note: 'gas is an estimate; the swap cost is the pool fee and price impact from the quote',
        },
        before: snap(pos, p),
        note: refused ? `It would be refused: ${refused}.` : 'Add "send": true to add it and re-centre now (an owner action: ADMIN_OWNER_ACTIONS=on).',
      }
    }
    if (refused) throw new Error(refused)
    const before = snap(pos, p)
    const n0 = pos.txs.length
    const books2 = addToPick(pos, wei, E())
    // the capital the owners held for it is used
    if (st.capitalHolds?.length) {
      const left = useHolds(st.capitalHolds, wei, E())
      st.capitalHolds = left.length ? left : undefined
    }
    const text = `Owner added ${coins.toFixed(6)} ${NET.native} (${usd(coins * E())}); it goes into the range now.`
    pos.events.push({ t, kind: 'open', text })
    event({ kind: 'enter', title: `Owner added ${usd(coins * E())} to ${pos.pick!.pair} (Ratchet Pick)`, detail: text, tokenId: p.id, positionId: pos.id }, t)
    console.log(`[agent] ${pos.id}: ${text}`)
    try { saveState(st) } catch {}
    await recentrePick(pos, p, t, undefined, `An owner added ${usd(coins * E())}; the range was re-centred around the price with all of it.`)
    const sl2 = await slot0(p.id).catch(() => undefined)
    if (sl2) Object.assign(p, { sqrtP: sl2.sqrtP.toString(), tick: sl2.tick, liquidity: sl2.liquidity.toString(), price: priceFromSqrt(sl2.sqrtP, p.decimals) })
    const after = snap(pos, p)
    const recentred = pos.status === 'active' && after.liquidity !== before.liquidity
    return {
      ok: recentred, position: pos.id, added: { [NET.native]: coins, usd: coins * E() }, free, books: books2,
      recentred: recentred ? true : `${pos.status === 'active' ? 'the re-centre did not run; the coin waits beside the range for the next one' : 'the re-centre failed and the pick was left in the native coin'}: ${pos.events.at(-1)?.text ?? ''}`,
      hashes: pos.txs.slice(n0), before, after,
    }
  }
  // the plan too: it reads the books and the pool, which a tick may be changing
  return alone(run)
}

// ---------------------------------------------------------------- admin

export async function adminAction(action: string, args: { amount?: number; id?: string; send?: boolean; tx?: string; requestId?: string; why?: string } = {}) {
  if (agent.halted) throw new Error(`the agent is halted: ${agent.halted}`)
  if (agent.stopping) throw new Error('the agent is shutting down; try again after the restart')
  const st = s()
  if (action === 'bridgeFees') return bridgeFees(args)
  if (action === 'bridgeCapital') return bridgeCapital(args as Record<string, unknown>)
  if (action === 'capitalIncoming') return capitalIncoming(args as Record<string, unknown>)
  if (action === 'pickAdd') return pickAdd(args as Record<string, unknown>)
  // the automatic burn-all (the hub sends these; the operator can too, with "send": true)
  if (action === 'burnAll') return burnAll(args)
  if (action === 'burnAllSweep') return burnAllSweep(args)
  if (action === 'creditBridge') return creditBridge(args)
  // the owner's switches, kept across restarts: brakes on the token alone
  if (action === 'burnAllOff' || action === 'burnAllOn') {
    const why = typeof args.why === 'string' && args.why ? args.why.slice(0, 200) : 'switched off by an owner'
    st.burnAllOff = action === 'burnAllOff' ? { at: now(), why } : undefined
    // either way a pending burn-all and its run of spike-check refusals are over: switched back on, the
    // next burn-all waits its own 6 hours of refusals before it may skip the spike check
    endBurnAll()
    event({ kind: action === 'burnAllOff' ? 'reject' : 'enter', title: action === 'burnAllOff' ? 'Automatic burn-all switched off' : 'Automatic burn-all switched on', detail: action === 'burnAllOff' ? `${why}. Fees keep waiting; the ordinary buyback still runs every few hours.` : `What waits to be burned is burned by itself once it passes ${usd(CONFIG.burnAllUsd)}.` })
    saveState(st)
    return { burnAllOff: st.burnAllOff ?? null }
  }
  if (action === 'bridgeOff' || action === 'bridgeOn') {
    bridgeEnds()
    const why = typeof args.why === 'string' && args.why ? args.why.slice(0, 200) : 'switched off by an owner'
    st.bridgeOff = action === 'bridgeOff' ? { at: now(), why } : undefined
    event({ kind: action === 'bridgeOff' ? 'reject' : 'enter', title: action === 'bridgeOff' ? 'Automatic bridge switched off' : 'Automatic bridge switched on', detail: action === 'bridgeOff' ? `${why}. Fees stay in the vault on ${NET.name}.` : `The fee vault crosses to Robinhood Chain by itself once it holds ${usd(CONFIG.bridgeMinUsd)}${CONFIG.autoBridge ? '' : ' (but AUTO_BRIDGE=off is set)'}.` })
    saveState(st)
    return { bridgeOff: st.bridgeOff ?? null, autoBridge: CONFIG.autoBridge }
  }
  if (action === 'bridgeClose') {
    // An owner action on Elysium: a bridge Robinhood Chain booked without this chain hearing of it (a
    // fill booked there before bookings carried the request id, say) is closed by hand as credited, so it
    // stops counting as on its way and the next bridge may go. Money does not move. Only a bridge whose
    // deposit landed can be closed this way; one still "sending" is settled from the chain by itself.
    bridgeEnds()
    const b = (st.bridges ?? []).find((x) => x.requestId.toLowerCase() === String(args.requestId ?? '').toLowerCase())
    if (!b || !(b.status === 'sent' || b.status === 'arrived')) throw new Error('no bridge with that request id whose deposit landed and that is not closed yet (sent or arrived)')
    if (args.send !== true) return { bridge: b, note: 'Add "send": true to close it as credited on Robinhood Chain. Do this only once its fill is booked there.' }
    const why = typeof args.why === 'string' && args.why ? args.why.slice(0, 200) : 'closed by an owner'
    b.status = 'credited'
    b.doneAt = now()
    b.note = why
    event({ kind: 'buyback', title: `Bridge of ${usd(b.sentUsd)} of fees closed by an owner`, detail: `${why}. It no longer counts as on its way; its fees are booked on Robinhood Chain.` })
    saveState(st)
    return { bridge: b }
  }
  if (action === 'bridgeRefundBooked') {
    // an owner action: a bridge Relay refunded came back on this chain; once its coins are native coin
    // again, `amount` of them goes back to the vault
    bridgeEnds()
    const b = (st.bridges ?? []).find((x) => x.requestId.toLowerCase() === String(args.requestId ?? '').toLowerCase())
    if (!b || b.status !== 'refund') throw new Error('no refunded bridge with that request id')
    const amount = Number(args.amount)
    if (!Number.isFinite(amount) || amount < 0) throw new Error('amount must be the native coin the refund came to (0 to close it without booking)')
    const wei = toWei(amount)
    if (args.send !== true) return { bridge: b, wouldBook: amount, note: 'Add "send": true to book it in the vault and close the refund.' }
    return alone(async () => {
      agent.walletWei = await walletEth()
      if (BigInt(st.feeEth) + wei + toWei(CONFIG.gasReserveEth) > agent.walletWei) throw new Error(`the wallet holds ${eth(agent.walletWei)} ${NET.native}: too little for the vault plus ${amount}`)
      b.status = 'refundBooked'
      b.doneAt = now()
      st.feeEth = (BigInt(st.feeEth) + wei).toString()
      event({ kind: 'buyback', title: `${usd(amount * st.ethUsd)} of refunded bridge fees back in the vault`, detail: `Relay refunded the bridge ${b.requestId}; an owner booked what it came to.` })
      return { feeVault: eth(st.feeEth) }
    })
  }
  if (action === 'buybackNow') {
    // Burn what the vault holds now, under the minimum and before the next interval.
    if (!CONFIG.ratchetAddress) throw new Error(`$RATCHET does not trade on ${NET.name}; bridge its fees first (bridgeFees)`)
    const fee = BigInt(st.feeEth)
    if (fee <= 0n) throw new Error('the fee vault is empty')
    if (args.send !== true) return { feeVault: eth(fee), feeVaultUsd: eth(fee) * st.ethUsd, note: 'Add "send": true to buy back and burn it now. The spike check, the impact limit and the slippage limit still apply.' }
    return alone(() => buyback(now(), 'operator'))
  }
  if (action === 'feesSent') {
    // The operator moved fees out of the treasury to bridge them to the RATCHET chain.
    const amount = Number(args.amount)
    if (!Number.isFinite(amount) || amount <= 0) throw new Error('amount must be a positive number of the native coin')
    const wei = toWei(amount)
    const fee = BigInt(st.feeEth)
    if (wei > fee) throw new Error(`only ${eth(fee)} ${NET.native} of fees are in the vault`)
    st.feeEth = (fee - wei).toString()
    if (!isLive()) st.paperEth = (BigInt(st.paperEth) - wei).toString()
    event({ kind: 'buyback', title: `Sent ${usd(amount * st.ethUsd)} of fees to the bridge`, detail: `Fees earned on ${NET.name}, on their way to ${CONFIG.ratchetChain === 'robinhood' ? 'Robinhood Chain' : 'Elysium'} to buy and burn RATCHET.` })
    saveState(st)
    return { feeVault: eth(st.feeEth) }
  }
  if (action === 'feesArrived' || action === 'feesArrivedOverride') {
    // Bridged fees that arrived in this treasury and were not credited by themselves (creditBridge): an
    // owner names the fill. feesArrived takes only a plain payment to the treasury, for its own amount;
    // feesArrivedOverride (an owner action) books a fill paid another way (through a contract), for the
    // amount given. Either way a fill is booked once, whoever booked it first.
    // The fill is booked with the Relay request it pays (`requestId`, or found from the bridges on their
    // way: feeBooks.ts bridgeOfFill), so the bridge closes on Elysium too and its ETH stops being kept
    // aside here. A fill of no known bridge (an older one sent by hand) is booked with none.
    const hash = String(args.tx ?? '')
    if (!/^0x[0-9a-fA-F]{64}$/.test(hash)) throw new Error('give "tx": the hash of the transaction that paid the fees into the treasury')
    if (st.bridgedIn?.[hash.toLowerCase()]) throw new Error(`the fill ${hash} was credited already`)
    const f = isLive() ? await readFill(hash) : undefined
    if (isLive() && (!f || !f.ok)) throw new Error(`the transaction ${hash} ${f ? 'reverted' : 'cannot be read on this chain'}`)
    let wei: bigint
    if (action === 'feesArrived' && f) {
      if (f.to?.toLowerCase() !== actor().toLowerCase()) throw new Error('the transaction did not pay the treasury directly; feesArrivedOverride (an owner action) books one paid another way')
      wei = f.value
      if (args.amount !== undefined) {
        const said = toWei(Number(args.amount))
        const diff = said > wei ? said - wei : wei - said
        if (diff > 1_000_000_000n) throw new Error(`the transaction paid ${eth(wei)} ${NET.native}, not ${args.amount}`)
      }
    } else {
      const amount = Number(args.amount)
      if (!Number.isFinite(amount) || amount <= 0) throw new Error('amount must be a positive number of the native coin')
      wei = toWei(amount)
    }
    if (wei <= 0n) throw new Error('the transaction paid nothing')
    if (isLive() && wei > agent.walletWei) throw new Error(`the wallet only holds ${eth(agent.walletWei)} ${NET.native}`)
    const match = bridgeOfFill(Object.values(st.bridgesExpected ?? {}), { value: wei, input: f?.input }, args.requestId !== undefined && args.requestId !== '' ? String(args.requestId) : undefined)
    if (match.error) throw new Error(match.error)
    const rid = match.requestId
    if (rid && Object.values(st.bridgedIn ?? {}).some((c) => c.requestId?.toLowerCase() === rid)) throw new Error(`the request ${rid} was credited already`)
    if (args.send !== true) return { wouldBook: eth(wei), wouldBookUsd: eth(wei) * st.ethUsd, tx: hash, requestId: rid ?? null, note: `Add "send": true to book it in the fee vault${rid ? ` and close the bridge ${rid}` : ''}.` }
    return alone(async () => {
      if (st.bridgedIn?.[hash.toLowerCase()]) throw new Error(`the fill ${hash} was credited already`)
      if (rid && Object.values(st.bridgedIn ?? {}).some((c) => c.requestId?.toLowerCase() === rid)) throw new Error(`the request ${rid} was credited already`)
      st.feeEth = (BigInt(st.feeEth) + wei).toString()
      if (!isLive()) st.paperEth = (BigInt(st.paperEth) + wei).toString()
      st.bridgedIn = { ...st.bridgedIn, [hash.toLowerCase()]: { fillTx: hash, wei: wei.toString(), at: now(), manual: true, ...(rid ? { requestId: rid } : {}) } }
      // the bridge it pays is closed here at once; the hub tells Elysium (burnAllView credited)
      if (rid && st.bridgesExpected?.[rid]) {
        const { [rid]: _done, ...rest } = st.bridgesExpected
        st.bridgesExpected = rest
      }
      event({ kind: 'buyback', title: `${usd(eth(wei) * st.ethUsd)} of bridged fees arrived`, detail: `Fees earned on the other chain, booked by an owner${rid ? ` for the bridge ${rid}` : ''}; they burn with the next buyback.`, tx: hash })
      return { feeVault: eth(st.feeEth), requestId: rid ?? null }
    })
  }
  if (action === 'pause') { st.paused = true; event({ kind: 'reject', title: 'Agent paused', detail: 'No new positions until resumed. Exits still run.' }); return { paused: true } }
  if (action === 'resume') {
    st.paused = false
    // the hours paused are no spike-check refusals: a pending burn-all's count starts again
    st.spikeSince = undefined
    st.spikeLast = undefined
    event({ kind: 'enter', title: 'Agent resumed', detail: 'Looking for new pools again.' })
    return { paused: false }
  }
  if (action === 'exit') {
    // Close one position and sell its tokens; the agent keeps running. Its pool is dropped, so the
    // agent does not walk back in.
    // the site shows ids with the chain in front (rh-p403); this chain's agent knows them as p403
    const want = String(args.id ?? '').replace(/^[a-z]+-/, '')
    const pos = activePositions().find((p) => p.id === want)
    if (!pos) throw new Error(`no open position "${args.id ?? ''}"; open: ${activePositions().map((p) => p.id).join(', ') || 'none'}`)
    for (let i = 0; agent.busy && i < 600; i++) await new Promise((r) => setTimeout(r, 250))
    if (agent.busy) throw new Error('the agent is busy; try again in a minute')
    agent.busy = true
    try {
      await exit(pos, st.pools[pos.poolId], 'Closed by the operator.', now())
    } finally {
      agent.busy = false
      try { saveState(st) } catch (e) { console.error('[agent] save failed', (e as Error).message) }
    }
    return { id: pos.id, status: pos.status, tookOutUsd: pos.exitValueUsd ?? null, reason: pos.exitReason ?? null, open: activePositions().length }
  }
  if (action === 'exitAll') {
    st.paused = true
    // never run alongside a tick: both could try to close the same position
    for (let i = 0; agent.busy && i < 600; i++) await new Promise((r) => setTimeout(r, 250))
    if (agent.busy) throw new Error('the agent is busy; try again in a minute')
    agent.busy = true
    try {
      const t = now()
      for (const pos of activePositions()) await exit(pos, st.pools[pos.poolId], 'Closed by the operator.', t)
    } finally {
      agent.busy = false
      try { saveState(st) } catch (e) { console.error('[agent] save failed', (e as Error).message) }
    }
    return { paused: true, open: activePositions().length }
  }
  throw new Error('unknown action')
}

