import { randomUUID } from "node:crypto";
import {
  type Ed25519KeyPair,
  signCanonicalBody,
  verifyCanonicalBody,
} from "./crypto.js";
import {
  authorizeDataRef,
  DataPlaneStore,
  isDataRef,
} from "./dataplane.js";
import { computeBytesDigest, computeCanonicalDigest } from "./jcs.js";
import type {
  AuthenticatedCaller,
  CapabilityIndexEntry,
  CommitRequestPayload,
  CommitResponsePayload,
  DataRef,
  DescriptorBody,
  ErrorCode,
  HydratedSchemaEntry,
  IntentBody,
  Receipt,
  ReceiptBody,
  ReceiptGetRequestPayload,
  ReceiptGetResponsePayload,
  ResourcePrecondition,
  ResponseEnvelope,
  SimulationBody,
  SimulationPreview,
  SimulationRecord,
  TrustStore,
  WireError,
} from "./types.js";

export interface ExecutionContext {
  caller: AuthenticatedCaller;
  resolvedDataRefs: Map<string, Buffer>;
  dataPlane: DataPlaneStore;
  now: Date;
}

export interface CapabilityDefinition {
  descriptorBody: DescriptorBody;
  simulate?: (
    intentBody: IntentBody,
    ctx: { now: Date }
  ) => Promise<{
    preview: SimulationPreview;
    preconditions: ResourcePrecondition[];
    ttlSeconds?: number;
  }>;
  checkPreconditions?: (preconditions: ResourcePrecondition[]) => boolean;
  execute: (
    args: Record<string, unknown>,
    ctx: ExecutionContext
  ) => Promise<Record<string, unknown>>;
}

interface DurableIdempotencyRecord {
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

export interface ExecutorOptions {
  executorId: string;
  keyPair: Ed25519KeyPair;
  trustStore: TrustStore;
  dataPlane: DataPlaneStore;
  isTokenRevoked?: (tokenId: string) => boolean;
  idempotencyRetentionSeconds?: number;
  now?: () => Date;
}

export class Executor {
  public readonly executorId: string;
  public readonly keyPair: Ed25519KeyPair;
  private readonly trustStore: TrustStore;
  private readonly dataPlane: DataPlaneStore;
  private readonly isTokenRevoked: (tokenId: string) => boolean;
  private readonly retentionMs: number;
  private readonly nowFn: () => Date;

  private readonly capabilities = new Map<string, CapabilityDefinition>();
  private readonly idempotencyStore = new Map<string, DurableIdempotencyRecord>();
  private readonly tokenUses = new Map<string, number>();
  private readonly resourceLocks = new Map<string, Promise<void>>();

  /**
   * Optional test hook: if set to an idempotencyKey, throws after handler execution
   * BEFORE persisting the committed receipt, simulating a mid-flight crash.
   */
  public crashAfterWriteForKey: string | null = null;

  constructor(opts: ExecutorOptions) {
    this.executorId = opts.executorId;
    this.keyPair = opts.keyPair;
    this.trustStore = opts.trustStore;
    this.dataPlane = opts.dataPlane;
    this.isTokenRevoked = opts.isTokenRevoked ?? (() => false);
    this.retentionMs = (opts.idempotencyRetentionSeconds ?? 86_400) * 1000;
    this.nowFn = opts.now ?? (() => new Date());
  }

  registerCapability(def: CapabilityDefinition): string {
    this.capabilities.set(def.descriptorBody.id, def);
    return computeCanonicalDigest(def.descriptorBody);
  }

  getActiveDescriptorDigest(capabilityId: string): string | null {
    const def = this.capabilities.get(capabilityId);
    return def ? computeCanonicalDigest(def.descriptorBody) : null;
  }

