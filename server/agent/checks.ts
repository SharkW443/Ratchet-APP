// The hard checks a token must pass before the agent risks money on it.
// Everything is read from the chain or simulated on current state; nothing is trusted from a website.
import { decodeEventLog, encodeFunctionData, maxUint160, maxUint256, parseAbi, parseEther, toFunctionSelector, type Address, type Hex } from 'viem'
import { ADDR, DEAD, ETH, erc20Abi, permit2Abi, poolManagerEvents, positionManagerAbi, pub } from './chain.ts'
import { balanceOfCall, quoteExactIn, simulate, swapTx, type PoolKey } from './v4.ts'
import type { Checks, PoolRec } from './state.ts'

const IMPL_SLOT = '0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc'
const sel = (sig: string) => toFunctionSelector(sig).slice(2)
const MINT = ['mint(address,uint256)', 'mint(uint256)', 'mintTo(address,uint256)'].map(sel)
const POWERS = [
  'pause()', 'blacklist(address)', 'addToBlacklist(address)', 'setBlacklist(address,bool)', 'addBlackList(address)',
  'blacklistAddress(address,bool)', 'setBots(address[],bool)', 'addBots(address[])', 'setFee(uint256)', 'setFees(uint256,uint256)',
  'setTaxes(uint256,uint256)', 'setBuyTax(uint256)', 'setSellTax(uint256)', 'setMaxTxAmount(uint256)', 'setTradingEnabled(bool)',
  'enableTrading()', 'setExcludedFromFee(address,bool)', 'excludeFromFee(address)',
].map(sel)
const ROLES = sel('hasRole(bytes32,address)')
const ME: Address = '0x7e57000000000000000000000000000000007e57'
const MULTICALL3: Address = '0xcA11bde05977b3631167028862bE2a173976CA11'
const mc3Abi = parseAbi(['function getEthBalance(address) view returns (uint256)'])
/** A call that returns an address's ETH balance, usable inside a simulated sequence. */
export const ethBalanceCall = (who: Address) => ({ to: MULTICALL3, value: 0n, label: 'eth', data: encodeFunctionData({ abi: mc3Abi, functionName: 'getEthBalance', args: [who] }) })
const ROUTERS = new Set([ADDR.poolManager, ADDR.positionManager, ADDR.universalRouter, ADDR.permit2, DEAD, ETH].map((a) => a.toLowerCase()))

/** PUSH4 <selector> in runtime bytecode: the function exists. */
const hasSel = (code: string, s: string) => code.includes('63' + s)

export async function runChecks(p: PoolRec, key: PoolKey, now: number, treasury?: Address): Promise<Checks> {
  const notes: string[] = []
  const [code, implRaw] = await Promise.all([
    pub.getCode({ address: p.token }).then((c) => (c ?? '0x').toLowerCase()),
    pub.getStorageAt({ address: p.token, slot: IMPL_SLOT }).catch(() => undefined),
  ])
  let body = code
  // EIP-1167 clones (launchpad factories) delegate to a fixed implementation: read that one.
  const clone = code.match(/^0x363d3d373d3d3d363d73([0-9a-f]{40})5af4/)
  if (clone) {
    body = ((await pub.getCode({ address: `0x${clone[1]}` as Address })) ?? '0x').toLowerCase()
    notes.push('minimal-proxy clone of a fixed implementation')
  }
  const proxy = Boolean(implRaw && BigInt(implRaw) !== 0n)
  if (proxy) notes.push('upgradeable proxy (EIP-1967)')
  const owner = await pub.readContract({ address: p.token, abi: erc20Abi, functionName: 'owner' }).catch(() => undefined)
  const renounced = !owner || owner === ETH || owner.toLowerCase() === DEAD.toLowerCase()
  const roles = hasSel(body, ROLES)
  const controlled = (!renounced && Boolean(owner)) || roles
  const mintable = MINT.some((s) => hasSel(body, s))
  const powers = POWERS.filter((s) => hasSel(body, s)).length
  if (owner && !renounced) notes.push(`owner ${owner}`)
  if (roles) notes.push('role-based access control')
  if (mintable) notes.push('has a mint function')
  if (powers) notes.push(`${powers} owner-style setter(s) (pause/blacklist/fees/limits)`)
  const codeClean = !proxy && !(controlled && powers > 0)
  const noMint = !(mintable && (controlled || !owner))

  const [sell, lp, holders] = await Promise.all([
    roundTrip(key, p.fee),
    lpLock(p, treasury),
    holderStats(p, now),
  ])
  if (!sell.ok) notes.push(`sell simulation failed: ${sell.error}`)
  return {
    at: now,
    codeClean, noMint, proxy,
    owner: owner ?? '',
    canSell: sell.ok,
    taxPct: sell.taxPct,
    lpSafe: lp.safe,
    lpNote: lp.note,
    notes,
    ...holders,
  }
}

