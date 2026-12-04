import { createHash, createHmac } from "node:crypto";
import { admitBankEvidence, auditBankEvidenceRecovery, createBankEvidenceArchive, type BankEvidenceCandidate, type BankEvidenceStore,
  type SealedBankEvidence } from "../../src/modules/payments/safety/bankEvidenceArchive";
const bytes = Buffer.from("sample test banking data - UNVERIFIED");
const candidate: BankEvidenceCandidate = {
  commandId: "claim-1", accountScope: "merchant-1", actorSubject: "operator-1",
  source: { kind: "bank_statement", format: "csv" },
  sha256: createHash("sha256").update(bytes).digest("hex"), byteLength: bytes.length,
};
function setup() {
  const values = new Map<string, SealedBankEvidence>();
  const store: BankEvidenceStore = {
    putIfAbsent: jest.fn(async (id, encrypted) => {
      if (values.has(id)) return "existing" as const;
      values.set(id, encrypted);
      return "created" as const;
    }),
    get: jest.fn(async id => values.get(id) ?? null),
  };
  const archive = createBankEvidenceArchive({
    keyId: "v1", encryptionKey: Buffer.alloc(32, 0x91),
    indexKey: Buffer.alloc(32, 0x28), store,
  });
  return { archive, store, values };
}
describe("isolated bank evidence quarantine", () => {
  it("stores exact source bytes encrypted and never makes them payment proof", async () => {
    const { archive, values } = setup();
    const result = await archive.archive(candidate, bytes);
    expect(result.kind).toBe("archived_unverified");
    expect(JSON.stringify([...values.values()].map(x => Buffer.from(x.sealedBytes).toString("hex"))))
      .not.toContain(bytes.toString("hex"));
    expect(await archive.inspect(candidate)).toMatchObject({kind:"intact_unverified",sha256:candidate.sha256});
  });
  it("does not duplicate an archived original and rejects a claim with changed metadata", async () => {
    const { archive } = setup();
    expect((await archive.archive(candidate,bytes)).kind).toBe("archived_unverified");
    expect((await archive.archive(candidate,bytes)).kind).toBe("already_archived_unverified");
    expect((await archive.archive({...candidate,actorSubject:"other-actor"},bytes)).kind).toBe("integrity_exception");
  });
  it("rejects mismatched SHA, oversized bytes and unsupported file formats", async () => {
    const {archive,store}=setup();
    expect((await archive.archive({...candidate,sha256:"a".repeat(64)},bytes)).kind).toBe("invalid_candidate");
    expect((await archive.archive(candidate,Buffer.alloc(2*1024*1024+1))).kind).toBe("invalid_candidate");
    expect((await archive.archive({...candidate,source:{kind:"bank_statement",format:"zip" as "csv"}},bytes)).kind)
      .toBe("invalid_candidate");
    expect(store.putIfAbsent).not.toHaveBeenCalled();
  });
  it("rejects tampering and different account scope", async () => {
    const {archive,values}=setup();
    await archive.archive(candidate,bytes);
    const [id,record]=[...values.entries()][0];
    const tampered=Buffer.from(record.sealedBytes);
    tampered[32]^=0x02;
    values.set(id,{...record,sealedBytes:tampered});
    expect((await archive.inspect(candidate)).kind).toBe("integrity_exception");
    expect((await archive.inspect({...candidate,accountScope:"merchant-2"})).kind).toBe("not_found");
  });
  it("requires separate 256-bit keys", () => {
    const key=Buffer.alloc(32,1);
    expect(()=>createBankEvidenceArchive({keyId:"same",encryptionKey:key,indexKey:key,store:setup().store})).toThrow();
  });
});

