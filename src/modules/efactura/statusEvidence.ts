/**
 * @file ANAF status and downloaded-response correlation.
 * @remarks Transport status is not evidence of a cryptographically verified
 * Ministry of Finance signature. Signature verification is a separate operation.
 */
import type { SpvMessage } from "./anafClient";

/** A normalized read-only observation of an authenticated ANAF status endpoint. */
export type AnafStatusEvidence =
  | { readonly kind: "processing" }
  | { readonly kind: "ready"; readonly downloadId: string }
  | { readonly kind: "rejected"; readonly downloadId: string }
  | { readonly kind: "unknown" };

/**
 * Interprets an authenticated ANAF status response conservatively.
 * @param result - Raw status and optional download identifier.
 * @returns The document processing state, without assuming a signature was validated.
 */
export function interpretAnafStatus(result: { status: string; downloadId?: string }): AnafStatusEvidence {
  const value = result.status.trim().toLowerCase();
  const id = result.downloadId;
  if (value === "in prelucrare" && !id) return { kind: "processing" };
  if (!id || !/^[0-9]{1,32}$/.test(id)) return { kind: "unknown" };
  if (value === "ok") return { kind: "ready", downloadId: id };
  if (value === "nok") return { kind: "rejected", downloadId: id };
  return { kind: "unknown" };
}

/**
 * Correlates an official SPV message with the exact prior upload index.
 * @param messages - Authenticated message-list entries.
 * @param uploadIndex - Immutable upload index from the accepted POST response.
 * @returns Matching messages only; never matches by dates or free-form descriptions.
 */
export function messagesForUpload(messages: readonly SpvMessage[], uploadIndex: string): SpvMessage[] {
  if (!/^[0-9]{1,32}$/.test(uploadIndex)) throw new Error("Invalid upload index");
  return messages.filter(m => m.requestId === uploadIndex && /^[0-9]{1,32}$/.test(m.id));
}
