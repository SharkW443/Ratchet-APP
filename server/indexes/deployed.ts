// The launcher this server deployed on its chain, written by the deploy (agent process) and read by
// the index reader (pool finder process) from the chain's data folder.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { CONFIG } from '../agent/config.ts'

export interface Deployed {
  launcher: string
  factory: string
  block: string
  txs: string[]
  at: number
}

const file = () => join(CONFIG.dataDir, 'indexes', 'deployed.json')

/** The first launchers, live since before the launcher's code last changed. A new code gives a new
 *  address, so without a record on disk the server would otherwise look for the new one and lose
 *  these; a deploy of the new launcher writes its own record, which wins. */
const FIRST: Record<string, Deployed> = {
  robinhood: { launcher: '0x200d4df847203762e390d55078adae4a5c8c6acc', factory: '', block: '', txs: [], at: 0 },
  elysium: { launcher: '0xdff1392ec5ea2fe39bd6cbaed7ed1934647e6acc', factory: '', block: '', txs: [], at: 0 },
}

/** The first launcher on this chain, which stays on the site (read only) once a new one is live. */
export function firstLauncher(): string | null {
  return FIRST[CONFIG.chain]?.launcher ?? null
}

export function readDeployed(): Deployed | null {
  try {
    return JSON.parse(readFileSync(file(), 'utf8')) as Deployed
  } catch {
    return FIRST[CONFIG.chain] ?? null
  }
}

export function writeDeployed(d: Deployed) {
  mkdirSync(join(CONFIG.dataDir, 'indexes'), { recursive: true })
  writeFileSync(file(), JSON.stringify(d, null, 2))
}
