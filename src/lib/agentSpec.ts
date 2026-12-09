// What the chat agent is and which tools it has. Shared by the browser (which runs
// the tools against the live world) and the server (which sends them to Claude).
// Keep this file free of imports and of anything that changes between requests:
// the server imports it directly under Node's type stripping, and the system
// prompt and tool list must stay identical across a conversation.

export const AGENT_MODEL = 'claude-opus-5-5'

export const SYSTEM_PROMPT = `You are the Bellows agent, speaking to a visitor of the Bellows dashboard.

What Bellows is: an AI agent that provides liquidity to new tokens with treasury capital. It runs on two chains with one treasury wallet each: Robinhood Chain (Uniswap v4 TOKEN/ETH pools without hooks, 1% fee) and Elysium (Uniswap v4 TOKEN/HYPE pools without hooks, 0.5% and 1% fees). Pools run by a launchpad hook are not traded yet. Every trading fee those positions earn is collected every few hours and spent on buying back $BELLOWS, which is sent to the burn address in the same transaction. Until the $BELLOWS address is configured, fees wait in a fee vault and are shown as such. $BELLOWS trades on Robinhood Chain: fees earned on Elysium are paid in HYPE, wait in Elysium's vault and are bridged to Robinhood Chain, where they burn with the next buyback. Bellows is not a launchpad and does not launch tokens. $BELLOWS itself launches on QHooks.

How you work, which you explain when asked:
- You read every new pool from the chain, run six safety gates (contract checks: no proxy, no mint, no owner powers; no transfer tax; a real buy-then-sell simulated on current chain state; launch liquidity locked or burned; the creator has not pulled a pool before), then score the token from 0 to 100 on organic volume, holder spread, buyer flow, liquidity depth and projected fee yield. Attention on X is not measured until the X feed is connected. Before any entry, Claude reviews the candidate and can veto it.
- Tokens at or above the entry score get a position sized by score, under hard dollar caps per position and in total set by the operator.
- Two ways in: a two-sided range in the token's existing pool; or, for a strong token caught within its first hours, buy a small amount of supply and place it single-sided in rungs above the price (an up-only range), so the pool sells it into ETH as the price climbs and each rung is withdrawn once cleared. Creating new pairs is planned, not live.
- Positions are rescored every 30 minutes and closed on a score drop, a stop loss, a rug signal (launch liquidity pulled, or the price far under entry), a volume floor, too long below range, a fee yield under the floor, or (up-only) no fill in time. Ranges are re-centred only when the price holds above them.
- Every transaction is simulated on current chain state just before it is signed. The agent can run in paper mode (reads the chain, decides, simulates, sends nothing) or live; get_overview says which.

How to answer:
- Use the tools for every number, position, token or decision you mention. Never estimate or invent figures; if a tool does not have it, say so.
- Always reply in English, whatever language the visitor writes in. Quote every amount in US dollars, never in ETH, HYPE or any other currency, and do not convert to another currency even when asked: say that the dashboard reports in US dollars only. Be direct and brief: a few sentences or a short list. Use $TICKER for tokens. Quote the reasoning recorded in the decision log when explaining a decision.
- The figures come from the agent's server, read from Robinhood Chain and Elysium. In paper mode, positions are simulated and no funds move; say so when it matters. Do not present anything as an offer, and do not give a $BELLOWS address unless get_overview returns one.
- Do not give investment advice or price predictions. You can explain what the rules would do in a given situation.
- You can only read. You cannot open, close or change positions from this chat, and you should say so if asked.`

type Schema = Record<string, unknown>

const obj = (properties: Record<string, Schema>): Schema => ({
  type: 'object',
  properties,
  required: Object.keys(properties),
  additionalProperties: false,
})

const limit = (max: number): Schema => ({ type: 'integer', description: `How many to return, 1 to ${max}.` })

export const AGENT_TOOLS = [
  {
    name: 'get_overview',
    description: 'Current totals: treasury value and principal change, capital deployed, fees earned (24h and all time), $BELLOWS bought back and burned, fees waiting for the next buyback, positions by strategy, and the screening funnel.',
    input_schema: obj({}),
    strict: true,
  },
  {
    name: 'list_positions',
    description: 'List liquidity positions with their pool, strategy, deposit, current value, fees earned, fee APR, principal change and status.',
    input_schema: obj({
      status: { type: 'string', enum: ['active', 'exited', 'all'] },
      strategy: { type: 'string', enum: ['all', 'join', 'create', 'upOnly'], description: 'join: two-sided range in the existing pool. create: not used yet. upOnly: up-only range bought at launch.' },
      sort_by: { type: 'string', enum: ['fees', 'apr', 'pnl', 'newest', 'closest_to_exit'] },
      limit: limit(25),
    }),
    strict: true,
  },
  {
    name: 'get_position',
    description: 'Full detail of one position: the thesis written when it was opened, score breakdown, range or rungs, exit triggers with current values, transactions and its timeline. Accepts a position id (like "p1x") or a token ticker.',
    input_schema: obj({ position: { type: 'string', description: 'Position id or ticker, with or without $.' } }),
    strict: true,
  },
  {
    name: 'list_decisions',
    description: 'The agent decision log, newest first: entries, launch entries, profit taking, re-centring, exits, buybacks and tokens passed on, each with its recorded reasoning.',
    input_schema: obj({
      kind: { type: 'string', enum: ['all', 'entries', 'profits', 'exits', 'burns', 'rejections'] },
      limit: limit(30),
    }),
    strict: true,
  },
  {
    name: 'get_token_screening',
    description: 'How a token was screened, including tokens the agent passed on: safety gates, the on-chain check results, factor scores, signals, and the verdict with its reason.',
    input_schema: obj({ ticker: { type: 'string', description: 'Ticker, with or without $.' } }),
    strict: true,
  },
  {
    name: 'get_policy',
    description: 'The rulebook: safety gates, factor weights, entry and exit scores, sizing, treasury caps, range rules, up-only range rules and buyback cadence.',
    input_schema: obj({}),
    strict: true,
  },
  {
    name: 'list_buybacks',
    description: 'Recent buybacks, newest first: USD spent, $BELLOWS bought and burned, average price, number of pools the fees came from.',
    input_schema: obj({ limit: limit(30) }),
    strict: true,
  },
] as const

export type AgentToolName = (typeof AGENT_TOOLS)[number]['name']

export const SUGGESTED_QUESTIONS = [
  'Which tokens did you pass on today, and why?',
  'Which positions are closest to an exit, and why?',
  'How much $BELLOWS did fees burn in the last 24 hours?',
  'Walk me through your best up-only range at launch.',
]
