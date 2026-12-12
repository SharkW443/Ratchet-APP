// Execution. Every transaction is simulated on current mainnet state (eth_simulateV1)
// right before it is signed; a step that would revert is never sent.
// Paper mode (AGENT_MODE != live): entries are fully simulated from the treasury address
// with its balance replaced by the paper balance, then booked at the simulated amounts;
// later actions (fills, collects, exits) are booked from exact pool math and live quotes.
import { BaseError, decodeEventLog, keccak256, toHex, WaitForTransactionReceiptTimeoutError, type Address, type Hex } from 'viem'
import { ADDR, chainDef, DEAD, ETH, erc20Abi, positionManagerAbi, pub, stateViewAbi, treasury, wallet } from './chain.ts'
import { ethBalanceCall } from './checks.ts'
import { CONFIG } from './config.ts'
import { amount1For, amountsFor, ceilTick, feesOwed, floorTick, liquidityFor1, liquidityForAmounts, priceFromSqrt, sqrtAtTick, tickForPrice } from './math.ts'
import { approvalTxs, balanceOfCall, burnTx, collectTx, mintTx, quoteExactIn, simulate, slippageMin, slot0, swapTx, type PoolKey, type SimCall, type Tx } from './v4.ts'
import type { Nft } from './state.ts'

export const PAPER: Address = '0x9a9e700000000000000000000000000000009a9e'
export const actor = (): Address => treasury?.address ?? PAPER
let liveBlock = ''
/** Keep the agent in paper mode even though live was asked for, and say why. */
export const blockLive = (why: string) => {
  liveBlock = why
}
export const liveBlocked = () => liveBlock || null
export const isLive = () => CONFIG.live && Boolean(wallet && treasury) && !liveBlock
export const keyOf = (token: Address, fee: number, tickSpacing: number): PoolKey => ({ currency0: ETH, currency1: token, fee, tickSpacing, hooks: ETH })

export interface StepResult {
  ok: boolean
  error?: string
  calls: SimCall[]
  reads: SimCall[]
  hashes: string[]
  gasWei: bigint
  unsettled?: boolean
  /** Live: each sent transaction's block and gas (wei), in the order sent. */
  blocks?: bigint[]
  gasEach?: bigint[]
}

/** A live transaction that was sent but whose receipt did not come within the wait. */
export interface Unsettled { hash: string; label: string; nonce: number; at: number }
/** Until each of these settles nothing else is sent: a swap, mint or burn that lands late would
 *  otherwise go unbooked, or the same step would be sent a second time. Saved with the books. */
const unsettled = new Map<string, Unsettled>()
const sentNonce = new Map<string, number>()
export const unsettledTxs = (): Unsettled[] => [...unsettled.values()]
export function restoreUnsettled(list: Unsettled[] | undefined) {
  for (const u of list ?? []) unsettled.set(u.hash, u)
}
export type SettleOutcome = 'landed' | 'reverted' | 'replaced' | 'dropped'
/** Told about each unsettled transaction once its outcome is known (the agent logs it for the operator). */
export const settled: { notify?: (u: Unsettled, outcome: SettleOutcome) => void } = {}
const DROPPED_AFTER = 30 * 60_000

/** Settle what can be settled. Returns why sending must still wait, or undefined when nothing is open. */
export async function settleUnsettled(): Promise<string | undefined> {
  for (const u of [...unsettled.values()]) {
    const hash = u.hash as Hex
    const receipt = () => pub.getTransactionReceipt({ hash }).catch(() => undefined)
    let rc = await receipt()
    if (!rc) {
      const used = await pub.getTransactionCount({ address: actor(), blockTag: 'latest' }).catch(() => undefined)
      if (used !== undefined && used > u.nonce) rc = await receipt() // it may have landed between the two reads
      if (!rc && used !== undefined && used > u.nonce) {
        unsettled.delete(u.hash)
        settled.notify?.(u, 'replaced')
        continue
      }
      if (!rc) {
        const known = await pub.getTransaction({ hash }).then(() => true, () => false)
        if (!known && Date.now() - u.at > DROPPED_AFTER) {
          unsettled.delete(u.hash)
          settled.notify?.(u, 'dropped')
          continue
        }
        return `${u.label} (${u.hash}) was sent ${Math.round((Date.now() - u.at) / 60_000)} min ago and has no receipt yet; nothing else is sent until it settles`
      }
    }
    unsettled.delete(u.hash)
    settled.notify?.(u, rc.status === 'success' ? 'landed' : 'reverted')
  }
  return undefined
}

/** Told of each live transaction once it is signed and before it is broadcast: a send that spends the
 *  burn's money writes the hash down first, so after a crash its outcome can be read from the chain. */
export type OnSigned = (hash: string, nonce: number) => void

/** One plan (e.g. an entry): in paper mode earlier steps are replayed before each new one. */
export class Exec {
  private pre: Tx[] = []
  readonly from = actor()
  readonly live = isLive()
  private paperEth: bigint
  private onSigned?: OnSigned
  constructor(paperEth: bigint, o: { onSigned?: OnSigned } = {}) {
    this.paperEth = paperEth
    this.onSigned = o.onSigned
  }

