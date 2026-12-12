// Moves fees between the treasuries through Relay (relay.link), so fees earned on a chain where
// $RATCHET does not trade can burn on the chain where it does. Relay quotes a single deposit
// transaction on the origin chain; its solver pays the recipient on the destination chain within
// seconds. Every quote is checked here before anything is signed: one native deposit from our own
// treasury, for the amount asked, paying our other treasury, losing at most a few percent.
import { createPublicClient, decodeFunctionData, http, parseAbi, parseEventLogs, type Address, type Hex } from 'viem'

/** The fee treasuries, hard-coded: bridged fees can only ever land in one of these. */
export const TREASURIES = {
  robinhood: { chainId: 4663, address: '0x0fc06eAC1eA156A56d3018bf59b6a408e9642844' as Address },
  elysium: { chainId: 99901, address: '0x0736eBC48D32EECC3126B614528b1D5E59b5770a' as Address },
} as const

export const RELAY_API = 'https://api.relay.link'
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
  inUsd: number
  outUsd: number
  feeUsd: number
  status: string
}

interface RelayQuote {
  steps?: { id?: string; kind?: string; requestId?: string; items?: { data?: Record<string, unknown>; check?: { endpoint?: string } }[] }[]
  details?: { sender?: string; recipient?: string; currencyIn?: { amount?: string; amountUsd?: string }; currencyOut?: { amount?: string; amountUsd?: string } }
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
  if (outUsd < inUsd * RELAY_MIN_OUT_SHARE) throw new Error(`Relay would turn $${inUsd.toFixed(2)} into $${outUsd.toFixed(2)}, more than ${Math.round((1 - RELAY_MIN_OUT_SHARE) * 100)}% lost`)
  const requestId = String(step.requestId ?? '')
  if (!/^0x[0-9a-fA-F]{64}$/.test(requestId)) throw new Error('Relay quote has no request id')
  return { requestId, to: d.to as Address, data: d.data as Hex, value, chainId: want.fromChainId, outWei, inUsd, outUsd, feeUsd: inUsd - outUsd, status: `${RELAY_API}/intents/status?requestId=${requestId}` }
}

/** Asks Relay to move `value` of the native coin from one treasury to the other, native to native. */
export async function relayQuote(from: Address, fromChainId: number, to: Address, toChainId: number, value: bigint): Promise<RelayDeposit> {
  const res = await fetch(`${RELAY_API}/quote`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ user: from, recipient: to, originChainId: fromChainId, destinationChainId: toChainId, originCurrency: NATIVE, destinationCurrency: NATIVE, amount: value.toString(), tradeType: 'EXACT_INPUT' }),
    signal: AbortSignal.timeout(20_000),
  })
  const body = (await res.json().catch(() => ({}))) as RelayQuote & { message?: string }
  if (!res.ok) throw new Error(`Relay refused the quote: ${body.message ?? res.status}`)
  return checkRelayQuote(body, { from, to, fromChainId, value })
}

// ---------------------------------------------------------------- capital: Robinhood Chain dollars to Elysium

/** Relay's depository on each chain (GET /chains: protocol.v2.depository): a capital bridge approves and
 *  deposits to this contract only. */
export const RELAY_DEPOSITORY: Record<number, Address> = {
  4663: '0x4cd00e387622c35bddb9b4c962c136462338bc31',
  99901: '0x4cd00e387622c35bddb9b4c962c136462338bc31',
}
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
}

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
  const depository = RELAY_DEPOSITORY[want.fromChainId]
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
  if (minOutRaw < (outRaw * BigInt(Math.round(RELAY_CAPITAL_MIN_OUT_SHARE * 1000))) / 1000n) throw new Error(`Relay guarantees only ${minOutRaw} of the ${outRaw} it quotes, under ${RELAY_CAPITAL_MIN_OUT_SHARE * 100}%`)
  // "relayer" already holds relayerGas and relayerService: counted once
  const fee = (k: string) => Number(q.fees?.[k]?.amountUsd ?? 0)
  const feeUsd = fee('gas') + fee('relayer') + fee('app')
  if (!Number.isFinite(feeUsd)) throw new Error("Relay's fees are not numbers")
  const lostUsd = inUsd - outUsd
  const cap = inUsd * RELAY_CAPITAL_MAX_FEE_SHARE
  if (feeUsd > cap || lostUsd > cap) throw new Error(`Relay's fees ($${feeUsd.toFixed(4)}) or the dollars lost ($${lostUsd.toFixed(4)}) are over ${RELAY_CAPITAL_MAX_FEE_SHARE * 100}% of the $${inUsd.toFixed(2)} sent`)
  const requestId = String(steps[1].requestId ?? '')
  if (!/^0x[0-9a-fA-F]{64}$/.test(requestId) || steps[0].requestId !== requestId) throw new Error('Relay quote has no single request id')
  return { requestId, approve: { ...a, value: 0n }, deposit: { ...dep, value: 0n }, amountIn: want.amountIn, currencyOut: tokenOut as Address, outDecimals: Number(co.currency?.decimals ?? (want.out === 'usdc' ? 6 : 18)), outRaw, minOutRaw, inUsd, outUsd, feeUsd, lostUsd, seconds: Number(det.timeEstimate ?? 0), status: `${RELAY_API}/intents/status/v3?requestId=${requestId}` }
}

