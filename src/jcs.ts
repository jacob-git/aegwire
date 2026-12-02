import { createHash } from "node:crypto";

/**
 * RFC 8785 (JSON Canonicalization Scheme, JCS) serializer.
 * Produces deterministic UTF-8 JSON bytes with lexicographically sorted object keys
 * (UTF-16 code unit order per RFC 8785 section 3.2.3) and standard JSON number formatting.
 */
export function canonicalizeJCS(value: unknown): string {
  if (value === null) {
    return "null";
  }
  const t = typeof value;
  if (t === "boolean") {
    return value ? "true" : "false";
  }
  if (t === "number") {
    if (!Number.isFinite(value as number)) {
      throw new Error("RFC 8785 JCS forbids NaN and Infinity");
    }
    return Object.is(value, -0) ? "0" : JSON.stringify(value);
  }
  if (t === "string") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    const items = value.map((item) =>
      item === undefined ? "null" : canonicalizeJCS(item)
    );
    return `[${items.join(",")}]`;
  }
  if (t === "object") {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj)
      .filter((k) => obj[k] !== undefined)
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const pairs = keys.map(
      (k) => `${JSON.stringify(k)}:${canonicalizeJCS(obj[k])}`
    );
    return `{${pairs.join(",")}}`;
  }
  throw new Error(`Unsupported value type for JCS canonicalization: ${t}`);
}

export function sha256Hex(data: Buffer | string): string {
  return createHash("sha256").update(data).digest("hex");
}

export function computeCanonicalDigest(body: unknown): string {
  const canonical = canonicalizeJCS(body);
  return `sha256:${sha256Hex(Buffer.from(canonical, "utf8"))}`;
}

export function computeBytesDigest(bytes: Buffer): string {
  return `sha256:${sha256Hex(bytes)}`;
}