describe("read-only encrypted archive recovery",()=>{
  const other={...candidate,commandId:"claim-2"};
  function recovery(f:ReturnType<typeof setup>,manifests:BankEvidenceCandidate[]=[candidate]){
    return {archive:f.archive,ledger:{listUnverified:jest.fn(async()=>({kind:"complete" as const,revision:"1",manifests}))},
      catalog:{listOpaqueObjects:jest.fn(async()=>({kind:"complete" as const,revision:"1",objectIds:[...f.values.keys()],pendingCount:0}))}};
  }
  it("reports intact inventory without making a payment claim",async()=>{
    const f=setup();await f.archive.archive(candidate,bytes);
    expect(await auditBankEvidenceRecovery(recovery(f))).toEqual({kind:"inventory_intact_unverified",manifestCount:1,encryptedObjectCount:1,intactUnverified:1,missingOriginal:0,corruptOriginal:0,unlinkedEncrypted:0,pendingTemporary:0});
  });
  it("counts missing, corrupted, unlinked and temporary artifacts without deletion",async()=>{
    const f=setup();await f.archive.archive(candidate,bytes);await f.archive.archive(other,bytes);
    const [key,stored]=[...f.values.entries()][0];const altered=Buffer.from(stored.sealedBytes);altered[15]^=1;f.values.set(key,{...stored,sealedBytes:altered});
    const p=recovery(f,[candidate,{...candidate,commandId:"missing"}]);
    p.catalog.listOpaqueObjects.mockImplementation(async()=>({kind:"complete",revision:"1",objectIds:[...f.values.keys()],pendingCount:2}));
    expect(await auditBankEvidenceRecovery(p)).toEqual({kind:"review_required",manifestCount:2,encryptedObjectCount:2,intactUnverified:0,missingOriginal:1,corruptOriginal:1,unlinkedEncrypted:1,pendingTemporary:2});
    expect(f.values.size).toBe(2);
  });
  it("rejects moving or duplicate inventory snapshots",async()=>{
    const f=setup();await f.archive.archive(candidate,bytes);const p=recovery(f);
    p.ledger.listUnverified.mockResolvedValueOnce({kind:"complete",revision:"0",manifests:[candidate]});
    expect(await auditBankEvidenceRecovery(p)).toEqual({kind:"outcome_unknown"});
    expect(await auditBankEvidenceRecovery(recovery(f,[candidate,candidate]))).toEqual({kind:"outcome_unknown"});
  });
  it("rejects unknown write acknowledgements and non-data candidates",async()=>{
    const f=setup();const getter=jest.fn(()=>candidate.commandId);
    const malformed={...candidate};Object.defineProperty(malformed,"commandId",{get:getter,enumerable:true});
    expect(await f.archive.archive(malformed,bytes)).toEqual({kind:"invalid_candidate"});expect(getter).not.toHaveBeenCalled();
    f.store.putIfAbsent=async(id,value)=>{f.values.set(id,value);return "unexpected" as "created";};
    expect(await f.archive.archive(candidate,bytes)).toEqual({kind:"outcome_unknown"});
  });
  it("accepts a maximum sized encrypted artifact and canonical metadata ordering",async()=>{
    const f=setup(),big=Buffer.alloc(2*1024*1024,4);
    const c={...candidate,sha256:createHash("sha256").update(big).digest("hex"),byteLength:big.length};
    expect((await f.archive.archive(c,big)).kind).toBe("archived_unverified");
    const reordered={byteLength:c.byteLength,sha256:c.sha256,source:c.source,actorSubject:c.actorSubject,accountScope:c.accountScope,commandId:c.commandId};
    expect((await f.archive.inspect(reordered)).kind).toBe("intact_unverified");
  });
});

describe("bank source manifest admission",()=>{
  function admission(){
    const f=setup();
    const records=new Map<string,BankEvidenceCandidate>();
    const register=jest.fn(async(c:BankEvidenceCandidate)=>{
      const previous=records.get(c.commandId);
      if(previous)return {kind:"replayed" as const,candidate:previous};
      records.set(c.commandId,c);
      return {kind:"recorded" as const,candidate:c};
    });
    return {...f,records,ports:{archive:f.archive,authorize:jest.fn(async()=>true),manifest:{register}}};
  }
  it("registers the exact manifest only after verified encrypted custody and replays",async()=>{
    const f=admission();
    const a=await admitBankEvidence(candidate,bytes,f.ports);
    expect(a.kind).toBe("quarantined_unverified");
    expect(await admitBankEvidence(candidate,bytes,f.ports)).toEqual(a);
    expect(f.records.size).toBe(1);
    expect(f.values.size).toBe(1);
    expect(bytes.toString()).toBe("sample test banking data - UNVERIFIED");
  });
  it("does not write an archive or manifest without literal authorization",async()=>{
    const f=admission();f.ports.authorize.mockResolvedValue(false);
    expect(await admitBankEvidence(candidate,bytes,f.ports)).toEqual({kind:"not_authorized"});
    expect(f.store.putIfAbsent).not.toHaveBeenCalled();
    expect(f.ports.manifest.register).not.toHaveBeenCalled();
  });
  it("blocks invalid source bytes and corrupt custody before manifest insertion",async()=>{
    const f=admission();
    expect(await admitBankEvidence({...candidate,sha256:"a".repeat(64)},bytes,f.ports)).toEqual({kind:"invalid_candidate"});
    await f.archive.archive(candidate,bytes);
    const [key,record]=[...f.values.entries()][0];
    const corrupt=Buffer.from(record.sealedBytes);corrupt[15]^=1;
    f.values.set(key,{...record,sealedBytes:corrupt});
    expect(await admitBankEvidence(candidate,bytes,f.ports)).toEqual({kind:"integrity_exception"});
    expect(f.ports.manifest.register).not.toHaveBeenCalled();
  });
  it("rejects a mismatched manifest acknowledgement",async()=>{
    const f=admission();
    f.ports.manifest.register.mockResolvedValueOnce({kind:"recorded",candidate:{...candidate,accountScope:"other"}});
    expect(await admitBankEvidence(candidate,bytes,f.ports)).toEqual({kind:"integrity_exception"});
    expect(f.values.size).toBe(1);
  });
  it("recovers a lost manifest acknowledgement by exact replay without deleting original",async()=>{
    const f=admission();
    f.ports.manifest.register.mockImplementationOnce(async c=>{f.records.set(c.commandId,c);throw Error("lost acknowledgement");});
    expect(await admitBankEvidence(candidate,bytes,f.ports)).toEqual({kind:"outcome_unknown"});
    expect(f.values.size).toBe(1);
    expect((await admitBankEvidence(candidate,bytes,f.ports)).kind).toBe("quarantined_unverified");
    expect(f.records.size).toBe(1);
  });
});

