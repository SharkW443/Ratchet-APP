import { Flame } from 'lucide-react'
import { useMemo, useState } from 'react'
import { Card, LineChart, PageHead, Stat, copy } from '../components/kit'
import { LAUNCH_URL, LAUNCH_VENUE, TOKEN } from '../lib/config'
import { fmtBurned, fmtDateTime, fmtNum, fmtPrice, fmtUsd, shortAddr, timeAgo } from '../lib/format'
import { POLICY } from '../lib/policy'
import { useWorld } from '../lib/store'
import { DAY, ratchetSupply } from '../lib/world'

const BURN_ADDRESS = '0x000000000000000000000000000000000000dEaD'

export function Burn() {
  const { w, v } = useWorld()
  const [shown, setShown] = useState(15)
  const r = w.ratchet
  const supply = useMemo(() => r.history.map((h) => ({ t: h.t, v: r.supply0 - h.burned })), [r, v])
  const price = useMemo(() => r.history.map((h) => ({ t: h.t, v: h.p })), [r, v])
  const week = w.buybacks.filter((b) => b.t >= w.now - 7 * DAY)
  const total = w.buybacks.reduce((s, b) => s + b.usd, 0)
  // r.burned is read on chain (the burn addresses' balance): it also holds $TOKEN sent there directly,
  // such as $RATCHET fees from the agent's own $RATCHET pools, which no buyback records
  const viaBuybacks = w.buybacks.filter((b) => !b.paper).reduce((s, b) => s + b.ratchet, 0)
  const direct = r.supply0 ? Math.max(0, r.burned - viaBuybacks) : 0
  const weekAgo = r.history.find((h) => h.t >= w.now - 7 * DAY)
  const weekBurn = weekAgo && r.history[0].t <= w.now - 6 * DAY ? Math.max(0, r.burned - weekAgo.burned) : week.reduce((s, b) => s + b.ratchet, 0)

  return (
    <div>
      <PageHead eyebrow={`$${TOKEN}`} title={<>Fees in, ${TOKEN} out. Burned for good.</>}>
        Every few hours the agent collects what its pools earned, adds the Prop AMM’s profit, buys ${TOKEN} on the open market and sends it to the burn address. Fees earned in ${TOKEN} itself go to the burn address directly and count here too. There is no team allocation from fees and nothing is held back: the more volume the pools see, the faster supply shrinks.
      </PageHead>

      <div className="grid gap-3 lg:grid-cols-[1fr_1.6fr]">
        <div className="flex flex-col justify-between rounded-2xl border border-accent/40 bg-card p-6">
          <div>
            <p className="label !text-accent">Token launch</p>
            <p className="mt-3 font-display text-[40px] leading-none">
              ${TOKEN} {w.live?.ratchetAddress ? 'launched' : 'launches'} on {LAUNCH_VENUE}
            </p>
            <p className="mt-3 text-[14px] leading-relaxed text-muted">
              Fair launch on {LAUNCH_VENUE}. {w.live?.ratchetAddress ? <>Contract <button className="underline underline-offset-2" onClick={() => copy(w.live!.ratchetAddress!, 'Contract address')}>{shortAddr(w.live.ratchetAddress)}</button>. Supply, burns and price on this page are read from Robinhood Chain.</> : <>The contract address will be posted here and on X at launch; until then, any ${TOKEN} you see elsewhere is not ours. Until then the agent keeps every fee in its vault ({fmtUsd(w.live?.feeVaultUsd ?? 0)} so far) for the first buyback.</>}{' '}
              Fees earned on Elysium are paid in HYPE; they wait in Elysium’s vault until they are bridged to Robinhood Chain, where they burn with the next buyback.
              {(w.live?.chains?.length ?? 0) > 1 && (
                <span className="mt-2 block">
                  Waiting now:{' '}
                  {w.live!.chains!
                    // paper vaults hold simulated fees: list them only while no chain is live
                    .filter((c, _, all) => c.mode === 'live' || !all.some((x) => x.mode === 'live'))
                    .map((c) => `${c.chainName} ${fmtUsd(c.feeVaultUsd)}${c.ratchetChain ? '' : ' (for the bridge)'}`)
                    .join(' · ')}
                </span>
              )}
            </p>
          </div>
          <div className="mt-6 flex flex-wrap items-center gap-3">
            {LAUNCH_URL ? (
              <a href={LAUNCH_URL} target="_blank" rel="noreferrer" className="btn btn-accent">
                <Flame size={16} /> Buy ${TOKEN}
              </a>
            ) : (
              <span className="btn btn-ghost cursor-default">Coming soon</span>
            )}
            <button className="chip !min-h-[40px]" onClick={() => copy(BURN_ADDRESS, 'Burn address')}>
              Burn address {shortAddr(BURN_ADDRESS)}
            </button>
          </div>
        </div>
        <div className="grid grid-cols-2 gap-3">
          <Stat label={`$${TOKEN} burned`} value={fmtBurned(r.burned, 2)} sub={r.supply0 ? `${((r.burned / r.supply0) * 100).toFixed(2)}% of the supply${direct >= 0.01 ? ` · ${fmtNum(direct, 2)} sent straight to the burn` : ''}` : 'starts at launch'} accent />
          <Stat label="Spent on buybacks" value={fmtUsd(total)} sub={`${w.buybacks.length} buybacks`} />
          <Stat label="Supply now" value={fmtNum(ratchetSupply(w), 2)} sub={`from ${fmtNum(r.supply0, 0)}`} />
          <Stat label="Burned, last 7 days" value={fmtNum(weekBurn, 2)} sub={`${fmtUsd(week.reduce((s, b) => s + b.usd, 0))} of fees in buybacks, plus direct burns`} />
        </div>
      </div>

      <div className="mt-3 grid gap-3 lg:grid-cols-2">
        <Card title={`$${TOKEN} supply`} right={<span className="label">only goes down</span>}>
          <LineChart data={supply} fmt={(n) => fmtNum(n, 1)} label="Supply" height={240} />
        </Card>
        <Card title={`$${TOKEN} price`} right={<span className="label">{r.price ? fmtPrice(r.price) : 'after launch'}</span>}>
          <LineChart data={price} fmt={fmtPrice} label="Price" height={240} color="var(--color-ink)" />
        </Card>
      </div>

      <Card className="mt-3" title="Buybacks" right={<span className="label">every {POLICY.collectEveryHours}h from collected fees</span>} pad={false}>
        <div className="overflow-x-auto">
          <table className="w-full min-w-[640px] text-[14px]">
            <thead>
              <tr className="label text-left">
                <th className="px-5 py-2.5 font-normal">When</th>
                <th className="px-3 py-2.5 text-right font-normal">Fees spent</th>
                <th className="px-3 py-2.5 text-right font-normal">${TOKEN} burned</th>
                <th className="px-3 py-2.5 text-right font-normal">Avg price</th>
                <th className="px-3 py-2.5 text-right font-normal">From pools</th>
                <th className="px-5 py-2.5 text-right font-normal">Tx</th>
              </tr>
            </thead>
            <tbody>
              {w.buybacks.slice(0, shown).map((b) => (
                <tr key={b.id} className="border-t border-line">
                  <td className="px-5 py-2.5" title={fmtDateTime(b.t)}>
                    {timeAgo(b.t, w.now)}
                  </td>
                  <td className="num px-3 py-2.5 text-right">{fmtUsd(b.usd, { compact: false })}</td>
                  <td className="num px-3 py-2.5 text-right text-accent">{fmtNum(b.ratchet, 2)}</td>
                  <td className="num px-3 py-2.5 text-right">{fmtPrice(b.price)}</td>
                  <td className="num px-3 py-2.5 text-right">{b.positions}</td>
                  <td className="px-5 py-2.5 text-right">
                    <button className="font-mono text-[12px] text-muted hover:text-ink" onClick={() => copy(b.tx, 'Transaction hash')}>
                      {shortAddr(b.tx)}
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {shown < w.buybacks.length && (
          <div className="px-5 pt-2">
            <button className="btn btn-ghost w-full" onClick={() => setShown((s) => s + 30)}>
              Show more
            </button>
          </div>
        )}
      </Card>
    </div>
  )
}
