import { verifyCanonicalBody } from "./crypto.js";
import { canonicalizeJCS, computeCanonicalDigest } from "./jcs.js";
import type { EvidenceBundle, TrustStore } from "./types.js";

export interface VerificationResult {
  valid: boolean;
  reasons: string[];
}

/**
 * Offline Evidence Bundle Verifier (§4.6.3).
 * Uses ONLY the externally configured TrustStore; untrusted keys are never accepted.
 * Proves cryptographic consistency among trusted signers (not external state truth).
 */
export function verifyEvidenceBundle(
  bundle: EvidenceBundle,
  trustStore: TrustStore
): VerificationResult {
  const reasons: string[] = [];
  const {
    descriptorBody,
    intentBody,
    simulationRecord,
    capabilityToken,
    receipt,
  } = bundle;

  const tb = capabilityToken.tokenBody;
  const rb = receipt.receiptBody;

  // 1. Trust Anchor Resolution
  const authKey =
    trustStore.authorities[tb.issuer]?.[capabilityToken.signature.kid];
  if (!authKey) {
    reasons.push(
      `Untrusted authority issuer/kid: ${tb.issuer} / ${capabilityToken.signature.kid}`
    );
  }
  const execKey =
    trustStore.executors[rb.executorId]?.[receipt.executorSignature.kid];
  if (!execKey) {
    reasons.push(
      `Untrusted executor id/kid: ${rb.executorId} / ${receipt.executorSignature.kid}`
    );
  }

  // 2. Signature Verification
  if (authKey && !verifyCanonicalBody(tb, capabilityToken.signature, authKey)) {
    reasons.push("CapabilityToken signature verification failed.");
  }
  if (execKey && !verifyCanonicalBody(rb, receipt.executorSignature, execKey)) {
    reasons.push("Receipt executorSignature verification failed.");
  }

  // 3. Descriptor and Intent Digests
  const computedDescriptorDigest = computeCanonicalDigest(descriptorBody);
  if (
    intentBody.descriptorDigest !== computedDescriptorDigest ||
    tb.descriptorDigest !== computedDescriptorDigest ||
    rb.descriptorDigest !== computedDescriptorDigest
  ) {
    reasons.push("descriptorDigest mismatch across bundle.");
  }

  const computedIntentDigest = computeCanonicalDigest(intentBody);
  if (rb.intentDigest !== computedIntentDigest) {
    reasons.push("receiptBody.intentDigest does not match intentBody.");
  }
  if (tb.intentDigest !== null && tb.intentDigest !== computedIntentDigest) {
    reasons.push("tokenBody.intentDigest does not match intentBody.");
  }

  // 4. Actor, Audience, and Field Binding
  if (tb.audience !== intentBody.audience || tb.audience !== rb.executorId) {
    reasons.push("Audience / executorId mismatch across bundle.");
  }
  if (
    tb.subject !== intentBody.actor.agentId ||
    tb.onBehalfOf !== intentBody.actor.principalId ||
    tb.sessionId !== intentBody.actor.sessionId
  ) {
    reasons.push("Token identity does not match intentBody.actor.");
  }
  if (
    tb.capabilityId !== intentBody.capabilityId ||
    tb.capabilityId !== rb.capabilityId ||
    tb.capabilityId !== descriptorBody.id
  ) {
    reasons.push("capabilityId mismatch across bundle.");
  }
  if (tb.tokenId !== rb.tokenId) {
    reasons.push("tokenId mismatch between token and receipt.");
  }
  if (intentBody.idempotencyKey !== rb.idempotencyKey) {
    reasons.push("idempotencyKey mismatch between intent and receipt.");
  }
  if (
    tb.idempotencyKey !== null &&
    tb.idempotencyKey !== intentBody.idempotencyKey
  ) {
    reasons.push("tokenBody.idempotencyKey mismatch with intent.");
  }

  // 5. Temporal Validity (checked against claimedAt, not completedAt)
  const issuedMs = Date.parse(tb.issuedAt);
  const claimedMs = Date.parse(rb.claimedAt);
  const expiresMs = Date.parse(tb.expiresAt);
  if (!(issuedMs <= claimedMs && claimedMs < expiresMs)) {
    reasons.push(
      "receiptBody.claimedAt is outside [tokenBody.issuedAt, tokenBody.expiresAt)."
    );
  }

  // 6. Result Digest
  const expectedResultDigest =
    rb.result !== null ? computeCanonicalDigest(rb.result) : null;
  if (rb.resultDigest !== expectedResultDigest) {
    reasons.push("receiptBody.resultDigest does not match receiptBody.result.");
  }

  // 7. Simulation Binding
  if (tb.simulationBinding !== null) {
    if (!simulationRecord) {
      reasons.push("Token has simulationBinding but simulationRecord is missing.");
    } else {
      const sb = simulationRecord.simulationBody;
      const simExecKey =
        trustStore.executors[sb.audience]?.[simulationRecord.executorSignature.kid];
      if (
        !simExecKey ||
        !verifyCanonicalBody(sb, simulationRecord.executorSignature, simExecKey)
      ) {
        reasons.push("SimulationRecord signature verification failed.");
      }
      const computedSimDigest = computeCanonicalDigest(sb);
      if (computedSimDigest !== tb.simulationBinding.simulationDigest) {
        reasons.push("simulationDigest mismatch with token simulationBinding.");
      }
      if (
        sb.audience !== tb.audience ||
        sb.capabilityId !== tb.capabilityId ||
        sb.descriptorDigest !== tb.descriptorDigest ||
        sb.intentDigest !== computedIntentDigest
      ) {
        reasons.push("SimulationBody fields do not match token/intent.");
      }
      if (sb.expiresAt !== tb.simulationBinding.expiresAt) {
        reasons.push("SimulationBody.expiresAt does not match token simulationBinding.expiresAt.");
      }
      if (
        canonicalizeJCS(sb.preconditions) !==
        canonicalizeJCS(tb.simulationBinding.requiredPreconditions)
      ) {
        reasons.push(
          "SimulationBody.preconditions does not match token requiredPreconditions."
        );
      }
      if (!(claimedMs < Date.parse(tb.simulationBinding.expiresAt))) {
        reasons.push("receiptBody.claimedAt is not before simulationBinding.expiresAt.");
      }
    }
  }

  return { valid: reasons.length === 0, reasons };
}