it("rejects invalid candidate descriptors and validates all supported source kinds",async()=>{
  const f=setup();
  for(const c of [null,[],Object.create(candidate),new Proxy(candidate,{}),{...candidate,extra:true},Object.defineProperty({...candidate},"commandId",{enumerable:false}),{...candidate,source:{...candidate.source,extra:true}},...[
    {commandId:1},{commandId:""},{accountScope:1},{accountScope:""},{actorSubject:1},{actorSubject:""},{sha256:1},{sha256:"bad"},{byteLength:"1"},{byteLength:1.5},{byteLength:0},{byteLength:2097153}
  ].map(p=>({...candidate,...p}))]){
    expect(f.archive.identify(c as BankEvidenceCandidate)).toEqual({kind:"invalid_candidate"});
    expect(await f.archive.inspect(c as BankEvidenceCandidate)).toEqual({kind:"invalid_candidate"});
  }
  for(const source of [{kind:"bank_statement",format:"camt052"},{kind:"bank_statement",format:"mt940"},{kind:"bank_statement",format:"mt942"},{kind:"merchant_report",format:"unqualified"}] as const){
    expect(f.archive.identify({...candidate,source}).kind).toBe("identified_unverified");
  }
  expect(f.store.get).not.toHaveBeenCalled();
});
it("rejects malformed encrypted objects and handles uncertain archive reads",async()=>{
  const f=setup();
  await f.archive.archive(candidate,bytes);const [id,stored]=[...f.values.entries()][0];
  for(const patch of [{objectId:"foreign"},{keyId:"foreign"},{sealedBytes:"bad"},{sealedBytes:Buffer.alloc(28)},{sealedBytes:Buffer.alloc(2097152+29)},{sealedBytes:new Uint8Array(new SharedArrayBuffer(32))},{sealedBytes:new Proxy(stored.sealedBytes,{})}]){
    f.values.set(id,{...stored,...patch} as SealedBankEvidence);
    expect(await f.archive.inspect(candidate)).toEqual({kind:"integrity_exception"});
  }
  f.values.set(id,stored);
  (f.store.get as jest.Mock).mockRejectedValueOnce(Error("offline"));
  expect(await f.archive.inspect(candidate)).toEqual({kind:"outcome_unknown"});
  (f.store.get as jest.Mock).mockResolvedValueOnce(null);
  expect(await f.archive.archive(candidate,bytes)).toEqual({kind:"integrity_exception"});
  (f.store.putIfAbsent as jest.Mock).mockRejectedValueOnce(Error("offline"));
  expect(await f.archive.archive(candidate,bytes)).toEqual({kind:"outcome_unknown"});
});
it("checks invalid key configuration and input byte types before storage",async()=>{
  const f=setup(),config={keyId:"v1",encryptionKey:Buffer.alloc(32,1),indexKey:Buffer.alloc(32,2),store:f.store};
  for(const patch of [{keyId:"bad id"},{keyId:1},{encryptionKey:"bad"},{indexKey:"bad"},{encryptionKey:Buffer.alloc(31)},{indexKey:Buffer.alloc(31)},{encryptionKey:new Uint8Array(new SharedArrayBuffer(32))},{indexKey:new Uint8Array(new SharedArrayBuffer(32))}]){
    expect(()=>createBankEvidenceArchive({...config,...patch} as typeof config)).toThrow();
  }
  for(const b of [Buffer.alloc(0),Buffer.alloc(1),new Uint8Array(new SharedArrayBuffer(bytes.length)),new Proxy(bytes,{}),"bad"]){
    expect(await f.archive.archive(candidate,b as Uint8Array)).toEqual({kind:"invalid_candidate"});
  }
  expect(f.store.putIfAbsent).not.toHaveBeenCalled();
});
it("requires complete, stable inventories and rejects malformed archive observations",async()=>{
  const f=setup();await f.archive.archive(candidate,bytes);
  const id=[...f.values.keys()][0],manifest={kind:"complete" as const,revision:"1",manifests:[candidate]},catalog={kind:"complete" as const,revision:"1",objectIds:[id],pendingCount:0};
  const p={archive:f.archive,ledger:{listUnverified:jest.fn(async()=>manifest)},catalog:{listOpaqueObjects:jest.fn(async()=>catalog)}};
  for(const patch of [null,{kind:"unavailable"},{...manifest,revision:"bad rev"},{...manifest,manifests:null},{...manifest,manifests:[null]},{...manifest,manifests:Array(10001).fill(candidate)}]){
    (p.ledger.listUnverified as jest.Mock).mockResolvedValueOnce(patch);
    expect(await auditBankEvidenceRecovery(p)).toEqual({kind:"outcome_unknown"});
  }
  for(const patch of [null,{kind:"unavailable"},{...catalog,revision:"bad rev"},{...catalog,objectIds:null},{...catalog,objectIds:[id,id]},{...catalog,objectIds:[123]},{...catalog,objectIds:["bad"]},{...catalog,pendingCount:-1},{...catalog,pendingCount:1.5},{...catalog,pendingCount:10001}]){
    (p.catalog.listOpaqueObjects as jest.Mock).mockResolvedValueOnce(patch);
    expect(await auditBankEvidenceRecovery(p)).toEqual({kind:"outcome_unknown"});
  }
  for(const value of [{kind:"not_found"},{kind:"outcome_unknown"},{kind:"intact_unverified",objectId:id,sha256:"bad"},{kind:"intact_unverified",objectId:"bad",sha256:candidate.sha256}]){
    expect(await auditBankEvidenceRecovery({...p,archive:{...f.archive,inspect:async()=>value as Awaited<ReturnType<typeof f.archive.inspect>>}})).toEqual({kind:"outcome_unknown"});
  }
  (p.catalog.listOpaqueObjects as jest.Mock).mockResolvedValueOnce(catalog).mockResolvedValueOnce({...catalog,revision:"2"});
  expect(await auditBankEvidenceRecovery(p)).toEqual({kind:"outcome_unknown"});
  p.ledger.listUnverified.mockRejectedValueOnce(Error("offline"));
  expect(await auditBankEvidenceRecovery(p)).toEqual({kind:"outcome_unknown"});
});
it("fails closed on inconsistent manifest and archive acknowledgements",async()=>{
  const f=setup(),id=f.archive.identify(candidate);
  if(id.kind!=="identified_unverified")throw Error("invalid fixture");
  const ports={archive:f.archive,authorize:jest.fn(async()=>true),manifest:{register:jest.fn(async(c:BankEvidenceCandidate)=>({kind:"recorded" as const,candidate:c}))}};
  for(const receipt of [{kind:"conflict"},{kind:"outcome_unknown"},null,{kind:"unknown",candidate},{kind:"recorded",candidate:null}]){
    (ports.manifest.register as jest.Mock).mockResolvedValueOnce(receipt);
    const kind=receipt?.kind==="conflict"?"conflict":receipt?.kind==="outcome_unknown"?"outcome_unknown":"integrity_exception";
    expect(await admitBankEvidence(candidate,bytes,ports)).toEqual({kind});
  }
  for(const value of [{kind:"conflict"},{kind:"outcome_unknown"},{kind:"integrity_exception"},{kind:"archived_unverified",objectId:"other"}]){
    const archive={...f.archive,archive:async()=>value as Awaited<ReturnType<typeof f.archive.archive>>};
    const kind=value.kind==="conflict"?"conflict":value.kind==="outcome_unknown"?"outcome_unknown":"integrity_exception";
    expect(await admitBankEvidence(candidate,bytes,{...ports,archive})).toEqual({kind});
  }
  for(const value of [{kind:"outcome_unknown"},{kind:"not_found"},{kind:"intact_unverified",objectId:id.objectId,sha256:"bad"}]){
    const archive={...f.archive,inspect:async()=>value as Awaited<ReturnType<typeof f.archive.inspect>>};
    expect(await admitBankEvidence(candidate,bytes,{...ports,archive})).toEqual({kind:value.kind==="outcome_unknown"?"outcome_unknown":"integrity_exception"});
  }
});

