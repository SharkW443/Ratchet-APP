// The simulated world lives outside React and is mutated in place by each live step.
// Components subscribe to a version counter and read the world directly, so a tick
// costs one counter bump instead of a deep copy.

import { create } from 'zustand'
import { createSim, liveStep, type Sim, type World } from './world'

const TICK_MS = 2500

let sim: Sim | null = null

const useVersion = create<{ v: number }>(() => ({ v: 0 }))

export function initSim() {
  if (!sim) sim = createSim(Date.now())
  return sim
}

/** The current world, for code outside React (the chat agent's tools). */
export function getWorld(): World {
  return initSim().world
}

/** Subscribe to live updates. `v` changes on every tick; use it in memo dependencies. */
export function useWorld() {
  const v = useVersion((s) => s.v)
  return { w: getWorld(), v }
}

let timer: ReturnType<typeof setInterval> | undefined

export function startLiveMarket() {
  if (timer) return
  initSim()
  let last = Date.now()
  timer = setInterval(() => {
    const now = Date.now()
    // Background tabs skip ticks; when the tab returns the clock simply moves on.
    if (document.hidden) {
      last = now
      return
    }
    liveStep(sim!, Math.min(now - last, TICK_MS * 2))
    last = now
    useVersion.setState((s) => ({ v: s.v + 1 }))
  }, TICK_MS)
}
