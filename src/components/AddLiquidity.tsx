import { Check, Loader2, X } from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'
import type { Address, Hex } from 'viem'
import { getChain } from '../lib/chains'
import { fmtNum } from '../lib/format'
import {
  NATIVE,
  approvals,
  balance,
  closeTx,
  forgetPosition,
  keyOf,
  mintTx,
  mintedId,
  perUnit,
  planDeposit,
  readPosition,
  savePosition,
  savedPositions,
  send,
  simulateOnServer,
  slot0,
  sqrtAtTick,
  type LivePosition,
  type Plan,
  type SimResult,
  type Tx,
} from '../lib/lp'
import type { PoolRow } from '../lib/pools'
import { switchTo, useWallet, walletChain } from '../lib/wallet'
import { toast } from './ui'
import { WalletButton } from './WalletButton'

type Step = { label: string; state: 'todo' | 'busy' | 'done' | 'failed' }

const human = (raw: bigint, decimals: number) => Number(raw) / 10 ** decimals
const errText = (e: unknown) => {
  const m = String((e as { message?: string })?.message ?? e).split('\n')[0]
  return (e as { code?: number })?.code === 4001 ? 'You declined in your wallet.' : m.slice(0, 220)
}

/** Shows what the wallet must do and, once on the right chain, nothing else. */
function useReady(p: PoolRow) {
  const w = useWallet()
  const chain = walletChain(w)
  const c = getChain(p.chain)
  if (!w.address) return { gate: <WalletButton cta="Connect a wallet to deposit" />, owner: undefined }
  if (chain?.id !== p.chain) {
    return {
      gate: (
        <button className="btn btn-primary min-h-[44px] px-5 text-[13px]" onClick={() => void switchTo(p.chain)}>
          Switch your wallet to {c.name}
        </button>
      ),
      owner: undefined,
    }
  }
  return { gate: null, owner: w.address as Address }
}