it("derives the exact tenant and command scoped HMAC object ID independently",()=>{
  const {createHmac}=require("node:crypto") as typeof import("node:crypto");
  const f=setup();
  const id=createHmac("sha256",Buffer.alloc(32,0x28)).update(JSON.stringify(["bank-archive:v1",candidate.accountScope,candidate.commandId])).digest("hex");
  expect(f.archive.identify(candidate)).toEqual({kind:"identified_unverified",objectId:id});
  expect(f.archive.identify({...candidate,commandId:"claim-2"})).not.toEqual(f.archive.identify(candidate));
});
it("enforces source type and format independently and accepts plain null prototype records",()=>{
  const f=setup();
  for(const source of [{kind:"unknown",format:"csv"},{kind:"merchant_report",format:"csv"},{kind:"bank_statement",format:"unqualified"},{kind:"bank_statement",format:null},{kind:123,format:"csv"}]){
    expect(f.archive.identify({...candidate,source} as BankEvidenceCandidate)).toEqual({kind:"invalid_candidate"});
  }
  expect(f.archive.identify(Object.assign(Object.create(null),candidate))).toEqual(f.archive.identify(candidate));
  const bad=Object.create(null);Object.assign(bad,candidate);delete bad.actorSubject;bad.unexpected="operator-1";
  expect(f.archive.identify(bad)).toEqual({kind:"invalid_candidate"});
});
it("validates each supplied key and admission byte boundary independently",async()=>{
  const f=setup(),config={keyId:"v1",encryptionKey:Buffer.alloc(32,1),indexKey:Buffer.alloc(32,2),store:f.store};
  for(const patch of [{encryptionKey:Buffer.alloc(33)},{indexKey:Buffer.alloc(33)},{encryptionKey:new Proxy(config.encryptionKey,{})},{indexKey:new Proxy(config.indexKey,{})}]){
    expect(()=>createBankEvidenceArchive({...config,...patch})).toThrow();
  }
  const ports={archive:f.archive,authorize:jest.fn(async()=>true),manifest:{register:jest.fn(async(c:BankEvidenceCandidate)=>({kind:"recorded" as const,candidate:c}))}};
  for(const b of [Buffer.alloc(bytes.length-1),Buffer.alloc(bytes.length+1),new Uint8Array(new SharedArrayBuffer(bytes.length)),new Proxy(bytes,{}),"bad"]){
    expect(await admitBankEvidence(candidate,b as Uint8Array,ports)).toEqual({kind:"invalid_candidate"});
  }
  expect(await admitBankEvidence(null,bytes,ports)).toEqual({kind:"invalid_candidate"});
  expect(ports.authorize).not.toHaveBeenCalled();
  expect(ports.manifest.register).not.toHaveBeenCalled();
});
it("requires exact independently confirmed archive identity before storage or manifest registration",async()=>{
  const f=setup();
  const id=f.archive.identify(candidate);
  if(id.kind!=="identified_unverified")throw Error("fixture");
  const register=jest.fn(async(c:BankEvidenceCandidate)=>({kind:"recorded" as const,candidate:c}));
  const ports={archive:f.archive,authorize:jest.fn(async()=>true),manifest:{register}};
  for(const value of [{kind:"invalid_candidate"},{kind:"identified_unverified",objectId:"bad"}]){
    const archive={...f.archive,identify:()=>value as ReturnType<typeof f.archive.identify>};
    expect(await admitBankEvidence(candidate,bytes,{...ports,archive})).toEqual({kind:"integrity_exception"});
    expect(f.store.putIfAbsent).not.toHaveBeenCalled();
  }
  const foreign={...f.archive,inspect:async()=>({kind:"intact_unverified" as const,objectId:"b".repeat(64),sha256:candidate.sha256})};
  expect(await admitBankEvidence(candidate,bytes,{...ports,archive:foreign})).toEqual({kind:"integrity_exception"});
  expect(register).not.toHaveBeenCalled();
  expect(await admitBankEvidence(candidate,bytes,ports)).toEqual({kind:"quarantined_unverified",objectId:id.objectId,sha256:candidate.sha256});
});
it("rejects contradictory inventory snapshots and archive identities independently",async()=>{
  const f=setup();await f.archive.archive(candidate,bytes);
  const id=[...f.values.keys()][0];
  const manifest={kind:"complete" as const,revision:"rev-1",manifests:[candidate]};
  const catalog={kind:"complete" as const,revision:"rev-1",objectIds:[id],pendingCount:0};
  const p={archive:f.archive,ledger:{listUnverified:jest.fn(async()=>manifest)},catalog:{listOpaqueObjects:jest.fn(async()=>catalog)}};
  for(const patch of [{revision:123},{manifests:new Proxy([candidate],{})}]){
    (p.ledger.listUnverified as jest.Mock).mockResolvedValueOnce({...manifest,...patch});
    expect(await auditBankEvidenceRecovery(p)).toEqual({kind:"outcome_unknown"});
  }
  for(const patch of [{revision:123},{objectIds:new Proxy([id],{})},{objectIds:Array(10001).fill(id)}]){
    (p.catalog.listOpaqueObjects as jest.Mock).mockResolvedValueOnce({...catalog,...patch});
    expect(await auditBankEvidenceRecovery(p)).toEqual({kind:"outcome_unknown"});
  }
  for(const value of [{kind:"invalid_candidate"},{kind:"identified_unverified",objectId:"bad"},{kind:"identified_unverified",objectId:123}]){
    expect(await auditBankEvidenceRecovery({...p,archive:{...f.archive,identify:()=>value as ReturnType<typeof f.archive.identify>}})).toEqual({kind:"outcome_unknown"});
  }
  p.catalog.listOpaqueObjects.mockResolvedValue({...catalog,objectIds:[]});
  expect(await auditBankEvidenceRecovery(p)).toEqual({kind:"outcome_unknown"});
  expect(await auditBankEvidenceRecovery({...p,archive:{...f.archive,inspect:async()=>({kind:"integrity_exception" as const})}})).toEqual({kind:"outcome_unknown"});
});

