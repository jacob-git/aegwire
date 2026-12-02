# aegWire Protocol Specification (v0.1 Draft)

**Status:** Draft (v0.1.0)
**Author:** Jacob George
**License:** Apache-2.0

## 1. Overview

`aegWire` is an open, transport-agnostic wire protocol for autonomous agent execution. It addresses four recurring challenges in tool-calling protocols:

1. **Schema Token Overhead:** Loading full JSON schemas for every available tool into a model context on every turn consumes context budget and latency.
2. **Data-Plane Coupling:** Passing large or sensitive payloads through the LLM context between tool calls increases token cost and expands data exposure.
3. **Weak Execution Trust Boundaries:** Untrusted tool descriptions, self-declared safety hints, and coarse bearer tokens make it difficult to detect descriptor changes or bind approval to exact execution parameters.
4. **Ambiguous Mutating Execution:** Single-phase tool calls lack standardized dry-run preconditions, durable idempotency semantics, and independently verifiable execution receipts.

`aegWire` preserves four core roles and four core wire primitives:

- `discover`: Progressive capability discovery (`discover.index` for compact summaries, `discover.schema` for on-demand full descriptors).
- `simulate`: Side-effect-free preview returning a blast-radius summary, an `intentDigest`, and an optional signed `SimulationRecord` with resource preconditions.
- `commit`: Execution gated by an audience-bound, signed `CapabilityToken`, descriptor digest pinning, durable idempotency, atomic precondition enforcement, and authorized `ref://` Data Handles.
- `receipt`: Immutable, signed execution receipt retrievable via `receipt.get` and verifiable offline against an externally configured trust store.

### 1.1 Scope and Non-Goals

Digest pinning detects changes to a tool's published descriptor between discovery/approval and execution. It does **not** prove that an unchanged tool implementation is benign or bug-free. Similarly, `ref://` handles isolate bulk and marked sensitive payloads from the model context when implementations follow the redaction rules in §4.2, but the wire protocol cannot prevent a buggy or malicious tool from copying secrets into an unredacted text field. Offline signature verification proves that trusted Authority and Executor keys signed consistent records; it does not independently prove that the Executor honored resource preconditions without external state observation.

## 2. Terminology and Normative Language

The key words `MUST`, `MUST NOT`, `REQUIRED`, `SHOULD`, `SHOULD NOT`, and `MAY` in this document are to be interpreted as described in RFC 2119.

### 2.1 Roles

`aegWire` defines four logically distinct roles. Deployments may co-locate roles, but the wire contract preserves their separation:

- **Agent (Caller):** The orchestrating workload or LLM runtime that discovers capabilities and proposes intents.
- **Authority (Policy / Approval Plane):** An independent component (policy engine, human approval service, or risk evaluator) that evaluates an intent (and optional `SimulationRecord`) and issues a signed `CapabilityToken`. The Agent `MUST NOT` hold the Authority's signing key.
- **Executor (Tool / Service Endpoint):** The server hosting capabilities, identified by a canonical `executorId` (URI or URN). It authenticates callers, validates `CapabilityToken`s, enforces digest pinning, durable idempotency, and atomic preconditions, performs side effects, and emits signed `Receipt`s.
- **Data Plane (Reference Store):** A scoped object store holding payloads referenced by `ref://` handles so bulk or sensitive bytes move directly between authorized Executors rather than through the LLM context.

### 2.2 Caller Authentication

Signed caller-supplied fields inside a JSON payload (such as `actor`) do **not** authenticate the caller. Every transport binding `MUST` authenticate the calling workload and end-user principal context (for example, via mTLS client certificates, SPIFFE SVIDs, or a verified gateway session token) so the Executor derives an authenticated `(callerAgentId, callerPrincipalId, callerSessionId)` tuple independently of the request body.

## 3. Wire Framing, Envelopes, and Canonicalization

### 3.1 Request, Response, and Error Envelopes

`aegWire` messages are UTF-8 encoded JSON objects over any request-response or bidirectional transport (HTTP/2, WebSockets, stdio, or gRPC).

Request envelope:
```json
{
  "protocol": "aegwire/0.1",
  "messageId": "msg_01J9A...",
  "timestamp": "2026-12-01T21:00:00Z",
  "type": "discover.index | discover.schema | simulate | commit | receipt.get",
  "payload": {}
}
```

Success response envelope:
```json
{
  "protocol": "aegwire/0.1",
  "messageId": "msg_01J9B...",
  "inReplyTo": "msg_01J9A...",
  "timestamp": "2026-12-01T21:00:01Z",
  "ok": true,
  "payload": {}
}
```

Error response envelope:
```json
{
  "protocol": "aegwire/0.1",
  "messageId": "msg_01J9C...",
  "inReplyTo": "msg_01J9A...",
  "timestamp": "2026-12-01T21:00:01Z",
  "ok": false,
  "error": {
    "code": "DESCRIPTOR_MISMATCH",
    "message": "Active capability descriptor digest does not match request.",
    "retryable": false,
    "details": {}
  }
}
```

Normative rules:
- Error `message` and `details` fields `MUST NOT` include raw `pii` or `restricted` data values.
- `retryable: true` `MUST` only be set when retrying with the same `idempotencyKey` (or a fresh discovery/simulation) is safe under this specification.

### 3.2 Canonical Serialization and Digests

RFC 8785 (JSON Canonicalization Scheme, JCS) defines how a JSON value is serialized to bytes. This specification defines the **exact JSON body object** serialized for every digest and signature:

