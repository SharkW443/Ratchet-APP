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
import { assign, buildTrades, replayBook, verdictOf, type BookOpts, type PairView, type PoolTape, type Ref, type SpreadResult, type Trade } from './pools/propscout.ts'
import { DOLLAR, dollarExitReason, dollarWanted, funding, recentreDue, tokenShare, tokenUsd } from './agent/dollarRules.ts'
import { slimPick, toDollarFeed, toFeed, type DollarFeed } from './agent/pickFeed.ts'
import { pickTicks } from './agent/trader.ts'
import { bookFunding, planTrade, swapOut, watchVerdict } from './propamm/takerRules.ts'
import { checkRelayQuote, TREASURIES } from './agent/relay.ts'
import { RATCHET_POOL, reviewedPool } from '../src/lib/reviewedPools.ts'
import { basePrice, priceChange, toCandles } from './pools/candles.ts'
import { buyAmount, liquidityFor, liquidityInBand, minOutInBand, perUnit, rangeAbove, rangeAround, share1, sqrtAtTick, token1InBand } from '../src/lib/lpMath.ts'
import { allowed, approvalKey, BOOK, brakeOf, breakdown, entryCostBps, maxEntryCostBps, maxExitCostBps, centredTicks, collectDue, g2, gate, killReason, lpFeePips, net7d, oneSidedTicks, pauseDue, profitBook as ownProfitBook, realVolume, recentreCostOk, recentreDue as ownRecentreDue, reenterOk, sizeFor, stopReason, v4SwapFee, volumeFloorUsd, volumeOk, widthOf, type Approval, type Entry, type Marks, type SizeIn } from './ownlp/rules.ts'
import { DEFAULT_ENTRIES, keepsOtherCoin } from './ownlp/entries.ts'
import { sqrtPriceX96Of } from './ownlp/venues.ts'
import { perDay, run as replayRun } from './pools/strategy.ts'
import { outOfRangeSince } from './pools/fleet.ts'