describe("independent archive authentication and recovery boundaries",()=>{
  it("rejects authenticated ciphertext with independently incorrect plaintext length or digest",async()=>{
    const {createCipheriv}=require("node:crypto") as typeof import("node:crypto");
    const f=setup(),identified=f.archive.identify(candidate);
    if(identified.kind!=="identified_unverified")throw Error("fixture");
    const id=identified.objectId;
    for(const [claim,plaintext] of [
      [{...candidate,byteLength:bytes.length+1},bytes],
      [candidate,Buffer.alloc(bytes.length,0x45)],
    ] as const){
      const iv=Buffer.alloc(12,3),cipher=createCipheriv("aes-256-gcm",Buffer.alloc(32,0x91),iv);
      cipher.setAAD(Buffer.from(JSON.stringify(["bank-archive:v1",id,"v1",claim])));
      const payload=Buffer.concat([cipher.update(plaintext),cipher.final()]);
      f.values.set(id,{objectId:id,keyId:"v1",sealedBytes:Buffer.concat([iv,cipher.getAuthTag(),payload])});
      expect(await f.archive.inspect(claim)).toEqual({kind:"integrity_exception"});
    }
  });
  it("rejects non-data candidate shapes, including equal-size symbol and unexpected fields",()=>{
    const f=setup();
    const {commandId,...rest}=candidate;
    for(const raw of [123,true,"candidate",{...rest,[Symbol("commandId")]:commandId},{...rest,unexpected:commandId}]){
      expect(f.archive.identify(raw as unknown as BankEvidenceCandidate)).toEqual({kind:"invalid_candidate"});
    }
  });
  it("rejects shared-memory inputs even when the bytes and digest are otherwise correct",async()=>{
    const f=setup(),shared=new Uint8Array(new SharedArrayBuffer(bytes.length));
    shared.set(bytes);
    expect(await f.archive.archive(candidate,shared)).toEqual({kind:"invalid_candidate"});
    expect(f.store.putIfAbsent).not.toHaveBeenCalled();
    const empty={...candidate,byteLength:1,sha256:createHash("sha256").update(Buffer.from([1])).digest("hex")};
    expect(await f.archive.archive(empty,Uint8Array.from([1]))).toMatchObject({kind:"archived_unverified"});
  });
  it("does not inspect incomplete inventories even if their other fields are valid",async()=>{
    const f=setup();await f.archive.archive(candidate,bytes);
    const id=[...f.values.keys()][0];
    const manifest={kind:"complete" as const,revision:"rev-1",manifests:[candidate]};
    const catalog={kind:"complete" as const,revision:"rev-1",objectIds:[id],pendingCount:0};
    const identify=jest.spyOn(f.archive,"identify"),inspect=jest.spyOn(f.archive,"inspect");
    const p={archive:f.archive,ledger:{listUnverified:jest.fn(async()=>manifest)},catalog:{listOpaqueObjects:jest.fn(async()=>catalog)}};
    for(const patch of [{kind:"unavailable"},{revision:"bad rev"},{revision:1},{manifests:123},{manifests:Array(10001).fill(candidate)}]){
      (p.ledger.listUnverified as jest.Mock).mockResolvedValueOnce({...manifest,...patch});
      expect(await auditBankEvidenceRecovery(p)).toEqual({kind:"outcome_unknown"});
      expect(identify).not.toHaveBeenCalled();expect(inspect).not.toHaveBeenCalled();
    }
    for(const patch of [{kind:"unavailable"},{revision:"bad rev"},{revision:1},{objectIds:123},{pendingCount:0.5},{pendingCount:-1},{pendingCount:10001},{objectIds:[id,id]}]){
      (p.catalog.listOpaqueObjects as jest.Mock).mockResolvedValueOnce({...catalog,...patch});
      expect(await auditBankEvidenceRecovery(p)).toEqual({kind:"outcome_unknown"});
      expect(identify).not.toHaveBeenCalled();expect(inspect).not.toHaveBeenCalled();
    }
  });
  it("rejects duplicate opaque identities across distinct manifest commands before inspecting twice",async()=>{
    const f=setup();await f.archive.archive(candidate,bytes);
    const id=[...f.values.keys()][0],other={...candidate,commandId:"claim-2"};
    const inspect=jest.fn(async()=>({kind:"intact_unverified" as const,objectId:id,sha256:candidate.sha256}));
    const p={archive:{identify:()=>({kind:"identified_unverified" as const,objectId:id}),inspect},
      ledger:{listUnverified:async()=>({kind:"complete" as const,revision:"rev-1",manifests:[candidate,other]})},
      catalog:{listOpaqueObjects:async()=>({kind:"complete" as const,revision:"rev-1",objectIds:[id],pendingCount:0})}};
    expect(await auditBankEvidenceRecovery(p)).toEqual({kind:"outcome_unknown"});
    expect(inspect).toHaveBeenCalledTimes(1);
  });
  it("requires a second complete catalog and manifest, not just unchanged revisions",async()=>{
    const f=setup();await f.archive.archive(candidate,bytes);
    const id=[...f.values.keys()][0],manifest={kind:"complete" as const,revision:"rev-1",manifests:[candidate]},catalog={kind:"complete" as const,revision:"rev-1",objectIds:[id],pendingCount:0};
    const p={archive:f.archive,ledger:{listUnverified:jest.fn(async()=>manifest)},catalog:{listOpaqueObjects:jest.fn(async()=>catalog)}};
    for(const patch of [{kind:"unavailable"},{manifests:[{...candidate,actorSubject:"other"}]}]){
      p.ledger.listUnverified.mockResolvedValueOnce(manifest).mockResolvedValueOnce({...manifest,...patch} as typeof manifest);
      expect(await auditBankEvidenceRecovery(p)).toEqual({kind:"outcome_unknown"});
    }
    for(const patch of [{kind:"unavailable"},{pendingCount:1},{objectIds:[id,"a".repeat(64)]}]){
      p.catalog.listOpaqueObjects.mockResolvedValueOnce(catalog).mockResolvedValueOnce({...catalog,...patch} as typeof catalog);
      expect(await auditBankEvidenceRecovery(p)).toEqual({kind:"outcome_unknown"});
    }
  });
});