  private overrides() {
    return this.live ? {} : { [this.from]: { balance: this.paperEth } }
  }

  async step(txs: Tx[], reads: Tx[] = []): Promise<StepResult> {
    const sim = await simulate(this.from, [...this.pre, ...txs, ...reads], this.overrides())
    const own = sim.slice(this.pre.length, this.pre.length + txs.length)
    const bad = own.findIndex((c) => !c.status)
    if (bad >= 0) return { ok: false, error: `${txs[bad].label} would revert: ${own[bad].error ?? 'no reason'}`, calls: own, reads: [], hashes: [], gasWei: 0n }
    if (!this.live) {
      this.pre.push(...txs)
      return { ok: true, calls: own, reads: sim.slice(this.pre.length), hashes: [], gasWei: 0n }
    }
    const hashes: string[] = []
    const calls: SimCall[] = []
    const blocks: bigint[] = []
    const gasEach: bigint[] = []
    let gasWei = 0n
    const wait = await settleUnsettled()
    if (wait) return { ok: false, error: wait, calls, reads: [], hashes, gasWei }
    for (let i = 0; i < txs.length; i++) {
      const t = txs[i]
      const hash = await sendOne(t, (own[i].gasUsed * 14n) / 10n + 60_000n, this.onSigned)
      hashes.push(hash)
      let rc: Awaited<ReturnType<typeof receiptOf>>
      try {
        rc = await receiptOf(hash)
      } catch (e) {
        // Sent, outcome unknown. Not "not sent": hold every later send until this one settles.
        unsettled.set(hash, { hash, label: t.label, nonce: sentNonce.get(hash) ?? Number.MAX_SAFE_INTEGER, at: Date.now() })
        sentNonce.delete(hash)
        return { ok: false, error: `${t.label} was sent (${hash}) but no receipt came: ${errText(e)}`, calls, reads: [], hashes, gasWei, unsettled: true }
      }
      sentNonce.delete(hash)
      gasWei += rc.gasUsed * rc.effectiveGasPrice
      blocks.push(rc.blockNumber)
      gasEach.push(rc.gasUsed * rc.effectiveGasPrice)
      calls.push({ status: rc.status === 'success', returnData: '0x', logs: rc.logs.map((l) => ({ address: l.address, topics: l.topics as Hex[], data: l.data })), gasUsed: rc.gasUsed })
      if (rc.status !== 'success') return { ok: false, error: `${t.label} reverted on chain (${hash})`, calls, reads: [], hashes, gasWei, blocks, gasEach }
    }
    const r = reads.length ? await simulate(this.from, reads) : []
    return { ok: true, calls, reads: r, hashes, gasWei, blocks, gasEach }
  }
}

/** An error in one line: viem's short message and, for a refusal by the node, the node's own words. */
export function errText(e: unknown): string {
  if (e instanceof BaseError) {
    const head = e.shortMessage.split('\n')[0].replace(/\.+$/, '')
    const why = String(e.details ?? '').replace(/\s+/g, ' ').trim().slice(0, 200)
    return why && !head.includes(why) ? `${head} (${why})` : head
  }
  return String((e as Error)?.message ?? e).split('\n')[0].replace(/\.+$/, '')
}

/** A dropped or refused request worth asking again: not a revert, nor a lack of funds or gas price. */
export const transientError = (e: unknown) => !/revert|insufficient funds|exceeds the balance|underpriced|intrinsic gas|fee cap|lower than the block base fee/i.test(errText(e))

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** A read asked again when the node drops it (a busy public node), up to `tries` times. */
export async function retried<T>(f: () => Promise<T>, tries = 4): Promise<T> {
  for (let i = 0; ; i++) {
    try {
      return await f()
    } catch (e) {
      if (i + 1 >= tries || !transientError(e)) throw e
      await pause(1500 * (i + 1))
    }
  }
}

/** Sign once, then broadcast, asking again when the node drops the request. The nonce is fixed when
 *  the transaction is signed, so a second try can only land this same transaction, never another. */
async function sendOne(t: Tx, gas: bigint, onSigned?: OnSigned): Promise<Hex> {
  for (let fresh = 0; ; fresh++) {
    const req = await retried(() => wallet!.prepareTransactionRequest({ account: treasury!, chain: chainDef, to: t.to, data: t.data, value: t.value, gas }))
    const raw = await wallet!.signTransaction(req)
    const hash = keccak256(raw)
    sentNonce.set(hash, Number(req.nonce))
    onSigned?.(hash, Number(req.nonce))
    for (let i = 0; ; i++) {
      try {
        await wallet!.sendRawTransaction({ serializedTransaction: raw })
        return hash
      } catch (e) {
        const why = errText(e)
        if (/already known|already imported/i.test(why)) return hash
        if (/nonce too low|lower than the current nonce/i.test(why)) {
          if (i > 0) return hash // an earlier try of this transaction got in; its receipt settles it
          if (fresh < 2) break // the node gave a stale nonce: sign again with a fresh one
        }
        if (i >= 3 || !transientError(e)) throw e
        await pause(1500 * (i + 1))
      }
    }
  }
}

