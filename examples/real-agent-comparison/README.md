# Real Agent Workflow Comparison: MCP 2025-06-18 vs aegWire v0.1

Runs the exact same 4-step agent task over **real HTTP MCP `2025-06-18` and `aegWire` servers** (using the published `@pallattu/aegwire` package) across repeated runs, reporting prompt/completion/total tokens, HTTP wire bytes, round trips, p50/p95 latency, verified `successRate`, `terminatedCount`, `refusalCount`, `duplicateWriteCount`, and `writesAfterRetry` across **four** baselines:

1. `MCP (all-schemas, inline)` - non-idempotent baseline exposing all 50 schemas upfront
2. `MCP (smart-cache + resource_link)` - non-idempotent optimized MCP client
3. `MCP (smart-cache + resource_link + app-idemp)` - optimized MCP client with application-level idempotency keys
4. `aegWire v0.1` - progressive discovery (`discover.index` -> `discover.schema`), compact model projection, `ref://` Data Plane, Ed25519 tokens/receipts, and SQLite durable idempotency

## Run

Requires Node.js `^22.13.0 || >=24.0.0`.

```bash
npm install
# Deterministic local driver (5 runs, est_bytes_div_4):
npm start

# Offline regression tests:
npm test

# Live LLM comparison (reports exact API prompt/completion tokens, 3 runs; optional OPENAI_BASE_URL):
OPENAI_API_KEY=sk-... RUNS=3 npm start
```
