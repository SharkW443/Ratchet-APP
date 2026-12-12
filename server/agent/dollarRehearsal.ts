// Dollar pick rehearsal on a local fork of Robinhood Chain: the real dollar-pick book, live, with a
// fresh treasury that holds some ETH and some dollars. It changes ETH above the share kept into
// dollars, opens the best dollar pick the production site lists (SPY/USDG), follows the price out of
// its range and re-centres, leaves when the pick turns to avoid, opens again and leaves when an
// owner asks; the owner's close keeps the pair shut in each of its pools until an owner allows it.
// Last, a restart with new picks off (as DOLLAR_PICKS=off): the open pick still takes its stop loss,
// and the stop's alert reaches the owners' webhook (a local one here). Nothing here touches mainnet.
//   1. start a fork:  anvil --fork-url https://rpc.mainnet.chain.robinhood.com --port 8547
//   2. FORK_URL=http://127.0.0.1:8547 npm run dollar-rehearsal
// eth_simulateV1 is served by a small proxy (snapshot, run, revert), as in pickRehearsal.ts.
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createWalletClient, encodeAbiParameters, encodeFunctionData, http, keccak256, parseAbi, toHex, type Address, type Hex } from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'

const FORK = process.env.FORK_URL || 'http://127.0.0.1:8547'
const SITE = process.env.SITE_URL || 'https://ratchet-app-production-6caa80d9.up.railway.app'
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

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
      for (const [a, o] of Object.entries((b.stateOverrides ?? {}) as Record<string, { balance?: string }>)) if (o.balance) await fork('anvil_setBalance', [a, o.balance])
      const calls = []
      for (const c of b.calls) {
        await fork('anvil_impersonateAccount', [c.from])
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

// the owners' webhook, here a local server that keeps what it is sent
const hooked: Record<string, unknown>[] = []
const hook = createServer((req, res) => {
  let body = ''
  req.on('data', (c) => (body += c))
  req.on('end', () => {
    try {
      hooked.push(JSON.parse(body))
    } catch {
      hooked.push({ raw: body })
    }
    res.end('ok')
  })
})
await new Promise<void>((r) => hook.listen(0, '127.0.0.1', r))

// ------------------------------------------------------------------ the book, pointed at the fork

const treasuryKey = generatePrivateKey()
Object.assign(process.env, {
  CHAIN: 'robinhood',
  RPC_URL: RPC,
  RPC_URL_ROBINHOOD: RPC,
  TREASURY_PRIVATE_KEY: treasuryKey,
  TREASURY_ADDRESS: '',
  DATA_DIR: mkdtempSync(join(tmpdir(), 'dollar-rehearsal-')),
  AGENT_MODE: 'live',
  AGENT_MODE_ROBINHOOD: 'live',
  PROPAMM_TAKER: 'off',
  DOLLAR_PICKS: '',
  ANTHROPIC_API_KEY: '',
  ALERT_WEBHOOK_URL: `http://127.0.0.1:${(hook.address() as AddressInfo).port}/hook`,
})
// a chain's own setting wins over the shared one: none may point at a real wallet here
for (const k of ['TREASURY_PRIVATE_KEY_ROBINHOOD', 'TREASURY_ADDRESS_ROBINHOOD', 'DOLLAR_PICKS_ROBINHOOD', 'AGENT_PICKS_ROBINHOOD', 'AGENT_PICKS']) delete process.env[k]
const { ADDR, NET, chainDef, erc20Abi, pub } = await import('./chain.ts')
const { CONFIG } = await import('./config.ts')
const { swapTx, slot0 } = await import('./v4.ts')
const { slimPick, toDollarFeed } = await import('./pickFeed.ts')
const { tokenUsd } = await import('./dollarRules.ts')
const { DollarPicks } = await import('./dollarPicks.ts')
const { agent, reconcile, setOtherNfts } = await import('./agent.ts')
const { publicPool } = await import('../propamm/admin.ts')
const treasury = privateKeyToAccount(treasuryKey)
const nftAbi = parseAbi(['function balanceOf(address owner) view returns (uint256)'])

const checks: { ok: boolean; label: string }[] = []
const check = (ok: boolean, label: string) => {
  checks.push({ ok, label })
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}`)
}

console.log(`Dollar pick rehearsal on a fork of ${NET.name} at ${FORK} (block ${BigInt(await fork('eth_blockNumber'))})`)
await fork('anvil_setBalance', [treasury.address, toHex(3n * 10n ** 17n)])
const tw = createWalletClient({ account: treasury, chain: chainDef, transport: http(FORK) })

// the ETH price from the public pool, as the agent would know it
const probe = await publicPool(10n ** 16n)
if (!probe) throw new Error('no ETH/USDG pool on the fork')
const ethUsd = Number(probe.out) / 10 ** NET.usd.stableDecimals / 0.01
agent.s.ethUsd = ethUsd
console.log(`ETH at $${ethUsd.toFixed(2)}`)

// the treasury starts with some dollars, as the real one does: change 0.1 ETH into USDG
{
  const amt = 10n ** 17n
  const p = await publicPool(amt)
  const tx = swapTx(p!.key, true, amt, (p!.out * 99n) / 100n)
  await receipt(await tw.sendTransaction({ to: tx.to, data: tx.data as Hex, value: tx.value }))
}
const stable = (a: Address) => pub.readContract({ address: ADDR.stable as Address, abi: erc20Abi, functionName: 'balanceOf', args: [a] })
const eth = (a: Address) => pub.getBalance({ address: a })
const nfts = async () => (await pub.readContract({ address: ADDR.positionManager as Address, abi: nftAbi, functionName: 'balanceOf', args: [treasury.address] })) as bigint
const usd0 = Number(await stable(treasury.address)) / 1e6
const eth0 = Number(await eth(treasury.address)) / 1e18
console.log(`treasury: ${eth0.toFixed(4)} ETH ($${(eth0 * ethUsd).toFixed(2)}) and $${usd0.toFixed(2)} of USDG`)

// the best dollar pick the site lists, with its re-centre wait cut to 5 s
const site = (await (await fetch(`${SITE}/api/pools/picks`)).json()) as { picks: Record<string, unknown>[] }
const feeds = site.picks.filter((x) => x.chain === 'robinhood').map((x) => slimPick(x)).filter((x) => !!x).map((x) => toDollarFeed(x!, NET.addr.stable)).filter((f) => !!f)
const pick = feeds.filter((f) => f.verdict === 'provide' && f.confidence === 'high' && f.spec?.width).sort((a, b) => (b.score ?? 0) - (a.score ?? 0))[0]
if (!pick) throw new Error(`no dollar pick to rehearse: ${feeds.map((f) => `${f.pair} ${f.verdict}/${f.confidence}`).join(', ') || 'none listed'}`)
pick.spec = { ...pick.spec!, rebalanceAfterSec: 5 }
console.log(`pick: ${pick.pair} ${pick.poolId.slice(0, 10)} · ${pick.spec.label} (re-centre after 5 s for the rehearsal) · score ${pick.score?.toFixed(3)}`)
const tok = (a: Address) => pub.readContract({ address: pick.token, abi: erc20Abi, functionName: 'balanceOf', args: [a] })

// the same pair in another real pool (0.05%), as the book saw it when it reopened SPY/USDG after an
// owner's close: a close must keep the pair shut in every pool of it
const keyHash = (k: typeof pick.key) => keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'address' }, { type: 'uint24' }, { type: 'int24' }, { type: 'address' }], [k.currency0, k.currency1, k.fee, k.tickSpacing, k.hooks]))
const other = [{ fee: 500, tickSpacing: 5 }, { fee: 3000, tickSpacing: 60 }, { fee: 100, tickSpacing: 1 }]
  .map((x) => ({ ...pick.key, ...x }))
  .filter((k) => k.fee !== pick.key.fee)
  .map((k) => ({ ...pick, key: k, poolId: keyHash(k) }))[0]
console.log(`the same pair in another pool: ${other.pair} ${other.poolId.slice(0, 10)} (fee ${other.key.fee / 1e4}%)`)

let dp = new DollarPicks()
setOtherNfts(() => dp.nftIds())
dp.setFeedList([pick])
const view = () => dp.view()!
const open = () => view().positions.find((p) => p.status === 'active')

// 1. entry
await dp.loop()
let pos = open()
check(!!pos, `the book opened ${pick.pair}${pos ? '' : `: ${view().reason} ${view().error ?? ''}`}`)
if (!pos) process.exit(1)
await dp.loop() // values it
pos = open()!
const eth1 = Number(await eth(treasury.address)) / 1e18
const usd1 = Number(await stable(treasury.address)) / 1e6
console.log(`entered: ${pos.log.at(-1)?.text}`)
console.log(`  range $${pos.lo?.toFixed(2)}..$${pos.hi?.toFixed(2)} at $${pos.price?.toFixed(2)} · worth $${pos.worthUsd.toFixed(2)} of $${pos.depositUsd.toFixed(2)} · treasury now ${eth1.toFixed(4)} ETH and $${usd1.toFixed(2)}`)
const equity = eth0 * ethUsd + usd0
const spare = eth0 * ethUsd - 0.3 * equity
check(Math.abs(pos.depositUsd - Math.min(250, usd0 + spare)) < 2, `sized as planned: $${pos.depositUsd.toFixed(2)} (the dollars plus the ETH above 30% of the treasury, at most $250)`)
check(eth1 * ethUsd >= 0.3 * equity - 2, `30% of the treasury stays in ETH ($${(eth1 * ethUsd).toFixed(2)} of $${equity.toFixed(2)})`)
check((await nfts()) === 1n, 'the treasury holds one position NFT')
check(pos.lo! < pos.price! && pos.price! < pos.hi!, 'the range contains the price')
check(Math.abs(pos.hi! / pos.lo! - (1 + pick.spec.width!) / (1 - pick.spec.width!)) < 0.01, `the range is the replay's ${pick.spec.label.split(',')[0]} ($${pos.lo!.toFixed(2)}..$${pos.hi!.toFixed(2)})`)
check(pos.worthUsd > pos.depositUsd * 0.99, `worth about what went in: $${pos.worthUsd.toFixed(2)} of $${pos.depositUsd.toFixed(2)} (swap fees and rounding)`)
const spareTok = await tok(treasury.address)
check(Number(spareTok) / 10 ** pick.decimals * pos.price! < 2, `little ${pick.symbol} left beside the range ($${(Number(spareTok) / 10 ** pick.decimals * pos.price!).toFixed(4)})`)
await reconcile()
check(!agent.s.reconcile, `the agent's check of the treasury's NFTs counts the dollar pick's (${agent.s.reconcile ?? 'agree'})`)
check(dp.treasuryUsd() <= pos.worthUsd + 0.01 && dp.treasuryUsd() > pos.worthUsd - 5, `the treasury counts the position once: $${dp.treasuryUsd().toFixed(2)} outside the wallet of $${pos.worthUsd.toFixed(2)} (the rest is dollars kept beside the range, in the wallet)`)

// 2. a trader pushes the price out of the range; the book re-centres
const trader = privateKeyToAccount(generatePrivateKey())
await fork('anvil_setBalance', [trader.address, toHex(10n ** 18n)])
await fork('anvil_impersonateAccount', [ADDR.poolManager])
await fork('anvil_setBalance', [ADDR.poolManager, toHex(10n ** 18n)])
const pmWallet = createWalletClient({ account: ADDR.poolManager as Address, chain: chainDef, transport: http(FORK) })
await receipt(await pmWallet.sendTransaction({ to: ADDR.stable as Address, data: encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [trader.address, 400_000n * 10n ** 6n] }) }))
const trw = createWalletClient({ account: trader, chain: chainDef, transport: http(FORK) })
const { approvalTxs } = await import('./v4.ts')
for (const t of await approvalTxs(ADDR.stable as Address, trader.address)) await receipt(await trw.sendTransaction({ to: t.to, data: t.data as Hex }))
const zeroForOne = !pick.tokenIs0 // the trader pays dollars: the token's price rises
const before = await slot0(pick.poolId)
let pushed = 0
for (let amt = 10_000; amt <= 320_000; amt *= 2) {
  const tx = swapTx(pick.key, zeroForOne, BigInt(amt) * 10n ** 6n, 0n)
  await receipt(await trw.sendTransaction({ to: tx.to, data: tx.data as Hex, value: 0n }))
  pushed += amt
  const px = tokenUsd((await slot0(pick.poolId)).sqrtP, pick)
  if (px > pos.hi!) {
    console.log(`price pushed above the range with $${pushed.toLocaleString('en-US')} of buys ($${tokenUsd(before.sqrtP, pick).toFixed(2)} -> $${px.toFixed(2)})`)
    break
  }
}
const pxOut = tokenUsd((await slot0(pick.poolId)).sqrtP, pick)
check(pxOut > pos.hi!, 'a trader moved the price out of the range')
await dp.loop() // sees it out of range
await sleep(6_000)
await dp.loop() // re-centres
await dp.loop() // values the new range
pos = open()!
console.log(`re-centred: ${pos.log[0]?.text}`)
check(!!pos && pos.rebalances === 1, 'the book re-centred once')
check(pos.lo! < pos.price! && pos.price! < pos.hi!, `the new range contains the new price ($${pos.lo!.toFixed(2)}..$${pos.hi!.toFixed(2)} at $${pos.price!.toFixed(2)})`)
check((await nfts()) === 1n, 'the old NFT was burned and one new one minted')
check(pos.feesUsd > 0, `the trader's fees were earned and folded in ($${pos.feesUsd.toFixed(4)})`)
await reconcile()
check(!agent.s.reconcile, 'the NFT check still agrees after the re-centre')