/** Wait for a receipt for up to 3 minutes; a failed poll is asked again, not taken as an answer. */
async function receiptOf(hash: Hex) {
  const end = Date.now() + 180_000
  for (;;) {
    try {
      return await pub.waitForTransactionReceipt({ hash, timeout: Math.max(5_000, end - Date.now()) })
    } catch (e) {
      if (e instanceof WaitForTransactionReceiptTimeoutError || Date.now() > end) throw e
      await pause(2_000)
    }
  }
}

const big = (r: SimCall | undefined) => (r && r.returnData && r.returnData !== '0x' ? BigInt(r.returnData) : 0n)

async function tokenBalance(token: Address, who: Address) {
  return pub.readContract({ address: token, abi: erc20Abi, functionName: 'balanceOf', args: [who] })
}

export async function feeGrowthNow(poolId: Hex, tickLower: number, tickUpper: number) {
  return pub.readContract({ address: ADDR.stateView, abi: stateViewAbi, functionName: 'getFeeGrowthInside', args: [poolId, tickLower, tickUpper] })
}

async function feeGrowthLast(poolId: Hex, n: { tokenId?: string; tickLower: number; tickUpper: number }) {
  if (!n.tokenId) return feeGrowthNow(poolId, n.tickLower, n.tickUpper)
  const r = await pub.readContract({ address: ADDR.stateView, abi: stateViewAbi, functionName: 'getPositionInfo', args: [poolId, ADDR.positionManager, n.tickLower, n.tickUpper, toHex(BigInt(n.tokenId), { size: 32 })] })
  return [r[1], r[2]] as const
}

/** A mint's fee growth inside its range, read right after it (asked again when the node drops the
 *  request). If it still cannot be read the NFT is kept with it unknown ('') and read the next time its
 *  fees are counted: a mint that landed is never turned into a failure by a read. */
async function growthAfterMint(poolId: Hex, n: Nft) {
  try {
    const [g0, g1] = await retried(() => feeGrowthLast(poolId, n))
    n.fg0 = g0.toString()
    n.fg1 = g1.toString()
  } catch (e) {
    console.error(`[trader] fee growth of a new position not read yet, read again later: ${errText(e)}`)
    n.fg0 = ''
    n.fg1 = ''
  }
}

/** Fill in a fee growth growthAfterMint could not read. */
async function growthKnown(poolId: Hex, n: Nft) {
  if (n.fg0 !== '' && n.fg1 !== '') return
  const [g0, g1] = await feeGrowthLast(poolId, n)
  n.fg0 = g0.toString()
  n.fg1 = g1.toString()
}

/** Fees owed to each NFT right now, raw (ETH wei, token raw). */
export async function owedFees(poolId: Hex, nfts: Nft[]) {
  const out: [bigint, bigint][] = []
  for (const n of nfts) {
    if (n.filledAt !== undefined) { out.push([0n, 0n]); continue }
    await growthKnown(poolId, n)
    const [g0, g1] = await feeGrowthNow(poolId, n.tickLower, n.tickUpper)
    const L = BigInt(n.liquidity)
    out.push([feesOwed(L, g0, BigInt(n.fg0)), feesOwed(L, g1, BigInt(n.fg1))])
  }
  return out
}

function mintedIds(calls: SimCall[], to: Address) {
  const ids: bigint[] = []
  for (const c of calls) for (const l of c.logs) {
    if (l.address.toLowerCase() !== ADDR.positionManager || l.topics.length !== 4) continue
    const ev = decodeEventLog({ abi: positionManagerAbi, data: l.data, topics: l.topics as [Hex, ...Hex[]] })
    const a = ev.args as { from: Address; to: Address; id: bigint }
    if (ev.eventName === 'Transfer' && a.from === ETH && a.to.toLowerCase() === to.toLowerCase()) ids.push(a.id)
  }
  return ids
}

export interface Opened {
  ok: boolean
  error?: string
  transient?: boolean
  nfts: Nft[]
  /** Native coin that left the wallet for good: the buy and what the range took. */
  ethSpent: bigint
  /** Every token on hand after the swap (the caller's leftovers are tokensBought - tokensInLp). */
  tokensBought: bigint
  tokensInLp: bigint
  ethInLp: bigint
  /** Native coin on hand that the range did not take: on success what the mint handed back (live: read
   *  from the wallet), on failure everything not spent. The position's, beside its range. */
  ethSpare: bigint
  priceEth: number
  hashes: string[]
  gasWei: bigint
}

/** What a mint really took, read from the wallet around it (live), or the pool math's estimate when the
 *  wallet answer is out of line (a node a block behind, a paper book). */
