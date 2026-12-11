// $RATCHET market-making rehearsal on a local fork of Robinhood Chain: the real module, live, with a
// fresh treasury holding the real one's ETH. It opens by itself with up to $94, collects and burns
// fees from a trader's swaps, follows a big move without swapping, closes on an owner's request,
// stays closed after a restart, and opens again when an owner asks. Nothing here touches mainnet.
//   1. start a fork:  anvil --fork-url https://rpc.mainnet.chain.robinhood.com --port 8549
//   2. FORK_URL=http://127.0.0.1:8549 npm run ratchet-lp-rehearsal
import { mkdtempSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createWalletClient, encodeFunctionData, http, parseAbi, toHex, type Address, type Hex } from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'

const FORK = process.env.FORK_URL || 'http://127.0.0.1:8549'
const SITE = process.env.SITE_URL || 'https://ratchet-app-production-6caa80d9.up.railway.app'
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const RH_GAS = '0x132d2e0' // Robinhood Chain's real gas price (0.02 gwei); the fork defaults to 1 gwei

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
        await fork('anvil_setNextBlockBaseFeePerGas', [RH_GAS])
        const tx = { from: c.from, to: c.to, data: c.data ?? '0x', value: c.value ?? '0x0', gas: '0x989680', gasPrice: RH_GAS }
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

// ------------------------------------------------------------------ the module, pointed at the fork

const treasuryKey = generatePrivateKey()
Object.assign(process.env, {
  CHAIN: 'robinhood',
  RPC_URL: RPC,
  RPC_URL_ROBINHOOD: RPC,
  TREASURY_PRIVATE_KEY: treasuryKey,
  TREASURY_ADDRESS: '',
  DATA_DIR: mkdtempSync(join(tmpdir(), 'ratchet-lp-rehearsal-')),
  AGENT_MODE: 'live',
  AGENT_MODE_ROBINHOOD: 'live',
  PROPAMM_TAKER: 'off',
  DOLLAR_PICKS: 'off',
  PROPAMM_RATCHET_LP_USD: '94',
  PROPAMM_RATCHET_LP_RECENTRE_MIN: '0.02',
  PROPAMM_RATCHET_LP_COLLECT_HOURS: '0',
  ANTHROPIC_API_KEY: '',
})
for (const k of ['TREASURY_PRIVATE_KEY_ROBINHOOD', 'TREASURY_ADDRESS_ROBINHOOD', 'PROPAMM_RATCHET_LP_USD_ROBINHOOD', 'PROPAMM_RATCHET_LP_RECENTRE_MIN_ROBINHOOD', 'PROPAMM_RATCHET_LP_COLLECT_HOURS_ROBINHOOD']) delete process.env[k]
const { ADDR, DEAD, chainDef, erc20Abi, pub } = await import('../agent/chain.ts')
const { swapTx, approvalTxs, slot0 } = await import('../agent/v4.ts')
const { agent, reconcile, setOtherNfts } = await import('../agent/agent.ts')
const { publicPool } = await import('./admin.ts')
const { findRatchetPool } = await import('../agent/ratchetPool.ts')
const { CONFIG } = await import('../agent/config.ts')
const { RatchetLp } = await import('./ratchetLp.ts')
const treasury = privateKeyToAccount(treasuryKey)
const nftAbi = parseAbi(['function balanceOf(address owner) view returns (uint256)'])

