import { createHash } from "node:crypto";
import {
  requestFiscalRetry, approveFiscalRetry, consumeFiscalRetry, FiscalReviewRequired,
  type FiscalRetryDecision, type FiscalRetryDecisionStore,
} from "../../src/modules/efactura/fiscalRetryApproval";

const bytes = Buffer.from("<Invoice/>");
const sha = createHash("sha256").update(bytes).digest("hex");
const now = new Date("2026-11-23T12:00:00Z");
const evidence = createHash("sha256").update("trusted-source-observation").digest("hex");

function fixture() {
  let approved = false;
  let consumed = false;
  const decision: FiscalRetryDecision = {
    decisionId: "decision-1", attemptId: "attempt-1", requestedBy: "operator-A",
    evidenceSha256: evidence, requestedAt: new Date(now.getTime() - 60000),
    expiresAt: new Date(now.getTime() + 60000), revision: 1, state: "pending",
  };
  const store: FiscalRetryDecisionStore = {
    readSource: jest.fn(async () => ({
      attemptId: "attempt-1", issuerCui: "12345674", archiveKey: "archive/1",
      xmlSha256: sha, state: "uncertain" as const,
    })),
    request: jest.fn(async () => decision),
    readDecision: jest.fn(async () => decision),
    currentEvidenceDigest: jest.fn(async () => evidence),
    approve: jest.fn(async () => { approved = true; return true; }),
    consume: jest.fn(async () => {
      if (!approved || consumed) return null;
      consumed = true;
      return { newAttemptId: "attempt-2", issuerCui: "12345674", archiveKey: "archive/1", xmlSha256: sha };
    }),
  };
  return { store, decision };
}

describe("two-operator uncertain fiscal upload decisions", () => {
  it("requires a durable uncertain source, justification and explicit risk acceptance", async () => {
    const { store } = fixture();
    await expect(requestFiscalRetry(store, { attemptId: "attempt-1", operatorId: "operator-A",
      justification: "Document could already exist", acknowledgesDuplicateRisk: false }))
      .rejects.toBeInstanceOf(FiscalReviewRequired);
    const output = await requestFiscalRetry(store, { attemptId: "attempt-1", operatorId: "operator-A",
      justification: "Reconciliation attempts completed", acknowledgesDuplicateRisk: true });
    expect(output.state).toBe("pending");
  });
  it("forbids self-approval and stale evidence", async () => {
    const { store } = fixture();
    await expect(approveFiscalRetry(store, { decisionId: "decision-1", approverId: "operator-A", now }))
      .rejects.toBeInstanceOf(FiscalReviewRequired);
    store.currentEvidenceDigest = jest.fn(async () => "f".repeat(64));
    await expect(approveFiscalRetry(store, { decisionId: "decision-1", approverId: "operator-B", now }))
      .rejects.toBeInstanceOf(FiscalReviewRequired);
    expect(store.approve).not.toHaveBeenCalled();
  });
  it("approves with a second operator and consumes one token for the exact archive bytes", async () => {
    const { store } = fixture();
    expect(await approveFiscalRetry(store, { decisionId: "decision-1", approverId: "operator-B", now })).toBe(true);
    const input = { decisionId: "decision-1", operatorId: "operator-B", readArchive: async () => bytes };
    expect((await consumeFiscalRetry(store, input)).newAttemptId).toBe("attempt-2");
    await expect(consumeFiscalRetry(store, input)).rejects.toBeInstanceOf(FiscalReviewRequired);
  });
  it("rejects an altered XML archive even after approval", async () => {
    const { store } = fixture();
    await approveFiscalRetry(store, { decisionId: "decision-1", approverId: "operator-B", now });
    await expect(consumeFiscalRetry(store, { decisionId: "decision-1", operatorId: "operator-B",
      readArchive: async () => Buffer.from("<modified/>") }))
      .rejects.toBeInstanceOf(FiscalReviewRequired);
  });
  it("blocks expired decisions", async () => {
    const { store } = fixture();
    await expect(approveFiscalRetry(store, { decisionId: "decision-1", approverId: "operator-B",
      now: new Date(now.getTime() + 120000) })).rejects.toBeInstanceOf(FiscalReviewRequired);
  });
});

