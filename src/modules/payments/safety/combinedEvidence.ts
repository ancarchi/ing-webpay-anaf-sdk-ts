/**
 * @file Combined ING basic and extended payment-status verification.
 * @remarks The extended status endpoint may omit deposited-amount evidence.
 * For those responses an authenticated getOrderStatus.do observation is needed
 * before a verified result may authorize fulfillment.
 */
import {types} from "node:util";
function ownRecord(value:unknown):Record<string,unknown>|null{
  if(!value||typeof value!=="object"||Array.isArray(value)||types.isProxy(value))return null;
  const proto=Object.getPrototypeOf(value);
  if(proto!==Object.prototype&&proto!==null)return null;
  const fields=Object.getOwnPropertyDescriptors(value),keys=Reflect.ownKeys(fields);
  if(keys.some(k=>typeof k!=="string"||!fields[k].enumerable||!Object.hasOwn(fields[k],"value")))return null;
  return Object.fromEntries(keys.map(k=>[k,fields[k as string].value]));
}
import type { OrderStatus } from "../gateway/ing/ingClient";
import type { ExpectedExtendedPayment } from "./extendedStatus";
import { verifyExtendedPaymentStatus } from "./extendedStatus";
import { createIngWebPayStatusMatcher } from "./ing-webpay-status-matcher";

/** Bound input combining two independent authenticated bank observations. */
export interface CombinedIngPaymentEvidence {
  readonly expected: ExpectedExtendedPayment & { readonly externalOrderId: string };
  readonly extended: OrderStatus;
  /** Raw response obtained server-to-bank from getOrderStatus.do. */
  readonly basic?: unknown;
}

/** Safe decision, including the source of the verified capture evidence. */
export type CombinedIngPaymentOutcome =
  | { readonly kind: "verified"; readonly captureEvidence: "extended" | "basic" }
  | { readonly kind: "review_required"; readonly reason: string };

/**
 * Requires matching authenticated extended order and recurring identity, plus
 * captured funds from either the extended response or a basic status read.
 *
 * @param input - Immutable merchant binding and authenticated bank responses.
 * @returns A verified result only if all economic and provider identifiers match.
 */
export function verifyCombinedIngPayment(input: CombinedIngPaymentEvidence): CombinedIngPaymentOutcome {
  const row=ownRecord(input);
  if(!row)return {kind:"review_required",reason:"invalid_evidence"};
  input=row as unknown as CombinedIngPaymentEvidence;
  const expected=ownRecord(input.expected) as unknown as CombinedIngPaymentEvidence["expected"]|null;
  const extended=ownRecord(input.extended) as unknown as OrderStatus|null;
  if (!expected || !extended || (expected.currency !== "RON" && expected.currency !== "EUR")) return {kind:"review_required",reason:"invalid_evidence"};
  if (typeof expected.externalOrderId!=="string"||expected.externalOrderId.length<1||expected.externalOrderId.length>128||/[^A-Za-z0-9_-]/.test(expected.externalOrderId)) {
    return { kind: "review_required", reason: "invalid_external_order" };
  }
  // The extended status provides recurrence and binding data, but not always a
  // deposited-amount field. Validate all its non-deposit facts explicitly.
  if (extended.orderStatus !== 2) return { kind: "review_required", reason: "not_authorized" };
  if (!expected.orderNumber || extended.orderNumber !== expected.orderNumber) {
    return { kind: "review_required", reason: "order_mismatch" };
  }
  if (!Number.isSafeInteger(expected.amountMinor) || expected.amountMinor <= 0 ||
      extended.amountMinor !== expected.amountMinor) {
    return { kind: "review_required", reason: "amount_mismatch" };
  }
  if (extended.currency !== expected.currency) return { kind: "review_required", reason: "currency_mismatch" };
  if (expected.bindingId && extended.bindingId !== expected.bindingId) return { kind: "review_required", reason: "binding_mismatch" };
  if (expected.recurrenceId && extended.recurrenceId !== expected.recurrenceId) return { kind: "review_required", reason: "recurrence_mismatch" };
  if (expected.clientId && extended.clientId !== expected.clientId) return { kind: "review_required", reason: "client_mismatch" };

  const extendedOnly = verifyExtendedPaymentStatus(extended, expected);
  // Validate optional identities even when deposit evidence is absent.
  if (extendedOnly.kind === "review_required" && extendedOnly.reason !== "deposit_unverified") return extendedOnly;
  if (verifyExtendedPaymentStatus({...extended,depositAmountMinor:expected.amountMinor},expected).kind !== "verified") return {kind:"review_required",reason:"invalid_evidence"};
  if (extended.depositAmountMinor !== undefined && extended.depositAmountMinor !== expected.amountMinor) {
    return { kind: "review_required", reason: "deposit_unverified" };
  }
  if (input.basic === undefined && extendedOnly.kind === "verified") {
    return { kind: "verified", captureEvidence: "extended" };
  }
  if (input.basic === undefined) {
    return { kind: "review_required", reason: "deposit_unverified" };
  }
  const result = createIngWebPayStatusMatcher().match({
    expected: {
      externalOrderId: expected.externalOrderId,
      amountMinor: expected.amountMinor,
      currency: expected.currency,
    },
    response: input.basic,
  });
  if (result.status !== "matched_success") {
    return { kind: "review_required", reason: "basic_" + result.status };
  }
  if (result.observation.providerOrderNumber !== expected.orderNumber) {
    return { kind: "review_required", reason: "basic_order_mismatch" };
  }
  if (extendedOnly.kind !== "verified" && extendedOnly.reason !== "deposit_unverified") return extendedOnly;
  return { kind: "verified", captureEvidence: extendedOnly.kind === "verified" ? "extended" : "basic" };
}

