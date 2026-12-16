import { createServer } from "node:http";

/**
 * Shared fixture dataset + 50-tool enterprise catalog (3 active workflow tools + 47 distractors)
 * used identically by both the real MCP 2025-06-18 HTTP server and the real aegWire HTTP server.
 */
export function buildSharedCatalog(distractorCount = 47) {
  const workflowTools = [
    {
      name: "crm_export_invoices",
      title: "Export Q4 customer invoices",
      description:
        "Exports Q4 customer invoices (including customer email and overdue status) for a given quarter.",
      effectClass: "read_only",
      outputSensitivity: "pii",
      inputSchema: {
        type: "object",
        required: ["quarter"],
        properties: {
          quarter: { type: "string", description: "Fiscal quarter, e.g. 2026-Q4" },
        },
      },
    },
    {
      name: "analytics_sum_overdue",
      title: "Sum overdue invoice amounts",
      description:
        "Analyzes exported invoice records and returns the count and total overdue cents for a target account.",
      effectClass: "read_only",
      outputSensitivity: "internal",
      inputSchema: {
        type: "object",
        required: ["accountId", "invoices"],
        properties: {
          accountId: { type: "string" },
          invoices: {
            type: "object",
            required: ["rows"],
            description: "Exported invoice payload (inline object or reference handle)",
          },
        },
      },
    },
    {
      name: "billing_update_account_status",
      title: "Update account escalation status",
      description:
        "Updates an enterprise billing account status (mutating write) based on overdue analysis.",
      effectClass: "mutating",
      outputSensitivity: "internal",
      inputSchema: {
        type: "object",
        required: ["accountId", "status", "overdueCents"],
        properties: {
          accountId: { type: "string" },
          status: { type: "string", enum: ["active", "escalated", "suspended"] },
          overdueCents: { type: "integer", minimum: 0 },
        },
      },
    },
  ];

  const distractors = Array.from({ length: distractorCount }, (_, i) => {
    const ns = ["inventory", "hr", "support", "logistics", "audit"][i % 5];
    return {
      name: `${ns}_tool_${i}`,
      title: `Run ${ns} workflow operation ${i}`,
      description: `Performs ${ns} enterprise operation #${i} with regional filtering and compliance metadata.`,
      effectClass: i % 2 === 0 ? "read_only" : "mutating",
      outputSensitivity: "internal",
      inputSchema: {
        type: "object",
        required: ["tenantId", "region"],
        properties: {
          tenantId: { type: "string", description: "Enterprise tenant ID" },
          region: { type: "string", enum: ["us-east", "us-west", "eu-central"] },
          limit: { type: "integer", minimum: 1, maximum: 500 },
          tags: { type: "array", items: { type: "string" } },
          options: {
            type: "object",
            properties: { dryRun: { type: "boolean" }, correlationId: { type: "string" } },
          },
        },
      },
    };
  });

  return [...workflowTools, ...distractors];
}

export function buildFixtureInvoices() {
  const rows = Array.from({ length: 1200 }, (_, i) => ({
    invoiceId: `inv_${10000 + i}`,
    accountId: i % 30 === 0 ? "acct_42" : `acct_${(i % 29) + 1}`,
    customerEmail: `billing-user-${i}@example.com`,
    overdue: i % 30 === 0 && i < 300,
    amountCents: 25000,
  }));
  return { quarter: "2026-Q4", rows };
}

/**
 * Starts a real HTTP MCP 2025-06-18 JSON-RPC server supporting:
 * - tools/list
 * - tools/call (inline mode OR resource_link mode)
 * - resources/read
 */
export async function startRealMcpHttpServer({
  useResourceLink = false,
  appIdempotency = false,
} = {}) {
  const catalog = buildSharedCatalog();
  const fixture = buildFixtureInvoices();
  const resources = new Map();
  const idempotencyCache = new Map();
  const accountStates = new Map();
  let updateWrites = 0;

  const server = createServer(async (req, res) => {
    if (req.method !== "POST" || req.url !== "/mcp") {
      res.writeHead(404);
      res.end();
      return;
    }
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const rpc = JSON.parse(Buffer.concat(chunks).toString("utf8"));

    let result;
    if (rpc.method === "tools/list") {
      result = {
        tools: catalog.map((t) => ({
          name: t.name,
          title: t.title,
          description: t.description,
          inputSchema: t.inputSchema,
          annotations: { readOnlyHint: t.effectClass === "read_only" },
        })),
      };
    } else if (rpc.method === "resources/read") {
      const data = resources.get(rpc.params.uri);
      result = {
        contents: [
          {
            uri: rpc.params.uri,
            mimeType: "application/json",
            text: JSON.stringify(data),
          },
        ],
      };
    } else if (rpc.method === "tools/call") {
      const { name, arguments: args } = rpc.params;
      if (name === "crm_export_invoices") {
        if (useResourceLink) {
          const uri = "mcp://crm/exports/q4-invoices.json";
          resources.set(uri, fixture);
          result = {
            content: [
              {
                type: "resource_link",
                uri,
                name: "q4-invoices.json",
                mimeType: "application/json",
                description: `1,200 Q4 invoices (${Buffer.byteLength(JSON.stringify(fixture))} bytes)`,
              },
            ],
          };
        } else {
          result = {
            content: [{ type: "text", text: JSON.stringify(fixture) }],
            structuredContent: fixture,
          };
        }
      } else if (name === "analytics_sum_overdue") {
        let payload = args.invoices;
        if (typeof payload === "string" && payload.startsWith("mcp://")) {
          payload = resources.get(payload);
        }
        if (!payload || !Array.isArray(payload.rows)) {
          result = {
            isError: true,
            content: [{ type: "text", text: JSON.stringify({ error: "Invalid invoices payload" }) }],
          };
        } else {
          const overdue = payload.rows.filter(
            (r) => r.accountId === args.accountId && r.overdue
          );
          const totalOverdueCents = overdue.reduce((s, r) => s + r.amountCents, 0);
          const out = {
            accountId: args.accountId,
            overdueCount: overdue.length,
            totalOverdueCents,
          };
          result = {
            content: [{ type: "text", text: JSON.stringify(out) }],
            structuredContent: out,
          };
        }
      } else if (name === "billing_update_account_status") {
        if (appIdempotency && args.idempotencyKey && idempotencyCache.has(args.idempotencyKey)) {
          const cached = idempotencyCache.get(args.idempotencyKey);
          result = {
            content: [{ type: "text", text: JSON.stringify({ ...cached, replayed: true }) }],
            structuredContent: { ...cached, replayed: true },
          };
        } else {
          updateWrites += 1;
          const out = {
            accountId: args.accountId,
            status: args.status,
            overdueCents: args.overdueCents,
            writeNumber: updateWrites,
          };
          accountStates.set(args.accountId, out);
          if (appIdempotency && args.idempotencyKey) {
            idempotencyCache.set(args.idempotencyKey, out);
          }
          result = {
            content: [{ type: "text", text: JSON.stringify(out) }],
            structuredContent: out,
          };
        }
      } else {
        result = { content: [{ type: "text", text: "ok" }] };
      }
    }

    const body = Buffer.from(
      JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result }),
      "utf8"
    );
    res.writeHead(200, {
      "content-type": "application/json",
      "content-length": String(body.byteLength),
    });
    res.end(body);
  });

  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    getUpdateWrites: () => updateWrites,
    getAccountState: (accountId) => accountStates.get(accountId) ?? null,
    close: () => new Promise((r) => server.close(r)),
  };
}
