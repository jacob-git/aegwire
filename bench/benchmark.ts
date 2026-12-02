import { performance } from "node:perf_hooks";
import {
  Authority,
  DataPlaneStore,
  Executor,
  generateEd25519KeyPair,
  projectDescriptorForModel,
  projectDiscoveryIndexForModel,
  projectReceiptForModel,
  type AuthenticatedCaller,
  type DescriptorBody,
  type IntentBody,
  type McpToolDefinition,
  type TrustStore,
} from "../src/index.js";

/**
 * Rough token estimator (ceil(utf8Bytes / 4)), standard for JSON/English BPE approximations.
 * Reported alongside exact UTF-8 model context bytes and wire bytes for full transparency.
 */
function estimateTokens(obj: unknown): { bytes: number; tokens: number } {
  const bytes = Buffer.byteLength(JSON.stringify(obj), "utf8");
  return { bytes, tokens: Math.ceil(bytes / 4) };
}

function generateCatalog(count: number): {
  mcpTools: McpToolDefinition[];
  aegDescriptors: DescriptorBody[];
} {
  const mcpTools: McpToolDefinition[] = [];
  const aegDescriptors: DescriptorBody[] = [];

  for (let i = 0; i < count; i++) {
    const ns = i % 5 === 0 ? "payments" : i % 5 === 1 ? "crm" : i % 5 === 2 ? "inventory" : i % 5 === 3 ? "analytics" : "ops";
    const name = `${ns}_action_${i}`;
    const inputSchema: Record<string, unknown> = {
      type: "object",
      required: ["accountId", "region"],
      properties: {
        accountId: { type: "string", description: "Target enterprise account identifier" },
        region: { type: "string", enum: ["us-east", "us-west", "eu-central"] },
        dryRun: { type: "boolean", description: "Optional simulation flag if supported" },
        limit: { type: "integer", minimum: 1, maximum: 500 },
        filterTags: { type: "array", items: { type: "string" } },
        metadata: {
          type: "object",
          properties: {
            correlationId: { type: "string" },
            requestSource: { type: "string" },
          },
        },
      },
    };
    const outputSchema: Record<string, unknown> = {
      type: "object",
      properties: {
        status: { type: "string" },
        recordCount: { type: "integer" },
        referenceUri: { type: "string" },
      },
    };

    mcpTools.push({
      name,
      title: `Execute ${ns} operation ${i}`,
      description: `Performs ${ns} workflow operation #${i} across regional enterprise records with audit logging and validation.`,
      inputSchema,
      outputSchema,
      annotations: { readOnlyHint: i % 2 === 0, destructiveHint: false },
    });

    aegDescriptors.push({
      id: `${ns}.action.${i}`,
      version: "1.0.0",
      summary: `Execute ${ns} operation ${i}`,
      description: `Performs ${ns} workflow operation #${i} across regional enterprise records with audit logging and validation.`,
      effectClass: i % 2 === 0 ? "read_only" : "mutating",
      requiresApproval: i % 2 !== 0,
      simulationSupport: i % 2 !== 0 ? "bound" : "unavailable",
      inputSchema,
      outputSchema,
    });
  }

  return { mcpTools, aegDescriptors };
}

interface ScenarioMetrics {
  strategy: string;
  catalogSize: number;
  mode: "cold" | "warm";
  estModelTokens: number;
  wireBytes: number;
  roundTrips: number;
  latencyMs: number;
  fixturePiiBytesInModel: number;
}

