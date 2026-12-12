// Automatic burn-all rehearsal on local forks of both chains: the real agent code, live, with fresh
// treasuries. Nothing here touches mainnet; the only outside calls are reads (a Relay quote for the
// Elysium deposit, and the 11 December fill and deposit read through the forks).
//
// Elysium (first): the agent opens a HYPE/KNTQ position, a trader's swaps earn it fees, and the burn-all
// sweep collects them and sells the fee tokens; with the owner's bridgeOff it stops there, with the bridge
// on it sends the vault to Relay's depository on the fork (written down before it is signed, never twice).
// Robinhood Chain (second): a treasury with a fee vault, the $RATCHET market making's fees owed and the
// dollar picks' fees held as USDG. The Elysium deposit is filled on the fork (Relay's solver is played by
// the rehearsal, as is Relay's status answer) and credited once after every check; the real 11 December
// fill passes the same checks. The burn-all collects, changes the USDG into ETH, and burns the whole
// vault in one buyback to the dead address; the owner's switch stops it; a restart in the middle of a
// buyback never spends the same fees twice; nothing is spent below the gas floor.
//   1. start the forks:
//      anvil --fork-url https://rpc.mainnet.chain.robinhood.com --fork-header "user-agent: curl/8.5.0" --port 8601
//      anvil --fork-url https://rpc.elysium.kinetiq.xyz --port 8602
//   2. FORK_URL_ROBINHOOD=http://127.0.0.1:8601 FORK_URL_ELYSIUM=http://127.0.0.1:8602 npm run burnall-rehearsal
// Both forks are put back as they were at the end (evm_snapshot / evm_revert).
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createPublicClient, createWalletClient, http, parseTransaction, toHex, type Address, type Hex } from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'

const PHASE = process.argv.find((a) => a.startsWith('--phase='))?.slice(8)
const RH_FORK = process.env.FORK_URL_ROBINHOOD || 'http://127.0.0.1:8601'
const ELY_FORK = process.env.FORK_URL_ELYSIUM || 'http://127.0.0.1:8602'
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

let rid = 0
async function rpcAt(url: string, method: string, params: unknown[] = []): Promise<any> {
  for (let i = 0; ; i++) {
    const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++rid, method, params }) })
    const j = (await r.json()) as { result?: unknown; error?: { message: string; data?: unknown } }
    // the public node behind the fork is busy at times: ask again
    if (j.error && /429|rate|too many/i.test(j.error.message) && i < 5) {
      await sleep(1500 * (i + 1))
      continue
    }
    if (j.error) throw Object.assign(new Error(j.error.message), { data: j.error.data })
    return j.result
  }
}

// ------------------------------------------------------------------ the two phases, one fork each

if (!PHASE) {
  const handoff = join(mkdtempSync(join(tmpdir(), 'burnall-rehearsal-')), 'bridge.json')
  const snaps = { rh: await rpcAt(RH_FORK, 'evm_snapshot'), ely: await rpcAt(ELY_FORK, 'evm_snapshot') }
  const run = (phase: string, env: Record<string, string>) =>
    new Promise<{ passed: number; failed: number; code: number }>((resolve) => {
      const p = spawn(process.execPath, ['--experimental-strip-types', '--disable-warning=ExperimentalWarning', fileURLToPath(import.meta.url), `--phase=${phase}`], { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'inherit'] })
      let out = ''
      p.stdout.on('data', (d: Buffer) => {
        out += d.toString()
        process.stdout.write(d)
      })
      p.on('exit', (code) => {
        const m = /(\d+) passed, (\d+) failed/.exec(out)
        resolve({ passed: m ? Number(m[1]) : 0, failed: m ? Number(m[2]) : 1, code: code ?? 1 })
      })
    })
  let ely = { passed: 0, failed: 1, code: 1 }
  let rh = { passed: 0, failed: 1, code: 1 }
  try {
    console.log(`== Elysium fork ${ELY_FORK}`)
    ely = await run('elysium', { FORK_URL: ELY_FORK, HANDOFF: handoff })
    if (existsSync(handoff)) {
      console.log(`\n== Robinhood Chain fork ${RH_FORK}`)
      rh = await run('robinhood', { FORK_URL: RH_FORK, FORK_URL_ELYSIUM: ELY_FORK, HANDOFF: handoff })
    } else {
      console.log('\n== Robinhood Chain not rehearsed: the Elysium phase handed over no bridge to credit')
    }
  } finally {
    await rpcAt(RH_FORK, 'evm_revert', [snaps.rh]).catch(() => {})
    await rpcAt(ELY_FORK, 'evm_revert', [snaps.ely]).catch(() => {})
  }
  const passed = ely.passed + rh.passed
  const failed = ely.failed + rh.failed
  console.log(`\nburn-all rehearsal: Elysium ${ely.passed} passed, ${ely.failed} failed; Robinhood Chain ${rh.passed} passed, ${rh.failed} failed`)
  console.log(`${passed} passed, ${failed} failed`)
  process.exit(failed || ely.code || rh.code ? 1 : 0)
}

