import type { BetaContentBlock, BetaContentBlockParam, BetaMessageParam, BetaToolResultBlockParam } from '@anthropic-ai/sdk/resources/beta/messages/messages'
import { ArrowUp, Bot, LoaderCircle, RotateCcw, Wrench } from 'lucide-react'
import { Fragment, useEffect, useRef, useState, type ReactNode } from 'react'
import { SUGGESTED_QUESTIONS } from '../lib/agentSpec'
import { isAsyncTool, runAsyncTool, runTool } from '../lib/agentTools'
import { AGENT_API } from '../lib/config'

const TOOL_LABEL: Record<string, string> = {
  get_overview: 'Read the totals',
  list_positions: 'Listed positions',
  get_position: 'Opened a position',
  list_decisions: 'Read the decision log',
  get_token_screening: 'Checked a token’s screening',
  get_policy: 'Read the rulebook',
  list_buybacks: 'Read the buybacks',
  search_pools: 'Searched the pools',
  get_pool_strategy: 'Replayed a pool',
  get_ratchet_picks: 'Read Ratchet Picks',
}

const MAX_STEPS = 8

type Turn = { role: 'user'; text: string } | { role: 'agent'; text: string; tools: string[] } | { role: 'note'; text: string; tone: 'error' | 'info' }

