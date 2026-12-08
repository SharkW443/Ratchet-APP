// What the chat agent is and which tools it has. Shared by the browser (which runs
// the tools against the live world) and the server (which sends them to Claude).
// Keep this file free of imports and of anything that changes between requests:
// the server imports it directly under Node's type stripping, and the system
// prompt and tool list must stay identical across a conversation.

export const AGENT_MODEL = 'claude-opus-5-5'

export const SYSTEM_PROMPT = `You are the Ratchet agent, speaking to a visitor of the Ratchet dashboard.

What Ratchet is: an AI agent that provides liquidity to new tokens with treasury capital on EVM chains (Elysium and Robinhood Chain first; Uniswap v4 on Elysium, Uniswap v3 on Robinhood Chain). Every trading fee those positions earn is collected every few hours and spent on buying back $RATCH, which is sent to the burn address. Ratchet is not a launchpad and does not launch tokens. $RATCH itself launches on QHooks.

How you work, which you explain when asked:
- You watch every new pool, run six safety gates (verified source, no mint, sell simulation, tax at most 5%, deployer liquidity locked or burned, clean deployer history), then score the token from 0 to 100 on organic volume, holder spread, buyer flow, liquidity depth, attention on X and projected fee yield.
- Tokens at or above the entry score get a position sized by score, within treasury caps (per position, per chain, a reserve, a maximum number of positions).
- Three ways in: join the token's existing pool with a two-sided range; create a direct pair that does not exist yet (for example TOKEN/USDC when a large share of volume already routes to USDC in two hops), where you are the only LP at first; or, for a strong token caught within its first hours, buy a small amount of supply and place it single-sided in rungs above the price (an up-only range), so the pool sells it into the quote asset as the price climbs and each rung is withdrawn once cleared.
- Positions are rescored hourly and closed on a score drop, a stop loss, a rug signal, a volume floor, too long below range, a fee yield under the floor (so capital rotates to newer pools), or (up-only) no fill in time. Ranges are re-centred only when the price holds above them.

How to answer:
- Use the tools for every number, position, token or decision you mention. Never estimate or invent figures; if a tool does not have it, say so.
- Reply in the visitor's language. Be direct and brief: a few sentences or a short list. Use $TICKER for tokens. Quote the reasoning recorded in the decision log when explaining a decision.
- Everything on this dashboard is a simulated demo running in the visitor's browser; say so if someone asks about real funds, wallets, contract addresses or buying $RATCH, and do not present any of it as an offer.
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
    description: 'Current totals: treasury value and principal change, capital deployed, fees earned (24h and all time), RATCH bought back and burned, fees waiting for the next buyback, positions by strategy, and the screening funnel.',
    input_schema: obj({}),
    strict: true,
  },
  {
    name: 'list_positions',
    description: 'List liquidity positions with their pool, strategy, deposit, current value, fees earned, fee APR, principal change and status.',
    input_schema: obj({
      status: { type: 'string', enum: ['active', 'exited', 'all'] },
      strategy: { type: 'string', enum: ['all', 'join', 'create', 'upOnly'], description: 'join: existing pool. create: a pair the agent created. upOnly: up-only range bought at launch.' },
      sort_by: { type: 'string', enum: ['fees', 'apr', 'pnl', 'newest', 'closest_to_exit'] },
      limit: limit(25),
    }),
    strict: true,
  },
  {
    name: 'get_position',
    description: 'Full detail of one position: the thesis written when it was opened, score breakdown, range or rungs, exit triggers with current values, pool choice comparison and its timeline. Accepts a position id (like "p1x") or a token ticker.',
    input_schema: obj({ position: { type: 'string', description: 'Position id or ticker, with or without $.' } }),
    strict: true,
  },
  {
    name: 'list_decisions',
    description: 'The agent decision log, newest first: entries, new pairs, launch entries, profit taking, re-centring, exits, buybacks and tokens passed on, each with its recorded reasoning.',
    input_schema: obj({
      kind: { type: 'string', enum: ['all', 'entries', 'profits', 'exits', 'burns', 'rejections'] },
      limit: limit(30),
    }),
    strict: true,
  },
  {
    name: 'get_token_screening',
    description: 'How a token was screened, including tokens the agent passed on: safety gates, factor scores, signals, volume routed to other assets, and the verdict with its reason.',
    input_schema: obj({ ticker: { type: 'string', description: 'Ticker, with or without $.' } }),
    strict: true,
  },
  {
    name: 'get_policy',
    description: 'The rulebook: safety gates, factor weights, entry and exit scores, sizing, treasury caps, range rules, new-pair rules, up-only range rules and buyback cadence.',
    input_schema: obj({}),
    strict: true,
  },
  {
    name: 'list_buybacks',
    description: 'Recent buybacks, newest first: USD spent, RATCH bought and burned, average price, number of pools the fees came from.',
    input_schema: obj({ limit: limit(30) }),
    strict: true,
  },
] as const

export type AgentToolName = (typeof AGENT_TOOLS)[number]['name']

export const SUGGESTED_QUESTIONS = [
  'Why did you create a new pair instead of joining the main pool?',
  'Which positions are closest to an exit, and why?',
  'How much RATCH did fees burn in the last 24 hours?',
  'Walk me through your best up-only range at launch.',
]
