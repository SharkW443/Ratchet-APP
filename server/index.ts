// Ratchet server: serves the built app and proxies the dashboard's "Ask the agent"
// chat to Claude. The API key stays here; the browser only ever sends the
// conversation and runs the read-only tools itself against its live world.
//
//   ANTHROPIC_API_KEY=... npm run server        (or: ant auth login)
//
// Runs on Node 22.18+ with type stripping, no build step.

import { createReadStream, existsSync, statSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { extname, join, normalize } from 'node:path'
import { fileURLToPath } from 'node:url'
import Anthropic from '@anthropic-ai/sdk'
import type { BetaMessageParam, BetaToolUnion } from '@anthropic-ai/sdk/resources/beta/messages/messages'
import { AGENT_MODEL, AGENT_TOOLS, SYSTEM_PROMPT } from '../src/lib/agentSpec.ts'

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

async function agent(req: IncomingMessage, res: ServerResponse) {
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

createServer((req, res) => {
  const url = new URL(req.url ?? '/', 'http://x')
  if (url.pathname === '/api/agent') {
    if (req.method !== 'POST') return send(res, 405, { error: 'POST only' })
    return void agent(req, res)
  }
  if (req.method === 'GET') return serveStatic(req, res)
  send(res, 405, { error: 'Method not allowed' })
}).listen(PORT, () => console.log(`Ratchet server on http://localhost:${PORT}`))