describe("archive key and storage boundary isolation",()=>{
  it("rejects independently invalid key types without reading or writing storage",()=>{
    const f=setup(),options={keyId:"v1",encryptionKey:Buffer.alloc(32,0x91),indexKey:Buffer.alloc(32,0x28),store:f.store};
    for(const patch of [{encryptionKey:Array(32).fill(1)},{indexKey:Array(32).fill(2)},{encryptionKey:new Uint8Array(31)},{indexKey:new Uint8Array(33)},{encryptionKey:new Uint8Array(new SharedArrayBuffer(32))},{indexKey:new Uint8Array(new SharedArrayBuffer(32))}]){
      expect(()=>createBankEvidenceArchive({...options,...patch} as unknown as typeof options)).toThrow("Invalid archive key configuration");
    }
    expect(f.store.get).not.toHaveBeenCalled();expect(f.store.putIfAbsent).not.toHaveBeenCalled();
  });
  it("rejects stored nonbinary or truncated sealed payloads without accepting an authenticated object",async()=>{
    const f=setup();await f.archive.archive(candidate,bytes);
    const [id,record]=[...f.values.entries()][0];
    for(const sealedBytes of [[],123,"sealed",new Uint8Array(28),new Uint8Array(new SharedArrayBuffer(record.sealedBytes.byteLength))]){
      f.values.set(id,{...record,sealedBytes} as unknown as SealedBankEvidence);
      expect(await f.archive.inspect(candidate)).toEqual({kind:"integrity_exception"});
    }
  });
});