/** Buy 0.002 ETH of the token and sell it straight back, on current state. Loss above the pool fees is tax. */
async function roundTrip(key: PoolKey, fee: number) {
  const ethIn = parseEther('0.002')
  try {
    const out = await quoteExactIn(key, true, ethIn).catch(() => -1n)
    if (out < 0n) return { ok: false, taxPct: 100, error: 'even a small buy reverts (trading closed or blocked)' }
    const buy = swapTx(key, true, ethIn, 0n)
    const r1 = await simulate(ME, [buy, balanceOfCall(key.currency1, ME)], { [ME]: { balance: parseEther('1') } })
    if (!r1[0].status) return { ok: false, taxPct: 100, error: r1[0].error ?? 'buy reverted' }
    const got = BigInt(r1[1].returnData)
    const buyTax = out > 0n ? Math.max(0, 1 - Number(got) / Number(out)) : 0
    const approve = { to: key.currency1, value: 0n, label: 'approve', data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [ADDR.permit2, maxUint256] }) }
    const p2 = { to: ADDR.permit2, value: 0n, label: 'permit2', data: encodeFunctionData({ abi: permit2Abi, functionName: 'approve', args: [key.currency1, ADDR.universalRouter, maxUint160, 2 ** 48 - 1] }) }
    const sell = swapTx(key, false, got, 0n)
    const ethCheck = ethBalanceCall(ME)
    const r2 = await simulate(ME, [buy, approve, p2, ethCheck, sell, ethCheck], { [ME]: { balance: parseEther('1') } })
    if (!r2[4].status) return { ok: false, taxPct: 100, error: r2[4].error ?? 'sell reverted' }
    const before = BigInt(r2[3].returnData)
    const after = BigInt(r2[5].returnData)
    const back = Number(after - before) / 1e18
    const loss = 1 - back / 0.002
    // two 1% swaps + a little impact is the normal cost; anything beyond is tax
    const poolCost = 1 - (1 - fee / 1e6) ** 2
    const taxPct = Math.max(buyTax * 100, ((loss - poolCost) / 2) * 100 - 0.3)
    return { ok: true, taxPct: Math.max(0, taxPct), error: '' }
  } catch (e) {
    return { ok: false, taxPct: 100, error: (e as Error).message.split('\n')[0].slice(0, 140) }
  }
}

/**
 * Who can pull the pool's liquidity. Liquidity added through the PositionManager is an NFT:
 * burned or held by a contract counts as locked, held by a plain wallet counts as pullable.
 */
/** Most of a pool's launch liquidity that a wallet may be able to pull before the pool fails the check. */
const LP_PULLABLE_MAX = 0.25

async function lpLock(p: PoolRec, treasury?: Address): Promise<{ safe: boolean; note: string }> {
  try {
    const logs = await pub.getLogs({ address: ADDR.poolManager, event: poolManagerEvents[2], args: { id: p.id }, fromBlock: BigInt(p.createdBlock), toBlock: 'latest' })
    const adds = logs.filter((l) => (l.args.liquidityDelta ?? 0n) > 0n)
    if (!adds.length) return { safe: false, note: 'no liquidity added yet' }
    let total = 0n
    let pullable = 0n
    const notes: string[] = []
    const sorted = adds.sort((a, b) => Number((b.args.liquidityDelta ?? 0n) - (a.args.liquidityDelta ?? 0n)))
    // only the four largest adds are traced; every smaller one counts as pullable
    for (const l of sorted.slice(4)) {
      total += l.args.liquidityDelta ?? 0n
      pullable += l.args.liquidityDelta ?? 0n
    }
    if (sorted.length > 4) notes.push(`${sorted.length - 4} smaller adds not traced, counted as pullable`)
    for (const l of sorted.slice(0, 4)) {
      const L = l.args.liquidityDelta ?? 0n
      total += L
      if (l.args.sender?.toLowerCase() !== ADDR.positionManager) {
        notes.push('added by a contract')
        continue
      }
      const rc = await pub.getTransactionReceipt({ hash: l.transactionHash! })
      const mint = rc.logs.find((x) => x.address.toLowerCase() === ADDR.positionManager && x.topics.length === 4 && x.topics[1] === '0x' + '0'.repeat(64))
      if (!mint) { pullable += L; notes.push('NFT not found'); continue }
      const ev = decodeEventLog({ abi: positionManagerAbi, data: mint.data, topics: mint.topics as [Hex, ...Hex[]] })
      const id = (ev.args as { id: bigint }).id
      const holder = await pub.readContract({ address: ADDR.positionManager, abi: positionManagerAbi, functionName: 'ownerOf', args: [id] }).catch(() => DEAD)
      if (treasury && holder.toLowerCase() === treasury.toLowerCase()) { total -= L; continue }
      if (ROUTERS.has(holder.toLowerCase())) { notes.push(`NFT #${id} burned`); continue }
      const c = await pub.getCode({ address: holder })
      if (c && c !== '0x') notes.push(`NFT #${id} held by contract ${holder.slice(0, 10)}`)
      else { pullable += L; notes.push(`NFT #${id} held by wallet ${holder.slice(0, 10)}`) }
    }
    const share = total > 0n ? Number(pullable) / Number(total) : 1
    return { safe: share < LP_PULLABLE_MAX, note: `${Math.round(share * 100)}% of launch liquidity pullable by a wallet · ${notes.join(' · ')}` }
  } catch (e) {
    return { safe: false, note: 'liquidity check failed: ' + (e as Error).message.split('\n')[0].slice(0, 80) }
  }
}

