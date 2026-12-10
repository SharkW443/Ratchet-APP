// npm run selftest
// Runs the agent's whole position lifecycle against current chain state (CHAIN=robinhood|elysium) with
// eth_simulateV1: buy a live token, approve, mint up-only rungs and a two-sided range,
// collect, burn, sell back. Uses a throwaway address with a simulated native balance, so it
// needs no key and spends nothing. Exits non-zero if any step reverts.
import { decodeEventLog, formatEther, parseEther, type Address, type Hex } from 'viem'
import { ADDR, ETH, erc20Abi, NET, poolManagerEvents, positionManagerAbi, pub } from './agent/chain.ts'
import { amountsFor, floorTick, liquidityFor1, liquidityForAmounts, priceFromSqrt, sqrtAtTick, tickForPrice } from './agent/math.ts'
import { approvalTxs, balanceOfCall, burnTx, collectTx, mintTx, poolId, quoteExactIn, simulate, slippageMin, slot0, swapTx, type PoolKey } from './agent/v4.ts'

const ME: Address = '0x7e57000000000000000000000000000000007e57'

async function findActivePools(max = 3): Promise<PoolKey[]> {
  const found: PoolKey[] = []
  const latest = await pub.getBlockNumber()
  const init = await pub.getLogs({ address: ADDR.poolManager, event: poolManagerEvents[0], args: { currency0: ETH }, fromBlock: latest - 400_000n, toBlock: latest })
  const keys = new Map<Hex, PoolKey>()
  for (const l of init) {
    const a = l.args
    if (a.hooks !== ETH || !NET.launchFees.includes(a.fee!)) continue
    keys.set(a.id!, { currency0: ETH, currency1: a.currency1!, fee: a.fee!, tickSpacing: a.tickSpacing!, hooks: ETH })
  }
  const n = new Map<Hex, number>()
  const all = [...keys.keys()]
  for (let i = 0; i < all.length; i += 100) {
    const swaps = await pub.getLogs({ address: ADDR.poolManager, event: poolManagerEvents[1], args: { id: all.slice(i, i + 100) }, fromBlock: latest - 30_000n, toBlock: latest })
    for (const s of swaps) n.set(s.args.id!, (n.get(s.args.id!) ?? 0) + 1)
  }
  // busiest first, skipping drained pools (price pinned at a tick limit, no liquidity, or no quote)
  for (const [id, count] of process.env.SELFTEST_ESTABLISHED ? [] : [...n.entries()].sort((a, b) => b[1] - a[1])) {
    const key = keys.get(id)!
    const s0 = await slot0(id)
    if (s0.liquidity === 0n || Math.abs(s0.tick) > 800_000) continue
    const ethIn = parseEther(NET.native === 'ETH' ? '0.01' : '0.25')
    const quoted = await quoteExactIn(key, true, ethIn).catch(() => 0n)
    if (quoted === 0n) continue
    // a token with a transfer tax delivers less than the pool quotes; the agent's gates refuse those
    // and one that cannot be sold right after a buy (a sell lock or cooldown) is refused by the gates too
    const approvals = await approvalTxs(key.currency1, ME)
    const r = await simulate(ME, [swapTx(key, true, ethIn, 0n), balanceOfCall(key.currency1, ME), ...approvals, swapTx(key, false, (quoted * 95n) / 100n, 0n)], { [ME]: { balance: parseEther('5') } }).catch(() => [])
    if (!r[0]?.status || BigInt(r[1]?.returnData ?? '0x0') * 100n < quoted * 99n) {
      console.log(`skipping ${id}: the buy does not deliver what the pool quotes (transfer tax or a blocked token)`)
      continue
    }
    if (!r[r.length - 1]?.status) {
      console.log(`skipping ${id}: the token cannot be sold right after a buy (${r[r.length - 1]?.error ?? 'no reason'})`)
      continue
    }
    console.log(`candidate pool ${id} (${count} swaps in the last 30k blocks)`)
    found.push(key)
    if (found.length >= max) break
  }
  // Launches come in waves, and some launch tokens refuse a step; an established hookless pool is
  // always the last candidate, so the run does not depend on what launched this week.
  const fallback = ESTABLISHED[NET.name]
  if (fallback) {
    const key: PoolKey = { currency0: ETH, currency1: fallback.token, fee: fallback.fee, tickSpacing: fallback.tickSpacing, hooks: ETH }
    const s0 = await slot0(poolId(key))
    if (s0.liquidity > 0n) {
      console.log(`candidate pool ${poolId(key)} (the established ${fallback.label} pool)`)
      found.push(key)
    }
  }
  if (found.length) return found
  throw new Error(`no active hookless ${NET.native} launch pool found on ${NET.name} recently`)
}

