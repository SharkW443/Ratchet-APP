// The multisig's admin actions, run inside a chain's agent process (the treasury key signs):
//
//   POST /api/admin {"action":"safeStatus","chain":"robinhood"}            the multisig and what it owns
//   POST /api/admin {"action":"safeCreate","chain":"robinhood","args":{"send":true}}
//     creates the Safe (2 of 3 owners) with the treasury paying the gas. An owner action.
//   POST /api/admin {"action":"safeHandOver","chain":"robinhood","args":{"send":true}}
//     the treasury names the multisig as the next owner of every contract it owns (index launchers,
//     prop AMM hook), and proposes to the multisig to accept them all in one transaction. An owner action.
//   POST /api/admin {"action":"safeExec","chain":"robinhood","args":{"id":"…","send":true}}
//     runs a proposal once two owners have approved it on the site (#/safe); the treasury pays the gas.
//
// Any other owner action takes "via":"safe" to become a proposal instead of a treasury transaction.
import { encodeFunctionData, getAddress, isAddress, type Address, type Hex } from 'viem'
import { SAFE_ADDRESS, SAFE_CONTRACTS, SAFE_OWNERS, SAFE_THRESHOLD, execCall, ownableAbi, safeAbi, safeCreateCall, signerOf, safeTxHash, type SafeProposal } from '../../src/lib/safe.ts'
import { adminPub as pub, chainDef, treasury } from '../agent/chain.ts'
import { CONFIG } from '../agent/config.ts'
import type { Tx } from '../agent/v4.ts'
import { firstLauncher, readDeployed } from '../indexes/deployed.ts'
import { run } from '../propamm/admin.ts'
import { findHook } from '../propamm/operator.ts'
import type { PropAmm } from '../propamm/quoter.ts'
import { multisigExists, propose } from './propose.ts'

type Args = Record<string, unknown>
const ZERO = '0x0000000000000000000000000000000000000000'
const same = (a?: string, b?: string) => Boolean(a && b && a.toLowerCase() === b.toLowerCase())

/** The contracts the multisig is meant to own on this chain, with who owns them now. */
async function contracts(amm: PropAmm) {
  const list: { name: string; address: Address }[] = []
  const now = (process.env[`INDEX_LAUNCHER_${CONFIG.chain.toUpperCase()}`] || readDeployed()?.launcher || '').toLowerCase()
  if (isAddress(now)) list.push({ name: 'index launcher', address: getAddress(now) })
  const first = firstLauncher()
  if (first && isAddress(first) && !same(first, now)) list.push({ name: 'first index launcher (Bellows Core)', address: getAddress(first) })
  const hook = amm.hook ?? (await findHook().catch(() => undefined))
  if (hook) list.push({ name: 'prop AMM hook', address: getAddress(hook) })
  return Promise.all(
    list.map(async (c) => {
      const [owner, pending] = await Promise.all([
        pub.readContract({ address: c.address, abi: ownableAbi, functionName: 'owner' }) as Promise<Address>,
        pub.readContract({ address: c.address, abi: ownableAbi, functionName: 'pendingOwner' }) as Promise<Address>,
      ])
      const state = same(owner, SAFE_ADDRESS) ? 'multisig' : same(pending, SAFE_ADDRESS) ? 'waiting for the multisig to accept' : same(owner, treasury?.address) ? 'treasury' : 'someone else'
      return { ...c, owner, pendingOwner: same(pending, ZERO) ? null : pending, state }
    }),
  )
}

async function status(amm: PropAmm) {
  const exists = await multisigExists()
  const [owners, threshold, nonce] = exists
    ? await Promise.all([
        pub.readContract({ address: SAFE_ADDRESS, abi: safeAbi, functionName: 'getOwners' }) as Promise<Address[]>,
        pub.readContract({ address: SAFE_ADDRESS, abi: safeAbi, functionName: 'getThreshold' }) as Promise<bigint>,
        pub.readContract({ address: SAFE_ADDRESS, abi: safeAbi, functionName: 'nonce' }) as Promise<bigint>,
      ])
    : [SAFE_OWNERS, BigInt(SAFE_THRESHOLD), 0n]
  return { safe: SAFE_ADDRESS, chainId: chainDef.id, exists, owners, threshold: Number(threshold), nonce: String(nonce), contracts: await contracts(amm) }
}

const own = (label: string, to: Address, fn: 'transferOwnership' | 'acceptOwnership'): Tx => ({
  label,
  to,
  value: 0n,
  data: fn === 'transferOwnership' ? encodeFunctionData({ abi: ownableAbi, functionName: fn, args: [SAFE_ADDRESS] }) : encodeFunctionData({ abi: ownableAbi, functionName: fn }),
})

