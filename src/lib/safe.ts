// The Ratchet multisig: a Safe (v1.4.1, the contracts Safe itself deployed on both chains) whose
// owners approve every change to the launchpad and prop AMM contracts. Two of the three owners must
// sign. The same Safe address on Robinhood Chain and Elysium: same factory, same setup, same salt.
// Shared by the server (proposals, signature checks, execution) and the site (the page owners sign
// on). No relative imports: the server reads this file too.
import { concat, encodeAbiParameters, encodeFunctionData, encodePacked, getAddress, hashTypedData, keccak256, parseAbi, recoverAddress, size, type Address, type Hex } from 'viem'

/** Safe's own v1.4.1 contracts, at the same addresses on every chain they are deployed to. */
export const SAFE_CONTRACTS = {
  singleton: '0x29fcB43b46531BcA003ddC8FCB67FFE91900C762', // SafeL2
  factory: '0x4e1DCf7AD4e460CfD30791CCC4F9c8a4f820ec67', // SafeProxyFactory
  fallbackHandler: '0xfd0732Dc9E303f09fCEf3a7388Ad10A83459Ec99', // CompatibilityFallbackHandler
  multiSendCallOnly: '0x9641d764fc13c8B624c04430C7356C1C7C8102e2',
} as const

/** The owners, in the order the Safe was set up with (the address depends on it). */
export const SAFE_OWNERS: Address[] = ['0x5C6Ff916202218afA229ED84bdE2716982fa9e1d', '0x4b4f874a9a1155B46519744579bC70660b368689', '0xF9922f4C3cc1Ecc3F95961f60DB6A8706dA09963']
export const SAFE_THRESHOLD = 2
export const SAFE_SALT = 0n
/** Where the factory puts this Safe (checked against the chain by npm run safe-test). */
export const SAFE_ADDRESS: Address = '0xB19DB3043423AC4A61001fe993deCF3a2d2b28d0'

const ZERO: Address = '0x0000000000000000000000000000000000000000'

export const safeAbi = parseAbi([
  'function setup(address[] owners, uint256 threshold, address to, bytes data, address fallbackHandler, address paymentToken, uint256 payment, address paymentReceiver)',
  'function execTransaction(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address refundReceiver, bytes signatures) payable returns (bool)',
  'function nonce() view returns (uint256)',
  'function getOwners() view returns (address[])',
  'function getThreshold() view returns (uint256)',
  'function getTransactionHash(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address refundReceiver, uint256 nonce) view returns (bytes32)',
  'function changeThreshold(uint256 threshold)',
])
export const safeFactoryAbi = parseAbi([
  'function createProxyWithNonce(address singleton, bytes initializer, uint256 saltNonce) returns (address)',
  'function proxyCreationCode() pure returns (bytes)',
])
export const ownableAbi = parseAbi([
  'function owner() view returns (address)',
  'function pendingOwner() view returns (address)',
  'function transferOwnership(address to)',
  'function acceptOwnership()',
])
const multiSendAbi = parseAbi(['function multiSend(bytes transactions) payable'])

/** The Safe's setup call: these owners, this threshold, Safe's standard fallback handler. */
export function safeSetup(owners: Address[] = SAFE_OWNERS, threshold = SAFE_THRESHOLD): Hex {
  return encodeFunctionData({ abi: safeAbi, functionName: 'setup', args: [owners, BigInt(threshold), ZERO, '0x', SAFE_CONTRACTS.fallbackHandler, ZERO, 0n, ZERO] })
}

/** The factory call that creates the Safe. */
export function safeCreateCall(owners: Address[] = SAFE_OWNERS, threshold = SAFE_THRESHOLD, salt = SAFE_SALT): Hex {
  return encodeFunctionData({ abi: safeFactoryAbi, functionName: 'createProxyWithNonce', args: [SAFE_CONTRACTS.singleton, safeSetup(owners, threshold), salt] })
}

/** Where the factory will put a Safe, from its proxy creation code (read from the factory). */
export function safeAddressFor(proxyCreationCode: Hex, owners: Address[] = SAFE_OWNERS, threshold = SAFE_THRESHOLD, salt = SAFE_SALT): Address {
  const s = keccak256(encodePacked(['bytes32', 'uint256'], [keccak256(safeSetup(owners, threshold)), salt]))
  const initcode = concat([proxyCreationCode, encodeAbiParameters([{ type: 'uint256' }], [BigInt(SAFE_CONTRACTS.singleton)])])
  const hash = keccak256(concat(['0xff', SAFE_CONTRACTS.factory, s, keccak256(initcode)]))
  return getAddress(`0x${hash.slice(-40)}`)
}

export interface Call {
  to: Address
  value: bigint
  data: Hex
}

/** A transaction the Safe runs once enough owners sign it. Numbers are decimal strings, so it
 *  travels as JSON and goes to a wallet as is. */
export interface SafeTx {
  to: Address
  value: string
  data: Hex
  operation: 0 | 1
  safeTxGas: string
  baseGas: string
  gasPrice: string
  gasToken: Address
  refundReceiver: Address
  nonce: string
}

