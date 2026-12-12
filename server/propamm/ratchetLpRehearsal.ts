// $RATCHET market-making rehearsal on a local fork of Robinhood Chain: the real module, live, with a
// fresh treasury holding the real one's ETH. It opens by itself with up to $94, collects and burns
// fees from a trader's swaps, follows a big move without swapping, leaves a range beside an unmoving
// price alone, waits longer before each re-centre while the price keeps running (back to the first wait
// once a range holds the price), stops at the day's re-centre limit (4 for the run), closes on an owner's request,
// stays closed after a restart, and opens again when an owner asks. Its ETH fees go to the burn from
// the ETH they came in as, with the wallet just over its gas reserve as on 11 December, exactly once and
// never below the hard floor; its steps reach the decision log and its fees the hourly fee totals.
// Nothing here touches mainnet.
//   1. start a fork:  anvil --fork-url https://rpc.mainnet.chain.robinhood.com --fork-header "User-Agent: curl/8.5.0" --port 8549
//   2. FORK_URL=http://127.0.0.1:8549 npm run ratchet-lp-rehearsal
import { mkdtempSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createWalletClient, decodeEventLog, encodeFunctionData, http, parseAbi, parseEther, toHex, type Address, type Hex } from 'viem'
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
  // 1.2 s before the first re-centre, so the backoff runs in seconds: 1.2 s, 3.6 s, then 7.2 s (5 min,
  // 15 min and 30 min at the default 5), back to 1.2 s once a range holds the price for 14.4 s (1 h)
  PROPAMM_RATCHET_LP_RECENTRE_MIN: '0.02',
  PROPAMM_RATCHET_LP_COLLECT_HOURS: '0',
  ANTHROPIC_API_KEY: '',
})
for (const k of ['TREASURY_PRIVATE_KEY_ROBINHOOD', 'TREASURY_ADDRESS_ROBINHOOD', 'PROPAMM_RATCHET_LP_USD_ROBINHOOD', 'PROPAMM_RATCHET_LP_RECENTRE_MIN_ROBINHOOD', 'PROPAMM_RATCHET_LP_COLLECT_HOURS_ROBINHOOD', 'PROPAMM_RATCHET_LP_RECENTRES_PER_DAY', 'PROPAMM_RATCHET_LP_RECENTRES_PER_DAY_ROBINHOOD']) delete process.env[k]
// the day's limit (24 by default) set to 4 here, so the fifth re-centre shows it held back
process.env.PROPAMM_RATCHET_LP_RECENTRES_PER_DAY = '4'
const { ADDR, DEAD, chainDef, erc20Abi, pub } = await import('../agent/chain.ts')
const { swapTx, approvalTxs, slot0 } = await import('../agent/v4.ts')
const { agent, feeFloorWei, maybeBookPropProfit, reconcile, setOtherNfts, setPropBooks } = await import('../agent/agent.ts')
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
// the treasury's live books, as startAgent marks them
agent.s.mode = 'live'
agent.s.wallet = treasury.address.toLowerCase()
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
check(Math.abs(lp.treasuryUsd() + spareW * ethUsd - (p1.worthUsd - (p1.owedUsd ?? 0))) < 0.05, `the treasury counts it once, its fees owed left to the burn ($${lp.treasuryUsd().toFixed(2)} outside the wallet)`)
const ec = p1 as typeof p1 & { entryCostUsd: number | null; entryCostNowUsd: number | null; entryCostPct: number | null; entryTx: string | null; holdUsd: number | null }
check((ec.entryCostUsd ?? 0) > 0 && (ec.entryCostPct ?? 0) > 3 && (ec.entryCostPct ?? 0) < 8, `the opening's buy cost is recorded: $${ec.entryCostUsd?.toFixed(2)} (${ec.entryCostPct?.toFixed(2)}%: the 3% fee, the hook's cut, the price move)`)
// charged as the $RATCHET the buy did not get, at today's price (just after the buy: a little above the
// cost at the opening's price, the buy having lifted $RATCHET)
check((ec.entryCostNowUsd ?? 0) > 0 && Math.abs((ec.entryCostNowUsd ?? 0) / (ec.entryCostUsd ?? 1) - 1) < 0.1, `the buy cost at today's $RATCHET price: $${ec.entryCostNowUsd?.toFixed(2)}`)
check(ec.vsHoldUsd !== null && ec.holdUsd !== null && Math.abs(ec.vsHoldUsd - (p1.worthUsd - ec.holdUsd - p1.gasUsd - (ec.entryCostNowUsd ?? 0))) < 1e-9, `the comparison with holding charges it ($${ec.vsHoldUsd?.toFixed(2)})`)
check(agent.s.events.some((e) => e.kind === 'enter' && e.title.startsWith('Opened $RATCHET market-making with') && !e.positionId), 'the opening is in the decision log')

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
const vb = v() as ReturnType<typeof v> & { burns: { t: number; ratchet: number; usd: number; tx: string | null }[] }
const burnRc = vb.burns[0]?.tx ? await receipt(vb.burns[0].tx) : null
const toDead = (burnRc?.logs ?? []).some((l: { address: string; topics: Hex[]; data: Hex }) => {
  try {
    const e = decodeEventLog({ abi: erc20Abi, data: l.data, topics: l.topics as [Hex, ...Hex[]] })
    return e.eventName === 'Transfer' && l.address.toLowerCase() === ratchet.toLowerCase() && String((e.args as { to: string }).to).toLowerCase() === DEAD.toLowerCase()
  } catch {
    return false
  }
})
check(vb.burns.length === 1 && Math.abs(vb.burns[0].ratchet - p2.burnedRatchet) < 1e-6 && toDead, `the burn is listed with the transaction that sent the $RATCHET to the dead address (${vb.burns[0]?.tx?.slice(0, 10)})`)
check(p2.log[0]?.tx === vb.burns[0]?.tx, "the collect note links the burn, not the collect")
check(agent.s.events.some((e) => e.kind === 'buyback' && e.title.startsWith('$RATCHET market-making: collected') && e.tx === vb.burns[0]?.tx), 'the collect and burn are in the decision log, with the burn transaction')
const hours = Object.values(agent.s.feeHours).reduce((a, b) => a + b, 0)
check(Math.abs(hours - p2.feesUsd) < 0.01, `its fees are in the hourly fee totals once ($${hours.toFixed(4)} of $${p2.feesUsd.toFixed(4)})`)

