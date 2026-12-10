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
//     indexPause and indexClaimProtocol take "launcher":"first" to act on the first launcher (Bellows Core)
//   POST /api/admin {"action":"indexLaunch","chain":"robinhood","args":{"name":"…","symbol":"…","about":"…",
//        "assets":[{"asset":"native","pct":50},{"asset":"stable","pct":50}],"fdvUsd":25000,"holdersPct":100,"buyUsd":0,"send":true}}
//     (a first buy is buyUsd split by weight, or each asset's own "buyUsd")
//     an index launched by the treasury (its creator), priced the way the site prices one
//
// The site finds a launcher this treasury deployed by itself (its address follows from the
// treasury); INDEX_LAUNCHER_<CHAIN> overrides it.
import { encodeFunctionData, isAddress, parseAbi, type Address } from 'viem'
import { INDEX_SUPPLY, MAX_ASSETS, MIN_WEIGHT_PCT, launchState, launchUsd, quoteTrade, startTick, weightsBps } from '../../src/lib/indexMath.ts'
import { agent } from '../agent/agent.ts'
import { ADDR, NET, adminPub as pub, erc20Abi, treasury } from '../agent/chain.ts'
import { CONFIG } from '../agent/config.ts'
import type { Tx } from '../agent/v4.ts'
import { run, sendMode, type Send } from '../propamm/admin.ts'
import { firstLauncher, knownDeployBlock, readDeployed, writeDeployed } from './deployed.ts'
import { CREATE2_DEPLOYER, NATIVE, ZERO_SALT, deployCalldata, factoryInitcode, launcherAbi, plannedLauncher } from './launcher.ts'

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

const call = (label: string, to: Address, fn: string, args: unknown[]): Tx => ({ label, to, value: 0n, data: encodeFunctionData({ abi: ownerAbi, functionName: fn as never, args: args as never }) })

/** The launcher this server deploys (owner and fee treasury: the treasury wallet), and where. */
function planned() {
  if (!treasury) throw new Error('no treasury key on this chain')
  return plannedLauncher(ADDR.poolManager, treasury.address)
}

/** Every asset a launcher ever reviewed since a block, read in ranges a public node accepts. */
async function reviewedAssets(launcher: Address, from: bigint): Promise<Address[]> {
  const head = await pub.getBlockNumber()
  const seen = new Set<string>()
  for (let lo = from; lo <= head; lo += 5_000_000n) {
    const hi = lo + 4_999_999n < head ? lo + 4_999_999n : head
    const logs = await pub.getContractEvents({ address: launcher, abi: ownerAbi, eventName: 'AssetReviewed', fromBlock: lo, toBlock: hi })
    for (const l of logs) seen.add(String(l.args.asset).toLowerCase())
  }
  return [...seen] as Address[]
}

async function configured(): Promise<Address> {
  const a = (process.env[`INDEX_LAUNCHER_${CONFIG.chain.toUpperCase()}`] || readDeployed()?.launcher || '').toLowerCase()
  if (isAddress(a)) return a as Address
  const p = planned().address
  if ((await pub.getCode({ address: p }))?.length) return p
  throw new Error('the launcher is not deployed on this chain: run indexDeploy first')
}

