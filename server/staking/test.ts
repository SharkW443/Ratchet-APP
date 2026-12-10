// Tests contracts/RatchetStaking.sol without sending anything. Each suite is one eth_simulateV1
// request on a public RPC (Robinhood Chain unless STAKING_RPC says otherwise): deploy the pool
// through the CREATE2 deployer a real launch would use, put mock tokens at fixed addresses with state
// overrides, then stake, deposit, claim and withdraw across simulated blocks whose timestamps the test
// sets, and check every payout against the exact pro-rata amount. Nothing is signed or broadcast.
// The public RPC takes 29 calls per request, so every suite repeats the setup it needs.
//   npm run staking-compile && npm run staking-test
import { readFileSync } from 'node:fs'
import { concat, decodeErrorResult, decodeFunctionResult, encodeAbiParameters, encodeDeployData, encodeFunctionData, getCreate2Address, keccak256, maxUint256, pad, toFunctionSelector, toHex, type Abi, type Address, type Hex } from 'viem'

const RPC = process.env.STAKING_RPC || 'https://rpc.mainnet.chain.robinhood.com'
const MAX_CALLS = 29

type Artifact = { abi: Abi; bytecode: Hex; deployedBytecode: Hex }
const art = (path: string) => JSON.parse(readFileSync(new URL(`../../contracts/out/${path}.json`, import.meta.url), 'utf8')) as Artifact
const POOL_ART = art('RatchetStaking')
const PLAIN = art('test/MockERC20')
const FEE = art('test/MockFeeERC20')
const NOBOOL = art('test/MockNoBoolERC20')
const REENTRANT = art('test/MockReentrantERC20')
const LENS_ART = art('test/BalanceLens')
const poolAbi = POOL_ART.abi
const errorAbi = [...poolAbi, ...PLAIN.abi, ...REENTRANT.abi] as Abi

// ------------------------------------------------------------------ actors, tokens and the pool

const E18 = 10n ** 18n
const E6 = 10n ** 6n
const ONE = 10n ** 36n
const DAY = 86_400
const D = 7 * DAY // the stream length every suite's pool uses
const DUST = 5n // the most rounding may hold back from one payout, in the token's smallest unit

const addr = (n: number) => pad(toHex(n), { size: 20 }) as Address
const OWNER = addr(0x5a0001)
const TREASURY = addr(0x5a0002)
const ALICE = addr(0x5a0003)
const BOB = addr(0x5a0004)
const STRANGER = addr(0x5a0005)
const NEWOWNER = addr(0x5a0006)

// mock tokens: code put in place by state overrides (see contracts/test/StakingMocks.sol)
const RATCHET = addr(0x5a7001) // the staked token
const WETH = addr(0x5a7002)
const USDG = addr(0x5a7003) // amounts in 6 decimals
const FOT = addr(0x5a7004) // burns 1% of every transfer
const USDT = addr(0x5a7005) // returns no bool, 6 decimals
const REENT = addr(0x5a7006) // calls back into the pool on every transfer
const STRAY = addr(0x5a7007) // never listed: sent to the pool by mistake
const EXTRA = Array.from({ length: 17 }, (_, i) => addr(0x5a7100 + i)) // for the listing limit
const LENS = addr(0x5a7fff)

const CREATE2_DEPLOYER: Address = '0x4e59b44847b379578588920cA78FbF26c0B4956C'
const ZERO_SALT = pad('0x00', { size: 32 })
const poolInit = (stakingToken: Address, owner: Address, duration: number) =>
  encodeDeployData({ abi: poolAbi, bytecode: POOL_ART.bytecode, args: [stakingToken, owner, BigInt(duration)] })
const INIT = poolInit(RATCHET, OWNER, D)
const POOL = getCreate2Address({ from: CREATE2_DEPLOYER, salt: ZERO_SALT, bytecodeHash: keccak256(INIT) })

// starting balances, written into the mocks' storage, and approvals of the pool
const STAKER_RATCHET = 2_000_000_000n * E18 // two billion: enough for a billion-token stake
const FUNDS = 10n ** 30n
const STRAY_IN_POOL = 5n * E18
const holders: Record<Address, Address[]> = {
  [RATCHET]: [ALICE, BOB],
  [WETH]: [OWNER, TREASURY, STRANGER],
  [USDG]: [OWNER],
  [FOT]: [OWNER],
  [USDT]: [OWNER],
  [REENT]: [OWNER],
  [STRAY]: [],
  ...Object.fromEntries(EXTRA.map((t) => [t, [OWNER]])),
}

const word = (x: bigint | Address) => pad(toHex(typeof x === 'bigint' ? x : BigInt(x)), { size: 32 })
const mapSlot = (key: Address | Hex, slot: bigint | Hex) =>
  keccak256(encodeAbiParameters([{ type: typeof key === 'string' && key.length === 42 ? 'address' : 'bytes32' }, { type: typeof slot === 'bigint' ? 'uint256' : 'bytes32' }], [key, slot] as never))
const balanceSlot = (who: Address) => mapSlot(who, 0n)
const allowanceSlot = (owner: Address, spender: Address) => mapSlot(spender, mapSlot(owner, 1n))

function tokenOverride(token: Address, code: Hex, extra: Record<Hex, Hex> = {}) {
  const stateDiff: Record<Hex, Hex> = { ...extra }
  let supply = 0n
  for (const h of holders[token] ?? []) {
    const amount = token === RATCHET ? STAKER_RATCHET : FUNDS
    stateDiff[balanceSlot(h)] = word(amount)
    stateDiff[allowanceSlot(h, POOL)] = word(maxUint256)
    supply += amount
  }
  if (token === STRAY) {
    stateDiff[balanceSlot(POOL)] = word(STRAY_IN_POOL)
    supply += STRAY_IN_POOL
  }
  stateDiff[word(2n)] = word(supply) // totalSupply
  return { code, stateDiff }
}

