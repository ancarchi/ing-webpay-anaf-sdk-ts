import {dispatchRefund,reconcileRefundSettlement,reconcileUnknownRefundSettlement,type UnknownRefundDispatch,type UnknownRefundSettlementEvidence,type RefundSettlementStore,type RefundSettlementIdentity,type AcceptedRefund,type RefundSettlementEvidence} from "../../src/modules/payments/safety/refundSettlement";
const input:RefundSettlementIdentity={refundId:"refund-1",providerOrderId:"order-1",accountScope:"merchant-1",environment:"uat",amountMinor:1000,currency:"RON",reason:"Customer refund"};
const evidence:RefundSettlementEvidence={status:"settled",refundId:input.refundId,providerOrderId:input.providerOrderId,accountScope:input.accountScope,environment:input.environment,amountMinor:input.amountMinor,currency:input.currency,providerReference:"ref-1",settlementReference:"settled-1",settledAt:"2026-11-24T10:00:00.000Z"};
function fixture(){
  let reserved=false,accepted:AcceptedRefund|null=null;
  const store:RefundSettlementStore={
    reserve:jest.fn(async()=>{if(reserved)return "existing" as const;reserved=true;return "reserved" as const;}),
    markExecuting:jest.fn(async()=>true),recordAccepted:jest.fn(async (v,ref)=>{accepted={...v,providerReference:ref,revision:1};return true;}),
    markUnknown:jest.fn(async()=>{}),readAccepted:jest.fn(async()=>accepted),recordSettlement:jest.fn(async()=>true),
  };
  const authorize=jest.fn(async()=>true);
  const transport={submit:jest.fn(async()=>({status:"accepted" as const,providerReference:"ref-1"}))};
  const source={lookup:jest.fn(async():Promise<RefundSettlementEvidence|{status:"pending"|"unavailable"}>=>evidence)};
  return {store,authorize,transport,source};
}
const scope={refundId:input.refundId,accountScope:input.accountScope};
describe("refund dispatch and independent settlement",()=>{
  it("dispatches once and does not claim settlement from acceptance",async()=>{
    const f=fixture();expect(await dispatchRefund(input,f)).toBe("accepted");
    expect(await dispatchRefund(input,f)).toBe("existing");
    expect(f.transport.submit).toHaveBeenCalledTimes(1);expect(f.store.recordSettlement).not.toHaveBeenCalled();
    expect(await reconcileRefundSettlement(scope,f)).toBe("settled");
    expect(f.store.recordSettlement).toHaveBeenCalledWith(expect.objectContaining({revision:1}),evidence,expect.stringMatching(/^[a-f0-9]{64}$/));
  });
  it("retains an unknown dispatch without repeating it",async()=>{
    const f=fixture();f.transport.submit.mockRejectedValueOnce(Error("timeout"));
    expect(await dispatchRefund(input,f)).toBe("manual_review");expect(await dispatchRefund(input,f)).toBe("existing");
    expect(f.transport.submit).toHaveBeenCalledTimes(1);expect(f.store.markUnknown).toHaveBeenCalledTimes(1);
  });
  it("does not dispatch or read evidence without authorization",async()=>{
    const f=fixture();f.authorize.mockResolvedValue(false);
    expect(await dispatchRefund(input,f)).toBe("not_authorized");expect(await reconcileRefundSettlement(scope,f)).toBe("not_authorized");
    expect(f.transport.submit).not.toHaveBeenCalled();expect(f.source.lookup).not.toHaveBeenCalled();
  });
  it("keeps pending settlement distinct from success",async()=>{
    const f=fixture();await dispatchRefund(input,f);f.source.lookup.mockResolvedValueOnce({status:"pending"});
    expect(await reconcileRefundSettlement(scope,f)).toBe("pending");expect(f.store.recordSettlement).not.toHaveBeenCalled();
  });
  it.each([{amountMinor:999},{currency:"EUR" as const},{accountScope:"other"},{environment:"live" as const},{providerOrderId:"other"},{providerReference:"other"},{refundId:"other"}])("rejects conflicting settlement evidence %j",async delta=>{
    const f=fixture();await dispatchRefund(input,f);f.source.lookup.mockResolvedValueOnce({...evidence,...delta});
    expect(await reconcileRefundSettlement(scope,f)).toBe("manual_review");expect(f.store.recordSettlement).not.toHaveBeenCalled();
  });
  it("requires literal durable settlement commit",async()=>{
    const f=fixture();await dispatchRefund(input,f);f.store.recordSettlement=async()=>"true" as unknown as boolean;
    expect(await reconcileRefundSettlement(scope,f)).toBe("manual_review");
  });
});

