// Compiles contracts/BellowsPropAMM.sol with solc-js and writes contracts/out/BellowsPropAMM.json
// (ABI + creation bytecode). With --test it also builds the v4-core test routers used by
// server/propamm/hooktest.ts into contracts/out/test/ (not committed).
//   node contracts/compile.mjs [--test]
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const solc = require('solc')
const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '..')
const v4 = join(root, 'node_modules/@uniswap/v4-core')

const SETTINGS = {
  optimizer: { enabled: true, runs: 1_000 },
  evmVersion: 'cancun',
  viaIR: false,
  metadata: { bytecodeHash: 'none' },
  outputSelection: { '*': { '*': ['abi', 'evm.bytecode.object', 'evm.deployedBytecode.object'] } },
}

function findImport(path) {
  const candidates = path.startsWith('@uniswap/v4-core/')
    ? [join(root, 'node_modules', path)]
    : [join(here, path), join(v4, path), join(root, 'node_modules', path)]
  for (const p of candidates) if (existsSync(p)) return { contents: readFileSync(p, 'utf8') }
  return { error: `not found: ${path}` }
}

function build(sources) {
  const input = { language: 'Solidity', sources, settings: SETTINGS }
  const out = JSON.parse(solc.compile(JSON.stringify(input), { import: findImport }))
  const errors = (out.errors || []).filter((e) => e.severity === 'error')
  for (const w of (out.errors || []).filter((e) => e.severity !== 'error')) {
    if (!/SPDX|unreachable/i.test(w.message)) console.warn(w.formattedMessage)
  }
  if (errors.length) {
    for (const e of errors) console.error(e.formattedMessage)
    process.exit(1)
  }
  return out.contracts
}

function save(file, name, c) {
  const art = {
    contractName: name,
    compiler: `solc ${solc.version()}`,
    settings: { optimizer: SETTINGS.optimizer, evmVersion: SETTINGS.evmVersion },
    abi: c.abi,
    bytecode: '0x' + c.evm.bytecode.object,
    deployedBytecode: '0x' + c.evm.deployedBytecode.object,
  }
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, JSON.stringify(art, null, 2) + '\n')
  console.log(`${name}: ${(c.evm.deployedBytecode.object.length / 2).toLocaleString()} bytes runtime → ${file.replace(root + '/', '')}`)
}

const main = build({ 'BellowsPropAMM.sol': { content: readFileSync(join(here, 'BellowsPropAMM.sol'), 'utf8') } })
save(join(here, 'out/BellowsPropAMM.json'), 'BellowsPropAMM', main['BellowsPropAMM.sol'].BellowsPropAMM)

if (process.argv.includes('--test')) {
  const tests = build({
    'src/test/PoolSwapTest.sol': { content: readFileSync(join(v4, 'src/test/PoolSwapTest.sol'), 'utf8') },
    'src/test/PoolModifyLiquidityTest.sol': { content: readFileSync(join(v4, 'src/test/PoolModifyLiquidityTest.sol'), 'utf8') },
  })
  save(join(here, 'out/test/PoolSwapTest.json'), 'PoolSwapTest', tests['src/test/PoolSwapTest.sol'].PoolSwapTest)
  save(join(here, 'out/test/PoolModifyLiquidityTest.json'), 'PoolModifyLiquidityTest', tests['src/test/PoolModifyLiquidityTest.sol'].PoolModifyLiquidityTest)
}
