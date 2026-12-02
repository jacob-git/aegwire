import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { randomUUID } from "node:crypto";
import { Executor } from "./executor.js";
import type {
  AuthenticatedCaller,
  CapabilityIndexEntry,
  CommitRequestPayload,
  CommitResponsePayload,
  HydratedSchemaEntry,
  IntentBody,
  ReceiptGetRequestPayload,
  ReceiptGetResponsePayload,
  RequestEnvelope,
  ResponseEnvelope,
  SimulationRecord,
} from "./types.js";

export interface HttpServerOptions {
  executor: Executor;
  /**
   * Transport-level caller authentication (§2.2).
   * Must derive caller identity from authenticated transport headers/mTLS/session,
   * never blindly trusting actor fields inside the JSON body.
   */
  authenticateRequest: (req: IncomingMessage) => AuthenticatedCaller | null;
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const data = Buffer.from(JSON.stringify(body), "utf8");
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": String(data.byteLength),
  });
  res.end(data);
}

export function createExecutorHttpServer(opts: HttpServerOptions): Server {
  const { executor, authenticateRequest } = opts;

  return createServer(async (req, res) => {
    if (req.method === "GET" && req.url === "/health") {
      sendJson(res, 200, { ok: true, executorId: executor.executorId });
      return;
    }

    if (req.method !== "POST" || req.url !== "/aegwire") {
      sendJson(res, 404, { ok: false, error: "Not found" });
      return;
    }

    try {
      const env = (await readJsonBody(req)) as RequestEnvelope<any>;
      if (env.protocol !== "aegwire/0.1") {
        sendJson(res, 400, {
          protocol: "aegwire/0.1",
          messageId: `msg_${randomUUID().slice(0, 8)}`,
          inReplyTo: env.messageId ?? "",
          timestamp: new Date().toISOString(),
          ok: false,
          error: {
            code: "TOKEN_INVALID",
            message: "Unsupported protocol version.",
            retryable: false,
          },
        });
        return;
      }

      if (env.type === "discover.index") {
        sendJson(res, 200, executor.discoverIndex(env.payload));
        return;
      }
      if (env.type === "discover.schema") {
        sendJson(res, 200, executor.discoverSchema(env.payload));
        return;
      }
      if (env.type === "simulate") {
        sendJson(res, 200, await executor.simulate(env.payload));
        return;
      }

      const caller = authenticateRequest(req);
      if (!caller) {
        sendJson(res, 401, {
          protocol: "aegwire/0.1",
          messageId: `msg_${randomUUID().slice(0, 8)}`,
          inReplyTo: env.messageId,
          timestamp: new Date().toISOString(),
          ok: false,
          error: {
            code: "CALLER_MISMATCH",
            message: "Missing or invalid transport caller authentication.",
            retryable: false,
          },
        });
        return;
      }

      if (env.type === "commit") {
        const resp = await executor.commit(
          env.payload as CommitRequestPayload,
          caller
        );
        sendJson(res, 200, resp);
        return;
      }

      if (env.type === "receipt.get") {
        const resp = executor.receiptGet(
          env.payload as ReceiptGetRequestPayload,
          caller
        );
        sendJson(res, 200, resp);
        return;
      }

      sendJson(res, 400, { ok: false, error: `Unknown message type` });
    } catch (err) {
      sendJson(res, 500, {
        protocol: "aegwire/0.1",
        messageId: `msg_${randomUUID().slice(0, 8)}`,
        inReplyTo: "",
        timestamp: new Date().toISOString(),
        ok: false,
        error: {
          code: "EXECUTION_FAILED",
          message: err instanceof Error ? err.message : "Internal server error",
          retryable: false,
        },
      });
    }
  });
}

export class AegWireHttpClient {
  constructor(
    private readonly baseUrl: string,
    private readonly authHeaders: Record<string, string>
  ) {}

  private async post<Req, Res>(
    type: RequestEnvelope["type"],
    payload: Req
  ): Promise<ResponseEnvelope<Res>> {
    const envelope: RequestEnvelope<Req> = {
      protocol: "aegwire/0.1",
      messageId: `msg_${randomUUID().replace(/-/g, "").slice(0, 12)}`,
      timestamp: new Date().toISOString(),
      type,
      payload,
    };
    const resp = await fetch(`${this.baseUrl}/aegwire`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...this.authHeaders,
      },
      body: JSON.stringify(envelope),
    });
    return (await resp.json()) as ResponseEnvelope<Res>;
  }

  discoverIndex(params?: {
    namespace?: string;
    query?: string;
    limit?: number;
  }) {
    return this.post<
      typeof params,
      { executorId: string; capabilities: CapabilityIndexEntry[] }
    >("discover.index", params ?? {});
  }

  discoverSchema(capabilityIds: string[]) {
    return this.post<
      { capabilityIds: string[] },
      { executorId: string; schemas: HydratedSchemaEntry[] }
    >("discover.schema", { capabilityIds });
  }

  simulate(intentBody: IntentBody) {
    return this.post<{ intentBody: IntentBody }, SimulationRecord>("simulate", {
      intentBody,
    });
  }

  commit(payload: CommitRequestPayload) {
    return this.post<CommitRequestPayload, CommitResponsePayload>(
      "commit",
      payload
    );
  }

  receiptGet(payload: ReceiptGetRequestPayload) {
    return this.post<ReceiptGetRequestPayload, ReceiptGetResponsePayload>(
      "receipt.get",
      payload
    );
  }
}
