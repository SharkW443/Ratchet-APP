// The treasury's $RATCHET market making as a panel, like the dollar picks': what went in, what it is
// worth, its fees and burns, the opening's cost, and its latest steps with their transactions. Shown on
// the agent and prop AMM pages; its full page is /pool/ratchet.
import { Link } from 'react-router-dom'
import { getChain, type ChainId } from '../lib/chains'
import { rlpPrincipal, rlpVsHold } from '../lib/figures'
import { fmtNum, fmtPct, fmtUsd, shortAddr, timeAgo } from '../lib/format'
import type { RatchetLpView } from '../lib/world'
import { Card, ChainBadge, Signed, Tag } from './kit'

const fine = (x: number) => (Math.abs(x) < 1 ? `$${Math.abs(x).toFixed(3)}` : fmtUsd(x, { compact: false }))
const per = (x: number | null | undefined) => (x ? `$${x.toFixed(2)}` : '—')

export function RatchetLpPanel({ view, now }: { view: RatchetLpView & { chain?: string }; now: number }) {
  const p = view.position
  if (!p) return null
  const chain = (view.chain ?? 'robinhood') as ChainId
  const explorer = getChain(chain).explorer
  const active = p.status === 'active'
  const owed = active ? (p.owedUsd ?? 0) : 0
  const principal = rlpPrincipal(p)
  const vsHold = rlpVsHold(p)
  const entry = p.entryCostUsd ?? null
  const given = view.toBurnUsd ?? null
  const waitingEth = view.ethFeesWaitingUsd ?? (given === null ? null : Math.max(0, (view.feesEthUsd ?? 0) - given))
  const log = (p.log ?? []).slice(0, 4)
  // a one-sided range set next to the price waits there: not in range, and nothing to re-centre
  const beside = active && p.inRange === false && p.awaySince === null
  const rc = view.recentre
  const base = view.recentreMin ?? 30
  return (
    <Card
      title={`$RATCHET market making`}
      right={
        <span className="flex items-center gap-2">
          <ChainBadge chain={chain} short />
          <Tag tone={active ? (p.inRange ? 'up' : beside ? 'plain' : 'down') : 'plain'}>{active ? (p.inRange ? 'in range' : beside ? 'beside the price' : 'out of range') : 'closed'}</Tag>
        </span>
      }
      pad={false}
    >
      <p className="px-5 pt-4 text-[13px] leading-relaxed text-muted">
        The treasury provides both sides of $RATCHET's own launch pool on {getChain(chain).name} ({view.pool?.feePct ?? 3}% fee), in a range of about ±{view.widthPct ?? 30}% around the price, re-centred on one side without selling once the price leaves it: after {waitText(base)}, then {waitText(base * 4)} and {waitText(base * 12)} while the price keeps running, at most {view.recentresPerDay ?? 4} times in 24 hours. Every {view.collectHours ?? 4} hours it collects the fees: the $RATCHET half is burned at once, the ETH half is set aside for the next buyback. It has no stop loss; the owners can close it.{' '}
        <Link to="/pool/ratchet" className="text-ink underline underline-offset-2">
          Pool page →
        </Link>
      </p>
      <div className="mt-4 grid grid-cols-2 gap-px border-y border-line bg-line md:grid-cols-4">
        <Cell label={active ? 'Value now' : 'Came back'} value={fmtUsd(p.worthUsd - owed, { compact: false })} sub={`${fmtUsd(p.depositUsd, { compact: false })} put in ${timeAgo(p.openedAt, now)} ago`} />
        <Cell
          label="Principal"
          value={<Signed value={principal} f={fine} />}
          sub={`${fmtPct(principal / Math.max(1e-9, p.depositUsd), 2)} after ${fine(p.gasUsd)} of gas${entry !== null ? ` and the ${fine(entry)} opening buy` : ''}, fees aside`}
        />
        <Cell label="Fees earned" value={<span className="text-accent">{fine(p.feesUsd)}</span>} sub={active ? `${fine(owed)} still in the range` : 'all collected'} />
        <Cell label="$RATCHET burned" value={<span className="num">{fmtNum(p.burnedRatchet ?? view.burnedRatchet ?? 0, 0)}</span>} sub={given === null ? 'its ETH fees go to the buyback' : `ETH fees: ${given >= 0.0005 ? `${fine(given)} set aside` : 'none set aside yet'}${waitingEth ? `, ${fine(waitingEth)} waiting` : ''}`} />
      </div>
      <div className="grid gap-x-8 gap-y-2 px-5 py-4 text-[13px] md:grid-cols-2">
        <Row k="Range per million $RATCHET" v={active && p.loPerM && p.hiPerM ? `${per(p.loPerM)} – ${per(p.hiPerM)}${p.pricePerM ? ` (now ${per(p.pricePerM)})` : ''}` : '—'} />
        <Row k="Against holding the coins it bought" v={vsHold === null ? '—' : <Signed value={vsHold} f={fine} />} />
        <Row
          k="Opening buy of $RATCHET"
          v={
            entry === null ? (
              '—'
            ) : (
              <>
                {fine(entry)} ({(p.entryCostPct ?? 0).toFixed(2)}%)
                {p.entryCostNowUsd != null && Math.abs(p.entryCostNowUsd - entry) >= 0.005 ? ` · ${fine(p.entryCostNowUsd)} at today's price` : ''}
                {p.entryTx && (
                  <a className="ml-1.5 text-muted underline underline-offset-2" href={`${explorer}/tx/${p.entryTx}`} target="_blank" rel="noreferrer">
                    tx
                  </a>
                )}
              </>
            )
          }
        />
        <Row k="Gas · re-centred" v={`${fine(p.gasUsd)} · ${p.rebalances ?? 0}×${rc ? ` (${rc.last24h} of ${rc.perDay} in 24 h)` : ''}`} />
        {active && rc?.nextAt ? <Row k="Next re-centre" v={`${rc.why ?? 'waiting'} · from ${new Date(rc.nextAt).toISOString().slice(11, 16)} UTC`} /> : null}
      </div>
      {log.length > 0 && (
        <ul className="space-y-1.5 border-t border-line px-5 py-4 text-[12.5px] text-muted">
          {log.map((e, k) => (
            <li key={k}>
              <span className="text-dim">{timeAgo(e.t, now)} ago · </span>
              {e.text}
              {e.tx && (
                <a className="ml-1 underline underline-offset-2" href={`${explorer}/tx/${e.tx}`} target="_blank" rel="noreferrer">
                  {shortAddr(e.tx)}
                </a>
              )}
            </li>
          ))}
        </ul>
      )}
    </Card>
  )
}

/** A wait in minutes as words: "30 minutes", "2 hours". */
function waitText(min: number) {
  return min < 120 ? `${+min.toFixed(1)} minutes` : `${+(min / 60).toFixed(1)} hours`
}

function Cell({ label, value, sub }: { label: string; value: React.ReactNode; sub: string }) {
  return (
    <div className="bg-card px-5 py-4">
      <p className="label">{label}</p>
      <p className="mt-2 font-display text-[24px] leading-none">{value}</p>
      <p className="mt-2 text-[12px] text-muted">{sub}</p>
    </div>
  )
}

function Row({ k, v }: { k: string; v: React.ReactNode }) {
  return (
    <div className="flex items-baseline justify-between gap-4 border-b border-line pb-2">
      <span className="text-muted">{k}</span>
      <span className="num text-right text-ink">{v}</span>
    </div>
  )
}
