// Book-keeping with no chain access, shared by the agent, the $RATCHET market making, the dollar picks
// and the worker: what a book whose fees arrived as native coin sets aside for the burn, where the
// $RATCHET sent to the burn address came from, what waits to be burned, what a swap cost against the
// pool's price, and the coins a position held when it opened. server/unittest.ts checks all of it.
import type { DeadTransfer } from './state.ts'

/** Native coin (wei) that a book whose fees came into the wallet as native coin sets aside for the burn
 *  now, and the dollars that is. The $RATCHET market making unwraps the ETH half of its fees into the
 *  wallet: that ETH is the burn's, so it is set aside from what arrived (`feeWei`, less what was already
 *  given), not from the wallet's free room, and only as far as `availWei` (the wallet past its hard
 *  floor and every other reserve) allows. `dueUsd` is the book's due (propProfit.ts profitDue) for the
 *  whole `feeWei - givenWei`; a part set aside carries its share of it. */
export function feeWeiToSet(a: { dueUsd: number; feeWei: bigint; givenWei: bigint; availWei: bigint }): { wei: bigint; usd: number } {
  const left = a.feeWei - a.givenWei
  if (!(a.dueUsd > 0) || left <= 0n || a.availWei <= 0n) return { wei: 0n, usd: 0 }
  const wei = a.availWei < left ? a.availWei : left
  return { wei, usd: wei === left ? a.dueUsd : (a.dueUsd * Number(wei)) / Number(left) }
}

/** Wei a book gave before its wei was written down: the share of its fee wei that the dollars it gave
 *  are of the dollars it made. */
export function givenWeiOf(given: { usd: number; wei?: string } | undefined, realizedUsd: number, feeWei: bigint): bigint {
  if (!given) return 0n
  if (given.wei !== undefined) return BigInt(given.wei)
  if (!(given.usd > 0) || !(realizedUsd > 0)) return 0n
  if (given.usd >= realizedUsd) return feeWei
  return (feeWei * BigInt(Math.round((given.usd / realizedUsd) * 1e9))) / 1_000_000_000n
}

/** Wei the wallet can set aside for fees that arrived in it: its balance less a hard floor kept for gas
 *  and what every book already keeps in it (the fees waiting, other books' coins, positions' spare coin). */
export function feeRoom(walletWei: bigint, floorWei: bigint, keptWei: bigint): bigint {
  const r = walletWei - floorWei - keptWei
  return r > 0n ? r : 0n
}

export interface BurnSplit {
  /** Burned by the agent's buybacks (bought with fees in the pool, then burned). */
  buybacks: number
  /** Fees burned as they came: the $RATCHET half of the market making's fees, and any other $RATCHET
   *  the treasury itself sent to the burn address. */
  fees: number
  /** Sent to the burn address by anyone else (the creator's 15,000,000 on 11 December). */
  others: number
}

/** Where every $RATCHET sent to the burn address came from: a buyback (its transaction is one of the
 *  agent's buybacks), the treasury's own fee burns, or someone else. */
export function splitBurns(list: DeadTransfer[], buybackTxs: Iterable<string>, treasury?: string): BurnSplit {
  const bought = new Set([...buybackTxs].map((h) => h.toLowerCase()))
  const me = treasury?.toLowerCase()
  const out: BurnSplit = { buybacks: 0, fees: 0, others: 0 }
  for (const d of list) {
    if (bought.has(d.tx.toLowerCase())) out.buybacks += d.amount
    else if (me && d.from.toLowerCase() === me) out.fees += d.amount
    else out.others += d.amount
  }
  return out
}

/** What waits to be burned on one chain, in dollars: the fee vault, the fees the agent's positions owe,
 *  fee tokens they collected and not yet sold, the market making's fees not collected yet, and every
 *  book's profit not yet set aside (propProfit.ts profitDue, which for the market making is its unwrapped
 *  ETH fees). */
export interface ToBurn {
  vaultUsd: number
  agentOwedUsd: number
  feeTokensUsd: number
  ratchetLpOwedUsd: number
  booksUsd: number
  totalUsd: number
}
export function toBurn(parts: Omit<ToBurn, 'totalUsd'>): ToBurn {
  const v = (x: number) => (Number.isFinite(x) && x > 0 ? x : 0)
  const p = { vaultUsd: v(parts.vaultUsd), agentOwedUsd: v(parts.agentOwedUsd), feeTokensUsd: v(parts.feeTokensUsd), ratchetLpOwedUsd: v(parts.ratchetLpOwedUsd), booksUsd: v(parts.booksUsd) }
  return { ...p, totalUsd: p.vaultUsd + p.agentOwedUsd + p.feeTokensUsd + p.ratchetLpOwedUsd + p.booksUsd }
}