/** One call as is, several as one batch through Safe's MultiSendCallOnly (all or nothing). */
export function safeTxFor(calls: Call[], nonce: bigint): SafeTx {
  if (!calls.length) throw new Error('nothing to do')
  const base = { safeTxGas: '0', baseGas: '0', gasPrice: '0', gasToken: ZERO, refundReceiver: ZERO, nonce: String(nonce) }
  if (calls.length === 1) return { to: calls[0].to, value: String(calls[0].value), data: calls[0].data, operation: 0, ...base }
  const packed = concat(calls.map((c) => encodePacked(['uint8', 'address', 'uint256', 'uint256', 'bytes'], [0, c.to, c.value, BigInt(size(c.data)), c.data])))
  return { to: SAFE_CONTRACTS.multiSendCallOnly, value: '0', data: encodeFunctionData({ abi: multiSendAbi, functionName: 'multiSend', args: [packed] }), operation: 1, ...base }
}

const SAFE_TX_TYPE = [
  { name: 'to', type: 'address' },
  { name: 'value', type: 'uint256' },
  { name: 'data', type: 'bytes' },
  { name: 'operation', type: 'uint8' },
  { name: 'safeTxGas', type: 'uint256' },
  { name: 'baseGas', type: 'uint256' },
  { name: 'gasPrice', type: 'uint256' },
  { name: 'gasToken', type: 'address' },
  { name: 'refundReceiver', type: 'address' },
  { name: 'nonce', type: 'uint256' },
] as const

/** The EIP-712 message an owner signs, as a wallet takes it (eth_signTypedData_v4). */
export function safeTypedData(chainId: number, safe: Address, tx: SafeTx) {
  return {
    types: {
      EIP712Domain: [
        { name: 'chainId', type: 'uint256' },
        { name: 'verifyingContract', type: 'address' },
      ],
      SafeTx: SAFE_TX_TYPE,
    },
    primaryType: 'SafeTx' as const,
    domain: { chainId, verifyingContract: safe },
    message: tx,
  }
}

/** The hash the owners sign and the Safe checks. */
export function safeTxHash(chainId: number, safe: Address, tx: SafeTx): Hex {
  return hashTypedData({
    domain: { chainId, verifyingContract: safe },
    types: { SafeTx: SAFE_TX_TYPE },
    primaryType: 'SafeTx',
    message: {
      ...tx,
      value: BigInt(tx.value),
      safeTxGas: BigInt(tx.safeTxGas),
      baseGas: BigInt(tx.baseGas),
      gasPrice: BigInt(tx.gasPrice),
      nonce: BigInt(tx.nonce),
    },
  })
}

/** A wallet's signature with v as the Safe reads it (27 or 28; some wallets return 0 or 1). */
export function normalizeSignature(sig: Hex): Hex {
  if (!/^0x[0-9a-fA-F]{130}$/.test(sig)) throw new Error('a signature is 65 bytes')
  const v = parseInt(sig.slice(130), 16)
  if (v === 0 || v === 1) return `${sig.slice(0, 130)}${(v + 27).toString(16)}` as Hex
  if (v !== 27 && v !== 28) throw new Error('this signature is not an EIP-712 signature (v must be 27 or 28)')
  return sig
}

/** Who signed a Safe transaction hash. */
export async function signerOf(hash: Hex, sig: Hex): Promise<Address> {
  return getAddress(await recoverAddress({ hash, signature: normalizeSignature(sig) }))
}

/** The signatures as execTransaction takes them: owners in ascending address order. */
export function packSignatures(sigs: Record<string, Hex>): Hex {
  const rows = Object.entries(sigs).sort(([a], [b]) => (BigInt(a) < BigInt(b) ? -1 : BigInt(a) > BigInt(b) ? 1 : 0))
  return concat(rows.map(([, s]) => normalizeSignature(s)))
}

/** The call that runs a signed Safe transaction; anyone may send it, the treasury pays the gas. */
export function execCall(tx: SafeTx, sigs: Record<string, Hex>): Hex {
  return encodeFunctionData({
    abi: safeAbi,
    functionName: 'execTransaction',
    args: [tx.to, BigInt(tx.value), tx.data, tx.operation, BigInt(tx.safeTxGas), BigInt(tx.baseGas), BigInt(tx.gasPrice), tx.gasToken, tx.refundReceiver, packSignatures(sigs)],
  })
}

/** A Safe transaction waiting for, or done with, the owners' signatures. */
export interface SafeProposal {
  id: string
  chain: string
  chainId: number
  safe: Address
  title: string
  /** What the Safe will do, step by step. */
  steps: { label: string; to: Address; value: string; data: Hex }[]
  tx: SafeTx
  safeTxHash: Hex
  createdAt: number
  /** owner (checksummed) → signature */
  signatures: Record<string, Hex>
  executed?: { tx: string; at: number }
  /** A later transaction used this nonce: this one can never run. */
  dropped?: boolean
}
