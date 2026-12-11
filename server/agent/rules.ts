// The agent's decisions that depend only on numbers: how big a position may be and when one must
// close. agent.ts feeds them from the chain; tests feed them directly (npm run unit-test).
import { POLICY, sizePct } from '../../src/lib/policy.ts'

const HOUR = 3_600_000
const DAY = 24 * HOUR

/** Dollars the rulebook wants in a new position, before the treasury's limits. */
export function plannedSizeUsd(score: number, launch: boolean, maxPositionUsd: number) {
  return launch ? (maxPositionUsd * POLICY.upOnlySizePct) / POLICY.maxPositionPct : (maxPositionUsd * sizePct(score)) / POLICY.maxPositionPct
}

export interface CapacityIn {
  wanted: number
  openPositions: number
  deployedUsd: number
  idleUsd: number
  maxTotalUsd: number
  maxPositionUsd: number
  minPositionUsd: number
  native: string
  /** 'newPool' for a position in a freshly launched token; picks (blue chips) leave it out. */
  kind?: 'newPool' | 'pick'
  /** The treasury's whole value: idle coin, wallet dollars, every position. */
  equityUsd?: number
  /** Dollars already in new-pool positions. */
  newPoolDeployedUsd?: number
}

/** What a new position may actually get, or 0 with the reason. */
export function capacityFor(x: CapacityIn): { size: number; why?: string } {
  if (x.openPositions >= POLICY.maxPositions) return { size: 0, why: `${POLICY.maxPositions} positions open, the most allowed` }
  const room = x.maxTotalUsd - x.deployedUsd
  const reserve = ((x.idleUsd + x.deployedUsd) * POLICY.reservePct) / 100
  const size = Math.min(x.wanted, x.maxPositionUsd, room, x.idleUsd - reserve)
  if (size < x.minPositionUsd) {
    if (room < x.minPositionUsd) return { size: 0, why: `cap reached: $${Math.round(x.deployedUsd)} of $${x.maxTotalUsd} deployed` }
    return { size: 0, why: `not enough idle ${x.native} above the ${POLICY.reservePct}% reserve` }
  }
  if (x.kind !== 'newPool') return { size }
  // fresh tokens are sized on what the treasury really holds, not on the dollar caps
  const equity = Math.max(0, x.equityUsd ?? x.idleUsd + x.deployedUsd)
  const each = (equity * POLICY.newPoolMaxPct) / 100
  const left = (equity * POLICY.newPoolTotalPct) / 100 - (x.newPoolDeployedUsd ?? 0)
  const sized = Math.min(size, each, left)
  if (sized >= x.minPositionUsd) return { size: sized }
  if (each < x.minPositionUsd) return { size: 0, why: `${POLICY.newPoolMaxPct}% of the treasury ($${Math.round(each)}) is under the $${x.minPositionUsd} minimum` }
  return { size: 0, why: `new-pool positions already hold $${Math.round(x.newPoolDeployedUsd ?? 0)} of the ${POLICY.newPoolTotalPct}% of the treasury ($${Math.round((equity * POLICY.newPoolTotalPct) / 100)}) they may use` }
}

export interface ExitIn {
  rugged: boolean
  priceEth: number
  entryPriceEth: number
  /** What the position would return now, plus what it already returned, plus its fees. */
  worthUsd: number
  depositedUsd: number
  /** Hours since the pool was created. */
  poolAgeH: number
  score: number
  volume24hUsd: number
  openedAt: number
  feesUsd: number
}

/** Why a position must close now, from its numbers alone, or null. Range moves are handled apart. */
export function exitReason(x: ExitIn, t: number): string | null {
  if (x.rugged) return 'Rug signal: launch liquidity was pulled.'
  const dropPct = (1 - x.priceEth / x.entryPriceEth) * 100
  if (dropPct >= POLICY.rugDropPct) return `Rug signal: price ${Math.round(dropPct)}% under entry.`
  if (x.worthUsd < x.depositedUsd * (1 - POLICY.stopLossPct / 100)) return `Stop loss: worth $${x.worthUsd.toFixed(0)} against $${x.depositedUsd.toFixed(0)} put in.`
  if (x.poolAgeH > 6 && x.score < POLICY.exitScore) return `Score fell to ${x.score}, under the exit line of ${POLICY.exitScore}.`
  if (x.poolAgeH > 24 && x.volume24hUsd < POLICY.minVolume24h) return `24h volume under $${POLICY.minVolume24h.toLocaleString('en-US')}.`
  if (t - x.openedAt > 2 * DAY) {
    const days = (t - x.openedAt) / DAY
    const apr = ((x.feesUsd / Math.max(1, x.depositedUsd)) * 365 * 100) / days
    if (apr < POLICY.minFeeAprPct) return `Fee yield ${Math.round(apr)}% APR is under the ${POLICY.minFeeAprPct}% floor.`
  }
  return null
}
