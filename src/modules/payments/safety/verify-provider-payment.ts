/**
 * @file Public payment safety SDK module.
 * @remarks Keep provider credentials and customer records out of source control.
 * Bank or fiscal transport timeouts are indeterminate outcomes that require reconciliation.
 */

import { types } from "node:util";
import type { PaymentStatusMatcher } from "./payment-status-matcher";

/**
 * Immutable, merchant-bound payment identity and economic obligation.
 */
export type VerifiedBinding = Readonly<{
  bindingId: string;
  intentId: string;
  provider: "ing_webpay";
  environment: "uat" | "live";
  accountScope: string;
  externalOrderId: string;
  providerOrderNumber: string;
  amountMinor: number;
  currency: "RON" | "EUR";
}>;

/**
 * Persistence, transport and matching ports required for independent payment verification.
 */
export interface PaymentVerificationDependencies {
  binding: {
    read(
      bindingId: string,
    ): Promise<
      | { status: "found"; binding: VerifiedBinding }
      | { status: "missing" }
      | { status: "outcome_unknown" }
    >;
  };
  transport: {

    read(input: {
      externalOrderId: string;
      environment: "uat" | "live";
      accountScope: string;
    }): Promise<
      | { status: "received"; requestedExternalOrderId: string; response: unknown }
      | { status: "outcome_unknown" }
    >;
  };
  matcher: PaymentStatusMatcher;
  evidence: {
    /** Atomically compare every field against the original durable binding,
     * including merchant scope and environment. Never acknowledge a conflict. */
    record(input: {
      bindingId: string;
      intentId: string;
      provider: "ing_webpay";
      environment: "uat" | "live";
      accountScope: string;
      externalOrderId: string;
      providerOrderNumber: string;
      providerStatus: 2;
      amountMinor: number;
      depositedAmountMinor: number;
      currency: "RON" | "EUR";
    }): Promise<{ status: "recorded" } | { status: "replayed" } | { status: "outcome_unknown" }>;
  };
}

const boundedId = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value);

function validBinding(value: unknown, bindingId: string): value is VerifiedBinding {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const binding = value as Partial<VerifiedBinding>;
  return (
    binding.bindingId === bindingId &&
    boundedId(binding.intentId) &&
    binding.provider === "ing_webpay" &&
    (binding.environment === "uat" || binding.environment === "live") &&
    boundedId(binding.accountScope) &&
    boundedId(binding.externalOrderId) &&
    typeof binding.providerOrderNumber === "string" &&
    /^[A-Za-z0-9._-]{1,32}$/.test(binding.providerOrderNumber) &&
    Number.isSafeInteger(binding.amountMinor) &&
    Number(binding.amountMinor) > 0 &&
    (binding.currency === "RON" || binding.currency === "EUR")
  );
}

/**
 * Verifies provider binding and economic evidence before recording durable payment proof.
 * @returns A verified or normalized value, or a typed outcome to be handled by the caller.
 */
export function createProviderPaymentVerifier(dependencies: PaymentVerificationDependencies) {
  return {
    async verify(input: unknown) {
      if (!boundedId(input)) return { status: "invalid_request" } as const;
      try {
        const loaded = await dependencies.binding.read(input);
        if (loaded.status !== "found") return { status: "outcome_unknown" } as const;
        const raw = loaded.binding;
        if (!raw || typeof raw !== "object" || Array.isArray(raw) || types.isProxy(raw)) return { status: "outcome_unknown" } as const;
        const proto = Object.getPrototypeOf(raw);
        if (proto !== Object.prototype && proto !== null) return { status: "outcome_unknown" } as const;
        const descriptors = Object.getOwnPropertyDescriptors(raw);
        if (Reflect.ownKeys(descriptors).some(key => typeof key !== "string" || !descriptors[key]?.enumerable || !Object.hasOwn(descriptors[key], "value")))
          return { status: "outcome_unknown" } as const;
        const binding = Object.freeze({...raw});
        if (!validBinding(binding, input)) return { status: "outcome_unknown" } as const;

        const fetched = await dependencies.transport.read({
          externalOrderId: binding.externalOrderId,
          environment: binding.environment,
          accountScope: binding.accountScope,
        });
        if (fetched.status !== "received") return { status: "outcome_unknown" } as const;
        if (fetched.requestedExternalOrderId !== binding.externalOrderId) {
          return { status: "review_required" } as const;
        }

        const matched = dependencies.matcher.match({
          expected: {
            externalOrderId: binding.externalOrderId,
            amountMinor: binding.amountMinor,
            currency: binding.currency,
          },
          response: fetched.response,
        });
        if (matched.status === "pending") return { status: "pending" } as const;
        if (matched.status === "not_paid") return { status: "not_paid" } as const;
        if (matched.status === "mismatch") return { status: "review_required" } as const;
        if (matched.status !== "matched_success") return { status: "outcome_unknown" } as const;
        const observed = matched.observation;
        if (
          observed.provider !== binding.provider ||
          observed.requestedExternalOrderId !== binding.externalOrderId ||
          observed.providerOrderNumber !== binding.providerOrderNumber ||
          observed.providerStatus !== 2 ||
          observed.amountMinor !== binding.amountMinor ||
          observed.depositedAmountMinor !== binding.amountMinor ||
          observed.currency !== binding.currency
        ) {
          return { status: "review_required" } as const;
        }
        const stored = await dependencies.evidence.record({
          bindingId: binding.bindingId,
          intentId: binding.intentId,
          provider: binding.provider,
          environment: binding.environment,
          accountScope: binding.accountScope,
          externalOrderId: binding.externalOrderId,
          providerOrderNumber: binding.providerOrderNumber,
          providerStatus: 2,
          amountMinor: observed.amountMinor,
          depositedAmountMinor: observed.depositedAmountMinor,
          currency: binding.currency,
        });
        if (stored.status !== "recorded" && stored.status !== "replayed") {
          return { status: "outcome_unknown" } as const;
        }
        return { status: "verified" } as const;
      } catch {
        return { status: "outcome_unknown" } as const;
      }
    },
  };
}