describe("independent recovery of unknown refund dispatch",()=>{
  const original:UnknownRefundDispatch={...input,state:"outcome_unknown",dispatchAttemptId:"attempt-1",providerReference:null,revision:2};
  const settled:UnknownRefundSettlementEvidence={...evidence,dispatchAttemptId:"attempt-1",sourceVersion:"source-1"};
  function recovery(){
    return {authorize:jest.fn(async()=>true),store:{
      readUnknownDispatch:jest.fn(async():Promise<UnknownRefundDispatch|null>=>original),
      recordUnknownSettlement:jest.fn(async()=>true),
    },source:{lookup:jest.fn(async():Promise<UnknownRefundSettlementEvidence|{status:"pending"|"unavailable"}>=>settled)}};
  }
  it("recovers a lost receipt only from independently correlated evidence",async()=>{
    const p=recovery();
    expect(await reconcileUnknownRefundSettlement(scope,p)).toBe("settled");
    expect(p.source.lookup).toHaveBeenCalledWith(original);
    expect(p.store.recordUnknownSettlement).toHaveBeenCalledWith(original,settled,expect.stringMatching(/^[a-f0-9]{64}$/));
  });
  it.each([{dispatchAttemptId:"other"},{amountMinor:999},{accountScope:"foreign"},{environment:"live" as const},{currency:"EUR" as const},{providerOrderId:"foreign"},{refundId:"other"},{sourceVersion:""},{settledAt:"invalid"}])("rejects conflicting independent evidence %j",async delta=>{
    const p=recovery();p.source.lookup.mockResolvedValueOnce({...settled,...delta});
    expect(await reconcileUnknownRefundSettlement(scope,p)).toBe("manual_review");expect(p.store.recordUnknownSettlement).not.toHaveBeenCalled();
  });
  it("rejects an existing conflicting provider reference",async()=>{
    const p=recovery();p.store.readUnknownDispatch.mockResolvedValueOnce({...original,providerReference:"other"});
    expect(await reconcileUnknownRefundSettlement(scope,p)).toBe("manual_review");expect(p.store.recordUnknownSettlement).not.toHaveBeenCalled();
  });
  it("does not look up undispatched reservations or absent markers",async()=>{
    const p=recovery();p.store.readUnknownDispatch.mockResolvedValueOnce({...original,state:"reserved" as "outcome_unknown"}).mockResolvedValueOnce(null);
    expect(await reconcileUnknownRefundSettlement(scope,p)).toBe("manual_review");expect(await reconcileUnknownRefundSettlement(scope,p)).toBe("manual_review");
    expect(p.source.lookup).not.toHaveBeenCalled();
  });
  it("denies unauthorized access and never settles a pending result or ambiguous write",async()=>{
    const p=recovery();p.authorize.mockResolvedValueOnce(false);
    expect(await reconcileUnknownRefundSettlement(scope,p)).toBe("not_authorized");expect(p.store.readUnknownDispatch).not.toHaveBeenCalled();
    p.source.lookup.mockResolvedValueOnce({status:"pending"});
    expect(await reconcileUnknownRefundSettlement(scope,p)).toBe("pending");expect(p.store.recordUnknownSettlement).not.toHaveBeenCalled();
    p.store.recordUnknownSettlement.mockResolvedValueOnce(false);
    expect(await reconcileUnknownRefundSettlement(scope,p)).toBe("manual_review");
  });
  it("rejects executable evidence properties without invoking them",async()=>{
    const p=recovery(),getter=jest.fn(()=>settled.providerReference);
    p.source.lookup.mockResolvedValueOnce(Object.defineProperty({...settled},"providerReference",{get:getter,enumerable:true}));
    expect(await reconcileUnknownRefundSettlement(scope,p)).toBe("manual_review");expect(getter).not.toHaveBeenCalled();expect(p.store.recordUnknownSettlement).not.toHaveBeenCalled();
  });
});