// 2b. its ETH fees go to the burn from the ETH they came in as, with the wallet just over its gas reserve
setPropBooks(() => {
  const b = lp.profitBook()
  return b ? [{ source: 'ratchetLp' as const, ...b }] : []
})
const feeWei1 = lp.profitBook()!.feeWei!
check(feeWei1 > 0n && Math.abs((Number(feeWei1) / 1e18) * ethUsd - v().feesEthUsd) < 1e-6, `the book knows the ETH fees in wei (${Number(feeWei1) / 1e18} ETH)`)
const saved1 = await eth(treasury.address)
const reserve = parseEther(String(CONFIG.gasReserveEth))
// as on 11 December: 0.0021395 ETH against a 0.002 reserve; the old rule (only what is past the reserve) had $0.20 of room
await fork('anvil_setBalance', [treasury.address, toHex(reserve + parseEther('0.0001395'))])
agent.walletWei = await eth(treasury.address)
const oldRoom = (Number(agent.walletWei - reserve) / 1e18) * ethUsd
await maybeBookPropProfit()
const given1 = BigInt(agent.s.feeEth)
check(oldRoom < 0.25 && given1 === feeWei1, `the ETH fees were set aside in full ($${((Number(given1) / 1e18) * ethUsd).toFixed(4)}) where the old rule had $${oldRoom.toFixed(2)} of room`)
check(agent.walletWei - given1 >= feeFloorWei(), `the wallet keeps at least the hard floor for gas (${Number(agent.walletWei - given1) / 1e18} ETH left, floor ${Number(feeFloorWei()) / 1e18})`)
check(agent.s.events.some((e) => e.kind === 'buyback' && /^Added \$[\d.]+ of \$RATCHET market-making fees to the burn$/.test(e.title)), 'the decision log says so')
check(agent.s.propGiven?.ratchetLp?.wei === feeWei1.toString() && Math.abs((agent.s.propGiven?.ratchetLp?.usd ?? 0) - v().feesEthUsd) < 1e-9, 'what it gave is written down in wei and dollars')
agent.s.lastPropBook = {}
await maybeBookPropProfit()
check(BigInt(agent.s.feeEth) === given1, 'an hour later nothing is set aside twice')
await fork('anvil_setBalance', [treasury.address, toHex(saved1)])

