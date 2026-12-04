import { verifyOfficialFiscalEvidence, type VerifiedFiscalEvidenceRecord } from "../../src/modules/efactura/officialReadOnlyEvidence";
function zip(name:string) {
  const b=Buffer.from(name);
  const loc=Buffer.alloc(30+b.length);loc.writeUInt32LE(0x04034b50,0);loc.writeUInt16LE(b.length,26);b.copy(loc,30);
  const dir=Buffer.alloc(46+b.length);dir.writeUInt32LE(0x02014b50,0);dir.writeUInt16LE(b.length,28);b.copy(dir,46);
  const end=Buffer.alloc(22);end.writeUInt32LE(0x06054b50,0);end.writeUInt16LE(1,8);
  end.writeUInt16LE(1,10);end.writeUInt32LE(dir.length,12);end.writeUInt32LE(loc.length,16);
  return Buffer.concat([loc,dir,end]);
}
const target={issuerCui:"12345674",uploadIndex:"12345",documentId:"INV-001",kind:"Invoice" as const};
function setup() {
  const archive=zip("invoice.xml");
  const storage=new Map<string,Uint8Array>();
  const client={
    status:jest.fn(async()=>({status:"ok",downloadId:"67890"})),
    listMessages:jest.fn(async()=>[{id:"67890",requestId:"12345",messageType:"FACTURA TRIMISA",createdAt:"",details:""}]),
    download:jest.fn(async()=>archive.buffer.slice(archive.byteOffset,archive.byteOffset+archive.byteLength) as ArrayBuffer),
  };
  const saved={put:jest.fn(async(k:string,v:Uint8Array)=>{storage.set(k,Uint8Array.from(v));}),
    get:jest.fn(async(k:string)=>storage.get(k)!)};
  const signatureVerifier={verify:jest.fn(async()=>true)};
  const claimsReader={readClaims:jest.fn(async()=>({documentId:"INV-001",issuerCui:"12345674",kind:"Invoice" as const}))};
  let committed:VerifiedFiscalEvidenceRecord|null=null;
  const audit={record:jest.fn(async (value:VerifiedFiscalEvidenceRecord):Promise<"recorded" | "replayed" | "outcome_unknown">=>{committed={...value};return "recorded";}),
    read:jest.fn(async (_target:typeof target):Promise<VerifiedFiscalEvidenceRecord|null>=>committed)};
  return {target,client,storage:saved,signatureVerifier,claimsReader,audit};
}
describe("read-only official ANAF document evidence",()=>{
  it("requires both trusted signature and exact signed issuer/document identity",async()=>{
    const f=setup();
    const r=await verifyOfficialFiscalEvidence(f);
    expect(r.kind).toBe("verified");
    expect(f.signatureVerifier.verify).toHaveBeenCalledTimes(1);
    expect(f.audit.read).toHaveBeenCalledWith(target);
    expect(f.audit.record).toHaveBeenCalledWith(expect.objectContaining({documentId:"INV-001",issuerCui:"12345674"}));
  });
  it("never mistakes a ZIP checksum for a verified Ministry signature",async()=>{
    const f=setup();
    expect(await verifyOfficialFiscalEvidence({...f,signatureVerifier:undefined}))
      .toEqual({kind:"hold",reason:"trusted_verifier_not_configured"});
    expect(f.audit.record).not.toHaveBeenCalled();
  });
  it("refuses mismatched signed invoice fields even after signature verification",async()=>{
    const f=setup();
    f.claimsReader.readClaims.mockResolvedValueOnce({documentId:"OTHER",issuerCui:"12345674",kind:"Invoice"});
    expect((await verifyOfficialFiscalEvidence(f)).kind).toBe("hold");
    expect(f.audit.record).not.toHaveBeenCalled();
  });
  it("holds duplicate or unrelated official message IDs before downloading",async()=>{
    const f=setup();
    f.client.listMessages.mockResolvedValueOnce([
      {id:"67890",requestId:"12345",messageType:"FACTURA TRIMISA",createdAt:"",details:""},
      {id:"67890",requestId:"12345",messageType:"FACTURA TRIMISA",createdAt:"",details:""},
    ]);
    expect((await verifyOfficialFiscalEvidence(f)).kind).toBe("hold");
    expect(f.client.download).not.toHaveBeenCalled();
  });
  it("does not make a verified claim if audit persistence is uncertain",async()=>{
    const f=setup();
    f.audit.record.mockResolvedValueOnce("outcome_unknown");
    expect((await verifyOfficialFiscalEvidence(f)).kind).toBe("hold");
  });
  it("distinguishes processing from rejected and unavailable status",async()=>{
    const f=setup();
    f.client.status.mockResolvedValueOnce({status:"in prelucrare",downloadId:""}); 
    expect(await verifyOfficialFiscalEvidence(f)).toEqual({kind:"processing"});
    f.client.status.mockResolvedValueOnce({status:"nok",downloadId:"67890"});
    expect((await verifyOfficialFiscalEvidence(f)).kind).toBe("hold");
  });
});

