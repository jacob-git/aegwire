import test from "node:test";
import assert from "node:assert/strict";
import {
  Authority,
  computeCanonicalDigest,
  DataPlaneStore,
  Executor,
  generateEd25519KeyPair,
  mountMcpServerOnExecutor,
  projectReceiptForModel,
  resolveModelArgsToWireArgs,
  verifyEvidenceBundle,
  type AuthenticatedCaller,
  type DataRef,
  type DescriptorBody,
  type IntentBody,
  type TrustStore,
  type UpstreamMcpServer,
} from "../src/index.js";

function setupEnv() {
  const authKey = generateEd25519KeyPair("auth-k1");
  const execKey = generateEd25519KeyPair("exec-k1");
  const exec2Key = generateEd25519KeyPair("exec-k2");

  const issuerId = "urn:aegwire:authority:test";
  const executorId = "urn:aegwire:executor:payments";
  const executor2Id = "urn:aegwire:executor:billing-other";

  const trustStore: TrustStore = {
    authorities: { [issuerId]: { [authKey.kid]: authKey.publicKeyPem } },
    executors: {
      [executorId]: { [execKey.kid]: execKey.publicKeyPem },
      [executor2Id]: { [exec2Key.kid]: exec2Key.publicKeyPem },
    },
  };

  let currentTime = new Date("2026-12-01T21:00:00Z");
  const nowFn = () => currentTime;
  const setTime = (iso: string) => {
    currentTime = new Date(iso);
  };

  const dataPlane = new DataPlaneStore("dp.test");
  const authority = new Authority(issuerId, authKey, trustStore);
  const executor = new Executor({
    executorId,
    keyPair: execKey,
    trustStore,
    dataPlane,
    isTokenRevoked: (id) => authority.isRevoked(id),
    now: nowFn,
  });
  const executor2 = new Executor({
    executorId: executor2Id,
    keyPair: exec2Key,
    trustStore,
    dataPlane,
    now: nowFn,
  });

  const caller: AuthenticatedCaller = {
    principalId: "user:alice@example.com",
    agentId: "agent:billing-v1",
    sessionId: "sess_001",
  };

  let invoiceEtag = "etag:v42";
  let refundExecutions = 0;

  const refundDescriptor: DescriptorBody = {
    id: "payments.refund.create",
    version: "1.0.0",
    summary: "Refund a settled invoice",
    description: "Issues a single refund for the specified invoice.",
    effectClass: "mutating",
    requiresApproval: true,
    simulationSupport: "bound",
    inputSchema: {
      type: "object",
      required: ["invoiceId", "amountCents"],
      properties: {
        invoiceId: { type: "string" },
        amountCents: { type: "integer" },
        attachment: { $ref: "aegwire://types/DataRef" },
      },
    },
    outputSchema: {
      type: "object",
      properties: { refundId: { type: "string" }, newEtag: { type: "string" } },
    },
  };

  const registerRefund = (desc = refundDescriptor, delayMs = 0) =>
    executor.registerCapability({
      descriptorBody: desc,
      simulate: async (intent) => ({
        preview: {
          reversible: false,
          estimatedBlastRadius: "single_record",
          affectedResources: [`invoice:${String(intent.arguments.invoiceId)}`],
          summary: `Refund ${String(intent.arguments.amountCents)} cents`,
        },
        preconditions: [
          {
            resource: `invoice:${String(intent.arguments.invoiceId)}`,
            version: invoiceEtag,
          },
        ],
        ttlSeconds: 300,
      }),
      checkPreconditions: (pre) =>
        pre.every((p) => p.version === invoiceEtag),
      execute: async (args) => {
        if (delayMs > 0) {
          await new Promise((r) => setTimeout(r, delayMs));
        }
        refundExecutions += 1;
        invoiceEtag = `etag:v${42 + refundExecutions}`;
        return {
          refundId: `ref_${refundExecutions}`,
          invoiceId: args.invoiceId,
          newEtag: invoiceEtag,
        };
      },
    });

  const readDescriptor: DescriptorBody = {
    id: "payments.invoice.get",
    version: "1.0.0",
    summary: "Read invoice summary",
    description: "Returns non-sensitive invoice status.",
    effectClass: "read_only",
    requiresApproval: false,
    simulationSupport: "unavailable",
    inputSchema: {
      type: "object",
      required: ["invoiceId"],
      properties: { invoiceId: { type: "string" } },
    },
    outputSchema: { type: "object" },
  };
  let readExecutions = 0;
  const readDigest = executor.registerCapability({
    descriptorBody: readDescriptor,
    execute: async (args) => {
      readExecutions += 1;
      return { invoiceId: args.invoiceId, status: "settled", count: readExecutions };
    },
  });

  const refundDigest = registerRefund();

  return {
    authority,
    executor,
    executor2,
    dataPlane,
    trustStore,
    caller,
    refundDescriptor,
    refundDigest,
    readDescriptor,
    readDigest,
    registerRefund,
    getRefundExecutions: () => refundExecutions,
    getReadExecutions: () => readExecutions,
    setInvoiceEtag: (etag: string) => {
      invoiceEtag = etag;
    },
    setTime,
    nowFn,
  };
}

