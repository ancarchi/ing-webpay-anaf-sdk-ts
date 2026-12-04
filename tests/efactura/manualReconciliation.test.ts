import {requestManualReconciliation,approveManualReconciliation,type ManualReconciliationStore,type ManualReconciliationDecision} from "../../src/modules/efactura/manualReconciliation";
const facts={documentId:"INV-1",issuerCui:"12345674",buyerTaxId:"12345674",issueDate:"2026-11-24",grossMinor:1210,currency:"RON" as const};
const now=new Date("2026-11-24T10:00:00Z");
function fixture(){
  let decision:ManualReconciliationDecision|null=null;
  const store:ManualReconciliationStore={
    readSource:jest.fn(async()=>({attemptId:"attempt-1",xmlSha256:"a".repeat(64),state:"uncertain" as const,facts})),
    currentEvidenceDigest:jest.fn(async()=>"b".repeat(64)),
    request:jest.fn(async input=>{decision={...input,id:"decision-1",revision:1,state:"pending",requestedAt:now,expiresAt:new Date(now.getTime()+60000)};return decision;}),
    readDecision:jest.fn(async()=>decision),
    approveAndReconcile:jest.fn(async input=>{if(!decision||decision.state!=="pending"||input.expectedRevision!==decision.revision)return false;decision={...decision,state:"approved"};return true;}),
  };
  const input={attemptId:"attempt-1",operatorId:"operator-1",uploadIndex:"12345",observedFacts:facts,justification:"Authenticated operator evidence reviewed"};
  return{store,input};
}
describe("manual reconciliation",()=>{
  it("matches original facts, requires another actor, commits once and cannot replay",async()=>{
    const f=fixture();const d=await requestManualReconciliation(f.store,f.input);
    await expect(approveManualReconciliation(f.store,{id:d.id,approverId:f.input.operatorId,now})).rejects.toThrow(/Independent/);
    expect(await approveManualReconciliation(f.store,{id:d.id,approverId:"operator-2",now})).toBe(true);
    await expect(approveManualReconciliation(f.store,{id:d.id,approverId:"operator-2",now})).rejects.toThrow();
    expect(f.store.approveAndReconcile).toHaveBeenCalledTimes(1);
  });
  it("rejects mismatched document claims before recording a decision",async()=>{
    const f=fixture();
    await expect(requestManualReconciliation(f.store,{...f.input,observedFacts:{...facts,grossMinor:1200}})).rejects.toThrow(/match/);
    expect(f.store.request).not.toHaveBeenCalled();
  });
  it("rejects changed evidence and expired decisions",async()=>{
    const f=fixture();const d=await requestManualReconciliation(f.store,f.input);
    await expect(approveManualReconciliation(f.store,{id:d.id,approverId:"operator-2",now:d.expiresAt})).rejects.toThrow(/unexpired/);
    f.store.currentEvidenceDigest=async()=>"c".repeat(64);
    await expect(approveManualReconciliation(f.store,{id:d.id,approverId:"operator-2",now})).rejects.toThrow(/changed/);
    expect(f.store.approveAndReconcile).not.toHaveBeenCalled();
  });
  it("requires literal confirmed atomic commit",async()=>{
    const f=fixture();const d=await requestManualReconciliation(f.store,f.input);
    f.store.approveAndReconcile=async()=>"true" as unknown as boolean;
    expect(await approveManualReconciliation(f.store,{id:d.id,approverId:"operator-2",now})).toBe(false);
  });
});

