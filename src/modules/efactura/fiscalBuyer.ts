/**
 * @file Fiscal-buyer preflight and privacy-preserving identity snapshots.
 * @remarks Invoicing rules depend on the actual transaction. A personal
 * identifier is optional by default; caller policy can require it.
 */
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { ciusCityName, isoCountyCode, normalizeCnp, normalizeCui } from "./fiscalIdentity";

/** The exact buyer data collected before payment and invoice creation. */
export type FiscalBuyerInput =
  | { readonly type: "company"; readonly name: string; readonly companyCui: string;
      readonly street: string; readonly city: string; readonly county: string;
      readonly registrationNumber?: string }
  | { readonly type: "individual"; readonly name: string; readonly personalTaxId?: string;
      readonly street: string; readonly city: string; readonly county: string };

/** A validated fiscal party with normalized Romanian address codes. */
export type FiscalBuyerProfile =
  | { readonly type: "company"; readonly name: string; readonly companyCui: string;
      readonly street: string; readonly city: string; readonly county: string;
      readonly registrationNumber?: string }
  | { readonly type: "individual"; readonly name: string; readonly personalTaxId?: string;
      readonly street: string; readonly city: string; readonly county: string };

/** Complete preflight outcome; never emits a half-valid buyer. */
export type FiscalBuyerValidation =
  | { readonly kind: "valid"; readonly profile: FiscalBuyerProfile }
  | { readonly kind: "invalid"; readonly fields: readonly string[] };

/**
 * Validates buyer identity and structured CIUS address before taking payment.
 * @remarks The caller must still validate the final XML against official rules.
 */
export function validateFiscalBuyer(
  input: FiscalBuyerInput,
  policy: { readonly requireIndividualTaxId?: boolean } = {},
): FiscalBuyerValidation {
  if (!input || typeof input !== "object" || typeof input.name !== "string" ||
      typeof input.street !== "string" || typeof input.city !== "string" || typeof input.county !== "string") {
    return { kind: "invalid", fields: ["profile"] };
  }
  const fields: string[] = [];
  const name = input.name?.trim() ?? "";
  if (name.length < 2 || name.length > 200 || /[\u0000-\u001f\u007f]/.test(name)) fields.push("name");
  const street = input.street?.trim() ?? "";
  if (!street || street.length > 255 || /[\u0000-\u001f\u007f]/.test(street)) fields.push("street");
  const county = isoCountyCode(input.county ?? "");
  if (!county) fields.push("county");
  const city = county ? ciusCityName(input.city ?? "", county) : null;
  if (!city || city.length > 128) fields.push("city");
  let companyCui: string | null = null;
  let personalTaxId: string | null = null;
  let registrationNumber: string | undefined;
  if (input.type === "company") {
    companyCui = typeof input.companyCui === "string" ? normalizeCui(input.companyCui) : null;
    if (!companyCui) fields.push("companyCui");
    if (input.registrationNumber !== undefined && typeof input.registrationNumber !== "string") fields.push("registrationNumber");
    registrationNumber = typeof input.registrationNumber === "string" ? input.registrationNumber.trim() || undefined : undefined;
    if (registrationNumber !== undefined && (registrationNumber.length > 64 ||
        /[\u0000-\u001f\u007f]/.test(registrationNumber))) fields.push("registrationNumber");
  } else if (input.type === "individual") {
    if (input.personalTaxId !== undefined && typeof input.personalTaxId !== "string") {
      fields.push("personalTaxId");
    } else if (input.personalTaxId !== undefined && input.personalTaxId.trim() !== "") {
      personalTaxId = normalizeCnp(input.personalTaxId);
      if (!personalTaxId) fields.push("personalTaxId");
    } else if (policy.requireIndividualTaxId) {
      fields.push("personalTaxId");
    }
  } else {
    fields.push("type");
  }
  if (fields.length || !city || !county) return { kind: "invalid", fields };
  if (input.type === "company") {
    return { kind: "valid", profile: {
      type: "company", name, companyCui: companyCui!, street, city, county,
      ...(registrationNumber ? { registrationNumber } : {}),
    } };
  }
  return { kind: "valid", profile: {
    type: "individual", name, street, city, county,
    ...(personalTaxId ? { personalTaxId } : {}),
  } };
}

/** Encrypted, account-scoped fiscal buyer snapshot, without plaintext CNP. */
export interface EncryptedFiscalBuyerSnapshot {
  readonly type: "company" | "individual";
  readonly name: string;
  readonly street: string;
  readonly city: string;
  readonly county: string;
  readonly companyCui?: string;
  readonly registrationNumber?: string;
  readonly encryptedPersonalTaxId?: string;
}

/**
 * AES-256-GCM envelope with record-specific associated data.
 * @param key - 32 random secret bytes managed outside Git.
 * @param accountScope - Tenant/account identifier bound to the encrypted CNP.
 * @param recordScope - Persistent document or fiscal intent ID.
 */