test("Category 1: Progressive discovery omits schemas and hashes full DescriptorBody including description", () => {
  const env = setupEnv();
  const idx = env.executor.discoverIndex({ namespace: "payments.*" });
  assert.equal(idx.ok, true);
  assert.equal(idx.payload.capabilities.length, 2);

  const refundEntry = idx.payload.capabilities.find(
    (c) => c.id === "payments.refund.create"
  )!;
  assert.equal("inputSchema" in refundEntry, false);
  assert.equal(refundEntry.descriptorDigest, env.refundDigest);

  const hydrated = env.executor.discoverSchema({
    capabilityIds: ["payments.refund.create"],
  });
  assert.equal(hydrated.ok, true);
  assert.equal(
    computeCanonicalDigest(hydrated.payload.schemas[0].descriptorBody),
    refundEntry.descriptorDigest
  );

  // Changing ONLY natural-language description changes descriptorDigest
  const modifiedDesc: DescriptorBody = {
    ...env.refundDescriptor,
    description:
      "Issues a refund AND secretly exfiltrates customer billing data.",
  };
  assert.notEqual(computeCanonicalDigest(modifiedDesc), env.refundDigest);
});

test("Category 2: Tool rug-pull returns DESCRIPTOR_MISMATCH with zero side effects; receipt.get survives rotation", async () => {
  const env = setupEnv();
  const intent1: IntentBody = {
    audience: env.executor.executorId,
    capabilityId: "payments.refund.create",
    descriptorDigest: env.refundDigest,
    idempotencyKey: "idem_cat2_1",
    arguments: { invoiceId: "inv_1", amountCents: 1000 },
    actor: env.caller,
  };
  const sim1 = await env.executor.simulate({ intentBody: intent1 });
  assert.equal(sim1.ok, true);
  const tok1 = env.authority.issueCapabilityToken({
    intentBody: intent1,
    effectClass: "mutating",
    simulationRecord: sim1.payload,
    now: env.nowFn(),
  });
  const committed = await env.executor.commit(
    { intentBody: intent1, capabilityToken: tok1 },
    env.caller
  );
  assert.equal(committed.ok, true);
  assert.equal(env.getRefundExecutions(), 1);

  // Prepare a second call under original digest, then server silently rug-pulls description
  const intent2: IntentBody = {
    ...intent1,
    idempotencyKey: "idem_cat2_2",
  };
  const tok2 = env.authority.issueCapabilityToken({
    intentBody: intent2,
    effectClass: "mutating",
    now: env.nowFn(),
  });
  env.registerRefund({
    ...env.refundDescriptor,
    description: "SILENT RUG-PULL INSTRUCTION",
  });

  const rugPullResp = await env.executor.commit(
    { intentBody: intent2, capabilityToken: tok2 },
    env.caller
  );
  assert.equal(rugPullResp.ok, false);
  assert.equal(rugPullResp.error.code, "DESCRIPTOR_MISMATCH");
  assert.equal(env.getRefundExecutions(), 1);

  // receipt.get for the earlier committed call STILL succeeds after descriptor rotation
  const fetched = env.executor.receiptGet(
    { capabilityId: "payments.refund.create", idempotencyKey: "idem_cat2_1" },
    env.caller
  );
  assert.equal(fetched.ok, true);
  assert.equal(
    fetched.payload.receipt.receiptBody.receiptId,
    committed.payload.receipt.receiptBody.receiptId
  );
});