// 3. the pick turns to avoid: the book leaves, in dollars
dp.setFeedList([{ ...pick, verdict: 'avoid' }])
await dp.loop()
const closed = view().positions.find((p) => p.id === pos!.id)!
console.log(`exited: ${closed.log[0]?.text}`)
check(closed.status === 'exited', 'the book left when the pick turned to avoid')
check((await nfts()) === 0n, 'no position NFT left')
check((await tok(treasury.address)) === 0n, `no ${pick.symbol} left in the wallet`)
const usd2 = Number(await stable(treasury.address)) / 1e6
check(Math.abs(usd2 - usd1 - closed.worthUsd) < 1, `the dollars came back to the wallet: $${(usd2 - usd1).toFixed(2)} (books: $${closed.worthUsd.toFixed(2)})`)
check(dp.treasuryUsd() < 0.01, 'nothing left outside the wallet')

// 4. the pick is good again: the book opens with the dollars on hand; an owner asks it out
dp.setFeedList([pick])
await dp.loop()
const again = open()
check(!!again && again.id !== pos.id, `opened again from the dollars on hand ($${again?.depositUsd.toFixed(2)})`)
if (again) {
  dp.askExit(again.id)
  await sleep(200)
  for (let i = 0; i < 20 && open(); i++) await sleep(500)
  await dp.loop()
  const gone = view().positions.find((p) => p.id === again.id)!
  check(gone.status === 'exited' && /owner/.test(gone.exitReason ?? ''), `an owner's exit is taken (${gone.exitReason})`)
  check((await nfts()) === 0n && (await tok(treasury.address)) === 0n, 'nothing left in the pool or in the token')
  // the pick is still good, but an owner closed it: the dollars stay in the wallet, in every pool of the pair
  dp.setFeedList([pick, other])
  await dp.loop()
  check(!open(), `an owner-closed pair is not opened again in any of its pools while it is still a pick (${open() ? `opened ${open()!.poolId.slice(0, 10)}` : 'none opened'})`)
  check(/closed by an owner/.test(view().reason ?? '') && view().reason.includes(pick.pair), `it says why, by pair (${view().reason})`)
  check(view().ownerClosed.length === 1 && view().ownerClosed[0] === pick.pair, `the owner-closed list names the pair (${view().ownerClosed.join(', ')})`)
  dp.allow(pick.pair)
  await dp.loop()
  check(!!open(), 'opened again once an owner allows the pair')
}