1. Every digest is computed as `sha256:<lowercase-hex>` over the UTF-8 JCS bytes of the specified body object.
2. Every signature is computed using Ed25519 over the UTF-8 JCS bytes of the specified body object, encoded as unpadded base64url in `sig`.
3. Implementations `MUST` serialize each explicitly defined body object **in full**, preserving all nested fields (including `descriptorDigest` where it appears inside `IntentBody`, `SimulationBody`, `CapabilityTokenBody`, and `ReceiptBody`). Only the enclosing wrapper or envelope fields (`messageId`, `inReplyTo`, `timestamp`, `replayed`, wrapper-level `descriptorDigest`, `simulationDigest`, `signature`, `executorSignature`) are outside the serialized body.

| Artifact | Exact Hashed / Signed Body Object | Enclosing Wrapper Fields (Not Signed) |
| :--- | :--- | :--- |
| `descriptorDigest` | `DescriptorBody` (§4.1.2) | `descriptorDigest` |
| `intentDigest` | `IntentBody` (§4.3.1) | Envelope headers |
| `simulationDigest` / `SimulationRecord.executorSignature` | `SimulationBody` (§4.3.2) | `simulationDigest`, `executorSignature` |
| `CapabilityToken.signature` | `CapabilityTokenBody` (§4.4) | `signature` |
| `Receipt.executorSignature` | `ReceiptBody` (§4.6.1) | `executorSignature`, `replayed` |

## 4. Core Wire Primitives

### 4.1 Progressive Capability Discovery (`discover`)

Discovery is split into two calls so the Agent only loads full schemas for capabilities it actually intends to invoke.

#### 4.1.1 Index Request (`discover.index`)

Request payload:
```json
{
  "namespace": "payments.*",
  "query": "refund customer invoice",
  "limit": 10
}
```

Response payload:
```json
{
  "executorId": "urn:aegwire:executor:payments-prod",
  "capabilities": [
    {
      "id": "payments.refund.create",
      "version": "1.2.0",
      "summary": "Issue a full or partial refund for a settled invoice",
      "effectClass": "mutating",
      "requiresApproval": true,
      "simulationSupport": "bound",
      "descriptorDigest": "sha256:9f86d081884c7d659a2feaa0c55ad015..."
    }
  ]
}
```

Normative rules:
- `effectClass` `MUST` be one of `read_only`, `mutating`, or `destructive`.
- `simulationSupport` `MUST` be one of `bound` (signed preview plus atomic precondition enforcement), `advisory` (preview only, not enforced at commit), or `unavailable`.
- `discover.index` `MUST NOT` include `inputSchema` or `outputSchema`.

#### 4.1.2 On-Demand Schema Hydration and `DescriptorBody` (`discover.schema`)

Request payload:
```json
{
  "capabilityIds": ["payments.refund.create"]
}
```

Response payload returns an array of `{ descriptorBody, descriptorDigest }` entries:
```json
{
  "executorId": "urn:aegwire:executor:payments-prod",
  "schemas": [
    {
      "descriptorBody": {
        "id": "payments.refund.create",
        "version": "1.2.0",
        "summary": "Issue a full or partial refund for a settled invoice",
        "description": "Refunds a settled invoice up to the captured amount. Does not affect other invoices.",
        "effectClass": "mutating",
        "requiresApproval": true,
        "simulationSupport": "bound",
        "inputSchema": {
          "type": "object",
          "required": ["invoiceId", "amountCents", "currency"],
          "properties": {
            "invoiceId": { "type": "string" },
            "amountCents": { "type": "integer", "minimum": 1 },
            "currency": { "type": "string", "enum": ["USD", "EUR"] },
            "auditAttachment": { "$ref": "aegwire://types/DataRef" }
          }
        },
        "outputSchema": {
          "type": "object",
          "properties": {
            "refundId": { "type": "string" },
            "status": { "type": "string" }
          }
        }
      },
      "descriptorDigest": "sha256:9f86d081884c7d659a2feaa0c55ad015..."
    }
  ]
}
```

Normative rules:
- `descriptorDigest` `MUST` equal `SHA-256(JCS(descriptorBody))`.
- Because `summary`, `description`, `effectClass`, `requiresApproval`, `simulationSupport`, `inputSchema`, and `outputSchema` are all inside `descriptorBody`, any modification to a tool's natural-language description or metadata changes `descriptorDigest` and is detectable.
- Clients and Authorities `MUST` recompute `SHA-256(JCS(descriptorBody))` and reject responses whose `descriptorDigest` does not match.

### 4.2 Pass-by-Reference Data Handles (`DataRef`) and Isolation Rules

Any input or output field typed as `aegwire://types/DataRef` carries an opaque handle:

```json
{
  "uri": "ref://dp.internal/obj_98a7bc",
  "sessionId": "sess_9012",
  "contentType": "application/json",
  "byteLength": 5242880,
  "sha256": "sha256:4b227777d4dd1fc61c6f884f48641d02...",
  "sensitivity": "pii",
  "summary": "14,200 settled invoice rows (columns: invoice_id, amount_cents, customer_hash)",
  "expiresAt": "2026-12-01T21:15:00Z"
}
```

#### 4.2.1 Sensitivity Vocabulary

`sensitivity` `MUST` be one of:
- `public`: Safe for unrestricted display or logging.
- `internal`: Organization-internal operational data.
- `confidential`: Business-sensitive non-PII data (pricing, contracts, credentials metadata).
- `pii`: Personally identifiable information.
- `restricted`: Regulated secrets, raw credentials, payment instrument numbers, or protected health data.

#### 4.2.2 `DataRef` Authorization and Consumption Order

