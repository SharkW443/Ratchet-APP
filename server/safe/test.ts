// The multisig flow against the real contracts on one chain (CHAIN), in one eth_simulateV1 request:
// nothing is sent and no key is needed. A test multisig with three throwaway owners (two must sign)
// takes over the index launchers and the prop AMM hook the way safeHandOver and safeExec do it, with
// signatures made the way an owner's wallet makes them on the site. Also checks that the real
// multisig's address is where the factory puts it and, once it exists, that it has the right owners.
//   CHAIN=robinhood npm run safe-test
import { decodeFunctionResult, encodeFunctionData, getAddress, type Address, type Hex } from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { SAFE_ADDRESS, SAFE_CONTRACTS, SAFE_OWNERS, SAFE_THRESHOLD, execCall, ownableAbi, safeAbi, safeAddressFor, safeCreateCall, safeFactoryAbi, safeTxFor, safeTxHash, safeTypedData, signerOf } from '../../src/lib/safe.ts'
import { pub } from '../agent/chain.ts'
import { CONFIG } from '../agent/config.ts'
import { firstLauncher, readDeployed } from '../indexes/deployed.ts'

const HOOKS: Record<string, Address> = { robinhood: '0x66Cb3e1a47DE2A9fab3A913C3E0A3649f194E888', elysium: '0x22AEEA4F53810Fd5518a1E860cCdCEAEBba2e888' }
const chainId = await pub.getChainId()

