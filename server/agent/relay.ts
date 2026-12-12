// Moves fees between the treasuries through Relay (relay.link), so fees earned on a chain where
// $RATCHET does not trade can burn on the chain where it does. Relay quotes a single deposit
// transaction on the origin chain; its solver pays the recipient on the destination chain within
// seconds. Every quote is checked here before anything is signed: one native deposit from our own
// treasury, for the amount asked, paying our other treasury, losing at most a few percent.
import { createPublicClient, decodeFunctionData, http, parseAbi, parseEventLogs, type Address, type Hex } from 'viem'
import { RELAY_DEPOSITORY, type RelayStatusAnswer } from './feeBooks.ts'

/** The fee treasuries, hard-coded: bridged fees can only ever land in one of these. */
export const TREASURIES = {
  robinhood: { chainId: 4663, address: '0x0fc06eAC1eA156A56d3018bf59b6a408e9642844' as Address },
  elysium: { chainId: 99901, address: '0x0736eBC48D32EECC3126B614528b1D5E59b5770a' as Address },
} as const

export const RELAY_API = 'https://api.relay.link'
/** Relay's API key, when the operator has one (RELAY_API_KEY): sent as x-api-key, for higher limits.
 *  The quote below (POST /quote) and the status read (GET /intents/status/v3) work without one today.
 *  Relay retires the keyless /quote and the v1/v2 status endpoints on 23 February 2027 (they are
 *  throttled from 9 January 2027); their successor, /quote/v3, needs a key. Before then: get a key,
 *  set RELAY_API_KEY, and move relayQuote to /quote/v3 (its answer has the same fields checked here). */
const relayKey = () => process.env.RELAY_API_KEY || ''
const relayHeaders = (h: Record<string, string> = {}) => (relayKey() ? { ...h, 'x-api-key': relayKey() } : h)
const NATIVE = '0x0000000000000000000000000000000000000000'
/** A quote that gives back less than this share of what goes in (in dollars) is refused. */
export const RELAY_MIN_OUT_SHARE = 0.9

export interface RelayDeposit {
  requestId: string
  to: Address
  data: Hex
  value: bigint
  chainId: number
  outWei: bigint
  /** The least Relay guarantees to arrive (wei); a fill below it is refused (feeBooks.ts bridgeCredit). */
  minOutWei: bigint
  inUsd: number
  outUsd: number
  feeUsd: number
  status: string
}

interface RelayQuote {
  steps?: { id?: string; kind?: string; requestId?: string; items?: { data?: Record<string, unknown>; check?: { endpoint?: string } }[] }[]
  details?: { sender?: string; recipient?: string; currencyIn?: { amount?: string; amountUsd?: string }; currencyOut?: { amount?: string; amountUsd?: string; minimumAmount?: string } }
  fees?: Record<string, { amountUsd?: string }>
}

const same = (a: unknown, b: string) => typeof a === 'string' && a.toLowerCase() === b.toLowerCase()

