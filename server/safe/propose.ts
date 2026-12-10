// Turns owner actions into proposals for the multisig instead of sending them from the treasury.
// The steps are checked as the multisig would run them (from its address) on current chain state.
// The web server stores the proposal (server/safe/store.ts); two owners sign it on the site's
// Multisig page (#/safe); safeExec then runs it, the treasury paying the gas.
import { SAFE_ADDRESS, safeAbi, safeTxFor, safeTxHash, type SafeProposal } from '../../src/lib/safe.ts'
import { adminPub, chainDef } from '../agent/chain.ts'
import { CONFIG } from '../agent/config.ts'
import { simulate, type Tx } from '../agent/v4.ts'

export async function multisigExists() {
  const code = await adminPub.getCode({ address: SAFE_ADDRESS })
  return Boolean(code && code !== '0x')
}

export async function propose(txs: Tx[], title?: string) {
  if (!txs.length) throw new Error('nothing to propose')
  if (!(await multisigExists())) throw new Error('the multisig does not exist on this chain yet: run safeCreate first')
  const sim = await simulate(SAFE_ADDRESS, txs, {}, adminPub)
  const bad = sim.findIndex((c) => !c.status)
  if (bad >= 0) throw new Error(`${txs[bad].label} would revert when the multisig runs it: ${sim[bad].error ?? 'no reason given'}`)
  const nonce = (await adminPub.readContract({ address: SAFE_ADDRESS, abi: safeAbi, functionName: 'nonce' })) as bigint
  const tx = safeTxFor(
    txs.map((t) => ({ to: t.to, value: t.value, data: t.data })),
    nonce,
  )
  const proposal: Omit<SafeProposal, 'id'> = {
    chain: CONFIG.chain,
    chainId: chainDef.id,
    safe: SAFE_ADDRESS,
    title: title ?? txs.map((t) => t.label).join('; '),
    steps: txs.map((t) => ({ label: t.label, to: t.to, value: String(t.value), data: t.data })),
    tx,
    safeTxHash: safeTxHash(chainDef.id, SAFE_ADDRESS, tx),
    createdAt: Date.now(),
    signatures: {},
  }
  return {
    sent: false,
    plan: txs.map((t, i) => ({ step: t.label, gas: Number(sim[i].gasUsed) })),
    proposal,
    note: 'proposed to the multisig: two owners approve it on the site (#/safe), then safeExec runs it',
  }
}