export function mintTook(measured: bigint, estimate: bigint, offered: bigint) {
  return measured >= (estimate * 9n) / 10n && measured <= offered ? measured : estimate
}

/** Buy with ETH, capping the buy so it moves the price at most `maxImpactPct`. */
async function sizedBuy(key: PoolKey, ethIn: bigint, maxImpactPct: number) {
  let amt = ethIn
  for (let i = 0; i < 4; i++) {
    const [small, big] = await Promise.all([quoteExactIn(key, true, amt / 100n), quoteExactIn(key, true, amt)])
    const impact = small > 0n ? 1 - Number(big) / (Number(small) * 100) : 1
    if (impact <= maxImpactPct / 100) return { amt, quote: big, impact }
    amt = (amt * 6n) / 10n
  }
  throw new Error('price impact too high even at a third of the size')
}

/**
 * Up-only launch range: buy the token, then place it in `rungs` single-sided ranges above the
 * price, from +startPct to +topPct. Each rung turns into ETH as the price climbs through it.
 */
export async function openUpOnly(poolId: Hex, key: PoolKey, decimals: number, ethIn: bigint, o: { startPct: number; topPct: number; rungs: number; maxImpactPct: number }, paperEth: bigint): Promise<Opened> {
  const ex = new Exec(paperEth)
  const fail = (error: string, hashes: string[] = [], gasWei = 0n): Opened => ({ ok: false, error, nfts: [], ethSpent: 0n, tokensBought: 0n, tokensInLp: 0n, ethInLp: 0n, ethSpare: 0n, priceEth: 0, hashes, gasWei })
  const { amt, quote } = await sizedBuy(key, ethIn, o.maxImpactPct)
  const before = ex.live ? await tokenBalance(key.currency1, ex.from) : 0n
  const r1 = await ex.step([swapTx(key, true, amt, slippageMin(quote))], [balanceOfCall(key.currency1, ex.from)])
  if (!r1.ok) return fail(r1.error!, r1.hashes, r1.gasWei)
  const bought = big(r1.reads[0]) - before
  if (bought <= 0n) return fail('buy returned no tokens', r1.hashes, r1.gasWei)
  const st = await slot0(poolId)
  const price = priceFromSqrt(st.sqrtP, decimals)
  const start = price * (1 + o.startPct / 100)
  const top = price * (1 + o.topPct / 100)
  const bounds: number[] = []
  for (let i = 0; i <= o.rungs; i++) bounds.push(floorTick(tickForPrice(start * (top / start) ** (i / o.rungs), decimals), key.tickSpacing))
  // strictly decreasing ticks, all at or below the current tick (single-sided in the token)
  bounds[0] = Math.min(bounds[0], floorTick(st.tick, key.tickSpacing))
  for (let i = 1; i < bounds.length; i++) if (bounds[i] >= bounds[i - 1]) bounds[i] = bounds[i - 1] - key.tickSpacing
  const per = bought / BigInt(o.rungs)
  const specs = []
  const nfts: Nft[] = []
  for (let i = 0; i < o.rungs; i++) {
    const tickUpper = bounds[i]
    const tickLower = bounds[i + 1]
    const L = liquidityFor1(sqrtAtTick(tickLower), sqrtAtTick(tickUpper), (per * 998n) / 1000n)
    specs.push({ tickLower, tickUpper, liquidity: L, amount0Max: 0n, amount1Max: per })
    nfts.push({ tickLower, tickUpper, liquidity: L.toString(), fg0: '0', fg1: '0', tokensFull: amount1For(sqrtAtTick(tickLower), sqrtAtTick(tickUpper), L).toString() })
  }
  const approvals = await approvalTxs(key.currency1, ex.from)
  const r2 = await ex.step([...approvals, mintTx(key, specs, ex.from)])
  if (!r2.ok) return fail(r2.error!, [...r1.hashes, ...r2.hashes], r1.gasWei + r2.gasWei)
  const ids = mintedIds(r2.calls, ex.from)
  for (let i = 0; i < nfts.length; i++) {
    if (ex.live) nfts[i].tokenId = ids[i]?.toString()
    const [g0, g1] = await feeGrowthLast(poolId, nfts[i])
    nfts[i].fg0 = g0.toString()
    nfts[i].fg1 = g1.toString()
  }
  const inLp = nfts.reduce((s, n) => s + BigInt(n.tokensFull), 0n)
  return { ok: true, nfts, ethSpent: amt, tokensBought: bought, tokensInLp: inLp, ethInLp: 0n, ethSpare: 0n, priceEth: price, hashes: [...r1.hashes, ...r2.hashes], gasWei: r1.gasWei + r2.gasWei }
}