const stateOverrides = {
  [RATCHET]: tokenOverride(RATCHET, PLAIN.deployedBytecode),
  [WETH]: tokenOverride(WETH, PLAIN.deployedBytecode),
  [USDG]: tokenOverride(USDG, PLAIN.deployedBytecode),
  [FOT]: tokenOverride(FOT, FEE.deployedBytecode),
  [USDT]: tokenOverride(USDT, NOBOOL.deployedBytecode),
  [REENT]: tokenOverride(REENT, REENTRANT.deployedBytecode, { [word(4n)]: word(POOL) }), // hook = the pool
  [STRAY]: tokenOverride(STRAY, PLAIN.deployedBytecode),
  ...Object.fromEntries(EXTRA.map((t) => [t, tokenOverride(t, PLAIN.deployedBytecode)])),
  [LENS]: { code: LENS_ART.deployedBytecode },
}

// ------------------------------------------------------------------ scenario building

type Res = { status: string; returnData: Hex; gasUsed: string; error?: { message?: string; data?: Hex } }
interface Call {
  label: string
  from: Address
  /** Omitted for a contract creation. */
  to?: Address
  data: Hex
  /** Seconds after the suite's first block. */
  t: number
  /** Error name the call must revert with; omitted means it must succeed. */
  expect?: string
  check?: (r: Res) => string | undefined
  gas?: boolean
  /** Setup steps are run but not listed. */
  quiet?: boolean
}
interface Suite {
  name: string
  calls: Call[]
}

let suite: Suite
let now = 0
const define = (name: string, build: () => void): Suite => {
  suite = { name, calls: [] }
  now = 0
  build()
  return suite
}
/** Moves the clock to `t` seconds after the suite's start; later calls land in a later block. */
const at = (t: number) => {
  if (t < now) throw new Error(`time goes back to ${t} in "${suite.name}"`)
  now = t
}
const call = (c: Omit<Call, 't'>) => suite.calls.push({ ...c, t: now })
const fn = (abi: Abi, functionName: string, args: unknown[] = []) => encodeFunctionData({ abi, functionName, args })
const read = (abi: Abi, functionName: string, data: Hex) => decodeFunctionResult({ abi, functionName, data }) as any

const pool = (from: Address, functionName: string, args: unknown[] = [], extra: Partial<Call> = {}) =>
  call({ label: functionName, from, to: POOL, data: fn(poolAbi, functionName, args), ...extra })
const poolView = (label: string, functionName: string, args: unknown[], want: (v: any) => string | undefined) =>
  call({ label, from: STRANGER, to: POOL, data: fn(poolAbi, functionName, args), check: (r) => want(read(poolAbi, functionName, r.returnData)) })
/** Balances of every holder in every token, in one call: b[token][holder]. */
const balances = (label: string, tokens: Address[], who: Address[], want: (b: bigint[][]) => string | undefined) =>
  call({
    label, from: STRANGER, to: LENS, data: fn(LENS_ART.abi, 'balances', [tokens, who]),
    check: (r) => {
      const flat = read(LENS_ART.abi, 'balances', r.returnData) as bigint[]
      return want(tokens.map((_, i) => flat.slice(i * who.length, (i + 1) * who.length)))
    },
  })
const deployPool = (...rewards: Address[]) => {
  call({
    label: 'deploy the pool through the CREATE2 deployer', from: OWNER, to: CREATE2_DEPLOYER, data: concat([ZERO_SALT, INIT]), quiet: true, gas: true,
    check: (r) => (r.returnData.toLowerCase() === POOL.toLowerCase() ? undefined : `deployed at ${r.returnData}, want ${POOL}`),
  })
  for (const t of rewards) pool(OWNER, 'listReward', [t], { quiet: true })
}
const stake = (who: Address, amount: bigint, extra: Partial<Call> = {}) => pool(who, 'stake', [amount], { quiet: true, ...extra })
const deposit = (token: Address, amount: bigint, extra: Partial<Call> = {}) => pool(OWNER, 'deposit', [token, amount], { quiet: true, ...extra })

// ------------------------------------------------------------------ expectations

/** An exact amount as a fraction: the ideal payout, before any rounding. */
type Q = { n: bigint; d: bigint }
const q = (n: bigint, d = 1n): Q => ({ n, d })
const sum = (...xs: Q[]): Q => xs.reduce((a, b) => ({ n: a.n * b.d + b.n * a.d, d: a.d * b.d }), q(0n))
/** What `stake` of `total` staked earns while `amount` streams for `dt` seconds of a `D`-second stream. */
const slice = (amount: bigint, dt: number, stake: bigint, total: bigint): Q => q(amount * BigInt(dt) * stake, BigInt(D) * total)
const show = (x: Q) => (x.n % x.d === 0n ? `${x.n / x.d}` : `~${x.n / x.d}`)

const eq = (name: string, got: bigint, want: bigint) => (got === want ? undefined : `${name}: got ${got}, want ${want}`)
/** `got` may not exceed the exact `ideal` (rounding always goes the pool's way: never an over-payment)
 *  and may fall short of it by rounding dust only. */
function near(name: string, got: bigint, ideal: Q | bigint, dust = DUST): string | undefined {
  const x = typeof ideal === 'bigint' ? q(ideal) : ideal
  if (got * x.d > x.n) return `${name}: ${got} is more than the exact ${show(x)}`
  if (x.n - got * x.d > dust * x.d) return `${name}: ${got} is short of the exact ${show(x)} by more than ${dust}`
  return undefined
}
const all = (...problems: (string | undefined)[]) => problems.find(Boolean)
const T = (t: number) => BigInt(t) // seconds after the start, as the pool sees them relative to T0

