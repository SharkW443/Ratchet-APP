// The live world comes from the agent server (/api/state), refreshed every few seconds.
// Components subscribe to a version counter and read the world directly.

import { create } from 'zustand'
import type { World } from './world'

const POLL_MS = 8_000
const STATE_URL = './api/state'

function emptyWorld(): World {
  const now = Date.now()
  return {
    now, startedAt: now, tokens: {}, tokenOrder: [], positions: {}, positionOrder: [], buybacks: [], events: [],
    treasury: { startUsd: 0, idleUsd: 0 }, bellows: { supply0: 0, burned: 0, price: 0, L: 0, history: [] }, feeHours: {},
    scanned: 0, candidates: 0, rejectedByGate: 0, rejectedByScore: 0, rejectedByLiquidity: 0, rejectedByCapacity: 0,
    pairsChecked: 0, lastCollect: now, cycle: 0, seq: 0,
  }
}

let world: World = emptyWorld()

export type FeedStatus = 'loading' | 'ok' | 'offline'
const useFeedState = create<{ v: number; status: FeedStatus; at: number }>(() => ({ v: 0, status: 'loading', at: 0 }))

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

async function refresh() {
  try {
    const res = await fetch(STATE_URL, { cache: 'no-store' })
    if (!res.ok) throw new Error(String(res.status))
    world = (await res.json()) as World
    useFeedState.setState((s) => ({ v: s.v + 1, status: 'ok', at: Date.now() }))
  } catch {
    useFeedState.setState((s) => ({ status: s.at && Date.now() - s.at < 60_000 ? s.status : 'offline' }))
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