describe("refund settlement fail-closed branch matrix",()=>{
  it.each([{refundId:""},{providerOrderId:" "},{accountScope:""},{environment:"invalid"},{currency:"USD"},{amountMinor:0},{amountMinor:1.5},{reason:" "},{reason:"x".repeat(257)},{reason:"x\n"}])("rejects invalid refund request %#",async patch=>{
    const f=fixture();await expect(dispatchRefund({...input,...patch} as RefundSettlementIdentity,f)).rejects.toThrow();
    expect(f.authorize).not.toHaveBeenCalled();expect(f.transport.submit).not.toHaveBeenCalled();
  });
  it("blocks failed claim and execution marker and preserves unresolved dispatch on failed audit",async()=>{
    const f=fixture();(f.store.reserve as jest.Mock).mockResolvedValueOnce("conflict");
    expect(await dispatchRefund(input,f)).toBe("manual_review");expect(f.transport.submit).not.toHaveBeenCalled();
    const g=fixture();(g.store.markExecuting as jest.Mock).mockResolvedValueOnce(false);
    expect(await dispatchRefund(input,g)).toBe("manual_review");expect(g.transport.submit).not.toHaveBeenCalled();
    const h=fixture();(h.store.recordAccepted as jest.Mock).mockResolvedValueOnce(false);(h.store.markUnknown as jest.Mock).mockRejectedValueOnce(Error("offline"));
    expect(await dispatchRefund(input,h)).toBe("manual_review");expect(await dispatchRefund(input,h)).toBe("existing");expect(h.transport.submit).toHaveBeenCalledTimes(1);
  });
  it("rejects missing or malformed accepted records and invalid settlement timestamps",async()=>{
    const f=fixture();
    expect(await reconcileRefundSettlement(scope,f)).toBe("manual_review");
    const original={...input,providerReference:"ref-1",revision:1};
    for(const patch of [{refundId:"other"},{accountScope:"other"},{providerReference:""},{revision:0},{revision:1.5}]){
      (f.store.readAccepted as jest.Mock).mockResolvedValueOnce({...original,...patch});
      expect(await reconcileRefundSettlement(scope,f)).toBe("manual_review");
    }
    expect(f.source.lookup).not.toHaveBeenCalled();
    (f.store.readAccepted as jest.Mock).mockResolvedValue(original);
    for(const patch of [{settlementReference:""},{settledAt:"bad"},{settledAt:"2026-99-99T00:00:00.000Z"},{settledAt:"2026-02-30T00:00:00.000Z"}]){
      f.source.lookup.mockResolvedValueOnce({...evidence,...patch});
      expect(await reconcileRefundSettlement(scope,f)).toBe("manual_review");
    }
    f.source.lookup.mockRejectedValueOnce(Error("offline"));
    expect(await reconcileRefundSettlement(scope,f)).toBe("manual_review");expect(f.store.recordSettlement).not.toHaveBeenCalled();
  });
});