A `CapabilityToken` authorizes `DataRef` access via `allowedDataRefs`:
```json
"allowedDataRefs": [
  {
    "uri": "ref://dp.internal/obj_98a7bc",
    "operations": ["read"],
    "maxBytes": 10485760,
    "allowedSensitivities": ["internal", "pii"]
  }
]
```

Before accessing any `DataRef` for a new execution, the Executor `MUST` enforce these steps in strict order:
1. **Authorize before fetch:** Verify `DataRef.uri` matches an `allowedDataRefs` entry with the required operation (`read` or `write`), `DataRef.sensitivity` is permitted by `allowedSensitivities`, `DataRef.byteLength <= maxBytes` (if set), `DataRef.sessionId === actor.sessionId`, and `now < DataRef.expiresAt`. Fail closed with `DATAREF_UNAUTHORIZED` or `DATAREF_EXPIRED` **without** issuing a fetch to the Data Plane.
2. **Verify integrity before consumption:** After fetching bytes from the Data Plane, compute SHA-256 over the received bytes and confirm exact equality with `DataRef.sha256` (and actual length `<= maxBytes`) **before** parsing or passing bytes to capability logic. On mismatch, discard the bytes and fail with `DATAREF_INTEGRITY_FAILED`.

#### 4.2.3 Context Isolation Rules for Summaries, Small Outputs, Errors, and Receipts

`DataRef` handles isolate bulk payloads, but small sensitive values can still leak through text fields if unconstrained. Implementations `MUST` follow these rules:
- **Small sensitive outputs:** Any output classified as `pii` or `restricted` `MUST` be returned as a `DataRef` handle (regardless of byte length) or redacted before entering the Agent context.
- **Summaries:** `DataRef.summary` `MUST` contain only structural metadata (counts, schema/column names, non-sensitive aggregates) and `MUST NOT` contain raw `pii` or `restricted` values.
- **Errors and Receipts:** Error messages (`error.message`, `error.details`) and `ReceiptBody.result` `MUST NOT` inline raw `pii` or `restricted` payloads. `ReceiptBody.result` carries `DataRef` handles or redacted output, `ReceiptBody.resultDigest` pins `JCS(ReceiptBody.result)`, and `DataRef.sha256` pins the referenced raw bytes stored in the Data Plane.

### 4.3 Two-Phase Preview (`simulate`) and Simulation Binding

#### 4.3.1 `IntentBody` and `intentDigest`

An `IntentBody` is the exact canonical JSON object:
```json
{
  "audience": "urn:aegwire:executor:payments-prod",
  "capabilityId": "payments.refund.create",
  "descriptorDigest": "sha256:9f86d081884c7d659a2feaa0c55ad015...",
  "idempotencyKey": "idem_77f2a9c1",
  "arguments": {
    "invoiceId": "inv_10492",
    "amountCents": 4500,
    "currency": "USD"
  },
  "actor": {
    "principalId": "user:alice@example.com",
    "agentId": "agent:billing-assistant-v2",
    "sessionId": "sess_9012"
  }
}
```

For `read_only` calls without an idempotency key, `idempotencyKey` `MAY` be `null`. `intentDigest` `MUST` equal `SHA-256(JCS(intentBody))`.

#### 4.3.2 `simulate` Request and Signed `SimulationRecord`

`simulate` takes `{ "intentBody": { ... } }` as its request payload. It `MUST NOT` produce external side effects.

If `intentBody.audience !== executorId`, the Executor `MUST` reject with `AUDIENCE_MISMATCH`. If the Executor's active `descriptorDigest` does not match `intentBody.descriptorDigest`, the Executor `MUST` reject with `DESCRIPTOR_MISMATCH`. If the capability has `simulationSupport: "unavailable"`, the Executor `MUST` return error `SIMULATION_UNAVAILABLE`.

Otherwise, the Executor returns a `SimulationRecord` containing a `simulationBody`, `simulationDigest`, and `executorSignature`:

```json
{
  "simulationBody": {
    "simulationId": "sim_01J9...",
    "mode": "bound",
    "audience": "urn:aegwire:executor:payments-prod",
    "capabilityId": "payments.refund.create",
    "descriptorDigest": "sha256:9f86d081884c7d659a2feaa0c55ad015...",
    "intentDigest": "sha256:e3b0c44298fc1c149afbf4c8996fb924...",
    "preview": {
      "reversible": false,
      "estimatedBlastRadius": "single_record",
      "affectedResources": ["invoice:inv_10492"],
      "summary": "Will refund $45.00 USD to original payment method for inv_10492"
    },
    "preconditions": [
      { "resource": "invoice:inv_10492", "version": "etag:v42" }
    ],
    "simulatedAt": "2026-12-01T21:00:05Z",
    "expiresAt": "2026-12-01T21:05:00Z"
  },
  "simulationDigest": "sha256:7a9b...",
  "executorSignature": {
    "alg": "Ed25519",
    "kid": "exec-payments-2026",
    "sig": "base64url..."
  }
}
```

#### 4.3.3 Bound vs. Advisory Simulation Semantics