// ------------------------------------------------------------------ fork access, with eth_simulateV1

const FORK = process.env.FORK_URL!
const CHAIN = PHASE!
const RH_GAS = '0x1312d00' // 0.02 gwei, Robinhood Chain's real gas price (the fork defaults to more)
const fork = (method: string, params: unknown[] = []) => rpcAt(FORK, method, params)
async function receipt(hash: string) {
  for (let i = 0; i < 600; i++) {
    const rc = await fork('eth_getTransactionReceipt', [hash])
    if (rc) return rc
    await sleep(50)
  }
  throw new Error(`no receipt for ${hash}`)
}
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
        if (CHAIN === 'robinhood') await fork('anvil_setNextBlockBaseFeePerGas', [RH_GAS])
        const tx = { from: c.from, to: c.to, data: c.data ?? '0x', value: c.value ?? '0x0', gas: '0x989680', ...(CHAIN === 'robinhood' ? { gasPrice: RH_GAS } : {}) }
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
/** A crash in the middle of a send: the next raw transaction to `to` is held (dropped: never reaches
 *  the node; forwarded: reaches it), and its sender never hears back, as when the process dies. */
let crash: { to: string; mode: 'drop' | 'forward'; hash?: string } | undefined
const held = new Set<string>()
let lock: Promise<unknown> = Promise.resolve()
async function handle(req: { id: unknown; method: string; params?: unknown[] }): Promise<unknown> {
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
  if (req.method === 'eth_sendRawTransaction') {
    const raw = String(req.params?.[0]) as Hex
    const tx = parseTransaction(raw)
    const { keccak256 } = await import('viem')
    const hash = keccak256(raw)
    if (held.has(hash) || (crash && !crash.hash && tx.to?.toLowerCase() === crash.to)) {
      if (crash && !crash.hash) {
        crash.hash = hash
        held.add(hash)
        if (crash.mode === 'forward') await fetch(FORK, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(req) })
      }
      return new Promise(() => {}) // the process "died": no answer ever comes
    }
    if (CHAIN === 'robinhood') await fork('anvil_setNextBlockBaseFeePerGas', [RH_GAS])
  }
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

// ------------------------------------------------------------------ the agent, pointed at the fork

const U = CHAIN.toUpperCase()
const treasuryKey = generatePrivateKey()
const treasury = privateKeyToAccount(treasuryKey)
for (const k of Object.keys(process.env)) if (/^(TREASURY_|AGENT_MODE|PROPAMM_|BURN_ALL|AUTO_BRIDGE|BRIDGE_MIN|RPC_URL)/.test(k) && k !== 'RPC_URL_ELYSIUM') delete process.env[k]
Object.assign(process.env, {
  CHAIN,
  RPC_URL: RPC,
  [`RPC_URL_${U}`]: RPC,
  TREASURY_PRIVATE_KEY: treasuryKey,
  TREASURY_ADDRESS: '',
  DATA_DIR: mkdtempSync(join(tmpdir(), `burnall-${CHAIN}-`)),
  AGENT_MODE: 'live',
  BACKFILL_HOURS: '0',
  TICK_MS: '2000',
  PROPAMM_MODE: 'off',
  PROPAMM_TAKER: 'off',
  DOLLAR_PICKS: 'off',
  PROPAMM_RATCHET_LP_USD: '94',
  PROPAMM_RATCHET_LP_COLLECT_HOURS: '1000',
  ANTHROPIC_API_KEY: '',
  BURN_ALL_USD: '3',
  BRIDGE_MIN_USD: '1',
  // Robinhood Chain reads the Elysium deposit's sender from Elysium's fork
  ...(CHAIN === 'robinhood' ? { RPC_URL_ELYSIUM: process.env.FORK_URL_ELYSIUM || ELY_FORK } : {}),
})
const { ADDR, DEAD, chainDef, erc20Abi, pub } = await import('./agent/chain.ts')
const v4 = await import('./agent/v4.ts')
const A = await import('./agent/agent.ts')
const { CONFIG } = await import('./agent/config.ts')
const { TREASURIES } = await import('./agent/relay.ts')
const FB = await import('./agent/feeBooks.ts')
const { loadState, DEC11_FILL } = await import('./agent/state.ts')
const { agent } = A

