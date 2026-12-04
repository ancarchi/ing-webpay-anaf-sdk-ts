/**
 * @file Evidence-gated read-only ANAF/SPV document status verification.
 * @remarks An upload receipt, OK status, message filename or ZIP digest does
 * NOT prove fiscal document authenticity. The signature and document claims
 * must come from independently trusted, provider-compatible verification.
 */
import { createHash } from "node:crypto";
import { types } from "node:util";
import { ownData } from "./decisionSnapshot";
import type { AnafClient } from "./anafClient";
import { inspectFiscalZip, type FiscalPackageStore, type OfficialPackageVerifier } from "./archiveEvidence";
import { interpretAnafStatus, messagesForUpload } from "./statusEvidence";

/** Original, issuer-bound fiscal document identity from the server ledger. */
export interface OfficialFiscalEvidenceTarget {
  readonly issuerCui: string;
  readonly uploadIndex: string;
  readonly documentId: string;
  readonly kind: "Invoice" | "CreditNote";
}

/**
 * A separately validated XML claim reader. The integrator must inspect the
 * exact signed document bytes, namespace bindings and canonicalized fields.
 */
export interface VerifiedFiscalClaimsReader {
  readClaims(archive: Uint8Array): Promise<
    | { readonly documentId: string; readonly issuerCui: string;
        readonly kind: "Invoice" | "CreditNote" }
    | null
  >;
}

/** Immutable audit observation for a verified fiscal package. */
export type VerifiedFiscalEvidenceRecord = Readonly<OfficialFiscalEvidenceTarget & {
  downloadId: string; sha256: string;
}>;
/** ACID audit sink, unique by issuer/upload index/document identity.
 * Exact replay only. Read the committed row, never echo the caller's request.
 */
export interface VerifiedFiscalEvidenceStore {
  record(input: VerifiedFiscalEvidenceRecord): Promise<"recorded" | "replayed" | "outcome_unknown">;
  read(target: OfficialFiscalEvidenceTarget): Promise<VerifiedFiscalEvidenceRecord | null>;
}
function matchesAuditRecord(value:unknown, expected:VerifiedFiscalEvidenceRecord):boolean {
  if(!value || typeof value!=="object" || Array.isArray(value) || types.isProxy(value))return false;
  const prototype=Object.getPrototypeOf(value);
  if(prototype!==Object.prototype&&prototype!==null)return false;
  const descriptors=Object.getOwnPropertyDescriptors(value);
  const keys=Reflect.ownKeys(descriptors);
  const expectedKeys=Object.keys(expected) as (keyof VerifiedFiscalEvidenceRecord)[];
  return keys.length===expectedKeys.length&&expectedKeys.every(key=>{
    const d=descriptors[key];
    return !!d&&d.enumerable===true&&Object.hasOwn(d,"value")&&d.value===expected[key];
  });
}

/** Result is never verified without BOTH trusted validation ports and audit. */
export type VerifiedFiscalEvidenceResult =
  | { readonly kind: "verified"; readonly sha256: string; readonly downloadId: string }
  | { readonly kind: "processing" }
  | { readonly kind: "hold"; readonly reason: string };

/**
 * Reconciles a receipt against authenticated ANAF status, exactly one matching
 * SPV message, a safely inspected ZIP, official signature, signed document
 * identity and durable audit persistence.
 */