/** Checks a Relay quote against what was asked and returns the one deposit to send, or throws. */
export function checkRelayQuote(q: RelayQuote, want: { from: Address; to: Address; fromChainId: number; value: bigint }): RelayDeposit {
  const steps = q.steps ?? []
  if (steps.length !== 1) throw new Error(`Relay asked for ${steps.length} steps; only a single deposit is accepted`)
  const step = steps[0]
  if (step.kind !== 'transaction' || (step.items ?? []).length !== 1) throw new Error('Relay quote is not one deposit transaction')
  const d = step.items![0].data ?? {}
  if (!same(d.from, want.from)) throw new Error(`Relay deposit is from ${String(d.from)}, not the treasury`)
  if (Number(d.chainId) !== want.fromChainId) throw new Error(`Relay deposit is on chain ${String(d.chainId)}, not ${want.fromChainId}`)
  if (typeof d.to !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(d.to)) throw new Error('Relay deposit has no target address')
  if (typeof d.data !== 'string' || !/^0x[0-9a-fA-F]*$/.test(d.data)) throw new Error('Relay deposit has no calldata')
  const value = BigInt(String(d.value ?? '0'))
  if (value !== want.value) throw new Error(`Relay deposit sends ${value} wei, not the ${want.value} asked`)
  const det = q.details ?? {}
  if (!same(det.recipient, want.to)) throw new Error(`Relay would pay ${String(det.recipient)}, not the treasury ${want.to}`)
  if (!same(det.sender, want.from)) throw new Error(`Relay sender is ${String(det.sender)}, not the treasury`)
  const inUsd = Number(det.currencyIn?.amountUsd ?? NaN)
  const outUsd = Number(det.currencyOut?.amountUsd ?? NaN)
  const outWei = BigInt(String(det.currencyOut?.amount ?? '0'))
  if (!(inUsd > 0) || !(outUsd > 0) || outWei <= 0n) throw new Error('Relay quote has no amounts')
  // the least it guarantees; a quote without one is held to the quoted amount less the share allowed
  const minRaw = det.currencyOut?.minimumAmount
  const perMille = BigInt(Math.round(RELAY_MIN_OUT_SHARE * 1000))
  const floor = (outWei * perMille + 999n) / 1000n
  const minOutWei = minRaw !== undefined && /^\d+$/.test(String(minRaw)) ? BigInt(String(minRaw)) : floor
  if (minOutWei > outWei) throw new Error('Relay guarantees more than it quotes')
  if (minOutWei < floor) throw new Error(`Relay guarantees only ${minOutWei} of the ${outWei} wei it quotes`)
  if (outUsd < inUsd * RELAY_MIN_OUT_SHARE) throw new Error(`Relay would turn $${inUsd.toFixed(2)} into $${outUsd.toFixed(2)}, more than ${Math.round((1 - RELAY_MIN_OUT_SHARE) * 100)}% lost`)
  const requestId = String(step.requestId ?? '')
  if (!/^0x[0-9a-fA-F]{64}$/.test(requestId)) throw new Error('Relay quote has no request id')
  return { requestId, to: d.to as Address, data: d.data as Hex, value, chainId: want.fromChainId, outWei, minOutWei, inUsd, outUsd, feeUsd: inUsd - outUsd, status: `${RELAY_API}/intents/status/v3?requestId=${requestId}` }
}

/** Asks Relay to move `value` of the native coin from one treasury to the other, native to native. */
export async function relayQuote(from: Address, fromChainId: number, to: Address, toChainId: number, value: bigint): Promise<RelayDeposit> {
  const res = await fetch(`${RELAY_API}/quote`, {
    method: 'POST',
    headers: relayHeaders({ 'content-type': 'application/json' }),
    body: JSON.stringify({ user: from, recipient: to, originChainId: fromChainId, destinationChainId: toChainId, originCurrency: NATIVE, destinationCurrency: NATIVE, amount: value.toString(), tradeType: 'EXACT_INPUT' }),
    signal: AbortSignal.timeout(20_000),
  })
  const body = (await res.json().catch(() => ({}))) as RelayQuote & { message?: string }
  if (!res.ok) throw new Error(`Relay refused the quote: ${body.message ?? res.status}`)
  return checkRelayQuote(body, { from, to, fromChainId, value })
}

/** Relay's status for one request (GET /intents/status/v3; no key needed, sent when there is one).
 *  Undefined when Relay does not answer: ask again later. */
export async function relayStatus(requestId: string): Promise<RelayStatusAnswer | undefined> {
  if (!/^0x[0-9a-fA-F]{64}$/.test(requestId)) throw new Error('not a Relay request id')
  const res = await fetch(`${RELAY_API}/intents/status/v3?requestId=${requestId}`, { headers: relayHeaders(), signal: AbortSignal.timeout(20_000) }).catch(() => undefined)
  if (!res?.ok) return undefined
  const body = (await res.json().catch(() => undefined)) as RelayStatusAnswer | undefined
  return body && typeof body.status === 'string' ? body : undefined
}

// ---------------------------------------------------------------- capital: Robinhood Chain dollars to Elysium