describe("independent refund settlement identity and persistence boundaries",()=>{
  it.each([{refundId:""},{accountScope:""}])("rejects invalid lookup identity %#",async patch=>{
    const f=fixture();
    await expect(reconcileRefundSettlement({...scope,...patch},f)).rejects.toThrow();
    expect(f.authorize).not.toHaveBeenCalled();
  });
  it("rejects invalid bank acceptance and preserves the execution marker",async()=>{
    for(const reply of [null,{status:"pending",providerReference:"ref-1"},{status:"accepted",providerReference:""}]){
      const f=fixture();
      (f.transport.submit as jest.Mock).mockResolvedValueOnce(reply);
      expect(await dispatchRefund(input,f)).toBe("manual_review");
      expect(f.store.recordAccepted).not.toHaveBeenCalled();
      expect(f.store.markUnknown).toHaveBeenCalledWith(input);
    }
  });
  it("requires independently valid accepted records and exact typed settlement evidence",async()=>{
    const f=fixture();
    const original={...input,providerReference:"ref-1",revision:1};
    for(const patch of [{reason:""},{amountMinor:0},{environment:"invalid"},{currency:"USD"},{providerOrderId:""}]){
      (f.store.readAccepted as jest.Mock).mockResolvedValueOnce({...original,...patch});
      expect(await reconcileRefundSettlement(scope,f)).toBe("manual_review");
    }
    expect(f.source.lookup).not.toHaveBeenCalled();
    (f.store.readAccepted as jest.Mock).mockResolvedValue(original);
    for(const raw of [null,{status:"unavailable"},{...evidence,settledAt:123},{...evidence,settledAt:"2026-11-24T10:00:00Z"},{...evidence,settlementReference:123}]){
      (f.source.lookup as jest.Mock).mockResolvedValueOnce(raw);
      expect(await reconcileRefundSettlement(scope,f)).toBe("manual_review");
    }
    expect(f.store.recordSettlement).not.toHaveBeenCalled();
  });
  const original:UnknownRefundDispatch={...input,state:"outcome_unknown",dispatchAttemptId:"attempt-1",providerReference:"ref-1",revision:2};
  const settled:UnknownRefundSettlementEvidence={...evidence,dispatchAttemptId:"attempt-1",sourceVersion:"source-1"};
  function recovery(){
    return {authorize:jest.fn(async()=>true),store:{readUnknownDispatch:jest.fn(async()=>original),recordUnknownSettlement:jest.fn(async()=>true)},source:{lookup:jest.fn(async()=>settled)}};
  }
  it.each([{refundId:""},{accountScope:""},{extra:true}])("rejects malformed unknown lookup scope %#",async patch=>{
    const p=recovery();
    expect(await reconcileUnknownRefundSettlement({...scope,...patch},p)).toBe("manual_review");
    expect(p.authorize).not.toHaveBeenCalled();
  });
  it.each([{refundId:"other"},{accountScope:"other"},{amountMinor:0},{dispatchAttemptId:""},{providerReference:""},{revision:0},{revision:1.5},{providerOrderId:""},{reason:123}])("rejects malformed unknown dispatch %#",async patch=>{
    const p=recovery();
    (p.store.readUnknownDispatch as jest.Mock).mockResolvedValueOnce({...original,...patch});
    expect(await reconcileUnknownRefundSettlement(scope,p)).toBe("manual_review");
    expect(p.source.lookup).not.toHaveBeenCalled();
  });
  it.each([{status:"unavailable"},{providerReference:""},{providerReference:"other"},{settlementReference:""},{settledAt:123},{settledAt:"2026-11-24T10:00:00Z"},{settledAt:"2026-99-99T10:00:00.000Z"},{settledAt:"2026-02-30T10:00:00.000Z"},{extra:true}])("rejects invalid independent recovery receipt %#",async patch=>{
    const p=recovery();
    (p.source.lookup as jest.Mock).mockResolvedValueOnce({...settled,...patch});
    expect(await reconcileUnknownRefundSettlement(scope,p)).toBe("manual_review");
    expect(p.store.recordUnknownSettlement).not.toHaveBeenCalled();
  });
  it("rejects executable, inherited and extra properties before authorizing lookup",async()=>{
    const p=recovery(),getter=jest.fn(()=>scope.refundId);
    for(const raw of [null,[],new Proxy(scope,{}),Object.create(scope),Object.defineProperty({...scope},"refundId",{get:getter,enumerable:true}),Object.defineProperty({...scope},"refundId",{enumerable:false})]){
      expect(await reconcileUnknownRefundSettlement(raw as typeof scope,p)).toBe("manual_review");
    }
    expect(getter).not.toHaveBeenCalled();expect(p.authorize).not.toHaveBeenCalled();
  });
  it("records the independently calculated digest of exact recovered settlement facts",async()=>{
    const {createHash}=require("node:crypto") as typeof import("node:crypto");
    const p=recovery();
    const digest=createHash("sha256").update(JSON.stringify(["unknown-refund-settlement:v1",settled.refundId,settled.providerOrderId,settled.accountScope,settled.environment,settled.amountMinor,settled.currency,settled.dispatchAttemptId,settled.providerReference,settled.settlementReference,settled.sourceVersion,settled.settledAt])).digest("hex");
    expect(await reconcileUnknownRefundSettlement(scope,p)).toBe("settled");
    expect(p.store.recordUnknownSettlement).toHaveBeenCalledWith(original,settled,digest);
  });
});