const checks: { ok: boolean; label: string }[] = []
const check = (ok: boolean, label: string) => {
  checks.push({ ok, label })
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}`)
}
const finish = () => {
  const failed = checks.filter((c) => !c.ok)
  console.log(`\n${checks.length - failed.length} passed, ${failed.length} failed`)
  for (const f of failed) console.log(`  FAIL ${f.label}`)
  process.exit(failed.length ? 1 : 0)
}
const money = (x: number) => `$${x.toFixed(4)}`
const wei = (x: number, price: number) => BigInt(Math.round((x / price) * 1e18))
const bal = (a: Address) => pub.getBalance({ address: a })
const tok = (t: Address, a: Address) => pub.readContract({ address: t, abi: erc20Abi, functionName: 'balanceOf', args: [a] }) as Promise<bigint>
const trader = privateKeyToAccount(generatePrivateKey())
const tw = createWalletClient({ account: trader, chain: chainDef, transport: http(FORK) })
const send = async (t: { to: Address; data: Hex; value: bigint }) => {
  const rc = await receipt(await tw.sendTransaction({ to: t.to, data: t.data, value: t.value }))
  if (rc.status !== '0x1') throw new Error('the trader\'s transaction reverted')
  return rc
}
const vaultUsd = () => (Number(BigInt(agent.s.feeEth)) / 1e18) * agent.s.ethUsd
/** Waits until no tick runs, then holds the agent still while `f` runs. */
async function frozen<T>(f: () => Promise<T>) {
  while (agent.busy) await sleep(50)
  agent.busy = true
  try {
    return await f()
  } finally {
    agent.busy = false
  }
}
type Handoff = { elyTreasury: string; requestId: string; status: string; depositTx: string; depositId: string; quotedOutWei: string; minOutWei: string; outUsd: number; sentUsd: number; at: number }

if (CHAIN === 'elysium') {
  // ---------------------------------------------------------------- Elysium: collect, sell, bridge
  console.log(`Elysium fork at ${FORK} (block ${BigInt(await fork('eth_blockNumber'))}); treasury ${treasury.address}`)
  // the fork's treasury stands for the real one: only a treasury bridges, to the other treasury
  ;(TREASURIES.elysium as { address: string }).address = treasury.address
  await fork('anvil_setBalance', [treasury.address, toHex(10n * 10n ** 18n)])
  await fork('anvil_setBalance', [trader.address, toHex(20_000n * 10n ** 18n)])
  const pick = {
    chain: 'elysium', pair: 'HYPE/KNTQ', poolId: '0xf9b8a9101438145d62c9f03156b203c6c573931167e2d36f9061a32575706c8a' as Hex, token: '0xe45a355d9e9cad2ad85f2d03e3ee3102a036acf0' as Address, symbol: 'KNTQ', name: 'Kinetiq',
    decimals: 18, fee: 3000, tickSpacing: 60, days: 25, beatHold: 25, edgePct: 2.5, score: 1, computedAt: Date.now(),
    verdict: 'provide', confidence: 'high', spec: { id: 'w0.012-r900', label: '±1.2%, re-centred after 15 min out of range', width: 0.012, rebalanceAfterSec: 86_400 },
  }
  A.setPicks([pick as unknown as Parameters<typeof A.setPicks>[0][number]])
  await A.startAgent()
  const t0 = Date.now()
  while (!Object.values(agent.s.positions).some((p) => p.status === 'active')) {
    if (Date.now() - t0 > 180_000) throw new Error(`no position opened: ${agent.s.events.slice(-3).map((e) => `${e.title}: ${e.detail}`).join(' | ')}`)
    await sleep(500)
  }
  const pos = Object.values(agent.s.positions).find((p) => p.status === 'active')!
  check(true, `the agent opened HYPE/KNTQ with $${pos.depositedUsd.toFixed(2)}`)
  // a trader's round trips earn it fees in both coins
  const pkey = { currency0: '0x0000000000000000000000000000000000000000' as Address, currency1: pick.token, fee: pick.fee, tickSpacing: pick.tickSpacing, hooks: '0x0000000000000000000000000000000000000000' as Address }
  for (const t of await v4.approvalTxs(pick.token, trader.address)) await send(t as { to: Address; data: Hex; value: bigint })
  const ticks = async (n: number) => {
    let seen = 0
    let last = agent.lastTickAt
    while (seen < n) {
      await sleep(200)
      if (agent.lastTickAt !== last) { seen++; last = agent.lastTickAt }
    }
  }
  for (let i = 0; i < 48 && pos.pendingUsd < 0.7; i++) {
    await send(v4.swapTx(pkey, true, 12n * 10n ** 18n, 0n, { recipient: trader.address }) as { to: Address; data: Hex; value: bigint })
    const got = await tok(pick.token, trader.address)
    await send(v4.swapTx(pkey, false, got, 0n, { recipient: trader.address }) as { to: Address; data: Hex; value: bigint })
    if (i % 4 === 3) await ticks(1)
  }
  await ticks(2)
  check(pos.pendingUsd >= 0.5, `the position owes ${money(pos.pendingUsd)} of fees in both coins`)
  const E = agent.s.ethUsd
  // the vault already holds $0.60 of earlier fees (the wallet holds them)
  await frozen(async () => { agent.s.feeEth = wei(0.6, E).toString() })

  // 1. the owner's bridgeOff: the sweep collects and sells, and bridges nothing
  await A.adminAction('bridgeOff', { why: 'rehearsal' })
  const v0 = vaultUsd()
  const txs0 = pos.txs.length
  const r1 = (await A.adminAction('burnAllSweep', { send: true })) as { bridged?: boolean; steps?: string[] }
  console.log(`  ${(r1.steps ?? []).join(' · ')}`)
  const collected = pos.events.some((e) => e.kind === 'collect' && /for the burn-all/.test(e.text))
  check(collected && pos.pendingUsd < 0.05, `the sweep collected the position's fees whatever the hour (${pos.events.filter((e) => e.kind === 'collect').at(-1)?.text})`)
  check(pos.feeTokens === '0' && pos.txs.length - txs0 >= 2, `the KNTQ fees were sold for HYPE in the same sweep (${pos.txs.length - txs0} transactions: the collect and the sale)`)
  check(vaultUsd() > v0 + 0.3, `the vault grew from ${money(v0)} to ${money(vaultUsd())}`)
  check(r1.bridged === false && (r1.steps ?? []).some((s) => /automatic bridge is off/.test(s)) && !(agent.s.bridges ?? []).length, 'the owner\'s bridgeOff held the bridge: nothing was sent')
  let refusedAgain = ''
  await A.adminAction('burnAllSweep', { send: true }).catch((e: Error) => { refusedAgain = e.message })
  check(/less than an hour/.test(refusedAgain), `a second sweep within the hour is refused (${refusedAgain})`)

  // 2. the bridge on: the vault crosses, written down before it is signed
  await A.adminAction('bridgeOn', {})
  agent.s.lastBurnAll = undefined // an hour later
  const vault1 = BigInt(agent.s.feeEth)
  const w1 = await bal(treasury.address)
  const r2 = (await A.adminAction('burnAllSweep', { send: true })) as { bridged?: boolean; requestId?: string; steps?: string[] }
  console.log(`  ${(r2.steps ?? []).join(' · ')}`)
  const b = (agent.s.bridges ?? []).at(-1)
  check(r2.bridged === true && b?.status === 'sent', `the vault (${money((Number(vault1) / 1e18) * E)}) was bridged: ${b?.status}`)
  if (!b || b.status !== 'sent') finish()
  const rc = await receipt(b!.depositTx!)
  const dep = FB.depositOf(rc.logs)
  check(rc.status === '0x1' && rc.to?.toLowerCase() === '0x0729e2a4716d9f7dd17858d5d504426d228697f7', `the deposit landed on the fork, sent to Relay's router (${b!.depositTx!.slice(0, 10)}…)`)
  check(dep?.depositor === treasury.address.toLowerCase() && dep.depositId === b!.depositId && dep.amount > 0n, `Relay's depository recorded it for the treasury, deposit id ${dep?.depositId.slice(0, 10)}…, ${Number(dep?.amount ?? 0n) / 1e6} USDC`)
  check(BigInt(b!.sentWei) === vault1 && agent.s.feeEth === '0', 'the whole vault left it, exactly once')
  const w2 = await bal(treasury.address)
  check(w1 - w2 >= vault1 && w1 - w2 - vault1 < 10n ** 16n, `the wallet paid the vault and gas only (${Number(w1 - w2 - vault1) / 1e18} HYPE of gas)`)
  check(BigInt(b!.minOutWei) * 10n >= BigInt(b!.quotedOutWei) * 9n && b!.outUsd > b!.sentUsd * 0.9, `Relay quoted ${money(b!.outUsd)} to arrive for ${money(b!.sentUsd)}, at least ${(Number(b!.minOutWei) / 1e18).toFixed(8)} ETH guaranteed`)
  const transit = A.bridgeParts()
  check(Math.abs(transit.bridgingUsd - b!.outUsd) < 1e-9, `what waits to be burned still counts it, on its way (${money(transit.bridgingUsd)})`)
  // 3. never twice: a second bridge waits for this one, also after a restart
  let twice = ''
  await A.adminAction('bridgeFees', { send: true }).catch((e: Error) => { twice = e.message })
  check(/one bridge at a time|on its way/.test(twice), `a second bridge waits for the first (${twice})`)
  const disk = loadState()!
  const db = (disk.bridges ?? []).at(-1)
  check(db?.requestId === b!.requestId && db.status === 'sent' && disk.feeEth === '0' && db.hashes.length >= 1, 'after a restart the books still hold the bridge, sent, and the vault debited')
  check(!FB.bridgeDue({ vaultUsd: 5, minUsd: 1, on: true, bridges: disk.bridges ?? [] }).go, 'so a restarted sweep would not bridge again')
  // Relay has never seen this fork's deposit: it stays sent, neither failed nor credited
  agent.s.bridges!.at(-1)!.checkedAt = 0
  await frozen(() => A.resolveBridges())
  check(agent.s.bridges!.at(-1)!.status === 'sent', `Relay's status does not move it (${agent.s.bridges!.at(-1)!.status})`)
  writeFileSync(process.env.HANDOFF!, JSON.stringify({ elyTreasury: treasury.address, requestId: b!.requestId, status: 'sent', depositTx: b!.depositTx!, depositId: b!.depositId ?? '', quotedOutWei: b!.quotedOutWei, minOutWei: b!.minOutWei, outUsd: b!.outUsd, sentUsd: b!.sentUsd, at: b!.at } satisfies Handoff))
  // the hub passes on Robinhood Chain's credit: it stops counting here
  A.markBridgesCredited([b!.requestId])
  check(agent.s.bridges!.at(-1)!.status === 'credited' && A.bridgeParts().bridgingUsd === 0, 'once Robinhood Chain credits it, Elysium stops counting it')
  await A.stopAgent(10_000)
  finish()
}

