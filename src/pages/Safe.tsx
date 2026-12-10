// The multisig's page: where it stands on each chain, the contracts it owns, and the proposals
// waiting for its owners. An owner approves with their wallet (a signature, no gas); once two have
// approved, the treasury sends the transaction and pays the gas.
import { CheckCircle2, ExternalLink } from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'
import { Card, ChainBadge, PageHead, Tag, copy } from '../components/kit'
import { Empty, toast } from '../components/ui'
import { WalletButton } from '../components/WalletButton'
import { CHAINS, type ChainId } from '../lib/chains'
import { fmtDateTime, shortAddr } from '../lib/format'
import { safeTypedData, type SafeProposal } from '../lib/safe'
import { switchTo, useWallet, walletCall } from '../lib/wallet'
import { API } from '../lib/api'

interface Contract {
  name: string
  address: string
  owner: string
  pendingOwner: string | null
  state: string
}
interface ChainStatus {
  safe: string
  chainId: number
  exists: boolean
  owners: string[]
  threshold: number
  nonce: string
  contracts: Contract[]
  error?: string
}
interface SafeView {
  safe: string
  owners: string[]
  threshold: number
  chains: Record<string, ChainStatus> | { error: string }
  proposals: SafeProposal[]
}

const explorer = (chain: string) => CHAINS.find((c) => c.id === chain)?.explorer ?? ''
const same = (a?: string, b?: string) => Boolean(a && b && a.toLowerCase() === b.toLowerCase())

export function Safe() {
  const [data, setData] = useState<SafeView | null>(null)
  const [error, setError] = useState<string | null>(null)
  const load = useCallback(async () => {
    try {
      const res = await fetch(`${API}/api/safe`, { cache: 'no-store' })
      const body = await res.json()
      if (!res.ok) throw new Error(body?.error ?? `The server answered ${res.status}`)
      setData(body as SafeView)
      setError(null)
    } catch (e) {
      setError((e as Error).message)
    }
  }, [])
  useEffect(() => {
    void load()
    const t = setInterval(() => void load(), 15_000)
    return () => clearInterval(t)
  }, [load])

  if (!data) return <div className="pt-10">{error ? <Empty title="The multisig is not available">{error}</Empty> : <Empty title="Loading the multisig…" />}</div>
  const chains = 'error' in data.chains ? null : (data.chains as Record<string, ChainStatus>)
  const waiting = data.proposals.filter((p) => !p.executed && !p.dropped).sort((a, b) => Number(a.tx.nonce) - Number(b.tx.nonce))
  const done = data.proposals.filter((p) => p.executed || p.dropped)

  return (
    <div>
      <PageHead eyebrow="Multisig" title="The multisig">
        {data.threshold} of its {data.owners.length} owners must approve every change to Ratchet's contracts: the index launchpad and the prop AMM. An owner approves here with their wallet; approving is a signature and costs nothing. Once {data.threshold} have approved, the treasury sends the transaction and pays the gas.
      </PageHead>

      <div className="grid gap-4 lg:grid-cols-[1fr_380px]">
        <div className="flex flex-col gap-4">
          <Card title={`Waiting for approval (${waiting.length})`}>
            {waiting.length ? (
              <div className="flex flex-col gap-4">
                {waiting.map((p) => (
                  <Proposal key={p.id} p={p} threshold={data.threshold} owners={data.owners} onSigned={load} />
                ))}
              </div>
            ) : (
              <p className="text-[14px] text-muted">Nothing is waiting for the owners right now.</p>
            )}
          </Card>
          {chains ? (
            Object.entries(chains).map(([id, c]) => <ChainCard key={id} id={id as ChainId} c={c} />)
          ) : (
            <Card title="On chain">
              <p className="text-[14px] text-muted">The agents are starting; the multisig's state shows in a moment.</p>
            </Card>
          )}
          {done.length > 0 && (
            <Card title="Done">
              <ul className="flex flex-col gap-3 text-[14px]">
                {done.map((p) => (
                  <li key={p.id} className="flex flex-wrap items-center gap-2">
                    <ChainBadge chain={p.chain as ChainId} short />
                    <span>{p.title}</span>
                    {p.executed ? (
                      <a className="inline-flex items-center gap-1 text-accent" href={p.executed.tx} target="_blank" rel="noreferrer">
                        ran {fmtDateTime(p.executed.at)} <ExternalLink size={12} />
                      </a>
                    ) : (
                      <Tag tone="down">dropped: its turn went to another transaction</Tag>
                    )}
                  </li>
                ))}
              </ul>
            </Card>
          )}
        </div>
        <div className="flex flex-col gap-4">
          <Card title="Owners">
            <p className="text-[14px] text-muted">
              {data.threshold} of {data.owners.length} must approve. The same multisig, at the same address, on both chains.
            </p>
            <ul className="mt-4 flex flex-col gap-2">
              {data.owners.map((o, i) => (
                <li key={o} className="flex items-center justify-between gap-3 font-mono text-[13px]">
                  <span className="text-muted">Owner {i + 1}</span>
                  <button className="hover:text-accent" onClick={() => copy(o)} title="Copy">
                    {shortAddr(o)}
                  </button>
                </li>
              ))}
            </ul>
            <div className="mt-5 border-t border-line pt-4">
              <p className="label">Multisig address</p>
              <button className="mt-2 break-all text-left font-mono text-[13px] hover:text-accent" onClick={() => copy(data.safe)}>
                {data.safe}
              </button>
            </div>
          </Card>
          <Card title="Your wallet">
            <You owners={data.owners} />
          </Card>
        </div>
      </div>
    </div>
  )
}

