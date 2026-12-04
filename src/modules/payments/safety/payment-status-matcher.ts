/**
 * @file Public payment safety SDK module.
 * @remarks Keep provider credentials and customer records out of source control.
 * Bank or fiscal transport timeouts are indeterminate outcomes that require reconciliation.
 */

/**
 * Public ExpectedPaymentStatus contract for payment safety.
 */
export type ExpectedPaymentStatus = {
  externalOrderId: string;
  amountMinor: number;
  currency: "RON" | "EUR";
};

/**
 * Public ProviderPaymentObservation contract for payment safety.
 */
export type ProviderPaymentObservation = {
  provider: "ing_webpay";
  requestedExternalOrderId: string;
  providerOrderNumber: string;
  providerStatus: 2;
  amountMinor: number;
  depositedAmountMinor: number;
  currency: "RON" | "EUR";
};

/**
 * Public PaymentStatusMatchResult contract for payment safety.
 */
export type PaymentStatusMatchResult =
  | { status: "matched_success"; observation: ProviderPaymentObservation }
  | { status: "pending"; providerStatus: 0 | 1 | 5 }
  | { status: "not_paid"; providerStatus: 3 | 4 | 6 }
  | { status: "provider_error"; errorCode: number }
  | { status: "mismatch"; reason: "amount" | "deposit_amount" | "currency" }
  | { status: "invalid_response" }
  | { status: "invalid_expected_payment" };

/**
 * Protocol for matching an expected payment with a raw provider observation.
 */
export interface PaymentStatusMatcher {
  match(input: { expected: ExpectedPaymentStatus; response: unknown }): PaymentStatusMatchResult;
}
