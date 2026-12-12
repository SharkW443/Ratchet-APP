// Automatic burn-all rehearsal on local forks of both chains: the real agent code, live, with fresh
// treasuries, and the real hub sequence (server/burnAllHub.ts) deciding from what each chain's agent
// reports (server/agent/waiting.ts, as the worker reports it). Nothing here touches mainnet; the only
// outside calls are reads (Relay quotes for the Elysium deposits, and the 11 December fill and deposit
// read through the forks).
//
// This process plays the hub. Each chain's agent runs in its own process, as a worker does, and talks to
// it over the same messages (admin actions, bridgesPending, bridgeSent, bridgesCredited, its live report
// every second); a few test-only commands set the scene and run each chain's own checks.
//   Elysium: the agent opens a HYPE/KNTQ position and a trader's swaps earn it fees. The owner's bridgeOff
//   holds a sweep's bridge; what that sweep could not move counts again only once new fees grow it.
//   Robinhood Chain: a treasury with the $RATCHET market making's fees owed and the dollar picks' fees
//   held as USDG; the real 11 December fill passes the credit checks.
//   The hub: nothing starts at $3.00 or under, nor while the owner's switch is off; once the reports
//   pass $3 one burn-all runs (a second tick meanwhile starts nothing): Elysium collects, sells and
//   bridges, Robinhood Chain keeps the coming ETH aside the moment the hub hears of the deposit, Relay's
//   solver (played here) fills it, the hub credits it once every check passes and counts it once, then
//   Robinhood Chain collects, changes the USDG into ETH (booked from its own Swap log) and burns the
//   vault in one buyback to the dead address. The hour between burn-alls holds after a hub restart, and
//   what cannot be moved never starts one.
//   Crashes: on Elysium a bridge deposit held mid-send (dropped, or forwarded) is settled from the chain
//   after a reload of the books (sent with its deposit id, or failed with the vault given back exactly);
//   on Robinhood Chain a buyback likewise, also through failing receipt reads (never refunded on a read
//   that failed) and a nonce taken by another transaction (refunded only once that has held 5 minutes).
//   The owner's switch stops a burn-all in the middle, before the buyback; a change of the picks' fees
//   waits while an earlier one has no known outcome; and nothing is spent below the gas floor.
//   1. start the forks:
//      anvil --fork-url https://rpc.mainnet.chain.robinhood.com --fork-header "user-agent: curl/8.5.0" --port 8601
//      anvil --fork-url https://rpc.elysium.kinetiq.xyz --port 8602
//   2. FORK_URL_ROBINHOOD=http://127.0.0.1:8601 FORK_URL_ELYSIUM=http://127.0.0.1:8602 npm run burnall-rehearsal
// Both forks are put back as they were at the end (evm_snapshot / evm_revert).
import { spawn, type ChildProcess } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createPublicClient, createWalletClient, http, keccak256, parseTransaction, toHex, type Address, type Hex } from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'

type Obj = Record<string, any>
const PHASE = process.argv.find((a) => a.startsWith('--phase='))?.slice(8)
const RH_FORK = process.env.FORK_URL_ROBINHOOD || 'http://127.0.0.1:8601'
const ELY_FORK = process.env.FORK_URL_ELYSIUM || 'http://127.0.0.1:8602'
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const money = (x: number) => `$${(Number(x) || 0).toFixed(4)}`
const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0)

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

function makeChecks(tag: string) {
  const list: { ok: boolean; label: string }[] = []
  const check = (ok: boolean, label: string) => {
    list.push({ ok, label })
    console.log(`${ok ? 'ok  ' : 'FAIL'} ${tag}${label}`)
  }
  return { list, check }
}

// ------------------------------------------------------------------ the hub: this process

