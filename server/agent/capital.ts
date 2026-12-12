// Capital the owners add to an open Ratchet Pick (pickAdd in agent.ts): how much of the wallet's native
// coin is free for it, which refusals apply, and the books of the addition. Pure: no chain, so the unit
// tests check it directly (npm run unit-test).
import { holdOf } from './feeBooks.ts'
import type { PosRec } from './state.ts'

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

/** What a held amount of incoming capital becomes once `usedWei` of it went into a pick: the rest, or
 *  nothing once what remains is worth under a dollar (Relay's fees make the arrival a little smaller than
 *  the dollars held for it). */
export function capitalLeft(heldWei: bigint, usedWei: bigint, priceUsd: number): bigint {
  const left = heldWei - usedWei
  if (left <= 0n) return 0n
  return toNum(left) * priceUsd < 1 ? 0n : left
}
