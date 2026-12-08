// npm run selftest
// Runs the agent's whole position lifecycle against current Robinhood Chain state with
// eth_simulateV1: buy a live token, approve, mint up-only rungs and a two-sided range,
// collect, burn, sell back. Uses a throwaway address with a simulated ETH balance, so it
// needs no key and spends nothing. Exits non-zero if any step reverts.
import { decodeEventLog, formatEther, parseEther, type Address, type Hex } from 'viem'
import { ADDR, ETH, erc20Abi, poolManagerEvents, positionManagerAbi, pub } from './agent/chain.ts'
import { amountsFor, floorTick, liquidityFor1, liquidityForAmounts, priceFromSqrt, sqrtAtTick, tickForPrice } from './agent/math.ts'
import { approvalTxs, balanceOfCall, burnTx, collectTx, mintTx, poolId, quoteExactIn, simulate, slippageMin, slot0, swapTx, type PoolKey } from './agent/v4.ts'

const ME: Address = '0x7e57000000000000000000000000000000007e57'

async function findActivePool(): Promise<PoolKey> {
  const latest = await pub.getBlockNumber()
  const init = await pub.getLogs({ address: ADDR.poolManager, event: poolManagerEvents[0], args: { currency0: ETH }, fromBlock: latest - 200_000n, toBlock: latest })
  const keys = new Map<Hex, PoolKey>()
  for (const l of init) {
    const a = l.args
    if (a.hooks !== ETH || a.fee !== 10000) continue
    keys.set(a.id!, { currency0: ETH, currency1: a.currency1!, fee: a.fee!, tickSpacing: a.tickSpacing!, hooks: ETH })
  }
  const swaps = await pub.getLogs({ address: ADDR.poolManager, event: poolManagerEvents[1], args: { id: [...keys.keys()].slice(0, 100) }, fromBlock: latest - 3_000n, toBlock: latest })
  const n = new Map<Hex, number>()
  for (const s of swaps) n.set(s.args.id!, (n.get(s.args.id!) ?? 0) + 1)
  const best = [...n.entries()].sort((a, b) => b[1] - a[1])[0]
  if (!best) throw new Error('no active hookless 1% ETH pool found in the last ~6h')
  console.log(`pool ${best[0]} (${best[1]} swaps in the last 3k blocks)`)
  return keys.get(best[0])!
}

function check(label: string, r: { status: boolean; error?: string; gasUsed: bigint }) {
  console.log(`${r.status ? 'ok  ' : 'FAIL'} ${label.padEnd(28)} gas ${r.gasUsed}${r.error ? '  ' + r.error : ''}`)
  if (!r.status) process.exitCode = 1
}

async function main() {
  const key = await findActivePool()
  const id = poolId(key)
  const token = key.currency1
  const [symbol, decimals] = await Promise.all([
    pub.readContract({ address: token, abi: erc20Abi, functionName: 'symbol' }),
    pub.readContract({ address: token, abi: erc20Abi, functionName: 'decimals' }),
  ])
  const s0 = await slot0(id)
  const price = priceFromSqrt(s0.sqrtP, decimals)
  console.log(`${symbol}: ${price.toExponential(4)} ETH, tick ${s0.tick}, fee ${key.fee}, spacing ${key.tickSpacing}`)

  // 1. buy
  const ethIn = parseEther('0.01')
  const quoted = await quoteExactIn(key, true, ethIn)
  const buy = swapTx(key, true, ethIn, slippageMin(quoted))
  const r1 = await simulate(ME, [buy, balanceOfCall(token, ME)], { [ME]: { balance: parseEther('5') } })
  check('buy 0.01 ETH', r1[0])
  const bought = BigInt(r1[1].returnData)
  console.log(`     quoted ${quoted}, received ${bought} ${symbol}`)
  if (!r1[0].status) return

  // 2. rungs: half the tokens in 4 up-only rungs from +2% to +200%; the other half in a two-sided range
  const half = bought / 2n
  const bounds = [1.02, 1.32, 1.72, 2.25, 3.0].map((m) => floorTick(tickForPrice(price * m, decimals), key.tickSpacing))
  const mints = []
  for (let i = 0; i < 4; i++) {
    const tickUpper = bounds[i]
    const tickLower = bounds[i + 1] < tickUpper ? bounds[i + 1] : tickUpper - key.tickSpacing
    const per = half / 4n
    const L = liquidityFor1(sqrtAtTick(tickLower), sqrtAtTick(tickUpper), (per * 999n) / 1000n)
    mints.push({ tickLower, tickUpper, liquidity: L, amount0Max: 0n, amount1Max: per })
  }
  const lo = floorTick(tickForPrice(price * 1.8, decimals), key.tickSpacing)
  const hi = floorTick(tickForPrice(price / 1.8, decimals), key.tickSpacing) + key.tickSpacing
  const ethSide = parseEther('0.005')
  const Lr = (liquidityForAmounts(s0.sqrtP, lo, hi, ethSide, half) * 99n) / 100n
  const need = amountsFor(s0.sqrtP, lo, hi, Lr)
  const approvals = await approvalTxs(token, ME)
  const next = await pub.readContract({ address: ADDR.positionManager, abi: positionManagerAbi, functionName: 'nextTokenId' })
  const ids = [0n, 1n, 2n, 3n, 4n].map((i) => next + i)
  const mintAll = mintTx(key, [...mints, { tickLower: lo, tickUpper: hi, liquidity: Lr, amount0Max: need[0] + need[0] / 50n, amount1Max: half }], ME)
  const collect = collectTx(key, ids, ME)
  const burn = burnTx(key, ids.map((tokenId) => ({ tokenId, amount0Min: 0n, amount1Min: 0n })), ME)
  const r2 = await simulate(ME, [buy, ...approvals, mintAll, collect, burn, balanceOfCall(token, ME)], { [ME]: { balance: parseEther('5') } })
  check('buy', r2[0])
  approvals.forEach((t, i) => check(t.label, r2[1 + i]))
  const mi = 1 + approvals.length
  check('mint 4 rungs + 1 range', r2[mi])
  const minted = r2[mi].logs
    .filter((l) => l.address.toLowerCase() === ADDR.positionManager && l.topics.length === 4)
    .map((l) => decodeEventLog({ abi: positionManagerAbi, data: l.data, topics: l.topics as [Hex, ...Hex[]] }))
    .filter((e) => e.eventName === 'Transfer')
  console.log(`     minted NFTs: ${minted.map((e) => (e.args as { id: bigint }).id).join(', ')}`)
  check('collect fees', r2[mi + 1])
  check('burn all positions', r2[mi + 2])
  const after = BigInt(r2[mi + 3].returnData)
  console.log(`     tokens back in wallet after burn: ${after} (bought ${bought})`)

  // 3. sell everything back
  const sellQuote = await quoteExactIn(key, false, bought).catch(() => 0n)
  const sell = swapTx(key, false, after, 0n)
  const r3 = await simulate(ME, [buy, ...approvals, mintAll, burn, sell], { [ME]: { balance: parseEther('5') } })
  check('sell back to ETH', r3[r3.length - 1])
  const bal = await pub.getBalance({ address: ME })
  console.log(`     sell quote for the full buy: ${formatEther(sellQuote)} ETH; wallet balance unchanged on chain: ${formatEther(bal)} ETH`)
  console.log(process.exitCode ? '\nSELFTEST FAILED' : '\nSELFTEST PASSED')
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
