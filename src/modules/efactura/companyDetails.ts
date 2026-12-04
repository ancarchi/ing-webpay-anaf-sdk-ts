import { parseStrictProviderJson } from "../payments/gateway/ing/strictJson";
/**
 * @file Public ANAF e-Factura SDK module.
 * @remarks Keep provider credentials and customer records out of source control.
 * Bank or fiscal transport timeouts are indeterminate outcomes that require reconciliation.
 */

import { AnafAmbiguousError, AnafExplicitError } from "./anafClient";

import { anafTimeoutSignal } from "./anafTimeout";

import { isoCountyCode, ciusCityName, normalizeCui } from "./fiscalIdentity";
import { parseRegistryIdentifiers } from "./registryIdentity";
export { parseRegistryIdentifiers } from "./registryIdentity";
export type { RegistryIdentifiers, TradeRegisterFormat } from "./registryIdentity";

const ENDPOINT = "https://webservicesp.anaf.ro/api/PlatitorTvaRest/v9/tva";

/**
 * Normalized company record returned by the public ANAF CUI lookup.
 */
export interface AnafCompany {

  cui: string;

  name: string;

  /** Original ANAF nrRegCom value, retained for backwards compatibility. */
  tradeRegister: string;

  /** Structured ONRC number; never generated from the legacy one. */
  tradeRegisterNumber: string | null;

  /** Syntax classification only; not a validated registry record. */
  tradeRegisterFormat: "legacy" | "modern" | null;

  /** Present only if the source supplied an explicit ROONRC-prefixed identifier. */
  euid: string | null;

  /** Registered-office address assembled from available ANAF fields; may be partial. */
  registeredOffice: string | null;

  street: string;

  city: string | null;

  county: string | null;

  vatRegistered: boolean;

  inactive: boolean;
}

interface V9Response {

  found?: Array<{
    date_generale?: { "denumire"?: string;
      cui?: number | string;
      nrRegCom?: string;
    };
    inregistrare_scop_Tva?: { scpTVA?: boolean };
    stare_inactiv?: { statusInactivi?: boolean };
    adresa_sediu_social?: {
      sdenumire_Localitate?: string;
      sdenumire_Strada?: string;
      snumar_Strada?: string;
      sdenumire_Judet?: string;
      scod_JudetAuto?: string;
      sdetalii_Adresa?: string;
    };
  }>;

  notFound?: unknown[];
}

function formatStreetAddress(a: NonNullable<V9Response["found"]>[number]["adresa_sediu_social"]): string {

  const components = [a?.sdenumire_Strada, a?.snumar_Strada ? `nr. ${a.snumar_Strada}` : "", a?.sdetalii_Adresa];

  return components.map((b) => (b ?? "").trim()).filter(Boolean).join(", ");
}

function formatRegisteredOffice(
  address: NonNullable<V9Response["found"]>[number]["adresa_sediu_social"],
): string | null {
  if (!address) return null;
  const components = [
    address.sdenumire_Localitate,
    address.sdenumire_Judet,
    formatStreetAddress(address),
  ];
  const available = components.map((component) => (component ?? "").trim()).filter(Boolean);
  return available.length ? available.join(", ") : null;
}

const MAX_COMPANY_RESPONSE_BYTES = 256 * 1024;

function verifiedCompanyCui(value: unknown, requested: string): boolean {
  if (typeof value === "number") return Number.isSafeInteger(value) && value === Number(requested);
  if (typeof value === "string") {
    const normalized = value.trim().toUpperCase().replace(/^RO/, "");
    return /^[0-9]{2,10}$/.test(normalized) && Number(normalized) === Number(requested);
  }
  return false;
}

/** Limit remote response memory before parsing untrusted company records. */
async function readCompanyResponse(response: Response): Promise<string> {
  const announced = response.headers?.get?.("content-length");
  if (announced != null &&
    (!/^[0-9]+$/.test(announced) || Number(announced) > MAX_COMPANY_RESPONSE_BYTES)) {
    throw new AnafAmbiguousError("ANAF company response exceeds size limit.");
  }
  if (response.body && typeof response.body.getReader === "function") {
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      for (;;) {
        const part = await reader.read();
        if (part.done) break;
        size += part.value.byteLength;
        if (size > MAX_COMPANY_RESPONSE_BYTES) {
          await reader.cancel();
          throw new AnafAmbiguousError("ANAF company response exceeds size limit.");
        }
        chunks.push(part.value);
      }
    } catch {
      throw new AnafAmbiguousError("ANAF company response could not be read safely.");
    } finally {
      reader.releaseLock();
    }
    const result = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) { result.set(chunk, offset); offset += chunk.byteLength; }
    try {
      return new TextDecoder("utf-8", { fatal: true }).decode(result);
    } catch {
      throw new AnafAmbiguousError("ANAF company response has invalid text encoding.");
    }
  }
  // Only used by minimal injected test transports that do not expose a stream.
  let text: string;
  try { text = await response.text(); }
  catch { throw new AnafAmbiguousError("ANAF company response could not be read safely."); }
  if (Buffer.byteLength(text, "utf8") > MAX_COMPANY_RESPONSE_BYTES) {
    throw new AnafAmbiguousError("ANAF company response exceeds size limit.");
  }
  return text;
}