  /**
   * Fail-closed restart recovery (§4.5.3): transitions any unfinished `pending`
   * WAL records into durable `outcome_unknown` receipts preserving `claimedAt`.
   */
  recoverPendingOnRestart(nowOverride?: Date): Receipt[] {
    const recoveredAt = (nowOverride ?? this.nowFn()).toISOString();
    const recovered: Receipt[] = [];
    for (const rec of this.idempotencyStore.values()) {
      if (rec.state === "pending") {
        const receipt = this.signReceipt({
          status: "outcome_unknown",
          capabilityId: rec.capabilityId,
          descriptorDigest: rec.descriptorDigest,
          intentDigest: rec.intentDigest,
          idempotencyKey: rec.idempotencyKey,
          tokenId: rec.tokenId,
          policyVersion: rec.policyVersion,
          result: null,
          error: {
            code: "EXECUTION_FAILED",
            message:
              "Executor restarted while execution was pending; downstream outcome is unknown.",
            retryable: false,
          },
          claimedAt: rec.claimedAt,
          completedAt: null,
          recoveredAt,
        });
        rec.state = "outcome_unknown";
        rec.receipt = receipt;
        recovered.push(receipt);
      }
    }
    return recovered;
  }

  discoverIndex(params?: {
    namespace?: string;
    query?: string;
    limit?: number;
  }): ResponseEnvelope<{
    executorId: string;
    capabilities: CapabilityIndexEntry[];
  }> {
    const nsPrefix = params?.namespace?.replace(/\*$/, "");
    const queryLower = params?.query?.toLowerCase();
    const limit = params?.limit ?? 50;

    const entries: CapabilityIndexEntry[] = [];
    for (const def of this.capabilities.values()) {
      const b = def.descriptorBody;
      if (nsPrefix && !b.id.startsWith(nsPrefix)) continue;
      if (
        queryLower &&
        !b.id.toLowerCase().includes(queryLower) &&
        !b.summary.toLowerCase().includes(queryLower)
      ) {
        continue;
      }
      entries.push({
        id: b.id,
        version: b.version,
        summary: b.summary,
        effectClass: b.effectClass,
        requiresApproval: b.requiresApproval,
        simulationSupport: b.simulationSupport,
        descriptorDigest: computeCanonicalDigest(b),
      });
      if (entries.length >= limit) break;
    }

    return this.okResponse("discover.index", {
      executorId: this.executorId,
      capabilities: entries,
    });
  }

  discoverSchema(params: {
    capabilityIds: string[];
  }): ResponseEnvelope<{
    executorId: string;
    schemas: HydratedSchemaEntry[];
  }> {
    const schemas: HydratedSchemaEntry[] = [];
    for (const id of params.capabilityIds) {
      const def = this.capabilities.get(id);
      if (!def) continue;
      schemas.push({
        descriptorBody: def.descriptorBody,
        descriptorDigest: computeCanonicalDigest(def.descriptorBody),
      });
    }
    return this.okResponse("discover.schema", {
      executorId: this.executorId,
      schemas,
    });
  }

  async simulate(
    payload: { intentBody: IntentBody },
    nowOverride?: Date
  ): Promise<ResponseEnvelope<SimulationRecord>> {
    const now = nowOverride ?? this.nowFn();
    const { intentBody } = payload;

    if (intentBody.audience !== this.executorId) {
      return this.errResponse("simulate", {
        code: "AUDIENCE_MISMATCH",
        message: "Intent audience does not match this executor.",
        retryable: false,
      });
    }

    const def = this.capabilities.get(intentBody.capabilityId);
    if (!def) {
      return this.errResponse("simulate", {
        code: "DESCRIPTOR_MISMATCH",
        message: `Unknown capability: ${intentBody.capabilityId}`,
        retryable: false,
      });
    }

    const activeDigest = computeCanonicalDigest(def.descriptorBody);
    if (intentBody.descriptorDigest !== activeDigest) {
      return this.errResponse("simulate", {
        code: "DESCRIPTOR_MISMATCH",
        message: "Active capability descriptor digest does not match intent.",
        retryable: false,
      });
    }

    if (def.descriptorBody.simulationSupport === "unavailable" || !def.simulate) {
      return this.errResponse("simulate", {
        code: "SIMULATION_UNAVAILABLE",
        message: "Capability does not support simulation.",
        retryable: false,
      });
    }

    const simResult = await def.simulate(intentBody, { now });
    const ttlSeconds = simResult.ttlSeconds ?? 300;
    const simulationBody: SimulationBody = {
      simulationId: `sim_${randomUUID().replace(/-/g, "").slice(0, 12)}`,
      mode: def.descriptorBody.simulationSupport === "bound" ? "bound" : "advisory",
      audience: this.executorId,
      capabilityId: intentBody.capabilityId,
      descriptorDigest: activeDigest,
      intentDigest: computeCanonicalDigest(intentBody),
      preview: simResult.preview,
      preconditions: simResult.preconditions,
      simulatedAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + ttlSeconds * 1000).toISOString(),
    };

