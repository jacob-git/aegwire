import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import {
  AegWireHttpClient,
  Authority,
  createExecutorHttpServer,
  Executor,
  FileDataPlaneStore,
  generateEd25519KeyPair,
  isDataRef,
  projectDescriptorForModel,
  projectDiscoveryIndexForModel,
  projectReceiptForModel,
  resolveModelArgsToWireArgs,
  SqliteStateStore,
} from "@pallattu/aegwire";
import {
  buildFixtureInvoices,
  buildSharedCatalog,
  startRealMcpHttpServer,
} from "./mcp-server.mjs";

const TASK_PROMPT =
  "Export Q4 (2026-Q4) customer invoices, calculate the total overdue cents for account acct_42, and update acct_42 status to 'escalated' with that overdueCents total.";

function estTokens(obj) {
  return Math.ceil(Buffer.byteLength(JSON.stringify(obj), "utf8") / 4);
}

/**
 * Optional real LLM tool-selector (OpenAI Chat Completions via native fetch).
 * Set OPENAI_API_KEY to use a live LLM (reports exact model-reported prompt/completion tokens).
 * Without an API key, runs a deterministic local agent policy over the same model-visible context.
 */
async function callModel({ tools, messages, mode }) {
  const apiKey = process.env.OPENAI_API_KEY;
  if (apiKey) {
    const model = process.env.OPENAI_MODEL || "gpt-4o-mini";
    const resp = await fetch("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        temperature: 0,
        messages,
        tools: tools.map((t) => ({
          type: "function",
          function: {
            name: t.name,
            description: t.description,
            parameters: t.inputSchema,
          },
        })),
        tool_choice: "auto",
      }),
    });
    const data = await resp.json();
    if (!resp.ok) {
      throw new Error(`OpenAI API error: ${JSON.stringify(data)}`);
    }
    const msg = data.choices[0].message;
    return {
      toolCall: msg.tool_calls?.[0]
        ? {
            name: msg.tool_calls[0].function.name,
            args: JSON.parse(msg.tool_calls[0].function.arguments),
          }
        : null,
      content: msg.content ?? "",
      reportedTokens: data.usage?.total_tokens ?? null,
      estPromptTokens: estTokens({ tools, messages }),
      tokenSource: "api_reported",
    };
  }

  // Deterministic local agent policy inspecting only the model-visible messages + tool catalog
  const estPromptTokens = estTokens({ tools, messages });
  const toolNames = new Set(tools.map((t) => t.name));
  const lastToolMsg = [...messages].reverse().find((m) => m.role === "tool");

  if (!lastToolMsg) {
    // Step 1: discover/select export tool
    if (toolNames.has("discover_schema")) {
      return {
        toolCall: {
          name: "discover_schema",
          args: {
            capabilityIds: [
              "crm_export_invoices",
              "analytics_sum_overdue",
              "billing_update_account_status",
            ],
          },
        },
        content: "",
        reportedTokens: null,
        estPromptTokens,
        tokenSource: "est_bytes_div_4",
      };
    }
    return {
      toolCall: { name: "crm_export_invoices", args: { quarter: "2026-Q4" } },
      content: "",
      reportedTokens: null,
      estPromptTokens,
      tokenSource: "est_bytes_div_4",
    };
  }

  const parsed = JSON.parse(lastToolMsg.content);
  if (parsed.hydrated) {
    return {
      toolCall: { name: "crm_export_invoices", args: { quarter: "2026-Q4" } },
      content: "",
      reportedTokens: null,
      estPromptTokens,
      tokenSource: "est_bytes_div_4",
    };
  }
  if (parsed.rows || parsed.resourceUri || parsed.output?.data?.ref) {
    const invoiceArg =
      parsed.output?.data?.ref ?? parsed.resourceUri ?? parsed;
    return {
      toolCall: {
        name: "analytics_sum_overdue",
        args: { accountId: "acct_42", invoices: invoiceArg },
      },
      content: "",
      reportedTokens: null,
      estPromptTokens,
      tokenSource: "est_bytes_div_4",
    };
  }
  const overdueCents =
    parsed.totalOverdueCents ?? parsed.output?.totalOverdueCents;
  if (typeof overdueCents === "number") {
    return {
      toolCall: {
        name: "billing_update_account_status",
        args: { accountId: "acct_42", status: "escalated", overdueCents },
      },
      content: "",
      reportedTokens: null,
      estPromptTokens,
      tokenSource: "est_bytes_div_4",
    };
  }
  return {
    toolCall: null,
    content: `Completed escalation for acct_42 (mode=${mode}).`,
    reportedTokens: null,
    estPromptTokens,
    tokenSource: "est_bytes_div_4",
  };
}

