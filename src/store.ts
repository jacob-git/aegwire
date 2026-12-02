import { DatabaseSync } from "node:sqlite";
import type { Receipt } from "./types.js";

export interface DurableIdempotencyRecord {
  scopeKey: string;
  principalId: string;
  capabilityId: string;
  idempotencyKey: string;
  intentDigest: string;
  descriptorDigest: string;
  tokenId: string;
  policyVersion: string;
  state: "pending" | "committed" | "failed" | "outcome_unknown";
  claimedAt: string;
  receipt: Receipt | null;
  expiresAtMs: number;
}

export interface StateStore {
  getIdempotency(scopeKey: string): DurableIdempotencyRecord | undefined;
  findByCapabilityAndKey(
    capabilityId: string,
    idempotencyKey: string,
    nowMs: number
  ): DurableIdempotencyRecord | undefined;
  listPending(): DurableIdempotencyRecord[];
  /**
   * Atomically verifies token usage < maxUses, increments token usage,
   * and (if record is provided) inserts the `pending` idempotency record.
   */
  claimAtomic(params: {
    tokenId: string;
    maxUses: number;
    record: DurableIdempotencyRecord | null;
  }): { ok: true } | { ok: false; reason: "TOKEN_EXHAUSTED" | "ALREADY_EXISTS" };
  updateRecord(
    scopeKey: string,
    state: DurableIdempotencyRecord["state"],
    receipt: Receipt
  ): void;
  close?(): void;
}

export class MemoryStateStore implements StateStore {
  private readonly records = new Map<string, DurableIdempotencyRecord>();
  private readonly tokenUses = new Map<string, number>();

  getIdempotency(scopeKey: string): DurableIdempotencyRecord | undefined {
    const rec = this.records.get(scopeKey);
    return rec ? { ...rec } : undefined;
  }

  findByCapabilityAndKey(
    capabilityId: string,
    idempotencyKey: string,
    nowMs: number
  ): DurableIdempotencyRecord | undefined {
    for (const rec of this.records.values()) {
      if (
        rec.capabilityId === capabilityId &&
        rec.idempotencyKey === idempotencyKey &&
        rec.expiresAtMs > nowMs
      ) {
        return { ...rec };
      }
    }
    return undefined;
  }

  listPending(): DurableIdempotencyRecord[] {
    const out: DurableIdempotencyRecord[] = [];
    for (const rec of this.records.values()) {
      if (rec.state === "pending") out.push({ ...rec });
    }
    return out;
  }

  claimAtomic(params: {
    tokenId: string;
    maxUses: number;
    record: DurableIdempotencyRecord | null;
  }): { ok: true } | { ok: false; reason: "TOKEN_EXHAUSTED" | "ALREADY_EXISTS" } {
    if (params.record && this.records.has(params.record.scopeKey)) {
      return { ok: false, reason: "ALREADY_EXISTS" };
    }
    const used = this.tokenUses.get(params.tokenId) ?? 0;
    if (used >= params.maxUses) {
      return { ok: false, reason: "TOKEN_EXHAUSTED" };
    }
    this.tokenUses.set(params.tokenId, used + 1);
    if (params.record) {
      this.records.set(params.record.scopeKey, { ...params.record });
    }
    return { ok: true };
  }

  updateRecord(
    scopeKey: string,
    state: DurableIdempotencyRecord["state"],
    receipt: Receipt
  ): void {
    const rec = this.records.get(scopeKey);
    if (rec) {
      rec.state = state;
      rec.receipt = receipt;
    }
  }
}

export class SqliteStateStore implements StateStore {
  private readonly db: DatabaseSync;