- **Bound Simulation (`mode: "bound"`):** When approval depends on the preview, the Authority `MUST` verify `SimulationRecord.executorSignature` against a trusted Executor public key, verify `simulationBody.intentDigest` matches `IntentBody`, and include `simulationBinding` (`simulationDigest`, `expiresAt`, `requiredPreconditions`) inside `CapabilityTokenBody`. At `commit` (for a new execution), the Executor `MUST` verify `now < tokenBody.simulationBinding.expiresAt` (`SIMULATION_EXPIRED`) and enforce every entry in `tokenBody.simulationBinding.requiredPreconditions` **atomically with the downstream mutation** (via conditional writes such as `If-Match` / CAS, or a transaction/lock spanning both the version check and the write). If a precondition fails at execution time, the Executor `MUST` perform zero side effects and fail with `PRECONDITION_FAILED`.
- **Advisory Simulation (`mode: "advisory"`):** The preview is informational and may become stale between `simulate` and `commit`. Authorities relying on advisory previews `MUST` treat them as non-binding hints.

### 4.4 Authority Issuance (`CapabilityToken`)

The Authority evaluates `IntentBody` (and optional `SimulationRecord`) and signs `CapabilityTokenBody`:

```json
{
  "tokenBody": {
    "tokenId": "cap_01J9...",
    "issuer": "urn:aegwire:authority:corp-policy",
    "audience": "urn:aegwire:executor:payments-prod",
    "subject": "agent:billing-assistant-v2",
    "onBehalfOf": "user:alice@example.com",
    "sessionId": "sess_9012",
    "capabilityId": "payments.refund.create",
    "effectClass": "mutating",
    "descriptorDigest": "sha256:9f86d081884c7d659a2feaa0c55ad015...",
    "intentDigest": "sha256:e3b0c44298fc1c149afbf4c8996fb924...",
    "idempotencyKey": "idem_77f2a9c1",
    "simulationBinding": {
      "simulationDigest": "sha256:7a9b...",
      "expiresAt": "2026-12-01T21:05:00Z",
      "requiredPreconditions": [
        { "resource": "invoice:inv_10492", "version": "etag:v42" }
      ]
    },
    "allowedDataRefs": [],
    "maxUses": 1,
    "issuedAt": "2026-12-01T21:00:10Z",
    "expiresAt": "2026-12-01T21:05:00Z",
    "policyVersion": "billing-policy@2026.11"
  },
  "signature": {
    "alg": "Ed25519",
    "kid": "auth-key-2026-q4",
    "sig": "base64url..."
  }
}
```

Normative rules:
- `signature` `MUST` be an Ed25519 signature over `JCS(tokenBody)`.
- `audience` `MUST` identify the exact target Executor (`executorId`).
- For `mutating` and `destructive` capabilities: `intentDigest` and `idempotencyKey` are `REQUIRED`, `maxUses` `MUST` be `1`, and wildcard capability IDs (`*`) `MUST NOT` be accepted.
- For `read_only` capabilities (§4.5.1): `intentDigest` and `idempotencyKey` `MAY` be `null` for reusable session-scoped read tokens (`maxUses >= 1`), while `audience`, `subject`, `onBehalfOf`, `sessionId`, `capabilityId`, `descriptorDigest`, and `allowedDataRefs` remain `REQUIRED`.

### 4.5 Execution (`commit`) and Durable Retry Semantics

#### 4.5.1 `commit` Request Payload and Execution Paths

The `commit` request payload is:
```json
{
  "intentBody": { "...": "..." },
  "capabilityToken": {
    "tokenBody": { "...": "..." },
    "signature": { "...": "..." }
  }
}
```

- **Read-Only (`effectClass: "read_only"`):** Agents `MAY` skip `simulate` and call `commit` directly with a valid `read_only` `CapabilityToken`. If `intentBody.idempotencyKey` is `null`, the Executor atomically enforces `maxUses` (§4.5.3) and returns a signed `Receipt` without durable idempotency storage.
- **Mutating / Destructive (`mutating`, `destructive`):** Agents `MUST` supply a non-null `idempotencyKey` and a `maxUses: 1` `CapabilityToken` bound to `intentDigest`. If `requiresApproval` is true and `simulationSupport` is `bound`, the Executor `MAY` require `simulationBinding` to be present on the token.

#### 4.5.2 Mandatory Verification Order (Replay-Safe)

To prevent a successful mutation from breaking its own dropped-response retries (for example, when a committed write advances a resource ETag or a `DataRef` later expires), verification `MUST` execute in three phases:

**Phase A: Authentication and Request Binding**
1. **Signature and Trust:** Verify `capabilityToken.signature` over `JCS(tokenBody)` using a trusted Authority public key (`TOKEN_INVALID`).
2. **Expiry and Revocation:** Verify `now < tokenBody.expiresAt` (`TOKEN_EXPIRED`) and check revocation status (`TOKEN_REVOKED`). *(If the original token has expired after a dropped response, the caller `MUST` switch to `receipt.get` (§4.6.2) to retrieve the stored receipt rather than retrying `commit`.)*
3. **Audience Binding:** Verify `tokenBody.audience === executorId` and `intentBody.audience === executorId` (`AUDIENCE_MISMATCH`).
4. **Authenticated Caller Binding:** Verify `tokenBody.subject`, `tokenBody.onBehalfOf`, and `tokenBody.sessionId` match both the transport-authenticated caller identity (§2.2) and `intentBody.actor` (`CALLER_MISMATCH`).
5. **Token-Field Consistency:** Verify `tokenBody.capabilityId === intentBody.capabilityId`, `tokenBody.descriptorDigest === intentBody.descriptorDigest`, and (when `tokenBody.idempotencyKey` is non-null) `tokenBody.idempotencyKey === intentBody.idempotencyKey` (`TOKEN_INVALID`).
6. **Intent Binding:** Compute `computedIntentDigest = SHA-256(JCS(intentBody))`. When `tokenBody.intentDigest` is non-null, verify exact equality (`INTENT_MISMATCH`).

