import { parseStrictProviderJson } from "../payments/gateway/ing/strictJson";
/**
 * @file Public ANAF e-Factura SDK module.
 * @remarks Keep provider credentials and customer records out of source control.
 * Bank or fiscal transport timeouts are indeterminate outcomes that require reconciliation.
 */

import { parseAnafHeader } from "./anafHeader";
import { parseAnafUploadAcknowledgement } from "./uploadResponse";
import { detectFiscalValidationStandard, AnafValidationUnavailable } from "./validator";

const TEST_BASE_URL = "https://webserviceapl.anaf.ro/test/FCTEL/rest";
const PRODUCTION_BASE_URL = "https://webserviceapl.anaf.ro/prod/FCTEL/rest";

const MAX_XML_BYTES = 5 * 1024 * 1024;

const REQUEST_TIMEOUT_MS = Number(process.env.ANAF_TIMEOUT_MS ?? 30_000);

/**
 * Definitive provider rejection. The caller must correct the request before trying again.
 */
export class AnafExplicitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AnafExplicitError";
  }
}

/**
 * Failure to authorize an ANAF request. A credential refresh or explicit reauthorization may be required.
 */
export class AnafAuthorizationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AnafAuthorizationError";
  }
}

/**
 * An indeterminate ANAF outcome. Fiscal POST calls must be reconciled rather than blindly repeated.
 */
export class AnafAmbiguousError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AnafAmbiguousError";
  }
}

/**
 * Server-side credentials and environment configuration for the ANAF e-Factura API.
 */
export interface AnafConfig {

  token: string;

  cui: string;

  production: boolean;
}

/**
 * A normalized ANAF SPV message obtained from the official message list.
 */
export interface SpvMessage {

  createdAt: string;

  requestId: string;

  messageType: string;

  details: string;

  id: string;
}

/**
 * Contract for direct ANAF e-Factura upload, status, download and message-list operations.
 */
export interface AnafClient {

  upload: (xml: string, standard: "UBL" | "CN", b2c: boolean) => Promise<{ uploadIndex: string }>;

  status: (uploadIndex: string) => Promise<{ status: string; downloadId?: string }>;

  download: (downloadId: string) => Promise<ArrayBuffer>;

  listMessages: (days: number) => Promise<SpvMessage[]>;
}

/**
 * Bounds HTTP response reads even when a remote service omits content-length.
 * @throws AnafAmbiguousError - When response size exceeds the configured limit.
 */
async function readBoundedBody(response: Response, limit: number): Promise<Uint8Array> {
  const header = response.headers?.get?.("content-length");
  if (header && (!/^[0-9]{1,12}$/.test(header) || Number(header) > limit)) {
    throw new AnafAmbiguousError("ANAF response exceeds size limit");
  }
  if (response.body && typeof response.body.getReader === "function") {
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      for (;;) {
        const part = await reader.read();
        if (part.done) break;
        total += part.value.byteLength;
        if (total > limit) {
          await reader.cancel();
          throw new AnafAmbiguousError("ANAF response exceeds size limit");
        }
        chunks.push(part.value);
      }
    } catch (error) {
      if (error instanceof AnafAmbiguousError) throw error;
      throw new AnafAmbiguousError("Unable to read ANAF response");
    } finally {
      reader.releaseLock();
    }
    const result = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) { result.set(chunk, offset); offset += chunk.length; }
    return result;
  }
  // The fallback supports minimal fetch mocks, and is independently length-checked.
  try {
    const bytes = response.arrayBuffer
      ? new Uint8Array(await response.arrayBuffer())
      : Buffer.from(await response.text(), "utf8");
    if (bytes.byteLength > limit) throw new AnafAmbiguousError("ANAF response exceeds size limit");
    return bytes;
  } catch (error) {
    if (error instanceof AnafAmbiguousError) throw error;
    throw new AnafAmbiguousError("Unable to read ANAF response");
  }
}

