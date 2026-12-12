// Runs one agent process per chain (server/worker.ts) and merges their state into the
// single view the dashboard reads. Chains: AGENT_CHAINS (default robinhood,elysium).
import { fork, type ChildProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { slimPick, toFeed } from './agent/pickFeed.ts'
import { burnAllDue, transitOnce } from './agent/feeBooks.ts'
import { adminRefusal } from './adminpolicy.ts'
import { addProposal, getProposal, markExecuted, syncNonce } from './safe/store.ts'
import type { SafeProposal } from '../src/lib/safe.ts'

type Obj = Record<string, any>
export type ChainKey = 'robinhood' | 'elysium'
const KNOWN: ChainKey[] = ['robinhood', 'elysium']
export const CHAINS: ChainKey[] = (process.env.AGENT_CHAINS || 'robinhood,elysium')
  .split(',')
  .map((x) => x.trim().toLowerCase())
  .filter((x): x is ChainKey => (KNOWN as string[]).includes(x))
const RATCHET_CHAIN: ChainKey = (process.env.RATCHET_CHAIN || process.env.BELLOWS_CHAIN) === 'elysium' ? 'elysium' : 'robinhood'
const WORKER = fileURLToPath(new URL('./worker.ts', import.meta.url))
const POOLS_WORKER = fileURLToPath(new URL('./pools/worker.ts', import.meta.url))
/** The pool finder runs unless POOL_FINDER=off. It gets its own, smaller share of the RPC. */
const POOL_FINDER = process.env.POOL_FINDER !== 'off'
const POOLS_RPC_RPS = process.env.POOLS_RPC_RPS || '2'

interface Worker {
  chain: ChainKey
  role: 'agent' | 'pools'
  proc?: ChildProcess
  world?: Obj
  propamm?: Obj
  safe?: Obj
  restarts: number
  pending: Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>
}

const workers = new Map<ChainKey, Worker>()
const poolWorkers = new Map<ChainKey, Worker>()
let seq = 0
let stopping = false
const bootAt = Date.now()

/** The pool finder reads public chain data only: it gets no keys at all. */
function poolsEnv(chain: ChainKey) {
  const env: NodeJS.ProcessEnv = {}
  for (const [k, v] of Object.entries(process.env)) if (!/KEY|TOKEN|SECRET|PASSWORD|MNEMONIC|ANTHROPIC|WEBHOOK/i.test(k)) env[k] = v
  return { ...env, CHAIN: chain, [`RPC_RPS_${chain.toUpperCase()}`]: POOLS_RPC_RPS }
}

/** An agent worker gets its own chain's secrets only: a variable with another chain's suffix
 *  (TREASURY_PRIVATE_KEY_ELYSIUM in the Robinhood Chain worker) is left out. */
function agentEnv(chain: ChainKey) {
  const others = (['robinhood', 'elysium'] as ChainKey[]).filter((c) => c !== chain).map((c) => '_' + c.toUpperCase())
  const env: NodeJS.ProcessEnv = {}
  for (const [k, v] of Object.entries(process.env)) if (!(others.some((o) => k.endsWith(o)) && /KEY|TOKEN|SECRET|PASSWORD|MNEMONIC/i.test(k))) env[k] = v
  return { ...env, CHAIN: chain }
}

function spawn(w: Worker) {
  const pools = w.role === 'pools'
  const proc = fork(pools ? POOLS_WORKER : WORKER, [], { env: pools ? poolsEnv(w.chain) : agentEnv(w.chain), stdio: ['ignore', 'pipe', 'pipe', 'ipc'] })
  w.proc = proc
  const tag = pools ? `[${w.chain} pools] ` : `[${w.chain}] `
  const pipe = (from: NodeJS.ReadableStream | null, to: NodeJS.WriteStream) => {
    let buf = ''
    from?.on('data', (d: Buffer) => {
      buf += d.toString()
      const lines = buf.split('\n')
      buf = lines.pop() ?? ''
      for (const l of lines) to.write(tag + l + '\n')
    })
  }
  pipe(proc.stdout, process.stdout)
  pipe(proc.stderr, process.stderr)
  proc.on('message', (m: Obj) => {
    if (m?.type === 'world') w.world = m.world
    else if (m?.type === 'propamm') w.propamm = m.view
    else if (m?.type === 'safe') w.safe = m.view
    else if (m?.type === 'result') {
      const p = w.pending.get(m.id)
      if (!p) return
      clearTimeout(p.timer)
      w.pending.delete(m.id)
      if (m.ok) p.resolve(m.value)
      else p.reject(new Error(m.error))
    }
  })
  proc.on('exit', (code) => {
    for (const p of w.pending.values()) {
      clearTimeout(p.timer)
      p.reject(new Error(pools ? `the ${w.chain} pool finder restarted` : `the ${w.chain} agent restarted`))
    }
    w.pending.clear()
    w.proc = undefined
    if (stopping) return
    const wait = Math.min(60_000, 2_000 * 2 ** Math.min(5, w.restarts++))
    console.error(`${tag}${pools ? 'pool finder' : 'agent'} exited (${code}); restarting in ${wait / 1000}s`)
    setTimeout(() => spawn(w), wait)
  })
}

export function startAgents() {
  for (const chain of CHAINS) {
    const w: Worker = { chain, role: 'agent', restarts: 0, pending: new Map() }
    workers.set(chain, w)
    spawn(w)
  }
}

/** One pool finder per chain (server/pools/worker.ts), unless POOL_FINDER=off. */
export function startPoolFinder() {
  if (!POOL_FINDER) return
  for (const chain of CHAINS) {
    const w: Worker = { chain, role: 'pools', restarts: 0, pending: new Map() }
    poolWorkers.set(chain, w)
    spawn(w)
  }
}

/** Every few minutes each agent gets its chain's Ratchet Picks, trimmed to the pools it can hold
 *  (server/agent/pickFeed.ts). A pick list older than six hours stops new pick entries. */
function sharePicks() {
  for (const chain of CHAINS) {
    const agentWorker = workers.get(chain)
    if (!agentWorker?.proc || !poolWorkers.get(chain)?.proc) continue
    poolsQuery(chain, 'picks')
      .then((list) => {
        const all = Array.isArray(list) ? list : []
        const picks = all.map((x) => toFeed(x as Obj)).filter(Boolean)
        // every ready pick, for the dollar picks (pools with no native coin), which the worker sorts out
        const raw = all.map((x) => slimPick(x as Obj)).filter(Boolean)
        agentWorker.proc?.send({ type: 'picks', picks, raw })
      })
      .catch((e: Error) => console.error(`[${chain}] picks for the agent:`, e.message))
  }
}
if (POOL_FINDER) {
  setTimeout(sharePicks, 90_000).unref()
  setInterval(sharePicks, 5 * 60_000).unref()
}

/** Every 5 minutes each agent's own-liquidity book (Phase 1, server/ownlp/manager.ts) gets its entry
 *  pools' 24-hour volume (with the real-volume filter) and 7-day replays from the pool finder, and the
 *  whole treasury's value and Phase 1 live dollars across chains, for its caps. */
function shareOwnLp() {
  const views = CHAINS.map((c) => workers.get(c)?.propamm?.ownLp as Obj | null | undefined).filter(Boolean) as Obj[]
  const live: Obj[] = views.flatMap((v) => ((v.positions ?? []) as Obj[]).filter((p) => !p.paper && p.status !== 'closed').map((p) => ({ ...p, chain: v.chain })))
  const worth = (xs: Obj[]) => sum(xs.map((p) => Number(p.worthUsd) || 0))
  const deployedUsd = { total: worth(live), stock: worth(live.filter((p) => p.category === 'stock')), elysium: worth(live.filter((p) => p.chain === 'elysium')) }
  // when these dollars were read: the pools query below can take minutes, and a position opened since
  // is added by the worker itself
  const deployedAt = Date.now()
  const treasuryUsd = wholeTreasuryUsd()
  for (const chain of CHAINS) {
    const w = workers.get(chain)
    const v = w?.propamm?.ownLp as Obj | null | undefined
    if (!w?.proc || !v) continue
    const send = (pools: unknown) => w.proc?.send({ type: 'ownlpContext', context: { at: Date.now(), treasuryUsd: treasuryUsd || undefined, deployedUsd, deployedAt, pools: pools && typeof pools === 'object' ? pools : {} } })
    // each entry pool with the entry's own capital and range, for a replay of exactly that position
    const entries = ((v.entries ?? []) as Obj[]).filter((x) => !x.create).map((x) => ({ id: x.pool, kind: x.venue, t0: x.token0, t1: x.token1, fee: x.fee, tickSpacing: x.tickSpacing, usd: x.capUsd, halfTicks: x.halfTicks }))
    if (!entries.length || !poolWorkers.get(chain)?.proc) {
      send({})
      continue
    }
    poolsQuery(chain, 'ownlp', { entries }, 240_000)
      .then(send)
      .catch((e: Error) => {
        console.error(`[${chain}] own liquidity context:`, e.message)
        send({})
      })
  }
}
setTimeout(shareOwnLp, 120_000).unref()
setInterval(shareOwnLp, 5 * 60_000).unref()

/** Every minute each agent hears how many positions earn fees on the other chains (the agent's own,
 *  the dollar picks, the $RATCHET market making, live own liquidity): fees bridged from there feed its
 *  buyback, which counts them among its sources. */
function shareSources() {
  const count = (c: ChainKey) => {
    const w = workers.get(c)
    if (!w?.world || w.world.live?.mode !== 'live') return 0
    const own = Object.values((w.world.positions ?? {}) as Record<string, Obj>).filter((p) => p.status === 'active').length
    const picks = ((w.world.dollarPicks ?? []) as Obj[]).flatMap((d) => (d.positions ?? []) as Obj[]).filter((p) => p.status === 'active').length
    const rlp = ((w.propamm?.ratchetLp as Obj | null | undefined)?.position as Obj | null | undefined)?.status === 'active' ? 1 : 0
    const ownLp = (((w.propamm?.ownLp as Obj | null | undefined)?.positions ?? []) as Obj[]).filter((p) => !p.paper && p.status !== 'closed').length
    return own + picks + rlp + ownLp
  }
  for (const c of CHAINS) {
    const w = workers.get(c)
    if (!w?.proc) continue
    w.proc.send({ type: 'sources', otherChains: sum(CHAINS.filter((x) => x !== c).map(count)) })
  }
}
setInterval(shareSources, 60_000).unref()

/** The treasury's value on every live chain (every chain while none is live), as the site counts it
 *  less the prop AMM hooks and the multisig: the base of the Phase 1 caps. */
function wholeTreasuryUsd() {
  const ws = CHAINS.map((c) => workers.get(c)?.world).filter(Boolean) as Obj[]
  const anyLive = ws.some((w) => w.live?.mode === 'live')
  let s = 0
  for (const w of anyLive ? ws.filter((x) => x.live?.mode === 'live') : ws) {
    const t = (w.treasury ?? {}) as Obj
    s += (Number(t.idleUsd) || 0) + (Number(t.picksUsd) || 0) + (Number(t.ratchetLpUsd) || 0) + (Number(t.ownLpUsd) || 0)
    for (const p of Object.values((w.positions ?? {}) as Record<string, Obj>)) if (p.status === 'active') s += Number(p.depositedUsd) || 0
  }
  return s
}

/** Asks one chain's pool finder (server/pools/worker.ts). */
export function poolsQuery(chain: string, op: string, args: Record<string, unknown> = {}, ms = 30_000): Promise<unknown> {
  const w = poolWorkers.get(chain as ChainKey)
  if (!w) return Promise.reject(new Error(POOL_FINDER ? `unknown chain ${chain}; running: ${CHAINS.join(', ')}` : 'the pool finder is off'))
  if (!w.proc) return Promise.reject(new Error('the pool finder is restarting'))
  const id = ++seq
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      w.pending.delete(id)
      reject(new Error(`the ${chain} pool finder did not answer`))
    }, ms)
    w.pending.set(id, { resolve, reject, timer })
    w.proc!.send({ type: 'query', id, op, args })
  })
}

