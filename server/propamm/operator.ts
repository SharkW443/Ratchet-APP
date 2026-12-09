// Where the prop AMM's hook lives and which key posts its quotes.
// The operator key only ever holds gas; the inventory sits in the hook, withdrawable by the owner
// (the treasury) alone. Without PROPAMM_OPERATOR_KEY a key is made once and kept in DATA_DIR,
// which must be a persistent volume (README: mount /data).
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Address, Hex } from 'viem'
import { generatePrivateKey, privateKeyToAccount, type PrivateKeyAccount } from 'viem/accounts'
import { CONFIG } from '../agent/config.ts'
import { PROP } from './config.ts'

const hookFile = () => join(CONFIG.dataDir, 'propamm-hook.json')
const keyFile = () => join(CONFIG.dataDir, 'propamm-operator.json')

/** PROPAMM_HOOK, else the hook this server deployed. */
export function hookAddress(): Address | undefined {
  if (PROP.hook) return PROP.hook
  try {
    const j = JSON.parse(readFileSync(hookFile(), 'utf8')) as { address?: string }
    if (j.address && /^0x[0-9a-fA-F]{40}$/.test(j.address)) return j.address as Address
  } catch {}
  return undefined
}

export function rememberHook(address: Address, extra: Record<string, unknown>) {
  mkdirSync(CONFIG.dataDir, { recursive: true })
  writeFileSync(hookFile(), JSON.stringify({ address, ...extra }, null, 2))
}

let cached: PrivateKeyAccount | undefined
export function operatorAccount(): PrivateKeyAccount {
  if (cached) return cached
  let key = PROP.operatorKey.replace(/^0x/i, '')
  if (!/^[0-9a-fA-F]{64}$/.test(key)) {
    if (existsSync(keyFile())) key = (JSON.parse(readFileSync(keyFile(), 'utf8')) as { key: string }).key.replace(/^0x/, '')
    else {
      key = generatePrivateKey().replace(/^0x/, '')
      mkdirSync(CONFIG.dataDir, { recursive: true })
      writeFileSync(keyFile(), JSON.stringify({ key: `0x${key}` }), { mode: 0o600 })
    }
  }
  cached = privateKeyToAccount(`0x${key}` as Hex)
  return cached
}