it("requires literal true from the trusted signature port",async()=>{
  const f=setup();
  f.signatureVerifier.verify.mockResolvedValueOnce("true" as unknown as boolean);
  expect(await verifyOfficialFiscalEvidence(f)).toEqual({kind:"hold",reason:"official_signature_not_verified"});
  expect(f.audit.record).not.toHaveBeenCalled();
});

it("snapshots the original target before any provider read",async()=>{
  const f=setup();const mutable={...f.target};
  f.client.status.mockImplementationOnce(async()=>{mutable.documentId="CHANGED";return {status:"ok",downloadId:"67890"};});
  expect((await verifyOfficialFiscalEvidence({...f,target:mutable})).kind).toBe("verified");
  expect(f.audit.record).toHaveBeenCalledWith(expect.objectContaining({documentId:"INV-001"}));
});
it("isolates the authenticated archive bytes between trusted ports",async()=>{
  const f=setup();
  const verifier={verify:async(bytes:Uint8Array)=>{bytes.fill(0);return true;}};
  const reader={readClaims:async(bytes:Uint8Array)=>{expect(Buffer.from(bytes).readUInt32LE(0)).toBe(0x04034b50);return {documentId:"INV-001",issuerCui:"12345674",kind:"Invoice" as const};}};
  expect((await verifyOfficialFiscalEvidence({...f,signatureVerifier:verifier,claimsReader:reader})).kind).toBe("verified");
});

describe("durable verified fiscal audit readback",()=>{
  it("holds when a positive write acknowledgement has no committed row",async()=>{
    const f=setup();f.audit.read.mockResolvedValueOnce(null);
    expect(await verifyOfficialFiscalEvidence(f)).toEqual({kind:"hold",reason:"verified_evidence_readback_mismatch"});
  });
  it.each(["issuerCui","uploadIndex","documentId","kind","downloadId","sha256"] as const)("holds on contradictory committed %s",async field=>{
    const f=setup();const original=f.audit.read.getMockImplementation()!;
    f.audit.read.mockImplementationOnce(async value=>({...await original(value),[field]:"different"} as unknown as VerifiedFiscalEvidenceRecord));
    expect(await verifyOfficialFiscalEvidence(f)).toEqual({kind:"hold",reason:"verified_evidence_readback_mismatch"});
  });
  it("rejects non-data audit receipt without invoking getter",async()=>{
    const f=setup();const getter=jest.fn(()=>target.issuerCui);const original=f.audit.read.getMockImplementation()!;
    f.audit.read.mockImplementationOnce(async value=>Object.defineProperty({...await original(value)},"issuerCui",{get:getter,enumerable:true}) as VerifiedFiscalEvidenceRecord);
    expect(await verifyOfficialFiscalEvidence(f)).toEqual({kind:"hold",reason:"verified_evidence_readback_mismatch"});
    expect(getter).not.toHaveBeenCalled();
  });
  it("holds on read failure after successful write",async()=>{
    const f=setup();f.audit.read.mockRejectedValueOnce(Error("read unavailable"));
    expect((await verifyOfficialFiscalEvidence(f)).kind).toBe("hold");
  });
});