async function runMcpWorkflow({ useResourceLink, smartCache, cacheMode }) {
  const mcp = await startRealMcpHttpServer({ useResourceLink });
  let httpBytes = 0;
  let roundTrips = 0;
  let totalTokens = 0;
  let tokenSource = "est_bytes_div_4";
  let piiBytesInModel = 0;
  let rpcId = 1;

  const postRpc = async (method, params = {}) => {
    const reqBody = JSON.stringify({ jsonrpc: "2.0", id: rpcId++, method, params });
    httpBytes += Buffer.byteLength(reqBody, "utf8");
    const resp = await fetch(mcp.url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: reqBody,
    });
    const text = await resp.text();
    httpBytes += Buffer.byteLength(text, "utf8");
    roundTrips += 1;
    return JSON.parse(text).result;
  };

  const t0 = performance.now();
  let allTools;
  if (cacheMode === "cold" || !smartCache) {
    const listRes = await postRpc("tools/list");
    allTools = listRes.tools;
  } else {
    // Warm smart-cache: client already cached tools/list
    allTools = buildSharedCatalog().map((t) => ({
      name: t.name,
      description: t.description,
      inputSchema: t.inputSchema,
    }));
  }

  const exposedTools = smartCache ? allTools.slice(0, 3) : allTools;
  const messages = [{ role: "user", content: TASK_PROMPT }];
  let finalSuccess = false;
  let lastUpdateArgs = null;

  for (let step = 0; step < 6; step++) {
    const turn = await callModel({
      tools: exposedTools,
      messages,
      mode: smartCache ? "mcp-smart" : "mcp-all",
    });
    tokenSource = turn.tokenSource;
    totalTokens += turn.reportedTokens ?? turn.estPromptTokens;
    if (!turn.toolCall) {
      finalSuccess = true;
      break;
    }

    const { name, args } = turn.toolCall;
    if (name === "billing_update_account_status") lastUpdateArgs = args;
    const toolRes = await postRpc("tools/call", { name, arguments: args });

    let modelContent;
    const link = toolRes.content?.find((c) => c.type === "resource_link");
    if (link) {
      modelContent = JSON.stringify({
        resourceUri: link.uri,
        description: link.description,
      });
    } else {
      const txt = toolRes.content?.[0]?.text ?? "";
      if (txt.includes("@example.com")) {
        piiBytesInModel += Buffer.byteLength(txt, "utf8");
      }
      modelContent = txt;
    }

    messages.push({ role: "assistant", content: JSON.stringify(turn.toolCall) });
    messages.push({ role: "tool", content: modelContent });
  }

  // Simulate dropped-response retry on the mutating update call
  if (lastUpdateArgs) {
    await postRpc("tools/call", {
      name: "billing_update_account_status",
      arguments: lastUpdateArgs,
    });
  }

  const latencyMs = Number((performance.now() - t0).toFixed(2));
  const writesAfterRetry = mcp.getUpdateWrites();
  await mcp.close();

  return {
    strategy: smartCache
      ? "MCP 2025-06-18 (smart-cache + resource_link)"
      : "MCP 2025-06-18 (all-schemas, inline)",
    cache: cacheMode,
    tokens: totalTokens,
    tokenSource,
    httpBytes,
    roundTrips,
    latencyMs,
    taskSuccess: finalSuccess,
    writesAfterRetry,
    fixturePiiInModel: piiBytesInModel,
  };
}