describe("Retry decision runtime identity and expiry", () => {
  it("rejects a different source attempt", async () => {
    const { store } = fixture();
    store.readSource = async () => ({ attemptId: "other", issuerCui: "12345674",
      archiveKey: "archive/1", xmlSha256: sha, state: "uncertain" });
    await expect(requestFiscalRetry(store, { attemptId: "attempt-1", operatorId: "operator-A",
      justification: "Reconciliation attempts completed", acknowledgesDuplicateRisk: true })).rejects.toBeInstanceOf(FiscalReviewRequired);
    expect(store.request).not.toHaveBeenCalled();
  });
  it.each([{ decisionId: "other" }, { expiresAt: new Date(NaN) }, { revision: 0 }])(
    "rejects invalid decision identity or validity %#", async patch => {
      const { store, decision } = fixture();
      store.readDecision = async () => ({ ...decision, ...patch });
      await expect(approveFiscalRetry(store, { decisionId: "decision-1", approverId: "operator-B", now })).rejects.toBeInstanceOf(FiscalReviewRequired);
      expect(store.approve).not.toHaveBeenCalled();
    });
  it("requires literal approval confirmation", async () => {
    const { store } = fixture();
    store.approve = async () => "true" as unknown as boolean;
    expect(await approveFiscalRetry(store, { decisionId: "decision-1", approverId: "operator-B", now })).toBe(false);
  });
});

