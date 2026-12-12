import { Flame } from 'lucide-react'
import { useMemo, useState } from 'react'
import { Card, LineChart, PageHead, Stat, copy } from '../components/kit'
import { LAUNCH_URL, LAUNCH_VENUE, TOKEN } from '../lib/config'
import { fmtBurned, fmtDateTime, fmtNum, fmtPrice, fmtUsd, shortAddr, timeAgo } from '../lib/format'
import { POLICY } from '../lib/policy'
import { useWorld } from '../lib/store'
import { burnedSince } from '../lib/figures'
import { burnedBy, DAY, feeBurns, ratchetLpView, ratchetSupply, waitingToBurn } from '../lib/world'

const BURN_ADDRESS = '0x000000000000000000000000000000000000dEaD'

export function Burn() {
  const { w, v } = useWorld()
  const [shown, setShown] = useState(15)
  const r = w.ratchet
  const supply = useMemo(() => r.history.map((h) => ({ t: h.t, v: r.supply0 - h.burned })), [r, v])
  const price = useMemo(() => r.history.map((h) => ({ t: h.t, v: h.p })), [r, v])
  const week = w.buybacks.filter((b) => b.t >= w.now - 7 * DAY)
  const total = w.buybacks.reduce((s, b) => s + b.usd, 0)
  // r.burned is read on chain (the burn address's balance). Only part of it came from fees: the
  // buybacks, and the market making's $RATCHET fees, burned as they came. The rest was sent there by
  // other wallets, which says nothing about fees, so it is shown apart and never counted as burned
  // from fees (in the last 7 days or otherwise).
  const by = burnedBy(w)
  const direct = feeBurns(w)
  const rlp = ratchetLpView(w)
  // a market making position that opened within the week burned all its fees within it
  const undated = !direct.length && rlp?.position && rlp.position.openedAt >= w.now - 7 * DAY ? (rlp.burnedRatchet ?? 0) : 0
  const weekBurn = burnedSince(w.now - 7 * DAY, w.buybacks, direct) + undated
  const weekDirectUsd = direct.filter((b) => b.t >= w.now - 7 * DAY).reduce((s, b) => s + (b.usd ?? 0), 0)
  const weekSub = [
    `${fmtUsd(week.reduce((s, b) => s + b.usd, 0), { compact: false })} of fees in buybacks`,
    ...(weekDirectUsd > 0 ? [`${fmtUsd(weekDirectUsd, { compact: false })} of fees burned as they came`] : undated > 0 ? ['plus fees burned as they came'] : []),
  ].join(', ')
  const waiting = waitingToBurn(w)
  // every burn from fees, newest first: the buybacks and the fee burns
  const rows = [
    ...w.buybacks.map((b) => ({ key: b.id, t: b.t, kind: 'Buyback', usd: b.usd as number | null, ratchet: b.ratchet, price: b.price, sources: b.positions || null, tx: b.tx as string | null })),
    ...direct.map((b, k) => ({ key: `burn-${k}-${b.tx ?? b.t}`, t: b.t, kind: b.source === 'marketMaking' ? 'Market making' : 'Fees', usd: b.usd, ratchet: b.ratchet, price: b.usd !== null && b.ratchet > 0 ? b.usd / b.ratchet : null, sources: 1, tx: b.tx })),
  ].sort((a, b) => b.t - a.t)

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
              {waiting.byChain.length > 1 && (
                <span className="mt-2 block">
                  Waiting to burn now, set aside or still to collect: {waiting.byChain.map((c) => `${c.name} ${fmtUsd(c.usd, { compact: false })}${c.ratchetChain ? '' : ' (for the bridge)'}`).join(' · ')}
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
          <Stat
            label={`$${TOKEN} burned`}
            value={fmtBurned(r.burned, 2)}
            sub={
              r.supply0
                ? [
                    `${((r.burned / r.supply0) * 100).toFixed(2)}% of the supply`,
                    `${Math.round(by.buybacks + by.fees).toLocaleString('en-US')} from fees`,
                    ...(by.others >= 1 ? [`${Math.round(by.others).toLocaleString('en-US')} sent to the burn address directly by other wallets`] : []),
                  ].join(' · ')
                : 'starts at launch'
            }
            accent
          />
          <Stat label="Spent on buybacks" value={fmtUsd(total)} sub={`${w.buybacks.length} buyback${w.buybacks.length === 1 ? '' : 's'}${by.fees >= 0.01 ? ` · plus ${fmtNum(by.fees, 2)} $${TOKEN} of fees burned as they came` : ''}`} />
          <Stat label="Supply now" value={fmtNum(ratchetSupply(w), 2)} sub={`from ${fmtNum(r.supply0, 0)}`} />
          <Stat label="Burned from fees, last 7 days" value={fmtNum(weekBurn, 2)} sub={weekSub} />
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

      <Card className="mt-3" title="Burns from fees" right={<span className="label">buybacks every {POLICY.collectEveryHours}h · fee burns as they come</span>} pad={false}>
        <div className="overflow-x-auto">
          <table className="w-full min-w-[640px] text-[14px]">
            <thead>
              <tr className="label text-left">
                <th className="px-5 py-2.5 font-normal">When</th>
                <th className="px-3 py-2.5 font-normal">Source</th>
                <th className="px-3 py-2.5 text-right font-normal">Fees</th>
                <th className="px-3 py-2.5 text-right font-normal">${TOKEN} burned</th>
                <th className="px-3 py-2.5 text-right font-normal">Avg price</th>
                <th className="px-3 py-2.5 text-right font-normal" title="Positions whose fees it burned">Positions</th>
                <th className="px-5 py-2.5 text-right font-normal">Tx</th>
              </tr>
            </thead>
            <tbody>
              {rows.slice(0, shown).map((b) => (
                <tr key={b.key} className="border-t border-line">
                  <td className="px-5 py-2.5" title={fmtDateTime(b.t)}>
                    {timeAgo(b.t, w.now)}
                  </td>
                  <td className="px-3 py-2.5 text-muted">{b.kind}</td>
                  <td className="num px-3 py-2.5 text-right">{b.usd === null ? '—' : fmtUsd(b.usd, { compact: false })}</td>
                  <td className="num px-3 py-2.5 text-right text-accent">{fmtNum(b.ratchet, 2)}</td>
                  <td className="num px-3 py-2.5 text-right">{b.price === null ? '—' : fmtPrice(b.price)}</td>
                  <td className="num px-3 py-2.5 text-right">{b.sources ?? '—'}</td>
                  <td className="px-5 py-2.5 text-right">
                    {b.tx ? (
                      <button className="font-mono text-[12px] text-muted hover:text-ink" onClick={() => copy(b.tx!, 'Transaction hash')}>
                        {shortAddr(b.tx)}
                      </button>
                    ) : (
                      <span className="text-dim">—</span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {shown < rows.length && (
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
