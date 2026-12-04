/**
 * @file Fiscal preflight over authenticated order, pricing and VAT profile evidence.
 * @remarks This creates a candidate, NOT proof of invoice issuance or tax compliance.
 * The caller must read all sources with authorized, version-bound database queries.
 */
import { createHash } from "node:crypto";
import { types } from "node:util";
import { normalizeCui } from "./fiscalIdentity";
import { validateFiscalBuyer, type FiscalBuyerProfile } from "./fiscalBuyer";

/** Immutable confirmed order line. */
export interface FiscalOrderLine {
  readonly lineId: string;
  readonly skuId: string;
  readonly quantity: number;
  readonly kind: "paid" | "promotional_free";
}

/** Captured commercial price for one exact order line. */
export interface FiscalPriceLine {
  readonly lineId: string;
  readonly skuId: string;
  readonly quantity: number;
  readonly kind: FiscalOrderLine["kind"];
  readonly unitPriceMinor: number;
  /** Gross amount, including VAT if any. */
  readonly lineGrossMinor: number;
}

/** Independently approved VAT treatment for one saleable SKU. */
export interface ApprovedFiscalTaxProfile {
  readonly skuId: string;
  readonly version: number;
  readonly approved: boolean;
  readonly vatRateBasisPoints: number;
  readonly priceIncludesVat: boolean;
}

/** Authenticated, same-version source snapshots. */
export interface FiscalSourceEvidence {
  readonly order: {
    readonly orderId: string;
    readonly accountScope: string;
    /** Buyer account identity, distinct from the merchant/tenant scope. */
    readonly buyerAccountId: string;
    readonly version: number;
    readonly status: "confirmed" | "pending" | "cancelled";
    readonly lines: readonly FiscalOrderLine[];
  };
  readonly pricing: {
    readonly orderId: string;
    readonly accountScope: string;
    readonly orderVersion: number;
    readonly currency: "RON" | "EUR";
    readonly grossTotalMinor: number;
    readonly lines: readonly FiscalPriceLine[];
  };
  readonly issuerCui: string;
  readonly buyer: FiscalBuyerProfile | null;
  /** Independently read buyer/order association from the authenticated source. */
  readonly buyerBinding: {
    readonly accountScope: string;
    readonly buyerAccountId: string;
    readonly orderId: string;
    readonly orderVersion: number;
  };
  readonly taxProfiles: readonly ApprovedFiscalTaxProfile[];
}

/** Fail-closed reasons; a blocked preflight must not create a fiscal document. */
export type FiscalPreflightBlocker =
  | "INVALID_SOURCE" | "ORDER_NOT_CONFIRMED" | "ORDER_VERSION_CHANGED"
  | "SOURCE_IDENTITY_MISMATCH" | "COMMERCIAL_EVIDENCE_MISMATCH" | "SKU_PROFILE_INVALID"
  | "SKU_PROFILE_MISSING" | "BUYER_IDENTITY_MISSING";

/** Immutable validated fiscal-document input candidate. */
export interface FiscalSourceCandidate {
  readonly orderId: string;
  readonly orderVersion: number;
  readonly accountScope: string;
  readonly buyerAccountId: string;
  readonly issuerCui: string;
  readonly currency: "RON" | "EUR";
  readonly buyer: FiscalBuyerProfile;
  readonly netAmountMinor: number;
  readonly vatAmountMinor: number;
  readonly grossAmountMinor: number;
  readonly lines: readonly {
    readonly lineId: string;
    readonly skuId: string;
    readonly quantity: number;
    readonly unitNetAmountMinor: number;
    readonly vatRateBasisPoints: number;
    readonly taxProfileVersion: number;
  }[];
}

/** Unforgeable-by-convention eligibility verdict, never a provider receipt. */
export type FiscalPreflightResult =
  | { readonly status: "blocked"; readonly reason: FiscalPreflightBlocker }
  | { readonly status: "candidate_only"; readonly candidate: FiscalSourceCandidate;
      readonly fingerprint: string };

const simpleId = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z0-9._:@-]{1,128}$/.test(value);

