// Ratchet Pick rehearsal on a local fork: the real agent, live or paper, opens the best pick the
// production site lists (HYPE/KNTQ when the site lists none the agent would take), follows the price
// out of its range and re-centres, then leaves when the pick turns to avoid. Live, the native coin a
// mint hands back stays the position's and goes back in at the re-centre (none of it leaks into the
// idle balance), and each mint still lands after the price moves a little between its simulation and
// its send (the proxy trades the pool just before the mint goes out; --no-move turns that off).
// Nothing here touches mainnet.
//   1. start a fork:  anvil --fork-url https://rpc.elysium.kinetiq.xyz --port 8546
//      (or npx hardhat node --fork https://rpc.elysium.kinetiq.xyz --port 8546)
//   2. FORK_URL=http://127.0.0.1:8546 CHAIN=elysium npm run picks-rehearsal [-- --paper] [--flaky] [--no-move]
// --flaky makes the node drop answers the way a busy public node does: some transactions are taken
// but the reply is lost, some are refused untaken, some receipt polls fail. The checks must still pass
// with no transaction sent twice.
// The pick list comes from SITE_URL (default: the production site); its re-centre wait is cut to
// a few seconds so the rehearsal does not take 15 minutes. eth_simulateV1, which dev nodes lack,
// is served by a small proxy (snapshot, run, revert).
import { mkdtempSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createPublicClient, createWalletClient, http, parseAbi, parseTransaction, toHex, type Address, type Hex } from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'

const FORK = process.env.FORK_URL || 'http://127.0.0.1:8545'
const CHAIN = process.env.CHAIN || 'elysium'
const SITE = process.env.SITE_URL || 'https://ratchet-app-production-6caa80d9.up.railway.app'
const PAPER = process.argv.includes('--paper')
const FLAKY = process.argv.includes('--flaky')
const MOVE = !process.argv.includes('--no-move') && !FLAKY && !PAPER
/** How far the proxy moves the price before a mint: at least this many ticks (1 tick = 0.01%). The 97%
 *  sizing leaves about 3% of room on the coin that limits the range: a ±0.6% range takes a move of about
 *  one or two ticks between the simulation and the send. MOVE_TICKS=3 shows where it stops. */
const MOVE_TICKS = Number(process.env.MOVE_TICKS) || 1
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

// ------------------------------------------------------------------ fork access, with eth_simulateV1

let id = 0
/** The dev node's own methods: anvil_* or hardhat_*. */
let NODE = 'hardhat'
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