export const poolChains = () => (POOL_FINDER ? CHAINS : [])

/** Asks every agent to stop (a live prop AMM pulls its quote first) and waits for them, briefly. */
/** Ask every worker to stop and wait for them. An agent finishing a send needs up to ~33 s (server/worker.ts). */
export function stopAgents(ms = 36_000): Promise<void> {
  stopping = true
  const running = [...workers.values(), ...poolWorkers.values()].filter((w) => w.proc)
  if (!running.length) return Promise.resolve()
  return new Promise((resolve) => {
    let left = running.length
    const timer = setTimeout(resolve, ms)
    for (const w of running) {
      w.proc!.once('exit', () => {
        if (--left === 0) {
          clearTimeout(timer)
          resolve()
        }
      })
      try {
        w.proc!.send({ type: 'shutdown' })
      } catch {
        w.proc!.kill('SIGTERM')
      }
    }
  })
}

/** Run an admin action on one chain, or on every chain when none is given. */
export async function adminAction(action: string, chain?: string, args: Record<string, unknown> = {}) {
  const refused = adminRefusal(action, args)
  if (refused) throw new Error(refused)
  const targets = chain ? [workers.get(chain as ChainKey)].filter(Boolean) : [...workers.values()]
  if (!targets.length) throw new Error(`unknown chain ${chain}; running: ${CHAINS.join(', ')}`)
  if (['feesSent', 'feesArrived', 'feesArrivedOverride', 'bridgeFees', 'buybackNow', 'burnAll', 'burnAllSweep', 'creditBridge', 'bridgeRefundBooked', 'bridgeOff', 'bridgeOn'].includes(action) && !chain) throw new Error('name the chain for fee transfers, bridges and buybacks')
  if (action.startsWith('propamm') && action !== 'propammStatus' && !chain) throw new Error('name the chain for prop AMM actions')
  if (action.startsWith('index') && !chain) throw new Error('name the chain for index launchpad actions')
  if (action.startsWith('taker') && action !== 'takerStatus' && !chain) throw new Error('name the chain for pool arbitrage actions')
  if (action.startsWith('ratchetLp') && action !== 'ratchetLpStatus' && !chain) throw new Error('name the chain for $RATCHET market-making actions')
  if (action.startsWith('ownLp') && action !== 'ownLpStatus' && !chain) throw new Error('name the chain for agent-managed own liquidity actions')
  if (action.startsWith('safe') && action !== 'safeStatus' && !chain) throw new Error('name the chain for multisig actions')
  if (action === 'safeExec') {
    // the agent gets the stored proposal with the owners' approvals; it checks them again on chain
    const p = getProposal(String(args.id ?? ''))
    if (p.chain !== chain) throw new Error(`proposal ${p.id} is for ${p.chain}`)
    if (p.executed) throw new Error(`proposal ${p.id} already ran: ${p.executed.tx}`)
    args = { ...args, proposal: p }
  }
  const out: Obj = {}
  for (const w of targets as Worker[]) {
    out[w.chain] = await ask(w, action, args).catch((e: Error) => ({ error: e.message }))
    out[w.chain] = afterSafe(w.chain, action, args, out[w.chain] as Obj)
  }
  return out
}

