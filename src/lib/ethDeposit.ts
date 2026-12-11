// A deposit into a WETH/token pool from a wallet that holds plain ETH (and maybe some of the token),
// in at most four transactions: buy the token's share with ETH, approve the token to Permit2, let
// the position manager take it, and the deposit itself, which wraps the ETH side on the way in.
// Planned and simulated at review; then, when the wallet signs, every step is built again with a
// fresh deadline, and the deposit is planned again on the price of that moment, just before it is
// signed, with room for the price to move. The page and the fork tests run this same code.
import type { Address, Hex } from 'viem'
import type { ChainId } from './chains'
import { approvals, balance, buyWithEthTx, closeToEthTx, mintedId, mintWithEthTx, quoteExactIn, send, simulateOnServer, slot0, type Key, type LivePosition, type Plan, type SimResult, type Tx } from './lp'
import { buyAmount, buyCost, liquidityBetween, liquidityInBand, minOutInBand, perUnit, share1, sqrtAfterRise1, sqrtAtTick, token1InBand } from './lpMath'

/** Room left for the price to move, either way, between planning a deposit and its landing (0.01 =
 *  1%). In a ±30% range each side's amount moves about four times the price, so this keeps about 4%
 *  of the token side out of the deposit; it stays in the wallet. A larger move fails the deposit,
 *  which is then planned once more on the new price. */
export const DEPOSIT_BAND = 0.01
/** Room for the price to move before a withdrawal lands: any move within it passes, a larger one
 *  (a sandwich) fails and nothing is withdrawn. */
export const WITHDRAW_BAND = 0.02

export interface EthDepositIn {
  chain: ChainId
  key: Key
  poolId: Hex
  owner: Address
  symbol: string
  tickLower: number
  tickUpper: number
  /** ETH the wallet puts in, wei: what buys the token and what goes in as ETH. */
  ethIn: bigint
  /** The token already in the wallet that may go in too, raw. */
  held: bigint
  /** Slippage allowed on the buy, in percent. */
  slippagePct?: number
  /** Room for the price to move before the deposit lands (default DEPOSIT_BAND). */
  band?: number
}

export interface EthDepositPlan {
  tickLower: number
  tickUpper: number
  ethIn: bigint
  /** ETH that buys the token, the token expected back and the least the buy may return. */
  buyEth: bigint
  expectOut: bigint
  minOut: bigint
  /** What the buy loses to the pool's fee, the hook's cut and the price move (0 to 1). */
  cost: number
  /** The token from the wallet that goes in. */
  heldUsed: bigint
  /** ETH that goes into the range (the most the deposit may take; the rest comes straight back). */
  ethSide: bigint
  /** The mint as planned at review; it is planned again on the price of the moment before it is signed. */
  plan: Plan
  txs: Tx[]
  /** The pool's price now, as a raw sqrt price. */
  sqrt: number
}

const toBig = (x: number) => BigInt(Math.max(0, Math.floor(x)))
const f = (x: bigint) => Number(x)
const minB = (a: bigint, b: bigint) => (a < b ? a : b)

/** A failed simulation, in words. */
export function simError(sim: SimResult) {
  const bad = sim.calls.find((c) => !c.ok)
  return `The simulation failed${bad ? ` at “${bad.label}”: ${bad.error}` : sim.error ? `: ${sim.error}` : ''}. Nothing was sent.`
}

