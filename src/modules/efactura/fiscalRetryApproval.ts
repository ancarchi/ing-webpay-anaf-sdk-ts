/**
 * @file Two-person fiscal re-submission with explicit duplicate-delivery risk.
 * @remarks An unknown fiscal POST outcome does not prove that no invoice exists.
 * Decisions require independent authenticated operators, durable evidence and
 * single-use CAS in a transactional store. No automated retry is provided.
 */
import { createHash } from "node:crypto";
import { ownData, instant, decisionSnapshot } from "./decisionSnapshot";

/** An existing uncertain fiscal submission, bound to its original archived XML. */
export interface UncertainFiscalAttempt {
  readonly attemptId: string;
  readonly issuerCui: string;
  readonly archiveKey: string;
  readonly xmlSha256: string;
  readonly state: "uncertain" | "call_started";
}

/** Durable decision bound to the source attempt and the exact evidence digest. */
export interface FiscalRetryDecision {
  readonly decisionId: string;
  readonly attemptId: string;
  readonly requestedBy: string;
  readonly evidenceSha256: string;
  readonly requestedAt: Date;
  readonly expiresAt: Date;
  readonly revision: number;
  readonly state: "pending" | "approved" | "rejected" | "consumed";
}

/** A retry authorization token is a single-use database decision, not an API key. */
export interface AuthorizedFiscalRetry {
  readonly newAttemptId: string;
  readonly issuerCui: string;
  readonly archiveKey: string;
  readonly xmlSha256: string;
}

/**
 * Implement all operations in an auditable, transactional store.
 * Evidence is collected from authenticated, immutable sources. Client-supplied
 * evidence digests cannot be accepted as authority.
 */
export interface FiscalRetryDecisionStore {
  readSource(attemptId: string): Promise<UncertainFiscalAttempt | null>;
  request(input: { readonly attemptId: string; readonly operatorId: string;
    readonly justification: string; readonly riskAccepted: true }): Promise<FiscalRetryDecision>;
  readDecision(decisionId: string): Promise<FiscalRetryDecision | null>;
  /** Recompute the digest from current trusted evidence in the database. */
  currentEvidenceDigest(attemptId: string): Promise<string>;
  /** Atomic compare-and-set from pending to approved, with an audit event. */
  approve(input: { readonly decisionId: string; readonly expectedRevision: number;
    readonly expectedEvidenceSha256: string; readonly approverId: string }): Promise<boolean>;
  /** Atomically consumes one approved decision and creates a new PREPARED attempt. */
  consume(decisionId: string, operatorId: string): Promise<AuthorizedFiscalRetry | null>;
}

/** Explicit failure requiring operator intervention; never a silent retry. */
export class FiscalReviewRequired extends Error {
  constructor(message: string) { super(message); this.name = "FiscalReviewRequired"; }
}

const validId = (value: unknown) => typeof value === "string" && value.length >= 1 && value.length <= 128 && !/[^A-Za-z0-9._:@-]/.test(value);
const validDigest = (value: unknown) => typeof value === "string" && value.length === 64 && !/[^a-f0-9]/.test(value);
function validDecisionDates(decision: FiscalRetryDecision): boolean {
  return decision.requestedAt instanceof Date && decision.expiresAt instanceof Date &&
    Number.isFinite(decision.requestedAt.getTime()) && Number.isFinite(decision.expiresAt.getTime()) &&
    decision.expiresAt.getTime() > decision.requestedAt.getTime();
}
const digestOf = (value: Uint8Array) => createHash("sha256").update(value).digest("hex");

/**
 * Creates a review request only for an uncertain fiscal attempt. A risk
 * acknowledgment is mandatory, because a second POST may duplicate delivery.
 */
export async function requestFiscalRetry(
  store: FiscalRetryDecisionStore,
  input: { readonly attemptId: string; readonly operatorId: string;
    readonly justification: string; readonly acknowledgesDuplicateRisk: boolean },
): Promise<FiscalRetryDecision> {
  input = ownData(input) as unknown as typeof input;
  if (!input || !validId(input.attemptId) || !validId(input.operatorId) ||
      typeof input.justification !== "string" || input.justification.trim().length < 12 ||
      input.justification.length > 2000 || input.acknowledgesDuplicateRisk !== true) {
    throw new FiscalReviewRequired("Operator identity, detailed justification and explicit risk acknowledgement required");
  }
  const attempt = ownData(await store.readSource(input.attemptId));
  if (!attempt || attempt.attemptId !== input.attemptId || !validDigest(attempt.xmlSha256) ||
      (attempt.state !== "uncertain" && attempt.state !== "call_started")) {
    throw new FiscalReviewRequired("Only an existing uncertain upload can enter risk review");
  }
  const decision = decisionSnapshot(await store.request({
    attemptId: input.attemptId, operatorId: input.operatorId,
    justification: input.justification.trim(), riskAccepted: true,
  }));
  if (!decision || !validId(decision.decisionId) || !validDecisionDates(decision) ||
      !Number.isSafeInteger(decision.revision) || decision.revision < 1 ||
      decision.attemptId !== input.attemptId ||
      decision.requestedBy !== input.operatorId ||
      !validDigest(decision.evidenceSha256) ||
      decision.state !== "pending") {
    throw new FiscalReviewRequired("Risk decision persistence could not be verified");
  }
  return decision;
}