/** Two-sided range around the price: buy the token share of the range, then mint. */
export async function openRange(poolId: Hex, key: PoolKey, decimals: number, ethIn: bigint, halfWidth: number, paperEth: bigint): Promise<Opened> {
  const ex = new Exec(paperEth)
  const fail = (error: string, hashes: string[] = [], gasWei = 0n): Opened => ({ ok: false, error, nfts: [], ethSpent: 0n, tokensBought: 0n, tokensInLp: 0n, ethInLp: 0n, ethSpare: 0n, priceEth: 0, hashes, gasWei })
  let st = await slot0(poolId)
  const price = priceFromSqrt(st.sqrtP, decimals)
  const tickLower = floorTick(tickForPrice(price * (1 + halfWidth), decimals), key.tickSpacing)
  const tickUpper = ceilTick(tickForPrice(price / (1 + halfWidth), decimals), key.tickSpacing)
  if (!(tickLower < st.tick && st.tick < tickUpper)) return fail('range does not contain the price')
  const unit = 10n ** 18n
  const [a0, a1] = amountsFor(st.sqrtP, tickLower, tickUpper, unit)
  const tokVal = (Number(a1) / 10 ** decimals) * price
  const ethVal = Number(a0) / 1e18
  const frac = tokVal / (tokVal + ethVal)
  const buyEth = (ethIn * BigInt(Math.round(frac * 10_000))) / 10_000n
  const before = ex.live ? await tokenBalance(key.currency1, ex.from) : 0n
  const q = await quoteExactIn(key, true, buyEth)
  const r1 = await ex.step([swapTx(key, true, buyEth, slippageMin(q))], [balanceOfCall(key.currency1, ex.from)])
  if (!r1.ok) return fail(r1.error!, r1.hashes, r1.gasWei)
  const bought = big(r1.reads[0]) - before
  st = await slot0(poolId)
  const ethLeft = ethIn - buyEth
  const L = (liquidityForAmounts(st.sqrtP, tickLower, tickUpper, ethLeft, bought) * 97n) / 100n
  const need = amountsFor(st.sqrtP, tickLower, tickUpper, L)
  const max0 = need[0] + need[0] / 25n > ethLeft ? ethLeft : need[0] + need[0] / 25n
  const approvals = await approvalTxs(key.currency1, ex.from)
  const r2 = await ex.step([...approvals, mintTx(key, [{ tickLower, tickUpper, liquidity: L, amount0Max: max0, amount1Max: bought }], ex.from)])
  if (!r2.ok) return { ...fail(r2.error!, [...r1.hashes, ...r2.hashes], r1.gasWei + r2.gasWei), ethSpent: buyEth, tokensBought: bought, ethSpare: ethLeft }
  const took = await mintTaken(r2, ex.live, key.currency1, ex.from, need, [max0, bought])
  const nft: Nft = { tickLower, tickUpper, liquidity: L.toString(), fg0: '0', fg1: '0', tokensFull: amount1For(sqrtAtTick(tickLower), sqrtAtTick(tickUpper), L).toString() }
  if (ex.live) nft.tokenId = mintedIds(r2.calls, ex.from)[0]?.toString()
  await growthAfterMint(poolId, nft)
  return { ok: true, nfts: [nft], ethSpent: buyEth + took[0], tokensBought: bought, tokensInLp: took[1], ethInLp: took[0], ethSpare: ethLeft - took[0], priceEth: price, hashes: [...r1.hashes, ...r2.hashes], gasWei: r1.gasWei + r2.gasWei }
}

/** What a mint took of each coin. Live: the wallet's native coin and `token` in the block before the
 *  mint's and in the mint's own block (its gas added back). Every send waits for its receipt and every
 *  book sends under one lock, so the mint is the treasury's only transaction in its block, and nothing
 *  is read between the plan and the mint. Paper, or when a read fails: the pool math's estimate. */
async function mintTaken(r: StepResult, live: boolean, token: Address, who: Address, need: [bigint, bigint], offered: [bigint, bigint]): Promise<[bigint, bigint]> {
  const block = r.blocks?.at(-1)
  const gas = r.gasEach?.at(-1)
  if (!live || block === undefined || gas === undefined) return need
  const at = (blockNumber: bigint) => retried(() => Promise.all([pub.getBalance({ address: who, blockNumber }), pub.readContract({ address: token, abi: erc20Abi, functionName: 'balanceOf', args: [who], blockNumber })]))
  try {
    const [before, after] = await Promise.all([at(block - 1n), at(block)])
    return [mintTook(before[0] - after[0] - gas, need[0], offered[0]), mintTook(before[1] - after[1], need[1], offered[1])]
  } catch (e) {
    console.error(`[trader] could not read what the mint took, booked at pool math: ${errText(e)}`)
    return need
  }
}

/** A pick's range as the replay drew it (server/pools/strategy.ts): the price's tick rounded to the
 *  spacing, plus and minus the half width in ticks (at least one spacing). */
export function pickTicks(tick: number, tickSpacing: number, width: number): [number, number] {
  const centre = Math.round(tick / tickSpacing) * tickSpacing
  const half = Math.max(tickSpacing, Math.ceil(Math.log(1 + width) / Math.log(1.0001) / tickSpacing) * tickSpacing)
  return [centre - half, centre + half]
}

