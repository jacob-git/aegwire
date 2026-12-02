# aegWire

**Capability-scoped, reference-passing wire protocol for autonomous AI agents.**

`aegWire` is an open, zero-dependency TypeScript reference implementation and wire specification built around the [Agentic-Event-Governed (AEG)](https://jacobpallattu.com/architecture/aeg) architecture model. It defines a minimal, transport-agnostic contract across four independent roles (**Agent**, **Authority**, **Executor**, and **Data Plane**) and four wire primitives (`discover`, `simulate`, `commit`, `receipt`).

## What aegWire Targets

1. **Progressive Capability Discovery (`discover.index` -> `discover.schema`):** Separates compact capability summaries from full JSON schemas so agents only hydrate schemas they actually use.
2. **Authorized Pass-by-Reference Data Plane (`ref://`):** Passes bulk or marked sensitive (`pii`, `restricted`) payloads directly between authorized Executors via short-lived, session-bound, SHA-256-verified handles, with redaction rules for summaries, errors, and receipts.
3. **Digest-Pinned, Audience-Bound Execution (`CapabilityToken`):** Binds single-use Ed25519-signed capabilities to the receiving `executorId`, transport-authenticated caller identity, canonical `DescriptorBody` digest (including natural-language descriptions), and canonical `IntentBody` digest. *(Note: digest pinning detects descriptor changes and post-approval parameter tampering; it does not prove that an unchanged tool implementation is benign.)*
4. **Two-Phase Preview, Durable Idempotency, and Offline-Verifiable Receipts (`simulate` -> `commit` -> `receipt`):** Supports bound simulation preconditions enforced atomically with mutations, fail-closed crash recovery (`pending` -> `committed` | `failed` | `outcome_unknown`), and immutable Ed25519-signed receipts verifiable offline against an external Trust Store.

## Core Wire Flow

```text
Agent                   Authority (Policy/Approval)        Executor (Tool)         Data Plane
  |                                |                              |                     |
  |--- 1. discover.index --------->|----------------------------->| (compact summaries) |
  |--- 2. discover.schema -------->|----------------------------->| (on-demand schema)  |
  |--- 3. simulate(intent) ------->|----------------------------->| (signed preview)    |
  |--- 4. requestCapability ------>|                              |                     |
  |<-- signed CapabilityToken -----|                              |                     |
  |--- 5. commit(intent, token) -->|----------------------------->|-- authz + fetch --->|
  |<-- { replayed, receipt } ------|------------------------------|                     |
```

## Quick Start

Requires Node.js >= 22 (zero runtime dependencies; uses `node:crypto` Ed25519 and SHA-256).

```bash
npm install
npm test   # runs all 7 conformance categories + MCP 2025-06-18 bridge tests
npm run bench  # runs fair head-to-head benchmark vs MCP 2025-06-18
```

## Measured Benchmark (256 KB Chained PII Transfer)

Reproducible via `npm run bench`, comparing three strategies:
- **MCP 2025-06-18 (all-schemas, inline):** naive baseline exposing all tool schemas and passing payloads inline.
- **MCP 2025-06-18 (smart-cache + `resource_link`):** optimized MCP client caching `tools/list`, selectively exposing 2 tools to the model, and using `resource_link`.
- **aegWire v0.1:** progressive discovery, Ed25519-signed capability tokens and receipts, bound `simulate` -> `commit`, `ref://` Data Plane, and strict model-context projection (`SPEC.md` §8).

| Strategy | Catalog | Mode | Model Tokens | Wire Bytes | Round Trips | Latency (ms) | PII Bytes in Model |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| MCP 2025-06-18 (all-schemas, inline) | 200 | cold | 195,562 | 782,241 | 3 | 2.98 | 513,902 |
| MCP 2025-06-18 (smart-cache + `resource_link`) | 200 | cold | 551 | 186,554 | 3 | 0.20 | 0 |
| **aegWire v0.1** | **200** | **cold** | **691** | **12,033** | **5** | **1.22** | **0** |
| MCP 2025-06-18 (all-schemas, inline) | 200 | warm | 195,562 | 596,030 | 2 | 2.64 | 513,902 |
| MCP 2025-06-18 (smart-cache + `resource_link`) | 200 | warm | 551 | 343 | 2 | 0.01 | 0 |
| **aegWire v0.1** | **200** | **warm** | **453** | **6,860** | **3** | **1.20** | **0** |

**What the numbers show honestly:**
- **Where aegWire wins on efficiency:** On cold 200-tool discovery, `aegWire` cuts wire traffic by **~93.5%** even compared to a smart-caching MCP client (`12 KB` vs `186 KB`) because full schemas are never fetched unless selected. On warm runs, strict runtime-to-model projection keeps model context tokens lean (`453` vs `551`).
- **Where aegWire pays an explicit cost:** On warm runs, Ed25519 signing, signed tokens/receipts, and bound `simulate` add **1 extra round trip**, **~6.5 KB** of wire bytes, and **~1 ms** of local CPU latency. In exchange, `aegWire` enforces protocol-level rug-pull detection, intent binding, atomic preconditions, durable idempotency, and offline-verifiable receipts.

## Status

- [x] v0.1 Wire Specification ([SPEC.md](./SPEC.md))
- [x] Zero-dependency TypeScript Reference SDK (`src/`)
- [x] 7-Category Conformance Test Suite (`tests/conformance.test.ts`)
- [x] MCP `2025-06-18` Bridge Adapter (`src/mcp-bridge.ts`)
- [x] Fair Head-to-Head Benchmark Suite (`bench/benchmark.ts`)

## License

Apache-2.0