/** Hookless pools against the gas coin that trade every day (the Ratchet Picks), by chain name. */
const ESTABLISHED: Record<string, { label: string; token: Address; fee: number; tickSpacing: number }> = {
  'Robinhood Chain': { label: 'ETH/USDG 0.05%', token: '0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168', fee: 500, tickSpacing: 10 },
  Elysium: { label: 'HYPE/KNTQ', token: '0xe45a355d9e9cad2ad85f2d03e3ee3102a036acf0', fee: 3000, tickSpacing: 60 },
}

let failed = false
function check(label: string, r: { status: boolean; error?: string; gasUsed: bigint }) {
  console.log(`${r.status ? 'ok  ' : 'FAIL'} ${label.padEnd(28)} gas ${r.gasUsed}${r.error ? '  ' + r.error : ''}`)
  if (!r.status) failed = true
}

// Some launch tokens refuse a step for reasons of their own (a sale after a mint and burn, say).
// The run passes when one real pool completes the whole lifecycle; every refusal is printed.
async function main() {
  const pools = await findActivePools()
  for (const key of pools) {
    failed = false
    console.log(`\n== pool ${poolId(key)}`)
    await lifecycle(key)
    if (!failed) {
      console.log('\nSELFTEST PASSED')
      return
    }
    console.log(`     this token refused a step; ${pools.indexOf(key) + 1 < pools.length ? 'trying the next pool' : 'no pool left'}`)
  }
  process.exitCode = 1
  console.log('\nSELFTEST FAILED: no pool completed the lifecycle')
}

async function lifecycle(key: PoolKey) {
  const id = poolId(key)
  const token = key.currency1
  const [symbol, decimals] = await Promise.all([
    pub.readContract({ address: token, abi: erc20Abi, functionName: 'symbol' }),
    pub.readContract({ address: token, abi: erc20Abi, functionName: 'decimals' }),
  ])
  const s0 = await slot0(id)
  const price = priceFromSqrt(s0.sqrtP, decimals)
  console.log(`${symbol}: ${price.toExponential(4)} ${NET.native}, tick ${s0.tick}, fee ${key.fee}, spacing ${key.tickSpacing}`)

  // 1. buy
  const SIZE = NET.native === 'ETH' ? '0.01' : '0.25'
  const ethIn = parseEther(SIZE)
  const quoted = await quoteExactIn(key, true, ethIn)
  const buy = swapTx(key, true, ethIn, slippageMin(quoted))
  const r1 = await simulate(ME, [buy, balanceOfCall(token, ME)], { [ME]: { balance: parseEther('5') } })
  check(`buy ${SIZE} ${NET.native}`, r1[0])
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
  const ethSide = ethIn / 2n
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
  // the pool trades between simulations (0.1s blocks) and a launch token can move several percent in
  // between: the rerun's buy may bring fewer tokens, so sell half of what the first run got back
  const sell = swapTx(key, false, after / 2n, 0n)
  const r3 = await simulate(ME, [buy, ...approvals, mintAll, burn, sell], { [ME]: { balance: parseEther('5') } })
  check(`sell back to ${NET.native}`, r3[r3.length - 1])
  const bal = await pub.getBalance({ address: ME })
  console.log(`     sell quote for the full buy: ${formatEther(sellQuote)} ${NET.native}; wallet balance unchanged on chain: ${formatEther(bal)} ${NET.native}`)
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
