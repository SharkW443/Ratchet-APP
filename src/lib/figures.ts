// Figures several pages show (home, pools, burn, agent, prop AMM, the $RATCHET pool page and the chat),
// worked out one way so they agree: what a position did on its principal, what waits to be burned,
// where the burned $RATCHET came from and the open positions' yearly fee rate. No imports: the
// server's unit tests read this file too.

/** The treasury's $RATCHET market making as the server marks it (server/propamm/ratchetLp.ts view()). */
export interface RlpMark {
  status: 'active' | 'closed'
  depositUsd: number
  /** Active: the range and the coins beside it, plus its fees not collected yet. Closed: what came back. */
  worthUsd: number
  owedUsd?: number
  gasUsd: number
}

/** The market making's gain or loss on what it put in, after gas, its fees aside (they go to the burn).
 *  The ETH put in is counted before the opening's buy of $RATCHET, so that buy's cost is inside. */
export function rlpPrincipal(p: RlpMark) {
  return p.worthUsd - (p.status === 'active' ? (p.owedUsd ?? 0) : 0) - p.depositUsd - p.gasUsd
}

/** A dollar pick as the server marks it (server/agent/dollarPicks.ts view()). Its fees go back into
 *  its range when it re-centres and come back with it at the exit, so they are inside its worth. */
export interface PickMark {
  depositUsd: number
  worthUsd: number
  feesUsd: number
  gasUsd: number
}

/** A dollar pick's gain or loss on what it put in, after gas, its fees aside (they go to the burn). */
export function pickPrincipal(p: PickMark) {
  return p.worthUsd - p.feesUsd - p.depositUsd - p.gasUsd
}

/** What waits to be burned on one chain, for a server that does not send it yet (it sends
 *  live.toBurn, server/agent/feeBooks.ts toBurn): the fee vault, the agent's fees still in its ranges
 *  and fee tokens not sold, and on $RATCHET's chain the market making's fees not collected yet and its
 *  ETH fees not set aside yet, plus the dollar picks' fees not given yet. */
export function toBurnOnChain(a: {
  vaultUsd: number
  agentOwedUsd: number
  feeTokensUsd?: number
  rlp?: { owedUsd: number; ethFeesUsd: number; givenUsd: number } | null
  picks?: { feesUsd: number; givenUsd: number }[]
}) {
  const v = (x: number | undefined) => (Number.isFinite(x) && (x as number) > 0 ? (x as number) : 0)
  let s = v(a.vaultUsd) + v(a.agentOwedUsd) + v(a.feeTokensUsd)
  if (a.rlp) s += v(a.rlp.owedUsd) + v(a.rlp.ethFeesUsd - a.rlp.givenUsd)
  for (const d of a.picks ?? []) s += v(d.feesUsd - d.givenUsd)
  return s
}

/** Where the $RATCHET at the burn address came from, for a server that does not send it yet (it sends
 *  ratchet.burnedBy from the token's own transfer logs): the buybacks, the fees burned directly as they
 *  were collected (the market making's $RATCHET half), and the rest, sent there by other wallets. */
export function burnSplit(burned: number, buybacks: number, feeBurns: number) {
  const b = Math.max(0, buybacks)
  const f = Math.max(0, feeBurns)
  return { buybacks: b, fees: f, others: Math.max(0, burned - b - f) }
}

/** $RATCHET burned from fees since `since`: the buybacks (not on paper) and the fee burns in that time. */
export function burnedSince(since: number, buybacks: { t: number; ratchet: number; paper?: boolean }[], feeBurns: { t: number; ratchet: number }[]) {
  let s = 0
  for (const b of buybacks) if (!b.paper && b.t >= since) s += b.ratchet
  for (const b of feeBurns) if (b.t >= since) s += b.ratchet
  return s
}

/** Open positions' fees as a yearly rate on what they put in: all their fees over the dollar-years of
 *  their deposits. A position a few hours old weighs a few hours. */
export function yearlyFeeRate(list: { feesUsd: number; depositUsd: number; openedAt: number }[], now: number) {
  let fees = 0
  let dollarYears = 0
  for (const p of list) {
    fees += Math.max(0, p.feesUsd)
    dollarYears += Math.max(0, p.depositUsd) * (Math.max(0, now - p.openedAt) / (365 * 86_400_000))
  }
  return fees / Math.max(1e-9, dollarYears)
}

/** The market making against holding the coins it bought at the opening, its fees aside, after gas
 *  and (when the server reports it) the opening's buy: the server's vsHoldUsd counts the fees not yet
 *  collected in its worth. */
export function rlpVsHold(p: RlpMark & { vsHoldUsd: number | null }) {
  return p.vsHoldUsd === null ? null : p.vsHoldUsd - (p.status === 'active' ? (p.owedUsd ?? 0) : 0)
}
