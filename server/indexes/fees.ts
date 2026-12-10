// The index launchpad's protocol share (30% of every index fee, owed to the treasury by the
// launcher) joins the agent's fee vault, so it buys back and burns $RATCHET with the agent's own
// fees. Runs inside the agent's tick, in live mode only: in paper mode nothing is claimed, the share
// stays owed in the launcher. Only the gas-coin share is claimed here (the buyback spends the gas
// coin); the stablecoin share stays owed until claimed with indexClaimProtocol.
import { encodeFunctionData, isAddress, type Address } from 'viem'
import { ADDR, pub, treasury } from '../agent/chain.ts'
import { CONFIG } from '../agent/config.ts'
import { Exec } from '../agent/trader.ts'
import { readDeployed } from './deployed.ts'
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

/** Claims the gas-coin protocol share when it is worth at least MIN_USD. Null: nothing to do. */
export async function claimIndexFees(ethUsd: number, paperEth: bigint): Promise<IndexFeeClaim | null> {
  if (!treasury || !(ethUsd > 0)) return null
  const at = await launcher()
  if (!at) return null
  const owed = (await pub.readContract({ address: at, abi: launcherAbi, functionName: 'protocolOwed', args: [NATIVE] })) as bigint
  if ((Number(owed) / 1e18) * ethUsd < MIN_USD) return null
  const exec = new Exec(paperEth)
  if (!exec.live) return null
  const r = await exec.step([{ label: 'claim the index protocol share', to: at, value: 0n, data: encodeFunctionData({ abi: launcherAbi, functionName: 'claimProtocol', args: [NATIVE] }) }])
  return r.ok ? { wei: owed, hashes: r.hashes } : { wei: 0n, hashes: r.hashes, error: r.error }
}
