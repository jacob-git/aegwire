import { existsSync, readFileSync, writeFileSync } from "node:fs";
import {
  createExecutorHttpServer,
  Executor,
  FileDataPlaneStore,
  SqliteStateStore,
  type AuthenticatedCaller,
  type DescriptorBody,
  type Ed25519KeyPair,
  type TrustStore,
} from "../src/index.js";

/**
 * Standalone Executor HTTP process for cross-process demo.
 * Reads configuration from env vars:
 *   AEG_PORT, AEG_DB_PATH, AEG_DP_DIR, AEG_LEDGER_PATH, AEG_CONFIG_PATH
 */
const port = Number(process.env.AEG_PORT ?? "0");
const dbPath = process.env.AEG_DB_PATH!;
const dpDir = process.env.AEG_DP_DIR!;
const ledgerPath = process.env.AEG_LEDGER_PATH!;
const configPath = process.env.AEG_CONFIG_PATH!;

const config = JSON.parse(readFileSync(configPath, "utf8")) as {
  executorId: string;
  execKey: Ed25519KeyPair;
  trustStore: TrustStore;
  callerTokenMap: Record<string, AuthenticatedCaller>;
};

interface LedgerState {
  etag: string;
  committedRefunds: number;
}

function readLedger(): LedgerState {
  if (!existsSync(ledgerPath)) {
    const init: LedgerState = { etag: "etag:v1", committedRefunds: 0 };
    writeFileSync(ledgerPath, JSON.stringify(init));
    return init;
  }
  return JSON.parse(readFileSync(ledgerPath, "utf8")) as LedgerState;
}

function writeLedger(state: LedgerState): void {
  writeFileSync(ledgerPath, JSON.stringify(state));
}

const store = new SqliteStateStore(dbPath);
const dataPlane = new FileDataPlaneStore(dpDir, "dp.demo");
const executor = new Executor({
  executorId: config.executorId,
  keyPair: config.execKey,
  trustStore: config.trustStore,
  dataPlane,
  store,
});

// Recover any unfinished pending WAL records from a prior crash on startup
const recovered = executor.recoverPendingOnRestart();
if (recovered.length > 0) {
  console.log(
    `[executor pid=${process.pid}] Recovered ${recovered.length} pending record(s) -> outcome_unknown`
  );
}

const exportDesc: DescriptorBody = {
  id: "billing.invoices.export",
  version: "1.0.0",
  summary: "Export settled customer invoices (returns DataRef handle)",
  description:
    "Exports 128 KB of customer invoice records containing PII into the Data Plane and returns a ref:// handle.",
  effectClass: "read_only",
  requiresApproval: false,
  simulationSupport: "unavailable",
  inputSchema: {
    type: "object",
    required: ["quarter"],
    properties: { quarter: { type: "string" } },
  },
  outputSchema: {
    type: "object",
    properties: { data: { $ref: "aegwire://types/DataRef" } },
  },
};

const refundDesc: DescriptorBody = {
  id: "billing.refund.create",
  version: "1.0.0",
  summary: "Issue a bound, idempotent customer refund",
  description:
    "Issues a refund for an invoice using an audit DataRef attachment, enforcing atomic ETag preconditions.",
  effectClass: "mutating",
  requiresApproval: true,
  simulationSupport: "bound",
  inputSchema: {
    type: "object",
    required: ["invoiceId", "amountCents"],
    properties: {
      invoiceId: { type: "string" },
      amountCents: { type: "integer", minimum: 1 },
      auditRef: { $ref: "aegwire://types/DataRef" },
      simulateCrashAfterWrite: { type: "boolean" },
    },
  },
  outputSchema: {
    type: "object",
    properties: { refundId: { type: "string" }, etag: { type: "string" } },
  },
};

const samplePiiBytes = Buffer.from(
  JSON.stringify({
    quarter: "2026-Q4",
    records: Array.from({ length: 1800 }, (_, i) => ({
      invoiceId: `inv_${10000 + i}`,
      customerEmail: `customer${i}@example.com`,
      taxId: `XXX-XX-${String(1000 + (i % 9000))}`,
      amountCents: 4500,
    })),
  }),
  "utf8"
);

executor.registerCapability({
  descriptorBody: exportDesc,
  execute: async (_args, ctx) => {
    const ref = ctx.dataPlane.put({
      sessionId: ctx.caller.sessionId,
      bytes: samplePiiBytes,
      contentType: "application/json",
      sensitivity: "pii",
      summary: `1,800 settled invoices (${samplePiiBytes.byteLength} bytes, PII isolated in Data Plane)`,
      now: ctx.now,
    });
    return { data: ref };
  },
});

executor.registerCapability({
  descriptorBody: refundDesc,
  simulate: async (intent) => {
    const ledger = readLedger();
    return {
      preview: {
        reversible: false,
        estimatedBlastRadius: "single_record",
        affectedResources: [`invoice:${String(intent.arguments.invoiceId)}`],
        summary: `Refund ${String(intent.arguments.amountCents)} cents on ${String(intent.arguments.invoiceId)}`,
      },
      preconditions: [
        {
          resource: `invoice:${String(intent.arguments.invoiceId)}`,
          version: ledger.etag,
        },
      ],
      ttlSeconds: 300,
    };
  },
  checkPreconditions: (pre) => {
    const ledger = readLedger();
    return pre.every((p) => p.version === ledger.etag);
  },
  execute: async (args) => {
    const ledger = readLedger();
    ledger.committedRefunds += 1;
    ledger.etag = `etag:v${ledger.committedRefunds + 1}`;
    writeLedger(ledger);

    if (args.simulateCrashAfterWrite === true) {
      // Simulate hard process crash AFTER downstream write BEFORE persisting receipt
      process.exit(99);
    }

    return {
      refundId: `ref_${ledger.committedRefunds}`,
      invoiceId: args.invoiceId,
      etag: ledger.etag,
    };
  },
});

const server = createExecutorHttpServer({
  executor,
  authenticateRequest: (req) => {
    const authHeader = req.headers["x-aegwire-caller-token"];
    if (typeof authHeader !== "string") return null;
    return config.callerTokenMap[authHeader] ?? null;
  },
});

server.listen(port, "127.0.0.1", () => {
  const addr = server.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : port;
  console.log(`READY:${actualPort}:${process.pid}`);
});

process.on("SIGTERM", () => {
  server.close(() => {
    store.close();
    process.exit(0);
  });
});
