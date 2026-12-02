import { isDataRef } from "./dataplane.js";
import type {
  CapabilityIndexEntry,
  DataRef,
  DescriptorBody,
  Receipt,
} from "./types.js";

/**
 * Model Context Boundary (§8):
 * Projects runtime wire objects into the minimal model-facing view.
 * Strips Ed25519 signatures, full CapabilityTokens, receipt envelopes,
 * idempotency bookkeeping, and raw DataRef bytes.
 */

export interface ModelDiscoveryEntry {
  id: string;
  summary: string;
  effectClass: CapabilityIndexEntry["effectClass"];
}

export interface ModelHydratedTool {
  id: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface ModelExecutionResult {
  capabilityId: string;
  status: Receipt["receiptBody"]["status"];
  output: Record<string, unknown> | null;
  error?: { code: string; message: string };
}

export function projectDiscoveryIndexForModel(
  entries: CapabilityIndexEntry[]
): ModelDiscoveryEntry[] {
  return entries.map((e) => ({
    id: e.id,
    summary: e.summary,
    effectClass: e.effectClass,
  }));
}

export function projectDescriptorForModel(
  descriptor: DescriptorBody
): ModelHydratedTool {
  return {
    id: descriptor.id,
    description: descriptor.description,
    inputSchema: descriptor.inputSchema,
  };
}

export function projectReceiptForModel(receipt: Receipt): ModelExecutionResult {
  const rb = receipt.receiptBody;
  let projectedOutput: Record<string, unknown> | null = null;

  if (rb.result !== null) {
    projectedOutput = {};
    for (const [k, v] of Object.entries(rb.result)) {
      if (isDataRef(v)) {
        // Model sees only the handle URI, structural summary, size, and sensitivity
        projectedOutput[k] = {
          ref: v.uri,
          byteLength: v.byteLength,
          sensitivity: v.sensitivity,
          summary: v.summary,
        };
      } else {
        projectedOutput[k] = v;
      }
    }
  }

  return {
    capabilityId: rb.capabilityId,
    status: rb.status,
    output: projectedOutput,
    ...(rb.error ? { error: { code: rb.error.code, message: rb.error.message } } : {}),
  };
}

/**
 * Resolves model-facing short `ref://` URI strings back into complete runtime DataRef
 * objects BEFORE constructing IntentBody and computing intentDigest (§8).
 */
export function resolveModelArgsToWireArgs(
  modelArgs: Record<string, unknown>,
  knownRefs: Map<string, DataRef>
): Record<string, unknown> {
  const resolveVal = (val: unknown): unknown => {
    if (typeof val === "string" && val.startsWith("ref://")) {
      const full = knownRefs.get(val);
      if (!full) {
        throw new Error(`Unknown DataRef URI in model arguments: ${val}`);
      }
      return full;
    }
    if (Array.isArray(val)) {
      return val.map(resolveVal);
    }
    if (val && typeof val === "object") {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
        out[k] = resolveVal(v);
      }
      return out;
    }
    return val;
  };

  return resolveVal(modelArgs) as Record<string, unknown>;
}