function isValidIdentifier(value: string): boolean {
  return typeof value === "string" && /^[0-9]{1,32}$/.test(value);
}

/**
 * Classifies HTTP failures without assuming ambiguous fiscal uploads were rejected.
 */
function errorFromHttpStatus(status: number, body: string): Error {

  if (status === 401 || status === 403) {
    return new AnafAuthorizationError(`ANAF authorization rejected (HTTP ${status}).`);
  }

  if (status === 429 || status >= 500) {
    return new AnafAmbiguousError(`ANAF unavailable (HTTP ${status}).`);
  }

  return new AnafExplicitError(`ANAF request rejected (HTTP ${status})`);
}

/**
 * Creates an ANAF e-Factura client with an injectable HTTP transport.
 * @returns A verified or normalized value, or a typed outcome to be handled by the caller.
 */
export function createAnafClient(config: AnafConfig, fetchImpl: typeof fetch = globalThis.fetch): AnafClient {

  if (!config || typeof config.production !== "boolean" || typeof config.cui !== "string" || !/^[0-9]{2,12}$/.test(config.cui)) throw new AnafExplicitError("Invalid ANAF client identity");
  config=Object.freeze({...config});
  const baseUrl = config.production ? PRODUCTION_BASE_URL : TEST_BASE_URL;

  const headers = { authorization: `Bearer ${config.token}` };

  async function request(url: string, init: RequestInit): Promise<Response> {

    if (typeof config.token !== "string" || !/^[!-~]{1,32768}$/.test(config.token)) throw new AnafAuthorizationError("ANAF access token is missing.");
    try {

      const response = await fetchImpl(url, {
        ...init,
        redirect: "error",
        credentials: "omit",
        cache: "no-store",
        referrerPolicy: "no-referrer",
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (response.redirected === true) {
        throw new AnafAmbiguousError("ANAF returned an unexpected HTTP redirect");
      }
      return response;
    } catch {

      throw new AnafAmbiguousError("ANAF request did not complete.");
    }
  }

  return {
    async upload(xml, standard, b2c) {

      if (typeof xml !== "string" || typeof b2c !== "boolean" || (standard !== "UBL" && standard !== "CN")) throw new AnafExplicitError("Invalid ANAF upload parameters");
      if (Buffer.byteLength(xml, "utf8") > MAX_XML_BYTES) {
        throw new AnafExplicitError("XML exceeds the accepted ANAF size limit.");
      }

            // Ensure that the XML document type is consistent with the chosen ANAF route.
      // Never send a mismatched Invoice or CreditNote on an irreversible POST.
      let documentStandard: "FACT1" | "FCN";
      try { documentStandard = detectFiscalValidationStandard(xml); }
      catch (error) {
        if (error instanceof AnafValidationUnavailable) {
          throw new AnafExplicitError("Unsupported UBL document root");
        }
        throw error;
      }
      if ((documentStandard === "FACT1" && standard !== "UBL") ||
          (documentStandard === "FCN" && standard !== "CN")) {
        throw new AnafExplicitError("Upload standard does not match XML document type");
      }
      const route = b2c ? "uploadb2c" : "upload";

      const url = `${baseUrl}/${route}?standard=${standard}&cif=${encodeURIComponent(config.cui)}`;

      const response = await request(url, {
        method: "POST",
        headers: { ...headers, "content-type": "application/xml" },
        body: xml,
      });

      const body = new TextDecoder("utf-8", { fatal: true }).decode(await readBoundedBody(response, 64 * 1024));

      if (!response.ok) throw errorFromHttpStatus(response.status, body);

      const ack = parseAnafUploadAcknowledgement(body);
      if (ack.kind !== "accepted") {
        throw new AnafAmbiguousError(`ANAF upload status is unverified: ${ack.reason}`);
      }
      return { uploadIndex: ack.uploadIndex };
    },

    async status(uploadIndex) {

      if (!isValidIdentifier(uploadIndex)) {
        throw new AnafExplicitError(`Invalid upload index.`);
      }

      const response = await request(`${baseUrl}/stareMesaj?id_incarcare=${uploadIndex}`, { headers: headers });

      const body = new TextDecoder("utf-8", { fatal: true }).decode(await readBoundedBody(response, 64 * 1024));

      if (!response.ok) throw errorFromHttpStatus(response.status, body);

      const header=parseAnafHeader(body);
      if(!header)throw new AnafAmbiguousError("Invalid ANAF XML response envelope");
      if(Object.hasOwn(header,"errorMessage"))throw new AnafExplicitError("ANAF returned an explicit status error");
      const status=header.stare;
      if(!status)throw new AnafAmbiguousError("Status response is missing the required status attribute.");
      const downloadId=header.id_descarcare;
      if(downloadId!==undefined&&!/^[0-9]{1,32}$/.test(downloadId))throw new AnafAmbiguousError("Invalid ANAF download identity");
      return downloadId ? { status, downloadId } : { status };
    },

    async listMessages(days) {

      if (!Number.isInteger(days) || days < 1 || days > 60) {
        throw new AnafExplicitError(`Invalid message-list interval (expected 1–60 days).`);
      }

      const response = await request(
        `${baseUrl}/listaMesajeFactura?zile=${days}&cif=${encodeURIComponent(config.cui)}`,
        { headers: headers },
      );

      const body = new TextDecoder("utf-8", { fatal: true }).decode(await readBoundedBody(response, 1024 * 1024));

      if (!response.ok) throw errorFromHttpStatus(response.status, body);

      let payload: unknown;
      try {
        payload = parseStrictProviderJson(body) as unknown;
      } catch {
        throw new AnafAmbiguousError("ANAF message list is not valid JSON.");
      }
      if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
        throw new AnafAmbiguousError("ANAF message list envelope is invalid.");
      }
      const record = payload as Record<string, unknown>;
      // A successful HTTP status does not mean the SPV list operation succeeded.
      // Accept only a real message array or the specifically recognized no-messages reply.
      if (!Array.isArray(record.mesaje)) {
        const error = record.eroare ?? record.errorMessage;
        if (typeof error === "string" &&
            /^nu exist[ăa] mesaje(?:\s|$)/i.test(error.trim())) {
          return [];
        }
        throw new AnafAmbiguousError("ANAF message list has an unrecognized provider outcome.");
      }
      if (record.eroare !== undefined || record.errorMessage !== undefined) {
        throw new AnafAmbiguousError("ANAF message list contains conflicting provider fields.");
      }
      return record.mesaje.map((m) => {
        if (!m || typeof m !== "object" || Array.isArray(m)) {
          throw new AnafAmbiguousError("ANAF message list contains a malformed item.");
        }
        const r = m as Record<string, unknown>;
        if (!/^[0-9]{1,32}$/.test(String(r.id ?? "")) ||
            typeof r.tip !== "string" || !r.tip.trim()) {
          throw new AnafAmbiguousError("ANAF message list item identity is unverified.");
        }
        return {
          createdAt: String(r.data_creare ?? ""),
          requestId: String(r.id_solicitare ?? ""),
          messageType: String(r["tip"] ?? ""),
          details: String(r["detalii"] ?? ""),
          id: String(r.id ?? ""),
        };
      });
    },

    async download(downloadId) {

      if (!isValidIdentifier(downloadId)) {
        throw new AnafExplicitError(`Invalid archive download ID.`);
      }

      const response = await request(`${baseUrl}/descarcare?id=${downloadId}`, { headers: headers });

      if (!response.ok) throw errorFromHttpStatus(response.status, "");

      return (await readBoundedBody(response, 10 * 1024 * 1024)).buffer as ArrayBuffer;
    },
  };
}
