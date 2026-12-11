// The pool finder for one chain (CHAIN), run by the web server (server/hub.ts) beside that chain's
// agent but in its own process: it reads a lot of swap logs and replays strategies, and neither
// should slow the agents' trading. It holds no keys and sends no transactions.
import { isAddress } from 'viem'
import { CONFIG } from '../agent/config.ts'
import { parseIndexKey } from '../../src/lib/indexKey.ts'
import { firstLauncher, readDeployed } from '../indexes/deployed.ts'
import { IndexService } from '../indexes/service.ts'
import { Fleet } from './fleet.ts'
import { PropScouts } from './propscout.ts'
import { loadFair } from '../propamm/flow.ts'
import { PoolService } from './service.ts'

type Msg = { type: 'query'; id: number; op: string; args?: Record<string, unknown> } | { type: 'shutdown' }

const svc = new PoolService()
let idx = new IndexService(svc)
/** The first launcher, once a newer one is live: its indexes still trade and pay out, so the site
 *  keeps them (keys v1-0, v1-1, …). New indexes launch on the newer one only. */
let first: IndexService | null = null
const fleet = new Fleet(svc)
/** Which pairs the prop AMM should quote next (paper replays; docs/PROPAMM.md). */
const scouts = new PropScouts({
  rows: () => svc.dir.list().rows,
  meta: (id) => svc.dir.meta(id),
  usd: (a) => svc.dir.usd(a),
  history: (m, days) => svc.hist.get(m, days),
  verified: (a) => svc.verified(a),
  outside: loadFair,
})
const str = (v: unknown, max = 80) => (typeof v === 'string' ? v.slice(0, max) : '')
const num = (v: unknown, d: number) => (Number.isFinite(Number(v)) && v !== '' && v !== undefined && v !== null ? Number(v) : d)

async function answer(op: string, a: Record<string, unknown>): Promise<unknown> {
  switch (op) {
    case 'status':
      return svc.status()
    case 'tokens':
      return svc.tokens(str(a.q), Math.min(200, num(a.limit, 50)))
    case 'search':
      return svc.search(str(a.a), str(a.b), Math.min(200, num(a.limit, 60)), { all: a.all === '1', risky: a.risky === '1' })
    case 'pool':
      return svc.pool(str(a.id, 66))
    case 'candles':
      return svc.candles(str(a.id, 66), num(a.interval, 3600))
    case 'strategy':
      return a.wait ? svc.strategyNow(str(a.id, 66), num(a.days, 3), num(a.usd, 1000)) : svc.strategy(str(a.id, 66), num(a.days, 3), num(a.usd, 1000))
    case 'picks':
      return svc.listPicks()
    case 'fleet':
      return fleet.view()
    case 'scouts':
      return scouts.view()
    case 'simulate':
      return svc.simulate(a.from, a.txs)
    case 'indexes':
      return listIndexes()
    case 'index': {
      const [s, id] = pick(a.id)
      return s.get(id)
    }
    case 'index-account': {
      const [s, id] = pick(a.id)
      return s.account(id, str(a.account, 42))
    }
    default:
      throw new Error(`unknown query ${op}`)
  }
}

/** Which reader an index key belongs to: '3' is the current launcher's index 3, 'v1-0' the first's 0. */
function pick(v: unknown): [IndexService, number] {
  const k = parseIndexKey(v)
  if (!k) throw new Error('index id must be a number like 3, or v1-0 for the first launcher')
  if (k.first && !first) throw new Error(`no index v1-${k.id} on this chain`)
  return [k.first ? first! : idx, k.id]
}

async function listIndexes() {
  const now = await idx.list()
  if (!first?.launcher || !now.deployed) return now
  const old = await first.list().catch(() => null)
  if (!old?.deployed) return now
  const all = [...now.indexes, ...old.indexes].sort((a, b) => b.volume24hUsd - a.volume24hUsd || b.raisedUsd - a.raisedUsd || b.launchedAt - a.launchedAt)
  return { ...now, indexes: all, earlier: [{ launcher: old.launcher, ready: old.ready, lastError: old.lastError }] }
}

process.on('message', (m: Msg) => {
  if (m?.type === 'shutdown') return shutdown()
  if (m?.type !== 'query') return
  answer(m.op, m.args ?? {}).then(
    (value) => process.send?.({ type: 'result', id: m.id, ok: true, value }),
    (e: Error) => process.send?.({ type: 'result', id: m.id, ok: false, error: String(e?.message ?? e).split('\n')[0].replace(/\b(?:https?|wss?):\/\/\S+/gi, '[node]').slice(0, 300) }),
  )
})

function shutdown() {
  try {
    fleet.stop()
    scouts.stop()
    idx.stop()
    first?.stop()
    svc.stop()
  } finally {
    process.exit(0)
  }
}
process.on('disconnect', shutdown)
process.on('SIGTERM', shutdown)

svc.start().then(() => {
  fleet.start()
  scouts.start()
}, (e: Error) => {
  console.error('[pools] did not start:', e.message)
  process.exit(1)
})
/** Starts the index readers: the current launcher, and the first one beside it once a newer one is live. */
async function startIndexes() {
  await idx.start()
  const was = firstLauncher()
  if (!idx.launcher || !was || was === idx.launcher || first) return
  first = new IndexService(svc, { launcher: was, tag: 'v1-' })
  await first.start()
}

/** A launcher deployed after this process started (indexDeploy, in the agent's process, writes it
 *  down): read it from now on, with the first launcher beside it. */
function followDeploys() {
  const set = (process.env[`INDEX_LAUNCHER_${CONFIG.chain.toUpperCase()}`] || readDeployed()?.launcher || '').toLowerCase()
  if (!isAddress(set) || !idx.launcher || set === idx.launcher) return
  console.log(`[indexes] ${CONFIG.chain}: a new launcher is live at ${set}; switching to it`)
  idx.stop()
  idx = new IndexService(svc)
  startIndexes().catch((e: Error) => console.error('[indexes] did not start:', e.message))
}

startIndexes().catch((e: Error) => console.error('[indexes] did not start:', e.message))
setInterval(followDeploys, 60_000).unref()