it("rejects each malformed request and fiscal fact before creating a decision",async()=>{
  const f=fixture();
  for(const patch of [{attemptId:""},{operatorId:"bad id"},{uploadIndex:"bad"},{justification:12},{justification:"short"},{justification:"x".repeat(2001)}]){
    await expect(requestManualReconciliation(f.store,{...f.input,...patch} as typeof f.input)).rejects.toThrow();
  }
  for(const patch of [{documentId:""},{issuerCui:"bad"},{buyerTaxId:"bad"},{issueDate:1},{issueDate:"invalid"},{issueDate:"2026-99-99"},{issueDate:"2026-02-30"},{grossMinor:0},{grossMinor:1.5},{currency:"USD"}]){
    await expect(requestManualReconciliation(f.store,{...f.input,observedFacts:{...facts,...patch} as typeof facts})).rejects.toThrow();
  }
  expect(f.store.request).not.toHaveBeenCalled();
});
it("rejects untrusted source state, identity and evidence",async()=>{
  const f=fixture(),valid=await f.store.readSource(f.input.attemptId);
  for(const row of [null,{...valid,attemptId:"foreign"},{...valid,xmlSha256:"bad"},{...valid,state:"accepted"}]){
    (f.store.readSource as jest.Mock).mockResolvedValueOnce(row);
    await expect(requestManualReconciliation(f.store,f.input)).rejects.toThrow();
  }
  (f.store.currentEvidenceDigest as jest.Mock).mockResolvedValueOnce("bad");
  await expect(requestManualReconciliation(f.store,f.input)).rejects.toThrow();
  expect(f.store.request).not.toHaveBeenCalled();
});
it("rejects malformed or nonmatching durable decision acknowledgements",async()=>{
  const f=fixture(),d=await requestManualReconciliation(f.store,f.input);
  for(const patch of [{id:""},{attemptId:""},{requestedBy:""},{uploadIndex:"bad"},{xmlSha256:"bad"},{factsSha256:"bad"},{evidenceSha256:"bad"},{revision:0},{revision:1.5},{state:"approved"},{requestedAt:"bad"},{expiresAt:"bad"},{requestedAt:new Date(NaN)},{expiresAt:new Date(NaN)},{expiresAt:d.requestedAt},{requestedBy:"other"}]){
    (f.store.request as jest.Mock).mockResolvedValueOnce({...d,...patch});
    await expect(requestManualReconciliation(f.store,f.input)).rejects.toThrow();
  }
  expect(f.store.approveAndReconcile).not.toHaveBeenCalled();
});
it("rejects invalid approval identity, time and changed source facts",async()=>{
  const f=fixture(),d=await requestManualReconciliation(f.store,f.input),base={id:d.id,approverId:"operator-2",now};
  for(const patch of [{id:""},{approverId:""},{now:"bad"},{now:new Date(NaN)},{now:new Date(now.getTime()-1)},{id:"other"}]){
    await expect(approveManualReconciliation(f.store,{...base,...patch} as typeof base)).rejects.toThrow();
  }
  const src=await f.store.readSource(f.input.attemptId);
  (f.store.readSource as jest.Mock).mockResolvedValueOnce({...src,xmlSha256:"d".repeat(64)});
  await expect(approveManualReconciliation(f.store,base)).rejects.toThrow();
  (f.store.readSource as jest.Mock).mockResolvedValueOnce({...src,facts:{...facts,grossMinor:1}});
  await expect(approveManualReconciliation(f.store,base)).rejects.toThrow();
  expect(f.store.approveAndReconcile).not.toHaveBeenCalled();
});

