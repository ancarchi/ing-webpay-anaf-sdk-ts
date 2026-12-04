/** Manual reconciliation of an uncertain fiscal attempt. No POST and no signature assertion.
 * Operator identities and rights come from the authenticated host, not a public request body.
 * All store transitions must lock the attempt and invoice and append their audit event atomically.
 */
import {createHash} from "node:crypto";
import {ownData,instant,decisionSnapshot} from "./decisionSnapshot";
export interface FiscalReconciliationFacts {
  readonly documentId:string;readonly issuerCui:string;readonly buyerTaxId:string;
  readonly issueDate:string;readonly grossMinor:number;readonly currency:"RON"|"EUR";
}
export interface ReconciliationSource {
  readonly attemptId:string;readonly xmlSha256:string;readonly state:"uncertain"|"needs_operator";
  readonly facts:FiscalReconciliationFacts;
}
export interface ManualReconciliationDecision {
  readonly id:string;readonly attemptId:string;readonly requestedBy:string;readonly uploadIndex:string;
  readonly xmlSha256:string;readonly factsSha256:string;readonly evidenceSha256:string;
  readonly revision:number;readonly requestedAt:Date;readonly expiresAt:Date;readonly state:"pending"|"approved"|"rejected";
}
export interface ManualReconciliationStore {
  readSource(attemptId:string):Promise<ReconciliationSource|null>;
  /** Evidence digest is derived exclusively from authenticated operator evidence in the ledger. */
  currentEvidenceDigest(attemptId:string):Promise<string>;
  /** Transaction checks source/hash/facts/evidence; stores one pending decision and audit. */
  request(input:{attemptId:string;requestedBy:string;uploadIndex:string;xmlSha256:string;factsSha256:string;evidenceSha256:string;justification:string}):Promise<ManualReconciliationDecision>;
  readDecision(id:string):Promise<ManualReconciliationDecision|null>;
  /** One transaction rechecks revision, expiry, distinct actor, all evidence, no competing retry and
   * source state, then consumes the decision, reconciles attempt+invoice, and commits audit.
   * Manual evidence must not be labelled cryptographic or official verification.
   */
  approveAndReconcile(input:{id:string;expectedRevision:number;approverId:string;attemptId:string;uploadIndex:string;xmlSha256:string;factsSha256:string;evidenceSha256:string;now:Date}):Promise<boolean>;
}
const id=(v:unknown):v is string=>typeof v==="string"&&v.length>=1&&v.length<=128&&!/[^A-Za-z0-9._:@-]/.test(v);
const hash=(v:unknown):v is string=>typeof v==="string"&&v.length===64&&!/[^a-f0-9]/.test(v);
const digits=(v:unknown):v is string=>typeof v==="string"&&v.length>=1&&v.length<=32&&!/[^0-9]/.test(v);
function factsDigest(f:FiscalReconciliationFacts):string{
  f=ownData(f) as unknown as FiscalReconciliationFacts;
  if(!f||!id(f.documentId)||!digits(f.issuerCui)||!digits(f.buyerTaxId)||typeof f.issueDate!=="string"||
     f.issueDate.length!==10||f.issueDate.startsWith("0000")||!/^\d{4}-\d{2}-\d{2}$/.test(f.issueDate)||!Number.isSafeInteger(f.grossMinor)||f.grossMinor<=0||
     (f.currency!=="RON"&&f.currency!=="EUR"))throw Error("Invalid fiscal reconciliation facts");
  const date=new Date(f.issueDate+"T00:00:00Z");
  if(!Number.isFinite(date.getTime())||date.toISOString().slice(0,10)!==f.issueDate)throw Error("Invalid fiscal reconciliation date");
  return createHash("sha256").update(JSON.stringify(["manual-reconciliation:v1",f.documentId,f.issuerCui,f.buyerTaxId,f.issueDate,f.grossMinor,f.currency])).digest("hex");
}
function checkSource(source:ReconciliationSource|null,attemptId:string):ReconciliationSource{
  source=ownData(source) as unknown as ReconciliationSource|null;
  if(!source||source.attemptId!==attemptId||!hash(source.xmlSha256)||(source.state!=="uncertain"&&source.state!=="needs_operator"))throw Error("Uncertain fiscal source required");
  return source;
}
function validDecision(d:ManualReconciliationDecision):boolean{
  return !!d&&id(d.id)&&id(d.attemptId)&&id(d.requestedBy)&&digits(d.uploadIndex)&&hash(d.xmlSha256)&&hash(d.factsSha256)&&hash(d.evidenceSha256)&&
    Number.isSafeInteger(d.revision)&&d.revision>0&&d.state==="pending"&&d.requestedAt instanceof Date&&d.expiresAt instanceof Date&&
    Number.isFinite(d.requestedAt.getTime())&&Number.isFinite(d.expiresAt.getTime())&&d.expiresAt>d.requestedAt;
}
export async function requestManualReconciliation(store:ManualReconciliationStore,input:{
  attemptId:string;operatorId:string;uploadIndex:string;observedFacts:FiscalReconciliationFacts;justification:string;
}):Promise<ManualReconciliationDecision>{
  input=ownData(input) as unknown as typeof input;
  if(!input||!id(input.attemptId)||!id(input.operatorId)||!digits(input.uploadIndex)||typeof input.justification!=="string"||input.justification.trim().length<12||input.justification.length>2000)
    throw Error("Invalid manual reconciliation request");
  const observed=factsDigest(input.observedFacts);
  const source=checkSource(await store.readSource(input.attemptId),input.attemptId);
  const factsSha256=factsDigest(source.facts);
  if(observed!==factsSha256)throw Error("Observed document does not match original fiscal facts");
  const evidenceSha256=await store.currentEvidenceDigest(input.attemptId);
  if(!hash(evidenceSha256))throw Error("Missing trusted reconciliation evidence");
  const request={attemptId:input.attemptId,requestedBy:input.operatorId,uploadIndex:input.uploadIndex,xmlSha256:source.xmlSha256,factsSha256,evidenceSha256};
  const d=decisionSnapshot(await store.request({...request,justification:input.justification.trim()}));
  if(!d||!validDecision(d)||Object.entries(request).some(([k,v])=>d[k as keyof ManualReconciliationDecision]!==v))throw Error("Reconciliation request not durably confirmed");
  return d;
}
export async function approveManualReconciliation(store:ManualReconciliationStore,input:{id:string;approverId:string;now?:Date}):Promise<boolean>{
  input=ownData(input) as unknown as typeof input;
  if(!input||!id(input.id)||!id(input.approverId))throw Error("Invalid reconciliation approval");
  const now=instant(input.now??new Date());
  if(now===null)throw Error("Invalid reconciliation approval");
  const d=decisionSnapshot(await store.readDecision(input.id));
  if(!d||!validDecision(d)||d.id!==input.id||d.requestedBy===input.approverId||now<d.requestedAt.getTime()||now>=d.expiresAt.getTime())throw Error("Independent unexpired reconciliation approval required");
  const source=checkSource(await store.readSource(d.attemptId),d.attemptId);
  if(source.xmlSha256!==d.xmlSha256||factsDigest(source.facts)!==d.factsSha256||await store.currentEvidenceDigest(d.attemptId)!==d.evidenceSha256)
    throw Error("Reconciliation evidence changed");
  return await store.approveAndReconcile({id:d.id,expectedRevision:d.revision,approverId:input.approverId,attemptId:d.attemptId,uploadIndex:d.uploadIndex,xmlSha256:d.xmlSha256,factsSha256:d.factsSha256,evidenceSha256:d.evidenceSha256,now:new Date(now)})===true;
}
