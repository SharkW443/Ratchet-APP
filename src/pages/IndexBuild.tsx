import { Plus, Trash2 } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { Link, useNavigate, useSearchParams } from 'react-router-dom'
import { keccak256, toHex, type Address } from 'viem'
import { Card, ChainBadge, PageHead } from '../components/kit'
import { TxFlowView, useChainWallet, useTxFlow } from '../components/TxFlow'
import { Empty, toast } from '../components/ui'
import { getChain, type ChainId } from '../lib/chains'
import { fmtNum, fmtPrice, fmtUsd } from '../lib/format'
import { INDEX_SUPPLY, MAX_ASSETS, MIN_WEIGHT_PCT, launchState, launchUsd, quoteTrade, startTick, weightsBps } from '../lib/indexMath'
import type { IndexAsset, LaunchpadChain } from '../lib/indexes'
import { NATIVE, launchTx } from '../lib/indexTx'
import { balance, directApproval } from '../lib/lp'
import { usePoolsApi } from '../lib/pools'
import { API } from '../lib/api'

const LAUNCHED = keccak256(toHex('Launched(uint256,address,address,string,string,address[],uint16[],bytes32[])'))
const num = (s: string) => Number(s.replace(/[$,\s%]/g, ''))
/** Gas coin kept back for fees when a first buy is paid in it. */
const GAS_RESERVE: Record<ChainId, number> = { robinhood: 0.0005, elysium: 0.05 }

interface Row {
  asset: string
  pct: string
}

export function IndexBuild() {
  const { data, error } = usePoolsApi<{ chains: LaunchpadChain[] }>(`${API}/api/indexes`, 30_000)
  const [params] = useSearchParams()
  const live = (data?.chains ?? []).filter((c) => c.deployed)
  const [chainId, setChainId] = useState<ChainId | null>(null)
  const c = live.find((x) => x.chain === (chainId ?? params.get('chain'))) ?? live[0]

  if (!data && !error) return <Empty title="Loading the launchpad…" />
  if (!c) {
    return (
      <div>
        <PageHead eyebrow="Indexes" title="Launch an index">
          The index launchpad is not deployed yet. Once it is, this page builds and launches an index from your wallet.
        </PageHead>
        <Link to="/indexes" className="btn btn-ghost min-h-[40px] px-4 text-[13px]">
          Back to indexes
        </Link>
      </div>
    )
  }
  return (
    <div>
      <PageHead eyebrow="Indexes" title="Launch an index">
        Choose the assets and their weights, the value of the whole supply at launch, and how the fees split. The site works out the opening price in every pool, runs the launch on current chain state, and then your wallet signs it. The launchpad contracts have not had an external audit yet. Launch and trade only what you can afford to lose.
      </PageHead>
      {live.length > 1 && (
        <div className="mb-6 flex flex-wrap gap-2" role="group" aria-label="Chain">
          {live.map((x) => (
            <button key={x.chain} className="chip" aria-pressed={x.chain === c.chain} onClick={() => setChainId(x.chain)}>
              {getChain(x.chain).name}
            </button>
          ))}
        </div>
      )}
      <Builder key={c.chain} c={c} />
    </div>
  )
}

