// Alerts: the owners' webhook (ALERT_WEBHOOK_URL, a Slack or Discord incoming webhook, or any URL that
// takes a JSON POST) and the rules for what goes to it. The hub (server/hub.ts) posts problems that
// last and say when each clears; every exit a stop rule takes (the agent's positions, the dollar picks,
// agent-managed own liquidity, the pool arbitrage's loss limit) is posted at once by the agent process
// that took it, and shows in /api/health's `alerts` for 24 hours (server/agent/view.ts).
// No chain access and no configuration here, so the hub and the agents share it; npm run unit-test
// checks the pure parts.

export const ALERT_URL = process.env.ALERT_WEBHOOK_URL || ''
/** A stop's alert is sent once and never waits on the loop that took it. */
export const STOP_ALERT_TIMEOUT_MS = 5_000
/** How long an alert stays in /api/health. */
export const ALERT_KEEP_MS = 24 * 3_600_000

/** POST `body` as JSON. Never throws: a webhook that is slow or down is logged, nothing more.
 *  True when the webhook answered with a 2xx. */
export async function postWebhook(body: Record<string, unknown>, timeoutMs: number, url = ALERT_URL, fetcher: typeof fetch = fetch): Promise<boolean> {
  if (!url) return false
  try {
    const r = await fetcher(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) })
    if (!r.ok) console.error(`[alert] the webhook answered ${r.status}`)
    return r.ok
  } catch (e) {
    console.error('[alert] could not reach the webhook:', (e as Error)?.message ?? String(e))
    return false
  }
}

export interface StopAlert {
  title: string
  detail: string
  /** robinhood or elysium */
  chain: string
  /** The exit's last transaction, when it sent one. */
  tx?: string | null
  /** The chain's block explorer, for a link in the line people read. */
  explorer?: string
}

/** The webhook's body for a stop: {title, detail, chain, tx}, plus `text` and `content`, the one line
 *  Slack and Discord show (the same channel the hub's alerts use). */
export function stopAlertBody(a: StopAlert) {
  const tx = a.tx || null
  const link = tx ? (a.explorer ? ` ${a.explorer}/tx/${tx}` : ` (tx ${tx})`) : ''
  const text = `Ratchet ⚠ ${a.chain}: ${a.title}. ${a.detail}${link}`
  return { title: a.title, detail: a.detail, chain: a.chain, tx, text, content: text }
}

/** Fire and forget: the loop that took the exit goes on at once; the post gives up after 5 s. */
export function sendStopAlert(a: StopAlert, url = ALERT_URL, fetcher: typeof fetch = fetch) {
  console.error(`[alert] ${stopAlertBody(a).text}`)
  if (!url) return
  void postWebhook(stopAlertBody(a), STOP_ALERT_TIMEOUT_MS, url, fetcher)
}

/** Alert events of the last 24 hours (or `keepMs`), newest first. */
export function recentAlerts<T extends { t: number; kind: string }>(events: T[], now: number, keepMs = ALERT_KEEP_MS): T[] {
  return events.filter((e) => e.kind === 'alert' && now - e.t < keepMs).sort((a, b) => b.t - a.t)
}

/** A live position held by one of the books on a chain, for the report below. */
export interface HeldLive {
  /** What it is, for a person: "HYPE/KNTQ (p12)", "SPY/USDG dollar pick (d3)". */
  label: string
  usd?: number
}

/** Settings that switch a book off stop only its new entries: its open positions keep their exits and
 *  stops. The one case where that cannot hold is an agent that is not live (AGENT_MODE is not "live",
 *  or live mode was refused): nothing can be sent, so no stop can run. Then this names the setting and
 *  every live position left without a stop, for /api/health's problems; null when nothing is exposed. */
export function stopsOffProblem(x: { agentModeLive: boolean; liveBlocked: string | null; isLive: boolean; held: HeldLive[] }): string | null {
  if (x.isLive || !x.held.length) return null
  const setting = !x.agentModeLive ? 'AGENT_MODE is not "live"' : `live mode is refused (${x.liveBlocked ?? 'no treasury key'})`
  const n = x.held.length
  const list = x.held.map((h) => (h.usd !== undefined && Number.isFinite(h.usd) ? `${h.label}, $${h.usd.toFixed(2)}` : h.label)).join('; ')
  return `${setting}, so nothing can be sent: ${n} live position${n > 1 ? 's have' : ' has'} no stop or exit running: ${list}. Set the agent live again to manage ${n > 1 ? 'them' : 'it'}, or close ${n > 1 ? 'them' : 'it'} from a live server.`
}