async function simulateV1(params: any[]) {
  const [{ blockStateCalls }] = params
  const snap = await fork('evm_snapshot')
  try {
    const out = []
    for (const b of blockStateCalls) {
      for (const [a, o] of Object.entries((b.stateOverrides ?? {}) as Record<string, { balance?: string }>)) if (o.balance) await fork(`${NODE}_setBalance`, [a, o.balance])
      const calls = []
      for (const c of b.calls) {
        await fork(`${NODE}_impersonateAccount`, [c.from])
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
  const lost = { jsonrpc: '2.0', id: req.id, error: { code: -32099, message: 'upstream request failed' } }
  if (FLAKY && req.method === 'eth_sendRawTransaction') {
    const n = ++faults.sends
    if (n % 3 === 1) { faults.refused++; return lost } // refused, never taken
    if (n % 3 === 2) { await fetch(FORK, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(req) }); faults.lostReply++; return lost } // taken, reply lost
  }
  if (FLAKY && req.method === 'eth_getTransactionReceipt' && ++faults.polls % 3 === 0) { faults.badPolls++; return lost }
  // a mint (native coin sent to the PositionManager) after its simulation: move the price a little first
  if (MOVE && req.method === 'eth_sendRawTransaction' && nudge) {
    try {
      const tx = parseTransaction(String(req.params?.[0]) as Hex)
      if (tx.to?.toLowerCase() === nudge.pm && (tx.value ?? 0n) > 0n) await nudge.run()
    } catch (e) {
      console.error('the price move before the mint failed:', (e as Error).message)
    }
  }
  const r = await fetch(FORK, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(req) })
  return r.json()
}
const faults = { sends: 0, refused: 0, lostReply: 0, polls: 0, badPolls: 0 }
let nudge: { pm: string; run: () => Promise<void> } | undefined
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

const treasuryKey = generatePrivateKey()
Object.assign(process.env, {
  CHAIN,
  RPC_URL: RPC,
  [`RPC_URL_${CHAIN.toUpperCase()}`]: RPC,
  TREASURY_PRIVATE_KEY: treasuryKey,
  TREASURY_ADDRESS: '',
  [`TREASURY_ADDRESS_${CHAIN.toUpperCase()}`]: '',
  DATA_DIR: mkdtempSync(join(tmpdir(), 'pick-rehearsal-')),
  AGENT_MODE: PAPER ? 'paper' : 'live',
  [`AGENT_MODE_${CHAIN.toUpperCase()}`]: PAPER ? 'paper' : 'live',
  BACKFILL_HOURS: '0',
  TICK_MS: '2000',
  PROPAMM_TAKER: 'off',
  ANTHROPIC_API_KEY: '',
})
const { ADDR, NET, chainDef, erc20Abi, pub } = await import('./chain.ts')
const nftAbi = parseAbi(['function balanceOf(address owner) view returns (uint256)'])
const { approvalTxs, swapTx, slot0 } = await import('./v4.ts')
const { toFeed } = await import('./pickFeed.ts')
const treasury = privateKeyToAccount(treasuryKey)

const checks: { ok: boolean; label: string }[] = []
const check = (ok: boolean, label: string) => {
  checks.push({ ok, label })
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}`)
}

NODE = String(await fork('web3_clientVersion')).toLowerCase().startsWith('anvil') ? 'anvil' : 'hardhat'
console.log(`Pick rehearsal (${PAPER ? 'paper' : 'live'}) on a fork of ${NET.name} at ${FORK} (${NODE}, block ${BigInt(await fork('eth_blockNumber'))})`)
await fork(`${NODE}_setBalance`, [treasury.address, toHex(10n * 10n ** 18n)])

// the best pick the site lists for this chain, with its re-centre wait cut to 5 s
const site = (await (await fetch(`${SITE}/api/pools/picks?chain=${CHAIN}`)).json()) as { picks: Record<string, unknown>[] }
const feeds = site.picks.filter((x) => x.chain === CHAIN).map((x) => toFeed(x)).filter((f) => !!f)
// PICK=KNTQ rehearses that pair when the agent would take it; otherwise the best-scored pick
let pick = feeds.filter((f) => f.verdict === 'provide' && f.confidence === 'high' && f.spec?.width && (!process.env.PICK || f.pair.toUpperCase().includes(process.env.PICK.toUpperCase()))).sort((a, b) => (b.score ?? 0) - (a.score ?? 0))[0]
if (!pick && CHAIN === 'elysium') {
  // none the agent would take today: the HYPE/KNTQ pool the treasury holds, with its range (±1.2%)
  console.log(`no pick on ${CHAIN} the agent would take (${feeds.map((f) => `${f.pair} ${f.verdict}/${f.confidence}`).join(', ') || 'none listed'}); rehearsing HYPE/KNTQ`)
  const known = feeds.find((f) => f.pair === 'HYPE/KNTQ')
  pick = {
    pair: 'HYPE/KNTQ', poolId: '0xf9b8a9101438145d62c9f03156b203c6c573931167e2d36f9061a32575706c8a', token: '0xe45a355d9e9cad2ad85f2d03e3ee3102a036acf0', symbol: 'KNTQ', name: 'Kinetiq',
    decimals: 18, fee: 3000, tickSpacing: 60, days: 25, beatHold: 25, edgePct: 2.5, score: 1, computedAt: Date.now(), ...known,
    verdict: 'provide', confidence: 'high', spec: { id: 'w0.012-r900', label: '±1.2%, re-centred after 15 min out of range', width: 0.012, rebalanceAfterSec: 900 },
  }
}
if (!pick) throw new Error(`no pick on ${CHAIN} the agent would take: ${feeds.map((f) => `${f.pair} ${f.verdict}/${f.confidence}`).join(', ')}`)
pick.spec = { ...pick.spec!, rebalanceAfterSec: 5 }
console.log(`pick: ${pick.pair} ${pick.poolId.slice(0, 10)} · ${pick.spec.label.replace(/after .*? out/, 'after 5 s out')} · score ${pick.score?.toFixed(3)}`)

const agentMod = await import('./agent.ts')
const { agent, reconcile, setPicks, startAgent } = agentMod
const { buildWorld } = await import('./view.ts')
const { stateViewAbi } = await import('./chain.ts')

// the trader, who moves the price; and the proxy's price move just before each mint goes out
const trader = privateKeyToAccount(generatePrivateKey())
await fork(`${NODE}_setBalance`, [trader.address, toHex(20_000n * 10n ** 18n)])
const tw = createWalletClient({ account: trader, chain: chainDef, transport: http(FORK) }) // straight to the fork: only the agent meets the flaky node
const direct = createPublicClient({ chain: chainDef, transport: http(FORK) })
const key = { currency0: '0x0000000000000000000000000000000000000000' as Address, currency1: pick.token, fee: pick.fee, tickSpacing: pick.tickSpacing, hooks: '0x0000000000000000000000000000000000000000' as Address }
const tickNow = async () => (await direct.readContract({ address: ADDR.stateView, abi: stateViewAbi, functionName: 'getSlot0', args: [pick!.poolId] }))[1]
const sqrtNow = async () => (await direct.readContract({ address: ADDR.stateView, abi: stateViewAbi, functionName: 'getSlot0', args: [pick!.poolId] }))[0]
const moves: { dir: string; ticks: number; pct: number }[] = []
let nudges = 0
let approved = false
nudge = {
  pm: ADDR.positionManager.toLowerCase(),
  // a few ticks (a few hundredths of a percent): buys of the token on the first mint, against the
  // usual drift; a sale of the trader's tokens back on the next ones once it holds some
  run: async () => {
    const t0 = await tickNow()
    const s0 = await sqrtNow()
    const up = nudges++ % 2 === 1
    const held = up ? ((await pub.readContract({ address: pick!.token, abi: erc20Abi, functionName: 'balanceOf', args: [trader.address] })) as bigint) : 0n
    const sell = up && held > 0n
    if (sell && !approved) {
      for (const t of await approvalTxs(pick!.token, trader.address)) await receipt(await tw.sendTransaction({ to: t.to, data: t.data as Hex, value: t.value }))
      approved = true
    }
    let amt = sell ? held / 100_000n : 10n ** 16n
    for (let i = 0; i < 24 && amt > 0n; i++) {
      const tx = swapTx(key, !sell, sell && amt > held ? held : amt, 0n, { recipient: trader.address })
      await receipt(await tw.sendTransaction({ to: tx.to, data: tx.data as Hex, value: tx.value }))
      if (Math.abs((await tickNow()) - t0) >= MOVE_TICKS) break
      amt *= 2n
    }
    const t1 = await tickNow()
    const pct = ((Number(await sqrtNow()) / Number(s0)) ** 2 - 1) * 100
    moves.push({ dir: sell ? 'token down' : 'token up', ticks: t1 - t0, pct })
    console.log(`  the price moved ${pct.toFixed(4)}% (${t1 - t0} ticks) between the mint's simulation and its send`)
  },
}
/** The agent held still while `f` reads: no tick runs in between. */
async function frozen<T>(f: () => Promise<T>) {
  while (agent.busy) await sleep(50)
  agent.busy = true
  try {
    return await f()
  } finally {
    agent.busy = false
  }
}
/** Gas the treasury paid in blocks (from, to]. */
async function gasPaid(from: bigint, to: bigint) {
  let wei = 0n
  for (let b = from + 1n; b <= to; b++) {
    const blk = await direct.getBlock({ blockNumber: b, includeTransactions: true })
    for (const t of blk.transactions) {
      if (typeof t === 'string' || t.from.toLowerCase() !== treasury.address.toLowerCase()) continue
      const rc = await direct.getTransactionReceipt({ hash: t.hash })
      wei += rc.gasUsed * rc.effectiveGasPrice
    }
  }
  return wei
}
const start = BigInt(await fork('eth_blockNumber'))
/** The treasury's native coin that no book keeps: the wallet less the positions' spare coin and the fee vault. */
const freeNow = () => frozen(async () => {
  const active = Object.values(agent.s.positions).filter((p) => p.status === 'active')
  const spare = active.reduce((a, p) => a + BigInt(p.spareEth ?? '0'), 0n)
  const [w, block] = await Promise.all([direct.getBalance({ address: treasury.address }), direct.getBlockNumber()])
  return { free: w - spare - BigInt(agent.s.feeEth), spare, block }
})
setPicks([pick])
await startAgent()

