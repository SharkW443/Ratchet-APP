// Live-mode rehearsal on a local fork: the real admin actions and the real quoter, with real swaps
// through Uniswap's Universal Router, against a copy of the chain that nobody else sees.
//
//   1. start a fork:  npx hardhat node --fork https://rpc.mainnet.chain.robinhood.com   (or anvil --fork-url …)
//   2. FORK_URL=http://127.0.0.1:8545 CHAIN=robinhood npm run propamm-rehearsal
//      add -- --auto for the automatic activation instead: an empty treasury waits, then deploys
//      and funds the hook by itself once coins arrive, capped at PROPAMM_AUTO_FUND_USD.
//      add -- --taker (CHAIN=elysium) for the pool arbitrage: it empties the hook, wraps the coin and
//      trades the v3 pool back toward fair after a trader pushes it up and down.
//
// It makes a throwaway treasury and trader, gives them coins with the fork's test methods
// (hardhat_setBalance, hardhat_setStorageAt; anvil answers to both), and walks through deploy,
// funding, quoting, fills, a price jump, pause, a restart with no stored files, a gas top-up,
// the revert breaker, withdrawal and shutdown. eth_simulateV1, which the admin actions use to check
// every step first, is served by a small proxy (snapshot, run, revert) for forks that lack it.
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createWalletClient, decodeFunctionResult, parseAbi, encodeAbiParameters, encodeFunctionData, http, keccak256, pad, toFunctionSelector, toHex, type Address, type Hex } from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'

const FORK = process.env.FORK_URL || 'http://127.0.0.1:8545'
const CHAIN = process.env.CHAIN || 'robinhood'
const TAKER = process.argv.includes('--taker')
const AUTO = process.argv.includes('--auto') || TAKER
const BALANCE_SLOT: Record<string, bigint> = { robinhood: 1n, elysium: 51n } // the stablecoin's balance mapping

// ------------------------------------------------------------------ fork access, with eth_simulateV1

let id = 0
async function fork(method: string, params: unknown[] = []): Promise<any> {
  const r = await fetch(FORK, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) })
  const j = (await r.json()) as { result?: unknown; error?: { message: string; data?: unknown } }
  if (j.error) throw Object.assign(new Error(j.error.message), { data: j.error.data })
  return j.result
}

async function receipt(hash: string) {
  for (let i = 0; i < 200; i++) {
    const rc = await fork('eth_getTransactionReceipt', [hash])
    if (rc) return rc
    await sleep(50)
  }
  throw new Error(`no receipt for ${hash}`)
}

/** eth_simulateV1 on a dev node: run the calls for real inside a snapshot, then roll back. */
async function simulateV1(params: any[]) {
  const [{ blockStateCalls }] = params
  const snap = await fork('evm_snapshot')
  try {
    const out = []
    for (const b of blockStateCalls) {
      for (const [a, o] of Object.entries((b.stateOverrides ?? {}) as Record<string, { balance?: string }>)) if (o.balance) await fork('hardhat_setBalance', [a, o.balance])
      const calls = []
      for (const c of b.calls) {
        await fork('hardhat_impersonateAccount', [c.from])
        const tx = { from: c.from, to: c.to, data: c.data ?? '0x', value: c.value ?? '0x0', gas: '0x989680' }
        try {
          const returnData = await fork('eth_call', [tx, 'latest'])
          const rc = await receipt(await fork('eth_sendTransaction', [tx]))
          calls.push({ status: rc.status, returnData, logs: rc.logs, gasUsed: rc.gasUsed })
        } catch (e) {
          calls.push({ status: '0x0', returnData: '0x', logs: [], gasUsed: '0x0', error: { message: (e as Error).message } })
        }
      }
      out.push({ calls })
    }
    return out
  } finally {
    await fork('evm_revert', [snap])
  }
}