/** Sends one admin action to one chain's agent and waits for its answer. */
function ask(w: Worker, action: string, args: Record<string, unknown>): Promise<unknown> {
  if (!w.proc) return Promise.reject(new Error('agent is restarting'))
  const id = ++seq
  // exitAll may close several positions, one transaction each; prop AMM actions wait for a tick; a
  // burn-all collects, sells, changes and buys back one transaction after another
  const long = ['bridgeFees', 'buybackNow', 'burnAll', 'burnAllSweep', 'creditBridge', 'feesArrived', 'feesArrivedOverride', 'bridgeRefundBooked', 'stopAll']
  const ms = action === 'exitAll' || action === 'exit' ? 15 * 60_000 : long.includes(action) || action.startsWith('propamm') || action.startsWith('index') || action.startsWith('ownLp') ? 6 * 60_000 : 60_000
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      w.pending.delete(id)
      reject(new Error(`the ${w.chain} agent did not answer`))
    }, ms)
    w.pending.set(id, { resolve, reject, timer })
    w.proc!.send({ type: 'admin', id, action, args })
  })
}

// ---------------------------------------------------------------- the automatic burn-all

/** Once what waits to be burned on every chain together (the home page's figure) is more than this many
 *  dollars, burn all of it (the owner's rule, 12 December 2026). BURN_ALL_USD=0 switches it off; the hub
 *  reads it here, since it does not load the agents' settings (server/agent/config.ts reads the same). */