/** Deposit into the best range from the replay, re-centred on the live price, from the visitor's wallet. */
export function AddLiquidity({ pool: p, suggestion }: { pool: PoolRow; suggestion: { tickLower: number; tickUpper: number } }) {
  const { gate, owner } = useReady(p)
  const [usdText, setUsdText] = useState('100')
  const [bal, setBal] = useState<{ b0: bigint; b1: bigint } | null>(null)
  const [plan, setPlan] = useState<{ plan: Plan; tickLower: number; tickUpper: number; txs: Tx[]; sim: SimResult } | null>(null)
  const [steps, setSteps] = useState<Step[]>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [done, setDone] = useState<string | null>(null)

  const refresh = useCallback(async () => {
    if (!owner) return
    try {
      const [b0, b1] = await Promise.all([balance(p.token0.address, owner), balance(p.token1.address, owner)])
      setBal({ b0, b1 })
    } catch {
      setBal(null)
    }
  }, [owner, p.token0.address, p.token1.address])
  useEffect(() => void refresh(), [refresh])

  if (gate) return <div>{gate}</div>
  const usd = Number(usdText.replace(/[$,\s]/g, ''))

  const review = async () => {
    setError(null)
    setDone(null)
    setPlan(null)
    if (!(usd >= 1)) return setError('Enter at least $1.')
    setBusy(true)
    try {
      const live = await slot0(p.chain, p.id as Hex)
      // keep the replay's width, centred where the price is now
      const full = suggestion.tickLower <= -887000
      const half = (suggestion.tickUpper - suggestion.tickLower) / 2
      const centre = Math.round(live.tick / p.tickSpacing) * p.tickSpacing
      const tickLower = full ? suggestion.tickLower : centre - half
      const tickUpper = full ? suggestion.tickUpper : centre + half
      const pl = planDeposit(p, live.sqrtPriceX96, tickLower, tickUpper, usd)
      if (!pl) throw new Error('No dollar price for one of the tokens, so the deposit cannot be sized.')
      const reserve = p.token0.address === NATIVE ? BigInt(Math.round((p.chain === 'elysium' ? 0.05 : 0.0005) * 1e18)) : 0n
      if (bal && (bal.b0 < pl.amount0Max + reserve || bal.b1 < pl.amount1Max)) {
        throw new Error(`This deposit needs ${fmtNum(human(pl.amount0Max, p.token0.decimals), 6)} ${p.token0.symbol} and ${fmtNum(human(pl.amount1Max, p.token1.decimals), 6)} ${p.token1.symbol}${reserve ? ` (plus a little ${p.token0.symbol} left for gas)` : ''}. You hold ${fmtNum(human(bal.b0, p.token0.decimals), 6)} and ${fmtNum(human(bal.b1, p.token1.decimals), 6)}. Lower the amount, or get more of the token you are short of first.`)
      }
      const key = keyOf(p)
      const txs = [
        ...(await approvals(p.chain, key.currency0, p.token0.symbol, owner!, pl.amount0Max)),
        ...(await approvals(p.chain, key.currency1, p.token1.symbol, owner!, pl.amount1Max)),
        mintTx(p.chain, key, tickLower, tickUpper, pl, owner!),
      ]
      const sim = await simulateOnServer(p.chain, owner!, txs)
      setPlan({ plan: pl, tickLower, tickUpper, txs, sim })
      if (!sim.ok) setError(`The simulation failed${sim.calls.find((c) => !c.ok) ? ` at “${sim.calls.find((c) => !c.ok)!.label}”: ${sim.calls.find((c) => !c.ok)!.error}` : sim.error ? `: ${sim.error}` : ''}. Nothing was sent.`)
    } catch (e) {
      setError(errText(e))
    } finally {
      setBusy(false)
    }
  }

  const go = async () => {
    if (!plan || !owner) return
    setBusy(true)
    setError(null)
    const list: Step[] = plan.txs.map((t) => ({ label: t.label, state: 'todo' }))
    setSteps(list)
    try {
      let last: Awaited<ReturnType<typeof send>> | null = null
      for (let i = 0; i < plan.txs.length; i++) {
        setSteps((s) => s.map((x, j) => (j === i ? { ...x, state: 'busy' } : x)))
        last = await send(owner, plan.txs[i])
        setSteps((s) => s.map((x, j) => (j === i ? { ...x, state: 'done' } : x)))
      }
      const id = last ? mintedId(p.chain, last.logs, owner) : null
      if (id !== null) savePosition({ chain: p.chain, tokenId: id.toString(), poolId: p.id, pair: `${p.token0.symbol}/${p.token1.symbol}`, owner, openedAt: Date.now() })
      setDone(id !== null ? `Position #${id} is open. It is listed below; close it from here whenever you like.` : 'Deposit sent.')
      toast('Deposit confirmed', id !== null ? `Position #${id}` : undefined)
      setPlan(null)
      void refresh()
      window.dispatchEvent(new Event('ratchet:positions'))
    } catch (e) {
      setSteps((s) => s.map((x) => (x.state === 'busy' ? { ...x, state: 'failed' } : x)))
      setError(errText(e))
    } finally {
      setBusy(false)
    }
  }

  const s0 = plan ? sqrtAtTick(plan.tickLower) ** 2 * 10 ** (p.token0.decimals - p.token1.decimals) : 0
  const s1 = plan ? sqrtAtTick(plan.tickUpper) ** 2 * 10 ** (p.token0.decimals - p.token1.decimals) : 0
  return (
    <div className="rounded-xl border border-line-2 p-4">
      <p className="label !text-ink">Deposit from your wallet</p>
      <div className="mt-3 flex flex-wrap items-end gap-2">
        <label>
          <span className="label">Amount, $</span>
          <input className="field mt-1.5 !min-h-[40px] !w-[140px] font-mono !text-[14px]" inputMode="decimal" value={usdText} onChange={(e) => { setUsdText(e.target.value); setPlan(null) }} />
        </label>
        <button className="btn btn-ghost min-h-[40px] px-4 text-[13px]" disabled={busy} onClick={() => void review()}>
          {busy && !steps.length ? <Loader2 size={14} className="animate-spin" /> : null} Review and simulate
        </button>
      </div>
      {bal && (
        <p className="mt-2 text-[12px] text-dim">
          You hold {fmtNum(human(bal.b0, p.token0.decimals), 6)} {p.token0.symbol} and {fmtNum(human(bal.b1, p.token1.decimals), 6)} {p.token1.symbol}.
        </p>
      )}
      {plan && (
        <div className="mt-4 space-y-2 text-[13px]">
          <p>
            Puts in about {fmtNum(human(plan.plan.amount0, p.token0.decimals), 6)} {p.token0.symbol} and {fmtNum(human(plan.plan.amount1, p.token1.decimals), 6)} {p.token1.symbol}, {plan.tickLower <= -887000 ? 'over the full price range' : <>in the range {fmtNum(s0, 5)} to {fmtNum(s1, 5)} {p.token1.symbol} per {p.token0.symbol}</>}.
          </p>
          <ul className="space-y-1">
            {plan.sim.calls.map((c, i) => (
              <li key={i} className="flex items-center gap-2">
                {c.ok ? <Check size={14} className="text-up" /> : <X size={14} className="text-down" />}
                {c.label}
                <span className="text-dim">{c.ok ? 'simulated' : c.error}</span>
              </li>
            ))}
          </ul>
          {plan.sim.ok && (
            <button className="btn btn-primary mt-2 min-h-[44px] px-5 text-[13px]" disabled={busy} onClick={() => void go()}>
              {busy ? <Loader2 size={14} className="animate-spin" /> : null} Sign {plan.txs.length} transaction{plan.txs.length > 1 ? 's' : ''} in your wallet
            </button>
          )}
        </div>
      )}
      {steps.length > 0 && (
        <ul className="mt-3 space-y-1 text-[13px]">
          {steps.map((s, i) => (
            <li key={i} className="flex items-center gap-2">
              {s.state === 'done' ? <Check size={14} className="text-up" /> : s.state === 'busy' ? <Loader2 size={14} className="animate-spin text-muted" /> : s.state === 'failed' ? <X size={14} className="text-down" /> : <span className="h-3.5 w-3.5 rounded-full border border-line-2" />}
              {s.label}
            </li>
          ))}
        </ul>
      )}
      {error && <p className="mt-3 text-[13px] text-down">{error}</p>}
      {done && <p className="mt-3 text-[13px] text-up">{done}</p>}
      <p className="mt-3 text-[11.5px] leading-relaxed text-dim">
        Your wallet signs every transaction; Ratchet never holds your funds. Approvals are for this amount only. The position is a Uniswap NFT in your wallet, so you can also manage it in any Uniswap v4 app.
      </p>
    </div>
  )
}

