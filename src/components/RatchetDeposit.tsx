// Wallet deposits into $RATCHET's own pool, which runs the QHooks launchpad hook. Deposits from the
// site are on for this pool only, after a review of the pool and its hook together
// (src/lib/reviewedPools.ts). The wallet pays in plain ETH: the site buys the $RATCHET half in the
// pool, and the position manager wraps the ETH half on the way in and unwraps it on the way out.
import { Check, Loader2, X } from 'lucide-react'
import { useCallback, useEffect, useState, type ReactNode } from 'react'
import type { Address, Hex } from 'viem'
import { closeWithBand, DEPOSIT_BAND, planEthDeposit, runEthDeposit, simError, WITHDRAW_BAND, type EthDepositPlan } from '../lib/ethDeposit'
import { fmtNum, fmtUsd } from '../lib/format'
import {
  approvals,
  balance,
  collectToEthTx,
  feesOwed,
  forgetPosition,
  quoteExactIn,
  readPosition,
  savePosition,
  savedPositions,
  sellForEthTx,
  send,
  simulateOnServer,
  slot0,
  type Key,
  type LivePosition,
  type SimResult,
  type Tx,
} from '../lib/lp'
import { perUnit, rangeAbove, rangeAround, sqrtAtTick } from '../lib/lpMath'
import { RATCHET_POOL } from '../lib/reviewedPools'
import { switchTo, useWallet, walletChain } from '../lib/wallet'
import { toast } from './ui'
import { WalletButton } from './WalletButton'

const P = RATCHET_POOL
const CHAIN = P.chain
const KEY: Key = { currency0: P.currency0 as Address, currency1: P.currency1 as Address, fee: P.fee, tickSpacing: P.tickSpacing, hooks: P.hooks as Address }
const POOL_ID = P.id as Hex
const SYMBOL = P.symbol1
const TOKEN = P.currency1 as Address
/** ETH left in the wallet for gas: about 40 transactions at today's gas price. */
const GAS_RESERVE = 5n * 10n ** 14n
/** Above this the buy loses too much to the pool's fee, the hook and the price move: the site stops. */
const MAX_BUY_COST = 0.06
/** Slippage allowed on the buy and the sell, and on what a withdrawal pays out, in percent. */
const SLIPPAGE_PCT = 2
const UR = '0x8876789976decbfcbbbe364623c63652db8c0904' as Address

type Choice = 'treasury' | 'wide' | 'ethOnly'
type Step = { label: string; state: 'todo' | 'busy' | 'done' | 'failed' }

const human = (raw: bigint, decimals = 18) => Number(raw) / 10 ** decimals
const errText = (e: unknown) => {
  const m = String((e as { message?: string })?.message ?? e).split('\n')[0]
  return (e as { code?: number })?.code === 4001 ? 'You declined in your wallet.' : m.slice(0, 220)
}
/** Dollars per million $RATCHET at a tick (both tokens have 18 decimals; the price is RATCHET per WETH). */
const perMAt = (tick: number, ethUsd: number) => (ethUsd / sqrtAtTick(tick) ** 2) * 1e6
const perM = (x: number) => `$${x >= 100 ? x.toFixed(0) : x.toFixed(2)}`
const rangeText = (tl: number, tu: number, ethUsd: number) => `${perM(perMAt(tu, ethUsd))} to ${perM(perMAt(tl, ethUsd))} per million $${SYMBOL}`

/** The wallet gate: connect, then the right network. */
function useGate(): { gate: ReactNode; owner?: Address } {
  const w = useWallet()
  const chain = walletChain(w)
  if (!w.address) return { gate: <WalletButton cta="Connect a wallet to deposit" /> }
  if (chain?.id !== CHAIN) {
    return {
      gate: (
        <button className="btn btn-primary min-h-[44px] px-5 text-[13px]" onClick={() => void switchTo(CHAIN)}>
          Switch your wallet to Robinhood Chain
        </button>
      ),
    }
  }
  return { gate: null, owner: w.address as Address }
}

function StepList({ steps }: { steps: Step[] }) {
  return (
    <ul className="mt-3 space-y-1 text-[13px]">
      {steps.map((s, i) => (
        <li key={i} className="flex items-center gap-2">
          {s.state === 'done' ? <Check size={14} className="text-up" /> : s.state === 'busy' ? <Loader2 size={14} className="animate-spin text-muted" /> : s.state === 'failed' ? <X size={14} className="text-down" /> : <span className="h-3.5 w-3.5 rounded-full border border-line-2" />}
          {s.label}
        </li>
      ))}
    </ul>
  )
}

