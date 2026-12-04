/**
 * @file Public payment safety SDK module.
 * @remarks Keep provider credentials and customer records out of source control.
 * Bank or fiscal transport timeouts are indeterminate outcomes that require reconciliation.
 */

import { types } from "node:util";
import type {
  ProviderSessionControl,
  ProviderSessionState,
  SessionRecord,
} from "./session-types";
import type { ProviderId } from "./session-types";

/**
 * Public DEFAULT_CHECK_AFTER_MS contract for payment safety.
 */
export const DEFAULT_CHECK_AFTER_MS = 60 * 60_000;

/**
 * Public DEFAULT_MANUAL_REVIEW_AFTER_MS contract for payment safety.
 */
export const DEFAULT_MANUAL_REVIEW_AFTER_MS = 24 * 60 * 60_000;

const DEFAULT_LIMIT = 100;

/**
 * Public DEFAULT_PROVIDER_TIMEOUT_MS contract for payment safety.
 */
export const DEFAULT_PROVIDER_TIMEOUT_MS = 15_000;

/**
 * Durable storage interface with atomic conditional release operations.
 */
export type StaleAttemptStore = {

  readonly listStale: (input: {
    readonly olderThan: Date;
    readonly limit: number;
  }) => Promise<SessionRecord[]>;

  readonly release: (
    attemptId: string,
    expectedStatus: "awaiting_payment" | "processing",
  ) => Promise<boolean>;

  readonly escalate: (attemptId: string, reason: string) => Promise<boolean>;
};

/**
 * Public StaleAttemptAlert contract for payment safety.
 */
export type StaleAttemptAlert = {
  readonly attemptId: string;
  readonly provider: ProviderId;
  readonly ageMs: number;
  readonly reason: StaleAttemptReason;
};

/**
 * Public StaleAttemptReason contract for payment safety.
 */
export type StaleAttemptReason =
  | "no_provider_control"
  | "provider_read_failed"
  | "provider_timeout"
  | "provider_state_unknown"
  | "provider_in_progress_stale"
  | "cancel_unsupported"
  | "cancel_failed"
  | "cancel_in_progress_stale";

/**
 * Public ReconcileSummary contract for payment safety.
 */
export type ReconcileSummary = {
  readonly examined: number;
  readonly released: number;
  readonly escalated: number;

  readonly left: number;

  readonly raceLost: number;

  readonly errors: number;

  readonly alertFailures: number;

  readonly aborted: boolean;
};

/**
 * Dependencies required to reconcile stale payment sessions.
 */
export type StaleAttemptReconcilerDeps = {
  readonly store: StaleAttemptStore;
  readonly control: Readonly<
    Partial<Record<ProviderId, ProviderSessionControl>>
  >;
  readonly now: () => Date;
  readonly alert: (alert: StaleAttemptAlert) => Promise<void>;
  readonly checkAfterMs?: number;
  readonly manualReviewAfterMs?: number;
  readonly limit?: number;

  readonly providerTimeoutMs?: number;

  readonly signal?: AbortSignal;
};

class ProviderTimeoutError extends Error {}
class ReconcileAbortedError extends Error {}

async function limited<T>(
  call: () => Promise<T>,
  timeoutMs: number,
  signal: AbortSignal | undefined,
): Promise<T> {
  if (signal?.aborted === true) throw new ReconcileAbortedError();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  try {
    const deadline = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new ProviderTimeoutError()), timeoutMs);
        if (signal !== undefined) {
          onAbort = () => reject(new ReconcileAbortedError());
          signal.addEventListener("abort", onAbort, { once: true });
          if (signal.aborted) onAbort();
        }
      });
    return await Promise.race([deadline,Promise.resolve().then(()=>{if(signal?.aborted)throw new ReconcileAbortedError();return call();})]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (onAbort !== undefined) signal?.removeEventListener("abort", onAbort);
  }
}

type Decision =
  | { readonly kind: "release" }
  | { readonly kind: "uncertain"; readonly reason: StaleAttemptReason };

