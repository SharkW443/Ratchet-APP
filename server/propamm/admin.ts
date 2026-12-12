// Owner actions on the prop AMM hook, signed by the treasury key (the hook's owner) inside the
// chain's agent process. Every action is simulated on current chain state first and nothing is
// sent if a step would revert. Without `send: true` an action only returns that simulated plan.
// Sending waits for the agent to finish its tick so the two never race on the treasury's nonce.
//
//   POST /api/admin {"action":"propammDeploy","chain":"robinhood","args":{"send":true}}
import { encodeFunctionData, keccak256, maxUint256, parseAbi, type Address, type Hex } from 'viem'
import { agent } from '../agent/agent.ts'
import { ADDR, ETH, NET, adminPub, chainDef, erc20Abi, permit2Abi, pub, treasury } from '../agent/chain.ts'
import { CONFIG } from '../agent/config.ts'
import { quoteExactIn, simulate, swapTx, type PoolKey, type Tx } from '../agent/v4.ts'
import { MODE_SETTING, PROP } from './config.ts'
import { CREATE2_DEPLOYER, NATIVE, deployCalldata, hookAbi, hookInitcode, mineSalt, poolIdOf, poolKey, sqrtPriceX96Of, usdToPriceX96 } from './hook.ts'
import { findHook, operatorAccount, operatorSource, rememberHook } from './operator.ts'
import { propose } from '../safe/propose.ts'
import { SAFE_ADDRESS } from '../../src/lib/safe.ts'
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
  // a tick can take minutes while the agent catches up after a restart; take the gap after it
  for (const end = Date.now() + 240_000; agent.busy && Date.now() < end; ) await new Promise((r) => setTimeout(r, 250))
  if (agent.busy) throw new Error('the agent has been busy for 4 minutes; nothing was sent, try again shortly')
  agent.busy = true
  try {
    return await f()
  } finally {
    agent.busy = false
  }
}

/** Sign locally and send the raw transaction. Sending it twice is harmless: same nonce, same hash. */
async function sendSigned(t: Tx, gas: bigint): Promise<Hex> {
  const req = await adminPub.prepareTransactionRequest({ account: treasury!, chain: chainDef, to: t.to, data: t.data, value: t.value, gas })
  const raw = await treasury!.signTransaction(req as Parameters<NonNullable<typeof treasury>['signTransaction']>[0])
  const hash = keccak256(raw)
  try {
    await adminPub.request({ method: 'eth_sendRawTransaction', params: [raw] })
  } catch (e) {
    // a retry of a transaction the node already took ("already known", "nonce too low") is fine
    if (!(await adminPub.getTransaction({ hash }).catch(() => null))) throw e
  }
  return hash
}

/** Simulate every step as the treasury; send them in order only when asked. */
/** How an admin action ends: false plans only, true sends from the treasury, 'safe' proposes it to
 *  the multisig (args.via = "safe"), for contracts the multisig owns. */
export type Send = boolean | 'safe'
export const sendMode = (a: Record<string, unknown>): Send => (a.via === 'safe' ? 'safe' : a.send === true)

