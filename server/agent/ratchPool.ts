// Find the pool the buyback buys RATCH in: a v4 pool of RATCH against ETH or WETH, hooks included
// (a launchpad pool like QHooks has one), chosen as the deepest pool that can actually be quoted.
import { parseEther, type Address, type Hex } from 'viem'
import { ADDR, ETH, poolManagerEvents, pub } from './chain.ts'
import { CONFIG } from './config.ts'
import { quoteExactIn, slot0, type PoolKey } from './v4.ts'

/** The RPCs cap eth_getLogs at 10M blocks a request (Robinhood Chain); stay under it. */
const WINDOW = 9_000_000n

export interface RatchPool { id: Hex; key: PoolKey; liquidity: bigint; quotable: boolean }

export async function findRatchPool(ratch: Address): Promise<RatchPool | undefined> {
  const latest = await pub.getBlockNumber()
  const ev = poolManagerEvents[0]
  const queries = [
    { currency0: ETH, currency1: ratch }, { currency0: ADDR.weth, currency1: ratch }, { currency0: ratch, currency1: ADDR.weth },
  ]
  const read = (fromBlock: bigint, toBlock: bigint) =>
    Promise.all(queries.map((args) => pub.getLogs({ address: ADDR.poolManager, event: ev, args, fromBlock, toBlock }))).then((x) => x.flat())
  // RATCH is new: the latest window first, then older windows until one has its pools
  let logs: Awaited<ReturnType<typeof read>> = []
  for (let hi = latest; !logs.length; hi -= WINDOW) {
    logs = await read(hi >= WINDOW ? hi - WINDOW + 1n : 0n, hi)
    if (hi < WINDOW) break
  }
  const found: RatchPool[] = []
  for (const l of logs) {
    const a = l.args
    if (CONFIG.ratchPoolId && a.id !== CONFIG.ratchPoolId) continue
    const sl = await slot0(a.id!).catch(() => undefined)
    if (!sl) continue
    const key: PoolKey = { currency0: a.currency0!, currency1: a.currency1!, fee: a.fee!, tickSpacing: a.tickSpacing!, hooks: a.hooks! }
    found.push({ id: a.id!, key, liquidity: sl.liquidity, quotable: false })
  }
  // deepest first; a hook can keep its own curve (v4 liquidity 0), so a quote decides
  found.sort((x, y) => (y.liquidity > x.liquidity ? 1 : y.liquidity < x.liquidity ? -1 : 0))
  for (const p of found) {
    const zeroForOne = p.key.currency1.toLowerCase() === ratch.toLowerCase()
    p.quotable = await quoteExactIn(p.key, zeroForOne, parseEther('0.001')).then((q) => q > 0n, () => false)
    if (p.quotable) return p
  }
  return found[0]
}
