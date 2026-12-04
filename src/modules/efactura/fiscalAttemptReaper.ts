/**
 * @file Safe cleanup of abandoned ANAF submission attempts.
 * @remarks A timeout cannot prove that an external POST was not delivered.
 * All transitions are conditional, audited database writes; no POST is retried.
 */

import { types } from "node:util";

/** A due candidate from an authorized fiscal ledger reader. */
export interface ExpiredFiscalAttempt {
  readonly attemptId: string;
  readonly state: "prepared" | "call_started";
  readonly riskAuthorized: boolean;
}

/** Durable read and CAS port for expired fiscal operations. */
export interface FiscalAttemptReaperStore {
  listExpired(limit: number, now: Date): Promise<readonly ExpiredFiscalAttempt[]>;
  /** Must compare expectedState and riskAuthorized within one transaction. */
  transition(input: { readonly attemptId: string;
    readonly expectedState: ExpiredFiscalAttempt["state"];
    readonly riskAuthorized: boolean;
    readonly next: "not_sent" | "needs_operator" | "uncertain";
    readonly reason: string }): Promise<boolean>;
}

/** Summary of only confirmed state transitions. */
export interface FiscalReaperReport {
  readonly inspected: number;
  readonly transitioned: number;
  readonly unchanged: number;
}

/**
 * Turns stale PREPARED attempts into NOT_SENT only without risk authorization;
 * CALL_STARTED is ALWAYS uncertain. Risk-approved PREPARED attempts require
 * an operator, because the prior authorization may already have been consumed.
 */
export async function reapExpiredFiscalAttempts(
  store: FiscalAttemptReaperStore,
  input: { readonly now: Date; readonly limit?: number },
): Promise<FiscalReaperReport> {
  const limit = input.limit ?? 100;
  const time = Date.prototype.getTime.call(input.now);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000 ||
      !Number.isFinite(time)) throw new Error("Invalid fiscal reaper options");
  const due = await store.listExpired(limit, new Date(time));
  if (!Array.isArray(due) || types.isProxy(due) || due.length > limit)
    throw new Error("Invalid bounded fiscal reaper batch");

  // Validate and detach the entire batch before performing the first CAS.
  const snapshot: ExpiredFiscalAttempt[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < due.length; i++) {
    const entry = Object.getOwnPropertyDescriptor(due, String(i));
    if (!entry || !Object.hasOwn(entry, "value")) throw new Error("Invalid expired fiscal attempt");
    const raw: unknown = entry.value;
    if (!raw || typeof raw !== "object" || Array.isArray(raw) || types.isProxy(raw))
      throw new Error("Invalid expired fiscal attempt");
    const proto = Object.getPrototypeOf(raw);
    if (proto !== Object.prototype && proto !== null) throw new Error("Invalid expired fiscal attempt");
    const descriptors = Object.getOwnPropertyDescriptors(raw);
    const keys = ["attemptId", "state", "riskAuthorized"] as const;
    if (keys.some(key => !descriptors[key]?.enumerable || !Object.hasOwn(descriptors[key], "value")))
      throw new Error("Invalid expired fiscal attempt");
    const attemptId: unknown = descriptors.attemptId.value;
    const state: unknown = descriptors.state.value;
    const riskAuthorized: unknown = descriptors.riskAuthorized.value;
    if (typeof attemptId !== "string" || attemptId.length < 1 || attemptId.length > 128 || /[^A-Za-z0-9._:@-]/.test(attemptId) ||
        (state !== "prepared" && state !== "call_started") ||
        typeof riskAuthorized !== "boolean" || seen.has(attemptId)) {
      throw new Error("Invalid or duplicate expired fiscal attempt");
    }
    seen.add(attemptId);
    snapshot.push({attemptId, state, riskAuthorized});
  }
  let transitioned = 0;
  for (const row of snapshot) {
    const next = row.state === "call_started"
      ? "uncertain" : row.riskAuthorized ? "needs_operator" : "not_sent";
    if (await store.transition({
      attemptId: row.attemptId,
      expectedState: row.state,
      riskAuthorized: row.riskAuthorized,
      next,
      reason: "expired_without_confirmed_provider_outcome",
    }) === true) transitioned++;
  }
  return { inspected: snapshot.length, transitioned, unchanged: snapshot.length - transitioned };
}
