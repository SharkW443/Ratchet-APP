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

const FACTORY = '0xeb90621a617eaf245267b0ec2c87a9a10db01d04'

/** The first launchers (2026-12-09), which hold Bellows Core. Launches there are paused; their
 *  indexes still trade and pay out, so the site reads them beside the current ones. */
const FIRST: Record<string, Deployed> = {
  robinhood: { launcher: '0x200d4df847203762e390d55078adae4a5c8c6acc', factory: FACTORY, block: '134079251', txs: [], at: 0 },
  elysium: { launcher: '0xdff1392ec5ea2fe39bd6cbaed7ed1934647e6acc', factory: FACTORY, block: '21031886', txs: [], at: 0 },
}

/** The launchers live now (2026-12-10: no holder share for dust or for a seller's own sell). The
 *  deploy wrote the same record to the data folder; this copy keeps the site on them if that folder
 *  is ever lost. A later deploy writes its own record, which wins. */
const LIVE: Record<string, Deployed> = {
  robinhood: { launcher: '0xeca4c787d5473811dbd46d6c23ccee4165b02acc', factory: FACTORY, block: '134879928', txs: [], at: 0 },
  elysium: { launcher: '0xafb7f612d217ddf91bbb3135e197e7a74d39eacc', factory: FACTORY, block: '21806923', txs: [], at: 0 },
}

/** The first launcher on this chain, which stays on the site (read only) once a new one is live. */
export function firstLauncher(): string | null {
  return FIRST[CONFIG.chain]?.launcher ?? null
}

/** The block a known launcher was deployed in (no search on its code needed). */
export function knownDeployBlock(launcher: string): bigint | null {
  const a = launcher.toLowerCase()
  const d = [...Object.values(FIRST), ...Object.values(LIVE)].find((x) => x.launcher === a)
  return d ? BigInt(d.block) : null
}

export function readDeployed(): Deployed | null {
  try {
    return JSON.parse(readFileSync(file(), 'utf8')) as Deployed
  } catch {
    return LIVE[CONFIG.chain] ?? FIRST[CONFIG.chain] ?? null
  }
}

export function writeDeployed(d: Deployed) {
  mkdirSync(join(CONFIG.dataDir, 'indexes'), { recursive: true })
  writeFileSync(file(), JSON.stringify(d, null, 2))
}