it("holds each invalid target and message window before transport",async()=>{
  const f=setup();
  for(const patch of [{issuerCui:1},{issuerCui:"bad"},{uploadIndex:1},{uploadIndex:"bad"},{documentId:1},{documentId:"bad id"},{kind:"other"}]){
    expect(await verifyOfficialFiscalEvidence({...f,target:{...target,...patch} as typeof target})).toEqual({kind:"hold",reason:"invalid_persisted_document_identity"});
  }
  for(const days of [0,61,1.5]){
    expect(await verifyOfficialFiscalEvidence({...f,days})).toEqual({kind:"hold",reason:"invalid_message_lookup_window"});
  }
  expect(f.client.status).not.toHaveBeenCalled();
});
it("distinguishes unavailable provider reads, message mismatch and archive errors",async()=>{
  const f=setup();
  f.client.status.mockRejectedValueOnce(Error("offline"));
  expect(await verifyOfficialFiscalEvidence(f)).toEqual({kind:"hold",reason:"provider_status_unavailable"});
  f.client.listMessages.mockRejectedValueOnce(Error("offline"));
  expect(await verifyOfficialFiscalEvidence(f)).toEqual({kind:"hold",reason:"official_spv_message_unavailable"});
  f.client.listMessages.mockResolvedValueOnce([{id:"67890",requestId:"12345",messageType:"other",createdAt:"",details:""}]);
  expect(await verifyOfficialFiscalEvidence(f)).toEqual({kind:"hold",reason:"official_spv_message_identity_mismatch"});
  f.client.download.mockRejectedValueOnce(Error("offline"));
  expect(await verifyOfficialFiscalEvidence(f)).toEqual({kind:"hold",reason:"archive_download_or_custody_failed"});
  f.storage.get.mockResolvedValueOnce(Buffer.from("corrupt"));
  expect(await verifyOfficialFiscalEvidence(f)).toEqual({kind:"hold",reason:"archive_readback_mismatch"});
  expect(f.signatureVerifier.verify).not.toHaveBeenCalled();
});
it("requires each signed claim and exact committed plain-data receipt",async()=>{
  for(const claims of [null,{documentId:target.documentId,issuerCui:"other",kind:"Invoice"},{documentId:target.documentId,issuerCui:target.issuerCui,kind:"CreditNote"}]){
    const f=setup();(f.claimsReader.readClaims as jest.Mock).mockResolvedValueOnce(claims);
    expect(await verifyOfficialFiscalEvidence(f)).toEqual({kind:"hold",reason:"signed_document_identity_mismatch"});
    expect(f.audit.record).not.toHaveBeenCalled();
  }
  for(const transform of [(r:VerifiedFiscalEvidenceRecord)=>[],(r:VerifiedFiscalEvidenceRecord)=>new Proxy(r,{}),(r:VerifiedFiscalEvidenceRecord)=>Object.create(r),(r:VerifiedFiscalEvidenceRecord)=>({...r,extra:true}),(r:VerifiedFiscalEvidenceRecord)=>Object.defineProperty({...r},"issuerCui",{enumerable:false})]){
    const f=setup(),read=f.audit.read.getMockImplementation()!;
    (f.audit.read as jest.Mock).mockImplementationOnce(async(t:typeof target)=>transform((await read(t))!));
    expect(await verifyOfficialFiscalEvidence(f)).toEqual({kind:"hold",reason:"verified_evidence_readback_mismatch"});
  }
});

