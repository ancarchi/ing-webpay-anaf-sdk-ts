/** Separate provider acceptance from independently observed refund settlement.
 * No provider-specific endpoint is assumed. Host authorization and transactional
 * persistence must bind the original card, refund, merchant account and environment.
 */
import {createHash} from "node:crypto";
import {types} from "node:util";
import type {RefundRequest} from "./refundLifecycle";

export interface RefundSettlementIdentity extends RefundRequest {
  readonly accountScope:string;
  readonly environment:"uat"|"live";
}
export interface AcceptedRefund extends RefundSettlementIdentity {
  readonly providerReference:string;
  readonly revision:number;
}
export interface RefundSettlementEvidence {
  readonly status:"settled";
  readonly refundId:string;readonly providerOrderId:string;readonly accountScope:string;
  readonly environment:"uat"|"live";readonly amountMinor:number;readonly currency:"RON"|"EUR";
  readonly providerReference:string;readonly settlementReference:string;
  readonly settledAt:string;
}
export interface RefundSettlementStore {
  /** Must reserve against captured funds including all unresolved reservations. */
  reserve(input:RefundSettlementIdentity):Promise<"reserved"|"existing"|"conflict">;
  /** Durable, single-use, write-ahead marker before any provider call. */
  markExecuting(input:RefundSettlementIdentity):Promise<boolean>;
  recordAccepted(input:RefundSettlementIdentity,providerReference:string):Promise<boolean>;
  markUnknown(input:RefundSettlementIdentity):Promise<void>;
  readAccepted(refundId:string,accountScope:string):Promise<AcceptedRefund|null>;
  /** Atomically match full original identity and revision; enforce uniqueness of
   * provider settlement reference per account/environment and append audit.
   * An identical replay may return true; a conflict must never return true.
   */
  recordSettlement(input:AcceptedRefund,evidence:RefundSettlementEvidence,digest:string):Promise<boolean>;
}
const id=(x:unknown):x is string=>typeof x==="string"&&x.length>=1&&x.length<=128&&!/[^A-Za-z0-9._:@-]/.test(x);
const identityFields=["refundId","providerOrderId","accountScope","environment","amountMinor","currency","reason"] as const;
const evidenceFields=["status","refundId","providerOrderId","accountScope","environment","amountMinor","currency","providerReference","settlementReference","settledAt"] as const;
function ownRecord(value:unknown):Record<string,unknown>|null {
  if(!value||typeof value!=="object"||Array.isArray(value)||types.isProxy(value))return null;
  const proto=Object.getPrototypeOf(value);
  if(proto!==Object.prototype&&proto!==null)return null;
  const descriptors=Object.getOwnPropertyDescriptors(value);
  const keys=Reflect.ownKeys(descriptors);
  if(keys.some(k=>typeof k!=="string"||!descriptors[k].enumerable||!Object.hasOwn(descriptors[k],"value")))return null;
  return Object.fromEntries(keys.map(k=>[k,descriptors[k as string].value]));
}
function valid(x:RefundSettlementIdentity):boolean {
  return !!x&&id(x.refundId)&&id(x.providerOrderId)&&id(x.accountScope)&&
    (x.environment==="uat"||x.environment==="live")&&(x.currency==="RON"||x.currency==="EUR")&&
    Number.isSafeInteger(x.amountMinor)&&x.amountMinor>0&&typeof x.reason==="string"&&x.reason.trim().length>0&&x.reason.length<=256&&!/[\x00-\x1f\x7f]/.test(x.reason);
}
export type RefundDispatchResult="accepted"|"existing"|"not_authorized"|"manual_review";
/** Dispatch once; an accepted reference is NOT a settled refund. */
export async function dispatchRefund(input:RefundSettlementIdentity,ports:{
  authorize:(input:RefundSettlementIdentity)=>Promise<boolean>;
  store:RefundSettlementStore;
  transport:{submit(input:RefundSettlementIdentity):Promise<{status:"accepted";providerReference:string}>};
}):Promise<RefundDispatchResult>{
  const data=ownRecord(input);
  if(!data)throw Error("Invalid refund identity");
  const request=Object.freeze(Object.fromEntries(identityFields.map(k=>[k,data[k]]))) as unknown as RefundSettlementIdentity;
  if(!valid(request))throw Error("Invalid refund identity");
  const {authorize,store,transport}=ports;
  if(await authorize(request)!==true)return "not_authorized";
  try {
    const reserved=await store.reserve(request);
    if(reserved==="existing")return "existing";
    if(reserved!=="reserved"||await store.markExecuting(request)!==true)return "manual_review";
  } catch { return "manual_review"; }
  try {
    const reply=ownRecord(await transport.submit(request));
    if(reply?.status==="accepted"&&id(reply.providerReference)&&await store.recordAccepted(request,reply.providerReference)===true)return "accepted";
  }catch{/* Unknown dispatch outcome: never repeat. */}
  try{await store.markUnknown(request);}catch{/* Durable execution marker remains. */}
  return "manual_review";
}
export type RefundReconcileResult="settled"|"pending"|"not_authorized"|"manual_review";
/** Read-only independent settlement lookup; no dispatch capability. */
export async function reconcileRefundSettlement(input:{refundId:string;accountScope:string},ports:{
  authorize:(input:{refundId:string;accountScope:string})=>Promise<boolean>;
  store:RefundSettlementStore;
  source:{lookup(input:AcceptedRefund):Promise<RefundSettlementEvidence|{status:"pending"|"unavailable"}>};
}):Promise<RefundReconcileResult>{
  const data=ownRecord(input);
  if(!data||!id(data.refundId)||!id(data.accountScope))throw Error("Invalid refund lookup");
  const scope=Object.freeze({refundId:data.refundId,accountScope:data.accountScope});
  const {authorize,store,source}=ports;
  try{
    if(await authorize(scope)!==true)return "not_authorized";
    const found=ownRecord(await store.readAccepted(scope.refundId,scope.accountScope)) as unknown as AcceptedRefund|null;
    if(!found||!valid(found)||found.refundId!==scope.refundId||found.accountScope!==scope.accountScope||
       !id(found.providerReference)||!Number.isSafeInteger(found.revision)||found.revision<1)return "manual_review";
    const original=Object.freeze({...found});
    const raw=await source.lookup(original);
    if(plainData(raw,["status"])?.status==="pending")return "pending";
    const row=plainData(raw,evidenceFields);
    if(!row||row.status!=="settled")return "manual_review";
    const e=Object.freeze(row) as unknown as RefundSettlementEvidence;
    if(e.refundId!==original.refundId||e.providerOrderId!==original.providerOrderId||
       e.accountScope!==original.accountScope||e.environment!==original.environment||
       e.amountMinor!==original.amountMinor||e.currency!==original.currency||
       e.providerReference!==original.providerReference||!id(e.settlementReference)||
       typeof e.settledAt!=="string"||e.settledAt.length!==24||e.settledAt.startsWith("0000")||!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(e.settledAt)||
       !Number.isFinite(Date.parse(e.settledAt))||new Date(e.settledAt).toISOString()!==e.settledAt)return "manual_review";
    const digest=createHash("sha256").update(JSON.stringify(["refund-settlement:v1",e.refundId,e.providerOrderId,e.accountScope,e.environment,e.amountMinor,e.currency,e.providerReference,e.settlementReference,e.settledAt])).digest("hex");
    return await store.recordSettlement(original,e,digest)===true?"settled":"manual_review";
  }catch{return "manual_review";}
}

