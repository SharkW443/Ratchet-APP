// Ratchet server: runs the on-chain agent, serves its live state and the built app,
// and proxies the dashboard's "Ask the agent" chat to Claude. Keys stay here.
//
//   npm run server            (see README for the environment variables)
//
// Runs on Node 22.18+ with type stripping, no build step.

import { createReadStream, existsSync, statSync } from 'node:fs'
import { createHash, timingSafeEqual } from 'node:crypto'
import { clientIp } from './clientip.ts'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { extname, join, normalize } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gzipSync } from 'node:zlib'
import Anthropic from '@anthropic-ai/sdk'
import type { BetaMessageParam, BetaToolUnion } from '@anthropic-ai/sdk/resources/beta/messages/messages'
import { AGENT_MODEL, AGENT_TOOLS, SYSTEM_PROMPT } from '../src/lib/agentSpec.ts'
import { adminAction, health, mergedWorld, poolChains, poolsQuery, propammViews, ready, startAgents, startPoolFinder, stopAgents } from './hub.ts'
import { SAFE_ADDRESS, SAFE_OWNERS, SAFE_THRESHOLD } from '../src/lib/safe.ts'
import { addSignature, listProposals } from './safe/store.ts'

const ADMIN_TOKEN = process.env.ADMIN_TOKEN || ''

const PORT = Number(process.env.PORT ?? 8787)
const DIST = fileURLToPath(new URL('../dist/', import.meta.url))
const MAX_BODY = 400_000
const MAX_CHAT_BODY = 150_000 // about 35k tokens of conversation and tool results
const CHAT_PER_HOUR = 150 // every visitor together: a ceiling on the Anthropic bill
const MAX_MESSAGES = 80

const client = new Anthropic()

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.png': 'image/png',
  '.json': 'application/json',
  '.txt': 'text/plain; charset=utf-8',
}

function send(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(body))
}