let T0 = 0n // the first block's timestamp, set before the suites run
type Stream = { tokens: Address[]; perDay: bigint[]; periodFinish: bigint[]; deposited: bigint[]; claimed: bigint[] }
const streamsOf = (v: any): Stream => ({ tokens: v[0], perDay: v[1], periodFinish: v[2], deposited: v[3], claimed: v[4] })
/** rewardData(token): periodFinish, lastUpdate, rate, perToken, deposited, claimed */
const rewardOf = (v: any) => ({ periodFinish: v[0] as bigint, lastUpdate: v[1] as bigint, rate: v[2] as bigint, deposited: v[4] as bigint, claimed: v[5] as bigint })

// ------------------------------------------------------------------ suites

const suites: Suite[] = [
  define('1. one staker takes the whole stream, and nothing after it', () => {
    const R = 7n * E18
    deployPool(WETH)
    stake(ALICE, 100n * E18, { label: 'stake (1 reward listed)', quiet: false, gas: true })
    deposit(WETH, R, { label: 'deposit (1 reward listed)', quiet: false, gas: true })
    at(D / 2)
    poolView('half way: half the stream earned', 'earned', [ALICE, WETH], (v) => near('earned', v, R / 2n))
    poolView('streams(): 1 WETH a day until day 7', 'streams', [], (v) => {
      const s = streamsOf(v)
      return all(near('perDay', s.perDay[0], E18, 1n), eq('periodFinish', s.periodFinish[0], T0 + T(D)), eq('deposited', s.deposited[0], R))
    })
    at(D)
    let earned = 0n
    poolView('at the end: the whole stream earned, less rounding dust', 'earned', [ALICE, WETH], (v) => ((earned = v), near('earned', v, R)))
    pool(ALICE, 'claim', [], { label: 'claim (1 reward listed)', gas: true })
    balances('claim paid exactly what earned() showed', [WETH], [ALICE, POOL], ([[a, p]]) => all(eq('alice WETH', a, earned), eq('pool keeps only dust', p, R - earned)))
    at(2 * D)
    poolView('a week after the end: nothing more earned', 'earned', [ALICE, WETH], (v) => eq('earned', v, 0n))
    pool(ALICE, 'exit', [], { label: 'exit (1 reward listed)', gas: true })
    balances('exit returned the exact stake and no more reward', [RATCHET, WETH], [ALICE, POOL], ([[a, p], [aw]]) =>
      all(eq('alice RATCHET', a, STAKER_RATCHET), eq('pool RATCHET', p, 0n), eq('alice WETH', aw, earned)))
    poolView('streams(): ended, claimed ≤ deposited', 'streams', [], (v) => {
      const s = streamsOf(v)
      return all(eq('perDay', s.perDay[0], 0n), eq('claimed', s.claimed[0], earned), s.claimed[0] <= s.deposited[0] ? undefined : 'claimed more than deposited')
    })
  }),

  define('2. two stakers who join at different times split by stake × time', () => {
    const R = 16n * E18
    const a = 100n * E18
    const b = 300n * E18
    deployPool(WETH)
    stake(ALICE, a)
    deposit(WETH, R)
    at(D / 4)
    stake(BOB, b, { label: 'day 1.75: Bob stakes 3× what Alice staked', quiet: false })
    at(D / 2)
    poolView('day 3.5: Alice has 1/4 + 1/4·1/4 of the stream (5/16)', 'earned', [ALICE, WETH], (v) => near('alice', v, sum(slice(R, D / 4, a, a), slice(R, D / 4, a, a + b))))
    poolView('day 3.5: Bob has 1/4·3/4 (3/16)', 'earned', [BOB, WETH], (v) => near('bob', v, slice(R, D / 4, b, a + b)))
    at((3 * D) / 4)
    pool(BOB, 'exit', [], { label: 'day 5.25: Bob exits' })
    const bobIdeal = slice(R, D / 2, b, a + b)
    let bob = 0n
    balances('Bob got his exact stake back and 3/4 of half the stream (6/16)', [RATCHET, WETH], [BOB], ([[r], [w]]) => ((bob = w), all(eq('bob RATCHET', r, STAKER_RATCHET), near('bob WETH', w, bobIdeal))))
    at(D)
    const aliceIdeal = sum(slice(R, D / 4, a, a), slice(R, D / 2, a, a + b), slice(R, D / 4, a, a))
    let alice = 0n
    poolView('day 7: Alice has 1/4 + 1/4·1/2 + 1/4 (10/16): alone again after Bob left', 'earned', [ALICE, WETH], (v) => ((alice = v), near('alice', v, aliceIdeal)))
    pool(ALICE, 'claim', [])
    balances('Alice was paid exactly what earned() showed', [WETH], [ALICE, POOL], ([[w, p]]) => all(eq('alice WETH', w, alice), eq('pool WETH', p, R - alice - bob)))
    poolView('streams(): paid out the whole deposit less dust, never more', 'streams', [], (v) => {
      const s = streamsOf(v)
      return all(eq('claimed', s.claimed[0], alice + bob), near('claimed', s.claimed[0], R, 2n * DUST))
    })
  }),

  define('3. a deposit while nobody stakes waits for stakers; a stream pauses when everyone leaves', () => {
    const R = 8n * E18
    const s = 100n * E18
    deployPool(WETH)
    deposit(WETH, R, { label: 'deposit 8 WETH with nobody staked', quiet: false })
    at(D)
    poolView('a week later: the stream has not started, its end moved out a week', 'streams', [], (v) => {
      const x = streamsOf(v)
      return all(eq('periodFinish', x.periodFinish[0], T0 + T(2 * D)), near('perDay', x.perDay[0], q(R * T(DAY), T(D)), 1n), eq('claimed', x.claimed[0], 0n))
    })
    at(2 * D)
    stake(ALICE, s, { label: 'day 14: Alice stakes; the stream starts', quiet: false })
    at(2 * D + D / 2)
    pool(ALICE, 'withdraw', [s], { label: 'day 17.5: Alice withdraws everything; the stream pauses half way' })
    poolView('Alice keeps half the stream, owed to her', 'earned', [ALICE, WETH], (v) => near('alice', v, R / 2n))
    at(4 * D)
    poolView('day 28: still paused, the end moved with the pause', 'streams', [], (v) => eq('periodFinish', streamsOf(v).periodFinish[0], T0 + T(4 * D + D / 2)))
    stake(BOB, s, { label: 'day 28: Bob stakes; the stream resumes', quiet: false })
    at(4 * D + D / 4)
    poolView('day 29.75: Bob has a quarter', 'earned', [BOB, WETH], (v) => near('bob', v, R / 4n))
    at(6 * D)
    let alice = 0n
    let bob = 0n
    poolView('day 42: Bob has the second half', 'earned', [BOB, WETH], (v) => ((bob = v), near('bob', v, R / 2n)))
    poolView('Alice still has the first half', 'earned', [ALICE, WETH], (v) => ((alice = v), near('alice', v, R / 2n)))
    pool(ALICE, 'claim', [])
    pool(BOB, 'exit', [])
    balances('both paid exactly; Bob has his stake; the pool keeps dust only', [WETH, RATCHET], [ALICE, BOB, POOL], ([[aw, bw, pw], [, br, pr]]) =>
      all(eq('alice WETH', aw, alice), eq('bob WETH', bw, bob), eq('bob RATCHET', br, STAKER_RATCHET), eq('pool RATCHET', pr, 0n), near('paid', aw + bw, R, 2n * DUST), eq('pool WETH', pw, R - aw - bw)))
  }),

  define('4. top-ups mid-stream carry the leftover; dust cannot stretch a stream', () => {
    // the rule: a deposit at least as large as what is left starts a fresh full-length stream with
    // the leftover; a smaller one moves the end out by (D - remaining) × deposit / leftover
    let rate = (7n * E18 * ONE) / T(D)
    let finish = T(D)
    const model = (t: number, got: bigint) => {
      const remaining = finish > T(t) ? finish - T(t) : 0n
      const left = remaining * rate
      const added = got * ONE
      const span = added >= left ? T(D) : remaining + ((T(D) - remaining) * added) / left
      ;[rate, finish] = [(added + left) / span, T(t) + span]
    }
    const checkStream = (label: string, also?: (x: ReturnType<typeof rewardOf>) => string | undefined) => {
      const [r, f] = [rate, finish]
      poolView(label, 'rewardData', [WETH], (v) => {
        const x = rewardOf(v)
        return all(eq('periodFinish', x.periodFinish, T0 + f), eq('rate', x.rate, r), also?.(x))
      })
    }
    const a = 100n * E18
    deployPool(WETH)
    stake(ALICE, a)
    deposit(WETH, 7n * E18, { label: 'day 0: deposit 7 WETH, a week long', quiet: false })
    at(D / 2)
    deposit(WETH, 7n * E18, { label: 'day 3.5: deposit 7 more, twice the 3.5 left', quiet: false })
    model(D / 2, 7n * E18)
    checkStream('a fresh week-long stream of 10.5: ends day 10.5', (x) => eq('periodFinish', x.periodFinish, T0 + T(D + D / 2)))
    at(D)
    poolView('day 7: earned 3.5 + 10.5/2 = 8.75', 'earned', [ALICE, WETH], (v) => near('earned', v, (875n * E18) / 100n))
    let before = 0n
    poolView('rate before the dust', 'rewardData', [WETH], (v) => ((before = rewardOf(v).rate), undefined))
    deposit(WETH, 1n, { label: 'day 7: a 1-wei deposit', quiet: false })
    model(D, 1n)
    checkStream('…does not move the end (day 10.5) and does not slow the stream', (x) =>
      all(eq('periodFinish', x.periodFinish, T0 + T(D + D / 2)), x.rate >= before ? undefined : `rate fell from ${before} to ${x.rate}`))
    at(D + 3600)
    deposit(WETH, 1n, { label: 'an hour later, another 1-wei deposit', quiet: false })
    model(D + 3600, 1n)
    at(D + 7200)
    deposit(WETH, 1n, { label: 'and another', quiet: false })
    model(D + 7200, 1n)
    checkStream('the end still has not moved', (x) => eq('periodFinish', x.periodFinish, T0 + T(D + D / 2)))
    at((5 * D) / 4)
    deposit(WETH, E18, { label: 'day 8.75: deposit 1 WETH, less than the ~2.625 left', quiet: false })
    const remaining = T(D + D / 2 - (5 * D) / 4)
    model((5 * D) / 4, E18)
    const moved = finish - T(D + D / 2)
    checkStream(`moves the end out by (7 - 1.75 days) × 1/2.625 ≈ 2 days only (${moved} s), not a fresh week`, () =>
      moved > 0n && moved <= ((T(D) - remaining) * 2n) / 5n ? undefined : `moved ${moved} s`)
    at(Number(finish))
    const total = 15n * E18 + 3n
    let earned = 0n
    poolView(`day ${+(Number(finish) / DAY).toFixed(2)}, the end: earned all 15 WETH + 3 wei ever deposited, less dust`, 'earned', [ALICE, WETH], (v) => ((earned = v), near('earned', v, total)))
    pool(ALICE, 'claim', [])
    balances('claim paid exactly that; the pool keeps dust only', [WETH], [ALICE, POOL], ([[w, p]]) => all(eq('alice WETH', w, earned), eq('pool WETH', p, total - earned)))
    at(2 * D)
    poolView('day 14: nothing more (no double pay)', 'earned', [ALICE, WETH], (v) => eq('earned', v, 0n))
    poolView('streams(): deposited counts every wei, claimed ≤ deposited', 'streams', [], (v) => {
      const s = streamsOf(v)
      return all(eq('deposited', s.deposited[0], total), eq('claimed', s.claimed[0], earned))
    })
  }),

  define('5. four reward assets at once, one charging a fee, one returning no bool', () => {
    const a = 100n * E18
    const b = 300n * E18
    const R = [4n * E18, 4_000n * E6, 400n * E18, 4_000n * E6] // WETH, USDG, fee token, USDT-like
    const got = [R[0], R[1], (R[2] * 99n) / 100n, R[3]] // what arrives of the fee token
    const tokens = [WETH, USDG, FOT, USDT]
    deployPool(...tokens)
    stake(ALICE, a, { label: 'stake (4 rewards listed)', quiet: false, gas: true })
    stake(BOB, b)
    tokens.forEach((t, i) => deposit(t, R[i], i === 3 ? { label: 'deposit a token that returns no bool (4 rewards listed)', quiet: false, gas: true } : {}))
    poolView('streams(): the fee token is booked at what arrived (396 of 400)', 'streams', [], (v) => {
      const s = streamsOf(v)
      return all(...tokens.map((_, i) => eq(`deposited[${i}]`, s.deposited[i], got[i])))
    })
    at(D)
    let ea: bigint[] = []
    let eb: bigint[] = []
    poolView('earnedAll(Alice): a quarter of each', 'earnedAll', [ALICE], ([, v]) => ((ea = v), all(...tokens.map((_, i) => near(`alice[${i}]`, v[i], q(got[i], 4n))))))
    poolView('earnedAll(Bob): three quarters of each', 'earnedAll', [BOB], ([, v]) => ((eb = v), all(...tokens.map((_, i) => near(`bob[${i}]`, v[i], q(got[i] * 3n, 4n))))))
    pool(ALICE, 'claim', [], { label: 'claim (4 rewards listed)', gas: true })
    pool(BOB, 'exit', [], { label: 'exit (4 rewards listed)', gas: true })
    const arrives = (x: bigint) => x - (x * 100n) / 10_000n // the fee token burns 1% on the way
    balances('each paid exactly earned (less the token\'s own 1% on the fee token); Bob\'s stake back exactly', [...tokens, RATCHET], [ALICE, BOB, POOL], (m) =>
      all(
        ...[0, 1, 3].flatMap((i) => [eq(`alice[${i}]`, m[i][0], ea[i]), eq(`bob[${i}]`, m[i][1], eb[i])]),
        eq('alice fee token', m[2][0], arrives(ea[2])),
        eq('bob fee token', m[2][1], arrives(eb[2])),
        eq('bob RATCHET', m[4][1], STAKER_RATCHET),
        ...tokens.map((_, i) => eq(`pool keeps the rest [${i}]`, m[i][2], got[i] - ea[i] - eb[i])),
        ...tokens.map((_, i) => near(`paid [${i}]`, ea[i] + eb[i], got[i], 2n * DUST)),
      ))
    poolView('streams(): claimed ≤ deposited for every asset', 'streams', [], (v) => {
      const s = streamsOf(v)
      return all(...tokens.map((_, i) => all(eq(`claimed[${i}]`, s.claimed[i], ea[i] + eb[i]), s.claimed[i] <= s.deposited[i] ? undefined : `claimed[${i}] > deposited`)))
    })
  }),

  define('6. exact stakes and claims, a billion tokens staked against a 6-decimal reward', () => {
    const a1 = 123_456_789_123_456_789_123n // 123.45… RATCHET
    const a2 = 23_456_789_123_456_789_123n
    const aLeft = a1 - a2 // exactly 100 RATCHET
    const big = 1_000_000_000n * E18 // Bob: a billion RATCHET
    const W = E18
    const U = 1_000n * E6
    deployPool(WETH, USDT)
    stake(ALICE, a1)
    stake(BOB, big)
    deposit(WETH, W)
    deposit(USDT, U)
    at(D / 3)
    pool(ALICE, 'withdraw', [a2], { label: 'day 2.33: Alice withdraws part of her stake' })
    balances('she got exactly that part back', [RATCHET], [ALICE], ([[r]]) => eq('alice RATCHET', r, STAKER_RATCHET - a1 + a2))
    pool(ALICE, 'withdraw', [aLeft + 1n], { label: 'withdrawing 1 wei more than her stake', expect: 'InsufficientStake' })
    at(D / 2)
    const ideal = (amount: bigint, t: number) => sum(slice(amount, D / 3, a1, a1 + big), slice(amount, t - D / 3, aLeft, aLeft + big))
    let ea: bigint[] = []
    poolView('day 3.5: Alice\'s share of the USDT-like stream is ~0.000058 (58 units): precision holds', 'earnedAll', [ALICE], ([, v]) =>
      ((ea = v), all(near('alice WETH', v[0], ideal(W, D / 2)), near('alice USDT', v[1], ideal(U, D / 2), 2n), v[1] > 0n ? undefined : 'nothing earned')))
    pool(ALICE, 'claim', [])
    balances('claim paid exactly earnedAll()', [WETH, USDT], [ALICE], ([[w], [u]]) => all(eq('alice WETH', w, ea[0]), eq('alice USDT', u, ea[1])))
    at(D)
    let eb: bigint[] = []
    poolView('day 7: Bob\'s share (the rest, less dust)', 'earnedAll', [BOB], ([, v]) => {
      eb = v
      const bob = (amount: bigint) => sum(slice(amount, D / 3, big, a1 + big), slice(amount, D - D / 3, big, aLeft + big))
      return all(near('bob WETH', v[0], bob(W)), near('bob USDT', v[1], bob(U)))
    })
    pool(BOB, 'exit', [])
    let ea2: bigint[] = []
    poolView('Alice\'s second half', 'earnedAll', [ALICE], ([, v]) => ((ea2 = v), all(near('alice WETH', ea[0] + v[0], ideal(W, D), 2n * DUST), near('alice USDT', ea[1] + v[1], ideal(U, D), 2n))))
    pool(ALICE, 'exit', [])
    balances('both stakes back to the wei; rewards exactly as earned; the pool keeps dust only', [RATCHET, WETH, USDT], [ALICE, BOB, POOL], ([[ra, rb, rp], [wa, wb, wp], [ua, ub, up]]) =>
      all(
        eq('alice RATCHET', ra, STAKER_RATCHET), eq('bob RATCHET', rb, STAKER_RATCHET), eq('pool RATCHET', rp, 0n),
        eq('alice WETH', wa, ea[0] + ea2[0]), eq('bob WETH', wb, eb[0]), eq('alice USDT', ua, ea[1] + ea2[1]), eq('bob USDT', ub, eb[1]),
        eq('pool WETH', wp, W - wa - wb), eq('pool USDT', up, U - ua - ub), near('WETH paid', wa + wb, W, 4n * DUST), near('USDT paid', ua + ub, U, 4n * DUST),
      ))
    poolView('totalStaked back to 0; claimed ≤ deposited', 'streams', [], (v) => {
      const s = streamsOf(v)
      return all(...[0, 1].map((i) => (s.claimed[i] <= s.deposited[i] ? undefined : `claimed[${i}] > deposited`)))
    })
    poolView('totalStaked is 0', 'totalStaked', [], (v) => eq('totalStaked', v, 0n))
  }),

  define('7. access control: distributors, recover, two-step ownership', () => {
    deployPool(WETH)
    stake(ALICE, 100n * E18)
    pool(STRANGER, 'deposit', [WETH, E18], { label: 'a stranger deposits', expect: 'NotDistributor' })
    pool(TREASURY, 'deposit', [WETH, E18], { label: 'the treasury deposits before it is a distributor', expect: 'NotDistributor' })
    pool(OWNER, 'setDistributor', [TREASURY, true], { label: 'owner makes the treasury a distributor' })
    pool(TREASURY, 'deposit', [WETH, E18], { label: 'the treasury deposits' })
    pool(OWNER, 'setDistributor', [TREASURY, false], { label: 'owner revokes it' })
    pool(TREASURY, 'deposit', [WETH, E18], { label: 'the treasury deposits again', expect: 'NotDistributor' })
    pool(STRANGER, 'setDistributor', [STRANGER, true], { label: 'a stranger makes itself a distributor', expect: 'NotOwner' })
    pool(STRANGER, 'listReward', [USDG], { label: 'a stranger lists a reward', expect: 'NotOwner' })
    pool(OWNER, 'deposit', [STRAY, E18], { label: 'deposit of an unlisted token', expect: 'NotListed' })
    pool(OWNER, 'recover', [RATCHET, OWNER, 1n], { label: 'owner recovers staked RATCHET', expect: 'CannotRecover' })
    pool(OWNER, 'recover', [WETH, OWNER, 1n], { label: 'owner recovers a listed reward', expect: 'CannotRecover' })
    pool(STRANGER, 'recover', [STRAY, STRANGER, STRAY_IN_POOL], { label: 'a stranger recovers a stray token', expect: 'NotOwner' })
    pool(OWNER, 'recover', [STRAY, OWNER, STRAY_IN_POOL], { label: 'owner recovers a token sent by mistake' })
    balances('it went to the owner', [STRAY], [OWNER, POOL], ([[o, p]]) => all(eq('owner', o, STRAY_IN_POOL), eq('pool', p, 0n)))
    pool(OWNER, 'withdraw', [1n], { label: 'the owner cannot withdraw anyone\'s stake', expect: 'InsufficientStake' })
    pool(OWNER, 'transferOwnership', [NEWOWNER], { label: 'owner proposes a new owner' })
    poolView('still the old owner until accepted', 'owner', [], (v) => eq('owner', BigInt(v), BigInt(OWNER)))
    pool(STRANGER, 'acceptOwnership', [], { label: 'a stranger accepts', expect: 'NotPendingOwner' })
    pool(NEWOWNER, 'acceptOwnership', [], { label: 'the new owner accepts' })
    poolView('owner is the new owner', 'owner', [], (v) => eq('owner', BigInt(v), BigInt(NEWOWNER)))
    poolView('nothing pending', 'pendingOwner', [], (v) => eq('pendingOwner', BigInt(v), 0n))
    pool(OWNER, 'listReward', [USDG], { label: 'the old owner lists a reward', expect: 'NotOwner' })
    pool(NEWOWNER, 'listReward', [USDG], { label: 'the new owner lists one' })
    at(D)
    pool(ALICE, 'exit', [])
    balances('Alice exits with her exact stake and the 1 WETH stream', [RATCHET, WETH], [ALICE], ([[r], [w]]) => all(eq('alice RATCHET', r, STAKER_RATCHET), near('alice WETH', w, E18)))
  }),

  define('8. limits: 16 rewards at most, no zero amounts', () => {
    deployPool(...EXTRA.slice(0, 16))
    pool(OWNER, 'listReward', [EXTRA[16]], { label: 'listing a 17th reward', expect: 'TooManyRewards' })
    poolView('16 rewards listed', 'rewardTokens', [], (v) => eq('rewards', BigInt(v.length), 16n))
    pool(ALICE, 'stake', [0n], { label: 'stake 0', expect: 'ZeroAmount' })
    stake(ALICE, 100n * E18, { label: 'stake (16 rewards listed)', quiet: false, gas: true })
    pool(ALICE, 'withdraw', [0n], { label: 'withdraw 0', expect: 'ZeroAmount' })
    pool(OWNER, 'deposit', [EXTRA[0], 0n], { label: 'deposit 0', expect: 'ZeroAmount' })
    deposit(EXTRA[15], E18, { label: 'deposit (16 rewards listed)', quiet: false, gas: true })
    at(D)
    pool(ALICE, 'exit', [], { label: 'exit (16 rewards listed)', gas: true })
    balances('stake and the 16th asset\'s stream paid', [RATCHET, EXTRA[15]], [ALICE], ([[r], [w]]) => all(eq('alice RATCHET', r, STAKER_RATCHET), near('alice', w, E18)))
    at(D + 3600)
    pool(ALICE, 'claim', [], { label: 'claim with nothing owed (16 rewards listed)', gas: true })
  }),

  define('9. listing guards, reentry, and a frozen reward asset', () => {
    deployPool()
    pool(OWNER, 'listReward', [RATCHET], { label: 'list the staked token as a reward', expect: 'StakingTokenCannotBeReward' })
    pool(OWNER, 'listReward', [addr(0)], { label: 'list the zero address', expect: 'ZeroAddress' })
    pool(OWNER, 'listReward', [ALICE], { label: 'list an address with no code', expect: 'NotAContract' })
    pool(OWNER, 'listReward', [WETH], { quiet: true })
    pool(OWNER, 'listReward', [WETH], { label: 'list WETH twice', expect: 'AlreadyListed' })
    pool(OWNER, 'listReward', [USDG], { quiet: true })
    pool(OWNER, 'listReward', [REENT], { quiet: true })
    stake(ALICE, 100n * E18)
    deposit(WETH, E18)
    deposit(USDG, 1_000n * E6)
    deposit(REENT, E18, { label: 'deposit a token that calls back into the pool from transferFrom', quiet: false })
    const reentry = toFunctionSelector('Reentrancy()')
    const reentries = (label: string, n: bigint) =>
      call({ label, from: STRANGER, to: REENT, data: fn(REENTRANT.abi, 'reentries'), check: (r) => eq('reentries', BigInt(r.returnData), n) })
    const lastError = (label: string) =>
      call({ label, from: STRANGER, to: REENT, data: fn(REENTRANT.abi, 'lastError'), check: (r) => eq('lastError', BigInt(r.returnData.slice(0, 10)), BigInt(reentry)) })
    lastError('…its claim() from inside was refused with Reentrancy')
    at(D)
    pool(ALICE, 'claim', [], { label: 'claim: the token calls claim() again from transfer' })
    reentries('…it tried twice in all', 2n)
    lastError('…refused with Reentrancy again; the outer claim went through')
    balances('Alice was paid each stream once', [WETH, USDG, REENT], [ALICE], ([[w], [u], [x]]) => all(near('WETH', w, E18), near('USDG', u, 1_000n * E6), near('reentrant token', x, E18)))
    deposit(WETH, E18)
    deposit(USDG, 1_000n * E6)
    call({ label: 'the USDG-like token freezes all transfers', from: STRANGER, to: USDG, data: fn(PLAIN.abi, 'setPaused', [true]) })
    at(2 * D)
    pool(ALICE, 'claim', [], { label: 'claim() of every asset now fails', expect: 'TransferFailed' })
    pool(ALICE, 'claimReward', [WETH], { label: 'claimReward(WETH) still pays' })
    pool(ALICE, 'claimReward', [STRAY], { label: 'claimReward of an unlisted token', expect: 'NotListed' })
    pool(ALICE, 'withdraw', [100n * E18], { label: 'the stake still comes out' })
    balances('stake back; second WETH stream paid', [RATCHET, WETH], [ALICE], ([[r], [w]]) => all(eq('alice RATCHET', r, STAKER_RATCHET), near('WETH', w, 2n * E18, 2n * DUST)))
    call({ label: 'USDG unfreezes', from: STRANGER, to: USDG, data: fn(PLAIN.abi, 'setPaused', [false]), quiet: true })
    pool(ALICE, 'claimReward', [USDG], { label: 'the USDG owed was kept and is paid' })
    balances('Alice has both USDG streams', [USDG], [ALICE], ([[u]]) => near('USDG', u, 2_000n * E6, 2n * DUST))
  }),

  define('10. constructor guards; token calls that fail are caught', () => {
    const create = (label: string, token: Address, owner: Address, duration: number, expect?: string) =>
      call({ label, from: OWNER, data: poolInit(token, owner, duration), expect })
    create('a pool with a stream under an hour', RATCHET, OWNER, 3600 - 1, 'BadDuration')
    create('a pool with a stream over 90 days', RATCHET, OWNER, 90 * DAY + 1, 'BadDuration')
    create('a pool of the zero token', addr(0), OWNER, D, 'ZeroAddress')
    create('a pool with no owner', RATCHET, addr(0), D, 'ZeroAddress')
    create('a pool with a one-hour stream (the shortest)', RATCHET, OWNER, 3600)
    create('a pool with a 90-day stream (the longest)', RATCHET, OWNER, 90 * DAY)
    deployPool(WETH)
    pool(OWNER, 'deposit', [WETH, FUNDS + 1n], { label: 'deposit more than the distributor holds: the token returns false', expect: 'TransferFailed' })
    pool(OWNER, 'recover', [STRAY, OWNER, STRAY_IN_POOL + 1n], { label: 'recover more than the pool holds: the token returns false', expect: 'TransferFailed' })
    pool(OWNER, 'recover', [STRANGER, OWNER, 1n], { label: 'recover from an address with no code (an empty call is not a transfer)', expect: 'TransferFailed' })
  }),
]

