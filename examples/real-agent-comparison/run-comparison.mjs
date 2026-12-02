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

function percentile(values, p) {
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return Number(sorted[idx].toFixed(2));
}

/**
 * Compact model-facing projection of an aegWire receipt:
 * omits repeated capabilityId/status wrapper keys on committed outputs so the model
 * sees only the result payload (with DataRefs projected to { ref, summary }).
 */
function compactReceiptForModel(receipt) {
  const proj = projectReceiptForModel(receipt);
  if (proj.error) return { error: proj.error };
  const out = proj.output ?? {};
  if (out.data && typeof out.data === "object" && "ref" in out.data) {
    return { ref: out.data.ref, summary: out.data.summary };
  }
  return out;
}

async function callModel({ tools, messages, mode, includeIdempotencyKey = false }) {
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
      promptTokens: data.usage?.prompt_tokens ?? estTokens({ tools, messages }),
      completionTokens: data.usage?.completion_tokens ?? 0,
      tokenSource: "api_reported",
    };
  }

  const promptTokens = estTokens({ tools, messages });
  const toolNames = new Set(tools.map((t) => t.name));
  const lastToolMsg = [...messages].reverse().find((m) => m.role === "tool");

  let toolCall = null;
  let content = "";

  if (!lastToolMsg) {
    if (toolNames.has("discover_schema")) {
      toolCall = {
        name: "discover_schema",
        args: {
          ids: [
            "crm_export_invoices",
            "analytics_sum_overdue",
            "billing_update_account_status",
          ],
        },
      };
    } else {
      toolCall = { name: "crm_export_invoices", args: { quarter: "2026-Q4" } };
    }
  } else {
    const parsed = JSON.parse(lastToolMsg.content);
    if (parsed.hydrated) {
      toolCall = { name: "crm_export_invoices", args: { quarter: "2026-Q4" } };
    } else if (parsed.rows || parsed.resourceUri || parsed.ref) {
      const invoiceArg = parsed.ref ?? parsed.resourceUri ?? parsed;
      toolCall = {
        name: "analytics_sum_overdue",
        args: { accountId: "acct_42", invoices: invoiceArg },
      };
    } else if (typeof parsed.totalOverdueCents === "number") {
      toolCall = {
        name: "billing_update_account_status",
        args: {
          accountId: "acct_42",
          status: "escalated",
          overdueCents: parsed.totalOverdueCents,
          ...(includeIdempotencyKey ? { idempotencyKey: "idem_mcp_app_1" } : {}),
        },
      };
    } else {
      content = `Escalated acct_42 (mode=${mode}).`;
    }
  }

  const completionTokens = estTokens(toolCall ?? content);
  return {
    toolCall,
    content,
    promptTokens,
    completionTokens,
    tokenSource: "est_bytes_div_4",
  };
}

async function runSingleMcp({
  useResourceLink,
  smartCache,
  appIdempotency,
  cacheMode,
}) {
  const mcp = await startRealMcpHttpServer({ useResourceLink, appIdempotency });
  let httpBytes = 0;
  let roundTrips = 0;
  let promptTokens = 0;
  let completionTokens = 0;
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
    allTools = buildSharedCatalog().map((t) => ({
      name: t.name,
      description: t.description,
      inputSchema: t.inputSchema,
    }));
  }

  // If app-level idempotency is enabled, expose idempotencyKey in update schema
  const exposedTools = (smartCache ? allTools.slice(0, 3) : allTools).map((t) => {
    if (appIdempotency && t.name === "billing_update_account_status") {
      return {
        ...t,
        inputSchema: {
          ...t.inputSchema,
          required: [...(t.inputSchema.required ?? []), "idempotencyKey"],
          properties: {
            ...t.inputSchema.properties,
            idempotencyKey: { type: "string" },
          },
        },
      };
    }
    return t;
  });

  const messages = [{ role: "user", content: TASK_PROMPT }];
  let finalSuccess = false;
  let lastUpdateArgs = null;

  for (let step = 0; step < 6; step++) {
    const turn = await callModel({
      tools: exposedTools,
      messages,
      mode: smartCache ? "mcp-smart" : "mcp-all",
      includeIdempotencyKey: appIdempotency,
    });
    tokenSource = turn.tokenSource;
    promptTokens += turn.promptTokens;
    completionTokens += turn.completionTokens;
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

  // Simulated dropped-response retry on the mutating update call
  if (lastUpdateArgs) {
    await postRpc("tools/call", {
      name: "billing_update_account_status",
      arguments: lastUpdateArgs,
    });
  }

  const latencyMs = performance.now() - t0;
  const writesAfterRetry = mcp.getUpdateWrites();
  await mcp.close();

  return {
    promptTokens,
    completionTokens,
    totalTokens: promptTokens + completionTokens,
    tokenSource,
    httpBytes,
    roundTrips,
    latencyMs,
    taskSuccess: finalSuccess,
    writesAfterRetry,
    fixturePiiInModel: piiBytesInModel,
    transcriptBytes: Buffer.byteLength(JSON.stringify({ tools: exposedTools, messages }), "utf8"),
  };
}

