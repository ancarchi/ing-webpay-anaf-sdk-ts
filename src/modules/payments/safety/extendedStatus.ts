/**
 * @file Strict extended-status matcher for ING WebPay.
 * @remarks The extended API has a different schema from getOrderStatus.do.
 * Missing deposit evidence or wrong merchant binding MUST NOT authorize fulfillment.
 */
import type { OrderStatus } from "../gateway/ing/ingClient";

/** Merchant-bound immutable payment facts captured before bank registration. */
export interface ExpectedExtendedPayment {
  readonly orderNumber: string;
  readonly amountMinor: number;
  readonly currency: "RON" | "EUR";
  readonly bindingId?: string;
  readonly recurrenceId?: string;
  readonly clientId?: string;
}
/** A provider-evidence decision; no other outcome authorizes fulfillment. */
export type ExtendedPaymentVerification =
  | { readonly kind: "verified" }
  | { readonly kind: "review_required"; readonly reason: string };

/**
 * Verifies economic facts from an authenticated server-to-bank extended status read.
 *
 * @param response - Result from an authenticated getOrderStatusExtended.do request.
 * @param expected - Original immutable merchant order and recurring binding (if any).
 * @returns A verified match only when authorization AND deposit evidence are complete.
 */
export function verifyExtendedPaymentStatus(
  response: OrderStatus,
  expected: ExpectedExtendedPayment,
): ExtendedPaymentVerification {
  if (!response || !expected || (expected.currency !== "RON" && expected.currency !== "EUR")) return {kind:"review_required",reason:"invalid_evidence"};
  if (typeof expected.orderNumber !== "string" || !/^[A-Za-z0-9._:-]{1,128}$/.test(expected.orderNumber)) return {kind:"review_required",reason:"order_mismatch"};
  for (const field of ["bindingId","recurrenceId","clientId"] as const) {
    const value=expected[field];
    if (value !== undefined && (typeof value !== "string" || !/^[A-Za-z0-9._:-]{1,128}$/.test(value))) return {kind:"review_required",reason:"invalid_evidence"};
  }
  if (response.orderStatus !== 2) return { kind: "review_required", reason: "not_authorized" };
  if (!expected.orderNumber || response.orderNumber !== expected.orderNumber) return { kind: "review_required", reason: "order_mismatch" };
  if (!Number.isSafeInteger(expected.amountMinor) || expected.amountMinor <= 0 ||
    response.amountMinor !== expected.amountMinor) return { kind: "review_required", reason: "amount_mismatch" };
  if (response.currency !== expected.currency) return { kind: "review_required", reason: "currency_mismatch" };
  if (response.depositAmountMinor !== expected.amountMinor) return { kind: "review_required", reason: "deposit_unverified" };
  if (expected.bindingId && response.bindingId !== expected.bindingId) return { kind: "review_required", reason: "binding_mismatch" };
  if (expected.recurrenceId && response.recurrenceId !== expected.recurrenceId) return { kind: "review_required", reason: "recurrence_mismatch" };
  if (expected.clientId && response.clientId !== expected.clientId) return { kind: "review_required", reason: "customer_mismatch" };
  return { kind: "verified" };
}
