/**
 * @file Isolated encrypted custody of unverified bank-source artifacts.
 * @remarks This archive DOES NOT authenticate a bank, settle an invoice,
 * authorize a payment or reconcile an ING transaction. Sources remain
 * quarantined until independently validated by a trusted adapter.
 */
import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from "node:crypto";
import { types } from "node:util";

/** Permitted unverified source kinds; formats describe content only. */
export type BankEvidenceSource =
  | { readonly kind: "bank_statement"; readonly format: "csv" | "camt052" | "mt940" | "mt942" }
  | { readonly kind: "merchant_report"; readonly format: "unqualified" };

/** Exact ownership and original byte digest of an unverified bank source. */
export interface BankEvidenceCandidate {
  readonly commandId: string;
  readonly accountScope: string;
  readonly actorSubject: string;
  readonly source: BankEvidenceSource;
  readonly sha256: string;
  readonly byteLength: number;
}

/** Opaque encrypted bytes; never store plaintext in the metadata ledger. */
export interface SealedBankEvidence {
  readonly objectId: string;
  readonly keyId: string;
  readonly sealedBytes: Uint8Array;
}

/** Persistent, atomic create-only storage boundary. */
export interface BankEvidenceStore {
  putIfAbsent(objectId: string, encrypted: SealedBankEvidence): Promise<"created" | "existing" | "outcome_unknown">;
  get(objectId: string): Promise<SealedBankEvidence | null>;
}

export type BankEvidenceArchiveResult =
  | { readonly kind: "archived_unverified" | "already_archived_unverified"; readonly objectId: string }
  | { readonly kind: "invalid_candidate" | "conflict" | "integrity_exception" | "outcome_unknown" };

/** Bounded and authenticated read-only inspection; no settlement verdict. */
export type BankEvidenceInspectResult =
  | { readonly kind: "intact_unverified"; readonly objectId: string; readonly sha256: string }
  | { readonly kind: "not_found" | "invalid_candidate" | "integrity_exception" | "outcome_unknown" };

/**
 * Creates quarantined encrypted bank evidence custody with two independent
 * 256-bit keys. Persist keys only in external secrets management.
 */