export interface PaymentRecoveryAttempt {
  readonly attemptId:string;readonly accountScope:string;readonly revision:number;
  readonly binding:VerifiedBinding|null;readonly previouslyVerified:boolean;
}
export type PaymentRecoveryResult={readonly status:"verified"|"pending"|"not_paid"|"review_required"|"manual_review_required"|"not_authorized"|"outcome_unknown"};
/** Read-only provider recovery. No registration, charge or cancellation port.
 * The attempt must be loaded from a durable write-ahead ledger, never caller claims.
 * Binding and observation commits must enforce the exact identity and revision,
 * and never erase previously verified evidence on a contradictory observation.
 */
export async function reconcilePaymentRegistration(input:{attemptId:string;accountScope:string},ports:{
  authorize(input:{attemptId:string;accountScope:string}):Promise<boolean>;
  readAttempt(attemptId:string,accountScope:string):Promise<PaymentRecoveryAttempt|null>;
  bindRecovered(input:PaymentRecoveryAttempt):Promise<"bound"|"outcome_unknown">;
  verification:PaymentVerificationDependencies;
  recordObservation(input:{attemptId:string;accountScope:string;expectedRevision:number;status:PaymentRecoveryResult["status"];contradiction:boolean}):Promise<"recorded"|"replayed"|"outcome_unknown">;
}):Promise<PaymentRecoveryResult>{
  if(!boundedId(input.attemptId)||!boundedId(input.accountScope))return {status:"not_authorized"};
  const scope=Object.freeze({attemptId:input.attemptId,accountScope:input.accountScope});
  try {
    if(await ports.authorize(scope)!==true)return {status:"not_authorized"};
    const row=await ports.readAttempt(scope.attemptId,scope.accountScope);
    if(!row||row.attemptId!==scope.attemptId||row.accountScope!==scope.accountScope||
      !Number.isSafeInteger(row.revision)||row.revision<1||typeof row.previouslyVerified!=="boolean")return {status:"outcome_unknown"};
    const attempt=Object.freeze({...row,binding:row.binding===null?null:Object.freeze({...row.binding})});
    let status:PaymentRecoveryResult["status"]="manual_review_required";
    if(attempt.binding!==null){
      const expected=attempt.binding;
      if(!boundedId(expected.bindingId)||!validBinding(expected,expected.bindingId)||expected.accountScope!==scope.accountScope)return {status:"outcome_unknown"};
      if(await ports.bindRecovered(attempt)!=="bound")return {status:"outcome_unknown"};
      const verification=ports.verification;
      const verifier=createProviderPaymentVerifier({...verification,binding:{async read(id){
        const found=await verification.binding.read(id);
        if(found.status!=="found"||!validBinding(found.binding,id)||
          (Object.keys(expected) as (keyof VerifiedBinding)[]).some(k=>found.binding[k]!==expected[k]))return {status:"outcome_unknown"};
        return {status:"found",binding:Object.freeze({...expected})};
      }}});
      const observed=await verifier.verify(expected.bindingId);
      status=observed.status==="invalid_request"?"outcome_unknown":observed.status;
    }
    const contradiction=attempt.previouslyVerified&&(status==="pending"||status==="not_paid"||status==="review_required"||status==="manual_review_required");
    if(contradiction)status="review_required";
    const saved=await ports.recordObservation({...scope,expectedRevision:attempt.revision,status,contradiction});
    return {status:saved==="recorded"||saved==="replayed"?status:"outcome_unknown"};
  }catch{return {status:"outcome_unknown"};}
}