// 5. a restart with new dollar picks off: the open pick keeps its stop loss, which sends an alert
{
  const last = open()
  check(!!last, 'a pick is open before the restart')
  if (last) {
    await dp.stop()
    // the position's books say more went in than it is worth: past its stop loss on the next round
    const file = join(CONFIG.dataDir, 'dollar-picks.json')
    const saved = JSON.parse(readFileSync(file, 'utf8'))
    const row = saved.positions.find((x: { id: string }) => x.id === last.id)
    row.depositUsd = last.worthUsd * 1.25
    writeFileSync(file, JSON.stringify(saved))
    const alertsBefore = agent.s.events.filter((e) => e.kind === 'alert').length
    dp = new DollarPicks({ entries: false }) // as with DOLLAR_PICKS=off
    dp.setFeedList([pick, other])
    await dp.loop()
    const stopped = view().positions.find((p) => p.id === last.id)!
    check(stopped.status === 'exited' && /Stop loss/.test(stopped.exitReason ?? ''), `with new picks off, the stop loss still took it out (${stopped.exitReason})`)
    check((await nfts()) === 0n && (await tok(treasury.address)) === 0n, 'nothing left in the pool or in the token')
    await dp.loop()
    check(!open() && view().status === 'off' && /^off/.test(view().reason ?? ''), `and no new pick opened (${view().status}: ${view().reason})`)
    const alert = agent.s.events.filter((e) => e.kind === 'alert').slice(alertsBefore)
    check(alert.length === 1 && /Stop loss closed the/.test(alert[0]?.title ?? ''), `one stop alert in the agent's events (${alert[0]?.title ?? 'none'})`)
    for (let i = 0; i < 20 && !hooked.length; i++) await sleep(250)
    const h = hooked[0] as { title?: string; detail?: string; chain?: string; tx?: string } | undefined
    check(!!h && h.title === alert[0]?.title && h.chain === 'robinhood' && /^0x[0-9a-f]{64}$/.test(h.tx ?? '') && !!h.detail, `the webhook got it: ${h ? `${h.title} · ${h.chain} · tx ${h.tx?.slice(0, 10)}` : 'nothing'}`)
  }
}
const usd3 = Number(await stable(treasury.address)) / 1e6
const eth3 = Number(await eth(treasury.address)) / 1e18
const end = eth3 * ethUsd + usd3
console.log(`treasury: ${eth3.toFixed(4)} ETH and $${usd3.toFixed(2)} = $${end.toFixed(2)} (started $${equity.toFixed(2)}); fees earned $${view().feesUsd.toFixed(4)}`)
check(end > equity - 10, `the treasury is whole but for gas, swap fees and the price move ($${(end - equity).toFixed(2)})`)

const failed = checks.filter((c) => !c.ok)
console.log(`\n${checks.length - failed.length} of ${checks.length} checks passed`)
proxy.close()
hook.close()
process.exit(failed.length ? 1 : 0)
