import { isDataRef } from "./dataplane.js";
import { Executor } from "./executor.js";
import type {
  DescriptorBody,
  EffectClass,
  Sensitivity,
} from "./types.js";

/**
 * MCP Specification 2025-06-18 Tool shape.
 */
export interface McpToolDefinition {
  name: string;
  title?: string;
  description?: string;
  inputSchema: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  annotations?: {
    title?: string;
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
    openWorldHint?: boolean;
  };
}

export interface McpContentItem {
  type: "text" | "resource_link";
  text?: string;
  uri?: string;
  name?: string;
  mimeType?: string;
  description?: string;
}

export interface McpCallToolResult {
  content: McpContentItem[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

export interface UpstreamMcpServer {
  name: string;
  version?: string;
  listTools(): Promise<McpToolDefinition[]>;
  callTool(
    name: string,
    args: Record<string, unknown>
  ): Promise<McpCallToolResult>;
  readResource?(uri: string): Promise<{ bytes: Buffer; mimeType: string }>;
}

export interface BridgeToolPolicy {
  effectClass?: EffectClass;
  requiresApproval?: boolean;
  outputSensitivity?: Sensitivity;
  inlineByteThreshold?: number;
}

function firstSentence(text: string): string {
  const trimmed = text.trim();
  const idx = trimmed.indexOf(".");
  const candidate = idx > 0 ? trimmed.slice(0, idx + 1) : trimmed;
  return candidate.length > 160 ? `${candidate.slice(0, 157)}...` : candidate;
}

/**
 * Wraps object/array/string input properties with `anyOf: [upstreamSchema, DataRef]`
 * (using `anyOf` rather than `oneOf` because a DataRef object also matches `{"type":"object"}`).
 */
export function advertiseDataRefInputs(
  inputSchema: Record<string, unknown>
): Record<string, unknown> {
  const props = inputSchema.properties as
    | Record<string, Record<string, unknown>>
    | undefined;
  if (!props || typeof props !== "object") {
    return inputSchema;
  }

  const nextProps: Record<string, unknown> = {};
  for (const [key, propSchema] of Object.entries(props)) {
    const t = propSchema?.type;
    if (t === "array" || t === "object" || t === "string") {
      nextProps[key] = {
        anyOf: [propSchema, { $ref: "aegwire://types/DataRef" }],
      };
    } else {
      nextProps[key] = propSchema;
    }
  }

  return {
    ...inputSchema,
    properties: nextProps,
  };
}

export function advertiseDataRefOutput(
  outputSchema: Record<string, unknown> | undefined
): Record<string, unknown> | null {
  if (!outputSchema) return null;
  return {
    anyOf: [
      outputSchema,
      {
        type: "object",
        required: ["data"],
        properties: {
          data: { $ref: "aegwire://types/DataRef" },
        },
      },
    ],
  };
}

function validateValueAgainstBasicSchema(
  value: unknown,
  schema: Record<string, unknown>,
  fieldName: string
): void {
  const expectedType = schema.type;
  if (expectedType === "array" && !Array.isArray(value)) {
    throw new Error(
      `Dereferenced argument '${fieldName}' failed upstream schema validation: expected array.`
    );
  }
  if (
    expectedType === "object" &&
    (value === null || typeof value !== "object" || Array.isArray(value))
  ) {
    throw new Error(
      `Dereferenced argument '${fieldName}' failed upstream schema validation: expected object.`
    );
  }
  if (expectedType === "string" && typeof value !== "string") {
    throw new Error(
      `Dereferenced argument '${fieldName}' failed upstream schema validation: expected string.`
    );
  }
  if (expectedType === "object" && Array.isArray(schema.required)) {
    const obj = value as Record<string, unknown>;
    for (const reqKey of schema.required) {
      if (typeof reqKey === "string" && !(reqKey in obj)) {
        throw new Error(
          `Dereferenced argument '${fieldName}' missing required property '${reqKey}'.`
        );
      }
    }
  }
}

/**
 * Deterministic MCP 2025-06-18 Tool -> aegWire DescriptorBody mapping (§7.1).
 * MCP annotations are treated as untrusted server hints; defaults are conservative.
 */
export function mapMcpToolToDescriptor(
  serverNamespace: string,
  serverVersion: string | undefined,
  tool: McpToolDefinition,
  policy?: BridgeToolPolicy
): DescriptorBody {
  const effectClass: EffectClass = policy?.effectClass ?? "mutating";
  const requiresApproval =
    policy?.requiresApproval ?? effectClass !== "read_only";
  const summary =
    tool.title && tool.title.trim().length > 0
      ? tool.title.trim()
      : tool.description && tool.description.trim().length > 0
      ? firstSentence(tool.description)
      : tool.name;

  return {
    id: `${serverNamespace}.${tool.name}`,
    version: serverVersion && serverVersion.length > 0 ? serverVersion : "0.0.0",
    summary,
    description: tool.description ?? "",
    effectClass,
    requiresApproval,
    // Generic bridge cannot manufacture dry-run simulation (§7.3)
    simulationSupport: "unavailable",
    inputSchema: advertiseDataRefInputs(tool.inputSchema),
    outputSchema: advertiseDataRefOutput(tool.outputSchema),
    upstreamAnnotations: tool.annotations
      ? { ...tool.annotations }
      : null,
  };
}

/**
 * Bridges an upstream MCP 2025-06-18 server onto an aegWire Executor, handling:
 * - Deterministic descriptor mapping + rug-pull digest pinning
 * - Pre-call DataRef dereferencing into inline MCP tool arguments
 * - Output conversion into DataRef handles for large or sensitive payloads
 */
export async function mountMcpServerOnExecutor(params: {
  executor: Executor;
  server: UpstreamMcpServer;
  policies?: Record<string, BridgeToolPolicy>;
  defaultInlineByteThreshold?: number;
}): Promise<string[]> {
  const { executor, server, policies = {} } = params;
  const defaultThreshold = params.defaultInlineByteThreshold ?? 4096;
  const tools = await server.listTools();
  const registeredIds: string[] = [];

  for (const tool of tools) {
    const policy = policies[tool.name];
    const descriptorBody = mapMcpToolToDescriptor(
      server.name,
      server.version,
      tool,
      policy
    );
    const threshold = policy?.inlineByteThreshold ?? defaultThreshold;
    const outputSensitivity: Sensitivity =
      policy?.outputSensitivity ?? "internal";

    executor.registerCapability({
      descriptorBody,
      execute: async (args, ctx) => {
        // Dereference any DataRef arguments and validate against original upstream inputSchema (§7.2)
        const upstreamProps = (tool.inputSchema.properties ?? {}) as Record<
          string,
          Record<string, unknown>
        >;
        const upstreamArgs: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(args)) {
          if (isDataRef(v)) {
            const bytes = ctx.resolvedDataRefs.get(v.uri);
            if (!bytes) {
              throw new Error(`Missing resolved DataRef bytes for ${v.uri}`);
            }
            const text = bytes.toString("utf8");
            const decoded = v.contentType.includes("json")
              ? JSON.parse(text)
              : text;
            if (upstreamProps[k]) {
              validateValueAgainstBasicSchema(decoded, upstreamProps[k], k);
            }
            upstreamArgs[k] = decoded;
          } else {
            upstreamArgs[k] = v;
          }
        }

        const mcpResult = await server.callTool(tool.name, upstreamArgs);
        if (mcpResult.isError) {
          throw new Error("Upstream MCP tool returned an error.");
        }

        // Convert resource_link or large/sensitive outputs into DataRef handles (§7.2)
        const resourceLink = mcpResult.content.find(
          (c) => c.type === "resource_link" && c.uri
        );
        if (resourceLink && resourceLink.uri && server.readResource) {
          const fetched = await server.readResource(resourceLink.uri);
          const ref = ctx.dataPlane.put({
            sessionId: ctx.caller.sessionId,
            bytes: fetched.bytes,
            contentType: fetched.mimeType,
            sensitivity: outputSensitivity,
            summary:
              resourceLink.description ??
              `Bridged MCP resource (${fetched.bytes.byteLength} bytes, ${fetched.mimeType})`,
            now: ctx.now,
          });
          return { data: ref };
        }

        const rawPayload =
          mcpResult.structuredContent !== undefined
            ? JSON.stringify(mcpResult.structuredContent)
            : mcpResult.content
                .filter((c) => c.type === "text" && c.text !== undefined)
                .map((c) => c.text)
                .join("\n");
        const payloadBytes = Buffer.from(rawPayload, "utf8");

        const isSensitive =
          outputSensitivity === "pii" || outputSensitivity === "restricted";
        if (isSensitive || payloadBytes.byteLength > threshold) {
          const ref = ctx.dataPlane.put({
            sessionId: ctx.caller.sessionId,
            bytes: payloadBytes,
            contentType:
              mcpResult.structuredContent !== undefined
                ? "application/json"
                : "text/plain",
            sensitivity: outputSensitivity,
            summary: `Bridged output from ${descriptorBody.id} (${payloadBytes.byteLength} bytes, sensitivity: ${outputSensitivity})`,
            now: ctx.now,
          });
          return { data: ref };
        }

        return mcpResult.structuredContent !== undefined
          ? mcpResult.structuredContent
          : { text: rawPayload };
      },
    });

    registeredIds.push(descriptorBody.id);
  }

  return registeredIds;
}