it("rejects each invalid original fiscal fact even if the observation repeats it exactly",async()=>{
  for(const patch of [{documentId:""},{issuerCui:"bad"},{buyerTaxId:"bad"},{issueDate:123},{issueDate:"bad"},{issueDate:"2026-99-99"},{issueDate:"2026-02-30"},{grossMinor:0},{grossMinor:1.5},{currency:"USD"}]){
    const f=fixture(),source=await f.store.readSource(f.input.attemptId);
    const invalid={...facts,...patch};
    (f.store.readSource as jest.Mock).mockResolvedValue({...source,facts:invalid});
    await expect(requestManualReconciliation(f.store,{...f.input,observedFacts:invalid as typeof facts})).rejects.toThrow(/Invalid fiscal reconciliation/);
    expect(f.store.currentEvidenceDigest).not.toHaveBeenCalled();
    expect(f.store.request).not.toHaveBeenCalled();
  }
});
it("accepts a needs_operator source and binds the exact fiscal facts digest in the durable CAS",async()=>{
  const {createHash}=require("node:crypto") as typeof import("node:crypto");
  const f=fixture(),source=await f.store.readSource(f.input.attemptId);
  (f.store.readSource as jest.Mock).mockResolvedValue({...source,state:"needs_operator"});
  const d=await requestManualReconciliation(f.store,f.input);
  const digest=createHash("sha256").update(JSON.stringify(["manual-reconciliation:v1",facts.documentId,facts.issuerCui,facts.buyerTaxId,facts.issueDate,facts.grossMinor,facts.currency])).digest("hex");
  expect(d.factsSha256).toBe(digest);
  expect(await approveManualReconciliation(f.store,{id:d.id,approverId:"operator-2",now})).toBe(true);
  expect(f.store.approveAndReconcile).toHaveBeenCalledWith({id:d.id,expectedRevision:d.revision,approverId:"operator-2",attemptId:d.attemptId,uploadIndex:d.uploadIndex,xmlSha256:d.xmlSha256,factsSha256:digest,evidenceSha256:d.evidenceSha256,now});
});

describe("Python backport: stable manual reconciliation",()=>{
  it("binds observed facts before reading the source",async()=>{
    const f=fixture(),observed={...facts};
    const read=f.store.readSource;
    f.store.readSource=async id=>{observed.grossMinor=1;return read(id);};
    const d=await requestManualReconciliation(f.store,{...f.input,observedFacts:observed});
    expect(d.state).toBe("pending");
    expect(f.store.request).toHaveBeenCalledTimes(1);
  });
  it("does not allow source callbacks to replace approval revision, actor or time",async()=>{
    const f=fixture();const d=await requestManualReconciliation(f.store,f.input);
    const raw={...d,requestedAt:new Date(d.requestedAt),expiresAt:new Date(d.expiresAt)};
    f.store.readDecision=async()=>raw;
    const approval={id:d.id,approverId:"operator-2",now:new Date(now)};
    f.store.currentEvidenceDigest=async()=>{
      Object.assign(raw,{revision:99,uploadIndex:"999"});approval.approverId="foreign";approval.now.setUTCFullYear(2099);
      return "b".repeat(64);
    };
    expect(await approveManualReconciliation(f.store,approval)).toBe(true);
    expect(f.store.approveAndReconcile).toHaveBeenCalledWith(expect.objectContaining({id:d.id,expectedRevision:1,approverId:"operator-2",uploadIndex:"12345",now}));
  });
});


it("rejects nonrecord reconciliation requests and approvals at their own admission boundary",async()=>{
  const f=fixture();
  for(const raw of [null,123,[]]){
    await expect(requestManualReconciliation(f.store,raw as unknown as typeof f.input)).rejects.toThrow("Invalid manual reconciliation request");
    await expect(approveManualReconciliation(f.store,raw as unknown as Parameters<typeof approveManualReconciliation>[1])).rejects.toThrow("Invalid reconciliation approval");
  }
  expect(f.store.readSource).not.toHaveBeenCalled();expect(f.store.readDecision).not.toHaveBeenCalled();
});
it("rejects noncanonical fiscal dates before reading original evidence",async()=>{
  const f=fixture(),coerce=jest.fn(()=>"2026-11-24");
  for(const issueDate of [{toString:coerce},"0000-11-24","2026-1-24","2026/11/24"]){
    await expect(requestManualReconciliation(f.store,{...f.input,observedFacts:{...facts,issueDate:issueDate as string}})).rejects.toThrow("Invalid fiscal reconciliation facts");
  }
  expect(coerce).not.toHaveBeenCalled();expect(f.store.readSource).not.toHaveBeenCalled();
});
