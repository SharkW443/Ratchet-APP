// Pool arbitrage rehearsal on a local fork of Robinhood Chain, as it would run there once an owner sets
// PROPAMM_TAKER_ROBINHOOD=watch (it is off on Robinhood Chain by default): it starts in watch (nothing
// sent), records the trades it would have made, goes live by itself once that record passes,
// makes its own small book from the treasury's ETH (leaving the treasury's other dollars alone),
// trades the 0.05% pool back toward fair after a trader pushes it both ways, and stops trading when
// an owner switches it back to watch, also across a restart. Nothing here touches mainnet.
//   1. start a fork:  anvil --fork-url https://rpc.mainnet.chain.robinhood.com --port 8548
//   2. FORK_URL=http://127.0.0.1:8548 npm run taker-rehearsal
// eth_simulateV1 is served by a small proxy (snapshot, run, revert), as in dollarRehearsal.ts.
import { mkdtempSync, readdirSync, readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createWalletClient, encodeFunctionData, http, parseAbi, toHex, type Address, type Hex } from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'

const FORK = process.env.FORK_URL || 'http://127.0.0.1:8548'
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

const treasuryKey = generatePrivateKey()
const dataDir = mkdtempSync(join(tmpdir(), 'taker-rehearsal-'))
Object.assign(process.env, {
  CHAIN: 'robinhood',
  RPC_URL: RPC,
  RPC_URL_ROBINHOOD: RPC,
  TREASURY_PRIVATE_KEY: treasuryKey,
  TREASURY_ADDRESS: '',
  DATA_DIR: dataDir,
  AGENT_MODE: 'live',
  AGENT_MODE_ROBINHOOD: 'live',
  PROPAMM_MODE: 'off',
  PROPAMM_TAKER: 'watch',
  // a short watch for the rehearsal: 20 seconds and one trade that would have filled
  PROPAMM_TAKER_WATCH_MIN: '0.33',
  PROPAMM_TAKER_WATCH_MIN_FILLS: '1',
  // the Hyperliquid shadow beside it (on by default on Elysium only), to check which pool states it decides on
  PROPAMM_HL_SHADOW: 'true',
  ANTHROPIC_API_KEY: '',
})
// a chain's own setting wins over the shared one: none may point at a real wallet here
for (const k of Object.keys(process.env)) if (/^(TREASURY_|PROPAMM_|AGENT_MODE_|DOLLAR_PICKS).*_ROBINHOOD$/.test(k) && !['AGENT_MODE_ROBINHOOD'].includes(k)) delete process.env[k]
// on Robinhood Chain the pool arbitrage is off unless its own setting turns it on (the shared
// PROPAMM_TAKER above is not read there): turn it on to watch, as an owner would
process.env.PROPAMM_TAKER_ROBINHOOD = 'watch'
const { ADDR, NET, chainDef, erc20Abi, permit2Abi, pub } = await import('../agent/chain.ts')
const { swapTx } = await import('../agent/v4.ts')
const { agent } = await import('../agent/agent.ts')
const { publicPool } = await import('./admin.ts')
const { PROP } = await import('./config.ts')
const { Taker, v3SwapTx } = await import('./taker.ts')
const treasury = privateKeyToAccount(treasuryKey)
const trader = privateKeyToAccount(generatePrivateKey())