export function createBankEvidenceArchive(options: {
  readonly keyId: string;
  readonly encryptionKey: Uint8Array;
  readonly indexKey: Uint8Array;
  readonly store: BankEvidenceStore;
}) {
  options=ownRecord(options) as unknown as typeof options;
  if (!options || typeof options.keyId !== "string" || options.keyId.length<1 || options.keyId.length>32 || /[^A-Za-z0-9_-]/.test(options.keyId) ||
      types.isProxy(options.encryptionKey) || types.isProxy(options.indexKey) ||
      !(options.encryptionKey instanceof Uint8Array) || !(options.indexKey instanceof Uint8Array) ||
      options.encryptionKey.buffer instanceof SharedArrayBuffer || options.indexKey.buffer instanceof SharedArrayBuffer ||
      options.encryptionKey.byteLength !== 32 ||
      options.indexKey.byteLength !== 32) throw new Error("Invalid archive key configuration");
  const keyId=options.keyId,store=options.store;
  const encryptionKey = Buffer.from(options.encryptionKey);
  const indexKey = Buffer.from(options.indexKey);
  if (encryptionKey.equals(indexKey)) throw new Error("Bank source encryption and index keys must differ");
  const maxBytes = 2 * 1024 * 1024;

  function objectId(input: BankEvidenceCandidate): string {
    return createHmac("sha256", indexKey)
      .update(JSON.stringify(["bank-archive:v1", input.accountScope, input.commandId]))
      .digest("hex");
  }

  function aad(input: BankEvidenceCandidate, id: string): Buffer {
    return Buffer.from(JSON.stringify(["bank-archive:v1", id, keyId, input]));
  }

  function validBytes(bytes: Uint8Array): boolean {
    return bytes instanceof Uint8Array && !types.isProxy(bytes) &&
      bytes.byteLength > 0 && bytes.byteLength <= maxBytes &&
      !(typeof SharedArrayBuffer !== "undefined" && bytes.buffer instanceof SharedArrayBuffer);
  }

  function seal(input: BankEvidenceCandidate, bytes: Uint8Array): SealedBankEvidence {
    const id = objectId(input);
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", encryptionKey, iv);
    cipher.setAAD(aad(input, id));
    const payload = Buffer.concat([cipher.update(bytes), cipher.final()]);
    return { objectId: id, keyId,
      sealedBytes: Buffer.concat([iv, cipher.getAuthTag(), payload]) };
  }

  function open(input: BankEvidenceCandidate, stored: SealedBankEvidence): Buffer | null {
    try {
      const id = objectId(input);
      const row=plain(stored,["objectId","keyId","sealedBytes"]);
      if (!row) return null;
      stored=row as unknown as SealedBankEvidence;
      if (stored.objectId !== id || stored.keyId !== keyId ||
          !(stored.sealedBytes instanceof Uint8Array) || types.isProxy(stored.sealedBytes) || stored.sealedBytes.buffer instanceof SharedArrayBuffer ||
          stored.sealedBytes.byteLength < 12 + 16 + 1 ||
          stored.sealedBytes.byteLength > maxBytes + 28) return null;
      const sealed = Buffer.from(stored.sealedBytes);
      const decipher = createDecipheriv("aes-256-gcm", encryptionKey, sealed.subarray(0, 12));
      decipher.setAAD(aad(input, id));
      decipher.setAuthTag(sealed.subarray(12, 28));
      const bytes = Buffer.concat([decipher.update(sealed.subarray(28)), decipher.final()]);
      if (bytes.length !== input.byteLength ||
          createHash("sha256").update(bytes).digest("hex") !== input.sha256) {bytes.fill(0);return null;}
      return bytes;
    } catch {
      return null;
    }
  }

  return {
    identify(input:BankEvidenceCandidate): {kind:"identified_unverified";objectId:string}|{kind:"invalid_candidate"} {
      const candidate=normalizeBankEvidenceCandidate(input);
      return candidate?{kind:"identified_unverified",objectId:objectId(candidate)}:{kind:"invalid_candidate"};
    },
    /**
     * Archives original bytes as UNVERIFIED, idempotently, without external
     * network activity. Requires an immutable source candidate and exact hash.
     */
    async archive(input: BankEvidenceCandidate, suppliedBytes: Uint8Array): Promise<BankEvidenceArchiveResult> {
      const candidate=normalizeBankEvidenceCandidate(input);
      if (!candidate || !validBytes(suppliedBytes)) return { kind: "invalid_candidate" };
      input=candidate;
      const bytes = Buffer.from(suppliedBytes);
      if (bytes.length !== input.byteLength ||
          createHash("sha256").update(bytes).digest("hex") !== input.sha256) {
        bytes.fill(0);
        return { kind: "invalid_candidate" };
      }
      let encrypted:SealedBankEvidence;
      try {encrypted=seal(input,bytes);} finally {bytes.fill(0);}
      const id=encrypted.objectId;
      try {
        const result = await store.putIfAbsent(id, encrypted);
        if (result !== "created" && result !== "existing") return { kind: "outcome_unknown" };
        const saved = await store.get(id);
        const plaintext=saved===null?null:open(input,saved);
        if (!plaintext) return { kind: "integrity_exception" };
        plaintext.fill(0);
        return { kind: result === "existing" ? "already_archived_unverified" : "archived_unverified",
          objectId: id };
      } catch {
        return { kind: "outcome_unknown" };
      }
    },
    /**
     * Checks encrypted custody and exact hash only.
     * @returns Intact UNVERIFIED evidence or a conservative failure.
     */
    async inspect(input: BankEvidenceCandidate): Promise<BankEvidenceInspectResult> {
      const candidate=normalizeBankEvidenceCandidate(input);
      if (!candidate) return { kind: "invalid_candidate" };
      input=candidate;
      const id = objectId(input);
      try {
        const saved = await store.get(id);
        if (saved === null) return { kind: "not_found" };
        const plaintext = open(input, saved);
        if (!plaintext) return { kind: "integrity_exception" };
        plaintext.fill(0);
        return { kind: "intact_unverified", objectId: id, sha256: input.sha256 };
      } catch {
        return { kind: "outcome_unknown" };
      }
    },
  };
}