const bal = (a: Address) => pub.getBalance({ address: a })
const tok = (a: Address) => pub.readContract({ address: pick.token, abi: erc20Abi, functionName: 'balanceOf', args: [a] })
const nfts = async () => (await pub.readContract({ address: ADDR.positionManager, abi: nftAbi, functionName: 'balanceOf', args: [treasury.address] })) as bigint
const positions = () => Object.values(agent.s.positions)
async function until(what: string, ok: () => boolean, ms = 120_000) {
  const t0 = Date.now()
  while (!ok()) {
    if (Date.now() - t0 > ms) {
      console.log(`last decisions: ${agent.s.events.slice(-4).map((e) => `${e.title}: ${e.detail}`).join(' | ')}`)
      throw new Error(`timed out waiting for ${what}`)
    }
    await sleep(500)
  }
}

// 1. entry
await until('the pick entry', () => positions().some((p) => p.pick))
const pos = positions().find((p) => p.pick)!
console.log(`entered: ${pos.events[0].text} (${pos.txs.length} transactions) range ticks ${pos.nfts[0].tickLower}..${pos.nfts[0].tickUpper}`)
check(pos.status === 'active' && !!pos.pick, 'the agent opened a position in the pick')
check(pos.depositedUsd > 20 && pos.depositedUsd <= 260, `sized within the caps: $${pos.depositedUsd.toFixed(2)}`)
const sl0 = await slot0(pick.poolId)
check(pos.nfts[0].tickLower < sl0.tick && sl0.tick < pos.nfts[0].tickUpper, 'the range contains the price')
const width = pos.nfts[0].tickUpper - pos.nfts[0].tickLower
check(width > 0 && width <= 2 * Math.ceil(Math.log(1 + pick.spec.width!) / Math.log(1.0001) / pick.tickSpacing) * pick.tickSpacing, `range width ${width} ticks matches the replay's ${pick.spec.label.split(',')[0]}`)
if (!PAPER) {
  check((await nfts()) === 1n, 'the treasury holds one position NFT')
  check(!!pos.nfts[0].tokenId, `the NFT id is recorded (${pos.nfts[0].tokenId})`)
  const spare = await tok(treasury.address)
  console.log(`  books: spare ${pos.spareTokens} fee ${pos.feeTokens} in LP ${pos.base.tokens} · wallet ${spare}`)
  check(spare <= BigInt(pos.spareTokens) && BigInt(pos.spareTokens) - spare < 10n, `${pick.symbol} left in the wallet matches the books to a few wei (${spare})`)
}
const hypeAfterEntry = await bal(treasury.address)
const atEntry = PAPER ? undefined : await freeNow()
if (!PAPER && atEntry) {
  const spare1 = BigInt(pos.spareEth ?? '0')
  console.log(`  the mint handed back ${Number(spare1) / 1e18} ${NET.native}: the position keeps it beside its range`)
  check(spare1 > 0n, `what the mint did not take is the position's (${(Number(spare1) / 1e18).toFixed(6)} ${NET.native} beside the range)`)
  const gas = await gasPaid(start, atEntry.block)
  const put = 10n * 10n ** 18n - atEntry.free - gas
  check(Math.abs(Number(put) / 1e18 - pos.depositedEth) < 1e-9, `the deposit is all the ${NET.native} the opening took from the treasury, what came back from the mint included (${(Number(put) / 1e18).toFixed(6)} vs ${pos.depositedEth.toFixed(6)})`)
  check(!!pos.hold && pos.hold.tokens > 0 && Math.abs(pos.hold.eth - (pos.base.eth + Number(spare1) / 1e18)) < 1e-12, `the coins it held at the opening are written down (${pos.hold?.tokens.toFixed(4)} ${pick.symbol}, ${pos.hold?.eth.toFixed(6)} ${NET.native})`)
  const wv = buildWorld() as unknown as { positions: Record<string, { spareEth: number; spareUsd: number; base: { token: number } }> }
  const vp = Object.values(wv.positions)[0]
  check(!!vp && Math.abs(vp.spareEth - Number(spare1) / 1e18) < 1e-12 && vp.spareUsd > 0 && vp.base.token === pos.hold!.tokens, `/api/state shows it: spareEth ${vp?.spareEth.toFixed(6)}, $${vp?.spareUsd.toFixed(4)} beside the range`)
}
if (MOVE) check(moves.length >= 1 && moves[0].pct !== 0 && pos.status === 'active', `the opening's mint landed though the price moved ${moves[0]?.pct.toFixed(4)}% after its simulation`)

