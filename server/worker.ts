// One agent per chain, run as a child of the web server (server/hub.ts) with CHAIN set.
// It sends its dashboard state after every tick and runs admin actions it is sent.
import { adminAction, agent, startAgent } from './agent/agent.ts'
import { buildWorld } from './agent/view.ts'
import { propammAdmin } from './propamm/admin.ts'
import { PropAmm } from './propamm/quoter.ts'

type Msg = { type: 'admin'; id: number; action: string; args?: Record<string, unknown> }

// The prop AMM runs beside the agent: shadow by default, live once a hook is deployed and allowed.
const amm = new PropAmm()
setInterval(() => {
  try {
    process.send?.({ type: 'propamm', view: amm.view() })
  } catch (e) {
    console.error('[worker] could not send prop AMM state:', (e as Error).message)
  }
}, 1_000)

let sent = -1
setInterval(() => {
  if (agent.lastTickAt === sent || !process.send) return
  sent = agent.lastTickAt
  try {
    process.send({ type: 'world', world: buildWorld() })
  } catch (e) {
    console.error('[worker] could not send state:', (e as Error).message)
  }
}, 1_000)

process.on('message', (m: Msg) => {
  if (m?.type !== 'admin') return
  const run = m.action.startsWith('propamm') ? propammAdmin(amm, m.action, m.args ?? {}) : adminAction(m.action, (m.args ?? {}) as { amount?: number })
  run.then(
    (value) => process.send?.({ type: 'result', id: m.id, ok: true, value }),
    (e: Error) => process.send?.({ type: 'result', id: m.id, ok: false, error: e.message }),
  )
})

// the server went away: stop too, so no orphan agent keeps trading
process.on('disconnect', () => process.exit(0))

void startAgent()
amm.start().catch((e: Error) => console.error('[propamm] did not start:', e.message))