const idPattern=/^[A-Za-z0-9_-]{1,128}(?![\s\S])/;
const digestPattern=/^[a-f0-9]{64}(?![\s\S])/;
function ownRecord(value:unknown):Record<string,unknown>|null {
  if(!value||typeof value!=="object"||Array.isArray(value)||types.isProxy(value))return null;
  const proto=Object.getPrototypeOf(value);
  if(proto!==Object.prototype&&proto!==null)return null;
  const descriptors=Object.getOwnPropertyDescriptors(value);
  const keys=Reflect.ownKeys(descriptors);
  if(keys.some(k=>typeof k!=="string"||!descriptors[k].enumerable||!Object.hasOwn(descriptors[k],"value")))return null;
  return Object.fromEntries(keys.map(k=>[k,descriptors[k as string].value]));
}
function boundedArray(value:unknown,max:number):unknown[]|null {
  if(!Array.isArray(value)||types.isProxy(value)||value.length>max)return null;
  const result:unknown[]=[];
  for(let i=0;i<value.length;i++){
    const d=Object.getOwnPropertyDescriptor(value,String(i));
    if(!d||!Object.hasOwn(d,"value"))return null;
    result.push(d.value);
  }
  return result;
}
function plain(value:unknown,keys:readonly string[]):Record<string,unknown>|null {
  if(!value||typeof value!=="object"||Array.isArray(value)||types.isProxy(value))return null;
  const proto=Object.getPrototypeOf(value);
  if(proto!==Object.prototype&&proto!==null)return null;
  const descriptors=Object.getOwnPropertyDescriptors(value);
  const own=Reflect.ownKeys(descriptors);
  if(own.length!==keys.length||own.some(k=>typeof k!=="string"||!keys.includes(k)))return null;
  const out:Record<string,unknown>=Object.create(null);
  for(const k of keys){const d=descriptors[k];if(!d?.enumerable||!Object.hasOwn(d,"value"))return null;out[k]=d.value;}
  return out;
}
export function normalizeBankEvidenceCandidate(raw:unknown):BankEvidenceCandidate|null {
  const r=plain(raw,["commandId","accountScope","actorSubject","source","sha256","byteLength"]);
  if(!r)return null;
  const {commandId,accountScope,actorSubject,sha256,byteLength}=r;
  const source=plain(r.source,["kind","format"]);
  if(typeof commandId!=="string"||!idPattern.test(commandId)||typeof accountScope!=="string"||!idPattern.test(accountScope)||
     typeof actorSubject!=="string"||!idPattern.test(actorSubject)||typeof sha256!=="string"||!digestPattern.test(sha256)||
     typeof byteLength!=="number"||!Number.isSafeInteger(byteLength)||byteLength<1||byteLength>2*1024*1024||!source)return null;
  let normalized:BankEvidenceSource;
  if(source.kind==="bank_statement"&&(source.format==="csv"||source.format==="camt052"||source.format==="mt940"||source.format==="mt942")){
    normalized={kind:source.kind,format:source.format};
  }else if(source.kind==="merchant_report"&&source.format==="unqualified"){normalized={kind:source.kind,format:source.format};}
  else return null;
  return Object.freeze({commandId,accountScope,actorSubject,source:Object.freeze(normalized),sha256,byteLength});
}
export type BankEvidenceRecoveryResult =
  | {readonly kind:"inventory_intact_unverified"|"review_required";readonly manifestCount:number;readonly encryptedObjectCount:number;readonly intactUnverified:number;readonly missingOriginal:number;readonly corruptOriginal:number;readonly unlinkedEncrypted:number;readonly pendingTemporary:number}
  | {readonly kind:"outcome_unknown"};
/** Read-only diagnostic, not a settlement verdict or authorization to delete objects.
 * The ports must return complete snapshots with monotonic, non-reused revisions
 * whenever their inventories change. A moving or incomplete inventory cannot pass.
 */
