/**
 * @file Durable recurring-charge worker for ING WebPay card bindings.
 * @remarks Merchant consent, cancellation, bank evidence, due-job claiming,
 * lease ownership and exactly-once recording are caller-enforced ACID ports.
 */
import { types } from "node:util";
import type { OrderStatus } from "../gateway/ing/ingClient";
import { verifyExtendedPaymentStatus } from "./extendedStatus";

/** Immutable payment record with its consent and economic identity. */
export interface RecurringCharge {
  readonly chargeId: string;
  readonly agreementId: string;
  readonly status: "reserved" | "provider_pending";
  readonly providerOrderNumber: string;
  readonly providerOrderId: string | null;
  readonly bindingId: string;
  readonly recurrenceId: string;
  readonly amountMinor: number;
  readonly currency: "RON" | "EUR";
  readonly consentVersion: string;
}

/** Store claims must be exclusive across concurrent workers and database processes. */
export interface RecurringChargeStore {
  claimDue(input: { now: Date; maxCount: number; holder: string; leaseExpiresAt: Date }): Promise<readonly RecurringCharge[]>;
  /** Atomically verify the live lease owner, consent, cancellation and economics, then
   * persist a one-use call-start marker before returning true. An unresolved marker
   * MUST NOT be reclaimed as reserved after lease expiration or worker crash. */
  mayCharge(chargeId: string, consentVersion: string, holder: string): Promise<boolean>;
  /** Conditionally attach providerOrderId and bind the attempt to the same charge. */
  recordProviderPending(chargeId: string, providerOrderId: string, checkAfter: Date, holder: string): Promise<boolean>;
  /** Only a verified authenticated bank status may settle a charge. */
  recordPaid(chargeId: string, providerOrderId: string, holder: string): Promise<boolean>;
  scheduleStatusCheck(chargeId: string, checkAfter: Date, reason: string, holder: string): Promise<void>;
  requireManualReview(chargeId: string, reason: string, holder: string): Promise<void>;
}

/** Authenticated bank transport, separate from encrypted credential storage. */
export interface RecurringChargeTransport {
  createCharge(input: {
    orderNumber: string; amountMinor: number; currency: "RON" | "EUR";
    bindingId: string; recurrenceId: string; reconciliationId: string;
  }): Promise<{ orderId: string }>;
  getStatus(orderId: string): Promise<OrderStatus>;
}

/**
 * Executes one bounded, write-ahead recurring-charge batch.
 * @remarks No unknown provider outcome is retried automatically. A status
 * read may be repeated because it is side-effect-free.
 */
export async function processRecurringChargeBatch(
  input: {
    store: RecurringChargeStore;
    transport: RecurringChargeTransport;
    now: Date;
    holder: string;
    maxCount?: number;
  },
): Promise<{ claimed: number; processed: number; reviewRequired: number }> {
  const maxCount = input.maxCount ?? 20;
  const id=(value:unknown):value is string=>typeof value==="string"&&/^[A-Za-z0-9._:-]{1,128}$/.test(value);
  if (!Number.isSafeInteger(maxCount) || maxCount < 1 || maxCount > 50 ||
      !id(input.holder) ||
      !(input.now instanceof Date) || !Number.isFinite(input.now.getTime())) {
    throw new Error("Invalid recurring-charge worker options");
  }
  const jobs = await input.store.claimDue({
    now: input.now, maxCount, holder: input.holder,
    leaseExpiresAt: new Date(input.now.getTime() + 5 * 60_000),
  });
  if (!Array.isArray(jobs) || jobs.length > maxCount || jobs.some(job=>!job || !id(job.chargeId)) || new Set(jobs.map(job=>job.chargeId)).size !== jobs.length) throw new Error("Invalid recurring claim batch");
  const snapshot=jobs.map(job=>Object.freeze({...job}));
  let reviews = 0;
  const review = async (job: RecurringCharge, reason: string) => {
    reviews++;
    await input.store.requireManualReview(job.chargeId, reason, input.holder);
  };
  for (const job of snapshot) {
    if (!id(job.chargeId) || !id(job.agreementId) || !id(job.consentVersion) ||
        (job.status !== "reserved" && job.status !== "provider_pending") ||
        (job.currency !== "RON" && job.currency !== "EUR") ||
        (job.status === "reserved" && job.providerOrderId !== null) ||
        !id(job.bindingId) || !id(job.recurrenceId) || !Number.isSafeInteger(job.amountMinor) ||
        job.amountMinor <= 0 || !id(job.providerOrderNumber)) {
      await review(job, "invalid_charge_binding");
      continue;
    }
    if (job.status === "reserved") {
      // This guard must be transactionally consistent with a cancellation request.
      if (await input.store.mayCharge(job.chargeId, job.consentVersion, input.holder) !== true) {
        await review(job, "consent_or_cancellation_blocked");
        continue;
      }
      try {
        const response = await input.transport.createCharge({
          orderNumber: job.providerOrderNumber,
          amountMinor: job.amountMinor,
          currency: job.currency,
          bindingId: job.bindingId,
          recurrenceId: job.recurrenceId,
          reconciliationId: job.chargeId,
        });
        const orderId = types.isProxy(response) ? undefined : Object.getOwnPropertyDescriptor(response ?? {}, "orderId")?.value;
        if (!response || typeof orderId !== "string" || !/^[A-Za-z0-9._-]{1,128}$/.test(orderId) ||
          await input.store.recordProviderPending(
            job.chargeId, orderId, new Date(input.now.getTime() + 60_000), input.holder) !== true) {
          await review(job, "provider_charge_outcome_uncommitted");
        }
      } catch {
        await review(job, "provider_charge_outcome_unknown");
      }
      continue;
    }
    if (!id(job.providerOrderId)) {
      await review(job, "missing_provider_order_id");
      continue;
    }
    try {
      const status = await input.transport.getStatus(job.providerOrderId);
      const verdict = verifyExtendedPaymentStatus(status, {
        orderNumber: job.providerOrderNumber, amountMinor: job.amountMinor,
        currency: job.currency, bindingId: job.bindingId, recurrenceId: job.recurrenceId,
      });
      if (verdict.kind === "verified") {
        if (await input.store.recordPaid(job.chargeId,job.providerOrderId,input.holder) !== true) await review(job, "settlement_commit_not_confirmed");
      } else if (status.orderStatus === 0 || status.orderStatus === 1 || status.orderStatus === 5) {
        await input.store.scheduleStatusCheck(job.chargeId, new Date(input.now.getTime() + 5 * 60_000), verdict.reason, input.holder);
      } else {
        await review(job, verdict.reason);
      }
    } catch {
      await input.store.scheduleStatusCheck(job.chargeId, new Date(input.now.getTime() + 5 * 60_000), "status_read_unavailable",input.holder);
    }
  }
  return { claimed: jobs.length, processed: jobs.length, reviewRequired: reviews };
}