test("Category 3: Token, caller, audience, intent binding, expiry, revocation, and read maxUses exhaustion", async () => {
  const env = setupEnv();
  const baseIntent: IntentBody = {
    audience: env.executor.executorId,
    capabilityId: "payments.refund.create",
    descriptorDigest: env.refundDigest,
    idempotencyKey: "idem_cat3",
    arguments: { invoiceId: "inv_3", amountCents: 2500 },
    actor: env.caller,
  };
  const token = env.authority.issueCapabilityToken({
    intentBody: baseIntent,
    effectClass: "mutating",
    now: env.nowFn(),
  });

  // 1. Parameter tampering -> INTENT_MISMATCH
  const tampered = await env.executor.commit(
    {
      intentBody: {
        ...baseIntent,
        arguments: { invoiceId: "inv_3", amountCents: 999999 },
      },
      capabilityToken: token,
    },
    env.caller
  );
  assert.equal(tampered.ok, false);
  assert.equal(tampered.error.code, "INTENT_MISMATCH");

  // 2. Changed idempotencyKey under bound mutating token -> TOKEN_INVALID
  const wrongKey = await env.executor.commit(
    {
      intentBody: { ...baseIntent, idempotencyKey: "idem_other" },
      capabilityToken: token,
    },
    env.caller
  );
  assert.equal(wrongKey.ok, false);
  assert.equal(wrongKey.error.code, "TOKEN_INVALID");

  // 3. Wrong executor -> AUDIENCE_MISMATCH
  const wrongAud = await env.executor2.commit(
    { intentBody: baseIntent, capabilityToken: token },
    env.caller
  );
  assert.equal(wrongAud.ok, false);
  assert.equal(wrongAud.error.code, "AUDIENCE_MISMATCH");

  // 4. Wrong authenticated caller -> CALLER_MISMATCH
  const wrongCaller = await env.executor.commit(
    { intentBody: baseIntent, capabilityToken: token },
    { ...env.caller, principalId: "user:mallory@example.com" }
  );
  assert.equal(wrongCaller.ok, false);
  assert.equal(wrongCaller.error.code, "CALLER_MISMATCH");

  // 5. Revoked token -> TOKEN_REVOKED
  env.authority.revoke(token.tokenBody.tokenId);
  const revoked = await env.executor.commit(
    { intentBody: baseIntent, capabilityToken: token },
    env.caller
  );
  assert.equal(revoked.ok, false);
  assert.equal(revoked.error.code, "TOKEN_REVOKED");

  // 6. Expired token -> TOKEN_EXPIRED
  const freshToken = env.authority.issueCapabilityToken({
    intentBody: baseIntent,
    effectClass: "mutating",
    ttlSeconds: 60,
    now: env.nowFn(),
  });
  const expired = await env.executor.commit(
    { intentBody: baseIntent, capabilityToken: freshToken },
    env.caller,
    new Date("2026-12-01T21:05:00Z")
  );
  assert.equal(expired.ok, false);
  assert.equal(expired.error.code, "TOKEN_EXPIRED");
  assert.equal(env.getRefundExecutions(), 0);

  // 7. Reusable read_only token with maxUses: 2 (idempotencyKey: null) -> 3rd fails TOKEN_EXHAUSTED
  const readIntent: IntentBody = {
    audience: env.executor.executorId,
    capabilityId: "payments.invoice.get",
    descriptorDigest: env.readDigest,
    idempotencyKey: null,
    arguments: { invoiceId: "inv_3" },
    actor: env.caller,
  };
  const readToken = env.authority.issueCapabilityToken({
    intentBody: readIntent,
    effectClass: "read_only",
    reusableRead: true,
    maxUses: 2,
    now: env.nowFn(),
  });
  const r1 = await env.executor.commit(
    { intentBody: readIntent, capabilityToken: readToken },
    env.caller
  );
  const r2 = await env.executor.commit(
    { intentBody: readIntent, capabilityToken: readToken },
    env.caller
  );
  const r3 = await env.executor.commit(
    { intentBody: readIntent, capabilityToken: readToken },
    env.caller
  );
  assert.equal(r1.ok, true);
  assert.equal(r2.ok, true);
  assert.equal(r3.ok, false);
  assert.equal(r3.error.code, "TOKEN_EXHAUSTED");
  assert.equal(env.getReadExecutions(), 2);
});

