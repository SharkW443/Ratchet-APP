// Bellows server: runs the on-chain agent, serves its live state and the built app,
// and proxies the dashboard's "Ask the agent" chat to Claude. Keys stay here.
//
//   npm run server            (see README for the environment variables)
//
// Runs on Node 22.18+ with type stripping, no build step.

import { createReadStream, existsSync, statSync } from 'node:fs'
import { timingSafeEqual } from 'node:crypto'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { extname, join, normalize } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gzipSync } from 'node:zlib'
import Anthropic from '@anthropic-ai/sdk'
import type { BetaMessageParam, BetaToolUnion } from '@anthropic-ai/sdk/resources/beta/messages/messages'
import { AGENT_MODEL, AGENT_TOOLS, SYSTEM_PROMPT } from '../src/lib/agentSpec.ts'
import { adminAction, health, mergedWorld, poolChains, poolsQuery, propammViews, ready, startAgents, startPoolFinder, stopAgents } from './hub.ts'

const ADMIN_TOKEN = process.env.ADMIN_TOKEN || ''

const PORT = Number(process.env.PORT ?? 8787)
const DIST = fileURLToPath(new URL('../dist/', import.meta.url))
const MAX_BODY = 400_000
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
}

function send(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(body))
}

async function readJson(req: IncomingMessage) {
  let size = 0
  const chunks: Buffer[] = []
  for await (const chunk of req) {
    size += chunk.length
    if (size > MAX_BODY) throw new Error('Conversation too long')
    chunks.push(chunk as Buffer)
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

/** Only plain conversation turns get through: no system messages, no extra parameters. */
function validMessages(x: unknown): x is BetaMessageParam[] {
  return Array.isArray(x) && x.length > 0 && x.length <= MAX_MESSAGES && x.every((m) => m && (m.role === 'user' || m.role === 'assistant') && (typeof m.content === 'string' || Array.isArray(m.content)))
}

// Per-IP limits on the public chat so nobody can run up the Anthropic bill, and on the pool finder
// so nobody can tie up the RPC. Each kind of request counts on its own.
const hits = new Map<string, number[]>()
function limited(req: IncomingMessage, max: number, windowMs: number, kind = 'chat') {
  const ip = String(req.headers['x-forwarded-for'] ?? req.socket.remoteAddress ?? '?').split(',')[0].trim()
  const key = `${kind}:${ip}`
  const t = Date.now()
  const xs = (hits.get(key) ?? []).filter((x) => t - x < windowMs)
  xs.push(t)
  hits.set(key, xs)
  if (hits.size > 5000) hits.clear()
  return xs.length > max
}

async function chat(req: IncomingMessage, res: ServerResponse) {
  if (limited(req, 40, 10 * 60_000)) return send(res, 429, { error: 'rate_limited', detail: 'Too many questions; try again in a few minutes.' })
  let body: { messages?: unknown }
  try {
    body = await readJson(req)
  } catch (e) {
    return send(res, 400, { error: (e as Error).message })
  }
  if (!validMessages(body.messages)) return send(res, 400, { error: 'Expected { messages: [...] } with user and assistant turns.' })
  try {
    const message = await client.beta.messages.create({
      model: AGENT_MODEL,
      max_tokens: 16000,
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
    if (e instanceof Anthropic.APIError) return send(res, e.status ?? 502, { error: 'api_error', detail: e.message })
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

function authorized(req: IncomingMessage) {
  const token = ADMIN_TOKEN
  const got = String(req.headers.authorization ?? '').replace(/^Bearer\s+/i, '')
  if (!token || token.length < 16 || got.length !== token.length) return false
  return timingSafeEqual(Buffer.from(got), Buffer.from(token))
}

async function admin(req: IncomingMessage, res: ServerResponse) {
  if (limited(req, 20, 10 * 60_000, 'admin') || !authorized(req)) return send(res, 401, { error: 'unauthorized' })
  try {
    const body = (await readJson(req)) as { action?: string; chain?: string; amount?: number; args?: Record<string, unknown> }
    const args = body.args && typeof body.args === 'object' ? body.args : {}
    send(res, 200, await adminAction(String(body.action), body.chain, { amount: body.amount, ...args }))
  } catch (e) {
    send(res, 400, { error: (e as Error).message })
  }
}

/** The index launchpad: /api/indexes for every chain, /api/indexes/{index,account}?chain=…&id=… for one index. */
async function indexes(req: IncomingMessage, res: ServerResponse, url: URL) {
  if (req.method !== 'GET') return send(res, 405, { error: 'GET only' })
  if (limited(req, 300, 60_000, 'pools')) return send(res, 429, { error: 'rate_limited', detail: 'Too many requests; wait a minute.' })
  const op = url.pathname.replace(/^\/api\/indexes\/?/, '')
  try {
    if (op === '') {
      const chains = poolChains()
      const out = await Promise.all(chains.map((c) => poolsQuery(c, 'indexes').catch((e: Error) => ({ chain: c, deployed: false, error: e.message, indexes: [] }))))
      return send(res, chains.length ? 200 : 503, { chains: out })
    }
    if (op !== 'index' && op !== 'account') return send(res, 404, { error: 'unknown index request' })
    const chain = url.searchParams.get('chain') ?? ''
    if (!poolChains().includes(chain as never)) return send(res, 400, { error: `chain must be one of: ${poolChains().join(', ')}` })
    const args = { id: (url.searchParams.get('id') ?? '').slice(0, 12), account: (url.searchParams.get('account') ?? '').slice(0, 42) }
    send(res, 200, await poolsQuery(chain, op === 'index' ? 'index' : 'index-account', args))
  } catch (e) {
    send(res, 404, { error: (e as Error).message })
  }
}

/** The pool finder: /api/pools/{status,picks} for every chain, {tokens,search,pool,strategy}?chain=… for one. */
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
      return send(res, 400, { error: (e as Error).message })
    }
  }
  if (req.method !== 'GET') return send(res, 405, { error: 'GET only' })
  if (limited(req, 300, 60_000, 'pools')) return send(res, 429, { error: 'rate_limited', detail: 'Too many requests; wait a minute.' })
  const args: Record<string, string> = {}
  for (const k of ['q', 'a', 'b', 'id', 'days', 'usd', 'limit', 'all', 'risky']) {
    const v = url.searchParams.get(k)
    if (v !== null) args[k] = v.slice(0, 80)
  }
  try {
    if (op === 'status' || op === 'picks') {
      const chains = poolChains()
      const out = await Promise.all(chains.map((c) => poolsQuery(c, op).catch((e: Error) => (op === 'picks' ? [{ chain: c, status: 'error', error: e.message }] : { chain: c, error: e.message }))))
      return send(res, chains.length ? 200 : 503, op === 'picks' ? { picks: out.flat() } : { chains: out })
    }
    if (!['tokens', 'search', 'pool', 'strategy'].includes(op)) return send(res, 404, { error: 'unknown pool finder request' })
    const chain = url.searchParams.get('chain') ?? ''
    if (!poolChains().includes(chain as never)) return send(res, 400, { error: `chain must be one of: ${poolChains().join(', ')}` })
    send(res, 200, await poolsQuery(chain, op, args))
  } catch (e) {
    send(res, 503, { error: (e as Error).message })
  }
}

createServer((req, res) => {
  const url = new URL(req.url ?? '/', 'http://x')
  if (url.pathname === '/api/agent') {
    if (req.method !== 'POST') return send(res, 405, { error: 'POST only' })
    return void chat(req, res)
  }
  if (url.pathname === '/api/state') return state(req, res)
  if (url.pathname.startsWith('/api/pools/')) return void pools(req, res, url)
  if (url.pathname === '/api/indexes' || url.pathname.startsWith('/api/indexes/')) return void indexes(req, res, url)
  if (url.pathname === '/api/health') return send(res, ready() ? 200 : 503, { ready: ready(), ...health() })
  if (url.pathname === '/api/propamm') {
    const chains = propammViews()
    return send(res, chains.length ? 200 : 503, chains.length ? { now: Date.now(), chains } : { starting: true })
  }
  if (url.pathname === '/api/admin') {
    if (req.method !== 'POST') return send(res, 405, { error: 'POST only' })
    return void admin(req, res)
  }
  if (req.method === 'GET') return serveStatic(req, res)
  send(res, 405, { error: 'Method not allowed' })
}).listen(PORT, () => {
  console.log(`Bellows server on http://localhost:${PORT}`)
  if (process.env.AGENT_DISABLED !== 'true') startAgents()
  startPoolFinder()
})

// A redeploy sends SIGTERM. As PID 1 in the container, node ignores it unless handled; handle it
// so each agent gets a moment to stop cleanly (a live prop AMM cancels its quote on the hook).
for (const sig of ['SIGTERM', 'SIGINT'] as const) {
  process.once(sig, () => {
    console.log(`${sig}: stopping agents`)
    void stopAgents().finally(() => process.exit(0))
  })
}
