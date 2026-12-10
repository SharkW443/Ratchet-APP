// The multisig's proposals, kept by the web server (one writer) in DATA_DIR/safe/proposals.json:
// an owner action proposed with "via":"safe" (or safeHandOver) lands here, owners add their
// approvals from the site's Multisig page, and safeExec runs it. A signature is kept only when it
// recovers to an owner, so the page can be public: approving needs an owner's wallet.
import { randomBytes } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { isAddress, type Hex } from 'viem'
import { SAFE_ADDRESS, SAFE_OWNERS, normalizeSignature, safeTxHash, signerOf, type SafeProposal } from '../../src/lib/safe.ts'

const file = () => join(process.env.DATA_DIR || './data', 'safe', 'proposals.json')
let list: SafeProposal[] | null = null

function load(): SafeProposal[] {
  if (list) return list
  try {
    list = JSON.parse(readFileSync(file(), 'utf8')) as SafeProposal[]
  } catch {
    list = []
  }
  return list
}

function save() {
  const f = file()
  mkdirSync(dirname(f), { recursive: true })
  writeFileSync(f + '.tmp', JSON.stringify(load(), null, 1))
  renameSync(f + '.tmp', f)
}

const pending = (p: SafeProposal) => !p.executed && !p.dropped

export function listProposals() {
  return [...load()].sort((a, b) => b.createdAt - a.createdAt).slice(0, 50)
}

export function getProposal(id: string) {
  const p = load().find((x) => x.id === id)
  if (!p) throw new Error('no such proposal')
  return p
}

/** Stores a proposal from an agent. Its turn (nonce) follows any proposal still waiting on the same
 *  chain, so several can wait in line; the hash is worked out again for the turn it gets. */
export function addProposal(p: Omit<SafeProposal, 'id'>): SafeProposal {
  if (!p?.tx || !isAddress(p.safe) || p.safe.toLowerCase() !== SAFE_ADDRESS.toLowerCase()) throw new Error('not a proposal for the multisig')
  const all = load()
  let nonce = BigInt(p.tx.nonce)
  for (const x of all) if (x.chain === p.chain && pending(x) && BigInt(x.tx.nonce) >= nonce) nonce = BigInt(x.tx.nonce) + 1n
  const tx = { ...p.tx, nonce: String(nonce) }
  const rec: SafeProposal = { ...p, tx, safeTxHash: safeTxHash(p.chainId, p.safe, tx), signatures: {}, id: randomBytes(5).toString('hex') }
  all.push(rec)
  save()
  return rec
}

/** An owner's approval: kept when the signature recovers to an owner of the multisig. */
export async function addSignature(id: string, signature: string) {
  const p = getProposal(id)
  if (p.executed) throw new Error('this proposal already ran')
  if (p.dropped) throw new Error('this proposal can no longer run: the multisig used its turn for another one')
  const sig = normalizeSignature(signature as Hex)
  if (safeTxHash(p.chainId, p.safe, p.tx) !== p.safeTxHash) throw new Error('the proposal does not match its hash')
  const signer = await signerOf(p.safeTxHash, sig)
  if (!SAFE_OWNERS.some((o) => o.toLowerCase() === signer.toLowerCase())) throw new Error(`that signature is from ${signer}, which is not an owner of the multisig`)
  p.signatures[signer] = sig
  save()
  return p
}

export function markExecuted(id: string, tx: string) {
  const p = getProposal(id)
  p.executed = { tx, at: Date.now() }
  save()
}

/** The multisig's turn on a chain moved on: proposals for earlier turns that did not run here
 *  never will (another transaction used the turn). */
export function syncNonce(chain: string, nonce: bigint) {
  let changed = false
  for (const p of load()) {
    if (p.chain === chain && pending(p) && BigInt(p.tx.nonce) < nonce) {
      p.dropped = true
      changed = true
    }
  }
  if (changed) save()
}
