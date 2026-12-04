/**
 * @file Late authenticated ANAF upload acknowledgements and duplicate-risk incidents.
 * @remarks A late provider receipt must originate from the same authenticated
 * server-side POST attempt. Caller-supplied tuples and operator assertions are
 * NOT valid evidence. The store must fence and audit all transitions atomically.
 */

/** Exact immutable original XML identity of one persisted outgoing attempt. */
export interface FiscalLateResponseAttempt {
  readonly attemptId: string;
  readonly issuerCui: string;
  readonly xmlSha256: string;
  readonly state: "prepared" | "call_started" | "uncertain" | "needs_operator" |
    "accepted" | "retry_authorized_with_risk" | "reconciled";
  readonly uploadIndex?: string;
}

/** Source-signed in the application trust model: directly authenticated upload POST. */
export interface AuthenticatedFiscalUploadReceipt {
  readonly attemptId: string;
  readonly xmlSha256: string;
  readonly uploadIndex: string;
  readonly origin: "original_authenticated_post";
}

/**
 * Only trusted server-side transport implementations may expose this port.
 * In particular, do not implement this using HTTP request bodies, admin forms,
 * cached redirect URLs or user-controllable upload-index tuples.
 */
export interface FiscalLateResponseTransport {
  originalReceipt(attemptId: string): Promise<
    | { readonly kind: "observed"; readonly receipt: AuthenticatedFiscalUploadReceipt }
    | { readonly kind: "unavailable" }
  >;
}

/** Database operations must be committed in one transaction with audit logs. */
export interface FiscalLateResponseStore {
  readAttempt(attemptId: string): Promise<FiscalLateResponseAttempt | null>;
  /**
   * Fenced CAS: update uncertain/needs_operator attempt and its parent invoice
   * together, and record the upload index, exact hash and signed audit event.
   */
  reconcile(input: { readonly attemptId: string; readonly xmlSha256: string;
    readonly uploadIndex: string; readonly expectedState: "uncertain" | "needs_operator" }): Promise<boolean>;
  /**
   * Append-only conflict event. A prior successful retry must not be silently
   * replaced or invalidated retroactively.
   */
  recordIncident(input: { readonly attemptId: string; readonly xmlSha256: string;
    readonly uploadIndex: string; readonly reason: "late_after_retry" | "conflicting_receipt" }): Promise<boolean>;
}

export type FiscalLateResponseOutcome =
  | { readonly kind: "reconciled"; readonly uploadIndex: string }
  | { readonly kind: "already_recorded" | "use_active_submission_flow" }
  | { readonly kind: "duplicate_risk_incident" }
  | { readonly kind: "manual_review"; readonly reason: string };

import {ownData} from "./decisionSnapshot";

const validId = (value: unknown) => typeof value === "string" && value.length>=1&&value.length<=128&&!/[^A-Za-z0-9._:-]/.test(value);
const validHash = (value: unknown) => typeof value === "string" && value.length===64&&!/[^a-f0-9]/.test(value);
const validUploadIndex = (value: unknown) => typeof value === "string" && value.length>=1&&value.length<=32&&!/[^0-9]/.test(value);

/**
 * Compares a late authenticated receipt to a durable original attempt, then
 * records a single fenced invoice+submission transition or a conflict incident.
 *
 * @param input - Trusted source, atomic ledger and original attempt identifier.
 * @returns No affirmative receipt state unless source and ledger are coherent.
 */
export async function reconcileFiscalLateResponse(input: {
  readonly attemptId: string;
  readonly transport: FiscalLateResponseTransport;
  readonly store: FiscalLateResponseStore;
}): Promise<FiscalLateResponseOutcome> {
  const {attemptId,store,transport}=input;
  if (!validId(attemptId)) return { kind: "manual_review", reason: "invalid_attempt_id" };
  let attempt: FiscalLateResponseAttempt | null;
  try { attempt = ownData(await store.readAttempt(attemptId)) as unknown as FiscalLateResponseAttempt|null; }
  catch { return { kind: "manual_review", reason: "ledger_unavailable" }; }
  if (!attempt || attempt.attemptId !== attemptId ||
      !validHash(attempt.xmlSha256) || typeof attempt.issuerCui!=="string"||attempt.issuerCui.length<2||attempt.issuerCui.length>12||/[^0-9]/.test(attempt.issuerCui)) {
    return { kind: "manual_review", reason: "attempt_identity_unverified" };
  }
  let observed: Awaited<ReturnType<FiscalLateResponseTransport["originalReceipt"]>>;
  try { observed = ownData(await transport.originalReceipt(attempt.attemptId)) as unknown as typeof observed; }
  catch { return { kind: "manual_review", reason: "authenticated_receipt_unavailable" }; }
  if (!observed || observed.kind !== "observed") {
    return { kind: "manual_review", reason: "authenticated_receipt_unavailable" };
  }
  const receipt = ownData(observed.receipt) as unknown as AuthenticatedFiscalUploadReceipt|null;
  if (!receipt || receipt.origin !== "original_authenticated_post" ||
      receipt.attemptId !== attempt.attemptId || receipt.xmlSha256 !== attempt.xmlSha256 ||
      !validUploadIndex(receipt.uploadIndex)) {
    return { kind: "manual_review", reason: "receipt_binding_mismatch" };
  }
  if (attempt.state === "call_started") return { kind: "use_active_submission_flow" };
  if (attempt.state === "accepted" || attempt.state === "reconciled") {
    if (attempt.uploadIndex === receipt.uploadIndex) return { kind: "already_recorded" };
    try {
      return await store.recordIncident({
        attemptId: attempt.attemptId, xmlSha256: attempt.xmlSha256,
        uploadIndex: receipt.uploadIndex, reason: "conflicting_receipt",
      }) === true ? { kind: "duplicate_risk_incident" } :
        { kind: "manual_review", reason: "incident_commit_not_confirmed" };
    } catch { return { kind: "manual_review", reason: "incident_commit_not_confirmed" }; }
  }
  if (attempt.state === "retry_authorized_with_risk") {
    try {
      return await store.recordIncident({
        attemptId: attempt.attemptId, xmlSha256: attempt.xmlSha256,
        uploadIndex: receipt.uploadIndex, reason: "late_after_retry",
      }) === true ? { kind: "duplicate_risk_incident" } :
        { kind: "manual_review", reason: "incident_commit_not_confirmed" };
    } catch { return { kind: "manual_review", reason: "incident_commit_not_confirmed" }; }
  }
  if (attempt.state === "uncertain" || attempt.state === "needs_operator") {
    try {
      return await store.reconcile({
        attemptId: attempt.attemptId, xmlSha256: attempt.xmlSha256,
        uploadIndex: receipt.uploadIndex, expectedState: attempt.state,
      }) === true ? { kind: "reconciled", uploadIndex: receipt.uploadIndex } :
        { kind: "manual_review", reason: "fenced_reconciliation_conflict" };
    } catch { return { kind: "manual_review", reason: "fenced_reconciliation_conflict" }; }
  }
  return { kind: "manual_review", reason: "unsupported_attempt_state" };
}