function SimList({ sim }: { sim: SimResult }) {
  return (
    <ul className="space-y-1">
      {sim.calls.map((c, i) => (
        <li key={i} className="flex items-center gap-2">
          {c.ok ? <Check size={14} className="text-up" /> : <X size={14} className="text-down" />}
          {c.label}
          <span className="text-dim">{c.ok ? 'simulated' : c.error}</span>
        </li>
      ))}
    </ul>
  )
}

/** What a visitor must read before depositing: the check of this pool, in plain words. */
export function RatchetRisks({ depthUsd }: { depthUsd: number | null }) {
  const items = [
    `A 3% fee goes to liquidity providers on every swap, plus 0.6% to the launchpad. Buying the $${SYMBOL} half of a deposit costs about 4%, and selling it back costs about the same again.`,
    `${depthUsd !== null ? `About ${fmtUsd(depthUsd)}` : 'Very little'} of liquidity sits within 2% of the price, so every trade moves the price a lot.`,
    `$${SYMBOL} launched on 10 Dec 2026 and its price swung more than 20x on its first day.`,
    `Impermanent loss: in a ±30% range, if $${SYMBOL} halves a $100 deposit is worth about $52 (holding the same coins: $74; keeping the ETH: $100). If it doubles, about $104 (holding the coins: $144).`,
    `About 91% of the liquidity at the price is the launch position, locked for good. A $100 deposit earns about 4% of the fees while the price is in its range.`,
    `The hook is third-party code (QHooks). It has no owner and cannot touch deposits, fees or withdrawals, but a bug in it could stop trading in this pool, and $${SYMBOL} trades nowhere else.`,
    'Your wallet signs every step and owns the position NFT. Ratchet never holds your funds and cannot undo a transaction.',
  ]
  return (
    <ul className="space-y-1.5 text-[12.5px] leading-relaxed text-muted">
      {items.map((t) => (
        <li key={t} className="flex gap-2">
          <span className="mt-[7px] h-1.5 w-1.5 shrink-0 rounded-full bg-down" aria-hidden="true" />
          {t}
        </li>
      ))}
    </ul>
  )
}