async function runSingleAegWire({ cacheMode }) {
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
            summary: `1,200 Q4 invoices (${fixtureBytes.byteLength} bytes)`,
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
  const rawClient = new AegWireHttpClient(`http://127.0.0.1:${port}`, {
    "x-caller-token": "cmp-secret",
  });
  const authority = new Authority(issuerId, authKey, trustStore);

  const metered = async (fn, reqObj) => {
    httpBytes += Buffer.byteLength(JSON.stringify(reqObj), "utf8");
    const res = await fn();
    httpBytes += Buffer.byteLength(JSON.stringify(res), "utf8");
    roundTrips += 1;
    return res;
  };

  const t0 = performance.now();
  let promptTokens = 0;
  let completionTokens = 0;
  let tokenSource = "est_bytes_div_4";
  const knownRefs = new Map();
  const hydratedMap = new Map();

  // Runtime progressive discovery: fetch compact index (filtered/top-k) and hydrate selected schemas
  // before entering the model loop, matching how smart-cache MCP exposes only relevant tools to the model.
  let selectedIds;
  if (cacheMode === "cold") {
    const idx = await metered(() => rawClient.discoverIndex({ limit: 50 }), { limit: 50 });
    selectedIds = idx.payload.capabilities
      .filter((c) =>
        /invoice|overdue|billing/i.test(`${c.id} ${c.summary}`)
      )
      .map((c) => c.id);
    const sc = await metered(() => rawClient.discoverSchema(selectedIds), {
      capabilityIds: selectedIds,
    });
    for (const s of sc.payload.schemas) {
      hydratedMap.set(s.descriptorBody.id, s);
    }
  } else {
    selectedIds = [
      "crm_export_invoices",
      "analytics_sum_overdue",
      "billing_update_account_status",
    ];
    for (const id of selectedIds) {
      const sc = executor.discoverSchema({ capabilityIds: [id] });
      hydratedMap.set(id, sc.payload.schemas[0]);
    }
  }

  // Clean model-facing tool projection (no duplicated id/name keys)
  const modelTools = selectedIds.map((id) => {
    const d = hydratedMap.get(id).descriptorBody;
    return { name: d.id, description: d.description, inputSchema: d.inputSchema };
  });

  const messages = [{ role: "user", content: TASK_PROMPT }];
  let finalSuccess = false;
  let lastMutatingCommit = null;

  for (let step = 0; step < 6; step++) {
    const turn = await callModel({ tools: modelTools, messages, mode: "aegwire" });
    tokenSource = turn.tokenSource;
    promptTokens += turn.promptTokens;
    completionTokens += turn.completionTokens;
    if (!turn.toolCall) {
      finalSuccess = true;
      break;
    }

    const { name, args } = turn.toolCall;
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

    if (receipt.receiptBody.result) {
      for (const v of Object.values(receipt.receiptBody.result)) {
        if (isDataRef(v)) knownRefs.set(v.uri, v);
      }
    }

    messages.push({ role: "assistant", content: JSON.stringify(turn.toolCall) });
    messages.push({
      role: "tool",
      content: JSON.stringify(compactReceiptForModel(receipt)),
    });
  }

  // Simulated dropped-response retry on the mutating update call
  if (lastMutatingCommit) {
    await metered(() => rawClient.commit(lastMutatingCommit), lastMutatingCommit);
  }

  const latencyMs = performance.now() - t0;
  await new Promise((r) => server.close(r));
  store.close();
  rmSync(dir, { recursive: true, force: true });

  return {
    promptTokens,
    completionTokens,
    totalTokens: promptTokens + completionTokens,
    tokenSource,
    httpBytes,
    roundTrips,
    latencyMs,
    taskSuccess: finalSuccess,
    writesAfterRetry: updateWrites,
    fixturePiiInModel: 0,
    transcriptBytes: Buffer.byteLength(JSON.stringify({ tools: modelTools, messages }), "utf8"),
  };
}

