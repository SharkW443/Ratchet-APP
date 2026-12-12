// The automatic burn-all's sequence across the chains: the hub (server/hub.ts) runs it every minute, and
// the burn-all rehearsal (server/burnAllRehearsal.ts) runs this same code on forks. It reads each chain's
// last report (world.live: toBurn and burnAll, server/agent/waiting.ts) and talks to the chains' agents
// only through the functions it is given, so it has no side effects of its own when loaded.
import { burnAllDue, creditedBridgeIds, transitOnce } from './agent/feeBooks.ts'

type Obj = Record<string, any>

/** The smallest part a burn-all moves (CONFIG.burnAllStepMinUsd in server/agent/config.ts). */
export const BURN_ALL_STEP_MIN_USD = 0.25
/** The least time between the starts of two burn-alls. */
export const BURN_ALL_COOLDOWN_MS = 3_600_000
/** How long a burn-all waits for Elysium's bridged fees to be credited on Robinhood Chain before it
 *  burns what is there (the rest burns at the next buyback once credited). */
export const BRIDGE_WAIT_MS = 30 * 60_000
const OPEN = ['sending', 'sent', 'arrived']

/** BURN_ALL_USD as the hub reads it: the hub does not load the agents' settings (server/agent/config.ts,
 *  which reads the same variable the same way). Unset or not a number: the owner's $3. 0: off. */
export function burnAllUsdFrom(raw: string | undefined): number {
  const v = Number(raw)
  return raw === undefined || raw.trim() === '' || !Number.isFinite(v) ? 3 : v
}

const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0)

/** Each chain's live view as the money figures count it, with fees on their way across the bridge counted
 *  once: a bridge Robinhood Chain has credited (under its request id, or by its fill's hash when an owner
 *  booked the fill) is in its vault, so the chain that sent it stops counting it even before it hears so
 *  (feeBooks.ts transitOnce). */
export function countedLives(lives: Obj[]): Obj[] {
  const ids = lives.flatMap((l) => ((l.burnAll as Obj | undefined)?.credited ?? []) as string[])
  const fills = lives.flatMap((l) => ((l.burnAll as Obj | undefined)?.creditedFills ?? []) as string[])
  return lives.map((l) => {
    const tb = l.toBurn as { totalUsd: number } | undefined
    const bridges = ((l.burnAll as Obj | undefined)?.bridges ?? []) as { requestId: string; status: string; outUsd: number; sentUsd: number; fillTx?: string }[]
    if (!tb || !bridges.length) return l
    const once = transitOnce(tb, bridges, creditedBridgeIds(bridges, ids, fills))
    return once === tb ? l : { ...l, toBurn: once }
  })
}

export interface BurnAllHubDeps {
  chains: string[]
  /** The chain $RATCHET trades on, where the buyback burns. */
  ratchetChain: string
  /** A chain's last live report (world.live), or undefined before its first. */
  live: (chain: string) => Obj | undefined
  /** Whether a chain's agent is running and can be asked. */
  up: (chain: string) => boolean
  /** Sends an admin action to a chain's agent and waits for its answer. */
  ask: (chain: string, action: string, args: Obj) => Promise<unknown>
  /** Sends a message to a chain's agent (the hub-only messages: bridgesPending, bridgeSent, bridgesCredited). */
  send: (chain: string, msg: Obj) => void
  stopping: () => boolean
  thresholdUsd: number
  now?: () => number
  sleep?: (ms: number) => Promise<void>
  /** How long to wait for bridged fees to be credited, how often to ask while waiting, and how long a
   *  chain takes to report after a credit (the rehearsal shortens them). */
  bridgeWaitMs?: number
  pollMs?: number
  settleMs?: number
  log?: (line: string) => void
}

/** The burn-all's sequence. tick(): start one when feeBooks.ts burnAllDue says so: more than the threshold
 *  waits on every chain together (counted once), at least $0.25 of it can be moved (each chain's
 *  clearableUsd, which already leaves out what earlier burn-alls could not move), an hour since the last
 *  one started on Robinhood Chain (its own saved time, which survives a hub restart, or this hub's own
 *  start while Robinhood Chain has not reported it yet), and none running (the in-flight guard, set
 *  before anything is awaited). Elysium goes first (collect, then bridge its vault once it holds $1),
 *  and Robinhood Chain is told about the deposit the moment Elysium answers; once Robinhood Chain has
 *  credited what crossed (or after 30 minutes), Robinhood Chain collects, sets aside and burns.
 *  shareBridges(): every minute, Robinhood Chain hears which bridges Elysium sent and it has not
 *  credited, Elysium hears which ones were credited, and each bridge Relay says arrived is credited on
 *  Robinhood Chain (creditBridge checks it on both chains and books it once). */
