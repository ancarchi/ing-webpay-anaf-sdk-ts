import { reconcileFiscalLateResponse, type FiscalLateResponseAttempt } from "../../src/modules/efactura/fiscalLateResponse";
const sha="a".repeat(64);
const attempt: FiscalLateResponseAttempt={attemptId:"attempt-1",issuerCui:"12345674",xmlSha256:sha,state:"uncertain"};
function setup(state: FiscalLateResponseAttempt["state"]="uncertain") {
  const store={
    readAttempt:jest.fn(async()=>({...attempt,state})),
    reconcile:jest.fn(async()=>true),
    recordIncident:jest.fn(async()=>true),
  };
  const transport={originalReceipt:jest.fn(async()=>({kind:"observed" as const,receipt:{
    attemptId:attempt.attemptId,xmlSha256:sha,uploadIndex:"12345678",origin:"original_authenticated_post" as const,
  }}))};
  return {attemptId:attempt.attemptId,store,transport};
}
describe("authenticated late ANAF upload receipts",()=>{
  it("fences and persists an exact late receipt and parent document state together",async()=>{
    const f=setup("uncertain");
    expect(await reconcileFiscalLateResponse(f)).toEqual({kind:"reconciled",uploadIndex:"12345678"});
    expect(f.store.reconcile).toHaveBeenCalledWith({attemptId:"attempt-1",
      xmlSha256:sha,uploadIndex:"12345678",expectedState:"uncertain"});
  });
  it("does not accept a guessed index or mismatched XML hash",async()=>{
    const f=setup();
    f.transport.originalReceipt.mockResolvedValueOnce({kind:"observed",receipt:{
      attemptId:"attempt-1",xmlSha256:"b".repeat(64),uploadIndex:"12345678",
      origin:"original_authenticated_post",
    }});
    expect((await reconcileFiscalLateResponse(f)).kind).toBe("manual_review");
    expect(f.store.reconcile).not.toHaveBeenCalled();
  });
  it("routes an active POST to the normal, existing write-ahead submission flow",async()=>{
    const f=setup("call_started");
    expect(await reconcileFiscalLateResponse(f)).toEqual({kind:"use_active_submission_flow"});
    expect(f.store.reconcile).not.toHaveBeenCalled();
  });
  it("records duplicate-risk incident instead of rewriting already superseded attempts",async()=>{
    const f=setup("retry_authorized_with_risk");
    expect(await reconcileFiscalLateResponse(f)).toEqual({kind:"duplicate_risk_incident"});
    expect(f.store.recordIncident).toHaveBeenCalledWith(expect.objectContaining({reason:"late_after_retry"}));
    expect(f.store.reconcile).not.toHaveBeenCalled();
  });
  it("demands atomic success confirmation before reporting reconciliation",async()=>{
    const f=setup();
    f.store.reconcile.mockResolvedValueOnce(false);
    expect(await reconcileFiscalLateResponse(f)).toEqual({kind:"manual_review",reason:"fenced_reconciliation_conflict"});
  });
  it("blocks receipt sources that are unavailable rather than guessing an upload index",async()=>{
    const f=setup();
    f.transport.originalReceipt.mockRejectedValueOnce(new Error("timeout"));
    expect((await reconcileFiscalLateResponse(f)).kind).toBe("manual_review");
  });
});

describe("Late receipt persistence runtime boundary", () => {
  it("rejects truthy nonboolean reconciliation confirmation", async () => {
    const f = setup();
    f.store.reconcile.mockResolvedValueOnce("true" as unknown as boolean);
    expect(await reconcileFiscalLateResponse(f)).toEqual({ kind: "manual_review", reason: "fenced_reconciliation_conflict" });
  });
  it("rejects truthy nonboolean incident confirmation", async () => {
    const f = setup("retry_authorized_with_risk");
    f.store.recordIncident.mockResolvedValueOnce("true" as unknown as boolean);
    expect(await reconcileFiscalLateResponse(f)).toEqual({ kind: "manual_review", reason: "incident_commit_not_confirmed" });
  });
});

describe("late response recovery branches",()=>{
  it("rejects unavailable or conflicting ledger identity before transport",async()=>{
    for(const patch of [{attemptId:"foreign"},{issuerCui:"invalid"},{xmlSha256:"bad"}]){
      const f=setup();f.store.readAttempt.mockResolvedValueOnce({...attempt,...patch});
      expect(await reconcileFiscalLateResponse(f)).toEqual({kind:"manual_review",reason:"attempt_identity_unverified"});
      expect(f.transport.originalReceipt).not.toHaveBeenCalled();
    }
    const f=setup();f.store.readAttempt.mockRejectedValueOnce(Error("offline"));
    expect(await reconcileFiscalLateResponse(f)).toEqual({kind:"manual_review",reason:"ledger_unavailable"});
  });
  it("distinguishes exact replay from conflicting accepted receipt",async()=>{
    for(const state of ["accepted","reconciled"] as const){
      const f=setup(state);f.store.readAttempt.mockResolvedValueOnce({...attempt,state,uploadIndex:"12345678"});
      expect(await reconcileFiscalLateResponse(f)).toEqual({kind:"already_recorded"});
      f.store.readAttempt.mockResolvedValueOnce({...attempt,state,uploadIndex:"9"});
      expect(await reconcileFiscalLateResponse(f)).toEqual({kind:"duplicate_risk_incident"});
      expect(f.store.recordIncident).toHaveBeenCalledWith(expect.objectContaining({reason:"conflicting_receipt"}));
      f.store.readAttempt.mockResolvedValueOnce({...attempt,state,uploadIndex:"9"});
      f.store.recordIncident.mockRejectedValueOnce(Error("offline"));
      expect(await reconcileFiscalLateResponse(f)).toEqual({kind:"manual_review",reason:"incident_commit_not_confirmed"});
      expect(f.store.reconcile).not.toHaveBeenCalled();
    }
  });
  it("handles unsupported state and failed fenced writes",async()=>{
    expect(await reconcileFiscalLateResponse(setup("prepared"))).toEqual({kind:"manual_review",reason:"unsupported_attempt_state"});
    const f=setup("needs_operator");f.store.reconcile.mockRejectedValueOnce(Error("offline"));
    expect(await reconcileFiscalLateResponse(f)).toEqual({kind:"manual_review",reason:"fenced_reconciliation_conflict"});
    const g=setup("retry_authorized_with_risk");g.store.recordIncident.mockRejectedValueOnce(Error("offline"));
    expect(await reconcileFiscalLateResponse(g)).toEqual({kind:"manual_review",reason:"incident_commit_not_confirmed"});
  });
});