// ------------------------------------------------------------------ run

function errName(data: Hex | undefined): string {
  if (!data || data === '0x') return 'revert (no data)'
  try {
    const e = decodeErrorResult({ abi: errorAbi, data })
    if (e.errorName === 'Error' || e.errorName === 'Panic') return `${e.errorName}(${(e.args as unknown[])[0]})`
    return e.errorName
  } catch {
    return `unknown ${data.slice(0, 10)}`
  }
}

async function rpc<R>(method: string, params: unknown[]): Promise<R> {
  for (let attempt = 1; ; attempt++) {
    const res = await fetch(RPC, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      signal: AbortSignal.timeout(120_000),
    })
    const text = await res.text()
    let j: { result?: R; error?: { message: string } } = {}
    try {
      j = JSON.parse(text)
    } catch {}
    if (j.result !== undefined) return j.result
    const why = j.error?.message ?? `HTTP ${res.status} ${text.slice(0, 120)}`
    // the public RPC answers both its rate limit and an oversized request with 429; suites stay under
    // MAX_CALLS, so a 429 here is the rate limit and worth waiting out, like a 5xx from its CDN
    if (attempt >= 6 || !(/429|too many/i.test(why) || res.status >= 500)) throw new Error(`${method}: ${why.slice(0, 200)}`)
    await new Promise((r) => setTimeout(r, attempt * 8_000))
  }
}