/** What a swap cost against the pool's price just before it (its fee, the hook's cut and the price it
 *  moved), in the coin paid: `paid` went in, `got` came out and stayed, `pricePaidPerGot` is the pool's
 *  mid price before the swap in the coin paid per coin got. */
export function swapCost(paid: number, got: number, pricePaidPerGot: number): { cost: number; pct: number } {
  if (!(paid > 0) || !(pricePaidPerGot > 0) || !(got >= 0)) return { cost: 0, pct: 0 }
  const cost = paid - got * pricePaidPerGot
  return { cost, pct: (cost / paid) * 100 }
}

/** An opening buy's cost, charged against holding: the coin it did not get (the cost in the coin paid,
 *  over the price before the buy in the coin paid per coin got), valued at that coin's price now, like
 *  the coins held. */
export function entryCostNow(entry: { costEth: number; priceBefore: number }, gotUsdNow: number): number {
  if (!(entry.priceBefore > 0) || !(gotUsdNow > 0) || !Number.isFinite(entry.costEth)) return 0
  return (entry.costEth / entry.priceBefore) * gotUsdNow
}

/** The coins a position held once in place at its opening, for the comparison with holding (both legs
 *  valued at today's prices). Positions opened before these were written down: a range that was never
 *  re-centred still has its opening amounts as its base; one that was is estimated as half native coin,
 *  half token at the entry price; up-only bought tokens with all of it. */
export function holdOf(pos: { hold?: { tokens: number; eth: number }; strategy: 'upOnly' | 'range'; depositedEth: number; entryPriceEth: number; base: { tokens: number; eth: number }; rebalances: number }): { tokens: number; eth: number; estimated: boolean } {
  if (pos.hold) return { ...pos.hold, estimated: false }
  if (pos.strategy === 'upOnly' || pos.rebalances === 0) return { tokens: pos.base.tokens, eth: pos.base.eth, estimated: pos.strategy !== 'upOnly' }
  const price = pos.entryPriceEth > 0 ? pos.entryPriceEth : 0
  return { tokens: price ? pos.depositedEth / 2 / price : 0, eth: pos.depositedEth / 2, estimated: true }
}

/** Fees a position has earned since they were last counted in the hourly fee totals (feeHours): the
 *  increase of `totalUsd` over what was counted, or 0. */
export function newFees(totalUsd: number, countedUsd: number | undefined): number {
  const d = totalUsd - (countedUsd ?? 0)
  return Number.isFinite(d) && d > 1e-9 ? d : 0
}

/** The native coin a mint handed back (SWEEP), from the wallet's balance in the block before the mint
 *  and in the mint's block: what was sent less what left the wallet (its gas added back). Never below
 *  0 or above what was sent. */
export function refundOf(sentWei: bigint, beforeWei: bigint, afterWei: bigint, gasWei: bigint): bigint {
  const out = beforeWei - afterWei - gasWei
  const back = sentWei - out
  return back < 0n ? 0n : back > sentWei ? sentWei : back
}

const usdOf = (x: string) => Number(x.replace(/,/g, '')) || 0

/** A $RATCHET market-making collect note written before its fee burns were recorded: "Collected $X of
 *  fees: burned N $RATCHET, and $Y of ETH joins the buyback." Its total, the $RATCHET burned (rounded
 *  to a whole one) and the ETH part, in dollars when collected; null for any other note. */
export function oldCollect(text: string): { totalUsd: number; ratchet: number; ethUsd: number } | null {
  const m = /^Collected \$([\d.,]+) of fees: burned ([\d,]+) \$RATCHET, and \$([\d.,]+) of [A-Z]+ joins the buyback\.$/.exec(text)
  return m ? { totalUsd: usdOf(m[1]), ratchet: Number(m[2].replace(/,/g, '')), ethUsd: usdOf(m[3]) } : null
}

/** Any market-making collect note's total in dollars, old or new; null for any other note. */
export function collectedUsd(text: string): number | null {
  const m = /^Collected \$([\d.,]+) of fees/.exec(text)
  return m ? usdOf(m[1]) : null
}

/** The burn transfer of a collect from before the burns were recorded: sent in the step right after
 *  the collect (burn first, then unwrap), so the transaction after the collect's in the position's
 *  list. None when nothing was burned. */
export function burnTxAfter(collectTx: string | undefined, txs: string[], burned: number): string | undefined {
  if (!collectTx || !(burned > 0)) return undefined
  const i = txs.indexOf(collectTx)
  return i >= 0 && i + 1 < txs.length ? txs[i + 1] : undefined
}