// 2c. more fees; the wallet barely over the floor: only down to the floor, the rest later, all exactly once
for (let i = 0; i < 3; i++) {
  await send(swapTx(pool.key, buyZ, 2n * 10n ** 17n, 0n, { wrapFirst: true }))
  await send(swapTx(pool.key, !buyZ, await tok(ratchet, trader.address), 0n))
}
await lp.loop()
const feeWei2 = lp.profitBook()!.feeWei!
check(feeWei2 > feeWei1, `a second collect unwrapped more ETH fees (${Number(feeWei2 - feeWei1) / 1e18} ETH)`)
const saved2 = await eth(treasury.address)
const part = parseEther('0.0003')
await fork('anvil_setBalance', [treasury.address, toHex(given1 + feeFloorWei() + part)])
agent.walletWei = await eth(treasury.address)
agent.s.lastPropBook = {}
const want = feeWei2 - feeWei1
await maybeBookPropProfit()
const given2 = BigInt(agent.s.feeEth)
const partOk = want > part ? given2 - given1 === part : given2 - given1 === want
check(partOk && agent.walletWei - given2 >= feeFloorWei(), `with little in the wallet only what is past the hard floor is set aside (${Number(given2 - given1) / 1e18} of ${Number(want) / 1e18} ETH)`)
await fork('anvil_setBalance', [treasury.address, toHex(saved2)])
agent.walletWei = saved2
agent.s.lastPropBook = {}
await maybeBookPropProfit()
check(BigInt(agent.s.feeEth) === feeWei2, `once the wallet allows it, the rest follows: every unwrapped wei set aside once (${Number(agent.s.feeEth) / 1e18} ETH)`)
agent.s.lastPropBook = {}
await maybeBookPropProfit()
check(BigInt(agent.s.feeEth) === feeWei2, 'and never again')
const hours2 = Object.values(agent.s.feeHours).reduce((a, b) => a + b, 0)
check(Math.abs(hours2 - pos().feesUsd) < 0.01, `the hourly fee totals still count each fee dollar once ($${hours2.toFixed(4)} of $${pos().feesUsd.toFixed(4)})`)

// 3. a big buy pushes $RATCHET far above the range: it is set again next to the price, without swapping
await send(swapTx(pool.key, buyZ, 3n * 10n ** 18n, 0n, { wrapFirst: true }))
await lp.loop()
check(pos().inRange === false, 'the price left the range')
check(lp.treasuryUsd() > 0, 'still counted in the treasury while out of range')
await new Promise((r) => setTimeout(r, 1500))
const r0 = await tok(ratchet, treasury.address)
const before = pos().worthUsd
await lp.loop()
await lp.loop()
const p3 = pos()
console.log(`  ${p3.log.find((l) => /Set it again/.test(l.text))?.text ?? p3.log[0]?.text}`)
check(p3.rebalances === 1 && p3.side === 'eth', `re-centred once, as ETH bids under the price (${p3.side}, ${p3.rebalances})`)
check(agent.s.events.some((e) => e.kind === 'rebalance' && e.title === 'Re-centred $RATCHET market-making'), 'the re-centre is in the decision log')
check((await nfts()) === 1n, 'still one position NFT')
const sl = await slot0(pool.id)
check(p3.loPerM! < p3.pricePerM! && p3.hiPerM! <= p3.pricePerM! * 1.0001, `the bids sit just under the price ($${p3.loPerM!.toFixed(2)}..$${p3.hiPerM!.toFixed(2)} per million, price $${p3.pricePerM!.toFixed(2)})`)
check((await tok(ratchet, treasury.address)) <= r0, 'nothing was bought to re-centre')
check(Math.abs(p3.worthUsd - before) < 1, `worth the same before and after ($${before.toFixed(2)} → $${p3.worthUsd.toFixed(2)})`)
void sl