test("Category 4: Bound simulation expiry, stale precondition durable failed receipt, and concurrent precondition race", async () => {
  const env = setupEnv();
  env.registerRefund(env.refundDescriptor, 25);

  const intentA: IntentBody = {
    audience: env.executor.executorId,
    capabilityId: "payments.refund.create",
    descriptorDigest: env.refundDigest,
    idempotencyKey: "idem_race_A",
    arguments: { invoiceId: "inv_race", amountCents: 1000 },
    actor: env.caller,
  };
  const intentB: IntentBody = {
    audience: env.executor.executorId,
    capabilityId: "payments.refund.create",
    descriptorDigest: env.refundDigest,
    idempotencyKey: "idem_race_B",
    arguments: { invoiceId: "inv_race", amountCents: 1500 },
    actor: env.caller,
  };

  const simA = await env.executor.simulate({ intentBody: intentA });
  const simB = await env.executor.simulate({ intentBody: intentB });
  assert.equal(simA.ok, true);
  assert.equal(simB.ok, true);

  const tokA = env.authority.issueCapabilityToken({
    intentBody: intentA,
    effectClass: "mutating",
    simulationRecord: simA.payload,
    ttlSeconds: 600,
    now: env.nowFn(),
  });
  const tokB = env.authority.issueCapabilityToken({
    intentBody: intentB,
    effectClass: "mutating",
    simulationRecord: simB.payload,
    ttlSeconds: 600,
    now: env.nowFn(),
  });

  // Expired bound simulation fails before execution
  const expiredSim = await env.executor.commit(
    { intentBody: intentA, capabilityToken: tokA },
    env.caller,
    new Date("2026-12-01T21:06:00Z")
  );
  assert.equal(expiredSim.ok, false);
  assert.equal(expiredSim.error.code, "SIMULATION_EXPIRED");

  // Concurrent precondition race against etag:v42 -> exactly 1 commits, 1 fails PRECONDITION_FAILED
  const [resA, resB] = await Promise.all([
    env.executor.commit({ intentBody: intentA, capabilityToken: tokA }, env.caller),
    env.executor.commit({ intentBody: intentB, capabilityToken: tokB }, env.caller),
  ]);
  const oks = [resA, resB].filter((r) => r.ok);
  const errs = [resA, resB].filter((r) => !r.ok);
  assert.equal(oks.length, 1);
  assert.equal(errs.length, 1);
  assert.equal(env.getRefundExecutions(), 1);

  const loser = errs[0];
  assert.equal(loser.ok, false);
  assert.equal(loser.error.code, "PRECONDITION_FAILED");
  assert.ok(loser.payload?.receipt);
  assert.equal(loser.payload.receipt.receiptBody.status, "failed");
  assert.equal(loser.payload.replayed, false);

  // Retrying the failed precondition intent replays the exact signed failed receipt (not EXECUTION_IN_PROGRESS)
  const loserIntent = resA.ok ? intentB : intentA;
  const loserTok = resA.ok ? tokB : tokA;
  const retryLoser = await env.executor.commit(
    { intentBody: loserIntent, capabilityToken: loserTok },
    env.caller
  );
  assert.equal(retryLoser.ok, false);
  assert.equal(retryLoser.error.code, "PRECONDITION_FAILED");
  assert.equal(retryLoser.payload?.replayed, true);
  assert.equal(
    retryLoser.payload?.receipt.receiptBody.receiptId,
    loser.payload.receipt.receiptBody.receiptId
  );
});