// 2. push the price out of the range with a large trade, then wait for the re-centre
let pushed = 0
for (let amt = 200n; amt <= 6400n; amt *= 2n) {
  const tx = swapTx(key, true, amt * 10n ** 18n, 0n, { recipient: trader.address })
  const hash = await tw.sendTransaction({ to: tx.to, data: tx.data as Hex, value: tx.value })
  await receipt(hash)
  pushed += Number(amt)
  const sl = await slot0(pick.poolId)
  if (sl.tick < pos.nfts[0].tickLower) {
    console.log(`price pushed above the range with ${pushed} ${NET.native} of buys (tick ${sl0.tick} -> ${sl.tick})`)
    break
  }
}
check((await slot0(pick.poolId)).tick < pos.nfts[0].tickLower, 'a trader moved the price out of the range')
const before = pos.rebalances
const beforeRecentre = PAPER ? undefined : await freeNow()
const spareBefore = BigInt(pos.spareEth ?? '0')
const nudgesBefore = moves.length
await until('the re-centre', () => pos.rebalances > before || pos.status !== 'active', 180_000)
const sl1 = await slot0(pick.poolId)
console.log(`re-centred: ${pos.events.at(-1)?.text} ticks ${pos.nfts[0].tickLower}..${pos.nfts[0].tickUpper}`)
check(pos.status === 'active' && pos.rebalances === before + 1, 'the agent re-centred once')
check(pos.nfts[0].tickLower < sl1.tick && sl1.tick < pos.nfts[0].tickUpper, 'the new range contains the new price')
if (!PAPER) {
  check((await nfts()) === 1n, 'the old NFT was burned and one new one minted')
  const spare = await tok(treasury.address)
  console.log(`  books: spare ${pos.spareTokens} fee ${pos.feeTokens} in LP ${pos.base.tokens} · wallet ${spare}`)
  check(spare <= BigInt(pos.spareTokens) + BigInt(pos.feeTokens) && BigInt(pos.spareTokens) + BigInt(pos.feeTokens) - spare < 10n, `${pick.symbol} in the wallet matches the books to a few wei (${spare})`)
  await reconcile()
  check(!agent.s.reconcile, `the treasury's position NFTs match the books (${agent.s.reconcile ?? 'agree'})`)
  const after = await freeNow()
  const gas = await gasPaid(beforeRecentre!.block, after.block)
  const drift = Number(after.free - (beforeRecentre!.free - gas)) / 1e18
  console.log(`  before the re-centre ${Number(spareBefore) / 1e18} ${NET.native} waited beside the range; after it ${Number(after.spare) / 1e18}`)
  check(spareBefore > 0n && Math.abs(drift) < 1e-6, `the ${NET.native} the last mint handed back went into the new range: the free balance moved by the gas alone (${drift.toExponential(2)} ${NET.native} off; it would be +${(Number(spareBefore) / 1e18).toFixed(6)} if it leaked)`)
  if (MOVE) check(moves.length > nudgesBefore && pos.status === 'active', `the re-centre's mint landed though the price moved ${moves.at(-1)?.pct.toFixed(4)}% after its simulation`)

  // 2b. a position re-centred before mints' change came back: the books lost what the mint handed back
  // (it sat in the free balance). After the update the agent measures it on chain (each re-centre mint
  // after the opening's: value sent less what left the wallet, gas added back) and gives it back once.
  const kept = BigInt(pos.spareEth ?? '0')
  const freeBefore = await freeNow()
  pos.spareEth = '0'
  pos.oldRefunds = { upTo: pos.txs.length }
  await until('the old refunds read back', () => pos.oldRefunds?.wei !== undefined, 120_000)
  const back = BigInt(pos.spareEth ?? '0')
  check(kept > 0n && back === kept && BigInt(pos.oldRefunds!.wei!) === kept, `what the re-centre's mint handed back is measured on chain and given back to the position (${(Number(back) / 1e18).toFixed(6)} of ${(Number(kept) / 1e18).toFixed(6)} ${NET.native})`)
  const freeAfter = await freeNow()
  check(freeAfter.free === freeBefore.free && pos.events.at(-1)?.text.includes('earlier re-centres handed back') === true, 'nothing was sent for it; the decision log says so')
  await new Promise((r) => setTimeout(r, 5_000))
  check(BigInt(pos.spareEth ?? '0') === kept, 'it is given back once')
}