/** Relay's depository, the same contract on both chains (GET /chains: protocol.v2.depository), from its one
 *  definition in feeBooks.ts (which also reads its deposit logs): a capital bridge approves and deposits to
 *  this contract only. */
const RELAY_DEPOSITORY_ADDR = RELAY_DEPOSITORY as Address
/** Each chain's dollar (USDG on Robinhood Chain, USDC on Elysium). */
export const RELAY_STABLE: Record<number, Address> = {
  4663: '0x5fc5360d0400a0fd4f2af552add042d716f1d168',
  99901: '0xb47c4c8f73f009cc0c0d3f92b388d13e293f0b65',
}
/** Relay is asked for at most this slippage (basis points): the minimum out it signs for. */
export const RELAY_CAPITAL_SLIPPAGE_BPS = 50
/** The minimum Relay guarantees must be at least this share of what it quotes. */
export const RELAY_CAPITAL_MIN_OUT_SHARE = 0.995
/** All of Relay's fees together (and the dollars lost between in and out) may be at most this share. */
export const RELAY_CAPITAL_MAX_FEE_SHARE = 0.01

const approveAbi = parseAbi(['function approve(address spender, uint256 amount) returns (bool)'])
const depositoryAbi = parseAbi(['function depositErc20(address depositor, address token, uint256 amount, bytes32 id)'])
const transferEvent = parseAbi(['event Transfer(address indexed from, address indexed to, uint256 value)'])

export interface RelayCapitalDeposit {
  requestId: string
  /** The order the deposit pays for (protocol.v2.orderId): the depositErc20 id, and what Relay's fill
   *  carries as its calldata on the other chain. */
  orderId: Hex
  /** Where Relay may send the money back if it cannot fill (the order's refund routes). */
  refunds: { chainId: string; recipient: Address; currency: Address }[]
  approve: { to: Address; data: Hex; value: 0n }
  deposit: { to: Address; data: Hex; value: 0n }
  amountIn: bigint
  currencyOut: Address
  outDecimals: number
  outRaw: bigint
  minOutRaw: bigint
  inUsd: number
  outUsd: number
  /** Relay's fees (relayer, origin gas, app), in dollars. */
  feeUsd: number
  /** What goes in less what comes out, in dollars (fees and price impact). */
  lostUsd: number
  seconds: number
  status: string
}

interface Amount { currency?: { chainId?: number; address?: string; decimals?: number }; amount?: string; amountUsd?: string; minimumAmount?: string }
export interface RelayCapitalQuote {
  steps?: { id?: string; kind?: string; requestId?: string; items?: { data?: Record<string, unknown> }[] }[]
  fees?: Record<string, { amountUsd?: string } | undefined>
  details?: { sender?: string; recipient?: string; timeEstimate?: number; currencyIn?: Amount; currencyOut?: Amount }
  /** The order the deposit binds: hashed into the deposit's id, and what the solver settles against. */
  protocol?: { v2?: { orderId?: string; orderData?: RelayOrderData; paymentDetails?: { chainId?: string | number; depository?: string; currency?: string; amount?: string } } }
}
interface RelayOrderData {
  inputs?: { payment?: { chainId?: string | number; currency?: string; amount?: string }; refunds?: { chainId?: string | number; recipient?: string; currency?: string }[] }[]
  output?: { chainId?: string | number; payments?: { recipient?: string; currency?: string; minimumAmount?: string; expectedAmount?: string }[]; calls?: unknown[] }
}

/** Relay names chains in its orders ("robinhood", "elysium"); either that name or the id is accepted. */
const CHAIN_NAMES: Record<number, string> = { 4663: 'robinhood', 99901: 'elysium' }
const sameChain = (x: unknown, chainId: number) => String(x) === String(chainId) || String(x).toLowerCase() === CHAIN_NAMES[chainId]
const chainIdOf = (x: unknown) => Number(Object.keys(CHAIN_NAMES).find((k) => sameChain(x, Number(k))) ?? NaN)