/**
 * Two-sided range between given ticks, from ETH and tokens already held (live: in the wallet).
 * Only the difference to the range's mix is swapped, so a re-centre does not sell everything
 * and buy half of it back. Paper mode holds no tokens: pass tokensIn = 0 there.
 */
export async function openBetween(poolId: Hex, key: PoolKey, decimals: number, ethIn: bigint, tokensIn: bigint, tickLower: number, tickUpper: number, paperEth: bigint): Promise<Opened> {
  const ex = new Exec(paperEth)
  // what is on hand, kept up to date as each send lands: on failure tokensBought is every token on hand
  // and ethSpare every native coin not spent, so the caller can sell back or keep what is left
  let ethLeft = ethIn
  let tokens = tokensIn
  const hashes: string[] = []
  let gasWei = 0n
  const fail = (error: string, transient?: boolean): Opened => ({ ok: false, error, ...(transient === undefined ? {} : { transient }), nfts: [], ethSpent: 0n, tokensBought: tokens, tokensInLp: 0n, ethInLp: 0n, ethSpare: ethLeft, priceEth: 0, hashes, gasWei })
  if (!ex.live && tokensIn > 0n) return fail('paper books hold no tokens: sell them first')
  let st = await slot0(poolId)
  if (!(tickLower < st.tick && st.tick < tickUpper)) return fail('range does not contain the price')
  const price = priceFromSqrt(st.sqrtP, decimals)
  const unit = 10n ** 18n
  const [a0, a1] = amountsFor(st.sqrtP, tickLower, tickUpper, unit)
  const tokVal = (Number(a1) / 10 ** decimals) * price
  const frac = tokVal / (tokVal + Number(a0) / 1e18)
  const haveTok = (Number(tokensIn) / 10 ** decimals) * price
  const wantTok = frac * (Number(ethIn) / 1e18 + haveTok)
  let minted = false
  try {
    if (wantTok > haveTok * 1.002) {
      const buyEth = toWei18(wantTok - haveTok) < ethIn ? toWei18(wantTok - haveTok) : ethIn
      const before = ex.live ? await tokenBalance(key.currency1, ex.from) : 0n
      const q = await quoteExactIn(key, true, buyEth)
      // live, the wallet is read after the swap (not a simulated read inside the step, which could
      // fail after the swap landed and lose its hash)
      const r = await ex.step([swapTx(key, true, buyEth, slippageMin(q))], ex.live ? [] : [balanceOfCall(key.currency1, ex.from)])
      hashes.push(...r.hashes)
      gasWei += r.gasWei
      if (!r.ok) return fail(r.error!)
      ethLeft -= buyEth
      const now = ex.live ? await retried(() => tokenBalance(key.currency1, ex.from)).catch(() => undefined) : big(r.reads[0])
      // if the wallet cannot be read, count the least the swap could have bought
      const got = now !== undefined ? now - before : slippageMin(q)
      tokens += got > 0n ? got : 0n
    } else if (haveTok > wantTok * 1.002 && haveTok - wantTok > 0) {
      const sell = (tokensIn * BigInt(Math.round(((haveTok - wantTok) / haveTok) * 1_000_000))) / 1_000_000n
      const q = await quoteExactIn(key, false, sell)
      const approvals = await approvalTxs(key.currency1, ex.from)
      const before = await pub.getBalance({ address: ex.from })
      const r = await ex.step([...approvals, swapTx(key, false, sell, slippageMin(q))])
      hashes.push(...r.hashes)
      gasWei += r.gasWei
      if (!r.ok) return fail(r.error!)
      tokens -= sell
      const after = await retried(() => pub.getBalance({ address: ex.from })).catch(() => undefined)
      ethLeft += after !== undefined ? after - before + r.gasWei : slippageMin(q)
    }
    st = await retried(() => slot0(poolId))
    if (!(tickLower < st.tick && st.tick < tickUpper)) return fail('the price left the range while swapping')
    const L = (liquidityForAmounts(st.sqrtP, tickLower, tickUpper, ethLeft, tokens) * 97n) / 100n
    const need = amountsFor(st.sqrtP, tickLower, tickUpper, L)
    const max0 = need[0] + need[0] / 25n > ethLeft ? ethLeft : need[0] + need[0] / 25n
    const approvals = await approvalTxs(key.currency1, ex.from)
    const r2 = await ex.step([...approvals, mintTx(key, [{ tickLower, tickUpper, liquidity: L, amount0Max: max0, amount1Max: tokens }], ex.from)])
    hashes.push(...r2.hashes)
    gasWei += r2.gasWei
    if (!r2.ok) return fail(r2.error!)
    minted = true
    // what the 97% sizing left (the room for the price to move between the read and the mint) stays on
    // hand: the mint hands back the native coin, the token is never taken. Both are the position's.
    const took = await mintTaken(r2, ex.live, key.currency1, ex.from, need, [max0, tokens])
    const nft: Nft = { tickLower, tickUpper, liquidity: L.toString(), fg0: '0', fg1: '0', tokensFull: amount1For(sqrtAtTick(tickLower), sqrtAtTick(tickUpper), L).toString() }
    if (ex.live) nft.tokenId = mintedIds(r2.calls, ex.from)[0]?.toString()
    await growthAfterMint(poolId, nft)
    // tokensBought: every token on hand after the swap (the caller's leftovers are tokensBought - tokensInLp)
    return { ok: true, nfts: [nft], ethSpent: ethIn - ethLeft + took[0], tokensBought: tokens, tokensInLp: took[1], ethInLp: took[0], ethSpare: ethLeft - took[0], priceEth: price, hashes, gasWei }
  } catch (e) {
    // nothing sent yet: the caller still holds exactly what it passed in
    if (!hashes.length || minted) throw e
    // once a swap landed, a refused read or send never loses track of the coins: what is on hand
    // goes back to the caller
    return fail(errText(e), transientError(e))
  }
}