/** Deposit plain ETH (and any $RATCHET already in the wallet) into a range of the pool. */
export function RatchetDeposit({ ethUsd, tick, treasury, depthUsd }: { ethUsd: number | null; tick: number | null; treasury: { tickLower: number; tickUpper: number } | null; depthUsd: number | null }) {
  const { gate, owner } = useGate()
  const [usdText, setUsdText] = useState('100')
  const [choice, setChoice] = useState<Choice>('treasury')
  const [useHeld, setUseHeld] = useState(true)
  const [ack, setAck] = useState(false)
  const [bal, setBal] = useState<{ eth: bigint; token: bigint } | null>(null)
  const [plan, setPlan] = useState<{ p: EthDepositPlan; sim: SimResult; held: bigint; ethUsd: number } | null>(null)
  const [steps, setSteps] = useState<Step[]>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [done, setDone] = useState<string | null>(null)
  /** A new review, amount or range drops the plan and the acknowledgement that went with it. */
  const clear = () => {
    setPlan(null)
    setAck(false)
  }

  const refresh = useCallback(async () => {
    if (!owner) return
    try {
      const [eth, token] = await Promise.all([balance('0x0000000000000000000000000000000000000000', owner), balance(TOKEN, owner)])
      setBal({ eth, token })
    } catch {
      setBal(null)
    }
  }, [owner])
  useEffect(() => void refresh(), [refresh])
  useEffect(() => {
    window.addEventListener('ratchet:balances', refresh)
    return () => window.removeEventListener('ratchet:balances', refresh)
  }, [refresh])

  /** The range of a choice around tick `t`: the treasury's own while it holds the price. */
  const rangeFor = (c: Choice, t: number): [number, number] => {
    if (c === 'ethOnly') return rangeAbove(t, P.tickSpacing, 0.3)
    if (c === 'wide') return rangeAround(t, P.tickSpacing, 1)
    if (treasury && treasury.tickLower <= t && t < treasury.tickUpper) return [treasury.tickLower, treasury.tickUpper]
    return rangeAround(t, P.tickSpacing, 0.3)
  }
  const choices: { id: Choice; label: string; sub: string }[] = [
    { id: 'treasury', label: 'Same range as the treasury', sub: treasury ? 'its ±30% range, both coins' : '±30% around the price, both coins' },
    { id: 'wide', label: 'Wider', sub: 'half to double today’s price, both coins' },
    { id: 'ethOnly', label: 'ETH only', sub: `buys $${SYMBOL} only if it falls, down to about 25% under today’s price` },
  ]
  const preview = tick !== null && ethUsd ? rangeFor(choice, tick) : null
  const usd = Number(usdText.replace(/[$,\s]/g, ''))
  const heldNow = bal?.token ?? 0n

  const review = async () => {
    setError(null)
    setDone(null)
    clear()
    setSteps([])
    if (!owner) return
    if (!ethUsd) return setError('Waiting for the ETH price; try again in a moment.')
    if (!(usd >= 5)) return setError('Enter at least $5.')
    setBusy(true)
    try {
      const [eth, token] = await Promise.all([balance('0x0000000000000000000000000000000000000000', owner), balance(TOKEN, owner)])
      setBal({ eth, token })
      const ethIn = BigInt(Math.floor((usd / ethUsd) * 1e18))
      if (ethIn + GAS_RESERVE > eth) {
        throw new Error(`You hold ${fmtNum(human(eth), 6)} ETH (${fmtUsd(human(eth) * ethUsd)}). This deposit needs ${fmtUsd(usd)} of ETH plus about ${fmtUsd(human(GAS_RESERVE) * ethUsd)} kept for gas. Lower the amount.`)
      }
      const live = await slot0(CHAIN, POOL_ID)
      const [tl, tu] = rangeFor(choice, live.tick)
      const held = choice !== 'ethOnly' && useHeld ? token : 0n
      const p = await planEthDeposit({ chain: CHAIN, key: KEY, poolId: POOL_ID, owner, symbol: SYMBOL, tickLower: tl, tickUpper: tu, ethIn, held, slippagePct: SLIPPAGE_PCT })
      if (p.cost > MAX_BUY_COST) {
        throw new Error(`Buying ${fmtUsd(human(p.buyEth) * ethUsd)} of $${SYMBOL} would lose ${(p.cost * 100).toFixed(1)}% to the fee, the launchpad’s cut and the price move: this pool is thin. The site stops above ${MAX_BUY_COST * 100}%. Lower the amount, or choose “ETH only”.`)
      }
      const sim = await simulateOnServer(CHAIN, owner, p.txs)
      setPlan({ p, sim, held, ethUsd })
      if (!sim.ok) setError(simError(sim))
    } catch (e) {
      setError(errText(e))
    } finally {
      setBusy(false)
    }
  }

  const go = async () => {
    if (!plan || !owner || !ack) return
    const { p, held } = plan
    setBusy(true)
    setError(null)
    setDone(null)
    let bought = false
    try {
      // every step is built again now, with fresh deadlines, and the deposit is planned on the price
      // of the moment right before it is signed (src/lib/ethDeposit.ts runs the whole sequence)
      const r = await runEthDeposit(
        { chain: CHAIN, key: KEY, poolId: POOL_ID, owner, symbol: SYMBOL, p, held, band: DEPOSIT_BAND },
        {
          steps: (labels, doneCount) => setSteps(labels.map((label, j) => ({ label, state: j < doneCount ? 'done' : 'todo' }))),
          mark: (i, state) => setSteps((s) => s.map((x, j) => (j === i ? { ...x, state } : x))),
          bought: () => {
            bought = true
          },
        },
      )
      const id = r.tokenId
      if (id !== null) savePosition({ chain: CHAIN, tokenId: id.toString(), poolId: P.id, pair: `${P.symbol0}/${P.symbol1}`, owner, openedAt: Date.now() })
      const live = await slot0(CHAIN, POOL_ID).catch(() => null)
      const s = live ? Number(live.sqrtPriceX96) / 2 ** 96 : p.sqrt
      const left =
        r.leftover1 > 0n && bought
          ? ` ${fmtNum(human(r.leftover1), 0)} $${SYMBOL} (${fmtUsd((human(r.leftover1) / (s * s)) * plan.ethUsd, { compact: false })}) did not fit in the range at the price when the deposit landed and stayed in your wallet. Put it in next time, or sell it below.`
          : ''
      setDone(`${id !== null ? `Position #${id} is open. It is listed beside this box; collect its fees or close it from there whenever you like.` : 'Deposit sent.'}${r.retried ? ' The price moved while you signed, so the deposit was planned again on the new price.' : ''}${left}`)
      toast('Deposit confirmed', id !== null ? `Position #${id}` : undefined)
      clear()
      window.dispatchEvent(new Event('ratchet:positions'))
      window.dispatchEvent(new Event('ratchet:balances'))
    } catch (e) {
      setSteps((s) => s.map((x) => (x.state === 'busy' ? { ...x, state: 'failed' } : x)))
      // once the buy has landed, every later failure says where the bought $RATCHET is
      setError(`${errText(e)}${bought ? ` The buy went through: your wallet now holds the $${SYMBOL}. Review again to deposit it (the $${SYMBOL} in your wallet goes in first), or sell it back below.` : ''}`)
      if (bought) {
        clear()
        window.dispatchEvent(new Event('ratchet:balances'))
      }
    } finally {
      setBusy(false)
    }
  }

  const E = plan?.ethUsd ?? ethUsd ?? 0
  return (
    <div className="rounded-xl border border-line-2 p-4">
      <p className="label !text-ink">Deposit from your wallet</p>
      <div className="mt-3 grid gap-2 sm:grid-cols-3" role="radiogroup" aria-label="Range">
        {choices.map((c) => (
          <button
            key={c.id}
            role="radio"
            aria-checked={choice === c.id}
            className={`rounded-lg border px-3 py-2.5 text-left transition-colors ${choice === c.id ? 'border-accent/60 bg-accent/[0.06]' : 'border-line-2 hover:border-line-2 hover:bg-card-2'}`}
            onClick={() => {
              setChoice(c.id)
              clear()
            }}
          >
            <span className="block text-[13px] font-medium">{c.label}</span>
            <span className="mt-0.5 block text-[11.5px] text-dim">{c.sub}</span>
          </button>
        ))}
      </div>
      {preview && ethUsd ? <p className="mt-2 text-[12px] text-dim">Range at today’s price: {rangeText(preview[0], preview[1], ethUsd)}.</p> : null}
      {gate ? (
        <div className="mt-4">{gate}</div>
      ) : (
        <>
          <div className="mt-4 flex flex-wrap items-end gap-2">
            <label>
              <span className="label">ETH to put in, $</span>
              <input
                className="field mt-1.5 !min-h-[40px] !w-[140px] font-mono !text-[14px]"
                inputMode="decimal"
                value={usdText}
                onChange={(e) => {
                  setUsdText(e.target.value)
                  clear()
                }}
              />
            </label>
            <button className="btn btn-ghost min-h-[40px] px-4 text-[13px]" disabled={busy} onClick={() => void review()}>
              {busy && !steps.length ? <Loader2 size={14} className="animate-spin" /> : null} Review and simulate
            </button>
          </div>
          {bal && ethUsd ? (
            <p className="mt-2 text-[12px] text-dim">
              You hold {fmtNum(human(bal.eth), 5)} ETH ({fmtUsd(human(bal.eth) * ethUsd)}){bal.token > 0n ? ` and ${fmtNum(human(bal.token), 0)} $${SYMBOL}` : ''}. About {fmtUsd(human(GAS_RESERVE) * ethUsd)} of ETH stays for gas.
            </p>
          ) : null}
          {heldNow > 0n && choice !== 'ethOnly' && (
            <label className="mt-2 flex items-center gap-2 text-[12.5px] text-muted">
              <input
                type="checkbox"
                checked={useHeld}
                onChange={(e) => {
                  setUseHeld(e.target.checked)
                  clear()
                }}
              />
              Put in the ${SYMBOL} I already hold first (less to buy)
            </label>
          )}
        </>
      )}

      {plan && (
        <div className="mt-4 space-y-2 text-[13px]">
          {plan.p.buyEth > 0n ? (
            <p>
              Buys about {fmtNum(human(plan.p.expectOut), 0)} ${SYMBOL} with {fmtUsd(human(plan.p.buyEth) * E)} of ETH, losing {(plan.p.cost * 100).toFixed(1)}% ({fmtUsd(human(plan.p.buyEth) * E * plan.p.cost)}) to the 3% fee, the launchpad’s 0.6% and the price move. At least {fmtNum(human(plan.p.minOut), 0)} must come back, or the buy fails and nothing is spent but gas.
            </p>
          ) : null}
          <p>
            Puts in up to {fmtNum(human(plan.p.ethSide), 6)} ETH ({fmtUsd(human(plan.p.ethSide) * E)})
            {plan.p.plan.amount1Max > 0n ? <> and about {fmtNum(human(plan.p.plan.amount1Max), 0)} ${SYMBOL}{plan.p.heldUsed > 0n ? <> ({fmtNum(human(plan.p.heldUsed), 0)} of them from your wallet)</> : null}</> : null}, in the range {rangeText(plan.p.tickLower, plan.p.tickUpper, E)}. What the deposit does not take comes straight back.
          </p>
          <p className="text-dim">
            {plan.p.buyEth > 0n ? <>After the buy lands, the deposit is planned again from the ${SYMBOL} you really received, on the price of that moment, and simulated again before you sign it. </> : <>When you sign, the deposit is planned again on the price of that moment and simulated again. </>}
            It leaves room for the price to move about {DEPOSIT_BAND * 100}% either way while you sign{plan.p.plan.amount1Max > 0n ? <>, so a few percent of the ${SYMBOL} may stay in your wallet</> : null}. If the price moves more, it is planned once more.
          </p>
          <SimList sim={plan.sim} />
          {plan.sim.ok && (
            <div className="mt-3 rounded-lg border border-down/40 bg-down/[0.06] p-3.5">
              <p className="text-[13px] font-medium text-down">Before you sign</p>
              <p className="mt-1.5 text-[12.5px] leading-relaxed text-muted">
                {plan.p.buyEth > 0n
                  ? `Buying the $${SYMBOL} half loses about ${(plan.p.cost * 100).toFixed(1)}%, and selling it back later costs about as much again`
                  : choice === 'ethOnly'
                    ? `If the price falls into your range your ETH turns into $${SYMBOL} on the way down, and selling it back later costs about 4%`
                    : `Selling the $${SYMBOL} back later costs about 4%`}
                ; {depthUsd !== null ? `only about ${fmtUsd(depthUsd)}` : 'very little'} of liquidity sits near the price; the price swings hard and a range loses against holding when it does; the hook is third-party code. All of it is listed above.
              </p>
              <label className="mt-3 flex items-start gap-2 text-[13px]">
                <input type="checkbox" className="mt-1" checked={ack} onChange={(e) => setAck(e.target.checked)} />
                I understand I can lose money in this pool, and that a transaction cannot be undone.
              </label>
              <button className="btn btn-primary mt-3 min-h-[44px] px-5 text-[13px]" disabled={busy || !ack} onClick={() => void go()}>
                {busy ? <Loader2 size={14} className="animate-spin" /> : null} Sign {plan.p.txs.length} transaction{plan.p.txs.length > 1 ? 's' : ''} in your wallet
              </button>
            </div>
          )}
        </div>
      )}
      {steps.length > 0 && <StepList steps={steps} />}
      {error && <p className="mt-3 text-[13px] text-down">{error}</p>}
      {done && <p className="mt-3 text-[13px] text-up">{done}</p>}
      <p className="mt-3 text-[11.5px] leading-relaxed text-dim">
        Every step is simulated on today’s chain state before your wallet asks you to sign it. You pay in plain ETH and never hold WETH: the ${SYMBOL} half is bought in this pool, and approvals are for this amount only. The position is a Uniswap v4 NFT in your wallet, so any Uniswap v4 app can manage it too.
      </p>
    </div>
  )
}

interface Live {
  x: LivePosition
  owed: [bigint, bigint]
  /** Raw amounts in the range at today's price. */
  amt: [bigint, bigint]
  sqrt: number
  tick: number
}

/** Positions opened from this browser (or added by id), with fees, collect, close, and a sell-back. */
export function RatchetPositions({ ethUsd }: { ethUsd: number | null }) {
  const { gate, owner } = useGate()
  const mine = () => savedPositions().filter((x) => x.chain === CHAIN && x.poolId === P.id)
  const [list, setList] = useState(mine)
  const [live, setLive] = useState<Record<string, Live | string>>({})
  const [idText, setIdText] = useState('')
  const [busy, setBusy] = useState<string | null>(null)
  const [msg, setMsg] = useState<string | null>(null)
  const [held, setHeld] = useState<bigint>(0n)
  const [sell, setSell] = useState<{ txs: Tx[]; sim: SimResult; out: bigint; cost: number; amount: bigint; minEth: bigint } | null>(null)
  /** How much to sell (whole tokens); empty means the whole balance. */
  const [sellText, setSellText] = useState('')
  const [sellAck, setSellAck] = useState(false)
  const [steps, setSteps] = useState<Step[]>([])

  useEffect(() => {
    const on = () => setList(mine())
    window.addEventListener('ratchet:positions', on)
    return () => window.removeEventListener('ratchet:positions', on)
  }, [])

  const load = useCallback(async () => {
    if (!owner) return
    balance(TOKEN, owner).then(setHeld, () => undefined)
    const l0 = await slot0(CHAIN, POOL_ID).catch(() => null)
    if (!l0) return
    const s = Number(l0.sqrtPriceX96) / 2 ** 96
    for (const p of list) {
      try {
        const x = await readPosition(CHAIN, BigInt(p.tokenId))
        const owed = await feesOwed(CHAIN, POOL_ID, x)
        const [u0, u1] = perUnit(s, sqrtAtTick(x.tickLower), sqrtAtTick(x.tickUpper))
        const L = Number(x.liquidity)
        setLive((m) => ({ ...m, [p.tokenId]: { x, owed, amt: [BigInt(Math.floor(L * u0)), BigInt(Math.floor(L * u1))], sqrt: s, tick: l0.tick } }))
      } catch {
        setLive((m) => ({ ...m, [p.tokenId]: 'closed or not found' }))
      }
    }
  }, [owner, list])
  useEffect(() => void load(), [load])
  useEffect(() => {
    window.addEventListener('ratchet:balances', load)
    return () => window.removeEventListener('ratchet:balances', load)
  }, [load])

  const usdOf = (a0: bigint, a1: bigint, s: number) => (ethUsd ? human(a0) * ethUsd + (human(a1) / (s * s)) * ethUsd : null)

  const add = async () => {
    setMsg(null)
    if (!/^\d+$/.test(idText.trim()) || !owner) return
    try {
      const x = await readPosition(CHAIN, BigInt(idText.trim()))
      if (x.owner.toLowerCase() !== owner.toLowerCase()) return setMsg('That position belongs to another wallet.')
      const k = x.key
      if (k.currency0.toLowerCase() !== P.currency0 || k.currency1.toLowerCase() !== P.currency1 || k.tickSpacing !== P.tickSpacing || k.fee !== P.fee || k.hooks.toLowerCase() !== P.hooks) return setMsg('That position is in another pool.')
      savePosition({ chain: CHAIN, tokenId: idText.trim(), poolId: P.id, pair: `${P.symbol0}/${P.symbol1}`, owner, openedAt: Date.now() })
      setList(mine())
      setIdText('')
    } catch (e) {
      setMsg(errText(e))
    }
  }

  /** One transaction: built, simulated, built again on the state of this moment (fresh price and
   *  deadline), then sent. */
  const one = async (id: string, build: () => Promise<Tx>, ok: string) => {
    if (!owner) return
    setBusy(id)
    setMsg(null)
    try {
      const sim = await simulateOnServer(CHAIN, owner, [await build()])
      if (!sim.ok) throw new Error(simError(sim))
      await send(owner, await build())
      toast(ok, `#${id}`)
      return true
    } catch (e) {
      setMsg(errText(e))
      return false
    } finally {
      setBusy(null)
    }
  }

  const collect = async (l: Live) => {
    if (!owner) return
    if (await one(l.x.tokenId.toString(), async () => collectToEthTx(CHAIN, KEY, l.x.tokenId, owner), 'Fees collected')) {
      window.dispatchEvent(new Event('ratchet:balances'))
    }
  }

  const close = async (l: Live) => {
    if (!owner) return
    // the minimums are what the range holds anywhere within 2% of the price read right before signing
    const before = await balance(TOKEN, owner).catch(() => null)
    if (await one(l.x.tokenId.toString(), () => closeWithBand(CHAIN, KEY, POOL_ID, l.x, owner, WITHDRAW_BAND), 'Position closed')) {
      forgetPosition(CHAIN, l.x.tokenId.toString())
      setList(mine())
      // offer to sell back what this withdrawal returned, not the whole bag
      const after = await balance(TOKEN, owner).catch(() => null)
      if (before !== null && after !== null && after > before) {
        setSellText(String(Math.floor(human(after - before))))
        setSell(null)
      }
      window.dispatchEvent(new Event('ratchet:balances'))
    }
  }

  /** The amount typed in, raw, capped at the balance; the whole balance when left empty. */
  const sellAmount = (bal: bigint) => {
    const t = sellText.replace(/[,\s_]/g, '')
    if (!t) return bal
    const x = Number(t)
    if (!(x > 0) || !isFinite(x)) throw new Error(`Enter how much $${SYMBOL} to sell.`)
    const raw = BigInt(Math.floor(x * 1e6)) * 10n ** 12n
    // within a token of the balance: the balance itself, so nothing odd stays behind
    return raw + 10n ** 18n >= bal ? bal : raw
  }

  const reviewSell = async () => {
    if (!owner || held === 0n) return
    setMsg(null)
    setSell(null)
    setSellAck(false)
    setSteps([])
    setBusy('sell')
    try {
      const bal = await balance(TOKEN, owner)
      if (bal === 0n) throw new Error(`Your wallet holds no $${SYMBOL}.`)
      const amount = sellAmount(bal)
      if (amount === 0n) throw new Error(`Enter how much $${SYMBOL} to sell.`)
      const l0 = await slot0(CHAIN, POOL_ID)
      const s = Number(l0.sqrtPriceX96) / 2 ** 96
      const out = await quoteExactIn(CHAIN, KEY, false, amount)
      const mid = human(amount) / (s * s)
      const cost = mid > 0 ? Math.max(0, 1 - human(out) / mid) : 0
      const minEth = (out * BigInt(100 - SLIPPAGE_PCT)) / 100n
      const txs = [...(await approvals(CHAIN, TOKEN, SYMBOL, owner, amount, UR)), sellForEthTx(CHAIN, KEY, amount, minEth, owner, SYMBOL)]
      const sim = await simulateOnServer(CHAIN, owner, txs)
      setSell({ txs, sim, out, cost, amount, minEth })
      if (!sim.ok) setMsg(simError(sim))
    } catch (e) {
      setMsg(errText(e))
    } finally {
      setBusy(null)
    }
  }

  const doSell = async () => {
    if (!owner || !sell) return
    if (sell.cost > MAX_BUY_COST && !sellAck) return
    setBusy('sell')
    setMsg(null)
    setSteps(sell.txs.map((t) => ({ label: t.label, state: 'todo' })))
    try {
      for (let i = 0; i < sell.txs.length; i++) {
        setSteps((s) => s.map((x, j) => (j === i ? { ...x, state: 'busy' } : x)))
        // the sale itself is built again with a fresh deadline; its floor stays the one reviewed
        const tx = i === sell.txs.length - 1 ? sellForEthTx(CHAIN, KEY, sell.amount, sell.minEth, owner, SYMBOL) : sell.txs[i]
        await send(owner, tx)
        setSteps((s) => s.map((x, j) => (j === i ? { ...x, state: 'done' } : x)))
      }
      toast(`$${SYMBOL} sold`, 'The ETH is in your wallet')
      setSell(null)
      setSellAck(false)
      setSellText('')
      window.dispatchEvent(new Event('ratchet:balances'))
    } catch (e) {
      setSteps((s) => s.map((x) => (x.state === 'busy' ? { ...x, state: 'failed' } : x)))
      setMsg(errText(e))
    } finally {
      setBusy(null)
    }
  }

  return (
    <div className="panel p-5">
      <p className="label !text-ink">Your positions in this pool</p>
      {gate ? (
        <div className="mt-3">
          <p className="mb-3 text-[13px] text-muted">Connect the wallet you deposited from to see your positions, collect their fees and withdraw.</p>
          {gate}
        </div>
      ) : (
        <>
          {!list.length && <p className="mt-3 text-[13px] text-muted">None opened from this browser yet. A position opened elsewhere can be added by its id below.</p>}
          <ul className="mt-3 divide-y divide-line">
            {list.map((s) => {
              const l = live[s.tokenId]
              const value = typeof l === 'object' ? usdOf(l.amt[0], l.amt[1], l.sqrt) : null
              const fees = typeof l === 'object' ? usdOf(l.owed[0], l.owed[1], l.sqrt) : null
              const inRange = typeof l === 'object' && l.tick >= l.x.tickLower && l.tick < l.x.tickUpper
              return (
                <li key={s.tokenId} className="py-3 text-[13px]">
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <span>
                      #{s.tokenId}
                      {typeof l === 'object' && ethUsd ? (
                        <span className="text-muted">
                          {' '}· {rangeText(l.x.tickLower, l.x.tickUpper, ethUsd)} · {inRange ? <span className="text-up">in range</span> : <span className="text-down">out of range</span>}
                          {l.x.liquidity === 0n ? ' · empty' : ''}
                        </span>
                      ) : null}
                      {typeof l === 'string' && <span className="text-dim"> · {l}</span>}
                    </span>
                    {typeof l === 'object' && l.x.liquidity > 0n ? (
                      <span className="flex flex-wrap gap-2">
                        <button className="btn btn-ghost min-h-[36px] px-3.5 text-[12px]" disabled={busy !== null || (l.owed[0] === 0n && l.owed[1] === 0n)} onClick={() => void collect(l)}>
                          {busy === s.tokenId ? <Loader2 size={13} className="animate-spin" /> : null} Collect fees
                        </button>
                        <button className="btn btn-ghost min-h-[36px] px-3.5 text-[12px]" disabled={busy !== null} onClick={() => void close(l)}>
                          Withdraw and close
                        </button>
                      </span>
                    ) : (
                      <button
                        className="text-[12px] text-dim hover:text-ink"
                        onClick={() => {
                          forgetPosition(CHAIN, s.tokenId)
                          setList(mine())
                        }}
                      >
                        Remove from list
                      </button>
                    )}
                  </div>
                  {typeof l === 'object' && l.x.liquidity > 0n && (
                    <p className="mt-1 text-[12px] text-dim">
                      Holds {fmtNum(human(l.amt[0]), 6)} ETH and {fmtNum(human(l.amt[1]), 0)} ${SYMBOL}
                      {value !== null ? ` (${fmtUsd(value)})` : ''}; fees waiting {fees !== null ? fmtUsd(fees, { compact: false }) : `${fmtNum(human(l.owed[0]), 6)} ETH and ${fmtNum(human(l.owed[1]), 0)} $${SYMBOL}`}.
                    </p>
                  )}
                </li>
              )
            })}
          </ul>
          <form
            className="mt-3 flex items-end gap-2"
            onSubmit={(e) => {
              e.preventDefault()
              void add()
            }}
          >
            <label>
              <span className="label">Add a position by id</span>
              <input className="field mt-1.5 !min-h-[36px] !w-[160px] !py-1 font-mono !text-[13px]" inputMode="numeric" value={idText} onChange={(e) => setIdText(e.target.value)} placeholder="4477865" />
            </label>
            <button className="chip" type="submit">
              Add
            </button>
          </form>
          <p className="mt-3 text-[11.5px] leading-relaxed text-dim">
            Collecting and closing are one transaction each, simulated first. The ETH side arrives as plain ETH and the ${SYMBOL} side as ${SYMBOL}. Closing pays out at least what the position holds anywhere within {WITHDRAW_BAND * 100}% of the price when you sign; if the price moves further first, nothing happens and you can try again.
          </p>

          <div className="mt-5 border-t border-line pt-4">
            <p className="label !text-ink">Sell your ${SYMBOL} for ETH</p>
            <p className="mt-2 text-[13px] text-muted">
              {held > 0n ? (
                <>
                  Your wallet holds {fmtNum(human(held), 0)} ${SYMBOL}. Selling it in this pool pays the 3% fee and the launchpad’s 0.6%, and moves the price.
                </>
              ) : (
                <>Your wallet holds no ${SYMBOL} right now. After a withdrawal, the ${SYMBOL} side can be sold back here.</>
              )}
            </p>
            {held > 0n && (
              <div className="mt-3 flex flex-wrap items-end gap-2">
                <label>
                  <span className="label">${SYMBOL} to sell</span>
                  <input
                    className="field mt-1.5 !min-h-[38px] !w-[170px] font-mono !text-[13px]"
                    inputMode="decimal"
                    value={sellText}
                    placeholder={`all ${fmtNum(human(held), 0)}`}
                    onChange={(e) => {
                      setSellText(e.target.value)
                      setSell(null)
                      setSellAck(false)
                    }}
                  />
                </label>
                <button
                  className="chip !min-h-[38px]"
                  onClick={() => {
                    setSellText('')
                    setSell(null)
                    setSellAck(false)
                  }}
                >
                  All
                </button>
                <button className="btn btn-ghost min-h-[38px] px-4 text-[12.5px]" disabled={busy !== null} onClick={() => void reviewSell()}>
                  {busy === 'sell' && !sell ? <Loader2 size={13} className="animate-spin" /> : null} Quote and simulate the sale
                </button>
              </div>
            )}
            {sell && (
              <div className="mt-3 space-y-2 text-[13px]">
                <p>
                  Sells {fmtNum(human(sell.amount), 0)} ${SYMBOL} for about {fmtNum(human(sell.out), 6)} ETH{ethUsd ? ` (${fmtUsd(human(sell.out) * ethUsd)})` : ''}, {(sell.cost * 100).toFixed(1)}% under today’s price. At least {SLIPPAGE_PCT}% less fails and nothing is sold.
                </p>
                <SimList sim={sell.sim} />
                {sell.sim.ok && sell.cost > MAX_BUY_COST && (
                  <div className="rounded-lg border border-down/40 bg-down/[0.06] p-3">
                    <p className="text-[12.5px] leading-relaxed text-muted">
                      Selling this much at once loses {(sell.cost * 100).toFixed(1)}% to the fee, the launchpad’s cut and the price move: this pool is thin. Selling less at a time, with trades in between, usually loses less.
                    </p>
                    <label className="mt-2 flex items-start gap-2 text-[13px]">
                      <input type="checkbox" className="mt-1" checked={sellAck} onChange={(e) => setSellAck(e.target.checked)} />
                      I understand, sell anyway.
                    </label>
                  </div>
                )}
                {sell.sim.ok && (
                  <button className="btn btn-primary min-h-[40px] px-4 text-[12.5px]" disabled={busy !== null || (sell.cost > MAX_BUY_COST && !sellAck)} onClick={() => void doSell()}>
                    {busy === 'sell' ? <Loader2 size={13} className="animate-spin" /> : null} Sign {sell.txs.length} transaction{sell.txs.length > 1 ? 's' : ''}
                  </button>
                )}
              </div>
            )}
            {steps.length > 0 && <StepList steps={steps} />}
          </div>
          {msg && <p className="mt-3 text-[13px] text-down">{msg}</p>}
        </>
      )}
    </div>
  )
}