/** The two treasuries a capital move may join, origin first: only Robinhood Chain to Elysium. */
function capitalRoute(fromChainId: number, toChainId: number) {
  if (fromChainId !== TREASURIES.robinhood.chainId || toChainId !== TREASURIES.elysium.chainId) throw new Error(`capital moves only from Robinhood Chain (${TREASURIES.robinhood.chainId}) to Elysium (${TREASURIES.elysium.chainId}), not ${fromChainId} to ${toChainId}`)
  return { from: TREASURIES.robinhood.address, to: TREASURIES.elysium.address }
}

/** Checks a Relay quote that moves `amountIn` of Robinhood Chain's dollar (USDG) from its treasury to the
 *  Elysium treasury, paid in Elysium's native coin (HYPE) or its dollar (USDC). Refused unless: the sender
 *  and recipient are the two treasuries; the origin and destination chains are those two; the coin in is
 *  USDG, for exactly amountIn; the coin out is the one asked; exactly two transactions from the treasury,
 *  an approval of exactly amountIn whose spender is the deposit's target (Relay's depository), then that
 *  target's depositErc20 of exactly amountIn, neither sending native coin; Relay's minimum out is at least
 *  99.5% of its quote; its fees, and the dollars lost between in and out, are at most 1% of what goes in. */