export async function verifyOfficialFiscalEvidence(input: {
  readonly target: OfficialFiscalEvidenceTarget;
  readonly client: Pick<AnafClient, "status" | "listMessages" | "download">;
  readonly storage: FiscalPackageStore;
  readonly signatureVerifier?: OfficialPackageVerifier;
  readonly claimsReader?: VerifiedFiscalClaimsReader;
  readonly audit: VerifiedFiscalEvidenceStore;
  readonly days?: number;
}): Promise<VerifiedFiscalEvidenceResult> {
  const rawTarget=ownData(input.target);
  if (!rawTarget) return {kind:"hold",reason:"invalid_persisted_document_identity"};
  const target = Object.freeze({issuerCui:rawTarget.issuerCui,uploadIndex:rawTarget.uploadIndex,documentId:rawTarget.documentId,kind:rawTarget.kind}) as OfficialFiscalEvidenceTarget;
  const {client,storage,signatureVerifier,claimsReader,audit}=input;
  if (typeof target.issuerCui!=="string" || typeof target.uploadIndex!=="string" || typeof target.documentId!=="string" ||
      target.issuerCui.length<2 || target.issuerCui.length>12 || /[^0-9]/.test(target.issuerCui) ||
      target.uploadIndex.length<1 || target.uploadIndex.length>32 || /[^0-9]/.test(target.uploadIndex) ||
      target.documentId.length<1 || target.documentId.length>128 || /[^A-Za-z0-9._:-]/.test(target.documentId) ||
      (target.kind !== "Invoice" && target.kind !== "CreditNote")) {
    return { kind: "hold", reason: "invalid_persisted_document_identity" };
  }
  const days = input.days ?? 30;
  if (!Number.isSafeInteger(days) || days < 1 || days > 60) {
    return { kind: "hold", reason: "invalid_message_lookup_window" };
  }
  let status: ReturnType<typeof interpretAnafStatus>;
  try { status = interpretAnafStatus(await client.status(target.uploadIndex)); }
  catch { return { kind: "hold", reason: "provider_status_unavailable" }; }
  if (status.kind === "processing") return { kind: "processing" };
  if (status.kind !== "ready") return { kind: "hold", reason: "provider_status_not_verified_ok" };
  let id: string;
  try {
    const messages = messagesForUpload(await client.listMessages(days), target.uploadIndex);
    const matching = messages.filter(m => m.id === status.downloadId && m.messageType === "FACTURA TRIMISA");
    if (messages.length !== 1 || matching.length !== 1) {
      return { kind: "hold", reason: "official_spv_message_identity_mismatch" };
    }
    id = matching[0].id;
  } catch { return { kind: "hold", reason: "official_spv_message_unavailable" }; }
  let bytes: Uint8Array;
  let sha256: string;
  try {
    const received = await client.download(id);
    if (!(received instanceof ArrayBuffer) || received.byteLength<1 || received.byteLength>10*1024*1024) throw Error("Invalid archive bytes");
    bytes = Uint8Array.from(new Uint8Array(received));
    const inspected = inspectFiscalZip(bytes);
    sha256 = inspected.sha256;
    const key = "official/" + createHash("sha256").update(target.issuerCui).digest("hex").slice(0, 24)
      + "/" + target.uploadIndex + "/" + sha256 + ".zip";
    await storage.put(key, Uint8Array.from(bytes));
    const back = await storage.get(key);
    if (!(back instanceof Uint8Array) || back.byteLength!==bytes.byteLength || !Buffer.from(back).equals(Buffer.from(bytes)) || createHash("sha256").update(back).digest("hex") !== sha256) {
      return { kind: "hold", reason: "archive_readback_mismatch" };
    }
    bytes = Uint8Array.from(back);
  } catch { return { kind: "hold", reason: "archive_download_or_custody_failed" }; }
  // No default validator is intentionally provided. An unsigned/unknown ZIP
  // cannot ever authorize a verified fiscal status.
  if (!signatureVerifier || !claimsReader) {
    return { kind: "hold", reason: "trusted_verifier_not_configured" };
  }
  try {
    if (await signatureVerifier.verify(Uint8Array.from(bytes), {
      issuerCui: target.issuerCui, uploadIndex: target.uploadIndex, downloadId: id,
    }) !== true) return { kind: "hold", reason: "official_signature_not_verified" };
    const claims = ownData(await claimsReader.readClaims(Uint8Array.from(bytes)));
    if (!claims || claims.documentId !== target.documentId ||
        claims.kind !== target.kind || claims.issuerCui !== target.issuerCui) {
      return { kind: "hold", reason: "signed_document_identity_mismatch" };
    }
    const observation = Object.freeze({
      issuerCui: target.issuerCui, uploadIndex: target.uploadIndex,
      documentId: target.documentId, kind: target.kind, downloadId: id, sha256,
    });
    const saved = await audit.record(observation);
    if (saved !== "recorded" && saved !== "replayed") {
      return { kind: "hold", reason: "verified_evidence_not_committed" };
    }
    if (!matchesAuditRecord(await audit.read(target), observation)) {
      return { kind: "hold", reason: "verified_evidence_readback_mismatch" };
    }
    return { kind: "verified", sha256, downloadId: id };
  } catch { return { kind: "hold", reason: "verification_or_audit_unavailable" }; }
}
