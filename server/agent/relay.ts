// Moves fees between the treasuries through Relay (relay.link), so fees earned on a chain where
// $RATCHET does not trade can burn on the chain where it does. Relay quotes a single deposit
// transaction on the origin chain; its solver pays the recipient on the destination chain within
// seconds. Every quote is checked here before anything is signed: one native deposit from our own
// treasury, for the amount asked, paying our other treasury, losing at most a few percent.
import type { Address, Hex } from 'viem'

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
