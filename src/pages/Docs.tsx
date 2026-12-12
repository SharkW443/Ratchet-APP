import { useEffect, useState, type ReactNode } from 'react'
import { Link, useLocation } from 'react-router-dom'
import { APP_NAME, LAUNCH_VENUE, RATCHET_ADDRESS, TOKEN } from '../lib/config'
import { CHAINS } from '../lib/chains'
import { fmtUsd } from '../lib/format'
import { FACTORS, GATES, POLICY, upOnlyTopPct } from '../lib/policy'

const P = ({ children }: { children: ReactNode }) => <p className="mt-4 leading-relaxed text-muted">{children}</p>
const B = ({ children }: { children: ReactNode }) => <strong className="font-semibold text-ink">{children}</strong>

function List({ items }: { items: ReactNode[] }) {
  return (
    <ul className="mt-4 space-y-2 text-muted">
      {items.map((it, i) => (
        <li key={i} className="flex gap-3 leading-relaxed">
          <span className="mt-[9px] h-1.5 w-1.5 shrink-0 rounded-full bg-accent" />
          <span>{it}</span>
        </li>
      ))}
    </ul>
  )
}

/** Plain definitions: a term, then a sentence or two. */
function Words({ rows }: { rows: [string, string][] }) {
  return (
    <dl className="mt-4 grid gap-px overflow-hidden rounded-2xl border border-line bg-line">
      {rows.map(([k, v]) => (
        <div key={k} className="bg-bg px-4 py-3.5 sm:grid sm:grid-cols-[180px_1fr] sm:gap-6">
          <dt className="font-medium text-ink">{k}</dt>
          <dd className="mt-1 text-[15px] leading-relaxed text-muted sm:mt-0">{v}</dd>
        </div>
      ))}
    </dl>
  )
}

function Facts({ rows }: { rows: [string, string][] }) {
  return (
    <dl className="mt-6 grid overflow-hidden rounded-2xl border border-line bg-line sm:grid-cols-2" style={{ gap: 1 }}>
      {rows.map(([k, v]) => (
        <div key={k} className="bg-bg px-4 py-3.5">
          <dt className="label">{k}</dt>
          <dd className="mt-1.5 font-display text-[22px] leading-tight">{v}</dd>
        </div>
      ))}
    </dl>
  )
}

const chainNames = CHAINS.map((c) => c.name).join(' and ')

// Worked example of an up-only range, computed from the live rulebook.
const example = (() => {
  const vol = 1
  const top = 1 + upOnlyTopPct(vol) / 100
  const lo0 = 1 + POLICY.upOnlyStartPct / 100
  const n = POLICY.upOnlyRungs
  const edges = Array.from({ length: n + 1 }, (_, i) => lo0 * (top / lo0) ** (i / n))
  const tokens = (1 - POLICY.feeTier) / 1 // per $1 at an entry price of 1
  const proceeds = edges.slice(0, n).reduce((s, lo, i) => s + (tokens / n) * Math.sqrt(lo * edges[i + 1]), 0)
  return { topPct: Math.round((top - 1) * 100), edges, returnPct: Math.round((proceeds - 1) * 100) }
})()

