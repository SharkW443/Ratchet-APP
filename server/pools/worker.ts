// The pool finder for one chain (CHAIN), run by the web server (server/hub.ts) beside that chain's
// agent but in its own process: it reads a lot of swap logs and replays strategies, and neither
// should slow the agents' trading. It holds no keys and sends no transactions.
import { IndexService } from '../indexes/service.ts'
import { Fleet } from './fleet.ts'
import { PoolService } from './service.ts'

type Msg = { type: 'query'; id: number; op: string; args?: Record<string, unknown> } | { type: 'shutdown' }

const svc = new PoolService()
const idx = new IndexService(svc)
const fleet = new Fleet(svc)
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
    case 'strategy':
      return a.wait ? svc.strategyNow(str(a.id, 66), num(a.days, 3), num(a.usd, 1000)) : svc.strategy(str(a.id, 66), num(a.days, 3), num(a.usd, 1000))
    case 'picks':
      return svc.listPicks()
    case 'fleet':
      return fleet.view()
    case 'simulate':
      return svc.simulate(a.from, a.txs)
    case 'indexes':
      return idx.list()
    case 'index':
      return idx.get(Math.floor(num(a.id, -1)))
    case 'index-account':
      return idx.account(Math.floor(num(a.id, -1)), str(a.account, 42))
    default:
      throw new Error(`unknown query ${op}`)
  }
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
    idx.stop()
    svc.stop()
  } finally {
    process.exit(0)
  }
}
process.on('disconnect', shutdown)
process.on('SIGTERM', shutdown)

svc.start().then(() => fleet.start(), (e: Error) => {
  console.error('[pools] did not start:', e.message)
  process.exit(1)
})
idx.start().catch((e: Error) => console.error('[indexes] did not start:', e.message))