export function createFiscalBuyerCipher(
  key: Uint8Array, accountScope: string, recordScope: string,
) {
  if (key.length !== 32 || !/^[A-Za-z0-9._:@-]{1,128}$/.test(accountScope) ||
      !/^[A-Za-z0-9._:@-]{1,128}$/.test(recordScope)) throw new Error("Invalid fiscal identity encryption scope");
  // Version 2 separates scopes unambiguously; v1 delimiter-concatenation is not safe to infer.
  const aad = Buffer.from(JSON.stringify(["anaf-buyer:v2",accountScope,recordScope]));
  const secret = Buffer.from(key);
  return {
    /** Authenticates and encrypts an identifier for one account and document. */
    seal(plaintext: string): string {
      if (!/^\d{13}$/.test(plaintext)) throw new Error("Invalid personal tax identifier");
      const iv = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", secret, iv);
      cipher.setAAD(aad);
      const bytes = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
      return "v2." + [iv, cipher.getAuthTag(), bytes].map(value => value.toString("base64url")).join(".");
    },
    /** Rejects tampered or cross-account identifiers without leaking plaintext. */
    open(envelope: string): string {
      try {
        if (typeof envelope !== "string" || envelope.length > 256) throw new Error("Invalid encrypted identifier");
        const [version, ...parts] = envelope.split(".");
        if (version !== "v2" || parts.length !== 3 || parts.some(x => !/^[A-Za-z0-9_-]+$/.test(x) || Buffer.from(x,"base64url").toString("base64url") !== x)) throw new Error("Invalid encrypted identifier");
        const [iv, tag, bytes] = parts.map(x => Buffer.from(x, "base64url"));
        if (iv.length !== 12 || tag.length !== 16 || bytes.length !== 13) throw new Error("Invalid encryption envelope");
        const decipher = createDecipheriv("aes-256-gcm", secret, iv);
        decipher.setAAD(aad);
        decipher.setAuthTag(tag);
        const plaintext = Buffer.concat([decipher.update(bytes), decipher.final()]).toString("utf8");
        if (!normalizeCnp(plaintext)) throw new Error("Invalid decrypted identifier");
        return plaintext;
      } catch {
        throw new Error("Fiscal buyer identity authentication failed");
      }
    },
  };
}

/**
 * Produces an immutable buyer snapshot, encrypting individual identifiers.
 * @remarks Do not serialize the original FiscalBuyerProfile to logs or public APIs.
 */
export function snapshotFiscalBuyer(
  profile: FiscalBuyerProfile,
  cipher: Pick<ReturnType<typeof createFiscalBuyerCipher>, "seal">,
): EncryptedFiscalBuyerSnapshot {
  const common = { type: profile.type, name: profile.name, street: profile.street,
    city: profile.city, county: profile.county };
  if (profile.type === "company") {
    return Object.freeze({ ...common, type: "company" as const, companyCui: profile.companyCui,
      ...(profile.registrationNumber ? { registrationNumber: profile.registrationNumber } : {}) });
  }
  return Object.freeze({ ...common, type: "individual" as const,
    ...(profile.personalTaxId ? { encryptedPersonalTaxId: cipher.seal(profile.personalTaxId) } : {}) });
}

/** Returns only masked PII for UI previews; never returns the decrypted identifier. */
export function displayFiscalBuyer(profile: FiscalBuyerProfile): Record<string, string | null> {
  return { type: profile.type, name: profile.name, city: profile.city, county: profile.county,
    companyCui: profile.type === "company" ? profile.companyCui : null,
    personalTaxId: profile.type === "individual" && profile.personalTaxId
      ? profile.personalTaxId.slice(0, 2) + "*********" + profile.personalTaxId.slice(-2) : null };
}

/** Restore an archived buyer for server-side invoice generation; never serialize plaintext to UI. */
export function restoreFiscalBuyer(
  snapshot: unknown,
  cipher: Pick<ReturnType<typeof createFiscalBuyerCipher>, "open">,
  policy: { readonly requireIndividualTaxId?: boolean } = {},
): FiscalBuyerValidation {
  try {
    if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot)) return {kind:"invalid",fields:["snapshot"]};
    const r = snapshot as Record<string,unknown>;
    const {type,name,street,city,county} = r;
    if ((type !== "company" && type !== "individual") || typeof name !== "string" ||
        typeof street !== "string" || typeof city !== "string" || typeof county !== "string" ||
        Object.hasOwn(r,"personalTaxId")) return {kind:"invalid",fields:["snapshot"]};
    const common={name,street,city,county};
    if(type==="company") {
      if(typeof r.companyCui!=="string" || Object.hasOwn(r,"encryptedPersonalTaxId") ||
         (r.registrationNumber!==undefined && typeof r.registrationNumber!=="string")) return {kind:"invalid",fields:["snapshot"]};
      return validateFiscalBuyer({...common,type,companyCui:r.companyCui,registrationNumber:r.registrationNumber as string|undefined},policy);
    }
    if(Object.hasOwn(r,"companyCui") || Object.hasOwn(r,"registrationNumber") ||
       (r.encryptedPersonalTaxId!==undefined && typeof r.encryptedPersonalTaxId!=="string")) return {kind:"invalid",fields:["snapshot"]};
    const personalTaxId=r.encryptedPersonalTaxId===undefined?undefined:cipher.open(r.encryptedPersonalTaxId);
    if(r.encryptedPersonalTaxId!==undefined && (typeof personalTaxId!=="string" || !normalizeCnp(personalTaxId))) return {kind:"invalid",fields:["snapshot"]};
    return validateFiscalBuyer({...common,type,personalTaxId},policy);
  } catch { return {kind:"invalid",fields:["snapshot"]}; }
}
