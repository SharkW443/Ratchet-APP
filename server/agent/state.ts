// The agent's memory, saved as one JSON file (Railway: put DATA_DIR on a volume).
// bigints are stored as decimal strings.
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Address, Hex } from 'viem'
import type { FactorKey, Gates, Signals } from '../../src/lib/policy.ts'
import { CONFIG } from './config.ts'
import { TREASURIES } from './relay.ts'

/** The first bridged fees (11 December 2026): Elysium deposit 0x68a39352… at 18:33:53 UTC, filled on
 *  Robinhood Chain one second later by Relay's solver, booked by hand by the operator. */
export const DEC11_FILL = {
  fillTx: '0xe80f0e04fabeb84cba730fde738506ef431004637140ed86d8b76ff648ae431e',
  wei: '698536192954973',
  at: Date.UTC(2026, 11, 11, 18, 33, 54),
  depositTx: '0x68a393522750b9df0239c5ff0bea146ea6c0c44759febb8c2aaa8512bbb44751',
  manual: true,
}

export interface Bucket { t: number; p: number; v: number; n: number; b: number }
export interface SwapRec { id: string; t: number; side: 'buy' | 'sell'; eth: number; tokens: number; trader: string }

export interface Checks {
  at: number
  codeClean: boolean
  noMint: boolean
  canSell: boolean
  taxPct: number
  lpSafe: boolean
  lpNote: string
  owner: string
  proxy: boolean
  notes: string[]
  holders: number
  holderGrowth: number
  top10: number
  buyers24h: number
  sellers24h: number
}

export interface PoolRec {
  id: Hex
  token: Address
  fee: number
  tickSpacing: number
  createdBlock: string
  createdAt: number
  creator: string
  symbol: string
  name: string
  decimals: number
  totalSupply: string
  sqrtP: string
  tick: number
  liquidity: string
  /** Token price in ETH. */
  price: number
  buckets: Bucket[]
  swaps: SwapRec[]
  liqAdded: string
  liqRemoved: string
  removals: number
  /** Net liquidity per range ("tickLower:tickUpper"), rebuilt from every ModifyLiquidity since the pool opened. Our own positions excluded. */
  ranges: Record<string, string>
  liqNet: string
  liqPeak: string
  rugged: boolean
  status: 'watch' | 'entered' | 'dropped'
  evaluations: number
  evaluatedAt?: number
  firstVerdictAt?: number
  verdict?: 'entered' | 'rejected'
  reason?: string
  signals?: Signals
  gates?: Gates
  factors?: Record<FactorKey, number>
  score?: number
  checks?: Checks
  positionId?: string
  review?: { approve: boolean; thesis: string; concerns: string; model: string; at: number }
  /** An established pool from the Ratchet Picks, not a launch: no launch gates or rug checks. */
  pick?: boolean
}

export interface Nft {
  tokenId?: string
  tickLower: number
  tickUpper: number
  liquidity: string
  fg0: string
  fg1: string
  /** Amount of token (raw) the NFT holds when it is all token. */
  tokensFull: string
  filledAt?: number
  outEth?: number
  outUsd?: number
}

export interface PosEvent { t: number; kind: 'open' | 'fill' | 'rebalance' | 'collect' | 'exit'; text: string; tx?: string }

export interface PosRec {
  id: string
  poolId: Hex
  token: Address
  symbol: string
  decimals: number
  strategy: 'upOnly' | 'range'
  status: 'active' | 'exited'
  paper: boolean
  openedAt: number
  closedAt?: number
  nfts: Nft[]
  entryPriceEth: number
  ethUsdAtEntry: number
  depositedEth: number
  depositedUsd: number
  base: { tokens: number; eth: number }
  realizedEth: number
  realizedUsd: number
  /** Fees collected, valued when collected. */
  collectedUsd: number
  collectedEth: number
  /** Fee tokens collected but not yet sold (raw). */
  feeTokens: string
  /** Principal tokens outside the LP (rounding left from the buy, dust from fills, what a mint did not
   *  take), the position's: counted in its value, put back in at the next re-centre, sold at exit. */
  spareTokens: string
  /** Native coin (wei) a mint handed back (SWEEP): the position's, kept in the wallet beside its range,
   *  counted in its value and put back in at the next re-centre. Live only; absent before it existed. */
  spareEth?: string
  /** The coins it held once in place at the opening (whole units): the base for the comparison with
   *  holding, valued at today's prices. Absent on positions opened before it existed. */
  hold?: { tokens: number; eth: number }
  /** A live position opened before spareEth existed: the native coin its re-centre mints handed back
   *  went to the free balance. The agent measures it on the chain once (agent.ts recoverRefunds) from
   *  the mints among txs[0, upTo) and adds it to spareEth; `wei` is what it found. */
  oldRefunds?: { upTo: number; wei?: string; triedAt?: number }
  pendingUsd: number
  feesUsd: number
  scoreAtEntry: number
  score: number
  thesis: string
  outSince?: number
  outAbove?: boolean
  lastReview: number
  rebalances: number
  /** Ratchet Pick positions: the replayed range they follow (server/pools/strategy.ts). */
  pick?: PickPlan
  exitReason?: string
  exitValueUsd?: number
  exitValueEth?: number
  events: PosEvent[]
  txs: string[]
}

