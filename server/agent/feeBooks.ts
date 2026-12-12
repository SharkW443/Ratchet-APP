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
 *  fee tokens they collected and not yet sold, the market making's fees not collected yet, every
 *  book's profit not yet set aside (propProfit.ts profitDue, which for the market making is its unwrapped
 *  ETH fees), and on Elysium the fees on their way across the bridge or given back by it. */
export interface ToBurn {
  vaultUsd: number
  agentOwedUsd: number
  feeTokensUsd: number
  ratchetLpOwedUsd: number
  booksUsd: number
  bridgingUsd: number
  refundUsd: number
  totalUsd: number
}
export function toBurn(parts: Omit<ToBurn, 'totalUsd' | 'bridgingUsd' | 'refundUsd'> & { bridgingUsd?: number; refundUsd?: number }): ToBurn {
  const v = (x: number | undefined) => (x !== undefined && Number.isFinite(x) && x > 0 ? x : 0)
  const p = { vaultUsd: v(parts.vaultUsd), agentOwedUsd: v(parts.agentOwedUsd), feeTokensUsd: v(parts.feeTokensUsd), ratchetLpOwedUsd: v(parts.ratchetLpOwedUsd), booksUsd: v(parts.booksUsd), bridgingUsd: v(parts.bridgingUsd), refundUsd: v(parts.refundUsd) }
  return { ...p, totalUsd: p.vaultUsd + p.agentOwedUsd + p.feeTokensUsd + p.ratchetLpOwedUsd + p.booksUsd + p.bridgingUsd + p.refundUsd }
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

// ---------------------------------------------------------------- the automatic burn-all

/** A sum of parts, each counted only if it is at least `minUsd` on its own: what a burn-all can clear,
 *  since a collect, sale or change smaller than that is not sent (its gas would be too large a share). */
export function clearable(parts: number[], minUsd: number): number {
  let s = 0
  for (const x of parts) if (Number.isFinite(x) && x >= minUsd) s += x
  return s
}

/** What a burn-all can move now, part by part (`parts`, dollars by name: the vault, each position's fees
 *  and fee tokens, the market making's fees, the dollar picks' fees...), and never the same stuck part
 *  twice. Why: a part can stay unmoved by a burn-all for reasons no figure shows (a sale that reverts,
 *  no pool to change the picks' dollars, the market making closing, the wallet too near its gas floor
 *  to set fees aside). Counted again and again, it would start a burn-all every hour that moves nothing.
 *
 *  So each burn-all, when it ends, saves what every part still holds (`left`, agent.ts burnAll). A part
 *  counts only once it is worth `minUsd` and has grown by at least `minUsd` of NEW fees over what it
 *  held then: the cooldown is reset by new fees only, never by the clock. A part that has since dropped
 *  under what it held (moved by the ordinary collect, say) lowers its mark to where it is, so its next
 *  fees count from there. Parts no longer listed (a position closed) drop out of the marks.
 *  Returns the dollars that count, and the marks to keep. */
export function clearableNow(parts: Record<string, number>, left: Record<string, number> | undefined, minUsd: number): { usd: number; left: Record<string, number> | undefined } {
  let usd = 0
  const next: Record<string, number> = {}
  for (const [k, raw] of Object.entries(parts)) {
    const x = Number.isFinite(raw) && raw > 0 ? raw : 0
    const mark = left?.[k]
    const base = mark !== undefined && Number.isFinite(mark) ? Math.min(mark, x) : undefined
    if (base !== undefined) next[k] = base
    // a hair under, as a float sum can land (0.65 - 0.4 = 0.2499...), still counts
    if (x >= minUsd - 1e-9 && (base === undefined || x - base >= minUsd - 1e-9)) usd += x
  }
  return { usd, left: left ? next : undefined }
}

/** Whether the hub starts a burn-all now (server/hub.ts). The rule the owner chose: once what waits to be
 *  burned on every chain together (the home page's figure) is MORE than `thresholdUsd`, burn all of it.
 *  Compared in cents, as the page shows it: $3.00 does not start one, $3.01 does.
 *
 *  It must never loop on money it cannot move. A part too small to collect, a pick's dollars too few to
 *  change, fees on their way across the bridge: they stay in the total, so the total alone could stay
 *  over the threshold after a burn-all and start another every minute. So a burn-all also needs
 *  `clearableUsd`, the parts it can actually move to the burn (each worker reports its own), to be at
 *  least `minUsd`, and an hour since the last one started (Robinhood Chain keeps that time across
 *  restarts). One already running is never started twice. */
export function burnAllDue(a: { totalUsd: number; clearableUsd: number; thresholdUsd: number; minUsd: number; lastAt?: number; now: number; cooldownMs: number; inFlight: boolean }): { go: boolean; why: string } {
  if (!(a.thresholdUsd > 0)) return { go: false, why: 'the automatic burn is off (BURN_ALL_USD=0)' }
  if (a.inFlight) return { go: false, why: 'a burn-all is running' }
  const cents = (x: number) => Math.round((Number.isFinite(x) ? x : 0) * 100)
  if (!(cents(a.totalUsd) > cents(a.thresholdUsd))) return { go: false, why: `$${(cents(a.totalUsd) / 100).toFixed(2)} waits, not more than $${a.thresholdUsd.toFixed(2)}` }
  if (!(a.clearableUsd >= a.minUsd)) return { go: false, why: `only $${(a.clearableUsd || 0).toFixed(2)} of it can be moved to the burn now` }
  if (a.lastAt !== undefined && a.now - a.lastAt < a.cooldownMs) return { go: false, why: 'the last burn-all started less than an hour ago' }
  return { go: true, why: `$${(cents(a.totalUsd) / 100).toFixed(2)} waits to be burned, $${a.clearableUsd.toFixed(2)} of it can be moved now` }
}

/** The middle value, or 0 for none. */
export function median(xs: number[]): number {
  if (!xs.length) return 0
  const v = [...xs].sort((a, b) => a - b)
  const m = v.length >> 1
  return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2
}

/** How far apart two spike-check refusals of a pending burn-all may be and still count as "in a row".
 *  A pending burn-all is tried every 15 minutes; a longer gap (the agent paused or restarted, the
 *  burn-all switched off and on, a burn-all that ended and a new one later) starts the count again. */
export const SPIKE_GAP_MS = 45 * 60_000

/** When the current run of spike-check refusals began, or undefined when there is no run going on:
 *  `since` is when the saved run began and `last` the latest refusal in it. A run whose latest refusal
 *  is more than `gapMs` old is over, so the hours the agent was paused or the burn-all was off never
 *  count toward the cap. */
export function spikeStreak(since: number | undefined, last: number | undefined, now: number, gapMs = SPIKE_GAP_MS): number | undefined {
  if (since === undefined || last === undefined || !(now - last <= gapMs) || last < since) return undefined
  return since
}

/** The buyback's spike check: no buying while $RATCHET is more than `pct` percent above the median of
 *  the hourly readings before the last one (`history`, oldest first, the last seven). A burn-all's
 *  buyback refused again and again since `spikeSince` goes ahead once that is `capHours` old, so a
 *  price that settles higher does not hold the burn forever; an ordinary buyback is never capped.
 *  `spikeSince` must come from spikeStreak, so only refusals in a row count. */
export function spikeOk(price: number, history: number[], o: { pct: number; burnAll: boolean; spikeSince?: number; capHours: number; now: number }): { ok: boolean; ref: number; capped: boolean } {
  const ref = median(history.slice(-7, -1).filter((p) => p > 0))
  if (!ref || !(price > ref * (1 + o.pct / 100))) return { ok: true, ref, capped: false }
  if (o.burnAll && o.spikeSince !== undefined && o.now - o.spikeSince >= o.capHours * 3_600_000) return { ok: true, ref, capped: true }
  return { ok: false, ref, capped: false }
}

/** Elysium: whether the fee vault crosses the bridge now: the automatic bridge is on (setting and owner
 *  switch), the vault holds at least `minUsd`, and no earlier bridge is still on its way (sending, sent,
 *  or arrived and not yet credited on Robinhood Chain): one at a time, so a slow fill is never sent twice. */
export function bridgeDue(a: { vaultUsd: number; minUsd: number; on: boolean; bridges: { status: string }[] }): { go: boolean; why: string } {
  if (!a.on) return { go: false, why: 'the automatic bridge is off' }
  const open = a.bridges.find((b) => b.status === 'sending' || b.status === 'sent' || b.status === 'arrived')
  if (open) return { go: false, why: `an earlier bridge is ${open.status === 'arrived' ? 'waiting to be credited' : 'on its way'}` }
  if (!(a.vaultUsd >= a.minUsd)) return { go: false, why: `the vault holds $${(a.vaultUsd || 0).toFixed(2)}, under $${a.minUsd.toFixed(2)}` }
  return { go: true, why: `the vault holds $${a.vaultUsd.toFixed(2)}` }
}

/** Fees on their way across the bridge, in dollars (what Relay quoted to arrive): counted in what waits
 *  to be burned from the deposit until Robinhood Chain credits them, and never twice: a request
 *  Robinhood Chain has credited (`credited`, its request ids) is in its vault already. A refund (USDC
 *  given back on Elysium) still belongs to the burn and is counted apart. */
export function inTransit(bridges: { requestId: string; status: string; outUsd: number; sentUsd: number }[], credited: Iterable<string> = []): { bridgingUsd: number; refundUsd: number } {
  const done = new Set([...credited].map((x) => x.toLowerCase()))
  let bridgingUsd = 0
  let refundUsd = 0
  for (const b of bridges) {
    if (done.has(b.requestId.toLowerCase())) continue
    if (b.status === 'sending' || b.status === 'sent' || b.status === 'arrived') bridgingUsd += b.outUsd > 0 ? b.outUsd : 0
    else if (b.status === 'refund') refundUsd += b.sentUsd > 0 ? b.sentUsd : 0
  }
  return { bridgingUsd, refundUsd }
}

/** One chain's "waits to be burned" as the hub counts it (server/hub.ts): fees on their way across the
 *  bridge that Robinhood Chain already credited (`credited`, request ids from every chain) are in its
 *  vault, so the chain that sent them stops counting them at once, before it hears so itself. */
export function transitOnce<T extends { totalUsd: number; bridgingUsd?: number; refundUsd?: number }>(tb: T, bridges: { requestId: string; status: string; outUsd: number; sentUsd: number }[], credited: Iterable<string>): T {
  if (!bridges.length) return tb
  const all = inTransit(bridges)
  const once = inTransit(bridges, credited)
  const less = all.bridgingUsd - once.bridgingUsd + all.refundUsd - once.refundUsd
  if (!(less > 0)) return tb
  return { ...tb, bridgingUsd: once.bridgingUsd, refundUsd: once.refundUsd, totalUsd: Math.max(0, (Number(tb.totalUsd) || 0) - less) }
}

/** Relay's depository, the same contract on Robinhood Chain (4663) and Elysium (99901) (GET /chains:
 *  protocol.v2.depository), lowercase. The one definition: the fee bridge's deposit logs are read here and
 *  the capital bridge (relay.ts checkRelayCapitalQuote) approves and deposits to it only. */
export const RELAY_DEPOSITORY = '0x4cd00e387622c35bddb9b4c962c136462338bc31'
/** The Relay depository's deposit log (on Elysium, the deposit is a swap to USDC paid into it): who
 *  deposited and the deposit id, which the fill on Robinhood Chain carries as its calldata. */
export const RELAY_DEPOSIT_TOPIC = '0x49fed1d0b752ce30eee63c7a81133f3363b532fec5d4d7dd1ccfd005de4555e1'
export function depositOf(logs: { address: string; topics: readonly string[]; data: string }[]): { depositor: string; token: string; amount: bigint; depositId: string } | undefined {
  for (const l of logs) {
    if (l.address.toLowerCase() !== RELAY_DEPOSITORY || l.topics[0]?.toLowerCase() !== RELAY_DEPOSIT_TOPIC) continue
    const d = l.data.replace(/^0x/, '')
    if (d.length < 256) continue
    const word = (i: number) => d.slice(i * 64, (i + 1) * 64)
    return { depositor: `0x${word(0).slice(24)}`.toLowerCase(), token: `0x${word(1).slice(24)}`.toLowerCase(), amount: BigInt(`0x${word(2)}`), depositId: `0x${word(3)}`.toLowerCase() }
  }
  return undefined
}

/** Relay's answer for one request (GET /intents/status/v3). Only "success" and "refund" are final;
 *  "failure" can still be refunded unless `refundFailReason` says the refund failed too. */
export interface RelayStatusAnswer { status?: string; details?: string; inTxHashes?: string[]; txHashes?: string[]; updatedAt?: number; originChainId?: number; destinationChainId?: number; failReason?: string; refundFailReason?: string }

/** The fill on Robinhood Chain, as read from the chain: its receipt status, receiver, value and calldata. */
export interface FillTx { hash: string; ok: boolean; to?: string; value: bigint; input?: string }

/** Whether Robinhood Chain may book a bridge's fill in its fee vault, and how much. Every check must
 *  pass: Relay says the request succeeded; it came from Elysium (chain 99901) to Robinhood Chain (4663);
 *  its deposit is the one Elysium wrote down; that deposit was sent by the Elysium treasury (read from
 *  Elysium's chain, since Relay's status does not name the sender); Relay names exactly one fill; the
 *  fill succeeded, paid the Robinhood treasury between the least Relay guaranteed and 5% over its quote,
 *  and carries the deposit's id when it is known; and neither the request nor the fill was credited
 *  before (by hand or automatically). The amount booked is what the fill paid. */
export function bridgeCredit(a: {
  expected: { requestId: string; depositTx: string; depositId?: string; quotedOutWei: bigint; minOutWei: bigint }
  status: RelayStatusAnswer | undefined
  depositFrom: string | undefined
  fill: FillTx | undefined
  credited: Record<string, { requestId?: string; fillTx: string }>
  from: { chainId: number; address: string }
  to: { chainId: number; address: string }
}): { ok: true; wei: bigint; fillTx: string } | { ok: false; why: string; final?: boolean } {
  const same = (x: string | undefined, y: string) => typeof x === 'string' && x.toLowerCase() === y.toLowerCase()
  const st = a.status
  if (!st?.status) return { ok: false, why: 'Relay has no status for the request yet' }
  if (st.status === 'refund') return { ok: false, why: 'Relay refunded the deposit on the origin chain', final: true }
  if (st.status !== 'success') return { ok: false, why: `Relay says the request is ${st.status}` }
  if (st.originChainId !== a.from.chainId) return { ok: false, why: `the request came from chain ${st.originChainId}, not ${a.from.chainId}`, final: true }
  if (st.destinationChainId !== a.to.chainId) return { ok: false, why: `the request went to chain ${st.destinationChainId}, not ${a.to.chainId}`, final: true }
  if (!(st.inTxHashes ?? []).some((h) => same(h, a.expected.depositTx))) return { ok: false, why: 'the request is not the deposit Elysium sent', final: true }
  // a read of Elysium that failed (or a node that does not know the deposit yet) proves nothing: ask again
  if (a.depositFrom === undefined) return { ok: false, why: 'the deposit\'s sender could not be read on Elysium yet' }
  if (!same(a.depositFrom, a.from.address)) return { ok: false, why: `the deposit was sent by ${a.depositFrom}, not the treasury`, final: true }
  const fills = st.txHashes ?? []
  if (fills.length !== 1) return { ok: false, why: `Relay names ${fills.length} fills, not one` }
  const f = a.fill
  if (!f || !same(f.hash, fills[0])) return { ok: false, why: 'the fill could not be read from the chain yet' }
  const fillKey = f.hash.toLowerCase()
  if (a.credited[fillKey]) return { ok: false, why: `the fill ${f.hash} was credited already`, final: true }
  if (Object.values(a.credited).some((c) => c.requestId && same(c.requestId, a.expected.requestId))) return { ok: false, why: 'the request was credited already', final: true }
  if (!f.ok) return { ok: false, why: 'the fill reverted', final: true }
  if (!same(f.to, a.to.address)) return { ok: false, why: `the fill paid ${f.to ?? 'nobody'}, not the treasury`, final: true }
  if (f.value < a.expected.minOutWei) return { ok: false, why: `the fill paid ${f.value} wei, less than the ${a.expected.minOutWei} Relay guaranteed`, final: true }
  if (f.value * 100n > a.expected.quotedOutWei * 105n) return { ok: false, why: `the fill paid ${f.value} wei, more than 5% over the ${a.expected.quotedOutWei} quoted`, final: true }
  if (a.expected.depositId && f.input !== undefined && !same(f.input, a.expected.depositId)) return { ok: false, why: 'the fill does not carry the deposit id', final: true }
  return { ok: true, wei: f.value, fillTx: f.hash }
}

/** One receipt read for a send's hash: its status, `null` when the node positively answered that it
 *  has no receipt for it (viem's TransactionReceiptNotFoundError), or `'error'` when the read itself
 *  failed (a 429, a timeout, a node behind the others). Only the first two say anything. */
export type SendRead = 'success' | 'reverted' | null | 'error'

/** How long a send's nonce must be seen used by another transaction, with every one of its hashes
 *  positively unknown to the node, before it is taken as never landing: a node that is behind the
 *  one that answered the nonce can say "no receipt" for a send that did land. Asked again after this
 *  long, every node has caught up. */
export const NONCE_GONE_CONFIRM_MS = 5 * 60_000

/** What became of a send written down before its broadcast (a buyback, a bridge deposit, a change of
 *  dollars), as far as the chain tells after a restart. Money goes back to the vault on 'failed', so
 *  'failed' needs positive answers from the node, never a read that failed.
 *  landed: one of its hashes has a successful receipt.
 *  failed: none can land any more: nothing was ever signed; every hash has a reverted receipt; its
 *  nonce was taken by another transaction and that has been seen for NONCE_GONE_CONFIRM_MS
 *  (`nonceGoneMs`, from the first time it was seen); or the node has said "unknown" for every hash
 *  (`known` false) for over 30 minutes since it was sent.
 *  pending: anything else, including any read that failed (`'error'`, `known` undefined): wait and
 *  ask again. */
export function sendOutcome(a: { hashes: number; receipts: SendRead[]; nonceUsed: boolean; nonceGoneMs?: number; known: boolean | undefined; ageMs: number }): 'landed' | 'failed' | 'pending' {
  if (a.receipts.includes('success')) return 'landed'
  if (a.hashes === 0) return 'failed'
  // a read that failed says nothing either way: never put money back on it
  if (a.receipts.length !== a.hashes || a.receipts.includes('error')) return 'pending'
  if (a.receipts.every((r) => r === 'reverted')) return 'failed'
  if (a.nonceUsed) return (a.nonceGoneMs ?? 0) >= NONCE_GONE_CONFIRM_MS ? 'failed' : 'pending'
  if (a.known === false && a.ageMs > 30 * 60_000) return 'failed'
  return 'pending'
}

/** Raw dollars of the stablecoin to change into native coin to pay `dueUsd` of the dollar picks' fees to
 *  the burn, or 0 when it is under `minUsd` or the free stablecoin cannot cover it. */
export function picksChange(dueUsd: number, freeRaw: bigint, decimals: number, minUsd: number): bigint {
  if (!(dueUsd >= minUsd)) return 0n
  const raw = BigInt(Math.floor(dueUsd * 10 ** decimals))
  return raw > 0n && raw <= freeRaw ? raw : 0n
}

/** The Uniswap v4 PoolManager's Swap event: Swap(PoolId indexed id, address indexed sender, int128
 *  amount0, int128 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick, uint24 fee). Its
 *  amounts are the swapper's: positive is what the swapper received, negative what it paid. */
export const V4_SWAP_TOPIC = '0x40e9cecb9f5f1f1c5b9c97dec2917b7ee92e57ba5563708daca94dd84ad7112f'

/** What a v4 swap paid out, read from its own receipt (the PoolManager's Swap log of that pool), in the
 *  coin it paid: currency1 for `zeroForOne`, else currency0 (the native coin, for a change of dollars
 *  into it). Undefined when the receipt has no such log. Unlike a balance read before and after, no
 *  other coin that reached the wallet meanwhile (a bridge fill, fees unwrapped by another book) can be
 *  mistaken for it. */
export function swapOutOf(logs: { address: string; topics: readonly string[]; data: string }[], poolManager: string, poolId: string, zeroForOne: boolean): bigint | undefined {
  const int128 = (word: string) => {
    const v = BigInt(`0x${word}`)
    return v >= 1n << 255n ? v - (1n << 256n) : v
  }
  let out = 0n
  let seen = false
  for (const l of logs) {
    if (l.address.toLowerCase() !== poolManager.toLowerCase() || l.topics[0]?.toLowerCase() !== V4_SWAP_TOPIC || l.topics[1]?.toLowerCase() !== poolId.toLowerCase()) continue
    const d = l.data.replace(/^0x/, '')
    if (d.length < 128) continue
    const amount = int128(d.slice(zeroForOne ? 64 : 0, zeroForOne ? 128 : 64))
    if (amount > 0n) out += amount
    seen = true
  }
  return seen && out > 0n ? out : undefined
}

/** Native coin (wei) Robinhood Chain may credit to its fee vault for a bridge fill it is about to book:
 *  the fill, but never more than the wallet still holds past its hard gas floor and everything already
 *  kept in it (`keptWei`: the vault, the other books' coin, fees not set aside, other bridges on their
 *  way). Relay pays a second or so after the deposit, before the hub tells Robinhood Chain to keep the
 *  coin aside; if another book spent it meanwhile, it is treasury capital now, and crediting it would
 *  make the buyback burn capital. */
export function bridgeCreditable(a: { fillWei: bigint; walletWei: bigint; floorWei: bigint; keptWei: bigint }): bigint {
  const room = feeRoom(a.walletWei, a.floorWei, a.keptWei)
  return a.fillWei < room ? a.fillWei : room
}

/** Which bridge on its way (Robinhood Chain's `expected`, from Elysium's books) a fill booked by an owner
 *  closes, so the bridge is never left open on Elysium once its fees are in Robinhood Chain's vault:
 *  the request the owner names (refused when its fill does not fit it); else the one whose deposit id
 *  the fill carries; else the only one whose guaranteed-to-quoted range (up to 5% over the quote) holds
 *  the fill's value. Several that fit: the owner must name it. None: a fill of no bridge known here
 *  (an older one, sent by hand), booked with no request. */
export function bridgeOfFill(expected: { requestId: string; depositId?: string; quotedOutWei: string; minOutWei: string }[], fill: { value: bigint; input?: string }, requestId?: string): { requestId?: string; error?: string } {
  const fits = (e: { quotedOutWei: string; minOutWei: string }) => {
    try {
      return fill.value >= BigInt(e.minOutWei) && fill.value * 100n <= BigInt(e.quotedOutWei) * 105n
    } catch {
      return false
    }
  }
  if (requestId !== undefined) {
    const id = String(requestId).toLowerCase()
    if (!/^0x[0-9a-f]{64}$/.test(id)) return { error: 'requestId must be a Relay request id (0x and 64 hex digits)' }
    const e = expected.find((x) => x.requestId.toLowerCase() === id)
    if (e && !fits(e)) return { error: `the fill does not fit the request ${id}: it pays outside what Relay guaranteed and quoted` }
    return { requestId: id }
  }
  const input = (fill.input ?? '').toLowerCase()
  const byId = expected.filter((e) => e.depositId && input === e.depositId.toLowerCase())
  if (byId.length === 1) return { requestId: byId[0].requestId.toLowerCase() }
  const byValue = expected.filter(fits)
  if (byValue.length === 1) return { requestId: byValue[0].requestId.toLowerCase() }
  if (byValue.length > 1 || byId.length > 1) return { error: `the fill fits ${Math.max(byValue.length, byId.length)} bridges on their way; name the one it pays with "requestId"` }
  return {}
}

/** The request ids of Elysium's bridges that Robinhood Chain has credited: credited under their request
 *  id, or booked by their fill's hash (an owner's booking made before it carried the request id). The hub
 *  counts these once (transitOnce) and tells Elysium to close them. */
export function creditedBridgeIds(bridges: { requestId: string; fillTx?: string }[], creditedIds: Iterable<string>, creditedFills: Iterable<string>): string[] {
  const ids = new Set([...creditedIds].map((x) => String(x).toLowerCase()))
  const fills = new Set([...creditedFills].map((x) => String(x).toLowerCase()))
  for (const b of bridges) if (b.fillTx && fills.has(b.fillTx.toLowerCase())) ids.add(b.requestId.toLowerCase())
  return [...ids]
}
