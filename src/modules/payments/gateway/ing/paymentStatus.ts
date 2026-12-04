/**
 * @file Public ING WebPay SDK module.
 * @remarks Keep provider credentials and customer records out of source control.
 * Bank or fiscal transport timeouts are indeterminate outcomes that require reconciliation.
 */

/**
 * Human-readable labels for documented ING status codes.
 */
export const ORDER_STATUS_LABELS: Readonly<Record<number, string>> = {
  0: "Registered but unpaid",
  1: "Preauthorized",
  2: "Authorized",
  3: "Cancelled",
  4: "Reversed",
  5: "Authentication in progress",
  6: "Rejected",
};

/**
 * The ING WebPay status code for an authorized transaction.
 */
export const PAID_ORDER_STATUS = 2;

/**
 * The conservative authorization decision returned by the status helper.
 */
export type PaymentVerdict = "paid" | "unpaid";

/**
 * Returns paid only for the explicitly recognized authorized status.
 * @returns A verified or normalized value, or a typed outcome to be handled by the caller.
 */
export function paymentVerdict(orderStatus: unknown): PaymentVerdict {
  const value = typeof orderStatus === "number" ? orderStatus : typeof orderStatus === "string" && /^[0-6]$/.test(orderStatus) ? Number(orderStatus) : NaN;
  return value === PAID_ORDER_STATUS ? "paid" : "unpaid";
}

/**
 * Formats a bank status for presentation; unknown values remain unknown.
 * @returns A verified or normalized value, or a typed outcome to be handled by the caller.
 */
export function orderStatusLabel(orderStatus: unknown): string {
  const value = typeof orderStatus === "number" ? orderStatus : typeof orderStatus === "string" && /^[0-6]$/.test(orderStatus) ? Number(orderStatus) : NaN;
  return ORDER_STATUS_LABELS[value] ?? "Unknown";
}

/**
 * A three-way result for downstream reconciliation and polling.
 */
export type PaymentOutcome = "paid" | "failed" | "pending";

const FAILED_STATUSES = new Set([3, 4, 6]);

/**
 * Classifies a bank order status as paid, failed or pending.
 * @returns A verified or normalized value, or a typed outcome to be handled by the caller.
 */
export function classifyPaymentOutcome(orderStatus: unknown): PaymentOutcome {
  const value = typeof orderStatus === "number" ? orderStatus : typeof orderStatus === "string" && /^[0-6]$/.test(orderStatus) ? Number(orderStatus) : NaN;
  if (value === PAID_ORDER_STATUS) return "paid";
  if (FAILED_STATUSES.has(value)) return "failed";
  return "pending";
}
