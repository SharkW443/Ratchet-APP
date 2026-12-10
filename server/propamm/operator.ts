// Where the prop AMM's hook lives and which key posts its quotes.
// The operator key only ever holds gas; the inventory sits in the hook, withdrawable by the owner
// (the treasury) alone. Nothing here needs storage that survives a redeploy: the operator key is
// derived from the treasury key, and the hook is found again at the address its deploy lands at.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { concat, keccak256, stringToHex, toHex, type Address, type Hex } from 'viem'
import { privateKeyToAccount, type PrivateKeyAccount } from 'viem/accounts'
import { ADDR, chainDef, pub, treasury } from '../agent/chain.ts'
import { CONFIG } from '../agent/config.ts'
import { PROP } from './config.ts'
import { hookInitcode, mineSalt } from './hook.ts'

const hookFile = () => join(CONFIG.dataDir, 'propamm-hook.json')
const HEX64 = /^[0-9a-fA-F]{64}$/

/** PROPAMM_HOOK, else the hook this server deployed or found before. */
export function hookAddress(): Address | undefined {
  if (PROP.hook) return PROP.hook
  try {
    const j = JSON.parse(readFileSync(hookFile(), 'utf8')) as { address?: string; chain?: string }
    if (j.address && /^0x[0-9a-fA-F]{40}$/.test(j.address)) return j.address as Address
  } catch {}
  return undefined
}

export function rememberHook(address: Address, extra: Record<string, unknown>) {
  try {
    mkdirSync(CONFIG.dataDir, { recursive: true })
    writeFileSync(hookFile(), JSON.stringify({ address, ...extra }, null, 2))
  } catch (e) {
    console.error('[propamm] could not record the hook address:', (e as Error).message)
  }
}

/** The address propammDeploy puts the hook at for this owner and operator (the salt is mined from 0). */
export function expectedHook(owner: Address, operator: Address): Address {
  return mineSalt(hookInitcode(ADDR.poolManager, owner, operator)).address
}

/** The deployed hook: PROPAMM_HOOK, the recorded one, or the deploy address if it holds code. */
export async function findHook(): Promise<Address | undefined> {
  const known = hookAddress()
  if (known) return known
  if (!treasury) return undefined
  // Deployed with the derived operator, or with PROPAMM_OPERATOR_KEY if that was set at the time.
  const ops = new Set([operatorAccount()?.address, derivedOperator()?.address].filter(Boolean) as Address[])
  for (const op of ops) {
    const address = expectedHook(treasury.address, op)
    const code = await pub.getCode({ address })
    if (!code || code === '0x') continue
    rememberHook(address, { chain: CONFIG.chain, owner: treasury.address, deployedWithOperator: op, foundAt: Date.now() })
    return address
  }
  return undefined
}

const derivedOperator = () => (HEX64.test(CONFIG.privateKey.replace(/^0x/i, '')) ? privateKeyToAccount(deriveOperatorKey(CONFIG.privateKey, chainDef.id)) : undefined)

/** Where the operator key comes from, for the dashboard. */
export function operatorSource(): 'variable' | 'derived' | 'none' {
  if (HEX64.test(PROP.operatorKey.replace(/^0x/i, ''))) return 'variable'
  return HEX64.test(CONFIG.privateKey.replace(/^0x/i, '')) ? 'derived' : 'none'
}

/** A key from the treasury key, one per chain, under its own label: the same on every start. */
export function deriveOperatorKey(treasuryKey: string, chainId: number): Hex {
  const k = treasuryKey.replace(/^0x/i, '')
  if (!HEX64.test(k)) throw new Error('not a private key')
  // The tag predates the name Ratchet. It derives the operator key the hooks trust: never change it.
  return keccak256(concat([stringToHex('bellows/propamm/operator/v1'), toHex(chainId, { size: 32 }), `0x${k}`]))
}

let cached: PrivateKeyAccount | undefined
/** PROPAMM_OPERATOR_KEY, else a key derived from the treasury key. Undefined without either. */
export function operatorAccount(): PrivateKeyAccount | undefined {
  if (cached) return cached
  const set = PROP.operatorKey.replace(/^0x/i, '')
  if (HEX64.test(set)) cached = privateKeyToAccount(`0x${set}`)
  else if (HEX64.test(CONFIG.privateKey.replace(/^0x/i, ''))) cached = privateKeyToAccount(deriveOperatorKey(CONFIG.privateKey, chainDef.id))
  return cached
}