    const record: SimulationRecord = {
      simulationBody,
      simulationDigest: computeCanonicalDigest(simulationBody),
      executorSignature: signCanonicalBody(simulationBody, this.keyPair),
    };

    return this.okResponse("simulate", record);
  }

  async commit(
    payload: CommitRequestPayload,
    caller: AuthenticatedCaller,
    nowOverride?: Date
  ): Promise<ResponseEnvelope<CommitResponsePayload>> {
    const now = nowOverride ?? this.nowFn();
    const { intentBody, capabilityToken } = payload;
    const tb = capabilityToken.tokenBody;

    // --- PHASE A: Authentication and Request Binding ---
    // 1. Signature and Trust
    const authPubKey =
      this.trustStore.authorities[tb.issuer]?.[capabilityToken.signature.kid];
    if (
      !authPubKey ||
      !verifyCanonicalBody(tb, capabilityToken.signature, authPubKey)
    ) {
      return this.errResponse("commit", {
        code: "TOKEN_INVALID",
        message: "Capability token signature or issuer is invalid.",
        retryable: false,
      });
    }

    // 2. Expiry and Revocation
    if (Date.parse(tb.expiresAt) <= now.getTime()) {
      return this.errResponse("commit", {
        code: "TOKEN_EXPIRED",
        message:
          "Capability token has expired. Use receipt.get to retrieve an existing receipt.",
        retryable: false,
      });
    }
    if (this.isTokenRevoked(tb.tokenId)) {
      return this.errResponse("commit", {
        code: "TOKEN_REVOKED",
        message: "Capability token has been revoked.",
        retryable: false,
      });
    }

    // 3. Audience Binding
    if (tb.audience !== this.executorId || intentBody.audience !== this.executorId) {
      return this.errResponse("commit", {
        code: "AUDIENCE_MISMATCH",
        message: "Token or intent audience does not match receiving executor.",
        retryable: false,
      });
    }

    // 4. Authenticated Caller Binding
    if (
      tb.subject !== caller.agentId ||
      tb.onBehalfOf !== caller.principalId ||
      tb.sessionId !== caller.sessionId ||
      intentBody.actor.agentId !== caller.agentId ||
      intentBody.actor.principalId !== caller.principalId ||
      intentBody.actor.sessionId !== caller.sessionId
    ) {
      return this.errResponse("commit", {
        code: "CALLER_MISMATCH",
        message: "Authenticated caller does not match token or intent actor.",
        retryable: false,
      });
    }

    // 5. Token-Field Consistency
    if (
      tb.capabilityId !== intentBody.capabilityId ||
      tb.descriptorDigest !== intentBody.descriptorDigest ||
      (tb.idempotencyKey !== null &&
        tb.idempotencyKey !== intentBody.idempotencyKey)
    ) {
      return this.errResponse("commit", {
        code: "TOKEN_INVALID",
        message: "Token fields do not match commit intent.",
        retryable: false,
      });
    }

    // 6. Intent Binding
    const computedIntentDigest = computeCanonicalDigest(intentBody);
    if (tb.intentDigest !== null && tb.intentDigest !== computedIntentDigest) {
      return this.errResponse("commit", {
        code: "INTENT_MISMATCH",
        message: "Commit intent digest does not match signed capability token.",
        retryable: false,
      });
    }

    // --- PHASE B: Existing Idempotency Record Resolution (BEFORE new-execution checks) ---
    const scopeKey =
      intentBody.idempotencyKey !== null
        ? this.scopeKey(
            caller.principalId,
            intentBody.capabilityId,
            intentBody.idempotencyKey
          )
        : null;

    if (scopeKey !== null) {
      const existing = this.idempotencyStore.get(scopeKey);
      if (existing && existing.expiresAtMs > now.getTime()) {
        if (existing.intentDigest !== computedIntentDigest) {
          return this.errResponse("commit", {
            code: "IDEMPOTENCY_CONFLICT",
            message: "Idempotency key was already used for a different intent.",
            retryable: false,
          });
        }
        if (existing.state === "pending") {
          return this.errResponse("commit", {
            code: "EXECUTION_IN_PROGRESS",
            message: "Matching execution is currently in progress.",
            retryable: true,
          });
        }
        if (existing.receipt) {
          if (existing.state === "failed" && existing.receipt.receiptBody.error) {
            return this.errResponse(
              "commit",
              existing.receipt.receiptBody.error,
              { replayed: true, receipt: existing.receipt }
            );
          }
          return this.okResponse("commit", {
            replayed: true,
            receipt: existing.receipt,
          });
        }
      }
    }

    // --- PHASE C: New Execution Authorization and Atomic Execution ---
    const def = this.capabilities.get(intentBody.capabilityId);
    if (!def) {
      return this.errResponse("commit", {
        code: "DESCRIPTOR_MISMATCH",
        message: `Unknown capability: ${intentBody.capabilityId}`,
        retryable: false,
      });
    }

    if (def.descriptorBody.effectClass !== "read_only") {
      if (intentBody.idempotencyKey === null || tb.maxUses !== 1) {
        return this.errResponse("commit", {
          code: "TOKEN_INVALID",
          message: "Mutating/destructive execution requires idempotencyKey and maxUses: 1.",
          retryable: false,
        });
      }
    }

    // 8. Descriptor Pinning
    const activeDigest = computeCanonicalDigest(def.descriptorBody);
    if (intentBody.descriptorDigest !== activeDigest) {
      return this.errResponse("commit", {
        code: "DESCRIPTOR_MISMATCH",
        message: "Active capability descriptor digest does not match request.",
        retryable: false,
      });
    }

    // 9. Simulation Expiry
    if (
      tb.simulationBinding &&
      Date.parse(tb.simulationBinding.expiresAt) <= now.getTime()
    ) {
      return this.errResponse("commit", {
        code: "SIMULATION_EXPIRED",
        message: "Bound simulation has expired.",
        retryable: false,
      });
    }

    // 10. DataRef Pre-Authorization (BEFORE any Data Plane fetch)
    const dataRefs = this.extractDataRefs(intentBody.arguments);
    for (const ref of dataRefs) {
      const auth = authorizeDataRef({
        ref,
        operation: "read",
        allowedDataRefs: tb.allowedDataRefs,
        sessionId: caller.sessionId,
        now,
      });
      if (!auth.ok) {
        return this.errResponse("commit", {
          code: auth.code,
          message: auth.message,
          retryable: false,
        });
      }
    }

    // 11. Atomic maxUses and pending claim
    const used = this.tokenUses.get(tb.tokenId) ?? 0;
    if (used >= tb.maxUses) {
      return this.errResponse("commit", {
        code: "TOKEN_EXHAUSTED",
        message: "Capability token maxUses has been exhausted.",
        retryable: false,
      });
    }

    const claimedAt = now.toISOString();
    this.tokenUses.set(tb.tokenId, used + 1);

    let durableRec: DurableIdempotencyRecord | null = null;
    if (scopeKey !== null && intentBody.idempotencyKey !== null) {
      durableRec = {
        scopeKey,
        principalId: caller.principalId,
        capabilityId: intentBody.capabilityId,
        idempotencyKey: intentBody.idempotencyKey,
        intentDigest: computedIntentDigest,
        descriptorDigest: activeDigest,
        tokenId: tb.tokenId,
        policyVersion: tb.policyVersion,
        state: "pending",
        claimedAt,
        receipt: null,
        expiresAtMs: now.getTime() + this.retentionMs,
      };
      this.idempotencyStore.set(scopeKey, durableRec);
    }

    // Helper for post-pending durable failure receipts (§4.5.3)
    const failPostPending = (
      code: ErrorCode,
      message: string
    ): ResponseEnvelope<CommitResponsePayload> => {
      const wireErr: WireError = { code, message, retryable: false };
      const receipt = this.signReceipt({
        status: "failed",
        capabilityId: intentBody.capabilityId,
        descriptorDigest: activeDigest,
        intentDigest: computedIntentDigest,
        idempotencyKey: intentBody.idempotencyKey,
        tokenId: tb.tokenId,
        policyVersion: tb.policyVersion,
        result: null,
        error: wireErr,
        claimedAt,
        completedAt: this.nowFn().toISOString(),
        recoveredAt: null,
      });
      if (durableRec) {
        durableRec.state = "failed";
        durableRec.receipt = receipt;
      }
      return this.errResponse("commit", wireErr, { replayed: false, receipt });
    };

    // Fetch DataRefs and verify integrity BEFORE consuming bytes (§4.2.2)
    const resolvedDataRefs = new Map<string, Buffer>();
    for (const ref of dataRefs) {
      const bytes = this.dataPlane.fetch(ref.uri);
      if (!bytes) {
        return failPostPending(
          "DATAREF_INTEGRITY_FAILED",
          `DataRef ${ref.uri} could not be retrieved from Data Plane.`
        );
      }
      const actualDigest = computeBytesDigest(bytes);
      const matchedRule = tb.allowedDataRefs.find((r) => r.uri === ref.uri);
      if (
        actualDigest !== ref.sha256 ||
        (matchedRule?.maxBytes !== undefined &&
          bytes.byteLength > matchedRule.maxBytes)
      ) {
        return failPostPending(
          "DATAREF_INTEGRITY_FAILED",
          `DataRef ${ref.uri} failed SHA-256 or size integrity verification.`
        );
      }
      resolvedDataRefs.set(ref.uri, bytes);
    }

    // 12. Atomic Precondition Check + Execution
    const preconditions = tb.simulationBinding?.requiredPreconditions ?? [];
    const lockKeys = preconditions
      .map((p) => p.resource)
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

    return this.withResourceLocks(lockKeys, async () => {
      if (preconditions.length > 0) {
        const ok = def.checkPreconditions
          ? def.checkPreconditions(preconditions)
          : false;
        if (!ok) {
          return failPostPending(
            "PRECONDITION_FAILED",
            "Resource version precondition did not hold atomically at commit."
          );
        }
      }

      try {
        const result = await def.execute(intentBody.arguments, {
          caller,
          resolvedDataRefs,
          dataPlane: this.dataPlane,
          now,
        });

        // Crash test hook: simulate crash AFTER downstream write BEFORE persisting receipt
        if (
          this.crashAfterWriteForKey !== null &&
          intentBody.idempotencyKey === this.crashAfterWriteForKey
        ) {
          this.crashAfterWriteForKey = null;
          throw new Error("SIMULATED_CRASH_AFTER_WRITE");
        }

        const receipt = this.signReceipt({
          status: "committed",
          capabilityId: intentBody.capabilityId,
          descriptorDigest: activeDigest,
          intentDigest: computedIntentDigest,
          idempotencyKey: intentBody.idempotencyKey,
          tokenId: tb.tokenId,
          policyVersion: tb.policyVersion,
          result,
          error: null,
          claimedAt,
          completedAt: this.nowFn().toISOString(),
          recoveredAt: null,
        });

        if (durableRec) {
          durableRec.state = "committed";
          durableRec.receipt = receipt;
        }

        return this.okResponse("commit", { replayed: false, receipt });
      } catch (err) {
        if (err instanceof Error && err.message === "SIMULATED_CRASH_AFTER_WRITE") {
          throw err;
        }
        return failPostPending(
          "EXECUTION_FAILED",
          err instanceof Error ? err.message : "Capability execution failed."
        );
      }
    });
  }