describe("Python backport: official evidence plain data boundary",()=>{
  it("does not execute target or claims accessors",async()=>{
    const f=setup(),getter=jest.fn(()=>target.documentId);
    const bad=Object.defineProperty({...target},"documentId",{enumerable:true,get:getter});
    expect(await verifyOfficialFiscalEvidence({...f,target:bad})).toEqual({kind:"hold",reason:"invalid_persisted_document_identity"});
    expect(f.client.status).not.toHaveBeenCalled();
    const claims=Object.defineProperty({documentId:target.documentId,issuerCui:target.issuerCui,kind:target.kind},"documentId",{enumerable:true,get:getter});
    f.claimsReader.readClaims.mockResolvedValueOnce(claims);
    expect(await verifyOfficialFiscalEvidence(f)).toEqual({kind:"hold",reason:"signed_document_identity_mismatch"});
    expect(f.audit.record).not.toHaveBeenCalled();expect(getter).not.toHaveBeenCalled();
  });
  it("does not verify a corrupted archive readback",async()=>{
    const f=setup();f.storage.get.mockResolvedValueOnce(Uint8Array.from([1]));
    expect(await verifyOfficialFiscalEvidence(f)).toEqual({kind:"hold",reason:"archive_readback_mismatch"});
    expect(f.signatureVerifier.verify).not.toHaveBeenCalled();expect(f.audit.record).not.toHaveBeenCalled();
  });
});


describe("Independent official evidence input, custody and durable replay",()=>{
  it("rejects each identity limit before any authenticated provider operation",async()=>{
    const f=setup();
    for(const patch of [{issuerCui:"1"},{issuerCui:"1".repeat(13)},{issuerCui:"12x"},
      {uploadIndex:""},{uploadIndex:"1".repeat(33)},{uploadIndex:"12x"},
      {documentId:""},{documentId:"X".repeat(129)},{documentId:"bad id"}]){
      expect(await verifyOfficialFiscalEvidence({...f,target:{...target,...patch}})).toEqual({kind:"hold",reason:"invalid_persisted_document_identity"});
    }
    expect(f.client.status).not.toHaveBeenCalled();expect(f.storage.put).not.toHaveBeenCalled();
  });
  it("rejects non-ArrayBuffer downloads and invalid readback types before trusted verification",async()=>{
    const f=setup();
    for(const received of [new Uint8Array([1,2]),new ArrayBuffer(0),null]){
      f.client.download.mockResolvedValueOnce(received as ArrayBuffer);
      expect(await verifyOfficialFiscalEvidence(f)).toEqual({kind:"hold",reason:"archive_download_or_custody_failed"});
    }
    expect(f.storage.put).not.toHaveBeenCalled();
    const wrong=Uint8Array.from(zip("foreign.xml"));
    for(const received of [new Uint8Array(0),wrong,wrong.buffer,null]){
      f.storage.get.mockResolvedValueOnce(received as Uint8Array);
      expect(await verifyOfficialFiscalEvidence(f)).toEqual({kind:"hold",reason:"archive_readback_mismatch"});
    }
    expect(f.signatureVerifier.verify).not.toHaveBeenCalled();expect(f.audit.record).not.toHaveBeenCalled();
  });
  it("verifies exact replay from null-prototype ordinary data and rejects reflected audit records",async()=>{
    const f=setup(),trap=jest.fn(()=>{throw Error("unexpected trap");});
    f.audit.record.mockImplementationOnce(async record=>{
      f.audit.read.mockResolvedValueOnce(Object.assign(Object.create(null),record));
      return "replayed";
    });
    expect((await verifyOfficialFiscalEvidence(f)).kind).toBe("verified");
    f.audit.record.mockImplementationOnce(async record=>{
      f.audit.read.mockResolvedValueOnce(new Proxy(record,{ownKeys:trap,getOwnPropertyDescriptor:trap}));
      return "recorded";
    });
    expect(await verifyOfficialFiscalEvidence(f)).toEqual({kind:"hold",reason:"verified_evidence_readback_mismatch"});
    expect(trap).not.toHaveBeenCalled();
  });
});
