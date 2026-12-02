export type ProtocolVersion = "aegwire/0.1";

export type EffectClass = "read_only" | "mutating" | "destructive";
export type SimulationSupport = "bound" | "advisory" | "unavailable";
export type Sensitivity =
  | "public"
  | "internal"
  | "confidential"
  | "pii"
  | "restricted";

export type DataRefOperation = "read" | "write";

export type ErrorCode =
  | "DESCRIPTOR_MISMATCH"
  | "INTENT_MISMATCH"
  | "AUDIENCE_MISMATCH"
  | "CALLER_MISMATCH"
  | "TOKEN_INVALID"
  | "TOKEN_EXPIRED"
  | "TOKEN_REVOKED"
  | "TOKEN_EXHAUSTED"
  | "SIMULATION_UNAVAILABLE"
  | "SIMULATION_EXPIRED"
  | "PRECONDITION_FAILED"
  | "IDEMPOTENCY_CONFLICT"
  | "EXECUTION_IN_PROGRESS"
  | "RECEIPT_NOT_FOUND"
  | "DATAREF_UNAUTHORIZED"
  | "DATAREF_EXPIRED"
  | "DATAREF_INTEGRITY_FAILED"
  | "POLICY_DENIED"
  | "EXECUTION_FAILED";

export interface WireError {
  code: ErrorCode;
  message: string;
  retryable: boolean;
  details?: Record<string, unknown>;
}

export interface RequestEnvelope<T = unknown> {
  protocol: ProtocolVersion;
  messageId: string;
  timestamp: string;
  type:
    | "discover.index"
    | "discover.schema"
    | "simulate"
    | "commit"
    | "receipt.get";
  payload: T;
}

export interface SuccessResponseEnvelope<T = unknown> {
  protocol: ProtocolVersion;
  messageId: string;
  inReplyTo: string;
  timestamp: string;
  ok: true;
  payload: T;
}

export interface ErrorResponseEnvelope<T = unknown> {
  protocol: ProtocolVersion;
  messageId: string;
  inReplyTo: string;
  timestamp: string;
  ok: false;
  error: WireError;
  payload?: T;
}

export type ResponseEnvelope<T = unknown> =
  | SuccessResponseEnvelope<T>
  | ErrorResponseEnvelope<T>;

export interface Signature {
  alg: "Ed25519";
  kid: string;
  sig: string;
}

export interface DescriptorBody {
  id: string;
  version: string;
  summary: string;
  description: string;
  effectClass: EffectClass;
  requiresApproval: boolean;
  simulationSupport: SimulationSupport;
  inputSchema: Record<string, unknown>;
  outputSchema: Record<string, unknown> | null;
  upstreamAnnotations?: Record<string, unknown> | null;
}

export interface CapabilityIndexEntry {
  id: string;
  version: string;
  summary: string;
  effectClass: EffectClass;
  requiresApproval: boolean;
  simulationSupport: SimulationSupport;
  descriptorDigest: string;
}

export interface HydratedSchemaEntry {
  descriptorBody: DescriptorBody;
  descriptorDigest: string;
}

export interface DataRef {
  uri: string;
  sessionId: string;
  contentType: string;
  byteLength: number;
  sha256: string;
  sensitivity: Sensitivity;
  summary: string;
  expiresAt: string;
}

export interface AllowedDataRef {
  uri: string;
  operations: DataRefOperation[];
  maxBytes?: number;
  allowedSensitivities: Sensitivity[];
}

export interface Actor {
  principalId: string;
  agentId: string;
  sessionId: string;
}

export interface AuthenticatedCaller {
  principalId: string;
  agentId: string;
  sessionId: string;
  roles?: string[];
}

export interface IntentBody {
  audience: string;
  capabilityId: string;
  descriptorDigest: string;
  idempotencyKey: string | null;
  arguments: Record<string, unknown>;
  actor: Actor;
}

export interface ResourcePrecondition {
  resource: string;
  version: string;
}

export interface SimulationPreview {
  reversible: boolean;
  estimatedBlastRadius: string;
  affectedResources: string[];
  summary: string;
}

export interface SimulationBody {
  simulationId: string;
  mode: "bound" | "advisory";
  audience: string;
  capabilityId: string;
  descriptorDigest: string;
  intentDigest: string;
  preview: SimulationPreview;
  preconditions: ResourcePrecondition[];
  simulatedAt: string;
  expiresAt: string;
}

export interface SimulationRecord {
  simulationBody: SimulationBody;
  simulationDigest: string;
  executorSignature: Signature;
}

export interface SimulationBinding {
  simulationDigest: string;
  expiresAt: string;
  requiredPreconditions: ResourcePrecondition[];
}

export interface CapabilityTokenBody {
  tokenId: string;
  issuer: string;
  audience: string;
  subject: string;
  onBehalfOf: string;
  sessionId: string;
  capabilityId: string;
  effectClass: EffectClass;
  descriptorDigest: string;
  intentDigest: string | null;
  idempotencyKey: string | null;
  simulationBinding: SimulationBinding | null;
  allowedDataRefs: AllowedDataRef[];
  maxUses: number;
  issuedAt: string;
  expiresAt: string;
  policyVersion: string;
}

export interface CapabilityToken {
  tokenBody: CapabilityTokenBody;
  signature: Signature;
}

export interface CommitRequestPayload {
  intentBody: IntentBody;
  capabilityToken: CapabilityToken;
}

export type ReceiptStatus = "committed" | "denied" | "failed" | "outcome_unknown";

export interface ReceiptBody {
  receiptId: string;
  protocol: ProtocolVersion;
  executorId: string;
  status: ReceiptStatus;
  capabilityId: string;
  descriptorDigest: string;
  intentDigest: string;
  idempotencyKey: string | null;
  tokenId: string;
  policyVersion: string;
  result: Record<string, unknown> | null;
  resultDigest: string | null;
  error: WireError | null;
  claimedAt: string;
  completedAt: string | null;
  recoveredAt: string | null;
}

export interface Receipt {
  receiptBody: ReceiptBody;
  executorSignature: Signature;
}

export interface CommitResponsePayload {
  replayed: boolean;
  receipt: Receipt;
}

export interface ReceiptGetRequestPayload {
  capabilityId: string;
  idempotencyKey: string;
}

export interface ReceiptGetResponsePayload {
  receipt: Receipt;
}

export interface EvidenceBundle {
  descriptorBody: DescriptorBody;
  intentBody: IntentBody;
  simulationRecord: SimulationRecord | null;
  capabilityToken: CapabilityToken;
  receipt: Receipt;
}

export interface TrustStore {
  authorities: Record<string, Record<string, string>>; // issuer -> kid -> PEM public key
  executors: Record<string, Record<string, string>>; // executorId -> kid -> PEM public key
}
