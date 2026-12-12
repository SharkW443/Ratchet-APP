// Capital the owners add to an open Ratchet Pick (pickAdd in agent.ts): how much of the wallet's native
// coin is free for it, which refusals apply, and the books of the addition. Pure: no chain, so the unit
// tests check it directly (npm run unit-test).
import { holdOf } from './feeBooks.ts'
import type { CapitalHold, CapitalTransfer, PosRec } from './state.ts'

const toNum = (wei: bigint) => Number(wei) / 1e18
const toWei = (x: number) => BigInt(Math.round(x * 1e9)) * 10n ** 9n

/** Everything in the wallet's native coin that is not free for an addition, in wei. */
export interface NativeBooks {
  /** The wallet's native coin (paper books: the paper balance). */
  walletWei: bigint
  /** Always left for gas. */
  gasReserveWei: bigint
  /** Fees in the vault, waiting for the burn (or the bridge to it). */
  feeVaultWei: bigint
  /** Fees that came into the wallet as native coin and wait to be set aside. */
  unbookedFeeWei: bigint
  /** What the agent's open positions keep beside their ranges, the one added to included. */
  positionsSpareWei: bigint
  /** What agent-managed own liquidity keeps beside its ranges. */
  ownLpWei: bigint
  /** What any other book keeps in the wallet (the pool arbitrage, the dollar picks, the $RATCHET market making). */
  otherBooksWei: bigint
}

/** The native coin free for an addition, and every amount taken off the wallet on the way there. */
export function freeNative(b: NativeBooks): { freeWei: bigint; lines: { what: string; wei: bigint }[] } {
  const lines = [
    { what: 'gas reserve', wei: b.gasReserveWei },
    { what: 'fees waiting for the burn', wei: b.feeVaultWei },
    { what: 'fees that came in and wait to be set aside', wei: b.unbookedFeeWei },
    { what: "open positions' coin beside their ranges", wei: b.positionsSpareWei },
    { what: "agent-managed own liquidity's coin", wei: b.ownLpWei },
    { what: "other books' coin (pool arbitrage, dollar picks, $RATCHET market making)", wei: b.otherBooksWei },
  ]
  const left = lines.reduce((a, l) => a - l.wei, b.walletWei)
  return { freeWei: left > 0n ? left : 0n, lines }
}

/** The amount asked, in wei of the native coin: `hype` (whole coins) or `usd` at the native coin's price. */
export function addAmountWei(args: { hype?: unknown; usd?: unknown }, priceUsd: number): bigint {
  const has = (x: unknown) => x !== undefined && x !== null && x !== ''
  if (has(args.hype) === has(args.usd)) throw new Error('give the amount once: "hype" (coins) or "usd" (dollars)')
  const n = Number(has(args.hype) ? args.hype : args.usd)
  if (!Number.isFinite(n) || n <= 0) throw new Error('the amount must be a positive number')
  if (has(args.usd) && !(priceUsd > 0)) throw new Error('no native coin price yet')
  const coins = has(args.hype) ? n : n / priceUsd
  const wei = toWei(coins)
  if (wei <= 0n) throw new Error('the amount is too small')
  return wei
}

/** Why an addition must not go ahead, or null. */
export function pickAddRefusal(x: { pos?: Pick<PosRec, 'id' | 'status' | 'pick'>; paused: boolean; reconcile?: string; amountWei: bigint; freeWei: bigint; native: string }): string | null {
  if (!x.pos) return 'no such position'
  if (x.pos.status !== 'active') return `${x.pos.id} is not open`
  if (!x.pos.pick) return `${x.pos.id} is not a Ratchet Pick`
  if (x.paused) return 'the agent is paused: resume it first, so the re-centre runs'
  if (x.reconcile) return `the books and the chain disagree: ${x.reconcile}`
  if (x.amountWei <= 0n) return 'nothing to add'
  if (x.amountWei > x.freeWei) return `only ${toNum(x.freeWei).toFixed(6)} ${x.native} is free, less than the ${toNum(x.amountWei).toFixed(6)} asked`
  return null
}