**Phase B: Existing Idempotency Record Resolution (When `intentBody.idempotencyKey` is non-null)**
7. Look up `(executorId, intentBody.actor.principalId, intentBody.capabilityId, intentBody.idempotencyKey)` in durable storage:
   - If a record exists with a **different** `intentDigest`, reject with `IDEMPOTENCY_CONFLICT` (even when the request carries a newly issued, valid `CapabilityToken`).
   - If a record exists with the **same** `intentDigest` and state `pending`, return `EXECUTION_IN_PROGRESS` (`retryable: true`).
   - If a record exists with the **same** `intentDigest` and terminal state (`committed`, `failed`, or `outcome_unknown`), return the stored immutable `Receipt` wrapped in `{ replayed: true, receipt }` **without** re-running Phase C checks or consuming another `maxUses` count.

**Phase C: New Execution Authorization and Atomic Execution (Only when no idempotency record exists)**
8. **Descriptor Pinning:** Verify `intentBody.descriptorDigest` matches the Executor's currently active `descriptorDigest` (`DESCRIPTOR_MISMATCH`).
9. **Simulation Expiry:** If `tokenBody.simulationBinding` is present, verify `now < tokenBody.simulationBinding.expiresAt` (`SIMULATION_EXPIRED`).
10. **DataRef Pre-Authorization:** Validate all `DataRef` arguments against `allowedDataRefs`, `sessionId`, and `expiresAt` before fetching bytes (§4.2.2).
11. **Atomic `maxUses` and Pending Claim (§4.5.3).**
12. **Atomic Precondition Check + Execution:** If `tokenBody.simulationBinding.requiredPreconditions` is present, enforce preconditions atomically with the downstream mutation (§4.3.3).

#### 4.5.3 Durable Idempotency, Atomic `maxUses`, Concurrency, and Crash Recovery

- **Idempotency Scope and Retention:** Records are keyed by `(executorId, principalId, capabilityId, idempotencyKey)` and retained for at least `idempotencyRetentionSeconds` (RECOMMENDED minimum: 86,400 seconds / 24 hours, and `MUST` be `>=` maximum token TTL).
- **Atomic `maxUses` Enforcement (Reads and Mutations):** The Executor maintains a durable atomic counter keyed by `tokenId`.
  - For `read_only` calls with `idempotencyKey: null`, the Executor atomically checks `uses < maxUses` and increments `uses` before running the read; if `uses >= maxUses`, reject with `TOKEN_EXHAUSTED`.
  - For calls with a non-null `idempotencyKey`, the Executor atomically checks `uses < maxUses`, increments `uses`, and inserts the `pending` idempotency record in a single transaction. Replays in Phase B do not increment `uses`.
- **Concurrent Requests:** If two identical `commit` calls race before either finishes, the atomic unique constraint on `(executorId, principalId, capabilityId, idempotencyKey)` guarantees only one inserts `pending` and executes; the second observes `pending` and receives `EXECUTION_IN_PROGRESS` (`retryable: true`) or the single terminal `Receipt`.
- **Post-Pending Failure Semantics:** Once a `pending` idempotency record is claimed (Step 11), if execution subsequently fails for a known reason before or during side-effect execution (for example, `PRECONDITION_FAILED`, `DATAREF_INTEGRITY_FAILED`, or a deterministic handler error with zero side effects), the Executor `MUST` durably transition the record from `pending` to `failed`, persist a signed `Receipt` with `status: "failed"` and `error: { code, message, retryable: false }`, and return `{ ok: false, error, payload: { replayed: false, receipt } }` (carrying both the structured error and the signed failure receipt). Subsequent retries with the same `idempotencyKey` and `intentDigest` replay that exact signed `failed` receipt (`replayed: true`) rather than remaining stuck in `EXECUTION_IN_PROGRESS`.
- **Crash After Downstream Write Before Receipt Persistence:** Response caching alone cannot prevent duplicate writes if an Executor crashes after a downstream write commits but before persisting the `Receipt`. Executors `MUST` use one of:
  - **Downstream Idempotency / Transactional Coupling (Preferred):** Pass a deterministic downstream idempotency key derived from `(executorId, idempotencyKey, intentDigest)` or commit the write and `Receipt` in the same database transaction / transactional outbox.
  - **Fail-Closed Recovery:** On restart, any `pending` record whose downstream commit status cannot be independently confirmed `MUST` transition to `outcome_unknown` and persist an `outcome_unknown` signed `Receipt` preserving the original `claimedAt` timestamp from the `pending` WAL record and setting `completedAt: null` and `recoveredAt` to the recovery timestamp. Blind re-execution of `pending` or `outcome_unknown` records `MUST NOT` occur.

### 4.6 Verifiable Execution Receipt (`receipt` and `receipt.get`)

#### 4.6.1 Immutable `Receipt` and `commit` Response Envelope

Replay status (`replayed`) lives in the `commit` response payload, never inside the signed `ReceiptBody`:

```json
{
  "replayed": false,
  "receipt": {
    "receiptBody": {
      "receiptId": "rcpt_01J9...",
      "protocol": "aegwire/0.1",
      "executorId": "urn:aegwire:executor:payments-prod",
      "status": "committed",
      "capabilityId": "payments.refund.create",
      "descriptorDigest": "sha256:9f86d081884c7d659a2feaa0c55ad015...",
      "intentDigest": "sha256:e3b0c44298fc1c149afbf4c8996fb924...",
      "idempotencyKey": "idem_77f2a9c1",
      "tokenId": "cap_01J9...",
      "policyVersion": "billing-policy@2026.11",
      "result": {
        "refundId": "ref_8812",
        "status": "settled"
      },
      "resultDigest": "sha256:1d2c3b...",
      "error": null,
      "claimedAt": "2026-12-01T21:00:11Z",
      "completedAt": "2026-12-01T21:00:12Z",
      "recoveredAt": null
    },
    "executorSignature": {
      "alg": "Ed25519",
      "kid": "exec-payments-2026",
      "sig": "base64url..."
    }
  }
}
```