const toWei18 = (x: number) => BigInt(Math.floor(x * 1e18))

export interface Closed { ok: boolean; error?: string; eth: bigint; tokens: bigint; fee0: bigint; fee1: bigint; hashes: string[]; gasWei: bigint }

const scaleSqrt = (sqrtP: bigint, f: number) => (sqrtP * BigInt(Math.round(f * 1e12))) / 1_000_000_000_000n

/** Remove liquidity and fees from NFTs (burn). Amounts come back to the treasury. */
export async function closeNfts(poolId: Hex, key: PoolKey, nfts: Nft[], paperEth: bigint): Promise<Closed> {
  const st = await slot0(poolId)
  let eth = 0n, tokens = 0n
  for (const n of nfts) {
    const [a0, a1] = amountsFor(st.sqrtP, n.tickLower, n.tickUpper, BigInt(n.liquidity))
    eth += a0
    tokens += a1
  }
  const owed = await owedFees(poolId, nfts)
  const fee0 = owed.reduce((s, x) => s + x[0], 0n)
  const fee1 = owed.reduce((s, x) => s + x[1], 0n)
  if (!isLive() || nfts.some((n) => !n.tokenId)) return { ok: true, eth, tokens, fee0, fee1, hashes: [], gasWei: 0n }
  // Minimums: what each position would return if the price moved MAX_SLIPPAGE_PCT either way from the
  // price just read. ETH (currency0) falls as the price rises and the token rises with it, so each
  // bound comes from the opposite edge. A price-based bound holds for narrow ranges, where a small
  // move swings the split between the two coins far more than the slippage itself.
  const x = CONFIG.maxSlippagePct / 100
  const up = scaleSqrt(st.sqrtP, Math.sqrt(1 + x))
  const down = scaleSqrt(st.sqrtP, Math.sqrt(1 - x))
  const shave = (v: bigint) => (v * 999n) / 1000n
  const ids = nfts.map((n) => ({
    tokenId: BigInt(n.tokenId!),
    amount0Min: shave(amountsFor(up, n.tickLower, n.tickUpper, BigInt(n.liquidity))[0]),
    amount1Min: shave(amountsFor(down, n.tickLower, n.tickUpper, BigInt(n.liquidity))[1]),
  }))
  const ex = new Exec(paperEth)
  const r = await ex.step([burnTx(key, ids, ex.from)])
  if (!r.ok) return { ok: false, error: r.error, eth: 0n, tokens: 0n, fee0: 0n, fee1: 0n, hashes: r.hashes, gasWei: r.gasWei }
  return { ok: true, eth, tokens, fee0, fee1, hashes: r.hashes, gasWei: r.gasWei }
}

/** Collect fees without touching liquidity. */
export async function collectFees(poolId: Hex, key: PoolKey, nfts: Nft[], paperEth: bigint): Promise<Closed> {
  const live = nfts.filter((n) => n.filledAt === undefined)
  const owed = await owedFees(poolId, live)
  const fee0 = owed.reduce((s, x) => s + x[0], 0n)
  const fee1 = owed.reduce((s, x) => s + x[1], 0n)
  let hashes: string[] = []
  let gasWei = 0n
  if (isLive() && live.every((n) => n.tokenId)) {
    const ex = new Exec(paperEth)
    const r = await ex.step([collectTx(key, live.map((n) => BigInt(n.tokenId!)), ex.from)])
    if (!r.ok) return { ok: false, error: r.error, eth: 0n, tokens: 0n, fee0: 0n, fee1: 0n, hashes: r.hashes, gasWei: r.gasWei }
    hashes = r.hashes
    gasWei = r.gasWei
  }
  for (const n of live) {
    const [g0, g1] = await feeGrowthNow(poolId, n.tickLower, n.tickUpper)
    n.fg0 = g0.toString()
    n.fg1 = g1.toString()
  }
  return { ok: true, eth: 0n, tokens: 0n, fee0, fee1, hashes, gasWei }
}

