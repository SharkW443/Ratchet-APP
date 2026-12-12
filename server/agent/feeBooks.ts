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

/** The buyback's spike check: no buying while $RATCHET is more than `pct` percent above the median of
 *  the hourly readings before the last one (`history`, oldest first, the last seven). A burn-all's
 *  buyback refused again and again since `spikeSince` goes ahead once that is `capHours` old, so a
 *  price that settles higher does not hold the burn forever; an ordinary buyback is never capped. */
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

/** The Relay depository's deposit log (on Elysium, the deposit is a swap to USDC paid into it): who
 *  deposited and the deposit id, which the fill on Robinhood Chain carries as its calldata. */
export const RELAY_DEPOSITORY = '0x4cd00e387622c35bddb9b4c962c136462338bc31'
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
  if (!same(a.depositFrom, a.from.address)) return { ok: false, why: `the deposit was sent by ${a.depositFrom ?? 'nobody known'}, not the treasury`, final: true }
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

/** What became of a send written down before its broadcast (a buyback, a bridge deposit, a change of
 *  dollars), as far as the chain tells after a restart. landed: one of its hashes has a successful
 *  receipt. failed: none can land any more (every one reverted, its nonce went to another transaction,
 *  nothing was ever signed, or it is unknown to the node for over 30 minutes): its money goes back.
 *  pending: wait and ask again. */
export function sendOutcome(a: { hashes: number; receipts: ('success' | 'reverted' | null)[]; nonceUsed: boolean; known: boolean; ageMs: number }): 'landed' | 'failed' | 'pending' {
  if (a.receipts.includes('success')) return 'landed'
  if (a.hashes === 0) return 'failed'
  if (a.receipts.length && a.receipts.every((r) => r === 'reverted')) return 'failed'
  if (a.receipts.some((r) => r === null)) {
    if (a.nonceUsed) return 'failed'
    if (!a.known && a.ageMs > 30 * 60_000) return 'failed'
    return 'pending'
  }
  return 'failed'
}

/** Raw dollars of the stablecoin to change into native coin to pay `dueUsd` of the dollar picks' fees to
 *  the burn, or 0 when it is under `minUsd` or the free stablecoin cannot cover it. */
export function picksChange(dueUsd: number, freeRaw: bigint, decimals: number, minUsd: number): bigint {
  if (!(dueUsd >= minUsd)) return 0n
  const raw = BigInt(Math.floor(dueUsd * 10 ** decimals))
  return raw > 0n && raw <= freeRaw ? raw : 0n
}