  constructor(dbPath: string) {
    this.db = new DatabaseSync(dbPath);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      CREATE TABLE IF NOT EXISTS idempotency_records (
        scope_key TEXT PRIMARY KEY,
        principal_id TEXT NOT NULL,
        capability_id TEXT NOT NULL,
        idempotency_key TEXT NOT NULL,
        intent_digest TEXT NOT NULL,
        descriptor_digest TEXT NOT NULL,
        token_id TEXT NOT NULL,
        policy_version TEXT NOT NULL,
        state TEXT NOT NULL,
        claimed_at TEXT NOT NULL,
        receipt_json TEXT,
        expires_at_ms INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_cap_key
        ON idempotency_records(capability_id, idempotency_key);
      CREATE TABLE IF NOT EXISTS token_uses (
        token_id TEXT PRIMARY KEY,
        uses INTEGER NOT NULL
      );
    `);
  }

  getIdempotency(scopeKey: string): DurableIdempotencyRecord | undefined {
    const row = this.db
      .prepare(`SELECT * FROM idempotency_records WHERE scope_key = ?`)
      .get(scopeKey) as Record<string, unknown> | undefined;
    return row ? this.rowToRecord(row) : undefined;
  }

  findByCapabilityAndKey(
    capabilityId: string,
    idempotencyKey: string,
    nowMs: number
  ): DurableIdempotencyRecord | undefined {
    const row = this.db
      .prepare(
        `SELECT * FROM idempotency_records
         WHERE capability_id = ? AND idempotency_key = ? AND expires_at_ms > ?
         LIMIT 1`
      )
      .get(capabilityId, idempotencyKey, nowMs) as
      | Record<string, unknown>
      | undefined;
    return row ? this.rowToRecord(row) : undefined;
  }

  listPending(): DurableIdempotencyRecord[] {
    const rows = this.db
      .prepare(`SELECT * FROM idempotency_records WHERE state = 'pending'`)
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => this.rowToRecord(r));
  }

  claimAtomic(params: {
    tokenId: string;
    maxUses: number;
    record: DurableIdempotencyRecord | null;
  }): { ok: true } | { ok: false; reason: "TOKEN_EXHAUSTED" | "ALREADY_EXISTS" } {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (params.record) {
        const existing = this.db
          .prepare(`SELECT 1 FROM idempotency_records WHERE scope_key = ?`)
          .get(params.record.scopeKey);
        if (existing) {
          this.db.exec("ROLLBACK");
          return { ok: false, reason: "ALREADY_EXISTS" };
        }
      }

      const row = this.db
        .prepare(`SELECT uses FROM token_uses WHERE token_id = ?`)
        .get(params.tokenId) as { uses: number } | undefined;
      const used = row ? Number(row.uses) : 0;
      if (used >= params.maxUses) {
        this.db.exec("ROLLBACK");
        return { ok: false, reason: "TOKEN_EXHAUSTED" };
      }

      this.db
        .prepare(
          `INSERT INTO token_uses (token_id, uses) VALUES (?, ?)
           ON CONFLICT(token_id) DO UPDATE SET uses = excluded.uses`
        )
        .run(params.tokenId, used + 1);

      if (params.record) {
        const r = params.record;
        this.db
          .prepare(
            `INSERT INTO idempotency_records (
              scope_key, principal_id, capability_id, idempotency_key,
              intent_digest, descriptor_digest, token_id, policy_version,
              state, claimed_at, receipt_json, expires_at_ms
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(
            r.scopeKey,
            r.principalId,
            r.capabilityId,
            r.idempotencyKey,
            r.intentDigest,
            r.descriptorDigest,
            r.tokenId,
            r.policyVersion,
            r.state,
            r.claimedAt,
            r.receipt ? JSON.stringify(r.receipt) : null,
            r.expiresAtMs
          );
      }

      this.db.exec("COMMIT");
      return { ok: true };
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  updateRecord(
    scopeKey: string,
    state: DurableIdempotencyRecord["state"],
    receipt: Receipt
  ): void {
    this.db
      .prepare(
        `UPDATE idempotency_records SET state = ?, receipt_json = ? WHERE scope_key = ?`
      )
      .run(state, JSON.stringify(receipt), scopeKey);
  }

  close(): void {
    this.db.close();
  }

  private rowToRecord(row: Record<string, unknown>): DurableIdempotencyRecord {
    return {
      scopeKey: String(row.scope_key),
      principalId: String(row.principal_id),
      capabilityId: String(row.capability_id),
      idempotencyKey: String(row.idempotency_key),
      intentDigest: String(row.intent_digest),
      descriptorDigest: String(row.descriptor_digest),
      tokenId: String(row.token_id),
      policyVersion: String(row.policy_version),
      state: row.state as DurableIdempotencyRecord["state"],
      claimedAt: String(row.claimed_at),
      receipt: row.receipt_json
        ? (JSON.parse(String(row.receipt_json)) as Receipt)
        : null,
      expiresAtMs: Number(row.expires_at_ms),
    };
  }
}
