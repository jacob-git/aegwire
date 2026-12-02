import { isDataRef } from "./dataplane.js";
import type {
  CapabilityIndexEntry,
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
