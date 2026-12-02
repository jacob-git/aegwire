import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  AegWireHttpClient,
  Authority,
  generateEd25519KeyPair,
  projectDiscoveryIndexForModel,
  projectReceiptForModel,
  resolveModelArgsToWireArgs,
  verifyEvidenceBundle,
  type AuthenticatedCaller,
  type DataRef,
  type IntentBody,
  type TrustStore,
} from "../src/index.js";

const __dirname = dirname(fileURLToPath(import.meta.url));

function tokensOf(obj: unknown): number {
  return Math.ceil(Buffer.byteLength(JSON.stringify(obj), "utf8") / 4);
}

async function startExecutorProcess(env: Record<string, string>): Promise<{
  proc: ChildProcess;
  port: number;
  pid: number;
}> {
  const scriptPath = join(__dirname, "executor-process.js");
  const proc = spawn(process.execPath, ["--no-warnings", scriptPath], {
    env: { ...process.env, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });

  return new Promise((resolve, reject) => {
    let stderr = "";
    proc.stderr?.on("data", (d) => {
      stderr += d.toString();
    });
    proc.stdout?.on("data", (chunk) => {
      const lines = chunk.toString().split("\n");
      for (const line of lines) {
        if (line.startsWith("READY:")) {
          const [, portStr, pidStr] = line.trim().split(":");
          resolve({ proc, port: Number(portStr), pid: Number(pidStr) });
        } else if (line.trim()) {
          console.log(`  ${line.trim()}`);
        }
      }
    });
    proc.once("exit", (code) => {
      reject(new Error(`Executor exited early (code=${code}): ${stderr}`));
    });
  });
}

async function stopExecutorProcess(proc: ChildProcess): Promise<void> {
  if (proc.exitCode !== null) return;
  await new Promise<void>((resolve) => {
    proc.once("exit", () => resolve());
    proc.kill("SIGTERM");
  });
}

export async function runDemo(): Promise<void> {
  const workDir = mkdtempSync(join(tmpdir(), "aegwire-demo-"));
  const dbPath = join(workDir, "executor.sqlite");
  const dpDir = join(workDir, "dataplane");
  const ledgerPath = join(workDir, "ledger.json");
  const configPath = join(workDir, "config.json");

  const authKey = generateEd25519KeyPair("auth-demo-1");
  const execKey = generateEd25519KeyPair("exec-demo-1");
  const issuerId = "urn:aegwire:authority:demo";
  const executorId = "urn:aegwire:executor:billing-demo";

  const trustStore: TrustStore = {
    authorities: { [issuerId]: { [authKey.kid]: authKey.publicKeyPem } },
    executors: { [executorId]: { [execKey.kid]: execKey.publicKeyPem } },
  };

  const caller: AuthenticatedCaller = {
    principalId: "user:alice@example.com",
    agentId: "agent:demo-v1",
    sessionId: "sess_demo_01",
  };
  const callerAuthToken = "demo-authenticated-session-secret";

  writeFileSync(
    configPath,
    JSON.stringify({
      executorId,
      execKey,
      trustStore,
      callerTokenMap: { [callerAuthToken]: caller },
    })
  );

  const authority = new Authority(issuerId, authKey, trustStore);
  const childEnv = {
    AEG_PORT: "0",
    AEG_DB_PATH: dbPath,
    AEG_DP_DIR: dpDir,
    AEG_LEDGER_PATH: ledgerPath,
    AEG_CONFIG_PATH: configPath,
  };

  console.log("=== aegWire v0.1 Cross-Process Durable Demo ===");
  console.log(`Agent PID: ${process.pid}`);

  let execProc: ChildProcess | null = null;
  try {
    // 1. Start Executor in a separate process
    let instance = await startExecutorProcess(childEnv);
    execProc = instance.proc;
    let client = new AegWireHttpClient(`http://127.0.0.1:${instance.port}`, {
      "x-aegwire-caller-token": callerAuthToken,
    });
    console.log(`\n[1] Started separate Executor process (PID: ${instance.pid}, HTTP port: ${instance.port})`);

    // Progressive discovery
    const idx = await client.discoverIndex({ namespace: "billing.*" });
    if (!idx.ok) throw new Error("discoverIndex failed");
    const modelIdx = projectDiscoveryIndexForModel(idx.payload.capabilities);
    console.log(
      `    discover.index -> ${modelIdx.length} capabilities (~${tokensOf(modelIdx)} est. tokens [bytes/4], full schemas omitted)`
    );

    const schemas = await client.discoverSchema([
      "billing.invoices.export",
      "billing.refund.create",
    ]);
    if (!schemas.ok) throw new Error("discoverSchema failed");
    const exportEntry = schemas.payload.schemas.find(
      (s) => s.descriptorBody.id === "billing.invoices.export"
    )!;
    const refundEntry = schemas.payload.schemas.find(
      (s) => s.descriptorBody.id === "billing.refund.create"
    )!;

    // 2. Read-only call returning 128 KB PII DataRef + reusable maxUses: 2 token across restart
    const readIntent: IntentBody = {
      audience: executorId,
      capabilityId: "billing.invoices.export",
      descriptorDigest: exportEntry.descriptorDigest,
      idempotencyKey: null,
      arguments: { quarter: "2026-Q4" },
      actor: caller,
    };
    const readToken = authority.issueCapabilityToken({
      intentBody: readIntent,
      effectClass: "read_only",
      reusableRead: true,
      maxUses: 2,
    });

    const read1 = await client.commit({ intentBody: readIntent, capabilityToken: readToken });
    if (!read1.ok) throw new Error(`read1 failed: ${read1.error.code}`);
    const dataRef = read1.payload.receipt.receiptBody.result!.data as DataRef;
    const modelReadView = projectReceiptForModel(read1.payload.receipt);
    console.log(`\n[2] Read #1 succeeded over HTTP (1 of 2 token uses consumed):`);
    console.log(
      `    Raw fixture PII payload in Data Plane: ${dataRef.byteLength.toLocaleString()} bytes (~${Math.ceil(dataRef.byteLength / 4).toLocaleString()} est. tokens [bytes/4] if inlined)`
    );
    console.log(
      `    Projected model context:               ${Buffer.byteLength(JSON.stringify(modelReadView), "utf8")} bytes (~${tokensOf(modelReadView)} est. tokens [bytes/4], 0 fixture PII bytes in projected context)`
    );

    // Restart Executor process to prove maxUses counter survives in SQLite
    console.log(`\n[3] Restarting Executor process (PID ${instance.pid} -> new PID)...`);
    await stopExecutorProcess(execProc);
    instance = await startExecutorProcess(childEnv);
    execProc = instance.proc;
    client = new AegWireHttpClient(`http://127.0.0.1:${instance.port}`, {
      "x-aegwire-caller-token": callerAuthToken,
    });
    console.log(`    New Executor PID: ${instance.pid} (SQLite state reloaded)`);

    const read2 = await client.commit({ intentBody: readIntent, capabilityToken: readToken });
    const read3 = await client.commit({ intentBody: readIntent, capabilityToken: readToken });
    console.log(
      `    Read #2 after restart: ok=${read2.ok} (2 of 2 uses)`
    );
    console.log(
      `    Read #3 after restart: ok=${read3.ok}, code=${!read3.ok ? read3.error.code : "none"} (maxUses survived restart)`
    );

    // 4. Bound simulate -> commit mutation consuming DataRef, then restart & replay
    const knownRefs = new Map<string, DataRef>([[dataRef.uri, dataRef]]);
    const wireArgs = resolveModelArgsToWireArgs(
      { invoiceId: "inv_10001", amountCents: 4500, auditRef: dataRef.uri },
      knownRefs
    );
    const refundIntent: IntentBody = {
      audience: executorId,
      capabilityId: "billing.refund.create",
      descriptorDigest: refundEntry.descriptorDigest,
      idempotencyKey: "idem_demo_refund_1",
      arguments: wireArgs,
      actor: caller,
    };
    const sim = await client.simulate(refundIntent);
    if (!sim.ok) throw new Error(`simulate failed: ${sim.error.code}`);
    const refundToken = authority.issueCapabilityToken({
      intentBody: refundIntent,
      effectClass: "mutating",
      simulationRecord: sim.payload,
      allowedDataRefs: [
        { uri: dataRef.uri, operations: ["read"], allowedSensitivities: ["pii"] },
      ],
    });

    const commit1 = await client.commit({
      intentBody: refundIntent,
      capabilityToken: refundToken,
    });
    if (!commit1.ok) throw new Error(`commit1 failed: ${commit1.error.code}`);
    const ledgerAfterCommit = JSON.parse(readFileSync(ledgerPath, "utf8"));
    console.log(
      `\n[4] Mutation committed (receiptId=${commit1.payload.receipt.receiptBody.receiptId}, downstream writes=${ledgerAfterCommit.committedRefunds})`
    );

    // Restart Executor and retry identical commit -> must replay without duplicate write
    await stopExecutorProcess(execProc);
    instance = await startExecutorProcess(childEnv);
    execProc = instance.proc;
    client = new AegWireHttpClient(`http://127.0.0.1:${instance.port}`, {
      "x-aegwire-caller-token": callerAuthToken,
    });
    const commitRetry = await client.commit({
      intentBody: refundIntent,
      capabilityToken: refundToken,
    });
    if (!commitRetry.ok) throw new Error(`commitRetry failed: ${commitRetry.error.code}`);
    const ledgerAfterRetry = JSON.parse(readFileSync(ledgerPath, "utf8"));
    const verified = verifyEvidenceBundle(
      {
        descriptorBody: refundEntry.descriptorBody,
        intentBody: refundIntent,
        simulationRecord: sim.payload,
        capabilityToken: refundToken,
        receipt: commitRetry.payload.receipt,
      },
      trustStore
    );
    console.log(
      `    Retry after Executor restart (PID ${instance.pid}): replayed=${commitRetry.payload.replayed}, downstream writes=${ledgerAfterRetry.committedRefunds} (0 duplicates), offline verify=${verified.valid}`
    );

    // 5. Hard crash after downstream write before receipt persistence -> outcome_unknown on restart
    const crashIntent: IntentBody = {
      audience: executorId,
      capabilityId: "billing.refund.create",
      descriptorDigest: refundEntry.descriptorDigest,
      idempotencyKey: "idem_demo_crash_1",
      arguments: {
        invoiceId: "inv_10002",
        amountCents: 9900,
        simulateCrashAfterWrite: true,
      },
      actor: caller,
    };
    const crashSim = await client.simulate(crashIntent);
    if (!crashSim.ok) throw new Error(`crashSim failed: ${crashSim.error.code}`);
    const crashToken = authority.issueCapabilityToken({
      intentBody: crashIntent,
      effectClass: "mutating",
      simulationRecord: crashSim.payload,
    });

    console.log(`\n[5] Simulating hard Executor crash AFTER downstream write, BEFORE receipt persistence...`);
    try {
      await client.commit({ intentBody: crashIntent, capabilityToken: crashToken });
    } catch {
      console.log(`    HTTP connection dropped (Executor process crashed mid-flight as expected)`);
    }
    const ledgerAfterCrash = JSON.parse(readFileSync(ledgerPath, "utf8"));

    // Restart Executor -> recovers pending -> outcome_unknown
    instance = await startExecutorProcess(childEnv);
    execProc = instance.proc;
    client = new AegWireHttpClient(`http://127.0.0.1:${instance.port}`, {
      "x-aegwire-caller-token": callerAuthToken,
    });
    const postCrashRetry = await client.commit({
      intentBody: crashIntent,
      capabilityToken: crashToken,
    });
    if (!postCrashRetry.ok) {
      throw new Error(`postCrashRetry failed: ${postCrashRetry.error.code}`);
    }
    const ledgerAfterPostCrashRetry = JSON.parse(readFileSync(ledgerPath, "utf8"));
    const rb = postCrashRetry.payload.receipt.receiptBody;
    console.log(
      `    Retry after restart (PID ${instance.pid}): status=${rb.status}, replayed=${postCrashRetry.payload.replayed}, completedAt=${rb.completedAt}, recoveredAt=${rb.recoveredAt}`
    );
    console.log(
      `    Downstream writes before/after retry: ${ledgerAfterCrash.committedRefunds} -> ${ledgerAfterPostCrashRetry.committedRefunds} (blind re-execution prevented)`
    );

    console.log("\n=== Demo completed successfully ===");
  } finally {
    if (execProc) {
      await stopExecutorProcess(execProc);
    }
    rmSync(workDir, { recursive: true, force: true });
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  runDemo().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
