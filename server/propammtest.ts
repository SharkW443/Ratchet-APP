// CHAIN=robinhood npm run propamm-test -- [hours]
// Replays the last few hours of native/stable swaps on this chain's Uniswap pools against a
// simulated prop AMM (see propamm/sim.ts) and prints what it would have made, per day, for a grid
// of spreads and update delays. Reads public data only; spends nothing and needs no key.
import { NET, pub } from './agent/chain.ts'
import { loadFair, loadFlow, type Trade } from './propamm/flow.ts'
import { basis, fairAt, simulate, type Params } from './propamm/sim.ts'

const hours = Number(process.argv[2] ?? process.env.PROPAMM_HOURS ?? 2)
const symbol = NET.native === 'ETH' ? 'ETHUSDT' : `${NET.native}USDT`
const usd = (n: number) => `${n < 0 ? '-' : ''}$${Math.abs(n).toLocaleString('en-US', { maximumFractionDigits: 0 })}`
const pad = (s: string | number, n: number) => String(s).padStart(n)

console.log(`${NET.name}: loading ${hours}h of ${NET.native}/USD swaps and Binance ${symbol} prices…`)
const flow = await loadFlow(hours)
const fair0 = fairAt(await loadFair(symbol, flow.from, flow.to))
const b = basis(flow.trades, fair0)
const fair = (t: number) => fair0(t) * b
const span = flow.to - flow.from
const perDay = 86_400 / span
const nativeUsd = fair(flow.to)
const gasPrice = await pub.getGasPrice()
const updateGasUsd = ((Number(gasPrice) * 60_000) / 1e18) * nativeUsd

// Sanity: a buy should leave the pool's mid higher than the previous swap in that pool left it.
const prev = new Map<string, number>()
let checked = 0
let agree = 0
for (const x of flow.trades) {
  const m = prev.get(x.pool)
  if (m) {
    checked++
    if (x.buy === x.mid > m) agree++
  }
  prev.set(x.pool, x.mid)
}

// How informed is the flow: what the pools' LPs made on it, marked out against fair value.
const lpMarkout = (list: Trade[], sec: number) => list.reduce((s, x) => s + (x.buy ? x.native * (x.price - fair(x.t + sec)) : x.native * (fair(x.t + sec) - x.price)), 0)
const vol = flow.trades.reduce((s, x) => s + x.usd, 0)

console.log(`\nWindow ${(span / 3600).toFixed(1)}h · ${flow.trades.length.toLocaleString('en-US')} swaps · ${usd(vol)} (${usd(vol * perDay)} a day) · ${NET.native} ${usd(nativeUsd)} · pool/Binance basis ${b.toFixed(5)}`)
console.log(`Side check: ${checked ? ((agree / checked) * 100).toFixed(1) : '-'}% of swaps moved their pool's price the expected way`)
for (const p of flow.pools) console.log(`  ${p.name.padEnd(9)} ${pad(p.trades.toLocaleString('en-US'), 7)} swaps  ${pad(usd(p.usd * perDay), 12)} a day`)
for (const sec of [5, 30, 120]) {
  const m = lpMarkout(flow.trades, sec)
  console.log(`  Pool LPs' markout after ${sec}s: ${usd(m * perDay)} a day (${((m / vol) * 1e4).toFixed(2)} bps of volume, fees included)`)
}
console.log(`Gas per price push ≈ $${updateGasUsd.toFixed(4)} (${(Number(gasPrice) / 1e9).toFixed(3)} gwei × 60k gas)`)

const base: Params = { halfSpreadBps: 0, latencySec: 1, maxTradeUsd: 5_000, markoutSec: 30, hedgeBps: 2, updateThresholdBps: 1, updateGasUsd }
console.log(`\nSimulated prop AMM, per day · fills up to ${usd(base.maxTradeUsd)} a trade · hedge ${base.hedgeBps} bps · pushes a price when fair moves ${base.updateThresholdBps} bp`)
console.log(`${'delay'.padEnd(6)}${pad('spread', 8)}${pad('wins', 8)}${pad('volume', 12)}${pad('markout', 10)}${pad('hedge', 9)}${pad('gas', 8)}${pad('net@30s', 10)}${pad('net@5s', 9)}${pad('net@120s', 10)}`)
let best = { net: -Infinity, row: '' }
for (const latencySec of [1, 2, 3]) {
  for (const halfSpreadBps of [0.5, 1, 2, 3, 5, 10, 20, 30]) {
    const p = { ...base, latencySec, halfSpreadBps }
    const r = simulate(flow.trades, fair0, b, p, flow.from, flow.to)
    const r5 = simulate(flow.trades, fair0, b, { ...p, markoutSec: 5 }, flow.from, flow.to)
    const r120 = simulate(flow.trades, fair0, b, { ...p, markoutSec: 120 }, flow.from, flow.to)
    const row = `${(latencySec + 's').padEnd(6)}${pad(halfSpreadBps + 'bp', 8)}${pad(Math.round(r.won * perDay).toLocaleString('en-US'), 8)}${pad(usd(r.volumeUsd * perDay), 12)}${pad(usd(r.grossUsd * perDay), 10)}${pad(usd(-r.hedgeUsd * perDay), 9)}${pad(usd(-r.gasUsd * perDay), 8)}${pad(usd(r.netUsd * perDay), 10)}${pad(usd(r5.netUsd * perDay), 9)}${pad(usd(r120.netUsd * perDay), 10)}`
    console.log(row)
    if (r.netUsd > best.net) best = { net: r.netUsd, row }
  }
}
console.log(`\nBest at 30s markout: ${best.row.trim().replace(/\s+/g, ' ')}`)

// The live quoter widens the side a fast move runs toward (PROPAMM_VOL_MULT). Same flow, 1 s delay.
const mults = [0, 1, 2, 4]
console.log(`\nAdaptive spread, 1 s delay, net a day at 30 s markout (and at 2 min)`)
console.log(`${'spread'.padEnd(8)}${mults.map((m) => pad(`×${m}`, 20)).join('')}`)
for (const halfSpreadBps of [2, 3, 5, 8, 10, 15, 20, 30]) {
  const cells = mults.map((volMult) => {
    const p = { ...base, latencySec: 1, halfSpreadBps, volMult }
    const r = simulate(flow.trades, fair0, b, p, flow.from, flow.to)
    const r120 = simulate(flow.trades, fair0, b, { ...p, markoutSec: 120 }, flow.from, flow.to)
    return pad(`${usd(r.netUsd * perDay)} (${usd(r120.netUsd * perDay)})`, 20)
  })
  console.log(`${(halfSpreadBps + 'bp').padEnd(8)}${cells.join('')}`)
}
