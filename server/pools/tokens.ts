// Token names, symbols and decimals, read once per token and kept. Names come from token
// contracts anyone can deploy, so they are cleaned before they reach a page or the chat agent.
import { parseAbi, type Address } from 'viem'
import { ADDR, NET, pub } from '../agent/chain.ts'

export interface Tok {
  /** Lowercase address; the zero address is the gas coin itself (v4 pools hold it unwrapped). */
  address: string
  symbol: string
  name: string
  decimals: number
}

const abi = parseAbi(['function symbol() view returns (string)', 'function name() view returns (string)', 'function decimals() view returns (uint8)'])
export const NATIVE = '0x0000000000000000000000000000000000000000'
const known = new Map<string, Tok>()
known.set(NATIVE, { address: NATIVE, symbol: NET.native, name: NET.nativeName, decimals: 18 })

/** Printable ASCII only, trimmed: a token's own name never carries markup or instructions. */
export function clean(s: string, max: number) {
  const t = s.replace(/[^\x20-\x7e]/g, '').replace(/[<>`{}\\]/g, '').replace(/\s+/g, ' ').trim()
  return t.slice(0, max) || '?'
}

export const isStable = (a: string) => a === ADDR.stable.toLowerCase()
export const isNativeLike = (a: string) => a === NATIVE || a === ADDR.weth.toLowerCase()

export function token(a: string): Tok | undefined {
  return known.get(a.toLowerCase())
}

export function allTokens(): Tok[] {
  return [...known.values()]
}

/** Reads every token not yet known (one multicall per 150 tokens). Tokens that do not answer
 *  are kept with '?' so they are not asked again. */
export async function loadTokens(addrs: string[]) {
  const todo = [...new Set(addrs.map((a) => a.toLowerCase()))].filter((a) => !known.has(a))
  for (let i = 0; i < todo.length; i += 150) {
    const part = todo.slice(i, i + 150)
    const res = await pub.multicall({
      contracts: part.flatMap((a) => [
        { address: a as Address, abi, functionName: 'symbol' as const },
        { address: a as Address, abi, functionName: 'name' as const },
        { address: a as Address, abi, functionName: 'decimals' as const },
      ]),
      allowFailure: true,
    })
    part.forEach((a, j) => {
      const [sym, name, dec] = res.slice(j * 3, j * 3 + 3)
      const symbol = sym.status === 'success' ? clean(String(sym.result), 16) : a.slice(0, 8)
      known.set(a, {
        address: a,
        symbol,
        name: name.status === 'success' ? clean(String(name.result), 40) : symbol,
        decimals: dec.status === 'success' && Number(dec.result) <= 36 ? Number(dec.result) : 18,
      })
    })
  }
}

export function saveTokens(): Tok[] {
  return [...known.values()].filter((t) => t.address !== NATIVE)
}

export function restoreTokens(list: Tok[]) {
  for (const t of list) if (t?.address && !known.has(t.address)) known.set(t.address, t)
}
