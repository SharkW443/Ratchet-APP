// Ratchet Pick rehearsal on a local fork: the real agent, live or paper, opens the best pick the
// production site lists, follows the price out of its range and re-centres, then leaves when the
// pick turns to avoid. Nothing here touches mainnet.
//   1. start a fork:  npx hardhat node --fork https://rpc.elysium.kinetiq.xyz --port 8546
//   2. FORK_URL=http://127.0.0.1:8546 CHAIN=elysium npm run picks-rehearsal [-- --paper] [--flaky]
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
import { createWalletClient, http, parseAbi, toHex, type Address, type Hex } from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'

const FORK = process.env.FORK_URL || 'http://127.0.0.1:8545'
const CHAIN = process.env.CHAIN || 'elysium'
const SITE = process.env.SITE_URL || 'https://ratchet-app-production-6caa80d9.up.railway.app'
const PAPER = process.argv.includes('--paper')
const FLAKY = process.argv.includes('--flaky')
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

// ------------------------------------------------------------------ fork access, with eth_simulateV1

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
  const r = await fetch(FORK, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(req) })
  return r.json()
}
const faults = { sends: 0, refused: 0, lostReply: 0, polls: 0, badPolls: 0 }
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
const { swapTx, slot0 } = await import('./v4.ts')
const { toFeed } = await import('./pickFeed.ts')
const treasury = privateKeyToAccount(treasuryKey)

const checks: { ok: boolean; label: string }[] = []
const check = (ok: boolean, label: string) => {
  checks.push({ ok, label })
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}`)
}

console.log(`Pick rehearsal (${PAPER ? 'paper' : 'live'}) on a fork of ${NET.name} at ${FORK} (block ${BigInt(await fork('eth_blockNumber'))})`)
await fork('hardhat_setBalance', [treasury.address, toHex(10n * 10n ** 18n)])

// the best pick the site lists for this chain, with its re-centre wait cut to 5 s
const site = (await (await fetch(`${SITE}/api/pools/picks?chain=${CHAIN}`)).json()) as { picks: Record<string, unknown>[] }
const feeds = site.picks.filter((x) => x.chain === CHAIN).map((x) => toFeed(x)).filter((f) => !!f)
// PICK=KNTQ rehearses that pair when the agent would take it; otherwise the best-scored pick
const pick = feeds.filter((f) => f.verdict === 'provide' && f.confidence === 'high' && f.spec?.width && (!process.env.PICK || f.pair.toUpperCase().includes(process.env.PICK.toUpperCase()))).sort((a, b) => (b.score ?? 0) - (a.score ?? 0))[0]
if (!pick) throw new Error(`no pick on ${CHAIN} the agent would take: ${feeds.map((f) => `${f.pair} ${f.verdict}/${f.confidence}`).join(', ')}`)
pick.spec = { ...pick.spec!, rebalanceAfterSec: 5 }
console.log(`pick: ${pick.pair} ${pick.poolId.slice(0, 10)} · ${pick.spec.label.replace(/after .*? out/, 'after 5 s out')} · score ${pick.score?.toFixed(3)}`)

const agentMod = await import('./agent.ts')
const { agent, reconcile, setPicks, startAgent } = agentMod
setPicks([pick])
await startAgent()

const bal = (a: Address) => pub.getBalance({ address: a })
const tok = (a: Address) => pub.readContract({ address: pick.token, abi: erc20Abi, functionName: 'balanceOf', args: [a] })
const nfts = async () => (await pub.readContract({ address: ADDR.positionManager, abi: nftAbi, functionName: 'balanceOf', args: [treasury.address] })) as bigint
const positions = () => Object.values(agent.s.positions)
async function until(what: string, ok: () => boolean, ms = 120_000) {
  const t0 = Date.now()
  while (!ok()) {
    if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`)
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

// 2. push the price out of the range with a large trade, then wait for the re-centre
const trader = privateKeyToAccount(generatePrivateKey())
await fork('hardhat_setBalance', [trader.address, toHex(20_000n * 10n ** 18n)])
const tw = createWalletClient({ account: trader, chain: chainDef, transport: http(FORK) }) // straight to the fork: only the agent meets the flaky node
const key = { currency0: '0x0000000000000000000000000000000000000000' as Address, currency1: pick.token, fee: pick.fee, tickSpacing: pick.tickSpacing, hooks: '0x0000000000000000000000000000000000000000' as Address }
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