/** Holders, concentration and buyer/seller flow from the token's Transfer logs since the pool opened. */
async function holderStats(p: PoolRec, now: number) {
  const empty = { holders: 0, holderGrowth: 0, top10: 1, buyers24h: 0, sellers24h: 0 }
  try {
    const from = BigInt(p.createdBlock) - 2_000n
    const logs = await transfersSplit(p.token, from, await pub.getBlockNumber())
    const firstSeen = new Map<string, number>()
    const buyers = new Set<string>()
    const sellers = new Set<string>()
    const pm = ADDR.poolManager.toLowerCase()
    const t0 = Number(p.createdAt)
    const span = Math.max(1, now - t0)
    logs.forEach((l, i) => {
      const fromA = (l.args.from ?? '').toLowerCase()
      const toA = (l.args.to ?? '').toLowerCase()
      const t = t0 + (span * i) / Math.max(1, logs.length)
      if (!firstSeen.has(toA)) firstSeen.set(toA, t)
      if (fromA === pm && !ROUTERS.has(toA)) buyers.add(toA)
      if (toA === pm && !ROUTERS.has(fromA)) sellers.add(fromA)
    })
    firstSeen.set(p.creator.toLowerCase(), t0)
    const addrs = [...firstSeen.keys()].filter((a) => a && !ROUTERS.has(a) && a !== p.token.toLowerCase()).slice(-3000)
    const bals = await pub.multicall({
      contracts: addrs.map((a) => ({ address: p.token, abi: erc20Abi, functionName: 'balanceOf' as const, args: [a as Address] })),
      allowFailure: true,
    })
    const held: { a: string; b: bigint }[] = []
    bals.forEach((r, i) => { if (r.status === 'success' && (r.result as bigint) > 0n) held.push({ a: addrs[i], b: r.result as bigint }) })
    held.sort((x, y) => (y.b > x.b ? 1 : y.b < x.b ? -1 : 0))
    const supply = BigInt(p.totalSupply || '0')
    const top = held.slice(0, 10).reduce((s, x) => s + x.b, 0n)
    const cutoff = now - Math.min(6 * 3_600_000, span / 2)
    const old = held.filter((x) => (firstSeen.get(x.a) ?? 0) < cutoff).length
    return {
      holders: held.length,
      holderGrowth: (held.length - old) / Math.max(1, old),
      top10: supply > 0n ? Number((top * 10_000n) / supply) / 10_000 : 1,
      buyers24h: buyers.size,
      sellers24h: sellers.size,
    }
  } catch {
    return empty
  }
}

type TransferLog = { args: { from?: Address; to?: Address; value?: bigint } }
async function transfersSplit(token: Address, from: bigint, to: bigint, depth = 0): Promise<TransferLog[]> {
  try {
    return (await pub.getLogs({ address: token, event: erc20Abi.find((x) => x.type === 'event' && x.name === 'Transfer') as never, fromBlock: from, toBlock: to })) as unknown as TransferLog[]
  } catch (e) {
    if (to - from < 50n || depth > 6) throw e
    const mid = from + (to - from) / 2n
    return [...(await transfersSplit(token, from, mid, depth + 1)), ...(await transfersSplit(token, mid + 1n, to, depth + 1))]
  }
}