// ------------------------------------------------------------------ Robinhood Chain: credit and burn
const ho = JSON.parse(readFileSync(process.env.HANDOFF!, 'utf8')) as Handoff
const { RatchetLp } = await import('./propamm/ratchetLp.ts')
const { findRatchetPool } = await import('./agent/ratchetPool.ts')
const { adminRefusal } = await import('./adminpolicy.ts')
console.log(`Robinhood Chain fork at ${FORK} (block ${BigInt(await fork('eth_blockNumber'))}); treasury ${treasury.address}`)
const real = { robinhood: { ...TREASURIES.robinhood }, elysium: { ...TREASURIES.elysium } }
// the forks' treasuries stand for the real ones
;(TREASURIES.robinhood as { address: string }).address = treasury.address
;(TREASURIES.elysium as { address: string }).address = ho.elyTreasury
await fork('anvil_setBalance', [treasury.address, toHex(12n * 10n ** 16n)])
await fork('anvil_setBalance', [trader.address, toHex(10n * 10n ** 18n)])
await fork('anvil_setNextBlockBaseFeePerGas', [RH_GAS])
const probe = await v4.publicPool(10n ** 16n)
if (!probe) throw new Error('no ETH/USDG pool on the fork')
const E = Number(probe.out) / 1e6 / 0.01
agent.s.ethUsd = E
agent.s.mode = 'live'
agent.s.wallet = treasury.address.toLowerCase()
const ratchet = CONFIG.ratchetAddress as Address
const rp = (await findRatchetPool(ratchet))!
// the $RATCHET pool, read from here on (the burns before this block are not the rehearsal's)
agent.s.ratchet = { address: ratchet, poolId: rp.id, c0: rp.key.currency0, c1: rp.key.currency1, fee: rp.key.fee, tickSpacing: rp.key.tickSpacing, hooks: rp.key.hooks, decimals: 18, supply: 0, burned: 0, price: 0, history: [], burnsFrom: String(await pub.getBlockNumber()), burns: [] }
console.log(`ETH at $${E.toFixed(2)}`)

