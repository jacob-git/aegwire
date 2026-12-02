import { randomUUID } from "node:crypto";
import {
  type Ed25519KeyPair,
  signCanonicalBody,
  verifyCanonicalBody,
} from "./crypto.js";
import { computeCanonicalDigest } from "./jcs.js";
import type {
  AllowedDataRef,
  CapabilityToken,
  CapabilityTokenBody,
  EffectClass,
  IntentBody,
  SimulationBinding,
  SimulationRecord,
  TrustStore,
} from "./types.js";

export interface IssueTokenOptions {
  intentBody: IntentBody;
  effectClass: EffectClass;
  simulationRecord?: SimulationRecord | null;
  allowedDataRefs?: AllowedDataRef[];
  maxUses?: number;
  ttlSeconds?: number;
  policyVersion?: string;
  reusableRead?: boolean;
  now?: Date;
}

export class Authority {
  private readonly revokedTokens = new Set<string>();

  constructor(
    public readonly issuerId: string,
    public readonly keyPair: Ed25519KeyPair,
    private readonly trustStore: TrustStore
  ) {}

  revoke(tokenId: string): void {
    this.revokedTokens.add(tokenId);
  }

  isRevoked(tokenId: string): boolean {
    return this.revokedTokens.has(tokenId);
  }

  issueCapabilityToken(opts: IssueTokenOptions): CapabilityToken {
    const now = opts.now ?? new Date();
    const ttlSeconds = opts.ttlSeconds ?? 300;
    const { intentBody, effectClass } = opts;

    if (effectClass !== "read_only") {
      if (!intentBody.idempotencyKey) {
        throw new Error("Mutating/destructive capability requires idempotencyKey");
      }
      if (opts.maxUses !== undefined && opts.maxUses !== 1) {
        throw new Error("Mutating/destructive capability MUST set maxUses: 1");
      }
    }

    const intentDigest = computeCanonicalDigest(intentBody);
    let simulationBinding: SimulationBinding | null = null;

    if (opts.simulationRecord) {
      const sim = opts.simulationRecord;
      const execKey =
        this.trustStore.executors[sim.simulationBody.audience]?.[
          sim.executorSignature.kid
        ];
      if (!execKey) {
        throw new Error("Untrusted executor key in SimulationRecord");
      }
      if (!verifyCanonicalBody(sim.simulationBody, sim.executorSignature, execKey)) {
        throw new Error("Invalid executorSignature on SimulationRecord");
      }
      if (sim.simulationBody.intentDigest !== intentDigest) {
        throw new Error("SimulationRecord intentDigest mismatch");
      }
      if (sim.simulationBody.descriptorDigest !== intentBody.descriptorDigest) {
        throw new Error("SimulationRecord descriptorDigest mismatch");
      }
      if (sim.simulationBody.mode === "bound") {
        simulationBinding = {
          simulationDigest: computeCanonicalDigest(sim.simulationBody),
          expiresAt: sim.simulationBody.expiresAt,
          requiredPreconditions: sim.simulationBody.preconditions.map((p) => ({
            ...p,
          })),
        };
      }
    }

    const isReusableRead = effectClass === "read_only" && Boolean(opts.reusableRead);
    const tokenBody: CapabilityTokenBody = {
      tokenId: `cap_${randomUUID().replace(/-/g, "").slice(0, 12)}`,
      issuer: this.issuerId,
      audience: intentBody.audience,
      subject: intentBody.actor.agentId,
      onBehalfOf: intentBody.actor.principalId,
      sessionId: intentBody.actor.sessionId,
      capabilityId: intentBody.capabilityId,
      effectClass,
      descriptorDigest: intentBody.descriptorDigest,
      intentDigest: isReusableRead ? null : intentDigest,
      idempotencyKey: isReusableRead ? null : intentBody.idempotencyKey,
      simulationBinding,
      allowedDataRefs: opts.allowedDataRefs ?? [],
      maxUses: effectClass === "read_only" ? (opts.maxUses ?? 1) : 1,
      issuedAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + ttlSeconds * 1000).toISOString(),
      policyVersion: opts.policyVersion ?? "policy@2026.12",
    };

    return {
      tokenBody,
      signature: signCanonicalBody(tokenBody, this.keyPair),
    };
  }
}
