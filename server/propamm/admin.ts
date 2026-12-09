// Owner actions on the prop AMM hook, signed by the treasury key (the hook's owner) inside the
// chain's agent process. Every action is simulated on current chain state first and nothing is
// sent if a step would revert. Without `send: true` an action only returns that simulated plan.
// Sending waits for the agent to finish its tick so the two never race on the treasury's nonce.
//
//   POST /api/admin {"action":"propammDeploy","chain":"robinhood","args":{"send":true}}
import { encodeFunctionData, parseAbi, type Address } from 'viem'
import { agent } from '../agent/agent.ts'
import { ADDR, NET, chainDef, erc20Abi, pub, treasury, wallet } from '../agent/chain.ts'
import { CONFIG } from '../agent/config.ts'
import { simulate, type Tx } from '../agent/v4.ts'
import { PROP } from './config.ts'
import { CREATE2_DEPLOYER, NATIVE, deployCalldata, hookAbi, hookInitcode, mineSalt, poolIdOf, poolKey, sqrtPriceX96Of, usdToPriceX96 } from './hook.ts'
import { findHook, operatorAccount, operatorSource, rememberHook } from './operator.ts'
import type { PropAmm } from './quoter.ts'

const managerAbi = parseAbi(['function initialize((address currency0, address currency1, uint24 fee, int24 tickSpacing, address hooks) key, uint160 sqrtPriceX96) returns (int24)'])
const D1 = NET.usd.stableDecimals
type Args = Record<string, unknown>

const call = (label: string, to: Address, fn: string, args: unknown[], value = 0n): Tx => ({ label, to, value, data: encodeFunctionData({ abi: hookAbi, functionName: fn, args }) })
const toWei = (native: number) => BigInt(Math.floor(native * 1e9)) * 1_000_000_000n
const toStable = (usd: number) => BigInt(Math.floor(usd * 10 ** D1))
const num = (v: unknown, name: string) => {
  const n = Number(v)
  if (!Number.isFinite(n) || n < 0) throw new Error(`${name} must be a number of dollars`)
  return n
}

async function withAgentLock<T>(f: () => Promise<T>): Promise<T> {
  for (let i = 0; agent.busy && i < 600; i++) await new Promise((r) => setTimeout(r, 250))
  if (agent.busy) throw new Error('the agent is busy; try again in a minute')
  agent.busy = true
  try {
    return await f()
  } finally {
    agent.busy = false
  }
}

/** Simulate every step as the treasury; send them in order only when asked. */
async function run(txs: Tx[], send: boolean) {
  if (!treasury || !wallet) throw new Error('no treasury key on this chain')
  const sim = await simulate(treasury.address, txs)
  const bad = sim.findIndex((c) => !c.status)
  if (bad >= 0) throw new Error(`${txs[bad].label} would revert: ${sim[bad].error ?? 'no reason given'}`)
  const plan = txs.map((t, i) => ({ step: t.label, gas: Number(sim[i].gasUsed) }))
  if (!send) return { sent: false, plan, note: 'simulated only; pass "send": true to execute' }
  return withAgentLock(async () => {
    const hashes: string[] = []
    for (let i = 0; i < txs.length; i++) {
      const t = txs[i]
      const hash = await wallet!.sendTransaction({ account: treasury!, chain: chainDef, to: t.to, data: t.data, value: t.value, gas: (sim[i].gasUsed * 14n) / 10n + 60_000n })
      const rc = await pub.waitForTransactionReceipt({ hash, timeout: 180_000 })
      hashes.push(hash)
      if (rc.status !== 'success') throw new Error(`${t.label} reverted on chain (${hash}); earlier steps: ${hashes.slice(0, -1).join(', ') || 'none'}`)
    }
    return { sent: true, plan, txs: hashes.map((h) => `${NET.explorer}/tx/${h}`) }
  })
}

async function needHook() {
  const h = await findHook()
  if (!h) throw new Error('no hook yet: run propammDeploy first')
  return h
}