async function aggregate(strategy, cache, runs, fn) {
  const samples = [];
  for (let i = 0; i < runs; i++) {
    samples.push(await fn());
  }
  const last = samples[samples.length - 1];
  const successes = samples.filter((s) => s.taskSuccess).length;
  return {
    strategy,
    cache,
    runs,
    successRate: `${successes}/${runs}`,
    promptTokens: Math.round(samples.reduce((s, x) => s + x.promptTokens, 0) / runs),
    compTokens: Math.round(samples.reduce((s, x) => s + x.completionTokens, 0) / runs),
    totalTokens: Math.round(samples.reduce((s, x) => s + x.totalTokens, 0) / runs),
    httpBytes: last.httpBytes,
    roundTrips: last.roundTrips,
    p50Ms: percentile(samples.map((s) => s.latencyMs), 50),
    p95Ms: percentile(samples.map((s) => s.latencyMs), 95),
    writesAfterRetry: last.writesAfterRetry,
    piiInModel: last.fixturePiiInModel,
    transcriptBytes: last.transcriptBytes,
  };
}

async function main() {
  const runs = Number(process.env.RUNS || (process.env.OPENAI_API_KEY ? "3" : "5"));
  const modeLabel = process.env.OPENAI_API_KEY
    ? `LIVE LLM (${process.env.OPENAI_MODEL || "gpt-4o-mini"}, tokenSource=api_reported)`
    : "Deterministic local agent (tokenSource=est_bytes_div_4; set OPENAI_API_KEY for live model-reported tokens)";

  console.log(`=== Real Agent Workflow Comparison: MCP 2025-06-18 vs aegWire v0.1 ===`);
  console.log(`Agent driver: ${modeLabel}`);
  console.log(`Workflow: 50-tool catalog -> export 1,200 PII invoices -> sum overdue -> update account + retry (runs=${runs})\n`);

  const rows = [
    await aggregate("MCP (all-schemas, inline)", "cold", runs, () =>
      runSingleMcp({ useResourceLink: false, smartCache: false, appIdempotency: false, cacheMode: "cold" })
    ),
    await aggregate("MCP (smart-cache + resource_link)", "cold", runs, () =>
      runSingleMcp({ useResourceLink: true, smartCache: true, appIdempotency: false, cacheMode: "cold" })
    ),
    await aggregate("MCP (smart-cache + resource_link + app-idemp)", "cold", runs, () =>
      runSingleMcp({ useResourceLink: true, smartCache: true, appIdempotency: true, cacheMode: "cold" })
    ),
    await aggregate("aegWire v0.1 (progressive + ref:// + Ed25519)", "cold", runs, () =>
      runSingleAegWire({ cacheMode: "cold" })
    ),
    await aggregate("MCP (smart-cache + resource_link)", "warm", runs, () =>
      runSingleMcp({ useResourceLink: true, smartCache: true, appIdempotency: false, cacheMode: "warm" })
    ),
    await aggregate("MCP (smart-cache + resource_link + app-idemp)", "warm", runs, () =>
      runSingleMcp({ useResourceLink: true, smartCache: true, appIdempotency: true, cacheMode: "warm" })
    ),
    await aggregate("aegWire v0.1 (progressive + ref:// + Ed25519)", "warm", runs, () =>
      runSingleAegWire({ cacheMode: "warm" })
    ),
  ];

  console.table(rows);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