describe("refund exact authorization and receipt shape boundaries",()=>{
  it("rejects malformed lookup scope before any port even when only one field is invalid",async()=>{
    for(const patch of [{refundId:null},{accountScope:null},{refundId:123},{accountScope:"bad scope"}]){
      const f=fixture();
      await expect(reconcileRefundSettlement({...scope,...patch} as unknown as typeof scope,f)).rejects.toThrow("Invalid refund lookup");
      expect(f.authorize).not.toHaveBeenCalled();expect(f.store.readAccepted).not.toHaveBeenCalled();
    }
  });
  it("does not settle an accepted row with noninteger revision or invalid economics",async()=>{
    for(const patch of [{revision:-1},{revision:"1"},{revision:Number.MAX_SAFE_INTEGER+1},{reason:123},{amountMinor:1.5},{providerReference:123}]){
      const f=fixture();
      (f.store.readAccepted as jest.Mock).mockResolvedValueOnce({...input,providerReference:"ref-1",revision:1,...patch});
      expect(await reconcileRefundSettlement(scope,f)).toBe("manual_review");
      expect(f.source.lookup).not.toHaveBeenCalled();expect(f.store.recordSettlement).not.toHaveBeenCalled();
    }
  });
  it("rejects nonrecord recovery scope without executing getters or authorization",async()=>{
    const authorize=jest.fn(async()=>true),get=jest.fn(()=>scope.accountScope);
    const ports={authorize,store:{readUnknownDispatch:jest.fn(async()=>null),recordUnknownSettlement:jest.fn(async()=>true)},source:{lookup:jest.fn(async()=>({status:"pending" as const}))}};
    for(const value of [false,1,"scope",{...scope,[Symbol("extra")]:true},Object.defineProperty({...scope},"accountScope",{enumerable:true,get})]){
      expect(await reconcileUnknownRefundSettlement(value as unknown as typeof scope,ports)).toBe("manual_review");
    }
    expect(get).not.toHaveBeenCalled();expect(authorize).not.toHaveBeenCalled();
  });
});

describe("Python backport: lost dispatch acknowledgement",()=>{
  it("never submits when reserve throws",async()=>{
    const f=fixture();f.store.reserve=async()=>{throw Error("lost acknowledgement");};
    expect(await dispatchRefund(input,f)).toBe("manual_review");
    expect(f.store.markExecuting).not.toHaveBeenCalled();
    expect(f.transport.submit).not.toHaveBeenCalled();
  });
  it("never submits after a lost execution acknowledgement or subsequent replay",async()=>{
    const f=fixture();f.store.markExecuting=async()=>{throw Error("lost acknowledgement");};
    expect(await dispatchRefund(input,f)).toBe("manual_review");
    expect(await dispatchRefund(input,f)).toBe("existing");
    expect(f.transport.submit).not.toHaveBeenCalled();
  });
});

describe("Python backport: exact settlement evidence",()=>{
  it("rejects accessors before dispatch or settlement without evaluating them",async()=>{
    const f=fixture(),getter=jest.fn(()=>input.refundId);
    await expect(dispatchRefund(Object.defineProperty({...input},"refundId",{enumerable:true,get:getter}),f)).rejects.toThrow();
    expect(f.authorize).not.toHaveBeenCalled();expect(f.transport.submit).not.toHaveBeenCalled();
    await dispatchRefund(input,f);
    const ref=jest.fn(()=>evidence.providerReference);
    f.source.lookup.mockResolvedValueOnce(Object.defineProperty({...evidence},"providerReference",{enumerable:true,get:ref}));
    expect(await reconcileRefundSettlement(scope,f)).toBe("manual_review");
    expect(f.store.recordSettlement).not.toHaveBeenCalled();
    expect(getter).not.toHaveBeenCalled();expect(ref).not.toHaveBeenCalled();
  });
  it("requires exact settlement and pending schemas and real calendar instants",async()=>{
    const f=fixture();await dispatchRefund(input,f);
    for(const value of [{...evidence,untrusted:true},{status:"pending",settlementReference:"foreign"},
      {...evidence,settledAt:"0000-01-01T00:00:00.000Z"},{...evidence,settlementReference:"ref\n"}]){
      (f.source.lookup as jest.Mock).mockResolvedValueOnce(value);
      expect(await reconcileRefundSettlement(scope,f)).toBe("manual_review");
    }
    expect(f.store.recordSettlement).not.toHaveBeenCalled();
  });
  it("binds dispatch identity before authorization and reads exact settlement digest",async()=>{
    const f=fixture(),request={...input};
    f.authorize.mockImplementationOnce(async()=>{request.amountMinor=1;return true;});
    expect(await dispatchRefund(request,f)).toBe("accepted");
    expect(f.transport.submit).toHaveBeenCalledWith(input);
    expect(await reconcileRefundSettlement(scope,f)).toBe("settled");
    const {createHash}=require("node:crypto") as typeof import("node:crypto");
    const digest=createHash("sha256").update(JSON.stringify(["refund-settlement:v1","refund-1","order-1","merchant-1","uat",1000,"RON","ref-1","settled-1","2026-11-24T10:00:00.000Z"])).digest("hex");
    expect(f.store.recordSettlement).toHaveBeenCalledWith({...input,providerReference:"ref-1",revision:1},evidence,digest);
  });
});