const checks: { ok: boolean; label: string }[] = []
const check = (ok: boolean, label: string) => {
  checks.push({ ok, label })
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}`)
}
const section = (s: string) => console.log(`\n== ${s}`)
async function until(label: string, f: () => boolean, ms = 60_000) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (f()) return check(true, label)
    await sleep(250)
  }
  check(false, label)
}
const usd = (x: number) => `$${x.toFixed(2)}`

console.log(`Pool arbitrage rehearsal on a fork of ${NET.name} at ${FORK} (block ${BigInt(await fork('eth_blockNumber'))})`)
await fork('anvil_setBalance', [treasury.address, toHex(1n * 10n ** 17n)])
await fork('anvil_setBalance', [trader.address, toHex(50n * 10n ** 18n)])
const tw = createWalletClient({ account: treasury, chain: chainDef, transport: http(FORK) })
const xw = createWalletClient({ account: trader, chain: chainDef, transport: http(FORK) })
const send = async (w: typeof tw, tx: { to: Address; data?: Hex; value?: bigint }) => {
  const rc = await receipt(await w.sendTransaction({ to: tx.to, data: tx.data, value: tx.value ?? 0n }))
  if (rc.status !== '0x1') throw new Error(`a setup transaction reverted: ${rc.transactionHash}`)
  return rc
}
const probe = await publicPool(10n ** 16n)
if (!probe) throw new Error('no ETH/USDG pool on the fork')
agent.s.ethUsd = Number(probe.out) / 1e6 / 0.01
agent.s.feeEth = '0'

// The treasury already holds some dollars of another book (the dollar picks'): $20 of USDG.
{
  const amt = BigInt(Math.floor((20 / agent.s.ethUsd) * 1e18))
  const p = await publicPool(amt)
  const tx = swapTx(p!.key, true, amt, (p!.out * 99n) / 100n)
  await send(tw, { to: tx.to as Address, data: tx.data as Hex, value: tx.value })
}
const bal = (token: Address, a: Address) => pub.readContract({ address: token, abi: erc20Abi, functionName: 'balanceOf', args: [a] }) as Promise<bigint>
const otherUsd = Number(await bal(ADDR.stable, treasury.address)) / 1e6
console.log(`treasury: ${(Number(await pub.getBalance({ address: treasury.address })) / 1e18).toFixed(4)} ETH and ${usd(otherUsd)} of USDG that is not the taker's`)

// The trader: wrapped ETH and USDG, both allowed to the Universal Router through Permit2.
await send(xw, { to: ADDR.weth, data: encodeFunctionData({ abi: parseAbi(['function deposit() payable']), functionName: 'deposit' }), value: 20n * 10n ** 18n })
{
  const amt = 10n * 10n ** 18n
  const p = await publicPool(amt)
  const tx = swapTx(p!.key, true, amt, 0n)
  await send(xw, { to: tx.to as Address, data: tx.data as Hex, value: tx.value })
}
for (const token of [ADDR.weth, ADDR.stable]) {
  await send(xw, { to: token, data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [ADDR.permit2, 2n ** 255n] }) })
  await send(xw, { to: ADDR.permit2, data: encodeFunctionData({ abi: permit2Abi, functionName: 'approve', args: [token, ADDR.universalRouter, (1n << 160n) - 1n, 2 ** 48 - 1] }) })
}

const v3 = parseAbi(['function liquidity() view returns (uint128)'])
let taker = new Taker(() => ({}) as never)
const tv = () => taker.view()! as any
/** The trader moves the 0.05% pool by a share of its price, sized from its liquidity. */
const push = async (move: number) => {
  const pool = tv().pool.address as Address
  const L = Number(await pub.readContract({ address: pool, abi: v3, functionName: 'liquidity' }))
  const sraw = Math.sqrt(tv().poolMid * 1e-12)
  const up = move > 0
  const fee = PROP.takerPoolFee / 1e6
  const amountIn = up ? BigInt(Math.round((L * sraw * (Math.sqrt(1 + move) - 1)) / (1 - fee))) : BigInt(Math.round((L * (1 / (sraw * Math.sqrt(1 + move)) - 1 / sraw)) / (1 - fee)))
  const tx = up ? v3SwapTx(ADDR.stable, ADDR.weth, PROP.takerPoolFee, amountIn, 0n, trader.address) : v3SwapTx(ADDR.weth, ADDR.stable, PROP.takerPoolFee, amountIn, 0n, trader.address)
  await send(xw, { to: tx.to, data: tx.data as Hex })
  console.log(`       the trader ${up ? 'buys' : 'sells'} in the 0.05% pool and moves it ${(move * 100).toFixed(2)}%`)
}
const nonce = () => pub.getTransactionCount({ address: treasury.address })