const head = await rpc<{ number: Hex; timestamp: Hex }>('eth_getBlockByNumber', ['latest', false])
const chainId = await rpc<Hex>('eth_chainId', [])
const headNumber = BigInt(head.number)
T0 = BigInt(head.timestamp) + 60n
console.log(`chain ${Number(chainId)} via ${RPC}; fork of block ${headNumber}`)
console.log(`pool ${POOL} (CREATE2 through ${CREATE2_DEPLOYER}), stream ${D / DAY} days; nothing is signed or sent`)

// `npm run staking-test -- 4 5` runs suites 4 and 5 only
const picked = process.argv.slice(2).map(Number)
const run = picked.length ? suites.filter((_, i) => picked.includes(i + 1)) : suites

let fails = 0
let steps = 0
const gas = new Map<string, number>()
for (const [k, s] of run.entries()) {
  if (s.calls.length > MAX_CALLS) throw new Error(`suite "${s.name}" has ${s.calls.length} calls; the RPC takes ${MAX_CALLS}`)
  // consecutive calls at the same time share a block; each new time is a new block
  const blocks: { t: number; calls: Call[] }[] = []
  for (const c of s.calls) {
    const last = blocks.at(-1)
    if (last && last.t === c.t) last.calls.push(c)
    else blocks.push({ t: c.t, calls: [c] })
  }
  const blockStateCalls = blocks.map((b, i) => ({
    blockOverrides: { time: toHex(T0 + BigInt(b.t)), number: toHex(headNumber + BigInt(i + 1)) },
    ...(i === 0 ? { stateOverrides } : {}),
    calls: b.calls.map((c) => ({ from: c.from, to: c.to, data: c.data, gas: toHex(15_000_000n) })),
  }))
  if (k > 0) await new Promise((r) => setTimeout(r, 4_000))
  const out = await rpc<{ calls: Res[] }[]>('eth_simulateV1', [{ blockStateCalls, validation: false }, toHex(headNumber)])
  const results = out.flatMap((b) => b.calls)
  console.log(`\n■ ${s.name}`)
  let shownT = 0
  s.calls.forEach((c, j) => {
    const r = results[j]
    let problem: string | undefined
    if (!r) problem = 'no result'
    else if (c.expect) {
      if (r.status === '0x1') problem = `succeeded, expected ${c.expect}`
      else {
        const name = errName((r.error?.data ?? r.returnData) as Hex)
        if (name !== c.expect) problem = `reverted with ${name}, expected ${c.expect}`
      }
    } else if (r.status !== '0x1') problem = `reverted: ${errName((r.error?.data ?? r.returnData) as Hex)}`
    else {
      try {
        problem = c.check?.(r)
      } catch (e) {
        problem = `could not read the result: ${(e as Error).message.split('\n')[0]}`
      }
    }
    steps++
    if (problem) fails++
    if (c.gas && r?.status === '0x1' && !gas.has(c.label)) gas.set(c.label, Number(r.gasUsed))
    if (c.quiet && !problem) return
    if (c.t !== shownT) console.log(`  — day ${+(c.t / DAY).toFixed(4)}`)
    shownT = c.t
    const note = c.expect && !problem ? ` → ${c.expect}` : ''
    console.log(`  ${problem ? 'FAIL' : 'ok  '} ${c.label}${note}${problem ? `  ← ${problem}` : ''}`)
  })
}

console.log(`\ngas used:`)
for (const [k, v] of gas) console.log(`  ${k}: ${v.toLocaleString()}`)
console.log(fails ? `\n${fails} of ${steps} steps FAILED` : `\nall ${steps} steps passed across ${run.length} suites`)
process.exit(fails ? 1 : 0)