const BURN_ALL_USD = (() => {
  const raw = process.env.BURN_ALL_USD
  const v = Number(raw)
  return raw === undefined || raw.trim() === '' || !Number.isFinite(v) ? 3 : v
})()
/** The smallest part a burn-all moves (CONFIG.burnAllStepMinUsd), and the least start between two. */
const BURN_ALL_STEP_MIN_USD = 0.25
const BURN_ALL_COOLDOWN_MS = 3_600_000
/** How long a burn-all waits for Elysium's bridged fees to be credited on Robinhood Chain before it
 *  burns what is there (the rest burns at the next buyback once credited). */
const BRIDGE_WAIT_MS = 30 * 60_000
let burnAllRunning = false
let burnAllStartedAt = 0
let lastBurnAll: { at: number; result: Obj } | undefined

const OPEN = ['sending', 'sent', 'arrived']
/** Each chain's world as the money figures count it, with fees on their way across the bridge counted
 *  once: a request Robinhood Chain has credited is in its vault, so the chain that sent it stops counting
 *  it even before it hears so (feeBooks.ts inTransit). */
function countedLives(lives: Obj[]): Obj[] {
  const credited = lives.flatMap((l) => ((l.burnAll as Obj | undefined)?.credited ?? []) as string[])
  return lives.map((l) => {
    const tb = l.toBurn as { totalUsd: number } | undefined
    const bridges = ((l.burnAll as Obj | undefined)?.bridges ?? []) as { requestId: string; status: string; outUsd: number; sentUsd: number }[]
    if (!tb || !bridges.length) return l
    const once = transitOnce(tb, bridges, credited)
    return once === tb ? l : { ...l, toBurn: once }
  })
}

/** Every minute: Robinhood Chain hears which bridges Elysium sent and has not seen credited (it keeps
 *  their ETH aside and may credit only these), Elysium hears which ones Robinhood Chain credited, and
 *  each bridge Relay says arrived is credited on Robinhood Chain (creditBridge checks it on both chains
 *  and books it once). Only the hub sends these: no admin request can. */
async function shareBridges() {
  const rh = workers.get(RATCHET_CHAIN)
  if (!rh?.proc || !rh.world) return
  const credited = ((rh.world.live?.burnAll as Obj | undefined)?.credited ?? []) as string[]
  const done = new Set(credited.map((x) => x.toLowerCase()))
  for (const c of CHAINS.filter((x) => x !== RATCHET_CHAIN)) {
    const w = workers.get(c)
    if (!w?.proc || w.world?.live?.mode !== 'live') continue
    const bridges = ((w.world.live?.burnAll as Obj | undefined)?.bridges ?? []) as Obj[]
    const open = bridges.filter((b) => OPEN.includes(String(b.status)) && !done.has(String(b.requestId).toLowerCase()))
    rh.proc.send({ type: 'bridgesPending', list: open })
    if (credited.length) w.proc.send({ type: 'bridgesCredited', ids: credited })
    for (const b of open.filter((x) => x.status === 'arrived')) {
      await ask(rh, 'creditBridge', { requestId: b.requestId, send: true }).then(
        (r) => { if ((r as Obj)?.credited) console.log(`[burn-all] credited the bridge ${String(b.requestId)} on ${RATCHET_CHAIN}`) },
        (e: Error) => console.error(`[burn-all] credit of ${String(b.requestId)}:`, e.message),
      )
    }
  }
}