describe("Python backport: detached late receipt source",()=>{
  it("retains the original attempt binding through transport callbacks",async()=>{
    const f=setup(),row={...attempt};
    f.store.readAttempt.mockResolvedValueOnce(row);
    const observed=await f.transport.originalReceipt();
    f.transport.originalReceipt.mockClear();
    f.transport.originalReceipt.mockImplementationOnce(async()=>{
      Object.assign(row,{attemptId:"foreign",xmlSha256:"b".repeat(64),state:"accepted"});
      return observed;
    });
    expect(await reconcileFiscalLateResponse(f)).toEqual({kind:"reconciled",uploadIndex:"12345678"});
    expect(f.store.reconcile).toHaveBeenCalledWith({attemptId:"attempt-1",xmlSha256:sha,uploadIndex:"12345678",expectedState:"uncertain"});
  });
  it("rejects executable ledger and receipt fields before any write",async()=>{
    const f=setup(),getter=jest.fn(()=>sha);
    f.store.readAttempt.mockResolvedValueOnce(Object.defineProperty({...attempt},"xmlSha256",{enumerable:true,get:getter}));
    expect(await reconcileFiscalLateResponse(f)).toEqual({kind:"manual_review",reason:"attempt_identity_unverified"});
    expect(f.transport.originalReceipt).not.toHaveBeenCalled();
    const raw=await f.transport.originalReceipt();
    f.transport.originalReceipt.mockResolvedValueOnce({...raw,receipt:Object.defineProperty({...raw.receipt},"xmlSha256",{enumerable:true,get:getter})});
    expect(await reconcileFiscalLateResponse(f)).toEqual({kind:"manual_review",reason:"receipt_binding_mismatch"});
    expect(getter).not.toHaveBeenCalled();expect(f.store.reconcile).not.toHaveBeenCalled();expect(f.store.recordIncident).not.toHaveBeenCalled();
  });
});


describe("Independent late receipt identity and original-source boundaries",()=>{
  it("rejects each invalid upload index before any fenced write",async()=>{
    for(const uploadIndex of [123,"","1".repeat(33),"123x"]){
      const f=setup(),receipt=(await f.transport.originalReceipt()).receipt;
      f.transport.originalReceipt.mockResolvedValueOnce({kind:"observed",receipt:{...receipt,uploadIndex:uploadIndex as string}});
      expect(await reconcileFiscalLateResponse(f)).toEqual({kind:"manual_review",reason:"receipt_binding_mismatch"});
      expect(f.store.reconcile).not.toHaveBeenCalled();expect(f.store.recordIncident).not.toHaveBeenCalled();
    }
  });
  it("rejects independent malformed issuer identity before transport",async()=>{
    for(const issuerCui of [123,"1","1".repeat(13),"12x"]){
      const f=setup();f.store.readAttempt.mockResolvedValueOnce({...attempt,issuerCui:issuerCui as string});
      expect(await reconcileFiscalLateResponse(f)).toEqual({kind:"manual_review",reason:"attempt_identity_unverified"});
      expect(f.transport.originalReceipt).not.toHaveBeenCalled();expect(f.store.reconcile).not.toHaveBeenCalled();
    }
  });
  it("does not promote a nonobserved source or a foreign receipt origin with matching economics",async()=>{
    for(const kind of ["unavailable","wrong"]){
      const f=setup(),receipt=(await f.transport.originalReceipt()).receipt;
      f.transport.originalReceipt.mockResolvedValueOnce({kind,receipt} as unknown as Awaited<ReturnType<typeof f.transport.originalReceipt>>);
      expect(await reconcileFiscalLateResponse(f)).toEqual({kind:"manual_review",reason:"authenticated_receipt_unavailable"});
      expect(f.store.reconcile).not.toHaveBeenCalled();
    }
    const f=setup(),receipt=(await f.transport.originalReceipt()).receipt;
    f.transport.originalReceipt.mockResolvedValueOnce({kind:"observed",receipt:{...receipt,origin:"foreign" as typeof receipt.origin}});
    expect(await reconcileFiscalLateResponse(f)).toEqual({kind:"manual_review",reason:"receipt_binding_mismatch"});
    expect(f.store.reconcile).not.toHaveBeenCalled();
  });
});