// 0. the $RATCHET market making, open, with fees owed from a trader's swaps
const lp = new RatchetLp()
A.setOtherNfts(() => lp.nftIds())
await lp.loop()
const lpPos = () => lp.view()?.position
check(lpPos()?.status === 'active', `the $RATCHET market making opened ($${lpPos()?.depositUsd?.toFixed(2)})`)
for (const t of await v4.approvalTxs(ratchet, trader.address)) await send(t as { to: Address; data: Hex; value: bigint })
const buyZ = rp.key.currency1.toLowerCase() === ratchet.toLowerCase()
for (let i = 0; i < 3; i++) {
  await send(v4.swapTx(rp.key, buyZ, 2n * 10n ** 17n, 0n, { wrapFirst: true, recipient: trader.address }) as { to: Address; data: Hex; value: bigint })
  await send(v4.swapTx(rp.key, !buyZ, await tok(ratchet, trader.address), 0n, { recipient: trader.address }) as { to: Address; data: Hex; value: bigint })
}
await lp.loop()
const owedLp = lpPos()?.owedUsd ?? 0
check(owedLp >= 0.25 && lpPos()?.status === 'active', `the market making owes ${money(owedLp)} of fees, not collected (its own collect is hours away)`)

// the dollar picks' fees, held as USDG ($0.42 earned by a closed pick), and a book that says so
const usdgIn = await v4.publicPool(4n * 10n ** 14n)
await send(v4.swapTx(usdgIn!.key, true, 4n * 10n ** 14n, 0n, { recipient: treasury.address }) as { to: Address; data: Hex; value: bigint })
const usdg0 = await tok(ADDR.stable, treasury.address)
const picksBook = { source: 'picks' as const, startedAt: 1_796_900_000_000, realizedUsd: 0.18, vsHoldUsd: 0.18, idle: true }
A.setPropBooks(() => {
  const r = lp.profitBook()
  return [...(r ? [{ source: 'ratchetLp' as const, ...r }] : []), picksBook]
})
A.setCollectForBurn((min) => lp.collectForBurn(min))
A.setStableKept(() => 0n)
check(usdg0 >= 420_000n, `the treasury holds ${Number(usdg0) / 1e6} USDG`)

// 1. $0.18 of picks' fees is too little to change: nothing is sent for it
const n0 = await pub.getTransactionCount({ address: treasury.address })
await frozen(() => A.maybeBookPropProfit(true))
check((await pub.getTransactionCount({ address: treasury.address })) === n0 && (await tok(ADDR.stable, treasury.address)) === usdg0 && !agent.s.propGiven?.picks, 'the dollar picks\' $0.18 waits: under $0.25, no change is sent')
picksBook.realizedUsd = 0.42
picksBook.vsHoldUsd = 0.42