/** Every minute: start a burn-all when feeBooks.ts burnAllDue says so (more than BURN_ALL_USD waits, at
 *  least $0.25 of it can be moved, an hour since the last one started on Robinhood Chain, none running).
 *  Elysium goes first (collect, then bridge its vault once it holds $1); once Robinhood Chain has
 *  credited what crossed (or after 30 minutes), Robinhood Chain collects, sets aside and burns. */
async function burnAllTick() {
  if (stopping || burnAllRunning || !(BURN_ALL_USD > 0)) return
  const rh = workers.get(RATCHET_CHAIN)
  const rhLive = rh?.world?.live as Obj | undefined
  if (!rh?.proc || rhLive?.mode !== 'live' || (rhLive.burnAll as Obj | undefined)?.off) return
  const lives = countedLives(CHAINS.map((c) => workers.get(c)?.world?.live as Obj | undefined).filter((l): l is Obj => l?.mode === 'live'))
  const totalUsd = sum(lives.map((l) => Number((l.toBurn as Obj | undefined)?.totalUsd) || 0))
  const clearableUsd = sum(lives.map((l) => Number((l.toBurn as Obj | undefined)?.clearableUsd) || 0))
  const lastAt = Math.max(Number((rhLive.burnAll as Obj | undefined)?.lastBurnAll) || 0, burnAllStartedAt) || undefined
  const due = burnAllDue({ totalUsd, clearableUsd, thresholdUsd: BURN_ALL_USD, minUsd: BURN_ALL_STEP_MIN_USD, lastAt, now: Date.now(), cooldownMs: BURN_ALL_COOLDOWN_MS, inFlight: burnAllRunning })
  if (!due.go) return
  burnAllRunning = true
  burnAllStartedAt = Date.now()
  const result: Obj = { why: due.why }
  console.log(`[burn-all] starting: ${due.why}`)
  try {
    const sent: string[] = []
    for (const l of lives.filter((x) => x.chain !== RATCHET_CHAIN && (Number((x.toBurn as Obj | undefined)?.clearableUsd) || 0) > 0)) {
      const w = workers.get(l.chain as ChainKey)
      if (!w || stopping) continue
      const r = (await ask(w, 'burnAllSweep', { send: true }).catch((e: Error) => ({ error: e.message }))) as Obj
      result[l.chain] = r
      if (r?.bridged && typeof r.requestId === 'string') sent.push(r.requestId.toLowerCase())
    }
    // wait for what crossed to be credited on Robinhood Chain, asking every minute
    for (const end = Date.now() + BRIDGE_WAIT_MS; sent.length && Date.now() < end && !stopping; ) {
      await new Promise((r) => setTimeout(r, 60_000))
      await shareBridges().catch(() => {})
      // the credit shows in Robinhood Chain's next state, sent after its next tick
      await new Promise((r) => setTimeout(r, 20_000))
      const credited = new Set((((rh.world?.live as Obj | undefined)?.burnAll as Obj | undefined)?.credited ?? []).map((x: string) => x.toLowerCase()))
      if (sent.every((id) => credited.has(id))) break
    }
    if (!stopping) result[RATCHET_CHAIN] = await ask(rh, 'burnAll', { send: true }).catch((e: Error) => ({ error: e.message }))
    console.log(`[burn-all] done: ${JSON.stringify(result).slice(0, 600)}`)
  } finally {
    lastBurnAll = { at: burnAllStartedAt, result }
    burnAllRunning = false
  }
}
setInterval(() => void shareBridges().catch((e: Error) => console.error('[burn-all] sharing the bridges:', e.message)), 60_000).unref()
setInterval(() => void burnAllTick().catch((e: Error) => console.error('[burn-all]', e.message)), 60_000).unref()

/** Multisig bookkeeping on an agent's answer: a new proposal is stored (and gets its id and turn),
 *  a sent safeExec marks its proposal as run, and a status moves the multisig's turn on. */
function afterSafe(chain: string, action: string, args: Obj, res: Obj): Obj {
  if (!res || typeof res !== 'object' || res.error) return res
  try {
    if (res.proposal && !(res.proposal as Obj).id) res.proposal = addProposal(res.proposal as Omit<SafeProposal, 'id'>)
    if (action === 'safeExec' && res.sent && Array.isArray(res.txs)) markExecuted(String(args.id), String(res.txs[0]))
    if (action === 'safeStatus' && res.exists && typeof res.nonce === 'string') syncNonce(chain, BigInt(res.nonce))
  } catch (e) {
    res.storeError = (e as Error).message
  }
  return res
}