// Tiny renderer for the agent's replies: paragraphs, bullet and numbered lists, **bold**, `code`.
function inline(s: string) {
  return s.split(/(\*\*[^*]+\*\*|`[^`]+`)/g).map((part, k) =>
    part.startsWith('**') && part.endsWith('**') ? (
      <strong key={k} className="font-semibold text-ink">
        {part.slice(2, -2)}
      </strong>
    ) : part.startsWith('`') && part.endsWith('`') ? (
      <code key={k} className="rounded bg-card-3 px-1 font-mono text-[12px]">
        {part.slice(1, -1)}
      </code>
    ) : (
      <Fragment key={k}>{part}</Fragment>
    ),
  )
}

function Markdown({ text }: { text: string }) {
  const blocks: ReactNode[] = []
  const lines = text.split('\n')
  let list: { ordered: boolean; items: string[] } | null = null
  const flush = () => {
    if (!list) return
    const Tag = list.ordered ? 'ol' : 'ul'
    blocks.push(
      <Tag key={blocks.length} className={`ml-5 space-y-1 ${list.ordered ? 'list-decimal' : 'list-disc'}`}>
        {list.items.map((it, k) => (
          <li key={k}>{inline(it)}</li>
        ))}
      </Tag>,
    )
    list = null
  }
  for (const raw of lines) {
    const line = raw.trimEnd()
    const bullet = line.match(/^\s*[-*•]\s+(.*)$/)
    const num = line.match(/^\s*\d+[.)]\s+(.*)$/)
    if (bullet || num) {
      const ordered = Boolean(num)
      if (!list || list.ordered !== ordered) {
        flush()
        list = { ordered, items: [] }
      }
      list.items.push((bullet ?? num)![1])
      continue
    }
    flush()
    if (!line.trim()) continue
    const heading = line.match(/^#{1,4}\s+(.*)$/)
    blocks.push(
      heading ? (
        <p key={blocks.length} className="font-semibold text-ink">
          {inline(heading[1])}
        </p>
      ) : (
        <p key={blocks.length}>{inline(line)}</p>
      ),
    )
  }
  flush()
  return <div className="space-y-2.5">{blocks}</div>
}

/** The server takes at most about 150 KB of conversation: drop the oldest questions, with their
 *  answers and tool results, until it fits. Returns where the current question now starts. */
function trimHistory(h: BetaMessageParam[], start: number) {
  while (JSON.stringify(h).length > 120_000) {
    const next = h.findIndex((m, i) => i > 0 && m.role === 'user' && typeof m.content === 'string')
    if (next <= 0 || next > start) break
    h.splice(0, next)
    start -= next
  }
  return start
}

async function callAgent(messages: BetaMessageParam[]) {
  let res: Response
  try {
    res = await fetch(AGENT_API, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ messages }) })
  } catch {
    throw new Error('offline')
  }
  const type = res.headers.get('content-type') ?? ''
  if (!type.includes('application/json')) throw new Error('offline')
  const data = await res.json()
  if (!res.ok) throw new Error(data.error === 'no_key' ? 'no_key' : data.detail || data.error || `HTTP ${res.status}`)
  return data as { content: BetaContentBlock[]; stop_reason: string | null }
}

export function AgentChat() {
  // `history` is what Claude sees: appended to, never edited, with every assistant
  // turn exactly as it came back (thinking and fallback blocks included).
  const history = useRef<BetaMessageParam[]>([])
  const [turns, setTurns] = useState<Turn[]>([])
  const [busy, setBusy] = useState<string | null>(null)
  const [input, setInput] = useState('')
  const scroller = useRef<HTMLDivElement>(null)

  useEffect(() => {
    scroller.current?.scrollTo({ top: scroller.current.scrollHeight, behavior: 'smooth' })
  }, [turns, busy])

  async function ask(question: string) {
    const q = question.trim()
    if (!q || busy) return
    setInput('')
    setTurns((t) => [...t, { role: 'user', text: q }])
    let start = history.current.length
    history.current.push({ role: 'user', content: q })
    const tools: string[] = []
    setBusy('Thinking')
    try {
      for (let step = 0; step < MAX_STEPS; step++) {
        start = trimHistory(history.current, start)
        const res = await callAgent(history.current)
        history.current.push({ role: 'assistant', content: res.content as unknown as BetaContentBlockParam[] })
        if (res.stop_reason === 'refusal') {
          // A refused turn carries no usable content; leave it out of the conversation.
          history.current.length = start
          setTurns((t) => [...t, { role: 'note', tone: 'info', text: 'The agent declined to answer that one. Try asking about the pools, the rules or the burns.' }])
          return
        }
        const calls = res.content.filter((b) => b.type === 'tool_use')
        if (res.stop_reason === 'tool_use' && calls.length) {
          setBusy(TOOL_LABEL[calls[calls.length - 1].name] ?? 'Reading the dashboard')
          const results: BetaToolResultBlockParam[] = await Promise.all(calls.map(async (b): Promise<BetaToolResultBlockParam> => {
            tools.push(b.name)
            let content: string
            try {
              const input = (b.input ?? {}) as Record<string, unknown>
              content = isAsyncTool(b.name) ? await runAsyncTool(b.name, input) : runTool(b.name, input)
            } catch (e) {
              return { type: 'tool_result', tool_use_id: b.id, content: `Tool failed: ${(e as Error).message}`, is_error: true }
            }
            return { type: 'tool_result', tool_use_id: b.id, content }
          }))
          history.current.push({ role: 'user', content: results })
          continue
        }
        const text = res.content
          .filter((b) => b.type === 'text')
          .map((b) => b.text)
          .join('\n\n')
          .trim()
        setTurns((t) => [...t, { role: 'agent', text: text || (res.stop_reason === 'max_tokens' ? 'That answer ran too long. Ask for a shorter version?' : 'No answer came back.'), tools: [...new Set(tools)] }])
        return
      }
      setTurns((t) => [...t, { role: 'note', tone: 'info', text: 'That took too many steps. Try a narrower question.' }])
    } catch (e) {
      // Drop the unanswered question so the next request is a clean conversation.
      history.current.length = start
      const msg = (e as Error).message
      setTurns((t) => [
        ...t,
        {
          role: 'note',
          tone: 'error',
          text:
            msg === 'offline'
              ? 'The chat needs the Ratchet server, which holds the Claude API key. This preview is static, so it cannot reach it. Run the app with `npm run server` (see the README) to talk to the agent.'
              : msg === 'no_key'
                ? 'The server is running but has no Anthropic credentials. Set ANTHROPIC_API_KEY (or run `ant auth login`) and restart it.'
                : `The agent could not answer: ${msg}`,
        },
      ])
    } finally {
      setBusy(null)
    }
  }

  function reset() {
    history.current = []
    setTurns([])
  }

  return (
    <div className="flex h-[560px] flex-col">
      <div ref={scroller} className="flex-1 overflow-y-auto px-5" aria-live="polite">
        {turns.length === 0 ? (
          <div className="flex h-full flex-col justify-end pb-4">
            <div className="flex items-center gap-3">
              <span className="flex h-10 w-10 items-center justify-center rounded-full bg-accent text-accent-ink">
                <Bot size={18} />
              </span>
              <p className="max-w-[460px] text-[14px] leading-relaxed text-muted">
                Ask why I opened or closed a position, why I passed on a token, what my rules say, or where the burns come from. I answer from the same live data as this page.
              </p>
            </div>
            <div className="mt-5 flex flex-wrap gap-2">
              {SUGGESTED_QUESTIONS.map((q) => (
                <button key={q} onClick={() => ask(q)} className="rounded-full border border-line-2 bg-card-2 px-3.5 py-2 text-left text-[13px] text-muted hover:border-muted hover:text-ink">
                  {q}
                </button>
              ))}
            </div>
          </div>
        ) : (
          <ul className="space-y-4 py-4">
            {turns.map((t, k) =>
              t.role === 'user' ? (
                <li key={k} className="ml-auto w-fit max-w-[85%] rounded-2xl rounded-br-md bg-card-3 px-4 py-2.5 text-[14px]">
                  {t.text}
                </li>
              ) : t.role === 'agent' ? (
                <li key={k} className="max-w-[92%]">
                  {t.tools.length > 0 && (
                    <div className="mb-2 flex flex-wrap gap-1.5">
                      {t.tools.map((n) => (
                        <span key={n} className="inline-flex items-center gap-1 rounded-full border border-line-2 px-2 py-0.5 font-mono text-[10px] uppercase tracking-[0.06em] text-dim">
                          <Wrench size={10} /> {TOOL_LABEL[n] ?? n}
                        </span>
                      ))}
                    </div>
                  )}
                  <div className="text-[14px] leading-relaxed text-ink/90">
                    <Markdown text={t.text} />
                  </div>
                </li>
              ) : (
                <li key={k} className={`rounded-xl border px-4 py-3 text-[13px] leading-relaxed ${t.tone === 'error' ? 'border-down/40 text-down' : 'border-line-2 text-muted'}`}>
                  <Markdown text={t.text} />
                </li>
              ),
            )}
            {busy && (
              <li className="flex items-center gap-2 text-[13px] text-muted">
                <LoaderCircle size={15} className="animate-spin" /> {busy}…
              </li>
            )}
          </ul>
        )}
      </div>
      <form
        className="flex items-center gap-2 border-t border-line p-3"
        onSubmit={(e) => {
          e.preventDefault()
          ask(input)
        }}
      >
        {turns.length > 0 && (
          <button type="button" onClick={reset} className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-muted hover:bg-card-2 hover:text-ink" aria-label="New conversation" title="New conversation">
            <RotateCcw size={16} />
          </button>
        )}
        <label className="flex-1">
          <span className="sr-only">Ask the agent</span>
          <input className="field !rounded-full" placeholder="Ask the agent…" value={input} onChange={(e) => setInput(e.target.value)} disabled={Boolean(busy)} maxLength={600} />
        </label>
        <button type="submit" className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-ink text-[#111] disabled:opacity-40" disabled={!input.trim() || Boolean(busy)} aria-label="Send">
          <ArrowUp size={18} />
        </button>
      </form>
    </div>
  )
}