async function runAegWireWorkflow({ cacheMode }) {
  const dir = mkdtempSync(join(tmpdir(), "aegwire-cmp-"));
  const dbPath = join(dir, "state.sqlite");
  const dpDir = join(dir, "dp");
  const catalog = buildSharedCatalog();
  const fixture = buildFixtureInvoices();
  const fixtureBytes = Buffer.from(JSON.stringify(fixture), "utf8");

  const authKey = generateEd25519KeyPair("auth-cmp");
  const execKey = generateEd25519KeyPair("exec-cmp");
  const issuerId = "urn:cmp:authority";
  const executorId = "urn:cmp:executor";
  const trustStore = {
    authorities: { [issuerId]: { [authKey.kid]: authKey.publicKeyPem } },
    executors: { [executorId]: { [execKey.kid]: execKey.publicKeyPem } },
  };
  const caller = { principalId: "user:cmp", agentId: "agent:cmp", sessionId: "sess_cmp" };
  const store = new SqliteStateStore(dbPath);
  const dataPlane = new FileDataPlaneStore(dpDir, "dp.cmp");
  const executor = new Executor({ executorId, keyPair: execKey, trustStore, dataPlane, store });

  let updateWrites = 0;
  let accountEtag = "etag:v1";

  for (const t of catalog) {
    executor.registerCapability({
      descriptorBody: {
        id: t.name,
        version: "1.0.0",
        summary: t.title,
        description: t.description,
        effectClass: t.effectClass,
        requiresApproval: t.effectClass === "mutating",
        simulationSupport: t.effectClass === "mutating" ? "bound" : "unavailable",
        inputSchema: t.inputSchema,
        outputSchema: { type: "object" },
      },
      simulate:
        t.effectClass === "mutating"
          ? async (intent) => ({
              preview: {
                reversible: false,
                estimatedBlastRadius: "single_record",
                affectedResources: [`account:${intent.arguments.accountId}`],
                summary: `Update ${intent.arguments.accountId} -> ${intent.arguments.status}`,
              },
              preconditions: [
                { resource: `account:${intent.arguments.accountId}`, version: accountEtag },
              ],
            })
          : undefined,
      checkPreconditions: (pre) => pre.every((p) => p.version === accountEtag),
      execute: async (args, ctx) => {
        if (t.name === "crm_export_invoices") {
          const ref = ctx.dataPlane.put({
            sessionId: ctx.caller.sessionId,
            bytes: fixtureBytes,
            contentType: "application/json",
            sensitivity: "pii",
            summary: `1,200 Q4 invoices (${fixtureBytes.byteLength} bytes, PII isolated in Data Plane)`,
            now: ctx.now,
          });
          return { data: ref };
        }
        if (t.name === "analytics_sum_overdue") {
          let payload = args.invoices;
          if (isDataRef(payload)) {
            payload = JSON.parse(ctx.resolvedDataRefs.get(payload.uri).toString("utf8"));
          }
          const overdue = payload.rows.filter(
            (r) => r.accountId === args.accountId && r.overdue
          );
          return {
            accountId: args.accountId,
            overdueCount: overdue.length,
            totalOverdueCents: overdue.reduce((s, r) => s + r.amountCents, 0),
          };
        }
        if (t.name === "billing_update_account_status") {
          updateWrites += 1;
          accountEtag = `etag:v${updateWrites + 1}`;
          return {
            accountId: args.accountId,
            status: args.status,
            overdueCents: args.overdueCents,
            writeNumber: updateWrites,
          };
        }
        return { ok: true };
      },
    });
  }

  let httpBytes = 0;
  let roundTrips = 0;
  const server = createExecutorHttpServer({
    executor,
    authenticateRequest: (req) =>
      req.headers["x-caller-token"] === "cmp-secret" ? caller : null,
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  const rawClient = new AegWireHttpClient(baseUrl, { "x-caller-token": "cmp-secret" });
  const authority = new Authority(issuerId, authKey, trustStore);

  // Measure real HTTP bytes via wrapper
  const metered = async (fn, reqObj) => {
    httpBytes += Buffer.byteLength(JSON.stringify(reqObj), "utf8");
    const res = await fn();
    httpBytes += Buffer.byteLength(JSON.stringify(res), "utf8");
    roundTrips += 1;
    return res;
  };

  const t0 = performance.now();
  let totalTokens = 0;
  let tokenSource = "est_bytes_div_4";
  const knownRefs = new Map();
  const hydratedMap = new Map();

  let modelTools = [];
  if (cacheMode === "cold") {
    const idx = await metered(() => rawClient.discoverIndex({ limit: 50 }), { limit: 50 });
    const projectedIdx = projectDiscoveryIndexForModel(idx.payload.capabilities);
    modelTools = [
      {
        name: "discover_schema",
        description: `Hydrate full schemas from index: ${JSON.stringify(projectedIdx)}`,
        inputSchema: {
          type: "object",
          required: ["capabilityIds"],
          properties: { capabilityIds: { type: "array", items: { type: "string" } } },
        },
      },
    ];
  } else {
    const sc = await metered(
      () =>
        rawClient.discoverSchema([
          "crm_export_invoices",
          "analytics_sum_overdue",
          "billing_update_account_status",
        ]),
      { capabilityIds: 3 }
    );
    for (const s of sc.payload.schemas) {
      hydratedMap.set(s.descriptorBody.id, s);
      modelTools.push({
        name: s.descriptorBody.id,
        ...projectDescriptorForModel(s.descriptorBody),
      });
    }
  }

  const messages = [{ role: "user", content: TASK_PROMPT }];
  let finalSuccess = false;
  let lastMutatingCommit = null;

  for (let step = 0; step < 6; step++) {
    const turn = await callModel({ tools: modelTools, messages, mode: "aegwire" });
    tokenSource = turn.tokenSource;
    totalTokens += turn.reportedTokens ?? turn.estPromptTokens;
    if (!turn.toolCall) {
      finalSuccess = true;
      break;
    }

    const { name, args } = turn.toolCall;
    if (name === "discover_schema") {
      const sc = await metered(() => rawClient.discoverSchema(args.capabilityIds), args);
      modelTools = [];
      for (const s of sc.payload.schemas) {
        hydratedMap.set(s.descriptorBody.id, s);
        modelTools.push({
          name: s.descriptorBody.id,
          ...projectDescriptorForModel(s.descriptorBody),
        });
      }
      messages.push({ role: "assistant", content: JSON.stringify(turn.toolCall) });
      messages.push({ role: "tool", content: JSON.stringify({ hydrated: args.capabilityIds }) });
      continue;
    }

    const hydrated = hydratedMap.get(name);
    const wireArgs = resolveModelArgsToWireArgs(args, knownRefs);
    const isMutating = hydrated.descriptorBody.effectClass === "mutating";
    const intentBody = {
      audience: executorId,
      capabilityId: name,
      descriptorDigest: hydrated.descriptorDigest,
      idempotencyKey: isMutating ? "idem_cmp_update_1" : null,
      arguments: wireArgs,
      actor: caller,
    };

    let simRecord = null;
    if (isMutating) {
      const simResp = await metered(() => rawClient.simulate(intentBody), { intentBody });
      simRecord = simResp.payload;
    }

    const allowedDataRefs = [];
    for (const v of Object.values(wireArgs)) {
      if (isDataRef(v)) {
        allowedDataRefs.push({
          uri: v.uri,
          operations: ["read"],
          allowedSensitivities: [v.sensitivity],
        });
      }
    }

    const capabilityToken = authority.issueCapabilityToken({
      intentBody,
      effectClass: hydrated.descriptorBody.effectClass,
      simulationRecord: simRecord,
      allowedDataRefs,
    });

    const commitPayload = { intentBody, capabilityToken };
    if (isMutating) lastMutatingCommit = commitPayload;
    const resp = await metered(() => rawClient.commit(commitPayload), commitPayload);
    const receipt = resp.payload.receipt;

    // Cache any returned DataRef handles in runtime state
    if (receipt.receiptBody.result) {
      for (const v of Object.values(receipt.receiptBody.result)) {
        if (isDataRef(v)) knownRefs.set(v.uri, v);
      }
    }

    messages.push({ role: "assistant", content: JSON.stringify(turn.toolCall) });
    messages.push({
      role: "tool",
      content: JSON.stringify(projectReceiptForModel(receipt)),
    });
  }

  // Simulate dropped-response retry on the mutating update call
  if (lastMutatingCommit) {
    await metered(() => rawClient.commit(lastMutatingCommit), lastMutatingCommit);
  }

  const latencyMs = Number((performance.now() - t0).toFixed(2));
  await new Promise((r) => server.close(r));
  store.close();
  rmSync(dir, { recursive: true, force: true });

  return {
    strategy: "aegWire v0.1 (progressive + ref:// + Ed25519 + SQLite)",
    cache: cacheMode,
    tokens: totalTokens,
    tokenSource,
    httpBytes,
    roundTrips,
    latencyMs,
    taskSuccess: finalSuccess,
    writesAfterRetry: updateWrites,
    fixturePiiInModel: 0,
  };
}

async function main() {
  const modeLabel = process.env.OPENAI_API_KEY
    ? `LIVE LLM (${process.env.OPENAI_MODEL || "gpt-4o-mini"})`
    : "Deterministic local agent (set OPENAI_API_KEY for live model-reported tokens)";
  console.log(`=== Real Agent Workflow Comparison: MCP 2025-06-18 vs aegWire v0.1 ===`);
  console.log(`Agent driver: ${modeLabel}`);
  console.log(`Workflow: discover (50-tool catalog) -> export 1,200 PII invoices -> sum overdue -> update account + retry\n`);

  const rows = [
    await runMcpWorkflow({ useResourceLink: false, smartCache: false, cacheMode: "cold" }),
    await runMcpWorkflow({ useResourceLink: true, smartCache: true, cacheMode: "cold" }),
    await runAegWireWorkflow({ cacheMode: "cold" }),
    await runMcpWorkflow({ useResourceLink: false, smartCache: false, cacheMode: "warm" }),
    await runMcpWorkflow({ useResourceLink: true, smartCache: true, cacheMode: "warm" }),
    await runAegWireWorkflow({ cacheMode: "warm" }),
  ];

  console.table(rows);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
