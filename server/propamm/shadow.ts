// Runs the prop AMM engine on its own for a few minutes and prints what it does: the price it
// quotes, the swaps it would have won, and the book. Shadow mode unless PROPAMM_MODE says live.
//   CHAIN=robinhood npm run propamm-shadow -- [minutes]
import { PropAmm } from './quoter.ts'

const minutes = Number(process.argv[2] ?? 5)
const amm = new PropAmm()
await amm.start()
const usd = (x: number, d = 2) => `$${x.toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d })}`
const t0 = Date.now()
let printed = 0

const timer = setInterval(() => {
  const v = amm.view()
  const q = v.quote
  const line = [
    `${Math.round((Date.now() - t0) / 1000)}s`,
    v.status + (v.reason ? ` (${v.reason})` : ''),
    `fair ${usd(v.fair)} [${v.feed.source}, basis ${v.basis.toFixed(5)}]`,
    q ? `bid ${usd(q.bid)} ask ${usd(q.ask)} (${q.ageSec.toFixed(1)}s)` : 'no quote',
    `seen ${v.flow.trades} swaps / ${usd(v.flow.usd, 0)}`,
    `fills ${v.fills} / ${usd(v.volumeUsd, 0)}`,
    `edge ${usd(v.edgeUsd)}`,
    `pushes ${v.pushes} (gas ${usd(v.gasUsd, 4)})`,
    `P&L ${usd(v.pnlUsd)}`,
  ]
  console.log(line.join(' · '))
  for (const f of v.recent.slice(0, v.fills - printed).reverse()) {
    console.log(`   fill: trader ${f.side}s ${f.native.toFixed(4)} ${v.native} for ${usd(f.usd)} at ${usd(f.price)} (fair ${usd(f.fair)}, edge ${usd(f.side === 'buy' ? (f.price - f.fair) * f.native : (f.fair - f.price) * f.native, 3)}) via ${f.ref}`)
  }
  printed = v.fills
  if (Date.now() - t0 > minutes * 60_000) {
    clearInterval(timer)
    amm.stop()
    const m = v.markouts
    console.log(`\nafter ${minutes} min: ${v.fills} fills, ${usd(v.volumeUsd)} volume, edge at fill ${usd(v.edgeUsd)}, markouts 5s ${usd(m.m5.usd)} (${m.m5.n}) · 30s ${usd(m.m30.usd)} (${m.m30.n}) · 2m ${usd(m.m120.usd)} (${m.m120.n}), gas ${usd(v.gasUsd, 4)}, P&L vs holding ${usd(v.pnlUsd)}`)
    console.log(`inventory ${v.inventory.native.toFixed(4)} ${v.native} + ${usd(v.inventory.stable)} (started ${v.start.native.toFixed(4)} + ${usd(v.start.stable)})`)
    process.exit(0)
  }
}, 10_000)