export function burnAllHub(d: BurnAllHubDeps) {
  const R = d.ratchetChain
  const now = d.now ?? (() => Date.now())
  const sleep = d.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
  const log = d.log ?? ((line: string) => console.log(line))
  let running = false
  let startedAt = 0
  let last: { at: number; result: Obj } | undefined

  /** The request ids Robinhood Chain has credited, for the bridges of `bridges`. */
  const creditedFor = (bridges: Obj[]) => {
    const rb = d.live(R)?.burnAll as Obj | undefined
    return new Set(creditedBridgeIds(bridges as { requestId: string; fillTx?: string }[], (rb?.credited ?? []) as string[], (rb?.creditedFills ?? []) as string[]))
  }

  /** Robinhood Chain keeps a bridge's ETH aside from the moment Elysium's deposit went out. */
  function pushBridge(bridge: unknown) {
    if (!bridge || typeof bridge !== 'object' || !d.up(R)) return
    d.send(R, { type: 'bridgeSent', bridge })
  }

  async function shareBridges() {
    if (!d.up(R) || !d.live(R)) return
    for (const c of d.chains.filter((x) => x !== R)) {
      const l = d.live(c)
      if (!d.up(c) || l?.mode !== 'live') continue
      const bridges = ((l.burnAll as Obj | undefined)?.bridges ?? []) as Obj[]
      const done = creditedFor(bridges)
      const open = bridges.filter((b) => OPEN.includes(String(b.status)) && !done.has(String(b.requestId).toLowerCase()))
      d.send(R, { type: 'bridgesPending', list: open })
      const close = bridges.filter((b) => OPEN.includes(String(b.status)) && done.has(String(b.requestId).toLowerCase())).map((b) => String(b.requestId))
      if (close.length) d.send(c, { type: 'bridgesCredited', ids: close })
      for (const b of open.filter((x) => x.status === 'arrived')) {
        await d.ask(R, 'creditBridge', { requestId: b.requestId, send: true }).then(
          (r) => { if ((r as Obj)?.credited) log(`[burn-all] credited the bridge ${String(b.requestId)} on ${R}`) },
          (e: Error) => log(`[burn-all] credit of ${String(b.requestId)}: ${e.message}`),
        )
      }
    }
  }

  /** Whether a burn-all would start now, and why: for the hub's view and the rehearsal. */
  function decide() {
    const rhLive = d.live(R)
    if (d.stopping()) return { go: false, why: 'the server is stopping' }
    if (!(d.thresholdUsd > 0)) return { go: false, why: 'the automatic burn is off (BURN_ALL_USD=0)' }
    if (!d.up(R) || rhLive?.mode !== 'live') return { go: false, why: `${R} is not live` }
    if ((rhLive.burnAll as Obj | undefined)?.off) return { go: false, why: 'an owner switched the automatic burn-all off' }
    const lives = countedLives(d.chains.map((c) => d.live(c)).filter((l): l is Obj => l?.mode === 'live'))
    const totalUsd = sum(lives.map((l) => Number((l.toBurn as Obj | undefined)?.totalUsd) || 0))
    const clearableUsd = sum(lives.map((l) => Number((l.toBurn as Obj | undefined)?.clearableUsd) || 0))
    const lastAt = Math.max(Number((rhLive.burnAll as Obj | undefined)?.lastBurnAll) || 0, startedAt) || undefined
    const due = burnAllDue({ totalUsd, clearableUsd, thresholdUsd: d.thresholdUsd, minUsd: BURN_ALL_STEP_MIN_USD, lastAt, now: now(), cooldownMs: BURN_ALL_COOLDOWN_MS, inFlight: running })
    return { ...due, totalUsd, clearableUsd, lives }
  }

  async function tick(): Promise<{ started: boolean; why: string; result?: Obj }> {
    if (running) return { started: false, why: 'a burn-all is running' }
    const due = decide()
    if (!due.go || !('lives' in due)) return { started: false, why: due.why }
    // the in-flight guard: set before anything is awaited, so no second tick can pass
    running = true
    startedAt = now()
    const result: Obj = { why: due.why }
    log(`[burn-all] starting: ${due.why}`)
    try {
      const sent: string[] = []
      for (const l of due.lives.filter((x) => x.chain !== R && (Number((x.toBurn as Obj | undefined)?.clearableUsd) || 0) > 0)) {
        if (d.stopping() || !d.up(String(l.chain))) continue
        const r = (await d.ask(String(l.chain), 'burnAllSweep', { send: true }).catch((e: Error) => ({ error: e.message }))) as Obj
        result[String(l.chain)] = r
        // Robinhood Chain keeps the coming ETH aside at once (Relay pays a second or so after the deposit)
        if (r?.bridge) pushBridge(r.bridge)
        if (r?.bridged && typeof r.requestId === 'string') sent.push(r.requestId.toLowerCase())
      }
      // wait for what crossed to be credited on Robinhood Chain, asking every minute
      for (const end = now() + (d.bridgeWaitMs ?? BRIDGE_WAIT_MS); sent.length && now() < end && !d.stopping(); ) {
        await sleep(d.pollMs ?? 60_000)
        await shareBridges().catch(() => {})
        // the credit shows in Robinhood Chain's next report
        await sleep(d.settleMs ?? 20_000)
        const rb = d.live(R)?.burnAll as Obj | undefined
        const credited = new Set(((rb?.credited ?? []) as string[]).map((x) => x.toLowerCase()))
        if (sent.every((id) => credited.has(id))) break
      }
      if (!d.stopping()) result[R] = await d.ask(R, 'burnAll', { send: true }).catch((e: Error) => ({ error: e.message }))
      log(`[burn-all] done: ${JSON.stringify(result).slice(0, 600)}`)
    } finally {
      last = { at: startedAt, result }
      running = false
    }
    return { started: true, why: due.why, result }
  }

  return { tick, decide, shareBridges, pushBridge, view: () => ({ running, last: last ?? null }) }
}