Normative rules:
- `executorSignature` `MUST` be an Ed25519 signature over `JCS(receiptBody)`.
- `status` `MUST` be one of `committed`, `denied`, `failed`, or `outcome_unknown`.
- `claimedAt` records the UTC timestamp when the Executor passed authorization checks and atomically claimed execution (dispatched). `completedAt` records completion time (or `null` for `outcome_unknown`), and `recoveredAt` is non-null only when a crashed `pending` record was transitioned to `outcome_unknown` on restart.
- `resultDigest` `MUST` equal `SHA-256(JCS(receiptBody.result))` when `result` is present, or `null` when `result` is absent. When `receiptBody.result` contains `DataRef` handles, `resultDigest` pins the returned handle/redacted structure while each `DataRef.sha256` pins the referenced bytes.

#### 4.6.2 Receipt Retrieval (`receipt.get`)

Request payload:
```json
{
  "capabilityId": "payments.refund.create",
  "idempotencyKey": "idem_77f2a9c1"
}
```

Normative rules:
- **Authorization:** The Executor `MUST` verify the transport-authenticated caller (§2.2) matches the original `actor.principalId` (or holds an explicitly configured `auditor` role). Unauthenticated or mismatched callers `MUST` be rejected with `CALLER_MISMATCH`.
- **Pending State:** If the record exists in state `pending`, `receipt.get` `MUST` return error `EXECUTION_IN_PROGRESS` (`retryable: true`).
- **Availability After Expiry or Rotation:** Within `idempotencyRetentionSeconds`, `receipt.get` `MUST` return `{ "receipt": { ... } }` for any terminal record even if the original `CapabilityToken` has expired or been revoked, and even if the capability's active `descriptorDigest` has changed.
- If no record exists (or retention has expired), return `RECEIPT_NOT_FOUND`.

#### 4.6.3 Offline Evidence Bundle Verification

An **Evidence Bundle** packages the artifacts for offline review:
```json
{
  "descriptorBody": {},
  "intentBody": {},
  "simulationRecord": null,
  "capabilityToken": {},
  "receipt": {}
}
```

A verifier `MUST` be configured with an **external Trust Store** mapping trusted `issuer -> Authority public keys (by kid)` and `executorId -> Executor public keys (by kid)`. Public keys embedded inside an untrusted bundle `MUST NOT` be used as trust anchors.

Offline cryptographic verification succeeds if and only if all of the following hold:
1. **Trust Anchor Resolution:** `capabilityToken.tokenBody.issuer` and `capabilityToken.signature.kid` resolve to a trusted Authority public key in the external Trust Store, and `receipt.receiptBody.executorId` and `receipt.executorSignature.kid` resolve to a trusted Executor public key.
2. **Signature Verification:** `capabilityToken.signature` verifies over `JCS(capabilityToken.tokenBody)` and `receipt.executorSignature` verifies over `JCS(receipt.receiptBody)`.
3. **Descriptor and Intent Digests:** `SHA-256(JCS(descriptorBody))` equals `intentBody.descriptorDigest`, `tokenBody.descriptorDigest`, and `receiptBody.descriptorDigest`. `SHA-256(JCS(intentBody))` equals `receiptBody.intentDigest` (and `tokenBody.intentDigest` when non-null).
4. **Actor, Audience, and Field Binding:**
   - `tokenBody.audience === intentBody.audience === receiptBody.executorId`.
   - `tokenBody.subject === intentBody.actor.agentId`, `tokenBody.onBehalfOf === intentBody.actor.principalId`, and `tokenBody.sessionId === intentBody.actor.sessionId`.
   - `tokenBody.capabilityId === intentBody.capabilityId === receiptBody.capabilityId === descriptorBody.id`.
   - `tokenBody.tokenId === receiptBody.tokenId` and `intentBody.idempotencyKey === receiptBody.idempotencyKey` (and equals `tokenBody.idempotencyKey` when non-null).
5. **Temporal Validity:** `tokenBody.issuedAt <= receiptBody.claimedAt < tokenBody.expiresAt`. Checking `claimedAt` (authorization/dispatch time) rather than `completedAt` ensures long-running executions that start while authorized and finish later, as well as `outcome_unknown` receipts recovered after restart, remain valid.
6. **Result Digest:** `receiptBody.resultDigest` equals `SHA-256(JCS(receiptBody.result))` (or `null` when `receiptBody.result` is absent).
7. **Simulation Binding (when `tokenBody.simulationBinding` is present):** `simulationRecord` `MUST` be present, `simulationRecord.executorSignature` `MUST` verify with the trusted Executor public key, `SHA-256(JCS(simulationRecord.simulationBody))` `MUST` equal `tokenBody.simulationBinding.simulationDigest`, `simulationBody` audience/capabilityId/descriptorDigest/intentDigest `MUST` match, `simulationBody.expiresAt === tokenBody.simulationBinding.expiresAt`, `simulationBody.preconditions` `MUST` match `tokenBody.simulationBinding.requiredPreconditions`, and `receiptBody.claimedAt < tokenBody.simulationBinding.expiresAt`.