const checks: { ok: boolean; label: string }[] = []
const check = (ok: boolean, label: string) => {
  checks.push({ ok, label })
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}`)
}

console.log(`$RATCHET market-making rehearsal on a fork of Robinhood Chain at ${FORK} (block ${BigInt(await fork('eth_blockNumber'))})`)
const START = 668n * 10n ** 14n // 0.0668 ETH, the treasury's ETH today
await fork('anvil_setBalance', [treasury.address, toHex(START)])
await fork('anvil_setNextBlockBaseFeePerGas', [RH_GAS])
const probe = await publicPool(10n ** 16n)
if (!probe) throw new Error('no ETH/USDG pool on the fork')
const ethUsd = Number(probe.out) / 1e6 / 0.01
agent.s.ethUsd = ethUsd
agent.s.feeEth = '0'
console.log(`ETH at $${ethUsd.toFixed(2)}; treasury ${Number(START) / 1e18} ETH ($${((Number(START) / 1e18) * ethUsd).toFixed(2)})`)

const ratchet = CONFIG.ratchetAddress as Address
const pool = (await findRatchetPool(ratchet))!
const eth = (a: Address) => pub.getBalance({ address: a })
const tok = (t: Address, a: Address) => pub.readContract({ address: t, abi: erc20Abi, functionName: 'balanceOf', args: [a] }) as Promise<bigint>
const nfts = async () => (await pub.readContract({ address: ADDR.positionManager as Address, abi: nftAbi, functionName: 'balanceOf', args: [treasury.address] })) as bigint

let lp = new RatchetLp()
setOtherNfts(() => lp.nftIds())
const v = () => lp.view()!
const pos = () => v().position!

// 1. it opens by itself, once, with up to $94 of the treasury's ETH
await lp.loop()
check(pos()?.status === 'active', `opened by itself${pos() ? '' : `: ${v().reason} ${v().error ?? ''}`}`)
if (pos()?.status !== 'active') process.exit(1)
await lp.loop()
const p1 = pos()
console.log(`  ${p1.log.at(-1)?.text}`)
console.log(`  worth $${p1.worthUsd.toFixed(2)} of $${p1.depositUsd.toFixed(2)}; ${p1.eth?.toFixed(5)} ETH and ${p1.ratchet?.toFixed(0)} RATCHET; range $${p1.loPerM?.toFixed(2)}..$${p1.hiPerM?.toFixed(2)} per million at $${p1.pricePerM?.toFixed(2)}`)
const left = Number(await eth(treasury.address)) / 1e18
// the fork charges ~1 gwei for gas, 50x Robinhood Chain's; add back what the opening paid for it
const gasEth = p1.gasUsd / ethUsd
check(left + gasEth >= CONFIG.gasReserveEth && left < CONFIG.gasReserveEth + 0.003, `the gas reserve stays in the wallet (${left.toFixed(5)} ETH, ${gasEth.toFixed(5)} ETH paid for gas on the fork)`)
check(p1.depositUsd > 85 && p1.depositUsd <= 94.01, `it used the treasury's free ETH, up to $94 ($${p1.depositUsd.toFixed(2)})`)
check((await nfts()) === 1n, 'the treasury holds one position NFT')
check(p1.inRange === true && p1.loPerM! < p1.pricePerM! && p1.pricePerM! < p1.hiPerM!, 'the range contains the price')
check(Math.abs(p1.hiPerM! / p1.loPerM! - 1.75) < 0.12, `about ±30% around the price (${((p1.hiPerM! / p1.pricePerM! - 1) * 100).toFixed(0)}% / ${((1 - p1.loPerM! / p1.pricePerM!) * 100).toFixed(0)}%)`)
check(p1.worthUsd > p1.depositUsd * 0.95, `worth $${p1.worthUsd.toFixed(2)} of $${p1.depositUsd.toFixed(2)} (the 3% fee and price move on the half bought)`)
const ethPart = (p1.eth ?? 0) * ethUsd
check(ethPart / p1.worthUsd > 0.35 && ethPart / p1.worthUsd < 0.65, `about half in each coin (${((ethPart / p1.worthUsd) * 100).toFixed(0)}% ETH)`)
const spareW = Number(await tok(ADDR.weth as Address, treasury.address)) / 1e18
check(spareW * ethUsd < 3, `little WETH left beside the range ($${(spareW * ethUsd).toFixed(2)})`)
await reconcile()
check(!agent.s.reconcile, `the agent's check of the treasury's NFTs counts it (${agent.s.reconcile ?? 'agree'})`)
check(Math.abs(lp.treasuryUsd() + spareW * ethUsd - p1.worthUsd) < 0.05, `the treasury counts it once ($${lp.treasuryUsd().toFixed(2)} outside the wallet)`)