export interface PickPlan {
  pair: string
  specId: string
  label: string
  /** Half width of the range as a fraction of the price. */
  width: number
  /** Re-centre after this long out of range; null = never. */
  rebalanceAfterSec: number | null
  /** The replay's median gain over holding, % a day, when chosen. */
  edgePct: number
}

/** $RATCHET sent to the burn address (or to the zero address), read from the token's Transfer logs. */
export interface DeadTransfer { t: number; block: string; from: string; amount: number; tx: string; log?: number }

export interface BuybackRec { id: string; t: number; eth: number; usd: number; ratchet: number; price: number; positions: number; tx: string; paper: boolean; auto?: boolean }

/** A send that spends the burn's money, written down before it is broadcast, so a crash in the middle
 *  can never spend the same fees twice (agent.ts resolveSends settles it after a restart).
 *  buyback: the vault was debited by `wei` before the swap was signed. picksSwap: dollars of the
 *  dollar picks' fees (USDG) changed into ETH for the vault; `usd` of their due is paid by it. */
export interface SendRec {
  kind: 'buyback' | 'picksSwap'
  at: number
  wei: string
  usd?: number
  /** picksSwap: the least ETH the change returns, credited if its outcome is only known after a restart. */
  minOutWei?: string
  /** Every hash signed for it, written before the broadcast. None: nothing ever left the treasury. */
  hashes: string[]
  nonce?: number
  /** Started by the automatic burn-all, not by the operator. */
  auto?: boolean
  /** picksSwap: the dollar picks' book it pays (its start time), so a late outcome credits the same book. */
  startedAt?: number
  /** picksSwap: the v4 pool the change went through, so a late outcome books what its own Swap log paid. */
  poolId?: string
  /** When its nonce was first seen taken by another transaction with no receipt for any of its hashes:
   *  it is taken as never landing only once that is still so a few minutes later (feeBooks.ts sendOutcome). */
  goneAt?: number
}

/** Elysium: one transfer of the fee vault to the treasury on Robinhood Chain through Relay. Saved with
 *  the vault already debited before the deposit is signed, so a crash can never bridge the same fees
 *  twice. sending: written, maybe not broadcast yet. sent: the deposit is on chain (or was broadcast and
 *  waits for its receipt). arrived: Relay says it filled on Robinhood Chain. credited: Robinhood Chain
 *  booked it in its vault. refund: Relay gave it back (as USDC on Elysium): it still belongs to the burn
 *  until an owner books it. failed: the deposit never landed, the fees went back to the vault. */
export interface BridgeRec {
  requestId: string
  status: 'sending' | 'sent' | 'arrived' | 'credited' | 'refund' | 'refundBooked' | 'failed'
  at: number
  /** Native coin taken out of the vault and sent (wei), and its dollars at the quote. */
  sentWei: string
  sentUsd: number
  /** What Relay quoted to arrive on Robinhood Chain (wei of ETH), the least it guarantees, and the dollars. */
  quotedOutWei: string
  minOutWei: string
  outUsd: number
  depositTx?: string
  /** Every hash signed for the deposit, written before the broadcast. */
  hashes: string[]
  nonce?: number
  /** The Relay depository's id for this deposit (its log), which the fill on Robinhood Chain carries. */
  depositId?: string
  fillTx?: string
  note?: string
  /** When Relay's status was last asked. */
  checkedAt?: number
  doneAt?: number
  /** Started by the automatic burn-all, not by the operator. */
  auto?: boolean
  /** As for a send: when its nonce was first seen taken with no receipt for the deposit. */
  goneAt?: number
}

/** Robinhood Chain: bridged fees booked in the vault, by the fill's transaction hash (lowercase), so each
 *  fill and each Relay request is credited once, whether automatically or by hand. */