function exactCompanyRecord(value: unknown): Record<string, unknown> | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

/**
 * Fetches public company details from ANAF using a normalized CUI.
 * @returns A verified or normalized value, or a typed outcome to be handled by the caller.
 */
export async function lookupCompany(
  rawCui: string,
  fetchImpl: typeof fetch = globalThis.fetch,
  now: () => Date = () => new Date(),
): Promise<AnafCompany | null> {

  const cui = normalizeCui(rawCui);
  if (!cui) throw new AnafExplicitError("Invalid CUI.");

  const requestDate = now().toISOString().slice(0, 10);

  let response: Response;
  try {
    response = await fetchImpl(ENDPOINT, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify([{ cui: Number(cui), data: requestDate }]),
      redirect: "error",
      credentials: "omit",
      cache: "no-store",
      referrerPolicy: "no-referrer",
      signal: anafTimeoutSignal(),
    });
  } catch {
    // Untrusted low-level error text might contain a URL, secret or request data.
    throw new AnafAmbiguousError("ANAF company lookup did not complete.");
  }
  if (response.redirected === true) throw new AnafAmbiguousError("ANAF company lookup redirected unexpectedly.");
  if (!response.ok) throw new AnafAmbiguousError(`ANAF company lookup returned HTTP ${response.status}.`);

  const text = await readCompanyResponse(response);
  let payload: unknown;
  try { payload = parseStrictProviderJson(text) as unknown; }
  catch { throw new AnafAmbiguousError("Invalid ANAF company response."); }

  const envelope = exactCompanyRecord(payload);
  if (!envelope) throw new AnafAmbiguousError("Invalid ANAF company response envelope.");
  const found = envelope.found;
  const missing = envelope.notFound;
  if ((found !== undefined && !Array.isArray(found)) ||
      (missing !== undefined && !Array.isArray(missing)) ||
      (found === undefined && missing === undefined)) {
    throw new AnafAmbiguousError("ANAF company response has an invalid result set.");
  }
  if (Array.isArray(found) && found.length > 1) {
    throw new AnafAmbiguousError("ANAF company response has multiple results for one CUI.");
  }
  if (!Array.isArray(found) || found.length === 0) {
    if (!Array.isArray(missing) || missing.length !== 1 ||
        !verifiedCompanyCui(missing[0], cui)) {
      throw new AnafAmbiguousError("ANAF company absence was not verified.");
    }
    return null;
  }
  if (Array.isArray(missing) && missing.length !== 0) {
    throw new AnafAmbiguousError("ANAF company response has conflicting result lists.");
  }

  const foundCompany = exactCompanyRecord(found[0]);
  if (!foundCompany) {
    throw new AnafAmbiguousError("ANAF company result is not a valid record.");
  }
  const general = exactCompanyRecord(foundCompany.date_generale);
  if (!general || !verifiedCompanyCui(general.cui, cui)) {
    throw new AnafAmbiguousError("ANAF company identity does not match requested CUI.");
  }
  // Missing statuses are unknown, not false. A false VAT classification can
  // generate an incorrect fiscal document, so refuse to infer either status.
  const vatSource = exactCompanyRecord(foundCompany.inregistrare_scop_Tva);
  const inactivitySource = exactCompanyRecord(foundCompany.stare_inactiv);
  if (typeof vatSource?.scpTVA !== "boolean" ||
      typeof inactivitySource?.statusInactivi !== "boolean" ||
      typeof general.denumire !== "string" || !general.denumire.trim()) {
    throw new AnafAmbiguousError("ANAF company fiscal status or legal name is incomplete.");
  }

  const rawAddress = foundCompany.adresa_sediu_social;
  const addressRecord = rawAddress == null ? {} : exactCompanyRecord(rawAddress);
  if (!addressRecord) throw new AnafAmbiguousError("Invalid ANAF company address.");
  const address: NonNullable<NonNullable<V9Response["found"]>[number]["adresa_sediu_social"]> = {};
  const fields = ["sdenumire_Localitate","sdenumire_Strada","snumar_Strada","sdenumire_Judet","scod_JudetAuto","sdetalii_Adresa"] as const;
  for (const key of fields) {
    const value = addressRecord[key];
    if (value == null) continue;
    if (typeof value !== "string") throw new AnafAmbiguousError("Invalid ANAF company address field.");
    address[key] = value;
  }

  const county = isoCountyCode(address?.scod_JudetAuto ?? "") ?? isoCountyCode(address?.sdenumire_Judet ?? "");

  const city = county ? ciusCityName(address?.sdenumire_Localitate ?? "", county) : null;

  const tradeRegister = (typeof general.nrRegCom === "string" ? general.nrRegCom : "").trim();
  const registryIdentifiers = parseRegistryIdentifiers(tradeRegister);

  return {
    cui,
    name: general.denumire.trim(),
    tradeRegister,
    ...registryIdentifiers,
    registeredOffice: formatRegisteredOffice(address),
    street: formatStreetAddress(address),
    city,
    county,
    vatRegistered: vatSource.scpTVA,
    inactive: inactivitySource.statusInactivi,
  };
}