  receiptGet(
    payload: ReceiptGetRequestPayload,
    caller: AuthenticatedCaller,
    nowOverride?: Date
  ): ResponseEnvelope<ReceiptGetResponsePayload> {
    const now = nowOverride ?? this.nowFn();
    const isAuditor = Boolean(caller.roles?.includes("auditor"));

    let found: DurableIdempotencyRecord | undefined;
    if (isAuditor) {
      for (const rec of this.idempotencyStore.values()) {
        if (
          rec.capabilityId === payload.capabilityId &&
          rec.idempotencyKey === payload.idempotencyKey &&
          rec.expiresAtMs > now.getTime()
        ) {
          found = rec;
          break;
        }
      }
    } else {
      const key = this.scopeKey(
        caller.principalId,
        payload.capabilityId,
        payload.idempotencyKey
      );
      const rec = this.idempotencyStore.get(key);
      if (rec && rec.expiresAtMs > now.getTime()) {
        found = rec;
      } else {
        // Check if another principal owns this key to return CALLER_MISMATCH
        for (const other of this.idempotencyStore.values()) {
          if (
            other.capabilityId === payload.capabilityId &&
            other.idempotencyKey === payload.idempotencyKey &&
            other.expiresAtMs > now.getTime()
          ) {
            return this.errResponse("receipt.get", {
              code: "CALLER_MISMATCH",
              message: "Caller is not authorized to retrieve this receipt.",
              retryable: false,
            });
          }
        }
      }
    }

    if (!found) {
      return this.errResponse("receipt.get", {
        code: "RECEIPT_NOT_FOUND",
        message: "No receipt found for the specified idempotencyKey.",
        retryable: false,
      });
    }

    if (found.state === "pending" || !found.receipt) {
      return this.errResponse("receipt.get", {
        code: "EXECUTION_IN_PROGRESS",
        message: "Execution is still pending.",
        retryable: true,
      });
    }

    return this.okResponse("receipt.get", { receipt: found.receipt });
  }

