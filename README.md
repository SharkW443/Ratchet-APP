# Ratchet

An AI agent that provides liquidity to new tokens on Elysium and Robinhood Chain with treasury capital. Every trading fee its positions earn buys back and burns `$RATCH`. Revenue comes from volume in the pools, not from launching tokens.

This repository is the dashboard: live overview, pools, pool detail, the agent's rulebook and decision log, the burn page, docs, and an "Ask the agent" chat. Everything except the chat runs on a simulated market in the browser.

## Run it

```bash
npm install
npm run dev            # dashboard on http://localhost:5173
```

The chat needs the server, which holds the Claude API key and relays the conversation:

```bash
ant auth login         # or set ANTHROPIC_API_KEY
npm run server         # http://localhost:8787, proxied from the dev server at /api
```

For production, `npm start` builds the app and serves it together with `/api/agent` on one port (`PORT`, default 8787).

## How it is put together

| Path | What it is |
| --- | --- |
| `src/lib/policy.ts` | The rulebook: safety gates, factor weights, entry and exit scores, sizing, caps, range rules, new-pair rules, up-only range rules, buyback cadence. The simulation, the pages and the chat all read it. |
| `src/lib/world.ts` | The simulation: new tokens appear, the agent screens them, opens positions (join, create a pair, or up-only at launch), manages ranges, exits, collects fees and burns RATCH. Seeded, so the 21-day history is the same on every load; then it runs live. |
| `src/lib/univ3.ts` | Concentrated-liquidity math for positions and rungs. |
| `src/lib/agentSpec.ts` | The chat agent's system prompt and tool definitions (read-only, strict schemas). Shared by the browser and the server. |
| `src/lib/agentTools.ts` | Runs those tools in the browser against the live simulation. |
| `server/index.ts` | Node server (type stripping, no build step). Sends the conversation to Claude via the Messages API with server-side refusal fallbacks enabled, and serves `dist/`. |
| `src/lib/config.ts` | Product name, token, launch venue (`QHooks`) and links. Set `LAUNCH_URL` once the launch page exists. |

### Why the chat uses the Messages API

The chat's tools read the simulated world, which lives in the visitor's browser. So the browser runs the tool loop and the server only holds the key. For the production agent, which runs on its own schedule against real chain data, a hosted agent with scheduled runs is the better fit.

## What is simulated

Tokens, prices, swaps, positions, fees, buybacks and the RATCH price are all generated in the browser. Nothing connects to a chain or moves funds. To go live, the simulation is replaced by:

- indexers for pool creation on each chain
- a treasury wallet with spending limits
- an execution service that enforces `policy.ts` on every transaction
- a burn contract