let passed = 0
let failed = 0
function check(label: string, ok: boolean, detail = '') {
  if (ok) passed++
  else failed++
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}${detail ? ` (${detail})` : ''}`)
}

type Call = { from: Address; to: Address; data: Hex }
async function block(calls: Call[]) {
  const res = (await pub.request({
    method: 'eth_simulateV1' as 'eth_call',
    params: [{ blockStateCalls: [{ calls: calls.map((c) => ({ ...c, value: '0x0' })) }], validation: false }, 'latest'] as never,
  })) as unknown as { calls: { status: Hex; returnData: Hex; error?: { message: string; data?: Hex } }[] }[]
  return res[0].calls.map((c) => ({ ok: c.status === '0x1', data: c.returnData, error: [c.error?.message, c.error?.data].filter(Boolean).join(' ') }))
}

console.log(`multisig on ${CONFIG.chain} (chain id ${chainId})`)

// ---------- the real multisig's address
const creation = (await pub.readContract({ address: SAFE_CONTRACTS.factory, abi: safeFactoryAbi, functionName: 'proxyCreationCode' })) as Hex
check('the factory puts our multisig at the pinned address', safeAddressFor(creation) === SAFE_ADDRESS, SAFE_ADDRESS)
const live = ((await pub.getCode({ address: SAFE_ADDRESS })) ?? '0x').length > 2

// ---------- contracts to take over, and who owns them now
const targets = [readDeployed()?.launcher, firstLauncher(), HOOKS[CONFIG.chain]].filter(Boolean).map((a) => getAddress(a!))
const owners = (await Promise.all(targets.map((t) => pub.readContract({ address: t, abi: ownableAbi, functionName: 'owner' })))) as Address[]
console.log(`  contracts: ${targets.map((t, i) => `${t} (owner ${owners[i]})`).join(', ')}`)

// ---------- a test multisig: three throwaway owners, two must sign
const keys = [generatePrivateKey(), generatePrivateKey(), generatePrivateKey()]
const accounts = keys.map((k) => privateKeyToAccount(k))
const testOwners = accounts.map((a) => a.address)
const testSafe = safeAddressFor(creation, testOwners, 2, 7n)
const stranger = privateKeyToAccount(generatePrivateKey())
const executor = '0x000000000000000000000000000000000000beef' as Address

const accept = targets.map((to) => ({ to, value: 0n, data: encodeFunctionData({ abi: ownableAbi, functionName: 'acceptOwnership' }) }))
const tx = safeTxFor(accept, 0n)
const hash = safeTxHash(chainId, testSafe, tx)
const sign = (a: (typeof accounts)[number]) => a.signTypedData(safeTypedData(chainId, testSafe, tx) as never)
const [s0, s1, s2, sx] = await Promise.all([sign(accounts[0]), sign(accounts[1]), sign(accounts[2]), sign(stranger)])
check('a wallet signature recovers to its owner', (await signerOf(hash, s2)) === accounts[2].address)
check('a batch of takeovers is one call through MultiSendCallOnly', tx.operation === 1 && tx.to === SAFE_CONTRACTS.multiSendCallOnly)

const txArgs = [tx.to, BigInt(tx.value), tx.data, tx.operation, 0n, 0n, 0n, tx.gasToken, tx.refundReceiver, 0n] as const
const calls: Call[] = [
  // 0: our real multisig: its owners once it exists, else whether it can be created (the factory answers with its address)
  live
    ? { from: executor, to: SAFE_ADDRESS, data: encodeFunctionData({ abi: safeAbi, functionName: 'getOwners' }) }
    : { from: executor, to: SAFE_CONTRACTS.factory, data: safeCreateCall() },
  ...(live ? [{ from: executor, to: SAFE_ADDRESS, data: encodeFunctionData({ abi: safeAbi, functionName: 'getThreshold' }) }] : []),
  // 1: the test multisig
  { from: executor, to: SAFE_CONTRACTS.factory, data: safeCreateCall(testOwners, 2, 7n) },
  // 2..: each owner names the test multisig as the next owner
  ...targets.map((t, i) => ({ from: owners[i], to: t, data: encodeFunctionData({ abi: ownableAbi, functionName: 'transferOwnership', args: [testSafe] }) })),
  // the multisig's own hash of the transaction
  { from: executor, to: testSafe, data: encodeFunctionData({ abi: safeAbi, functionName: 'getTransactionHash', args: txArgs }) },
  // one signature is not enough
  { from: executor, to: testSafe, data: execCall(tx, { [accounts[0].address]: s0 }) },
  // a stranger's signature does not count
  { from: executor, to: testSafe, data: execCall(tx, { [accounts[0].address]: s0, [stranger.address]: sx }) },
  // two owners: it runs (any sender may submit it)
  { from: executor, to: testSafe, data: execCall(tx, { [accounts[2].address]: s2, [accounts[1].address]: s1 }) },
  // who owns each contract now
  ...targets.map((t) => ({ from: executor, to: t, data: encodeFunctionData({ abi: ownableAbi, functionName: 'owner' }) })),
  // the same approvals cannot run it twice
  { from: executor, to: testSafe, data: execCall(tx, { [accounts[2].address]: s2, [accounts[1].address]: s1 }) },
  // the old owner can no longer hand the contracts on
  ...targets.map((t, i) => ({ from: owners[i], to: t, data: encodeFunctionData({ abi: ownableAbi, functionName: 'transferOwnership', args: [owners[i]] }) })),
]
const r = await block(calls)
const n = targets.length
let i = 0
if (live) {
  const got = r[i].ok ? (decodeFunctionResult({ abi: safeAbi, functionName: 'getOwners', data: r[i].data }) as readonly Address[]) : []
  const same = got.length === SAFE_OWNERS.length && SAFE_OWNERS.every((o) => got.some((g) => g.toLowerCase() === o.toLowerCase()))
  check('our multisig exists with the three owners', r[i].ok && same, r[i++].error || got.join(', '))
  const need = r[i].ok ? decodeFunctionResult({ abi: safeAbi, functionName: 'getThreshold', data: r[i].data }) : null
  check(`our multisig needs ${SAFE_THRESHOLD} approvals`, need === BigInt(SAFE_THRESHOLD), r[i++].error || String(need))
} else {
  const created = decodeFunctionResult({ abi: safeFactoryAbi, functionName: 'createProxyWithNonce', data: r[i].data })
  check('our multisig can be created at the pinned address', r[i].ok && created === SAFE_ADDRESS, r[i++].error)
}
check('the test multisig is created where we expect it', r[i].ok && decodeFunctionResult({ abi: safeFactoryAbi, functionName: 'createProxyWithNonce', data: r[i].data }) === testSafe, r[i++].error)
for (let k = 0; k < n; k++) check(`the owner of ${targets[k]} names the multisig as next owner`, r[i].ok, r[i++].error)
check('our EIP-712 hash is the one the multisig computes', r[i].ok && decodeFunctionResult({ abi: safeAbi, functionName: 'getTransactionHash', data: r[i].data }) === hash, r[i++].error)
check('one approval of two is refused', !r[i].ok, r[i++].error)
check("a stranger's signature is refused", !r[i].ok, r[i++].error)
check('two approvals run the takeover (signatures sent in any order)', r[i].ok, r[i++].error)
for (let k = 0; k < n; k++) {
  const now = r[i].ok ? decodeFunctionResult({ abi: ownableAbi, functionName: 'owner', data: r[i].data }) : null
  check(`the multisig owns ${targets[k]}`, now === testSafe, r[i++].error)
}
check('the same approvals cannot run it a second time', !r[i].ok, r[i++].error)
for (let k = 0; k < n; k++) check(`the old owner of ${targets[k]} has no control left`, !r[i].ok, r[i++].error)

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed ? 1 : 0)