async function runScenario(
  catalogSize: number,
  mode: "cold" | "warm",
  chainedPayloadBytes: number
): Promise<ScenarioMetrics[]> {
  const { mcpTools, aegDescriptors } = generateCatalog(catalogSize);
  const piiPayload = Buffer.from(
    JSON.stringify({
      records: Array.from({ length: Math.floor(chainedPayloadBytes / 64) }, (_, i) => ({
        id: i,
        email: `user${i.toString().padStart(6, "0")}@example.com`,
        ssnLast4: "6789",
      })),
    }),
    "utf8"
  );

  const results: ScenarioMetrics[] = [];

  // 1. Baseline A: Raw MCP 2025-06-18 (all schemas exposed upfront, inline payload)
  {
    const t0 = performance.now();
    const listWire = mode === "cold" ? estimateTokens(mcpTools).bytes : 0;
    const modelDiscovery = estimateTokens(mcpTools);
    const call1Args = { accountId: "acct_1", region: "us-east" };
    const call1Result = { content: [{ type: "text", text: piiPayload.toString("utf8") }] };
    const call2Args = { accountId: "acct_1", region: "us-east", data: piiPayload.toString("utf8") };
    const call2Result = { content: [{ type: "text", text: JSON.stringify({ status: "ok", count: 1000 }) }] };

    const modelTokens =
      modelDiscovery.tokens +
      estimateTokens(call1Args).tokens +
      estimateTokens(call1Result).tokens +
      estimateTokens(call2Args).tokens +
      estimateTokens(call2Result).tokens;
    const wireBytes =
      listWire +
      estimateTokens(call1Args).bytes +
      estimateTokens(call1Result).bytes +
      estimateTokens(call2Args).bytes +
      estimateTokens(call2Result).bytes;
    const latencyMs = performance.now() - t0;

    results.push({
      strategy: "MCP 2025-06-18 (all-schemas, inline)",
      catalogSize,
      mode,
      estModelTokens: modelTokens,
      wireBytes,
      roundTrips: mode === "cold" ? 3 : 2,
      latencyMs: Number(latencyMs.toFixed(2)),
      fixturePiiBytesInModel: piiPayload.byteLength * 2,
    });
  }

  // 2. Baseline B: Smart-Caching MCP 2025-06-18 (client caches tools/list, exposes top-2 schemas, uses resource_link)
  {
    const t0 = performance.now();
    const listWire = mode === "cold" ? estimateTokens(mcpTools).bytes : 0;
    const selectedTools = mcpTools.slice(0, 2);
    const modelDiscovery = estimateTokens(selectedTools);
    const call1Args = { accountId: "acct_1", region: "us-east" };
    const resourceLink = {
      content: [
        {
          type: "resource_link",
          uri: "mcp://crm/exports/obj_1",
          mimeType: "application/json",
          description: `Exported records (${piiPayload.byteLength} bytes)`,
        },
      ],
    };
    const call2Args = { accountId: "acct_1", region: "us-east", resourceUri: "mcp://crm/exports/obj_1" };
    const call2Result = { content: [{ type: "text", text: JSON.stringify({ status: "ok", count: 1000 }) }] };

    const modelTokens =
      modelDiscovery.tokens +
      estimateTokens(call1Args).tokens +
      estimateTokens(resourceLink).tokens +
      estimateTokens(call2Args).tokens +
      estimateTokens(call2Result).tokens;
    const wireBytes =
      listWire +
      estimateTokens(call1Args).bytes +
      estimateTokens(resourceLink).bytes +
      estimateTokens(call2Args).bytes +
      estimateTokens(call2Result).bytes;
    const latencyMs = performance.now() - t0;

    results.push({
      strategy: "MCP 2025-06-18 (smart-cache + resource_link)",
      catalogSize,
      mode,
      estModelTokens: modelTokens,
      wireBytes,
      roundTrips: mode === "cold" ? 3 : 2,
      latencyMs: Number(latencyMs.toFixed(2)),
      fixturePiiBytesInModel: 0,
    });
  }

  // 3. aegWire v0.1 (progressive discovery + Ed25519 simulate/commit + ref:// Data Plane + model projection)
  {
    const authKey = generateEd25519KeyPair("auth-b1");
    const execKey = generateEd25519KeyPair("exec-b1");
    const issuerId = "urn:aegwire:authority:bench";
    const executorId = "urn:aegwire:executor:bench";
    const trustStore: TrustStore = {
      authorities: { [issuerId]: { [authKey.kid]: authKey.publicKeyPem } },
      executors: { [executorId]: { [execKey.kid]: execKey.publicKeyPem } },
    };
    const dataPlane = new DataPlaneStore("dp.bench");
    const authority = new Authority(issuerId, authKey, trustStore);
    const executor = new Executor({ executorId, keyPair: execKey, trustStore, dataPlane });
    const caller: AuthenticatedCaller = {
      principalId: "user:bench",
      agentId: "agent:bench",
      sessionId: "sess_bench",
    };

    for (let i = 0; i < aegDescriptors.length; i++) {
      const desc = aegDescriptors[i];
      executor.registerCapability({
        descriptorBody: desc,
        simulate:
          desc.simulationSupport === "bound"
            ? async () => ({
                preview: {
                  reversible: false,
                  estimatedBlastRadius: "single_record",
                  affectedResources: ["acct_1"],
                  summary: "Mutating benchmark op",
                },
                preconditions: [{ resource: "acct_1", version: "etag:v1" }],
              })
            : undefined,
        checkPreconditions: () => true,
        execute: async (_args, ctx) => {
          if (i === 0) {
            const ref = ctx.dataPlane.put({
              sessionId: ctx.caller.sessionId,
              bytes: piiPayload,
              contentType: "application/json",
              sensitivity: "pii",
              summary: `Exported records (${piiPayload.byteLength} bytes, sensitivity: pii)`,
            });
            return { data: ref };
          }
          return { status: "ok", count: 1000 };
        },
      });
    }

    const t0 = performance.now();
    let wireBytes = 0;
    let modelTokens = 0;
    let roundTrips = 0;

    // Discovery
    if (mode === "cold") {
      const idxResp = executor.discoverIndex({ namespace: "payments.*", limit: 10 });
      wireBytes += estimateTokens(idxResp).bytes;
      roundTrips += 1;
      if (idxResp.ok) {
        modelTokens += estimateTokens(
          projectDiscoveryIndexForModel(idxResp.payload.capabilities)
        ).tokens;
      }
      const schemaResp = executor.discoverSchema({
        capabilityIds: [aegDescriptors[0].id, aegDescriptors[1].id],
      });
      wireBytes += estimateTokens(schemaResp).bytes;
      roundTrips += 1;
      if (schemaResp.ok) {
        modelTokens += estimateTokens(
          schemaResp.payload.schemas.map((s) =>
            projectDescriptorForModel(s.descriptorBody)
          )
        ).tokens;
      }
    } else {
      modelTokens += estimateTokens([
        projectDescriptorForModel(aegDescriptors[0]),
        projectDescriptorForModel(aegDescriptors[1]),
      ]).tokens;
    }

    // Call 1 (read_only -> returns DataRef handle)
    const d0 = executor.getActiveDescriptorDigest(aegDescriptors[0].id)!;
    const intent1: IntentBody = {
      audience: executorId,
      capabilityId: aegDescriptors[0].id,
      descriptorDigest: d0,
      idempotencyKey: null,
      arguments: { accountId: "acct_1", region: "us-east" },
      actor: caller,
    };
    const tok1 = authority.issueCapabilityToken({
      intentBody: intent1,
      effectClass: "read_only",
    });
    const resp1 = await executor.commit({ intentBody: intent1, capabilityToken: tok1 }, caller);
    roundTrips += 1;
    wireBytes += estimateTokens({ intentBody: intent1, capabilityToken: tok1 }).bytes + estimateTokens(resp1).bytes;
    modelTokens += estimateTokens(intent1.arguments).tokens;
    if (!resp1.ok) throw new Error("Bench call 1 failed");
    modelTokens += estimateTokens(projectReceiptForModel(resp1.payload.receipt)).tokens;
    const dataRef = resp1.payload.receipt.receiptBody.result!.data as any;

    // Call 2 (mutating -> simulate + authority token + commit consuming DataRef)
    const d1 = executor.getActiveDescriptorDigest(aegDescriptors[1].id)!;
    const intent2: IntentBody = {
      audience: executorId,
      capabilityId: aegDescriptors[1].id,
      descriptorDigest: d1,
      idempotencyKey: "idem_bench_2",
      arguments: { accountId: "acct_1", region: "us-east", data: dataRef },
      actor: caller,
    };
    const sim2 = await executor.simulate({ intentBody: intent2 });
    roundTrips += 1;
    if (!sim2.ok) throw new Error("Bench sim 2 failed");
    const tok2 = authority.issueCapabilityToken({
      intentBody: intent2,
      effectClass: "mutating",
      simulationRecord: sim2.payload,
      allowedDataRefs: [
        { uri: dataRef.uri, operations: ["read"], allowedSensitivities: ["pii"] },
      ],
    });
    const resp2 = await executor.commit({ intentBody: intent2, capabilityToken: tok2 }, caller);
    roundTrips += 1;
    wireBytes +=
      estimateTokens({ intentBody: intent2 }).bytes +
      estimateTokens(sim2).bytes +
      estimateTokens({ intentBody: intent2, capabilityToken: tok2 }).bytes +
      estimateTokens(resp2).bytes;
    modelTokens += estimateTokens({ accountId: "acct_1", region: "us-east", data: dataRef.uri }).tokens;
    if (!resp2.ok) throw new Error("Bench call 2 failed");
    modelTokens += estimateTokens(projectReceiptForModel(resp2.payload.receipt)).tokens;

    const latencyMs = performance.now() - t0;

    results.push({
      strategy: "aegWire v0.1 (progressive + Ed25519 + ref://)",
      catalogSize,
      mode,
      estModelTokens: modelTokens,
      wireBytes,
      roundTrips,
      latencyMs: Number(latencyMs.toFixed(2)),
      fixturePiiBytesInModel: 0,
    });
  }

  return results;
}

async function main() {
  const payloadBytes = 256 * 1024; // 256 KB chained PII payload
  const all: ScenarioMetrics[] = [
    ...(await runScenario(10, "cold", payloadBytes)),
    ...(await runScenario(10, "warm", payloadBytes)),
    ...(await runScenario(200, "cold", payloadBytes)),
    ...(await runScenario(200, "warm", payloadBytes)),
  ];

  console.log("=== aegWire v0.1 vs. MCP 2025-06-18 Benchmark (256 KB Chained PII Fixture) ===");
  console.log("Note: estModelTokens uses ceil(utf8Bytes / 4) as a BPE token estimate.\n");
  console.table(all);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