async function decide(
  control: ProviderSessionControl | undefined,
  session: SessionRecord,
  timeoutMs: number,
  signal: AbortSignal | undefined,
): Promise<Decision> {
  if (control === undefined) {
    return { kind: "uncertain", reason: "no_provider_control" };
  }
  const createdAtMs=Date.prototype.getTime.call(session.createdAt);
  const copySession=()=>Object.freeze({...session,createdAt:new Date(createdAtMs)});
  let state: ProviderSessionState;
  try {
    state = await limited(() => control.readState(copySession()), timeoutMs, signal);
  } catch (error) {
    if (error instanceof ReconcileAbortedError) throw error;
    return {
      kind: "uncertain",
      reason:
        error instanceof ProviderTimeoutError
          ? "provider_timeout"
          : "provider_read_failed",
    };
  }
  switch (state) {
    case "closed":
      return { kind: "release" };
    case "in_progress":
      return { kind: "uncertain", reason: "provider_in_progress_stale" };
    case "payable": {
      if (typeof control.cancel !== "function") {
        return { kind: "uncertain", reason: "cancel_unsupported" };
      }
      try {
        const cancel = control.cancel.bind(control);
        const outcome = await limited(() => cancel(copySession()), timeoutMs, signal);
        if (outcome === "cancelled" || outcome === "already_closed") {
          const confirmed = await limited(() => control.readState(copySession()), timeoutMs, signal);
          if (confirmed === "closed") return { kind: "release" };
          return { kind: "uncertain", reason: "provider_state_unknown" };
        }
        return { kind: "uncertain", reason: "cancel_in_progress_stale" };
      } catch (error) {
        if (error instanceof ReconcileAbortedError) throw error;
        return {
          kind: "uncertain",
          reason:
            error instanceof ProviderTimeoutError
              ? "provider_timeout"
              : "cancel_failed",
        };
      }
    }
    default:
      return { kind: "uncertain", reason: "provider_state_unknown" };
  }
}

/**
 * Reconciles old payment attempts based on provider-confirmed session closure, never age alone.
 * @returns A verified or normalized value, or a typed outcome to be handled by the caller.
 */
