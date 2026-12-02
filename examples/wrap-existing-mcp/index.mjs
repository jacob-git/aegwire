import {
  AegWireHttpClient,
  Authority,
  createExecutorHttpServer,
  DataPlaneStore,
  Executor,
  generateEd25519KeyPair,
  mountMcpServerOnExecutor,
  projectReceiptForModel,
} from "@pallattu/aegwire";

// 1. Any existing MCP 2025-06-18 server (replace with your real MCP client/server)
const existingMcpServer = {
  name: "crm",
  version: "1.0.0",
  async listTools() {
    return [
      {
        name: "export_contacts",
        title: "Export CRM contacts",
        description: "Returns customer contact rows containing PII.",
        inputSchema: { type: "object", properties: { segment: { type: "string" } } },
      },
    ];
  },
  async callTool(name) {
    if (name !== "export_contacts") throw new Error("Unknown tool");
    const rows = Array.from({ length: 200 }, (_, i) => ({
      id: i,
      email: `user${i}@example.com`,
    }));
    return {
      content: [{ type: "text", text: JSON.stringify(rows) }],
      structuredContent: { rows },
    };
  },
};

// 2. Wrap it with an aegWire Executor + HTTP transport
const authKey = generateEd25519KeyPair("auth-1");
const execKey = generateEd25519KeyPair("exec-1");
const issuerId = "urn:example:authority";
const executorId = "urn:example:executor:crm-bridge";
const trustStore = {
  authorities: { [issuerId]: { [authKey.kid]: authKey.publicKeyPem } },
  executors: { [executorId]: { [execKey.kid]: execKey.publicKeyPem } },
};
const caller = { principalId: "user:dev", agentId: "agent:local", sessionId: "sess_1" };

const executor = new Executor({
  executorId,
  keyPair: execKey,
  trustStore,
  dataPlane: new DataPlaneStore("dp.local"),
});

await mountMcpServerOnExecutor({
  executor,
  server: existingMcpServer,
  policies: {
    export_contacts: { effectClass: "read_only", requiresApproval: false, outputSensitivity: "pii" },
  },
});

const server = createExecutorHttpServer({
  executor,
  authenticateRequest: (req) =>
    req.headers["x-caller-token"] === "dev-secret" ? caller : null,
});

await new Promise((r) => server.listen(0, "127.0.0.1", r));
const { port } = server.address();

// 3. Call it over HTTP and inspect the projected model view (PII stays in Data Plane)
const client = new AegWireHttpClient(`http://127.0.0.1:${port}`, {
  "x-caller-token": "dev-secret",
});
const authority = new Authority(issuerId, authKey, trustStore);
const digest = executor.getActiveDescriptorDigest("crm.export_contacts");
const intentBody = {
  audience: executorId,
  capabilityId: "crm.export_contacts",
  descriptorDigest: digest,
  idempotencyKey: null,
  arguments: { segment: "enterprise" },
  actor: caller,
};
const capabilityToken = authority.issueCapabilityToken({
  intentBody,
  effectClass: "read_only",
});

const resp = await client.commit({ intentBody, capabilityToken });
console.log("Projected model output:", JSON.stringify(projectReceiptForModel(resp.payload.receipt), null, 2));

server.close();