function Builder({ c }: { c: LaunchpadChain }) {
  const nav = useNavigate()
  const assets = (c.assets ?? []).filter((a) => a.usd !== null)
  const unpriced = (c.assets ?? []).filter((a) => a.usd === null)
  const terms = c.terms ?? { feePct: 1, protocolPct: 30, creationFee: '0', paused: false }
  const creationFee = BigInt(terms.creationFee)
  const native = assets.find((a) => a.native)
  const [name, setName] = useState('')
  const [symbol, setSymbol] = useState('')
  const [about, setAbout] = useState('')
  const [rows, setRows] = useState<Row[]>(() => assets.slice(0, 2).map((a, i, xs) => ({ asset: a.address, pct: String(i === 0 ? 100 - Math.floor(100 / xs.length) * (xs.length - 1) : Math.floor(100 / xs.length)) })))
  const [fdvText, setFdvText] = useState('100000')
  const [holders, setHolders] = useState(50)
  const [buyText, setBuyText] = useState('0')
  // The first buy: one amount split by weight, or an amount chosen for each pool.
  const [perPool, setPerPool] = useState(false)
  const [poolBuy, setPoolBuy] = useState<Record<string, string>>({})
  const { gate, owner } = useChainWallet(c.chain, 'Connect a wallet to launch')
  const flow = useTxFlow(c.chain)
  const [bal, setBal] = useState<Record<string, bigint>>({})

  const picked = rows.map((r) => assets.find((a) => a.address === r.asset)).filter(Boolean) as IndexAsset[]
  useEffect(() => {
    if (!owner) return
    let stop = false
    void Promise.all(picked.map((a) => balance(a.address, owner).then((b) => [a.address, b] as const).catch(() => [a.address, -1n] as const))).then((xs) => !stop && setBal(Object.fromEntries(xs)))
    return () => {
      stop = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [owner, rows.map((r) => r.asset).join()])

  const fdv = num(fdvText)
  const pcts = rows.map((r) => num(r.pct))
  const poolUsd = picked.map((a) => num(poolBuy[a.address] ?? '0'))
  const buyUsd = perPool ? poolUsd.reduce((s, x) => s + (Number.isFinite(x) && x > 0 ? x : 0), 0) : num(buyText) || 0
  const total = pcts.reduce((s, x) => s + (Number.isFinite(x) ? x : 0), 0)
  const problems: string[] = []
  if (!name.trim() || name.trim().length > 40) problems.push('Give the index a name of up to 40 characters.')
  if (!/^[A-Z0-9]{1,12}$/.test(symbol)) problems.push('The symbol is 1 to 12 capital letters or digits.')
  if (about.length > 280) problems.push('Keep the description under 280 characters.')
  if (rows.length < 2 || rows.length > MAX_ASSETS) problems.push(`Pick 2 to ${MAX_ASSETS} assets.`)
  if (new Set(rows.map((r) => r.asset)).size !== rows.length) problems.push('Each asset can be in the index once.')
  if (pcts.some((x) => !(x >= MIN_WEIGHT_PCT))) problems.push(`Every asset needs at least ${MIN_WEIGHT_PCT}%.`)
  if (Math.abs(total - 100) > 1e-9) problems.push(`Weights add up to ${fmtNum(total, 2)}%, not 100%.`)
  if (!(fdv >= 1000) || fdv > 1e12) problems.push('Set a starting value between $1,000 and $1 trillion.')
  if (!(buyUsd >= 0) || buyUsd > fdv / 2) problems.push('A first buy cannot be more than half the starting value.')
  if (perPool && poolUsd.some((x) => !(x >= 0))) problems.push('Each pool’s first buy is a dollar amount, or 0.')
  // a pool starts with its weight's share of the supply: buy at most half of what it holds
  if (perPool && poolUsd.some((x, k) => x > (fdv * (pcts[k] || 0)) / 100 / 2)) problems.push('A first buy in one pool cannot be more than half of that pool’s starting value.')
  if (terms.paused) problems.push('New launches are paused on this chain right now.')

  const plan = useMemo(() => {
    if (problems.length) return null
    const bps = weightsBps(pcts)
    return picked.map((a, k) => {
      const tick = startTick(fdv / INDEX_SUPPLY, a.usd!, a.decimals)
      const alloc = (INDEX_SUPPLY * bps[k]) / 10_000
      const usd = perPool ? poolUsd[k] || 0 : (buyUsd * bps[k]) / 10_000
      const raw = BigInt(Math.floor((usd / a.usd!) * 10 ** a.decimals))
      const out = raw > 0n ? quoteTrade(launchState(tick, alloc, a.decimals), 'buy', Number(raw), terms.feePct * 100).out : 0
      return { a, tick, bps: bps[k], alloc, priceUsd: launchUsd(tick, a.usd!, a.decimals), buyUsd: usd, buyRaw: raw, tokensOut: out }
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [problems.length, pcts.join(), picked.map((a) => a.address).join(), fdv, buyUsd, perPool, poolUsd.join(), terms.feePct])

  const tokensBought = plan ? plan.reduce((s, p) => s + p.tokensOut, 0) / 1e18 : 0
  const nativeBuy = plan?.find((p) => p.a.address === NATIVE)?.buyRaw ?? 0n
  const value = creationFee + nativeBuy
  const holdersShare = ((100 - terms.protocolPct) * holders) / 100
  const creatorShare = 100 - terms.protocolPct - holdersShare

  const set = (i: number, patch: Partial<Row>) => {
    flow.reset()
    setRows((rs) => rs.map((r, j) => (j === i ? { ...r, ...patch } : r)))
  }
  const even = () => {
    flow.reset()
    setRows((rs) => rs.map((r, i) => ({ ...r, pct: String(i === 0 ? 100 - Math.floor(100 / rs.length) * (rs.length - 1) : Math.floor(100 / rs.length)) })))
  }

  const review = () =>
    void flow.review(owner!, async () => {
      if (!plan) throw new Error(problems[0] ?? 'Check the form.')
      for (const p of plan) {
        const have = bal[p.a.address]
        const need = p.buyRaw + (p.a.native ? value - p.buyRaw + BigInt(Math.round(GAS_RESERVE[c.chain] * 1e18)) : 0n)
        if (have !== undefined && have >= 0n && have < need) throw new Error(`The first buy needs ${fmtNum(Number(need) / 10 ** p.a.decimals, 6)} ${p.a.symbol}${p.a.native ? ' with a little left for gas' : ''}; you hold ${fmtNum(Number(have) / 10 ** p.a.decimals, 6)}.`)
      }
      if (!native && creationFee > 0n) {
        const have = await balance(NATIVE, owner!)
        if (have < creationFee) throw new Error(`The launch fee is ${fmtNum(Number(creationFee) / 1e18, 6)} ${c.native}; you hold ${fmtNum(Number(have) / 1e18, 6)}.`)
      }
      const approvals = (await Promise.all(plan.filter((p) => !p.a.native && p.buyRaw > 0n).map((p) => directApproval(p.a.address as Address, p.a.symbol, owner!, c.launcher as Address, p.buyRaw, 'the launchpad')))).flat()
      return [
        ...approvals,
        launchTx(
          c.launcher as Address,
          {
            name: name.trim(),
            symbol,
            about: about.trim(),
            creator: owner!,
            holdersBps: Math.round(holders * 100),
            assets: plan.map((p) => p.a.address as Address),
            weightsBps: plan.map((p) => p.bps),
            startTicks: plan.map((p) => p.tick),
            buyAmounts: plan.map((p) => p.buyRaw),
            minTokensOut: plan.map((p) => BigInt(Math.floor(p.tokensOut * 0.99))),
          },
          creationFee,
        ),
      ]
    })

  const sign = () =>
    void flow.go(owner!, (r) => {
      const log = r.logs.find((l) => l.address.toLowerCase() === c.launcher && l.topics[0] === LAUNCHED)
      const id = log ? Number(BigInt(log.topics[1])) : null
      toast('Index launched', `$${symbol}`)
      if (id !== null) setTimeout(() => nav(`/indexes/${c.chain}/${id}`), 1500)
      return id !== null ? `$${symbol} is live. Opening its page…` : `$${symbol} is live. It shows on the index list within a minute.`
    })

  return (
    <div className="grid gap-4 lg:grid-cols-[1fr_380px]">
      <div className="space-y-4">
        <Card title="Name">
          <div className="grid gap-3 sm:grid-cols-[1fr_180px]">
            <label>
              <span className="label">Index name</span>
              <input className="field mt-1.5 w-full" maxLength={40} value={name} placeholder="e.g. Gas and Dollar" onChange={(e) => { setName(e.target.value); flow.reset() }} />
            </label>
            <label>
              <span className="label">Symbol</span>
              <input className="field mt-1.5 w-full font-mono uppercase" maxLength={12} value={symbol} placeholder="GAD" onChange={(e) => { setSymbol(e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, '')); flow.reset() }} />
            </label>
          </div>
          <label className="mt-3 block">
            <span className="label">What it is (optional, shown on its page)</span>
            <textarea className="field mt-1.5 min-h-[80px] w-full" maxLength={280} value={about} onChange={(e) => { setAbout(e.target.value); flow.reset() }} />
          </label>
        </Card>

        <Card title="Assets and weights" right={<button className="btn btn-ghost min-h-[32px] px-3 text-[12px]" onClick={even}>Split evenly</button>}>
          <div className="space-y-2">
            {rows.map((r, i) => (
              <div key={i} className="flex flex-wrap items-center gap-2">
                <select className="field !min-h-[40px] min-w-[180px] flex-1" value={r.asset} onChange={(e) => set(i, { asset: e.target.value })} aria-label={`Asset ${i + 1}`}>
                  {assets.map((a) => (
                    <option key={a.address} value={a.address} disabled={rows.some((x, j) => j !== i && x.asset === a.address)}>
                      {a.symbol} · {fmtPrice(a.usd!)}
                    </option>
                  ))}
                </select>
                <label className="flex items-center gap-2">
                  <input className="field !min-h-[40px] !w-[90px] text-right font-mono" inputMode="decimal" value={r.pct} onChange={(e) => set(i, { pct: e.target.value })} aria-label={`Weight of asset ${i + 1}, percent`} />
                  <span className="text-muted">%</span>
                </label>
                <button className="btn btn-ghost min-h-[40px] px-3" disabled={rows.length <= 2} onClick={() => { flow.reset(); setRows((rs) => rs.filter((_, j) => j !== i)) }} aria-label={`Remove asset ${i + 1}`}>
                  <Trash2 size={14} />
                </button>
              </div>
            ))}
          </div>
          <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
            <button
              className="btn btn-ghost inline-flex min-h-[36px] items-center gap-1.5 px-3 text-[12.5px]"
              disabled={rows.length >= Math.min(MAX_ASSETS, assets.length)}
              onClick={() => {
                const next = assets.find((a) => !rows.some((r) => r.asset === a.address))
                if (next) setRows((rs) => [...rs, { asset: next.address, pct: '0' }])
              }}
            >
              <Plus size={14} /> Add an asset
            </button>
            <span className={`num text-[13px] ${Math.abs(total - 100) > 1e-9 ? 'text-down' : 'text-muted'}`}>Total {fmtNum(total, 2)}%</span>
          </div>
          <p className="mt-3 text-[12px] leading-relaxed text-dim">
            Only assets the launchpad reviewed can go in an index. Each needs at least {MIN_WEIGHT_PCT}%.
            {unpriced.length > 0 && ` ${unpriced.map((a) => a.symbol).join(', ')} ${unpriced.length === 1 ? 'has' : 'have'} no dollar price right now, so ${unpriced.length === 1 ? 'it is' : 'they are'} left out.`}
          </p>
        </Card>

        <Card title="Launch">
          <div className="grid gap-3 sm:grid-cols-2">
            <label>
              <span className="label">Starting value of the whole supply, $</span>
              <input className="field mt-1.5 w-full font-mono" inputMode="decimal" value={fdvText} onChange={(e) => { setFdvText(e.target.value); flow.reset() }} />
              <span className="mt-1 block text-[12px] text-dim">{fdv > 0 ? `${fmtPrice(fdv / INDEX_SUPPLY)} per token, 1 billion tokens` : ''}</span>
            </label>
            {perPool ? (
              <div>
                <span className="label">Your first buy, $ (optional)</span>
                <div className="mt-1.5 space-y-1.5">
                  {picked.map((a) => (
                    <label key={a.address} className="flex items-center gap-2">
                      <span className="w-[110px] shrink-0 truncate text-[13px] text-muted">{a.symbol} pool</span>
                      <input
                        className="field !min-h-[38px] w-full font-mono"
                        inputMode="decimal"
                        value={poolBuy[a.address] ?? '0'}
                        onChange={(e) => { setPoolBuy((m) => ({ ...m, [a.address]: e.target.value })); flow.reset() }}
                        aria-label={`First buy in the ${a.symbol} pool, dollars`}
                      />
                    </label>
                  ))}
                </div>
                <span className="mt-1 block text-[12px] text-dim">
                  Total {fmtUsd(buyUsd)}, each paid in that pool’s asset.{' '}
                  <button className="underline underline-offset-2" onClick={() => { setPerPool(false); setBuyText(String(Math.round(buyUsd * 100) / 100)); flow.reset() }}>
                    Split one amount by weight
                  </button>
                </span>
              </div>
            ) : (
              <label>
                <span className="label">Your first buy, $ (optional)</span>
                <input className="field mt-1.5 w-full font-mono" inputMode="decimal" value={buyText} onChange={(e) => { setBuyText(e.target.value); flow.reset() }} />
                <span className="mt-1 block text-[12px] text-dim">
                  Bought in the same transaction, split by weight, paid in each asset.{' '}
                  <button
                    className="underline underline-offset-2"
                    onClick={() => {
                      // start from the split by weight, then edit each pool
                      const total = num(buyText) || 0
                      setPoolBuy(Object.fromEntries(picked.map((a, k) => [a.address, String(Math.round(((total * (pcts[k] || 0)) / 100) * 100) / 100)])))
                      setPerPool(true)
                      flow.reset()
                    }}
                  >
                    Choose per pool
                  </button>
                </span>
              </label>
            )}
          </div>
          <label className="mt-4 block">
            <span className="label">Holders' part of the fee after the protocol's {terms.protocolPct}%: {holders}%</span>
            <input type="range" min={0} max={100} step={5} value={holders} onChange={(e) => { setHolders(Number(e.target.value)); flow.reset() }} className="mt-2 w-full accent-[var(--color-accent)]" />
          </label>
          <p className="mt-1 text-[13px] text-muted">
            Of every {terms.feePct}% trading fee: {fmtNum(terms.protocolPct, 1)}% to the Ratchet treasury for $RATCHET buybacks, {fmtNum(holdersShare, 1)}% to holders, {fmtNum(creatorShare, 1)}% to you. This cannot be changed after launch.
          </p>
        </Card>
      </div>

      <div className="space-y-4 lg:sticky lg:top-4 lg:self-start">
        <Card title="Preview" right={<ChainBadge chain={c.chain} short />}>
          {plan ? (
            <div className="space-y-3 text-[13px]">
              <p className="font-display text-[24px] leading-none">${symbol}</p>
              <table className="w-full">
                <thead>
                  <tr className="label text-left">
                    <th className="pb-1 font-normal">Pool</th>
                    <th className="pb-1 text-right font-normal">Tokens</th>
                    <th className="pb-1 text-right font-normal">Opens at</th>
                    {buyUsd > 0 && <th className="pb-1 text-right font-normal">First buy</th>}
                  </tr>
                </thead>
                <tbody>
                  {plan.map((p) => (
                    <tr key={p.a.address} className="border-t border-line">
                      <td className="py-1.5">${symbol}/{p.a.symbol}</td>
                      <td className="num py-1.5 text-right">{fmtNum(p.alloc / 1e6, 1)}M</td>
                      <td className="num py-1.5 text-right">{fmtPrice(p.priceUsd)}</td>
                      {buyUsd > 0 && <td className="num py-1.5 text-right">{fmtUsd(p.buyUsd)}</td>}
                    </tr>
                  ))}
                </tbody>
              </table>
              {buyUsd > 0 && (
                <p>
                  Your first buy of {fmtUsd(buyUsd)} gets about {fmtNum(tokensBought, 0)} ${symbol} ({fmtUsd(tokensBought * (fdv / INDEX_SUPPLY))} at the starting price), after the {terms.feePct}% fee.
                </p>
              )}
              {creationFee > 0n && <p>Launch fee: {fmtNum(Number(creationFee) / 1e18, 6)} {c.native}.</p>}
            </div>
          ) : (
            <ul className="space-y-1 text-[13px] text-muted">
              {problems.map((p) => (
                <li key={p}>· {p}</li>
              ))}
            </ul>
          )}
          <div className="mt-4">
            {gate ?? (
              <button className="btn btn-primary min-h-[44px] w-full px-5 text-[13px]" disabled={!plan || flow.busy} onClick={review}>
                Review and simulate
              </button>
            )}
          </div>
          <TxFlowView flow={flow} onSign={sign} />
          <p className="mt-3 text-[11.5px] leading-relaxed text-dim">
            Your wallet signs every transaction. The pools' liquidity is locked forever and the supply is fixed at 1 billion; nobody, including you and Ratchet, can take it out or mint more.
          </p>
        </Card>
      </div>
    </div>
  )
}