export interface BridgedIn {
  requestId?: string
  fillTx: string
  /** What was booked in the vault (wei). */
  wei: string
  at: number
  depositTx?: string
  manual?: boolean
  /** Part of the fill another book had spent before it was kept aside, so not booked (wei). */
  shortWei?: string
}

/** Robinhood Chain: a bridge Elysium sent and Robinhood Chain has not credited yet, as the hub passes it
 *  on from Elysium's own books (never from an admin request). Its ETH is kept out of every book's reach
 *  from the deposit until the credit. */
export interface BridgeExpected {
  requestId: string
  depositTx?: string
  depositId?: string
  quotedOutWei: string
  minOutWei: string
  outUsd: number
  at: number
  note?: string
  /** Pushed by the hub the moment Elysium's deposit went out, before Elysium's next report lists it. */
  pushedAt?: number
}
/** `alert`: a stop rule took a position out (or halted the pool arbitrage): also posted to the owners'
 *  webhook and listed in /api/health for 24 hours (server/alerts.ts). */
export interface EventRec { id: string; t: number; kind: 'enter' | 'create' | 'launch' | 'fill' | 'rebalance' | 'exit' | 'buyback' | 'reject' | 'alert'; title: string; detail: string; tokenId?: string; positionId?: string; tx?: string }

export interface AgentState {
  version: 1
  /** Mode and wallet these books belong to; a change starts new books. */
  mode?: 'paper' | 'live'
  wallet?: string
  startedAt: number
  cursor: string
  ethUsd: number
  ethUsdPool?: Hex
  pools: Record<string, PoolRec>
  positions: Record<string, PosRec>
  positionOrder: string[]
  events: EventRec[]
  buybacks: BuybackRec[]
  feeHours: Record<number, number>
  counters: { scanned: number; candidates: number; rejectedByGate: number; rejectedByScore: number; rejectedByLiquidity: number; rejectedByCapacity: number }
  rugList: string[]
  /** Paper ETH balance (dry mode) in wei; in live mode the wallet balance is read instead. */
  paperEth: string
  /** Fee ETH (wei) waiting for a RATCHET buyback. */
  feeEth: string
  /** What each prop AMM book has given the buyback vault so far (server/agent/propProfit.ts). */
  propGiven?: Partial<Record<'quoter' | 'taker' | 'picks' | 'ratchetLp' | 'ownLp', { startedAt: number; usd: number; wei?: string }>>
  /** When each prop AMM book was last checked for profit to move into the vault, ms. */
  lastPropBook?: Partial<Record<'quoter' | 'taker' | 'picks' | 'ratchetLp' | 'ownLp', number>>
  /** Fees of the other books' positions ($RATCHET market making, dollar picks) already counted in
   *  feeHours, in dollars, by book and position ("ratchetLp:r1"). Kept here, with the hours, so a restart
   *  never counts them twice. */
  otherFees?: Record<string, number>
  startUsd: number
  paused: boolean
  lastCollect: number
  lastBuyback: number
  ratchet?: { address: string; poolId?: Hex; c0: string; c1: string; fee: number; tickSpacing: number; hooks: string; decimals: number; supply: number; burned: number; price: number; history: { t: number; p: number; burned: number }[]; burns?: DeadTransfer[]; burnsFrom?: string; burnsDone?: boolean }
  /** Tokens a sale could not sell (an exit, or the sell-back after a failed entry), by pool id.
   *  Every tick retries the ones that are due, waiting longer after each failure. */
  leftovers?: Record<string, Leftover>
  /** Live: why the treasury's position NFTs and the books disagree; new entries wait while set. */
  reconcile?: string
  /** Live transactions sent whose receipt never came; nothing else is sent until each settles. */
  unsettled?: { hash: string; label: string; nonce: number; at: number }[]
  /** When the last burn-all started on this chain (the hub's hourly cooldown reads Robinhood Chain's). */
  lastBurnAll?: number
  /** Robinhood Chain: a burn-all whose buyback has not finished yet (refused by the spike check, cut by
   *  the impact limit, or waiting for the gas floor). The tick tries again every 15 minutes while the
   *  vault holds at least $0.25, whatever the total waiting does meanwhile. */
  burnAllPending?: { since: number; lastTry: number; tries: number }
  /** When the spike check began refusing the pending burn-all, refusal after refusal, and its latest
   *  refusal: after CONFIG.burnAllSpikeCapHours of refusals in a row (none more than 45 minutes apart,
   *  feeBooks.ts spikeStreak) the burn-all goes ahead. */
  spikeSince?: number
  spikeLast?: number
  /** What each part a burn-all could move still held when the last burn-all on this chain ended (dollars
   *  by part name): a part counts toward the next one only once new fees grow it (feeBooks.ts
   *  clearableNow), so parts it could not move never start a burn-all every hour. */
  burnAllLeft?: { at: number; parts: Record<string, number> }
  /** Owner kill switches, kept across restarts: no automatic burn-all on Robinhood Chain, no automatic
   *  bridge from Elysium (also set by itself after a Relay refund). */
  burnAllOff?: { at: number; why: string }
  bridgeOff?: { at: number; why: string }
  /** Sends that spend the burn's money, written before the broadcast (buyback, picks' USDG change). */
  sends?: SendRec[]
  /** Elysium: every bridge of the fee vault, newest last. */
  bridges?: BridgeRec[]
  /** Robinhood Chain: bridged fees credited, by fill hash; and bridges sent and not credited yet. */
  bridgedIn?: Record<string, BridgedIn>
  bridgesExpected?: Record<string, BridgeExpected>
  /** Capital the owners moved from this treasury to the other chain's (bridgeCapital), newest last. */
  capital?: CapitalTransfer[]
  /** Native coin the owners are moving into this treasury for a pick (bridgeCapital to HYPE), one hold
   *  per move: held from every book until pickAdd puts it in, Relay refunds the move, or an owner lets
   *  it go (capitalIncoming release). */
  capitalHolds?: CapitalHold[]
  seq: number
  cycle: number
  lastError?: string
}