*(Limitation: passing offline verification proves cryptographic consistency among trusted signers; it does not by itself prove that the Executor honored resource preconditions against external state.)*

## 5. Standard Error Codes

| Code | Retryable | Meaning |
| :--- | :--- | :--- |
| `DESCRIPTOR_MISMATCH` | false | Active capability `DescriptorBody` digest does not match request/token. |
| `INTENT_MISMATCH` | false | Recomputed `intentDigest` does not match `tokenBody.intentDigest`. |
| `AUDIENCE_MISMATCH` | false | Token or intent `audience` does not match receiving `executorId`. |
| `CALLER_MISMATCH` | false | Authenticated caller identity does not match `tokenBody` or `actor`. |
| `TOKEN_INVALID` | false | Invalid token signature, untrusted issuer, or inconsistent token fields. |
| `TOKEN_EXPIRED` | false | Token passed `expiresAt` (switch to `receipt.get` for prior commits). |
| `TOKEN_REVOKED` | false | Token was revoked before execution claim. |
| `TOKEN_EXHAUSTED` | false | Token `maxUses` already consumed. |
| `SIMULATION_UNAVAILABLE` | false | Capability does not support `simulate`. |
| `SIMULATION_EXPIRED` | false | Bound simulation passed `simulationBinding.expiresAt`. |
| `PRECONDITION_FAILED` | false | Resource version precondition did not hold atomically at commit. |
| `IDEMPOTENCY_CONFLICT` | false | `idempotencyKey` already used for a different `intentDigest`. |
| `EXECUTION_IN_PROGRESS` | true | Matching idempotency record is currently in `pending` state. |
| `RECEIPT_NOT_FOUND` | false | No stored receipt exists for the requested key (or retention expired). |
| `DATAREF_UNAUTHORIZED` | false | Token does not authorize URI, operation, sensitivity, session, or size. |
| `DATAREF_EXPIRED` | false | `DataRef` passed `expiresAt`. |
| `DATAREF_INTEGRITY_FAILED` | false | Dereferenced bytes do not match `DataRef.sha256`. |
| `POLICY_DENIED` | false | Authority denied the intent. |

## 6. Conformance Matrix

A conformant `aegWire` v0.1 implementation `MUST` pass all seven categories, including negative, concurrency, and crash vectors:

1. **Progressive Discovery and Canonical Hashing:**
   - `discover.index` omits `inputSchema`/`outputSchema` and returns a digest matching `SHA-256(JCS(descriptorBody))`.
   - Changing only `descriptorBody.description` (keeping schemas identical) changes `descriptorDigest`.
2. **Tool Rug-Pull and Descriptor Pinning:**
   - Mutating `description` or `inputSchema` between `discover`/`simulate` and `commit` returns `DESCRIPTOR_MISMATCH` with zero side effects.
   - `receipt.get` for a previously committed call still succeeds after the descriptor changes.
3. **Token, Caller, Audience, Intent, and Usage Binding:**
   - Tampering with `arguments` under the original token returns `INTENT_MISMATCH` with zero side effects.
   - Passing a different `idempotencyKey` under a mutating token bound to a specific `idempotencyKey` returns `TOKEN_INVALID`.
   - Replaying a valid token to a different Executor returns `AUDIENCE_MISMATCH`.
   - Presenting a valid token from a different authenticated caller returns `CALLER_MISMATCH`.
   - Calling a reusable `read_only` token with `maxUses: 2` (and `idempotencyKey: null`) succeeds twice and fails the third time with `TOKEN_EXHAUSTED`.
   - Expired or revoked tokens fail with `TOKEN_EXPIRED` / `TOKEN_REVOKED`.
4. **Bound Simulation and Atomic Preconditions:**
   - Committing after `simulationBinding.expiresAt` returns `SIMULATION_EXPIRED`.
   - Mutating the underlying resource version between `simulate` and `commit` returns `PRECONDITION_FAILED` with zero side effects.
   - **Precondition race:** Two distinct, validly authorized intents racing concurrently against the same resource version (`etag:v42`) result in at most one committed mutation; the losing intent fails with `PRECONDITION_FAILED` with zero side effects.
5. **Durable Idempotency, Replay-Safety, Concurrency, and Crash Recovery:**
   - **Mutation replay after ETag change and DataRef expiry:** A committed mutation that advances `etag:v42 -> etag:v43` and whose `DataRef` has since expired still returns the exact original signed `Receipt` with `replayed: true` on `commit` retry (signature remains valid).
   - **Conflict with newly authorized token:** Submitting a newly authorized `CapabilityToken` with different arguments but an already-committed `idempotencyKey` returns `IDEMPOTENCY_CONFLICT`.
   - **Concurrent identical commits:** Two concurrent `commit` calls with identical `idempotencyKey` and `intentDigest` execute at most once; the second receives `EXECUTION_IN_PROGRESS` or the single committed `Receipt`.
   - **Crash after downstream write:** Simulated crash after downstream write (with no downstream idempotency) before receipt persistence transitions `pending` to `outcome_unknown` on restart and prohibits blind re-execution.
   - **`receipt.get` lifecycle:** Returns `EXECUTION_IN_PROGRESS` while `pending`, succeeds after token expiry or descriptor rotation for the original authenticated principal, and fails with `CALLER_MISMATCH` for another principal.
6. **Data-Plane Authorization and Isolation:**
   - Unauthorized `DataRef` URI, wrong operation, expired handle, or wrong `sessionId` fails **before** any Data Plane fetch is issued.
   - Corrupted payload bytes fail with `DATAREF_INTEGRITY_FAILED` **before** capability execution consumes them.
   - `pii`/`restricted` outputs are isolated as `DataRef` handles and absent from summaries, error messages, and `ReceiptBody.result`.