describe("Python backport: bank custody and recovery ordinary-data receipts",()=>{
  it("does not execute stored record or inventory accessors",async()=>{
    const f=setup();await f.archive.archive(candidate,bytes);
    const [id,record]=[...f.values.entries()][0];
    const getter=jest.fn(()=>record.sealedBytes);
    f.values.set(id,Object.defineProperty({...record},"sealedBytes",{enumerable:true,get:getter}));
    expect(await f.archive.inspect(candidate)).toEqual({kind:"integrity_exception"});
    const identify=jest.spyOn(f.archive,"identify");
    const manifest={kind:"complete" as const,revision:"rev-1",manifests:[candidate]};
    const catalog={kind:"complete" as const,revision:"rev-1",objectIds:[id],pendingCount:0};
    const arrayGetter=jest.fn(()=>candidate);
    const rows=Object.defineProperty([candidate],"0",{enumerable:true,get:arrayGetter});
    const p={archive:f.archive,ledger:{listUnverified:async()=>({...manifest,manifests:rows})},catalog:{listOpaqueObjects:async()=>catalog}};
    expect(await auditBankEvidenceRecovery(p)).toEqual({kind:"outcome_unknown"});
    expect(identify).not.toHaveBeenCalled();expect(getter).not.toHaveBeenCalled();expect(arrayGetter).not.toHaveBeenCalled();
  });
  it("binds the opaque identity before the archive callback can mutate its receipt",async()=>{
    const f=setup(),identified=f.archive.identify(candidate);
    if(identified.kind!=="identified_unverified")throw Error("fixture");
    const oid=identified.objectId;
    const archive={...f.archive,identify:()=>identified,archive:async(c:BankEvidenceCandidate,b:Uint8Array)=>{
      const result=await f.archive.archive(c,b);
      Object.assign(identified,{objectId:"f".repeat(64)});
      return result;
    }};
    const register=jest.fn(async(c:BankEvidenceCandidate)=>({kind:"recorded" as const,candidate:c}));
    expect(await admitBankEvidence(candidate,bytes,{authorize:async()=>true,archive,manifest:{register}})).toEqual({kind:"quarantined_unverified",objectId:oid,sha256:candidate.sha256});
    expect(register).toHaveBeenCalledTimes(1);
  });
});

it("Python backport: binds opaque archive identity to an independent HMAC oracle",async()=>{
  const {archive}=setup();
  const expected=createHmac("sha256",Buffer.alloc(32,0x28))
    .update('["bank-archive:v1","merchant-1","claim-1"]').digest("hex");
  expect(archive.identify(candidate)).toEqual({kind:"identified_unverified",objectId:expected});
  expect(await archive.archive(candidate,bytes)).toEqual({kind:"archived_unverified",objectId:expected});
  expect(await archive.inspect(candidate)).toEqual({kind:"intact_unverified",objectId:expected,sha256:candidate.sha256});
});