// 2. a trader buys and sells $RATCHET in the pool: fees accrue, are collected, burned and sent to the buyback
const trader = privateKeyToAccount(generatePrivateKey())
await fork('anvil_setBalance', [trader.address, toHex(10n * 10n ** 18n)])
const tw = createWalletClient({ account: trader, chain: chainDef, transport: http(FORK) })
const send = async (t: { to: Address; data: Hex; value: bigint }) => {
  const rc = await receipt(await tw.sendTransaction({ to: t.to, data: t.data, value: t.value }))
  if (rc.status !== '0x1') throw new Error('trader tx reverted')
}
for (const t of await approvalTxs(ratchet, trader.address)) await send(t)
const buyZ = pool.key.currency1.toLowerCase() === ratchet.toLowerCase()
for (let i = 0; i < 3; i++) {
  const ein = 2n * 10n ** 17n // about $280
  await send(swapTx(pool.key, buyZ, ein, 0n, { wrapFirst: true }))
  const got = await tok(ratchet, trader.address)
  await send(swapTx(pool.key, !buyZ, got, 0n))
}
const dead0 = await tok(ratchet, DEAD)
const eth2a = await eth(treasury.address)
await lp.loop()
const p2 = pos()
console.log(`  ${p2.log[0]?.text}`)
const dead1 = await tok(ratchet, DEAD)
check(p2.burnedRatchet > 0 && dead1 - dead0 > 0n, `the $RATCHET fees went to the dead address (${(Number(dead1 - dead0) / 1e18).toFixed(0)} RATCHET)`)
check(v().feesEthUsd > 0, `the ETH fees were unwrapped for the buyback ($${v().feesEthUsd.toFixed(4)})`)
check((await eth(treasury.address)) > eth2a, 'the wallet holds the unwrapped ETH')
const book = lp.profitBook()!
check(Math.abs(book.realizedUsd - v().feesEthUsd) < 1e-9 && book.vsHoldUsd === book.realizedUsd, `the burn counts the ETH fees ($${book.realizedUsd.toFixed(4)})`)
check(p2.feesUsd > 0.5, `fees earned so far $${p2.feesUsd.toFixed(2)}`)

// 3. a big buy pushes $RATCHET far above the range: it is set again next to the price, without swapping
await send(swapTx(pool.key, buyZ, 3n * 10n ** 18n, 0n, { wrapFirst: true }))
await lp.loop()
check(pos().inRange === false, 'the price left the range')
await new Promise((r) => setTimeout(r, 1500))
const r0 = await tok(ratchet, treasury.address)
const before = pos().worthUsd
await lp.loop()
await lp.loop()
const p3 = pos()
console.log(`  ${p3.log.find((l) => /Set it again/.test(l.text))?.text ?? p3.log[0]?.text}`)
check(p3.rebalances === 1 && p3.side === 'eth', `re-centred once, as ETH bids under the price (${p3.side}, ${p3.rebalances})`)
check((await nfts()) === 1n, 'still one position NFT')
const sl = await slot0(pool.id)
check(p3.loPerM! < p3.pricePerM! && p3.hiPerM! <= p3.pricePerM! * 1.0001, `the bids sit just under the price ($${p3.loPerM!.toFixed(2)}..$${p3.hiPerM!.toFixed(2)} per million, price $${p3.pricePerM!.toFixed(2)})`)
check((await tok(ratchet, treasury.address)) <= r0, 'nothing was bought to re-centre')
check(Math.abs(p3.worthUsd - before) < 1, `worth the same before and after ($${before.toFixed(2)} → $${p3.worthUsd.toFixed(2)})`)
void sl

// 4. an owner closes it: every coin back to the treasury
lp.askClose()
await new Promise((r) => setTimeout(r, 300))
for (let i = 0; i < 30 && pos().status === 'active'; i++) await new Promise((r) => setTimeout(r, 500))
await lp.loop()
const p4 = pos()
console.log(`  ${p4.log[0]?.text}`)
check(p4.status === 'closed', 'closed on the owner\'s request')
check((await nfts()) === 0n, 'no position NFT left')
check((await tok(ADDR.weth as Address, treasury.address)) === 0n, 'the WETH was unwrapped')
const endEth = Number(await eth(treasury.address)) / 1e18
const endR = Number(await tok(ratchet, treasury.address)) / 1e18
check(Math.abs(endEth - (p4.exit?.eth ?? 0) - left - v().feesEthUsd / ethUsd) < 0.003, `the ETH came back (${endEth.toFixed(5)} ETH in the wallet, ${endR.toFixed(0)} RATCHET kept)`)
check(lp.treasuryUsd() === 0, 'nothing left outside the wallet')

// 5. a restart keeps the book and does not open again by itself; an owner can open it again
lp = new RatchetLp()
await lp.loop()
check(!v().position || v().position!.status === 'closed', `after a restart it does not open again by itself (${v().reason})`)
const again = await lp.openNow(20)
check(again?.position?.status === 'active' && again.position.depositUsd > 15 && again.position.depositUsd <= 20.01, `an owner opens it again with $20 ($${again?.position?.depositUsd.toFixed(2)})`)
lp.askClose()
await new Promise((r) => setTimeout(r, 300))
for (let i = 0; i < 30 && pos().status === 'active'; i++) await new Promise((r) => setTimeout(r, 500))
await lp.loop()
check(pos().status === 'closed' && (await nfts()) === 0n, 'and closes it again')

const failed = checks.filter((c) => !c.ok)
console.log(`\n${checks.length - failed.length} of ${checks.length} checks passed`)
proxy.close()
process.exit(failed.length ? 1 : 0)