function You({ owners }: { owners: string[] }) {
  const w = useWallet()
  if (!w.address) return <WalletButton cta="Connect an owner's wallet" />
  const owner = owners.some((o) => same(o, w.address))
  return <p className="text-[14px] text-muted">{owner ? `${shortAddr(w.address)} is an owner: you can approve proposals.` : `${shortAddr(w.address)} is not an owner of the multisig.`}</p>
}

function ChainCard({ id, c }: { id: ChainId; c: ChainStatus }) {
  const ex = explorer(id)
  if (c.error) {
    return (
      <Card title={<ChainBadge chain={id} />}>
        <p className="text-[14px] text-muted">{c.error}</p>
      </Card>
    )
  }
  return (
    <Card title={<ChainBadge chain={id} />} right={c.exists ? <Tag tone="up">created</Tag> : <Tag>not created yet</Tag>}>
      <p className="text-[14px] text-muted">
        {c.exists ? (
          <>
            The multisig is live on this chain;{' '}
            <a className="text-accent" href={`${ex}/address/${c.safe}`} target="_blank" rel="noreferrer">
              see it on the explorer
            </a>
            . Its next transaction is number {c.nonce}.
          </>
        ) : (
          'The multisig is not created on this chain yet. The treasury creates it; nobody has to sign for that.'
        )}
      </p>
      <table className="mt-4 w-full text-[13px]">
        <thead>
          <tr className="label text-left">
            <th className="py-2 font-normal">Contract</th>
            <th className="py-2 font-normal">Address</th>
            <th className="py-2 text-right font-normal">Controlled by</th>
          </tr>
        </thead>
        <tbody>
          {c.contracts.map((k) => (
            <tr key={k.address} className="border-t border-line">
              <td className="py-2.5 pr-3">{k.name}</td>
              <td className="py-2.5 pr-3 font-mono">
                <a className="hover:text-accent" href={`${ex}/address/${k.address}`} target="_blank" rel="noreferrer">
                  {shortAddr(k.address)}
                </a>
              </td>
              <td className="py-2.5 text-right">
                <Tag tone={k.state === 'multisig' ? 'up' : k.state === 'treasury' ? 'plain' : 'accent'}>{k.state === 'waiting for the multisig to accept' ? 'waiting for the multisig' : k.state}</Tag>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </Card>
  )
}

function Proposal({ p, threshold, owners, onSigned }: { p: SafeProposal; threshold: number; owners: string[]; onSigned: () => void }) {
  const w = useWallet()
  const [busy, setBusy] = useState(false)
  const signed = Object.keys(p.signatures)
  const mine = signed.some((s) => same(s, w.address))
  const owner = owners.some((o) => same(o, w.address))
  const chain = CHAINS.find((c) => c.id === p.chain)

  const approve = async () => {
    if (!w.address || !chain) return
    setBusy(true)
    try {
      if (!(await switchTo(chain.id))) throw new Error(useWallet.getState().error ?? `Switch your wallet to ${chain.name}.`)
      const typed = safeTypedData(p.chainId, p.safe, p.tx)
      const signature = (await walletCall('eth_signTypedData_v4', [w.address, JSON.stringify(typed)])) as string
      const res = await fetch(`${API}/api/safe/sign`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: p.id, signature }) })
      const body = await res.json()
      if (!res.ok) throw new Error(body?.error ?? `The server answered ${res.status}`)
      toast('Approved', `${Object.keys(body.proposal.signatures).length} of ${threshold} owners have approved.`)
      onSigned()
    } catch (e) {
      const m = (e as { code?: number; message?: string })
      toast('Not approved', m.code === 4001 ? 'You declined in your wallet.' : String(m.message ?? e).split('\n')[0], 'error')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="rounded-xl border border-line-2 p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <ChainBadge chain={p.chain as ChainId} short />
          <span className="font-mono text-[11px] text-muted">#{p.tx.nonce}</span>
        </div>
        <Tag tone={signed.length >= threshold ? 'up' : 'accent'}>
          {signed.length} of {threshold} approved
        </Tag>
      </div>
      <p className="mt-3 text-[16px]">{p.title}</p>
      <ol className="mt-3 flex list-decimal flex-col gap-1.5 pl-5 text-[13px] text-muted">
        {p.steps.map((s, i) => (
          <li key={i}>
            {s.label} <span className="font-mono">({shortAddr(s.to)})</span>
          </li>
        ))}
      </ol>
      <p className="mt-3 break-all font-mono text-[11px] text-muted">Your wallet shows a "SafeTx" message for {shortAddr(p.safe)}, transaction #{p.tx.nonce}. Hash {p.safeTxHash}</p>
      {signed.length > 0 && (
        <ul className="mt-3 flex flex-wrap gap-2">
          {signed.map((s) => (
            <li key={s} className="inline-flex items-center gap-1 font-mono text-[12px] text-up">
              <CheckCircle2 size={13} /> {shortAddr(s)}
            </li>
          ))}
        </ul>
      )}
      <div className="mt-4">
        {signed.length >= threshold ? (
          <p className="text-[13px] text-muted">Approved. The treasury sends it shortly.</p>
        ) : !w.address ? (
          <WalletButton cta="Connect an owner's wallet" />
        ) : !owner ? (
          <p className="text-[13px] text-muted">The connected wallet is not an owner of the multisig.</p>
        ) : mine ? (
          <p className="text-[13px] text-up">You approved this. Waiting for another owner.</p>
        ) : (
          <button className="btn btn-primary min-h-[44px] px-5 text-[13px]" disabled={busy} onClick={() => void approve()}>
            {busy ? 'Check your wallet…' : `Approve on ${chain?.name ?? p.chain}`}
          </button>
        )}
        <p className="mt-2 text-[12px] text-muted">Proposed {fmtDateTime(p.createdAt)}.</p>
      </div>
    </div>
  )
}