export async function run(txs: Tx[], send: Send) {
  if (send === 'safe') return propose(txs)
  if (!treasury) throw new Error('no treasury key on this chain')
  const sim = await simulate(treasury.address, txs, {}, adminPub)
  const bad = sim.findIndex((c) => !c.status)
  if (bad >= 0) throw new Error(`${txs[bad].label} would revert: ${sim[bad].error ?? 'no reason given'}`)
  const plan = txs.map((t, i) => ({ step: t.label, gas: Number(sim[i].gasUsed) }))
  if (!send) return { sent: false, plan, note: 'simulated only; pass "send": true to execute' }
  return withAgentLock(async () => {
    // the chain may have moved while we waited for the agent: check again right before sending
    const now = await simulate(treasury!.address, txs, {}, adminPub)
    const late = now.findIndex((c) => !c.status)
    if (late >= 0) throw new Error(`${txs[late].label} would now revert: ${now[late].error ?? 'no reason given'}; nothing was sent`)
    const hashes: string[] = []
    for (let i = 0; i < txs.length; i++) {
      const t = txs[i]
      const hash = await sendSigned(t, (now[i].gasUsed * 14n) / 10n + 60_000n)
      const rc = await adminPub.waitForTransactionReceipt({ hash, timeout: 180_000 })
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

/** The hookless v4 pool of the gas coin and the stablecoin that pays the most for `amountIn` of the coin. */
export async function publicPool(amountIn: bigint) {
  let best: { key: PoolKey; out: bigint } | undefined
  for (const [fee, tickSpacing] of [[100, 1], [500, 10], [3000, 60], [10_000, 200]]) {
    const key: PoolKey = { currency0: ETH, currency1: ADDR.stable, fee, tickSpacing, hooks: ETH }
    try {
      const out = await quoteExactIn(key, true, amountIn)
      if (out > (best?.out ?? 0n)) best = { key, out }
    } catch {} // no pool at this fee, or too little in it
  }
  return best
}

/** Lets the Universal Router take exactly `amount` of the stablecoin through Permit2 for the next hour. */
async function stableApprovals(owner: Address, amount: bigint): Promise<Tx[]> {
  const [erc, p2] = await Promise.all([
    pub.readContract({ address: ADDR.stable, abi: erc20Abi, functionName: 'allowance', args: [owner, ADDR.permit2] }),
    pub.readContract({ address: ADDR.permit2, abi: permit2Abi, functionName: 'allowance', args: [owner, ADDR.stable, ADDR.universalRouter] }),
  ])
  const out: Tx[] = []
  if (erc < amount) out.push({ label: 'approve the stablecoin for Permit2', to: ADDR.stable, value: 0n, data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [ADDR.permit2, amount] }) })
  if (p2[0] < amount || p2[1] < Date.now() / 1000 + 600) {
    out.push({ label: 'let the Universal Router spend it', to: ADDR.permit2, value: 0n, data: encodeFunctionData({ abi: permit2Abi, functionName: 'approve', args: [ADDR.stable, ADDR.universalRouter, amount, Math.floor(Date.now() / 1000) + 3600] }) })
  }
  return out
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
  const send = sendMode(a)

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

  if (action === 'propammUnwrap') {
    // Wrapped native back to native coin the LP agent can use. Give the amount: the rest of the
    // wrapped coin is the pool arbitrage's inventory.
    const have = await pub.readContract({ address: ADDR.weth, abi: erc20Abi, functionName: 'balanceOf', args: [treasury.address] })
    if (a.native === undefined) throw new Error(`give native: how much of the ${Number(have) / 1e18} wrapped ${NET.native} to unwrap`)
    const wei = toWei(num(a.native, 'native'))
    if (wei <= 0n || wei > have) throw new Error(`the treasury holds ${Number(have) / 1e18} wrapped ${NET.native}`)
    const data = encodeFunctionData({ abi: parseAbi(['function withdraw(uint256)']), functionName: 'withdraw', args: [wei] })
    return run([{ label: `unwrap ${Number(wei) / 1e18} ${NET.native}`, to: ADDR.weth, value: 0n, data }], send)
  }

  if (action === 'propammDeploy') {
    if (send === 'safe') throw new Error('deploys are sent by the treasury; the multisig takes over afterwards (safeHandOver)')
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
    return { ...r, hook: address, poolId: poolIdOf(key), owner: treasury.address, operator, next: r.sent ? `fund it with propammFund, then set ${MODE_SETTING}=live (optionally PROPAMM_HOOK=${address})` : undefined }
  }

  const hook = await needHook()

  if (action === 'propammFund') {
    const fair = needFair(amm)
    const nativeUsd = num(a.nativeUsd ?? 0, 'nativeUsd')
    const stableUsd = num(a.stableUsd ?? 0, 'stableUsd')
    const gasUsd = num(a.gasUsd ?? 0, 'gasUsd')
    // Once the multisig owns the hook, the deposit comes from the multisig's own coins; before, from the treasury.
    const viaSafe = send === 'safe'
    const payer = viaSafe ? SAFE_ADDRESS : treasury!.address
    const who = viaSafe ? 'the multisig' : 'the treasury'
    if (a.all === true) {
      // Everything the multisig holds goes into the hook, to the last wei: nothing left behind by rounding.
      if (!viaSafe) throw new Error('"all" deposits what the multisig holds: give "via":"safe" too')
      const [wei, held, allowance] = await Promise.all([
        pub.getBalance({ address: payer }),
        pub.readContract({ address: ADDR.stable, abi: erc20Abi, functionName: 'balanceOf', args: [payer] }),
        pub.readContract({ address: ADDR.stable, abi: erc20Abi, functionName: 'allowance', args: [payer, hook] }),
      ])
      if (wei === 0n && held === 0n) throw new Error(`the multisig holds no ${NET.native} or stablecoin yet; send it the coins first`)
      const all: Tx[] = []
      if (wei > 0n) all.push(call(`deposit ${Number(wei) / 1e18} ${NET.native} ($${((Number(wei) / 1e18) * fair).toFixed(2)})`, hook, 'deposit', [NATIVE, wei], wei))
      if (held > 0n) {
        if (allowance < held) all.push({ label: 'approve stablecoin', to: ADDR.stable, value: 0n, data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [hook, held] }) })
        all.push(call(`deposit $${(Number(held) / 10 ** D1).toFixed(2)} of stablecoin`, hook, 'deposit', [ADDR.stable, held]))
      }
      return run(all, send)
    }
    const txs: Tx[] = []
    if (nativeUsd > 0) txs.push(call(`deposit $${nativeUsd} of ${NET.native}`, hook, 'deposit', [NATIVE, toWei(nativeUsd / fair)], toWei(nativeUsd / fair)))
    if (stableUsd > 0) {
      const amount = toStable(stableUsd)
      const [allowance, held] = await Promise.all([
        pub.readContract({ address: ADDR.stable, abi: erc20Abi, functionName: 'allowance', args: [payer, hook] }),
        pub.readContract({ address: ADDR.stable, abi: erc20Abi, functionName: 'balanceOf', args: [payer] }),
      ])
      if (held < amount) throw new Error(`${who} holds $${(Number(held) / 10 ** D1).toFixed(2)} of stablecoin; send it the coins first`)
      if (allowance < amount) txs.push({ label: 'approve stablecoin', to: ADDR.stable, value: 0n, data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [hook, amount] }) })
      txs.push(call(`deposit $${stableUsd} of stablecoin`, hook, 'deposit', [ADDR.stable, amount]))
    }
    if (gasUsd > 0) txs.push({ label: `send $${gasUsd} of gas to the operator`, to: operator, value: toWei(gasUsd / fair), data: '0x' })
    if (!txs.length) throw new Error('nothing to do: give nativeUsd, stableUsd and/or gasUsd')
    const spend = toWei((nativeUsd + gasUsd) / fair)
    const bal = await pub.getBalance({ address: payer })
    // the multisig pays no gas of its own (safeExec is sent by the treasury), so it keeps no reserve
    const reserve = viaSafe ? 0n : toWei(CONFIG.gasReserveEth)
    if (bal < spend + reserve) throw new Error(`${who} holds ${Number(bal) / 1e18} ${NET.native}; ${viaSafe ? 'send it the coins first' : 'that leaves less than the gas reserve'}`)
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
    // pauseFirst: pause the hook in the same batch (one multisig proposal with via: 'safe'), so no
    // swap can fill against a quote while the coins leave; it stays paused until propammUnpause
    if (a.pauseFirst === true) {
      const paused = (await pub.readContract({ address: hook, abi: hookAbi, functionName: 'paused' })) as boolean
      if (!paused) txs.unshift(call('pause the hook first (no swap fills while its coins leave)', hook, 'pause', []))
    }
    return run(txs, send)
  }

  if (action === 'propammTestTrade') {
    // The treasury trades with its own hook through Uniswap's Universal Router, the path a trader
    // takes. The spread it pays lands in the hook, so only gas is spent.
    const side = a.side === 'buy' || a.side === 'sell' ? a.side : undefined
    if (!side) throw new Error('side must be "buy" (pay stablecoin for the coin) or "sell"')
    const usd = num(a.usd ?? PROP.testTradeUsd, 'usd')
    if (usd < 0.01 || usd > 5) throw new Error('a test trade is between $0.01 and $5')
    const fair = needFair(amm)
    const key = poolKey(hook, ADDR.stable)
    const spare = async () => (await pub.getBalance({ address: treasury!.address })) - toWei(CONFIG.gasReserveEth)
    const txs: Tx[] = []
    if (side === 'sell') {
      const amountIn = toWei(usd / fair)
      if ((await spare()) < amountIn) throw new Error(`the treasury cannot spare $${usd} of ${NET.native} above its gas reserve`)
      const out = await quoteExactIn(key, true, amountIn)
      txs.push({ ...swapTx(key, true, amountIn, (out * 99n) / 100n), label: `sell $${usd.toFixed(2)} of ${NET.native} to the hook for $${(Number(out) / 10 ** D1).toFixed(2)}` })
    } else {
      const amountIn = toStable(usd)
      const have = await pub.readContract({ address: ADDR.stable, abi: erc20Abi, functionName: 'balanceOf', args: [treasury!.address] })
      if (have < amountIn) {
        // No stablecoin in the treasury: get some from the chain's public pool first.
        const nativeIn = toWei(((Number(amountIn - have) / 10 ** D1) * 1.2 + 0.05) / fair)
        if ((await spare()) < nativeIn) throw new Error(`the treasury holds too little stablecoin and cannot spare ${NET.native} to swap for it`)
        const pool = await publicPool(nativeIn)
        if (!pool) throw new Error(`no public v4 pool to swap ${NET.native} for stablecoin`)
        txs.push({ ...swapTx(pool.key, true, nativeIn, (pool.out * 98n) / 100n), label: `swap $${((Number(nativeIn) / 1e18) * fair).toFixed(2)} of ${NET.native} for stablecoin in the public v4 ${pool.key.fee / 1e4}% pool` })
      }
      txs.push(...(await stableApprovals(treasury!.address, amountIn)))
      const out = await quoteExactIn(key, false, amountIn)
      txs.push({ ...swapTx(key, false, amountIn, (out * 99n) / 100n), label: `buy $${((Number(out) / 1e18) * fair).toFixed(2)} of ${NET.native} from the hook for $${usd.toFixed(2)}` })
    }
    return run(txs, send)
  }

  if (action === 'propammPause') return run([call('pause', hook, 'pause', [])], send)
  if (action === 'propammUnpause') return run([call('unpause', hook, 'unpause', [])], send)
  if (action === 'propammSetOperator') return run([call(`set operator ${operator}`, hook, 'setOperator', [operator])], send)
  if (action === 'propammLimits') return run([call('set limits', hook, 'setLimits', [...limitsFor(needFair(amm), a)])], send)
  throw new Error(`unknown action ${action}`)
}