section('1. Watch: it reads the pool and Binance as it would live, and sends nothing')
check(PROP.takerMode === 'watch' && taker.mode === 'watch', 'it starts in watch on Robinhood Chain')
const n0 = await nonce()
await taker.start()
await until('watching the 0.05% pool, its basis to Binance measured', () => tv().status === 'watching' && tv().fair > 0, 120_000)
console.log(`       pool ${usd(tv().poolMid)} · fair ${usd(tv().fair)} · ${tv().devBps.toFixed(1)} bp · ${tv().reason}`)
await push(0.003)
await until('it records a trade that would have filled', () => (tv().watch?.fills ?? 0) >= 1, 20_000)
const w = tv().watch
console.log(`       ${w.recent.map((x: any) => `${x.side} $${x.usd.toFixed(2)} at ${x.devBps.toFixed(1)} bp → ${x.filled ? 'fills' : 'reverts'} ${x.netUsd >= 0 ? '+' : ''}$${x.netUsd.toFixed(4)}`).join('; ')}`)
check((await nonce()) === n0, 'nothing was sent while watching')

section('2. The record passes: it goes live by itself and makes its own book')
await until('it switches to live by itself', () => taker.mode === 'live', 60_000)
console.log(`       ${tv().reason || taker.view()!.modeWhy}`)
await until('its book is made', () => !!tv().start, 90_000)
const start = tv().start
const bookUsd = start.native * tv().fair + start.stable
console.log(`       its book: ${start.native.toFixed(6)} WETH + ${usd(start.stable)} = ${usd(bookUsd)}`)
check(bookUsd > PROP.takerCapitalUsd * 0.97 && bookUsd < PROP.takerCapitalUsd * 1.01, `its book is the ${usd(PROP.takerCapitalUsd)} it was given, half in each coin`)
const walletStable = Number(await bal(ADDR.stable, treasury.address)) / 1e6
check(Math.abs(walletStable - otherUsd - start.stable) < 0.01, `the other ${usd(otherUsd)} of USDG stays out of its book (wallet ${usd(walletStable)})`)
check(Math.abs(Number(taker.reservedStable()) / 1e6 - start.stable) < 0.01, 'the dollar picks are told to leave its dollars alone')

section('3. Live: it trades the pushed pool back toward fair')
await until('it sells into the pool pushed up', () => tv().trades >= 1 && tv().recent[0]?.side === 'sell', 30_000)
await sleep(3_000)
await push(-0.006)
await until('it buys from the pool pushed down', () => tv().recent[0]?.side === 'buy', 30_000)
await sleep(3_000)
for (const t of tv().recent.slice(0, 6)) console.log(`       ${t.side === 'sell' ? 'sold' : 'bought'} ${t.native.toFixed(5)} WETH for ${usd(t.usd)} vs fair ${usd(t.fair)}: ${t.profitUsd >= 0 ? '+' : ''}$${t.profitUsd.toFixed(4)} after gas`)
check(tv().recent.every((t: any) => t.usd <= PROP.takerMaxTradeUsd * 1.01), `each trade within the ${usd(PROP.takerMaxTradeUsd)} cap`)
check(tv().recent.every((t: any) => t.profitUsd >= 0), 'every trade at or above fair after gas')
const slot0Abi = parseAbi(['function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16, uint16, uint16, uint8, bool)'])
const [sqrtNow] = await pub.readContract({ address: tv().pool.address as Address, abi: slot0Abi, functionName: 'slot0' })
const gateKey = (taker as unknown as { shadowGate: { key: string } }).shadowGate.key
check(!!taker.hl && gateKey === sqrtNow.toString(), `the pool state its own last trade made gets no Hyperliquid shadow decision (gate ${gateKey.slice(0, 12)}..., pool ${sqrtNow.toString().slice(0, 12)}...)`)
const inv = tv().inventory
const wallet2 = Number(await bal(ADDR.stable, treasury.address)) / 1e6
check(Math.abs(wallet2 - otherUsd - inv.stable) < 0.01, `its book follows its trades, the other dollars untouched (book ${usd(inv.stable)}, wallet ${usd(wallet2)})`)
console.log(`       ${tv().trades} trades · ${usd(tv().volumeUsd)} · vs holding ${tv().pnlUsd >= 0 ? '+' : ''}$${tv().pnlUsd.toFixed(4)}`)
const se = tv().settled
console.log(`       settled yardstick: ${se?.open} trades wait 11 minutes; counted ${se ? `${se.realizedUsd >= 0 ? '+' : ''}$${se.realizedUsd.toFixed(4)}` : '—'} (own fair ${tv().profitUsd >= 0 ? '+' : ''}$${tv().profitUsd.toFixed(4)})`)
check(!!se && se.open === tv().trades && se.settled === 0 && se.legacyUsd === 0, 'each trade waits 11 minutes to be valued where the pool settled')
check(!!se && se.realizedUsd < 0 && se.realizedUsd <= tv().profitUsd && Math.abs(se.realizedUsd + tv().gasUsd) < 1e-9, 'until then it counts only their gas, never the edge at its own fair')
const pb = taker.profitBook()
check(!!pb && pb.realizedUsd === se.realizedUsd && se.yardstickUsd === Math.min(se.realizedUsd, pb.vsHoldUsd), 'the burn and the loss limit go by the settled figure')