// Every request waits while a simulation runs, so nothing sent meanwhile is rolled back with it.
let lock: Promise<unknown> = Promise.resolve()
async function handle(req: { id: unknown; method: string; params?: unknown[] }) {
  if (req.method === 'eth_simulateV1') {
    const run = lock.then(() => simulateV1(req.params ?? []))
    lock = run.catch(() => {})
    try {
      return { jsonrpc: '2.0', id: req.id, result: await run }
    } catch (e) {
      return { jsonrpc: '2.0', id: req.id, error: { code: -32000, message: (e as Error).message } }
    }
  }
  await lock
  const r = await fetch(FORK, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(req) })
  return r.json()
}
const proxy = createServer((req, res) => {
  let body = ''
  req.on('data', (d) => (body += d))
  req.on('end', async () => {
    try {
      const j = JSON.parse(body)
      const out = Array.isArray(j) ? await Promise.all(j.map(handle)) : await handle(j)
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(out))
    } catch (e) {
      res.writeHead(500)
      res.end(String(e))
    }
  })
})
await new Promise<void>((r) => proxy.listen(0, '127.0.0.1', r))
const RPC = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`

// ------------------------------------------------------------------ the server, pointed at the fork

const treasuryKey = generatePrivateKey()
const dataDir = mkdtempSync(join(tmpdir(), 'propamm-rehearsal-'))
Object.assign(process.env, {
  CHAIN,
  RPC_URL: RPC,
  [`RPC_URL_${CHAIN.toUpperCase()}`]: RPC,
  TREASURY_PRIVATE_KEY: treasuryKey,
  DATA_DIR: dataDir,
  // the quoter and the pool arbitrage send only while the chain's agent is live
  AGENT_MODE: 'live',
  [`AGENT_MODE_${CHAIN.toUpperCase()}`]: 'live',
  // the chain's own settings: on Robinhood Chain the shared names cannot turn the quoter or the pool
  // arbitrage on (both are off there unless PROPAMM_MODE_ROBINHOOD / PROPAMM_TAKER_ROBINHOOD say so)
  PROPAMM_MODE: 'live',
  [`PROPAMM_MODE_${CHAIN.toUpperCase()}`]: 'live',
  PROPAMM_AUTO_DEPLOY: AUTO ? 'true' : 'false',
  PROPAMM_TEST_TRADE_USD: AUTO && !TAKER ? '1' : '0',
  PROPAMM_TAKER: TAKER ? 'live' : 'off',
  [`PROPAMM_TAKER_${CHAIN.toUpperCase()}`]: TAKER ? 'live' : 'off',
  PROPAMM_HOOK: '',
  PROPAMM_OPERATOR_KEY: '',
})
const { ADDR, NET, chainDef, erc20Abi, permit2Abi, pub, quoterAbi, treasury } = await import('../agent/chain.ts')
const { swapTx } = await import('../agent/v4.ts')
const { PROP } = await import('./config.ts')
const { CONFIG } = await import('../agent/config.ts')
const { hookAbi, poolKey, priceX96ToUsd } = await import('./hook.ts')
const { operatorAccount } = await import('./operator.ts')
const { propammAdmin } = await import('./admin.ts')
const { PropAmm } = await import('./quoter.ts')
const { Taker, v3SwapTx } = await import('./taker.ts')

// ------------------------------------------------------------------ helpers

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
let passed = 0
let failed = 0
function check(label: string, ok: boolean, detail = '') {
  if (ok) passed++
  else failed++
  console.log(`${ok ? '  ok  ' : '  FAIL'} ${label}${detail ? ` · ${detail}` : ''}`)
}
async function until(label: string, f: () => boolean | Promise<boolean>, ms = 30_000) {
  const t0 = Date.now()
  while (Date.now() - t0 < ms) {
    try {
      if (await f()) {
        check(label, true, `${((Date.now() - t0) / 1000).toFixed(1)} s`)
        return true
      }
    } catch {}
    await sleep(250)
  }
  check(label, false, `not within ${ms / 1000} s`)
  return false
}
/** Expects a revert carrying the hook's error (PoolManager wraps it, so look inside the data). */
async function expectThrow(label: string, f: () => Promise<unknown>, want: string) {
  try {
    await f()
    check(label, false, 'did not fail')
  } catch (e) {
    const all = JSON.stringify(e, (_, v) => (typeof v === 'bigint' ? v.toString() : v)) + String((e as Error).message)
    const sel = errorSelector(want)
    check(label, want === 'any' || all.toLowerCase().includes(sel.slice(2)) || all.includes(want), `${want}${sel ? ` (${sel})` : ''}`)
  }
}
const errorSelector = (name: string) => {
  const item = (hookAbi as readonly { type: string; name?: string }[]).find((x) => x.type === 'error' && x.name === name)
  return item ? toFunctionSelector(item as never) : ''
}
const section = (s: string) => console.log(`\n${s}`)
const D1 = NET.usd.stableDecimals
const usd = (x: number) => `$${x.toFixed(2)}`
const admin = (amm: InstanceType<typeof PropAmm>, action: string, args: Record<string, unknown> = {}) => propammAdmin(amm, action, args) as Promise<any>
const hookRead = (fn: string) => pub.readContract({ address: hookAddr, abi: hookAbi, functionName: fn as never }) as Promise<any>

async function giveStable(who: Address, usdAmount: number) {
  const slot = keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], [who, BALANCE_SLOT[CHAIN]]))
  await fork('hardhat_setStorageAt', [ADDR.stable, slot, pad(toHex(BigInt(Math.round(usdAmount * 10 ** D1))))])
}
const stableOf = async (who: Address) => Number(await pub.readContract({ address: ADDR.stable, abi: erc20Abi, functionName: 'balanceOf', args: [who] })) / 10 ** D1
type Key = ReturnType<typeof poolKey>
const quoteOut = async (key: Key, zeroForOne: boolean, amount: bigint) => {
  const data = encodeFunctionData({ abi: quoterAbi, functionName: 'quoteExactInputSingle', args: [{ poolKey: { ...key }, zeroForOne, exactAmount: amount, hookData: '0x' }] })
  const r = await pub.call({ to: ADDR.v4Quoter, data })
  return decodeFunctionResult({ abi: quoterAbi, functionName: 'quoteExactInputSingle', data: r.data! })[0] as bigint
}
const sendTx = async (tx: { to: Address; data: Hex; value: bigint }) => {
  const hash = await traderWallet.sendTransaction({ to: tx.to, data: tx.data, value: tx.value })
  return pub.waitForTransactionReceipt({ hash })
}
/** Lets the trader pay in stablecoin through Permit2. */
async function approveTrader() {
  await traderWallet.writeContract({ address: ADDR.stable, abi: erc20Abi, functionName: 'approve', args: [ADDR.permit2, 2n ** 255n] })
  await traderWallet.writeContract({ address: ADDR.permit2, abi: permit2Abi, functionName: 'approve', args: [ADDR.stable, ADDR.universalRouter, (1n << 160n) - 1n, 2 ** 48 - 1] })
}
async function finish() {
  section('Result')
  const view = amm.view()
  console.log(`  quotes posted ${view.pushes} · gas ${usd(view.gasUsd)} · fills ${view.fills} · P&L vs holding ${usd(view.pnlUsd)}`)
  await amm.stop()
  proxy.close()
  rmSync(dataDir, { recursive: true, force: true })
  console.log(`\n${passed} passed, ${failed} failed`)
  process.exit(failed ? 1 : 0)
}

// ------------------------------------------------------------------ run

console.log(`Rehearsal on a fork of ${NET.name} at ${FORK} (block ${BigInt(await fork('eth_blockNumber'))})`)
console.log(`throwaway treasury ${treasury!.address}, data in ${dataDir}`)
const trader = privateKeyToAccount(generatePrivateKey())
await fork('hardhat_setBalance', [trader.address, toHex(100n * 10n ** 18n)])
await giveStable(trader.address, 50_000)
const traderWallet = createWalletClient({ account: trader, chain: chainDef, transport: http(RPC) })
const op = operatorAccount()!
let hookAddr: Address = '0x0000000000000000000000000000000000000000'
let amm: InstanceType<typeof PropAmm>

if (TAKER) {
  section('T1. The prop AMM activates as in production')
  amm = new PropAmm()
  await amm.start()
  await until('has a fair price', () => amm.fair() > 0)
  const fairT = amm.fair()
  await fork('hardhat_setBalance', [treasury!.address, toHex(BigInt(Math.ceil((3 * PROP.autoFundUsd) / fairT + 1)) * 10n ** 18n)])
  await until('deployed and funded', () => amm.upgrade, 120_000)
  hookAddr = amm.hook!
  await amm.stop()
  amm = new PropAmm()
  await amm.start()
  await until('the prop AMM is quoting live', () => amm.status === 'quoting', 60_000)

  section('T2. The taker sets up: the hook\'s coins come back, the coin is wrapped, the router approved')
  const taker = new Taker(() => amm)
  await taker.start()
  const tv = () => taker.view()! as any
  await until('watching the pool, its basis to Binance measured', () => tv().status === 'watching' && tv().fair > 0, 120_000)
  console.log(`       pool ${tv().pool?.address} · ${tv().status} ${tv().reason} ${tv().error ?? ''}`)
  const [h0, h1] = (await hookRead('inventory')) as [bigint, bigint]
  check('the hook is empty', h0 === 0n && h1 === 0n)
  await until('the prop AMM halts with nothing to quote', () => amm.status === 'halted')
  const wrapped = Number(await pub.readContract({ address: ADDR.weth, abi: erc20Abi, functionName: 'balanceOf', args: [treasury!.address] })) / 1e18
  check('the treasury holds wrapped coin', wrapped * fairT > 10, `${wrapped.toFixed(4)} W${NET.native} = ${usd(wrapped * fairT)}`)
  const native = Number(await pub.getBalance({ address: treasury!.address })) / 1e18
  check('and keeps its gas reserve in the native coin', native >= CONFIG.gasReserveEth, `${native.toFixed(4)} ${NET.native}`)
  console.log(`       pool ${usd(tv().poolMid)} · fair ${usd(tv().fair)} · ${tv().devBps.toFixed(1)} bp`)

  // A trader moves the pool by a share of its price, sized from its liquidity.
  const v3 = parseAbi(['function slot0() view returns (uint160, int24, uint16, uint16, uint16, uint8, bool)', 'function liquidity() view returns (uint128)'])
  const poolAddr = tv().pool.address as Address
  await traderWallet.writeContract({ address: ADDR.weth, abi: erc20Abi, functionName: 'approve', args: [ADDR.permit2, 2n ** 255n] })
  await traderWallet.writeContract({ address: ADDR.permit2, abi: permit2Abi, functionName: 'approve', args: [ADDR.weth, ADDR.universalRouter, (1n << 160n) - 1n, 2 ** 48 - 1] })
  await approveTrader()
  const push = async (move: number) => {
    const L = Number(await pub.readContract({ address: poolAddr, abi: v3, functionName: 'liquidity' }))
    const mid = tv().poolMid
    const sraw = Math.sqrt(mid * 10 ** (D1 - 18))
    const up = move > 0
    // stablecoin in raises sqrt(price) by in/L; coin in raises 1/sqrt(price) by in/L
    const amountIn = up ? BigInt(Math.round((L * sraw * (Math.sqrt(1 + move) - 1)) / (1 - PROP.takerPoolFee / 1e6))) : BigInt(Math.round((L * (1 / (sraw * Math.sqrt(1 + move)) - 1 / sraw)) / (1 - PROP.takerPoolFee / 1e6)))
    if (!up) await traderWallet.writeContract({ address: ADDR.weth, abi: parseAbi(['function deposit() payable']), functionName: 'deposit', value: amountIn })
    const tx = up ? v3SwapTx(ADDR.stable, ADDR.weth, PROP.takerPoolFee, amountIn, 0n, trader.address) : v3SwapTx(ADDR.weth, ADDR.stable, PROP.takerPoolFee, amountIn, 0n, trader.address)
    const rc = await sendTx(tx)
    const spent = up ? Number(amountIn) / 10 ** D1 : (Number(amountIn) / 1e18) * fairT
    check(`trader ${up ? 'buys' : 'sells'} ${usd(spent)} in the v3 pool (Universal Router V3_SWAP_EXACT_IN)`, rc.status === 'success', `moves it ${(move * 100).toFixed(2)}%`)
  }

  section('T3. A trader pushes the pool up: the taker sells into it')
  const n0 = tv().trades
  await push(0.006)
  await until('the taker sells within seconds', () => tv().trades > n0 && tv().recent[0]?.side === 'sell', 20_000)
  await sleep(4_000)
  const sells = tv().recent.filter((t: any) => t.side === 'sell')
  for (const t of sells.slice(0, 4)) console.log(`       sold ${t.native.toFixed(4)} at ${usd(t.price)} vs fair ${usd(t.fair)}: ${t.profitUsd >= 0 ? '+' : ''}$${t.profitUsd.toFixed(4)} (gas $${t.gasUsd.toFixed(4)})`)
  check('every sale above fair after gas', sells.every((t: any) => t.profitUsd >= 0))
  check('each within the size cap', sells.every((t: any) => t.usd <= PROP.takerMaxTradeUsd * 1.01))
  console.log(`       pool now ${tv().devBps.toFixed(1)} bp from fair`)

  section('T4. A trader pushes the pool down: the taker buys back')
  const n1 = tv().trades
  await push(-0.012)
  await until('the taker buys within seconds', () => tv().trades > n1 && tv().recent[0]?.side === 'buy', 20_000)
  await sleep(4_000)
  const buys = tv().recent.filter((t: any) => t.side === 'buy')
  for (const t of buys.slice(0, 4)) console.log(`       bought ${t.native.toFixed(4)} at ${usd(t.price)} vs fair ${usd(t.fair)}: ${t.profitUsd >= 0 ? '+' : ''}$${t.profitUsd.toFixed(4)} (gas $${t.gasUsd.toFixed(4)})`)
  check('every purchase below fair after gas', buys.every((t: any) => t.profitUsd >= 0))
  console.log(`       ${tv().trades} trades · ${usd(tv().volumeUsd)} volume · profit at trade time $${tv().profitUsd.toFixed(4)} · gas $${tv().gasUsd.toFixed(4)} · vs holding $${tv().pnlUsd.toFixed(4)}`)
  // A trade the trader's next swap beats to the block reverts on its minimum output: only gas is lost.
  check('ahead of holding after gas', tv().pnlUsd > 0, `$${tv().pnlUsd.toFixed(4)}, ${tv().reverts} reverted on the floor`)

  section('T5. Loss limit')
  const keep = PROP.takerMaxLossUsd
  ;(PROP as any).takerMaxLossUsd = -1000
  await until('halts past the loss limit', () => tv().status === 'halted' && /against holding|valued where the pool settled/.test(tv().reason), 5_000)
  ;(PROP as any).takerMaxLossUsd = keep
  await until('and resumes under it', () => tv().status === 'watching', 5_000)
  await taker.stop()
  await finish()
}

if (AUTO) {
  const cap = PROP.autoFundUsd
  const oneSided = CHAIN === 'robinhood' // that treasury holds no stablecoin today
  const hookItem = () => amm.view().readiness.find((r: { label: string }) => r.label === 'Hook deployed')
  const sizes = () => hookRead('sizes') as Promise<[bigint, bigint]>

  section(`A1. Start in live mode with no hook and an empty treasury (auto-funding cap ${usd(cap)} a side)`)
  amm = new PropAmm()
  await amm.start()
  check('falls back to shadow', amm.mode === 'shadow')
  check('waiting for the automatic deploy is not an error', !amm.view().error, amm.view().error ?? '')
  await until('has a fair price', () => amm.fair() > 0)
  await until('the checklist says it waits for funds', () => /waiting for funds/.test(hookItem()?.detail ?? ''), 40_000)
  console.log(`       ${hookItem()?.detail}`)

  section(`A2. Coins arrive: it deploys and funds the hook by itself${oneSided ? ' (coin only, like the live treasury)' : ''}`)
  const fairA = amm.fair()
  await fork('hardhat_setBalance', [treasury!.address, toHex(BigInt(Math.ceil((3 * cap) / fairA + 1)) * 10n ** 18n)])
  if (!oneSided) await giveStable(treasury!.address, 3 * cap)
  await until('deployed, funded and ready to go live', () => amm.upgrade, 120_000)
  hookAddr = amm.hook!
  check('the hook has code', ((await pub.getCode({ address: hookAddr })) ?? '0x').length > 2, hookAddr)
  check('owner is the treasury', ((await hookRead('owner')) as string).toLowerCase() === treasury!.address.toLowerCase())
  const lim = (await hookRead('limits')) as [number, number, number, bigint, bigint]
  check(`quotes live ${PROP.autoMaxAgeSec} s on the hook`, Number(lim[0]) === PROP.autoMaxAgeSec, `${lim[0]} s`)
  const [a0, a1] = (await hookRead('inventory')) as [bigint, bigint]
  const heldNative = (Number(a0) / 1e18) * amm.fair()
  check(`coin capped at ${usd(cap)}`, Math.abs(heldNative - cap) < cap * 0.01, usd(heldNative))
  check(oneSided ? 'no stablecoin to move' : `stablecoin capped at ${usd(cap)}`, Math.abs(Number(a1) / 10 ** D1 - (oneSided ? 0 : cap)) < 0.01, usd(Number(a1) / 10 ** D1))
  check('operator has gas', (Number(await pub.getBalance({ address: op.address })) / 1e18) * amm.fair() > PROP.operatorGasUsd * 0.9)
  const left = Number(await pub.getBalance({ address: treasury!.address })) / 1e18
  check('the treasury keeps its gas reserve', left >= CONFIG.gasReserveEth, `${left.toFixed(4)} ${NET.native} left`)

  section('A3. The worker restarts the quoter live')
  await amm.stop()
  amm = new PropAmm()
  await amm.start()
  check('live mode', amm.mode === 'live', amm.view().error ?? '')
  await until('quoting', () => amm.status === 'quoting', 60_000)
  await until('a quote is on the hook', async () => (await sizes())[1] > 0n)
  const [b0, s0] = await sizes()
  check(oneSided ? 'ask only, with no stablecoin to buy with' : 'both sides posted', oneSided ? b0 === 0n && s0 > 0n : b0 > 0n && s0 > 0n, `${usd((Number(b0) / 1e18) * amm.fair())} / ${usd((Number(s0) / 1e18) * amm.fair())}`)
  const book = amm.view().start.totalUsd
  const want = Math.min(PROP.maxLossUsd, Math.max(1, (book * PROP.maxLossPct) / 100))
  check(`24-hour loss limit is ${PROP.maxLossPct}% of the book, at most ${usd(PROP.maxLossUsd)}`, Math.abs(amm.view().config.maxLossUsd - want) < 0.01, `${usd(amm.view().config.maxLossUsd)} of ${usd(book)}`)

  section('A4. Test trades: the treasury buys and sells $1 with its hook through the Universal Router')
  const testItem = () => amm.view().readiness.find((r: { label: string }) => r.label.startsWith('Test trades'))
  await until('bought from the ask and sold to the bid', () => !!testItem()?.ok, 150_000)
  console.log(`       ${testItem()?.detail}`)
  await until('both booked as test fills', () => amm.view().recent.filter((f: { test?: boolean }) => f.test).length === 2)
  const [t0, t1] = (await hookRead('inventory')) as [bigint, bigint]
  check('the hook gained the spread', (Number(t0) / 1e18) * amm.fair() + Number(t1) / 10 ** D1 >= book - 0.05, usd((Number(t0) / 1e18) * amm.fair() + Number(t1) / 10 ** D1))

  section('A5. A trader buys from the posted ask')
  const KEY = poolKey(hookAddr, ADDR.stable)
  await approveTrader()
  const buyIn = BigInt(2 * 10 ** D1)
  const out = await quoteOut(KEY, false, buyIn)
  const rc = await sendTx(swapTx(KEY, false, buyIn, (out * 99n) / 100n))
  check('trader buys with $2', rc.status === 'success', `got ${usd((Number(out) / 1e18) * amm.fair())} of the coin`)
  await until('the fill is booked at our ask', () => amm.view().recent.some((f: { ref: string; side: string; price: number; test?: boolean }) => f.ref === rc.transactionHash && f.side === 'buy' && !f.test && f.price > amm.fair()))

  section('A6. Emptied by hand, it is never refilled')
  const w = await admin(amm, 'propammWithdraw', { send: true })
  check('withdrawn', w.sent === true, w.plan.map((p: any) => p.step).join(', '))
  await until('the quoter halts with no inventory', () => amm.status === 'halted' && /no inventory/.test(amm.reason))
  await amm.stop()
  amm = new PropAmm()
  await amm.start()
  check('restarts live on the same hook', amm.mode === 'live' && amm.hook?.toLowerCase() === hookAddr.toLowerCase())
  await sleep(25_000)
  const [e0, e1] = (await hookRead('inventory')) as [bigint, bigint]
  check('the hook stays empty', e0 === 0n && e1 === 0n)
  check('and the quoter stays halted', amm.status === 'halted' && /no inventory/.test(amm.reason), amm.reason)
  await finish()
}

await fork('hardhat_setBalance', [treasury!.address, toHex(100n * 10n ** 18n)])
await giveStable(treasury!.address, 50_000)

section('1. Start in live mode with no hook')
amm = new PropAmm()
await amm.start()
check('falls back to shadow', amm.mode === 'shadow')
check('and says why', /needs a deployed hook/.test(amm.view().error ?? ''), amm.view().error ?? '')
await until('has a fair price', () => amm.fair() > 0)
const fair0 = amm.fair()
console.log(`       fair ${usd(fair0)} · operator ${op.address} (derived from the treasury key)`)

section('2. Deploy')
const plan = await admin(amm, 'propammDeploy')
check('simulated first, nothing sent', plan.sent === false && plan.plan.length === 3, plan.plan.map((p: any) => `${p.step} ${p.gas}`).join(', '))
const dep = await admin(amm, 'propammDeploy', { send: true })
hookAddr = dep.hook
check('deployed', dep.sent === true && ((await pub.getCode({ address: hookAddr })) ?? '0x').length > 2, hookAddr)
check('owner is the treasury', ((await hookRead('owner')) as string).toLowerCase() === treasury!.address.toLowerCase())
check('operator is the derived key', ((await hookRead('operator')) as string).toLowerCase() === op.address.toLowerCase())
check('pool opened through the hook', (await hookRead('initialized')) === true)
await expectThrow('a second deploy is refused', () => admin(amm, 'propammDeploy', { send: true }), 'already deployed')

section('3. Fund')
const nativeUsd = 1_000
const stableUsd = 1_000
const fund = await admin(amm, 'propammFund', { nativeUsd, stableUsd, gasUsd: 1, send: true })
check('funding sent', fund.sent === true, fund.plan.map((p: any) => p.step).join(', '))
const [i0, i1] = (await hookRead('inventory')) as [bigint, bigint]
check('hook holds the coin', Math.abs((Number(i0) / 1e18) * amm.fair() - nativeUsd) < nativeUsd * 0.005, usd((Number(i0) / 1e18) * amm.fair()))
check('hook holds the stablecoin', Math.abs(Number(i1) / 10 ** D1 - stableUsd) < 0.01, usd(Number(i1) / 10 ** D1))
check('operator has gas', (Number(await pub.getBalance({ address: op.address })) / 1e18) * fair0 > 0.9)
await amm.stop()

section('4. Quote live')
amm = new PropAmm()
await amm.start()
check('live mode', amm.mode === 'live', amm.view().error ?? '')
await until('quoting', () => amm.status === 'quoting', 60_000)
await until('a quote is on the hook', async () => {
  const q = (await hookRead('quote')) as [bigint, number, number, number]
  return q[0] > 0n && Date.now() / 1000 - q[1] < 10
})
const q = (await hookRead('quote')) as [bigint, number, number, number]
const qMid = priceX96ToUsd(q[0], 18, D1)
check('quoted near fair', Math.abs(qMid / amm.fair() - 1) < 0.002, `${usd(qMid)} vs ${usd(amm.fair())}, bid -${q[2]} bp / ask +${q[3]} bp`)
const [bidLeft, askLeft] = (await hookRead('sizes')) as [bigint, bigint]
check('sizes posted', bidLeft > 0n && askLeft > 0n, `${usd((Number(bidLeft) / 1e18) * qMid)} / ${usd((Number(askLeft) / 1e18) * qMid)}`)

section('5. Trade through the Universal Router')
const KEY = poolKey(hookAddr, ADDR.stable)
const fills0 = amm.view().fills
const sellIn = BigInt(Math.round((100 / amm.fair()) * 1e9)) * 10n ** 9n
const sellOut = await quoteOut(KEY, true, sellIn)
const rc1 = await sendTx(swapTx(KEY, true, sellIn, (sellOut * 99n) / 100n))
check('trader sells $100 of the coin', rc1.status === 'success', `got ${usd(Number(sellOut) / 10 ** D1)} · gas ${rc1.gasUsed}`)
await approveTrader()
const buyIn = BigInt(100 * 10 ** D1)
const buyOut = await quoteOut(KEY, false, buyIn)
const rc2 = await sendTx(swapTx(KEY, false, buyIn, (buyOut * 99n) / 100n))
check('trader buys with $100', rc2.status === 'success', `got ${usd((Number(buyOut) / 1e18) * amm.fair())} of the coin · gas ${rc2.gasUsed}`)
await until('the quoter books both fills from the hook events', () => amm.view().fills === fills0 + 2)
const [f2, f1] = amm.view().recent
check('the sale is booked as a sale at our bid', f1.side === 'sell' && f1.price < amm.fair(), `${usd(f1.usd)} at ${usd(f1.price)}`)
check('the purchase is booked as a purchase at our ask', f2.side === 'buy' && f2.price > amm.fair(), `${usd(f2.usd)} at ${usd(f2.price)}`)
check('edge at fill is positive', amm.view().edgeUsd > 0, usd(amm.view().edgeUsd))
await until('inventory matches the hook (read again within a flow pass)', async () => {
  const [n1, s1] = (await hookRead('inventory')) as [bigint, bigint]
  const v = amm.view()
  return Math.abs(v.inventory.native - Number(n1) / 1e18) < 1e-12 && Math.abs(v.inventory.stable - Number(s1) / 10 ** D1) < 1e-6
}, 10_000)
await expectThrow('a trade larger than the posted size reverts', async () => {
  const big = BigInt(Math.round((PROP.sizeUsd * 3) / amm.fair())) * 10n ** 18n
  await pub.call({ account: trader.address, to: ADDR.universalRouter, data: swapTx(KEY, true, big, 0n).data, value: big })
}, 'SizeExceeded')

section('6. Price jump: pull the quote, wait it out, post the new price')
PROP.maxDeviationPct = 10
const realFair = amm.fair.bind(amm)
let factor = 1.03
amm.fair = () => realFair() * factor
await until('the quote is cancelled', async () => {
  const [b, a] = (await hookRead('sizes')) as [bigint, bigint]
  return b === 0n && a === 0n
}, 15_000)
await until('a quote 3% higher is posted once the old one expired', async () => {
  const [p] = (await hookRead('quote')) as [bigint]
  const [b] = (await hookRead('sizes')) as [bigint]
  return b > 0n && Math.abs(priceX96ToUsd(p, 18, D1) / realFair() / factor - 1) < 0.003
}, 45_000)
check('no quote reverted on the way', !/reverted/.test(amm.view().error ?? ''), amm.view().error ?? '')
factor = 1
await until('and back down after the next wait', async () => {
  const [p] = (await hookRead('quote')) as [bigint]
  const [b] = (await hookRead('sizes')) as [bigint]
  return b > 0n && Math.abs(priceX96ToUsd(p, 18, D1) / realFair() - 1) < 0.003
}, 45_000)
PROP.maxDeviationPct = 1.5

section('7. Pause')
await admin(amm, 'propammPause', { send: true })
await until('the quoter halts', () => amm.status === 'halted' && /paused/.test(amm.reason))
await expectThrow('a trade on a paused hook reverts', () => pub.call({ account: trader.address, to: ADDR.universalRouter, data: swapTx(KEY, true, sellIn, 0n).data, value: sellIn }), 'IsPaused')
await admin(amm, 'propammUnpause', { send: true })
await until('quoting again after unpause', () => amm.status === 'quoting')

section('8. Restart with no stored files (a redeploy without a volume)')
await amm.stop()
const [sb, sa] = (await hookRead('sizes')) as [bigint, bigint]
check('stopping pulls the quote', sb === 0n && sa === 0n)
rmSync(dataDir, { recursive: true, force: true })
amm = new PropAmm()
await amm.start()
check('finds the hook again and runs live', amm.mode === 'live' && amm.hook?.toLowerCase() === hookAddr.toLowerCase(), amm.hook ?? amm.view().error ?? '')
await until('quoting again', () => amm.status === 'quoting', 60_000)
await until('posting again', async () => ((await hookRead('sizes')) as [bigint])[0] > 0n)

section('9. Operator gas top-up')
await fork('hardhat_setBalance', [op.address, toHex(10n ** 12n)])
await until('the treasury refills the operator', async () => (Number(await pub.getBalance({ address: op.address })) / 1e18) * amm.fair() > PROP.operatorGasUsd * 0.9, 40_000)

section('10. Revert breaker')
const send = (amm as any).send.bind(amm)
for (let i = 0; i < 3; i++) await send('setQuote', [1n, 50, 50, 0n, 0n]) // far below the band: reverts
await until('three reverted quotes pause posting', () => amm.status === 'halted' && /reverted/.test(amm.reason), 20_000)
await until('posting resumes after the pause', () => amm.status === 'quoting', 75_000)

section('11. Withdraw everything')
const before = await stableOf(treasury!.address)
const w = await admin(amm, 'propammWithdraw', { send: true })
check('withdrawn', w.sent === true, w.plan.map((p: any) => p.step).join(', '))
const [n2, s2] = (await hookRead('inventory')) as [bigint, bigint]
check('the hook is empty', n2 === 0n && s2 === 0n)
check('the stablecoin came back to the treasury', (await stableOf(treasury!.address)) > before)
await until('the quoter halts with no inventory', () => amm.status === 'halted' && /no inventory/.test(amm.reason))

await finish()
