// npm run unit-test
// Checks the decisions that need no chain: the agent's gates, sizing and exits, the buyback's size
// limit, which caller address the rate limits use, which admin actions need the second step, and
// (on a server started here with no agents) that wrong admin tokens never lock out the right one.
// Needs no network and no key. Exits non-zero if any check fails.
import { spawn } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import type { IncomingMessage } from 'node:http'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { checkGates, POLICY, scoreFactors, sizePct, totalScore, type Gates, type Signals } from '../src/lib/policy.ts'
import { adminRefusal, OWNER_ACTIONS, ownerActionsOn } from './adminpolicy.ts'
import { capacityFor, exitReason, plannedSizeUsd, type ExitIn } from './agent/rules.ts'
import { sizeForImpact } from './agent/trader.ts'
import { clientIp } from './clientip.ts'
import { parseIndexKey } from '../src/lib/indexKey.ts'
import { profitDue } from './agent/propProfit.ts'

let passed = 0
let failed = 0
function check(label: string, ok: boolean, detail = '') {
  if (ok) passed++
  else failed++
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}${detail ? ` (${detail})` : ''}`)
}

// ---------------------------------------------------------------- caller address

const req = (headers: Record<string, string>, remote = '10.0.0.9') => ({ headers, socket: { remoteAddress: remote } }) as unknown as IncomingMessage
const forged = { 'x-real-ip': '6.6.6.6', 'x-forwarded-for': '6.6.6.6, 7.7.7.7' }
check('no proxy trusted: forged headers are ignored, the socket counts', clientIp(req(forged), 'none') === '10.0.0.9')
check('behind Railway: the edge-set X-Real-IP counts', clientIp(req({ 'x-real-ip': '203.0.113.5' }), 'railway') === '203.0.113.5')
check('behind Railway with no header: the socket counts', clientIp(req({}), 'railway') === '10.0.0.9')
check('one trusted hop: the entry that proxy appended counts, not the caller’s own', clientIp(req({ 'x-forwarded-for': '6.6.6.6, 203.0.113.7' }), '1') === '203.0.113.7')
check('two trusted hops: the second entry from the right counts', clientIp(req({ 'x-forwarded-for': '6.6.6.6, 203.0.113.7, 10.1.1.1' }), '2') === '203.0.113.7')
check('fewer entries than trusted hops: the socket counts', clientIp(req({ 'x-forwarded-for': '203.0.113.7' }), '2') === '10.0.0.9')
check('an unknown setting trusts nothing', clientIp(req(forged), 'yes please') === '10.0.0.9')

// ---------------------------------------------------------------- index keys (two launchers)

const key = (v: unknown) => JSON.stringify(parseIndexKey(v))
check('index key 3 is index 3 on the current launcher', key('3') === '{"first":false,"id":3}')
check('index key v1-0 is index 0 on the first launcher', key('v1-0') === '{"first":true,"id":0}')
check('index keys that are not a number or v1-<number> are refused', ['', 'abc', '-1', '1.5', 'v2-0', 'v1-', 'v1-x', '1e3', '0x1', '1234567890'].every((v) => parseIndexKey(v) === null))

// ---------------------------------------------------------------- admin second step

check('owner actions are off unless ADMIN_OWNER_ACTIONS is on', !ownerActionsOn({}) && !ownerActionsOn({ ADMIN_OWNER_ACTIONS: 'off' }) && ownerActionsOn({ ADMIN_OWNER_ACTIONS: 'on' }))
for (const a of OWNER_ACTIONS) {
  check(`${a}: sending needs the second step`, adminRefusal(a, { send: true }, false) !== null)
  check(`${a}: a plan (no send) needs only the token`, adminRefusal(a, {}, false) === null)
}
for (const a of ['feesSent', 'feesArrived', 'pause', 'resume', 'exitAll', 'stopAll', 'propammPause', 'propammWithdraw', 'indexPause', 'indexClaimProtocol', 'propammStatus']) {
  check(`${a}: a brake, a move back to the treasury or a bookkeeping note needs only the token`, adminRefusal(a, { send: true }, false) === null)
}
check('with the second step on, owner actions go through', adminRefusal('indexTerms', { send: true }, true) === null)

// ---------------------------------------------------------------- gates and score

const allPass: Gates = { verified: true, noMint: true, canSell: true, lowTax: true, lpSafe: true, deployerClean: true }
check('every gate passes: nothing blocks', checkGates(allPass).length === 0)
for (const k of Object.keys(allPass) as (keyof Gates)[]) {
  const failedGates = checkGates({ ...allPass, [k]: false })
  check(`gate ${k} failing blocks the entry on its own`, failedGates.length === 1 && failedGates[0].key === k)
}
const sig = (over: Partial<Signals> = {}): Signals => ({ ageH: 3, liquidityUsd: 60_000, volume24h: 250_000, holders: 600, holderGrowth: 0.4, top10: 0.3, buyers24h: 400, sellers24h: 250, mentions24h: 0, vol: 0.8, taxPct: 0, routed: {}, ...over })
const strong = totalScore(scoreFactors(sig()))
const weak = totalScore(scoreFactors(sig({ volume24h: 5_000, holders: 40, top10: 0.8, buyers24h: 50, sellers24h: 200 })))
check('a busy, well-held pool scores above the entry line', strong >= POLICY.enterScore, `score ${strong}`)
check('a thin, concentrated pool scores under the entry line', weak < POLICY.enterScore, `score ${weak}`)
check('more volume never lowers the score', totalScore(scoreFactors(sig({ volume24h: 500_000 }))) >= strong)
check('X attention does not count until the feed is connected', totalScore(scoreFactors(sig({ mentions24h: 10_000 }))) === strong)
for (const f of Object.values(scoreFactors(sig({ volume24h: 1e12, liquidityUsd: 1 })))) check('every factor stays within 0 to 100', f >= 0 && f <= 100, String(f))

// ---------------------------------------------------------------- sizing

check('the entry score gets the smallest size', Math.abs(sizePct(POLICY.enterScore) - POLICY.minPositionPct) < 1e-9)
check('90 and up get the largest size', sizePct(90) === POLICY.maxPositionPct && sizePct(100) === POLICY.maxPositionPct)
check('a top score plans the full position cap', Math.abs(plannedSizeUsd(95, false, 250) - 250) < 1e-9)
check('a launch position plans its fixed share', Math.abs(plannedSizeUsd(80, true, 250) - (250 * POLICY.upOnlySizePct) / POLICY.maxPositionPct) < 1e-9)
const cap = { wanted: 200, openPositions: 2, deployedUsd: 300, idleUsd: 1_700, maxTotalUsd: 2_000, maxPositionUsd: 250, minPositionUsd: 10, native: 'ETH' }
check('within every limit: the wanted size', capacityFor(cap).size === 200)
check('never above the per-position cap', capacityFor({ ...cap, wanted: 900 }).size === 250)
check('never past the total cap', capacityFor({ ...cap, deployedUsd: 1_995 }).size === 0 && /cap reached/.test(capacityFor({ ...cap, deployedUsd: 1_995 }).why ?? ''))
check('the idle reserve is kept', capacityFor({ ...cap, idleUsd: 60 }).size === 0 && /reserve/.test(capacityFor({ ...cap, idleUsd: 60 }).why ?? ''))
check('room only for part: it takes the part', capacityFor({ ...cap, deployedUsd: 1_900 }).size === 100)
check('at the position count limit: nothing', capacityFor({ ...cap, openPositions: POLICY.maxPositions }).size === 0)

// ---------------------------------------------------------------- exits

const T = Date.UTC(2026, 11, 10)
const H = 3_600_000
const healthy: ExitIn = { rugged: false, priceEth: 1.1, entryPriceEth: 1, worthUsd: 105, depositedUsd: 100, poolAgeH: 48, score: 72, volume24hUsd: 50_000, openedAt: T - 24 * H, feesUsd: 5 }
check('a healthy position stays', exitReason(healthy, T) === null)
check('pulled launch liquidity: out', /Rug signal: launch/.test(exitReason({ ...healthy, rugged: true }, T) ?? ''))
check(`price ${POLICY.rugDropPct}% under entry: out`, /under entry/.test(exitReason({ ...healthy, priceEth: 1 - POLICY.rugDropPct / 100 }, T) ?? ''))
check('worth under the stop loss: out', /Stop loss/.test(exitReason({ ...healthy, worthUsd: 100 * (1 - POLICY.stopLossPct / 100) - 1 }, T) ?? ''))
check('just above the stop loss: stays', exitReason({ ...healthy, worthUsd: 100 * (1 - POLICY.stopLossPct / 100) + 1 }, T) === null)
check('score under the exit line after 6h: out', /Score fell/.test(exitReason({ ...healthy, score: POLICY.exitScore - 1 }, T) ?? ''))
check('a low score in the first 6h does not close it', exitReason({ ...healthy, score: POLICY.exitScore - 1, poolAgeH: 5 }, T) === null)
check('24h volume under the floor after a day: out', /24h volume/.test(exitReason({ ...healthy, volume24hUsd: POLICY.minVolume24h - 1 }, T) ?? ''))
check('fee yield under the floor after two days: out', /Fee yield/.test(exitReason({ ...healthy, openedAt: T - 3 * 24 * H, feesUsd: 0.1 }, T) ?? ''))
check('fee yield is not judged in the first two days', exitReason({ ...healthy, feesUsd: 0 }, T) === null)

// ---------------------------------------------------------------- buyback size

// a constant-product pool: x ETH, y tokens, 1% fee
const pool = (x: bigint, y: bigint) => async (dx: bigint) => {
  const inAfterFee = (dx * 99n) / 100n
  return (y * inAfterFee) / (x + inAfterFee)
}
const E = 10n ** 18n
const deep = await sizeForImpact(pool(1_000n * E, 1_000_000n * E), 1n * E, 100)
check('a buy that moves a deep pool under 1% goes in whole', deep.amountIn === 1n * E)
const shallow = await sizeForImpact(pool(10n * E, 10_000n * E), 2n * E, 100)
const impact = 1 - Number(shallow.out) / Number(((shallow.amountIn * 99n) / 100n) * 1000n)
check('a buy that would move a shallow pool ~17% is cut to under 1%', shallow.amountIn < 2n * E && impact <= 0.0101, `${Number(shallow.amountIn) / 1e18} ETH, ${(impact * 100).toFixed(2)}%`)

// ---------------------------------------------------------------- prop AMM profit to the burn

const book = (realizedUsd: number, vsHoldUsd: number, startedAt = 1) => ({ source: 'quoter' as const, startedAt, realizedUsd, vsHoldUsd })
check('prop AMM profit: the smaller of trade profit and the lead over holding is due', profitDue(book(5, 3)) === 3 && profitDue(book(2, 4)) === 2)
check('prop AMM profit: nothing while behind holding, whatever the trades made', profitDue(book(5, -1)) === 0)
check('prop AMM profit: a gain from the price alone is not due', profitDue(book(-0.5, 4)) === 0)
check('prop AMM profit: only what is past the earlier payouts is due', profitDue(book(5, 5), { startedAt: 1, usd: 3 }) === 2)
check('prop AMM profit: a loss after a payout is never paid out again', profitDue(book(2, 2), { startedAt: 1, usd: 3 }) === 0)
check('prop AMM profit: a new book counts from zero', profitDue(book(1, 1, 2), { startedAt: 1, usd: 3 }) === 1)
check('prop AMM profit: a broken number gives nothing', profitDue(book(NaN, 4)) === 0)

// ---------------------------------------------------------------- admin lockout, on a real server

const port = await new Promise<number>((resolve) => {
  const s = createServer().listen(0, () => {
    const p = (s.address() as { port: number }).port
    s.close(() => resolve(p))
  })
})
const TOKEN = 'unit-test-token-0123456789abcdef'
const server = spawn(process.execPath, ['--experimental-strip-types', '--disable-warning=ExperimentalWarning', join(import.meta.dirname, 'index.ts')], {
  env: { ...process.env, PORT: String(port), ADMIN_TOKEN: TOKEN, AGENT_DISABLED: 'true', POOL_FINDER: 'off', TRUST_PROXY: 'railway', DATA_DIR: mkdtempSync(join(tmpdir(), 'ratchet-unit-')), ANTHROPIC_API_KEY: '' },
  stdio: 'ignore',
})
try {
  const base = `http://127.0.0.1:${port}`
  for (let i = 0; i < 100; i++) {
    const up = await fetch(`${base}/api/health`).then(() => true, () => false)
    if (up) break
    await new Promise((r) => setTimeout(r, 100))
  }
  const adminCall = (token: string, body: object) =>
    fetch(`${base}/api/admin`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'x-real-ip': '198.51.100.1' }, body: JSON.stringify(body) })
  const codes: number[] = []
  for (let i = 0; i < 25; i++) codes.push((await adminCall('wrong-token-wrong-token', { action: 'pause' })).status)
  check('wrong tokens are refused, then slowed down', codes.slice(0, 20).every((c) => c === 401) && codes.slice(20).every((c) => c === 429), codes.join(' '))
  const good = await adminCall(TOKEN, { action: 'pause', chain: 'robinhood' })
  check('after 25 wrong tries from the same address, the right token still gets in', good.status !== 401 && good.status !== 429, `status ${good.status}`)
  const owner = await adminCall(TOKEN, { action: 'indexTerms', chain: 'robinhood', args: { send: true } })
  const ownerText = await owner.text()
  check('an owner action sent with the token alone is refused', owner.status === 400 && /second step/.test(ownerText), `status ${owner.status}`)
} finally {
  server.kill()
}

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed ? 1 : 0)