export function checkRelayCapitalQuote(q: RelayCapitalQuote, want: { fromChainId: number; toChainId: number; amountIn: bigint; out: 'hype' | 'usdc' }): RelayCapitalDeposit {
  const { from, to } = capitalRoute(want.fromChainId, want.toChainId)
  const tokenIn = RELAY_STABLE[want.fromChainId]
  const tokenOut = want.out === 'usdc' ? RELAY_STABLE[want.toChainId] : NATIVE
  const depository = RELAY_DEPOSITORY_ADDR
  if (!(want.amountIn > 0n)) throw new Error('nothing to move')
  const steps = q.steps ?? []
  if (steps.length !== 2 || steps[0].id !== 'approve' || steps[1].id !== 'deposit') throw new Error(`Relay asked for ${steps.map((x) => x.id).join(' + ') || 'nothing'}; only an approval then a deposit is accepted`)
  const tx = (i: number) => {
    const st = steps[i]
    if (st.kind !== 'transaction' || (st.items ?? []).length !== 1) throw new Error(`Relay's ${st.id} is not one transaction`)
    const d = st.items![0].data ?? {}
    if (!same(d.from, from)) throw new Error(`Relay's ${st.id} is from ${String(d.from)}, not the treasury ${from}`)
    if (Number(d.chainId) !== want.fromChainId) throw new Error(`Relay's ${st.id} is on chain ${String(d.chainId)}, not ${want.fromChainId}`)
    if (BigInt(String(d.value ?? '0')) !== 0n) throw new Error(`Relay's ${st.id} sends native coin`)
    if (typeof d.to !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(d.to) || typeof d.data !== 'string' || !/^0x[0-9a-fA-F]*$/.test(d.data)) throw new Error(`Relay's ${st.id} has no target or calldata`)
    return { to: d.to as Address, data: d.data as Hex }
  }
  const a = tx(0)
  const dep = tx(1)
  if (!same(a.to, tokenIn)) throw new Error(`Relay's approval is for ${a.to}, not USDG ${tokenIn}`)
  let ad
  try { ad = decodeFunctionData({ abi: approveAbi, data: a.data }) } catch { throw new Error("Relay's approval is not an approve call") }
  if (ad.args[1] !== want.amountIn) throw new Error(`Relay's approval is for ${String(ad.args[1])}, not exactly ${want.amountIn}`)
  if (!same(ad.args[0], dep.to)) throw new Error(`Relay's approval lets ${String(ad.args[0])} spend, not the deposit's target ${dep.to}`)
  if (!same(dep.to, depository)) throw new Error(`Relay's deposit goes to ${dep.to}, not Relay's depository ${depository}`)
  let dd
  try { dd = decodeFunctionData({ abi: depositoryAbi, data: dep.data }) } catch { throw new Error("Relay's deposit is not a depositErc20 call") }
  if (!same(dd.args[0], from) || !same(dd.args[1], tokenIn) || dd.args[2] !== want.amountIn) throw new Error(`Relay's deposit is ${String(dd.args[2])} of ${String(dd.args[1])} for ${String(dd.args[0])}, not exactly ${want.amountIn} of USDG for the treasury`)
  // the order the deposit pays for: its id is in the deposit, and the solver settles against its data,
  // so that order (not only the details shown beside it) must pay our treasury and refund to ours
  const v2 = q.protocol?.v2 ?? {}
  const orderId = String(v2.orderId ?? '')
  if (!/^0x[0-9a-fA-F]{64}$/.test(orderId)) throw new Error('Relay quote has no order id')
  if (!same(dd.args[3], orderId)) throw new Error(`Relay's deposit pays for order ${String(dd.args[3])}, not the quoted order ${orderId}`)
  const pd = v2.paymentDetails ?? {}
  if (!sameChain(pd.chainId, want.fromChainId) || !same(pd.depository, depository) || !same(pd.currency, tokenIn) || String(pd.amount) !== want.amountIn.toString()) throw new Error(`Relay's payment details (${String(pd.amount)} of ${String(pd.currency)} to ${String(pd.depository)} on ${String(pd.chainId)}) are not exactly ${want.amountIn} of USDG to its depository on chain ${want.fromChainId}`)
  const od = v2.orderData ?? {}
  const ins = od.inputs ?? []
  if (ins.length !== 1 || !sameChain(ins[0].payment?.chainId, want.fromChainId) || !same(ins[0].payment?.currency, tokenIn) || String(ins[0].payment?.amount) !== want.amountIn.toString()) throw new Error(`Relay's order does not take exactly ${want.amountIn} of USDG on chain ${want.fromChainId}`)
  const refunds = (ins[0].refunds ?? []).map((r) => ({ chainId: String(r.chainId), recipient: String(r.recipient) as Address, currency: String(r.currency) as Address }))
  if (!refunds.length) throw new Error("Relay's order has no refund route")
  for (const r of refunds) {
    const id = chainIdOf(r.chainId)
    const ours = id === TREASURIES.robinhood.chainId ? from : id === TREASURIES.elysium.chainId ? to : undefined
    if (!ours || !same(r.recipient, ours)) throw new Error(`Relay's order would refund to ${r.recipient} on ${r.chainId}, not one of the treasuries`)
  }
  const op = od.output ?? {}
  const pays = op.payments ?? []
  if (!sameChain(op.chainId, want.toChainId)) throw new Error(`Relay's order pays on ${String(op.chainId)}, not chain ${want.toChainId}`)
  if (pays.length !== 1 || (op.calls ?? []).length !== 0) throw new Error(`Relay's order makes ${pays.length} payments and ${(op.calls ?? []).length} calls; only one payment to the treasury is accepted`)
  if (!same(pays[0].recipient, to)) throw new Error(`Relay's order would pay ${String(pays[0].recipient)}, not the treasury ${to}`)
  if (!same(pays[0].currency, tokenOut)) throw new Error(`Relay's order would pay ${String(pays[0].currency)}, not ${want.out === 'usdc' ? `USDC ${tokenOut}` : 'native HYPE'}`)
  const det = q.details ?? {}
  if (!same(det.sender, from)) throw new Error(`Relay's sender is ${String(det.sender)}, not the treasury ${from}`)
  if (!same(det.recipient, to)) throw new Error(`Relay would pay ${String(det.recipient)}, not the treasury ${to}`)
  const ci = det.currencyIn ?? {}
  const co = det.currencyOut ?? {}
  if (Number(ci.currency?.chainId) !== want.fromChainId) throw new Error(`Relay takes the coin on chain ${String(ci.currency?.chainId)}, not ${want.fromChainId}`)
  if (!same(ci.currency?.address, tokenIn)) throw new Error(`Relay takes ${String(ci.currency?.address)}, not USDG ${tokenIn}`)
  if (BigInt(String(ci.amount ?? '0')) !== want.amountIn) throw new Error(`Relay quoted ${String(ci.amount)} in, not exactly ${want.amountIn}`)
  if (Number(co.currency?.chainId) !== want.toChainId) throw new Error(`Relay pays on chain ${String(co.currency?.chainId)}, not ${want.toChainId}`)
  if (!same(co.currency?.address, tokenOut)) throw new Error(`Relay would pay ${String(co.currency?.address)}, not ${want.out === 'usdc' ? `USDC ${tokenOut}` : 'native HYPE'}`)
  const outRaw = BigInt(String(co.amount ?? '0'))
  const minOutRaw = BigInt(String(co.minimumAmount ?? '0'))
  const inUsd = Number(ci.amountUsd ?? NaN)
  const outUsd = Number(co.amountUsd ?? NaN)
  if (!(inUsd > 0) || !(outUsd > 0) || outRaw <= 0n) throw new Error('Relay quote has no amounts')
  // Relay rounds its minimum down a unit or two (839108922840297142 quoted, 834913378226095655 guaranteed
  // at 0.5%): one part in a million under 99.5% is still 99.5%
  const floor = (outRaw * BigInt(Math.round(RELAY_CAPITAL_MIN_OUT_SHARE * 1000))) / 1000n
  if (minOutRaw * 1_000_000n < floor * 999_999n) throw new Error(`Relay guarantees only ${minOutRaw} of the ${outRaw} it quotes, under ${RELAY_CAPITAL_MIN_OUT_SHARE * 100}%`)
  if (String(pays[0].minimumAmount) !== minOutRaw.toString()) throw new Error(`Relay's order guarantees ${String(pays[0].minimumAmount)}, not the ${minOutRaw} its details show`)
  // "relayer" already holds relayerGas and relayerService: counted once
  const fee = (k: string) => Number(q.fees?.[k]?.amountUsd ?? 0)
  const feeUsd = fee('gas') + fee('relayer') + fee('app')
  if (!Number.isFinite(feeUsd)) throw new Error("Relay's fees are not numbers")
  const lostUsd = inUsd - outUsd
  const cap = inUsd * RELAY_CAPITAL_MAX_FEE_SHARE
  if (feeUsd > cap || lostUsd > cap) throw new Error(`Relay's fees ($${feeUsd.toFixed(4)}) or the dollars lost ($${lostUsd.toFixed(4)}) are over ${RELAY_CAPITAL_MAX_FEE_SHARE * 100}% of the $${inUsd.toFixed(2)} sent`)
  const requestId = String(steps[1].requestId ?? '')
  if (!/^0x[0-9a-fA-F]{64}$/.test(requestId) || steps[0].requestId !== requestId) throw new Error('Relay quote has no single request id')
  return { requestId, orderId: orderId as Hex, refunds, approve: { ...a, value: 0n }, deposit: { ...dep, value: 0n }, amountIn: want.amountIn, currencyOut: tokenOut as Address, outDecimals: Number(co.currency?.decimals ?? (want.out === 'usdc' ? 6 : 18)), outRaw, minOutRaw, inUsd, outUsd, feeUsd, lostUsd, seconds: Number(det.timeEstimate ?? 0), status: `${RELAY_API}/intents/status/v3?requestId=${requestId}` }
}