describe("Independent bank custody record and recovery boundaries",()=>{
  it("rejects malformed archive key configuration before any proxy reflection",()=>{
    const f=setup(),config={keyId:"v1",encryptionKey:Buffer.alloc(32,1),indexKey:Buffer.alloc(32,2),store:f.store};
    const trap=jest.fn(()=>{throw Error("unexpected trap");});
    const invalid=[null,123,Object.assign([],{...config}),new Proxy(config,{ownKeys:trap}),
      {...config,[Symbol("foreign")]:true},Object.defineProperty({...config},"hidden",{value:true}),
      {...config,keyId:""},{...config,keyId:"a".repeat(33)},
      {...config,encryptionKey:new Proxy(config.encryptionKey,{get:trap})},
      {...config,indexKey:new Proxy(config.indexKey,{get:trap})},
      {...config,encryptionKey:[]},{...config,indexKey:[]}];
    for(const raw of invalid)expect(()=>createBankEvidenceArchive(raw as unknown as Parameters<typeof createBankEvidenceArchive>[0])).toThrow("Invalid archive key configuration");
    expect(trap).not.toHaveBeenCalled();
    expect(createBankEvidenceArchive(Object.assign(Object.create(null),config)).identify(candidate).kind).toBe("identified_unverified");
  });
  it("rejects shared, malformed and proxied sealed readback even when identity matches",async()=>{
    const f=setup();await f.archive.archive(candidate,bytes);
    const [id,stored]=[...f.values.entries()][0];
    const shared=new Uint8Array(new SharedArrayBuffer(stored.sealedBytes.length));shared.set(stored.sealedBytes);
    const trap=jest.fn(()=>{throw Error("unexpected trap");});
    for(const sealedBytes of [shared,[],new Proxy(stored.sealedBytes,{get:trap}),Buffer.alloc(28)]){
      f.values.set(id,{...stored,sealedBytes:sealedBytes as Uint8Array});
      expect(await f.archive.inspect(candidate)).toEqual({kind:"integrity_exception"});
    }
    expect(trap).not.toHaveBeenCalled();
  });
  it("requires exact candidate and source keys before any archive access",()=>{
    const f=setup(),trap=jest.fn(()=>{throw Error("unexpected trap");});
    const invalid=[null,123,Object.assign([],{...candidate}),new Proxy(candidate,{ownKeys:trap}),
      {...candidate,extra:true},{...candidate,[Symbol("foreign")]:true},
      {...candidate,source:{...candidate.source,extra:true}}];
    for(const raw of invalid)expect(f.archive.identify(raw as BankEvidenceCandidate)).toEqual({kind:"invalid_candidate"});
    expect(trap).not.toHaveBeenCalled();expect(f.store.get).not.toHaveBeenCalled();
  });
  it("rejects malformed independent identity and nonprivate bytes before durable writes",async()=>{
    const f=setup(),shared=new Uint8Array(new SharedArrayBuffer(bytes.length));shared.set(bytes);
    const authorize=jest.fn(async()=>true),register=jest.fn(async(c:BankEvidenceCandidate)=>({kind:"recorded" as const,candidate:c}));
    const store=jest.fn(f.archive.archive);
    const ports={authorize,manifest:{register},archive:{...f.archive,archive:store}};
    expect(await admitBankEvidence(candidate,shared,ports)).toEqual({kind:"invalid_candidate"});
    expect(await admitBankEvidence(candidate,[] as unknown as Uint8Array,ports)).toEqual({kind:"invalid_candidate"});
    expect(authorize).not.toHaveBeenCalled();
    for(const identity of [null,{kind:"wrong",objectId:"a".repeat(64)},{kind:"identified_unverified",objectId:123},{kind:"identified_unverified",objectId:"bad"}]){
      const identify=jest.fn(()=>identity) as unknown as typeof f.archive.identify;
      expect(await admitBankEvidence(candidate,bytes,{...ports,archive:{...ports.archive,identify}})).toEqual({kind:"integrity_exception"});
    }
    expect(store).not.toHaveBeenCalled();expect(register).not.toHaveBeenCalled();
  });
  it("does not accept an invalid catalog or lost second snapshot",async()=>{
    const f=setup();await f.archive.archive(candidate,bytes);const id=[...f.values.keys()][0];
    const ledger=()=>({listUnverified:jest.fn(async()=>({kind:"complete" as const,revision:"1",manifests:[candidate]}))});
    const catalog=()=>({listOpaqueObjects:jest.fn(async()=>({kind:"complete" as const,revision:"1",objectIds:[id],pendingCount:0}))});
    const l=ledger(),c=catalog();l.listUnverified.mockResolvedValueOnce({kind:"complete",revision:"1",manifests:[candidate]}).mockResolvedValueOnce({kind:"unavailable"} as never);
    expect(await auditBankEvidenceRecovery({archive:f.archive,ledger:l,catalog:c})).toEqual({kind:"outcome_unknown"});
    for(const objectIds of [[123],[id,id],["bad"],Array(1)]){
      const port=catalog();port.listOpaqueObjects.mockResolvedValue({kind:"complete",revision:"1",objectIds:objectIds as string[],pendingCount:0});
      expect(await auditBankEvidenceRecovery({archive:f.archive,ledger:ledger(),catalog:port})).toEqual({kind:"outcome_unknown"});
    }
    for(const identity of [null,{kind:"wrong",objectId:id},{kind:"identified_unverified",objectId:123},{kind:"identified_unverified",objectId:"bad"}]){
      const inspect=jest.fn(f.archive.inspect),identify=jest.fn(()=>identity) as unknown as typeof f.archive.identify;
      expect(await auditBankEvidenceRecovery({archive:{identify,inspect},ledger:ledger(),catalog:catalog()})).toEqual({kind:"outcome_unknown"});
      expect(inspect).not.toHaveBeenCalled();
    }
  });
});
