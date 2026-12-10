// The index launchpad's protocol share (30% of every index fee, owed to the treasury by the
// launcher) joins the agent's fee vault, so it buys back and burns $RATCHET with the agent's own
// fees. Runs inside the agent's tick, in live mode only: in paper mode nothing is claimed, the share
// stays owed in the launcher. Only the gas-coin share is claimed here (the buyback spends the gas
// coin); the stablecoin share stays owed until claimed with indexClaimProtocol. Once a newer launcher
// is live, the first one's indexes keep trading, so its share is claimed the same way.
import { encodeFunctionData, isAddress, type Address } from 'viem'
import { ADDR, pub, treasury } from '../agent/chain.ts'
import { CONFIG } from '../agent/config.ts'
import { Exec } from '../agent/trader.ts'
import { firstLauncher, readDeployed } from './deployed.ts'
import { NATIVE, launcherAbi, plannedLauncher } from './launcher.ts'

/** Below this the claim waits: the gas would be a visible part of it. */
const MIN_USD = 0.5

async function launcher(): Promise<Address | null> {
  const set = (process.env[`INDEX_LAUNCHER_${CONFIG.chain.toUpperCase()}`] || readDeployed()?.launcher || '').toLowerCase()
  if (isAddress(set)) return set as Address
  if (!treasury) return null
  const p = plannedLauncher(ADDR.poolManager, treasury.address).address
  return (await pub.getCode({ address: p }))?.length ? p : null
}

export interface IndexFeeClaim {
  wei: bigint
  hashes: string[]
  error?: string
}

/** The current launcher and, once a newer one is live, the first one too. */
async function launchers(): Promise<Address[]> {
  const now = await launcher()
  const was = (firstLauncher() || '').toLowerCase()
  const out = now ? [now.toLowerCase() as Address] : []
  if (isAddress(was) && !out.includes(was as Address) && (await pub.getCode({ address: was as Address }))?.length) out.push(was as Address)
  return out
}

/** Claims the gas-coin protocol share from each launcher where it is worth at least MIN_USD. Null:
 *  nothing to do. */
export async function claimIndexFees(ethUsd: number, paperEth: bigint): Promise<IndexFeeClaim | null> {
  if (!treasury || !(ethUsd > 0)) return null
  let wei = 0n
  const hashes: string[] = []
  for (const at of await launchers()) {
    const owed = (await pub.readContract({ address: at, abi: launcherAbi, functionName: 'protocolOwed', args: [NATIVE] })) as bigint
    if ((Number(owed) / 1e18) * ethUsd < MIN_USD) continue
    const exec = new Exec(paperEth)
    if (!exec.live) return null
    const r = await exec.step([{ label: 'claim the index protocol share', to: at, value: 0n, data: encodeFunctionData({ abi: launcherAbi, functionName: 'claimProtocol', args: [NATIVE] }) }])
    hashes.push(...r.hashes)
    if (!r.ok) return { wei, hashes, error: r.error }
    wei += owed
  }
  return wei || hashes.length ? { wei, hashes } : null
}