export async function auditBankEvidenceRecovery(ports:{
  readonly ledger:{listUnverified():Promise<{kind:"complete";revision:string;manifests:readonly BankEvidenceCandidate[]}|{kind:"unavailable"}>};
  readonly archive:Pick<ReturnType<typeof createBankEvidenceArchive>,"identify"|"inspect">;
  readonly catalog:{listOpaqueObjects():Promise<{kind:"complete";revision:string;objectIds:readonly string[];pendingCount:number}|{kind:"unavailable"}>};
}):Promise<BankEvidenceRecoveryResult>{
  const unknown={kind:"outcome_unknown"} as const;
  const max=10000;
  const revision=(x:unknown):x is string=>typeof x==="string"&&x.length>=1&&x.length<=128&&!/[^A-Za-z0-9._:-]/.test(x);
  const {ledger,archive,catalog:catalogPort}=ports;
  function rows(raw:unknown){
    const row=ownRecord(raw);
    if(!row||row.kind!=="complete"||!revision(row.revision))return null;
    const manifests=boundedArray(row.manifests,max);
    if(!manifests)return null;
    const items:BankEvidenceCandidate[]=[],keys=new Set<string>();
    for(const value of manifests){
      const c=normalizeBankEvidenceCandidate(value);
      if(!c)return null;
      const key=JSON.stringify([c.accountScope,c.commandId]);
      if(keys.has(key))return null;
      keys.add(key);items.push(c);
    }
    return {items,snapshot:JSON.stringify([row.revision,items.map(x=>JSON.stringify(x)).sort()])};
  }
  function objects(raw:unknown){
    const row=ownRecord(raw);
    if(!row||row.kind!=="complete"||!revision(row.revision)||typeof row.pendingCount!=="number"||
       !Number.isSafeInteger(row.pendingCount)||row.pendingCount<0||row.pendingCount>max)return null;
    const values=boundedArray(row.objectIds,max);
    if(!values)return null;
    const ids=new Set<string>();
    for(const id of values){if(typeof id!=="string"||!digestPattern.test(id)||ids.has(id))return null;ids.add(id);}
    return {ids,pending:row.pendingCount,snapshot:JSON.stringify([row.revision,[...ids].sort(),row.pendingCount])};
  }
  try {
    const first=rows(await ledger.listUnverified()),catalog=objects(await catalogPort.listOpaqueObjects());
    if(!first||!catalog)return unknown;
    let intact=0,missing=0,corrupt=0;const linked=new Set<string>();
    for(const c of first.items){
      const identified=ownRecord(archive.identify(c));
      if(!identified||identified.kind!=="identified_unverified"||typeof identified.objectId!=="string"||!digestPattern.test(identified.objectId)||linked.has(identified.objectId))return unknown;
      const id=identified.objectId;linked.add(id);
      const inspected=ownRecord(await archive.inspect(c));
      if(!inspected)return unknown;
      if(inspected.kind==="intact_unverified"&&inspected.objectId===id&&inspected.sha256===c.sha256&&catalog.ids.has(id))intact++;
      else if(inspected.kind==="not_found"&&!catalog.ids.has(id))missing++;
      else if(inspected.kind==="integrity_exception"&&catalog.ids.has(id))corrupt++;
      else return unknown;
    }
    const last=rows(await ledger.listUnverified()),after=objects(await catalogPort.listOpaqueObjects());
    if(!last||!after||last.snapshot!==first.snapshot||after.snapshot!==catalog.snapshot)return unknown;
    const unlinked=[...catalog.ids].filter(x=>!linked.has(x)).length;
    return Object.freeze({kind:missing+corrupt+unlinked+catalog.pending===0?"inventory_intact_unverified":"review_required",
      manifestCount:first.items.length,encryptedObjectCount:catalog.ids.size,intactUnverified:intact,missingOriginal:missing,corruptOriginal:corrupt,unlinkedEncrypted:unlinked,pendingTemporary:catalog.pending});
  }catch{return unknown;}
}

