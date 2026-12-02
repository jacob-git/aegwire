# aegWire

**Lower model-context overhead for agent workflows, with durable authorization and verifiable execution receipts.**

`aegWire` is an open, zero-dependency TypeScript wire protocol and reference implementation built around the [Agentic-Event-Governed (AEG)](https://jacobpallattu.com/architecture/aeg) architecture model.

## Why aegWire

Tool-calling agent workflows often pay two heavy efficiency taxes: loading full JSON schemas for every registered tool upfront, and shuttling large or sensitive payloads back through the LLM context between tool calls.

`aegWire` addresses model-context and wire efficiency first, and layers durable execution safety on the same four primitives (`discover`, `simulate`, `commit`, `receipt`):

1. **Progressive Capability Discovery (`discover.index` -> `discover.schema`):** Exposes compact capability summaries first and hydrates full JSON schemas only for selected tools, cutting cold discovery wire traffic when large catalogs are registered.
2. **Pass-by-Reference Data Plane (`ref://`) and Model Context Projection:** Keeps bulk and marked sensitive (`pii`, `restricted`) payloads in a scoped Data Plane and projects only compact handle summaries into model context, keeping signatures, capability tokens, and receipt envelopes in the runtime.
3. **Additional Capabilities (Durable Authorization and Receipts):** Adds Ed25519-signed, audience-bound, digest-pinned `CapabilityToken`s (detecting descriptor changes and post-approval parameter tampering, though not proving unchanged tool code is benign), two-phase `simulate` -> `commit` with atomic preconditions, `node:sqlite` durable idempotency and crash recovery (`outcome_unknown`), and offline-verifiable receipts against an external Trust Store.

## Measured Benchmark (256 KB Chained PII Fixture)

Reproducible via `npm run bench`. Token counts are **estimates** computed as `ceil(utf8Bytes / 4)` alongside exact wire bytes. Comparing three strategies:
- **MCP 2025-06-18 (all-schemas, inline):** exposes all tool schemas upfront and passes payloads inline.
- **MCP 2025-06-18 (smart-cache + `resource_link`):** optimized MCP client caching `tools/list`, selectively exposing 2 tools to the model, and using `resource_link`.
- **aegWire v0.1:** progressive discovery, Ed25519-signed capability tokens and receipts, bound `simulate` -> `commit`, `ref://` Data Plane, and strict model-context projection (`SPEC.md` §8).

| Strategy | Catalog | Mode | Est. Model Tokens (`bytes/4`) | Wire Bytes | Round Trips | Latency (ms) | Fixture PII Bytes in Projected Context |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| MCP 2025-06-18 (all-schemas, inline) | 200 | cold | 195,562 | 782,241 | 3 | 2.98 | 513,902 |
| MCP 2025-06-18 (smart-cache + `resource_link`) | 200 | cold | 551 | 186,554 | 3 | 0.20 | 0 |
| **aegWire v0.1** | **200** | **cold** | **691** | **12,033** | **5** | **1.22** | **0** |
| MCP 2025-06-18 (all-schemas, inline) | 200 | warm | 195,562 | 596,030 | 2 | 2.64 | 513,902 |
| MCP 2025-06-18 (smart-cache + `resource_link`) | 200 | warm | 551 | 343 | 2 | 0.01 | 0 |
| **aegWire v0.1** | **200** | **warm** | **453** | **6,860** | **3** | **1.20** | **0** |

**What the numbers show honestly:**
- **Where aegWire wins:** On cold 200-tool discovery, `aegWire` cuts wire traffic by **~93.5%** even compared to a smart-caching MCP client (`12 KB` vs `186 KB`) because full schemas are never fetched unless selected. On warm runs, strict runtime-to-model projection keeps estimated model context tokens lean (`453` vs `551`) with 0 fixture PII bytes in the projected model context.
- **Where aegWire pays an explicit cost:** On warm runs, Ed25519 signing, signed tokens/receipts, and bound `simulate` add **1 extra round trip**, **~6.5 KB** of wire bytes, and **~1 ms** of local CPU latency in exchange for protocol-level rug-pull detection, intent binding, atomic preconditions, durable idempotency, and offline-verifiable receipts.

## Quick Start

Requires **Node.js `^22.13.0 || >=24.0.0`** (zero runtime dependencies; uses flag-free built-in `node:crypto`, `node:http`, and `node:sqlite`).

```bash
npx @pallattu/aegwire demo
```

Or from the repository:

```bash
npm install
npm test       # runs all 7 conformance categories, MCP 2025-06-18 bridge, and SQLite/HTTP tests
npm run demo   # runs the cross-process HTTP + SQLite durable demo locally
npm run bench  # runs fair head-to-head benchmark vs MCP 2025-06-18
```

### What `npm run demo` Demonstrates
1. **Separate OS processes over HTTP:** Agent and Executor run in independent Node processes.
2. **Fixture PII isolation with visible token estimates:** A ~197 KB PII fixture (~49,231 est. tokens if inlined) projects to ~60 est. model tokens (`bytes/4`) with 0 fixture PII bytes in the projected model context.
3. **Token usage limits surviving restarts:** A `maxUses: 2` read token survives an Executor restart; the 3rd call fails with `TOKEN_EXHAUSTED`.
4. **Restart-safe mutation replay:** Retrying a committed refund after an Executor restart returns `replayed: true` with 0 duplicate writes and passes offline Evidence Bundle verification.
5. **Fail-closed crash recovery:** A hard Executor crash after a downstream write transitions `pending` to `outcome_unknown` on restart and prevents blind re-execution.

## Examples (Using the Published `@pallattu/aegwire` Package)

- **[examples/wrap-existing-mcp](./examples/wrap-existing-mcp):** Minimal example wrapping an existing MCP `2025-06-18` server behind an `aegWire` HTTP Executor with automatic `ref://` PII isolation.
- **[examples/real-agent-comparison](./examples/real-agent-comparison):** End-to-end 4-step workflow (`discover -> export -> analyze -> update + retry`) running over real HTTP MCP `2025-06-18` and `aegWire` servers across cold/warm caches, comparing model tokens (supports live `OPENAI_API_KEY` or deterministic local driver), HTTP wire bytes, round trips, latency, and duplicate-write safety on retry.

## Specification and Status

Read the full v0.1 specification in [SPEC.md](./SPEC.md).

- [x] v0.1 Wire Specification ([SPEC.md](./SPEC.md))
- [x] Zero-dependency TypeScript Reference SDK (`src/`)
- [x] HTTP Transport (`src/http-transport.ts`) and `node:sqlite` Durable Store (`src/store.ts`)
- [x] Cross-Process Durable Demo (`npm run demo`, `demo/`)
- [x] 7-Category Conformance Test Suite + SQLite/HTTP Integration Tests (`tests/`)
- [x] MCP `2025-06-18` Bridge Adapter (`src/mcp-bridge.ts`)
- [x] Fair Head-to-Head Benchmark Suite (`bench/benchmark.ts`)

## License

Apache-2.0