/** eth_simulateV1 with a sender per call: the treasury's steps, then the multisig's. */
async function simulateAs(calls: { from: Address; tx: Tx }[]) {
  const res = (await pub.request({
    method: 'eth_simulateV1' as 'eth_call',
    params: [{ blockStateCalls: [{ calls: calls.map((c) => ({ from: c.from, to: c.tx.to, data: c.tx.data, value: '0x0' })) }], validation: false }, 'latest'] as never,
  })) as unknown as { calls: { status: Hex; error?: { message: string } }[] }[]
  return res[0].calls.map((c, i) => ({ label: calls[i].tx.label, ok: c.status === '0x1', error: c.error?.message }))
}

export async function safeAdmin(amm: PropAmm, action: string, a: Args) {
  if (action === 'safeStatus') return status(amm)
  if (!treasury) throw new Error('no treasury key on this chain')
  const send = a.send === true

  if (action === 'safeCreate') {
    if (await multisigExists()) return { sent: false, note: `the multisig already exists at ${SAFE_ADDRESS}`, ...(await status(amm)) }
    const r = await run([{ label: `create the multisig (Safe, ${SAFE_THRESHOLD} of ${SAFE_OWNERS.length} owners must sign)`, to: SAFE_CONTRACTS.factory, value: 0n, data: safeCreateCall() }], send)
    return { ...r, safe: SAFE_ADDRESS, owners: SAFE_OWNERS, threshold: SAFE_THRESHOLD }
  }

  if (action === 'safeHandOver') {
    if (!(await multisigExists())) throw new Error('create the multisig first (safeCreate)')
    const list = await contracts(amm)
    const give = list.filter((c) => c.state === 'treasury')
    const accept = list.filter((c) => c.state === 'treasury' || c.state === 'waiting for the multisig to accept')
    if (!accept.length) return { sent: false, note: 'the multisig already owns every contract it should', contracts: list }
    const transfers = give.map((c) => own(`${c.name}: name the multisig as the next owner`, c.address, 'transferOwnership'))
    const accepts = accept.map((c) => own(`${c.name}: the multisig takes over`, c.address, 'acceptOwnership'))
    // the whole handover, checked before anything is sent: the treasury's steps, then the multisig's
    const check = await simulateAs([...transfers.map((tx) => ({ from: treasury!.address, tx })), ...accepts.map((tx) => ({ from: SAFE_ADDRESS, tx }))])
    const bad = check.find((c) => !c.ok)
    if (bad) throw new Error(`${bad.label} would revert: ${bad.error ?? 'no reason given'}; nothing was sent`)
    const r = transfers.length ? await run(transfers, send) : { sent: false, plan: [], note: 'the treasury already named the multisig everywhere' }
    const ready = r.sent || !transfers.length
    const proposal = ready ? (await propose(accepts, `Take over ${accept.map((c) => c.name).join(', ')}`)).proposal : undefined
    return { ...r, contracts: list, check, proposal, next: ready ? 'two owners approve the takeover on the site (#/safe), then run safeExec' : 'send it to name the multisig as the next owner; the takeover proposal follows' }
  }

  if (action === 'safeExec') {
    const p = a.proposal as SafeProposal | undefined
    if (!p?.tx || !p.safeTxHash) throw new Error('no such proposal')
    if (p.chainId !== chainDef.id || !same(p.safe, SAFE_ADDRESS)) throw new Error('this proposal is for another chain or another multisig')
    if (safeTxHash(chainDef.id, SAFE_ADDRESS, p.tx) !== p.safeTxHash) throw new Error('the proposal does not match its hash')
    const owners = ((await pub.readContract({ address: SAFE_ADDRESS, abi: safeAbi, functionName: 'getOwners' })) as Address[]).map((o) => o.toLowerCase())
    const threshold = Number(await pub.readContract({ address: SAFE_ADDRESS, abi: safeAbi, functionName: 'getThreshold' }))
    const sigs: Record<string, Hex> = {}
    for (const [who, sig] of Object.entries(p.signatures ?? {})) {
      const signer = await signerOf(p.safeTxHash, sig)
      if (same(signer, who) && owners.includes(signer.toLowerCase())) sigs[signer] = sig
    }
    if (Object.keys(sigs).length < threshold) throw new Error(`${Object.keys(sigs).length} of ${threshold} owners have approved it so far`)
    const nonce = (await pub.readContract({ address: SAFE_ADDRESS, abi: safeAbi, functionName: 'nonce' })) as bigint
    if (String(nonce) !== p.tx.nonce) throw new Error(BigInt(p.tx.nonce) < nonce ? 'the multisig has already used this proposal’s turn (nonce)' : `run the multisig’s earlier proposal first (its turn is ${nonce})`)
    return run([{ label: `run the multisig transaction: ${p.title}`, to: SAFE_ADDRESS, value: 0n, data: execCall(p.tx, sigs) }], send)
  }

  throw new Error(`unknown multisig action ${action}; try safeStatus, safeCreate, safeHandOver or safeExec`)
}