  private signReceipt(params: {
    status: ReceiptBody["status"];
    capabilityId: string;
    descriptorDigest: string;
    intentDigest: string;
    idempotencyKey: string | null;
    tokenId: string;
    policyVersion: string;
    result: Record<string, unknown> | null;
    error: WireError | null;
    claimedAt: string;
    completedAt: string | null;
    recoveredAt: string | null;
  }): Receipt {
    const receiptBody: ReceiptBody = {
      receiptId: `rcpt_${randomUUID().replace(/-/g, "").slice(0, 12)}`,
      protocol: "aegwire/0.1",
      executorId: this.executorId,
      status: params.status,
      capabilityId: params.capabilityId,
      descriptorDigest: params.descriptorDigest,
      intentDigest: params.intentDigest,
      idempotencyKey: params.idempotencyKey,
      tokenId: params.tokenId,
      policyVersion: params.policyVersion,
      result: params.result,
      resultDigest:
        params.result !== null ? computeCanonicalDigest(params.result) : null,
      error: params.error,
      claimedAt: params.claimedAt,
      completedAt: params.completedAt,
      recoveredAt: params.recoveredAt,
    };
    return {
      receiptBody,
      executorSignature: signCanonicalBody(receiptBody, this.keyPair),
    };
  }

  private extractDataRefs(args: Record<string, unknown>): DataRef[] {
    const refs: DataRef[] = [];
    const visit = (val: unknown): void => {
      if (isDataRef(val)) {
        refs.push(val);
        return;
      }
      if (Array.isArray(val)) {
        for (const item of val) visit(item);
      } else if (val && typeof val === "object") {
        for (const v of Object.values(val as Record<string, unknown>)) {
          visit(v);
        }
      }
    };
    visit(args);
    return refs;
  }