/** Asks Relay to move `amountIn` of USDG from the Robinhood Chain treasury to the Elysium treasury, paid
 *  in HYPE or USDC, with at most 0.5% slippage, and checks the answer. */
export async function relayCapitalQuote(amountIn: bigint, out: 'hype' | 'usdc'): Promise<RelayCapitalDeposit> {
  const fromChainId = TREASURIES.robinhood.chainId
  const toChainId = TREASURIES.elysium.chainId
  const res = await fetch(`${RELAY_API}/quote`, {
    method: 'POST',
    headers: relayHeaders({ 'content-type': 'application/json' }),
    body: JSON.stringify({ user: TREASURIES.robinhood.address, recipient: TREASURIES.elysium.address, originChainId: fromChainId, destinationChainId: toChainId, originCurrency: RELAY_STABLE[fromChainId], destinationCurrency: out === 'usdc' ? RELAY_STABLE[toChainId] : NATIVE, amount: amountIn.toString(), tradeType: 'EXACT_INPUT', slippageTolerance: String(RELAY_CAPITAL_SLIPPAGE_BPS) }),
    signal: AbortSignal.timeout(20_000),
  })
  const body = (await res.json().catch(() => ({}))) as RelayCapitalQuote & { message?: string }
  if (!res.ok) throw new Error(`Relay refused the quote: ${body.message ?? res.status}`)
  return checkRelayCapitalQuote(body, { fromChainId, toChainId, amountIn, out })
}