async function readJson(req: IncomingMessage, max = MAX_BODY) {
  let size = 0
  const chunks: Buffer[] = []
  for await (const chunk of req) {
    size += chunk.length
    if (size > max) throw new Error('Conversation too long')
    chunks.push(chunk as Buffer)
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

/** Blocks that cost far more than text: never accepted from the browser, at any depth. */
const HEAVY = new Set(['image', 'document', 'search_result', 'container_upload'])
const heavy = (x: unknown): boolean => Array.isArray(x) ? x.some(heavy) : Boolean(x && typeof x === 'object' && (HEAVY.has(String((x as { type?: unknown }).type)) || heavy((x as { content?: unknown }).content)))

/** Only plain conversation turns get through: no system messages, no extra parameters, no files. */
function validMessages(x: unknown): x is BetaMessageParam[] {
  return Array.isArray(x) && x.length > 0 && x.length <= MAX_MESSAGES && x.every((m) => m && (m.role === 'user' || m.role === 'assistant') && (typeof m.content === 'string' || (Array.isArray(m.content) && !heavy(m.content))))
}

/** One line, no URLs: errors shown to visitors must not carry node addresses or keys inside them. */
export const publicError = (e: unknown) => String((e as Error)?.message ?? e).split('\n')[0].replace(/\b(?:https?|wss?):\/\/\S+/gi, '[node]').slice(0, 300)


// Per-IP limits on the public chat so nobody can run up the Anthropic bill, and on the pool finder
// so nobody can tie up the RPC. Each kind of request counts on its own.
const hits = new Map<string, number[]>()
function limited(req: IncomingMessage, max: number, windowMs: number, kind = 'chat') {
  const key = `${kind}:${clientIp(req)}`
  const t = Date.now()
  const xs = (hits.get(key) ?? []).filter((x) => t - x < windowMs).slice(-max)
  xs.push(t)
  hits.set(key, xs)
  // forget callers that went quiet; never wipe the counters of active ones
  if (hits.size > 5000) for (const [k, v] of hits) if (t - v[v.length - 1] > 15 * 60_000) hits.delete(k)
  return xs.length > max
}

let chatHour: number[] = []
function chatBudgetSpent() {
  const t = Date.now()
  chatHour = chatHour.filter((x) => t - x < 3_600_000)
  if (chatHour.length >= CHAT_PER_HOUR) return true
  chatHour.push(t)
  return false
}

async function chat(req: IncomingMessage, res: ServerResponse) {
  if (limited(req, 20, 10 * 60_000)) return send(res, 429, { error: 'rate_limited', detail: 'Too many questions; try again in a few minutes.' })
  let body: { messages?: unknown }
  try {
    body = await readJson(req, MAX_CHAT_BODY)
  } catch (e) {
    return send(res, 400, { error: (e as Error).message })
  }
  if (!validMessages(body.messages)) return send(res, 400, { error: 'Expected { messages: [...] } with user and assistant turns.' })
  if (chatBudgetSpent()) return send(res, 429, { error: 'rate_limited', detail: 'The agent is answering a lot of people right now; try again in a few minutes.' })
  try {
    const message = await client.beta.messages.create({
      model: AGENT_MODEL,
      max_tokens: 8000,
      output_config: { effort: 'medium' },
      // If a request is declined, the API re-runs it on Anthropic's recommended
      // fallback model inside the same call instead of returning a refusal.
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
      system: SYSTEM_PROMPT,
      tools: AGENT_TOOLS as unknown as BetaToolUnion[],
      messages: body.messages,
    })
    // The browser appends `content` to its history unchanged (thinking and fallback
    // blocks included) and runs any tool calls before the next request.
    send(res, 200, { content: message.content, stop_reason: message.stop_reason, model: message.model })
  } catch (e) {
    if (e instanceof Anthropic.CredentialsError || e instanceof Anthropic.AuthenticationError) return send(res, 503, { error: 'no_key', detail: 'The server has no valid Anthropic credentials.' })
    if (e instanceof Anthropic.APIError) return send(res, e.status === 429 ? 429 : 502, { error: 'api_error', detail: 'The agent could not answer right now; try again in a minute.' })
    console.error(e)
    send(res, 500, { error: 'server_error' })
  }
}

function serveStatic(req: IncomingMessage, res: ServerResponse) {
  const path = normalize(decodeURIComponent(new URL(req.url ?? '/', 'http://x').pathname)).replace(/^([/\\])+/, '')
  let file = join(DIST, path || 'index.html')
  if (!file.startsWith(DIST) || !existsSync(file) || statSync(file).isDirectory()) file = join(DIST, 'index.html')
  if (!existsSync(file)) {
    res.writeHead(404, { 'content-type': 'text/plain' })
    return res.end('Build the app first: npm run build')
  }
  res.writeHead(200, { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream' })
  createReadStream(file).pipe(res)
}

let cached: { at: number; gz: Buffer } | undefined
function state(req: IncomingMessage, res: ServerResponse) {
  if (!cached || Date.now() - cached.at > 3_000) {
    const world = mergedWorld()
    // Starting: say so with a 503, so a browser keeps the figures it has instead of showing zeros.
    if (world.starting) return send(res, 503, { starting: true })
    cached = { at: Date.now(), gz: gzipSync(JSON.stringify(world)) }
  }
  res.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'gzip', 'cache-control': 'no-store' })
  res.end(cached.gz)
}

/** Compares digests, which always have the same length, so no header can make the comparison throw. */
function authorized(req: IncomingMessage) {
  const token = ADMIN_TOKEN
  if (!token || token.length < 16) return false
  const got = String(req.headers.authorization ?? '').replace(/^Bearer\s+/i, '')
  const digest = (s: string) => createHash('sha256').update(s).digest()
  return timingSafeEqual(digest(got), digest(token))
}

async function admin(req: IncomingMessage, res: ServerResponse) {
  // The token is checked first, so wrong guesses from anyone, under any address, never lock out the
  // right token. Only failures count toward the limit.
  if (!authorized(req)) {
    if (limited(req, 20, 10 * 60_000, 'admin')) return send(res, 429, { error: 'rate_limited' })
    return send(res, 401, { error: 'unauthorized' })
  }
  try {
    const body = (await readJson(req)) as { action?: string; chain?: string; amount?: number; args?: Record<string, unknown> }
    const args = body.args && typeof body.args === 'object' ? body.args : {}
    send(res, 200, await adminAction(String(body.action), body.chain, { amount: body.amount, ...args }))
  } catch (e) {
    send(res, 400, { error: (e as Error).message })
  }
}

/** The multisig, for its owners' page: GET /api/safe (the multisig on each chain, what it owns and
 *  its proposals), POST /api/safe/sign {id, signature} (an owner's approval, kept only when the
 *  signature recovers to an owner). */
let safeCache: { at: number; chains: unknown } | null = null
async function safe(req: IncomingMessage, res: ServerResponse, url: URL) {
  if (limited(req, 60, 60_000, 'safe')) return send(res, 429, { error: 'rate_limited', detail: 'Too many requests; wait a minute.' })
  if (url.pathname === '/api/safe/sign') {
    if (req.method !== 'POST') return send(res, 405, { error: 'POST only' })
    try {
      const body = (await readJson(req)) as { id?: string; signature?: string }
      const p = await addSignature(String(body.id ?? '').slice(0, 20), String(body.signature ?? '').slice(0, 140))
      return send(res, 200, { ok: true, proposal: p })
    } catch (e) {
      return send(res, 400, { error: (e as Error).message })
    }
  }
  if (url.pathname !== '/api/safe') return send(res, 404, { error: 'unknown multisig request' })
  if (req.method !== 'GET') return send(res, 405, { error: 'GET only' })
  if (!safeCache || Date.now() - safeCache.at > 20_000) {
    const out = await adminAction('safeStatus').catch((e: Error) => ({ error: publicError(e) }))
    safeCache = { at: Date.now(), chains: out }
  }
  send(res, 200, { safe: SAFE_ADDRESS, owners: SAFE_OWNERS, threshold: SAFE_THRESHOLD, chains: safeCache.chains, proposals: listProposals() })
}

/** The index launchpad: /api/indexes for every chain, /api/indexes/{index,account}?chain=…&id=… for one index. */
async function indexes(req: IncomingMessage, res: ServerResponse, url: URL) {
  if (req.method !== 'GET') return send(res, 405, { error: 'GET only' })
  if (limited(req, 300, 60_000, 'pools')) return send(res, 429, { error: 'rate_limited', detail: 'Too many requests; wait a minute.' })
  const op = url.pathname.replace(/^\/api\/indexes\/?/, '')
  try {
    if (op === '') {
      const chains = poolChains()
      const out = await Promise.all(chains.map((c) => poolsQuery(c, 'indexes').catch((e: Error) => ({ chain: c, deployed: false, error: publicError(e), indexes: [] }))))
      return send(res, chains.length ? 200 : 503, { chains: out })
    }
    if (op !== 'index' && op !== 'account') return send(res, 404, { error: 'unknown index request' })
    const chain = url.searchParams.get('chain') ?? ''
    if (!poolChains().includes(chain as never)) return send(res, 400, { error: `chain must be one of: ${poolChains().join(', ')}` })
    const args = { id: (url.searchParams.get('id') ?? '').slice(0, 12), account: (url.searchParams.get('account') ?? '').slice(0, 42) }
    send(res, 200, await poolsQuery(chain, op === 'index' ? 'index' : 'index-account', args))
  } catch (e) {
    send(res, 404, { error: publicError(e) })
  }
}

/** The pool finder: /api/pools/{status,picks,fleet,scouts} for every chain, {tokens,search,pool,strategy,candles}?chain=… for one. */
async function pools(req: IncomingMessage, res: ServerResponse, url: URL) {
  const op = url.pathname.slice('/api/pools/'.length)
  if (op === 'simulate') {
    // a visitor's deposit or withdrawal, run on current chain state before their wallet signs it
    if (req.method !== 'POST') return send(res, 405, { error: 'POST only' })
    if (limited(req, 30, 60_000, 'simulate')) return send(res, 429, { error: 'rate_limited', detail: 'Too many simulations; wait a minute.' })
    try {
      const body = (await readJson(req)) as { chain?: string; from?: unknown; txs?: unknown }
      if (!poolChains().includes(body.chain as never)) return send(res, 400, { error: `chain must be one of: ${poolChains().join(', ')}` })
      return send(res, 200, await poolsQuery(String(body.chain), 'simulate', { from: body.from, txs: body.txs }))
    } catch (e) {
      return send(res, 400, { error: publicError(e) })
    }
  }
  if (req.method !== 'GET') return send(res, 405, { error: 'GET only' })
  if (limited(req, 300, 60_000, 'pools')) return send(res, 429, { error: 'rate_limited', detail: 'Too many requests; wait a minute.' })
  const args: Record<string, string> = {}
  for (const k of ['q', 'a', 'b', 'id', 'days', 'usd', 'limit', 'all', 'risky', 'interval']) {
    const v = url.searchParams.get(k)
    if (v !== null) args[k] = v.slice(0, 80)
  }
  try {
    if (op === 'status' || op === 'picks' || op === 'fleet' || op === 'scouts') {
      const chains = poolChains()
      const out = await Promise.all(chains.map((c) => poolsQuery(c, op).catch((e: Error) => (op === 'picks' ? [{ chain: c, status: 'error', error: publicError(e) }] : { chain: c, error: publicError(e) }))))
      return send(res, chains.length ? 200 : 503, op === 'picks' ? { picks: out.flat() } : op === 'fleet' ? { fleets: out } : op === 'scouts' ? { scouts: out } : { chains: out })
    }
    if (!['tokens', 'search', 'pool', 'strategy', 'candles'].includes(op)) return send(res, 404, { error: 'unknown pool finder request' })
    const chain = url.searchParams.get('chain') ?? ''
    if (!poolChains().includes(chain as never)) return send(res, 400, { error: `chain must be one of: ${poolChains().join(', ')}` })
    send(res, 200, await poolsQuery(chain, op, args))
  } catch (e) {
    send(res, 503, { error: publicError(e) })
  }
}

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Content-Security-Policy': "script-src 'self'; frame-ancestors 'none'; base-uri 'self'; object-src 'none'",
  'Strict-Transport-Security': 'max-age=31536000',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
}

/** A request that throws, now or later, gets an error answer; the server and its agents keep running. */
function failed(res: ServerResponse, e: unknown) {
  console.error('[http]', publicError(e))
  if (res.headersSent) return void res.destroy()
  send(res, 400, { error: 'bad request' })
}
const guard = (res: ServerResponse, p: Promise<unknown>) => void p.catch((e) => failed(res, e))

createServer((req, res) => {
  try {
    for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.setHeader(k, v)
    route(req, res)
  } catch (e) {
    failed(res, e)
  }
}).listen(PORT, () => {
  console.log(`Ratchet server on http://localhost:${PORT}`)
  if (process.env.AGENT_DISABLED !== 'true') startAgents()
  startPoolFinder()
})

// Last line of defence: log and keep serving. The agents run in their own processes, and a dead
// server would take their stop losses down with it.
process.on('unhandledRejection', (e) => console.error('[unhandled rejection]', publicError(e)))
process.on('uncaughtException', (e) => console.error('[uncaught exception]', publicError(e)))

/** The site is also served by a static host on the project's domain (Vercel) with no server
 *  behind it; its pages call this server directly (src/lib/api.ts). Only those origins, and never
 *  for the admin API. SITE_ORIGINS adds more, comma-separated. */
const SITE_ORIGINS = new Set(['https://www.ratchet.lat', 'https://ratchet.lat', ...(process.env.SITE_ORIGINS ?? '').split(',').map((o) => o.trim()).filter(Boolean)])

/** CORS for the site's own origins; answers a preflight itself (true when it did). */
function cors(req: IncomingMessage, res: ServerResponse, path: string) {
  if (!path.startsWith('/api/') || path === '/api/admin') return false
  res.setHeader('Vary', 'Origin')
  const origin = req.headers.origin
  if (!origin || !SITE_ORIGINS.has(origin)) return false
  res.setHeader('Access-Control-Allow-Origin', origin)
  if (req.method !== 'OPTIONS') return false
  res.writeHead(204, { 'Access-Control-Allow-Methods': 'GET, POST', 'Access-Control-Allow-Headers': 'content-type', 'Access-Control-Max-Age': '86400' })
  res.end()
  return true
}

function route(req: IncomingMessage, res: ServerResponse) {
  const url = new URL(req.url ?? '/', 'http://x')
  if (cors(req, res, url.pathname)) return
  if (url.pathname === '/api/agent') {
    if (req.method !== 'POST') return send(res, 405, { error: 'POST only' })
    return guard(res, chat(req, res))
  }
  if (url.pathname === '/api/state') return state(req, res)
  if (url.pathname.startsWith('/api/pools/')) return guard(res, pools(req, res, url))
  if (url.pathname === '/api/indexes' || url.pathname.startsWith('/api/indexes/')) return guard(res, indexes(req, res, url))
  if (url.pathname === '/api/safe' || url.pathname.startsWith('/api/safe/')) return guard(res, safe(req, res, url))
  if (url.pathname === '/api/health') {
    // Railway's deploy check reads the plain form. ?strict is for an uptime monitor: it also fails
    // while any agent is stale, refused live mode, keeps erroring or holds unsold tokens.
    const h = health()
    const up = ready() && (!url.searchParams.has('strict') || (h.ok && h.problems.length === 0))
    return send(res, up ? 200 : 503, { ready: ready(), ...h })
  }
  if (url.pathname === '/api/propamm') {
    const chains = propammViews()
    return send(res, chains.length ? 200 : 503, chains.length ? { now: Date.now(), chains } : { starting: true })
  }
  if (url.pathname === '/api/admin') {
    if (req.method !== 'POST') return send(res, 405, { error: 'POST only' })
    return guard(res, admin(req, res))
  }
  if (req.method === 'GET') return serveStatic(req, res)
  send(res, 405, { error: 'Method not allowed' })
}

// A redeploy sends SIGTERM. As PID 1 in the container, node ignores it unless handled; handle it
// so each agent gets a moment to stop cleanly (a live prop AMM cancels its quote on the hook).
for (const sig of ['SIGTERM', 'SIGINT'] as const) {
  process.once(sig, () => {
    console.log(`${sig}: stopping agents`)
    void stopAgents().finally(() => process.exit(0))
  })
}
