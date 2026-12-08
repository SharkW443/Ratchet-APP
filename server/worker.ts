// One agent per chain, run as a child of the web server (server/hub.ts) with CHAIN set.
// It sends its dashboard state after every tick and runs admin actions it is sent.
import { adminAction, agent, startAgent } from './agent/agent.ts'
import { buildWorld } from './agent/view.ts'

type Msg = { type: 'admin'; id: number; action: string; args?: { amount?: number } }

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
  adminAction(m.action, m.args ?? {}).then(
    (value) => process.send?.({ type: 'result', id: m.id, ok: true, value }),
    (e: Error) => process.send?.({ type: 'result', id: m.id, ok: false, error: e.message }),
  )
})

// the server went away: stop too, so no orphan agent keeps trading
process.on('disconnect', () => process.exit(0))

void startAgent()