/** Atomic manifest insertion or exact replay, scoped by account and command.
 * Enforce uniqueness of account scope, source kind and original byte digest:
 * identical content under a different command conflicts. A conflicting manifest
 * must never be overwritten. No settlement authority.
 */
export interface BankEvidenceManifestStore {
  register(candidate: BankEvidenceCandidate): Promise<
    | { readonly kind: "recorded" | "replayed"; readonly candidate: BankEvidenceCandidate }
    | { readonly kind: "conflict" | "outcome_unknown" }
  >;
}

export type BankEvidenceAdmissionResult =
  | { readonly kind: "quarantined_unverified"; readonly objectId: string; readonly sha256: string }
  | { readonly kind: "invalid_candidate" | "not_authorized" | "conflict" | "integrity_exception" | "outcome_unknown" };

/** Verify encrypted custody before registering the immutable manifest.
 * Caller authorization must bind the actor and account to the intake command.
 * A lost DB acknowledgement leaves the original intact for exact replay.
 * Never delete an unlinked object or infer bank origin from this result.
 */
export async function admitBankEvidence(
  raw: unknown, suppliedBytes: Uint8Array,
  ports: {
    readonly authorize: (candidate: BankEvidenceCandidate) => Promise<boolean>;
    readonly archive: Pick<ReturnType<typeof createBankEvidenceArchive>, "archive" | "identify" | "inspect">;
    readonly manifest: BankEvidenceManifestStore;
  },
): Promise<BankEvidenceAdmissionResult> {
  let bytes: Buffer | undefined;
  try {
    const candidate=normalizeBankEvidenceCandidate(raw);
    if(!candidate || types.isProxy(suppliedBytes) || !(suppliedBytes instanceof Uint8Array) ||
       suppliedBytes.buffer instanceof SharedArrayBuffer || suppliedBytes.byteLength!==candidate.byteLength)
      return {kind:"invalid_candidate"};
    bytes=Buffer.from(suppliedBytes);
    if(createHash("sha256").update(bytes).digest("hex")!==candidate.sha256)
      return {kind:"invalid_candidate"};
    const {authorize,archive,manifest}=ports;
    if(await authorize(candidate)!==true)return {kind:"not_authorized"};
    const identified=ownRecord(archive.identify(candidate));
    if(!identified || identified.kind!=="identified_unverified" || typeof identified.objectId!=="string" || !digestPattern.test(identified.objectId))
      return {kind:"integrity_exception"};
    const objectId=identified.objectId;
    const stored=ownRecord(await archive.archive(candidate,Buffer.from(bytes)));
    if(!stored)return {kind:"integrity_exception"};
    if(stored.kind!=="archived_unverified" && stored.kind!=="already_archived_unverified")
      return {kind:stored.kind==="conflict"?"conflict":stored.kind==="outcome_unknown"?"outcome_unknown":"integrity_exception"};
    if(stored.objectId!==objectId)return {kind:"integrity_exception"};
    const readback=ownRecord(await archive.inspect(candidate));
    if(!readback)return {kind:"integrity_exception"};
    if(readback.kind==="outcome_unknown")return {kind:"outcome_unknown"};
    if(readback.kind!=="intact_unverified" || readback.objectId!==objectId ||
       readback.sha256!==candidate.sha256)return {kind:"integrity_exception"};
    const registered=await manifest.register(candidate);
    const failure=plain(registered,["kind"]);
    if(failure?.kind==="conflict")return {kind:"conflict"};
    if(failure?.kind==="outcome_unknown")return {kind:"outcome_unknown"};
    const receipt=plain(registered,["kind","candidate"]);
    if(!receipt || (receipt.kind!=="recorded" && receipt.kind!=="replayed"))
      return {kind:"integrity_exception"};
    const echoed=normalizeBankEvidenceCandidate(receipt.candidate);
    if(!echoed || JSON.stringify(echoed)!==JSON.stringify(candidate))return {kind:"integrity_exception"};
    return {kind:"quarantined_unverified",objectId,sha256:candidate.sha256};
  }catch{return {kind:"outcome_unknown"};}
  finally{bytes?.fill(0);}
}