/** Sizes the buy and the deposit. Reads the price and quotes through the wallet; sends nothing. */
export async function planEthDeposit(i: EthDepositIn): Promise<EthDepositPlan> {
  const live = await slot0(i.chain, i.poolId)
  const s = Number(live.sqrtPriceX96) / 2 ** 96
  const sa = sqrtAtTick(i.tickLower)
  const sb = sqrtAtTick(i.tickUpper)
  const e = f(i.ethIn)
  const slip = 1 - (i.slippagePct ?? 2) / 100
  const band = i.band ?? DEPOSIT_BAND
  // the token's value in ETH (raw units): price is token per WETH
  const heldValue = f(i.held) / (s * s)
  const share0 = share1(s, sa, sb)
  let buyEth = 0n
  let expectOut = 0n
  let cost = 0
  let up = 0
  if (share0 > 0 && buyAmount(e, share0, 0.05, heldValue) > 0) {
    // the fee and the hook's cut alone (a tiny buy), then the real buy; the buy moves the price about
    // twice its average impact, which moves the range's mix: size it for the price after it
    const tiny = Math.max(1e12, e * share0 * 0.005)
    const feeCost = buyCost(s, tiny, f(await quoteExactIn(i.chain, i.key, true, toBig(tiny))))
    const b1 = buyAmount(e, share0, feeCost, heldValue)
    const c1 = b1 > 0 ? buyCost(s, b1, f(await quoteExactIn(i.chain, i.key, true, toBig(b1)))) : feeCost
    const sh2 = share1(sqrtAfterRise1(s, 2 * Math.max(0, c1 - feeCost)), sa, sb)
    buyEth = toBig(buyAmount(e, sh2, c1, heldValue))
    if (buyEth > 0n) {
      expectOut = await quoteExactIn(i.chain, i.key, true, buyEth)
      cost = buyCost(s, f(buyEth), f(expectOut))
      up = 2 * Math.max(0, cost - feeCost)
    }
  }
  const minOut = toBig(f(expectOut) * slip)
  const ethSide = i.ethIn - buyEth
  // the most of the token the deposit may take: what the buy surely returns, plus what is held
  const avail1 = minOut + i.held
  // the simulated mint lands right after the buy: it must fit anywhere from a band under the price the
  // buy leaves (half as large a move again as expected) to a band over today's
  const k = Math.sqrt(1 + band)
  const L = liquidityBetween(sqrtAfterRise1(s, up * 1.5) / k, s * k, s, sa, sb, f(ethSide), f(avail1))
  if (!(L > 0) || !isFinite(L)) throw new Error('This amount is too small to deposit.')
  const [n0, n1] = perUnit(s, sa, sb)
  const want1 = toBig(token1InBand(L, s, sa, sb, band)) + 1n
  const amount1Max = want1 > 1n ? minB(want1, avail1) : 0n
  const plan: Plan = { liquidity: toBig(L), amount0: toBig(L * n0), amount1: toBig(L * n1), amount0Max: ethSide, amount1Max }
  const heldUsed = amount1Max > minOut ? amount1Max - minOut : 0n
  const txs: Tx[] = []
  if (buyEth > 0n) txs.push(buyWithEthTx(i.chain, i.key, buyEth, minOut, i.symbol))
  txs.push(...(await approvals(i.chain, i.key.currency1, i.symbol, i.owner, plan.amount1Max)))
  txs.push(mintWithEthTx(i.chain, i.key, i.tickLower, i.tickUpper, plan, i.owner))
  return { tickLower: i.tickLower, tickUpper: i.tickUpper, ethIn: i.ethIn, buyEth, expectOut, minOut, cost, heldUsed, ethSide, plan, txs, sqrt: s }
}

export interface MintIn {
  chain: ChainId
  key: Key
  poolId: Hex
  owner: Address
  tickLower: number
  tickUpper: number
  /** ETH that may go in, wei (what the deposit does not take comes straight back). */
  eth: bigint
  /** The token that may go in, raw (what the deposit does not take stays in the wallet). */
  token: bigint
  band?: number
}

/** The deposit for what the wallet has for it now, on the price of this moment, sized so it still
 *  lands if the price moves up to `band` either way first. `need1` is the most of the token it can
 *  take within twice that move: what to approve. Reads the price; sends nothing. */
export async function planMint(i: MintIn): Promise<{ plan: Plan; need1: bigint; sqrt: number; tick: number }> {
  const live = await slot0(i.chain, i.poolId)
  const s = Number(live.sqrtPriceX96) / 2 ** 96
  const sa = sqrtAtTick(i.tickLower)
  const sb = sqrtAtTick(i.tickUpper)
  const band = i.band ?? DEPOSIT_BAND
  const L = liquidityInBand(s, sa, sb, f(i.eth), f(i.token), band)
  if (!(L > 0)) throw new Error('Nothing to deposit at today’s price.')
  const [n0, n1] = perUnit(s, sa, sb)
  const amount1Max = i.token > 0n && token1InBand(L, s, sa, sb, band) > 0 ? i.token : 0n
  const need1 = amount1Max > 0n ? minB(i.token, toBig(token1InBand(L, s, sa, sb, 2 * band)) + 1n) : 0n
  // the maxes are everything on offer: the position manager takes only what the mint needs
  const plan: Plan = { liquidity: toBig(L), amount0: toBig(L * n0), amount1: toBig(L * n1), amount0Max: i.eth, amount1Max }
  return { plan, need1, sqrt: s, tick: live.tick }
}

export interface DepositProgress {
  /** The steps as known now, and how many of them are done. */
  steps: (labels: string[], done: number) => void
  mark: (i: number, state: 'busy' | 'done' | 'failed') => void
  /** Called once the buy has landed: from here on the wallet holds the bought token. */
  bought?: () => void
}

export interface DepositResult {
  tokenId: bigint | null
  hash: Hex
  /** The token the deposit took, and what was on offer and stayed in the wallet (raw). */
  took1: bigint
  leftover1: bigint
  /** True when the first deposit failed on chain and a second, planned again, landed. */
  retried: boolean
}

