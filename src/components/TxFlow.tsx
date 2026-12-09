// The one way the site sends transactions: build them, run the whole sequence on the server
// against current chain state, show the result, and only then ask the wallet to sign each one.
import { Check, Loader2, X } from 'lucide-react'
import { useState, type ReactNode } from 'react'
import type { Address } from 'viem'
import { getChain, type ChainId } from '../lib/chains'
import { send, simulateOnServer, type SimResult, type Tx } from '../lib/lp'
import { switchTo, useWallet, walletChain } from '../lib/wallet'
import { WalletButton } from './WalletButton'

type Step = { label: string; state: 'todo' | 'busy' | 'done' | 'failed' }
export type Receipt = Awaited<ReturnType<typeof send>>

export const errText = (e: unknown) => {
  const m = String((e as { message?: string })?.message ?? e).split('\n')[0]
  return (e as { code?: number })?.code === 4001 ? 'You declined in your wallet.' : m.slice(0, 220)
}

/** The connected wallet on `chain`, or what the visitor must do first. */
export function useChainWallet(chain: ChainId, cta: string): { gate: ReactNode | null; owner?: Address } {
  const w = useWallet()
  const on = walletChain(w)
  if (!w.address) return { gate: <WalletButton cta={cta} /> }
  if (on?.id !== chain) {
    return {
      gate: (
        <button className="btn btn-primary min-h-[44px] px-5 text-[13px]" onClick={() => void switchTo(chain)}>
          Switch your wallet to {getChain(chain).name}
        </button>
      ),
    }
  }
  return { gate: null, owner: w.address as Address }
}

export function useTxFlow(chain: ChainId) {
  const [plan, setPlan] = useState<{ txs: Tx[]; sim: SimResult } | null>(null)
  const [steps, setSteps] = useState<Step[]>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [done, setDone] = useState<string | null>(null)

  const reset = () => {
    setPlan(null)
    setSteps([])
    setError(null)
    setDone(null)
  }

  /** Builds and simulates. `build` throws with a plain message when the input is not usable. */
  const review = async (owner: Address, build: () => Promise<Tx[]>) => {
    reset()
    setBusy(true)
    try {
      const txs = await build()
      const sim = await simulateOnServer(chain, owner, txs)
      setPlan({ txs, sim })
      const bad = sim.calls.find((c) => !c.ok)
      if (!sim.ok) setError(`The simulation failed${bad ? ` at “${bad.label}”: ${bad.error}` : sim.error ? `: ${sim.error}` : ''}. Nothing was sent.`)
    } catch (e) {
      setError(errText(e))
    } finally {
      setBusy(false)
    }
  }

  /** Signs and sends the simulated sequence, one transaction at a time. */
  const go = async (owner: Address, onDone: (last: Receipt) => string | void) => {
    if (!plan) return
    setBusy(true)
    setError(null)
    setSteps(plan.txs.map((t) => ({ label: t.label, state: 'todo' })))
    try {
      let last: Receipt | null = null
      for (let i = 0; i < plan.txs.length; i++) {
        setSteps((s) => s.map((x, j) => (j === i ? { ...x, state: 'busy' } : x)))
        last = await send(owner, plan.txs[i])
        setSteps((s) => s.map((x, j) => (j === i ? { ...x, state: 'done' } : x)))
      }
      setPlan(null)
      setDone((last && onDone(last)) || 'Done.')
    } catch (e) {
      setSteps((s) => s.map((x) => (x.state === 'busy' ? { ...x, state: 'failed' } : x)))
      setError(errText(e))
    } finally {
      setBusy(false)
    }
  }

  return { plan, steps, busy, error, done, review, go, reset }
}

export type TxFlowState = ReturnType<typeof useTxFlow>

/** The simulated calls, the sign button and the progress of each transaction. */
export function TxFlowView({ flow, onSign, children }: { flow: TxFlowState; onSign: () => void; children?: ReactNode }) {
  const { plan, steps, busy, error, done } = flow
  return (
    <>
      {plan && (
        <div className="mt-4 space-y-2 text-[13px]">
          {children}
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
            <button className="btn btn-primary mt-2 min-h-[44px] px-5 text-[13px]" disabled={busy} onClick={onSign}>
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
    </>
  )
}
