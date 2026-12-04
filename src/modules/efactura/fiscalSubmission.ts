/**
 * @file Write-ahead, content-addressed ANAF e-Factura submission lifecycle.
 * @remarks Post uncertainty is a durable state, never permission for a blind retry.
 * All storage transitions MUST be compare-and-set operations in a real database.
 */
import { createHash } from "node:crypto";
import { ownData } from "./decisionSnapshot";
import { detectFiscalValidationStandard, type AnafValidationResult } from "./validator";

export type FiscalSubmissionState =
  | "prepared" | "call_started" | "accepted" | "verified_rejection" | "uncertain";

/** Persisted, immutable content fingerprint and authenticated transport state. */
export interface FiscalSubmissionAttempt {
  readonly submissionId: string;
  readonly xmlSha256: string;
  readonly issuerCui: string;
  readonly standard: "UBL" | "CN";
  readonly b2c: boolean;
  readonly state: FiscalSubmissionState;
  readonly uploadIndex?: string;
}

/** ACID storage boundary: no second active POST for the same submission ID. */
export interface FiscalSubmissionStore {
  prepare(input: FiscalSubmissionAttempt & { readonly artifactKey: string }): Promise<
    | { readonly kind: "prepared"; readonly attempt: FiscalSubmissionAttempt }
    | { readonly kind: "existing"; readonly attempt: FiscalSubmissionAttempt }
  >;
  /** Atomically changes PREPARED to CALL_STARTED and persists an audit event. */
  markCallStarted(submissionId: string): Promise<boolean>;
  /** Atomically records the provider receipt and the corresponding audit event. */
  markAccepted(submissionId: string, uploadIndex: string): Promise<boolean>;
  /** Only a formally verified provider rejection may be persisted as definitive. */
  markVerifiedRejection(submissionId: string, reason: string): Promise<boolean>;
  /** A failed write leaves CALL_STARTED and blocks any automatic second POST. */
  markUncertain(submissionId: string, reason: string): Promise<void>;
}

/** Immutable artifact archive. The exact bytes must survive a read-after-write check. */
export interface OriginalFiscalArchive {
  put(key: string, value: Uint8Array): Promise<void>;
  get(key: string): Promise<Uint8Array>;
}

/** Caller-provided transport; no credentials or environment details are stored here. */
export interface FiscalSubmissionTransport {
  upload(input: { readonly xml: string; readonly standard: "UBL" | "CN"; readonly b2c: boolean; readonly issuerCui: string }): Promise<
    | { readonly kind: "accepted"; readonly uploadIndex: string }
    | { readonly kind: "verified_rejection"; readonly reason: string }
  >;
}

/** A result whose unknown states require operator-driven reconciliation. */
export type FiscalSubmissionOutcome =
  | { readonly kind: "accepted"; readonly uploadIndex: string }
  | { readonly kind: "verified_rejection" }
  | { readonly kind: "already_recorded"; readonly state: FiscalSubmissionState }
  | { readonly kind: "manual_review"; readonly uploadIndex?: string };

/**
 * Archives and dispatches an XML document with a durable PREPARED -> CALL_STARTED
 * barrier. This function never retries a previously started upload automatically.
 *
 * @param input - Immutable submission ID, issuer identity and exact UBL payload.
 * @param ports - ACID state transitions, immutable archive and ANAF transport.
 * @returns Provider acknowledgment or a fail-closed reconciliation outcome.
 */
