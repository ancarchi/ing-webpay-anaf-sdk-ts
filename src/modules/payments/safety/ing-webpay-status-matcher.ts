/**
 * @file Public payment safety SDK module.
 * @remarks Keep provider credentials and customer records out of source control.
 * Bank or fiscal transport timeouts are indeterminate outcomes that require reconciliation.
 */

import { types } from "node:util";
import type {
  ExpectedPaymentStatus,
  PaymentStatusMatcher,
  PaymentStatusMatchResult,
} from "./payment-status-matcher";

const ISO_4217_NUMERIC = { RON: 946, EUR: 978 } as const;
const ING_AUTHORIZED_STATUS = 2;
const ING_PENDING_STATUSES = new Set([0, 1, 5]);
const ING_NOT_PAID_STATUSES = new Set([3, 4, 6]);

function ownDataRecord(value: unknown): Record<string, unknown> | null {
  if (value === null || typeof value !== "object" || types.isProxy(value) || Array.isArray(value))
    return null;
  try {
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) return null;
    const descriptors = Object.getOwnPropertyDescriptors(value);
    const data: Record<string, unknown> = Object.create(null);
    for (const key of Reflect.ownKeys(descriptors)) {
      if (typeof key !== "string") return null;
      const descriptor = descriptors[key];
      if (!descriptor?.enumerable || !("value" in descriptor)) return null;
      data[key] = descriptor.value;
    }
    return data;
  } catch {
    return null;
  }
}

const isExpectedExternalOrderId = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value);

const isExpectedPayment = (value: unknown): value is ExpectedPaymentStatus => {
  const data = ownDataRecord(value);
  if (!data) return false;
  return (
    isExpectedExternalOrderId(data.externalOrderId) &&
    Number.isSafeInteger(data.amountMinor) &&
    (data.amountMinor as number) > 0 &&
    (data.currency === "RON" || data.currency === "EUR")
  );
};

const parseSafeNonNegativeInteger = (value: unknown): number | null => {
  if (typeof value === "number") {
    return Number.isSafeInteger(value) && value >= 0 ? value : null;
  }
  if (typeof value !== "string" || !/^\d+$/.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : null;
};

const isProviderOrderNumber = (value: unknown): value is string => {
  if (typeof value !== "string" || value.length < 1 || value.length > 32) return false;
  for (const character of value) {
    const codePoint = character.charCodeAt(0);
    if (codePoint < 32 || codePoint === 127) return false;
  }
  return true;
};

/**
 * Strictly compares expected monetary facts to authenticated basic status responses.
 * @returns A verified or normalized value, or a typed outcome to be handled by the caller.
 */
export function createIngWebPayStatusMatcher(): PaymentStatusMatcher {
  return {
    match(input): PaymentStatusMatchResult {
      const envelope = ownDataRecord(input);
      if (!envelope) return { status: "invalid_response" };
      const expected = ownDataRecord(envelope.expected);
      if (!isExpectedPayment(expected)) {
        return { status: "invalid_expected_payment" };
      }
      const response = ownDataRecord(envelope.response);
      if (!response) return { status: "invalid_response" };

      const errorCode = parseSafeNonNegativeInteger(response.ErrorCode);
      if (errorCode === null) return { status: "invalid_response" };
      if (errorCode !== 0) return { status: "provider_error", errorCode };

      const providerStatus = parseSafeNonNegativeInteger(response.OrderStatus);
      const amountMinor = parseSafeNonNegativeInteger(response.Amount);
      const depositedAmountMinor = parseSafeNonNegativeInteger(response.depositAmount);
      const currency = parseSafeNonNegativeInteger(response.currency);

      if (
        providerStatus === null ||
        providerStatus > 6 ||
        amountMinor === null ||
        amountMinor <= 0 ||
        depositedAmountMinor === null ||
        currency === null
      ) {
        return { status: "invalid_response" };
      }

      if (currency !== ISO_4217_NUMERIC[expected.currency as "RON" | "EUR"]) {
        return { status: "mismatch", reason: "currency" };
      }
      if (amountMinor !== expected.amountMinor) {
        return { status: "mismatch", reason: "amount" };
      }

      if (ING_PENDING_STATUSES.has(providerStatus)) {
        return {
          status: "pending",
          providerStatus: providerStatus as 0 | 1 | 5,
        };
      }
      if (ING_NOT_PAID_STATUSES.has(providerStatus)) {
        return {
          status: "not_paid",
          providerStatus: providerStatus as 3 | 4 | 6,
        };
      }
      if (providerStatus !== ING_AUTHORIZED_STATUS) {
        return { status: "invalid_response" };
      }
      if (depositedAmountMinor !== expected.amountMinor) {
        return { status: "mismatch", reason: "deposit_amount" };
      }
      if (!isProviderOrderNumber(response.OrderNumber)) {
        return { status: "invalid_response" };
      }

      return {
        status: "matched_success",
        observation: {
          provider: "ing_webpay",
          requestedExternalOrderId: expected.externalOrderId,
          providerOrderNumber: response.OrderNumber,
          providerStatus: ING_AUTHORIZED_STATUS,
          amountMinor,
          depositedAmountMinor,
          currency: expected.currency as "RON" | "EUR",
        },
      };
    },
  };
}