const SECTIONS: { id: string; title: string; body: ReactNode }[] = [
  {
    id: 'short',
    title: 'The short version',
    body: (
      <>
        <P>
          {APP_NAME} is an AI agent with its own treasury. It puts that money into trading pools on {chainNames}, earns a share of the fees traders pay, and uses all of those fees to buy <B>${TOKEN}</B> and burn it. Everything it does is on the blockchain and shown on this site.
        </P>
        <P>Words used on this site:</P>
        <Words
          rows={[
            ['Trading pool', 'A pot of two tokens that people swap against. Whoever adds money to it earns a share of every swap’s fee.'],
            ['Liquidity', 'The money in a pool. More of it means smoother trading.'],
            ['Position', 'One deposit the agent made into one pool.'],
            ['Price range', 'A deposit only works while the price stays between two levels. A narrow range earns more fees but has to be moved more often.'],
            ['Holding', 'Just keeping the two tokens instead of putting them in a pool. The agent checks that it does better than that.'],
            ['Burn', 'Sending tokens to an address nobody controls, so they can never be used again.'],
            ['Treasury', 'The agent’s own wallet on each chain. It never holds anyone else’s money.'],
            ['Gas', 'The small fee every blockchain transaction pays to the network.'],
            ['Prop AMM', 'Ratchet’s own trading desk. Phase 1: agent-managed own liquidity in plain pools. Phase 2: a pool where Ratchet sets the price itself, from the live market price, instead of a formula setting it.'],
            ['Spread', 'The gap between the price it buys at and the price it sells at. That gap is what it earns on each trade.'],
            ['Arbitrage', 'Trading a pool whose price has drifted from the market back to the right price, and keeping the difference.'],
            ['Market making', `Keeping both coins of a pool in a range around the price so that buyers and sellers always find a price. The treasury does this in ${TOKEN}’s own pool, and the fees go to the burn.`],
          ]}
        />
        <P>The rest of this page explains each part in detail.</P>
      </>
    ),
  },
  {
    id: 'overview',
    title: 'Overview',
    body: (
      <>
        <P>
          {APP_NAME} is an agentic market-making solution: an AI agent that runs on {chainNames}. It checks every new token pool, puts treasury money into the tokens that pass and into established pools that earned more than just holding, looks after those positions and takes the money out when a pool stops being worth it. The fees it earns buy back and burn ${TOKEN}, which shrinks the supply for every holder.
        </P>
        <P>
          Every trading fee those positions earn is used to buy back <B>${TOKEN}</B> and burn it. Revenue comes from trading volume in the pools, not from launching tokens: the agent never deploys tokens of its own besides ${TOKEN}. Visitors can launch index tokens on the index launchpad, below.
        </P>
        <Facts
          rows={[
            ['Chains', chainNames],
            ['Pools', CHAINS.map((c) => c.dex).filter((x, i, a) => a.indexOf(x) === i).join(' and ')],
            ['Capital', 'Protocol treasury, never user deposits'],
            ['Fees go to', `Buying back and burning $${TOKEN}`],
            ['Fee tier', `${POLICY.feeTier * 100}% pools`],
            [`$${TOKEN} launch`, LAUNCH_VENUE],
          ]}
        />
      </>
    ),
  },
  {
    id: 'discovery',
    title: 'Finding new tokens',
    body: (
      <>
        <P>
          The agent runs on two chains, Robinhood Chain and Elysium, with one process and one treasury wallet per chain. On each it reads the Uniswap v4 PoolManager directly: every <B>Initialize</B> (a new pool), every <B>Swap</B> and every <B>ModifyLiquidity</B>. It sees a new pool in the block it is created, before it shows up on any screener, and it rebuilds each pool’s liquidity from its events, so a liquidity pull is caught the moment it happens. It trades hookless pools against the chain’s gas coin: TOKEN/ETH at 1% on Robinhood Chain, TOKEN/HYPE at 0.5% and 1% on Elysium. The agent’s screening skips pools run by a launchpad hook; the treasury’s own market making in the QHooks ${TOKEN} pool is the exception, and it is described under the Prop AMM below.
        </P>
        <P>
          A pool is then watched for {POLICY.observeMinutes} minutes of trading before it is scored. It needs at least {fmtUsd(POLICY.minLiquidityUsd)} of exit liquidity, counted as twice the ETH or HYPE actually in the pool, so launch supply parked above the price does not count. Launch-stage tokens are scored as soon as that window closes, which is what makes the up-only range below possible.
        </P>
      </>
    ),
  },
  {
    id: 'gates',
    title: 'Safety gates',
    body: (
      <>
        <P>Before any scoring, a token has to pass all six checks. One failure is enough to skip it, however good its numbers look. Everything is read from the chain or simulated on its current state: the bytecode, the owner, the launch liquidity NFT and who holds it, and a real buy followed by a sell through the Universal Router.</P>
        <List
          items={GATES.map((g) => (
            <>
              <B>{g.label}.</B> {g.why}
            </>
          ))}
        />
      </>
    ),
  },
  {
    id: 'score',
    title: 'The score',
    body: (
      <>
        <P>
          Tokens that pass the gates get a score from 0 to 100: factors scored 0 to 100, weighted and summed. Attention on X is not measured until the X feed is connected; until then its weight is spread over the others. The agent enters at <B>{POLICY.enterScore}</B> or above, rescores every open position every 30 minutes, and exits below <B>{POLICY.exitScore}</B>. Before any entry, Claude reviews the candidate and can veto it, for example a token impersonating a real company or numbers that look manipulated. It cannot loosen a rule.
        </P>
        <List
          items={FACTORS.map((f) => (
            <>
              <B>
                {f.label}, {f.weight}%.
              </B>{' '}
              {f.reads}.
            </>
          ))}
        />
      </>
    ),
  },
  {
    id: 'strategies',
    title: 'Two ways in',
    body: (
      <>
        <P>Once a token qualifies, the agent decides where and how to provide liquidity.</P>
        <h3 className="mt-6 text-[18px] font-semibold">Two-sided range in the existing pool</h3>
        <P>
          For pools past their launch window. A two-sided range in the token’s main pool, as wide as {POLICY.rangeVolMultiple}× its daily volatility on each side ({Math.round(POLICY.rangeMin * 100)}% to {Math.round(POLICY.rangeMax * 100)}%). It earns its share of every trade while the price is inside the range.
        </P>
        <h3 className="mt-6 text-[18px] font-semibold">Up-only range at launch</h3>
        <P>
          For a token caught in its first {POLICY.upOnlyMaxAgeH} hours with a score of {POLICY.upOnlyMinScore}+, the agent buys a small amount of supply ({Math.round((POLICY.upOnlySizePct / POLICY.maxPositionPct) * 100)}% of the per-position cap, cut down until the buy moves the price by less than {POLICY.upOnlyMaxImpactPct}%). It places those tokens single-sided in a range starting just above the price. Below the range the position just holds tokens; as the price climbs through it, the pool sells them into ETH and pays fees on every trade.
        </P>
        <P>
          A plain range has a catch: if the price comes back down, the pool buys the tokens back and the gain disappears. So the agent splits the range into <B>{POLICY.upOnlyRungs} rungs</B> and withdraws each one as soon as the price clears it, locking in that rung’s proceeds. The top of the range is set by volatility, between +{POLICY.upOnlyTopMinPct}% and +{POLICY.upOnlyTopMaxPct}%.
        </P>
        <Facts
          rows={[
            ['Example', 'Daily volatility 100%, entry price 1.00'],
            ['Range', `+${POLICY.upOnlyStartPct}% to +${example.topPct}%`],
            ['Rung edges', example.edges.map((e) => e.toFixed(2)).join(' · ')],
            ['Full fill returns', `+${example.returnPct}% on the buy, plus fees`],
          ]}
        />
        <P>
          If the price never gets there, the position is closed by the same rules as any other: the stop loss, a score drop, a rug signal, or no new rung reached within {POLICY.upOnlyTimeoutH} hours.
        </P>
      </>
    ),
  },
  {
    id: 'sizing',
    title: 'Sizing and limits',
    body: (
      <List
        items={[
          <>
            <B>Hard caps:</B> a fixed dollar cap per position and on everything deployed, set by the operator and shown on the Agent page. The agent cannot raise them.
          </>,
          <>
            <B>Per position:</B> {Math.round((POLICY.minPositionPct / POLICY.maxPositionPct) * 100)}% of the per-position cap at a score of {POLICY.enterScore}, scaling to the full cap at 90 and above. Up-only launch buys are smaller.
          </>,
          <>
            <B>Reserve:</B> {POLICY.reservePct}% always stays idle.
          </>,
          <>
            <B>Positions:</B> at most {POLICY.maxPositions} open at once. When every slot is taken, a qualifying token is logged and skipped.
          </>,
        ]}
      />
    ),
  },
  {
    id: 'ranges',
    title: 'Managing ranges',
    body: (
      <>
        <P>
          When the price leaves a two-sided range, what happens depends on the direction. Above the range the position has sold all its tokens. If the price holds there for {POLICY.rebalanceAfterMinutes / 60} hours, the agent re-centres on the new price so it keeps earning while the token trends up.
        </P>
        <P>
          Below the range the position holds only the token. Re-centring there would sell low into a falling market, and repeated re-centring in a choppy market is how LPs lose money. So the agent waits: if the price recovers, the position is back in range; if it stays below for {POLICY.belowRangeExitHours} hours, the agent exits.
        </P>
      </>
    ),
  },
  {
    id: 'exits',
    title: 'Exits',
    body: (
      <List
        items={[
          <>
            <B>Rug signal:</B> launch liquidity pulled from the pool, or the price {POLICY.rugDropPct}% under entry. Exits immediately.
          </>,
          <>
            <B>Stop loss:</B> the position, plus anything already taken out of it, is worth less than {100 - POLICY.stopLossPct}% of what went in.
          </>,
          <>
            <B>Score:</B> falls under {POLICY.exitScore} at a rescore.
          </>,
          <>
            <B>Volume:</B> 24h volume under {fmtUsd(POLICY.minVolume24h)} after the first day.
          </>,
          <>
            <B>Below range:</B> {POLICY.belowRangeExitHours} hours below a two-sided range.
          </>,
          <>
            <B>Yield floor:</B> after two days, a fee yield under {POLICY.minFeeAprPct}% a year at current volume. Most new tokens trade less each day; this moves the capital to pools that still trade.
          </>,
          <>
            <B>Up-only:</B> all rungs filled (the good exit), or no new rung within {POLICY.upOnlyTimeoutH} hours.
          </>,
        ]}
      />
    ),
  },
  {
    id: 'burn',
    title: `Fees, buybacks and the burn`,
    body: (
      <>
        <P>
          Every {POLICY.collectEveryHours} hours the agent collects the fees from its open positions; fees paid in the token are sold for ETH. The ETH buys ${TOKEN} in its pool, and the router sends it straight to the burn address in the same transaction. Each buyback is in the burn log with its transaction. Until ${TOKEN}’s address is configured, fees wait in a fee vault that is kept apart from the principal and shown on the dashboard; the first buyback spends all of it. ${TOKEN} trades on Robinhood Chain, so fees earned on Elysium (in HYPE) wait in Elysium’s vault until they are bridged to Robinhood Chain through Relay; each transfer is logged, and they burn with the next buyback there.
        </P>
        <P>
          What waits to be burned is burned automatically. Once the total waiting on both chains, the figure on the home page, passes $3, the treasury collects every fee worth at least $0.25 and burns all of it in one buyback, at most once an hour. Elysium’s part crosses the bridge first, once its vault holds $1, and is booked on Robinhood Chain only after Relay and both chains confirm the payment. The same safety limits apply as to every buyback: no buying while the price is more than 10% above its recent median (a burn refused that way for six hours in a row goes ahead), a cap on how far one buyback moves the price, and a minimum it must get back. Amounts too small to move without the gas costing too large a share, and any part a burn could not move, wait for the next one; such a part does not start another burn on its own until new fees have grown it.
        </P>
        <P>
          The treasury’s market making in ${TOKEN}’s own pool pays the burn too: the ${TOKEN} half of its fees is sent to the burn address the moment they are collected, and the ETH half is set aside in the vault for the next buyback.
        </P>
        <P>
          The Prop AMM’s profit joins the same vault. Every hour, whatever it has newly made after gas goes to the burn: the treasury sets that much aside, and the coins the Prop AMM trades with stay in place as its capital. Profit counts the cautious way, the smaller of what its trades made over the fair price and how far it is ahead of simply holding its coins, so a gain from the price alone never counts and a loss is never paid out.
        </P>
        <P>
          Fees never go back into the treasury and none go to the team. The principal stays in the treasury and keeps working; what it earns is spent entirely on ${TOKEN}.
        </P>
      </>
    ),
  },
  {
    id: 'token',
    title: `$${TOKEN}`,
    body: (
      <>
        <P>
          ${TOKEN} launched on <B>{LAUNCH_VENUE}</B>, on Robinhood Chain. The only contract is <span className="break-all font-mono text-ink">{RATCHET_ADDRESS}</span>; any other ${TOKEN} is not ours.
        </P>
        <P>
          ${TOKEN}’s supply only goes down. The buy pressure from buybacks follows the trading volume in the agent’s pools. More volume means more fees, and more fees mean more ${TOKEN} burned. That is a mechanism, not a promise: volume can fall, and the price of ${TOKEN} is set by the market.
        </P>
      </>
    ),
  },
  {
    id: 'indexes',
    title: 'Index launchpad',
    body: (
      <>
        <P>
          On the Indexes page anyone can launch an index token from their own wallet: 2 to 5 reviewed assets, each at least 5% of the index, and a starting dollar value for the fixed supply of 1 billion tokens. Each asset gets its own Uniswap v4 pool. The pool holds that asset’s share of the tokens, from the launch price up. That liquidity is locked forever, and the token has no owner and no mint. The launchpad contracts have not had an external audit yet. Launch and trade only what you can afford to lose.
        </P>
        <P>
          The launchpad is the hook of every index pool. It takes 1% of every trade, in the asset. 30% goes to the Ratchet treasury for ${TOKEN} buybacks; the creator chose at launch how the rest splits between holders and themselves. Holders earn in proportion to what they hold and claim on the index page.
        </P>
        <P>
          An index token is not a fund. Nobody rebalances it, and it gives no claim on the assets in its pools. Each pool prices it on its own, and a pool pays out only the assets buyers paid into it. The launchpad is tested against the real Uniswap v4 on both chains and opens on each chain once it is deployed there.
        </P>
      </>
    ),
  },
  {
    id: 'propamm',
    title: 'Prop AMM and pool arbitrage',
    body: (
      <>
        <P>
          Besides putting money into other pools, {APP_NAME} runs its own small trading desk, in two phases, with small amounts while it proves itself.
        </P>
        <List
          items={[
            <>
              <B>Phase 1: agent-managed own liquidity.</B> The agent holds its own ranges in plain Uniswap pools with no hook on Robinhood Chain, starting with USDG/PLTR (and USDG/ANT on paper). Nothing opens until an owner approves that exact pool, capital and range. Then the agent manages it by itself: it collects fees at $2 (or once a week) and turns them into ETH for the burn, pauses after 24 hours out of range, goes back in after 24 hours only if the pool’s real volume and a cost check pass, and closes at −15% of the dollars put in or −5% against holding the coins. At most 25% of the treasury goes into one pool, 1% of that pool’s liquidity in range, 40% into stock tokens and 50% into Phase 1 as a whole for its first 14 days. The positions it holds on paper follow the same rules on the real pools and send nothing.
            </>,
            <>
              <B>Phase 2, next: the prop AMM hook.</B> On Robinhood Chain, a Uniswap v4 pool where {APP_NAME} is the only market maker: a hook fills every swap at the buy or sell price the agent posted, Binance’s live price plus a small gap, the spread. A posted price expires after 60 seconds. The hook is deployed and owned by a 2-of-3 multisig, its code unchanged, and is ready to quote again when routers can send it flow. It is standing by: on 12 Dec 2026 the multisig switched its operator off and moved its coins back to the treasury, so it holds $0 until then.
            </>,
            <>
              <B>Market making in ${TOKEN}’s own pool.</B> On Robinhood Chain the treasury keeps ETH and ${TOKEN} in a range of about ±30% around the price in the QHooks WETH/${TOKEN} pool, which charges a 3% fee. When the price leaves the range for a while, the agent moves the range back around it on one side, with the coin it already holds, so it never sells ${TOKEN} to do it. Every 4 hours it collects the fees: the ${TOKEN} is burned at once and the ETH is set aside for the buyback. There is no stop-loss; the owners can close it at any time. The live figures are on the <Link to="/pool/ratchet" className="text-ink underline underline-offset-4">${TOKEN} pool page</Link>.
            </>,
            <>
              <B>Elysium: fixing prices that drift.</B> Swaps in the public HYPE and USDC pool sometimes leave its price off the market for a few seconds. The agent trades the pool back to the right price and keeps the difference. It only trades when the difference beats the pool fee and the network cost, at most $25 at a time.
            </>,
            <>
              <B>Hard limits.</B> Each one stops by itself after a small loss in a day (about $1 to $1.50 at today’s sizes), when it has no fresh market price, and when the chain’s price and Binance’s disagree too much. Only the multisig that owns the hook can take money out of it, and two of its three owners must approve.
            </>,
          ]}
        />
        <P>
          Its profit after gas goes to the ${TOKEN} burn every hour; the money it trades with stays in place, and the multisig can take it back at any time. Every trade is compared with simply holding the coins, and the live figures are on the <Link to="/propamm" className="text-ink underline underline-offset-4">Prop AMM page</Link>.
        </P>
      </>
    ),
  },
  {
    id: 'architecture',
    title: 'How the agent runs',
    body: (
      <>
        <P>
          Two layers. Hard rules (the gates, caps, sizes, stop losses) are plain code that the agent cannot override. Every transaction is simulated on current chain state right before it is signed, and a step that would revert is never sent. Above the rules, Claude reviews each entry: it can veto one and writes the thesis shown on the position, but it cannot loosen a rule or move funds itself.
        </P>
        <P>
          The agent runs in paper mode or live. In paper mode it reads the chain and decides exactly as in live mode, but trades are simulated on current chain state and nothing is sent; the status bar at the top of every page says which mode is on. The dashboard’s <Link to="/agent" className="text-ink underline underline-offset-4">Ask the agent</Link> chat uses Claude with read-only tools over the same data you see. It can explain any decision but cannot move funds. Posting decisions to X comes next.
        </P>
        <P>
          The contracts Ratchet runs, the index launchers and the Prop AMM hooks, are owned by a multisig, not by the agent’s wallet: two of three people must approve any change to them, such as new limits, new index terms or taking money out of a hook. Proposals and approvals are public on the <Link to="/safe" className="text-ink underline underline-offset-4">Multisig page</Link>.
        </P>
      </>
    ),
  },
  {
    id: 'borrowing',
    title: 'Borrowing (later)',
    body: (
      <P>
        A later addition, not part of the core: borrowing against ${TOKEN} or against the agent’s LP positions, so the treasury can do more with the same capital. The design will be published before anything ships.
      </P>
    ),
  },
  {
    id: 'roadmap',
    title: 'Roadmap',
    body: (
      <>
        <P>
          What comes next, in order. Nothing here is live yet, and each step starts on paper: it runs on real pool data with no money until the numbers hold up, and goes live only with small sizes and the owners’ approval.
        </P>
        <List
          items={[
            <>
              <B>Phase 2: the prop AMM hook on Robinhood Chain.</B> The hook is deployed and owned by the 2-of-3 multisig. It starts quoting again when routers can send it flow.
            </>,
            <>
              <B>Solana.</B> A third chain for the agent. First a read-only indexer and paper agents on Meteora DLMM pools: the major pairs, and seasoned memecoin pools that pass strict filters (at least a week old, real volume, deep liquidity, the same safety gates as on the other chains). New launches stay out, since most of them die within two weeks. Live positions follow only if the paper results beat their costs with a 10x lower volume, with small caps and the owners’ approval. Fees earned on Solana go to the ${TOKEN} buyback and burn like the rest.
            </>,
            <>
              <B>A prop AMM on Solana, later.</B> Quoting through a venue that aggregators already route, after a paper test of its prices against real swaps. Major pairs only, never memecoins.
            </>,
            <>
              <B>Holder rewards beyond the burn.</B> Planned, not live. The design will be published before anything ships.
            </>,
            <>
              <B>Borrowing.</B> Later, as described above.
            </>,
          ]}
        />
      </>
    ),
  },
  {
    id: 'risks',
    title: 'Risks',
    body: (
      <List
        items={[
          <>
            <B>New tokens are volatile.</B> Positions can lose a large part of their value quickly, and some tokens are scams that pass every check.
          </>,
          <>
            <B>Impermanent loss.</B> A two-sided range ends up holding more of whichever side fell. Fees offset this, not always fully.
          </>,
          <>
            <B>Smart contracts and keys.</B> Uniswap and the tokens can have bugs. The treasury is a hot wallet run by the agent’s server; the caps limit what is at stake. The contracts Ratchet runs answer to a two-of-three multisig, not to that wallet.
          </>,
          <>
            <B>The agent can be wrong.</B> The rules limit how much any single mistake costs; they do not prevent mistakes.
          </>,
          <>
            <B>Not financial advice.</B> Positions and burns are shown as they happen, including the bad ones. Past fees say nothing certain about future ones.
          </>,
        ]}
      />
    ),
  },
]

