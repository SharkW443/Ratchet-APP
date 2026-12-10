// The live world comes from the agent server (/api/state), refreshed every few seconds.
// Components subscribe to a version counter and read the world directly.
//
// The last good world is kept in the browser, so a page opened while the server restarts (every
// deploy) shows the latest figures with their time instead of zeros, and a blip never blanks it.

import { create } from 'zustand'
import type { World } from './world'
import { API } from './api'

const POLL_MS = 8_000
const STATE_URL = `${API}/api/state`

function emptyWorld(): World {
  const now = Date.now()
  return {
    now, startedAt: now, tokens: {}, tokenOrder: [], positions: {}, positionOrder: [], buybacks: [], events: [],
    treasury: { startUsd: 0, idleUsd: 0 }, ratchet: { supply0: 0, burned: 0, price: 0, L: 0, history: [] }, feeHours: {},
    scanned: 0, candidates: 0, rejectedByGate: 0, rejectedByScore: 0, rejectedByLiquidity: 0, rejectedByCapacity: 0,
    pairsChecked: 0, lastCollect: now, cycle: 0, seq: 0,
  }
}

const CACHE_KEY = 'ratchet:state:v1'
const OFFLINE_AFTER_MS = 3 * 60_000

function cachedWorld(): World | undefined {
  try {
    const w = JSON.parse(localStorage.getItem(CACHE_KEY) ?? 'null') as World | null
    return w && (w as { live?: unknown }).live ? w : undefined
  } catch {
    return undefined
  }
}

let savedAt = 0
function keep(w: World) {
  if (Date.now() - savedAt < 30_000) return
  savedAt = Date.now()
  try {
    // The feed is the bulk of it; the newest 150 events are enough to show while reconnecting.
    localStorage.setItem(CACHE_KEY, JSON.stringify({ ...w, events: w.events.slice(0, 150) }))
  } catch {
    // storage full or blocked: the live view still works
  }
}

let world: World = cachedWorld() ?? emptyWorld()

/** ok: fresh. reconnecting: the server has not answered for a while (a restart takes about a
 *  minute); the figures shown are the last ones. offline: no answer for 3 minutes. */
export type FeedStatus = 'loading' | 'ok' | 'reconnecting' | 'offline'
const useFeedState = create<{ v: number; status: FeedStatus; at: number; failingSince: number }>(() => ({ v: 0, status: 'loading', at: 0, failingSince: 0 }))

/** The current world, for code outside React (the chat agent's tools). */
export function getWorld(): World {
  return world
}

/** Subscribe to updates. `v` changes on every refresh; use it in memo dependencies. */
export function useWorld() {
  const v = useFeedState((s) => s.v)
  return { w: world, v }
}

export function useFeedStatus() {
  return useFeedState((s) => s.status)
}

/** When the figures on screen were current (server time), or 0 before any arrived. */
export function useDataTime() {
  useFeedState((s) => s.v)
  return (world as { live?: unknown }).live ? world.now : 0
}

async function refresh() {
  try {
    const res = await fetch(STATE_URL, { cache: 'no-store' })
    if (!res.ok) throw new Error(String(res.status))
    const next = (await res.json()) as World & { starting?: boolean }
    if (next.starting || !(next as { live?: unknown }).live) throw new Error('starting')
    world = next
    keep(next)
    useFeedState.setState((s) => ({ v: s.v + 1, status: 'ok', at: Date.now(), failingSince: 0 }))
  } catch {
    useFeedState.setState((s) => {
      const since = s.failingSince || Date.now()
      // One missed poll is a blip; after that say so, and call it offline only after 3 minutes.
      const status: FeedStatus = s.at && Date.now() - s.at < 20_000 ? s.status : Date.now() - since < OFFLINE_AFTER_MS ? 'reconnecting' : 'offline'
      return { status, failingSince: since }
    })
  }
}

let timer: ReturnType<typeof setInterval> | undefined

export function startLiveMarket() {
  if (timer) return
  void refresh()
  timer = setInterval(() => {
    if (!document.hidden) void refresh()
  }, POLL_MS)
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) void refresh()
  })
}
