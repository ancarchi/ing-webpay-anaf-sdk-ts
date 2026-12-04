/**
 * @file Public ANAF e-Factura XML validation client.
 * @remarks Validation is advisory and does not submit or register invoices.
 * The returned "stare" property is the sole status authority; a successful
 * report entry is not evidence that an invoice passed all rules.
 */

import { parseStrictProviderJson } from "../payments/gateway/ing/strictJson";

/** Provider access, invalid XML content or unparseable responses fail closed. */
export class AnafValidationUnavailable extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AnafValidationUnavailable";
  }
}

/** A strict, bounded result from the official ANAF XML validation endpoint. */
export interface AnafValidationResult {
  readonly valid: boolean;
  readonly standard: "FACT1" | "FCN";
  readonly ruleCodes: readonly string[];
  readonly messages: readonly string[];
}

/** Fixed official public validator URL; no arbitrary external URLs are accepted. */
export const ANAF_VALIDATOR_BASE_URL = "https://webservicesp.anaf.ro/prod/FCTEL/rest/validare";
const MAX_DOCUMENT_BYTES = 5 * 1024 * 1024;
const MAX_RESPONSE_BYTES = 1024 * 1024;

/**
 * Selects the official validation standard from the actual UBL root element.
 * @param xml - A complete Invoice or CreditNote UBL 2.1 document.
 * @returns The validation route for an invoice or credit note.
 * @throws AnafValidationUnavailable - On unsupported XML roots or unsafe DTDs.
 */
export function detectFiscalValidationStandard(xml: string): "FACT1" | "FCN" {
  if (!xml || Buffer.byteLength(xml, "utf8") > MAX_DOCUMENT_BYTES ||
      /<!DOCTYPE|<!ENTITY/i.test(xml)) {
    throw new AnafValidationUnavailable("Invalid or unsupported XML document");
  }
  const prefix = xml.slice(0, 1024).replace(/^\uFEFF/, "");
  const root = /^\s*(?:<\?xml\s[^>]{0,300}\?>\s*)?<(?:(?:[A-Za-z_][\w.-]*):)?(Invoice|CreditNote)(?=[\s/>])/.exec(prefix)?.[1];
  if (root === "Invoice") return "FACT1";
  if (root === "CreditNote") return "FCN";
  throw new AnafValidationUnavailable("Unsupported UBL document root");
}

/**
 * Reads up to a fixed maximum without trusting the Content-Length header.
 * @param response - The authenticated server-side fetch response.
 * @returns UTF-8 response text.
 */
async function readValidationResponse(response: Response): Promise<string> {
  const length = response.headers?.get?.("content-length");
  if (length !== null && length !== undefined &&
      (!/^(0|[1-9]\d*)$/.test(length) || Number(length) > MAX_RESPONSE_BYTES)) {
    throw new AnafValidationUnavailable("ANAF validation response is too large");
  }
  if (!response.body || typeof response.body.getReader !== "function") {
    try {
      const text = await response.text();
      if (Buffer.byteLength(text, "utf8") > MAX_RESPONSE_BYTES) {
        throw new AnafValidationUnavailable("ANAF validation response is too large");
      }
      return text;
    } catch {
      throw new AnafValidationUnavailable("Unable to read ANAF validation response");
    }
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let lengthRead = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      lengthRead += next.value.byteLength;
      if (lengthRead > MAX_RESPONSE_BYTES) {
        await reader.cancel();
        throw new AnafValidationUnavailable("ANAF validation response is too large");
      }
      chunks.push(next.value);
    }
  } catch {
    throw new AnafValidationUnavailable("Unable to read ANAF validation response");
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(lengthRead);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  try { return new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
  catch { throw new AnafValidationUnavailable("Invalid UTF-8 validation response"); }
}

/**
 * Validates a UBL document using the public ANAF Schematron validator.
 *
 * @param xml - UBL Invoice or CreditNote XML.
 * @param fetchImpl - Injectable HTTP transport for offline tests.
 * @returns The authoritative status and a bounded set of provider rule codes.
 * @throws AnafValidationUnavailable - When ANAF cannot establish a valid verdict.
 */
export async function validateAnafXml(
  xml: string,
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<AnafValidationResult> {
  const standard = detectFiscalValidationStandard(xml);
  let response: Response;
  try {
    response = await fetchImpl(ANAF_VALIDATOR_BASE_URL + "/" + standard, {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: xml,
      signal: AbortSignal.timeout(60_000),
      redirect: "error", credentials: "omit", cache: "no-store", referrerPolicy: "no-referrer",
    });
  } catch {
    throw new AnafValidationUnavailable("ANAF validation transport outcome is unknown");
  }
  if (response.redirected === true || !response.ok) throw new AnafValidationUnavailable("ANAF validation service unavailable");
  const text = await readValidationResponse(response);
  let parsed: unknown;
  try { parsed = parseStrictProviderJson(text); }
  catch { throw new AnafValidationUnavailable("ANAF returned invalid validation JSON"); }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new AnafValidationUnavailable("ANAF returned an invalid validation envelope");
  }
  const payload = parsed as Record<string, unknown>;
  if (payload.stare !== "ok" && payload.stare !== "nok") {
    throw new AnafValidationUnavailable("ANAF validation status is missing or unknown");
  }
  if (payload.Messages !== undefined && !Array.isArray(payload.Messages)) {
    throw new AnafValidationUnavailable("ANAF returned malformed validation messages");
  }
  const rawMessages = (payload.Messages ?? []) as unknown[];
  if (rawMessages.length > 256) throw new AnafValidationUnavailable("Excessive ANAF validation messages");
  const messages: string[] = [];
  const ruleCodes: string[] = [];
  for (const item of rawMessages) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new AnafValidationUnavailable("Invalid ANAF validation message");
    }
    const value = (item as Record<string, unknown>).message;
    if (value === undefined) continue;
    if (typeof value !== "string" || value.length > 4096) {
      throw new AnafValidationUnavailable("Invalid ANAF validation message text");
    }
    if (!value) continue;
    messages.push(value);
    const code = /(?:^|[;\s])codEroare\s*=\s*([A-Za-z0-9_-]{1,64})/.exec(value)?.[1];
    if (code && !ruleCodes.includes(code)) ruleCodes.push(code);
  }
  return { valid: payload.stare === "ok", standard, messages, ruleCodes };
}