/** Ready for traffic once every chain's agent has sent its first state. A restart then never
 *  serves an empty dashboard: Railway keeps the old instance until this one is ready, and browsers
 *  keep what they had. After 100 s it counts as ready anyway (Railway's check gives up at 120 s, and
 *  a slow RPC should not fail a deploy). */
export function ready() {
  const ws = [...workers.values()]
  return !ws.length || ws.every((w) => w.world) || Date.now() - bootAt > 100_000
}

const STALE_MS = 5 * 60_000
/** A server that just started has had no tick yet: count from the start until the first one. */
const lastTick = (t: number) => Math.max(t || 0, bootAt)

export function health() {
  const chains = CHAINS.map((c) => {
    const live = workers.get(c)?.world?.live
    const leftovers = (live?.leftovers ?? []) as { tries: number }[]
    return {
      chain: c,
      mode: live?.mode ?? 'starting',
      lastTickAt: live?.lastTickAt ?? 0,
      error: live?.lastError ?? null,
      liveBlocked: live?.liveBlocked ?? null,
      leftovers: leftovers.length,
      unsettled: ((live?.unsettled ?? []) as unknown[]).length,
      reconcile: (live?.reconcile as string | null | undefined) ?? null,
      propamm: (workers.get(c)?.propamm?.error as string | null | undefined) ?? null,
      ownLp: ((workers.get(c)?.propamm?.ownLp as Obj | null | undefined)?.reason as string | undefined) ?? null,
      ratchetLp: ((workers.get(c)?.propamm?.ratchetLp as Obj | null | undefined)?.error as string | undefined) ?? null,
    }
  })
  return { ok: chains.every((c) => Date.now() - lastTick(c.lastTickAt) < STALE_MS), problems: [...problems().values()], chains, build }
}

// ---------------------------------------------------------------- alerts

/** What needs a person, keyed so the same problem is reported once. A tick error, a prop AMM error or
 *  unsold tokens can pass on their own, so they count only once they last; a stale agent or a
 *  refused live mode count at once. */
function problems() {
  const out = new Map<string, string>()
  for (const c of CHAINS) {
    const w = workers.get(c)
    const live = w?.world?.live
    if (!live) {
      if (Date.now() - bootAt > STALE_MS) out.set(`${c}:nostate`, `${c}: the agent has not reported since the server started`)
      continue
    }
    const since = Date.now() - lastTick(live.lastTickAt as number)
    if (since > STALE_MS) out.set(`${c}:stale`, `${c}: no agent tick for ${Math.round(since / 60_000)} min`)
    if (live.liveBlocked) out.set(`${c}:blocked`, `${c}: live mode refused: ${live.liveBlocked}`)
    if (live.lastError) out.set(`${c}:error`, `${c}: agent error: ${live.lastError}`)
    for (const l of (live.leftovers ?? []) as { symbol: string; tries: number; lastError: string | null }[])
      if (l.tries >= 3) out.set(`${c}:leftover:${l.symbol}`, `${c}: ${l.symbol} tokens still unsold after ${l.tries} tries (${l.lastError ?? 'no reason'})`)
    for (const u of (live.unsettled ?? []) as { hash: string; label: string; at: number }[])
      out.set(`${c}:unsettled:${u.hash}`, `${c}: ${u.label} (${u.hash}) has no receipt after ${Math.round((Date.now() - u.at) / 60_000)} min; the agent sends nothing until it settles`)
    if (live.reconcile) out.set(`${c}:reconcile`, `${c}: ${live.reconcile}`)
    // the automatic burn-all: bridges stuck or refunded, sends left open, a buyback held too long
    const ba = live.burnAll as Obj | undefined
    for (const b of (ba?.bridges ?? []) as Obj[]) {
      const mins = Math.round((Date.now() - (Number(b.at) || 0)) / 60_000)
      if (b.status === 'refund') out.set(`${c}:bridge:${b.requestId}`, `${c}: Relay refunded a bridge of fees (${b.requestId}); the automatic bridge is off until an owner books it (bridgeRefundBooked) and switches it on (bridgeOn)`)
      else if (OPEN.includes(String(b.status)) && mins > 30) out.set(`${c}:bridge:${b.requestId}`, `${c}: a bridge of fees (${b.requestId}) is still ${b.status} after ${mins} min${b.note ? ` (${b.note})` : ''}`)
    }
    for (const x of (ba?.sends ?? []) as Obj[]) {
      const mins = Math.round((Date.now() - (Number(x.at) || 0)) / 60_000)
      if (mins > 30) out.set(`${c}:send:${x.at}`, `${c}: a ${x.kind === 'buyback' ? 'buyback' : 'change of dollar-pick fees'} sent ${mins} min ago has no known outcome yet`)
    }
    const pend = ba?.pending as Obj | null | undefined
    if (pend && Date.now() - (Number(pend.since) || 0) > 7 * 3_600_000) out.set(`${c}:burnall:pending`, `${c}: the burn-all's buyback has waited ${Math.round((Date.now() - Number(pend.since)) / 3_600_000)} h`)
    if (w?.propamm?.error) out.set(`${c}:propamm`, `${c}: prop AMM error: ${w.propamm.error}`)
    const own = w?.propamm?.ownLp as Obj | null | undefined
    if (own?.error) out.set(`${c}:ownlp`, `${c}: agent-managed own liquidity error: ${own.error}`)
    for (const a of (own?.alerts ?? []) as { t: number; text: string }[]) if (Date.now() - a.t < 24 * 3_600_000) out.set(`${c}:ownlp:${a.t}`, `${c}: ${a.text}`)
    const rlp = w?.propamm?.ratchetLp as Obj | null | undefined
    if (rlp) {
      if (rlp.error) out.set(`${c}:ratchetlp`, `${c}: $RATCHET market making error: ${rlp.error}`)
      const pend = Number(rlp.pendingSince) || 0
      if (pend && Date.now() - pend > 10 * 60_000) out.set(`${c}:ratchetlp:pending`, `${c}: $RATCHET market making: ${rlp.reason || 'a mint was sent without a receipt'} (${Math.round((Date.now() - pend) / 60_000)} min)`)
      const pos = rlp.position as Obj | null | undefined
      const out0 = Number(pos?.outSince) || 0
      const limit = 2 * (Number(rlp.recentreMin) || 0) * 60_000
      if (pos?.status === 'active' && out0 && limit && Date.now() - out0 > limit) out.set(`${c}:ratchetlp:out`, `${c}: $RATCHET market making has been out of range for ${Math.round((Date.now() - out0) / 60_000)} min, twice the re-centre wait`)
      if (typeof rlp.reason === 'string' && /^opening failed/.test(rlp.reason)) out.set(`${c}:ratchetlp:open`, `${c}: $RATCHET market making: ${rlp.reason}`)
    }
  }
  return out
}