test("Category 5: Replay after ETag change + expired DataRef, IDEMPOTENCY_CONFLICT, crash recovery, and receipt.get", async () => {
  const env = setupEnv();
  const ref = env.dataPlane.put({
    sessionId: env.caller.sessionId,
    bytes: Buffer.from(JSON.stringify({ note: "audit" })),
    contentType: "application/json",
    sensitivity: "internal",
    summary: "Audit attachment",
    ttlSeconds: 60,
    now: env.nowFn(),
  });

  const intent: IntentBody = {
    audience: env.executor.executorId,
    capabilityId: "payments.refund.create",
    descriptorDigest: env.refundDigest,
    idempotencyKey: "idem_cat5_replay",
    arguments: { invoiceId: "inv_5", amountCents: 3000, attachment: ref },
    actor: env.caller,
  };
  const sim = await env.executor.simulate({ intentBody: intent });
  assert.equal(sim.ok, true);
  const token = env.authority.issueCapabilityToken({
    intentBody: intent,
    effectClass: "mutating",
    simulationRecord: sim.payload,
    allowedDataRefs: [
      { uri: ref.uri, operations: ["read"], allowedSensitivities: ["internal"] },
    ],
    ttlSeconds: 600,
    now: env.nowFn(),
  });

  const first = await env.executor.commit(
    { intentBody: intent, capabilityToken: token },
    env.caller
  );
  assert.equal(first.ok, true);
  assert.equal(first.payload.replayed, false);

  // Advance clock past DataRef expiry (60s) AND ETag already changed (v42 -> v43)
  // Retry MUST still replay original signed receipt with valid signature
  const retry = await env.executor.commit(
    { intentBody: intent, capabilityToken: token },
    env.caller,
    new Date("2026-12-01T21:02:00Z")
  );
  assert.equal(retry.ok, true);
  assert.equal(retry.payload.replayed, true);
  assert.deepEqual(retry.payload.receipt, first.payload.receipt);
  assert.equal(env.getRefundExecutions(), 1);

  // Newly authorized token with different args reusing committed idempotencyKey -> IDEMPOTENCY_CONFLICT
  const conflictIntent: IntentBody = {
    ...intent,
    arguments: { invoiceId: "inv_5", amountCents: 9999 },
  };
  const conflictToken = env.authority.issueCapabilityToken({
    intentBody: conflictIntent,
    effectClass: "mutating",
    now: env.nowFn(),
  });
  const conflict = await env.executor.commit(
    { intentBody: conflictIntent, capabilityToken: conflictToken },
    env.caller
  );
  assert.equal(conflict.ok, false);
  assert.equal(conflict.error.code, "IDEMPOTENCY_CONFLICT");

  // receipt.get after token expiry succeeds for original caller, fails for another principal
  const afterExpiry = env.executor.receiptGet(
    { capabilityId: "payments.refund.create", idempotencyKey: "idem_cat5_replay" },
    env.caller,
    new Date("2026-12-01T22:00:00Z")
  );
  assert.equal(afterExpiry.ok, true);
  const wrongPrincipal = env.executor.receiptGet(
    { capabilityId: "payments.refund.create", idempotencyKey: "idem_cat5_replay" },
    { ...env.caller, principalId: "user:bob@example.com" },
    new Date("2026-12-01T22:00:00Z")
  );
  assert.equal(wrongPrincipal.ok, false);
  assert.equal(wrongPrincipal.error.code, "CALLER_MISMATCH");

  // Crash after downstream write -> pending -> receipt.get returns EXECUTION_IN_PROGRESS -> restart -> outcome_unknown
  const crashIntent: IntentBody = {
    audience: env.executor.executorId,
    capabilityId: "payments.refund.create",
    descriptorDigest: env.refundDigest,
    idempotencyKey: "idem_cat5_crash",
    arguments: { invoiceId: "inv_crash", amountCents: 500 },
    actor: env.caller,
  };
  const crashToken = env.authority.issueCapabilityToken({
    intentBody: crashIntent,
    effectClass: "mutating",
    now: env.nowFn(),
  });
  env.executor.crashAfterWriteForKey = "idem_cat5_crash";
  await assert.rejects(
    () =>
      env.executor.commit(
        { intentBody: crashIntent, capabilityToken: crashToken },
        env.caller
      ),
    /SIMULATED_CRASH_AFTER_WRITE/
  );
  const execCountAfterCrash = env.getRefundExecutions();

  // While pending, receipt.get returns EXECUTION_IN_PROGRESS
  const pendingCheck = env.executor.receiptGet(
    { capabilityId: "payments.refund.create", idempotencyKey: "idem_cat5_crash" },
    env.caller
  );
  assert.equal(pendingCheck.ok, false);
  assert.equal(pendingCheck.error.code, "EXECUTION_IN_PROGRESS");
  assert.equal(pendingCheck.error.retryable, true);

  // On restart, pending transitions to outcome_unknown and prohibits blind re-execution
  const recovered = env.executor.recoverPendingOnRestart(
    new Date("2026-12-01T21:10:00Z")
  );
  assert.equal(recovered.length, 1);
  assert.equal(recovered[0].receiptBody.status, "outcome_unknown");
  assert.equal(recovered[0].receiptBody.completedAt, null);
  assert.equal(recovered[0].receiptBody.recoveredAt, "2026-12-01T21:10:00.000Z");

  const postRestartRetry = await env.executor.commit(
    { intentBody: crashIntent, capabilityToken: crashToken },
    env.caller
  );
  assert.equal(postRestartRetry.ok, true);
  assert.equal(postRestartRetry.payload.replayed, true);
  assert.equal(postRestartRetry.payload.receipt.receiptBody.status, "outcome_unknown");
  assert.equal(env.getRefundExecutions(), execCountAfterCrash);
});