/** Durable original dispatch whose response was lost. Never an undispatched reservation. */
export interface UnknownRefundDispatch extends RefundSettlementIdentity {
  readonly state:"outcome_unknown";
  readonly dispatchAttemptId:string;
  readonly providerReference:string|null;
  readonly revision:number;
}
export interface UnknownRefundSettlementEvidence extends RefundSettlementEvidence {
  readonly dispatchAttemptId:string;
  readonly sourceVersion:string;
}
function plainData(value:unknown,keys:readonly string[]):Record<string,unknown>|null {
  if(!value||typeof value!=="object"||Array.isArray(value)||types.isProxy(value))return null;
  const proto=Object.getPrototypeOf(value);
  if(proto!==Object.prototype&&proto!==null)return null;
  const descriptors=Object.getOwnPropertyDescriptors(value);
  if(Reflect.ownKeys(descriptors).length!==keys.length||keys.some(k=>!descriptors[k]?.enumerable||!Object.hasOwn(descriptors[k],"value")))return null;
  return Object.fromEntries(keys.map(k=>[k,descriptors[k].value]));
}
/** Recover a lost refund response using independent authenticated settlement evidence.
 * The source must establish the exact original dispatch correlation independently,
 * not infer it from a matching amount/order alone. No provider write port exists.
 * The host must atomically fence the original dispatch attempt and revision, preserve
 * the execution marker, enforce unique settlement reference and append audit.
 */
