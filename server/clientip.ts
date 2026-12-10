// The caller's address for per-IP limits. Kept apart from index.ts so tests can import it.
import type { IncomingMessage } from 'node:http'

/** Which forwarded headers to believe. Behind Railway's edge, X-Real-IP is the caller's address: the
 *  edge overwrites whatever the caller sent (checked on the live deployment: 32 requests with forged
 *  values all counted against the real address). A number N means N trusted proxies that each append
 *  to X-Forwarded-For. Anything else, or no setting off Railway, trusts no header at all. */
export const TRUST_PROXY = (process.env.TRUST_PROXY || (process.env.RAILWAY_PROJECT_ID || process.env.RAILWAY_ENVIRONMENT_NAME ? 'railway' : 'none')).trim().toLowerCase()

/** The visitor's address, from the socket unless a trusted proxy reports it. */
export function clientIp(req: IncomingMessage, trust = TRUST_PROXY) {
  const socket = req.socket?.remoteAddress ?? '?'
  if (trust === 'railway') return String(req.headers['x-real-ip'] ?? '').trim() || socket
  const hops = /^\d+$/.test(trust) ? Number(trust) : 0
  if (hops > 0) {
    // each trusted proxy appends the address it saw; the caller can only add entries to the left
    const xff = String(req.headers['x-forwarded-for'] ?? '').split(',').map((s) => s.trim()).filter(Boolean)
    return xff.length >= hops ? xff[xff.length - hops] : socket
  }
  return socket
}