/** Gas for the operator, from the treasury. Called by the quoter when the operator runs low. */
export async function topUpOperator(usd: number, fair: number) {
  const op = operatorAccount()
  if (!op || !treasury) throw new Error('no treasury key on this chain')
  const value = toWei(usd / fair)
  const bal = await pub.getBalance({ address: treasury.address })
  if (bal < value + toWei(CONFIG.gasReserveEth)) throw new Error(`the treasury cannot spare $${usd} of gas for the operator`)
  return run([{ label: `send $${usd} of gas to the operator`, to: op.address, value, data: '0x' }], true)
}

function needFair(amm: PropAmm) {
  const f = amm.fair()
  if (!f) throw new Error('no price yet; try again in a few seconds')
  return f
}

/** The hook's limits for a fair price: sizes in coins, the price band at half and double. */
function limitsFor(fair: number, a: Args) {
  const sizeUsd = a.maxSizeUsd !== undefined ? num(a.maxSizeUsd, 'maxSizeUsd') : PROP.sizeUsd * 1.5
  const size = toWei(sizeUsd / fair)
  return [
    {
      maxAge: Number(a.maxAge ?? PROP.maxAgeSec),
      minSpreadBps: Number(a.minSpreadBps ?? PROP.minSpreadBps),
      maxJumpBps: Number(a.maxJumpBps ?? PROP.maxJumpBps),
      maxBidSize: size,
      maxAskSize: size,
    },
    usdToPriceX96(fair * Number(a.bandLow ?? 0.5), 18, D1),
    usdToPriceX96(fair * Number(a.bandHigh ?? 2), 18, D1),
  ] as const
}