/** Native coin held for one capital move on its way in (wei). `key` is the hub's name for the move;
 *  `requestId` is Relay's, once the move was sent, so the hold is let go if Relay refunds it. */
export interface CapitalHold {
  key: string
  wei: string
  usd: number
  at: number
  requestId?: string
  /** Relay filled it: what arrived waits for pickAdd, nothing more to ask Relay. */
  filled?: boolean
}

/** A capital move through Relay: sent here, paid on the other chain. Amounts are raw strings.
 *  'sending': written before anything is broadcast, so a restart never loses a move; until Relay has
 *  seen the deposit, its outcome is not known. 'pending': deposited, waiting for the fill. 'arrived':
 *  filled, with what really arrived. 'check': filled, but what arrived is outside what Relay guaranteed
 *  and quoted (or could not be measured): for the owners. 'refunded' / 'failed': Relay gave it back, or
 *  failed with no refund to come. 'unsent': the deposit never left (it reverted or was never sent). */
export interface CapitalTransfer {
  requestId: string
  /** The order the deposit pays for (its id in the deposit, the fill's calldata). */
  orderId?: string
  /** The deposit on this chain (the approval before it is approveTx); empty until it is sent. */
  inTx: string
  approveTx?: string
  /** The hub's name for the move: the hold on the other chain has the same key. */
  holdKey?: string
  /** Where Relay may refund it (the order's refund routes). */
  refunds?: { chainId: string; recipient: string; currency: string }[]
  /** 'hype': the other treasury's native coin; 'usdc': its dollar. */
  to: 'hype' | 'usdc'
  amountIn: string
  amountInUsd: number
  expectedOut: string
  minOut: string
  outDecimals: number
  expectedOutUsd: number
  feeUsd: number
  createdAt: number
  status: 'sending' | 'pending' | 'arrived' | 'check' | 'refunded' | 'failed' | 'unsent'
  /** What went wrong while sending, and why an arrival is for the owners to check. */
  error?: string
  flag?: string
  /** Relay has not seen it for hours: the owners were told once. */
  unseenTold?: boolean
  /** Relay's last word on it, and when it was asked. */
  relay?: string
  checkedAt?: number
  arrivedAt?: number
  /** What really arrived (raw), the fill transaction and how it was measured. */
  amountOut?: string
  outTx?: string
  measured?: string
  /** A 'check' whose fill could not be measured was looked at once more then (capital.ts remeasureDue). */
  remeasuredAt?: number
}

export interface Leftover {
  /** Token units (wei) still to sell. Live, a sale never takes more than the wallet holds. */
  amount: string
  /** Share of the amount that was fees: that part of the sale goes to the buyback vault. */
  feeShare: number
  /** The exited position the tokens came from, if any: its exit value grows by the sale. */
  positionId?: string
  since: number
  tries: number
  nextAt: number
  lastError?: string
}

const file = () => join(CONFIG.dataDir, 'agent-state.json')
const backup = () => file() + '.bak'

/** The saved books, or the copy from the save before if the file is damaged. With no file this is a
 *  first start. A file that exists but cannot be read, with no readable copy, stops the agent: starting
 *  fresh over it would forget live positions. */
