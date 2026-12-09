// Owner actions on the index launchpad, signed by the treasury key inside the chain's agent
// process, the same way as the prop AMM's (server/propamm/admin.ts): every step is simulated on
// current chain state first, and nothing is sent without `send: true`.
//
//   POST /api/admin {"action":"indexDeploy","chain":"elysium"}                    plan only
//   POST /api/admin {"action":"indexDeploy","chain":"elysium","args":{"send":true}}
//   POST /api/admin {"action":"indexAsset","chain":"elysium","args":{"asset":"0x…","allowed":true,"send":true}}
//   POST /api/admin {"action":"indexTerms","chain":"elysium","args":{"feeBps":100,"protocolBps":3000,"creationFeeWei":"0","send":true}}
//   POST /api/admin {"action":"indexPause","chain":"elysium","args":{"paused":true,"send":true}}
//   POST /api/admin {"action":"indexClaimProtocol","chain":"elysium","args":{"send":true}}
//
// The site finds a launcher this treasury deployed by itself (its address follows from the
// treasury); INDEX_LAUNCHER_<CHAIN> overrides it.
import { encodeFunctionData, isAddress, parseAbi, type Address } from 'viem'
import { ADDR, adminPub as pub, treasury } from '../agent/chain.ts'
import { CONFIG } from '../agent/config.ts'
import type { Tx } from '../agent/v4.ts'
import { run } from '../propamm/admin.ts'
import { readDeployed, writeDeployed } from './deployed.ts'
import { CREATE2_DEPLOYER, NATIVE, ZERO_SALT, deployCalldata, factoryInitcode, plannedLauncher } from './launcher.ts'

const ownerAbi = parseAbi([
  'function setAsset(address asset, bool allowed)',
  'function setTerms(uint16 feeBps, uint16 protocolBps, uint256 creationFee)',
  'function pauseLaunches(bool paused)',
  'function claimProtocol(address asset) returns (uint256)',
  'function protocolOwed(address asset) view returns (uint256)',
  'function assetAllowed(address asset) view returns (bool)',
  'function owner() view returns (address)',
  'event AssetReviewed(address indexed asset, bool allowed)',
])
type Args = Record<string, unknown>

const call = (label: string, to: Address, fn: string, args: unknown[]): Tx => ({ label, to, value: 0n, data: encodeFunctionData({ abi: ownerAbi, functionName: fn, args }) })

/** The launcher this server deploys (owner and fee treasury: the treasury wallet), and where. */
function planned() {
  if (!treasury) throw new Error('no treasury key on this chain')
  return plannedLauncher(ADDR.poolManager, treasury.address)
}

async function configured(): Promise<Address> {
  const a = (process.env[`INDEX_LAUNCHER_${CONFIG.chain.toUpperCase()}`] || readDeployed()?.launcher || '').toLowerCase()
  if (isAddress(a)) return a as Address
  const p = planned().address
  if ((await pub.getCode({ address: p }))?.length) return p
  throw new Error('the launcher is not deployed on this chain: run indexDeploy first')
}

export async function indexAdmin(action: string, a: Args) {
  const send = a.send === true
  if (!treasury) throw new Error('no treasury key on this chain')

  if (action === 'indexDeploy') {
    const p = planned()
    if ((await pub.getCode({ address: p.address }))?.length) throw new Error(`the launcher is already deployed at ${p.address}`)
    const txs: Tx[] = []
    if (!(await pub.getCode({ address: p.factory }))?.length) txs.push({ label: 'deploy the index token factory', to: CREATE2_DEPLOYER, value: 0n, data: deployCalldata(ZERO_SALT, factoryInitcode()) })
    txs.push({ label: 'deploy the launcher (Uniswap v4 hook)', to: CREATE2_DEPLOYER, value: 0n, data: deployCalldata(p.salt, p.initcode) })
    // the gas coin and the chain's stablecoin to start; more with indexAsset
    txs.push(call('allow the gas coin in indexes', p.address, 'setAsset', [NATIVE, true]))
    txs.push(call('allow the stablecoin in indexes', p.address, 'setAsset', [ADDR.stable, true]))
    const block = await pub.getBlockNumber()
    const r = await run(txs, send)
    if (r.sent) writeDeployed({ launcher: p.address, factory: p.factory, block: String(block), txs: (r as { txs: string[] }).txs, at: Date.now() })
    return {
      ...r,
      launcher: p.address,
      factory: p.factory,
      owner: treasury.address,
      fromBlock: String(block),
      next: r.sent ? `the site finds it within a minute; to keep the first read short after a redeploy, set INDEX_LAUNCHER_BLOCK_${CONFIG.chain.toUpperCase()}=${block}` : undefined,
    }
  }

  const launcher = await configured()

  if (action === 'indexAsset') {
    const asset = String(a.asset ?? '').toLowerCase()
    if (!isAddress(asset)) throw new Error('asset must be an address (the zero address for the gas coin)')
    const allowed = a.allowed !== false
    return run([call(`${allowed ? 'allow' : 'stop allowing'} ${asset} in new indexes`, launcher, 'setAsset', [asset, allowed])], send)
  }

  if (action === 'indexTerms') {
    const feeBps = Number(a.feeBps ?? 100)
    const protocolBps = Number(a.protocolBps ?? 3000)
    const creationFee = BigInt(String(a.creationFeeWei ?? '0'))
    if (!Number.isInteger(feeBps) || !Number.isInteger(protocolBps)) throw new Error('feeBps and protocolBps are whole basis points')
    return run([call(`terms for new launches: fee ${feeBps} bp, protocol ${protocolBps} bp, creation fee ${creationFee} wei`, launcher, 'setTerms', [feeBps, protocolBps, creationFee])], send)
  }

  if (action === 'indexPause') {
    const paused = a.paused !== false
    return run([call(paused ? 'pause new launches' : 'resume launches', launcher, 'pauseLaunches', [paused])], send)
  }

  if (action === 'indexClaimProtocol') {
    // every asset ever allowed, from the launcher's own log of reviews
    const from = process.env[`INDEX_LAUNCHER_BLOCK_${CONFIG.chain.toUpperCase()}`] || readDeployed()?.block || '0'
    const logs = await pub.getContractEvents({ address: launcher, abi: ownerAbi, eventName: 'AssetReviewed', fromBlock: BigInt(from) })
    const assets = [...new Set(logs.map((l) => String((l.args as { asset: string }).asset).toLowerCase()))] as Address[]
    const owed = await Promise.all(assets.map((x) => pub.readContract({ address: launcher, abi: ownerAbi, functionName: 'protocolOwed', args: [x] })))
    const txs = assets.filter((_, i) => owed[i] > 0n).map((x) => call(`pay the protocol share in ${x} to the treasury`, launcher, 'claimProtocol', [x]))
    if (!txs.length) return { sent: false, note: 'nothing owed to the protocol yet' }
    return { owed: Object.fromEntries(assets.map((x, i) => [x, String(owed[i])])), ...(await run(txs, send)) }
  }

  throw new Error(`unknown index action ${action}; try indexDeploy, indexAsset, indexTerms, indexPause or indexClaimProtocol`)
}