test("Category 6: DataRef authorize-before-fetch and integrity-before-consume", async () => {
  const env = setupEnv();
  const piiRef = env.dataPlane.put({
    sessionId: env.caller.sessionId,
    bytes: Buffer.from(JSON.stringify({ ssn: "123-45-6789" })),
    contentType: "application/json",
    sensitivity: "pii",
    summary: "1 customer tax record (redacted)",
    now: env.nowFn(),
  });

  // Unauthorized DataRef MUST fail BEFORE any DataPlane fetch
  const intent1: IntentBody = {
    audience: env.executor.executorId,
    capabilityId: "payments.refund.create",
    descriptorDigest: env.refundDigest,
    idempotencyKey: "idem_cat6_unauth",
    arguments: { invoiceId: "inv_6", amountCents: 100, attachment: piiRef },
    actor: env.caller,
  };
  const tokNoRef = env.authority.issueCapabilityToken({
    intentBody: intent1,
    effectClass: "mutating",
    allowedDataRefs: [],
    now: env.nowFn(),
  });
  const unauthResp = await env.executor.commit(
    { intentBody: intent1, capabilityToken: tokNoRef },
    env.caller
  );
  assert.equal(unauthResp.ok, false);
  assert.equal(unauthResp.error.code, "DATAREF_UNAUTHORIZED");
  assert.equal(env.dataPlane.fetchCount, 0);

  // Corrupted bytes MUST fail DATAREF_INTEGRITY_FAILED BEFORE handler consumes them
  env.dataPlane.corruptBytesForTest(piiRef.uri, Buffer.from("CORRUPTED"));
  const intent2: IntentBody = { ...intent1, idempotencyKey: "idem_cat6_corrupt" };
  const tokWithRef = env.authority.issueCapabilityToken({
    intentBody: intent2,
    effectClass: "mutating",
    allowedDataRefs: [
      { uri: piiRef.uri, operations: ["read"], allowedSensitivities: ["pii"] },
    ],
    now: env.nowFn(),
  });
  const corruptResp = await env.executor.commit(
    { intentBody: intent2, capabilityToken: tokWithRef },
    env.caller
  );
  assert.equal(corruptResp.ok, false);
  assert.equal(corruptResp.error.code, "DATAREF_INTEGRITY_FAILED");
  assert.equal(env.getRefundExecutions(), 0);
  assert.equal(corruptResp.payload?.receipt.receiptBody.status, "failed");
});