// 3. the pick turns to avoid: the agent leaves
setPicks([{ ...pick, verdict: 'avoid' }])
await until('the exit', () => pos.status === 'exited', 180_000)
console.log(`exited: ${pos.exitReason} worth $${pos.exitValueUsd?.toFixed(2)} of $${pos.depositedUsd.toFixed(2)} put in`)
check(pos.status === 'exited', 'the agent left when the pick turned to avoid')
if (!PAPER) {
  check((await nfts()) === 0n, 'no position NFT left')
  const left = await tok(treasury.address)
  check(left === 0n || Number(left) / 10 ** pick.decimals * (pos.entryPriceEth || 0) < 0.001, `no ${pick.symbol} left in the wallet (${left})`)
  const hype = Number(await bal(treasury.address)) / 1e18
  console.log(`treasury: ${hype.toFixed(4)} ${NET.native} (started with 10; after entry ${(Number(hypeAfterEntry) / 1e18).toFixed(4)})`)
  check(hype > 9.5, `the ${NET.native} came back (${hype.toFixed(4)} of 10; the rest is gas, pool fees and the price move)`)
} else {
  console.log(`paper balance: ${(Number(agent.s.paperEth) / 1e18).toFixed(4)} ${NET.native}`)
}
console.log(`events: ${agent.s.events.map((e) => e.title).join(' | ')}`)

const failed = checks.filter((c) => !c.ok)
if (FLAKY) console.log(`node faults injected: ${faults.refused} sends refused, ${faults.lostReply} sends taken with the reply lost, ${faults.badPolls} receipt polls failed`)
console.log(`\n${checks.length - failed.length} of ${checks.length} checks passed`)
proxy.close()
process.exit(failed.length ? 1 : 0)