const ALERT_URL = process.env.ALERT_WEBHOOK_URL || ''
/** Problems seen, with how many checks in a row they have lasted and whether they were reported. */
const seen = new Map<string, { text: string; checks: number; sent: boolean }>()
const LASTING = 3
const instant = (k: string) => k.endsWith(':stale') || k.endsWith(':blocked') || k.endsWith(':nostate')

async function postAlert(text: string) {
  console.log(`[alert] ${text}`)
  if (!ALERT_URL) return
  try {
    // Slack reads `text`, Discord reads `content`.
    const r = await fetch(ALERT_URL, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text, content: text }), signal: AbortSignal.timeout(10_000) })
    if (!r.ok) console.error(`[alert] the webhook answered ${r.status}`)
  } catch (e) {
    console.error('[alert] could not reach the webhook:', (e as Error).message)
  }
}

/** Once a minute: report problems that appear and last, and say when each one clears. */
function checkAlerts() {
  if (stopping) return
  const now = problems()
  for (const [k, text] of now) {
    const s = seen.get(k) ?? { text, checks: 0, sent: false }
    s.checks++
    s.text = text
    seen.set(k, s)
    if (!s.sent && (instant(k) || s.checks >= LASTING)) {
      s.sent = true
      void postAlert(`Ratchet ⚠ ${text}`)
    }
  }
  for (const [k, s] of seen) {
    if (now.has(k)) continue
    seen.delete(k)
    if (s.sent) void postAlert(`Ratchet ✓ resolved: ${s.text}`)
  }
}
setInterval(checkAlerts, 60_000).unref()

/** The first start with a new webhook says so in the channel, so whoever set it up sees it work.
 *  Only a hash of the address is kept, in the data folder. */
function greetWebhook() {
  if (!ALERT_URL) return
  const file = join(process.env.DATA_DIR || './data', 'alert-webhook.sha256')
  const hash = createHash('sha256').update(ALERT_URL).digest('hex')
  try {
    if (existsSync(file) && readFileSync(file, 'utf8').trim() === hash) return
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, hash)
  } catch (e) {
    console.error('[alert] could not record the webhook:', (e as Error).message)
    return
  }
  void postAlert('Ratchet ✅ Alerts are connected. This channel gets a message when an agent stops, errors or refuses live mode, and another when it clears.')
}
greetWebhook()

/** Which code is running and since when: a deploy changes both, while the saved state carries over. */
const build = {
  commit: (process.env.RAILWAY_GIT_COMMIT_SHA ?? '').slice(0, 7) || null,
  bootAt,
  volume: process.env.RAILWAY_VOLUME_MOUNT_PATH ?? null,
}

const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0)

/** The prop AMM on every chain, refreshed each second. */
export function propammViews(): Obj[] {
  return CHAINS.map((c) => workers.get(c)?.propamm).filter(Boolean) as Obj[]
}

/** What the multisig holds on each chain, read by that chain's worker. */
export function multisigViews(): Obj[] {
  return CHAINS.map((c) => workers.get(c)?.safe).filter(Boolean) as Obj[]
}