  private async withResourceLocks<T>(
    keys: string[],
    fn: () => Promise<T>
  ): Promise<T> {
    if (keys.length === 0) return fn();
    const releases: Array<() => void> = [];
    for (const key of keys) {
      const prev = this.resourceLocks.get(key) ?? Promise.resolve();
      let release!: () => void;
      const next = new Promise<void>((resolve) => {
        release = resolve;
      });
      this.resourceLocks.set(key, prev.then(() => next));
      await prev;
      releases.push(release);
    }
    try {
      return await fn();
    } finally {
      for (const rel of releases) rel();
    }
  }

  private scopeKey(
    principalId: string,
    capabilityId: string,
    idempotencyKey: string
  ): string {
    return `${this.executorId}::${principalId}::${capabilityId}::${idempotencyKey}`;
  }

  private okResponse<T>(
    inReplyTo: string,
    payload: T
  ): ResponseEnvelope<T> {
    return {
      protocol: "aegwire/0.1",
      messageId: `msg_${randomUUID().replace(/-/g, "").slice(0, 12)}`,
      inReplyTo,
      timestamp: this.nowFn().toISOString(),
      ok: true,
      payload,
    };
  }

  private errResponse<T>(
    inReplyTo: string,
    error: WireError,
    payload?: T
  ): ResponseEnvelope<T> {
    return {
      protocol: "aegwire/0.1",
      messageId: `msg_${randomUUID().replace(/-/g, "").slice(0, 12)}`,
      inReplyTo,
      timestamp: this.nowFn().toISOString(),
      ok: false,
      error,
      ...(payload !== undefined ? { payload } : {}),
    };
  }
}