section('4. The brake: back to watch, also after a restart')
taker.setMode('watch', 'an owner switched it to watch only', false)
await sleep(2_000)
const n1 = await nonce()
await push(0.004)
await sleep(6_000)
check((await nonce()) === n1, 'in watch again, the pushed pool is left alone')
await taker.stop()
taker = new Taker(() => ({}) as never)
check(taker.mode === 'watch' && !taker.auto, 'after a restart it is still in watch, and stays there')
check(Math.abs(Number(taker.reservedStable()) / 1e6 - inv.stable) < 0.5, 'and its book is remembered')

section('5. Turned off in its settings: its book is retired, and turned on again it starts over')
await taker.stop()
const nOff = await nonce()
const off = new Taker(() => ({}) as never, { off: true })
check(!off.enabled && off.reservedStable() === 0n && off.reservedOf(ADDR.weth) === 0n && off.reservedOf(ADDR.stable) === 0n, 'off in its settings, it reserves nothing: its coins are the treasury\'s')
const { CONFIG } = await import('../agent/config.ts')
const retired = readdirSync(CONFIG.dataDir).filter((f) => f.startsWith('taker-retired-'))
const rec = retired.length === 1 ? (JSON.parse(readFileSync(join(CONFIG.dataDir, retired[0]), 'utf8')) as { book: { own?: { native: number; stable: number }; n: number }; mode: { mode: string } | null }) : null
check(!!rec && Math.abs((rec.book.own?.stable ?? -1) - inv.stable) < 0.5 && Math.abs((rec.book.own?.native ?? -1) - inv.native) < 1e-4 && rec.book.n === tv().trades && rec.mode?.mode === 'watch', `its old book (${rec?.book.own?.native.toFixed(6)} WETH and ${usd(rec?.book.own?.stable ?? 0)}, ${rec?.book.n} trades) and its mode are kept in ${retired[0]}`)
check((await nonce()) === nOff, 'nothing was sent')
taker = new Taker(() => ({}) as never)
check(taker.enabled && taker.mode === 'watch' && taker.reservedStable() === 0n && !tv().start && tv().trades === 0, 'turned on again it watches first, with no old book to trust: going live makes a new one from the treasury')

console.log(`\n${checks.filter((c) => c.ok).length} of ${checks.length} checks passed`)
proxy.close()
process.exit(checks.every((c) => c.ok) ? 0 : 1)