/** Full capture of a durably authorized preauthorization. Partial captures require
 * separate merchant policy and are not inferred from this workflow.
 */
export interface CaptureIdentity extends ExpectedExtendedPayment {
  readonly accountScope:string;
  readonly externalOrderId:string;
}
export interface CaptureStore {
  /** Atomic, unique write-ahead call-start per account and bank order.
   * Must match the authoritative original order and full economics, check current
   * authorization and disallow competing capture/reversal/refund. Never reissue
   * a started marker after timeout, crash or lease expiry.
   */
  begin(input:CaptureIdentity):Promise<"started"|"existing"|"conflict">;
  /** Atomically bind exact identity, persist authenticated evidence and audit.
   * May record a capture made previously; never downgrade a verified record.
   */
  recordVerified(input:CaptureIdentity,evidence:OrderStatus):Promise<boolean>;
  /** Conditional unresolved marker, must never overwrite verified evidence. */
  markUnknown(input:CaptureIdentity):Promise<void>;
}
export type CaptureOutcome="verified"|"manual_review"|"not_authorized";
export async function ensureAuthorizedCapture(input:CaptureIdentity,ports:{
  authorize(input:CaptureIdentity):Promise<boolean>;
  store:CaptureStore;
  transport:{
    status(orderId:string):Promise<OrderStatus>;
    capture(input:{orderId:string;amountMinor:number}):Promise<void>;
  };
}):Promise<{kind:CaptureOutcome}>{
  const review={kind:"manual_review"} as const;
  const id=(v:unknown)=>typeof v==="string"&&v.length>=1&&v.length<=128&&!/[^A-Za-z0-9._:@-]/.test(v);
  input=ownRecord(input) as unknown as CaptureIdentity;
  if(!input||!id(input.accountScope)||typeof input.externalOrderId!=="string"||
     (input.externalOrderId.length<1||input.externalOrderId.length>64||/[^A-Za-z0-9._-]/.test(input.externalOrderId))||!id(input.orderNumber)||
     !Number.isSafeInteger(input.amountMinor)||input.amountMinor<=0||
     (input.currency!=="RON"&&input.currency!=="EUR"))return review;
  const order=Object.freeze({accountScope:input.accountScope,externalOrderId:input.externalOrderId,
    orderNumber:input.orderNumber,amountMinor:input.amountMinor,currency:input.currency,
    bindingId:input.bindingId,recurrenceId:input.recurrenceId,clientId:input.clientId});
  if(verifyExtendedPaymentStatus({orderStatus:2,orderNumber:order.orderNumber,amountMinor:order.amountMinor,
    depositAmountMinor:order.amountMinor,currency:order.currency,bindingId:order.bindingId,recurrenceId:order.recurrenceId,
    clientId:order.clientId,maskedCard:undefined},order).kind!=="verified")return review;
  const {authorize,store,transport}=ports;
  const observe=async()=>{
    const row=ownRecord(await transport.status(order.externalOrderId));
    if(!row)throw Error("Invalid capture evidence");
    return Object.freeze(row) as unknown as OrderStatus;
  };
  const persist=async(evidence:OrderStatus):Promise<{kind:CaptureOutcome}>=>{
    if(verifyExtendedPaymentStatus(evidence,order).kind!=="verified")return review;
    return await store.recordVerified(order,evidence)===true?{kind:"verified"}:review;
  };
  let started=false;
  try{
    if(await authorize(order)!==true)return {kind:"not_authorized"};
    const before=await observe();
    if(before.orderStatus===2)return await persist(before);
    if(before.orderStatus!==1||(before.depositAmountMinor!==undefined&&before.depositAmountMinor!==0))return review;
    // Validate identity and authorized economics without treating authorization as payment.
    if(verifyExtendedPaymentStatus({...before,orderStatus:2,depositAmountMinor:order.amountMinor},order).kind!=="verified")return review;
    if(await store.begin(order)!=="started")return review;
    started=true;
    await transport.capture({orderId:order.externalOrderId,amountMinor:order.amountMinor});
    const after=await observe();
    const result=await persist(after);
    if(result.kind==="verified")return result;
  }catch{/* An uncertain capture may have reached the provider. */}
  if(started){try{await store.markUnknown(order);}catch{/* The call-start marker remains blocking. */}}
  return review;
}
