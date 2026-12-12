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
import { encodeAbiParameters, encodeEventTopics, encodeFunctionData, parseAbi, type Hex } from 'viem'
import { checkGates, POLICY, scoreFactors, sizePct, totalScore, type Gates, type Signals } from '../src/lib/policy.ts'
import { adminRefusal, OWNER_ACTIONS, ownerActionsOn } from './adminpolicy.ts'
import { capacityFor, exitDecision, exitReason, pickStep, plannedSizeUsd, rangeStep, type ExitIn } from './agent/rules.ts'
import { sizeForImpact } from './agent/trader.ts'
import { clientIp } from './clientip.ts'
import { parseIndexKey } from '../src/lib/indexKey.ts'
import { profitDue } from './agent/propProfit.ts'
import { bridgeCreditable, bridgeCredit, bridgeDue, bridgeOfFill, burnAllDue, burnTxAfter, clearable, clearableNow, collectedUsd, creditedBridgeIds, depositOf, entryCostNow, RELAY_DEPOSITORY, feeRoom, feeWeiToSet, givenWeiOf, holdOf, inTransit, NONCE_GONE_CONFIRM_MS, newFees, oldCollect, picksChange, refundOf, sendOutcome, SPIKE_GAP_MS, spikeOk, spikeStreak, splitBurns, swapCost, swapOutOf, toBurn, transitOnce, V4_SWAP_TOPIC, type RelayStatusAnswer } from './agent/feeBooks.ts'
import { burnAllHub, burnAllUsdFrom, countedLives } from './burnAllHub.ts'
import { DEC11_FILL } from './agent/state.ts'
import { mintTook } from './agent/trader.ts'
import { assign, buildTrades, replayBook, verdictOf, type BookOpts, type PairView, type PoolTape, type Ref, type SpreadResult, type Trade } from './pools/propscout.ts'
import { DOLLAR, allowMatches, dollarExitReason, dollarStep, dollarWanted, funding, migrateClosed, ownerBlocked, recentreDue, tokenShare, tokenUsd } from './agent/dollarRules.ts'
import { slimPick, toDollarFeed, toFeed, type DollarFeed } from './agent/pickFeed.ts'
import { pickTicks } from './agent/trader.ts'
import { bookFunding, lossHalt, retireBookOnStart, openTradeValue, planTrade, SETTLE_TO_MS, settledFair, settledProfit, STOP_REALERT_MS, stopAlertDue, swapOut, watchVerdict, yardstick } from './propamm/takerRules.ts'
import { freshRecord, HOUR_MS, legValue, markWatched, ownTradeLanded, poolPriceAfter, settleDecisions, shadowDecision, shadowStats, type ShadowGate, type ShadowHour, type ShadowLeg } from './propamm/hlShadow.ts'
import { arrivedOf, capitalStage, checkRelayCapitalQuote, checkRelayQuote, RELAY_STABLE, statusHashes, TREASURIES } from './agent/relay.ts'
import { addAmountWei, addToPick, arrivalFlag, bookArrival, CAPITAL_RESEND_MS, capitalSendRefusal, depositOutcome, freeNative, holdsWei, holdVerdict, pickAddRefusal, remeasureDue, UNMEASURED, useHolds } from './agent/capital.ts'
import type { CapitalHold, CapitalTransfer, PosRec } from './agent/state.ts'
import { RATCHET_POOL, reviewedPool } from '../src/lib/reviewedPools.ts'
import { basePrice, priceChange, toCandles } from './pools/candles.ts'
import { buyAmount, liquidityFor, liquidityInBand, minOutInBand, perUnit, rangeAbove, rangeAround, share1, sqrtAtTick, token1InBand } from '../src/lib/lpMath.ts'
import { allowed, approvalKey, askedEntryGapBps, ownerGapBps, BOOK, brakeOf, breakdown, createPriceOk, entryCostBps, entryCostOk, entryFloorOut, entryGapBps, maxEntryCostBps, maxExitCostBps, centredTicks, collectDue, g2, gate, killReason, lpFeePips, net7d, oneSidedTicks, pauseDue, profitBook as ownProfitBook, realVolume, recentreCostOk, recentreDue as ownRecentreDue, reenterOk, sizeFor, stopReason, v4SwapFee, volumeFloorUsd, volumeOk, widthOf, type Approval, type Entry, type Marks, type SizeIn } from './ownlp/rules.ts'
import { DEFAULT_ENTRIES, keepsOtherCoin } from './ownlp/entries.ts'
import { sqrtPriceX96Of } from './ownlp/venues.ts'
import { perDay, run as replayRun } from './pools/strategy.ts'
import { outOfRangeSince } from './pools/fleet.ts'
import { burnedSince, burnSplit, pickPrincipal, rlpPrincipal, rlpVsHold, toBurnOnChain, yearlyFeeRate } from '../src/lib/figures.ts'
import { postWebhook, recentAlerts, sendStopAlert, stopAlertBody, stopsOffProblem, STOP_ALERT_TIMEOUT_MS } from './alerts.ts'
import { minOut, type Leg } from './ownlp/route.ts'
import { afterRecentre, freshRun, holdsPrice, RECENTRE, recentreDecision, recentresInDay, recentreWaitMs, trackHold, type RecentreRun } from './propamm/ratchetLpRules.ts'
import { propModeOf, takerModeFor } from './propamm/config.ts'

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

  // a round's order: the exits before a re-centre, so a re-centre that keeps failing never hides the stop
  const step = (o: Partial<Parameters<typeof dollarStep>[0]>) => dollarStep({ worthUsd: 100, depositUsd: 100, recentreDue: false, paused: false, ...o })
  const st1 = step({ worthUsd: 89, recentreDue: true })
  check('dollar round: past the stop loss and due a re-centre, it exits (a stop) and does not re-centre', st1?.act === 'exit' && st1.stop && /Stop loss/.test(st1.why))
  const st2 = step({ exitAsked: 'An owner closed it.', worthUsd: 50, recentreDue: true })
  check('dollar round: an owner\'s close comes first, and is not a stop', st2?.act === 'exit' && st2.owner && !st2.stop)
  const st3 = step({ feed: feed({ verdict: 'avoid' }), recentreDue: true })
  check('dollar round: the pick turning to avoid exits without a stop alert', st3?.act === 'exit' && !st3.stop)
  check('dollar round: within the stop, a re-centre that is due runs (not while paused)', step({ recentreDue: true })?.act === 'recentre' && step({ recentreDue: true, paused: true }) === null && step({}) === null)
  check('dollar round: paused, the stop still exits', step({ worthUsd: 80, recentreDue: true, paused: true })?.act === 'exit')

  // an owner's close shuts the pair, in every pool of it
  const SPY = '0x117cc2133c37b721f49de2a7a74833232b3b4c0c'
  const POOL_A = '0x' + 'aa'.repeat(32)
  const POOL_B = '0xe592' + '00'.repeat(28) + 'f907'
  const QQQ = '0x' + '22'.repeat(20)
  const closed = { [SPY]: { pair: 'SPY/USDG', at: 1 } }
  check('owner close: every pool of the closed pair stays shut', ownerBlocked({ poolId: POOL_A, token: SPY }, closed) && ownerBlocked({ poolId: POOL_B, token: SPY.toUpperCase().replace('0X', '0x') }, closed))
  check('owner close: other pairs still open', !ownerBlocked({ poolId: '0x' + 'cc'.repeat(32), token: QQQ }, closed) && !ownerBlocked({ poolId: POOL_B, token: SPY }, {}))
  const known = [{ poolId: POOL_A, token: SPY, pair: 'SPY/USDG' }]
  const mg = migrateClosed({ [POOL_A]: 5 }, undefined, known)
  check('an old book\'s closed pool id becomes its pair\'s block: the other SPY/USDG pool is shut too', !!mg.pairs[SPY] && mg.pairs[SPY].pair === 'SPY/USDG' && !Object.keys(mg.legacy).length && ownerBlocked({ poolId: POOL_B, token: SPY }, mg.pairs, mg.legacy))
  const mg2 = migrateClosed({ [POOL_B.toUpperCase().replace('0X', '0x')]: 7 }, undefined, known)
  check('...an old pool id whose pair is not known yet still shuts its own pool', !Object.keys(mg2.pairs).length && ownerBlocked({ poolId: POOL_B, token: QQQ }, mg2.pairs, mg2.legacy) && !ownerBlocked({ poolId: POOL_A, token: QQQ }, mg2.pairs, mg2.legacy))
  check('dollarAllow opens the pair again by its name (any case), its token or any pool of it', allowMatches('spy/usdg', closed, known)[0] === SPY && allowMatches(SPY, closed, known)[0] === SPY && allowMatches(POOL_A, closed, known)[0] === SPY && allowMatches('QQQ/USDG', closed, known).length === 0 && allowMatches('', closed, known).length === 0)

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
  check('taker stop: halts past its loss limit, not at it', lossHalt(-1.51, 1.5) === 'down $1.51 against holding, over the $1.50 limit' && lossHalt(-1.5, 1.5) === null && lossHalt(2, 1.5) === null)
  const tH = 36_000_000
  check('taker stop: alerts once a halt, and a new halt within the hour stays quiet', stopAlertDue({ stopped: true, alerted: false, lastAlertAt: 0 }, tH) && !stopAlertDue({ stopped: true, alerted: true, lastAlertAt: 0 }, tH) && !stopAlertDue({ stopped: true, alerted: false, lastAlertAt: tH - STOP_REALERT_MS + 1 }, tH) && !stopAlertDue({ stopped: false, alerted: false, lastAlertAt: 0 }, tH))
  check('taker stop: names the figure that is down', lossHalt(-1.6, 1.5, 'on its trades valued where the pool settled') === 'down $1.60 on its trades valued where the pool settled, over the $1.50 limit')
}

// ---------------------------------------------------------------- pool arbitrage: the settled yardstick (takerRules.ts)
{
  const t = 50_000_000
  // the pool sat 20 bp under Binance before the trade (own fair) and 30 bp under from 1 to 11 minutes after
  const ratios = [
    ...Array.from({ length: 60 }, (_, k) => ({ t: t - 600_000 + k * 10_000, r: 0.998 })),
    ...Array.from({ length: 61 }, (_, k) => ({ t: t + 60_000 + k * 10_000, r: 0.997 })),
    { t: t + 30_000, r: 0.9 }, // inside the first minute: not part of the settled price
    { t: t + 700_000, r: 1.1 }, // after 11 minutes: neither
  ]
  const f = settledFair(t, 40, ratios)
  check('settled fair: Binance 2 s later times the median ratio of the 1–11 minutes after the trade', f !== null && Math.abs(f - 40 * 0.997) < 1e-9, String(f))
  check('settled fair: none with fewer than 30 readings in that window, or without a price', settledFair(t, 40, ratios.slice(0, 60)) === null && settledFair(t, 0, ratios) === null && settledFair(t, 40, ratios.filter((x) => x.t < t + 60_000 + 29 * 10_000)) === null)
  // bought 0.5 coin for $19.9 at an own fair of 40 x 0.998 = $39.92: +$0.06 at its own fair, gas $0.005
  const own = settledProfit('buy', 0.5, 19.9, 40 * 0.998, 0.005)
  const settled = settledProfit('buy', 0.5, 19.9, f!, 0.005)
  check('settled profit: the same trade made less where the pool settled than at its own fair', Math.abs(own - 0.055) < 1e-9 && Math.abs(settled - (0.5 * 39.88 - 19.9 - 0.005)) < 1e-9 && settled < own, `own ${own.toFixed(4)}, settled ${settled.toFixed(4)}`)
  check('settled profit: a sale gains when the pool settles lower', settledProfit('sell', 0.5, 20.1, 39.9, 0.005) > 0 && settledProfit('sell', 0.5, 20.1, 40.3, 0.005) < 0)
  check('an open trade counts its gas and any loss, never a gain', openTradeValue(0.08, 0.005) === -0.005 && openTradeValue(-0.02, 0.005) === -0.02)
  check('yardstick: the smaller of the settled result and the profit vs holding', yardstick(0.3, 0.6) === 0.3 && yardstick(0.65, 0.45) === 0.45 && yardstick(-1.6, 0.4) === -1.6)
  check('yardstick: the loss limit halts on settled losses a price gain hides', lossHalt(yardstick(-1.6, 0.4), 1.5) !== null && lossHalt(yardstick(0.2, -1.4), 1.5) === null)
  check('settled yardstick: a trade waits 11 minutes', SETTLE_TO_MS === 660_000)
  // turned off in its settings with its own book on record: retired, so the coins are the treasury's and
  // a later start with it on makes a new book instead of trusting the old one
  const held = { own: { native: 0.01, stable: 25 }, start: { native: 0.012, stable: 24 } }
  check('pool arbitrage off in its settings on a live chain: its own book is retired', retireBookOnStart({ on: false, agentLive: true, allocated: true, book: held }) && retireBookOnStart({ on: false, agentLive: true, allocated: true, book: { start: held.start } }))
  check('its book is kept while it is on, in paper mode, without a book of its own, or with none yet', !retireBookOnStart({ on: true, agentLive: true, allocated: true, book: held }) && !retireBookOnStart({ on: false, agentLive: false, allocated: true, book: held }) && !retireBookOnStart({ on: false, agentLive: true, allocated: false, book: held }) && !retireBookOnStart({ on: false, agentLive: true, allocated: true, book: {} }))
}

