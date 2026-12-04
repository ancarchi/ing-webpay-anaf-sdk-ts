/**
 * @file Exactly-one recurring renewal claim per subscription billing period.
 * @remarks Cross-worker correctness requires a durable atomic unique constraint
 * on (accountScope, subscriptionId, periodStart, periodEnd). A process-local
 * mutex or in-memory cache is NOT an acceptable implementation of this port.
 */
import { createHash } from "node:crypto";

/** Immutable economic commitment of one subscription renewal. */
export interface RenewalPeriod {
  readonly accountScope: string;
  readonly subscriptionId: string;
  readonly periodStart: string;
  readonly periodEnd: string;
  readonly amountMinor: number;
  readonly currency: "RON" | "EUR";
  readonly consentVersion: string;
}

/** Durable reservation; only a newly claimed period can initiate a bank debit. */
export interface RenewalPeriodClaim {
  readonly reservationId: string;
  readonly fingerprint: string;
  readonly status: "reserved" | "provider_pending" | "settled" | "manual_review";
}

/**
 * Store MUST atomically validate live subscription, verified consent,
 * binding availability, cancellation and the unique billing-period key.
 * Returning an existing reservation for conflicting economics is not valid.
 */
export interface RenewalPeriodStore {
  claim(input: RenewalPeriod & { readonly fingerprint: string }): Promise<
    | { readonly kind: "claimed"; readonly reservation: RenewalPeriodClaim }
    | { readonly kind: "existing"; readonly reservation: RenewalPeriodClaim }
    | { readonly kind: "ineligible"; readonly reason: string }
  >;
  markUnknown(reservationId: string, reason: string): Promise<void>;
}

/** Explicit one-period reservation result, before any bank operation. */
export type RenewalPeriodResult =
  | { readonly kind: "claimed"; readonly reservationId: string; readonly fingerprint: string }
  | { readonly kind: "existing"; readonly status: RenewalPeriodClaim["status"]; readonly reservationId: string }
  | { readonly kind: "ineligible"; readonly reason: string }
  | { readonly kind: "manual_review" };

/** Determines a durable request fingerprint using canonical typed fields. */
export function renewalPeriodFingerprint(input: RenewalPeriod): string {
  if (!/^[A-Za-z0-9._:@-]{1,128}$/.test(input.accountScope) ||
      !/^[A-Za-z0-9._:@-]{1,128}$/.test(input.subscriptionId) ||
      !/^[A-Za-z0-9._:@-]{1,128}$/.test(input.consentVersion) ||
      !Number.isSafeInteger(input.amountMinor) || input.amountMinor <= 0 ||
      (input.currency !== "RON" && input.currency !== "EUR") ||
      !/^\d{4}-\d{2}-\d{2}$/.test(input.periodStart) ||
      !/^\d{4}-\d{2}-\d{2}$/.test(input.periodEnd) ||
      !Number.isFinite(Date.parse(input.periodStart + "T00:00:00Z")) ||
      !Number.isFinite(Date.parse(input.periodEnd + "T00:00:00Z")) ||
      new Date(input.periodStart + "T00:00:00Z").toISOString().slice(0, 10) !== input.periodStart ||
      new Date(input.periodEnd + "T00:00:00Z").toISOString().slice(0, 10) !== input.periodEnd ||
      input.periodEnd <= input.periodStart) throw new Error("Invalid renewal-period commitment");
  return createHash("sha256")
    .update(JSON.stringify(["recurring-renewal:v1", input.accountScope, input.subscriptionId,
      input.periodStart, input.periodEnd, input.amountMinor, input.currency, input.consentVersion]))
    .digest("hex");
}

/**
 * Claims exactly one billing period. An already claimed period is returned
 * without authorizing another provider POST. The caller must act only on
 * kind="claimed" and leave unknown provider outcomes in manual review.
 */
export async function reserveRecurringPeriod(
  store: RenewalPeriodStore,
  input: RenewalPeriod,
): Promise<RenewalPeriodResult> {
  const fingerprint = renewalPeriodFingerprint(input);
  const result = await store.claim({ ...input, fingerprint });
  if (result.kind === "ineligible") return { kind: "ineligible", reason: result.reason };
  if (result.kind !== "claimed" && result.kind !== "existing") return { kind: "manual_review" };
  const rec = result.reservation;
  if (!rec || typeof rec.reservationId !== "string" ||
      !/^[A-Za-z0-9._:@-]{1,128}$/.test(rec.reservationId) ||
      !["reserved", "provider_pending", "settled", "manual_review"].includes(rec.status)) {
    return { kind: "manual_review" };
  }
  if (!rec.reservationId || rec.fingerprint !== fingerprint) {
    // Never reuse a period reservation for different prices, recipients or consent.
    if (rec.reservationId) {
      await store.markUnknown(rec.reservationId, "renewal_economic_commitment_mismatch");
    }
    return { kind: "manual_review" };
  }
  if (result.kind === "existing") {
    return { kind: "existing", reservationId: rec.reservationId, status: rec.status };
  }
  if (rec.status !== "reserved") {
    await store.markUnknown(rec.reservationId, "invalid_new_renewal_claim_state");
    return { kind: "manual_review" };
  }
  return { kind: "claimed", reservationId: rec.reservationId, fingerprint };
}
