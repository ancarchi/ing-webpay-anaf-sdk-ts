/**
 * @file Durable, authorization-gated refund workflow independent of payment gateways.
 * @remarks ING's documented administrative refund action is NOT assumed to have
 * a usable merchant API. A transport must be provided only where supported
 * and enabled by the merchant's bank contract.
 */

import { types } from "node:util";
function ownRecord(value:unknown):Record<string,unknown>|null {
  if(!value||typeof value!=="object"||Array.isArray(value)||types.isProxy(value))return null;
  const proto=Object.getPrototypeOf(value);
  if(proto!==Object.prototype&&proto!==null)return null;
  const descriptors=Object.getOwnPropertyDescriptors(value),keys=Reflect.ownKeys(descriptors);
  if(keys.some(k=>typeof k!=="string"||!descriptors[k].enumerable||!Object.hasOwn(descriptors[k],"value")))return null;
  return Object.fromEntries(keys.map(k=>[k,descriptors[k as string].value]));
}

/** A validated, approved refund tied to the original paid order. */
export interface RefundRequest {
  readonly refundId: string;
  readonly providerOrderId: string;
  readonly amountMinor: number;
  readonly currency: "RON" | "EUR";
  readonly reason: string;
}

/** A durable, conditional refund reservation and evidence ledger. */
export interface RefundStore {
  /** Atomically enforce amount <= captured minus refunds and pending reservations. */
  reserve(input: RefundRequest): Promise<
    | { kind: "reserved" }
    | { kind: "existing"; state: "processing" | "succeeded" | "manual_review" }
  >;
  /** Persist an irreversible execution marker before sending to the provider. */
  markExecuting(refundId: string): Promise<boolean>;
  markSucceeded(refundId: string, externalReference: string): Promise<boolean>;
  markReview(refundId: string, reason: string): Promise<void>;
}

/** Provider transport valid only if explicitly supported by the merchant contract.
 * confirmedReference MUST attest completed refund, not merely acceptance.
 * For acceptance-only transports use IngRefundSettlement instead.
 */
export interface AuthorizedRefundTransport {
  refund(input: RefundRequest): Promise<{ confirmedReference: string }>;
}

/** A refund action never claims success before durable provider evidence. */
export type RefundOutcome =
  | { kind: "succeeded" }
  | { kind: "already_recorded" }
  | { kind: "manual_review" }
  | { kind: "not_authorized" };

/**
 * Executes a bank refund after explicit caller authorization and an ACID reservation.
 *
 * @param input - Immutable paid-order and refund identity.
 * @param ports - Authorization, ACID store and authorized provider transport.
 * @returns Success only when the provider receipt is durably recorded.
 */
export async function executeAuthorizedRefund(
  input: RefundRequest,
  ports: {
    authorize: (request: RefundRequest) => Promise<boolean>;
    store: RefundStore;
    transport: AuthorizedRefundTransport;
  },
): Promise<RefundOutcome> {
  // Capture ordinary own data once before any authorization or asynchronous port.
  if (!input || typeof input !== "object" || Array.isArray(input) || types.isProxy(input))
    throw new Error("Invalid refund request");
  const proto = Object.getPrototypeOf(input);
  const fields = ["refundId", "providerOrderId", "amountMinor", "currency", "reason"] as const;
  const descriptors = Object.getOwnPropertyDescriptors(input);
  if ((proto !== Object.prototype && proto !== null) ||
      fields.some(key => !descriptors[key]?.enumerable || !Object.hasOwn(descriptors[key], "value")))
    throw new Error("Invalid refund request");
  input = Object.freeze(Object.fromEntries(fields.map(key => [key, descriptors[key].value]))) as unknown as RefundRequest;
  if (typeof input.refundId !== "string" || input.refundId.length<1||input.refundId.length>128||/[^A-Za-z0-9._:-]/.test(input.refundId) ||
      typeof input.providerOrderId !== "string" || input.providerOrderId.length<1||input.providerOrderId.length>128||/[^A-Za-z0-9._-]/.test(input.providerOrderId) ||
      !Number.isSafeInteger(input.amountMinor) || input.amountMinor <= 0 ||
      (input.currency !== "RON" && input.currency !== "EUR") ||
      typeof input.reason !== "string" || !input.reason.trim() || input.reason.length > 256 || /[\x00-\x1f\x7f]/.test(input.reason)) throw new Error("Invalid refund request");
  const {authorize,store,transport}=ports;
  if (await authorize(input) !== true) return { kind: "not_authorized" };
  let reservation: Record<string,unknown>|null;
  try { reservation = ownRecord(await store.reserve(input)); } catch { return { kind: "manual_review" }; }
  if (reservation?.kind === "existing") return { kind: "already_recorded" };
  if (reservation?.kind !== "reserved") return { kind: "manual_review" };
  try {
    if (await store.markExecuting(input.refundId) !== true) return { kind: "manual_review" };
  } catch { return { kind: "manual_review" }; }
  try {
    const receipt = ownRecord(await transport.refund(input));
    const reference=receipt?.confirmedReference;
    if (typeof reference !== "string" ||
        reference.length<1||reference.length>128||/[^A-Za-z0-9._:-]/.test(reference) ||
        await store.markSucceeded(input.refundId, reference) !== true) {
      try { await store.markReview(input.refundId, "refund_receipt_uncommitted"); }
      catch { /* Durable execution marker remains; never repeat the refund. */ }
      return { kind: "manual_review" };
    }
    return { kind: "succeeded" };
  } catch {
    try { await store.markReview(input.refundId, "refund_outcome_unknown"); }
    catch { /* Durable execution marker remains; never repeat the refund. */ }
    return { kind: "manual_review" };
  }
}
