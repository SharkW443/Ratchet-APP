import { useEffect, useState, type ReactNode } from 'react'
import { Link } from 'react-router-dom'
import { APP_NAME, CHAIN_DESCRIPTION, CHAIN_NAME } from '../lib/config'
import { CREATION_FEE, FEE_RATE, MAX_ASSETS, MIN_ASSETS, PROTOCOL_SHARE, START_MCAP } from '../lib/engine'
import { fmtUsd } from '../lib/format'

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

function Facts({ rows }: { rows: [string, string][] }) {
  return (
    <dl className="mt-6 grid overflow-hidden rounded-2xl border border-line bg-line sm:grid-cols-2" style={{ gap: 1 }}>
      {rows.map(([k, v]) => (
        <div key={k} className="bg-bg px-4 py-3.5">
          <dt className="label">{k}</dt>
          <dd className="mt-1.5 font-serif text-[22px] leading-tight">{v}</dd>
        </div>
      ))}
    </dl>
  )
}

const protocolPct = PROTOCOL_SHARE * 100
const creatorPct = 100 - protocolPct
const feePct = FEE_RATE * 100

const SECTIONS: { id: string; title: string; body: ReactNode }[] = [
  {
    id: 'overview',
    title: 'Overview',
    body: (
      <>
        <P>
          A normal launch pairs a new token with one asset. A {APP_NAME} index opens against up to {MAX_ASSETS} assets at once, each in its own pool. Buyers come in through whichever asset they already hold, and every trade, in any of the pools, moves the same token.
        </P>
        <P>
          Each trade pays a {feePct}% fee. At launch the creator decides where most of that fee goes: to holders, to themselves, to burning supply or to deeper liquidity. After launch that choice is fixed. No one can change it, us included.
        </P>
        <Facts
          rows={[
            ['Supply', '1,000,000,000, fixed'],
            ['Pools per index', `${MIN_ASSETS} to ${MAX_ASSETS}, one per asset`],
            ['Trading fee', `${feePct}% of every trade`],
            ['Fee split', 'Set by the creator, locked at launch'],
            ['Liquidity', 'Locked for good, no withdraw function'],
            ['Token contract', 'No owner, no minting, no upgrades'],
          ]}
        />
      </>
    ),
  },
  {
    id: 'index',
    title: 'What an index is',
    body: (
      <>
        <P>
          An index is one token with several markets. When you create it you choose the assets it pairs with, for example HYPE, kHYPE and KNTQ, and what share of the supply each pool gets. Each pool is an ordinary constant-product pool, so wallets, explorers and aggregators can read it without any special support.
        </P>
        <P>
          The assets that build up in those pools are the index’s <B>treasury</B>. As people buy, each pool fills with its own asset, so the pools together show how much of each asset stands behind the token.
        </P>
      </>
    ),
  },
  {
    id: 'multipools',
    title: 'Why several pools',
    body: (
      <List
        items={[
          <>
            <B>For holders:</B> fees arrive as a basket of real assets, not as more of the same token.
          </>,
          <>
            <B>For the paired assets:</B> every index is a new market and a new source of demand for each asset it lists.
          </>,
          <>
            <B>For creators:</B> one launch reaches several communities at once, and the creator earns from every trade in every pool.
          </>,
          <>
            <B>For traders:</B> arbitrage keeps the pools in line, so the token has one price however you enter.
          </>,
        ]}
      />
    ),
  },
  {
    id: 'lifecycle',
    title: 'Launch lifecycle',
    body: (
      <>
        <P>Creating an index is a single transaction. It either completes in full or nothing happens.</P>
        <List
          items={[
            `Pick ${MIN_ASSETS} to ${MAX_ASSETS} assets and the share of supply each pool gets.`,
            'Choose how the creator side of the fee is split.',
            'Set the name, ticker, picture and description.',
            'Optionally buy some of your own token in the same transaction.',
            `Launch. A flat creation fee of ${CREATION_FEE.amount} ${CREATION_FEE.asset} is charged.`,
          ]}
        />
      </>
    ),
  },
  {
    id: 'allocation',
    title: 'Allocation and opening price',
    body: (
      <>
        <P>
          There is no team allocation and no presale. The whole supply goes into the pools by the weights you chose. Every pool opens at the same valuation, {fmtUsd(START_MCAP)}, expressed in its own asset, so the token starts with one price everywhere.
        </P>
        <P>Liquidity opens one-sided: the pools hold only the token until the first buyers bring their assets in. That is why the price can never fall below where it opened.</P>
      </>
    ),
  },
  {
    id: 'creator-buy',
    title: 'Creator buy',
    body: (
      <P>
        The creator can buy their own token inside the launch transaction, before anyone else can trade. It is optional, has no cap and no special terms: it pays the same {feePct}% fee as everyone. For each pool the creator sets a minimum number of tokens to receive; if any minimum isn’t met, the whole launch is cancelled.
      </P>
    ),
  },
  {
    id: 'fees',
    title: 'Fees',
    body: (
      <>
        <P>
          Every buy and sell pays {feePct}%. {protocolPct}% of each fee goes to the protocol, paid in the pool’s own asset. The remaining {creatorPct}% follows the creator’s split across four destinations, which must add up to 100%:
        </P>
        <List items={[<><B>Holders</B>, paid pro rata in the asset of the pool that traded.</>, <><B>Creator</B>, sent to the creator’s wallet.</>, <><B>Burn</B>, used to buy the token back and destroy it.</>, <><B>Liquidity</B>, added below the price and locked.</>]} />
        <P>The default is 80% holders and 20% creator. Worked example for a $1,000 buy with the default split:</P>
        <div className="mt-4 overflow-x-auto">
          <table className="w-full min-w-[360px] text-sm">
            <tbody className="divide-y divide-line">
              {(
                [
                  ['Trading fee', '$10.00'],
                  [`Protocol (${protocolPct}%)`, '$3.00'],
                  [`Holders (80% of ${creatorPct}%)`, '$5.60'],
                  [`Creator (20% of ${creatorPct}%)`, '$1.40'],
                ] as [string, string][]
              ).map(([k, v]) => (
                <tr key={k}>
                  <td className="py-2.5 text-muted">{k}</td>
                  <td className="py-2.5 text-right font-mono num">{v}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </>
    ),
  },
  {
    id: 'rewards',
    title: 'Holder rewards',
    body: (
      <List
        items={[
          'Rewards are paid per pool, in that pool’s own asset: a trade through the HYPE pool pays holders in HYPE.',
          'Your share is proportional to your balance at the moment of each trade.',
          'There is nothing to stake. Holding is enough.',
          'One claim collects every asset at once, and unclaimed rewards never expire.',
        ]}
      />
    ),
  },
  {
    id: 'burn',
    title: 'Burn and liquidity',
    body: (
      <>
        <P>
          The <B>burn</B> share buys the token on every trade and destroys it, so supply only goes down. Because the pools’ assets stay while the supply shrinks, the lowest price the token can ever reach, its floor, rises with every burn. This one-way click is where {APP_NAME} gets its name.
        </P>
        <P>
          The <B>liquidity</B> share builds up and is added back to the pools below the current price, then locked permanently. It deepens the market for everyone and can never be pulled.
        </P>
      </>
    ),
  },
  {
    id: 'owner',
    title: 'Owner powers',
    body: (
      <>
        <P>The protocol owner can only change things that affect future launches:</P>
        <List
          items={[
            'Pause new launches.',
            'Add or remove assets that new indexes can pair with.',
            `Set the protocol share for new launches, up to a hard cap of 50%.`,
            'Set the creation fee and where protocol fees are sent.',
            'Upgrade the launcher contract.',
          ]}
        />
        <P>The owner cannot pause trading, change an existing index’s fee split, redirect anyone’s fees, touch locked liquidity or mint tokens.</P>
      </>
    ),
  },
  {
    id: 'safety',
    title: 'Safety and guarantees',
    body: (
      <List
        items={[
          'Token contracts have no owner, no mint function and no upgrade path.',
          'Pool liquidity is held by a locker with no withdraw function.',
          'Fee splits are written at launch and cannot be edited.',
          `Everything runs on ${CHAIN_NAME}, ${CHAIN_DESCRIPTION}, and can be checked on its block explorer.`,
        ]}
      />
    ),
  },
  {
    id: 'risks',
    title: 'Risks',
    body: (
      <>
        <List
          items={[
            'Anyone can launch an index, and names and pictures are not verified. Check the contract address.',
            'Thin pools move fast. A small trade can move the price a lot.',
            'Each paired asset carries its own risks; if one falls, so does that part of the treasury.',
            'Smart contracts can have bugs, even audited ones.',
            'Failed transactions still cost gas.',
          ]}
        />
        <P>Nothing on this page is financial advice.</P>
      </>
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

  return (
    <div className="pt-4">
      <p className="text-[13px] text-muted">
        Built on top of <span className="text-ink">{CHAIN_NAME}</span>
      </p>
      <h1 className="mt-3 text-[34px] font-semibold tracking-tight sm:text-[40px]">How {APP_NAME} works</h1>
      <p className="mt-3 max-w-[440px] leading-relaxed text-muted">
        {APP_NAME} lets anyone launch an index: one token traded against several assets at once, where every trade pays the people who hold it. This page explains each moving part in plain terms.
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
          <div className="rounded-2xl border border-line bg-card p-6 text-center">
            <p className="text-[20px] font-semibold">Ready to build one?</p>
            <Link to="/build" className="btn btn-primary mt-4">
              Create your index
            </Link>
          </div>
        </div>
      </div>
    </div>
  )
}
