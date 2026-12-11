// Checks the strategy replay on made-up swaps where the right answer is known.
//   npm run pools-test
import { evaluate, perDay, perUnit, rangeTicks, run, sqrtAt, tickOf, type Series } from './strategy.ts'

let failed = 0
const check = (name: string, ok: boolean, detail = '') => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? `  (${detail})` : ''}`)
  if (!ok) failed++
}

// a pool of an 18-decimal coin against a 6-decimal dollar, near $50
const pool = { d0: 18, d1: 6, fee: 3000, tickSpacing: 60, quoteIs1: true }
const sAt = (price: number) => Math.sqrt(price * 10 ** (pool.d1 - pool.d0))
const L = 1e17

/** Swaps every 30 s for `days`, the price following `path(t in days)`, each swap paying `usd` in. */
function series(days: number, path: (d: number) => number, usd = 200): Series {
  const x: Series = { t: [], s: [], L: [], f0: [], f1: [] }
  const t0 = 1_700_000_000
  for (let t = 0; t < days * 86_400; t += 30) {
    const price = path(t / 86_400)
    x.t.push(t0 + t)
    x.s.push(sAt(price))
    x.L.push(L)
    // alternate sides: dollars in, then coins in
    const buy = (t / 30) % 2 === 0
    x.f0.push(buy ? 0 : ((usd / price) * 1e18 * pool.fee) / 1e6)
    x.f1.push(buy ? (usd * 1e6 * pool.fee) / 1e6 : 0)
  }
  return x
}

// 1. Liquidity maths: one unit at the middle of [sa, sb] holds the textbook amounts.
{
  const s = sAt(50)
  const [a0, a1] = perUnit(s, s / Math.sqrt(1.1), s * Math.sqrt(1.1))
  const want0 = 1 / s - 1 / (s * Math.sqrt(1.1))
  const want1 = s - s / Math.sqrt(1.1)
  check('amounts per unit of liquidity', Math.abs(a0 / want0 - 1) < 1e-12 && Math.abs(a1 / want1 - 1) < 1e-12)
  const [b0, b1] = perUnit(s * 2, s / Math.sqrt(1.1), s * Math.sqrt(1.1))
  check('above the range it is all token1', b0 === 0 && b1 > 0)
}

// 2. Ranges snap to the tick spacing and stay centred.
{
  const s = sAt(50)
  const [tl, tu] = rangeTicks({ id: 'x', label: 'x', width: 0.05, rebalanceAfterSec: null }, s, 60)
  check('range snapped to spacing', tl % 60 === 0 && tu % 60 === 0, `${tl}..${tu}`)
  const mid = tickOf(s)
  check('range around the price', tl < mid && tu > mid && Math.abs(tu - mid - (mid - tl)) <= 60)
  check('±5% is about ±5%', Math.abs((sqrtAt(tu) / s) ** 2 - 1.05) < 0.01)
}

// 3. A flat price with steady fees: a position earns its share and never loses to holding.
{
  const x = series(3, () => 50)
  const r = run(x, pool, { id: 'w', label: '±5%', width: 0.05, rebalanceAfterSec: null }, x.t[0], x.t[x.t.length - 1], 1000, 0)!
  const swaps = x.t.length
  // pool fees in dollars over the period, and the share our liquidity should take
  const feesUsd = swaps * 200 * 0.003
  const s = sAt(50)
  const [tl, tu] = rangeTicks({ id: 'w', label: '', width: 0.05, rebalanceAfterSec: null }, s, 60)
  const [u0, u1] = perUnit(s, sqrtAt(tl), sqrtAt(tu))
  const l = 1000 / ((u0 * s * s + u1) / 1e6)
  const want = feesUsd * (l / (L + l))
  check('fees are the liquidity share of the pool fees', Math.abs(r.feesQ / want - 1) < 0.01, `${r.feesQ.toFixed(2)} vs ${want.toFixed(2)}`)
  check('flat price: value equals holding plus fees', Math.abs(r.valueQ - r.holdQ - r.feesQ) < 1e-6)
  check('always in range', r.inRangeSec / r.totalSec > 0.999)
  const rep = evaluate(x, pool, { depositQ: 1000, gasQ: 0.02 })
  check('flat price with fees: verdict provide', rep.verdict === 'provide', rep.best?.spec.label)
  check('flat price: the tightest range wins', (rep.best?.spec.width ?? 1) <= 0.005, rep.best?.spec.label)
}

// 4. A steady trend with tiny fees: liquidity loses to holding, and the replay says so.
{
  const x = series(4, (d) => 50 * Math.exp(0.15 * d), 0.01)
  const rep = evaluate(x, pool, { depositQ: 1000, gasQ: 0.02 })
  check('trend without fees: verdict avoid', rep.verdict === 'avoid', `${rep.best?.spec.label}, median ${rep.best?.windows.medianVsHoldPct.toFixed(3)}%`)
  check('reasons are given', rep.reasons.length >= 2)
}

// 5. Leaving the range: a static position stops earning; a re-centring one keeps earning and pays for it.
{
  const x = series(2, (d) => (d < 0.5 ? 50 : 60))
  const stay = run(x, pool, { id: 'a', label: '', width: 0.02, rebalanceAfterSec: null }, x.t[0], x.t[x.t.length - 1], 1000, 0)!
  const move = run(x, pool, { id: 'b', label: '', width: 0.02, rebalanceAfterSec: 3600 }, x.t[0], x.t[x.t.length - 1], 1000, 0.5)!
  check('out of range, no fees', stay.inRangeSec / stay.totalSec < 0.3, `${((stay.inRangeSec / stay.totalSec) * 100).toFixed(0)}% in range`)
  check('re-centred once, after an hour out', move.rebalances === 1, `${move.rebalances}`)
  check('re-centring cost was paid', move.costsQ > 0.5)
  check('re-centring earned more fees', move.feesQ > stay.feesQ * 2)
}

// 6. Too little trading is called out, not judged.
{
  const x = series(0.02, () => 50)
  const rep = evaluate(x, pool, { depositQ: 1000, gasQ: 0 })
  check('thin pool: verdict thin', rep.verdict === 'thin')
}

// 7. A flat price in a pool so deep that our share of the fees is a rounding error: no reason to provide.
{
  const x = series(3, () => 50)
  x.L = x.L.map((l) => l * 1e5)
  const rep = evaluate(x, pool, { depositQ: 1000, gasQ: 0.02 })
  check('an edge too small to notice: verdict avoid', rep.verdict === 'avoid', `median ${rep.best?.windows.medianVsHoldPct.toFixed(5)}% a day`)
  check('it says the range only matched holding', rep.reasons.some((r) => r.includes('only about matched holding')))
}

// 8. Money per day: fees less gas less IL is what the position made over holding, less the gas to open it.
{
  const x = series(2, (d) => (d < 0.5 ? 50 : 60))
  const r = run(x, pool, { id: 'c', label: '', width: 0.02, rebalanceAfterSec: 3600 }, x.t[0], x.t[x.t.length - 1], 1000, 0.5)!
  const d = perDay(r, 0.5)
  const days = r.totalSec / 86_400
  check('per day: net is the gap to holding less the opening gas', Math.abs(d.netQ * days - (r.valueQ - r.holdQ - 0.5)) < 1e-6, `${d.netQ.toFixed(4)} a day`)
  check('per day: gas counts the open and each re-centre', Math.abs(d.gasQ * days - (r.rebalances + 1) * 0.5) < 1e-9)
  check('per day: a price move costs IL', d.ilQ > 0, d.ilQ.toFixed(4))
  const flat = series(2, () => 50)
  const f = perDay(run(flat, pool, { id: 'd', label: '', width: 0.02, rebalanceAfterSec: null }, flat.t[0], flat.t[flat.t.length - 1], 1000, 0)!, 0)
  check('per day: a flat price costs no IL', Math.abs(f.ilQ) < 1e-6 && f.feesQ > 0, `IL ${f.ilQ.toExponential(2)}, fees ${f.feesQ.toFixed(4)}`)
}

console.log(failed ? `\n${failed} check(s) failed` : '\nall checks passed')
process.exit(failed ? 1 : 0)
