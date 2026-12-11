// Compiles contracts/BellowsPropAMM.sol and contracts/BellowsIndex.sol with solc-js and writes their
// artifacts (ABI + bytecode) to contracts/out/; --index or --propamm builds one of the two. With
// --test it also builds the v4-core test routers the simulation tests use into contracts/out/test/
// (not committed). --staking builds only contracts/RatchetStaking.sol, and with --test the mock
// tokens of its simulation tests (contracts/test/StakingMocks.sol) instead of the routers. --vault
// builds only contracts/RatchetVault.sol, and with --test the routers and mock token its fork tests use.
//   node contracts/compile.mjs [--index|--propamm|--staking|--vault] [--test]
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

// fewer optimizer runs keep the index launcher under the 24 KB contract limit
const INDEX_SETTINGS = { ...SETTINGS, optimizer: { enabled: true, runs: 200 } }

function findImport(path) {
  const candidates = path.startsWith('@uniswap/v4-core/')
    ? [join(root, 'node_modules', path)]
    : [join(here, path), join(v4, path), join(root, 'node_modules', path)]
  for (const p of candidates) if (existsSync(p)) return { contents: readFileSync(p, 'utf8') }
  return { error: `not found: ${path}` }
}

function build(sources, settings = SETTINGS) {
  const input = { language: 'Solidity', sources, settings }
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

function save(file, name, c, settings = SETTINGS) {
  const art = {
    contractName: name,
    compiler: `solc ${solc.version()}`,
    settings: { optimizer: settings.optimizer, evmVersion: settings.evmVersion },
    abi: c.abi,
    bytecode: '0x' + c.evm.bytecode.object,
    deployedBytecode: '0x' + c.evm.deployedBytecode.object,
  }
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, JSON.stringify(art, null, 2) + '\n')
  console.log(`${name}: ${(c.evm.deployedBytecode.object.length / 2).toLocaleString()} bytes runtime → ${file.replace(root + '/', '')}`)
}

const only = process.argv.includes('--index') ? 'index' : process.argv.includes('--propamm') ? 'propamm' : process.argv.includes('--staking') ? 'staking' : process.argv.includes('--vault') ? 'vault' : null
if (only === 'vault') {
  const v = build({ 'RatchetVault.sol': { content: readFileSync(join(here, 'RatchetVault.sol'), 'utf8') } })
  save(join(here, 'out/RatchetVault.json'), 'RatchetVault', v['RatchetVault.sol'].RatchetVault)
  if (process.argv.includes('--test')) {
    const tests = build({
      'src/test/PoolSwapTest.sol': { content: readFileSync(join(v4, 'src/test/PoolSwapTest.sol'), 'utf8') },
      'src/test/PoolModifyLiquidityTest.sol': { content: readFileSync(join(v4, 'src/test/PoolModifyLiquidityTest.sol'), 'utf8') },
    })
    save(join(here, 'out/test/PoolSwapTest.json'), 'PoolSwapTest', tests['src/test/PoolSwapTest.sol'].PoolSwapTest)
    save(join(here, 'out/test/PoolModifyLiquidityTest.json'), 'PoolModifyLiquidityTest', tests['src/test/PoolModifyLiquidityTest.sol'].PoolModifyLiquidityTest)
    const mocks = build({ 'test/StakingMocks.sol': { content: readFileSync(join(here, 'test/StakingMocks.sol'), 'utf8') } })
    save(join(here, 'out/test/MockERC20.json'), 'MockERC20', mocks['test/StakingMocks.sol'].MockERC20)
  }
  process.exit(0)
}
if (only === 'staking') {
  const st = build({ 'RatchetStaking.sol': { content: readFileSync(join(here, 'RatchetStaking.sol'), 'utf8') } })
  save(join(here, 'out/RatchetStaking.json'), 'RatchetStaking', st['RatchetStaking.sol'].RatchetStaking)
  if (process.argv.includes('--test')) {
    const mocks = build({ 'test/StakingMocks.sol': { content: readFileSync(join(here, 'test/StakingMocks.sol'), 'utf8') } })
    for (const [name, c] of Object.entries(mocks['test/StakingMocks.sol'])) {
      if (c.evm.deployedBytecode.object) save(join(here, `out/test/${name}.json`), name, c)
    }
  }
  process.exit(0)
}
if (only !== 'index') {
  const main = build({ 'BellowsPropAMM.sol': { content: readFileSync(join(here, 'BellowsPropAMM.sol'), 'utf8') } })
  save(join(here, 'out/BellowsPropAMM.json'), 'BellowsPropAMM', main['BellowsPropAMM.sol'].BellowsPropAMM)
}
if (only !== 'propamm') {
  const idx = build({ 'BellowsIndex.sol': { content: readFileSync(join(here, 'BellowsIndex.sol'), 'utf8') } }, INDEX_SETTINGS)
  for (const name of ['BellowsIndexLauncher', 'BellowsIndexToken', 'BellowsIndexTokenFactory']) {
    save(join(here, `out/${name}.json`), name, idx['BellowsIndex.sol'][name], INDEX_SETTINGS)
  }
}

if (process.argv.includes('--test')) {
  const tests = build({
    'src/test/PoolSwapTest.sol': { content: readFileSync(join(v4, 'src/test/PoolSwapTest.sol'), 'utf8') },
    'src/test/PoolModifyLiquidityTest.sol': { content: readFileSync(join(v4, 'src/test/PoolModifyLiquidityTest.sol'), 'utf8') },
  })
  save(join(here, 'out/test/PoolSwapTest.json'), 'PoolSwapTest', tests['src/test/PoolSwapTest.sol'].PoolSwapTest)
  save(join(here, 'out/test/PoolModifyLiquidityTest.json'), 'PoolModifyLiquidityTest', tests['src/test/PoolModifyLiquidityTest.sol'].PoolModifyLiquidityTest)
}