// 2. the Elysium deposit arrives: Relay's solver pays the fork treasury, carrying the deposit id
const solver = privateKeyToAccount(generatePrivateKey())
await fork('anvil_setBalance', [solver.address, toHex(10n ** 18n)])
const sw = createWalletClient({ account: solver, chain: chainDef, transport: http(FORK) })
let relayAnswer: Record<string, unknown> = { status: 'pending', inTxHashes: [ho.depositTx], txHashes: [], originChainId: 99901, destinationChainId: 4663 }
const realFetch = globalThis.fetch
globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
  const url = String(input instanceof Request ? input.url : input)
  if (url.startsWith('https://api.relay.link/intents/status/v3')) return new Response(JSON.stringify(relayAnswer), { status: 200, headers: { 'content-type': 'application/json' } })
  return realFetch(input, init)
}) as typeof fetch
// as the hub passes it on from Elysium's books
A.setBridgesExpected([ho])
const reserved = A.expectedWei()
check(reserved === BigInt(ho.quotedOutWei), `from the deposit on, Robinhood Chain keeps ${(Number(reserved) / 1e18).toFixed(8)} ETH aside for it`)
const early = (await A.adminAction('creditBridge', { requestId: ho.requestId, send: true })) as { credited: boolean; why?: string; final?: boolean }
check(!early.credited && !early.final, `not credited while Relay says pending (${early.why})`)
const fillValue = BigInt(ho.quotedOutWei) - 3n * 10n ** 10n
const fillRc = await receipt(await sw.sendTransaction({ to: treasury.address, value: fillValue, data: ho.depositId as Hex }))
relayAnswer = { ...relayAnswer, status: 'success', txHashes: [fillRc.transactionHash] }
const vBefore = BigInt(agent.s.feeEth)
const dry = (await A.adminAction('creditBridge', { requestId: ho.requestId })) as { wouldCredit?: number }
check(dry.wouldCredit !== undefined && BigInt(agent.s.feeEth) === vBefore, `without "send": true it only checks (would credit ${dry.wouldCredit} ETH)`)
const cr = (await A.adminAction('creditBridge', { requestId: ho.requestId, send: true })) as { credited: boolean; why?: string }
check(cr.credited && BigInt(agent.s.feeEth) - vBefore === fillValue, `credited after Relay and both chains confirmed it: the fill's ${(Number(fillValue) / 1e18).toFixed(8)} ETH joined the vault${cr.credited ? '' : ` (${cr.why})`}`)
check(A.expectedWei() === 0n && !!agent.s.bridgedIn?.[fillRc.transactionHash.toLowerCase()], 'its reservation ends and the fill is written down')
let again = ''
await A.adminAction('creditBridge', { requestId: ho.requestId, send: true }).catch((e: Error) => { again = e.message })
A.setBridgesExpected([ho])
check(again !== '' && A.expectedWei() === 0n && BigInt(agent.s.feeEth) - vBefore === fillValue, `credited once: asked again (${again}) and passed on again by the hub, nothing more`)
let byHand = ''
await A.adminAction('feesArrived', { tx: fillRc.transactionHash, send: true }).catch((e: Error) => { byHand = e.message })
check(/credited already/.test(byHand), `nor by hand (${byHand})`)
let ipc = ''
await A.adminAction('bridgesPending', {}).catch((e: Error) => { ipc = e.message })
check(ipc === 'unknown action' && adminRefusal('feesArrivedOverride', { send: true }, false) !== null, 'the hub\'s bridge messages are not admin actions; booking a fill by override needs the owner\'s second step')