/** The fill (or refund) and deposit hashes in Relay's answer (relayStatus), well-formed ones only. */
export const statusHashes = (r: RelayStatusAnswer) => {
  const list = (x: unknown) => (Array.isArray(x) ? x.map(String).filter((h) => /^0x[0-9a-fA-F]{64}$/.test(h)) : [])
  return { inTxHashes: list(r.inTxHashes), txHashes: list(r.txHashes) }
}

/** Where a capital move stands, from Relay's status: 'filled' (paid on the other chain), 'refunded', 'failed'
 *  (a failure Relay will not refund on its own: the owners must ask Relay), 'seen' (Relay has the deposit
 *  and is filling it) or 'unseen' (Relay has no deposit for it yet). */
export function capitalStage(r: { status?: string; refundFailReason?: string }): 'filled' | 'refunded' | 'failed' | 'seen' | 'unseen' {
  if (r.status === 'success') return 'filled'
  if (r.status === 'refund') return 'refunded'
  if (r.status === 'failure' && r.refundFailReason) return 'failed'
  if (['depositing', 'pending', 'submitted', 'failure'].includes(String(r.status))) return 'seen'
  return 'unseen'
}

/** A read-only client for a treasury chain, for checking what arrived on the other side. */
export function readerFor(chainId: number) {
  const url = chainId === TREASURIES.elysium.chainId ? process.env.RPC_URL_ELYSIUM || 'https://rpc.elysium.kinetiq.xyz' : process.env.RPC_URL_ROBINHOOD || process.env.RPC_URL || 'https://rpc.mainnet.chain.robinhood.com'
  return createPublicClient({ transport: http(url, { retryCount: 4, retryDelay: 1500, timeout: 30_000, fetchOptions: { headers: { 'user-agent': 'curl/8.5.0' } } }) })
}

/** What Relay's fill paid `recipient` on the destination chain, measured on each fill transaction alone
 *  where it can be (never the treasury's whole balance over time, which its own books move too): for a
 *  token, its Transfer logs to the recipient in the fill; for the native coin, the fill's own value when it
 *  pays the recipient directly, which is how Relay usually fills native coin (a transfer to the recipient
 *  whose calldata is the order id).
 *  A fill that pays through a contract instead (Relay's solver contract paying the treasury in an internal
 *  call, value 0: the node offers no trace) is measured by the treasury's balance change across the fill's
 *  block (blockChange), and only when nothing else of ours can have moved it in that block: no other
 *  transaction from or to the treasury (or `ours`) there, and no other fill of this move in the same block.
 *  Otherwise it is reported as not exact, for the owners to check. Reverted fills count for nothing. */