let passed = 0
let failed = 0
function check(label: string, ok: boolean, detail = '') {
  if (ok) passed++
  else failed++
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}${detail ? ` (${detail})` : ''}`)
}

// ---------------------------------------------------------------- prop AMM scouts (paper replay)

{
  // one pool, price 100 (sqrt 10), then a sale of the base token that moves the price 20 bp at a 30 bp fee
  const L = 1e6
  const a0 = L * (1 / 9.99 - 1 / 10)
  const in0 = a0 / (1 - 0.003)
  const tape: PoolTape = { series: { t: [1000, 1060], s: [10, 9.99], L: [L, L], f0: [0, in0 - a0], f1: [0, 0] }, d0: 18, d1: 18, baseIs0: true, weight: 1000, feeBp: 30, depthQ: 1e9 }
  const { trades, endFair } = buildTrades([tape])
  const x = trades[0]
  check('a swap is read back from the pool: a sale of the base token', trades.length === 1 && !x.buyBase && Math.abs(x.sizeQ / ((in0 / 1e18) * 100) - 1) < 1e-9)
  check('what the trader paid: the fee plus about half the price move', Math.abs(x.paidBp - 39.96) < 0.1, `${x.paidBp.toFixed(2)} bp`)
  check('the fair price follows the pool after the swap', Math.abs(endFair - 99.8001) < 1e-6)
  // a cheap deep pool and a dear one beside it, both at price 100: a swap in the dear one did not choose by price
  const cheap: PoolTape = { series: { t: [900, 1000, 1060], s: [10, 10, 9.99], L: [L, L, L], f0: [0, 0, in0 * 0.0001], f1: [0, 0, 0] }, d0: 18, d1: 18, baseIs0: true, weight: 1e6, feeBp: 1, depthQ: 1e9 }
  const dear: PoolTape = { ...tape, series: { ...tape.series, t: [950, 1030] }, weight: 10, feeBp: 30 }
  const both = buildTrades([cheap, dear]).trades
  check('a swap in the cheapest pool chose by price; one in a dearer pool beside it did not', both.length === 2 && both.find((x) => x.t === 1060)?.routed === true && both.find((x) => x.t === 1030)?.routed === false, JSON.stringify(both.map((x) => [x.t, x.routed])))

  // an outside price at half the chain's: the standing basis (2) carries it back to the chain's level
  const viaOutside = buildTrades([tape], () => 50)
  check('with an outside price, fair is that price times the chain\'s standing basis', Math.abs(viaOutside.trades[0].fair / 100 - 1) < 1e-9 && Math.abs(viaOutside.endFair / 100 - 1) < 1e-9, `${viaOutside.trades[0]?.fair}`)
  const flat = (paidBp: number, n = 100, size = 10, routed = true): Trade[] => Array.from({ length: n }, (_, i) => ({ t: i * 60, buyBase: i % 2 === 0, sizeQ: size, paidBp, fair: 100, quoteFair: 100, routed }))
  const o: BookOpts = { spreadBp: 10, capitalQ: 1000, edgeBp: 1, minFillQ: 1 }
  const wins = replayBook(flat(30), 100, o)
  check('where traders pay 30 bp, a 10 bp quote wins every swap', wins.fills === 100 && Math.abs(wins.spreadQ / (100 * 10 * 0.001) - 1) < 0.05, `${wins.fills} fills, ${wins.spreadQ.toFixed(4)}`)
  check('and on a flat price it keeps the spread', Math.abs(wins.pnlQ - wins.spreadQ) < 0.01, `${wins.pnlQ.toFixed(4)} vs ${wins.spreadQ.toFixed(4)}`)
  check('where traders pay 2 bp, a 10 bp quote wins nothing', replayBook(flat(2), 100, o).fills === 0)
  const big = replayBook([{ t: 0, buyBase: true, sizeQ: 5000, paidBp: 50, fair: 100, quoteFair: 100, routed: true }, { t: 60, buyBase: true, sizeQ: 5000, paidBp: 50, fair: 100, quoteFair: 100, routed: true }], 100, o)
  check('a fill is never bigger than the coins the book holds', big.wonQ <= 500 + 1e-9 && big.fills === 1, `${big.wonQ}`)
  check('flow tied to one pool never comes to us, however much it pays', replayBook(flat(80, 100, 10, false), 100, o).fills === 0)
  // the price jumped 1% in the seconds before the trade: our quote on chain is still the old one
  const stale = replayBook([{ t: 0, buyBase: true, sizeQ: 50, paidBp: 10, fair: 101, quoteFair: 100, routed: true }], 101, o)
  check('a quote left behind by a jump is picked off, at a loss', stale.fills === 1 && stale.spreadQ < 0 && stale.pnlQ < 0, `${stale.spreadQ.toFixed(3)}`)
  // every buyer is right: the price rises 1% after each run of buys
  const toxic: Trade[] = Array.from({ length: 20 }, (_, i) => ({ t: i * 60, buyBase: true, sizeQ: 20, paidBp: 30, fair: 100 * 1.01 ** i, quoteFair: 100 * 1.01 ** i, routed: true }))
  const hurt = replayBook(toxic, 100 * 1.01 ** 20, o)
  check('a book that only sells before the price rises loses against holding', hurt.pnlQ < 0 && hurt.spreadQ > 0, `${hurt.pnlQ.toFixed(2)}`)

  const stock = { kind: 'stock' as const, source: 'MU' }
  const usd = { kind: 'stable' as const, source: 'USDG' }
  const replay = (later: number, fills = 100) => {
    const r: SpreadResult = { spreadBp: 10, fillsDay: fills, wonUsdDay: 1000, sharePct: 20, spreadUsdDay: 1, pnlUsdDay: later }
    return { days: 2, trades: 1000, volumeUsdDay: 10_000, paidBp: 30, routedPct: 80, routedPaidBp: 30, priced: 'outside' as const, chosen: r, later: r, whole: [r] }
  }
  check('no outside price: skipped', verdictOf({ ref: { kind: 'none', base: { kind: 'none', source: '' }, quote: usd }, replay: replay(5) }).verdict === 'skip')
  check('profitable on the half it was not tuned on: open', verdictOf({ ref: { kind: 'stock', base: stock, quote: usd }, replay: replay(5) }).verdict === 'open')
  check('a loss on that half: not opened', verdictOf({ ref: { kind: 'stock', base: stock, quote: usd }, replay: replay(-1) }).verdict !== 'open')
  const pv = (pair: string, base: Ref, later: number): PairView => ({ pair, base: { address: pair, symbol: pair }, quote: { address: 'q', symbol: 'USDG' }, ref: { kind: base.kind, base, quote: usd }, pools: [], volume24hUsd: 1, swaps24h: 1, replay: replay(later), verdict: 'open', reasons: [], scout: null })
  const picks = assign([pv('ETH/USDG', { kind: 'crypto', source: 'ETHUSDT' }, 2), pv('MU/USDG', stock, 9), pv('TSLA/USDG', stock, 3), pv('CRCL/USDG', stock, 4)])
  check('each scout takes the best pairs its mandate allows', picks.stocks.join() === 'MU/USDG,CRCL/USDG' && picks.crypto.join() === 'ETH/USDG' && picks.hunter.join() === 'TSLA/USDG', JSON.stringify(picks))
}

// ---------------------------------------------------------------- dollar picks (pools with no native coin)

{
  const sqrtOf = (raw: number) => BigInt(Math.round(Math.sqrt(raw) * 2 ** 96))
  const tickOf = (raw: number) => Math.floor(Math.log(raw) / Math.log(1.0001))
  // SPY (18 decimals) is currency0, USDG (6) currency1: raw USDG per raw SPY at $703
  const spy = { tokenIs0: true, decimals: 18, stableDecimals: 6 }
  const raw = 703 * 1e6 / 1e18
  check('dollar picks: a token\'s dollar price read from a pool where it is currency0', Math.abs(tokenUsd(sqrtOf(raw), spy) / 703 - 1) < 1e-9, tokenUsd(sqrtOf(raw), spy).toFixed(4))
  // a $2 token (18 decimals) as currency1 with the stablecoin (6) as currency0
  const tok1 = { tokenIs0: false, decimals: 18, stableDecimals: 6 }
  check('...and where it is currency1', Math.abs(tokenUsd(sqrtOf(0.5 * 1e18 / 1e6), tok1) / 2 - 1) < 1e-9, tokenUsd(sqrtOf(0.5 * 1e18 / 1e6), tok1).toFixed(6))
  const t = tickOf(raw)
  const [lo, hi] = pickTicks(t, 1, 0.01)
  const mid = tokenShare(sqrtOf(raw), lo, hi, spy)
  check('a ±1% range around the price holds about half its value in the token', Math.abs(mid - 0.5) < 0.01, mid.toFixed(4))
  check('below the range it is all token, above it all dollars', tokenShare(sqrtOf(raw * 0.98), lo, hi, spy) > 0.999 && tokenShare(sqrtOf(raw * 1.02), lo, hi, spy) < 0.001)
  const [lo1, hi1] = pickTicks(tickOf(0.5e12), 1, 0.01)
  check('the same holds with the token as currency1 (a higher token price is a lower tick)', tokenShare(sqrtOf(0.5e12 * 1.02), lo1, hi1, tok1) > 0.999 && tokenShare(sqrtOf(0.5e12 * 0.98), lo1, hi1, tok1) < 0.001)

  const base = { native: 'ETH', stableUsd: 147.65, nativeUsd: 176, equityUsd: 323.65, keepNativePct: 30, gasUsd: 6, maxUsd: 250, minUsd: DOLLAR.minUsd }
  const f1 = funding(base)
  check('funding: the dollars first, then the native coin above the 30% kept in it', Math.abs(f1.size - (147.65 + 176 - 0.3 * 323.65)) < 1e-9 && Math.abs(f1.fromStable - 147.65) < 1e-9 && Math.abs(f1.fromNative - (176 - 0.3 * 323.65)) < 1e-9, `$${f1.size.toFixed(2)}: $${f1.fromStable.toFixed(2)} + $${f1.fromNative.toFixed(2)}`)
  const f2 = funding({ ...base, maxUsd: 100 })
  check('funding: capped, from the dollars alone when they are enough', f2.size === 100 && f2.fromStable === 100 && f2.fromNative === 0)
  const f3 = funding({ ...base, stableUsd: 5, nativeUsd: 20, equityUsd: 25 })
  check('funding: nothing under the smallest position, with the reason', f3.size === 0 && /smallest position/.test(f3.why), f3.why)
  const f4 = funding({ ...base, stableUsd: 0, nativeUsd: 30, equityUsd: 30, gasUsd: 12 })
  check('funding: the gas floor holds when it is above the share kept', f4.size === 0 || f4.fromNative <= 30 - 12)

  const H = 3_600_000
  const spec = (rebalanceAfterSec: number | null) => ({ id: 'x', label: 'x', width: 0.01, rebalanceAfterSec })
  const now = 100 * H
  check('re-centre: a rule of 15 min waits 15 min out of range', !recentreDue({ spec: spec(900), rangeAt: 0, outSince: now - 10 * 60_000 }, now) && recentreDue({ spec: spec(900), rangeAt: 0, outSince: now - 16 * 60_000 }, now))
  check('re-centre: none while in range', !recentreDue({ spec: spec(900), rangeAt: 0 }, now) && !recentreDue({ spec: spec(null), rangeAt: 0 }, now))
  check('re-centre: "never rebalanced" waits for a day-old range out of the price an hour', !recentreDue({ spec: spec(null), rangeAt: now - 23 * H, outSince: now - 2 * H }, now) && !recentreDue({ spec: spec(null), rangeAt: now - 25 * H, outSince: now - 30 * 60_000 }, now) && recentreDue({ spec: spec(null), rangeAt: now - 25 * H, outSince: now - 2 * H }, now))

  const feed = (o: Partial<DollarFeed>): DollarFeed => ({ pair: 'SPY/USDG', poolId: '0x01', key: { currency0: '0x01', currency1: '0x02', fee: 100, tickSpacing: 1, hooks: '0x0000000000000000000000000000000000000000' }, token: '0x01', symbol: 'SPY', decimals: 18, stableDecimals: 6, tokenIs0: true, verdict: 'provide', confidence: 'high', spec: spec(null), score: 0.13, edgePct: 0.21, beatHold: 21, days: 25, computedAt: 0, ...o })
  check('a dollar pick qualifies like the agent\'s picks: provide, high confidence, a range, a positive score', dollarWanted(feed({})) && !dollarWanted(feed({ confidence: 'medium' })) && !dollarWanted(feed({ spec: { ...spec(null), width: null } })) && !dollarWanted(feed({ score: 0 })) && !dollarWanted(feed({ verdict: 'thin' })))
  check('exit: the pick turns to avoid', /no longer beats holding/.test(dollarExitReason({ worthUsd: 100, depositUsd: 100, feed: feed({ verdict: 'avoid' }) }) ?? ''))
  check('exit: 10% under the dollars put in, and not before', /Stop loss/.test(dollarExitReason({ worthUsd: 89, depositUsd: 100 }) ?? '') && dollarExitReason({ worthUsd: 91, depositUsd: 100, feed: feed({}) }) === null)

  // the pool finder's pick, as the site serves it
  const tokenInfo = (address: string, symbol: string, decimals: number) => ({ address, symbol, name: symbol, decimals, usd: 1 })
  const USDG = '0x5fc5360d0400a0fd4f2af552add042d716f1d168'
  const pick = (token0: object, token1: object, extra: object = {}) => ({ status: 'ready', pair: 'X', pool: { id: '0xab', kind: 'v4', dynamic: false, hooks: null, fee: 100, tickSpacing: 1, token0, token1, volume24hUsd: 1, ...extra }, answer: { computedAt: 5, report: { verdict: 'provide', confidence: 'high', best: { spec: spec(null), score: 0.13, windows: { n: 25, beatHold: 21, medianVsHoldPct: 0.21 } } }, series: [1, 2, 3] } })
  const spyPick = pick(tokenInfo('0x117cc2133c37b721f49de2a7a74833232b3b4c0c', 'SPY', 18), tokenInfo(USDG, 'USDG', 6))
  const d = toDollarFeed(spyPick, '0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168')
  check('SPY/USDG is read as a dollar pick, SPY as currency0', !!d && d.tokenIs0 && d.symbol === 'SPY' && d.decimals === 18 && d.stableDecimals === 6 && d.beatHold === 21 && d.key.hooks === '0x0000000000000000000000000000000000000000')
  check('...and the agent\'s own feed leaves it out (no native coin)', toFeed(spyPick) === undefined)
  const ethPick = pick(tokenInfo('0x0000000000000000000000000000000000000000', 'ETH', 18), tokenInfo(USDG, 'USDG', 6))
  check('a pool with the native coin is not a dollar pick (the agent holds it)', toDollarFeed(ethPick, USDG) === undefined && !!toFeed(ethPick))
  check('nor one with a hook, a dynamic fee, or no stablecoin', toDollarFeed(pick(tokenInfo('0x01', 'A', 18), tokenInfo(USDG, 'USDG', 6), { hooks: '0x0000000000000000000000000000000000000abc' }), USDG) === undefined && toDollarFeed(pick(tokenInfo('0x01', 'A', 18), tokenInfo(USDG, 'USDG', 6), { dynamic: true }), USDG) === undefined && toDollarFeed(pick(tokenInfo('0x01', 'A', 18), tokenInfo('0x02', 'B', 18)), USDG) === undefined)
  const slim = slimPick(spyPick)
  check('the slim pick the hub sends reads the same, without the replay\'s tables', JSON.stringify(toDollarFeed(slim!, USDG)) === JSON.stringify(d) && !('series' in (slim!.answer as object)))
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
// a fresh token is sized on the treasury's real value, not on the dollar caps (the ONCURB case:
// a launch planned at $78 on a $355 treasury took 22% of it, 44% of its idle coin)
{
  const small = { ...cap, wanted: plannedSizeUsd(80, true, 250), idleUsd: 180, deployedUsd: 0, minPositionUsd: 10, kind: 'newPool' as const, equityUsd: 355, newPoolDeployedUsd: 0 }
  check('new pool: at most 10% of the whole treasury each', Math.abs(capacityFor(small).size - 35.5) < 1e-9)
  check('new pool: all of them together at most 30%', Math.abs(capacityFor({ ...small, newPoolDeployedUsd: 80 }).size - 26.5) < 1e-9)
  const full = capacityFor({ ...small, newPoolDeployedUsd: 100 })
  check('new pool: no room under the 30% means no entry, with the reason', full.size === 0 && /30% of the treasury/.test(full.why ?? ''))
  const tiny = capacityFor({ ...small, equityUsd: 60, minPositionUsd: 20 })
  check('new pool: 10% under the minimum means no entry', tiny.size === 0 && /under the \$20 minimum/.test(tiny.why ?? ''))
  check('new pool on a big treasury: the dollar caps still bind', capacityFor({ ...cap, kind: 'newPool', equityUsd: 100_000 }).size === 200)
  check('a pick is not held to the new-pool caps', capacityFor({ ...small, kind: 'pick', wanted: 250 }).size === Math.min(250, 180 - 180 * 0.15))
}

// ---------------------------------------------------------------- pool arbitrage (taker)
{
  // ETH at $1,450 in a USDG pool (6 decimals), about $1,000 of depth per 10 bp; fee 0.05%, edge 5 bp
  const fair = 1450
  const sAt = (px: number) => Math.sqrt((px * 1e6) / 1e18)
  const L = 5e16
  const base = { L, fair, fee: 0.0005, edge: 0.0005, native: 1e18, stable: 1_000e6, maxUsd: 25, gasUsd: 0.006, stableDec: 6 }
  const sell = planTrade({ ...base, side: 'sell', s0: sAt(fair * 1.0015) })
  check('taker: a pool 15 bp over fair is sold into, up to the trade cap', !!sell && Math.abs(sell.inUsd - 25) < 0.01 && sell.expected > 0, sell ? `$${sell.inUsd.toFixed(2)} in, +$${sell.expected.toFixed(4)}` : 'no trade')
  check('taker: its floor keeps it at fair after gas, and it fills on the state it saw', !!sell && Math.abs(sell.minOut - (sell.inUsd + base.gasUsd) * 1e6) < 1 && swapOut('sell', sell.amountIn, sAt(fair * 1.0015), L, base.fee) >= sell.minOut)
  check('taker: if the gap closed before it landed, the floor makes it revert', !!sell && swapOut('sell', sell.amountIn, sAt(fair * 1.0003), L, base.fee) < sell.minOut)
  check('taker: inside fee + edge it does nothing', planTrade({ ...base, side: 'sell', s0: sAt(fair * 1.0008) }) === null && planTrade({ ...base, side: 'buy', s0: sAt(fair * 0.9992) }) === null)
  const buy = planTrade({ ...base, side: 'buy', s0: sAt(fair * 0.998), stable: 12e6 })
  check('taker: a pool under fair is bought from, within the dollars it holds', !!buy && Math.abs(buy.inUsd - 12) < 1e-6 && buy.expected > 0)
  const t0 = 1_000_000
  const rec = (x: Partial<{ fills: number; reverts: number; netUsd: number }>) => ({ startedAt: t0, fills: 8, reverts: 3, netUsd: 0.12, ...x })
  const at = (min: number) => t0 + min * 60_000
  check('taker watch: not before its time', !watchVerdict(rec({}), at(59), 60, 5).live)
  check('taker watch: passes with enough fills, more fills than reverts and a profit', watchVerdict(rec({}), at(61), 60, 5).live)
  check('taker watch: too few fills stay in watch', !watchVerdict(rec({ fills: 4 }), at(120), 60, 5).live)
  check('taker watch: more reverts than fills stay in watch', !watchVerdict(rec({ reverts: 9 }), at(120), 60, 5).live)
  check('taker watch: no profit after gas stays in watch', !watchVerdict(rec({ netUsd: -0.01 }), at(120), 60, 5).live)
  check('taker book: its capital, within the free coin, at least $10', bookFunding(60, 97) === 60 && bookFunding(60, 40) === 40 && bookFunding(60, 9) === null)
}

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

// ---------------------------------------------------------------- fee bridge (Relay) quote checks
{
  const from = TREASURIES.elysium.address
  const to = TREASURIES.robinhood.address
  const want = { from, to, fromChainId: 99901, value: 17591537900805720n }
  const rid = '0x' + '17'.repeat(32)
  const quote = (o: { from?: string; recipient?: string; value?: string; chainId?: number; outUsd?: string; steps?: number; kind?: string } = {}) => ({
    steps: Array.from({ length: o.steps ?? 1 }, () => ({ id: 'deposit', kind: o.kind ?? 'transaction', requestId: rid, items: [{ data: { from: o.from ?? from, to: '0x0729e2a4716d9f7dd17858d5d504426d228697f7', data: '0xcd6e13f7', value: o.value ?? '17591537900805720', chainId: o.chainId ?? 99901 } }] })),
    details: { sender: o.from ?? from, recipient: o.recipient ?? to, currencyIn: { amount: '17591537900805720', amountUsd: '1.036' }, currencyOut: { amount: '699007837698880', amountUsd: o.outUsd ?? '1.008' } },
  })
  const ok = checkRelayQuote(quote(), want)
  check('bridge: a quote paying our other treasury is accepted', ok.value === want.value && ok.outWei === 699007837698880n && ok.requestId === rid, `fee $${ok.feeUsd.toFixed(3)}`)
  const refused = (label: string, q: ReturnType<typeof quote>) => {
    let msg = ''
    try { checkRelayQuote(q, want) } catch (e) { msg = (e as Error).message }
    check(`bridge: refused when ${label}`, msg !== '', msg)
  }
  refused('it pays someone else', quote({ recipient: '0x000000000000000000000000000000000000dEaD' }))
  refused('the deposit is from another address', quote({ from: '0x000000000000000000000000000000000000bEEF' }))
  refused('it sends a different amount', quote({ value: '27591537900805720' }))
  refused('it runs on another chain', quote({ chainId: 4663 }))
  refused('more than 10% is lost', quote({ outUsd: '0.90' }))
  refused('it needs more than one step', quote({ steps: 2 }))
  refused('the step is a signature, not a transaction', quote({ kind: 'signature' }))
  check('bridge: the destination is hard-coded to the treasuries', TREASURIES.robinhood.address === '0x0fc06eAC1eA156A56d3018bf59b6a408e9642844' && TREASURIES.elysium.chainId === 99901)
}

// ---------------------------------------------------------------- wallet deposits into a pool with a hook

{
  const R = RATCHET_POOL
  check('the $RATCHET pool is allowed with its own hook', reviewedPool('robinhood', R.id, R.hooks)?.id === R.id)
  check('the allowlist ignores letter case', !!reviewedPool('robinhood', R.id.toUpperCase().replace('0X', '0x'), '0x34ac8C4E6CA3D5B70A5321b648D0Db9451C060Cc'))
  check('the same launchpad hook on another pool is not allowed', !reviewedPool('robinhood', '0x' + '1'.repeat(64), R.hooks))
  check('the $RATCHET pool id with another hook is not allowed', !reviewedPool('robinhood', R.id, '0x' + '2'.repeat(40)))
  check('no hook, or another chain, is not a reviewed pool', !reviewedPool('robinhood', R.id, null) && !reviewedPool('elysium', R.id, R.hooks))
}

{
  // a WETH/TOKEN pool (token1 charted), both 18 decimals, ETH at $2,000: sqrt price 1000 means
  // 1e6 TOKEN per WETH, so $0.002 a TOKEN
  const o = { d0: 18, d1: 18, baseIs1: true }
  check('candles: the token is priced in dollars through the quote token', Math.abs(basePrice(1000, o, 2000) - 0.002) < 1e-12)
  check('candles: a higher pool price (more tokens per ETH) is a lower token price', basePrice(1100, o, 2000) < basePrice(1000, o, 2000))
  const H = 3600
  const t0 = 1_800_000_000 - (1_800_000_000 % H)
  // three swaps in the first hour, one in the third; the second swap paid 0.01 WETH in (fee 3%)
  const x = { t: [t0 + 10, t0 + 20, t0 + 30, t0 + 2 * H + 5], s: [1000, 990, 1010, 1000], L: [1, 1, 1, 1], f0: [0, 0.01e18 * 0.03, 0, 0], f1: [0, 0, 0, 0] }
  const c = toCandles(x, { ...o, feePpm: 30_000, interval: H, quoteUsd: () => 2000 })
  const p = (s: number) => basePrice(s, o, 2000)
  check('candles: one bucket per hour that traded', c.length === 2 && c[0].t === t0 * 1000 && c[1].t === (t0 + 2 * H) * 1000, JSON.stringify(c.map((k) => k.t)))
  check('candles: open, high, low and close of a bucket', c[0].o === p(1000) && c[0].h === p(990) && c[0].l === p(1010) && c[0].c === p(1010) && c[0].n === 3)
  check('candles: a bucket opens at the previous close', c[1].o === c[0].c)
  check('candles: volume is what was paid in, in dollars', Math.abs(c[0].v - 20) < 1e-9, `${c[0].v}`)
  check('candles: swaps before the window only set the first open', toCandles(x, { ...o, feePpm: 30_000, interval: H, quoteUsd: () => 2000, from: t0 + 2 * H })[0].o === p(1010))
  check('candles: no dollar price, no candle', toCandles(x, { ...o, feePpm: 30_000, interval: H, quoteUsd: () => null }).length === 0)
  // the 24-hour change comes from the swaps, not from any bucket size
  const ch = priceChange(x, { ...o, quoteUsd: () => 2000 }, t0 + 25)
  check('24h change: from the last swap at or before the cut to the latest', !!ch && ch.from === p(990) && ch.to === p(1000) && Math.abs(ch.pct - (p(1000) / p(990) - 1)) < 1e-12 && !ch.since)
  const young = priceChange(x, { ...o, quoteUsd: () => 2000 }, t0)
  check('24h change: a pool younger than the window counts from its first swap', !!young && young.from === p(1000) && young.since)
}

{
  // the deposit planner's arithmetic (src/lib/lpMath.ts)
  const tick = 176_304
  const [lo, hi] = rangeAround(tick, 200, 0.3)
  check('a ±30% range sits on the tick spacing around the price', lo % 200 === 0 && hi % 200 === 0 && lo < tick && tick < hi && Math.abs(Math.exp((hi - lo) * Math.log(1.0001) / 2) - 1.3) < 0.03)
  const [alo, ahi] = rangeAbove(tick, 200, 0.3)
  const s = sqrtAtTick(tick)
  check('the ETH-only range sits wholly above the price and holds no token', alo > tick && ahi > alo && share1(s, sqrtAtTick(alo), sqrtAtTick(ahi)) === 0)
  check('a range below the price holds only the token', share1(s, sqrtAtTick(lo - 4000), sqrtAtTick(lo)) === 1)
  const sh = share1(s, sqrtAtTick(lo), sqrtAtTick(hi))
  check('a range around the price holds both coins', sh > 0.3 && sh < 0.7, `${sh}`)
  const b = buyAmount(1, sh, 0.04)
  // after the buy, the token's value over the deposit is the range's share
  check('the buy leaves the coins in the range’s mix', Math.abs((b * 0.96) / (b * 0.96 + 1 - b) - sh) < 1e-9)
  check('a wallet that holds enough of the token buys none', buyAmount(1, sh, 0.04, 5) === 0)
  check('holding some of the token buys less', buyAmount(1, sh, 0.04, 0.2) < b && buyAmount(1, sh, 0.04, 0.2) > 0)
  const [u0, u1] = perUnit(s, sqrtAtTick(lo), sqrtAtTick(hi))
  const L = liquidityFor(s, sqrtAtTick(lo), sqrtAtTick(hi), 1e18, 1e24)
  check('liquidity for two amounts never needs more than either', L * u0 <= 1e18 * (1 + 1e-12) && L * u1 <= 1e24 * (1 + 1e-12) && (Math.abs(L * u0 - 1e18) < 1e6 || Math.abs(L * u1 - 1e24) < 1e12))

  // a deposit sized with room for the price to move fits anywhere within that move, and not far beyond
  const sa = sqrtAtTick(lo)
  const sb = sqrtAtTick(hi)
  const a0 = 1e18 * u0
  const a1 = 1e18 * u1
  const Lb = liquidityInBand(s, sa, sb, a0, a1, 0.01)
  const fits = (move: number) => {
    const [x0, x1] = perUnit(s * Math.sqrt(1 + move), sa, sb)
    return Lb * x0 <= a0 * (1 + 1e-12) && Lb * x1 <= a1 * (1 + 1e-12)
  }
  check('band: the deposit fits a 1% move either way', fits(0.01) && fits(-0.0099) && fits(0))
  check('band: in a ±30% range, 1% of room keeps about 4% of each side out', Lb / 1e18 > 0.95 && Lb / 1e18 < 0.97, `${Lb / 1e18}`)
  check('band: a range that holds no token now needs none on offer (ETH only)', liquidityInBand(s, sqrtAtTick(alo), sqrtAtTick(ahi), 1e18, 0, 0.01) > 0)
  check('band: what to approve covers the band', token1InBand(Lb, s, sa, sb, 0.01) >= Lb * u1 && token1InBand(Lb, s, sa, sb, 0.01) <= a1 * (1 + 1e-12))
  // a withdrawal's minimums hold anywhere within the band, and fail beyond it
  const [m0, m1] = minOutInBand(1e18, s, sa, sb, 0.02)
  const pays = (move: number) => {
    const [x0, x1] = perUnit(s * Math.sqrt(1 + move), sa, sb)
    return 1e18 * x0 >= m0 * (1 - 1e-12) && 1e18 * x1 >= m1 * (1 - 1e-12)
  }
  check('withdraw: any move within 2% either way passes the minimums', pays(0.02) && pays(-0.0196) && pays(0.005) && pays(-0.005))
  check('withdraw: a 4% move fails them (a sandwich)', !pays(0.04) && !pays(-0.04))
  check('withdraw: the minimums sit under what the range holds now', m0 < 1e18 * u0 && m1 < 1e18 * u1 && m0 > 0.9 * 1e18 * u0 && m1 > 0.9 * 1e18 * u1)
}

// ---------------------------------------------------------------- Phase 1: agent-managed own liquidity (server/ownlp/rules.ts)

{
  const pltr = DEFAULT_ENTRIES.find((e) => e.id === 'rh-usdg-pltr')!
  const ant = DEFAULT_ENTRIES.find((e) => e.id === 'rh-usdg-ant')!
  const ethRatchet = DEFAULT_ENTRIES.find((e) => e.id === 'rh-eth-ratchet-new')!
  check('own liquidity: the plan\'s two pairs and the two $RATCHET pools to create are the entries', !!pltr && !!ant && !!ethRatchet && !!DEFAULT_ENTRIES.find((e) => e.id === 'rh-ratchet-usdg-new'))
  check('own liquidity: PLTR $150 at ±600 ticks in the v4 1% pool, ANT $100 at ±975 in the 0.25% pool, paper only', pltr.capUsd === 150 && pltr.halfTicks === 600 && pltr.pool.fee === 10_000 && ant.capUsd === 100 && ant.halfTicks === 975 && ant.pool.fee === 2_500 && ant.paperOnly === true && !pltr.paperOnly)
  check('own liquidity: every entry is a hookless pool', DEFAULT_ENTRIES.every((e) => /^0x0{40}$/i.test(e.pool.hooks ?? '0x0000000000000000000000000000000000000000')))
  check('own liquidity: $RATCHET pools are only ever created, and never sell $RATCHET', DEFAULT_ENTRIES.filter((e) => e.category === 'ratchet').every((e) => !!e.create && keepsOtherCoin(e)) && !keepsOtherCoin(pltr))

  // owner-action gating
  const ok = (a: Approval | undefined, e: Entry): Approval => a ?? { key: approvalKey(e), at: 0, capUsd: e.capUsd, halfTicks: e.halfTicks, create: !!e.create, live: !e.paperOnly }
  const g = (x: Partial<Parameters<typeof gate>[0]>) => gate({ action: 'open', mode: 'live', entry: pltr, agentLive: true, ...x })
  check('own liquidity: opening without an approval is refused', !g({ approval: undefined }).ok && /not approved/.test(g({ approval: undefined }).why ?? ''))
  check('own liquidity: opening with an approval is live', g({ approval: ok(undefined, pltr) }).ok && g({ approval: ok(undefined, pltr) }).live)
  check('own liquidity: an approval of another capital or range is refused', !g({ approval: { ...ok(undefined, pltr), key: approvalKey({ ...pltr, capUsd: 300 }) } }).ok && approvalKey(pltr) !== approvalKey({ ...pltr, halfTicks: 800 }))
  check('own liquidity: live is refused in paper mode', !g({ mode: 'paper', wantLive: true, approval: ok(undefined, pltr) }).ok)
  check('own liquidity: paper mode opens on paper only', g({ mode: 'paper' }).ok && !g({ mode: 'paper' }).live)
  check('own liquidity: off refuses opening', !g({ mode: 'off', approval: ok(undefined, pltr) }).ok)
  check('own liquidity: live is refused while the agent is not live', !g({ agentLive: false, approval: ok(undefined, pltr) }).ok)
  check('own liquidity: a paper-only entry approved without lifting it stays off live', !g({ entry: ant, approval: ok(undefined, ant) }).ok && g({ entry: ant, approval: { ...ok(undefined, ant), live: true } }).ok)
  check('own liquidity: creating a pool needs an approval that covers creating it', !gate({ action: 'createPool', mode: 'live', entry: ethRatchet, agentLive: true, approval: { ...ok(undefined, ethRatchet), create: false } }).ok && gate({ action: 'createPool', mode: 'live', entry: ethRatchet, agentLive: true, approval: ok(undefined, ethRatchet) }).ok)
  for (const mode of ['off', 'paper', 'live'] as const) {
    check(`own liquidity: close is always allowed (${mode})`, gate({ action: 'close', mode, agentLive: false }).ok)
    check(`own liquidity: pause is always allowed (${mode})`, gate({ action: 'pause', mode, agentLive: false }).ok)
  }
  for (const a of ['ownLpApprove', 'ownLpOpen', 'ownLpCreatePool', 'ownLpResume']) check(`own liquidity: ${a} is an owner action (second key)`, OWNER_ACTIONS.has(a) && adminRefusal(a, { send: true }, false) !== null)
  for (const a of ['ownLpClose', 'ownLpPause', 'ownLpStatus', 'ownLpPlan']) check(`own liquidity: ${a} needs only the token`, adminRefusal(a, { send: true }, false) === null)

  // sizing
  const base: SizeIn = { treasuryUsd: 1_000, freeUsd: Infinity, deployed: { totalUsd: 0, stockUsd: 0, elysiumUsd: 0 }, inRangeDepthUsd: 1e9, bookAgeDays: 0 }
  check('own liquidity: size is the entry\'s capital when every cap allows it', sizeFor(pltr, base).size === 150)
  check('own liquidity: at most 25% of the treasury in one pool', sizeFor(pltr, { ...base, treasuryUsd: 400 }).size === 100)
  check('own liquidity: at most 1% of the pool\'s in-range liquidity', Math.abs(sizeFor(pltr, { ...base, inRangeDepthUsd: 5_000 }).size - 5_000 / 99) < 1e-9 && sizeFor(pltr, { ...base, inRangeDepthUsd: 1_000 }).size === 0)
  check('own liquidity: stock tokens at most 40% of the treasury', sizeFor(pltr, { ...base, deployed: { totalUsd: 390, stockUsd: 390, elysiumUsd: 0 } }).size === 0 && /stockTokens|total/.test(sizeFor(pltr, { ...base, deployed: { totalUsd: 390, stockUsd: 390, elysiumUsd: 0 } }).why ?? ''))
  check('own liquidity: all of Phase 1 at most 50% for the first 14 days', sizeFor(pltr, { ...base, deployed: { totalUsd: 470, stockUsd: 0, elysiumUsd: 0 } }).size === 30 && sizeFor(pltr, { ...base, bookAgeDays: 20, laterTotalPct: 80, deployed: { totalUsd: 470, stockUsd: 0, elysiumUsd: 0 } }).size === 150)
  check('own liquidity: Elysium at most 10% of the treasury', sizeFor({ ...pltr, chain: 'elysium', category: 'crypto' }, base).size === 100)
  check('own liquidity: nothing under $20', sizeFor(pltr, { ...base, freeUsd: 19 }).size === 0)

  // G2
  const g2in = { positionUsd: 150, feeUsdPerDayInRange: 1.2, dailyVolPct: 3, halfTicks: 600, gasUsd: 0.01, swapShare: 0, swapFee: 3000, impactBps: 5, k: 2 }
  const good = g2(g2in)
  check('own liquidity: G2 passes when the fees expected, less LVR, beat twice the cost', good.ok && good.feesUsd > good.lvrUsd && good.days > 0 && good.days <= BOOK.horizonDays)
  check('own liquidity: G2 refuses when fees do not cover LVR', !g2({ ...g2in, feeUsdPerDayInRange: 0.05 }).ok)
  check('own liquidity: G2 counts the swap on a centred re-entry', g2({ ...g2in, swapShare: 0.5 }).costUsd > good.costUsd && !g2({ ...g2in, feeUsdPerDayInRange: 0.6, swapShare: 0.5, gasUsd: 0.5 }).ok)
  check('own liquidity: G2 is also judged at 10x lower volume', !good.okAt10xLowerVolume || good.feesUsd / 10 - good.lvrUsd >= 2 * good.costUsd)
  check('own liquidity: ±600 ticks is about ±6.2%', Math.abs(widthOf(600) - 0.0618) < 0.001)

  // stops, pause, re-entry, re-centre, collect, kill
  const m = (x: Partial<Marks>): Marks => ({ depositUsd: 100, principalUsd: 100, feesCollectedUsd: 0, feesOwedUsd: 0, gasUsd: 0, holdUsd: 100, ...x })
  check('own liquidity: stop at -15% of the deposit, fees counted', !!stopReason(m({ principalUsd: 84, holdUsd: 84 })) && !stopReason(m({ principalUsd: 84, holdUsd: 84, feesCollectedUsd: 2 })))
  check('own liquidity: stop at 5% behind holding', /behind holding/.test(stopReason(m({ principalUsd: 90, holdUsd: 96 })) ?? '') && !stopReason(m({ principalUsd: 95, holdUsd: 97, feesOwedUsd: 1 })))
  const b = breakdown(m({ principalUsd: 97, holdUsd: 99, feesCollectedUsd: 3, gasUsd: 0.5 }))
  check('own liquidity: net = fees - gas - IL', Math.abs(b.netVsHoldUsd - (b.feesUsd - b.gasUsd - b.ilUsd)) < 1e-12 && Math.abs(b.netUsd - (97 + 3 - 0.5 - 100)) < 1e-12)
  const t = 1_800_000_000_000
  const H = 3_600_000
  check('own liquidity: pause after 24 h out of range', pauseDue(pltr, { outSince: t - 24 * H }, t) && !pauseDue(pltr, { outSince: t - 23 * H }, t) && !pauseDue(pltr, {}, t))
  check('own liquidity: no timed re-centre, only after 12 h out of range', ownRecentreDue(pltr, { outSince: t - 12 * H }, t) && !ownRecentreDue(pltr, { outSince: t - 11 * H }, t) && !ownRecentreDue(pltr, {}, t))
  check('own liquidity: re-entry waits 24 h', !reenterOk(pltr, { pausedAt: t - 23 * H }, t, true, { ok: true }).ok && reenterOk(pltr, { pausedAt: t - 24 * H }, t, true, { ok: true }).ok)
  check('own liquidity: re-entry needs the volume floor and G2', !reenterOk(pltr, { pausedAt: t - 30 * H }, t, false, { ok: true }).ok && !reenterOk(pltr, { pausedAt: t - 30 * H }, t, true, { ok: false }).ok)
  check('own liquidity: re-centres cost at most 25% of 7 days of fees', recentreCostOk([], 4, 1, t) && !recentreCostOk([{ t: t - H, costUsd: 0.6 }], 4, 0.5, t) && recentreCostOk([{ t: t - 8 * 24 * H, costUsd: 5 }], 4, 1, t))
  check('own liquidity: collect at $2 of fees or weekly', collectDue({ owedUsd: 2, lastCollect: t }, t) && !collectDue({ owedUsd: 1.5, lastCollect: t - 6 * 24 * H }, t) && collectDue({ owedUsd: 1.5, lastCollect: t - 7 * 24 * H }, t) && !collectDue({ owedUsd: 0.005, lastCollect: 0 }, t))
  check('own liquidity: the kill switch waits 7 days', killReason(pltr, { openedAt: t - 6 * 24 * H, net7dUsd: -5 }, t) === null)
  check('own liquidity: kill when the 7-day net is below zero', /Kill switch/.test(killReason(pltr, { openedAt: t - 8 * 24 * H, net7dUsd: -0.01 }, t) ?? ''))
  check('own liquidity: kill under 30% of the backtest', !!killReason(pltr, { openedAt: t - 8 * 24 * H, net7dUsd: 0.3 * 0.393 * 7 - 0.01 }, t) && !killReason(pltr, { openedAt: t - 8 * 24 * H, net7dUsd: 0.3 * 0.393 * 7 + 0.01 }, t))
  check('own liquidity: the 7-day net is from the snapshot a week back', net7d([{ t: t - 8 * 24 * H, netVsHoldUsd: 1 }, { t: t - 2 * 24 * H, netVsHoldUsd: 3 }], 4, t) === 3)
  const pb = ownProfitBook([{ ...m({ feesCollectedUsd: 3, gasUsd: 0.5, principalUsd: 98, holdUsd: 99 }), feesToNativeUsd: 2.9 }], t)
  check('own liquidity: the burn gets fees in ETH after gas, held back by IL', Math.abs(pb.realizedUsd - 2.4) < 1e-12 && Math.abs(pb.vsHoldUsd - 1.5) < 1e-12 && profitDue({ ...pb, source: 'ownLp' }) === 1.5)
  const pbSwap = ownProfitBook([{ ...m({ feesCollectedUsd: 3, gasUsd: 0.5, principalUsd: 98, holdUsd: 99 }), feesToNativeUsd: 2.9, swapCostUsd: 1 }], t)
  const pbBehind = ownProfitBook([{ ...m({ feesCollectedUsd: 3, gasUsd: 0.5, principalUsd: 98, holdUsd: 99 }), feesToNativeUsd: 2.9, swapCostUsd: 2 }], t)
  check('own liquidity: the burn\'s book takes the entry and exit swaps\' cost off its lead over holding', Math.abs(pbSwap.vsHoldUsd - 0.5) < 1e-12 && profitDue({ ...pbSwap, source: 'ownLp' }) === 0.5 && pbBehind.vsHoldUsd < 0 && profitDue({ ...pbBehind, source: 'ownLp' }) === 0)
  // the brakes run before anything else, in every state: a paused position (all its coins beside the pool) is stopped too
  const paused16 = brakeOf({ marks: m({ principalUsd: 84, holdUsd: 84 }), kill: null })
  check('own liquidity: a position worth 16% under its deposit is stopped, whatever its state', !!paused16 && paused16.rules && /15% limit/.test(paused16.why))
  check('own liquidity: an owner\'s close comes first and keeps the approval; the kill switch withdraws it', brakeOf({ closeAsked: 'An owner closed it.', marks: m({ principalUsd: 84, holdUsd: 84 }), kill: 'k' })?.rules === false && brakeOf({ marks: m({}), kill: 'Kill switch' })?.why === 'Kill switch' && brakeOf({ marks: m({}), kill: null }) === null)
  // what a round may do: a live position is acted on only while the agent is live; money goes back in only in live mode, the agent not stopped
  const A = (paper: boolean, mode: 'off' | 'paper' | 'live', agentLive: boolean, agentPaused = false) => allowed({ paper, mode, agentLive, agentPaused })
  check('own liquidity: a live position with the agent not live is only marked', !A(false, 'live', false).act && !A(false, 'paper', false).act && !A(false, 'off', false).addMoney)
  check('own liquidity: OWNLP_MODE paper or off keeps a live position\'s brakes but puts no money back in', A(false, 'paper', true).act && !A(false, 'paper', true).addMoney && A(false, 'off', true).act && !A(false, 'off', true).addMoney)
  check('own liquidity: a stopped agent (PAUSED, stopAll, books disagreeing) puts no money back in', A(false, 'live', true, true).act && !A(false, 'live', true, true).addMoney && A(false, 'live', true).addMoney)
  check('own liquidity: paper positions follow paper mode', A(true, 'paper', false).act && A(true, 'paper', false).addMoney && !A(true, 'off', true).act)
  // a pool created at a cheap token's price: the sqrt price is exact to well under a basis point
  const back = (sp: bigint, d0: number, d1: number) => (Number(sp) / 2 ** 96) ** 2 * 10 ** (d0 - d1)
  const offBp = (price: number, d0: number, d1: number) => Math.abs(back(sqrtPriceX96Of(price, d0, d1), d0, d1) / price - 1) * 1e4
  check('own liquidity: the sqrt price of a very cheap token against a 6-decimal dollar is exact (2e-11, 1e-12, 1e-15)', offBp(2e-11, 18, 6) < 0.01 && offBp(1e-12, 18, 6) < 0.01 && offBp(1e-15, 18, 6) < 0.01 && offBp(3_000, 18, 6) < 0.01)
  check('own liquidity: a price no pool can hold is refused', (() => { try { sqrtPriceX96Of(1e-40, 18, 6); return false } catch { return true } })())
  check('own liquidity: volume floor is half the replay\'s break-even', Math.abs(volumeFloorUsd(pltr, { volumeUsdPerDay: 10_000, feesUsdPerDay: 1, ilUsdPerDay: 0.4, gasUsdPerDay: 0.1 }) - 2_500) < 1e-9 && volumeFloorUsd(pltr, null) === 9_800)
  check('own liquidity: an unknown volume does not pause, a low one does', volumeOk(null, 9_800) && !volumeOk(4_000, 9_800) && volumeOk(9_800, 9_800))

  // ticks
  const [cl, cu] = centredTicks(1_234, 200, 600)
  check('own liquidity: a centred range is ±halfTicks on the spacing', cl === 600 && cu === 1_800)
  const [al, au] = oneSidedTicks(1_234, 200, 1_200, true)
  const [bl, bu] = oneSidedTicks(1_234, 200, 1_200, false)
  check('own liquidity: a one-sided re-centre sits next to the price on the side of the coin held', al > 1_234 && au - al === 1_200 && al % 200 === 0 && bu <= 1_234 && bu - bl === 1_200)

  // the entry swap: its whole cost against the pool's price, capped at the pool's own fee plus the gap allowance
  check('own liquidity: an entry swap that gives 0.97% less than the pool price costs 97 bp', Math.abs(entryCostBps(1e6, 1e6 * 0.9903 * 2, 2) - 97) < 1e-6)
  check('own liquidity: a swap that gives more than the pool price costs nothing', entryCostBps(1e6, 2.1e6, 2) === 0 && entryCostBps(0, 1, 2) === Infinity)
  check('own liquidity: PLTR may pay up to 1.3% to enter (1% pool fee + 0.3%), ANT up to 0.55%', maxEntryCostBps(pltr) === 130 && maxEntryCostBps(ant) === 55)
  check('own liquidity: an exit sale may pay 5% more than an entry (PLTR 6.3%, ANT 5.55%); past it the venue is off the market', maxExitCostBps(pltr) === 630 && maxExitCostBps(ant) === 555 && BOOK.exitSlackBps === 500)

  // the protocol fee is not LP income
  check('protocol fee: v4 USDG/PLTR swaps pay 1.099%, LPs keep 0.999%', v4SwapFee(10_000, 1_000) === 10_990 && lpFeePips('v4', 10_990, 0x3e83e8, true) === 9_990 && lpFeePips('v4', 10_990, 0x3e83e8, false) === 9_990)
  check('protocol fee: one direction only when only one is set', lpFeePips('v4', 3_000, 500, true) === 2_500 && lpFeePips('v4', 3_000, 500, false) === 3_000)
  check('protocol fee: v3 feeProtocol is a divisor per direction', lpFeePips('v3', 3_000, 4 | (5 << 4), true) === 2_250 && lpFeePips('v3', 3_000, 4 | (5 << 4), false) === 2_400 && lpFeePips('v3', 3_000, 0, true) === 3_000)

  // the real-volume filter
  const routers = new Set(['0xrouter'])
  const rv = realVolume([{ by: { '0xrouter': [500, 400], '0xbot': [300, 300] } }, { by: { '0xuser': [100, 0] } }], routers)
  check('real volume: one caller\'s same-hour round trips are taken out', rv.volumeUsd === 1_600 && rv.realVolumeUsd === 1_000)
  check('real volume: the top caller\'s share leaves routers out', Math.abs(rv.topSenderShare - 600 / 1_600) < 1e-12)

  // the replay split per day, and a fixed range's time out of range
  const series = { t: [0, 3_600, 7_200, 10_800, 14_400], s: [1, 1.001, 1.002, 1.2, 1.2], L: [1e6, 1e6, 1e6, 1e6, 1e6], f0: [10, 10, 10, 10, 10], f1: [0, 0, 0, 0, 0] }
  const info = { d0: 0, d1: 0, fee: 3_000, tickSpacing: 10, quoteIs1: true }
  const spec = { id: 'x', label: 'x', width: 0.05, rebalanceAfterSec: null }
  const r = replayRun(series, info, spec, 0, 14_400, 1_000, 0.5)!
  const d = perDay(r, 0.5)
  check('replay: net a day = fees - gas - IL, and 10x lower volume earns less', !!r && Math.abs(d.netQ - (d.feesQ - d.gasQ - d.ilQ)) < 1e-9 && d.net10xLowerQ < d.netQ)
  check('fleet: a fixed range knows when the price left it', outOfRangeSince(series, spec, 10, 0) === 10_800 && outOfRangeSince({ ...series, s: [1, 1, 1, 1, 1] }, spec, 10, 0) === null)
}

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