if (!PHASE) {
  const { burnAllHub, countedLives } = await import('./burnAllHub.ts')
  const { list: checks, check } = makeChecks('[hub] ')
  const snaps = { rh: await rpcAt(RH_FORK, 'evm_snapshot'), ely: await rpcAt(ELY_FORK, 'evm_snapshot') }
  // the forks' treasuries stand for the real ones, on both sides
  const keys = { robinhood: generatePrivateKey(), elysium: generatePrivateKey() }
  const addrs = { robinhood: privateKeyToAccount(keys.robinhood).address, elysium: privateKeyToAccount(keys.elysium).address }
  type Kid = { chain: string; tag: string; proc: ChildProcess; alive: boolean; live?: Obj; out: string; buf: string; answers: Map<number, (m: Obj) => void>; notes: Obj[]; waiting: (() => void)[]; passed: number; failed: number }
  const kids: Record<string, Kid> = {}
  let mid = 0
  const start = (chain: string, tag: string) => {
    const proc = spawn(process.execPath, ['--experimental-strip-types', '--disable-warning=ExperimentalWarning', fileURLToPath(import.meta.url), `--phase=${chain}`], {
      env: { ...process.env, FORK_URL: chain === 'elysium' ? ELY_FORK : RH_FORK, FORK_URL_ELYSIUM: ELY_FORK, REHEARSAL_KEY: keys[chain as keyof typeof keys], REHEARSAL_TREASURY_ROBINHOOD: addrs.robinhood, REHEARSAL_TREASURY_ELYSIUM: addrs.elysium },
      stdio: ['ignore', 'pipe', 'inherit', 'ipc'],
    })
    const k: Kid = { chain, tag, proc, alive: true, out: '', buf: '', answers: new Map(), notes: [], waiting: [], passed: 0, failed: 1 }
    proc.stdout!.on('data', (d: Buffer) => {
      k.out += d.toString()
      k.buf += d.toString()
      const lines = k.buf.split('\n')
      k.buf = lines.pop() ?? ''
      for (const l of lines) console.log(`${tag} ${l}`)
    })
    proc.on('message', (m: Obj) => {
      if (m?.type === 'live') k.live = m.live
      else if (m?.type === 'answer') {
        k.answers.get(m.id)?.(m)
        k.answers.delete(m.id)
      } else if (m?.type === 'note') {
        k.notes.push(m)
        for (const w of k.waiting.splice(0)) w()
        // Relay's answer once the solver filled the deposit on Robinhood Chain, for Elysium to read
        if (m.name === 'filled') void cmd('elysium', 'relay', m.data).catch((e: Error) => check(false, `passing Relay's answer to Elysium: ${e.message}`))
      }
    })
    proc.on('exit', () => {
      k.alive = false
      if (k.buf) console.log(`${tag} ${k.buf}`)
      const m = [...k.out.matchAll(/(\d+) passed, (\d+) failed/g)].at(-1)
      if (m) {
        k.passed = Number(m[1])
        k.failed = Number(m[2])
      }
      for (const [, f] of k.answers) f({ error: `the ${chain} process ended` })
      k.answers.clear()
      for (const w of k.waiting.splice(0)) w()
    })
    kids[chain] = k
    return k
  }
  const request = (chain: string, msg: Obj, ms: number) =>
    new Promise<any>((resolve, reject) => {
      const k = kids[chain]
      if (!k?.alive) return reject(new Error(`the ${chain} process is not running`))
      const id = ++mid
      const timer = setTimeout(() => {
        k.answers.delete(id)
        reject(new Error(`${chain}: no answer to ${msg.action ?? msg.name} within ${ms / 1000}s`))
      }, ms)
      k.answers.set(id, (m) => {
        clearTimeout(timer)
        if (m.error !== undefined) reject(new Error(String(m.error)))
        else resolve(m.result)
      })
      k.proc.send({ ...msg, id })
    })
  const askKid = (chain: string, action: string, args: Obj = {}) => request(chain, { type: 'admin', action, args }, 600_000)
  const cmd = (chain: string, name: string, data: Obj = {}) => request(chain, { type: 'cmd', name, data }, 1_200_000)
  const note = async (chain: string, name: string, ms: number) => {
    const k = kids[chain]
    for (const end = Date.now() + ms; Date.now() < end; ) {
      const i = k.notes.findIndex((n) => n.name === name)
      if (i >= 0) return k.notes.splice(i, 1)[0].data as Obj
      if (!k.alive) throw new Error(`the ${chain} process ended before "${name}"`)
      await new Promise<void>((r) => {
        k.waiting.push(r)
        setTimeout(r, 1000)
      })
    }
    throw new Error(`${chain}: no "${name}" within ${ms / 1000}s`)
  }
  /** A chain's report, read now (as the hub reads world.live). */
  const refresh = async (chain: string) => (kids[chain].live = await cmd(chain, 'report'))
  const totalOf = (l: Obj | undefined) => Number(l?.toBurn?.totalUsd) || 0
  const movableOf = (l: Obj | undefined) => Number(l?.toBurn?.clearableUsd) || 0

  // the hub's dependencies, as server/hub.ts gives them, with what it sends and asks written down
  const sent: { chain: string; msg: Obj; at: number }[] = []
  const asked: { chain: string; action: string; at: number; result: Obj }[] = []
  let atBurnAll: Obj[] | undefined
  const deps = {
    chains: ['robinhood', 'elysium'],
    ratchetChain: 'robinhood',
    live: (c: string) => kids[c]?.live,
    up: (c: string) => Boolean(kids[c]?.alive),
    ask: async (c: string, action: string, args: Obj) => {
      // both reports as the hub holds them when it asks for the buyback: to check the bridge counts once
      if (c === 'robinhood' && action === 'burnAll') atBurnAll = [kids.robinhood.live!, kids.elysium.live!]
      const r = await askKid(c, action, args)
      asked.push({ chain: c, action, at: Date.now(), result: r })
      return r
    },
    send: (c: string, msg: Obj) => {
      sent.push({ chain: c, msg, at: Date.now() })
      kids[c]?.proc.send(msg)
    },
    stopping: () => false,
    thresholdUsd: 3,
    // a minute's wait and a report's delay, shortened
    pollMs: 1000,
    settleMs: 2500,
    bridgeWaitMs: 300_000,
    log: (line: string) => console.log(`[hub] ${line}`),
  }

  try {
    start('elysium', '[ely]')
    start('robinhood', '[rh] ')
    await Promise.all([note('elysium', 'ready', 1_200_000), note('robinhood', 'ready', 1_200_000)])
    const hub = burnAllHub(deps)

    // 1. the trigger reads the chains' own reports, nothing else
    await Promise.all([refresh('elysium'), refresh('robinhood')])
    const d0 = hub.decide() as Obj
    const r0 = kids.robinhood.live!
    const e0 = kids.elysium.live!
    console.log(`[hub] Robinhood Chain reports ${money(totalOf(r0))} waiting (${money(movableOf(r0))} movable), Elysium ${money(totalOf(e0))} (${money(movableOf(e0))} movable)`)
    check(Math.abs(d0.totalUsd - (totalOf(r0) + totalOf(e0))) < 1e-9 && Math.abs(d0.clearableUsd - (movableOf(r0) + movableOf(e0))) < 1e-9 && movableOf(r0) > 0 && movableOf(e0) > 0, `the hub adds up the chains' own reports: ${money(d0.totalUsd)} waits, ${money(d0.clearableUsd)} of it can be moved`)
    if (d0.totalUsd <= 3) check(!d0.go && /not more than \$3\.00/.test(d0.why), `at $3.00 or less nothing starts (${d0.why})`)
    else console.log('[hub] already over $3 before the seed: the "$3.00 or less" case is left to the unit tests')

    // 2. the owner's switch holds it
    await askKid('robinhood', 'burnAllOff', { why: 'rehearsal' })
    await refresh('robinhood')
    const dOff = hub.decide()
    check(!dOff.go && /switched the automatic burn-all off/.test(dOff.why), `with the owner's burnAllOff the hub starts nothing (${dOff.why})`)
    await askKid('robinhood', 'burnAllOn', {})

    // 3. earlier fees in Robinhood Chain's vault take what waits over $3
    if (d0.totalUsd <= 3.01) await cmd('robinhood', 'seed', { usd: 3.05 - d0.totalUsd })
    await Promise.all([refresh('elysium'), refresh('robinhood')])
    const d1 = hub.decide()
    check(d1.go, `over $3 the trigger fires: ${d1.why}`)

    // 4. the burn-all, as the hub runs it
    const run = hub.tick()
    const second = await hub.tick()
    check(!second.started && /running/.test(second.why), `a second tick while it runs starts nothing (${second.why})`)
    const t1 = await Promise.race([run, sleep(1_200_000).then(() => ({ started: false, why: 'it did not end within 20 minutes', result: undefined }))])
    const res = (t1.result ?? {}) as Obj
    const sweep = (res.elysium ?? {}) as Obj
    const burn = (res.robinhood ?? {}) as Obj
    for (const s of sweep.steps ?? []) console.log(`[hub]   elysium: ${s}`)
    for (const s of burn.steps ?? []) console.log(`[hub]   robinhood: ${s}`)
    const requestId = String(sweep.requestId ?? '').toLowerCase()
    check(t1.started && sweep.bridged === true && /^0x[0-9a-f]{64}$/.test(requestId), `Elysium went first: its fees collected, sold and bridged (${requestId.slice(0, 10)}…)`)
    const sweptAt = asked.find((a) => a.chain === 'elysium' && a.action === 'burnAllSweep')?.at ?? 0
    const push = sent.find((s) => s.chain === 'robinhood' && s.msg.type === 'bridgeSent')
    const listedFirst = sent.some((s) => s.msg.type === 'bridgesPending' && s.at <= (push?.at ?? 0) && (s.msg.list as Obj[]).some((b) => String(b.requestId).toLowerCase() === requestId))
    check(!!push && String(push.msg.bridge?.requestId).toLowerCase() === requestId && push.at - sweptAt < 1000 && !listedFirst, `the hub told Robinhood Chain of the deposit the moment Elysium answered (${push ? push.at - sweptAt : '?'} ms), before any minute's list`)
    const reserved = await note('robinhood', 'reserved', 60_000).catch(() => undefined)
    check(!!reserved && reserved.wei === String(push?.msg.bridge?.quotedOutWei), `Robinhood Chain kept ${reserved ? (Number(reserved.wei) / 1e18).toFixed(8) : '?'} ETH aside for it from then on`)
    const credit = asked.find((a) => a.chain === 'robinhood' && a.action === 'creditBridge' && a.result?.credited)
    const burnAsk = asked.find((a) => a.chain === 'robinhood' && a.action === 'burnAll')
    check(!!credit && !!burnAsk && credit.at <= burnAsk.at, `the hub credited it on Robinhood Chain once Relay said it arrived, then asked for the buyback (${credit ? `${credit.result.eth} ETH` : 'no credit'})`)
    if (atBurnAll) {
      const raw = sum(atBurnAll.map(totalOf))
      const once = sum(countedLives(atBurnAll).map(totalOf))
      const eb = ((atBurnAll[1]?.burnAll?.bridges ?? []) as Obj[]).find((b) => String(b.requestId).toLowerCase() === requestId)
      const inVault = ((atBurnAll[0]?.burnAll?.credited ?? []) as string[]).map((x) => x.toLowerCase()).includes(requestId)
      const still = eb && ['sending', 'sent', 'arrived'].includes(eb.status) ? Number(eb.outUsd) : 0
      check(inVault && Math.abs(raw - once - still) < 1e-6, `counted once: with the fill in Robinhood Chain's vault and Elysium still showing the bridge ${eb?.status ?? 'closed'}, ${money(raw)} reported counts as ${money(once)}`)
    } else check(false, 'the hub never asked Robinhood Chain for the buyback')
    check(burn.ok === true && typeof burn.tx === 'string', `then Robinhood Chain collected, set aside and burned (${burn.tx ?? burn.error ?? burn.why})`)
    await cmd('elysium', 'afterSweep', { requestId })
    await cmd('robinhood', 'afterBurnAll', { result: burn, requestId })

    // 5. Elysium hears of the credit at the hub's next minute, and stops counting the bridge
    await hub.shareBridges()
    check(sent.some((s) => s.chain === 'elysium' && s.msg.type === 'bridgesCredited' && (s.msg.ids as string[]).map((x) => x.toLowerCase()).includes(requestId)), 'the hub told Elysium that Robinhood Chain credited it')
    await cmd('elysium', 'credited', { requestId })

    // 6. an hour between burn-alls, also for a hub that just restarted
    const before = (await cmd('robinhood', 'seed', { usd: 3.2 })) as { feeEth: string }
    await Promise.all([refresh('elysium'), refresh('robinhood')])
    const d2 = hub.decide()
    const hub2 = burnAllHub(deps)
    const d3 = hub2.decide()
    check(!d2.go && /less than an hour/.test(d2.why) && !d3.go && /less than an hour/.test(d3.why), `$3.20 of new fees within the hour start nothing, also for a hub that just restarted (${d3.why})`)
    await cmd('robinhood', 'later')
    await refresh('robinhood')
    const d4 = hub2.decide()
    check(d4.go, `an hour after Robinhood Chain's last burn-all started, it would go (${d4.why})`)
    await cmd('robinhood', 'setVault', before)

    // 7. what cannot be moved never starts one: $3.50 in Elysium's vault with its bridge off
    await askKid('elysium', 'bridgeOff', { why: 'rehearsal' })
    const elyBefore = (await cmd('elysium', 'seed', { usd: 3.5 })) as { feeEth: string }
    await Promise.all([refresh('elysium'), refresh('robinhood')])
    const d5 = hub2.decide()
    check(!d5.go && /can be moved/.test(d5.why) && totalOf(kids.elysium.live) > 3, `${money(totalOf(kids.elysium.live))} on Elysium with its bridge off, nothing that can be moved: nothing starts (${d5.why})`)
    await cmd('elysium', 'setVault', elyBefore)
    await askKid('elysium', 'bridgeOn', {})

    // 8. crashes in the middle of a send, on each chain
    await Promise.all([cmd('elysium', 'crashes'), cmd('robinhood', 'crashes')])
  } catch (e) {
    check(false, `the rehearsal stopped: ${(e as Error).message}`)
  } finally {
    await Promise.all(['elysium', 'robinhood'].map((c) => (kids[c]?.alive ? cmd(c, 'finish').catch(() => {}) : undefined)))
    for (let i = 0; i < 100 && Object.values(kids).some((k) => k.alive); i++) await sleep(100)
    for (const k of Object.values(kids)) if (k.alive) k.proc.kill('SIGKILL')
    await rpcAt(RH_FORK, 'evm_revert', [snaps.rh]).catch(() => {})
    await rpcAt(ELY_FORK, 'evm_revert', [snaps.ely]).catch(() => {})
  }
  const hubFailed = checks.filter((c) => !c.ok)
  const ely = kids.elysium ?? { passed: 0, failed: 1 }
  const rh = kids.robinhood ?? { passed: 0, failed: 1 }
  console.log(`\nburn-all rehearsal: hub ${checks.length - hubFailed.length} passed, ${hubFailed.length} failed; Elysium ${ely.passed} passed, ${ely.failed} failed; Robinhood Chain ${rh.passed} passed, ${rh.failed} failed`)
  for (const f of hubFailed) console.log(`  FAIL [hub] ${f.label}`)
  const passed = checks.length - hubFailed.length + ely.passed + rh.passed
  const failed = hubFailed.length + ely.failed + rh.failed
  console.log(`${passed} passed, ${failed} failed`)
  process.exit(failed ? 1 : 0)
}