describe("independent fiscal retry trust boundaries",()=>{
  const request={attemptId:"attempt-1",operatorId:"operator-A",justification:"Reconciliation attempts completed",acknowledgesDuplicateRisk:true};
  const approval={decisionId:"decision-1",approverId:"operator-B",now};
  it.each([{attemptId:""},{operatorId:""},{justification:123},{justification:"short"},{justification:"x".repeat(2001)},{acknowledgesDuplicateRisk:1}])("rejects malformed retry request %# before reading source",async patch=>{
    const {store}=fixture();
    await expect(requestFiscalRetry(store,{...request,...patch} as typeof request)).rejects.toBeInstanceOf(FiscalReviewRequired);
    expect(store.readSource).not.toHaveBeenCalled();
    expect(store.request).not.toHaveBeenCalled();
  });
  it.each([null,{attemptId:"other"},{xmlSha256:"bad"},{state:"accepted"}])("rejects nonauthoritative source %#",async patch=>{
    const {store}=fixture();
    const source=await store.readSource(request.attemptId);
    (store.readSource as jest.Mock).mockResolvedValue(patch===null?null:{...source,...patch});
    await expect(requestFiscalRetry(store,request)).rejects.toBeInstanceOf(FiscalReviewRequired);
    expect(store.request).not.toHaveBeenCalled();
  });
  it("accepts call_started for risk review without granting retry authority",async()=>{
    const {store,decision}=fixture();
    const source=await store.readSource(request.attemptId);
    (store.readSource as jest.Mock).mockResolvedValue({...source,state:"call_started"});
    expect(await requestFiscalRetry(store,{...request,justification:"  Reconciliation attempts completed  "})).toEqual(decision);
    expect(store.request).toHaveBeenCalledWith({attemptId:request.attemptId,operatorId:request.operatorId,justification:request.justification,riskAccepted:true});
    expect(store.consume).not.toHaveBeenCalled();
  });
  const invalidDecisions=[null,{decisionId:""},{decisionId:123},{requestedAt:"invalid"},{expiresAt:"invalid"},{requestedAt:new Date(NaN)},{expiresAt:new Date(NaN)},{expiresAt:new Date(now.getTime()-120000)},{revision:0},{revision:1.5},{attemptId:"other"},{requestedBy:"operator-C"},{evidenceSha256:"bad"},{state:"approved"}];
  it.each(invalidDecisions)("requires an exact durable request receipt %#",async patch=>{
    const {store,decision}=fixture();
    (store.request as jest.Mock).mockResolvedValue(patch===null?null:{...decision,...patch});
    await expect(requestFiscalRetry(store,request)).rejects.toBeInstanceOf(FiscalReviewRequired);
    expect(store.approve).not.toHaveBeenCalled();
  });
  it.each([{decisionId:""},{approverId:""},{now:new Date(NaN)},{now:"invalid"},{now:new Date(now.getTime()+60000)},{now:new Date(now.getTime()-60001)}])("rejects invalid approval identity or clock %#",async patch=>{
    const {store}=fixture();
    await expect(approveFiscalRetry(store,{...approval,...patch} as typeof approval)).rejects.toBeInstanceOf(FiscalReviewRequired);
    expect(store.approve).not.toHaveBeenCalled();
  });
  it.each([null,{attemptId:""},{requestedBy:""},{requestedBy:123},{evidenceSha256:"bad"},{state:"consumed"},{requestedAt:new Date(NaN)},{expiresAt:new Date(now.getTime()-60000)},{revision:1.5}])("rejects invalid persisted approval decision %#",async patch=>{
    const {store,decision}=fixture();
    (store.readDecision as jest.Mock).mockResolvedValue(patch===null?null:{...decision,...patch});
    await expect(approveFiscalRetry(store,approval)).rejects.toBeInstanceOf(FiscalReviewRequired);
    expect(store.currentEvidenceDigest).not.toHaveBeenCalled();
    expect(store.approve).not.toHaveBeenCalled();
  });
  it("uses the exact revision, trusted digest and independent approver in CAS",async()=>{
    const {store,decision}=fixture();
    (store.readDecision as jest.Mock).mockResolvedValue({...decision,revision:7,requestedAt:now});
    (store.approve as jest.Mock).mockResolvedValue(false);
    expect(await approveFiscalRetry(store,approval)).toBe(false);
    expect(store.approve).toHaveBeenCalledWith({decisionId:approval.decisionId,expectedRevision:7,expectedEvidenceSha256:evidence,approverId:approval.approverId});
  });
  it.each([null,{newAttemptId:""},{xmlSha256:"bad"},{archiveKey:""},{issuerCui:"invalid"}])("rejects malformed consumed authorization %# before reading archive",async patch=>{
    const {store}=fixture();
    const valid={newAttemptId:"attempt-2",issuerCui:"12345674",archiveKey:"archive/1",xmlSha256:sha};
    (store.consume as jest.Mock).mockResolvedValue(patch===null?null:{...valid,...patch});
    const readArchive=jest.fn(async()=>bytes);
    await expect(consumeFiscalRetry(store,{decisionId:"decision-1",operatorId:"operator-B",readArchive})).rejects.toBeInstanceOf(FiscalReviewRequired);
    expect(readArchive).not.toHaveBeenCalled();
  });
  it.each([{decisionId:""},{operatorId:""}])("rejects malformed consume identity %# before CAS",async patch=>{
    const {store}=fixture();
    await expect(consumeFiscalRetry(store,{decisionId:"decision-1",operatorId:"operator-B",readArchive:async()=>bytes,...patch})).rejects.toBeInstanceOf(FiscalReviewRequired);
    expect(store.consume).not.toHaveBeenCalled();
  });
});

