import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AegWireHttpClient,
  Authority,
  createExecutorHttpServer,
  DataPlaneStore,
  Executor,
  generateEd25519KeyPair,
  SqliteStateStore,
  type AuthenticatedCaller,
  type DescriptorBody,
  type IntentBody,
  type TrustStore,
} from "../src/index.js";

test("SQLite + HTTP transport preserves receipts, maxUses, and outcome_unknown across Executor restarts", async () => {
  const dir = mkdtempSync(join(tmpdir(), "aegwire-sqlite-test-"));
  const dbPath = join(dir, "state.sqlite");

  const authKey = generateEd25519KeyPair("auth-http-1");
  const execKey = generateEd25519KeyPair("exec-http-1");
  const issuerId = "urn:aegwire:authority:http-test";
  const executorId = "urn:aegwire:executor:http-test";
  const trustStore: TrustStore = {
    authorities: { [issuerId]: { [authKey.kid]: authKey.publicKeyPem } },
    executors: { [executorId]: { [execKey.kid]: execKey.publicKeyPem } },
  };
  const authority = new Authority(issuerId, authKey, trustStore);
  const caller: AuthenticatedCaller = {
    principalId: "user:test@example.com",
    agentId: "agent:http-v1",
    sessionId: "sess_http_1",
  };
  const callerToken = "secret-bearer-token";

  const readDesc: DescriptorBody = {
    id: "test.read",
    version: "1.0.0",
    summary: "Read test",
    description: "Read-only test capability.",
    effectClass: "read_only",
    requiresApproval: false,
    simulationSupport: "unavailable",
    inputSchema: { type: "object", properties: {} },
    outputSchema: { type: "object" },
  };

  const writeDesc: DescriptorBody = {
    id: "test.write",
    version: "1.0.0",
    summary: "Write test",
    description: "Mutating test capability.",
    effectClass: "mutating",
    requiresApproval: true,
    simulationSupport: "unavailable",
    inputSchema: { type: "object", properties: { value: { type: "string" } } },
    outputSchema: { type: "object" },
  };

  let writeCount = 0;

  const startInstance = async () => {
    const store = new SqliteStateStore(dbPath);
    const executor = new Executor({
      executorId,
      keyPair: execKey,
      trustStore,
      dataPlane: new DataPlaneStore(),
      store,
    });
    executor.recoverPendingOnRestart();
    const readDigest = executor.registerCapability({
      descriptorBody: readDesc,
      execute: async () => ({ ok: true }),
    });
    const writeDigest = executor.registerCapability({
      descriptorBody: writeDesc,
      execute: async (args) => {
        writeCount += 1;
        return { written: args.value, writeCount };
      },
    });
    const server = createExecutorHttpServer({
      executor,
      authenticateRequest: (req) =>
        req.headers["x-caller-auth"] === callerToken ? caller : null,
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    const client = new AegWireHttpClient(`http://127.0.0.1:${port}`, {
      "x-caller-auth": callerToken,
    });
    return {
      executor,
      client,
      readDigest,
      writeDigest,
      close: async () => {
        await new Promise<void>((r) => server.close(() => r()));
        store.close();
      },
    };
  };

  try {
    // Instance 1: 1 read use + 1 committed write + 1 crashed write
    const inst1 = await startInstance();

    const readIntent: IntentBody = {
      audience: executorId,
      capabilityId: "test.read",
      descriptorDigest: inst1.readDigest,
      idempotencyKey: null,
      arguments: {},
      actor: caller,
    };
    const readTok = authority.issueCapabilityToken({
      intentBody: readIntent,
      effectClass: "read_only",
      reusableRead: true,
      maxUses: 2,
    });
    assert.equal((await inst1.client.commit({ intentBody: readIntent, capabilityToken: readTok })).ok, true);

    const writeIntent: IntentBody = {
      audience: executorId,
      capabilityId: "test.write",
      descriptorDigest: inst1.writeDigest,
      idempotencyKey: "idem_http_1",
      arguments: { value: "hello" },
      actor: caller,
    };
    const writeTok = authority.issueCapabilityToken({
      intentBody: writeIntent,
      effectClass: "mutating",
    });
    const w1 = await inst1.client.commit({
      intentBody: writeIntent,
      capabilityToken: writeTok,
    });
    assert.equal(w1.ok, true);
    assert.equal(writeCount, 1);

    // Crash after write before receipt persistence
    const crashIntent: IntentBody = {
      ...writeIntent,
      idempotencyKey: "idem_http_crash",
    };
    const crashTok = authority.issueCapabilityToken({
      intentBody: crashIntent,
      effectClass: "mutating",
    });
    inst1.executor.crashAfterWriteForKey = "idem_http_crash";
    const crashResp = await inst1.client.commit({
      intentBody: crashIntent,
      capabilityToken: crashTok,
    });
    assert.equal(crashResp.ok, false);
    assert.equal(writeCount, 2);

    await inst1.close();

    // Instance 2 (fresh Executor + SqliteStateStore on same DB file)
    const inst2 = await startInstance();

    // Token maxUses: 2 -> 2nd read succeeds, 3rd fails TOKEN_EXHAUSTED
    const r2 = await inst2.client.commit({ intentBody: readIntent, capabilityToken: readTok });
    const r3 = await inst2.client.commit({ intentBody: readIntent, capabilityToken: readTok });
    assert.equal(r2.ok, true);
    assert.equal(r3.ok, false);
    assert.equal(r3.error.code, "TOKEN_EXHAUSTED");

    // Committed write replays cleanly with 0 duplicate writes
    const wRetry = await inst2.client.commit({
      intentBody: writeIntent,
      capabilityToken: writeTok,
    });
    assert.equal(wRetry.ok, true);
    assert.equal(wRetry.payload.replayed, true);
    assert.equal(writeCount, 2);

    // Crashed write recovered to outcome_unknown and prohibits blind re-execution
    const cRetry = await inst2.client.commit({
      intentBody: crashIntent,
      capabilityToken: crashTok,
    });
    assert.equal(cRetry.ok, true);
    assert.equal(cRetry.payload.replayed, true);
    assert.equal(cRetry.payload.receipt.receiptBody.status, "outcome_unknown");
    assert.equal(writeCount, 2);

    await inst2.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