// 3b. the re-centre backoff: nothing to do beside an unmoving price; longer waits while the price keeps
// running out (1.2 s, 3.6 s, 7.2 s here; 5 min, 15 min, 30 min at the default); back to the first wait once a
// range holds the price; never more than the day's limit (4 here, 24 by default)
const nonceOf = () => pub.getTransactionCount({ address: treasury.address })
const rv = () => v().recentre
const gasBackoff0 = pos().gasUsd
await fork('anvil_setBalance', [trader.address, toHex(100n * 10n ** 18n)])
/** Buys $RATCHET until the price has moved far enough that a re-centre would set the bids elsewhere. */
const runAway = async () => {
  for (let i = 0; i < 20; i++) {
    await send(swapTx(pool.key, buyZ, 3n * 10n ** 17n, 0n, { wrapFirst: true }))
    await lp.loop()
    if (pos().awaySince) return true
  }
  return false
}
/** Gas the treasury's transactions used in the blocks after `from`, and its cost at Robinhood Chain's 0.02 gwei. */
const gasSince = async (from: bigint) => {
  let gas = 0n
  let n = 0
  for (let b = from + 1n; b <= BigInt(await fork('eth_blockNumber')); b++) {
    for (const tx of (await fork('eth_getBlockByNumber', [toHex(b), true]))?.transactions ?? []) {
      if (String(tx.from).toLowerCase() !== treasury.address.toLowerCase()) continue
      gas += BigInt((await fork('eth_getTransactionReceipt', [tx.hash])).gasUsed)
      n++
    }
  }
  return { gas, n, usd: (Number(gas * BigInt(RH_GAS)) / 1e18) * ethUsd }
}
const n3a = await nonceOf()
for (let i = 0; i < 4; i++) {
  await sleep(1_500)
  await lp.loop()
}
check(pos().rebalances === 1 && (await nonceOf()) === n3a && pos().awaySince === null && pos().inRange === false, `bids beside an unmoving price for 6 s (5 first waits) are left alone: nothing sent, still ${pos().rebalances} re-centre (they used to be set again after every wait)`)
check(await runAway(), `a further rise leaves the bids behind ($${pos().pricePerM?.toFixed(2)} per million, bids up to $${pos().hiPerM?.toFixed(2)})`)
await sleep(2_000)
await lp.loop()
check(pos().rebalances === 1 && /waits 4 s/.test(rv().why ?? ''), `the second re-centre in a row waits 3 times as long: none after 2 s (${rv().why})`)
const b3 = BigInt(await fork('eth_blockNumber'))
await sleep(3_200)
await lp.loop()
const g3 = await gasSince(b3)
check(pos().rebalances === 2 && rv().streak === 2, `after 3.6 s it re-centres (${pos().rebalances} so far; ${g3.n} transactions, ${g3.gas} gas: $${g3.usd.toFixed(4)} at 0.02 gwei)`)
console.log(`  ${pos().log.find((l) => /Set it again/.test(l.text))?.text}`)
// the new bids hold beside the price for 14.4 s (1 h at the default): the run starts again
for (let i = 0; i < 9; i++) {
  await sleep(2_000)
  await lp.loop()
}
check(rv().streak === 0 && pos().rebalances === 2, `bids that held beside the price for the reset time bring the wait back to the first one (run ${rv().streak}, ${rv().why})`)
check(await runAway(), 'the price runs out again')
await sleep(1_500)
await lp.loop()
check(pos().rebalances === 3, `and the next re-centre follows after the first wait again (${pos().rebalances} so far)`)
check(await runAway(), 'and again')
await sleep(5_200)
await lp.loop()
check(pos().rebalances === 4 && rv().last24h === 4, `3.6 s later the fourth re-centre (${rv().last24h} of ${rv().perDay} in 24 hours)`)
check(await runAway(), 'and again')
const n3b = await nonceOf()
await sleep(15_500)
await lp.loop()
await lp.loop()
const heldNotes = pos().log.filter((l) => /Re-centre held back/.test(l.text))
const nextIn = ((rv().nextAt ?? 0) - Date.now()) / 3_600_000
check(pos().rebalances === 4 && (await nonceOf()) === n3b && nextIn > 23, `past its wait, a fifth is held back by the day's limit: nothing sent, the next possible in ${nextIn.toFixed(1)} h`)
check(heldNotes.length === 1, `it says so once: "${heldNotes[0]?.text}"`)
const gasBackoffEth = (pos().gasUsd - gasBackoff0) / ethUsd

// 4. an owner closes it: every coin back to the treasury
lp.askClose()
await new Promise((r) => setTimeout(r, 300))
for (let i = 0; i < 30 && pos().status === 'active'; i++) await new Promise((r) => setTimeout(r, 500))
await lp.loop()
const p4 = pos()
console.log(`  ${p4.log[0]?.text}`)
check(p4.status === 'closed', 'closed on the owner\'s request')
check(agent.s.events.some((e) => e.kind === 'exit' && e.title.startsWith('Closed $RATCHET market-making')), 'the close is in the decision log')
check((await nfts()) === 0n, 'no position NFT left')
check((await tok(ADDR.weth as Address, treasury.address)) === 0n, 'the WETH was unwrapped')
const endEth = Number(await eth(treasury.address)) / 1e18
const endR = Number(await tok(ratchet, treasury.address)) / 1e18
check(Math.abs(endEth - (p4.exit?.eth ?? 0) - (left - gasBackoffEth) - v().feesEthUsd / ethUsd) < 0.003, `the ETH came back (${endEth.toFixed(5)} ETH in the wallet, ${endR.toFixed(0)} RATCHET kept)`)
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