// ---------------------------------------------------------------- Hyperliquid shadow statistics (hlShadow.ts)
{
  const h0 = 490_008 // a UTC midnight
  const hour = (k: number, diff: number, sec = 3600, n = 10): ShadowHour => ({ h: h0 + k, sec, n, bnUsd: 0.01, hlUsd: 0.01 + diff })
  const empty = shadowStats([])
  check('shadow stats: nothing yet, and no spread without two hours watched', empty.decisions === 0 && empty.perDayUsd === 0 && !empty.significant && empty.verdict === 'no settled decisions yet' && empty.seUsd === null && empty.sdDayUsd === null)
  // 6 days, Hyperliquid +$0.01 an hour with a small spread: +$0.24 a day, clearly over $0.10 at 2 standard errors
  const six = Array.from({ length: 144 }, (_, k) => hour(k, 0.01 + (k % 2 ? 0.002 : -0.002)))
  const a = shadowStats(six)
  check('shadow stats: dollars a day from the hours watched', Math.abs(a.days - 6) < 1e-9 && Math.abs(a.perDayUsd - 0.24) < 1e-9 && Math.abs(a.diffUsd - 1.44) < 1e-9, `${a.perDayUsd}`)
  const sdH = Math.sqrt((144 * 0.002 ** 2) / 143)
  check('shadow stats: spread of a day and standard error from the hourly blocks', Math.abs(a.sdDayUsd! - sdH * Math.sqrt(24)) < 1e-12 && Math.abs(a.seUsd! - (24 * sdH) / 12) < 1e-12 && a.blocks === 144)
  check('shadow stats: significant once 5 days show a win of $0.10/day at 2 standard errors', a.significant && /owner's approval/.test(a.verdict))
  check('shadow stats: the same edge over 2 days is not yet significant', !shadowStats(six.slice(0, 48)).significant && /not yet significant \(2\.0 of 5 days\)/.test(shadowStats(six.slice(0, 48)).verdict))
  // a noisy record: +$0.24 a day on average but an hourly spread of $0.05: the error swamps it
  const noisy = Array.from({ length: 144 }, (_, k) => hour(k, 0.01 + (k % 2 ? 0.05 : -0.05)))
  const b = shadowStats(noisy)
  check('shadow stats: a win inside 2 standard errors is not significant, Binance stays', !b.significant && b.perDayUsd > 0.1 && /Binance stays/.test(b.verdict), `se ${b.seUsd?.toFixed(3)}`)
  check('shadow stats: a small win, even if steady, stays under the $0.10 bar', !shadowStats(Array.from({ length: 144 }, (_, k) => hour(k, 0.003))).significant)
  const partial = shadowStats([hour(0, 0.02, 600), hour(1, 0.01)])
  check('shadow stats: an hour watched less than half way counts in the totals, not the spread', partial.blocks === 1 && Math.abs(partial.diffUsd - 0.03) < 1e-12 && Math.abs(partial.days - 4200 / 86400) < 1e-12)
  check('shadow stats: totals per UTC day', a.daily.length === 6 && a.daily.every((d) => d.hours === 24 && d.decisions === 240) && Math.abs(a.daily[0].diffUsd - 0.24) < 1e-9)
  // a decision settles 11 minutes later at the settled fair; both legs at the same price
  const r = freshRecord(0)
  const t = h0 * HOUR_MS + 60_000
  markWatched(r, t, 1)
  markWatched(r, t + 1000, 30)
  r.pending.push({ t, bn: 40, gasUsd: 0.005, binance: { side: 'buy', native: 0.5, stable: 19.9 }, hyperliquid: null })
  const ratios = Array.from({ length: 61 }, (_, k) => ({ t: t + 60_000 + k * 10_000, r: 0.997 }))
  settleDecisions(r, t + 2_500, 40.1, ratios, SETTLE_TO_MS)
  check('shadow: notes Binance 2 s after a decision', r.pending[0].bnLater === 40.1 && r.hours[0].sec === 6)
  settleDecisions(r, t + 659_000, 40.2, ratios, SETTLE_TO_MS)
  check('shadow: waits 11 minutes', r.pending.length === 1 && r.hours[0].n === 0)
  settleDecisions(r, t + 661_000, 40.2, ratios, SETTLE_TO_MS)
  const want = legValue({ side: 'buy', native: 0.5, stable: 19.9 }, 40.1 * 0.997, 0.005)
  check('shadow: settles both legs at the same settled fair, nothing for no trade', r.pending.length === 0 && r.hours[0].n === 1 && Math.abs(r.hours[0].bnUsd - want) < 1e-12 && r.hours[0].hlUsd === 0 && legValue(null, 40, 0.005) === 0)
  r.pending.push({ t, bn: 40, gasUsd: 0.005, binance: null, hyperliquid: { side: 'sell', native: 0.5, stable: 20 } })
  settleDecisions(r, t + 700_000, 40, [], SETTLE_TO_MS)
  check('shadow: a decision without enough pool readings is dropped, not guessed', r.pending.length === 0 && r.dropped === 1 && r.hours[0].n === 1)
  // one decision per pool state, and none on the state the taker's own live trade made
  const band = 0.001 // fee 5 bp + edge 5 bp
  const legOf = (source: 'binance' | 'hyperliquid', dev: number): ShadowLeg => ({ side: dev > 0 ? 'sell' : 'buy', native: Math.abs(dev) * 100, stable: source === 'binance' ? 1 : 2 })
  const g: ShadowGate = { key: '' }
  // S1: 25 bp under Binance's fair, Hyperliquid's fair 6 bp further: both legs, each to its own edge
  const d1 = shadowDecision(g, { key: 'S1', bnDev: -0.0025, hlDev: -0.0031, band }, legOf)
  check('shadow gate: a pool state past both bands records both legs', !!d1?.binance && !!d1?.hyperliquid && g.key === 'S1')
  check('shadow gate: the same pool state is decided once', shadowDecision(g, { key: 'S1', bnDev: -0.0025, hlDev: -0.0031, band }, legOf) === null)
  // the live Binance trade lands at Binance's edge (S2); Hyperliquid's fair is still 6 bp past it
  ownTradeLanded(g, 'S2')
  check('shadow gate: no second Hyperliquid leg on the state the taker\'s own trade made', shadowDecision(g, { key: 'S2', bnDev: -0.001, hlDev: -0.0016, band }, legOf) === null)
  const d3 = shadowDecision(g, { key: 'S3', bnDev: -0.0012, hlDev: -0.0018, band }, legOf)
  check('shadow gate: an outside swap to a new state is decided again', !!d3?.binance && !!d3?.hyperliquid && g.key === 'S3')
  check('shadow gate: inside both bands, nothing; one side past its band, that leg only', shadowDecision({ key: '' }, { key: 'S4', bnDev: 0.0005, hlDev: -0.0009, band }, legOf) === null && (() => { const x = shadowDecision({ key: '' }, { key: 'S5', bnDev: 0.0005, hlDev: 0.0016, band }, legOf); return x?.binance === null && x?.hyperliquid?.side === 'sell' })())
  ownTradeLanded(g, null)
  check('shadow gate: a receipt without a Swap log leaves the gate as it was', g.key === 'S3')
  // the post-trade sqrt price from the pool's Swap event in the receipt
  const POOL = '0x1111111111111111111111111111111111111111'
  const swapAbi = parseAbi(['event Swap(address indexed sender, address indexed recipient, int256 amount0, int256 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick)'])
  const swapLog = (address: string, sqrtP: bigint) => ({
    address,
    topics: encodeEventTopics({ abi: swapAbi, eventName: 'Swap', args: { sender: POOL, recipient: POOL } }) as Hex[],
    data: encodeAbiParameters([{ type: 'int256' }, { type: 'int256' }, { type: 'uint160' }, { type: 'uint128' }, { type: 'int24' }], [-(10n ** 18n), 40n * 10n ** 6n, sqrtP, 10n ** 20n, -200000]),
  })
  const transfer = { address: '0x2222222222222222222222222222222222222222', topics: ['0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef' as Hex], data: '0x' as Hex }
  check('shadow gate: the pool\'s price after a trade comes from its own Swap event', poolPriceAfter([transfer, swapLog(POOL, 123456789n)], POOL.toUpperCase().replace('0X', '0x')) === '123456789' && poolPriceAfter([swapLog('0x3333333333333333333333333333333333333333', 5n)], POOL) === null && poolPriceAfter([], POOL) === null)
}

// ---------------------------------------------------------------- $RATCHET market making: re-centre backoff (server/propamm/ratchetLpRules.ts)
{
  const M = 60_000
  const HR = 60 * M
  const t0 = Date.UTC(2026, 11, 12)
  check('re-centre: 5 min, then 15 min, then 30 min (and 30 min after that)', recentreWaitMs(0, 5) === 5 * M && recentreWaitMs(1, 5) === 15 * M && recentreWaitMs(2, 5) === 30 * M && recentreWaitMs(7, 5) === 30 * M)
  const d = (run: RecentreRun, awayMin: number | undefined, now = t0) => recentreDecision({ now, awaySince: awayMin === undefined ? undefined : now - awayMin * M, run, baseMin: 5, perDay: RECENTRE.perDay })
  check('re-centre: none while the range holds the price', !d(freshRun(), undefined).due)
  check('re-centre: the first one after 5 min away, not before', !d(freshRun(), 4).due && d(freshRun(), 5).due)
  const one = afterRecentre(freshRun(), t0 - 3 * HR)
  check('re-centre: while the price keeps running, the next waits 15 min', !d(one, 14).due && d(one, 15).due && /waits 15 min/.test(d(one, 10).why))
  const two = afterRecentre(one, t0 - 2 * HR)
  check('re-centre: and the one after that 30 min, never longer: the range is never left out of the price for hours', !d(two, 29).due && d(two, 30).due && d(afterRecentre(two, t0 - HR), 30).due)
  check('re-centre: a range beside the price where a re-centre would set it holds it; one that would move does not; an empty one never does', holdsPrice({ inRange: false, range: [600, 1_800], wouldSet: [600, 1_800] }) && holdsPrice({ inRange: true, range: [0, 10], wouldSet: [20, 30] }) && !holdsPrice({ inRange: false, range: [600, 1_800], wouldSet: [800, 2_000] }))
  const held = trackHold(two, true, t0, 5)
  check('re-centre: a range that holds the price for 1 h resets the wait to 5 min', trackHold(held, true, t0 + HR - 1, 5).streak === 2 && trackHold(held, true, t0 + HR, 5).streak === 0)
  check('re-centre: a break before 1 h starts the count again', trackHold(trackHold(held, false, t0 + 50 * M, 5), true, t0 + 50 * M + M, 5).heldSince === t0 + 51 * M && trackHold(held, false, t0 + 10 * M, 5).heldSince === undefined)
  const full: RecentreRun = { streak: 0, times: Array.from({ length: 24 }, (_, i) => t0 - 23.5 * HR + i * 55 * M) }
  const capped = d(full, 600)
  check('re-centre: never more than 24 in 24 hours, and it says when the next is possible', RECENTRE.perDay === 24 && !capped.due && capped.capped && capped.at === full.times[0] + 24 * HR && /24 re-centres in the last 24 hours/.test(capped.why))
  check('re-centre: a slot frees once the oldest of the day is 24 hours old', d(full, 600, full.times[0] + 24 * HR).due && recentresInDay(full.times, t0) === 24 && recentresInDay(full.times, full.times[0] + 24 * HR) === 23)
  check('re-centre: afterRecentre counts it and forgets re-centres older than a day', afterRecentre({ streak: 1, times: [t0 - 25 * HR, t0 - HR] }, t0).times.length === 2 && afterRecentre({ streak: 1, times: [] }, t0).streak === 2)
  // a week of a price that never stops running out: one re-centre every 30 min at most, 24 a day
  let run = freshRun()
  let away: number | undefined = t0
  const done: number[] = []
  for (let t = t0; t < t0 + 7 * 24 * HR; t += M) {
    if (d(run, away === undefined ? undefined : (t - away) / M, t).due) {
      run = afterRecentre(run, t)
      done.push(t)
      away = t + M // the price runs out of the new range at once
    }
  }
  const worstDay = Math.max(...done.map((t) => done.filter((x) => x <= t && t - x < 24 * HR).length))
  check('re-centre: a week of a runaway price, at most 24 in any 24 hours (about $0.31 of gas a day)', worstDay <= 24 && done.length >= 7 * 23 && done.length <= 7 * 24 + 1, `${done.length} in 7 days, at most ${worstDay} in a day: about $${(worstDay * 0.013).toFixed(3)} of gas a day at $0.013 each`)
  // a week beside the price with no move: nothing to do
  let flat = freshRun()
  for (let t = t0; t < t0 + 7 * 24 * HR; t += 30 * M) flat = trackHold(flat, holdsPrice({ inRange: false, range: [600, 1_800], wouldSet: [600, 1_800] }), t, 5)
  check('re-centre: a week beside an unmoving price spends nothing', !d(flat, undefined).due && flat.times.length === 0)
}

// ---------------------------------------------------------------- Robinhood Chain: quoting and the pool arbitrage off unless its own setting turns them on (server/propamm/config.ts)
{
  check('Robinhood Chain quoter: off with no setting at all (a lost setting)', propModeOf('robinhood', {}, true) === 'off')
  check('Robinhood Chain quoter: a shared PROPAMM_MODE=live cannot turn it on', propModeOf('robinhood', { PROPAMM_MODE: 'live' }, true) === 'off' && propModeOf('robinhood', { PROPAMM_MODE: 'shadow' }, true) === 'off')
  check('Robinhood Chain quoter: only PROPAMM_MODE_ROBINHOOD does (shadow without the agent live)', propModeOf('robinhood', { PROPAMM_MODE_ROBINHOOD: 'live' }, true) === 'live' && propModeOf('robinhood', { PROPAMM_MODE_ROBINHOOD: 'live' }, false) === 'shadow' && propModeOf('robinhood', { PROPAMM_MODE_ROBINHOOD: 'shadow', PROPAMM_MODE: 'off' }, true) === 'shadow')
  check('Robinhood Chain quoter: a setting it does not know is off', propModeOf('robinhood', { PROPAMM_MODE_ROBINHOOD: 'on' }, true) === 'off' && propModeOf('robinhood', { PROPAMM_MODE_ROBINHOOD: ' ' }, true) === 'off')
  check('Elysium quoter: live by default, the shared or its own setting still apply', propModeOf('elysium', {}, true) === 'live' && propModeOf('elysium', { PROPAMM_MODE_ROBINHOOD: 'off' }, true) === 'live' && propModeOf('elysium', { PROPAMM_MODE: 'off' }, true) === 'off' && propModeOf('elysium', { PROPAMM_MODE: 'off', PROPAMM_MODE_ELYSIUM: 'shadow' }, true) === 'shadow' && propModeOf('elysium', {}, false) === 'shadow')
  check('Robinhood Chain pool arbitrage: off with no setting, a shared PROPAMM_TAKER cannot turn it on', takerModeFor('robinhood', {}, true) === 'off' && takerModeFor('robinhood', { PROPAMM_TAKER: 'live' }, true) === 'off' && takerModeFor('robinhood', { PROPAMM_TAKER: 'watch' }, true) === 'off')
  check('Robinhood Chain pool arbitrage: only PROPAMM_TAKER_ROBINHOOD does, and never without the agent live', takerModeFor('robinhood', { PROPAMM_TAKER_ROBINHOOD: 'watch' }, true) === 'watch' && takerModeFor('robinhood', { PROPAMM_TAKER_ROBINHOOD: 'live' }, true) === 'live' && takerModeFor('robinhood', { PROPAMM_TAKER_ROBINHOOD: 'live' }, false) === 'off')
  check('Elysium pool arbitrage: live by default, its settings unchanged', takerModeFor('elysium', {}, true) === 'live' && takerModeFor('elysium', { PROPAMM_TAKER_ROBINHOOD: 'off' }, true) === 'live' && takerModeFor('elysium', { PROPAMM_TAKER: 'watch' }, true) === 'watch' && takerModeFor('elysium', {}, false) === 'off')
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
check('stop rules are marked as stops (they alert the owners): rug signals and the stop loss', !!exitDecision({ ...healthy, rugged: true }, T)?.stop && !!exitDecision({ ...healthy, priceEth: 1 - POLICY.rugDropPct / 100 }, T)?.stop && !!exitDecision({ ...healthy, worthUsd: 1 }, T)?.stop)
check('...the score, volume and fee-yield exits are not', exitDecision({ ...healthy, score: POLICY.exitScore - 1 }, T)?.stop === false && exitDecision({ ...healthy, volume24hUsd: 0 }, T)?.stop === false && exitDecision({ ...healthy, openedAt: T - 3 * 24 * H, feesUsd: 0.1 }, T)?.stop === false)
{
  // the HYPE/KNTQ pick: out when worth under half of what went in, even with a re-centre due every tick
  const pick = (o: Partial<Parameters<typeof pickStep>[0]>) => pickStep({ avoid: false, worthUsd: 100, depositedUsd: 100, outForMs: null, rebalanceAfterSec: 900, paused: false, ...o })
  const due = { outForMs: 3 * H }
  const p1 = pick({ ...due, worthUsd: 100 * (1 - POLICY.stopLossPct / 100) - 1 })
  check(`pick: worth under ${100 - POLICY.stopLossPct}% of the deposit with a re-centre due: it exits (a stop), the re-centre never runs`, p1?.act === 'exit' && p1.stop && /Stop loss/.test(p1.why))
  check('pick: just above the stop, out of range past its rule: it re-centres', pick({ ...due, worthUsd: 100 * (1 - POLICY.stopLossPct / 100) + 1 })?.act === 'recentre')
  check('pick: a re-centre that failed is due again next tick, and the stop is still checked first', pick({ ...due, outForMs: 30 * H, worthUsd: 40 })?.act === 'exit' && pick({ ...due, outForMs: 30 * H })?.act === 'recentre')
  check('pick: the replay turning to avoid exits, not as a stop', pick({ avoid: true, ...due })?.act === 'exit' && pick({ avoid: true })!.act === 'exit' && (pick({ avoid: true }) as { stop: boolean }).stop === false)
  check('pick: paused, no re-centre, but the stop still runs', pick({ ...due, paused: true }) === null && pick({ ...due, paused: true, worthUsd: 10 })?.act === 'exit')
  check('pick: in range or no rule: nothing', pick({}) === null && pick({ ...due, rebalanceAfterSec: null }) === null && pick({ outForMs: 60_000 }) === null)
  // a two-sided range in a new pool: the rules' exits first, then its moves
  const stopEx = exitDecision({ ...healthy, worthUsd: 1 }, T)
  const r1 = rangeStep({ exit: stopEx, above: true, below: false, outForMs: 10 * H, paused: false })
  check('range: past the stop and above the range long enough to re-centre: it exits', r1?.act === 'exit' && r1.stop)
  check('range: above the range past the wait, no exit due: re-centre (not while paused)', rangeStep({ exit: null, above: true, below: false, outForMs: POLICY.rebalanceAfterMinutes * 60_000, paused: false })?.act === 'recentre' && rangeStep({ exit: null, above: true, below: false, outForMs: 10 * H * 24, paused: true }) === null)
  const below = rangeStep({ exit: null, above: false, below: true, outForMs: POLICY.belowRangeExitHours * H, paused: true })
  check('range: below it for the full wait: exits as a stop, paused or not', below?.act === 'exit' && below.stop && rangeStep({ exit: null, above: false, below: true, outForMs: POLICY.belowRangeExitHours * H - 1, paused: false }) === null)
}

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
  for (const a of ['ownLpApprove', 'ownLpOpen', 'ownLpCreatePool', 'ownLpResume', 'ownLpFund']) check(`own liquidity: ${a} is an owner action (second key)`, OWNER_ACTIONS.has(a) && adminRefusal(a, { send: true }, false) !== null)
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

  // the owners' entry rule: an entry's cost (fee + impact of its opening swap against the pool's mid) at most the pool's fee + 0.3%
  check('entry rule: the allowance over the pool\'s fee is 0.3% at most', BOOK.maxEntryGapBps === 30 && DEFAULT_ENTRIES.every((e) => entryGapBps(e) <= 30 && e.maxEntryGapBps <= 30))
  check('entry rule: an entry asking for a 1% allowance is held to 0.3%; one asking for less keeps it', entryGapBps({ ...pltr, maxEntryGapBps: 100 }) === 30 && maxEntryCostBps({ ...pltr, maxEntryGapBps: 100 }) === 130 && entryGapBps({ ...pltr, maxEntryGapBps: 10 }) === 10 && entryGapBps({ ...pltr, maxEntryGapBps: -5 }) === 0)
  check('entry rule: an owner\'s new entry asking for a 0 bp allowance keeps 0; none given is 0.3%; past 0.3% is 0.3%', askedEntryGapBps(0) === 0 && askedEntryGapBps('0') === 0 && askedEntryGapBps(10) === 10 && askedEntryGapBps(undefined) === 30 && askedEntryGapBps(null) === 30 && askedEntryGapBps('') === 30 && askedEntryGapBps('x') === 30 && askedEntryGapBps(100) === 30 && askedEntryGapBps(-5) === 0 && entryGapBps({ ...pltr, maxEntryGapBps: askedEntryGapBps(0) }) === 0)
  check('entry rule: an owner may widen one entry to 0.5% over the fee, never more; it binds the approval', entryGapBps({ ...pltr, ownerEntryGapBps: 50 }) === 50 && maxEntryCostBps({ ...pltr, ownerEntryGapBps: 50 }) === 150 && entryGapBps({ ...pltr, ownerEntryGapBps: 80 }) === 50 && approvalKey({ ...pltr, ownerEntryGapBps: 50 }) !== approvalKey(pltr) && approvalKey({ ...pltr, ownerEntryGapBps: undefined }) === approvalKey(pltr))
  check('entry rule: an owner\'s allowance past 0.5% or not whole is refused; none is the 0.3% rule', (() => { for (const v of [51, 100, 0, -1, 1.5, 'x']) { try { ownerGapBps(v); return false } catch { /* refused */ } } return ownerGapBps(undefined) === undefined && ownerGapBps(50) === 50 })())
  check('entry rule: the $RATCHET pools to create may pay at most their 1% fee + 0.3% to enter', DEFAULT_ENTRIES.filter((e) => e.category === 'ratchet').every((e) => maxEntryCostBps(e) === 130))
  check('entry rule: PLTR enters at 1.30%, not at 1.31%; an unpriced swap never enters', entryCostOk(pltr, 130).ok && !entryCostOk(pltr, 130.01).ok && !entryCostOk(pltr, Infinity).ok && /1\.30%/.test(entryCostOk(pltr, 131).why ?? ''))
  const quoted = 1_975_000n // 1e6 in at a mid of 2 out per in: a 1.25% cost
  const floor = entryFloorOut(1_000_000n, 2, 130, quoted)
  const costAt = (out: bigint) => entryCostBps(1e6, Number(out), 2)
  check('entry rule: the swap\'s minimum output is where its cost reaches the cap', floor <= quoted && costAt(floor) <= 130 + 1e-9 && costAt(floor) > 129.99 && costAt(floor - 200n) > 130, `${floor}, ${costAt(floor).toFixed(4)} bp`)
  check('entry rule: the minimum never asks more than the quote', entryFloorOut(1_000_000n, 2, 130, 1_900_000n) === 1_900_000n && entryFloorOut(0n, 2, 130, 5n) === 0n && entryFloorOut(1_000_000n, 0, 130, 5n) === 0n)
  const leg = (out: bigint, f?: bigint): Leg => ({ venue: 'v3', pool: '0x', fee: 3000, zeroForOne: true, tokenIn: '0x', tokenOut: '0x', amountIn: 1_000_000n, out, quotedBy: 'pool curve', midRaw: 2, floor: f })
  check('entry rule: a swap landing past the cap reverts where 1% slippage alone would let it in', minOut(leg(quoted, floor)) === floor && minOut(leg(quoted)) === (quoted * 9_900n) / 10_000n && costAt(minOut(leg(quoted))) > 130 && minOut(leg(quoted, 1_000n)) === (quoted * 9_900n) / 10_000n)

  // the owners' creation rule: a pool the engine creates starts within 3% of the reference price
  check('creation rule: within 3% of the reference starts, past it no pool', BOOK.createMaxDevBps === 300 && createPriceOk(103, 100).ok && createPriceOk(97, 100).ok && !createPriceOk(103.01, 100).ok && !createPriceOk(96.9, 100).ok)
  check('creation rule: no price or a broken one is no pool', !createPriceOk(0, 100).ok && !createPriceOk(100, 0).ok && !createPriceOk(Number.NaN, 100).ok && !createPriceOk(Infinity, 100).ok)
  check('creation rule: it says how far, against what', /4\.00% away from the reference price, more than 3%/.test(createPriceOk(104, 100).why ?? '') && Math.abs(createPriceOk(101, 100).devBps - 100) < 1e-9)
  check('creation rule: a cheap token\'s exact sqrt price starts on its reference', [2e-11, 3_000].every((ref) => createPriceOk(back(sqrtPriceX96Of(ref, 18, 6), 18, 6), ref).devBps < 0.01))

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

// ---------------------------------------------------------------- fees to the burn, burns, entry cost, holding (server/agent/feeBooks.ts)

{
  const E = 1441.95
  const wei = (eth: number) => BigInt(Math.round(eth * 1e18))
  // the $RATCHET market making's ETH fees: 0.000466 ETH unwrapped ($0.6727 when collected)
  const feeWei = wei(0.000466524)
  const book = { source: 'ratchetLp' as const, startedAt: 1, realizedUsd: 0.6727, vsHoldUsd: 0.6727, feeWei }
  // the wallet: 0.0021395 ETH, nothing else kept, a hard floor of a quarter of the 0.002 reserve
  const room = feeRoom(wei(0.0021395), wei(0.0005), 0n)
  check('market making fees: the room is the wallet less the hard floor, not the gas reserve', room === wei(0.0021395) - wei(0.0005))
  const first = feeWeiToSet({ dueUsd: profitDue(book), feeWei, givenWei: givenWeiOf(undefined, book.realizedUsd, feeWei), availWei: room })
  check('market making fees: the whole backlog is set aside from the fee ETH, even under the gas reserve', first.wei === feeWei && Math.abs(first.usd - 0.6727) < 1e-12, `${first.wei} wei, $${first.usd}`)
  const given = { startedAt: 1, usd: first.usd, wei: first.wei.toString() }
  const again = feeWeiToSet({ dueUsd: profitDue(book, given), feeWei, givenWei: givenWeiOf(given, book.realizedUsd, feeWei), availWei: room })
  check('market making fees: given once, never again', again.wei === 0n && again.usd === 0)
  const more = { ...book, realizedUsd: 0.6727 + 0.5, vsHoldUsd: 0.6727 + 0.5, feeWei: feeWei + wei(0.5 / E) }
  const next = feeWeiToSet({ dueUsd: profitDue(more, given), feeWei: more.feeWei, givenWei: givenWeiOf(given, more.realizedUsd, more.feeWei), availWei: room })
  check('market making fees: a later collect gives only its own ETH', next.wei === wei(0.5 / E) && Math.abs(next.usd - 0.5) < 1e-9)
  const tight = feeWeiToSet({ dueUsd: 0.6727, feeWei, givenWei: 0n, availWei: feeRoom(wei(0.0007), wei(0.0005), 0n) })
  check('market making fees: never below the hard floor (a part, with its share of the dollars)', tight.wei === wei(0.0002) && Math.abs(tight.usd - (0.6727 * 0.0002) / 0.000466524) < 1e-9)
  check('market making fees: nothing at or under the floor', feeWeiToSet({ dueUsd: 0.6727, feeWei, givenWei: 0n, availWei: feeRoom(wei(0.0005), wei(0.0005), 0n) }).wei === 0n)
  check('market making fees: the fees waiting in the vault and other books\' coins are kept', feeRoom(wei(0.002), wei(0.0005), wei(0.0012)) === wei(0.0003) && feeRoom(wei(0.001), wei(0.0005), wei(0.001)) === 0n)
  check('market making fees: dollars given before the wei was written down count as their share of the wei', givenWeiOf({ usd: 0.33635 }, 0.6727, feeWei) === feeWei / 2n && givenWeiOf({ usd: 1 }, 0.6727, feeWei) === feeWei)

  // the dead address on 11 December 2026: the hook's 0.001 at the mint, 15,000,000 from another wallet,
  // the 18:34 buyback and the market making's fee burn
  const T = '0x0736ebc48d32eecc3126b614528b1d5e59b5770a'
  const dead = [
    { t: 1, block: '134965756', from: '0x34ac8c4e6ca3d5b70a5321b648d0db9451c060cc', amount: 0.001, tx: '0x7fc0' },
    { t: 2, block: '135137860', from: '0xab3c8f50084674d5b0af36f8bb1250f902031bf9', amount: 10_000_000, tx: '0xe845' },
    { t: 3, block: '135579133', from: '0xab3c8f50084674d5b0af36f8bb1250f902031bf9', amount: 5_000_000, tx: '0xfa55' },
    { t: 4, block: '135735636', from: '0x8366a39cc670b4001a1121b8f6a443a643e40951', amount: 40_687.95, tx: '0xBD641CBA' },
    { t: 5, block: '135771577', from: T, amount: 9_775.997, tx: '0x43d6' },
  ]
  const split = splitBurns(dead, ['0xbd641cba'], T.toUpperCase().replace('0X', '0x'))
  check('burns: buybacks, fees burned directly and other wallets\' transfers apart', split.buybacks === 40_687.95 && split.fees === 9_775.997 && Math.abs(split.others - 15_000_000.001) < 1e-6, JSON.stringify(split))
  check('burns: the three add up to everything at the dead address', Math.abs(split.buybacks + split.fees + split.others - dead.reduce((a, d) => a + d.amount, 0)) < 1e-6)
  check('burns: from fees = buybacks + direct fee burns (50,463.95)', Math.abs(split.buybacks + split.fees - 50_463.947) < 1e-6)

  const tb = toBurn({ vaultUsd: 0, agentOwedUsd: 0.26, feeTokensUsd: 0.52, ratchetLpOwedUsd: 0.11, booksUsd: 0.6727 + 0.146 })
  check('waiting to burn: every part added once', Math.abs(tb.totalUsd - (0.26 + 0.52 + 0.11 + 0.6727 + 0.146)) < 1e-12)
  check('waiting to burn: a negative or broken part counts as nothing', toBurn({ vaultUsd: -1, agentOwedUsd: Number.NaN, feeTokensUsd: 1, ratchetLpOwedUsd: 0, booksUsd: Infinity }).totalUsd === 1)

  // the opening of the $RATCHET position: 0.030990791716288567 WETH in, 1,494,003.37 $RATCHET kept (the hook
  // took 9,018.13 of the 1,503,021.50 the pool paid out), 1.98962198e-8 WETH per $RATCHET before the buy
  const entry = swapCost(0.030990791716288567, 1_494_003.366127191, 1.98962198024093e-8)
  check('entry cost: the $RATCHET buy cost 0.0012658 ETH, 4.08%, against the price before it', Math.abs(entry.cost - 0.0012657723582826) < 1e-12 && Math.abs(entry.pct - 4.08435) < 1e-4, `${entry.cost} ETH, ${entry.pct}%`)
  check('entry cost: $1.81 at the opening\'s ETH price', Math.abs(entry.cost * (91.874 / 0.06418547) - 1.81) < 0.005)
  check('entry cost: counting the hook\'s cut as received would understate it ($1.56)', Math.abs(swapCost(0.030990791716288567, 1_503_021.495, 1.98962198024093e-8).cost * (91.874 / 0.06418547) - 1.555) < 0.01)
  check('entry cost: nothing to say without a price', swapCost(1, 1, 0).cost === 0)

  const pos = { strategy: 'range' as const, depositedEth: 0.34477, entryPriceEth: 0.003, base: { tokens: 48.358, eth: 0.13 }, rebalances: 9 }
  const kept = holdOf({ ...pos, hold: { tokens: 58.26484256628986, eth: 0.16816 } })
  check('holding: the coins written down at the opening', kept.tokens === 58.26484256628986 && kept.eth === 0.16816 && !kept.estimated)
  const est = holdOf(pos)
  check('holding: an older re-centred range is estimated half and half at the entry price', est.estimated && Math.abs(est.eth - 0.172385) < 1e-9 && Math.abs(est.tokens * 0.003 - 0.172385) < 1e-9)
  check('holding: a range never re-centred keeps its opening amounts', holdOf({ ...pos, rebalances: 0 }).tokens === 48.358 && holdOf({ ...pos, rebalances: 0 }).eth === 0.13)

  check('fee hours: only the increase is new, each dollar once', newFees(1.5, undefined) === 1.5 && Math.abs(newFees(1.6, 1.5) - 0.1) < 1e-12 && newFees(1.4, 1.5) === 0)

  // the entry cost against holding: the 63,619 $RATCHET the buy did not get, at today's price
  // (2.13897e-8 ETH a $RATCHET, $1,445.18 an ETH), not the $1.81 it was at the opening's prices
  const missed = entryCostNow({ costEth: 0.0012657723582826, priceBefore: 1.98962198024093e-8 }, 2.13897e-8 * 1445.18)
  check('entry cost against holding: the $RATCHET it did not get, at today\'s price ($1.97)', Math.abs(missed - 1.9666) < 0.001 && Math.abs(0.0012657723582826 / 1.98962198024093e-8 - 63_619) < 1, String(missed))
  check('entry cost against holding: nothing to say without prices', entryCostNow({ costEth: 0.001, priceBefore: 0 }, 1) === 0 && entryCostNow({ costEth: 0.001, priceBefore: 1e-8 }, 0) === 0)

  // the HYPE/KNTQ pick: what its re-centre mints handed back, measured on Elysium (value sent less what
  // left the treasury, gas added back), the 9 re-centres before the change
  const sent = 126131949318833560n
  check('refund: what a mint sent less what left the wallet, gas added back', refundOf(sent, 10n ** 18n, 10n ** 18n - (sent - 3783941673989028n) - 7n * 10n ** 13n, 7n * 10n ** 13n) === 3783941673989028n)
  check('refund: never below 0 nor above what was sent', refundOf(100n, 1000n, 800n, 0n) === 0n && refundOf(100n, 1000n, 1100n, 0n) === 100n)
  const refunds = [3783941673989028n, 6431345042501013n, 2568357461466434n, 4294607985397211n, 6324504898837516n, 4008371975011699n, 4003474614682694n, 5294041007693644n, 4184231814869841n]
  const back = refunds.reduce((a, b) => a + b, 0n)
  check('KNTQ: its 9 re-centres handed back 0.040893 HYPE', back === 40892876474449080n)
  // at 23:05 UTC: HYPE $59.87; the holding base (58.2648 KNTQ + 0.168157 HYPE) worth $20.14; the
  // position counted $16.76 without that HYPE
  const HYPE = 59.87
  const base = holdOf({ strategy: 'range', depositedEth: 0.34477, entryPriceEth: 0.003, base: { tokens: 48.358, eth: 0.13 }, rebalances: 9, hold: { tokens: 58.26484256628986, eth: 0.168157 } })
  const kntqUsd = (20.14 - 0.168157 * HYPE) / 58.26484256628986
  const holdUsd = base.tokens * kntqUsd + base.eth * HYPE
  const worth = 16.76 + (Number(back) / 1e18) * HYPE
  check('KNTQ: with that HYPE back in its value, about -$0.94 against holding (was -$3.39)', Math.abs(worth - holdUsd + 0.94) < 0.02 && Math.abs(16.76 - holdUsd + 3.39) < 0.02, `${(worth - holdUsd).toFixed(3)}`)

  // collect notes from before the fee burns were recorded: one burn each, its transaction after the collect's
  const note = 'Collected $0.98 of fees: burned 9776 $RATCHET, and $0.67 of ETH joins the buyback.'
  const o = oldCollect(note)
  check('old collect note: its total, $RATCHET burned and ETH part', o !== null && o.totalUsd === 0.98 && o.ratchet === 9776 && o.ethUsd === 0.67, JSON.stringify(o))
  check('old collect note: a burn of 1,234,567 $RATCHET and $1,234.50 parse', oldCollect('Collected $1,234.50 of fees: burned 1,234,567 $RATCHET, and $0.10 of ETH joins the buyback.')?.ratchet === 1_234_567 && oldCollect('Collected $1,234.50 of fees: burned 1 $RATCHET, and $0.10 of ETH joins the buyback.')?.totalUsd === 1234.5)
  check('old collect note: a rewritten or new note is not read again', oldCollect(note.replace(' joins the buyback.', ' is set aside for the burn.')) === null && oldCollect('Collected $0.50 of fees: burned 10 $RATCHET, and $0.20 of ETH, unwrapped, is set aside for the burn within the hour.') === null)
  check('collect notes: the total of any, old or new', collectedUsd(note) === 0.98 && collectedUsd('Collected $0.50 of fees: burned 10 $RATCHET, and $0.20 of ETH, unwrapped, is set aside for the burn within the hour.') === 0.5 && collectedUsd('Opened with $91.87') === null)
  const txs = ['0x7e3c', '0xb1d2', '0x1f5c', '0x0427', '0x43d6', '0xb2c0', '0xc0de', '0xbeef', '0xf00d']
  check('old collect: its burn is the transaction after the collect', burnTxAfter('0x0427', txs, 9776) === '0x43d6' && burnTxAfter('0xc0de', txs, 17117) === '0xbeef')
  check('old collect: none when nothing was burned or the collect is unknown', burnTxAfter('0x0427', txs, 0) === undefined && burnTxAfter('0xdead', txs, 5) === undefined && burnTxAfter('0xf00d', txs, 5) === undefined)

  // a mint's real take, read from the wallet; the pool math's estimate when the read is out of line
  check('mint: what the wallet says it took', mintTook(97n, 100n, 104n) === 97n && mintTook(104n, 100n, 104n) === 104n)
  check('mint: the estimate when the wallet read is off (a lagging node, a paper book)', mintTook(0n, 100n, 104n) === 100n && mintTook(200n, 100n, 104n) === 100n)
}

// ---------------------------------------------------------------- figures the site shows on several pages (src/lib/figures.ts)
{
  const near = (a: number | null, b: number, eps = 1e-6) => a !== null && Math.abs(a - b) < eps
  // the market making as production marked it on 11 Dec 2026
  const mm = { status: 'active' as const, depositUsd: 91.874, worthUsd: 92.504, owedUsd: 0.73079, gasUsd: 0.03355 }
  check('market making: principal is worth less fees not collected, less deposit and gas', near(rlpPrincipal(mm), 92.504 - 0.73079 - 91.874 - 0.03355), String(rlpPrincipal(mm)))
  check('market making: its fees not collected never count as principal', rlpPrincipal(mm) < 0 && rlpPrincipal({ ...mm, owedUsd: 0 }) > 0)
  check('market making closed: what came back less deposit and gas', near(rlpPrincipal({ ...mm, status: 'closed', worthUsd: 90, owedUsd: 5 }), 90 - 91.874 - 0.03355))
  check('market making vs holding: the server figure less fees not collected', near(rlpVsHold({ ...mm, vsHoldUsd: -1.14 }), -1.14 - 0.73079))
  check('market making vs holding: unknown stays unknown', rlpVsHold({ ...mm, vsHoldUsd: null }) === null)

  // the SPY/USDG dollar pick, closed
  const spy = { depositUsd: 226.184295, worthUsd: 227.13, feesUsd: 0.41831, gasUsd: 0.03957 }
  check('dollar pick: principal is worth less its fees, deposit and gas', near(pickPrincipal(spy), 227.13 - 0.41831 - 226.184295 - 0.03957) && pickPrincipal(spy) > 0.48 && pickPrincipal(spy) < 0.49, String(pickPrincipal(spy)))

  // waiting to burn on Robinhood Chain: vault 0, agent 0, market making $0.73 owed + $0.67 ETH fees not set aside, SPY $0.42 fees of which $0.26 given
  const rh = toBurnOnChain({ vaultUsd: 0, agentOwedUsd: 0, rlp: { owedUsd: 0.73079, ethFeesUsd: 0.67273, givenUsd: 0 }, picks: [{ feesUsd: 0.41831, givenUsd: 0.25537 }] })
  check('waiting to burn adds the market making and the dollar picks', near(rh, 0.73079 + 0.67273 + 0.41831 - 0.25537), String(rh))
  check('waiting to burn: fees already given never count twice', toBurnOnChain({ vaultUsd: 1, agentOwedUsd: 0, rlp: { owedUsd: 0, ethFeesUsd: 0.5, givenUsd: 0.7 }, picks: [{ feesUsd: 0.2, givenUsd: 0.3 }] }) === 1)
  check('waiting to burn: fee tokens count, bad numbers do not', near(toBurnOnChain({ vaultUsd: Number.NaN, agentOwedUsd: 0.27579, feeTokensUsd: 0.5 }), 0.77579))

  // where the burned $RATCHET came from
  const split = burnSplit(15_050_463.9485, 40_687.95, 9_775.997)
  check('burn split: the rest was sent by other wallets', near(split.others, 15_050_463.9485 - 40_687.95 - 9_775.997, 1e-4) && split.buybacks === 40_687.95 && split.fees === 9_775.997)
  check('burn split: never below zero', burnSplit(10, 8, 5).others === 0)

  // burned in the last 7 days: buybacks not on paper plus fee burns, in the window only
  const now = 1_797_027_690_540
  const week = burnedSince(now - 7 * 86_400_000, [{ t: now - 3_600_000, ratchet: 40_687.95 }, { t: now - 3_600_000, ratchet: 1_000, paper: true }, { t: now - 8 * 86_400_000, ratchet: 5_000 }], [{ t: now - 7_200_000, ratchet: 9_775.997 }, { t: now - 9 * 86_400_000, ratchet: 77 }])
  check('burned this week: buybacks and fee burns in the window, none on paper', near(week, 40_687.95 + 9_775.997, 1e-6), String(week))

  // yearly fee rate: KNTQ earned $1.24 on $21.91 in about 2 days
  const kntq = { feesUsd: 1.2424, depositUsd: 21.909, openedAt: 1_796_855_835_664 }
  const rate = yearlyFeeRate([kntq], now)
  check('yearly fee rate: fees over dollar-years', near(rate, 1.2424 / (21.909 * ((now - kntq.openedAt) / (365 * 86_400_000))), 1e-9) && rate > 10 && rate < 11, String(rate))
  check('yearly fee rate: a just-opened position does not divide by zero', Number.isFinite(yearlyFeeRate([{ feesUsd: 0, depositUsd: 10, openedAt: now }], now)) && yearlyFeeRate([], now) === 0)
  check('yearly fee rate: a new position weighs only its hours', yearlyFeeRate([kntq, { feesUsd: 0, depositUsd: 100, openedAt: now - 3_600_000 }], now) < rate)
}

// ---------------------------------------------------------------- the automatic burn-all

{
  const HOUR = 3_600_000
  const t0 = 1_797_040_000_000
  const due = (o: { total: number; clear?: number; last?: number; inFlight?: boolean; threshold?: number }) => burnAllDue({ totalUsd: o.total, clearableUsd: o.clear ?? 1, thresholdUsd: o.threshold ?? 3, minUsd: 0.25, lastAt: o.last, now: t0, cooldownMs: HOUR, inFlight: o.inFlight ?? false })
  check('burn-all: $3.00 waiting does not start one', !due({ total: 3 }).go, due({ total: 3 }).why)
  check('burn-all: $3.01 waiting starts one', due({ total: 3.01 }).go, due({ total: 3.01 }).why)
  check('burn-all: compared in cents as the page shows it ($3.004 is $3.00)', !due({ total: 3.004 }).go && due({ total: 3.006 }).go)
  check('burn-all: BURN_ALL_USD=0 switches it off', !due({ total: 50, threshold: 0 }).go)
  check('burn-all: never two at once', !due({ total: 5, inFlight: true }).go)
  check('burn-all: at most one an hour', !due({ total: 5, last: t0 - 59 * 60_000 }).go && due({ total: 5, last: t0 - HOUR }).go)
  check('burn-all: not when under $0.25 of it can be moved', !due({ total: 5, clear: 0.24 }).go && due({ total: 5, clear: 0.25 }).go)

  // stuck parts never loop: ten positions owing $0.20 each, the dollar picks' $0.18 (too little to change),
  // $0.90 on its way across the bridge, $0.30 refunded. $3.38 waits and nothing of it can be moved.
  const stuck = [0.2, 0.2, 0.2, 0.2, 0.2, 0.2, 0.2, 0.2, 0.2, 0.2]
  const total = stuck.reduce((a, b) => a + b, 0) + 0.18 + 0.9 + 0.3
  const clear = clearable([0, ...stuck], 0.25) + (0.18 >= 0.25 ? 0.18 : 0)
  check('burn-all: parts under $0.25 are not counted as movable', clear === 0 && clearable([0.3, 0.2, 0.25, Number.NaN], 0.25) === 0.55)
  let starts = 0
  for (let h = 0; h < 48; h++) if (burnAllDue({ totalUsd: total, clearableUsd: clear, thresholdUsd: 3, minUsd: 0.25, lastAt: t0 - 2 * HOUR, now: t0 + h * HOUR, cooldownMs: HOUR, inFlight: false }).go) starts++
  check('burn-all: $3.38 of stuck parts starts nothing in 48 hours', total > 3 && starts === 0, `${starts} starts`)
  // a burn-all that moved what it could leaves the rest waiting over $3: no second start until new fees can be moved
  const after = { total: 3.2, clear: 0 }
  check('burn-all: after a burn-all, what is left over $3 does not start another', !burnAllDue({ totalUsd: after.total, clearableUsd: after.clear, thresholdUsd: 3, minUsd: 0.25, lastAt: t0, now: t0 + 5 * HOUR, cooldownMs: HOUR, inFlight: false }).go)

  // the spike check, on $RATCHET's real hourly readings of 11-12 December 2026 (dollars)
  const hist = [2.7941498152069564e-5, 2.7909946678067212e-5, 3.060992640814829e-5, 3.115057710497559e-5, 3.169949588988698e-5, 2.9622306157638865e-5, 2.9582921604454653e-5, 3.501576225817247e-5, 3.4289933255330156e-5]
  const sp = (price: number, o: { burnAll?: boolean; since?: number; h?: number[] } = {}) => spikeOk(price, o.h ?? hist, { pct: 10, burnAll: o.burnAll ?? false, spikeSince: o.since, capHours: 6, now: t0 })
  const at = sp(3.301943456044941e-5)
  check('spike check: the median of the six readings before the last', Math.abs(at.ref - (3.060992640814829e-5 + 3.115057710497559e-5) / 2) < 1e-15, String(at.ref))
  check('spike check: $RATCHET 6.9% over the median may be bought', at.ok && !at.capped)
  check('spike check: 11% over the median is refused', !sp(3.43e-5).ok)
  check('spike check: an ordinary buyback is never let through by the cap', !sp(3.43e-5, { since: t0 - 10 * HOUR }).ok)
  check('spike check: a burn-all refused for 5 hours still waits', !sp(3.43e-5, { burnAll: true, since: t0 - 5 * HOUR }).ok)
  check('spike check: a burn-all refused for 6 hours in a row goes ahead', sp(3.43e-5, { burnAll: true, since: t0 - 6 * HOUR }).ok && sp(3.43e-5, { burnAll: true, since: t0 - 6 * HOUR }).capped)
  check('spike check: once the price settles, the next reading moves the median', sp(3.43e-5, { h: [...hist, 3.43e-5] }).ok)
  check('spike check: no history, no refusal', sp(1, { h: [] }).ok)

  // Elysium's bridge: one at a time, from $1
  check('bridge: $1.04 in the vault crosses', bridgeDue({ vaultUsd: 1.04, minUsd: 1, on: true, bridges: [{ status: 'credited' }, { status: 'failed' }] }).go)
  check('bridge: $0.99 waits', !bridgeDue({ vaultUsd: 0.99, minUsd: 1, on: true, bridges: [] }).go)
  check('bridge: off by AUTO_BRIDGE or the owner', !bridgeDue({ vaultUsd: 5, minUsd: 1, on: false, bridges: [] }).go)
  check('bridge: never while another is sending, sent or not credited yet', ['sending', 'sent', 'arrived'].every((x) => !bridgeDue({ vaultUsd: 5, minUsd: 1, on: true, bridges: [{ status: x }] }).go))

  // fees on their way are counted once, across the hub's sequence: Elysium's vault, the deposit, the
  // fill credited on Robinhood Chain before Elysium hears it, Elysium told, then the buyback
  const id = '0x' + 'ab'.repeat(32)
  const br = (status: string) => [{ requestId: id, status, outUsd: 1.008, sentUsd: 1.036 }]
  const hub = (ely: { vault: number; status?: string }, rh: { vault: number; credited: string[] }) => {
    const b = ely.status ? br(ely.status) : []
    const e = toBurn({ vaultUsd: ely.vault, agentOwedUsd: 0, feeTokensUsd: 0, ratchetLpOwedUsd: 0, booksUsd: 0, ...inTransit(b) })
    const r = toBurn({ vaultUsd: rh.vault, agentOwedUsd: 0, feeTokensUsd: 0, ratchetLpOwedUsd: 0, booksUsd: 0 })
    return transitOnce(e, b, rh.credited).totalUsd + transitOnce(r, [], rh.credited).totalUsd
  }
  const seq = [
    hub({ vault: 1.036 }, { vault: 2, credited: [] }),
    hub({ vault: 0, status: 'sent' }, { vault: 2, credited: [] }),
    hub({ vault: 0, status: 'arrived' }, { vault: 2, credited: [] }),
    hub({ vault: 0, status: 'arrived' }, { vault: 3.008, credited: [id] }),
    hub({ vault: 0, status: 'credited' }, { vault: 3.008, credited: [id] }),
    hub({ vault: 0, status: 'credited' }, { vault: 0, credited: [id] }),
  ]
  const near2 = (a: number, b: number) => Math.abs(a - b) < 1e-9
  check('in transit: counted once at every step of the bridge', near2(seq[0], 3.036) && near2(seq[1], 3.008) && near2(seq[2], 3.008) && near2(seq[3], 3.008) && near2(seq[4], 3.008) && near2(seq[5], 0), seq.map((x) => x.toFixed(3)).join(' -> '))
  check('in transit: a refund still belongs to the burn', inTransit(br('refund')).refundUsd === 1.036 && toBurn({ vaultUsd: 0, agentOwedUsd: 0, feeTokensUsd: 0, ratchetLpOwedUsd: 0, booksUsd: 0, refundUsd: 1.036 }).totalUsd === 1.036)

  // the real 11 December bridge: deposit 0x68a39352… on Elysium, fill 0xe80f0e04… on Robinhood Chain
  const depositLog = { address: '0x4cd00e387622c35bddb9b4c962c136462338bc31', topics: ['0x49fed1d0b752ce30eee63c7a81133f3363b532fec5d4d7dd1ccfd005de4555e1'], data: '0x0000000000000000000000000736ebc48d32eecc3126b614528b1d5e59b5770a000000000000000000000000b47c4c8f73f009cc0c0d3f92b388d13e293f0b6500000000000000000000000000000000000000000000000000000000000fcadd93f7462eb917282f211fddc78f0236a5bf1b984cddb34b35c79086f64b0a236a' }
  const dep = depositOf([{ address: '0x0729e2a4716d9f7dd17858d5d504426d228697f7', topics: ['0x41b532d633b984408c6cb99e0de889a69f64dac4d263e6771fb826cacfa84b6d'], data: '0x00' }, depositLog])
  check('bridge deposit: the depository log gives the depositor and the deposit id', dep?.depositor === TREASURIES.elysium.address.toLowerCase() && dep?.depositId === '0x93f7462eb917282f211fddc78f0236a5bf1b984cddb34b35c79086f64b0a236a' && dep?.amount === 1_034_973n, JSON.stringify(dep, (_k, v) => (typeof v === 'bigint' ? v.toString() : v)))
  const rid = '0x' + '5e'.repeat(32)
  const quoted = 699_007_837_698_880n
  const least = (quoted * 96n) / 100n
  const status = (o: Partial<RelayStatusAnswer> = {}): RelayStatusAnswer => ({ status: 'success', inTxHashes: [DEC11_FILL.depositTx], txHashes: [DEC11_FILL.fillTx], originChainId: 99901, destinationChainId: 4663, ...o })
  const fill = { hash: DEC11_FILL.fillTx, ok: true, to: '0x0fc06eac1ea156a56d3018bf59b6a408e9642844', value: 698_536_192_954_973n, input: '0x93f7462eb917282f211fddc78f0236a5bf1b984cddb34b35c79086f64b0a236a' }
  const credit = (o: { status?: RelayStatusAnswer; from?: string; fill?: typeof fill; credited?: Record<string, { requestId?: string; fillTx: string }>; depositTx?: string } = {}) => bridgeCredit({
    expected: { requestId: rid, depositTx: o.depositTx ?? DEC11_FILL.depositTx, depositId: dep?.depositId, quotedOutWei: quoted, minOutWei: least },
    status: o.status ?? status(), depositFrom: o.from ?? '0x0736ebc48d32eecc3126b614528b1d5e59b5770a', fill: o.fill ?? fill, credited: o.credited ?? {},
    from: TREASURIES.elysium, to: TREASURIES.robinhood,
  })
  const good = credit()
  check('bridge credit: the real 11 December fill passes every check', good.ok && good.wei === 698_536_192_954_973n && good.wei === BigInt(DEC11_FILL.wei), good.ok ? `${good.wei} wei` : good.why)
  const no = (label: string, r: ReturnType<typeof credit>, final = true) => check(`bridge credit: refused when ${label}`, !r.ok && (!final || Boolean(r.final)), r.ok ? 'credited' : r.why)
  no('the fill was booked already (the 11 December fill, booked by hand)', credit({ credited: { [DEC11_FILL.fillTx]: { ...DEC11_FILL } } }))
  no('the request was credited already under another fill', credit({ credited: { ['0x' + '01'.repeat(32)]: { requestId: rid, fillTx: '0x' + '01'.repeat(32) } } }))
  no('it came from another chain', credit({ status: status({ originChainId: 1 }) }))
  no('it went to another chain', credit({ status: status({ destinationChainId: 8453 }) }))
  no('the deposit was sent by someone else', credit({ from: '0x000000000000000000000000000000000000bEEF' }))
  no('the request is for another deposit', credit({ depositTx: '0x' + '77'.repeat(32) }))
  no('the fill paid less than Relay guaranteed', credit({ fill: { ...fill, value: least - 1n } }))
  no('the fill paid more than 5% over the quote', credit({ fill: { ...fill, value: (quoted * 106n) / 100n } }))
  no('the fill paid another address', credit({ fill: { ...fill, to: '0x000000000000000000000000000000000000dEaD' } }))
  no('the fill reverted', credit({ fill: { ...fill, ok: false } }))
  no('the fill carries another deposit id', credit({ fill: { ...fill, input: '0x' + '99'.repeat(32) } }))
  no('Relay has not filled it yet (asked again later)', credit({ status: status({ status: 'pending' }) }), false)
  check('bridge credit: Relay\'s "pending" is not final', !credit({ status: status({ status: 'pending' }) }).ok && !(credit({ status: status({ status: 'pending' }) }) as { final?: boolean }).final)
  no('Relay refunded it', credit({ status: status({ status: 'refund' }) }))
  const noSender = bridgeCredit({ expected: { requestId: rid, depositTx: DEC11_FILL.depositTx, depositId: dep?.depositId, quotedOutWei: quoted, minOutWei: least }, status: status(), depositFrom: undefined, fill, credited: {}, from: TREASURIES.elysium, to: TREASURIES.robinhood })
  check('bridge credit: the deposit\'s sender not read on Elysium (a failed read) is asked again, not final', !noSender.ok && !noSender.final, noSender.ok ? 'credited' : noSender.why)
  no('Relay names two fills', credit({ status: status({ txHashes: [DEC11_FILL.fillTx, '0x' + '02'.repeat(32)] }) }), false)

  // crash safety: what a send written down before its broadcast became
  check('send outcome: nothing signed is put back', sendOutcome({ hashes: 0, receipts: [], nonceUsed: false, known: false, ageMs: 0 }) === 'failed')
  check('send outcome: a successful receipt landed', sendOutcome({ hashes: 2, receipts: [null, 'success'], nonceUsed: true, known: true, ageMs: 0 }) === 'landed')
  check('send outcome: a successful receipt landed even beside a read that failed', sendOutcome({ hashes: 2, receipts: ['error', 'success'], nonceUsed: false, known: undefined, ageMs: 0 }) === 'landed')
  check('send outcome: reverted is put back', sendOutcome({ hashes: 1, receipts: ['reverted'], nonceUsed: true, known: true, ageMs: 0 }) === 'failed')
  check('send outcome: its nonce taken by another transaction, seen once, still waits', sendOutcome({ hashes: 1, receipts: [null], nonceUsed: true, nonceGoneMs: 0, known: false, ageMs: 60_000 }) === 'pending')
  check('send outcome: its nonce taken and no receipt, still so 5 minutes later, is put back', sendOutcome({ hashes: 1, receipts: [null], nonceUsed: true, nonceGoneMs: NONCE_GONE_CONFIRM_MS, known: false, ageMs: 10 * 60_000 }) === 'failed' && sendOutcome({ hashes: 1, receipts: [null], nonceUsed: true, nonceGoneMs: NONCE_GONE_CONFIRM_MS - 1, known: false, ageMs: 10 * 60_000 }) === 'pending')
  check('send outcome: known to the node and not mined waits', sendOutcome({ hashes: 1, receipts: [null], nonceUsed: false, known: true, ageMs: 2 * HOUR }) === 'pending')
  check('send outcome: unknown to the node for over 30 minutes is put back', sendOutcome({ hashes: 1, receipts: [null], nonceUsed: false, known: false, ageMs: 31 * 60_000 }) === 'failed' && sendOutcome({ hashes: 1, receipts: [null], nonceUsed: false, known: false, ageMs: 29 * 60_000 }) === 'pending')
  // a receipt read that failed (a 429 after the retries, a timeout, a node behind) is no answer: the old
  // code took it as "no receipt" and, with the nonce used, put a landed buyback's fees back in the vault
  check('send outcome: receipt reads that failed, nonce used, wait (never put back)', sendOutcome({ hashes: 1, receipts: ['error'], nonceUsed: false, known: true, ageMs: 2 * HOUR }) === 'pending')
  check('send outcome: receipt reads that failed and an old send wait', sendOutcome({ hashes: 1, receipts: ['error'], nonceUsed: false, known: undefined, ageMs: 5 * HOUR }) === 'pending')
  check('send outcome: no receipt, but the "known" read failed, waits however old', sendOutcome({ hashes: 1, receipts: [null], nonceUsed: false, known: undefined, ageMs: 5 * HOUR }) === 'pending')
  check('send outcome: one hash reverted and one read failed waits', sendOutcome({ hashes: 2, receipts: ['reverted', 'error'], nonceUsed: false, known: undefined, ageMs: 2 * HOUR }) === 'pending')
  check('send outcome: a missing read waits', sendOutcome({ hashes: 2, receipts: ['reverted'], nonceUsed: false, known: false, ageMs: 2 * HOUR }) === 'pending')

  // the dollar picks' fees, changed from their dollars
  check('picks change: $0.18 is too little to change', picksChange(0.18, 10_000_000n, 6, 0.25) === 0n)
  check('picks change: $0.42 changes 420000 raw USDG', picksChange(0.42, 586_709n, 6, 0.25) === 420_000n)
  check('picks change: never more than the free dollars', picksChange(0.6, 586_709n, 6, 0.25) === 0n)

  // the Relay quote's guaranteed amount
  const q = (min?: string) => ({
    steps: [{ id: 'deposit', kind: 'transaction', requestId: rid, items: [{ data: { from: TREASURIES.elysium.address, to: '0x0729e2a4716d9f7dd17858d5d504426d228697f7', data: '0xcd6e13f7', value: '17591537900805720', chainId: 99901 } }] }],
    details: { sender: TREASURIES.elysium.address, recipient: TREASURIES.robinhood.address, currencyIn: { amount: '17591537900805720', amountUsd: '1.036' }, currencyOut: { amount: '670252691361342', amountUsd: '0.971923', ...(min ? { minimumAmount: min } : {}) } },
  })
  const want = { from: TREASURIES.elysium.address, to: TREASURIES.robinhood.address, fromChainId: 99901, value: 17591537900805720n }
  check('bridge quote: the least Relay guarantees is kept', checkRelayQuote(q('642839356284663'), want).minOutWei === 642_839_356_284_663n)
  check('bridge quote: no guarantee given is held to 90% of the quote', checkRelayQuote(q(), want).minOutWei === (670_252_691_361_342n * 900n + 999n) / 1000n)
  let low = ''
  try { checkRelayQuote(q('500000000000000'), want) } catch (e) { low = (e as Error).message }
  check('bridge quote: refused when it guarantees under 90% of what it quotes', low !== '', low)
  check('bridge quote: its status link is the v3 endpoint', checkRelayQuote(q('642839356284663'), want).status.includes('/intents/status/v3?requestId='))
}

// ---------------------------------------------------------------- the automatic burn-all, after review

{
  const HOUR = 3_600_000
  const MIN = 60_000
  const t0 = 1_797_040_000_000
  const hist = [2.7941498152069564e-5, 2.7909946678067212e-5, 3.060992640814829e-5, 3.115057710497559e-5, 3.169949588988698e-5, 2.9622306157638865e-5, 2.9582921604454653e-5, 3.501576225817247e-5, 3.4289933255330156e-5]
  const spike = 3.43e-5 // 11% over the median of the real readings: refused
  const tryAt = (now: number, since?: number, last?: number) => {
    const run = spikeStreak(since, last, now)
    return { run, r: spikeOk(spike, hist, { pct: 10, burnAll: true, spikeSince: run, capHours: 6, now }) }
  }

  // refusals every 15 minutes for 6 hours in a row: the 6-hour cap lets the burn-all through
  let since: number | undefined
  let last: number | undefined
  let capped = false
  for (let t = t0; t <= t0 + 6 * HOUR; t += 15 * MIN) {
    const { run, r } = tryAt(t, since, last)
    if (r.ok) { capped = r.capped; break }
    since = run ?? t
    last = t
  }
  check('spike run: refusals every 15 minutes for 6 hours go ahead, capped', capped)

  // the review's case: refused at 12:00 and 12:15, switched off at 12:30, on again two days later, and the
  // first try then meets a spike: the old start time must not count, so it is refused, not capped
  const twelve = t0
  const old = { since: twelve, last: twelve + 15 * MIN }
  const later = twelve + 48 * HOUR
  const after = tryAt(later, old.since, old.last)
  check('spike run: off, then on two days later, then a spike refuses (no stale 6 hours)', after.run === undefined && !after.r.ok && !after.r.capped)
  // the same with a pause of 6 hours in the middle of a pending burn-all: no refusals while paused
  const paused = tryAt(twelve + 6 * HOUR + 15 * MIN, twelve, twelve + 15 * MIN)
  check('spike run: 6 hours paused do not count as refusals', paused.run === undefined && !paused.r.ok)
  check('spike run: a gap of up to 45 minutes keeps the run, more ends it', spikeStreak(t0, t0 + HOUR, t0 + HOUR + SPIKE_GAP_MS) === t0 && spikeStreak(t0, t0 + HOUR, t0 + HOUR + SPIKE_GAP_MS + 1) === undefined)
  check('spike run: nothing saved, no run', spikeStreak(undefined, undefined, t0) === undefined && spikeStreak(t0, undefined, t0) === undefined)
  // an ordinary buyback never gets the cap, whatever is saved
  check('spike run: an ordinary buyback is never capped', !spikeOk(spike, hist, { pct: 10, burnAll: false, spikeSince: t0 - 10 * HOUR, capHours: 6, now: t0 }).ok)

  // no loop on stuck parts: what a burn-all could not move counts again only once new fees grow it
  const min = 0.25
  const due = (total: number, clear: number, lastAt: number, now: number) => burnAllDue({ totalUsd: total, clearableUsd: clear, thresholdUsd: 3, minUsd: min, lastAt, now, cooldownMs: HOUR, inFlight: false }).go
  // the review's case: the wallet near its gas floor, so the market making's $0.40 of ETH fees cannot be
  // set aside (no room), and a fee-token sale that reverts every time ($0.60); $3.20 waits in all
  const stuckParts = { vault: 0, 'ratchetLp:due': 0.4, 'pos:p1:tokens': 0.6 }
  const first = clearableNow(stuckParts, undefined, min)
  check('no loop: before any burn-all every part worth $0.25 counts', Math.abs(first.usd - 1.0) < 1e-9 && first.left === undefined)
  const left = { ...stuckParts } // the burn-all moved nothing: what each part held when it ended
  let starts = 0
  let marks: Record<string, number> | undefined = left
  for (let h = 1; h <= 48; h++) {
    const c = clearableNow(stuckParts, marks, min)
    marks = c.left
    if (due(3.2, c.usd, t0, t0 + h * HOUR)) starts++
  }
  check('no loop: $3.20 waiting with parts a burn-all could not move starts nothing in 48 hours', starts === 0, `${starts} starts`)
  const grown = clearableNow({ ...stuckParts, 'pos:p1:tokens': 0.85 }, left, min)
  check('no loop: a stuck part counts again once $0.25 of new fees grew it', Math.abs(grown.usd - 0.85) < 1e-9)
  check('no loop: $0.24 of growth is not enough', clearableNow({ ...stuckParts, 'pos:p1:tokens': 0.84 }, left, min).usd === 0)
  const moved = clearableNow({ ...stuckParts, 'pos:p1:tokens': 0 }, left, min)
  check('no loop: a part moved by other means lowers its mark to where it is', moved.left?.['pos:p1:tokens'] === 0 && clearableNow({ ...stuckParts, 'pos:p1:tokens': 0.3 }, moved.left, min).usd === 0.3)
  check('no loop: a new part (a new position) counts from its first fees', clearableNow({ ...stuckParts, 'pos:p2:fees': 0.3 }, left, min).usd === 0.3)
  check('no loop: a closed position drops out of the marks', !('pos:p1:tokens' in (clearableNow({ vault: 0, 'ratchetLp:due': 0.4 }, left, min).left ?? {})))
  check('no loop: float sums a hair under still count (0.65 - 0.40)', clearableNow({ a: 0.65 }, { a: 0.4 }, min).usd === 0.65)

  // the trigger, read the way the hub reads it
  check('trigger: BURN_ALL_USD unset is the owner\'s $3', burnAllUsdFrom(undefined) === 3 && burnAllUsdFrom('') === 3 && burnAllUsdFrom('x') === 3)
  check('trigger: BURN_ALL_USD=0 is off, 5 is 5', burnAllUsdFrom('0') === 0 && burnAllUsdFrom('5') === 5)

  // the dollar picks' change: what its own Swap log paid, never what else reached the wallet
  const word = (x: bigint) => (x < 0n ? (1n << 256n) + x : x).toString(16).padStart(64, '0')
  const pm = '0x8366a39cc670b4001a1121b8f6a443a643e40951'
  const pid = '0x' + 'aa'.repeat(32)
  const swapLog = (a0: bigint, a1: bigint, id = pid, addr = pm) => ({ address: addr, topics: [V4_SWAP_TOPIC, id, '0x' + '00'.repeat(12) + '66a9893cc07d91d95644aedd05d03f95e1dba8af'], data: '0x' + word(a0) + word(a1) + word(79228162514264337593543950336n) + word(10n ** 18n) + word(-200n) + word(100n) })
  const swapped = swapOutOf([{ address: '0x52e65b17fb6e5ba00ed806f37afcd2daa50271ca', topics: ['0xdead'], data: '0x' }, swapLog(141_234_567_890_123n, -420_000n)], pm, pid, false)
  check('picks change: the ETH out is the Swap log\'s amount0 (USDG in, ETH out)', swapped === 141_234_567_890_123n, String(swapped))
  check('picks change: another pool\'s Swap log is not ours', swapOutOf([swapLog(5n, -1n, '0x' + 'bb'.repeat(32))], pm, pid, false) === undefined)
  check('picks change: a log not from the pool manager is not ours', swapOutOf([swapLog(5n, -1n, pid, '0x000000000000000000000000000000000000dEaD')], pm, pid, false) === undefined)
  check('picks change: the coin paid in is never counted as paid out', swapOutOf([swapLog(-5n, 7n)], pm, pid, false) === undefined && swapOutOf([swapLog(-5n, 7n)], pm, pid, true) === 7n)

  // Robinhood Chain books a bridged fill only as far as the wallet still holds it
  const E18 = 10n ** 18n
  check('bridge credit: the wallet holds it all, all of it is booked', bridgeCreditable({ fillWei: 698_536_192_954_973n, walletWei: 3n * E18 / 1000n, floorWei: 5n * E18 / 10_000n, keptWei: E18 / 1000n }) === 698_536_192_954_973n)
  check('bridge credit: spent before it was kept aside, only what is left is booked', bridgeCreditable({ fillWei: 698_536_192_954_973n, walletWei: 1_900_000_000_000_000n, floorWei: 500_000_000_000_000n, keptWei: 1_000_000_000_000_000n }) === 400_000_000_000_000n)
  check('bridge credit: nothing left past the floor and what is kept, nothing booked', bridgeCreditable({ fillWei: 698_536_192_954_973n, walletWei: 1_000_000_000_000_000n, floorWei: 500_000_000_000_000n, keptWei: 600_000_000_000_000n }) === 0n)

  // a fill booked by hand is booked with the bridge it pays, so the bridge closes on Elysium too
  const r1 = '0x' + '5e'.repeat(32)
  const r2 = '0x' + '6f'.repeat(32)
  const exp1 = { requestId: r1, depositId: '0x93f7462eb917282f211fddc78f0236a5bf1b984cddb34b35c79086f64b0a236a', quotedOutWei: '699007837698880', minOutWei: String((699_007_837_698_880n * 96n) / 100n) }
  const exp2 = { requestId: r2, depositId: '0x' + '12'.repeat(32), quotedOutWei: '2000000000000000', minOutWei: '1900000000000000' }
  const fill11 = { value: 698_536_192_954_973n, input: '0x93f7462eb917282f211fddc78f0236a5bf1b984cddb34b35c79086f64b0a236a' }
  check('manual credit: the 11 December fill finds its bridge by the deposit id it carries', bridgeOfFill([exp2, exp1], fill11).requestId === r1)
  check('manual credit: a fill with no calldata finds the one bridge its value fits', bridgeOfFill([exp2, exp1], { value: fill11.value }).requestId === r1)
  check('manual credit: two bridges it fits: the owner must name one', Boolean(bridgeOfFill([exp1, { ...exp1, requestId: r2, depositId: undefined }], { value: fill11.value }).error))
  check('manual credit: the request named is used', bridgeOfFill([exp1, exp2], { value: 1_950_000_000_000_000n }, r2).requestId === r2)
  check('manual credit: a request named that the fill does not fit is refused', Boolean(bridgeOfFill([exp1, exp2], fill11, r2).error))
  check('manual credit: a malformed request id is refused', Boolean(bridgeOfFill([exp1], fill11, '0x12').error))
  check('manual credit: a fill of no bridge on its way is booked with none', !bridgeOfFill([exp2], fill11).requestId && !bridgeOfFill([exp2], fill11).error)
  check('manual credit: a bridge credited only by its fill (an older booking) counts as credited', creditedBridgeIds([{ requestId: r1, fillTx: DEC11_FILL.fillTx }, { requestId: r2 }], [], [DEC11_FILL.fillTx.toUpperCase().replace('0X', '0x')]).join() === r1)

  // the review's case, counted across the hub: Elysium's $1.35 bridge arrived and an owner booked its fill
  // by hand. Robinhood Chain's vault holds it; Elysium still says "arrived". Counted once.
  const ely = { chain: 'elysium', mode: 'live', toBurn: toBurn({ vaultUsd: 0.3, agentOwedUsd: 0, feeTokensUsd: 0, ratchetLpOwedUsd: 0, booksUsd: 0, bridgingUsd: 1.35 }), burnAll: { bridges: [{ requestId: r1, status: 'arrived', outUsd: 1.35, sentUsd: 1.4, fillTx: DEC11_FILL.fillTx }] } }
  const rhv = (fills: string[], ids: string[] = []) => ({ chain: 'robinhood', mode: 'live', toBurn: toBurn({ vaultUsd: 1.35, agentOwedUsd: 0, feeTokensUsd: 0, ratchetLpOwedUsd: 0, booksUsd: 0 }), burnAll: { credited: ids, creditedFills: fills } })
  const total = (ls: Record<string, any>[]) => countedLives(ls).reduce((a, l) => a + l.toBurn.totalUsd, 0)
  check('in transit: a fill booked by hand with no request id is counted once', Math.abs(total([ely, rhv([DEC11_FILL.fillTx])]) - 1.65) < 1e-9, total([ely, rhv([DEC11_FILL.fillTx])]).toFixed(2))
  check('in transit: and once under its request id', Math.abs(total([ely, rhv([], [r1])]) - 1.65) < 1e-9)
  check('in transit: before any credit it is counted on Elysium only', Math.abs(total([ely, { ...rhv([]), toBurn: toBurn({ vaultUsd: 0, agentOwedUsd: 0, feeTokensUsd: 0, ratchetLpOwedUsd: 0, booksUsd: 0 }) }]) - 1.65) < 1e-9)
}

// ---------------------------------------------------------------- the hub's burn-all sequence

{
  type Obj = Record<string, any>
  const HOUR = 3_600_000
  let clock = 1_797_040_000_000
  const mk = (o: { rhTotal: number; rhClear: number; elyTotal?: number; elyClear?: number; lastBurnAll?: number; off?: boolean; bridges?: Obj[] }) => ({
    robinhood: { chain: 'robinhood', mode: 'live', toBurn: { totalUsd: o.rhTotal, clearableUsd: o.rhClear }, burnAll: { lastBurnAll: o.lastBurnAll ?? null, off: o.off ? { at: 0, why: 'x' } : null, credited: [] as string[], creditedFills: [] as string[] } },
    elysium: { chain: 'elysium', mode: 'live', toBurn: { totalUsd: o.elyTotal ?? 0, clearableUsd: o.elyClear ?? 0 }, burnAll: { bridges: o.bridges ?? [] } },
  } as Record<string, Obj>)
  const harness = (world: Record<string, Obj>, answers: Record<string, (args: Obj) => unknown> = {}) => {
    const calls: string[] = []
    const sent: { chain: string; msg: Obj }[] = []
    let release: () => void = () => {}
    const gate = new Promise<void>((r) => { release = r })
    const hub = burnAllHub({
      chains: ['robinhood', 'elysium'],
      ratchetChain: 'robinhood',
      live: (c) => world[c],
      up: () => true,
      ask: async (c, action, args) => {
        calls.push(`${c}:${action}`)
        if (action === 'burnAll') await gate
        const f = answers[`${c}:${action}`]
        return f ? f(args) : { ok: true }
      },
      send: (chain, msg) => { sent.push({ chain, msg }) },
      stopping: () => false,
      thresholdUsd: burnAllUsdFrom(undefined),
      now: () => clock,
      sleep: async () => {},
      log: () => {},
    })
    return { hub, calls, sent, release }
  }

  // $3.00 waiting does not start one; $3.01 does, read from each chain's report the way the hub reads it
  const at300 = harness(mk({ rhTotal: 2.5, rhClear: 2.5, elyTotal: 0.5 }))
  at300.release()
  const r300 = await at300.hub.tick()
  check('hub: $3.00 waiting on both chains starts nothing', !r300.started && at300.calls.length === 0, r300.why)
  const at301 = harness(mk({ rhTotal: 2.51, rhClear: 2.51, elyTotal: 0.5 }))
  at301.release()
  const r301 = await at301.hub.tick()
  check('hub: $3.01 waiting starts the burn-all on Robinhood Chain', r301.started && at301.calls.join() === 'robinhood:burnAll', at301.calls.join())

  // never two at once: a second tick while the first one's burn-all is still running starts nothing
  const flight = harness(mk({ rhTotal: 4, rhClear: 4 }))
  const a = flight.hub.tick()
  const b = await flight.hub.tick()
  flight.release()
  await a
  check('hub: the in-flight guard holds a second tick', !b.started && flight.calls.filter((x) => x === 'robinhood:burnAll').length === 1, b.why)

  // the cooldown comes from Robinhood Chain's own saved start, so a restarted hub (no memory) waits too
  const fresh = harness(mk({ rhTotal: 4, rhClear: 4, lastBurnAll: clock - 30 * 60_000 }))
  fresh.release()
  const rf = await fresh.hub.tick()
  check('hub: a restarted hub reads the last start from Robinhood Chain and waits the hour', !rf.started && fresh.calls.length === 0, rf.why)
  const hourOn = harness(mk({ rhTotal: 4, rhClear: 4, lastBurnAll: clock - HOUR }))
  hourOn.release()
  check('hub: an hour after the last start it goes', (await hourOn.hub.tick()).started)

  // the owner's switch on Robinhood Chain holds it
  const off = harness(mk({ rhTotal: 9, rhClear: 9, off: true }))
  off.release()
  check('hub: burnAllOff on Robinhood Chain holds the hub', !(await off.hub.tick()).started && off.calls.length === 0)

  // nothing it can move, however much waits: no start (the no-loop rule as the hub sees it)
  const stuck = harness(mk({ rhTotal: 3.2, rhClear: 0, elyTotal: 1, elyClear: 0 }))
  stuck.release()
  check('hub: $4.20 waiting that no burn-all can move starts nothing', !(await stuck.hub.tick()).started && stuck.calls.length === 0)

  // the order: Elysium's sweep first; its deposit is pushed to Robinhood Chain at once (before any wait),
  // then the wait for the credit, then Robinhood Chain's burn-all
  const rid = '0x' + 'cd'.repeat(32)
  const world = mk({ rhTotal: 2, rhClear: 2, elyTotal: 1.5, elyClear: 1.5 })
  const bridge = { requestId: rid, status: 'sent', depositTx: '0x' + '01'.repeat(32), quotedOutWei: '700000000000000', minOutWei: '680000000000000', outUsd: 1.02, sentUsd: 1.05, at: clock }
  const seqH = harness(world, {
    'elysium:burnAllSweep': () => {
      // Robinhood Chain credits it on the hub's next look (what its report then says)
      world.robinhood.burnAll.credited = [rid]
      return { ok: true, bridged: true, requestId: rid, bridge }
    },
  })
  seqH.release()
  const rs = await seqH.hub.tick()
  const pushAt = seqH.sent.findIndex((x) => x.chain === 'robinhood' && x.msg.type === 'bridgeSent' && x.msg.bridge.requestId === rid)
  check('hub: Elysium sweeps first, then Robinhood Chain burns', rs.started && seqH.calls[0] === 'elysium:burnAllSweep' && seqH.calls.at(-1) === 'robinhood:burnAll', seqH.calls.join(' -> '))
  check('hub: the deposit is passed to Robinhood Chain the moment Elysium answers', pushAt === 0, JSON.stringify(seqH.sent.map((x) => x.msg.type)))
  clock += 2 * HOUR
}

// ---------------------------------------------------------------- capital: USDG on Robinhood Chain to HYPE on Elysium (Relay)

{
  const RH = TREASURIES.robinhood
  const ELY = TREASURIES.elysium
  const USDG = RELAY_STABLE[4663]
  const USDC = RELAY_STABLE[99901]
  const DEP = RELAY_DEPOSITORY
  const OTHER = '0x000000000000000000000000000000000000dEaD'
  const NATIVE = '0x0000000000000000000000000000000000000000'
  const AMT = 50_000_000n
  const RID = '0x17970488347a6dfdf7050b47ae429527b6d61b5677da34e0645b308a8c009432'
  const approveAbi = parseAbi(['function approve(address spender, uint256 amount) returns (bool)'])
  const depAbi = parseAbi(['function depositErc20(address depositor, address token, uint256 amount, bytes32 id)'])
  const approveData = (spender: string, amount: bigint) => encodeFunctionData({ abi: approveAbi, functionName: 'approve', args: [spender as `0x${string}`, amount] })
  const OID = '0x5c3010329afdc2854e008817f02c303391688c800890724baa816829ca7a774c'
  const depositData = (amount: bigint, token: string = USDG, id: string = OID) => encodeFunctionData({ abi: depAbi, functionName: 'depositErc20', args: [RH.address, token as `0x${string}`, amount, id as `0x${string}`] })
  // the shape and numbers of a real quote for $50 of USDG to HYPE (12 December 2026)
  const quote = () => ({
    steps: [
      { id: 'approve', kind: 'transaction', requestId: RID, items: [{ data: { from: RH.address, to: USDG, data: approveData(DEP, AMT), value: '0', chainId: 4663 } }] },
      { id: 'deposit', kind: 'transaction', requestId: RID, items: [{ data: { from: RH.address, to: DEP, data: depositData(AMT), value: '0', chainId: 4663 } }] },
    ],
    fees: { gas: { amountUsd: '0.003312' }, relayer: { amountUsd: '0.124267' }, relayerGas: { amountUsd: '0.019284' }, relayerService: { amountUsd: '0.104983' }, app: { amountUsd: '0' } },
    details: {
      sender: RH.address, recipient: ELY.address, timeEstimate: 1,
      currencyIn: { currency: { chainId: 4663, address: USDG, decimals: 6 }, amount: '50000000', amountUsd: '49.995750' },
      currencyOut: { currency: { chainId: 99901, address: NATIVE, decimals: 18 }, amount: '840674104699131944', amountUsd: '49.883986', minimumAmount: '836470734175636284' },
    },
    // the order the deposit pays for, as Relay returns it (protocol.v2): refunds to either treasury
    protocol: {
      v2: {
        orderId: OID,
        orderData: {
          inputs: [{
            payment: { chainId: 'robinhood', currency: USDG, amount: '50000000' },
            refunds: [{ chainId: 'robinhood', recipient: RH.address, currency: USDG }, { chainId: 'elysium', recipient: ELY.address, currency: USDC }],
          }],
          output: { chainId: 'elysium', payments: [{ recipient: ELY.address, currency: NATIVE, minimumAmount: '836470734175636284', expectedAmount: '840674104699131944' }], calls: [] as unknown[] },
        },
        paymentDetails: { chainId: 'robinhood', depository: DEP, currency: USDG, amount: '50000000' },
      },
    },
  })
  type Q = ReturnType<typeof quote>
  const want = { fromChainId: 4663, toChainId: 99901, amountIn: AMT, out: 'hype' as const }
  const ok = checkRelayCapitalQuote(quote(), want)
  check('capital: a good Relay quote is accepted, its approval and deposit kept as sent', ok.requestId === RID && ok.orderId === OID && ok.refunds.length === 2 && ok.approve.to.toLowerCase() === USDG && ok.deposit.to.toLowerCase() === DEP && ok.outRaw === 840674104699131944n && ok.minOutRaw === 836470734175636284n, `${ok.outRaw} out, at least ${ok.minOutRaw}`)
  check('capital: its fees are counted once (relayer already holds its gas and service)', Math.abs(ok.feeUsd - 0.127579) < 1e-9 && Math.abs(ok.lostUsd - 0.111764) < 1e-6, `$${ok.feeUsd.toFixed(6)} fees, $${ok.lostUsd.toFixed(6)} lost`)
  const usdc = quote()
  usdc.details.currencyOut = { currency: { chainId: 99901, address: USDC, decimals: 6 }, amount: '49890000', amountUsd: '49.89', minimumAmount: '49640550' }
  usdc.protocol.v2.orderData.output.payments = [{ recipient: ELY.address, currency: USDC, minimumAmount: '49640550', expectedAmount: '49890000' }]
  check('capital: the same move paid in USDC is accepted when USDC is asked', checkRelayCapitalQuote(usdc, { ...want, out: 'usdc' }).outRaw === 49890000n)
  const refuses = (label: string, f: (q: Q) => void, re: RegExp, w: Parameters<typeof checkRelayCapitalQuote>[1] = want) => {
    const q = quote()
    f(q)
    let msg = ''
    try { checkRelayCapitalQuote(q, w) } catch (e) { msg = (e as Error).message }
    check(`capital: refuses ${label}`, re.test(msg), msg || 'accepted')
  }
  refuses('another recipient', (q) => { q.details.recipient = OTHER }, /would pay 0x0+dEaD, not the treasury/)
  refuses('another sender', (q) => { q.details.sender = OTHER }, /sender is/)
  refuses('transactions from another wallet', (q) => { q.steps[0].items[0].data.from = OTHER }, /not the treasury/)
  refuses('transactions on another chain', (q) => { q.steps[1].items[0].data.chainId = 1 }, /on chain 1, not 4663/)
  refuses('the coin taken on another chain', (q) => { q.details.currencyIn.currency.chainId = 1 }, /takes the coin on chain 1/)
  refuses('a payment on another chain', (q) => { q.details.currencyOut.currency.chainId = 8453 }, /pays on chain 8453, not 99901/)
  refuses('a route the other way round', () => {}, /only from Robinhood Chain/, { ...want, fromChainId: 99901, toChainId: 4663 })
  refuses('another coin in', (q) => { q.details.currencyIn.currency.address = OTHER }, /takes 0x0+dEaD, not USDG/)
  refuses('another coin out (USDC when HYPE is asked)', (q) => { q.details.currencyOut.currency.address = USDC }, /not native HYPE/)
  refuses('HYPE when USDC is asked', () => {}, /not USDC/, { ...want, out: 'usdc' })
  refuses('another amount in', (q) => { q.details.currencyIn.amount = '50000001' }, /not exactly 50000000/)
  refuses('a minimum out under 99.5% of the quote', (q) => { q.details.currencyOut.minimumAmount = '836000000000000000' }, /under 99.5%/)
  refuses("fees over 1% of what goes in", (q) => { q.fees.relayer.amountUsd = '0.6' }, /over 1%/)
  refuses('more than 1% lost between in and out', (q) => { q.details.currencyOut.amountUsd = '49.40' }, /over 1%/)
  refuses('an approval of more than is sent', (q) => { q.steps[0].items[0].data.data = approveData(DEP, AMT + 1n) }, /not exactly 50000000/)
  refuses('an unlimited approval', (q) => { q.steps[0].items[0].data.data = approveData(DEP, 2n ** 256n - 1n) }, /not exactly/)
  refuses("an approval whose spender is not the deposit's target", (q) => { q.steps[0].items[0].data.data = approveData(OTHER, AMT) }, /lets 0x0+dEaD spend, not the deposit's target/)
  refuses("a deposit to another contract (approved to it too)", (q) => { q.steps[0].items[0].data.data = approveData(OTHER, AMT); q.steps[1].items[0].data.to = OTHER }, /not Relay's depository/)
  refuses('an approval of another coin', (q) => { q.steps[0].items[0].data.to = OTHER }, /approval is for 0x0+dEaD/)
  refuses('a deposit of another amount', (q) => { q.steps[1].items[0].data.data = depositData(AMT - 1n) }, /not exactly 50000000 of USDG/)
  refuses('a deposit that sends native coin', (q) => { q.steps[1].items[0].data.value = '1' }, /sends native coin/)
  refuses('an extra step', (q) => { q.steps.push(q.steps[1]) }, /only an approval then a deposit/)
  // a real quote at 0.5% slippage: Relay rounds its minimum a unit under 99.5%, which is still 99.5%
  const rounded = quote()
  rounded.details.currencyOut.amount = rounded.protocol.v2.orderData.output.payments[0].expectedAmount = '839108922840297142'
  rounded.details.currencyOut.minimumAmount = rounded.protocol.v2.orderData.output.payments[0].minimumAmount = '834913378226095655'
  check("capital: Relay's minimum rounded down a unit under 99.5% is accepted", checkRelayCapitalQuote(rounded, want).minOutRaw === 834913378226095655n)
  rounded.details.currencyOut.minimumAmount = rounded.protocol.v2.orderData.output.payments[0].minimumAmount = '834900000000000000'
  let under = ''
  try { checkRelayCapitalQuote(rounded, want) } catch (e) { under = (e as Error).message }
  check('capital: a minimum really under 99.5% is still refused', /under 99.5%/.test(under), under)
  refuses('two request ids', (q) => { q.steps[0].requestId = RID.replace(/2$/, '3') }, /single request id/)
  // the order the deposit binds, not only the details shown beside it
  const OTHER_ID = '0x' + '11'.repeat(32)
  refuses('a deposit that pays for another order', (q) => { q.steps[1].items[0].data.data = depositData(AMT, USDG, OTHER_ID) }, /pays for order 0x1111.*not the quoted order/)
  refuses('a quote with no order', (q) => { (q as { protocol?: unknown }).protocol = undefined }, /no order id/)
  refuses('an order paying someone else', (q) => { q.protocol.v2.orderData.output.payments[0].recipient = OTHER }, /order would pay 0x0+dEaD, not the treasury/)
  refuses('an order paying another coin', (q) => { q.protocol.v2.orderData.output.payments[0].currency = USDC }, /order would pay 0x[0-9a-f]+, not native HYPE/i)
  refuses('an order guaranteeing less than its details show', (q) => { q.protocol.v2.orderData.output.payments[0].minimumAmount = '1' }, /guarantees 1, not the 836470734175636284/)
  refuses('an order paying on another chain', (q) => { q.protocol.v2.orderData.output.chainId = 'base' }, /pays on base, not chain 99901/)
  refuses('an order with a second payment', (q) => { q.protocol.v2.orderData.output.payments.push({ ...q.protocol.v2.orderData.output.payments[0], recipient: OTHER }) }, /makes 2 payments/)
  refuses('an order with calls on the other chain', (q) => { q.protocol.v2.orderData.output.calls = [{ to: OTHER }] }, /1 calls/)
  refuses('an order refunding to someone else', (q) => { q.protocol.v2.orderData.inputs[0].refunds[1].recipient = OTHER }, /refund to 0x0+dEaD on elysium, not one of the treasuries/)
  refuses("an order refunding to the other chain's treasury on the wrong chain", (q) => { q.protocol.v2.orderData.inputs[0].refunds[0].recipient = ELY.address }, /not one of the treasuries/)
  refuses('an order taking another amount', (q) => { q.protocol.v2.orderData.inputs[0].payment.amount = '60000000' }, /does not take exactly 50000000/)
  refuses('payment details to another depository', (q) => { q.protocol.v2.paymentDetails.depository = OTHER }, /payment details/)
  refuses('payment details of another amount', (q) => { q.protocol.v2.paymentDetails.amount = '1' }, /payment details/)
}

// ---------------------------------------------------------------- capital: one move at a time, what became of it, what arrived

{
  const T = 1_800_000_000_000
  const tr = (status: string, ago: number) => ({ status, createdAt: T - ago, requestId: '0xabc', amountInUsd: 50 }) as Parameters<typeof capitalSendRefusal>[0][number]
  check('capital: a first move is allowed', capitalSendRefusal([], T, false) === null)
  check('capital: no second move while one is being sent (outcome not known)', /still being sent/.test(capitalSendRefusal([tr('sending', 7 * 3_600_000)], T, false) ?? ''))
  check('capital: no second move while one is on its way', /still on its way/.test(capitalSendRefusal([tr('pending', 2 * 3_600_000)], T, false) ?? ''))
  check('capital: no second move within half an hour of the last, even if it arrived', /sent 10 min ago/.test(capitalSendRefusal([tr('arrived', 10 * 60_000)], T, false) ?? ''))
  check('capital: a move that never left does not block the next', capitalSendRefusal([tr('unsent', 60_000)], T, false) === null)
  check('capital: after half an hour, with the last one settled, another is allowed', capitalSendRefusal([tr('arrived', CAPITAL_RESEND_MS + 1)], T, false) === null)
  check('capital: "again" sends another on purpose', capitalSendRefusal([tr('pending', 60_000)], T, true) === null)
  const ok = { status: true }, bad = { status: false }
  const o = (x: Parameters<typeof depositOutcome>[0]) => JSON.stringify(depositOutcome(x))
  check('capital: approval and deposit landed: sent', o({ ok: true, hashes: ['a', 'd'], calls: [ok, ok] }) === '{"sent":true,"approved":true}')
  check('capital: the deposit reverted on chain: not sent, the approval to take back', o({ ok: false, hashes: ['a', 'd'], calls: [ok, bad] }) === '{"sent":false,"approved":true}')
  check('capital: the deposit has no receipt: outcome unknown, kept as on its way', o({ ok: false, unsettled: true, hashes: ['a', 'd'], calls: [ok] }) === '{"sent":"unknown","approved":true}')
  check('capital: the approval reverted: not sent, nothing approved', o({ ok: false, hashes: ['a'], calls: [bad] }) === '{"sent":false,"approved":false}')
  check('capital: the approval has no receipt: the deposit was never signed', o({ ok: false, unsettled: true, hashes: ['a'], calls: [] }) === '{"sent":false,"approved":"unknown"}')
  check('capital: refused before sending: not sent', o({ ok: false, hashes: [], calls: [] }) === '{"sent":false,"approved":false}')
  check("capital: Relay's statuses: success filled, refund refunded", capitalStage({ status: 'success' }) === 'filled' && capitalStage({ status: 'refund' }) === 'refunded')
  check("capital: a failure is retried by Relay, unless it says no refund will follow", capitalStage({ status: 'failure' }) === 'seen' && capitalStage({ status: 'failure', refundFailReason: 'AMOUNT_TOO_LOW_TO_REFUND' }) === 'failed')
  check("capital: waiting means Relay has no deposit yet", capitalStage({ status: 'waiting' }) === 'unseen' && capitalStage({ status: 'unknown' }) === 'unseen' && capitalStage({ status: 'pending' }) === 'seen')
  // one status read for both bridges (relay.ts relayStatus): no answer is not seen yet, and only well-formed hashes count
  check('capital: no answer from Relay counts as not seen yet', capitalStage({}) === 'unseen')
  const sh = statusHashes({ status: 'success', inTxHashes: ['0x' + 'a'.repeat(64), 'junk'], txHashes: ['0x' + 'b'.repeat(64)] } satisfies RelayStatusAnswer)
  check("capital: Relay's hashes are read once, well-formed ones only", sh.inTxHashes.length === 1 && sh.txHashes.length === 1 && statusHashes({}).txHashes.length === 0)
  check("capital and fee bridges share one Relay depository", RELAY_DEPOSITORY === '0x4cd00e387622c35bddb9b4c962c136462338bc31' && depositOf([{ address: RELAY_DEPOSITORY, topics: ['0x49fed1d0b752ce30eee63c7a81133f3363b532fec5d4d7dd1ccfd005de4555e1'], data: '0x' + '0'.repeat(256) }]) !== undefined)
  const MIN = 834913378226095655n, EXP = 839108922840297142n
  check('capital: an arrival between the minimum and the quote is booked', arrivalFlag(838000000000000000n, MIN, EXP, true) === null && arrivalFlag(EXP, MIN, EXP, true) === null)
  check('capital: an arrival under the minimum is for the owners', /under the/.test(arrivalFlag(MIN - 1n, MIN, EXP, true) ?? ''))
  check('capital: an arrival over 1% above the quote is for the owners (something else was counted)', /over the/.test(arrivalFlag((EXP * 102n) / 100n, MIN, EXP, true) ?? ''))
  check('capital: an arrival that could not be measured on the fill alone is for the owners', /could not be measured/.test(arrivalFlag(EXP, MIN, EXP, false) ?? ''))
  check('capital: nothing arrived is for the owners', arrivalFlag(0n, MIN, EXP, true) !== null)
  // the hub: the HYPE held on Elysium goes only when surely nothing was sent
  check('capital hold: kept when Robinhood Chain did not answer', holdVerdict({ error: 'the robinhood agent did not answer' }).release === false && holdVerdict(undefined).release === false)
  check('capital hold: kept when the agent restarted mid-send, or any unmarked error', holdVerdict({ error: 'agent restarted' }).release === false && holdVerdict({ error: 'HTTP request failed' }).release === false)
  check('capital hold: let go when Robinhood Chain refused before sending', holdVerdict({ error: 'a move of $50.00 (Relay 0xabc) is still on its way: ... Nothing was sent.' }).release === true && holdVerdict({ error: 'agent is restarting' }).release === true)
  check('capital hold: let go when the deposit did not go (reverted)', holdVerdict({ ok: false, sent: false, error: 'move $50.00 of USDG reverted on chain' }).release === true)
  check('capital hold: kept and named by the request when sent or unclear', JSON.stringify(holdVerdict({ ok: true, sent: true, transfer: { requestId: '0xabc' } })) === '{"release":false,"requestId":"0xabc"}' && JSON.stringify(holdVerdict({ ok: false, sent: 'unknown', transfer: { requestId: '0xdef' } })) === '{"release":false,"requestId":"0xdef"}')
}

// ---------------------------------------------------------------- capital: what arrived, measured on the fill alone (relay.ts arrivedOf)

{
  const ELY = TREASURIES.elysium.address
  const NATIVE = '0x0000000000000000000000000000000000000000' as const
  const USDC = RELAY_STABLE[99901]
  const OID = '5c3010329afdc2854e008817f02c303391688c800890724baa816829ca7a774c'
  const H = (n: number) => `0x${n.toString(16).padStart(64, '0')}` as `0x${string}`
  const pad = (a: string) => '0x' + a.slice(2).toLowerCase().padStart(64, '0')
  const txs: Record<string, { status: string; to: string; value: bigint; input: string; logs?: unknown[] }> = {
    [H(1)]: { status: 'success', to: ELY, value: 838000000000000000n, input: '0x' + OID },
    [H(2)]: { status: 'reverted', to: ELY, value: 5n * 10n ** 18n, input: '0x' },
    [H(3)]: { status: 'success', to: '0x000000000000000000000000000000000000beef', value: 0n, input: '0x' },
    [H(4)]: { status: 'success', to: USDC, value: 0n, input: '0x', logs: [
      { address: USDC, topics: ['0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef', pad('0x000000000000000000000000000000000000beef'), pad(ELY)], data: '0x' + (49800000n).toString(16).padStart(64, '0'), blockNumber: 1n, transactionHash: H(4), logIndex: 0, blockHash: H(9), transactionIndex: 0, removed: false },
      { address: USDC, topics: ['0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef', pad(ELY), pad('0x000000000000000000000000000000000000beef')], data: '0x' + (7n).toString(16).padStart(64, '0'), blockNumber: 1n, transactionHash: H(4), logIndex: 1, blockHash: H(9), transactionIndex: 0, removed: false },
    ] },
  }
  // block 1 holds the fills above and a transaction of the treasury's own: no balance change there is a fill's alone
  const client = {
    getTransactionReceipt: async ({ hash }: { hash: string }) => ({ status: txs[hash].status, logs: txs[hash].logs ?? [], blockNumber: 1n, to: txs[hash].to }),
    getTransaction: async ({ hash }: { hash: string }) => ({ to: txs[hash].to, value: txs[hash].value, input: txs[hash].input }),
    getBlock: async () => ({ transactions: [...[1, 2, 3, 4].map((n) => ({ hash: H(n), from: '0x000000000000000000000000000000000000cafe', to: txs[H(n)].to })), { hash: H(5), from: ELY, to: '0x000000000000000000000000000000000000cafe' }] }),
    getBalance: async ({ blockNumber }: { blockNumber: bigint }) => (blockNumber === 1n ? 2n * 10n ** 18n : 10n ** 18n),
  } as unknown as Parameters<typeof arrivedOf>[0]
  const a = await arrivedOf(client, [H(1)], ELY, NATIVE, '0x' + OID)
  check("capital arrival: a native fill is its own value, paid to the treasury (never the block's balance change)", a.raw === 838000000000000000n && a.exact && /for this order/.test(a.how), a.how)
  const b = await arrivedOf(client, [H(2), H(1)], ELY, NATIVE, '0x' + OID)
  check('capital arrival: a reverted fill counts for nothing; the next one is used', b.raw === 838000000000000000n && b.fills.length === 1 && b.fills[0] === H(1))
  const c = await arrivedOf(client, [H(3)], ELY, NATIVE)
  check('capital arrival: a native fill through a contract, with another transaction of ours in its block, is not measured: for the owners', !c.exact && c.raw === 0n && arrivalFlag(c.raw, 1n, 2n, c.exact) === UNMEASURED && /other transactions? of ours in block 1/.test(c.how), c.how)
  const d = await arrivedOf(client, [H(4)], ELY, USDC as `0x${string}`)
  check('capital arrival: a token fill is its transfers to the treasury in the fill', d.raw === 49800000n && d.exact)
  let threw = ''
  try { await arrivedOf(client, [H(2)], ELY, NATIVE) } catch (e) { threw = (e as Error).message }
  check('capital arrival: no fill landed yet: asked again later', /has landed/.test(threw))
}

// ---------------------------------------------------------------- capital: a fill paid through Relay's solver contract (relay.ts blockChange)
// The real case: Relay filled request 0x1797…b8dc on Elysium with 0x720f0e97…295c, a call of value 0 to the
// solver contract 0x5567954c…2e58 that paid the Elysium treasury in an internal call. The treasury's HYPE
// rose by exactly 0.8335847968112124 in block 22964252 (0.122404… before, 0.955988… after); Relay quoted
// 0.8335969 and guaranteed 0.8294290. The move was first booked 'check' with 0 arrived.

{
  const ELY = TREASURIES.elysium.address
  const NATIVE = '0x0000000000000000000000000000000000000000' as const
  const USDC = RELAY_STABLE[99901] as `0x${string}`
  const FILL = '0x720f0e97c572f2b930236b652abbd27b0fbac8eaab6f448ac8aeec5f709d295c' as const
  const SOLVER = '0x5567954cd026cebfe486062cb75848e0f1c12e58'
  const BLOCK = 22964252n
  const BEFORE = 122404135747097382n
  const AFTER = 955988932558309859n
  const QUOTED = 833596900000000000n
  const MIN = 829429000000000000n
  const other = (n: number) => `0x${n.toString(16).padStart(64, 'a')}` as `0x${string}`
  // a world of one fill: `extra` transactions in its block, `rise` what the treasury's balance did, `second` another fill in the block
  const world = (o: { extra?: { from: string; to: string | null }[]; after?: bigint; second?: boolean; token?: boolean } = {}) => {
    const block = [{ hash: other(1), from: '0x000000000000000000000000000000000000beef', to: '0x000000000000000000000000000000000000f00d' }, { hash: FILL, from: '0xa5a5491bca93dd4c076e4906e79e7673f4a5a142', to: SOLVER }, ...(o.extra ?? []).map((t, i) => ({ hash: other(10 + i), ...t }))]
    if (o.second) block.push({ hash: other(99), from: '0xa5a5491bca93dd4c076e4906e79e7673f4a5a142', to: SOLVER })
    const asked: string[] = []
    const client = {
      getTransactionReceipt: async ({ hash }: { hash: string }) => ({ status: 'success', logs: [], blockNumber: BLOCK, to: SOLVER, hash }),
      getTransaction: async () => ({ to: SOLVER, value: 0n, input: '0x0a2b8f36' }),
      getBlock: async ({ blockNumber }: { blockNumber: bigint }) => {
        asked.push(`block ${blockNumber}`)
        return { transactions: block }
      },
      getBalance: async ({ address, blockNumber }: { address: string; blockNumber: bigint }) => {
        asked.push(`balance ${blockNumber}`)
        if (address.toLowerCase() !== ELY.toLowerCase()) throw new Error('not the treasury')
        return blockNumber === BLOCK ? (o.after ?? AFTER) : blockNumber === BLOCK - 1n ? BEFORE : 0n
      },
      readContract: async ({ blockNumber }: { blockNumber: bigint }) => {
        asked.push(`token ${blockNumber}`)
        return blockNumber === BLOCK ? 50_000_000n + 49_800_000n : 50_000_000n
      },
    } as unknown as Parameters<typeof arrivedOf>[0]
    return { client, asked }
  }
  const safe = '0xB19DB3043423AC4A61001fe993deCF3a2d2b28d0' as const
  const real = world()
  const a = await arrivedOf(real.client, [FILL], ELY, NATIVE, undefined, [safe])
  check('capital arrival through a contract: measured as the treasury\'s HYPE change across the fill block (0.8335847968112124)', a.exact && a.byBalance && a.raw === AFTER - BEFORE && a.raw === 833584796811212477n && Number(a.raw) / 1e18 === 0.8335847968112124 && real.asked.includes(`balance ${BLOCK - 1n}`) && real.asked.includes(`balance ${BLOCK}`), `${a.raw} ${a.how}`)
  check('capital arrival through a contract: within the minimum and 1% over the quote, it is accepted', arrivalFlag(a.raw, MIN, QUOTED, a.exact) === null && /pays through 0x5567954cd026cebfe486062cb75848e0f1c12e58: measured as the treasury's native balance change across block 22964252/.test(a.how), a.how)
  const ours = await arrivedOf(world({ extra: [{ from: ELY, to: '0x000000000000000000000000000000000000f00d' }] }).client, [FILL], ELY, NATIVE, undefined, [safe])
  check('capital arrival through a contract: another transaction of the treasury in the block keeps it flagged', !ours.exact && ours.raw === 0n && arrivalFlag(ours.raw, MIN, QUOTED, ours.exact) === UNMEASURED && /other transaction of ours in block 22964252/.test(ours.how), ours.how)
  const toUs = await arrivedOf(world({ extra: [{ from: '0x000000000000000000000000000000000000beef', to: ELY.toLowerCase() }] }).client, [FILL], ELY, NATIVE, undefined, [safe])
  check('capital arrival through a contract: a transaction paying the treasury in the same block keeps it flagged', !toUs.exact && arrivalFlag(toUs.raw, MIN, QUOTED, toUs.exact) === UNMEASURED)
  const bySafe = await arrivedOf(world({ extra: [{ from: '0x000000000000000000000000000000000000beef', to: safe }] }).client, [FILL], ELY, NATIVE, undefined, [safe])
  check('capital arrival through a contract: a multisig transaction in the same block keeps it flagged', !bySafe.exact)
  const two = await arrivedOf(world({ second: true }).client, [FILL, other(99)], ELY, NATIVE, undefined, [safe])
  check('capital arrival through a contract: two fills of the move in one block are not measured by the balance', !two.exact && /another fill of this move is in the same block/.test(two.how), two.how)
  const over = await arrivedOf(world({ after: BEFORE + (QUOTED * 1012n) / 1000n }).client, [FILL], ELY, NATIVE, undefined, [safe])
  check('capital arrival through a contract: more than 1% over the quote stays flagged', over.exact && arrivalFlag(over.raw, MIN, QUOTED, over.exact)?.includes('more than 1% over') === true)
  const under = await arrivedOf(world({ after: BEFORE + MIN - 1n }).client, [FILL], ELY, NATIVE, undefined, [safe])
  check('capital arrival through a contract: under the minimum stays flagged', under.exact && arrivalFlag(under.raw, MIN, QUOTED, under.exact)?.includes('under the') === true)
  const fell = await arrivedOf(world({ after: BEFORE - 1n }).client, [FILL], ELY, NATIVE, undefined, [safe])
  check('capital arrival through a contract: a balance that did not rise is not measured', !fell.exact && /did not rise/.test(fell.how))
  const tok = await arrivedOf(world().client, [FILL], ELY, USDC, undefined, [safe])
  check('capital arrival through a contract: a token fill with no transfer log is its balance change across the block', tok.exact && tok.byBalance && tok.raw === 49_800_000n, tok.how)

  // the recorded move: 'check', 0 arrived, flagged as not measured; the next check measures it once more
  const rec: CapitalTransfer = { requestId: '0x179705288597823c6c3300777196a53368cb55d712bde78842cbd0698d36b8dc', inTx: '0x01', to: 'hype', amountIn: '50000000', amountInUsd: 50, expectedOut: QUOTED.toString(), minOut: MIN.toString(), outDecimals: 18, expectedOutUsd: 49.7, feeUsd: 0.2, createdAt: Date.UTC(2026, 11, 12, 9), status: 'check', flag: UNMEASURED, arrivedAt: Date.UTC(2026, 11, 12, 9, 1), amountOut: '0', outTx: FILL, measured: `the fill ${FILL} pays through ${SOLVER}: not measured` }
  check('the recorded move (check, 0 arrived, not measured) is due for one more look', remeasureDue(rec))
  const booked = bookArrival(rec, a, arrivalFlag(a.raw, BigInt(rec.minOut), BigInt(rec.expectedOut), a.exact), remeasureDue(rec), Date.UTC(2026, 11, 12, 12))
  check('the recorded move ends arrived with 0.8335847968112124 HYPE, its first arrival time kept', booked && rec.status === 'arrived' && rec.flag === undefined && Number(BigInt(rec.amountOut!)) / 1e18 === 0.8335847968112124 && rec.amountOut === '833584796811212477' && rec.arrivedAt === Date.UTC(2026, 11, 12, 9, 1) && rec.outTx === FILL, JSON.stringify(rec))
  check('once arrived it is never asked about again (no more polling or alerts)', !remeasureDue(rec) && rec.remeasuredAt !== undefined)
  const stuck: CapitalTransfer = { ...rec, status: 'check', flag: UNMEASURED, amountOut: '0', remeasuredAt: undefined, measured: 'x' }
  const kept = bookArrival(stuck, ours, arrivalFlag(ours.raw, MIN, QUOTED, ours.exact), remeasureDue(stuck), Date.UTC(2026, 11, 12, 12))
  check('a move still not measurable on the second look stays check, and is not asked about again', !kept && stuck.status === 'check' && stuck.flag === UNMEASURED && stuck.amountOut === '0' && !remeasureDue(stuck) && /other transaction of ours/.test(stuck.measured ?? ''))
  check('only an unmeasured check is looked at again', !remeasureDue({ status: 'check', flag: '1 arrived, under the 2 Relay guaranteed' }) && !remeasureDue({ status: 'arrived', flag: UNMEASURED }) && !remeasureDue({ status: 'pending' }))
  const fresh: CapitalTransfer = { ...rec, status: 'pending', flag: undefined, amountOut: undefined, arrivedAt: undefined, remeasuredAt: undefined }
  check('a first look books the arrival with its own time', bookArrival(fresh, a, null, false, 7) && fresh.status === 'arrived' && fresh.arrivedAt === 7 && fresh.remeasuredAt === undefined)
}

// ---------------------------------------------------------------- pickAdd: native coin added to an open pick (server/agent/capital.ts)

{
  const W = 10n ** 18n
  const w = (x: number) => BigInt(Math.round(x * 1e9)) * 10n ** 9n
  // the Elysium treasury after $50 of HYPE arrived: 0.123 + 0.84 HYPE, a gas reserve of 0.05, the pick's 0.040893 beside its range
  const books = { walletWei: w(0.963), gasReserveWei: w(0.05), feeVaultWei: w(0.002), unbookedFeeWei: w(0.001), positionsSpareWei: w(0.040893), ownLpWei: w(0.01), otherBooksWei: w(0.005) }
  const f = freeNative(books)
  check('pickAdd: free is the wallet less the gas reserve, the fee books, every spare and the other books', f.freeWei === w(0.963 - 0.05 - 0.002 - 0.001 - 0.040893 - 0.01 - 0.005) && f.lines.length === 6, `${Number(f.freeWei) / 1e18}`)
  check('pickAdd: free is never below zero', freeNative({ ...books, walletWei: w(0.05) }).freeWei === 0n)
  check('pickAdd: an amount in HYPE', addAmountWei({ hype: 0.84 }, 59.4) === w(0.84))
  check('pickAdd: an amount in dollars at the HYPE price', addAmountWei({ usd: 50 }, 50) === W)
  const throws = (fn: () => unknown) => { try { fn(); return false } catch { return true } }
  check('pickAdd: both or neither amount, or a non-positive one, is refused', throws(() => addAmountWei({ hype: 1, usd: 50 }, 50)) && throws(() => addAmountWei({}, 50)) && throws(() => addAmountWei({ hype: -1 }, 50)) && throws(() => addAmountWei({ usd: 50 }, 0)))
  const pick = { pair: 'HYPE/KNTQ', specId: 's', label: '±1.2%', width: 0.012, rebalanceAfterSec: 900, edgePct: 2.5 }
  const pos = () => ({
    id: 'p73', poolId: '0xf9', token: '0x01', symbol: 'KNTQ', decimals: 18, strategy: 'range', status: 'active', paper: false, openedAt: 0, nfts: [],
    entryPriceEth: 0.0032, ethUsdAtEntry: 60, depositedEth: 0.3651, depositedUsd: 21.909, base: { tokens: 58.26, eth: 0.168 }, realizedEth: 0, realizedUsd: 0,
    collectedUsd: 0, collectedEth: 0, feeTokens: '0', spareTokens: '0', spareEth: w(0.040893).toString(), hold: { tokens: 58.26484256628986, eth: 0.16815697191964285 },
    pendingUsd: 0, feesUsd: 1.33, scoreAtEntry: 0, score: 0, thesis: '', lastReview: 0, rebalances: 9, pick, events: [], txs: [],
  }) as unknown as PosRec
  const refusal = (o: Partial<Parameters<typeof pickAddRefusal>[0]>) => pickAddRefusal({ pos: pos(), paused: false, amountWei: w(0.84), freeWei: f.freeWei, native: 'HYPE', ...o })
  check('pickAdd: an open pick, the agent running, the books agreeing and enough free: allowed', refusal({}) === null)
  check('pickAdd: refused for a position that does not exist', refusal({ pos: undefined }) === 'no such position')
  check('pickAdd: refused for a closed position', /not open/.test(refusal({ pos: { ...pos(), status: 'exited' } }) ?? ''))
  check('pickAdd: refused for a position that is not a pick', /not a Ratchet Pick/.test(refusal({ pos: { ...pos(), pick: undefined } }) ?? ''))
  check('pickAdd: refused while the agent is paused', /paused/.test(refusal({ paused: true }) ?? ''))
  check('pickAdd: refused while the books and the chain disagree', /disagree/.test(refusal({ reconcile: 'the treasury holds 1 position NFT the books do not list' }) ?? ''))
  check('pickAdd: refused for more than is free', /only 0\.854107 HYPE is free/.test(refusal({ amountWei: f.freeWei + 1n }) ?? ''), refusal({ amountWei: f.freeWei + 1n }) ?? '')
  const p = pos()
  const price = 59.4
  // the position's value now: its range (say $19.20) and what it keeps beside it, at today's prices; holding: the opening coins
  const tokUsd = 0.17
  const value = (x: PosRec, rangeUsd: number) => rangeUsd + (Number(BigInt(x.spareEth ?? '0')) / 1e18) * price
  const holdUsd = (x: PosRec) => x.hold!.tokens * tokUsd + x.hold!.eth * price
  const v0 = value(p, 19.2), pnl0 = v0 - p.depositedUsd, vsHold0 = v0 - holdUsd(p)
  const r = addToPick(p, w(0.84), price)
  const v1 = value(p, 19.2)
  check('pickAdd: the coin waits beside the range for the re-centre', p.spareEth === (w(0.040893) + w(0.84)).toString())
  check('pickAdd: the deposit grows by the amount, in coins and dollars', Math.abs(p.depositedEth - (0.3651 + 0.84)) < 1e-12 && Math.abs(p.depositedUsd - (21.909 + 0.84 * price)) < 1e-9 && r.before.depositedUsd === 21.909 && r.after.depositedUsd === p.depositedUsd)
  check("pickAdd: holding's native leg grows by the amount, its token leg does not", Math.abs(p.hold!.eth - (0.16815697191964285 + 0.84)) < 1e-12 && p.hold!.tokens === 58.26484256628986)
  check('pickAdd: the added money is no profit or loss against the deposit (P&L, stop loss)', Math.abs(v1 - p.depositedUsd - pnl0) < 1e-9, `${pnl0.toFixed(4)} -> ${(v1 - p.depositedUsd).toFixed(4)}`)
  check('pickAdd: nor against holding', Math.abs(v1 - holdUsd(p) - vsHold0) < 1e-9, `${vsHold0.toFixed(4)} -> ${(v1 - holdUsd(p)).toFixed(4)}`)
  const old = { ...pos(), hold: undefined, rebalances: 3 } as PosRec
  addToPick(old, w(0.5), price)
  check('pickAdd: an estimated holding baseline is written down before the deposit grows', Math.abs(old.hold!.eth - (0.3651 / 2 + 0.5)) < 1e-12 && Math.abs(old.hold!.tokens - 0.3651 / 2 / 0.0032) < 1e-9)
  check('pickAdd: nothing to add is refused', throws(() => addToPick(pos(), 0n, price)))
  const hold = (key: string, x: number, at: number, filled?: boolean): CapitalHold => ({ key, wei: w(x).toString(), usd: x * price, at, filled })
  check('pickAdd: the HYPE held for the owners is used by the addition (what is left under $1 goes)', useHolds([hold('a', 0.845, 1)], w(0.84), price).length === 0)
  const left = useHolds([hold('old', 0.5, 1), hold('done', 0.9, 2, true)], w(0.84), price)
  check('pickAdd: a filled move is used first, then the oldest; the rest stays held', left.length === 2 && holdsWei(left) === w(0.5) + w(0.9) - w(0.84) && left.find((h) => h.key === 'done')!.wei === w(0.06).toString() && left.find((h) => h.key === 'old')!.wei === w(0.5).toString(), JSON.stringify(left))
  check('pickAdd: holds count together', holdsWei([hold('a', 0.3, 1), hold('b', 0.2, 2)]) === w(0.5) && holdsWei(undefined) === 0n)
}

// ---------------------------------------------------------------- capital actions need the second step

{
  const on = { ADMIN_OWNER_ACTIONS: 'on' }
  check('bridgeCapital and pickAdd are owner actions', OWNER_ACTIONS.has('bridgeCapital') && OWNER_ACTIONS.has('pickAdd') && !OWNER_ACTIONS.has('capitalIncoming'))
  check('bridgeCapital and pickAdd plan with the token alone, and send only with the second step', adminRefusal('bridgeCapital', { usd: 50 }, false) === null && adminRefusal('pickAdd', { id: 'ely-p73', usd: 50 }, false) === null && /second step/.test(adminRefusal('bridgeCapital', { usd: 50, send: true }, false) ?? '') && /second step/.test(adminRefusal('pickAdd', { id: 'ely-p73', send: true }, false) ?? '') && adminRefusal('pickAdd', { send: true }, ownerActionsOn(on)) === null)
}

// ---------------------------------------------------------------- alerts (server/alerts.ts)
{
  const body = stopAlertBody({ title: 'Stop loss closed the SPY/USDG dollar pick', detail: 'Stop loss: worth $80.00 against $100.00 put in.', chain: 'robinhood', tx: '0xabc', explorer: 'https://explorer.example' })
  check('stop alert: the webhook gets {title, detail, chain, tx}, and the one line Slack and Discord show', body.title.startsWith('Stop loss') && body.detail.startsWith('Stop loss: worth') && body.chain === 'robinhood' && body.tx === '0xabc' && body.text === body.content && body.text.includes('robinhood') && body.text.includes('https://explorer.example/tx/0xabc'))
  check('stop alert: no transaction is null, not missing', stopAlertBody({ title: 'a', detail: 'b', chain: 'elysium' }).tx === null)
  const now = Date.UTC(2026, 11, 12)
  const evs = [{ t: now - 25 * H, kind: 'alert' }, { t: now - 2 * H, kind: 'alert' }, { t: now - H, kind: 'exit' }, { t: now - 60_000, kind: 'alert' }]
  const recent = recentAlerts(evs, now)
  check('health lists the stop alerts of the last 24 hours, newest first', recent.length === 2 && recent[0].t === now - 60_000 && recent.every((e) => e.kind === 'alert'))
  const held = [{ label: 'HYPE/KNTQ (p12)', usd: 120 }, { label: 'SPY/USDG dollar pick (d3)', usd: 150.5 }]
  const off = stopsOffProblem({ agentModeLive: false, liveBlocked: null, isLive: false, held })
  check('stops off: AGENT_MODE not live with live positions is a problem naming the setting and every position', !!off && off.includes('AGENT_MODE') && off.includes('HYPE/KNTQ (p12), $120.00') && off.includes('SPY/USDG dollar pick (d3), $150.50') && off.includes('2 live positions'), off ?? '')
  const refused = stopsOffProblem({ agentModeLive: true, liveBlocked: 'the RPC is on chain 1', isLive: false, held: held.slice(0, 1) })
  check('stops off: live mode refused names the reason', !!refused && refused.includes('live mode is refused (the RPC is on chain 1)') && refused.includes('1 live position has'))
  check('stops off: nothing to report while live, or with no live position', stopsOffProblem({ agentModeLive: true, liveBlocked: null, isLive: true, held }) === null && stopsOffProblem({ agentModeLive: false, liveBlocked: null, isLive: false, held: [] }) === null)

  // the webhook: fire and forget, never throws, gives up after its timeout
  let posted: { url: string; body: Record<string, unknown> } | null = null
  const okFetch = (async (url: string, init: RequestInit) => {
    posted = { url, body: JSON.parse(String(init.body)) }
    return new Response('ok')
  }) as unknown as typeof fetch
  const t0 = Date.now()
  sendStopAlert({ title: 'Stop: exited KNTQ', detail: 'Stop loss: worth $40 against $100 put in.', chain: 'elysium', tx: '0x1' }, 'https://hooks.example/x', okFetch)
  const returnedIn = Date.now() - t0
  await new Promise((r) => setTimeout(r, 20))
  const got = posted as { url: string; body: Record<string, unknown> } | null
  check('stop alert: posted to ALERT_WEBHOOK_URL with title, detail, chain and tx, without the caller waiting', returnedIn < 20 && !!got && got.url === 'https://hooks.example/x' && got.body.title === 'Stop: exited KNTQ' && got.body.chain === 'elysium' && got.body.tx === '0x1' && typeof got.body.detail === 'string')
  const hang = ((_: string, init: RequestInit) => new Promise((_r, reject) => init.signal?.addEventListener('abort', () => reject(new Error('aborted'))))) as unknown as typeof fetch
  const t1 = Date.now()
  // AbortSignal.timeout's timer does not hold the process open (a real request's socket does)
  const keep = setTimeout(() => {}, 5_000)
  const slow = await postWebhook({ x: 1 }, 50, 'https://hooks.example/slow', hang)
  clearTimeout(keep)
  check('a webhook that never answers is given up on at the timeout, without throwing', slow === false && Date.now() - t1 < 1_000 && STOP_ALERT_TIMEOUT_MS === 5_000)
  const down = await postWebhook({ x: 1 }, 50, 'https://hooks.example/down', (async () => { throw new Error('ECONNREFUSED') }) as unknown as typeof fetch)
  check('a webhook that is down is logged, never thrown', down === false)
  check('no webhook set: nothing is sent', (await postWebhook({ x: 1 }, 50, '')) === false)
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