/** Accept bounded plain data, never execute getters or proxy traps. */
function copySourceData(value: unknown): FiscalSourceEvidence | null {
  let remaining = 4096;
  function copy(raw: unknown, depth: number): unknown {
    if (--remaining < 0 || depth > 6) throw Error("Invalid source data");
    if (raw === null || raw === undefined || typeof raw === "boolean" ||
        typeof raw === "number") return raw;
    if (typeof raw === "string" && raw.length <= 4096) return raw;
    if (typeof raw !== "object" || types.isProxy(raw)) throw Error("Invalid source data");
    const array = Array.isArray(raw);
    const prototype = Object.getPrototypeOf(raw);
    if (array ? prototype !== Array.prototype : prototype !== Object.prototype && prototype !== null)
      throw Error("Invalid source prototype");
    const descriptors = Object.getOwnPropertyDescriptors(raw);
    const keys = Reflect.ownKeys(descriptors);
    if (array) {
      const length = descriptors.length?.value;
      if (!Number.isSafeInteger(length) || length < 0 || length > 128 || keys.length !== length + 1)
        throw Error("Invalid source array");
      const result: unknown[] = [];
      for (let i=0; i<length; i++) {
        const d=descriptors[String(i)];
        if (!d || !d.enumerable || !Object.hasOwn(d,"value")) throw Error("Invalid source array entry");
        result.push(copy(d.value,depth+1));
      }
      return result;
    }
    if (keys.length > 32) throw Error("Invalid source record");
    const result: Record<string,unknown> = Object.create(null);
    for (const key of keys) {
      if (typeof key !== "string" || key.length > 128 ||
          key === "__proto__" || key === "constructor" || key === "prototype")
        throw Error("Invalid source field");
      const d=descriptors[key];
      if (!d || !d.enumerable || !Object.hasOwn(d,"value")) throw Error("Invalid source field");
      result[key]=copy(d.value,depth+1);
    }
    return result;
  }
  try {
    const result=copy(value,0);
    return result && typeof result === "object" && !Array.isArray(result) ? result as FiscalSourceEvidence : null;
  } catch { return null; }
}
const integer = (n: number) => Number.isSafeInteger(n) && n >= 0;
const positive = (n: number) => Number.isSafeInteger(n) && n > 0;
const blocked = (reason: FiscalPreflightBlocker): FiscalPreflightResult => ({ status: "blocked", reason });

/**
 * Converts pricing and approved VAT evidence to an immutable fiscal candidate.
 * Exact order version, line identity and gross total are required.
 */