describe("Independent refund trust-boundary and settlement evidence matrix",()=>{
  it("rejects exotic dispatch records before authorization and accepts ordinary null-prototype data",async()=>{
    const f=fixture(),trap=jest.fn(()=>{throw Error("unexpected trap");});
    const invalid=[null,123,Object.assign([],{...input}),new Proxy(input,{ownKeys:trap}),
      {...input,[Symbol("foreign")]:true},Object.defineProperty({...input},"hidden",{value:true}),
      Object.defineProperty({...input},"refundId",{enumerable:true,get:trap})];
    for(const raw of invalid)await expect(dispatchRefund(raw as RefundSettlementIdentity,f)).rejects.toThrow("Invalid refund identity");
    expect(trap).not.toHaveBeenCalled();expect(f.authorize).not.toHaveBeenCalled();expect(f.store.reserve).not.toHaveBeenCalled();
    expect(await dispatchRefund(Object.assign(Object.create(null),input),f)).toBe("accepted");
  });
  it("rejects complete but nonsettled, malformed and nonordinary evidence before recording",async()=>{
    const f=fixture();expect(await dispatchRefund(input,f)).toBe("accepted");
    const trap=jest.fn(()=>{throw Error("unexpected trap");});
    const invalid=[null,123,Object.assign([],{...evidence}),{...evidence,status:"pending"},
      {...evidence,settledAt:"0000-01-01T00:00:00.000Z"},{...evidence,settledAt:123},
      {...evidence,settledAt:"2026-11-24T10:00:00Z"},{...evidence,settledAt:"2026-02-30T00:00:00.000Z"},
      new Proxy(evidence,{ownKeys:trap})];
    for(const raw of invalid){
      f.source.lookup.mockResolvedValueOnce(raw as RefundSettlementEvidence);
      expect(await reconcileRefundSettlement(scope,f)).toBe("manual_review");
    }
    expect(f.store.recordSettlement).not.toHaveBeenCalled();expect(trap).not.toHaveBeenCalled();
    f.source.lookup.mockResolvedValueOnce(Object.assign(Object.create(null),evidence));
    expect(await reconcileRefundSettlement(scope,f)).toBe("settled");
  });
  it("requires valid independent timestamps and ordinary unknown-dispatch evidence",async()=>{
    const original:UnknownRefundDispatch={...input,state:"outcome_unknown",dispatchAttemptId:"attempt-1",providerReference:null,revision:2};
    const settled:UnknownRefundSettlementEvidence={...evidence,dispatchAttemptId:"attempt-1",sourceVersion:"source-1"};
    const trap=jest.fn(()=>{throw Error("unexpected trap");});
    const lookup=jest.fn(async():Promise<UnknownRefundSettlementEvidence|{status:"pending"|"unavailable"}>=>settled);
    const ports={authorize:jest.fn(async()=>true),store:{readUnknownDispatch:jest.fn(async()=>original),recordUnknownSettlement:jest.fn(async()=>true)},source:{lookup}};
    for(const raw of [null,123,Object.assign([],{...settled}),new Proxy(settled,{ownKeys:trap}),
      {...settled,settledAt:123},{...settled,settledAt:"0000-01-01T00:00:00.000Z"},
      {...settled,settledAt:"2026-11-24T10:00:00Z"},{...settled,settledAt:"2026-02-30T00:00:00.000Z"}]){
      lookup.mockResolvedValueOnce(raw as UnknownRefundSettlementEvidence);
      expect(await reconcileUnknownRefundSettlement(scope,ports)).toBe("manual_review");
    }
    expect(trap).not.toHaveBeenCalled();expect(ports.store.recordUnknownSettlement).not.toHaveBeenCalled();
    lookup.mockResolvedValueOnce(Object.assign(Object.create(null),settled));
    expect(await reconcileUnknownRefundSettlement(scope,ports)).toBe("settled");
  });
});