describe("Python backport: immutable fiscal retry review",()=>{
  it("uses the reviewed actor and revision despite mutation during evidence lookup",async()=>{
    const {store,decision}=fixture();
    const input={decisionId:decision.decisionId,approverId:"operator-B",now:new Date(now)};
    store.currentEvidenceDigest=async()=>{
      Object.assign(decision,{revision:99,decisionId:"foreign",evidenceSha256:"f".repeat(64)});
      input.approverId="foreign";input.now.setUTCFullYear(2099);
      return evidence;
    };
    expect(await approveFiscalRetry(store,input)).toBe(true);
    expect(store.approve).toHaveBeenCalledWith({decisionId:"decision-1",expectedRevision:1,expectedEvidenceSha256:evidence,approverId:"operator-B"});
  });
  it("rejects invalid time before reading persistence and rejects expiration equality",async()=>{
    const {store,decision}=fixture();
    await expect(approveFiscalRetry(store,{decisionId:decision.decisionId,approverId:"operator-B",now:new Date(NaN)})).rejects.toBeInstanceOf(FiscalReviewRequired);
    expect(store.readDecision).not.toHaveBeenCalled();
    await expect(approveFiscalRetry(store,{decisionId:decision.decisionId,approverId:"operator-B",now:decision.expiresAt})).rejects.toBeInstanceOf(FiscalReviewRequired);
    expect(store.approve).not.toHaveBeenCalled();
  });
  it("binds the consumed identity and hash before archive access",async()=>{
    const {store}=fixture();
    const attempt={newAttemptId:"attempt-2",issuerCui:"12345674",archiveKey:"archive/1",xmlSha256:sha};
    store.consume=async()=>attempt;
    const result=await consumeFiscalRetry(store,{decisionId:"decision-1",operatorId:"operator-B",readArchive:async key=>{
      expect(key).toBe("archive/1");attempt.newAttemptId="foreign";attempt.xmlSha256="f".repeat(64);return bytes;
    }});
    expect(result).toEqual({newAttemptId:"attempt-2",issuerCui:"12345674",archiveKey:"archive/1",xmlSha256:sha});
  });
});


describe("Independent retry authorization record and archive admission",()=>{
  it("rejects a nonordinary approval request without reading a decision",async()=>{
    const {store}=fixture();
    for(const raw of [null,123,[]]){
      await expect(approveFiscalRetry(store,raw as unknown as Parameters<typeof approveFiscalRetry>[1])).rejects.toThrow("Invalid authorization identity");
    }
    expect(store.readDecision).not.toHaveBeenCalled();
  });
  it("rejects independent consumed archive keys and issuer identifiers before archive access",async()=>{
    const {store}=fixture();
    const valid={newAttemptId:"attempt-2",issuerCui:"12345674",archiveKey:"archive/1",xmlSha256:sha};
    const readArchive=jest.fn(async()=>bytes);
    for(const patch of [{archiveKey:123},{archiveKey:"x".repeat(1025)},
      {issuerCui:123},{issuerCui:"1"},{issuerCui:"1".repeat(13)},{issuerCui:"12x"}]){
      (store.consume as jest.Mock).mockResolvedValueOnce({...valid,...patch});
      await expect(consumeFiscalRetry(store,{decisionId:"decision-1",operatorId:"operator-B",readArchive})).rejects.toThrow("Approved retry was unavailable or already consumed");
    }
    expect(readArchive).not.toHaveBeenCalled();
  });
  it("rejects invalid archive byte type and bounds even with its independently matching digest",async()=>{
    const {store}=fixture();
    const original={newAttemptId:"attempt-2",issuerCui:"12345674",archiveKey:"archive/1",xmlSha256:sha};
    for(const raw of [Buffer.alloc(0),Buffer.alloc(5000001,1),"synthetic"]){
      const xmlSha256=createHash("sha256").update(raw).digest("hex");
      (store.consume as jest.Mock).mockResolvedValueOnce({...original,xmlSha256});
      await expect(consumeFiscalRetry(store,{decisionId:"decision-1",operatorId:"operator-B",readArchive:async()=>raw as Uint8Array})).rejects.toThrow("Authorized original XML archive did not match the approval");
    }
  });
});