export interface PickBooks { depositedEth: number; depositedUsd: number; spareEth: string; hold: { tokens: number; eth: number } }
const booksOf = (pos: PosRec): PickBooks => {
  const h = holdOf(pos)
  return { depositedEth: pos.depositedEth, depositedUsd: pos.depositedUsd, spareEth: pos.spareEth ?? '0', hold: { tokens: h.tokens, eth: h.eth } }
}

/** Books `wei` of native coin the owners add to an open position, at `priceUsd`: it sits beside the range
 *  (spareEth) until the re-centre right after puts it in; the deposit grows by it, in coins and dollars, and
 *  so does what holding would hold (its native leg), so the added money is neither profit nor loss against
 *  the deposit (stop loss, P&L) or against holding. */
export function addToPick(pos: PosRec, wei: bigint, priceUsd: number): { before: PickBooks; after: PickBooks } {
  if (wei <= 0n) throw new Error('nothing to add')
  const before = booksOf(pos)
  const coins = toNum(wei)
  pos.spareEth = (BigInt(pos.spareEth ?? '0') + wei).toString()
  pos.depositedEth += coins
  pos.depositedUsd += coins * priceUsd
  // an estimated baseline is written down first, so the bigger deposit does not move it
  pos.hold = { tokens: before.hold.tokens, eth: before.hold.eth + coins }
  return { before, after: booksOf(pos) }
}

// ---------------------------------------------------------------- the holds on capital coming in

/** The native coin every hold keeps, in wei. */
export const holdsWei = (holds: Pick<CapitalHold, 'wei'>[] | undefined) => (holds ?? []).reduce((a, h) => a + BigInt(h.wei), 0n)

/** The holds once `usedWei` of them went into a pick: filled moves first, then the oldest. A hold left
 *  worth under a dollar goes (Relay's fees make an arrival a little smaller than the dollars held for it). */
export function useHolds(holds: CapitalHold[], usedWei: bigint, priceUsd: number): CapitalHold[] {
  let left = usedWei
  const order = [...holds].sort((a, b) => Number(!!b.filled) - Number(!!a.filled) || a.at - b.at)
  const out: CapitalHold[] = []
  for (const h of order) {
    const take = left < BigInt(h.wei) ? left : BigInt(h.wei)
    left -= take
    const rest = BigInt(h.wei) - take
    if (rest > 0n && toNum(rest) * priceUsd >= 1) out.push({ ...h, wei: rest.toString(), usd: toNum(rest) * priceUsd })
  }
  return out.sort((a, b) => a.at - b.at)
}

// ---------------------------------------------------------------- sending capital (bridgeCapital)

/** No second move while one is unsettled or was sent in the last half hour, unless the owners say so
 *  ("again": true): a retry after an unclear answer must never move the money twice. */
export const CAPITAL_RESEND_MS = 30 * 60_000

export function capitalSendRefusal(list: Pick<CapitalTransfer, 'status' | 'createdAt' | 'requestId' | 'amountInUsd'>[], nowMs: number, again: boolean): string | null {
  if (again) return null
  const usd = (x: number) => `$${x.toFixed(2)}`
  const open = list.find((c) => c.status === 'sending' || c.status === 'pending')
  if (open) return `a move of ${usd(open.amountInUsd)} (Relay ${open.requestId}) is ${open.status === 'sending' ? 'still being sent and its outcome is not known yet' : 'still on its way'}: check it with {"check": true}; add "again": true only to send another on purpose`
  const recent = list.filter((c) => c.status !== 'unsent' && nowMs - c.createdAt < CAPITAL_RESEND_MS).at(-1)
  if (recent) return `a move of ${usd(recent.amountInUsd)} (Relay ${recent.requestId}) was sent ${Math.round((nowMs - recent.createdAt) / 60_000)} min ago: add "again": true only to send another on purpose`
  return null
}