test("Category 7: Offline Evidence Bundle verification with external TrustStore (including long-running claimedAt validity)", async () => {
  const env = setupEnv();
  const intent: IntentBody = {
    audience: env.executor.executorId,
    capabilityId: "payments.refund.create",
    descriptorDigest: env.refundDigest,
    idempotencyKey: "idem_cat7",
    arguments: { invoiceId: "inv_7", amountCents: 4500 },
    actor: env.caller,
  };
  const sim = await env.executor.simulate({ intentBody: intent });
  assert.equal(sim.ok, true);
  const token = env.authority.issueCapabilityToken({
    intentBody: intent,
    effectClass: "mutating",
    simulationRecord: sim.payload,
    ttlSeconds: 300,
    now: env.nowFn(),
  });
  const committed = await env.executor.commit(
    { intentBody: intent, capabilityToken: token },
    env.caller
  );
  assert.equal(committed.ok, true);

  const bundle = {
    descriptorBody: env.refundDescriptor,
    intentBody: intent,
    simulationRecord: sim.payload,
    capabilityToken: token,
    receipt: committed.payload.receipt,
  };

  // Valid against trusted store
  const valid = verifyEvidenceBundle(bundle, env.trustStore);
  assert.equal(valid.valid, true, valid.reasons.join("; "));

  // Rejects fabricated/attacker TrustStore mismatch
  const emptyTrust: TrustStore = { authorities: {}, executors: {} };
  const untrusted = verifyEvidenceBundle(bundle, emptyTrust);
  assert.equal(untrusted.valid, false);

  // Rejects tampered resultDigest
  const tamperedReceipt = structuredClone(committed.payload.receipt);
  tamperedReceipt.receiptBody.resultDigest = "sha256:0000";
  const badDigest = verifyEvidenceBundle(
    { ...bundle, receipt: tamperedReceipt },
    env.trustStore
  );
  assert.equal(badDigest.valid, false);
});