export async function reconcileStaleAttempts(
  deps: StaleAttemptReconcilerDeps,
): Promise<ReconcileSummary> {
  const checkAfterMs = deps.checkAfterMs ?? DEFAULT_CHECK_AFTER_MS;
  const manualReviewAfterMs =
    deps.manualReviewAfterMs ?? DEFAULT_MANUAL_REVIEW_AFTER_MS;
  const limit = deps.limit ?? DEFAULT_LIMIT;
  const providerTimeoutMs =
    deps.providerTimeoutMs ?? DEFAULT_PROVIDER_TIMEOUT_MS;
  if (
    !Number.isSafeInteger(providerTimeoutMs) || providerTimeoutMs < 1 || providerTimeoutMs > 60_000 ||
    !Number.isSafeInteger(checkAfterMs) || checkAfterMs < 1 ||
    !Number.isSafeInteger(manualReviewAfterMs) || manualReviewAfterMs < checkAfterMs ||
    !Number.isInteger(limit) ||
    limit < 1 || limit > 1000
  ) {
    throw new RangeError("reconciler: praguri invalide");
  }

  const nowMs = Date.prototype.getTime.call(deps.now());
  if (!Number.isFinite(nowMs)) throw new RangeError("Invalid reconciliation clock");
  const {store,signal,alert}=deps;
  if(!deps.control||typeof deps.control!=="object"||types.isProxy(deps.control)||Array.isArray(deps.control))throw Error("Invalid provider controls");
  const controlDescriptors=Object.getOwnPropertyDescriptors(deps.control);
  if(Reflect.ownKeys(controlDescriptors).some(k=>typeof k!=="string"||!controlDescriptors[k].enumerable||!Object.hasOwn(controlDescriptors[k],"value")))
    throw Error("Invalid provider controls");
  const controls=new Map<string,ProviderSessionControl>();
  for(const [provider,d] of Object.entries(controlDescriptors)){
    const c=d.value;
    if(c===undefined)continue;
    if(!c||typeof c!=="object"||types.isProxy(c)||Array.isArray(c))throw Error("Invalid provider control");
    const fields=Object.getOwnPropertyDescriptors(c);
    if(Reflect.ownKeys(fields).some(k=>typeof k!=="string"||!fields[k].enumerable||!Object.hasOwn(fields[k],"value")))throw Error("Invalid provider control");
    const data=Object.freeze(Object.fromEntries(Object.entries(fields).map(([k,v])=>[k,v.value]))) as ProviderSessionControl;
    if(typeof data.readState!=="function")throw Error("Invalid provider control");
    controls.set(provider,data);
  }
  const rows = await store.listStale({
    olderThan: new Date(nowMs - checkAfterMs),
    limit,
  });

  if (!Array.isArray(rows) || types.isProxy(rows) || rows.length > limit) throw new Error("Invalid stale attempt batch");
  let examined = 0;
  let released = 0;
  let escalated = 0;
  let left = 0;
  let raceLost = 0;
  let errors = 0;
  let alertFailures = 0;
  let aborted = false;

  const snapshot: Array<{session:SessionRecord;createdAtMs:number}> = [];
  const counts = new Map<string,number>();
  const validId = (v:unknown): v is string => typeof v === "string" && v.length >= 1 && v.length <= 128 && !/[^A-Za-z0-9._:@-]/.test(v);
  // Enforce the admitted batch limit independently of the iteration condition.
  let remaining = limit;
  for (let i=0;i<rows.length;i++) {
    if (!remaining--) throw new Error("Invalid stale attempt batch");
    try {
      const entry = Object.getOwnPropertyDescriptor(rows,String(i));
      if (!entry || !Object.hasOwn(entry,"value")) throw Error("Invalid stale row");
      const raw:unknown = entry.value;
      if (!raw || typeof raw !== "object" || types.isProxy(raw) || Array.isArray(raw)) throw Error("Invalid stale row");
      const proto=Object.getPrototypeOf(raw);
      if (proto!==Object.prototype && proto!==null) throw Error("Invalid stale row");
      const descriptors=Object.getOwnPropertyDescriptors(raw);
      const keys=Reflect.ownKeys(descriptors);
      if(keys.some(k=>typeof k!=="string"||!descriptors[k].enumerable||!Object.hasOwn(descriptors[k],"value")))throw Error("Invalid stale field");
      const row=Object.fromEntries(keys.map(k=>[k,descriptors[k as string].value])) as SessionRecord;
      const createdAtMs=Date.prototype.getTime.call(row.createdAt);
      if(!Number.isFinite(createdAtMs)||!validId(row.attemptId)||!validId(row.provider)||typeof row.status!=="string")throw Error("Invalid stale row");
      const session=Object.freeze({...row,createdAt:new Date(createdAtMs)});
      snapshot.push({session,createdAtMs});
      counts.set(session.attemptId,(counts.get(session.attemptId)??0)+1);
    } catch { errors++; }
  }
  errors += [...counts.values()].filter(n=>n>1).reduce((a,b)=>a+b,0);
  if(signal?.aborted) aborted=true;
  for (const {session,createdAtMs} of snapshot) {
    if(counts.get(session.attemptId)!==1)continue;
    if (signal?.aborted === true) {
      aborted = true;
      break;
    }
    const ageMs = nowMs - createdAtMs;
    if (
      (session.status !== "awaiting_payment" &&
        session.status !== "processing") ||
      ageMs < checkAfterMs
    ) {
      continue;
    }
    examined += 1;
    try {
      const decision = await decide(
        controls.get(session.provider),
        session,
        providerTimeoutMs,
        signal,
      );
      if (signal?.aborted) throw new ReconcileAbortedError();
      if (decision.kind === "release") {
        if (await store.release(session.attemptId, session.status) === true) {
          released += 1;
        } else {
          raceLost += 1;
        }
        continue;
      }
      if (ageMs < manualReviewAfterMs) {
        left += 1;
        continue;
      }
      if (await store.escalate(session.attemptId, decision.reason) !== true) {
        raceLost += 1;
        continue;
      }
      escalated += 1;
      try {
        await alert({
          attemptId: session.attemptId,
          provider: session.provider,
          ageMs,
          reason: decision.reason,
        });
      } catch {
        alertFailures += 1;
      }
    } catch (error) {
      if (error instanceof ReconcileAbortedError) {

        aborted = true;
        break;
      }
      errors += 1;
    }
  }

  return {
    examined,
    released,
    escalated,
    left,
    raceLost,
    errors,
    alertFailures,
    aborted,
  };
}