export function prepareFiscalSourceCandidate(raw: FiscalSourceEvidence): FiscalPreflightResult {
  const value=copySourceData(raw);
  if (!value) return blocked("INVALID_SOURCE");
  const {order,pricing,buyer,buyerBinding,taxProfiles}=value;
  if (!order || !pricing || !Array.isArray(order.lines) || !Array.isArray(pricing.lines) ||
      !Array.isArray(taxProfiles) || !simpleId(order.orderId) ||
      !simpleId(order.accountScope) || !simpleId(order.buyerAccountId) || !positive(order.version) ||
      typeof value.issuerCui !== "string" || !normalizeCui(value.issuerCui) ||
      order.lines.length === 0 || order.lines.length > 128 ||
      pricing.lines.length !== order.lines.length || taxProfiles.length > 128 ||
      (pricing.currency !== "RON" && pricing.currency !== "EUR")) return blocked("INVALID_SOURCE");
  if (order.status !== "confirmed") return blocked("ORDER_NOT_CONFIRMED");
  if (pricing.orderId !== order.orderId || pricing.orderVersion !== order.version) {
    return blocked("ORDER_VERSION_CHANGED");
  }
  if (!simpleId(pricing.accountScope) || pricing.accountScope !== order.accountScope ||
      !buyerBinding || !simpleId(buyerBinding.accountScope) || !simpleId(buyerBinding.buyerAccountId) ||
      buyerBinding.accountScope !== order.accountScope || buyerBinding.buyerAccountId !== order.buyerAccountId ||
      buyerBinding.orderId !== order.orderId || buyerBinding.orderVersion !== order.version) {
    return blocked("SOURCE_IDENTITY_MISMATCH");
  }
  const validatedBuyer = buyer ? validateFiscalBuyer(buyer) : null;
  if (!validatedBuyer || validatedBuyer.kind !== "valid") {
    return blocked("BUYER_IDENTITY_MISSING");
  }
  if (!integer(pricing.grossTotalMinor) || pricing.grossTotalMinor <= 0) {
    return blocked("COMMERCIAL_EVIDENCE_MISMATCH");
  }
  const priced = new Map<string,FiscalPriceLine>();
  for (const line of pricing.lines) {
    if (!line || typeof line !== "object" || !simpleId(line.lineId) || !simpleId(line.skuId) ||
        priced.has(line.lineId) || !positive(line.quantity) ||
        !integer(line.unitPriceMinor) || !integer(line.lineGrossMinor)) {
      return blocked("COMMERCIAL_EVIDENCE_MISMATCH");
    }
    priced.set(line.lineId,line);
  }
  const profiles = new Map<string,ApprovedFiscalTaxProfile>();
  for (const profile of taxProfiles) {
    if (!profile || typeof profile !== "object" || !simpleId(profile.skuId) || profiles.has(profile.skuId) ||
        !positive(profile.version) || profile.approved !== true ||
        !integer(profile.vatRateBasisPoints) || profile.vatRateBasisPoints > 10_000 ||
        typeof profile.priceIncludesVat !== "boolean") {
      return blocked("SKU_PROFILE_INVALID");
    }
    profiles.set(profile.skuId,profile);
  }
  let netTotal = 0n;
  let vatTotal = 0n;
  let grossTotal = 0n;
  const seen = new Set<string>();
  const output: FiscalSourceCandidate["lines"][number][] = [];
  if (order.lines.some(line=>!line || typeof line !== "object" || !simpleId(line.lineId))) return blocked("COMMERCIAL_EVIDENCE_MISMATCH");
  const orderLines = [...order.lines].sort((a,b)=>a.lineId < b.lineId ? -1 : a.lineId > b.lineId ? 1 : 0);
  for (const line of orderLines) {
    if (!simpleId(line.lineId) || !simpleId(line.skuId) ||
        seen.has(line.lineId) || !positive(line.quantity) ||
        (line.kind !== "paid" && line.kind !== "promotional_free")) {
      return blocked("COMMERCIAL_EVIDENCE_MISMATCH");
    }
    seen.add(line.lineId);
    const price = priced.get(line.lineId);
    if (!price || price.skuId !== line.skuId ||
        price.quantity !== line.quantity || price.kind !== line.kind ||
        (line.kind === "paid" && price.unitPriceMinor <= 0) ||
        (line.kind === "promotional_free" && price.unitPriceMinor !== 0)) {
      return blocked("COMMERCIAL_EVIDENCE_MISMATCH");
    }
    const profile = profiles.get(line.skuId);
    if (!profile) return blocked("SKU_PROFILE_MISSING");
    const vat = profile.vatRateBasisPoints;
    // Inclusive per-unit prices are only accepted when the net/VAT split
    // round-trips EXACTLY to the committed gross minor-unit amount.
    const netUnit = profile.priceIncludesVat
      ? Number((BigInt(price.unitPriceMinor)*10000n+BigInt(10000+vat)/2n)/BigInt(10000+vat))
      : price.unitPriceMinor;
    if (!integer(netUnit)) return blocked("COMMERCIAL_EVIDENCE_MISMATCH");
    const net = BigInt(netUnit) * BigInt(line.quantity);
    if (net > BigInt(Number.MAX_SAFE_INTEGER)) return blocked("COMMERCIAL_EVIDENCE_MISMATCH");
    const tax = (net*BigInt(vat)+5000n)/10000n;
    const gross = net + tax;
    if (gross !== BigInt(price.lineGrossMinor) ||
        gross > BigInt(Number.MAX_SAFE_INTEGER)) return blocked("COMMERCIAL_EVIDENCE_MISMATCH");
    netTotal += net;
    vatTotal += tax;
    grossTotal += gross;
    if (grossTotal > BigInt(Number.MAX_SAFE_INTEGER)) return blocked("COMMERCIAL_EVIDENCE_MISMATCH");
    output.push({lineId:line.lineId,skuId:line.skuId,quantity:line.quantity,
      unitNetAmountMinor:netUnit,vatRateBasisPoints:vat,taxProfileVersion:profile.version});
  }
  if (seen.size !== priced.size || profiles.size !== new Set(order.lines.map(line=>line.skuId)).size ||
      grossTotal !== BigInt(pricing.grossTotalMinor) ||
      netTotal > BigInt(Number.MAX_SAFE_INTEGER) || vatTotal > BigInt(Number.MAX_SAFE_INTEGER)) {
    return blocked("COMMERCIAL_EVIDENCE_MISMATCH");
  }
  const candidate: FiscalSourceCandidate = Object.freeze({
    orderId:order.orderId,orderVersion:order.version,accountScope:order.accountScope,buyerAccountId:order.buyerAccountId,
    issuerCui:normalizeCui(value.issuerCui)!,currency:pricing.currency,buyer:Object.freeze({...validatedBuyer.profile}),
    netAmountMinor:Number(netTotal),vatAmountMinor:Number(vatTotal),
    grossAmountMinor:Number(grossTotal),lines:Object.freeze(output.map(line=>Object.freeze(line))),
  });
  const fingerprint=createHash("sha256")
    .update(JSON.stringify(["fiscal-preflight:v2",candidate])).digest("hex");
  return {status:"candidate_only",candidate,fingerprint};
}