export async function propammAdmin(amm: PropAmm, action: string, a: Args) {
  const send = a.send === true

  if (action === 'propammStatus') {
    const hook = await findHook()
    const op = operatorAccount()?.address
    const out: Record<string, unknown> = { chain: NET.name, mode: amm.mode, status: amm.status, reason: amm.reason, hook: hook ?? null, operator: op ?? null, operatorKey: operatorSource(), treasury: treasury?.address ?? null }
    if (op) out.operatorGas = Number(await pub.getBalance({ address: op })) / 1e18
    if (hook) {
      const h = { address: hook, abi: hookAbi } as const
      const [owner, op, paused, inv, limits] = await Promise.all([
        pub.readContract({ ...h, functionName: 'owner' }),
        pub.readContract({ ...h, functionName: 'operator' }),
        pub.readContract({ ...h, functionName: 'paused' }),
        pub.readContract({ ...h, functionName: 'inventory' }) as Promise<[bigint, bigint]>,
        pub.readContract({ ...h, functionName: 'limits' }),
      ])
      Object.assign(out, { owner, hookOperator: op, paused, inventory: { native: Number(inv[0]) / 1e18, stable: Number(inv[1]) / 10 ** D1 }, limits: String(limits) })
    }
    return out
  }

  const operator = operatorAccount()?.address
  if (!operator || !treasury) throw new Error('no treasury key on this chain')

  if (action === 'propammDeploy') {
    const existing = await findHook()
    if (existing) throw new Error(`a hook is already deployed at ${existing}`)
    const fair = needFair(amm)
    const initcode = hookInitcode(ADDR.poolManager, treasury.address, operator)
    const { salt, address } = mineSalt(initcode)
    if ((await pub.getCode({ address }))?.length) throw new Error(`${address} already has code`)
    const key = poolKey(address, ADDR.stable)
    const txs: Tx[] = [
      { label: 'deploy hook', to: CREATE2_DEPLOYER, value: 0n, data: deployCalldata(salt, initcode) },
      { label: 'open pool', to: ADDR.poolManager, value: 0n, data: encodeFunctionData({ abi: managerAbi, functionName: 'initialize', args: [key, sqrtPriceX96Of(usdToPriceX96(fair, 18, D1))] }) },
      call('set limits', address, 'setLimits', [...limitsFor(fair, a)]),
    ]
    const r = await run(txs, send)
    if (r.sent) rememberHook(address, { chain: CONFIG.chain, owner: treasury.address, operator, poolId: poolIdOf(key), salt, deployedAt: Date.now(), txs: (r as { txs: string[] }).txs })
    return { ...r, hook: address, poolId: poolIdOf(key), owner: treasury.address, operator, next: r.sent ? `fund it with propammFund, then set PROPAMM_MODE=live (optionally PROPAMM_HOOK=${address})` : undefined }
  }

  const hook = await needHook()

  if (action === 'propammFund') {
    const fair = needFair(amm)
    const nativeUsd = num(a.nativeUsd ?? 0, 'nativeUsd')
    const stableUsd = num(a.stableUsd ?? 0, 'stableUsd')
    const gasUsd = num(a.gasUsd ?? 0, 'gasUsd')
    const txs: Tx[] = []
    if (nativeUsd > 0) txs.push(call(`deposit $${nativeUsd} of ${NET.native}`, hook, 'deposit', [NATIVE, toWei(nativeUsd / fair)], toWei(nativeUsd / fair)))
    if (stableUsd > 0) {
      const amount = toStable(stableUsd)
      const allowance = await pub.readContract({ address: ADDR.stable, abi: erc20Abi, functionName: 'allowance', args: [treasury!.address, hook] })
      if (allowance < amount) txs.push({ label: 'approve stablecoin', to: ADDR.stable, value: 0n, data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [hook, amount] }) })
      txs.push(call(`deposit $${stableUsd} of stablecoin`, hook, 'deposit', [ADDR.stable, amount]))
    }
    if (gasUsd > 0) txs.push({ label: `send $${gasUsd} of gas to the operator`, to: operator, value: toWei(gasUsd / fair), data: '0x' })
    if (!txs.length) throw new Error('nothing to do: give nativeUsd, stableUsd and/or gasUsd')
    const spend = toWei((nativeUsd + gasUsd) / fair)
    const bal = await pub.getBalance({ address: treasury!.address })
    if (bal < spend + toWei(CONFIG.gasReserveEth)) throw new Error(`the treasury holds ${Number(bal) / 1e18} ${NET.native}; that leaves less than the gas reserve`)
    return run(txs, send)
  }

  if (action === 'propammWithdraw') {
    const [n, s] = (await pub.readContract({ address: hook, abi: hookAbi, functionName: 'inventory' })) as [bigint, bigint]
    const fair = amm.fair()
    const nativeWei = a.nativeUsd !== undefined ? toWei(num(a.nativeUsd, 'nativeUsd') / needFair(amm)) : n
    const stable = a.stableUsd !== undefined ? toStable(num(a.stableUsd, 'stableUsd')) : s
    const txs: Tx[] = []
    if (nativeWei > 0n) txs.push(call(`withdraw ${Number(nativeWei) / 1e18} ${NET.native}${fair ? ` ($${((Number(nativeWei) / 1e18) * fair).toFixed(2)})` : ''}`, hook, 'withdraw', [NATIVE, nativeWei, treasury!.address]))
    if (stable > 0n) txs.push(call(`withdraw $${(Number(stable) / 10 ** D1).toFixed(2)} of stablecoin`, hook, 'withdraw', [ADDR.stable, stable, treasury!.address]))
    if (!txs.length) throw new Error('the hook holds nothing')
    return run(txs, send)
  }

  if (action === 'propammPause') return run([call('pause', hook, 'pause', [])], send)
  if (action === 'propammUnpause') return run([call('unpause', hook, 'unpause', [])], send)
  if (action === 'propammSetOperator') return run([call(`set operator ${operator}`, hook, 'setOperator', [operator])], send)
  if (action === 'propammLimits') return run([call('set limits', hook, 'setLimits', [...limitsFor(needFair(amm), a)])], send)
  throw new Error(`unknown action ${action}`)
}