/** Asks Relay to move `amountIn` of USDG from the Robinhood Chain treasury to the Elysium treasury, paid
 *  in HYPE or USDC, with at most 0.5% slippage, and checks the answer. */
export async function relayCapitalQuote(amountIn: bigint, out: 'hype' | 'usdc'): Promise<RelayCapitalDeposit> {
  const fromChainId = TREASURIES.robinhood.chainId
  const toChainId = TREASURIES.elysium.chainId
  const res = await fetch(`${RELAY_API}/quote`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ user: TREASURIES.robinhood.address, recipient: TREASURIES.elysium.address, originChainId: fromChainId, destinationChainId: toChainId, originCurrency: RELAY_STABLE[fromChainId], destinationCurrency: out === 'usdc' ? RELAY_STABLE[toChainId] : NATIVE, amount: amountIn.toString(), tradeType: 'EXACT_INPUT', slippageTolerance: String(RELAY_CAPITAL_SLIPPAGE_BPS) }),
    signal: AbortSignal.timeout(20_000),
  })
  const body = (await res.json().catch(() => ({}))) as RelayCapitalQuote & { message?: string }
  if (!res.ok) throw new Error(`Relay refused the quote: ${body.message ?? res.status}`)
  return checkRelayCapitalQuote(body, { fromChainId, toChainId, amountIn, out })
}

/** Where a Relay request stands (GET /intents/status/v3): only "success" and "refund" are final; on
 *  success `txHashes` holds the fill on the destination chain. */
export async function relayStatusV3(requestId: string): Promise<{ status: string; inTxHashes: string[]; txHashes: string[]; failReason?: string }> {
  const res = await fetch(`${RELAY_API}/intents/status/v3?requestId=${requestId}`, { signal: AbortSignal.timeout(15_000) })
  const j = (await res.json().catch(() => ({}))) as { status?: string; inTxHashes?: unknown; txHashes?: unknown; failReason?: string }
  const list = (x: unknown) => (Array.isArray(x) ? x.map(String).filter((h) => /^0x[0-9a-fA-F]{64}$/.test(h)) : [])
  return { status: res.ok ? String(j.status ?? 'unknown') : 'unknown', inTxHashes: list(j.inTxHashes), txHashes: list(j.txHashes), failReason: j.failReason }
}

/** A read-only client for a treasury chain, for checking what arrived on the other side. */
export function readerFor(chainId: number) {
  const url = chainId === TREASURIES.elysium.chainId ? process.env.RPC_URL_ELYSIUM || 'https://rpc.elysium.kinetiq.xyz' : process.env.RPC_URL_ROBINHOOD || process.env.RPC_URL || 'https://rpc.mainnet.chain.robinhood.com'
  return createPublicClient({ transport: http(url, { retryCount: 4, retryDelay: 1500, timeout: 30_000, fetchOptions: { headers: { 'user-agent': 'curl/8.5.0' } } }) })
}

/** What a Relay fill paid `recipient`, measured on the destination chain: a token's Transfer logs to it in
 *  the fill, or, for the native coin, the recipient's balance after the fill's block less before it (with
 *  what the recipient itself sent in that block added back, if it sent anything there). */
export async function arrivedOf(client: ReturnType<typeof readerFor>, fillTx: Hex, recipient: Address, currency: Address): Promise<{ raw: bigint; block: bigint; how: string }> {
  const rc = await client.getTransactionReceipt({ hash: fillTx })
  if (rc.status !== 'success') throw new Error(`the fill ${fillTx} reverted`)
  if (!same(currency, NATIVE)) {
    const logs = parseEventLogs({ abi: transferEvent, logs: rc.logs }).filter((l) => same(l.address, currency) && same(l.args.to, recipient))
    return { raw: logs.reduce((a, l) => a + l.args.value, 0n), block: rc.blockNumber, how: 'token transfers in the fill' }
  }
  const [before, after] = await Promise.all([client.getBalance({ address: recipient, blockNumber: rc.blockNumber - 1n }), client.getBalance({ address: recipient, blockNumber: rc.blockNumber })])
  const blk = await client.getBlock({ blockNumber: rc.blockNumber, includeTransactions: true })
  let own = 0n
  for (const t of blk.transactions) {
    if (typeof t === 'string' || !same(t.from, recipient)) continue
    const r = await client.getTransactionReceipt({ hash: t.hash })
    own += t.value + r.gasUsed * r.effectiveGasPrice
  }
  return { raw: after - before + own, block: rc.blockNumber, how: own ? 'balance change in the fill block, its own sends added back' : 'balance change in the fill block' }
}
