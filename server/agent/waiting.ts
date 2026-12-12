// What waits to be burned on this chain, and the part the automatic burn-all can move now, as the worker
// reports them to the hub (server/worker.ts) and as the burn-all rehearsal reads them on a fork: the
// same code in both, kept apart from worker.ts, which starts the agent when it is loaded.
import { agent, bridgeParts, burnAllView, feeRoomWei, owedToBurn } from './agent.ts'
import { CONFIG } from './config.ts'
import { bridgeDue, clearableNow, toBurn } from './feeBooks.ts'
import { profitDue, type PropBook } from './propProfit.ts'

/** Where the figures come from beside the agent's own books (the worker's other books). */
export interface WaitingSources {
  /** The prop AMM books on this chain (server/worker.ts propBookList). */
  books: () => PropBook[]
  /** The $RATCHET market making's open position: its fees owed, and whether a burn-all can collect them now. */
  ratchetLp: () => { owedUsd: number; canCollect: boolean } | null
  /** The stablecoin the dollar picks' fees can be changed from, in dollars: the wallet's, less what the
   *  other books keep. */
  freeStableUsd: () => number
}

const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0)

/** Each prop book's profit not set aside yet (propProfit.ts profitDue), by book; live only. */
function booksDue(src: WaitingSources): Record<string, number> {
  const st = agent.s
  const books: Record<string, number> = {}
  for (const b of st.mode === 'live' ? src.books() : []) books[b.source] = profitDue(b, st.propGiven?.[b.source])
  return books
}

/** What a burn-all on this chain could move to the burn, part by part, in dollars (feeBooks.ts
 *  clearableNow names them):
 *  - vault: the fee vault, unless a burn-all's buyback is already pending (it retries by itself);
 *  - pos:<id>:fees and pos:<id>:tokens: each position's fees and its fee tokens not sold;
 *  - ratchetLp:owed: the market making's fees owed, while a burn-all can collect them (open, not closing);
 *  - ratchetLp:due: its ETH fees not set aside, only as far as the wallet has room to set them aside
 *    (maybeBookPropProfit holds them to the room above the gas floor);
 *  - picks: the dollar picks' fees, once the free stablecoin covers them and no earlier change of them
 *    is still waiting for its outcome.
 *  The books valued at market (prop AMM, pool arbitrage, own liquidity) join the vault on their own hour
 *  and are not listed. */
export function movableParts(src: WaitingSources, books = booksDue(src)): Record<string, number> {
  const st = agent.s
  const E = st.ethUsd || 0
  const vaultUsd = (Number(BigInt(st.feeEth || '0')) / 1e18) * E
  const parts: Record<string, number> = { vault: st.burnAllPending ? 0 : vaultUsd, ...owedToBurn().parts }
  const rlp = src.ratchetLp()
  if (rlp) parts['ratchetLp:owed'] = rlp.canCollect ? rlp.owedUsd : 0
  if (books.ratchetLp !== undefined) parts['ratchetLp:due'] = Math.min(books.ratchetLp, (Number(feeRoomWei()) / 1e18) * E)
  if (books.picks !== undefined) {
    const picksDue = books.picks
    const open = (st.sends ?? []).some((x) => x.kind === 'picksSwap')
    parts.picks = !open && picksDue >= CONFIG.burnAllStepMinUsd && src.freeStableUsd() >= picksDue ? picksDue : 0
  }
  return parts
}

/** What waits to be burned on this chain (feeBooks.ts toBurn), each book's part, and `clearableUsd`: what
 *  the automatic burn-all can move to the burn now, for the hub's trigger (feeBooks.ts burnAllDue).
 *
 *  The no-loop rule: a part counts only once it is worth CONFIG.burnAllStepMinUsd and has grown by that
 *  much of new fees since the last burn-all on this chain ended (feeBooks.ts clearableNow, the marks in
 *  st.burnAllLeft). So what a burn-all could not move (parts under their minimum, a sale that reverts,
 *  no pool for the picks' dollars, Elysium under $1, the bridge off) never starts another one every
 *  hour; new fees do. On Elysium a sweep only moves fees to the burn when the vault then crosses the
 *  bridge (switched on, none still on its way, at least the bridge minimum), so nothing counts otherwise.
 *  The marks only ever go down here (a part moved by other means counts again from where it is). */
export function waitingToBurn(src: WaitingSources) {
  const st = agent.s
  const E = st.ethUsd || 0
  let books: Record<string, number> = {}
  let parts: Record<string, number> = {}
  let rlpOwed = 0
  try {
    books = booksDue(src)
    const r = src.ratchetLp()
    rlpOwed = r?.owedUsd ?? 0
    parts = movableParts(src, books)
  } catch (e) {
    console.error('[worker] could not read what waits to be burned:', (e as Error).message)
  }
  const a = owedToBurn()
  const vaultUsd = (Number(BigInt(st.feeEth || '0')) / 1e18) * E
  const figures = toBurn({ vaultUsd, agentOwedUsd: a.owedUsd, feeTokensUsd: a.feeTokensUsd, ratchetLpOwedUsd: rlpOwed, booksUsd: sum(Object.values(books)), ...bridgeParts() })
  const min = CONFIG.burnAllStepMinUsd
  const marks = clearableNow(parts, st.burnAllLeft?.parts, min)
  if (st.burnAllLeft && marks.left) st.burnAllLeft.parts = marks.left
  let clearableUsd = 0
  if (st.mode === 'live' && !st.burnAllOff && !st.paused && CONFIG.burnAllUsd > 0) {
    if (CONFIG.ratchetAddress) clearableUsd = marks.usd
    else {
      // the vault a sweep would bridge: what is in it and every part worth collecting or selling
      const sweepUsd = sum(Object.entries(parts).map(([k, x]) => (k === 'vault' || x >= min ? x : 0)))
      const due = bridgeDue({ vaultUsd: sweepUsd, minUsd: CONFIG.bridgeMinUsd, on: CONFIG.autoBridge && !st.bridgeOff, bridges: st.bridges ?? [] })
      clearableUsd = due.go ? marks.usd : 0
    }
  }
  return { ...figures, books, clearableUsd }
}

/** The burn-all's part of this chain's live view, as the hub reads it (world.live.toBurn and
 *  world.live.burnAll). */
export function burnLive(src: WaitingSources) {
  return { toBurn: waitingToBurn(src), burnAll: burnAllView() }
}