7. **Offline Evidence Bundle Verification:**
   - Verifies a valid chain using an external Trust Store, rejects a fabricated bundle signed with untrusted attacker keys, rejects tampered `resultDigest` or mismatched `actor`/`audience`/timestamps, and rejects altered simulation preconditions.

## 7. Interoperability Constraints (MCP Bridge)

An **MCP Bridge** MAY expose existing MCP servers (pinned to **MCP Specification `2025-06-18`**) over `aegWire`, subject to strict honesty and determinism constraints:

1. **Deterministic Descriptor Mapping (MCP `2025-06-18` `Tool` -> `DescriptorBody`):**
   - `id`: `<serverNamespace>.<tool.name>`
   - `version`: upstream server `implementation.version` (or `"0.0.0"` if absent)
   - `summary`: `tool.title` if present and non-empty, else first sentence of `tool.description` (truncated to 160 chars), else `tool.name`
   - `description`: `tool.description ?? ""`
   - `inputSchema`: the **adapted wire input schema** derived from `tool.inputSchema` (§7.2)
   - `outputSchema`: the **adapted wire output schema** derived from `tool.outputSchema ?? null` (§7.2)
   - `effectClass`: `mutating` by default; `MAY` be set to `read_only` or `destructive` only by explicit deployer policy (MCP `tool.annotations` such as `readOnlyHint`/`destructiveHint` are treated as untrusted hints and included in an optional `upstreamAnnotations` field inside `DescriptorBody` normalized to `null` when absent so annotation tampering also changes `descriptorDigest`)
   - `requiresApproval`: `true` for `mutating`/`destructive` unless overridden by deployer policy
   - `simulationSupport`: `"unavailable"` (or `"advisory"` if static policy checks are performed)
2. **Reference Passing Through the MCP Bridge (`DataRef` Adaptation):**
   - **Advertising reference-capable fields (`anyOf`, not `oneOf`):** Because a `DataRef` JSON object also matches an upstream `{"type": "object"}` schema, `oneOf` would reject valid `DataRef`s. For any upstream `inputSchema` property whose type is `array`, `object`, or `string` (configured by bridge policy or default threshold), the bridge wraps that property in `DescriptorBody.inputSchema` as `anyOf: [ <upstreamPropertySchema>, { "$ref": "aegwire://types/DataRef" } ]` with explicit runtime `DataRef` recognition. When a tool's output may be returned as a `DataRef` handle, `DescriptorBody.outputSchema` similarly advertises `anyOf: [ <upstreamOutputSchema>, { "type": "object", "required": ["data"], "properties": { "data": { "$ref": "aegwire://types/DataRef" } } } ]` (or `null` if upstream defines no `outputSchema`).
   - **Pre-call dereferencing and upstream validation:** On `commit`, after Phase A/B/C authorization and `DataRef` integrity verification (§4.2.2), the bridge dereferences any `DataRef` arguments from the Data Plane, validates the dereferenced payload against the **original upstream `tool.inputSchema`**, and passes the validated payload inline to upstream MCP `tools/call`.
   - **Output handle conversion:** When upstream MCP `tools/call` returns a payload exceeding `inlineByteThreshold` (or matching a bridge sensitivity rule for `pii`/`restricted`, or an MCP `resource_link`), the bridge stores the bytes in the Data Plane under the active `sessionId`, computes `sha256`, and returns a `DataRef` handle (with a non-sensitive structural `summary`) instead of inlining raw bytes into the Agent context.
3. **No Manufactured Simulation:** A generic bridge cannot invent side-effect-free simulation for an upstream MCP tool that lacks dry-run support and `MUST NOT` claim `mode: "bound"`.
4. **No Manufactured Downstream Idempotency:** If an upstream MCP tool does not support downstream idempotency keys, the bridge `MUST` persist `pending` before calling upstream `tools/call`, transition to `outcome_unknown` on restart after an interrupted call (preserving `claimedAt` and setting `completedAt: null`), and prohibit blind re-execution.
5. **Fair Benchmarking Baseline:** Because MCP `2025-06-18` supports `resource_link` content items and does not mandate a single client-side tool-exposure strategy, benchmarks comparing `aegWire` against MCP `MUST` compare against both an all-schemas MCP `2025-06-18` baseline and a smart-caching MCP `2025-06-18` client that selectively exposes tools and uses `resource_link`.

## 8. Model Context Boundary

Wire bytes and LLM context tokens are separate measurements. In a conformant Agent runtime:
- **Runtime-only (NEVER placed in LLM context):** Ed25519 signatures, full `CapabilityToken` objects, raw `Receipt` cryptographic envelopes, `idempotencyKey` bookkeeping, and raw `DataRef` bytes.
- **Model-facing projection:** Only compact capability summaries (`id`, `summary`, `effectClass`) during discovery, hydrated `inputSchema` for selected capabilities, tool call arguments carrying short `ref://` URI identifiers rather than bulk payloads, and concise non-sensitive `DataRef.summary` / redacted result summaries.
- **Runtime reference resolution:** Before constructing `IntentBody` and computing `intentDigest`, the Agent runtime `MUST` resolve any model-supplied `ref://` URI identifier back into the full session `DataRef` object held in runtime state so the wire request and `intentDigest` bind the complete `DataRef` metadata (`uri`, `sha256`, `byteLength`, `sensitivity`, `sessionId`, `expiresAt`).