export async function submitFiscalDocument(
  input: {
    readonly submissionId: string;
    readonly issuerCui: string;
    readonly xml: string;
    readonly standard: "UBL" | "CN";
    readonly b2c: boolean;
  },
  ports: {
    readonly store: FiscalSubmissionStore;
    readonly archive: OriginalFiscalArchive;
    readonly transport: FiscalSubmissionTransport;
  },
): Promise<FiscalSubmissionOutcome> {
  if (typeof input.submissionId !== "string" || typeof input.issuerCui !== "string" ||
      typeof input.xml !== "string" || typeof input.b2c !== "boolean" ||
      (input.standard !== "UBL" && input.standard !== "CN") ||
      !/^[A-Za-z0-9._:-]{1,128}$/.test(input.submissionId) ||
      !/^[0-9]{2,12}$/.test(input.issuerCui) ||
      !input.xml || Buffer.byteLength(input.xml, "utf8") > 5_000_000) {
    throw new Error("Invalid fiscal submission request");
  }
  input = Object.freeze({submissionId:input.submissionId,issuerCui:input.issuerCui,xml:input.xml,standard:input.standard,b2c:input.b2c});
  const bytes = Buffer.from(input.xml, "utf8");
  const hash = (value: Uint8Array) => createHash("sha256").update(value).digest("hex");
  const digest = hash(bytes);
  const issuerScope = createHash("sha256").update(input.issuerCui).digest("hex").slice(0, 24);
  const artifactKey = "fiscal/" + issuerScope + "/" + digest + ".xml";
  // A failing archive MUST block the external POST, regardless of the ledger state.
  await ports.archive.put(artifactKey, bytes);
  const readBack = await ports.archive.get(artifactKey);
  if (!(readBack instanceof Uint8Array) || !Buffer.from(readBack).equals(bytes) || hash(readBack) !== digest) throw new Error("Original fiscal artifact could not be verified");
  let prepared: Awaited<ReturnType<FiscalSubmissionStore["prepare"]>>;
  try { prepared = await ports.store.prepare({
    submissionId: input.submissionId, issuerCui: input.issuerCui,
    xmlSha256: digest, standard:input.standard, b2c:input.b2c, state: "prepared", artifactKey,
  }); } catch { return { kind: "manual_review" }; }
  if (!prepared || !prepared.attempt || (prepared.kind !== "prepared" && prepared.kind !== "existing") ||
      prepared.attempt.xmlSha256 !== digest ||
      prepared.attempt.issuerCui !== input.issuerCui ||
      prepared.attempt.submissionId !== input.submissionId ||
      prepared.attempt.standard !== input.standard || prepared.attempt.b2c !== input.b2c ||
      !["prepared","call_started","accepted","verified_rejection","uncertain"].includes(prepared.attempt.state) ||
      (prepared.attempt.state === "accepted" && (typeof prepared.attempt.uploadIndex !== "string" || !/^[0-9]{1,32}$/.test(prepared.attempt.uploadIndex)))) {
    return { kind: "manual_review" };
  }
  if (prepared.kind === "existing") {
    return { kind: "already_recorded", state: prepared.attempt.state };
  }
  // This commit MUST complete before even constructing the outbound POST.
  if (prepared.attempt.state !== "prepared") return { kind: "manual_review" };
  try {
    if (await ports.store.markCallStarted(input.submissionId) !== true) return { kind: "manual_review" };
  } catch { return { kind: "manual_review" }; }
  let result: Awaited<ReturnType<FiscalSubmissionTransport["upload"]>> | null;
  try {
    // Validate and return the same private snapshot, including after persistence.
    result = ownData(await ports.transport.upload(input)) as Awaited<ReturnType<FiscalSubmissionTransport["upload"]>> | null;
  } catch {
    try { await ports.store.markUncertain(input.submissionId, "unknown_provider_outcome"); }
    catch { /* CALL_STARTED remains a durable, blocking state. */ }
    return { kind: "manual_review" };
  }
  if (result?.kind === "accepted" && typeof result.uploadIndex === "string" && /^[0-9]{1,32}$/.test(result.uploadIndex)) {
    try {
      if (await ports.store.markAccepted(input.submissionId, result.uploadIndex) === true) {
        return { kind: "accepted", uploadIndex: result.uploadIndex };
      }
    } catch { /* A receipt exists but its local commit was not confirmed. */ }
    try { await ports.store.markUncertain(input.submissionId, "accepted_receipt_not_persisted"); } catch {}
    return { kind: "manual_review", uploadIndex: result.uploadIndex };
  }
  if (result?.kind === "verified_rejection" && typeof result.reason === "string" && result.reason.length > 0 && result.reason.length <= 256) {
    try {
      if (await ports.store.markVerifiedRejection(input.submissionId, result.reason) === true) {
        return { kind: "verified_rejection" };
      }
    } catch { /* CALL_STARTED remains the source of truth. */ }
  }
  try { await ports.store.markUncertain(input.submissionId, "unverified_provider_response"); } catch {}
  return { kind: "manual_review" };
}

/** Production-oriented composition: validate the exact immutable XML before the
 * write-ahead submission barrier. A validator refusal is not an ANAF upload refusal.
 * The validator port must be the authenticated host's official validation client;
 * never accept a caller-provided validation flag. No upload occurs on a failed gate.
 */
export async function validateAndSubmitFiscalDocument(
  input: Parameters<typeof submitFiscalDocument>[0],
  ports: Parameters<typeof submitFiscalDocument>[1] & {
    readonly validate: (xml:string)=>Promise<AnafValidationResult>;
  },
): Promise<FiscalSubmissionOutcome | {readonly kind:"validation_rejected"|"validation_unavailable"}> {
  const document=Object.freeze({submissionId:input.submissionId,issuerCui:input.issuerCui,xml:input.xml,standard:input.standard,b2c:input.b2c});
  try {
    if(typeof document.xml!=="string"||Buffer.byteLength(document.xml,"utf8")>5_000_000||
       typeof document.submissionId!=="string"||! /^[A-Za-z0-9._:-]{1,128}$/.test(document.submissionId)||
       typeof document.issuerCui!=="string"||! /^[0-9]{2,12}$/.test(document.issuerCui)||
       typeof document.b2c!=="boolean"||(document.standard!=="UBL"&&document.standard!=="CN"))
      return {kind:"validation_rejected"};
    const expected=detectFiscalValidationStandard(document.xml);
    if(expected!==(document.standard==="UBL"?"FACT1":"FCN"))return {kind:"validation_rejected"};
    const verdict=await ports.validate(document.xml);
    if(!verdict||verdict.standard!==expected||typeof verdict.valid!=="boolean")return {kind:"validation_unavailable"};
    if(verdict.valid!==true)return {kind:"validation_rejected"};
  }catch{return {kind:"validation_unavailable"};}
  return submitFiscalDocument(document,ports);
}
