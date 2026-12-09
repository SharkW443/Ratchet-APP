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

export function readDeployed(): Deployed | null {
  try {
    return JSON.parse(readFileSync(file(), 'utf8')) as Deployed
  } catch {
    return null
  }
}

export function writeDeployed(d: Deployed) {
  mkdirSync(join(CONFIG.dataDir, 'indexes'), { recursive: true })
  writeFileSync(file(), JSON.stringify(d, null, 2))
}