const declined = (e: unknown) => (e as { code?: number })?.code === 4001
/** A send that may still land: never followed by a second deposit. */
const timedOut = (e: unknown) => (e as { timeout?: boolean })?.timeout === true

/**
 * Sends a reviewed deposit: the buy (built again with a fresh deadline and simulated first), the
 * approvals for what the wallet now has, then the deposit, planned on the price right before it is
 * signed and simulated alone. If the deposit fails, in the simulation or on chain, it is planned once
 * more on the new price. Throws on a decline, a timeout or a second failure.
 */
export async function runEthDeposit(i: { chain: ChainId; key: Key; poolId: Hex; owner: Address; symbol: string; p: EthDepositPlan; held: bigint; band?: number }, on: DepositProgress): Promise<DepositResult> {
  const { p, owner } = i
  const token = i.key.currency1
  const band = i.band ?? DEPOSIT_BAND
  let labels = p.txs.map((t) => t.label)
  on.steps(labels, 0)
  let k = 0
  let tokenAvail: bigint
  if (p.buyEth > 0n) {
    const buy = buyWithEthTx(i.chain, i.key, p.buyEth, p.minOut, i.symbol)
    on.mark(0, 'busy')
    const sim = await simulateOnServer(i.chain, owner, [buy])
    if (!sim.ok) throw new Error(`${simError(sim)} The price may have moved since the review; review again.`)
    const before = await balance(token, owner)
    await send(owner, buy)
    on.mark(0, 'done')
    on.bought?.()
    const after = await balance(token, owner)
    const got = after > before ? after - before : 0n
    tokenAvail = minB(after, got + i.held)
    k = 1
  } else {
    tokenAvail = i.held > 0n ? minB(await balance(token, owner), i.held) : 0n
  }
  const mintIn: MintIn = { chain: i.chain, key: i.key, poolId: i.poolId, owner, tickLower: p.tickLower, tickUpper: p.tickUpper, eth: p.ethSide, token: tokenAvail, band }
  // approvals for what the deposit can take from here, sized on the price now
  const pre = await planMint(mintIn)
  const allow = pre.need1
  const apps = await approvals(i.chain, token, i.symbol, owner, allow)
  labels = [...labels.slice(0, k), ...apps.map((t) => t.label), 'Deposit']
  on.steps(labels, k)
  for (const t of apps) {
    on.mark(k, 'busy')
    await send(owner, t)
    on.mark(k, 'done')
    k++
  }
  const offer = { ...mintIn, token: minB(tokenAvail, allow) }
  for (let attempt = 0; ; attempt++) {
    on.mark(k, 'busy')
    const m = await planMint(offer)
    const tx = mintWithEthTx(i.chain, i.key, p.tickLower, p.tickUpper, m.plan, owner)
    const sim = await simulateOnServer(i.chain, owner, [tx])
    if (!sim.ok) {
      if (attempt >= 1) throw new Error(simError(sim))
      continue
    }
    const before1 = await balance(token, owner)
    try {
      const r = await send(owner, tx)
      const after1 = await balance(token, owner)
      const took1 = before1 > after1 ? before1 - after1 : 0n
      on.mark(k, 'done')
      return { tokenId: mintedId(i.chain, r.logs, owner), hash: r.hash, took1, leftover1: offer.token > took1 ? offer.token - took1 : 0n, retried: attempt > 0 }
    } catch (e) {
      if (declined(e) || timedOut(e) || attempt >= 1) throw e
      // it failed on chain, or the wallet would not send it (its own estimate failed). Plan once more
      // only if the price moved past the room left: then the same deposit fails a fresh simulation
      const now = await simulateOnServer(i.chain, owner, [tx]).catch(() => null)
      if (!now || now.ok) throw e
      labels = [...labels.slice(0, k + 1), 'Deposit, planned again on the new price']
      on.steps(labels, k)
      on.mark(k, 'failed')
      k++
    }
  }
}

/** Withdraw everything and close, paying the WETH side as plain ETH: the minimums are what the range
 *  holds anywhere within `band` of the price read now. */
export async function closeWithBand(chain: ChainId, key: Key, poolId: Hex, x: LivePosition, to: Address, band = WITHDRAW_BAND): Promise<Tx> {
  const live = await slot0(chain, poolId)
  const s = Number(live.sqrtPriceX96) / 2 ** 96
  const [m0, m1] = minOutInBand(Number(x.liquidity), s, sqrtAtTick(x.tickLower), sqrtAtTick(x.tickUpper), band)
  // a hair under, for rounding (the chain rounds payouts down)
  return closeToEthTx(chain, key, x.tokenId, toBig(m0 * 0.9999), toBig(m1 * 0.9999), to)
}