// ------------------------------------------------------------------ a chain's agent: fork access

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
/** The node's reads of transactions failing (as a node behind answers "header not found"). */
let flaky = false
/** Requests that `match` held until released (to act in the middle of a burn-all). */
let gate: { match: (req: { method: string; params?: unknown[] }) => boolean; hits: number; open: Promise<void>; release: () => void } | undefined
let lock: Promise<unknown> = Promise.resolve()
async function handle(req: { id: unknown; method: string; params?: unknown[] }): Promise<unknown> {
  if (flaky && (req.method === 'eth_getTransactionReceipt' || req.method === 'eth_getTransactionByHash')) return { jsonrpc: '2.0', id: req.id, error: { code: -32000, message: 'header not found' } }
  if (gate?.match(req)) {
    gate.hits++
    await gate.open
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
  await lock
  if (req.method === 'eth_sendRawTransaction') {
    const raw = String(req.params?.[0]) as Hex
    const tx = parseTransaction(raw)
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
const treasuryKey = process.env.REHEARSAL_KEY as Hex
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
const W = await import('./agent/waiting.ts')
const { isLive, walletEth } = await import('./agent/trader.ts')
const { CONFIG } = await import('./agent/config.ts')
const { TREASURIES } = await import('./agent/relay.ts')
const FB = await import('./agent/feeBooks.ts')
const { loadState, DEC11_FILL } = await import('./agent/state.ts')
const { agent } = A
const real = { robinhood: { ...TREASURIES.robinhood }, elysium: { ...TREASURIES.elysium } }
// the forks' treasuries stand for the real ones: only a treasury bridges, to the other treasury
;(TREASURIES.robinhood as { address: string }).address = process.env.REHEARSAL_TREASURY_ROBINHOOD!
;(TREASURIES.elysium as { address: string }).address = process.env.REHEARSAL_TREASURY_ELYSIUM!

const { list: checks, check } = makeChecks('')
const finish = () => {
  const failed = checks.filter((c) => !c.ok)
  console.log(`\n${checks.length - failed.length} passed, ${failed.length} failed`)
  for (const f of failed) console.log(`  FAIL ${f.label}`)
  return { passed: checks.length - failed.length, failed: failed.length }
}
const HOUR = 3_600_000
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
/** Earlier fees put in the vault (they stand for fees booked before); returns the vault before. */
const seed = (usdAmt: number) =>
  frozen(async () => {
    const feeEth = agent.s.feeEth
    agent.s.feeEth = (BigInt(agent.s.feeEth) + wei(usdAmt, agent.s.ethUsd)).toString()
    return { feeEth }
  })
/** Waits for the next raw transaction a crash holds. */
async function heldHash() {
  for (let i = 0; i < 1200 && !crash?.hash; i++) await sleep(100)
  if (!crash?.hash) throw new Error(`no transaction reached the held send (agent busy: ${agent.busy}, vault ${money(vaultUsd())}, last events: ${agent.s.events.slice(-3).map((e) => `${e.title}: ${e.detail}`).join(' | ').slice(0, 400)})`)
  return crash.hash
}

// Relay's status, as Relay would answer for the requests this rehearsal fills; any other request is
// asked of Relay itself (which has never seen a fork's deposit)
const relayAnswers = new Map<string, Obj>()
const realFetch = globalThis.fetch
globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
  const url = String(input instanceof Request ? input.url : input)
  if (url.startsWith('https://api.relay.link/intents/status/v3')) {
    const a = relayAnswers.get(String(new URL(url).searchParams.get('requestId')).toLowerCase())
    if (a) return new Response(JSON.stringify(a), { status: 200, headers: { 'content-type': 'application/json' } })
  }
  return realFetch(input, init)
}) as typeof fetch

// ------------------------------------------------------------------ the worker's side of the hub

/** This chain's sources for what waits to be burned (server/worker.ts burnSources), set below. */
let src: import('./agent/waiting.ts').WaitingSources = { books: () => [], ratchetLp: () => null, freeStableUsd: () => 0 }
A.setBurnParts(() => W.movableParts(src))
const liveView = () => ({ chain: CHAIN, mode: isLive() ? 'live' : 'paper', ...W.burnLive(src) })
/** What the agent's tick keeps fresh on Robinhood Chain, where the rehearsal does not run its ticks. */
let stableRaw = 0n
const refreshReads = async () => {
  if (CHAIN !== 'robinhood') return
  stableRaw = await tok(ADDR.stable, treasury.address).catch(() => stableRaw)
  if (!agent.busy) agent.walletWei = await walletEth().catch(() => agent.walletWei)
}
const json = (x: unknown) => JSON.parse(JSON.stringify(x ?? null, (_k, v) => (typeof v === 'bigint' ? v.toString() : v)))
const cmds: Record<string, (data: Obj) => Promise<unknown>> = {
  report: async () => {
    await refreshReads()
    return liveView()
  },
  seed: (d) => seed(Number(d.usd)),
  setVault: (d) => frozen(async () => { agent.s.feeEth = String(d.feeEth) }),
  finish: async () => {
    if (CHAIN === 'elysium') await A.stopAgent(10_000).catch(() => {})
    const r = finish()
    setTimeout(() => process.exit(r.failed ? 1 : 0), 200)
    return r
  },
}
/** Every bridgesPending list the hub sent, for the check that the push came first. */
const pendingLists: Obj[][] = []
let onBridgeSent: (b: Obj) => void = () => {}
process.on('message', async (m: Obj) => {
  if (m?.type === 'bridgesPending') {
    pendingLists.push(Array.isArray(m.list) ? m.list : [])
    return A.setBridgesExpected(Array.isArray(m.list) ? m.list : [])
  }
  if (m?.type === 'bridgeSent') {
    A.addBridgeExpected(m.bridge && typeof m.bridge === 'object' ? m.bridge : {})
    return onBridgeSent(m.bridge)
  }
  if (m?.type === 'bridgesCredited') return A.markBridgesCredited(Array.isArray(m.ids) ? m.ids : [])
  if (m?.type !== 'admin' && m?.type !== 'cmd') return
  try {
    const result = m.type === 'admin' ? await A.adminAction(m.action, m.args ?? {}) : await cmds[m.name](m.data ?? {})
    process.send!({ type: 'answer', id: m.id, result: json(result) })
  } catch (e) {
    process.send!({ type: 'answer', id: m.id, error: (e as Error).message })
  }
})
const noteHub = (name: string, data: Obj = {}) => process.send!({ type: 'note', name, data: json(data) })
const reportLoop = () =>
  setInterval(() => {
    void refreshReads().then(() => {
      try {
        process.send!({ type: 'live', live: json(liveView()) })
      } catch (e) {
        console.error('could not report:', (e as Error).message)
      }
    })
  }, 1000)

if (CHAIN === 'elysium') {
  // ---------------------------------------------------------------- Elysium: collect, sell, bridge
  console.log(`Elysium fork at ${FORK} (block ${BigInt(await fork('eth_blockNumber'))}); treasury ${treasury.address}`)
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
  const earn = async (usdAmt: number) => {
    for (let i = 0; i < 64 && pos.pendingUsd < usdAmt; i++) {
      await send(v4.swapTx(pkey, true, 12n * 10n ** 18n, 0n, { recipient: trader.address }) as { to: Address; data: Hex; value: bigint })
      const got = await tok(pick.token, trader.address)
      await send(v4.swapTx(pkey, false, got, 0n, { recipient: trader.address }) as { to: Address; data: Hex; value: bigint })
      if (i % 4 === 3) await ticks(1)
    }
    await ticks(2)
  }
  await earn(0.7)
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

  // 2. the bridge back on, an hour later: what the sweep left counts again only once new fees grow it
  await A.adminAction('bridgeOn', {})
  agent.s.lastBurnAll = undefined
  src = { books: () => [], ratchetLp: () => null, freeStableUsd: () => 0 }
  const l0 = liveView()
  check(l0.toBurn.clearableUsd < 0.25 && vaultUsd() >= 1 && l0.toBurn.totalUsd >= vaultUsd() - 1e-9, `the ${money(vaultUsd())} the sweep could not bridge still waits to be burned, but starts no burn-all by itself (${money(l0.toBurn.clearableUsd)} movable)`)
  await earn(0.35)
  const l1 = liveView()
  check(l1.toBurn.clearableUsd >= 0.25, `new fees (${money(pos.pendingUsd)} owed): Elysium reports ${money(l1.toBurn.clearableUsd)} a burn-all can move`)
  const sweep0 = { vault: BigInt(agent.s.feeEth), bridges: (agent.s.bridges ?? []).length }
  reportLoop()
  noteHub('ready')

  cmds.relay = async (d) => {
    const b = (agent.s.bridges ?? []).find((x) => x.requestId.toLowerCase() === String(d.requestId).toLowerCase())
    relayAnswers.set(String(d.requestId).toLowerCase(), { status: 'success', inTxHashes: [b?.depositTx], txHashes: [d.fillTx], originChainId: 99901, destinationChainId: 4663 })
    // Relay answers at the agent's next ask
    if (b) b.checkedAt = 0
    return {}
  }
  let depositTo = ''
  cmds.afterSweep = async (d) => {
    const b = (agent.s.bridges ?? []).find((x) => x.requestId.toLowerCase() === d.requestId)
    check(!!b && (agent.s.bridges ?? []).length === sweep0.bridges + 1 && ['sent', 'arrived'].includes(b.status), `one bridge was sent by the hub's sweep (${b?.status})`)
    if (!b?.depositTx) return {}
    const rc = await receipt(b.depositTx)
    depositTo = String(rc.to).toLowerCase()
    const dep = FB.depositOf(rc.logs)
    check(rc.status === '0x1' && depositTo === '0x0729e2a4716d9f7dd17858d5d504426d228697f7', `the deposit landed on the fork, sent to Relay's router (${b.depositTx.slice(0, 10)}…)`)
    check(dep?.depositor === treasury.address.toLowerCase() && dep.depositId === b.depositId && dep.amount > 0n, `Relay's depository recorded it for the treasury, deposit id ${dep?.depositId.slice(0, 10)}…, ${Number(dep?.amount ?? 0n) / 1e6} USDC`)
    const dtx = await pub.getTransaction({ hash: b.depositTx as Hex })
    check(dtx.value === BigInt(b.sentWei) && dtx.from.toLowerCase() === treasury.address.toLowerCase() && BigInt(b.sentWei) > sweep0.vault && agent.s.feeEth === '0', `the deposit carried the whole vault, the new fees with it (${money((Number(b.sentWei) / 1e18) * E)}), and the vault holds nothing more`)
    check(BigInt(b.minOutWei) * 10n >= BigInt(b.quotedOutWei) * 9n && b.outUsd > b.sentUsd * 0.9, `Relay quoted ${money(b.outUsd)} to arrive for ${money(b.sentUsd)}, at least ${(Number(b.minOutWei) / 1e18).toFixed(8)} ETH guaranteed`)
    check(b.status !== 'arrived' || Boolean(b.fillTx), `Relay's answer moved it to ${b.status}${b.fillTx ? `, filled by ${b.fillTx.slice(0, 10)}…` : ''}`)
    check(Math.abs(A.bridgeParts().bridgingUsd - b.outUsd) < 1e-9, `until Elysium hears of the credit it still counts it, on its way (${money(A.bridgeParts().bridgingUsd)}); the hub counts it once`)
    let twice = ''
    await A.adminAction('bridgeFees', { send: true }).catch((e: Error) => { twice = e.message })
    check(/one bridge at a time|on its way|waiting to be credited/.test(twice), `a second bridge waits for the first (${twice})`)
    const disk = loadState()!
    const db = (disk.bridges ?? []).find((x) => x.requestId === b.requestId)
    check(!!db && db.depositId === b.depositId && disk.feeEth === '0' && db.hashes.length >= 1, 'after a restart the books still hold the bridge with its deposit id, and the vault debited')
    return {}
  }
  cmds.credited = async (d) => {
    const b = (agent.s.bridges ?? []).find((x) => x.requestId.toLowerCase() === d.requestId)
    check(b?.status === 'credited' && A.bridgeParts().bridgingUsd === 0, `told that Robinhood Chain credited it, Elysium closes the bridge (${b?.status}) and stops counting it`)
    return {}
  }
  cmds.crashes = async () => {
    const router = depositTo || '0x0729e2a4716d9f7dd17858d5d504426d228697f7'
    // a. the deposit reached the node and the process died before hearing back
    await seed(1.2)
    const vF = BigInt(agent.s.feeEth)
    crash = { to: router, mode: 'forward' }
    void A.adminAction('bridgeFees', { send: true }).catch(() => {})
    const hF = await heldHash()
    const rcF = await receipt(hF)
    // the process dies here: its books are what it saved. The dead send still holds the agent, so no
    // tick runs meanwhile; the new process starts with the agent free (below).
    agent.s = loadState()!
    const bF = (agent.s.bridges ?? []).at(-1)!
    check(bF.status === 'sending' && bF.hashes.includes(hF) && BigInt(agent.s.feeEth) === vF - BigInt(bF.sentWei) && BigInt(bF.sentWei) === vF, 'a deposit cut off mid-send: the books saved before its broadcast hold it (sending, its hash) and the vault already debited')
    await A.resolveBridges()
    const depF = FB.depositOf(rcF.logs)
    check(bF.status === 'sent' && bF.depositTx === hF && !!depF && bF.depositId === depF.depositId && agent.s.feeEth === '0', `after the restart it is read from the chain: sent, with the deposit id of its own receipt (${bF.depositId?.slice(0, 10)}…), the vault debited once`)
    const dry = (await A.adminAction('bridgeClose', { requestId: bF.requestId })) as Obj
    const closed = (await A.adminAction('bridgeClose', { requestId: bF.requestId, send: true, why: 'rehearsal: its fill is booked on Robinhood Chain' })) as Obj
    check(!!dry.note && closed.bridge?.status === 'credited' && bF.status === 'credited' && agent.s.feeEth === '0', 'an owner can close a bridge Robinhood Chain booked without Elysium hearing of it (bridgeClose, "send": true); no money moves')
    agent.busy = false
    // b. the deposit never reached the node
    await seed(1.2)
    const vD = BigInt(agent.s.feeEth)
    crash = { to: router, mode: 'drop' }
    void A.adminAction('bridgeFees', { send: true }).catch(() => {})
    await heldHash()
    await sleep(300)
    agent.s = loadState()!
    const bD = (agent.s.bridges ?? []).at(-1)!
    check(bD.status === 'sending' && bD.hashes.length === 1 && BigInt(agent.s.feeEth) === vD - BigInt(bD.sentWei), 'a deposit signed and never broadcast is in the books, its fees out of the vault')
    await A.resolveBridges()
    check(bD.status === 'sending' && BigInt(agent.s.feeEth) === vD - BigInt(bD.sentWei), 'unknown to the node for minutes only: it waits, the fees stay out')
    bD.at -= 31 * 60_000
    await A.resolveBridges()
    check(bD.status === 'failed' && BigInt(agent.s.feeEth) === vD, `unknown for over 30 minutes: failed, and its fees are back in the vault, exactly (${money(vaultUsd())})`)
    crash = undefined
    agent.busy = false
    return {}
  }
} else {
  // ---------------------------------------------------------------- Robinhood Chain: credit and burn
  const { RatchetLp } = await import('./propamm/ratchetLp.ts')
  const { findRatchetPool } = await import('./agent/ratchetPool.ts')
  const { adminRefusal } = await import('./adminpolicy.ts')
  console.log(`Robinhood Chain fork at ${FORK} (block ${BigInt(await fork('eth_blockNumber'))}); treasury ${treasury.address}`)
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
  const lpPos = () => lp.view()?.position as Obj | undefined
  check(lpPos()?.status === 'active', `the $RATCHET market making opened ($${lpPos()?.depositUsd?.toFixed(2)})`)
  for (const t of await v4.approvalTxs(ratchet, trader.address)) await send(t as { to: Address; data: Hex; value: bigint })
  const buyZ = rp.key.currency1.toLowerCase() === ratchet.toLowerCase()
  // one round trip: with the picks' fees and Elysium's, what waits stays at $3 or less until the seed
  for (let i = 0; i < 1; i++) {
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
  const books = () => {
    const r = lp.profitBook()
    return [...(r ? [{ source: 'ratchetLp' as const, ...r }] : []), picksBook]
  }
  A.setPropBooks(books)
  A.setCollectForBurn((min) => lp.collectForBurn(min))
  A.setStableKept(() => 0n)
  // the worker's sources (server/worker.ts burnSources), on the fork
  src = {
    books,
    ratchetLp: () => {
      const r = lpPos()
      return r?.status === 'active' ? { owedUsd: r.owedUsd ?? 0, canCollect: lp.canCollectForBurn() } : null
    },
    freeStableUsd: () => Number(stableRaw) / 1e6,
  }
  check(usdg0 >= 420_000n, `the treasury holds ${Number(usdg0) / 1e6} USDG`)

  // 1. $0.18 of picks' fees is too little to change: nothing is sent for it
  const n0 = await pub.getTransactionCount({ address: treasury.address })
  await frozen(() => A.maybeBookPropProfit(true))
  check((await pub.getTransactionCount({ address: treasury.address })) === n0 && (await tok(ADDR.stable, treasury.address)) === usdg0 && !agent.s.propGiven?.picks, 'the dollar picks\' $0.18 waits: under $0.25, no change is sent')
  picksBook.realizedUsd = 0.42
  picksBook.vsHoldUsd = 0.42

  // 2. the real 11 December fill, read through the fork, passes the credit checks with the real treasuries
  const f11 = await A.readFill(DEC11_FILL.fillTx)
  const elyRead = createPublicClient({ transport: http(process.env.FORK_URL_ELYSIUM!) })
  const d11 = await elyRead.getTransaction({ hash: DEC11_FILL.depositTx as Hex })
  const status11 = { status: 'success', inTxHashes: [DEC11_FILL.depositTx], txHashes: [DEC11_FILL.fillTx], originChainId: 99901, destinationChainId: 4663 }
  const exp11 = { requestId: '0x' + '11'.repeat(32), depositTx: DEC11_FILL.depositTx, depositId: '0x93f7462eb917282f211fddc78f0236a5bf1b984cddb34b35c79086f64b0a236a', quotedOutWei: 699_007_837_698_880n, minOutWei: (699_007_837_698_880n * 96n) / 100n }
  const c11 = FB.bridgeCredit({ expected: exp11, status: status11, depositFrom: d11.from, fill: f11, credited: {}, from: real.elysium, to: real.robinhood })
  check(c11.ok && c11.wei === BigInt(DEC11_FILL.wei) && f11?.to?.toLowerCase() === real.robinhood.address.toLowerCase(), `the real 11 December fill (${DEC11_FILL.fillTx.slice(0, 10)}…) read from the chain: ${c11.ok ? `${Number(c11.wei) / 1e18} ETH to the treasury, from the Elysium treasury's deposit` : c11.why}`)
  const dup11 = FB.bridgeCredit({ expected: exp11, status: status11, depositFrom: d11.from, fill: f11, credited: { [DEC11_FILL.fillTx]: DEC11_FILL }, from: real.elysium, to: real.robinhood })
  check(!dup11.ok, `and it can never be credited again: the books hold it as booked by hand (${dup11.ok ? '' : dup11.why})`)
  const noSender = FB.bridgeCredit({ expected: exp11, status: status11, depositFrom: undefined, fill: f11, credited: {}, from: real.elysium, to: real.robinhood })
  check(!noSender.ok && !noSender.final, `with the deposit's sender not readable yet it waits, and does not give up (${noSender.ok ? '' : noSender.why})`)

  // 3. the owner's switch: the burn-all is refused and nothing is sent
  await A.adminAction('burnAllOff', { why: 'rehearsal' })
  const n1 = await pub.getTransactionCount({ address: treasury.address })
  let off = ''
  await A.adminAction('burnAll', { send: true }).catch((e: Error) => { off = e.message })
  check(/off/.test(off) && (await pub.getTransactionCount({ address: treasury.address })) === n1, `with burnAllOff the burn-all is refused and nothing is sent (${off})`)
  await A.adminAction('burnAllOn', {})

  // the bridge the hub pushes: Robinhood Chain keeps its ETH aside, Relay's solver fills it
  const solver = privateKeyToAccount(generatePrivateKey())
  await fork('anvil_setBalance', [solver.address, toHex(10n ** 18n)])
  const sw = createWalletClient({ account: solver, chain: chainDef, transport: http(FORK) })
  let pushed: Obj | undefined
  let fill: { tx: string; value: bigint } | undefined
  onBridgeSent = (b: Obj) => {
    if (pushed) return
    pushed = b
    const id = String(b.requestId).toLowerCase()
    const listedBefore = pendingLists.some((l) => l.some((x) => String(x.requestId).toLowerCase() === id))
    const reserved = A.expectedWei()
    check(reserved === BigInt(b.quotedOutWei) && !listedBefore, `the moment the hub hears of Elysium's deposit, Robinhood Chain keeps ${(Number(reserved) / 1e18).toFixed(8)} ETH aside for it`)
    noteHub('reserved', { wei: reserved.toString() })
    relayAnswers.set(id, { status: 'pending', inTxHashes: [b.depositTx], txHashes: [], originChainId: 99901, destinationChainId: 4663 })
    void (async () => {
      const early = (await A.adminAction('creditBridge', { requestId: id, send: true })) as Obj
      check(!early.credited && !early.final, `not credited while Relay says pending (${early.why})`)
      const value = BigInt(b.quotedOutWei) - 3n * 10n ** 10n
      const rc = await receipt(await sw.sendTransaction({ to: treasury.address, value, data: b.depositId as Hex }))
      relayAnswers.set(id, { status: 'success', inTxHashes: [b.depositTx], txHashes: [rc.transactionHash], originChainId: 99901, destinationChainId: 4663 })
      fill = { tx: rc.transactionHash, value }
      const vBefore = BigInt(agent.s.feeEth)
      const dry = (await A.adminAction('creditBridge', { requestId: id })) as Obj
      check(dry.wouldCredit !== undefined && BigInt(agent.s.feeEth) === vBefore, `without "send": true it only checks (would credit ${dry.wouldCredit} ETH)`)
      noteHub('filled', { requestId: id, fillTx: rc.transactionHash })
    })().catch((e: Error) => check(false, `Relay's solver could not fill the deposit: ${e.message}`))
  }
  const lp0 = { burned: Number(lpPos()?.burnedRatchet ?? 0), dead: await tok(ratchet, DEAD), buybacks: agent.s.buybacks.length }
  reportLoop()
  noteHub('ready')

  cmds.later = async () => {
    agent.s.lastBurnAll = Date.now() - HOUR - 60_000
    return {}
  }
  cmds.afterBurnAll = async (d) => {
    const r = d.result as Obj
    const id = String(d.requestId)
    const cin = Object.values(agent.s.bridgedIn ?? {}).find((c) => c.requestId === id)
    check(!!fill && !!cin && BigInt(cin.wei) === fill.value && cin.fillTx === fill.tx && !cin.shortWei, `credited after Relay and both chains confirmed it: the fill's ${fill ? (Number(fill.value) / 1e18).toFixed(8) : '?'} ETH, booked once under its request id`)
    check(A.expectedWei() === 0n && !agent.s.bridgesExpected?.[id], 'its reservation ended with the credit')
    const lpAfter = lpPos()!
    check(Number(lpAfter.burnedRatchet) > lp0.burned && (lpAfter.owedUsd ?? 0) < 0.05 && (agent.s.propGiven?.ratchetLp?.usd ?? 0) > 0, `the market making's fees were collected (its $RATCHET half burned at once) and its ETH half set aside (${money(agent.s.propGiven?.ratchetLp?.usd ?? 0)})`)
    const usdg1 = await tok(ADDR.stable, treasury.address)
    const picksEv = agent.s.events.find((e) => /dollar pick fees to the burn/.test(e.title))
    check(usdg0 - usdg1 === 420_000n && Math.abs((agent.s.propGiven?.picks?.usd ?? 0) - 0.42) < 1e-9 && !!picksEv, `the dollar picks' $0.42 of USDG was changed into ETH for the vault (${picksEv?.detail})`)
    if (picksEv?.tx) {
      const prc = await receipt(picksEv.tx)
      const swapLog = (prc.logs as Obj[]).find((l) => l.address.toLowerCase() === ADDR.poolManager.toLowerCase() && l.topics[0] === FB.V4_SWAP_TOPIC)
      const paid = swapLog ? FB.swapOutOf(prc.logs, ADDR.poolManager, swapLog.topics[1], false) : undefined
      const blk = BigInt(prc.blockNumber)
      const rise = (await pub.getBalance({ address: treasury.address, blockNumber: blk })) - (await pub.getBalance({ address: treasury.address, blockNumber: blk - 1n })) + BigInt(prc.gasUsed) * BigInt(prc.effectiveGasPrice)
      check(paid !== undefined && paid === rise && (picksEv.detail ?? '').includes((Number(paid) / 1e18).toPrecision(4)), `booked from its own Swap log: ${paid !== undefined ? (Number(paid) / 1e18).toFixed(10) : '?'} ETH, what the wallet gained in that transaction with its gas added back`)
    } else check(false, 'the change of the dollar picks\' fees has no transaction')
    const bb = agent.s.buybacks.slice(lp0.buybacks)
    const dead1 = await tok(ratchet, DEAD)
    check(r.ok === true && bb.length === 1 && bb[0].auto === true && dead1 > lp0.dead, `one buyback burned ${(Number(dead1 - lp0.dead) / 1e18).toFixed(0)} RATCHET (the market making's fees and the buyback) to the dead address with ${money(bb[0]?.usd ?? 0)}`)
    const brc = r.tx ? await receipt(r.tx) : undefined
    const toDead = (brc?.logs ?? []).some((l: { address: string; topics: string[] }) => l.address.toLowerCase() === ratchet.toLowerCase() && l.topics[0] === '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef' && `0x${l.topics[2].slice(26)}`.toLowerCase() === DEAD.toLowerCase())
    const ev = agent.s.events.filter((e) => e.kind === 'buyback' && e.title.startsWith('Bought back')).at(-1)
    check(toDead && /burned automatically/.test(ev?.detail ?? '') && !/operator/.test(ev?.detail ?? ''), `the buyback sent $RATCHET straight to the dead address, labelled automatic (${ev?.detail})`)
    check(vaultUsd() < 0.25 && !agent.s.burnAllPending && !(agent.s.sends ?? []).length, `the vault is empty (${money(vaultUsd())} left), nothing pending, no send left open`)
    const gasBuy = brc ? Number(BigInt(brc.gasUsed)) * 0.02e-9 * E : 0
    check(gasBuy > 0 && gasBuy < 0.02, `the buyback's gas at Robinhood Chain's 0.02 gwei: ${money(gasBuy)} (${BigInt(brc?.gasUsed ?? 0)} gas)`)
    const w1 = await bal(treasury.address)
    check(w1 >= A.feeFloorWei(), `the wallet keeps the gas floor (${Number(w1) / 1e18} ETH, floor ${Number(A.feeFloorWei()) / 1e18})`)
    const left = liveView()
    check(left.toBurn.clearableUsd < 0.25 && !!agent.s.burnAllLeft, `what the burn-all left is written down: nothing more can be moved (${money(left.toBurn.clearableUsd)})`)
    let soon = ''
    await A.adminAction('burnAll', { send: true }).catch((e: Error) => { soon = e.message })
    check(/less than an hour/.test(soon), `at most one an hour (${soon})`)
    // credited once, however it is asked again
    let again = ''
    await A.adminAction('creditBridge', { requestId: id, send: true }).catch((e: Error) => { again = e.message })
    A.setBridgesExpected([pushed!])
    check(again !== '' && A.expectedWei() === 0n, `credited once: asked again (${again}) and passed on again by the hub, nothing more`)
    let byHand = ''
    await A.adminAction('feesArrived', { tx: fill?.tx, send: true }).catch((e: Error) => { byHand = e.message })
    check(/credited already/.test(byHand), `nor by hand (${byHand})`)
    let ipc = ''
    await A.adminAction('bridgesPending', {}).catch((e: Error) => { ipc = e.message })
    check(ipc === 'unknown action' && adminRefusal('feesArrivedOverride', { send: true }, false) !== null, 'the hub\'s bridge messages are not admin actions; booking a fill by override needs the owner\'s second step')
    return {}
  }
  cmds.crashes = async () => {
    const nonce = () => pub.getTransactionCount({ address: treasury.address })
    // a. switched off and on, a pending burn-all's run of spike-check refusals is over
    agent.s.spikeSince = Date.now() - 2 * HOUR
    agent.s.spikeLast = Date.now() - 60_000
    await A.adminAction('burnAllOff', { why: 'rehearsal' })
    const offSince = agent.s.spikeSince
    await A.adminAction('burnAllOn', {})
    check(offSince === undefined && agent.s.spikeSince === undefined && agent.s.spikeLast === undefined, 'switched off and on, the spike check\'s run of refusals starts again from nothing')

    // b. the owner's switch in the middle of a burn-all: it stops before the buyback
    await seed(1)
    agent.s.lastBurnAll = undefined
    const vB = agent.s.feeEth
    const nB = await nonce()
    const bbB = agent.s.buybacks.length
    let release = () => {}
    // the burn-all's read of the wallet: viem reads a balance through multicall3's getEthBalance (an
    // eth_call) when the chain has multicall3, else with eth_getBalance
    const wallet = treasury.address.slice(2).toLowerCase()
    const readsWallet = (req: { method: string; params?: unknown[] }) => req.method === 'eth_getBalance' || (req.method === 'eth_call' && JSON.stringify(req.params ?? []).toLowerCase().includes(`4d2301cc000000000000000000000000${wallet}`))
    gate = { match: readsWallet, hits: 0, open: new Promise<void>((r) => (release = r)), release: () => release() }
    const busy0 = agent.busy
    const running = (A.adminAction('burnAll', { send: true }) as Promise<Obj>).catch((e: Error) => ({ ok: false, error: e.message }) as Obj)
    // it has started (it holds the agent, its start written down) and waits on its read of the wallet
    let waited = 0
    for (; waited < 600 && !(agent.busy && agent.s.lastBurnAll && gate.hits); waited++) await sleep(50)
    await sleep(200)
    console.log(`  the burn-all started (agent busy before: ${busy0}, held reads: ${gate.hits}, waited ${waited * 50} ms)`)
    await A.adminAction('burnAllOff', { why: 'rehearsal: stop it now' })
    gate.release()
    gate = undefined
    const rB = await running
    check(rB.ok === false && rB.stopped === true && agent.s.buybacks.length === bbB && (await nonce()) === nB && agent.s.feeEth === vB, `switched off in the middle, the burn-all stopped before the buyback: nothing sent, the vault as it was (${rB.why ?? JSON.stringify(rB).slice(0, 400)})`)
    await A.adminAction('burnAllOn', {})

    // c. a restart in the middle of a buyback that landed: the fees are spent once
    await seed(0)
    agent.s.lastBurnAll = undefined
    const vaultA = BigInt(agent.s.feeEth)
    const deadA = await tok(ratchet, DEAD)
    crash = { to: ADDR.universalRouter.toLowerCase(), mode: 'forward' }
    void A.adminAction('burnAll', { send: true }).catch(() => {})
    const crashHash = await heldHash()
    await receipt(crashHash)
    // the process dies here: its books are what it saved, its memory is gone
    agent.s = loadState()!
    agent.busy = false
    const recA = (agent.s.sends ?? [])[0]
    check(!!recA && recA.kind === 'buyback' && recA.hashes.includes(crashHash) && BigInt(agent.s.feeEth) === vaultA - BigInt(recA.wei), 'the books saved before the broadcast hold the send and its hash, the vault already debited')
    const bA = agent.s.buybacks.length
    await frozen(() => A.resolveSends())
    const deadB = await tok(ratchet, DEAD)
    check(agent.s.buybacks.length === bA + 1 && agent.s.buybacks.at(-1)!.tx === crashHash && !(agent.s.sends ?? []).length && BigInt(agent.s.feeEth) === vaultA - BigInt(recA?.wei ?? 0) && deadB > deadA, 'after the restart the landed buyback is recorded once and its fees stay spent')
    await frozen(() => A.resolveSends())
    check(agent.s.buybacks.length === bA + 1 && BigInt(agent.s.feeEth) === vaultA - BigInt(recA?.wei ?? 0), 'settling again changes nothing')

    // d. a restart before the buyback left; then the node's reads fail for a while
    crash = undefined
    await seed(1)
    agent.s.lastBurnAll = undefined
    const vaultC = BigInt(agent.s.feeEth)
    crash = { to: ADDR.universalRouter.toLowerCase(), mode: 'drop' }
    void A.adminAction('burnAll', { send: true }).catch(() => {})
    await heldHash()
    await sleep(300)
    agent.s = loadState()!
    agent.busy = false
    const recC = (agent.s.sends ?? [])[0]
    check(!!recC && recC.hashes.length === 1 && BigInt(agent.s.feeEth) === vaultC - BigInt(recC.wei), 'a buyback signed and never broadcast is in the books, its fees out of the vault')
    const bC = agent.s.buybacks.length
    await frozen(() => A.resolveSends())
    check((agent.s.sends ?? []).length === 1 && BigInt(agent.s.feeEth) === vaultC - BigInt(recC?.wei ?? 0), 'unknown to the node for minutes only: it waits, the fees stay out')
    agent.s.sends![0].at -= 31 * 60_000
    flaky = true
    await frozen(() => A.resolveSends())
    flaky = false
    check((agent.s.sends ?? []).length === 1 && BigInt(agent.s.feeEth) === vaultC - BigInt(recC?.wei ?? 0), 'over 30 minutes old, but the node\'s reads of it fail ("header not found"): it still waits, nothing is put back on a failed read')
    await frozen(() => A.resolveSends())
    check(!(agent.s.sends ?? []).length && BigInt(agent.s.feeEth) === vaultC && agent.s.buybacks.length === bC, 'read again, unknown for over 30 minutes: its fees are back in the vault, exactly, and no buyback is recorded')

    // e. a buyback never broadcast whose nonce another transaction then took
    crash = undefined
    await seed(1)
    agent.s.lastBurnAll = undefined
    const vaultN = BigInt(agent.s.feeEth)
    crash = { to: ADDR.universalRouter.toLowerCase(), mode: 'drop' }
    void A.adminAction('burnAll', { send: true }).catch(() => {})
    await heldHash()
    await sleep(300)
    agent.s = loadState()!
    agent.busy = false
    crash = undefined
    const recN = (agent.s.sends ?? [])[0]
    const tk = createWalletClient({ account: treasury, chain: chainDef, transport: http(FORK) })
    await fork('anvil_setNextBlockBaseFeePerGas', [RH_GAS])
    const other = await receipt(await tk.sendTransaction({ to: treasury.address, value: 0n, nonce: recN?.nonce, gasPrice: BigInt(RH_GAS) }))
    await frozen(() => A.resolveSends())
    const recN2 = (agent.s.sends ?? [])[0]
    check(other.status === '0x1' && !!recN2 && recN2.goneAt !== undefined && BigInt(agent.s.feeEth) === vaultN - BigInt(recN?.wei ?? 0), `its nonce taken by another transaction (${String(other.transactionHash).slice(0, 10)}…): first seen, it still waits a few minutes`)
    if (recN2?.goneAt !== undefined) recN2.goneAt -= 6 * 60_000
    const bN = agent.s.buybacks.length
    await frozen(() => A.resolveSends())
    check(!(agent.s.sends ?? []).length && BigInt(agent.s.feeEth) === vaultN && agent.s.buybacks.length === bN, 'still taken 5 minutes later: its fees are back in the vault, exactly, and no buyback is recorded')

    // f. a fill an owner books by hand closes its bridge: booked with the request id it pays
    const rq = keccak256(toHex(`rehearsal-request-${Date.now()}`))
    const dq = keccak256(toHex(`rehearsal-deposit-${Date.now()}`))
    const q = 10n ** 14n
    A.addBridgeExpected({ requestId: rq, status: 'sent', depositTx: keccak256(toHex('rehearsal-deposit-tx')), depositId: dq, quotedOutWei: q.toString(), minOutWei: ((q * 96n) / 100n).toString(), outUsd: (Number(q) / 1e18) * E, at: Date.now() })
    const keptQ = A.expectedWei()
    const fillM = await receipt(await sw.sendTransaction({ to: treasury.address, value: q - 10n ** 9n, data: dq }))
    agent.walletWei = await walletEth()
    const dryM = (await A.adminAction('feesArrived', { tx: fillM.transactionHash })) as Obj
    const rm = (await A.adminAction('feesArrived', { tx: fillM.transactionHash, send: true })) as Obj
    const view = A.burnAllView()
    check(keptQ === q && dryM.requestId === rq.toLowerCase() && rm.requestId === rq.toLowerCase() && view.credited.includes(rq.toLowerCase()) && view.creditedFills.includes(fillM.transactionHash.toLowerCase()) && A.expectedWei() === 0n, 'a fill booked by hand (feesArrived) is matched to its bridge by the deposit id it carries and booked with its request id: the reservation ends, and the hub closes it on Elysium')

    // g. a change of the dollar picks' fees whose outcome is not known yet holds the next one: $0.30 more
    // of fees earned, the dollars to change them held, and an earlier change still open in the books
    await send(v4.swapTx(usdgIn!.key, true, 4n * 10n ** 14n, 0n, { recipient: treasury.address }) as { to: Address; data: Hex; value: bigint })
    picksBook.realizedUsd += 0.3
    picksBook.vsHoldUsd += 0.3
    const openChange = { kind: 'picksSwap' as const, at: Date.now(), wei: '0', usd: 0.3, minOutWei: '1', hashes: [keccak256(toHex('rehearsal-open-change'))], auto: true, startedAt: picksBook.startedAt }
    agent.s.sends = [...(agent.s.sends ?? []), openChange]
    await refreshReads()
    const uP0 = await tok(ADDR.stable, treasury.address)
    const nP0 = await nonce()
    const heldPart = W.movableParts(src).picks
    await frozen(() => A.maybeBookPropProfit(true))
    check((await tok(ADDR.stable, treasury.address)) === uP0 && (await nonce()) === nP0 && heldPart === 0, 'while an earlier change of the picks\' fees has no known outcome, no second change is sent, and the picks count for no burn-all')
    agent.s.sends = (agent.s.sends ?? []).filter((x) => x !== openChange)
    await refreshReads()
    const freePart = W.movableParts(src).picks ?? 0
    await frozen(() => A.maybeBookPropProfit(true))
    const uP1 = await tok(ADDR.stable, treasury.address)
    check(Math.abs(freePart - 0.3) < 1e-9 && uP0 - uP1 === 300_000n && Math.abs((agent.s.propGiven?.picks?.usd ?? 0) - 0.72) < 1e-9, `once it is settled, the next change goes: ${Number(uP0 - uP1) / 1e6} USDG for the $0.30 due`)

    // h. never below the gas floor: the wallet just over the vault and the floor
    await frozen(async () => { agent.s.lastBurnAll = undefined })
    const floor = A.feeFloorWei()
    await fork('anvil_setBalance', [treasury.address, toHex(BigInt(agent.s.feeEth) / 2n + floor)])
    const n2 = await nonce()
    const wF0 = await bal(treasury.address)
    const rF = (await A.adminAction('burnAll', { send: true })) as { ok?: boolean; tx?: string; pending?: boolean }
    const wF1 = await bal(treasury.address)
    const gasF = rF.tx ? await receipt(rF.tx) : undefined
    const gasWeiF = gasF ? BigInt(gasF.gasUsed) * BigInt(gasF.effectiveGasPrice) : 0n
    check(wF1 + gasWeiF >= floor && (await nonce()) > n2, `the buyback spent only what is over the 0.0005 ETH floor (${Number(wF0 - wF1 - gasWeiF) / 1e18} ETH spent, ${Number(wF1 + gasWeiF) / 1e18} ETH left before gas)`)
    check(rF.pending === true && !!agent.s.burnAllPending && vaultUsd() > 0.25, `the rest of the vault (${money(vaultUsd())}) stays pending for the next try`)
    await refreshReads()
    const lv = liveView()
    check(lv.toBurn.clearableUsd < 0.25 && lv.toBurn.totalUsd >= vaultUsd() - 1e-9, `a pending buyback retries by itself: its vault waits to be burned (${money(lv.toBurn.totalUsd)}) but starts no new burn-all (${money(lv.toBurn.clearableUsd)} movable)`)
    await A.adminAction('burnAllOff', { why: 'end of the rehearsal' })
    check(!agent.s.burnAllPending, 'the owner\'s switch also ends a pending burn-all')
    return {}
  }
}