/** Sell tokens for ETH through the pool. Returns ETH received (quoted in paper mode). */
export async function sellTokens(key: PoolKey, amount: bigint, paperEth: bigint): Promise<{ ok: boolean; error?: string; eth: bigint; hashes: string[]; gasWei: bigint }> {
  // Books come from pool math, and the pool rounds a wei or two in its own favour on every mint and
  // burn: live, never ask to sell more than the wallet holds.
  if (isLive() && amount > 0n) {
    const held = await tokenBalance(key.currency1, actor())
    if (amount > held) amount = held
  }
  if (amount <= 0n) return { ok: true, eth: 0n, hashes: [], gasWei: 0n }
  let q: bigint
  try {
    q = await quoteExactIn(key, false, amount)
  } catch (e) {
    return { ok: false, error: 'no quote: ' + (e as Error).message.split('\n')[0].slice(0, 100), eth: 0n, hashes: [], gasWei: 0n }
  }
  if (!isLive()) return { ok: true, eth: q, hashes: [], gasWei: 0n }
  const ex = new Exec(paperEth)
  const approvals = await approvalTxs(key.currency1, ex.from)
  const before = await pub.getBalance({ address: ex.from })
  const r = await ex.step([...approvals, swapTx(key, false, amount, slippageMin(q))])
  if (!r.ok) return { ok: false, error: r.error, eth: 0n, hashes: r.hashes, gasWei: r.gasWei }
  const after = await pub.getBalance({ address: ex.from })
  return { ok: true, eth: after - before + r.gasWei, hashes: r.hashes, gasWei: r.gasWei }
}

/** The most of `maxIn` that moves the price at most `maxImpactBps`, judged against the price a
 *  thousandth of it gets (the pool fee is in both, so only the price move counts). Halves until it
 *  fits; never below a thousandth. */
export async function sizeForImpact(quote: (amountIn: bigint) => Promise<bigint>, maxIn: bigint, maxImpactBps: number): Promise<{ amountIn: bigint; out: bigint }> {
  const probe = maxIn / 1000n > 0n ? maxIn / 1000n : 1n
  const probeOut = await quote(probe)
  let amountIn = maxIn
  let out = await quote(amountIn)
  for (let i = 0; i < 12 && amountIn > probe; i++) {
    const atProbePrice = (probeOut * amountIn) / probe
    if (out * 10_000n >= atProbePrice * BigInt(10_000 - maxImpactBps)) break
    amountIn = amountIn / 2n > probe ? amountIn / 2n : probe
    out = await quote(amountIn)
  }
  return { amountIn, out }
}

/** Buy RATCHET with up to `maxIn` ETH and send it straight to the dead address in the same
 *  transaction. The size is cut to keep the price move within BUYBACK_MAX_IMPACT_PCT, and the swap
 *  reverts below BUYBACK_SLIPPAGE_PCT under the quote. `spent` is what it used; the rest stays; a swap
 *  sent whose receipt never came counts as spent (`unsettled`), since it may still land. `before` is
 *  told the size once it is known, before anything is signed, and `onSigned` each hash before its
 *  broadcast, so the caller can write the send down first (agent.ts). */
export async function buyAndBurn(key: PoolKey, ratchet: Address, maxIn: bigint, paperEth: bigint, o: { before?: (amountIn: bigint) => void; onSigned?: OnSigned } = {}): Promise<{ ok: boolean; error?: string; burned: bigint; spent: bigint; hashes: string[]; unsettled?: boolean }> {
  const zeroForOne = key.currency1.toLowerCase() === ratchet.toLowerCase()
  const wrapFirst = (zeroForOne ? key.currency0 : key.currency1).toLowerCase() === ADDR.weth.toLowerCase()
  const impactBps = Math.max(1, Math.round(CONFIG.buybackMaxImpactPct * 100))
  const { amountIn, out: q } = await sizeForImpact((x) => quoteExactIn(key, zeroForOne, x), maxIn, impactBps)
  const minOut = (q * BigInt(10_000 - Math.max(1, Math.round(CONFIG.buybackSlippagePct * 100)))) / 10_000n
  const ex = new Exec(paperEth, { onSigned: o.onSigned })
  const before = await tokenBalance(ratchet, DEAD)
  o.before?.(amountIn)
  const r = await ex.step([swapTx(key, zeroForOne, amountIn, minOut, { recipient: DEAD, wrapFirst })], [balanceOfCall(ratchet, DEAD)])
  // sent but not confirmed: what it tried to spend may still land; reverted on chain: nothing spent but gas
  if (!r.ok) return { ok: false, error: r.error, burned: 0n, spent: r.unsettled ? amountIn : 0n, hashes: r.hashes, unsettled: r.unsettled }
  const after = ex.live ? await tokenBalance(ratchet, DEAD) : big(r.reads[0])
  return { ok: true, burned: after - before, spent: amountIn, hashes: r.hashes }
}

/** ETH balance of the actor, from the chain (live) or the paper book. */
export async function walletEth() {
  return pub.getBalance({ address: actor() })
}

export { ethBalanceCall }
