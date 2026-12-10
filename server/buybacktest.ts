// npm run buyback-test -- <token address>   (defaults to RATCHET_ADDRESS)
// Finds the pool the agent would buy RATCHET in, exactly as the agent does, and simulates one
// buy-and-burn with eth_simulateV1 from a throwaway address. Spends nothing and needs no key.
// Run it on launch day, before setting RATCHET_ADDRESS on the server. Exits non-zero on failure.
import { formatEther, formatUnits, parseEther, type Address } from 'viem'
import { erc20Abi, NET, pub } from './agent/chain.ts'
import { findRatchetPool } from './agent/ratchetPool.ts'
import { buyAndBurn } from './agent/trader.ts'

const token = (process.argv[2] ?? process.env.RATCHET_ADDRESS ?? process.env.BELLOWS_ADDRESS ?? '') as Address
if (!/^0x[0-9a-fA-F]{40}$/.test(token)) {
  console.error('usage: npm run buyback-test -- <token address>')
  process.exit(2)
}
const ethIn = parseEther(process.env.BUYBACK_TEST_ETH ?? (NET.native === 'ETH' ? '0.005' : '0.25'))
const [sym, decimals] = await Promise.all([
  pub.readContract({ address: token, abi: erc20Abi, functionName: 'symbol' }).catch(() => '?'),
  pub.readContract({ address: token, abi: erc20Abi, functionName: 'decimals' }).catch(() => 18),
])
console.log(`${NET.name}: looking for the ${sym} pool`)
const pool = await findRatchetPool(token)
if (!pool) {
  console.error(`FAILED: no v4 pool of ${sym} against ${NET.native} or WETH found`)
  process.exit(1)
}
const k = pool.key
console.log(`pool ${pool.id}`)
console.log(`  ${k.currency0} / ${k.currency1} · fee ${k.fee} · tick spacing ${k.tickSpacing} · hook ${k.hooks} · liquidity ${pool.liquidity} · quotable ${pool.quotable}`)
const res = await buyAndBurn(k, token, ethIn, ethIn * 10n)
if (!res.ok) {
  console.error(`FAILED: buy and burn of ${formatEther(ethIn)} ${NET.native} would revert: ${res.error}`)
  process.exit(1)
}
console.log(`PASSED: ${formatEther(ethIn)} ${NET.native} buys and burns ${formatUnits(res.burned, decimals)} ${sym} in one transaction`)
