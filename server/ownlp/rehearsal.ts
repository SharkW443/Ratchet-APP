// Agent-managed own liquidity rehearsal on a local fork of Robinhood Chain: the real modules
// (ownlp/manager.ts, venues.ts, route.ts; the prop AMM's quoter and admin; the agent's propProfit
// booking), live, with a fresh treasury key and fresh coins. Nothing here touches mainnet: every write
// goes to the fork, and the Safe's proposal is run there by its owners' impersonated accounts.
//
// Steps (each prints PASS or FAIL per check, then the step's result and the treasury's gas in dollars at
// Robinhood Chain's 0.02 gwei):
//    1. paper while nothing is approved; a live open is refused until the owners approve (ownLpApprove)
//    2. the owners' entry rule: the plan shows the entry swap's cost and its cap (the pool's fee + 0.3%);
//       an entry swap pushed past the cap while in flight reverts and nothing enters, where a 1% slippage
//       alone would have let it in; then USDG/PLTR opens live with $150, its entry swap through the PLTR
//       v3 0.3% pool
//    3. a trader's swaps: the position's marks and fees, checked against the pool's own numbers
//    4. fees past $2 are collected, changed into ETH and booked for the burn (propProfit, source ownLp)
//    5. pushed out of range; 13 h later (time warp) the G2 guard refuses a re-centre that would not pay
//    6. with fees that pay for it, the re-centre goes ahead, one-sided, with no swap
//    7. 24 h out of range (time warp): paused, the range withdrawn to coins; not back in before 24 h
//    8. after 24 h paused, with the volume floor and the guard passing: back in, centred
//    9. a thin day pauses it; the owners' resume, pause and resume
//   10. PLTR falls until the position is worth 15% under its deposit: the stop closes it to USDG and
//       withdraws the approval
//   11. approved again: opened and closed by an owner; then the -5% against holding stop
//   12. a pool someone created first at another price is refused, nothing sent
//   13. a NEW hookless v4 pool at a missing tier (USDG/PLTR 0.5%, added by the owners): an owner entry
//       asking for a 1% entry allowance is held to 0.3%; refused while its reference and the v3 pool
//       disagree by more than 3%; created with initializePool + mint, swapped through with the Universal
//       Router; its close finds the v3 route pushed off the market and waits with the coins (no sale),
//       then sells once the pools line up. A pool whose reference moves more than 3% while its creation
//       is in flight (USDG/PLTR 0.25%) has its range taken out at once
//   14. the $RATCHET pools the owners asked for: ETH/RATCHET created one-sided, swapped, fees burned,
//       closed with no $RATCHET sold; RATCHET/USDG created two-sided; a restart keeps the book
//   15. OWNLP_MODE paper and off refuse live opens
//   16. an entry swap whose receipt the node loses: the open is held as in flight (no second open, kept
//       through a restart); once the receipt is in, the next round books the swap from the chain and
//       closes the cut-short open back to dollars
//   17. a paused live position (an owner's pause) as PLTR falls: with the agent not live it is only
//       marked (nothing sent, one alert); with OWNLP_MODE=paper its stop still closes it to USDG
//   18. Robinhood Chain's quoter and pool arbitrage are off with no setting at all (a lost setting): the
//       quoter posts nothing, the hook's coins stay counted, a shared setting cannot turn them on, only
//       the chain's own can; the Elysium prop AMM and pool arbitrage settings are unchanged
//   19. propammWithdraw with pauseFirst: one Safe proposal, run on the fork through the Safe by two of its
//       owners; the hook ends paused and empty, its coins at the treasury
//
//   1. start a fork:  anvil --fork-url https://rpc.mainnet.chain.robinhood.com --fork-header "user-agent: curl/8.5.0" \
//                       --port 8622 --base-fee 20072000 --gas-price 20072000
//   2. FORK_URL=http://127.0.0.1:8622 npm run ownlp-rehearsal      (PROXY_PORT picks the local proxy's port)
import { execFileSync } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { concat, createWalletClient, decodeEventLog, decodeFunctionData, encodeEventTopics, encodeFunctionData, http, pad, parseAbi, parseTransaction, toHex, type Address, type Hex } from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'

const FORK = process.env.FORK_URL || 'http://127.0.0.1:8622'
const ROOT = fileURLToPath(new URL('../..', import.meta.url))
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const RH_GAS_WEI = 20_072_000n // Robinhood Chain's gas price (0.02 gwei)
const RH_GAS = toHex(RH_GAS_WEI)
const H = 3_600_000
const DAY = 24 * H
/** The prop AMM hook on Robinhood Chain, owned by the Safe. */
const HOOK = '0x66Cb3e1a47DE2A9fab3A913C3E0A3649f194E888' as Address