/** One dashboard state for every chain: ids are already chain-prefixed by each worker. */
export function mergedWorld(): Obj {
  const ws = CHAINS.map((c) => workers.get(c)?.world).filter(Boolean) as Obj[]
  if (!ws.length) return { starting: true }
  if (ws.length === 1) return { ...ws[0], live: { ...ws[0].live, chains: [ws[0].live] }, propamm: propammViews(), multisig: multisigViews() }
  const ratchetW = ws.find((w) => w.live?.chain === RATCHET_CHAIN) ?? ws[0]
  const lives = countedLives(ws.map((w) => w.live))
  const anyLive = lives.some((l) => l.mode === 'live')
  // Once any chain trades real funds, the money figures (treasury, positions, fees, vault,
  // buybacks) come from the live chains only: simulated dollars never mix with real ones.
  // The decision feed and the funnel still cover every chain.
  const money = anyLive ? ws.filter((w) => w.live.mode === 'live') : ws
  const moneyLives = lives.filter((l) => !anyLive || l.mode === 'live')
  const tokens = Object.assign({}, ...ws.map((w) => w.tokens))
  const positions = Object.assign({}, ...money.map((w) => w.positions))
  const feeHours: Record<string, number> = {}
  for (const w of money) for (const [h, v] of Object.entries(w.feeHours ?? {})) feeHours[h] = (feeHours[h] ?? 0) + Number(v)
  return {
    now: Date.now(),
    startedAt: Math.min(...ws.map((w) => w.startedAt)),
    tokens,
    tokenOrder: Object.values(tokens as Record<string, Obj>).sort((a, b) => a.discoveredAt - b.discoveredAt).map((t) => t.id),
    positions,
    positionOrder: Object.values(positions as Record<string, Obj>).sort((a, b) => a.openedAt - b.openedAt).map((p) => p.id),
    buybacks: money.flatMap((w) => w.buybacks).sort((a, b) => b.t - a.t),
    events: ws.flatMap((w) => w.events).sort((a, b) => b.t - a.t).slice(0, 900),
    treasury: { startUsd: sum(money.map((w) => w.treasury.startUsd || 0)), idleUsd: sum(money.map((w) => w.treasury.idleUsd || 0)), picksUsd: sum(money.map((w) => w.treasury.picksUsd || 0)), ratchetLpUsd: sum(money.map((w) => w.treasury.ratchetLpUsd || 0)), ownLpUsd: sum(money.map((w) => w.treasury.ownLpUsd || 0)), spareUsd: sum(money.map((w) => w.treasury.spareUsd || 0)) },
    dollarPicks: money.flatMap((w) => w.dollarPicks ?? []),
    ratchet: ratchetW.ratchet,
    feeHours,
    scanned: sum(ws.map((w) => w.scanned)),
    candidates: sum(ws.map((w) => w.candidates)),
    rejectedByGate: sum(ws.map((w) => w.rejectedByGate)),
    rejectedByScore: sum(ws.map((w) => w.rejectedByScore)),
    rejectedByLiquidity: sum(ws.map((w) => w.rejectedByLiquidity)),
    rejectedByCapacity: sum(ws.map((w) => w.rejectedByCapacity)),
    pairsChecked: 0,
    lastCollect: Math.max(...ws.map((w) => w.lastCollect || 0)),
    cycle: Math.max(...ws.map((w) => w.cycle || 0)),
    seq: 0,
    propamm: propammViews(),
    multisig: multisigViews(),
    live: {
      ...ratchetW.live,
      mode: anyLive ? 'live' : 'paper',
      paused: lives.every((l) => l.paused),
      feeVaultUsd: sum(moneyLives.map((l) => l.feeVaultUsd)),
      // what waits to be burned on every chain: each chain's breakdown is in chains[].toBurn
      toBurn: { totalUsd: sum(moneyLives.map((l) => Number((l.toBurn as Obj | undefined)?.totalUsd) || 0)), byChain: Object.fromEntries(moneyLives.map((l) => [l.chain, Number((l.toBurn as Obj | undefined)?.totalUsd) || 0])) },
      caps: { totalUsd: sum(moneyLives.map((l) => l.caps.totalUsd)), positionUsd: Math.max(...moneyLives.map((l) => l.caps.positionUsd)) },
      review: lives.some((l) => l.review),
      lastTickAt: Math.min(...lives.map((l) => l.lastTickAt)),
      burnAll: { thresholdUsd: BURN_ALL_USD, running: burnAllRunning, last: lastBurnAll ?? null, ...((ratchetW.live?.burnAll as Obj | undefined) ?? {}) },
      lastError: lives.map((l) => l.lastError && `${l.chainName}: ${l.lastError}`).filter(Boolean).join(' · ') || null,
      liveBlocked: lives.map((l) => l.liveBlocked && `${l.chainName}: ${l.liveBlocked}`).filter(Boolean).join(' · ') || null,
      watching: sum(lives.map((l) => l.watching)),
      chains: lives,
    },
  }
}