export function Docs() {
  const [active, setActive] = useState(SECTIONS[0].id)
  useEffect(() => {
    const docsSpy = new IntersectionObserver(
      (entries) => {
        const vis = entries.filter((e) => e.isIntersecting).sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top)
        if (vis[0]) setActive(vis[0].target.id)
      },
      { rootMargin: '-10% 0px -70% 0px' },
    )
    SECTIONS.forEach((s) => {
      const el = document.getElementById(s.id)
      if (el) docsSpy.observe(el)
    })
    return () => docsSpy.disconnect()
  }, [])
  const go = (id: string) => document.getElementById(id)?.scrollIntoView({ behavior: 'smooth', block: 'start' })
  // A link such as /docs?s=propamm opens the page at that section.
  const { search } = useLocation()
  useEffect(() => {
    const id = new URLSearchParams(search).get('s')
    if (id && SECTIONS.some((s) => s.id === id)) requestAnimationFrame(() => document.getElementById(id)?.scrollIntoView({ block: 'start' }))
  }, [search])

  return (
    <div className="pt-4">
      <p className="text-[13px] text-muted">
        Live on <span className="text-ink">{chainNames}</span>
      </p>
      <h1 className="mt-3 text-[34px] font-semibold tracking-tight sm:text-[40px]">How {APP_NAME} works</h1>
      <p className="mt-3 max-w-[520px] leading-relaxed text-muted">
        An AI agent puts its own money into trading pools, and the fees it earns buy back and burn ${TOKEN}. Start with the short version; the rest explains every rule it follows, with the same numbers it runs on.
      </p>

      <div className="mt-12 grid gap-10 lg:grid-cols-[200px_minmax(0,1fr)]">
        <nav aria-label="On this page" className="lg:sticky lg:top-6 lg:self-start">
          <p className="label mb-3">On this page</p>
          <ul className="scrollbar-none -mx-1 flex gap-1 overflow-x-auto lg:mx-0 lg:block lg:space-y-0.5">
            {SECTIONS.map((s) => (
              <li key={s.id} className="shrink-0">
                <button onClick={() => go(s.id)} className={`min-h-[34px] w-full whitespace-nowrap rounded-full px-3 text-left text-[14px] transition-colors ${active === s.id ? 'bg-card-2 font-medium text-ink' : 'text-muted hover:text-ink'}`}>
                  {s.title}
                </button>
              </li>
            ))}
          </ul>
        </nav>
        <div className="max-w-[680px]">
          {SECTIONS.map((s) => (
            <section key={s.id} id={s.id} className="mb-14 scroll-mt-6">
              <h2 className="border-b border-line pb-3 text-[28px] font-semibold tracking-tight">{s.title}</h2>
              {s.body}
            </section>
          ))}
          <div className="panel p-6 text-center">
            <p className="text-[20px] font-semibold">See it work</p>
            <Link to="/agent" className="btn btn-primary mt-4">
              Open the agent
            </Link>
          </div>
        </div>
      </div>
    </div>
  )
}