let id = 0
async function fork(method: string, params: unknown[] = []): Promise<any> {
  const r = await fetch(FORK, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) })
  const j = (await r.json()) as { result?: unknown; error?: { message: string; data?: unknown } }
  if (j.error) throw Object.assign(new Error(j.error.message), { data: j.error.data })
  return j.result
}
async function receipt(hash: string) {
  for (let i = 0; i < 400; i++) {
    const rc = await fork('eth_getTransactionReceipt', [hash])
    if (rc) return rc
    await sleep(50)
  }
  throw new Error(`no receipt for ${hash}`)
}
// The fork has no eth_simulateV1 the module can rely on: run each batch on a snapshot and revert it.
// Like eth_simulateV1 with validation off, a sender short of gas money (the Safe) gets it for the batch.
async function simulateV1(params: any[]) {
  const [{ blockStateCalls }] = params
  const snap = await fork('evm_snapshot')
  try {
    const out = []
    for (const b of blockStateCalls) {
      for (const [a, o] of Object.entries((b.stateOverrides ?? {}) as Record<string, { balance?: string }>)) if (o.balance) await fork('anvil_setBalance', [a, o.balance])
      const calls = []
      for (const c of b.calls) {
        await fork('anvil_impersonateAccount', [c.from])
        const tx = { from: c.from, to: c.to, data: c.data ?? '0x', value: c.value ?? '0x0', gas: '0x989680', gasPrice: RH_GAS }
        const need = 10_000_000n * RH_GAS_WEI + BigInt(tx.value)
        const bal = BigInt(await fork('eth_getBalance', [c.from, 'latest']))
        if (bal < need) await fork('anvil_setBalance', [c.from, toHex(need)])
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
let lock: Promise<unknown> = Promise.resolve()
// A node that loses a receipt: once armed, the next transaction that is not an approval lands on the fork
// but its receipt is refused until lost.on is cleared. The module's clock jumps past the 3-minute
// receipt wait at the first refusal, so the send gives up at once (the test then moves the fork's clock too).
const lost = { armed: false, on: false, hash: '', jumped: false }
const APPROVALS = new Set(['0x095ea7b3', '0x87517c45']) // ERC-20 approve, Permit2 approve
// A trade that lands just before ours: once set, the next transaction that is not an approval waits
// while `front.run` moves a pool (a trader's swaps, sent through this proxy), then goes out.
const front: { run: null | (() => Promise<unknown>) } = { run: null }
async function handle(req: { id: unknown; method: string; params?: unknown[] }) {
  if (req.method === 'eth_sendRawTransaction' && front.run) {
    const tx = parseTransaction(String(req.params?.[0]) as Hex)
    if (!APPROVALS.has(String(tx.data ?? '0x').slice(0, 10))) {
      const run = front.run
      front.run = null
      await run()
    }
  }
  if (req.method === 'eth_sendRawTransaction' && lost.armed) {
    const tx = parseTransaction(String(req.params?.[0]) as Hex)
    if (!APPROVALS.has(String(tx.data ?? '0x').slice(0, 10))) {
      lost.armed = false
      await lock
      const r = (await (await fetch(FORK, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(req) })).json()) as { result?: string }
      if (r.result) {
        lost.hash = r.result.toLowerCase()
        lost.on = true
      }
      return r
    }
  }
  if (req.method === 'eth_getTransactionReceipt' && lost.on && String(req.params?.[0]).toLowerCase() === lost.hash) {
    if (!lost.jumped) {
      lost.jumped = true
      warpMs += 4 * 60_000
    }
    return { jsonrpc: '2.0', id: req.id, error: { code: -32000, message: 'rehearsal: the node lost this receipt' } }
  }
  if (req.method === 'eth_simulateV1') {
    const run = lock.then(() => simulateV1(req.params ?? []))
    lock = run.catch(() => {})
    try {
      return { jsonrpc: '2.0', id: req.id, result: await run }
    } catch (e) {
      return { jsonrpc: '2.0', id: req.id, error: { code: -32000, message: (e as Error).message } }
    }
  }
  // Robinhood Chain charges no priority fee; the fork's default (1 gwei) would make gas 50x dearer
  if (req.method === 'eth_maxPriorityFeePerGas') return { jsonrpc: '2.0', id: req.id, result: '0x0' }
  if (req.method === 'eth_gasPrice') return { jsonrpc: '2.0', id: req.id, result: RH_GAS }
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
await new Promise<void>((r) => proxy.listen(Number(process.env.PROXY_PORT) || 0, '127.0.0.1', r))
const RPC = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`

// The module's clock: a time warp moves it and the fork's clock together, so the rules see the hours
// pass and every deadline and Permit2 expiry the module writes still agrees with the chain.
const realNow = Date.now.bind(Date)
let warpMs = 0
Date.now = () => realNow() + warpMs
async function warp(hours: number) {
  warpMs += hours * H
  await fork('evm_increaseTime', [Math.round(hours * 3600)])
  await fork('evm_mine', [])
  console.log(`  (time warp: ${hours} h on the module's clock and the fork's)`)
}

// ------------------------------------------------------------------ the module, pointed at the fork

const treasuryKey = generatePrivateKey()
const dataDir = mkdtempSync(join(tmpdir(), 'ownlp-rehearsal-'))
Object.assign(process.env, {
  CHAIN: 'robinhood',
  RPC_URL: RPC,
  RPC_URL_ROBINHOOD: RPC,
  RPC_RPS: '200',
  TREASURY_PRIVATE_KEY: treasuryKey,
  TREASURY_ADDRESS: '',
  DATA_DIR: dataDir,
  AGENT_MODE: 'live',
  OWNLP_MODE: 'live',
  // Phase 1: the Robinhood quoter is off (the code's default there, no setting needed); the hook stays
  // deployed with its coins parked in it
  PROPAMM_HOOK: HOOK,
  PROPAMM_TAKER: 'off',
  DOLLAR_PICKS: 'off',
  ANTHROPIC_API_KEY: '',
})
for (const k of ['TREASURY_PRIVATE_KEY_ROBINHOOD', 'TREASURY_ADDRESS_ROBINHOOD', 'AGENT_MODE_ROBINHOOD', 'OWNLP_MODE_ROBINHOOD', 'RPC_URL_ROBINHOOD_BACKUP', 'OWNLP_MAX_TOTAL_PCT', 'PROPAMM_MODE', 'PROPAMM_MODE_ROBINHOOD', 'PROPAMM_HOOK_ROBINHOOD', 'PROPAMM_OPERATOR_KEY', 'PROPAMM_OPERATOR_KEY_ROBINHOOD', 'PROPAMM_TAKER_ROBINHOOD']) delete process.env[k]
const { ADDR, DEAD, ETH, chainDef, erc20Abi, positionManagerAbi, pub } = await import('../agent/chain.ts')
const { swapTx, approvalTxs, poolId } = await import('../agent/v4.ts')
const { agent, maybeBookPropProfit, reconcile, setOtherNfts, setPropBooks } = await import('../agent/agent.ts')
const { profitDue } = await import('../agent/propProfit.ts')
const { amountsFor } = await import('../agent/math.ts')
const { OwnLp } = await import('./manager.ts')
const { blockLive } = await import('../agent/trader.ts')
const { g2 } = await import('./rules.ts')
const { quoteLeg, v3SwapTx, venuesOf } = await import('./route.ts')
const { hopPrice, poolOf, rawPrice, readPool, sqrtPriceX96Of, v3PoolAddress } = await import('./venues.ts')
const { RATCHET_TOKEN } = await import('./entries.ts')
const { PROP } = await import('../propamm/config.ts')
const { PropAmm } = await import('../propamm/quoter.ts')
const { propammAdmin } = await import('../propamm/admin.ts')
const { hookAbi } = await import('../propamm/hook.ts')
const { SAFE_ADDRESS, safeAbi } = await import('../../src/lib/safe.ts')
type Lp = InstanceType<typeof OwnLp>
const treasury = privateKeyToAccount(treasuryKey)
const me = treasury.address
const USDG = ADDR.stable as Address
const PLTR = '0x894e1ec2d74ffe5aef8dc8a9e84686accb964f2a' as Address
const RATCHET = RATCHET_TOKEN as Address
const ZERO = '0x0000000000000000000000000000000000000000' as Address

// ------------------------------------------------------------------ checks, steps and their gas

interface StepRec { n: number; name: string; pass: number; fail: number; txs: number; gas: bigint; usd: number }
const steps: StepRec[] = []
let cur: StepRec | null = null
let curFrom = 0n
let curPayers = new Set<string>()
let ethUsd = 0
let total = { pass: 0, fail: 0 }
const check = (ok: boolean, label: string) => {
  if (cur) ok ? cur.pass++ : cur.fail++
  ok ? total.pass++ : total.fail++
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}`)
  return ok
}
const refused = async (f: () => Promise<unknown>, re: RegExp, label: string) => {
  try {
    await f()
    check(false, `${label}: it was not refused`)
  } catch (e) {
    check(re.test((e as Error).message), `${label} (${(e as Error).message})`)
  }
}
/** Gas the step's payers spent in the blocks mined since it began (a reverted snapshot leaves none). */
async function gasSince(from: bigint, who: Set<string>) {
  const to = BigInt(await fork('eth_blockNumber'))
  let gas = 0n
  let n = 0
  for (let b = from + 1n; b <= to; b++) {
    const blk = await fork('eth_getBlockByNumber', [toHex(b), true])
    for (const tx of blk?.transactions ?? []) {
      if (!who.has(String(tx.from).toLowerCase())) continue
      gas += BigInt((await fork('eth_getTransactionReceipt', [tx.hash])).gasUsed)
      n++
    }
  }
  return { gas, n, usd: (Number(gas * RH_GAS_WEI) / 1e18) * ethUsd }
}
async function endStep() {
  if (!cur) return
  const g = await gasSince(curFrom, curPayers)
  Object.assign(cur, { txs: g.n, gas: g.gas, usd: g.usd })
  console.log(`--- Step ${cur.n} ${cur.fail ? 'FAIL' : 'PASS'}: ${cur.name} (${cur.pass} of ${cur.pass + cur.fail} checks; gas $${g.usd.toFixed(4)} for ${g.n} transactions, ${g.gas} gas)`)
  steps.push(cur)
  cur = null
}
async function step(name: string, payers: string[] = [me]) {
  await endStep()
  cur = { n: steps.length + 1, name, pass: 0, fail: 0, txs: 0, gas: 0n, usd: 0 }
  curFrom = BigInt(await fork('eth_blockNumber'))
  curPayers = new Set(payers.map((a) => a.toLowerCase()))
  console.log(`\n=== Step ${cur.n}: ${name}`)
}

const block0 = BigInt(await fork('eth_blockNumber'))
console.log(`Own liquidity rehearsal on a fork of Robinhood Chain at ${FORK} (block ${block0}), through ${RPC}`)

// balances: ETH directly; a token through the storage slot its balanceOf reads
const pad32 = (n: bigint) => '0x' + n.toString(16).padStart(64, '0')
const tok = (t: Address, a: Address) => pub.readContract({ address: t, abi: erc20Abi, functionName: 'balanceOf', args: [a] }) as Promise<bigint>
async function deal(token: Address, who: Address, raw: bigint) {
  const data = encodeFunctionData({ abi: erc20Abi, functionName: 'balanceOf', args: [who] })
  const al = await fork('eth_createAccessList', [{ from: who, to: token, data }, 'latest'])
  for (const e of al.accessList) for (const key of e.storageKeys) {
    const old = await fork('eth_getStorageAt', [e.address, key, 'latest'])
    await fork('anvil_setStorageAt', [e.address, key, pad32(raw)])
    if ((await tok(token, who).catch(() => -1n)) === raw) return
    await fork('anvil_setStorageAt', [e.address, key, old])
  }
  throw new Error(`no balance slot found for ${token}`)
}

const ETH_USDG = poolId({ currency0: ETH, currency1: USDG, fee: 500, tickSpacing: 10, hooks: ETH })
ethUsd = await hopPrice({ venue: 'v4', pool: ETH_USDG, from: ETH, to: USDG, key: { fee: 500, tickSpacing: 10, hooks: ETH } })
agent.s.ethUsd = ethUsd
agent.s.feeEth = '0'
await fork('anvil_setBalance', [me, toHex(5n * 10n ** 17n)]) // 0.5 ETH
await deal(USDG, me, 600n * 10n ** 6n) // $600
const treasuryNow = async () => (Number(await pub.getBalance({ address: me })) / 1e18) * ethUsd + Number(await tok(USDG, me)) / 1e6
console.log(`ETH at $${ethUsd.toFixed(2)}; a fresh treasury ${me} with 0.5 ETH and $600 USDG ($${(await treasuryNow()).toFixed(2)})`)

// an outside trader for the pools' flow; it sends through the same proxy so it never lands inside a simulation
const trader = privateKeyToAccount(generatePrivateKey())
await fork('anvil_setBalance', [trader.address, toHex(100n * 10n ** 18n)])
await deal(USDG, trader.address, 2_000_000n * 10n ** 6n)
await deal(PLTR, trader.address, 30_000n * 10n ** 18n)
const tw = createWalletClient({ account: trader, chain: chainDef, transport: http(RPC) })
const send = async (t: { to: Address; data: Hex; value: bigint }) => {
  // a set gas limit: an estimate would stop at the least gas that does not revert, and PositionManager's
  // initializePool swallows an out-of-gas failure inside it
  const rc = await receipt(await tw.sendTransaction({ to: t.to, data: t.data, value: t.value, gasPrice: BigInt(RH_GAS), gas: 3_000_000n }))
  if (rc.status !== '0x1') throw new Error('trader tx reverted')
  return rc
}
for (const t of [...(await approvalTxs(USDG, trader.address)), ...(await approvalTxs(PLTR, trader.address))]) await send(t)

let lp: Lp = new OwnLp()
let treasuryUsd = await treasuryNow()
lp.setTreasury(() => treasuryUsd)
setOtherNfts(() => lp.v4NftIds())
setPropBooks(() => {
  const b = lp.profitBook()
  return b ? [{ source: 'ownLp' as const, ...b }] : []
})
const v = () => lp.view()!
const book = () => (lp as unknown as { book: { positions: any[]; approvals: Record<string, unknown>; alerts: { text: string }[]; added: any[] } }).book
const rowOf = (entryId: string, paper: boolean) => v().positions.find((p) => p.entryId === entryId && p.paper === paper && p.status !== 'closed')
const posOf = (entryId: string, paper = false) => book().positions.filter((p) => p.entryId === entryId && p.paper === paper && p.status !== 'closed').at(-1)
const lastOf = (entryId: string) => book().positions.filter((p) => p.entryId === entryId && !p.paper).at(-1)
// a brake schedules a round at once; wait for it, then run one more
async function settle() {
  await sleep(50)
  for (let i = 0; (lp as unknown as { running: boolean }).running && i < 2400; i++) await sleep(100)
  await lp.loop()
}
const nonce = () => pub.getTransactionCount({ address: me })
const owner = async (id: bigint) => String(await pub.readContract({ address: ADDR.positionManager as Address, abi: positionManagerAbi, functionName: 'ownerOf', args: [id] }).catch(() => '')).toLowerCase()
const healthy = { volumeUsdPerDay: 400_000, feesUsdPerDay: 5, ilUsdPerDay: 1, gasUsdPerDay: 0.01, netUsdPerDay: 4, net10xLowerUsdPerDay: -0.5 }

const PLTR_ID = 'rh-usdg-pltr'
const pltr = lp.entry(PLTR_ID)!
const pltrPool = poolOf(pltr.pool)
const tick = async () => (await readPool(pltrPool)).tick
const pltrV3 = (await v3PoolAddress(USDG, PLTR, 3000)).toLowerCase() as Address
const v3Pool = poolOf({ venue: 'v3', id: pltrV3, token0: USDG, token1: PLTR, fee: 3000, tickSpacing: 60, d0: 6, d1: 18 })
const v3Tick = async () => (await readPool(v3Pool)).tick
/** Swap through a pool in chunks until its tick passes `target` (up: tick >= target, down: tick <= target).
 *  A chunk that would overshoot by more than `tol` ticks is taken back (evm_revert) and halved, so a thin
 *  pool is moved, not drained past the target. */
async function pushTo(read: () => Promise<number>, swap: (amount: bigint) => { to: Address; data: Hex; value: bigint }, up: boolean, target: number, chunk0: bigint, tol = 150) {
  let chunk = chunk0
  for (let i = 0; i < 240; i++) {
    const t0 = await read()
    const left = up ? target - t0 : t0 - target
    if (left <= 0) return t0
    const snap = await fork('evm_snapshot')
    await send(swap(chunk))
    const t1 = await read()
    const over = up ? t1 - target : target - t1
    if (over > tol && chunk > 1n) {
      await fork('evm_revert', [snap])
      chunk /= 2n
      continue
    }
    if (Math.abs(t1 - t0) < left / 8) chunk *= 2n
  }
  return read()
}
/** Move the PLTR v3 0.3% pool to within `tol` ticks of `target`: PLTR sold into it raises its tick, USDG lowers it. */
async function v3To(target: number, tol = 40) {
  const t = await v3Tick()
  if (t < target - tol) await pushTo(v3Tick, (a) => v3SwapTx(PLTR, USDG, 3000, a, 0n, trader.address), true, target - tol / 2, 10n * 10n ** 18n, tol)
  else if (t > target + tol) await pushTo(v3Tick, (a) => v3SwapTx(USDG, PLTR, 3000, a, 0n, trader.address), false, target + tol / 2, 1_000n * 10n ** 6n, tol)
  return v3Tick()
}
const v3SwapAbi = parseAbi(['event Swap(address indexed sender, address indexed recipient, int256 amount0, int256 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick)'])
const V3_SWAP = encodeEventTopics({ abi: v3SwapAbi, eventName: 'Swap' })[0]
const V4_SWAP = encodeEventTopics({ abi: parseAbi(['event Swap(bytes32 indexed id, address indexed sender, int128 amount0, int128 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick, uint24 fee)']), eventName: 'Swap' })[0]
/** The swaps the given transactions made: v3 pool addresses (with the pool's amounts) and v4 pool ids. */
async function swapsIn(hashes: string[]) {
  const out: { venue: 'v3' | 'v4'; pool: string; amount0?: bigint; amount1?: bigint }[] = []
  for (const h of hashes) {
    const rc = await fork('eth_getTransactionReceipt', [h])
    for (const l of rc?.logs ?? []) {
      if (l.topics[0] === V3_SWAP) {
        const a = decodeEventLog({ abi: v3SwapAbi, data: l.data, topics: l.topics }).args
        out.push({ venue: 'v3', pool: String(l.address).toLowerCase(), amount0: a.amount0, amount1: a.amount1 })
      }
      if (l.topics[0] === V4_SWAP && String(l.address).toLowerCase() === ADDR.poolManager.toLowerCase()) out.push({ venue: 'v4', pool: String(l.topics[1]).toLowerCase() })
    }
  }
  return out
}
const inPltrPools = (x: { pool: string }) => x.pool === pltrV3 || x.pool === pltr.pool.id.toLowerCase()

// ------------------------------------------------------------------ 1. paper while nothing is approved; live needs the owners
await step('owner approval required: paper until ownLpApprove, a live open refused before it')
await lp.loop()
const paperP = rowOf(PLTR_ID, true)
const paperA = rowOf('rh-usdg-ant', true)
check(!!paperP && !!paperA, `with nothing approved, USDG/PLTR and USDG/ANT run on paper (${v().reason})`)
check(paperP?.inRange === true && (paperP?.depositUsd ?? 0) > 0, `the paper USDG/PLTR range holds the price ($${paperP?.depositUsd.toFixed(2)}, $${paperP?.rangeLoUsd?.toFixed(2)}..$${paperP?.rangeHiUsd?.toFixed(2)} at $${paperP?.priceUsd?.toFixed(2)})`)
check(!v().positions.some((p) => p.entryId.endsWith('-new')), 'the $RATCHET pools to create get no paper position (they do not exist yet)')
check((await nonce()) === 0, 'nothing was sent')
await refused(() => lp.admin('ownLpOpen', { id: PLTR_ID, send: true }), /not approved/, 'ownLpOpen before ownLpApprove is refused')
check((await nonce()) === 0, 'still nothing sent')
const plan = (await lp.admin('ownLpApprove', { id: PLTR_ID })) as { sent: boolean }
check(plan.sent === false && !book().approvals[PLTR_ID], 'an approval without "send" only shows what it approves')
await lp.admin('ownLpApprove', { id: 'rh-usdg-ant', send: true })
await refused(() => lp.admin('ownLpOpen', { id: 'rh-usdg-ant', send: true }), /paper only/, 'a paper-only entry (USDG/ANT) stays paper even when approved')
await lp.admin('ownLpApprove', { id: PLTR_ID, send: true })
check(v().entries.find((e) => e.id === PLTR_ID)?.approved === true, 'USDG/PLTR is approved for live')
const openPlan = (await lp.admin('ownLpOpen', { id: PLTR_ID })) as { sent: boolean; plan: { size: { usd: number; caps: Record<string, number> }; entrySwap: { venue: string; feePct: number } | null } }
check(openPlan.sent === false && (await nonce()) === 0, `an open without "send" plans only: $${openPlan.plan.size.usd.toFixed(2)}, entry swap through ${openPlan.plan.entrySwap?.venue} ${openPlan.plan.entrySwap?.feePct}%`)
console.log(`  caps: ${Object.entries(openPlan.plan.size.caps).map(([k, x]) => `${k} $${x.toFixed(0)}`).join(', ')}`)

// ------------------------------------------------------------------ 2. the live open, its entry swap through the v3 0.3% pool
await step("the owners' entry rule (an entry swap pushed past the pool's fee + 0.3% reverts, nothing enters); then USDG/PLTR $150 live through the PLTR v3 0.3% pool")
const gapV4 = (await readPool(pltrPool)).tick
const gapV3 = await v3Tick()
console.log(`  v4 1% pool tick ${gapV4}, v3 0.3% pool tick ${gapV3}: a ${((1.0001 ** Math.abs(gapV4 - gapV3) - 1) * 100).toFixed(2)}% gap`)
type EntrySwapPlan = { venue: string; feePct: number; inUsd: number; costPct: number; maxCostPct: number } & { refused?: string }
const entryPlan = async () => ((await lp.admin('ownLpOpen', { id: PLTR_ID })) as { plan: { entrySwap: EntrySwapPlan | null } }).plan.entrySwap
const es0 = await entryPlan()
check(!!es0 && !es0.refused && es0.maxCostPct === 1.3 && es0.costPct >= 0 && es0.costPct <= 1.3, `the plan shows the entry swap's cost against the v4 pool's price and the owners' cap: ${es0?.costPct?.toFixed(2)}% through ${es0?.venue} ${es0?.feePct}%, at most ${es0?.maxCostPct?.toFixed(2)}% (the pool's 1% fee + 0.3%)`)
// the v3 route about 0.9% under the v4 pool: the cheapest entry now costs close to the cap
await v3To(gapV4 - 90, 15)
const es1 = await entryPlan()
check(!!es1 && !es1.refused && es1.costPct > 0.9 && es1.costPct <= 1.3, `with the v3 route 0.9% under the v4 pool the cheapest entry costs ${es1?.costPct?.toFixed(2)}% (${es1?.venue} ${es1?.feePct}%): still inside the cap`)
const midPre = rawPrice((await readPool(pltrPool)).sqrtP) // PLTR (raw) per USDG (raw) in the position's pool
const [n2, pltr2, usdg2] = [await nonce(), await tok(PLTR, me), await tok(USDG, me)]
const b2 = BigInt(await fork('eth_blockNumber'))
// a trader's buys land just before the entry swap: both PLTR pools 0.5% dearer
front.run = async () => {
  await pushTo(tick, (a) => swapTx(pltrPool.key!, true, a, 0n), false, (await tick()) - 50, 300n * 10n ** 6n, 10)
  await pushTo(v3Tick, (a) => v3SwapTx(USDG, PLTR, 3000, a, 0n, trader.address), false, (await v3Tick()) - 50, 300n * 10n ** 6n, 10)
}
let cutErr = ''
try {
  const r = (await lp.admin('ownLpOpen', { id: PLTR_ID, send: true })) as { ok: boolean; error?: string }
  cutErr = r.ok ? '' : (r.error ?? 'failed')
} catch (e) {
  cutErr = (e as Error).message
}
front.run = null
check(!!cutErr && !posOf(PLTR_ID), `the open did not go through: ${cutErr || 'it opened'}`)
const sent2: { hash: string; status: string }[] = []
for (let b = b2 + 1n; b <= BigInt(await fork('eth_blockNumber')); b++) {
  for (const tx of (await fork('eth_getBlockByNumber', [toHex(b), true]))?.transactions ?? []) if (String(tx.from).toLowerCase() === me.toLowerCase()) sent2.push({ hash: tx.hash, status: (await fork('eth_getTransactionReceipt', [tx.hash])).status })
}
check(sent2.length === (await nonce()) - n2 && sent2.at(-1)?.status === '0x0' && sent2.slice(0, -1).every((t) => t.status === '0x1'), `its entry swap reverted on chain (${sent2.length} sent: ${sent2.map((t) => (t.status === '0x1' ? 'ok' : 'reverted')).join(', ')})`)
check((await tok(PLTR, me)) === pltr2 && (await tok(USDG, me)) === usdg2 && !book().positions.some((p) => p.entryId === PLTR_ID && !p.paper), 'nothing entered: no PLTR bought, every dollar still in the wallet, no live position on the books')
// what it would have got at that moment, against the price it was planned on
const amt2 = BigInt(Math.floor((es1?.inUsd ?? 0) * 1e6))
const q2 = (await Promise.all((await venuesOf(pltr, true)).map((pl) => quoteLeg(pl, USDG, amt2)))).filter((x) => !!x)
const best2 = q2.reduce((a, b) => (b!.out > a!.out ? b : a), q2[0])
const costNow = best2 ? (1 - Number(best2.out) / (Number(amt2) * midPre)) * 100 : NaN
check(costNow > 1.3 && costNow < (es1?.costPct ?? 0) + 1, `it would have cost ${costNow.toFixed(2)}% (past the 1.30% cap): the 1% slippage alone allowed up to ${((es1?.costPct ?? 0) + 1).toFixed(2)}%, the owners' rule held it to 1.30%`)
// the pools back where they were
await pushTo(tick, (a) => swapTx(pltrPool.key!, false, a, 0n), true, gapV4, 2n * 10n ** 18n, 10)
await v3To(gapV3, 10)
console.log(`  the pools back: v4 tick ${await tick()} (was ${gapV4}), v3 tick ${await v3Tick()} (was ${gapV3})`)
const usdg0 = await tok(USDG, me)
const opened = (await lp.admin('ownLpOpen', { id: PLTR_ID, send: true })) as { ok: boolean; depositUsd: number; tokenId: string | null; error?: string }
check(opened.ok === true, `ownLpOpen opened USDG/PLTR live${opened.ok ? '' : `: ${opened.error}`}`)
if (!opened.ok) process.exit(1)
const live = posOf(PLTR_ID)!
const row1 = rowOf(PLTR_ID, false)!
console.log(`  ${row1.log[0]?.text}`)
check(Math.abs(opened.depositUsd - 150) < 0.01, `$150 went in: the entry's capital, under 25% of the treasury ($${opened.depositUsd.toFixed(2)} of $${treasuryUsd.toFixed(2)})`)
const sw = await swapsIn(live.txs)
check(sw.length === 1 && sw[0].venue === 'v3' && sw[0].pool === pltrV3, `the entry swap went through the v3 0.3% pool ${pltrV3} (${sw.map((s) => `${s.venue} ${s.pool.slice(0, 10)}`).join(', ') || 'no swap'})`)
const swappedUsd = Number(sw[0]?.amount0 ?? 0n) / 1e6 // USDG the v3 pool took in
const costPct = (live.swapCostUsd / swappedUsd) * 100
check(live.swapCostUsd > 0 && costPct < 1.3, `the entry swap's cost against the v4 pool's price is counted and under its 1.3% cap ($${live.swapCostUsd.toFixed(3)} on $${swappedUsd.toFixed(2)} swapped: ${costPct.toFixed(2)}%)`)
check(!!live.tokenId && (await owner(BigInt(live.tokenId))) === me.toLowerCase(), `the treasury holds the position NFT #${live.tokenId}`)
check(row1.inRange === true, `the range holds the price ($${row1.rangeLoUsd?.toFixed(2)}..$${row1.rangeHiUsd?.toFixed(2)} at $${row1.priceUsd?.toFixed(2)}, ±600 ticks)`)
check(live.tickUpper - live.tickLower === 1200, `±600 ticks (${live.tickLower}..${live.tickUpper})`)
check(!rowOf(PLTR_ID, true), 'the live position replaced the paper one')
const spareUsd = Number(live.spare0) / 1e6 + (Number(live.spare1) / 1e18) * (row1.priceUsd ?? 0)
check(spareUsd < opened.depositUsd * 0.05, `little is left beside the range ($${spareUsd.toFixed(2)})`)
const spent = Number(usdg0 - (await tok(USDG, me))) / 1e6
check(Math.abs(spent + Number(live.spare0) / 1e6 - opened.depositUsd) < 0.05, `the dollars it booked left the wallet, but for what waits beside the range ($${spent.toFixed(2)} spent, $${(Number(live.spare0) / 1e6).toFixed(2)} beside it)`)
await reconcile()
check(!agent.s.reconcile, `the agent's check of the treasury's NFTs counts it (${agent.s.reconcile ?? 'agree'})`)
check(lp.treasuryUsd() > opened.depositUsd * 0.95, `the treasury counts the range ($${lp.treasuryUsd().toFixed(2)} outside the wallet)`)
await refused(() => lp.admin('ownLpOpen', { id: PLTR_ID, send: true }), /already has a live position/, 'a second live open of the same entry is refused')

// ------------------------------------------------------------------ 3. marks and fees after outside swaps
await step("mark and fees after a trader's swaps through the Universal Router")
const poolL = (await readPool(pltrPool)).liquidity
const share = Number(BigInt(live.liquidity)) / Number(poolL)
const st0 = await readPool(pltrPool)
let inputUsd = 0
const pltrUsdAt = (sqrtP: bigint) => 1 / ((Number(sqrtP) / 2 ** 96) ** 2 * 1e-12) // dollars per PLTR
async function roundTrips(n: number) {
  for (let i = 0; i < n; i++) {
    const p0 = await tok(PLTR, trader.address)
    await send(swapTx(pltrPool.key!, true, 5_000n * 10n ** 6n, 0n))
    const got = (await tok(PLTR, trader.address)) - p0
    inputUsd += 5_000 + (Number(got) / 1e18) * pltrUsdAt((await readPool(pltrPool)).sqrtP)
    await send(swapTx(pltrPool.key!, false, got, 0n))
  }
}
await roundTrips(12)
await lp.loop()
const owed = rowOf(PLTR_ID, false)!
// LPs keep 0.999% of each swap's input (lpFee 1% after the 0.1% protocol fee); ours is our share of the in-range liquidity
const expected = inputUsd * 0.00999 * share
check(owed.feesUsd > 0, `the trader's 12 round trips ($${inputUsd.toFixed(0)} of swaps) earned fees: $${owed.feesUsd.toFixed(3)} owed`)
check(Math.abs(owed.feesUsd / expected - 1) < 0.1, `they match the pool's own numbers: 0.999% of the input times our ${(share * 100).toFixed(3)}% of the in-range liquidity is $${expected.toFixed(3)}`)
const chainL = await pub.readContract({ address: ADDR.positionManager as Address, abi: positionManagerAbi, functionName: 'getPositionLiquidity', args: [BigInt(live.tokenId!)] })
check(String(chainL) === live.liquidity, `the book's liquidity is the NFT's on chain (${chainL})`)
const stNow = await readPool(pltrPool)
const [x0, x1] = amountsFor(stNow.sqrtP, live.tickLower, live.tickUpper, chainL)
const indep = Number(x0 + BigInt(live.spare0)) / 1e6 + (Number(x1 + BigInt(live.spare1)) / 1e18) * pltrUsdAt(stNow.sqrtP)
check(owed.inRange === true && Math.abs(owed.worthUsd - owed.feesUsd - indep) < 0.01 && indep > 145, `marked at the pool's price: the range and the coins beside it are worth $${indep.toFixed(2)} from the NFT's liquidity, the book says $${(owed.worthUsd - owed.feesUsd).toFixed(2)} (tick ${st0.tick} -> ${stNow.tick})`)

// ------------------------------------------------------------------ 4. collect -> ETH -> propProfit
await step('fees past $2 collected, changed into ETH, booked for the burn (propProfit ownLp)')
const eth0 = await pub.getBalance({ address: me })
const lastCollect0 = posOf(PLTR_ID)!.lastCollect
for (let i = 0; i < 40 && posOf(PLTR_ID)!.feesCollectedUsd === 0; i++) {
  await roundTrips(2)
  await lp.loop()
}
const afterCollect = posOf(PLTR_ID)!
check(afterCollect.feesCollectedUsd >= 2 && afterCollect.lastCollect > lastCollect0, `once $2 was owed the fees were collected ($${afterCollect.feesCollectedUsd.toFixed(3)}), with no weekly wait`)
console.log(`  ${afterCollect.log.at(-1)?.text}`)
const ethGot = Number((await pub.getBalance({ address: me })) - eth0) / 1e18
check(afterCollect.feesToNativeUsd > afterCollect.feesCollectedUsd * 0.98 && ethGot * ethUsd > afterCollect.feesToNativeUsd * 0.95, `the USDG and PLTR fees became ETH for the buyback ($${afterCollect.feesToNativeUsd.toFixed(3)}; the wallet gained ${ethGot.toFixed(6)} ETH = $${(ethGot * ethUsd).toFixed(3)})`)
const pltrLeft = await tok(PLTR, me)
check(pltrLeft <= BigInt(afterCollect.spare1) + 10n ** 12n, `no PLTR fees were left lying in the wallet: it holds ${(Number(pltrLeft) / 1e18).toFixed(6)} PLTR, the ${(Number(afterCollect.spare1) / 1e18).toFixed(6)} beside the range`)
const pb = lp.profitBook()!
const due = profitDue({ source: 'ownLp', ...pb })
check(!!pb && due > 0, `the burn's book sees it: realized $${pb.realizedUsd.toFixed(3)} (fees in ETH less gas), ahead of holding $${pb.vsHoldUsd.toFixed(3)}; $${due.toFixed(3)} due`)
agent.walletWei = await pub.getBalance({ address: me })
const feeEth0 = BigInt(agent.s.feeEth)
await maybeBookPropProfit()
const given = agent.s.propGiven?.ownLp
const setAside = Number(BigInt(agent.s.feeEth) - feeEth0) / 1e18
check(!!given && Math.abs(given.usd - due) < 0.01 && Math.abs(setAside * ethUsd - due) < 0.01, `the agent booked $${given?.usd.toFixed(3)} of agent-managed own liquidity fees to the burn: ${setAside.toFixed(6)} ETH set aside for the buyback`)

// ------------------------------------------------------------------ 5. out of range; the G2 guard refuses a re-centre that would not pay
await step('pushed out of range; 13 h later the G2 guard refuses a re-centre that costs more than it earns')
const lo = posOf(PLTR_ID)!.tickLower
await pushTo(tick, (a) => swapTx(pltrPool.key!, true, a, 0n), false, lo - 1, 2_000n * 10n ** 6n)
await lp.loop()
const out1 = posOf(PLTR_ID)!
check(out1.outSince !== undefined && rowOf(PLTR_ID, false)?.inRange === false, `the price left the range (tick ${await tick()} under ${lo})`)
// a quiet pool: the replay's fees would not pay the move (its volume floor still passes)
lp.setContext({ at: Date.now(), pools: { [pltr.pool.id]: { volume24hUsd: 500_000, realVolume24hUsd: 400_000, dailyVolPct: 0.1, replay: { volumeUsdPerDay: 400_000, feesUsdPerDay: 0.001, ilUsdPerDay: 0, gasUsdPerDay: 0, netUsdPerDay: 0, net10xLowerUsdPerDay: -0.01 } } } })
await warp(13)
const n5 = await nonce()
const id5 = out1.tokenId
await lp.loop()
const held = posOf(PLTR_ID)!
const gi = (lp as unknown as { g2In: (p: unknown, e: unknown, s: number) => Parameters<typeof g2>[0] }).g2In(held, pltr, 0)
const gr = g2(gi)
console.log(`  G2: fees $${gr.feesUsd.toFixed(4)} over ${gr.days.toFixed(1)} days, LVR $${gr.lvrUsd.toFixed(4)}, cost $${gr.costUsd.toFixed(4)} (gas), k ${gi.k}: (fees - LVR) / cost = ${gr.ratio.toFixed(2)}`)
check(!gr.ok && gr.feesUsd - gr.lvrUsd < gi.k * gr.costUsd, `the guard says no: $${(gr.feesUsd - gr.lvrUsd).toFixed(4)} expected net of LVR is under ${gi.k} x $${gr.costUsd.toFixed(4)}`)
check(held.rebalances === 0 && held.tokenId === id5 && held.status === 'active', `13 h out of range, it was not re-centred (NFT #${held.tokenId} stays)`)
check((await nonce()) === n5, 'nothing was sent')
check(/would not pay for itself/.test(held.log.at(-1)?.text ?? ''), `it says why: "${held.log.at(-1)?.text}"`)
await lp.loop()
check(held.log.filter((l: { text: string }) => /would not pay/.test(l.text)).length === 1, 'and says it once, not every minute')

// ------------------------------------------------------------------ 6. the guard passes: re-centred one-sided, no swap
await step('with fees that pay for it, re-centred one-sided next to the price, without a swap')
lp.setContext({ at: Date.now(), pools: { [pltr.pool.id]: { volume24hUsd: 500_000, realVolume24hUsd: 400_000, dailyVolPct: 3, replay: healthy } } })
const swapCost1 = held.swapCostUsd
const txN = held.txs.length
await lp.loop()
const rc = posOf(PLTR_ID)!
check(rc.rebalances === 1 && rc.tokenId !== id5, `re-centred (rebalances ${rc.rebalances}, NFT #${id5} -> #${rc.tokenId})`)
console.log(`  ${rc.log.at(-1)?.text}`)
check(rc.swapCostUsd === swapCost1 && !(await swapsIn(rc.txs.slice(txN))).some(inPltrPools), 'with no swap of USDG or PLTR')
check(rc.tickLower > (await tick()) && rc.tickUpper - rc.tickLower === 1200, `on one side, next to the price (ticks ${rc.tickLower}..${rc.tickUpper}, price tick ${await tick()})`)
check((await owner(BigInt(id5!))) !== me.toLowerCase(), `the old NFT #${id5} is gone`)

// ------------------------------------------------------------------ 7. 24 h out of range: paused, withdrawn to coins
await step('24 h out of range (time warp): paused, the range withdrawn to coins')
await lp.loop()
const o2 = posOf(PLTR_ID)!
check(o2.outSince !== undefined, 'still out of range after the re-centre (it waits on one side)')
const nft2 = o2.tokenId
const usdgW0 = await tok(USDG, me)
await warp(25)
await lp.loop()
const paused = posOf(PLTR_ID)!
check(paused.status === 'paused' && !paused.tokenId && paused.liquidity === '0', `paused after 24 h out of range: the range is out (${paused.pauseReason})`)
check((await owner(BigInt(nft2!))) !== me.toLowerCase(), `NFT #${nft2} is gone from the treasury`)
const usdgBack = Number((await tok(USDG, me)) - usdgW0) / 1e6
check(BigInt(paused.spare0) + BigInt(paused.spare1) > 0n && usdgBack > 140, `its coins are back in the wallet and wait beside it ($${(Number(paused.spare0) / 1e6).toFixed(2)} USDG, ${(Number(paused.spare1) / 1e18).toFixed(4)} PLTR; the wallet got $${usdgBack.toFixed(2)})`)
const pltrBeside = (Number(paused.spare1) / 1e18) * (paused.last?.u1 ?? 0)
check(lp.v4NftIds().length === 0 && Math.abs(lp.treasuryUsd() - pltrBeside) < 0.01, `no NFT on the books, and nothing counted twice: the wallet figures hold the USDG, the module adds only the PLTR beside it ($${lp.treasuryUsd().toFixed(2)})`)
await lp.loop()
check(posOf(PLTR_ID)!.status === 'paused', 'it does not go back in at once')
await warp(12)
await lp.loop()
check(posOf(PLTR_ID)!.status === 'paused', 'nor after 12 h paused')

// ------------------------------------------------------------------ 8. back in after 24 h paused
await step('after 24 h paused, with the volume floor and the guard passing: back in, centred')
await warp(13)
await lp.loop()
const back = posOf(PLTR_ID)!
check(back.status === 'active' && !!back.tokenId, `back in after 25 h paused (NFT #${back.tokenId})`)
console.log(`  ${back.log.at(-1)?.text}`)
check(rowOf(PLTR_ID, false)?.inRange === true && back.tickUpper - back.tickLower === 1200, `centred on the price (${back.tickLower}..${back.tickUpper}, tick ${await tick()})`)

// ------------------------------------------------------------------ 9. a thin day; the owners' brakes
await step("a thin day pauses it; the owners' resume, pause and resume")
lp.setContext({ at: Date.now(), pools: { [pltr.pool.id]: { volume24hUsd: 900, realVolume24hUsd: 400, dailyVolPct: 3, replay: healthy } } })
await lp.loop()
const thin = posOf(PLTR_ID)!
check(thin.status === 'paused' && /volume/.test(thin.pauseReason ?? ''), `a 24-hour volume under half the break-even pauses it (${thin.pauseReason})`)
await lp.admin('ownLpResume', { id: PLTR_ID, send: true })
check(posOf(PLTR_ID)!.status === 'active', 'ownLpResume puts it back in')
lp.setContext({ at: Date.now(), pools: { [pltr.pool.id]: { volume24hUsd: 500_000, realVolume24hUsd: 400_000, dailyVolPct: 3, replay: healthy } } })
await lp.admin('ownLpPause', { id: PLTR_ID, send: true })
await settle()
const mp = posOf(PLTR_ID)!
check(mp.status === 'paused' && mp.manualPause === true, 'ownLpPause (a brake, no second key) pauses it')
await warp(25)
await lp.loop()
check(posOf(PLTR_ID)!.status === 'paused', 'a position an owner paused never goes back in by itself (25 h later)')
await lp.admin('ownLpResume', { id: PLTR_ID, send: true })
check(posOf(PLTR_ID)!.status === 'active' && rowOf(PLTR_ID, false)?.inRange === true, 'ownLpResume ends the pause, centred')

// ------------------------------------------------------------------ 10. the -15% stop closes to USDG
await step('PLTR falls until the position is worth 15% under its deposit: the stop closes it to USDG')
const sp = posOf(PLTR_ID)!
const centre = (sp.tickLower + sp.tickUpper) / 2
const pltrHeld0 = await tok(PLTR, me)
const usdgS0 = await tok(USDG, me)
// both PLTR pools fall: the v4 1% pool, then the v3 0.3% pool to the same price
await pushTo(tick, (a) => swapTx(pltrPool.key!, false, a, 0n), true, centre + 2_800, 10n * 10n ** 18n)
await pushTo(v3Tick, (a) => v3SwapTx(PLTR, USDG, 3000, a, 0n, trader.address), true, (await tick()) - 10, 10n * 10n ** 18n, 40)
console.log(`  PLTR at $${pltrUsdAt((await readPool(pltrPool)).sqrtP).toFixed(2)} in the v4 pool (tick ${await tick()}), v3 tick ${await v3Tick()}; it opened at $${row1.priceUsd?.toFixed(2)}`)
await lp.loop()
const stopped = lastOf(PLTR_ID)!
check(stopped.status === 'closed' && /15% limit/.test(stopped.closeReason ?? ''), `the stop closed it: ${stopped.closeReason}`)
console.log(`  ${stopped.log.at(-1)?.text}`)
const usdgS1 = await tok(USDG, me)
check((await tok(PLTR, me)) <= pltrHeld0 + 10n ** 15n && stopped.exit?.amount1 === 0, `its PLTR was sold back: it closed to USDG ($${stopped.exit?.usd.toFixed(2)}; ${(Number(await tok(PLTR, me)) / 1e18).toFixed(6)} PLTR left)`)
check(Number(usdgS1 - usdgS0) / 1e6 > 100, `the wallet got the dollars back ($${(Number(usdgS1 - usdgS0) / 1e6).toFixed(2)})`)
check(!book().approvals[PLTR_ID] && book().alerts.some((a) => /approval is withdrawn/.test(a.text)), 'the stop withdrew the approval and raised an alert')
await refused(() => lp.admin('ownLpOpen', { id: PLTR_ID, send: true }), /not approved/, 'after a stop it does not open again until the owners approve it again')
check(lp.v4NftIds().length === 0, 'no live NFT is left on the books')

// ------------------------------------------------------------------ 11. approved again: an owner's close; the -5% against holding stop
await step("approved again: opened and closed by an owner; then the -5% against holding stop")
treasuryUsd = await treasuryNow()
await lp.admin('ownLpApprove', { id: PLTR_ID, send: true })
const re = (await lp.admin('ownLpOpen', { id: PLTR_ID, send: true })) as { ok: boolean; error?: string; depositUsd: number }
check(re.ok === true, `opened again at the lower price${re.ok ? ` with $${re.depositUsd.toFixed(2)}` : `: ${re.error}`}`)
const pltrHeld1 = await tok(PLTR, me)
await lp.admin('ownLpClose', { id: PLTR_ID, send: true })
await settle()
const closed = lastOf(PLTR_ID)!
check(closed.status === 'closed' && closed.closeReason === 'An owner closed it.', `ownLpClose closed it: $${closed.exit?.usd.toFixed(2)} back of $${closed.depositUsd.toFixed(2)} (gas $${closed.gasUsd.toFixed(4)}, swaps $${closed.swapCostUsd.toFixed(3)})`)
check((await tok(PLTR, me)) <= pltrHeld1 + 10n ** 15n && closed.exit?.amount1 === 0, `its PLTR was sold back to dollars (${(Number(await tok(PLTR, me)) / 1e18).toFixed(6)} PLTR left)`)
check(lp.v4NftIds().length === 0 && !!book().approvals[PLTR_ID], 'no live NFT left; an owner\'s close keeps the approval')
const re2 = (await lp.admin('ownLpOpen', { id: PLTR_ID, send: true })) as { ok: boolean; error?: string }
check(re2.ok === true, `the approval still stands: it opened again${re2.ok ? '' : `: ${re2.error}`}`)
const sp2 = posOf(PLTR_ID)!
await pushTo(tick, (a) => swapTx(pltrPool.key!, true, a, 0n), false, sp2.tickLower - 1_800, 3_000n * 10n ** 6n)
await lp.loop()
const stopped2 = lastOf(PLTR_ID)!
check(stopped2.status === 'closed' && /behind holding/.test(stopped2.closeReason ?? ''), `a rise far past the range stops it against holding: ${stopped2.closeReason}`)
check(!book().approvals[PLTR_ID], 'and withdraws the approval')

// ------------------------------------------------------------------ 12. pools to create: someone else's pool at another price is refused
await step('a $RATCHET/USDG pool someone else created first at another price is refused')
const RU = 'rh-ratchet-usdg-new'
const EN = 'rh-eth-ratchet-new'
const ru = lp.entry(RU)!
const en = lp.entry(EN)!
await refused(() => lp.admin('ownLpCreatePool', { id: EN, send: true }), /not approved/, 'creating a pool nobody approved is refused')
await lp.admin('ownLpApprove', { id: RU, send: true })
await lp.admin('ownLpApprove', { id: EN, send: true })
const ratchetUsd = (await hopPrice(ru.create!.ref[0])) * ethUsd
console.log(`  $RATCHET at $${ratchetUsd.toPrecision(4)} from the launch pool`)
const snap = await fork('evm_snapshot')
const pmInit = parseAbi(['function initializePool((address currency0, address currency1, uint24 fee, int24 tickSpacing, address hooks) key, uint160 sqrtPriceX96) payable returns (int24)'])
await send({ to: ADDR.positionManager as Address, value: 0n, data: encodeFunctionData({ abi: pmInit, functionName: 'initializePool', args: [poolOf(ru.pool).key!, sqrtPriceX96Of(ratchetUsd * 2, 18, 6)] }) })
const hostile = await readPool(poolOf(ru.pool))
check(hostile.exists, `someone else created the $RATCHET/USDG pool first, at $${((Number(hostile.sqrtP) / 2 ** 96) ** 2 * 1e12).toPrecision(4)}`)
const n0 = await nonce()
await refused(() => lp.admin('ownLpCreatePool', { id: RU, send: true }), /created this pool first/, 'a $RATCHET/USDG pool someone created first at twice the price is refused')
check((await nonce()) === n0, 'nothing was sent into it')
await fork('evm_revert', [snap])

// ------------------------------------------------------------------ 13. a NEW hookless v4 pool at a missing tier: create, swap through it, close
await step(`a new hookless v4 pool at a missing tier (USDG/PLTR 0.5%): created, swapped through with the Universal Router, closed; the owners' 3% rule on a new pool's starting price`)
treasuryUsd = await treasuryNow()
// the -5% stop above moved only the v4 1% pool: line the v3 0.3% pool up with it again
console.log(`  the v3 0.3% pool lined up with the v4 1% pool: tick ${await v3To(await tick())} against ${await tick()}`)
const NEW_KEY = { currency0: USDG, currency1: PLTR, fee: 5_000, tickSpacing: 100, hooks: ZERO }
const NEW_ID = poolId(NEW_KEY)
check(!(await readPool(poolOf({ venue: 'v4', id: NEW_ID, token0: USDG, token1: PLTR, fee: 5_000, tickSpacing: 100, hooks: ZERO, d0: 6, d1: 18 }))).exists, `no USDG/PLTR v4 0.5% pool exists (${NEW_ID.slice(0, 18)}...)`)
const NE = 'rh-usdg-pltr-05-new'
// the owners add it with a full spec; the coins' decimals are read from the chain
const newEntry = {
  id: NE, pair: 'USDG/PLTR 0.5%', book: 'usd', category: 'stock', capUsd: 60, halfTicks: 600,
  pool: { venue: 'v4', id: NEW_ID, token0: USDG, token1: PLTR, fee: 5_000, tickSpacing: 100 },
  create: { ref: [{ venue: 'v4', pool: pltr.pool.id, from: USDG, to: PLTR, key: { fee: 10_000, tickSpacing: 200, hooks: ZERO } }], maxDeviationBps: 50, reason: 'rehearsal: a tier no one has opened yet' },
  routes: [{ venue: 'v3', fee: 3000 }],
  // asks for a 1% entry allowance: the owners' rule holds every entry to 0.3%
  maxEntryGapBps: 100,
}
await refused(() => lp.admin('ownLpApprove', { entry: { ...newEntry, pool: { ...newEntry.pool, d0: 18 } }, send: true }), /6 decimals on chain/, 'an entry that names the wrong decimals is refused')
await refused(() => lp.admin('ownLpApprove', { entry: { ...newEntry, id: 'rh-hooked', pool: { ...newEntry.pool, hooks: HOOK } }, send: true }), /no hook/, 'an entry with a hook is refused (Phase 1 is hookless)')
await refused(() => lp.admin('ownLpApprove', { entry: { ...newEntry, id: 'rh-nokey', create: { ...newEntry.create, ref: [{ venue: 'v4', pool: pltr.pool.id, from: USDG, to: PLTR }] } }, send: true }), /key/, 'a v4 reference hop without its pool key is refused (its coins could not be checked)')
await refused(() => lp.admin('ownLpApprove', { entry: { ...newEntry, id: 'rh-wrongref', create: { ...newEntry.create, ref: [{ venue: 'v4', pool: pltr.pool.id, from: USDG, to: PLTR, key: { fee: 3_000, tickSpacing: 60, hooks: ZERO } }] } }, send: true }), /not the pool|does not match|key/, 'a reference hop whose key is not the named pool is refused')
await lp.admin('ownLpApprove', { entry: newEntry, send: true })
const ne = lp.entry(NE)!
check(!!ne && ne.pool.d0 === 6 && ne.pool.d1 === 18 && !!book().approvals[NE], `the owners' entry is approved, with USDG's 6 and PLTR's 18 decimals read from the chain`)
check(ne.maxEntryGapBps === 30, `it asked for a 1% entry allowance and is held to the owners' 0.3% (${ne.maxEntryGapBps} bp)`)
// the owners' creation rule: its reference (the v4 1% pool) and a second source (the v3 0.3% pool) 4% apart
const lined13 = await tick()
await v3To(lined13 - 400, 20)
const n13 = await nonce()
await refused(() => lp.admin('ownLpCreatePool', { id: NE, send: true }), /from the v3 0\.3% pool's \(at most 3\.00%\)/, 'with its reference 4% from the v3 pool of the same pair, no pool is created')
check((await nonce()) === n13 && !(await readPool(poolOf(ne.pool))).exists, 'nothing was sent and the pool does not exist')
console.log(`  the v3 0.3% pool back in line: tick ${await v3To(lined13, 20)} against ${lined13}`)
const nplan = (await lp.admin('ownLpCreatePool', { id: NE })) as { sent: boolean; plan: { simulated: string; plan: { depositUsd: number; referencePrice: number; referenceCheck: string; startVsReferencePct: number; maxStartVsReferencePct: number } } }
check(nplan.sent === false && /^ok/.test(nplan.plan?.simulated ?? ''), `the creation plan simulates (${nplan.plan?.simulated}; $${nplan.plan?.plan?.depositUsd?.toFixed(2)})`)
check(nplan.plan?.plan?.maxStartVsReferencePct === 3 && nplan.plan.plan.startVsReferencePct < 0.01 && /within/.test(nplan.plan.plan.referenceCheck), `it would start ${nplan.plan?.plan?.startVsReferencePct?.toFixed(4)}% from the reference price (at most ${nplan.plan?.plan?.maxStartVsReferencePct}%), the reference ${nplan.plan?.plan?.referenceCheck}`)
const made0 = (await lp.admin('ownLpCreatePool', { id: NE, send: true })) as { sent: boolean; plan: { referencePrice: number; oneSided: boolean; depositUsd: number }; error?: string }
const nSt = await readPool(poolOf(ne.pool))
const nRef = (await readPool(pltrPool)).sqrtP
check(made0.sent === true && nSt.exists && nSt.lpFee === 5_000 && Math.abs((Number(nSt.sqrtP) / Number(nRef)) ** 2 - 1) < 0.002, `created the hookless USDG/PLTR 0.5% pool at the 1% pool's price (lpFee ${nSt.lpFee}, tick ${nSt.tick})${made0.error ? `: ${made0.error}` : ''}`)
const nPos = posOf(NE)!
check(!!nPos?.tokenId && made0.plan.oneSided && nPos.tickLower > nSt.tick, `its first range is one-sided in USDG, next to the price ($${made0.plan.depositUsd.toFixed(2)}, ticks ${nPos?.tickLower}..${nPos?.tickUpper}, NFT #${nPos?.tokenId})`)
const nCreate = await swapsIn(nPos.txs)
check(nCreate.length === 0, 'it bought no PLTR to create it')
// a trader sells PLTR into it through the Universal Router: the only liquidity there is ours
const pltrIn = BigInt(Math.floor((25 / pltrUsdAt(nSt.sqrtP)) * 1e18))
const urRc = await send(swapTx(poolOf(ne.pool).key!, false, pltrIn, 0n))
check(String(urRc.to).toLowerCase() === ADDR.universalRouter.toLowerCase() && urRc.logs.some((l: { topics: string[] }) => l.topics[0] === V4_SWAP && l.topics[1].toLowerCase() === NEW_ID.toLowerCase()), `a $25 PLTR sale went through the Universal Router into the new pool`)
await lp.loop()
const nOwed = rowOf(NE, false)!
check(nOwed.feesUsd > 0.08, `our range earned its fee ($${nOwed.feesUsd.toFixed(3)} on $25 at 0.5%)`)
// its only sale venue for the PLTR is the v3 route: pushed about 26% under the pool's price (drained), a
// close must not sell into it
const lined = await tick()
await v3To(lined + 3_000)
console.log(`  the v3 0.3% route pushed off the market: tick ${await v3Tick()} against the pools' ${lined}`)
const pltrW0 = await tok(PLTR, me)
const nTx0 = posOf(NE)!.txs.length
const waits0 = book().alerts.filter((a) => /waits/.test(a.text)).length
await lp.admin('ownLpClose', { id: NE, send: true })
await settle()
const nWait = lastOf(NE)!
check(nWait.status === 'paused' && /closing, waiting for a fair sale/.test(nWait.pauseReason ?? '') && /off the market/.test(nWait.pauseReason ?? '') && !!nWait.closeAsked, `the close took the range out but waits for a fair sale: ${nWait.pauseReason}`)
const kept = await tok(PLTR, me)
check(BigInt(nWait.spare1) > 0n && kept - pltrW0 >= BigInt(nWait.spare1) - 10n ** 12n && (await swapsIn(nWait.txs.slice(nTx0))).length === 0, `nothing was sold into the pushed pool: the ${(Number(nWait.spare1) / 1e18).toFixed(4)} PLTR waits in the treasury`)
check(lp.v4NftIds().length === 0 && (await readPool(poolOf(ne.pool))).liquidity === 0n, 'the range is out of the pool; no NFT is left')
check(book().alerts.filter((a) => /waits/.test(a.text)).length === waits0 + 1, `one alert for the owners, not one a round: ${book().alerts.filter((a) => /waits/.test(a.text)).at(-1)?.text}`)
await refused(() => lp.admin('ownLpResume', { id: NE, send: true }), /closing/, 'a closing position cannot be resumed')
// the pools line up again: the next round sells and the close completes
console.log(`  the v3 route back in line: tick ${await v3To(lined)} against ${lined}`)
await lp.loop()
const nClosed = lastOf(NE)!
check(nClosed.status === 'closed' && nClosed.exit?.amount1 === 0 && nClosed.exitWait === undefined, `once the pools lined up the close went through: the PLTR it took in was sold back, $${nClosed.exit?.usd.toFixed(2)} back of $${nClosed.depositUsd.toFixed(2)} (fees $${nClosed.feesCollectedUsd.toFixed(3)})`)
check((await swapsIn(nClosed.txs.slice(nTx0))).some((x) => x.venue === 'v3' && x.pool === pltrV3) && book().alerts.some((a) => /waiting close went through/.test(a.text)), 'it sold through the v3 route once it was fair, and said so')
check((await readPool(poolOf(ne.pool))).liquidity === 0n && lp.v4NftIds().length === 0, 'the pool is left with no liquidity and no NFT on the books')
// the owners' creation rule once created: its reference moves more than 3% while the creation is in flight
let tier: { fee: number; tickSpacing: number } | undefined
for (const [fee, tickSpacing] of [[2_500, 50], [3_000, 60], [2_000, 40], [7_500, 150]]) {
  const spec = { venue: 'v4' as const, id: poolId({ currency0: USDG, currency1: PLTR, fee, tickSpacing, hooks: ZERO }), token0: USDG, token1: PLTR, fee, tickSpacing, hooks: ZERO, d0: 6, d1: 18 }
  if (!(await readPool(poolOf(spec))).exists) {
    tier = { fee, tickSpacing }
    break
  }
}
const MV = 'rh-usdg-pltr-moved-new'
const mvEntry = { ...newEntry, id: MV, pair: `USDG/PLTR ${tier!.fee / 1e4}%`, capUsd: 30, halfTicks: tier!.tickSpacing * 12, pool: { ...newEntry.pool, id: poolId({ currency0: USDG, currency1: PLTR, fee: tier!.fee, tickSpacing: tier!.tickSpacing, hooks: ZERO }), fee: tier!.fee, tickSpacing: tier!.tickSpacing } }
await lp.admin('ownLpApprove', { entry: mvEntry, send: true })
const mv = lp.entry(MV)!
const ref13 = await tick()
const usdgMv = await tok(USDG, me)
// a trader sells PLTR into the reference pool (the v4 1% pool) right before the creation lands: 4% apart
front.run = () => pushTo(tick, (a) => swapTx(pltrPool.key!, false, a, 0n), true, ref13 + 420, 20n * 10n ** 18n, 30)
const moved = (await lp.admin('ownLpCreatePool', { id: MV, send: true })) as { sent: boolean; error?: string; plan: { startVsReferencePct: number } }
front.run = null
const mvSt = await readPool(poolOf(mv.pool))
const mvPos = lastOf(MV)
console.log(`  the reference moved to tick ${await tick()} (from ${ref13}) while the ${mv.pair} pool was created at tick ${mvSt.tick}`)
check(moved.sent === true && /3% from the reference/.test(moved.error ?? '') && mvSt.exists, `the pool was created, then found ${(Math.abs(1.0001 ** (mvSt.tick - (await tick())) - 1) * 100).toFixed(2)}% from the reference read right after: ${moved.error}`)
check(mvPos?.status === 'closed' && /away from the reference price/.test(mvPos.closeReason ?? '') && mvSt.liquidity === 0n, `its range was taken out at once: ${mvPos?.closeReason}`)
check(book().alerts.some((a) => /started [\d.]+% away from the reference price/.test(a.text)) && !book().approvals[MV], 'the owners were alerted and the approval withdrawn')
check(Math.abs(Number((await tok(USDG, me)) - usdgMv) / 1e6) < 0.05, `its dollars came back ($${(Number((await tok(USDG, me)) - usdgMv) / 1e6).toFixed(4)} net)`)
// the reference pool back where it was, the v3 route in line with it
await pushTo(tick, (a) => swapTx(pltrPool.key!, true, a, 0n), false, ref13, 3_000n * 10n ** 6n, 10)
console.log(`  the v4 1% pool back at tick ${await tick()} (was ${ref13}), the v3 route at ${await v3To(await tick())}`)

// ------------------------------------------------------------------ 14. the $RATCHET pools the owners asked for
await step('ETH/RATCHET created one-sided, swapped through, its $RATCHET fees burned, closed with no $RATCHET sold; RATCHET/USDG two-sided; a restart')
const cplan = (await lp.admin('ownLpCreatePool', { id: EN })) as { sent: boolean; plan: { simulated: string; plan: { oneSided: boolean; depositUsd: number } } }
check(cplan.sent === false && /^ok/.test(cplan.plan?.simulated ?? ''), `the creation plan simulates (${cplan.plan?.simulated})`)
const made = (await lp.admin('ownLpCreatePool', { id: EN, send: true })) as { sent: boolean; plan: { referencePrice: number; oneSided: boolean; depositUsd: number } }
const enSt = await readPool(poolOf(en.pool))
const enPrice = (Number(enSt.sqrtP) / 2 ** 96) ** 2 // RATCHET per ETH
check(made.sent === true && enSt.exists && Math.abs(enPrice / made.plan.referencePrice - 1) < 0.001, `created the hookless ETH/RATCHET 1% pool at the launch pool's price (${enPrice.toFixed(0)} RATCHET per ETH; protocol fee ${enSt.protocolFee})`)
const enPos = posOf(EN)!
check(made.plan.oneSided && enPos.tickLower > enSt.tick && !!enPos.tokenId, `with no $RATCHET in the treasury, its first range sits on one side: ETH only (ticks ${enPos.tickLower}..${enPos.tickUpper}, price tick ${enSt.tick})`)
check(made.plan.depositUsd <= en.capUsd + 0.01, `within the entry's $${en.capUsd} ($${made.plan.depositUsd.toFixed(2)})`)
await deal(RATCHET, trader.address, 10n ** 27n)
for (const t of await approvalTxs(RATCHET, trader.address)) await send(t)
const rq = BigInt(Math.floor((15 / ratchetUsd) * 1e18))
const enKey = poolOf(en.pool).key!
const ethT0 = await pub.getBalance({ address: trader.address })
await send(swapTx(enKey, false, rq, 0n))
const gotEth = (await pub.getBalance({ address: trader.address })) - ethT0
if (gotEth > 10n ** 12n) await send(swapTx(enKey, true, gotEth / 2n, 0n))
await lp.loop()
const enOwed = rowOf(EN, false)!
check(enOwed.feesUsd > 0, `the new pool earned fees from the trader's swaps through the Universal Router ($${enOwed.feesUsd.toFixed(3)})`)
const dead0 = await tok(RATCHET, DEAD)
posOf(EN)!.lastCollect = Date.now() - 8 * DAY
await lp.loop()
const dead1 = await tok(RATCHET, DEAD)
check(dead1 > dead0, `its $RATCHET fees went to the dead address (${(Number(dead1 - dead0) / 1e18).toFixed(0)} RATCHET)`)
const ratchetHeld0 = await tok(RATCHET, me)
await lp.admin('ownLpClose', { id: EN, send: true })
await settle()
const enClosed = lastOf(EN)!
check(enClosed.status === 'closed' && enClosed.swapCostUsd === 0, `closing it sold no $RATCHET ($${enClosed.exit?.usd.toFixed(2)} back of $${enClosed.depositUsd.toFixed(2)})`)
check((await tok(RATCHET, me)) >= ratchetHeld0, `the $RATCHET it bought stays in the treasury (${(Number(await tok(RATCHET, me)) / 1e18).toFixed(0)})`)
// RATCHET/USDG: two-sided with the $RATCHET the treasury holds, half the deposit's worth
await deal(RATCHET, me, (await tok(RATCHET, me)) + BigInt(Math.floor((100 / ratchetUsd) * 1e18)))
const ratchetBefore = await tok(RATCHET, me)
const made2 = (await lp.admin('ownLpCreatePool', { id: RU, send: true })) as { sent: boolean; plan: { referencePrice: number; oneSided: boolean; depositUsd: number } }
const ruSt = await readPool(poolOf(ru.pool))
const ruPrice = (Number(ruSt.sqrtP) / 2 ** 96) ** 2 * 1e12 // USDG per RATCHET
const ruPos = posOf(RU)!
check(made2.sent === true && Math.abs(ruPrice / ratchetUsd - 1) < 0.01, `created the hookless RATCHET/USDG 1% pool at $${ruPrice.toPrecision(4)} (launch pool and ETH/USDG: $${ratchetUsd.toPrecision(4)})`)
check(!made2.plan.oneSided && ruPos.tickLower <= ruSt.tick && ruSt.tick < ruPos.tickUpper, `two-sided around the price with the treasury's $RATCHET (ticks ${ruPos.tickLower}..${ruPos.tickUpper}, price tick ${ruSt.tick})`)
const used = Number(ratchetBefore - (await tok(RATCHET, me))) / 1e18
// the range at the tick spacing leaves some of the half beside it (its spare); the rest of the holding is untouched
const allotted = (used + Number(BigInt(ruPos.spare0)) / 1e18) * ratchetUsd
const heldUsd = (Number(ratchetBefore) / 1e18) * ratchetUsd
const restUsd = (Number(await tok(RATCHET, me)) / 1e18) * ratchetUsd - (Number(BigInt(ruPos.spare0)) / 1e18) * ratchetUsd
check(Math.abs(allotted / (made2.plan.depositUsd / 2) - 1) < 0.1 && heldUsd > made2.plan.depositUsd && Math.abs(heldUsd - allotted - restUsd) < 0.01, `of the treasury's $${heldUsd.toFixed(2)} of $RATCHET it took only the half's worth ($${allotted.toFixed(2)} of $${made2.plan.depositUsd.toFixed(2)}: $${(used * ratchetUsd).toFixed(2)} in the range, the rest beside it); $${restUsd.toFixed(2)} is untouched`)
// a restart keeps the book; the NFTs still agree
const before = JSON.stringify({ p: book().positions.map((p) => [p.id, p.status, p.tokenId]), a: Object.keys(book().approvals).sort(), e: book().added.map((x) => x.id) })
await lp.stop()
lp = new OwnLp()
lp.setTreasury(() => treasuryUsd)
const after = JSON.stringify({ p: book().positions.map((p) => [p.id, p.status, p.tokenId]), a: Object.keys(book().approvals).sort(), e: book().added.map((x) => x.id) })
check(before === after && !!lp.entry(NE), `after a restart the positions, approvals and the owners' own entries are the same (${book().positions.filter((p) => !p.paper && p.status !== 'closed').length} live open, approvals: ${Object.keys(book().approvals).join(', ')})`)
await reconcile()
check(!agent.s.reconcile, `the agent's check of the treasury's NFTs agrees (${agent.s.reconcile ?? 'agree'})`)
await lp.admin('ownLpClose', { id: 'all', send: true })
await settle()
check(lp.v4NftIds().length === 0 && book().positions.every((p) => p.status === 'closed' || p.paper), 'ownLpClose "all" closes every live position')
await lp.stop()

// ------------------------------------------------------------------ 15. modes
await step('OWNLP_MODE paper and off refuse live opens')
const paperLp = new OwnLp({ OWNLP_MODE: 'paper' })
await refused(() => paperLp.admin('ownLpOpen', { id: 'rh-usdg-ant', send: true, live: true }), /OWNLP_MODE is paper/, 'OWNLP_MODE=paper refuses a live open')
const offLp = new OwnLp({ OWNLP_MODE: 'off' })
await refused(() => offLp.admin('ownLpOpen', { id: 'rh-usdg-ant', send: true }), /off/, 'OWNLP_MODE=off refuses an open')

// ------------------------------------------------------------------ 16. a lost receipt: in flight, a restart, booked from the chain
await step('an entry swap whose receipt the node loses: held in flight through a restart, then booked from the chain and closed back to dollars')
const fresh = (env?: Record<string, string>) => {
  const x = new OwnLp(env)
  x.setTreasury(() => treasuryUsd)
  return x
}
lp = fresh()
treasuryUsd = await treasuryNow()
console.log(`  the v3 0.3% pool lined up with the v4 1% pool: tick ${await v3To(await tick())} against ${await tick()}`)
lp.setContext({ at: Date.now(), pools: { [pltr.pool.id]: { volume24hUsd: 500_000, realVolume24hUsd: 400_000, dailyVolPct: 3, replay: healthy } } })
await lp.admin('ownLpApprove', { id: PLTR_ID, send: true })
const pltr16 = await tok(PLTR, me)
const usdg16 = await tok(USDG, me)
const n16 = await nonce()
lost.armed = true
const cut = (await lp.admin('ownLpOpen', { id: PLTR_ID, send: true })) as { ok: boolean; note?: string; error?: string }
const held16 = posOf(PLTR_ID)!
check(cut.ok === false && !!held16?.inFlight?.unsettled && held16.opening === true && !held16.tokenId, `the swap went out with no receipt: the open is held in flight, not dropped (${cut.note ?? cut.error})`)
check((await nonce()) > n16 && (await tok(PLTR, me)) > pltr16, 'the swap did land on the fork: the treasury holds the PLTR it bought')
await refused(() => lp.admin('ownLpOpen', { id: PLTR_ID, send: true }), /already has a live position/, 'a second open of the entry is refused while the first is in flight')
check(lp.reservedStable() > 0n, `its dollars stay reserved from the other books meanwhile ($${(Number(lp.reservedStable()) / 1e6).toFixed(2)})`)
await lp.stop()
lp = fresh()
const re16 = posOf(PLTR_ID)!
check(!!re16?.inFlight?.unsettled && re16.opening === true && re16.inFlight.kind === 'swap', `after a restart the intent is still on the books ("${re16?.inFlight?.label}")`)
// the node finds the receipt again; both clocks agree again
lost.on = false
await fork('evm_increaseTime', [240])
await fork('evm_mine', [])
const tx16 = re16.txs.length
await lp.loop()
const done16 = lastOf(PLTR_ID)!
check(done16.status === 'closed' && done16.closeReason === 'The open was cut short.' && !done16.inFlight, `the next round read the swap from the chain and closed the cut-short open: ${done16.closeReason}`)
check(done16.log.some((l: { text: string }) => /landed late/.test(l.text)), `it says what it found: "${done16.log.find((l: { text: string }) => /landed late/.test(l.text))?.text}"`)
const sw16 = await swapsIn(done16.txs.slice(tx16))
check(sw16.length === 1 && (await tok(PLTR, me)) <= pltr16 + 10n ** 15n && done16.exit?.amount1 === 0, `the PLTR it bought was sold back in one swap (${sw16.map((x) => `${x.venue} ${x.pool.slice(0, 10)}`).join(', ')}; ${(Number((await tok(PLTR, me)) - pltr16) / 1e18).toFixed(6)} PLTR left over)`)
const back16 = Number((await tok(USDG, me)) - usdg16) / 1e6
check(back16 > -done16.depositUsd * 0.02 && Math.abs((done16.exit?.usd ?? 0) - (done16.depositUsd + back16)) < 0.05, `the dollars are back, less the two swaps' cost ($${(-back16).toFixed(2)} of $${done16.depositUsd.toFixed(2)}; the book says $${done16.exit?.usd.toFixed(2)} back)`)
check(lp.reservedStable() === 0n && lp.v4NftIds().length === 0, 'nothing is left reserved or on the books')

// ------------------------------------------------------------------ 17. a paused position falls: not live, then OWNLP_MODE=paper
await step('a paused live position as PLTR falls: only marked while the agent is not live; with OWNLP_MODE=paper its stop closes it to USDG')
treasuryUsd = await treasuryNow()
const op17 = (await lp.admin('ownLpOpen', { id: PLTR_ID, send: true })) as { ok: boolean; error?: string; depositUsd: number }
check(op17.ok === true, `opened again${op17.ok ? ` with $${op17.depositUsd.toFixed(2)}` : `: ${op17.error}`}`)
await lp.admin('ownLpPause', { id: PLTR_ID, send: true })
await settle()
const p17 = posOf(PLTR_ID)!
check(p17.status === 'paused' && p17.manualPause === true && !p17.tokenId && BigInt(p17.spare1) > 0n, `an owner paused it: its USDG and PLTR wait beside the pool (${(Number(p17.spare1) / 1e18).toFixed(4)} PLTR)`)
await lp.stop()
const c17 = (p17.tickLower + p17.tickUpper) / 2
await deal(PLTR, trader.address, (await tok(PLTR, trader.address)) + 40_000n * 10n ** 18n)
await pushTo(tick, (a) => swapTx(pltrPool.key!, false, a, 0n), true, c17 + 5_000, 20n * 10n ** 18n)
await pushTo(v3Tick, (a) => v3SwapTx(PLTR, USDG, 3000, a, 0n, trader.address), true, (await tick()) - 10, 20n * 10n ** 18n, 40)
console.log(`  PLTR at $${pltrUsdAt((await readPool(pltrPool)).sqrtP).toFixed(2)} (tick ${await tick()}, v3 ${await v3Tick()}); paused at the range around tick ${c17}`)
blockLive('rehearsal: the agent is not live')
lp = fresh()
const n17a = await nonce()
const alerts17 = book().alerts.length
await lp.loop()
await lp.loop()
const nl = posOf(PLTR_ID)!
const nlRow = rowOf(PLTR_ID, false)!
check((await nonce()) === n17a && nl.status === 'paused', 'with the agent not live nothing is sent: the position is not acted on from a simulation')
check(nlRow.worthUsd < nl.depositUsd * 0.85, `it is still marked: worth $${nlRow.worthUsd.toFixed(2)} of $${nl.depositUsd.toFixed(2)}, past the stop`)
const nlAlerts = book().alerts.slice(alerts17).filter((a) => /not live/.test(a.text))
check(nlAlerts.length === 1, `one alert for the owners: "${nlAlerts[0]?.text}"`)
blockLive('')
await lp.stop()
lp = fresh({ OWNLP_MODE: 'paper' })
await lp.loop()
const st17 = lastOf(PLTR_ID)!
check(st17.status === 'closed' && /15% limit/.test(st17.closeReason ?? ''), `with OWNLP_MODE=paper the paused position's stop still ran: ${st17.closeReason}`)
check(st17.exit?.amount1 === 0 && (await tok(PLTR, me)) <= pltr16 + 10n ** 15n, `its PLTR was sold back: closed to USDG ($${st17.exit?.usd.toFixed(2)} back of $${st17.depositUsd.toFixed(2)})`)
check(!book().approvals[PLTR_ID], 'the stop withdrew the approval')
await lp.stop()

// ------------------------------------------------------------------ 18. Robinhood Chain: quoting and the pool arbitrage off by default
await step('Robinhood Chain with no setting: the quoter posts nothing and the pool arbitrage is off; only the chain\'s own setting turns them on; Elysium unchanged')
{
  // The hook on mainnet is empty since the Safe withdrew its coins (December 2026). On the fork the Safe
  // (impersonated, its owners' signatures not needed here) puts a little back first, so this step reads
  // parked coins and step 19 has both coins to withdraw. Nothing of the treasury's moves.
  const [n0, s0] = (await pub.readContract({ address: HOOK, abi: hookAbi, functionName: 'inventory' })) as [bigint, bigint]
  if (n0 === 0n || s0 === 0n) {
    const addN = n0 === 0n ? 10n ** 16n : 0n // 0.01 ETH
    const addS = s0 === 0n ? 25n * 10n ** 6n : 0n // $25
    await fork('anvil_impersonateAccount', [SAFE_ADDRESS])
    await fork('anvil_setBalance', [SAFE_ADDRESS, toHex((await pub.getBalance({ address: SAFE_ADDRESS })) + addN + 10n ** 17n)])
    const send = async (to: Address, data: Hex, value = 0n) => {
      const rc = await receipt(await fork('eth_sendTransaction', [{ from: SAFE_ADDRESS, to, data, value: toHex(value), gas: toHex(600_000), gasPrice: RH_GAS }]))
      if (rc.status !== '0x1') throw new Error(`funding the hook on the fork reverted (${to})`)
    }
    if (addS > 0n) {
      await deal(USDG, SAFE_ADDRESS, (await tok(USDG, SAFE_ADDRESS)) + addS)
      await send(USDG, encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [HOOK, addS] }))
      await send(HOOK, encodeFunctionData({ abi: hookAbi, functionName: 'deposit', args: [USDG, addS] }))
    }
    if (addN > 0n) await send(HOOK, encodeFunctionData({ abi: hookAbi, functionName: 'deposit', args: ['0x0000000000000000000000000000000000000000', addN] }), addN)
    await fork('anvil_stopImpersonatingAccount', [SAFE_ADDRESS])
    console.log(`  the hook was empty on mainnet: the Safe put ${Number(addN) / 1e18} ETH and $${Number(addS) / 1e6} back on the fork`)
  }
}
const inv0 =(await pub.readContract({ address: HOOK, abi: hookAbi, functionName: 'inventory' })) as [bigint, bigint]
const hookPaused0 = (await pub.readContract({ address: HOOK, abi: hookAbi, functionName: 'paused' })) as boolean
const quote0 = JSON.stringify(await pub.readContract({ address: HOOK, abi: hookAbi, functionName: 'quote' }), (_, x) => (typeof x === 'bigint' ? x.toString() : x))
check(PROP.mode === 'off' && PROP.takerMode === 'off' && !PROP.taker, `with no PROPAMM setting at all the Robinhood quoter is ${PROP.mode} and its pool arbitrage ${PROP.takerMode}`)
const amm = new PropAmm()
const b0 = BigInt(await fork('eth_blockNumber'))
await amm.start()
for (let i = 0; i < 100 && !amm.parked; i++) await sleep(100)
await sleep(3_000)
const av = amm.view()
check(amm.status === 'off' && av.quote === null && amm.hook === undefined, `the quoter is off, with no quote and no hook to trade from (${amm.reason})`)
check(BigInt(await fork('eth_blockNumber')) === b0, 'it sent nothing: no block was mined while it ran')
check(JSON.stringify(await pub.readContract({ address: HOOK, abi: hookAbi, functionName: 'quote' }), (_, x) => (typeof x === 'bigint' ? x.toString() : x)) === quote0, "the hook's quote on chain is unchanged")
const parkedUsd = (Number(inv0[0]) / 1e18) * ethUsd + Number(inv0[1]) / 1e6
check(!!amm.parked && Math.abs(amm.parked.native - Number(inv0[0]) / 1e18) < 1e-12 && Math.abs(amm.parked.stable - Number(inv0[1]) / 1e6) < 1e-9 && Math.abs((av.parked?.totalUsd ?? 0) - parkedUsd) < 0.01, `the hook's coins stay parked and counted: ${(Number(inv0[0]) / 1e18).toFixed(6)} ETH and $${(Number(inv0[1]) / 1e6).toFixed(2)} ($${parkedUsd.toFixed(2)}), hook paused: ${hookPaused0}`)
check(Math.abs(av.inventory.totalUsd - parkedUsd) < 0.01, `the prop AMM's inventory figure is the parked coins ($${av.inventory.totalUsd.toFixed(2)})`)
// the same settings read by an Elysium and a Robinhood Chain server, with and without each setting
const propOf = (chain: string, extra: Record<string, string> = {}) => {
  const out = execFileSync(process.execPath, ['--experimental-strip-types', '--disable-warning=ExperimentalWarning', '--input-type=module', '-e', "const { PROP } = await import('./server/propamm/config.ts'); process.stdout.write('\\n@@' + JSON.stringify(PROP))"], {
    cwd: ROOT,
    encoding: 'utf8',
    env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', CHAIN: chain, AGENT_MODE: 'live', TREASURY_PRIVATE_KEY: generatePrivateKey(), DATA_DIR: dataDir, ...extra },
  })
  return JSON.parse(out.slice(out.lastIndexOf('@@') + 2)) as Record<string, unknown>
}
const differ = (a: Record<string, unknown>, b: Record<string, unknown>) => Object.keys({ ...a, ...b }).filter((k) => JSON.stringify(a[k]) !== JSON.stringify(b[k]))
const elyOn = propOf('elysium')
const elyOff = propOf('elysium', { PROPAMM_MODE_ROBINHOOD: 'off', PROPAMM_TAKER_ROBINHOOD: 'off' })
check(differ(elyOn, elyOff).length === 0 && elyOff.mode === 'live' && elyOff.takerMode === 'live' && elyOff.taker === true, `Elysium keeps its defaults, whatever Robinhood Chain's settings: the quoter ${elyOff.mode}, the pool arbitrage ${elyOff.takerMode} (${String(elyOff.symbol)}, ${elyOff.takerPoolFee} pool, edge ${elyOff.takerEdgeBps} bp)`)
const rhNone = propOf('robinhood')
check(rhNone.mode === 'off' && rhNone.takerMode === 'off' && rhNone.taker === false, `Robinhood Chain with no setting at all (a lost setting): the quoter ${String(rhNone.mode)}, the pool arbitrage ${String(rhNone.takerMode)}`)
const rhShared = propOf('robinhood', { PROPAMM_MODE: 'live', PROPAMM_TAKER: 'live' })
check(differ(rhNone, rhShared).length === 0, `the shared PROPAMM_MODE=live and PROPAMM_TAKER=live do not turn them on there (${differ(rhNone, rhShared).join(', ') || 'nothing changes'})`)
const rhOn = propOf('robinhood', { PROPAMM_MODE_ROBINHOOD: 'live' })
const diff = differ(rhNone, rhOn)
check(diff.length === 1 && diff[0] === 'mode' && rhOn.mode === 'live', `only the chain's own PROPAMM_MODE_ROBINHOOD=live turns the quoter on, and changes nothing else (${diff.join(', ')}: ${String(rhNone.mode)} -> ${String(rhOn.mode)})`)
const rhWatch = propOf('robinhood', { PROPAMM_TAKER_ROBINHOOD: 'watch' })
check(rhWatch.takerMode === 'watch' && rhWatch.taker === true && rhWatch.mode === 'off', `and only PROPAMM_TAKER_ROBINHOOD turns the pool arbitrage on (${String(rhWatch.takerMode)}), the quoter staying ${String(rhWatch.mode)}`)

// ------------------------------------------------------------------ 19. propammWithdraw pauseFirst through the Safe
const owners = (await pub.readContract({ address: SAFE_ADDRESS, abi: safeAbi, functionName: 'getOwners' })) as Address[]
const [ownerA, ownerB] = owners
await step('propammWithdraw with pauseFirst: one Safe proposal, run through the Safe on the fork; the hook ends paused and empty', [me, ownerA, ownerB])
const hookOwner = String(await pub.readContract({ address: HOOK, abi: hookAbi, functionName: 'owner' }))
check(hookOwner.toLowerCase() === SAFE_ADDRESS.toLowerCase(), `the hook is the Safe's (${hookOwner})`)
const safeNonce0 = (await pub.readContract({ address: SAFE_ADDRESS, abi: safeAbi, functionName: 'nonce' })) as bigint
const n17 = await nonce()
const wr = (await propammAdmin(amm, 'propammWithdraw', { via: 'safe', pauseFirst: true })) as unknown as { sent: boolean; plan: { step: string; gas: number }[]; proposal: { steps: { label: string; to: Address; data: Hex }[]; tx: { to: Address; value: string; data: Hex; operation: number; safeTxGas: string; baseGas: string; gasPrice: string; gasToken: Address; refundReceiver: Address; nonce: string }; safeTxHash: Hex } }
const pr = wr.proposal
console.log(`  proposal: ${pr.steps.map((s) => s.label).join('; ')}`)
const names = pr.steps.map((s) => decodeFunctionData({ abi: hookAbi, data: s.data }))
check(wr.sent === false && (await nonce()) === n17, 'it is a proposal: the treasury sent nothing')
check(names.length === 3 && names[0].functionName === 'pause' && names.slice(1).every((x) => x.functionName === 'withdraw') && pr.steps.every((s) => s.to.toLowerCase() === HOOK.toLowerCase()), `one proposal: pause first, then withdraw both coins (${names.map((x) => x.functionName).join(', ')})`)
check(names.slice(1).every((x) => String((x.args as unknown[])[2]).toLowerCase() === me.toLowerCase()), 'both withdrawals pay the treasury')
check(pr.tx.operation === 1 && BigInt(pr.tx.nonce) === safeNonce0, `one Safe transaction (a MultiSendCallOnly batch at the Safe's nonce ${pr.tx.nonce})`)
const onChainHash = await pub.readContract({ address: SAFE_ADDRESS, abi: safeAbi, functionName: 'getTransactionHash', args: [pr.tx.to, BigInt(pr.tx.value), pr.tx.data, pr.tx.operation, BigInt(pr.tx.safeTxGas), BigInt(pr.tx.baseGas), BigInt(pr.tx.gasPrice), pr.tx.gasToken, pr.tx.refundReceiver, BigInt(pr.tx.nonce)] })
check(onChainHash === pr.safeTxHash, `the hash the owners sign is the Safe's own (${pr.safeTxHash.slice(0, 18)}...)`)
// two of the three owners approve it (impersonated): one on chain with approveHash, the other by sending execTransaction
const safeExtra = parseAbi(['function approveHash(bytes32 hashToApprove)', 'event ExecutionSuccess(bytes32 txHash, uint256 payment)'])
for (const o of [ownerA, ownerB]) {
  await fork('anvil_setBalance', [o, toHex(10n ** 17n)])
  await fork('anvil_impersonateAccount', [o])
}
const eth17 = await pub.getBalance({ address: me })
const usdg17 = await tok(USDG, me)
await receipt(await fork('eth_sendTransaction', [{ from: ownerB, to: SAFE_ADDRESS, data: encodeFunctionData({ abi: safeExtra, functionName: 'approveHash', args: [pr.safeTxHash] }), gas: toHex(200_000), gasPrice: RH_GAS }]))
const sigs = concat(
  [ownerA, ownerB]
    .sort((x, y) => (BigInt(x) < BigInt(y) ? -1 : 1))
    .map((o) => concat([pad(o, { size: 32 }), pad('0x00', { size: 32 }), '0x01'])),
)
const execData = encodeFunctionData({ abi: safeAbi, functionName: 'execTransaction', args: [pr.tx.to, BigInt(pr.tx.value), pr.tx.data, pr.tx.operation, BigInt(pr.tx.safeTxGas), BigInt(pr.tx.baseGas), BigInt(pr.tx.gasPrice), pr.tx.gasToken, pr.tx.refundReceiver, sigs] })
const execRc = await receipt(await fork('eth_sendTransaction', [{ from: ownerA, to: SAFE_ADDRESS, data: execData, gas: toHex(1_500_000), gasPrice: RH_GAS }]))
const okTopic = encodeEventTopics({ abi: safeExtra, eventName: 'ExecutionSuccess' })[0]
check(execRc.status === '0x1' && execRc.logs.some((l: { address: string; topics: string[] }) => l.address.toLowerCase() === SAFE_ADDRESS.toLowerCase() && l.topics[0] === okTopic), `the Safe ran it (ExecutionSuccess, ${BigInt(execRc.gasUsed)} gas)`)
const inv1 = (await pub.readContract({ address: HOOK, abi: hookAbi, functionName: 'inventory' })) as [bigint, bigint]
const hookPaused1 = (await pub.readContract({ address: HOOK, abi: hookAbi, functionName: 'paused' })) as boolean
check(hookPaused1 === true && inv1[0] === 0n && inv1[1] === 0n, `the hook ends paused and empty (inventory ${inv1[0]} wei, ${inv1[1]} USDG units)`)
const ethIn = (await pub.getBalance({ address: me })) - eth17
const usdgIn = (await tok(USDG, me)) - usdg17
check(ethIn === inv0[0] && usdgIn === inv0[1], `its coins are at the treasury: +${(Number(ethIn) / 1e18).toFixed(6)} ETH and +$${(Number(usdgIn) / 1e6).toFixed(2)}`)
check(((await pub.readContract({ address: SAFE_ADDRESS, abi: safeAbi, functionName: 'nonce' })) as bigint) === safeNonce0 + 1n, "the Safe's nonce moved on by one")
// the quoter, still off, reads the hook again: nothing parked any more
await (amm as unknown as { readParked: () => Promise<void> }).readParked()
check(amm.parked?.native === 0 && amm.parked?.stable === 0 && amm.parked?.paused === true, 'the off quoter now reads the hook as paused and empty')
await amm.stop()

await endStep()
console.log('\nStep | result | checks | gas ($) | transactions')
for (const s of steps) console.log(`${String(s.n).padStart(4)} | ${s.fail ? 'FAIL' : 'PASS'} | ${s.pass}/${s.pass + s.fail} | ${s.usd.toFixed(4)} | ${s.txs}  ${s.name}`)
const gasAll = steps.reduce((x, s) => x + s.usd, 0)
console.log(`\n${total.pass} passed, ${total.fail} failed in ${steps.length} steps; ${await nonce()} transactions from the treasury, $${gasAll.toFixed(4)} of gas at 0.02 gwei, all on the fork`)
proxy.close()
process.exit(total.fail ? 1 : 0)