export function loadState(): AgentState | undefined {
  for (const f of [file(), backup()]) {
    if (!existsSync(f)) continue
    try {
      const s = migrate(JSON.parse(readFileSync(f, 'utf8')))
      if (f !== file()) console.error(`[state] ${file()} could not be read; loaded the copy from the save before`)
      return s
    } catch (e) {
      console.error(`[state] ${f} could not be read: ${(e as Error).message.slice(0, 160)}`)
    }
  }
  if (existsSync(file())) throw new Error(`the saved books in ${file()} cannot be read and no copy can; refusing to start fresh over them`)
  return undefined
}

/** Books saved while the project was called Bellows name the token's fields `bellows`. */
function migrate(s: AgentState & { bellows?: AgentState['ratchet'] }): AgentState {
  if (s.bellows && !s.ratchet) s.ratchet = s.bellows
  delete s.bellows
  for (const b of s.buybacks ?? []) {
    const old = b as BuybackRec & { bellows?: number }
    if (old.bellows !== undefined && old.ratchet === undefined) old.ratchet = old.bellows
    delete old.bellows
    // the buyback of 11 December 18:34 UTC spent fees bridged from the HYPE/KNTQ position and the SPY/USDG
    // dollar pick's fees; it was booked before the count covered other chains and other books
    if (b.tx === '0xbd641cbaa8aa24ddd7214ee6a1833faf82babe965e6aa9e56a1b9f8acabe6d2f' && b.positions === 0) b.positions = 2
  }
  // the bridge of 11 December 18:33 UTC (Elysium deposit 0x68a39352…) filled on Robinhood Chain in
  // 0xe80f0e04… and the operator booked it by hand (feesArrived, before fills were recorded): it is
  // credited, so no later credit, automatic or by hand, can book the same fill again
  if (s.wallet === TREASURIES.robinhood.address.toLowerCase()) {
    s.bridgedIn ??= {}
    const fill = DEC11_FILL.fillTx
    if (!s.bridgedIn[fill]) s.bridgedIn[fill] = { ...DEC11_FILL }
  }
  for (const pos of Object.values(s.positions ?? {})) {
    // the HYPE/KNTQ pick on Elysium opened before its opening coins were written down: its buy (this
    // transaction) paid 0.176611341955898 HYPE for 58.264842566289860 KNTQ, the rest of what it put in
    // went into the range
    if (!pos.hold && pos.txs?.[0] === '0x7df22d320ae1024adf26d0716a6a0ffefec7dbee5742acdb82fda34a545b0778')
      pos.hold = { tokens: 58.26484256628986, eth: pos.depositedEth - 0.17661134195589817 }
    // a live range opened before the native coin a mint hands back stayed the position's: its re-centre
    // mints so far handed some back into the free balance (HYPE/KNTQ: 0.0409 HYPE over 9 re-centres).
    // The agent measures it on the chain once and gives it back to the position.
    if (pos.spareEth === undefined && pos.status === 'active' && !pos.paper && pos.strategy === 'range') {
      pos.spareEth = '0'
      if (pos.rebalances > 0) pos.oldRefunds = { upTo: pos.txs.length }
    }
  }
  return s
}

/** Keep a copy of the current state file next to it, under a new name. */
export function archiveState(tag: string) {
  try {
    copyFileSync(file(), join(CONFIG.dataDir, `agent-state.${tag}.json`))
  } catch {
    // nothing saved yet
  }
}

/** Writes a temp file and renames it over the books, so a crash never leaves half a file. The books
 *  being replaced are kept as a copy first, for loadState to fall back on. */
export function saveState(s: AgentState) {
  mkdirSync(CONFIG.dataDir, { recursive: true })
  const tmp = file() + '.tmp'
  writeFileSync(tmp, JSON.stringify(s))
  if (existsSync(file())) copyFileSync(file(), backup())
  renameSync(tmp, file())
}

export function freshState(): AgentState {
  return {
    version: 1,
    startedAt: Date.now(),
    cursor: '0',
    ethUsd: 0,
    pools: {},
    positions: {},
    positionOrder: [],
    events: [],
    buybacks: [],
    feeHours: {},
    counters: { scanned: 0, candidates: 0, rejectedByGate: 0, rejectedByScore: 0, rejectedByLiquidity: 0, rejectedByCapacity: 0 },
    rugList: [],
    paperEth: '0',
    feeEth: '0',
    startUsd: 0,
    paused: CONFIG.pausedAtBoot,
    lastCollect: Date.now(),
    lastBuyback: Date.now(),
    seq: 0,
    cycle: 0,
  }
}
