import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { computeBytesDigest } from "./jcs.js";
import type {
  AllowedDataRef,
  DataRef,
  DataRefOperation,
  Sensitivity,
} from "./types.js";

export interface StoredObject {
  ref: DataRef;
  bytes: Buffer;
}

export class DataPlaneStore {
  private readonly objects = new Map<string, StoredObject>();
  public fetchCount = 0;

  constructor(private readonly host = "dp.local") {}

  put(params: {
    sessionId: string;
    bytes: Buffer;
    contentType: string;
    sensitivity: Sensitivity;
    summary: string;
    ttlSeconds?: number;
    now?: Date;
  }): DataRef {
    const now = params.now ?? new Date();
    const ttl = params.ttlSeconds ?? 900;
    const id = `obj_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const uri = `ref://${this.host}/${id}`;
    const ref: DataRef = {
      uri,
      sessionId: params.sessionId,
      contentType: params.contentType,
      byteLength: params.bytes.byteLength,
      sha256: computeBytesDigest(params.bytes),
      sensitivity: params.sensitivity,
      summary: params.summary,
      expiresAt: new Date(now.getTime() + ttl * 1000).toISOString(),
    };
    this.objects.set(uri, { ref, bytes: Buffer.from(params.bytes) });
    return ref;
  }

  /**
   * Simulates storage corruption for conformance testing (Category 6).
   */
  corruptBytesForTest(uri: string, corruptedBytes: Buffer): void {
    const existing = this.objects.get(uri);
    if (!existing) {
      throw new Error(`DataRef not found: ${uri}`);
    }
    existing.bytes = Buffer.from(corruptedBytes);
  }

  fetch(uri: string): Buffer | null {
    this.fetchCount += 1;
    const entry = this.objects.get(uri);
    return entry ? Buffer.from(entry.bytes) : null;
  }
}

/**
 * File-backed DataPlaneStore for cross-process demos and restart persistence.
 */
export class FileDataPlaneStore extends DataPlaneStore {
  constructor(
    private readonly dirPath: string,
    host = "dp.local"
  ) {
    super(host);
    mkdirSync(this.dirPath, { recursive: true });
  }

  override put(params: {
    sessionId: string;
    bytes: Buffer;
    contentType: string;
    sensitivity: Sensitivity;
    summary: string;
    ttlSeconds?: number;
    now?: Date;
  }): DataRef {
    const ref = super.put(params);
    const key = ref.uri.split("/").pop()!;
    writeFileSync(join(this.dirPath, `${key}.bin`), params.bytes);
    return ref;
  }

  override fetch(uri: string): Buffer | null {
    const inMem = super.fetch(uri);
    if (inMem) return inMem;
    const key = uri.split("/").pop();
    if (!key) return null;
    const p = join(this.dirPath, `${key}.bin`);
    return existsSync(p) ? readFileSync(p) : null;
  }
}

export function isDataRef(value: unknown): value is DataRef {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const obj = value as Record<string, unknown>;
  return (
    typeof obj.uri === "string" &&
    obj.uri.startsWith("ref://") &&
    typeof obj.sessionId === "string" &&
    typeof obj.sha256 === "string" &&
    typeof obj.byteLength === "number" &&
    typeof obj.sensitivity === "string" &&
    typeof obj.expiresAt === "string"
  );
}

export function authorizeDataRef(params: {
  ref: DataRef;
  operation: DataRefOperation;
  allowedDataRefs: AllowedDataRef[];
  sessionId: string;
  now: Date;
}): { ok: true; matchedRule: AllowedDataRef } | { ok: false; code: "DATAREF_UNAUTHORIZED" | "DATAREF_EXPIRED"; message: string } {
  const { ref, operation, allowedDataRefs, sessionId, now } = params;

  if (Date.parse(ref.expiresAt) <= now.getTime()) {
    return {
      ok: false,
      code: "DATAREF_EXPIRED",
      message: `DataRef ${ref.uri} has expired.`,
    };
  }

  if (ref.sessionId !== sessionId) {
    return {
      ok: false,
      code: "DATAREF_UNAUTHORIZED",
      message: `DataRef ${ref.uri} does not belong to active session.`,
    };
  }

  const rule = allowedDataRefs.find((entry) => entry.uri === ref.uri);
  if (!rule) {
    return {
      ok: false,
      code: "DATAREF_UNAUTHORIZED",
      message: `DataRef ${ref.uri} is not authorized by capability token.`,
    };
  }

  if (!rule.operations.includes(operation)) {
    return {
      ok: false,
      code: "DATAREF_UNAUTHORIZED",
      message: `Operation '${operation}' is not permitted on ${ref.uri}.`,
    };
  }

  if (!rule.allowedSensitivities.includes(ref.sensitivity)) {
    return {
      ok: false,
      code: "DATAREF_UNAUTHORIZED",
      message: `Sensitivity '${ref.sensitivity}' is not permitted on ${ref.uri}.`,
    };
  }

  if (rule.maxBytes !== undefined && ref.byteLength > rule.maxBytes) {
    return {
      ok: false,
      code: "DATAREF_UNAUTHORIZED",
      message: `DataRef ${ref.uri} exceeds maxBytes limit.`,
    };
  }

  return { ok: true, matchedRule: rule };
}