export async function indexAdmin(action: string, a: Args) {
  const send = sendMode(a)
  if (!treasury) throw new Error('no treasury key on this chain')

  if (action === 'indexDeploy') {
    if (send === 'safe') throw new Error('deploys are sent by the treasury; the multisig takes over afterwards (safeHandOver)')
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
      next: r.sent ? `the site switches to it within a minute and keeps the earlier launcher's indexes beside it; add it to LIVE in server/indexes/deployed.ts (block ${block}) so a lost data folder keeps it` : undefined,
    }
  }

  // the first launcher still holds Bellows Core: its brakes and its protocol share stay reachable
  const first = a.launcher === 'first' && (action === 'indexPause' || action === 'indexClaimProtocol')
  if (a.launcher !== undefined && !first) throw new Error('"launcher" takes only "first", and only with indexPause or indexClaimProtocol')
  const was = firstLauncher()
  if (first && !(was && isAddress(was))) throw new Error('there is no first launcher on this chain')
  const launcher = first ? (was as Address) : await configured()

  if (action === 'indexAsset') {
    // one asset (`asset`) or several (`assets`), in one transaction or one multisig proposal
    const list = (Array.isArray(a.assets) ? a.assets : [a.asset]).map((x) => String(x ?? '').toLowerCase())
    if (!list.length || list.some((x) => !isAddress(x))) throw new Error('asset (or assets, a list) must be addresses (the zero address for the gas coin)')
    if (new Set(list).size !== list.length) throw new Error('an asset is listed twice')
    const allowed = a.allowed !== false
    // the label names each token, so the owners see what they approve
    const names = await Promise.all(list.map((x) => (x === NATIVE.toLowerCase() ? Promise.resolve(NET.native) : pub.readContract({ address: x as Address, abi: erc20Abi, functionName: 'symbol' }).catch(() => '?'))))
    const txs = list.map((x, i) => call(`${allowed ? 'allow' : 'stop allowing'} ${names[i]} (${x}) in new indexes`, launcher, 'setAsset', [x, allowed]))
    return run(txs, send)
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
    const d = readDeployed()
    const from = knownDeployBlock(launcher) ?? (d?.launcher.toLowerCase() === launcher && /^\d+$/.test(d.block) ? BigInt(d.block) : 0n)
    const assets = await reviewedAssets(launcher, from)
    const owed = await Promise.all(assets.map((x) => pub.readContract({ address: launcher, abi: ownerAbi, functionName: 'protocolOwed', args: [x] })))
    const txs = assets.filter((_, i) => owed[i] > 0n).map((x) => call(`pay the protocol share in ${x} to the treasury`, launcher, 'claimProtocol', [x]))
    if (!txs.length) return { sent: false, note: 'nothing owed to the protocol yet' }
    return { owed: Object.fromEntries(assets.map((x, i) => [x, String(owed[i])])), ...(await run(txs, send)) }
  }

  if (action === 'indexLaunch') return launchIndex(launcher, a, send)

  throw new Error(`unknown index action ${action}; try indexDeploy, indexAsset, indexTerms, indexPause, indexClaimProtocol or indexLaunch`)
}


