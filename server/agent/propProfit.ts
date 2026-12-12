// The prop AMM's profit goes to the $RATCHET burn; the money it trades with stays where it is.
// Every hour the agent moves what a prop AMM book has newly made into the buyback vault: the
// treasury sets that much of the native coin aside, and the hook's (or the pool arbitrage's) coins
// stay in place as its capital. The owners can still take the capital back at any time.

/** One prop AMM book on this chain, as the worker reads it (null while it is not ready). */
export interface PropBook {
  /** 'quoter': the hook on Robinhood Chain. 'taker': the pool arbitrage on Elysium. 'picks': the fees
   *  the dollar picks earn (server/agent/dollarPicks.ts), which go to the burn like the agent's own.
   *  'ownLp': the fees of Phase 1, agent-managed own liquidity (server/ownlp/manager.ts), live positions only. */
  source: 'quoter' | 'taker' | 'picks' | 'ratchetLp' | 'ownLp'
  /** When the book started; a new book counts from zero again. */
  startedAt: number
  /** What its trades made against the fair price at the time, after all gas. */
  realizedUsd: number
  /** How far it is ahead of simply holding its starting coins, after gas. */
  vsHoldUsd: number
  /** Books whose fees came into the wallet as native coin (the $RATCHET market making unwraps the ETH
   *  half of its fees): every wei of it so far. The burn's share is set aside from that coin, down to a
   *  hard floor for gas, not from the wallet's free room (feeBooks.ts feeWeiToSet). */
  feeWei?: bigint
  /** The book has no open position and earns nothing more: what remains is set aside whatever its
   *  size, instead of waiting for the usual minimum. */
  idle?: boolean
}

/** What one book has already given the burn. */
export interface PropGiven {
  startedAt: number
  usd: number
  /** For a book with feeWei: the wei set aside so far. */
  wei?: string
}

/** Dollars of new profit to give the burn. Counted the cautious way: the smaller of what the trades
 *  made and how far the book is ahead of holding, so a gain from the coin's price alone never counts,
 *  and trading profit never counts while the book is behind. Only what is past the most it ever gave
 *  is due: a loss after a payout is never paid out again, and nothing is ever taken back. */
export function profitDue(b: PropBook, given?: PropGiven): number {
  const made = Math.min(b.realizedUsd, b.vsHoldUsd)
  const before = given && given.startedAt === b.startedAt ? given.usd : 0
  const due = made - before
  return Number.isFinite(due) && due > 0 ? due : 0
}