// 3. the real 11 December fill, read through the fork, passes the same checks with the real treasuries
const f11 = await A.readFill(DEC11_FILL.fillTx)
const elyRead = createPublicClient({ transport: http(process.env.FORK_URL_ELYSIUM!) })
const d11 = await elyRead.getTransaction({ hash: DEC11_FILL.depositTx as Hex })
const status11 = { status: 'success', inTxHashes: [DEC11_FILL.depositTx], txHashes: [DEC11_FILL.fillTx], originChainId: 99901, destinationChainId: 4663 }
const exp11 = { requestId: '0x' + '11'.repeat(32), depositTx: DEC11_FILL.depositTx, depositId: '0x93f7462eb917282f211fddc78f0236a5bf1b984cddb34b35c79086f64b0a236a', quotedOutWei: 699_007_837_698_880n, minOutWei: (699_007_837_698_880n * 96n) / 100n }
const c11 = FB.bridgeCredit({ expected: exp11, status: status11, depositFrom: d11.from, fill: f11, credited: {}, from: real.elysium, to: real.robinhood })
check(c11.ok && c11.wei === BigInt(DEC11_FILL.wei) && f11?.to?.toLowerCase() === real.robinhood.address.toLowerCase(), `the real 11 December fill (${DEC11_FILL.fillTx.slice(0, 10)}…) read from the chain: ${c11.ok ? `${Number(c11.wei) / 1e18} ETH to the treasury, from the Elysium treasury's deposit` : c11.why}`)
const dup11 = FB.bridgeCredit({ expected: exp11, status: status11, depositFrom: d11.from, fill: f11, credited: { [DEC11_FILL.fillTx]: DEC11_FILL }, from: real.elysium, to: real.robinhood })
check(!dup11.ok, `and it can never be credited again: the books hold it as booked by hand (${dup11.ok ? '' : dup11.why})`)

// 4. what waits to be burned passes $3: the trigger
const rlpBook = lp.profitBook()
const rlpDue = rlpBook ? Math.max(0, rlpBook.realizedUsd - (agent.s.propGiven?.ratchetLp?.usd ?? 0)) : 0
const totalNow = FB.toBurn({ vaultUsd: vaultUsd(), agentOwedUsd: 0, feeTokensUsd: 0, ratchetLpOwedUsd: lpPos()?.owedUsd ?? 0, booksUsd: rlpDue + 0.42 }).totalUsd
if (totalNow <= 3.01) await frozen(async () => { agent.s.feeEth = (BigInt(agent.s.feeEth) + wei(3.05 - totalNow, E)).toString() })
const total = FB.toBurn({ vaultUsd: vaultUsd(), agentOwedUsd: 0, feeTokensUsd: 0, ratchetLpOwedUsd: lpPos()?.owedUsd ?? 0, booksUsd: rlpDue + 0.42 }).totalUsd
const clear = FB.clearable([vaultUsd(), lpPos()?.owedUsd ?? 0], 0.25) + rlpDue + 0.42
const go = FB.burnAllDue({ totalUsd: total, clearableUsd: clear, thresholdUsd: CONFIG.burnAllUsd, minUsd: 0.25, now: Date.now(), cooldownMs: 3_600_000, inFlight: false })
check(go.go, `the trigger fires: ${go.why}`)

// 5. the owner's switch holds it: nothing is sent
await A.adminAction('burnAllOff', { why: 'rehearsal' })
const n1 = await pub.getTransactionCount({ address: treasury.address })
let off = ''
await A.adminAction('burnAll', { send: true }).catch((e: Error) => { off = e.message })
check(/off/.test(off) && (await pub.getTransactionCount({ address: treasury.address })) === n1, `with burnAllOff the burn-all is refused and nothing is sent (${off})`)
await A.adminAction('burnAllOn', {})

// 6. the burn-all
const dead0 = await tok(ratchet, DEAD)
const w0 = await bal(treasury.address)
const fees0 = lpPos()!.feesUsd
const b0 = agent.s.buybacks.length
const r = (await A.adminAction('burnAll', { send: true })) as { ok?: boolean; steps?: string[]; burned?: number; tx?: string; pending?: boolean }
for (const s of r.steps ?? []) console.log(`  ${s}`)
const lpAfter = lpPos()!
check(lpAfter.feesUsd > fees0 && (lpAfter.owedUsd ?? 0) < 0.05 && (agent.s.propGiven?.ratchetLp?.usd ?? 0) > 0, `the market making's fees were collected (its $RATCHET half burned at once) and its ETH half set aside (${money(agent.s.propGiven?.ratchetLp?.usd ?? 0)})`)
const usdg1 = await tok(ADDR.stable, treasury.address)
const picksEv = agent.s.events.find((e) => /dollar pick fees to the burn/.test(e.title))
check(usdg0 - usdg1 === 420_000n && Math.abs((agent.s.propGiven?.picks?.usd ?? 0) - 0.42) < 1e-9 && !!picksEv, `the dollar picks' $0.42 of USDG was changed into ETH for the vault (${picksEv?.detail})`)
const bb = agent.s.buybacks.slice(b0)
const dead1 = await tok(ratchet, DEAD)
check(r.ok === true && bb.length === 1 && bb[0].auto === true && dead1 > dead0, `one buyback burned ${(Number(dead1 - dead0) / 1e18).toFixed(0)} RATCHET to the dead address with ${money(bb[0]?.usd ?? 0)}`)
const brc = r.tx ? await receipt(r.tx) : undefined
const toDead = (brc?.logs ?? []).some((l: { address: string; topics: string[] }) => l.address.toLowerCase() === ratchet.toLowerCase() && l.topics[0] === '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef' && `0x${l.topics[2].slice(26)}`.toLowerCase() === DEAD.toLowerCase())
const ev = agent.s.events.filter((e) => e.kind === 'buyback' && e.title.startsWith('Bought back')).at(-1)
check(toDead && /burned automatically/.test(ev?.detail ?? '') && !/operator/.test(ev?.detail ?? ''), `the buyback sent $RATCHET straight to the dead address, labelled automatic (${ev?.detail})`)
check(vaultUsd() < 0.25 && !agent.s.burnAllPending && !(agent.s.sends ?? []).length, `the vault is empty (${money(vaultUsd())} left), nothing pending, no send left open`)
const gasBuy = brc ? (Number(BigInt(brc.gasUsed)) * 0.02e-9 * E) : 0
check(gasBuy > 0 && gasBuy < 0.02, `the buyback's gas at Robinhood Chain's 0.02 gwei: ${money(gasBuy)} (${BigInt(brc?.gasUsed ?? 0)} gas)`)
const w1 = await bal(treasury.address)
check(w1 >= A.feeFloorWei(), `the wallet keeps the gas floor (${Number(w1) / 1e18} ETH, floor ${Number(A.feeFloorWei()) / 1e18})`)
console.log(`  wallet ${Number(w0) / 1e18} -> ${Number(w1) / 1e18} ETH`)
let soon = ''
await A.adminAction('burnAll', { send: true }).catch((e: Error) => { soon = e.message })
check(/less than an hour/.test(soon), `at most one an hour (${soon})`)

// 7. a restart in the middle of a buyback that landed: the fees are spent once
const seed = async (usdAmt: number) => frozen(async () => {
  agent.s.feeEth = (BigInt(agent.s.feeEth) + wei(usdAmt, E)).toString()
  agent.s.lastBurnAll = undefined
})
await seed(1)
const vaultA = BigInt(agent.s.feeEth)
const deadA = await tok(ratchet, DEAD)
crash = { to: ADDR.universalRouter.toLowerCase(), mode: 'forward' }
void A.adminAction('burnAll', { send: true }).catch(() => {})
for (let i = 0; i < 600 && !crash.hash; i++) await sleep(100)
const crashHash = crash.hash
await receipt(crashHash!)
// the process dies here: its books are what it saved, its memory is gone
agent.s = loadState()!
agent.busy = false
const recA = (agent.s.sends ?? [])[0]
check(!!recA && recA.kind === 'buyback' && recA.hashes.includes(crashHash!) && BigInt(agent.s.feeEth) === vaultA - BigInt(recA.wei), 'the books saved before the broadcast hold the send and its hash, the vault already debited')
const bA = agent.s.buybacks.length
await frozen(() => A.resolveSends())
const deadB = await tok(ratchet, DEAD)
check(agent.s.buybacks.length === bA + 1 && agent.s.buybacks.at(-1)!.tx === crashHash && !(agent.s.sends ?? []).length && BigInt(agent.s.feeEth) === vaultA - BigInt(recA.wei) && deadB > deadA, 'after the restart the landed buyback is recorded once and its fees stay spent')
await frozen(() => A.resolveSends())
check(agent.s.buybacks.length === bA + 1 && BigInt(agent.s.feeEth) === vaultA - BigInt(recA.wei), 'settling again changes nothing')

// 8. a restart before the buyback left: the fees come back once it can no longer land
crash = undefined
await seed(1)
const vaultC = BigInt(agent.s.feeEth)
crash = { to: ADDR.universalRouter.toLowerCase(), mode: 'drop' }
void A.adminAction('burnAll', { send: true }).catch(() => {})
for (let i = 0; i < 600 && !crash.hash; i++) await sleep(100)
await sleep(300)
agent.s = loadState()!
agent.busy = false
const recC = (agent.s.sends ?? [])[0]
check(!!recC && recC.hashes.length === 1 && BigInt(agent.s.feeEth) === vaultC - BigInt(recC.wei), 'a buyback signed and never broadcast is in the books, its fees out of the vault')
const bC = agent.s.buybacks.length
await frozen(() => A.resolveSends())
check((agent.s.sends ?? []).length === 1 && BigInt(agent.s.feeEth) === vaultC - BigInt(recC.wei), 'unknown to the node for minutes only: it waits, the fees stay out')
agent.s.sends![0].at -= 31 * 60_000
await frozen(() => A.resolveSends())
check(!(agent.s.sends ?? []).length && BigInt(agent.s.feeEth) === vaultC && agent.s.buybacks.length === bC, 'unknown for over 30 minutes: its fees are back in the vault, exactly, and no buyback is recorded')
crash = undefined

// 9. never below the gas floor: the wallet just over the vault and the floor
await frozen(async () => { agent.s.lastBurnAll = undefined })
const floor = A.feeFloorWei()
await fork('anvil_setBalance', [treasury.address, toHex(BigInt(agent.s.feeEth) / 2n + floor)])
const n2 = await pub.getTransactionCount({ address: treasury.address })
const wF0 = await bal(treasury.address)
const rF = (await A.adminAction('burnAll', { send: true })) as { ok?: boolean; tx?: string; pending?: boolean }
const wF1 = await bal(treasury.address)
const gasF = rF.tx ? (await receipt(rF.tx)) : undefined
const gasWeiF = gasF ? BigInt(gasF.gasUsed) * BigInt(gasF.effectiveGasPrice) : 0n
check(wF1 + gasWeiF >= floor && (await pub.getTransactionCount({ address: treasury.address })) > n2, `the buyback spent only what is over the 0.0005 ETH floor (${Number(wF0 - wF1 - gasWeiF) / 1e18} ETH spent, ${Number(wF1 + gasWeiF) / 1e18} ETH left before gas)`)
check(rF.pending === true && !!agent.s.burnAllPending && vaultUsd() > 0.25, `the rest of the vault (${money(vaultUsd())}) stays pending for the next try`)
await A.adminAction('burnAllOff', { why: 'end of the rehearsal' })
check(!agent.s.burnAllPending, 'the owner\'s switch also ends a pending burn-all')
finish()