/** What became of an approval then a deposit (Exec.step's result): the deposit sent (true), sent with no
 *  receipt yet ('unknown'), or surely not sent (false: refused before sending, the approval or the deposit
 *  reverted on chain, or the approval never settled so the deposit was never signed); and whether the
 *  approval landed (an allowance to take back when the deposit did not go). */
export function depositOutcome(r: { ok: boolean; unsettled?: boolean; hashes: string[]; calls: { status: boolean }[] }): { sent: boolean | 'unknown'; approved: boolean | 'unknown' } {
  const approved = r.hashes.length === 0 ? false : r.calls[0] ? r.calls[0].status : 'unknown'
  if (r.hashes.length >= 2) {
    if (r.ok) return { sent: true, approved: true }
    if (r.unsettled) return { sent: 'unknown', approved: true }
    return { sent: false, approved }
  }
  return { sent: false, approved }
}

/** An arrival's flag when its fill could not be measured (relay.ts arrivedOf). */
export const UNMEASURED = 'the fill could not be measured on its own'

/** A move Relay filled whose arrival could not be measured when it was first seen (status 'check'):
 *  asked about once more, so a fill paid through a contract is measured by the treasury's balance change
 *  across its block (relay.ts blockChange). Once that second look has run (remeasuredAt) it is the
 *  owners' to check, and nothing asks again. */
export function remeasureDue(c: { status: string; flag?: string; remeasuredAt?: number }): boolean {
  return c.status === 'check' && c.flag === UNMEASURED && c.remeasuredAt === undefined
}

/** Why what arrived is for the owners to check, or null: it must be measured on the fill alone, at
 *  least what Relay guaranteed and at most 1% over what it quoted. */
export function arrivalFlag(raw: bigint, minOut: bigint, expectedOut: bigint, exact: boolean): string | null {
  if (!exact) return UNMEASURED
  if (raw < minOut) return `${raw} arrived, under the ${minOut} Relay guaranteed`
  if (raw * 100n > expectedOut * 101n) return `${raw} arrived, more than 1% over the ${expectedOut} Relay quoted`
  return null
}

/** Books what a filled move delivered on its record (agent.ts checkCapital): 'arrived', or 'check' with
 *  its flag. A second look at an unmeasured arrival (remeasureDue) is noted (remeasuredAt) and, when the
 *  fill still cannot be measured, leaves the record as it was: false, nothing booked. */
export function bookArrival(c: CapitalTransfer, got: { raw: bigint; fills: string[]; how: string }, flag: string | null, again: boolean, t: number): boolean {
  if (again) {
    c.remeasuredAt = t
    if (flag === UNMEASURED) {
      c.measured = got.how
      return false
    }
  }
  c.status = flag ? 'check' : 'arrived'
  c.flag = flag ?? undefined
  // a second look keeps when the fill was first seen
  if (!again || !c.arrivedAt) c.arrivedAt = t
  c.amountOut = got.raw.toString()
  c.outTx = got.fills[0]
  c.measured = got.how
  return true
}

/** After bridgeCapital (the hub): the HYPE held on Elysium for the move goes only when Robinhood Chain
 *  surely sent nothing (it answered "sent": false, an error marked "Nothing was sent.", or its agent was
 *  not running); otherwise it stays, named by Relay's request id when known, so Elysium lets it go by
 *  itself if Relay refunds the move. An answer that never came, or any other error, keeps it (an owner
 *  lets it go with capitalIncoming {"release": true, "key": ...} once they know). */
export function holdVerdict(r: Record<string, unknown> | undefined): { release: boolean; requestId?: string } {
  if (!r) return { release: false }
  if (r.sent === false) return { release: true }
  if (typeof r.error === 'string' && (/Nothing was sent\.?$/.test(r.error) || r.error === 'agent is restarting')) return { release: true }
  const t = r.transfer as Record<string, unknown> | undefined
  return { release: false, requestId: typeof t?.requestId === 'string' ? t.requestId : undefined }
}