export async function reconcileUnknownRefundSettlement(input:{refundId:string;accountScope:string},ports:{
  authorize:(scope:{refundId:string;accountScope:string})=>Promise<boolean>;
  store:{
    readUnknownDispatch(refundId:string,accountScope:string):Promise<UnknownRefundDispatch|null>;
    recordUnknownSettlement(original:UnknownRefundDispatch,evidence:UnknownRefundSettlementEvidence,digest:string):Promise<boolean>;
  };
  source:{lookup(original:UnknownRefundDispatch):Promise<UnknownRefundSettlementEvidence|{status:"pending"|"unavailable"}>};
}):Promise<RefundReconcileResult>{
  try{
    const scope=plainData(input,["refundId","accountScope"]);
    if(!scope||!id(scope.refundId)||!id(scope.accountScope))return "manual_review";
    const bound=Object.freeze({refundId:scope.refundId,accountScope:scope.accountScope});
    if(await ports.authorize(bound)!==true)return "not_authorized";
    const data=plainData(await ports.store.readUnknownDispatch(bound.refundId,bound.accountScope),
      ["refundId","providerOrderId","accountScope","environment","amountMinor","currency","reason","state","dispatchAttemptId","providerReference","revision"]);
    if(!data)return "manual_review";
    const original=Object.freeze(data) as unknown as UnknownRefundDispatch;
    if(!valid(original)||original.state!=="outcome_unknown"||original.refundId!==bound.refundId||original.accountScope!==bound.accountScope||
       !id(original.dispatchAttemptId)||(original.providerReference!==null&&!id(original.providerReference))||
       !Number.isSafeInteger(original.revision)||original.revision<1)return "manual_review";
    const raw=await ports.source.lookup(original);
    if(plainData(raw,["status"])?.status==="pending")return "pending";
    const row=plainData(raw,["status","refundId","providerOrderId","accountScope","environment","amountMinor","currency","providerReference","settlementReference","settledAt","dispatchAttemptId","sourceVersion"]);
    if(!row)return "manual_review";
    const evidence=Object.freeze(row) as unknown as UnknownRefundSettlementEvidence;
    if(evidence.status!=="settled"||evidence.refundId!==original.refundId||evidence.providerOrderId!==original.providerOrderId||
       evidence.accountScope!==original.accountScope||evidence.environment!==original.environment||evidence.amountMinor!==original.amountMinor||
       evidence.currency!==original.currency||evidence.dispatchAttemptId!==original.dispatchAttemptId||
       !id(evidence.providerReference)||(original.providerReference!==null&&evidence.providerReference!==original.providerReference)||
       !id(evidence.settlementReference)||!id(evidence.sourceVersion)||typeof evidence.settledAt!=="string"||evidence.settledAt.length!==24||evidence.settledAt.startsWith("0000")||
       !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(evidence.settledAt)||
       !Number.isFinite(Date.parse(evidence.settledAt))||new Date(evidence.settledAt).toISOString()!==evidence.settledAt)return "manual_review";
    const digest=createHash("sha256").update(JSON.stringify(["unknown-refund-settlement:v1",evidence.refundId,evidence.providerOrderId,evidence.accountScope,evidence.environment,evidence.amountMinor,evidence.currency,evidence.dispatchAttemptId,evidence.providerReference,evidence.settlementReference,evidence.sourceVersion,evidence.settledAt])).digest("hex");
    return await ports.store.recordUnknownSettlement(original,evidence,digest)===true?"settled":"manual_review";
  }catch{return "manual_review";}
}