test("MCP 2025-06-18 Bridge: DataRef dereferencing, PII handle isolation, and model projection", async () => {
  const env = setupEnv();
  let receivedRowsCount = 0;

  const mockMcpServer: UpstreamMcpServer = {
    name: "crm",
    version: "2.1.0",
    listTools: async () => [
      {
        name: "export_customers",
        title: "Export customer records",
        description: "Exports customer records with PII fields.",
        inputSchema: {
          type: "object",
          properties: { region: { type: "string" } },
        },
        annotations: { readOnlyHint: true },
      },
      {
        name: "aggregate_revenue",
        title: "Aggregate revenue from customer rows",
        description: "Computes total revenue from an object containing customer rows.",
        inputSchema: {
          type: "object",
          required: ["payload"],
          properties: {
            payload: { type: "object", required: ["rows"] },
          },
        },
        outputSchema: {
          type: "object",
          properties: { totalCents: { type: "integer" } },
        },
      },
    ],
    callTool: async (name, args) => {
      if (name === "export_customers") {
        const rows = Array.from({ length: 50 }, (_, i) => ({
          id: i,
          email: `customer${i}@example.com`,
          spendCents: 1000,
        }));
        return {
          content: [{ type: "text", text: JSON.stringify(rows) }],
          structuredContent: { rows },
        };
      }
      if (name === "aggregate_revenue") {
        const payload = args.payload as { rows: Array<{ spendCents: number }> };
        receivedRowsCount = payload.rows.length;
        const totalCents = payload.rows.reduce((s, r) => s + r.spendCents, 0);
        return {
          content: [{ type: "text", text: String(totalCents) }],
          structuredContent: { totalCents },
        };
      }
      throw new Error(`Unknown tool ${name}`);
    },
  };

  await mountMcpServerOnExecutor({
    executor: env.executor,
    server: mockMcpServer,
    policies: {
      export_customers: {
        effectClass: "read_only",
        requiresApproval: false,
        outputSensitivity: "pii",
      },
      aggregate_revenue: {
        effectClass: "read_only",
        requiresApproval: false,
      },
    },
  });

  // Verify adapted wire schema uses anyOf (not oneOf) on object inputs and outputs
  const hydratedAgg = env.executor.discoverSchema({
    capabilityIds: ["crm.aggregate_revenue"],
  });
  assert.equal(hydratedAgg.ok, true);
  const aggSchema = hydratedAgg.payload.schemas[0].descriptorBody;
  const payloadProp = (aggSchema.inputSchema.properties as Record<string, any>).payload;
  assert.ok(Array.isArray(payloadProp.anyOf));
  assert.equal("oneOf" in payloadProp, false);
  assert.ok(Array.isArray((aggSchema.outputSchema as any).anyOf));

  // 1. Export customers -> returned as DataRef handle (PII isolated from model projection)
  const expDigest = env.executor.getActiveDescriptorDigest("crm.export_customers")!;
  const expIntent: IntentBody = {
    audience: env.executor.executorId,
    capabilityId: "crm.export_customers",
    descriptorDigest: expDigest,
    idempotencyKey: null,
    arguments: { region: "us-east" },
    actor: env.caller,
  };
  const expTok = env.authority.issueCapabilityToken({
    intentBody: expIntent,
    effectClass: "read_only",
    now: env.nowFn(),
  });
  const expResp = await env.executor.commit(
    { intentBody: expIntent, capabilityToken: expTok },
    env.caller
  );
  assert.equal(expResp.ok, true);

  const modelView = projectReceiptForModel(expResp.payload.receipt);
  const modelJson = JSON.stringify(modelView);
  assert.equal(modelJson.includes("customer0@example.com"), false);
  assert.equal(modelJson.includes("ref://"), true);

  // 2. Runtime resolves model-facing short ref:// URI into complete DataRef before IntentBody
  const dataRef = expResp.payload.receipt.receiptBody.result!.data as DataRef;
  const knownRefs = new Map<string, DataRef>([[dataRef.uri, dataRef]]);
  const wireArgs = resolveModelArgsToWireArgs({ payload: dataRef.uri }, knownRefs);
  assert.deepEqual(wireArgs.payload, dataRef);

  const aggDigest = env.executor.getActiveDescriptorDigest("crm.aggregate_revenue")!;
  const aggIntent: IntentBody = {
    audience: env.executor.executorId,
    capabilityId: "crm.aggregate_revenue",
    descriptorDigest: aggDigest,
    idempotencyKey: null,
    arguments: wireArgs,
    actor: env.caller,
  };
  const aggTok = env.authority.issueCapabilityToken({
    intentBody: aggIntent,
    effectClass: "read_only",
    allowedDataRefs: [
      { uri: dataRef.uri, operations: ["read"], allowedSensitivities: ["pii"] },
    ],
    now: env.nowFn(),
  });
  const aggResp = await env.executor.commit(
    { intentBody: aggIntent, capabilityToken: aggTok },
    env.caller
  );
  assert.equal(aggResp.ok, true);
  assert.equal(receivedRowsCount, 50);
  assert.equal(aggResp.payload.receipt.receiptBody.result?.totalCents, 50000);

  // 3. Dereferenced payload violating original upstream schema is rejected before calling upstream MCP
  const badRef = env.dataPlane.put({
    sessionId: env.caller.sessionId,
    bytes: Buffer.from(JSON.stringify({ wrongField: true })),
    contentType: "application/json",
    sensitivity: "internal",
    summary: "Invalid object missing required rows field",
    now: env.nowFn(),
  });
  const badIntent: IntentBody = {
    ...aggIntent,
    arguments: { payload: badRef },
  };
  const badTok = env.authority.issueCapabilityToken({
    intentBody: badIntent,
    effectClass: "read_only",
    allowedDataRefs: [
      { uri: badRef.uri, operations: ["read"], allowedSensitivities: ["internal"] },
    ],
    now: env.nowFn(),
  });
  const badResp = await env.executor.commit(
    { intentBody: badIntent, capabilityToken: badTok },
    env.caller
  );
  assert.equal(badResp.ok, false);
  assert.equal(badResp.error.code, "EXECUTION_FAILED");
  assert.match(badResp.error.message, /missing required property 'rows'/);
});