/** Positions opened from this browser in this pool (or added by id), with a button to close each. */
export function MyPositions({ pool: p }: { pool: PoolRow }) {
  const { gate, owner } = useReady(p)
  const [list, setList] = useState(() => savedPositions().filter((x) => x.chain === p.chain && x.poolId === p.id))
  const [live, setLive] = useState<Record<string, LivePosition | string>>({})
  const [idText, setIdText] = useState('')
  const [busy, setBusy] = useState<string | null>(null)
  const [msg, setMsg] = useState<string | null>(null)

  useEffect(() => {
    const on = () => setList(savedPositions().filter((x) => x.chain === p.chain && x.poolId === p.id))
    window.addEventListener('ratchet:positions', on)
    return () => window.removeEventListener('ratchet:positions', on)
  }, [p.chain, p.id])

  useEffect(() => {
    if (!owner) return
    for (const s of list) {
      readPosition(p.chain, BigInt(s.tokenId)).then(
        (x) => setLive((m) => ({ ...m, [s.tokenId]: x })),
        () => setLive((m) => ({ ...m, [s.tokenId]: 'closed or not found' })),
      )
    }
  }, [owner, list, p.chain])

  const add = async () => {
    setMsg(null)
    if (!/^\d+$/.test(idText.trim()) || !owner) return
    try {
      const x = await readPosition(p.chain, BigInt(idText.trim()))
      if (x.owner.toLowerCase() !== owner.toLowerCase()) return setMsg('That position belongs to another wallet.')
      const k = keyOf(p)
      if (x.key.currency0.toLowerCase() !== k.currency0.toLowerCase() || x.key.currency1.toLowerCase() !== k.currency1.toLowerCase() || x.key.tickSpacing !== k.tickSpacing || x.key.hooks.toLowerCase() !== k.hooks.toLowerCase()) return setMsg('That position is in another pool.')
      savePosition({ chain: p.chain, tokenId: idText.trim(), poolId: p.id, pair: `${p.token0.symbol}/${p.token1.symbol}`, owner, openedAt: Date.now() })
      setList(savedPositions().filter((s) => s.chain === p.chain && s.poolId === p.id))
      setIdText('')
    } catch (e) {
      setMsg(errText(e))
    }
  }

  const close = async (x: LivePosition) => {
    if (!owner) return
    setBusy(x.tokenId.toString())
    setMsg(null)
    try {
      const live0 = await slot0(p.chain, p.id as Hex)
      const s = Number(live0.sqrtPriceX96) / 2 ** 96
      const [u0, u1] = perUnit(s, sqrtAtTick(x.tickLower), sqrtAtTick(x.tickUpper))
      const L = Number(x.liquidity)
      // accept up to 1% less than the amounts at today's price
      const min0 = BigInt(Math.floor(L * u0 * 0.99))
      const min1 = BigInt(Math.floor(L * u1 * 0.99))
      const tx = closeTx(p.chain, x.key, x.tokenId, min0, min1, owner)
      const sim = await simulateOnServer(p.chain, owner, [tx])
      if (!sim.ok) throw new Error(`The simulation failed: ${sim.calls[0]?.error ?? sim.error ?? 'reverted'}. Nothing was sent.`)
      await send(owner, tx)
      forgetPosition(p.chain, x.tokenId.toString())
      setList(savedPositions().filter((q) => q.chain === p.chain && q.poolId === p.id))
      toast('Position closed', `#${x.tokenId}: both tokens and the fees are back in your wallet`)
    } catch (e) {
      setMsg(errText(e))
    } finally {
      setBusy(null)
    }
  }

  if (!list.length && !owner) return null
  return (
    <div className="panel p-5">
      <p className="label !text-ink">Your positions in this pool</p>
      {gate ? (
        <div className="mt-3">{gate}</div>
      ) : (
        <>
          {!list.length && <p className="mt-3 text-[13px] text-muted">None opened from this browser yet.</p>}
          <ul className="mt-3 divide-y divide-line">
            {list.map((s) => {
              const x = live[s.tokenId]
              const scale = 10 ** (p.token0.decimals - p.token1.decimals)
              return (
                <li key={s.tokenId} className="flex flex-wrap items-center justify-between gap-3 py-3 text-[13px]">
                  <span>
                    #{s.tokenId}
                    {typeof x === 'object' && (
                      <span className="text-muted">
                        {' '}· {fmtNum(sqrtAtTick(x.tickLower) ** 2 * scale, 5)} to {fmtNum(sqrtAtTick(x.tickUpper) ** 2 * scale, 5)} · {p.tick >= x.tickLower && p.tick < x.tickUpper ? <span className="text-up">in range</span> : <span className="text-down">out of range</span>}
                        {x.liquidity === 0n ? ' · empty' : ''}
                      </span>
                    )}
                    {typeof x === 'string' && <span className="text-dim"> · {x}</span>}
                  </span>
                  {typeof x === 'object' && x.liquidity > 0n ? (
                    <button className="btn btn-ghost min-h-[36px] px-3.5 text-[12px]" disabled={busy !== null} onClick={() => void close(x)}>
                      {busy === s.tokenId ? <Loader2 size={13} className="animate-spin" /> : null} Withdraw and close
                    </button>
                  ) : (
                    <button className="text-[12px] text-dim hover:text-ink" onClick={() => { forgetPosition(p.chain, s.tokenId); setList(savedPositions().filter((q) => q.chain === p.chain && q.poolId === p.id)) }}>
                      Remove from list
                    </button>
                  )}
                </li>
              )
            })}
          </ul>
          <form className="mt-3 flex items-end gap-2" onSubmit={(e) => { e.preventDefault(); void add() }}>
            <label>
              <span className="label">Add a position by id</span>
              <input className="field mt-1.5 !min-h-[36px] !w-[160px] !py-1 font-mono !text-[13px]" inputMode="numeric" value={idText} onChange={(e) => setIdText(e.target.value)} placeholder="12345" />
            </label>
            <button className="chip" type="submit">Add</button>
          </form>
          {msg && <p className="mt-3 text-[13px] text-down">{msg}</p>}
          <p className="mt-3 text-[11.5px] text-dim">Closing withdraws both tokens and the fees earned in one transaction, simulated first. You get at least 99% of what the position holds at today’s price, or nothing happens.</p>
        </>
      )}
    </div>
  )
}