/** An index launched by the treasury, which becomes its creator. Same checks and prices as the site. */
async function launchIndex(launcher: Address, a: Args, send: Send) {
  if (send === 'safe') throw new Error('the treasury launches its own indexes; indexLaunch does not go through the multisig')
  const name = String(a.name ?? '').trim()
  const symbol = String(a.symbol ?? '').trim()
  const about = String(a.about ?? '').trim()
  const fdv = Number(a.fdvUsd)
  const holdersPct = a.holdersPct === undefined ? 50 : Number(a.holdersPct)
  const buyUsd = Number(a.buyUsd ?? 0)
  const legs = Array.isArray(a.assets) ? (a.assets as { asset?: unknown; pct?: unknown; buyUsd?: unknown }[]) : []
  // a first buy: buyUsd split by weight, or each asset's own buyUsd
  const perLeg = legs.some((l) => l.buyUsd !== undefined)
  const legBuy = legs.map((l) => Number(l.buyUsd ?? 0))
  if (perLeg && legBuy.some((x) => !(x >= 0))) throw new Error('assets[].buyUsd: 0 or more dollars')
  if (!name || name.length > 40) throw new Error('name: 1 to 40 characters')
  if (!/^[A-Z0-9]{1,12}$/.test(symbol)) throw new Error('symbol: 1 to 12 capital letters or digits')
  if (about.length > 280) throw new Error('about: up to 280 characters')
  if (!(fdv >= 1000 && fdv <= 1e12)) throw new Error('fdvUsd: the starting value of the whole supply, $1,000 to $1 trillion')
  if (!(holdersPct >= 0 && holdersPct <= 100)) throw new Error('holdersPct: 0 to 100')
  const totalBuy = perLeg ? legBuy.reduce((x, y) => x + y, 0) : buyUsd
  if (!(totalBuy >= 0 && totalBuy <= fdv / 2)) throw new Error('first buy: 0 to half the starting value')
  if (legs.length < 2 || legs.length > MAX_ASSETS) throw new Error(`assets: 2 to ${MAX_ASSETS}`)
  const pcts = legs.map((l) => Number(l.pct))
  if (pcts.some((x) => !(x >= MIN_WEIGHT_PCT)) || Math.abs(pcts.reduce((x, y) => x + y, 0) - 100) > 1e-9) throw new Error(`weights: each at least ${MIN_WEIGHT_PCT}%, adding to 100%`)

  const ethUsd = agent.s.ethUsd
  if (!ethUsd) throw new Error(`waiting for the ${NET.native}/USD price`)
  const priced = legs.map((l) => {
    const k = String(l.asset ?? '').toLowerCase()
    if (k === 'native' || k === NATIVE) return { address: NATIVE, symbol: NET.native, usd: ethUsd, decimals: 18 }
    if (k === 'stable' || k === ADDR.stable.toLowerCase()) return { address: ADDR.stable as Address, symbol: 'stable', usd: 1, decimals: NET.usd.stableDecimals }
    throw new Error(`${String(l.asset)}: launches from here take "native" (the gas coin) and "stable" (the chain's stablecoin)`)
  })
  if (new Set(priced.map((p) => p.address)).size !== priced.length) throw new Error('each asset can be in the index once')

  const [feeBps, creationFee] = await Promise.all([
    pub.readContract({ address: launcher, abi: launcherAbi, functionName: 'feeBps' }) as Promise<number>,
    pub.readContract({ address: launcher, abi: launcherAbi, functionName: 'creationFee' }) as Promise<bigint>,
  ])
  const bps = weightsBps(pcts)
  const plan = priced.map((p, k) => {
    const tick = startTick(fdv / INDEX_SUPPLY, p.usd, p.decimals)
    const usd = perLeg ? legBuy[k] : (buyUsd * bps[k]) / 10_000
    const raw = BigInt(Math.floor((usd / p.usd) * 10 ** p.decimals))
    const out = raw > 0n ? quoteTrade(launchState(tick, (INDEX_SUPPLY * bps[k]) / 10_000, p.decimals), 'buy', Number(raw), Number(feeBps)).out : 0
    return { ...p, tick, bps: bps[k], buyUsd: usd, raw, out, launchUsd: launchUsd(tick, p.usd, p.decimals) }
  })
  const nativeBuy = plan.reduce((x, p) => (p.address === NATIVE ? x + p.raw : x), 0n)
  const txs: Tx[] = plan
    .filter((p) => p.address !== NATIVE && p.raw > 0n)
    .map((p) => ({ label: `let the launchpad take the ${p.symbol} first buy`, to: p.address, value: 0n, data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [launcher, p.raw] }) }))
  const buys = plan.some((p) => p.raw > 0n)
  txs.push({
    label: `launch $${symbol}`,
    to: launcher,
    value: creationFee + nativeBuy,
    data: encodeFunctionData({
      abi: launcherAbi,
      functionName: 'launch',
      args: [{
        name, symbol, meta: about, creator: treasury!.address, holdersBps: Math.round(holdersPct * 100),
        assets: plan.map((p) => p.address), weightsBps: plan.map((p) => p.bps), startTicks: plan.map((p) => p.tick),
        buyAmounts: buys ? plan.map((p) => p.raw) : [], minTokensOut: buys ? plan.map((p) => BigInt(Math.floor(p.out * 0.99))) : [],
      }],
    }),
  })
  const before = (await pub.readContract({ address: launcher, abi: launcherAbi, functionName: 'indexCount' })) as bigint
  const r = await run(txs, send)
  const id = r.sent ? Number((await pub.readContract({ address: launcher, abi: launcherAbi, functionName: 'indexCount' })) as bigint) - 1 : Number(before)
  return {
    ...r,
    index: { id, name, symbol, creator: treasury!.address, holdersPct, fdvUsd: fdv, priceUsd: fdv / INDEX_SUPPLY, page: `/#/indexes/${CONFIG.chain}/${id}` },
    pools: plan.map((p) => ({ asset: p.symbol, weightPct: p.bps / 100, startTick: p.tick, launchPriceUsd: p.launchUsd, firstBuyUsd: p.buyUsd, tokensOut: p.out / 1e18 })),
    nativeUsd: ethUsd,
  }
}