export async function arrivedOf(client: ReturnType<typeof readerFor>, fills: Hex[], recipient: Address, currency: Address, orderId?: string, ours: Address[] = []): Promise<{ raw: bigint; exact: boolean; fills: Hex[]; how: string; byBalance: boolean }> {
  let raw = 0n
  let exact = true
  let byBalance = false
  const landed: { hash: Hex; block: bigint }[] = []
  const how: string[] = []
  const through: { hash: Hex; block: bigint; to: string }[] = []
  for (const h of fills) {
    const rc = await client.getTransactionReceipt({ hash: h })
    if (rc.status !== 'success') continue
    landed.push({ hash: h, block: rc.blockNumber })
    if (!same(currency, NATIVE)) {
      const logs = parseEventLogs({ abi: transferEvent, logs: rc.logs }).filter((l) => same(l.address, currency) && same(l.args.to, recipient))
      if (!logs.length) {
        through.push({ hash: h, block: rc.blockNumber, to: String(rc.to ?? 'a contract') })
        continue
      }
      raw += logs.reduce((a, l) => a + l.args.value, 0n)
      how.push('token transfers to the treasury in the fill')
      continue
    }
    const tx = await client.getTransaction({ hash: h })
    if (same(tx.to, recipient)) {
      raw += tx.value
      how.push(orderId && tx.input.toLowerCase().includes(orderId.slice(2).toLowerCase()) ? "the fill's own value, paid to the treasury for this order" : "the fill's own value, paid to the treasury")
    } else through.push({ hash: h, block: rc.blockNumber, to: String(tx.to) })
  }
  if (!landed.length) throw new Error(`no fill of ${fills.join(', ') || 'none'} has landed`)
  for (const f of through) {
    // another fill of this move in the same block would be counted twice (or its own value twice)
    const shared = landed.some((x) => x.hash !== f.hash && x.block === f.block)
    const m = shared ? { ok: false as const, why: 'another fill of this move is in the same block' } : await blockChange(client, f.hash, f.block, recipient, currency, ours)
    if (m.ok) {
      raw += m.raw
      byBalance = true
      how.push(`the fill ${f.hash} pays through ${f.to}: measured as the treasury's ${same(currency, NATIVE) ? 'native' : 'token'} balance change across block ${f.block}, the only transaction of ours there`)
    } else {
      exact = false
      how.push(`the fill ${f.hash} pays through ${f.to}: not measured (${m.why})`)
    }
  }
  return { raw, exact, fills: landed.map((x) => x.hash), how: [...new Set(how)].join('; '), byBalance }
}

/** The treasury's balance change (native coin, or `currency`) across `block`, when the fill `fill` is the
 *  only transaction in that block from or to the treasury or any of `ours`, and the balance rose.
 *  Otherwise why it cannot stand for what the fill paid. */
export async function blockChange(client: ReturnType<typeof readerFor>, fill: Hex, block: bigint, recipient: Address, currency: Address, ours: Address[] = []): Promise<{ ok: true; raw: bigint } | { ok: false; why: string }> {
  if (block <= 0n) return { ok: false, why: 'no block before the fill' }
  const b = await client.getBlock({ blockNumber: block, includeTransactions: true })
  const mine = [recipient, ...ours].map((a) => a.toLowerCase())
  const ofOurs = (a: unknown) => typeof a === 'string' && mine.includes(a.toLowerCase())
  const others = (b.transactions as { hash: Hex; from: string; to?: string | null }[]).filter((t) => t.hash.toLowerCase() !== fill.toLowerCase() && (ofOurs(t.from) || ofOurs(t.to)))
  if (others.length) return { ok: false, why: `${others.length} other transaction${others.length > 1 ? 's' : ''} of ours in block ${block} (${others.map((t) => t.hash).join(', ')})` }
  if (!(b.transactions as { hash: Hex }[]).some((t) => t.hash.toLowerCase() === fill.toLowerCase())) return { ok: false, why: `the fill is not in block ${block}` }
  const balAt = (n: bigint) =>
    same(currency, NATIVE)
      ? client.getBalance({ address: recipient, blockNumber: n })
      : (client.readContract({ address: currency, abi: balanceOfAbi, functionName: 'balanceOf', args: [recipient], blockNumber: n }) as Promise<bigint>)
  const [before, after] = await Promise.all([balAt(block - 1n), balAt(block)])
  if (after <= before) return { ok: false, why: `the treasury's balance did not rise across block ${block}` }
  return { ok: true, raw: after - before }
}
const balanceOfAbi = parseAbi(['function balanceOf(address) view returns (uint256)'])