/**
 * Confirms an unchanged decision using a DIFFERENT, authenticated operator.
 * The store's CAS must validate revision, expiry, evidence and actor rights.
 */
export async function approveFiscalRetry(
  store: FiscalRetryDecisionStore,
  input: { readonly decisionId: string; readonly approverId: string;
    readonly now?: Date },
): Promise<boolean> {
  input = ownData(input) as unknown as typeof input;
  if (!input || !validId(input.decisionId) || !validId(input.approverId)) {
    throw new FiscalReviewRequired("Invalid authorization identity");
  }
  const now = instant(input.now ?? new Date());
  if (now === null) throw new FiscalReviewRequired("Independent valid review decision is required");
  const decision = decisionSnapshot(await store.readDecision(input.decisionId));
  if (!decision || decision.decisionId !== input.decisionId || !validId(decision.attemptId) ||
      !validId(decision.requestedBy) || !validDecisionDates(decision) ||
      decision.state !== "pending" ||
      decision.requestedBy === input.approverId ||
      !validDigest(decision.evidenceSha256) ||
      now >= decision.expiresAt.getTime() ||
      decision.requestedAt.getTime() > now ||
      !Number.isSafeInteger(decision.revision) || decision.revision < 1) {
    throw new FiscalReviewRequired("Independent valid review decision is required");
  }
  const observed = await store.currentEvidenceDigest(decision.attemptId);
  if (observed !== decision.evidenceSha256) {
    throw new FiscalReviewRequired("Source evidence changed; request new review");
  }
  return await store.approve({
    decisionId: input.decisionId, expectedRevision: decision.revision,
    expectedEvidenceSha256: observed, approverId: input.approverId,
  }) === true;
}

/**
 * Consumes the approved decision exactly once and verifies the archived bytes.
 *
 * @remarks This only prepares a NEW attempt for the existing write-ahead
 * submission ledger. It DOES NOT submit XML. The caller must invoke the normal
 * submission flow, preserving the new attempt ID and audit trail.
 */
export async function consumeFiscalRetry(
  store: FiscalRetryDecisionStore,
  input: { readonly decisionId: string; readonly operatorId: string;
    readonly readArchive: (key: string) => Promise<Uint8Array> },
): Promise<AuthorizedFiscalRetry> {
  input = ownData(input) as unknown as typeof input;
  if (!input || !validId(input.decisionId) || !validId(input.operatorId) || typeof input.readArchive !== "function") {
    throw new FiscalReviewRequired("Invalid retry decision identity");
  }
  // Atomic consume must validate approval by a different operator, single use
  // and unchanged evidence before creating a new PREPARED attempt.
  const attempt = ownData(await store.consume(input.decisionId, input.operatorId));
  if (!attempt || !validId(attempt.newAttemptId) ||
      !validDigest(attempt.xmlSha256) || typeof attempt.archiveKey !== "string" || attempt.archiveKey.length < 1 || attempt.archiveKey.length > 1024 ||
      typeof attempt.issuerCui !== "string" || attempt.issuerCui.length < 2 || attempt.issuerCui.length > 12 || /[^0-9]/.test(attempt.issuerCui)) {
    throw new FiscalReviewRequired("Approved retry was unavailable or already consumed");
  }
  const bound = Object.freeze({newAttemptId:attempt.newAttemptId as string, issuerCui:attempt.issuerCui, archiveKey:attempt.archiveKey, xmlSha256:attempt.xmlSha256 as string});
  const bytes = await input.readArchive(bound.archiveKey);
  if (!(bytes instanceof Uint8Array) || bytes.byteLength < 1 || bytes.byteLength > 5_000_000 || digestOf(bytes) !== bound.xmlSha256) {
    throw new FiscalReviewRequired("Authorized original XML archive did not match the approval");
  }
  return bound;
}
