import { allocateFiscalNumber } from "../../src/modules/efactura/fiscalNumbering";
import { executeAuthorizedRefund } from "../../src/modules/payments/safety/refundLifecycle";
describe("durable invoice numbering", () => {
  it("allocates a serial number only using an atomic caller-provided store", async () => {
    let next = 0;
    const store = { next: jest.fn(async () => ++next) };
    expect(await allocateFiscalNumber(store, "inv", 2026)).toBe("INV-2026-000001");
    expect(await allocateFiscalNumber(store, "inv", 2026)).toBe("INV-2026-000002");
  });
  it("rejects malformed series and nonmonotonic or impossible sequence values", async () => {
    await expect(allocateFiscalNumber({ next: async () => 0 }, "INV", 2026)).rejects.toThrow();
    await expect(allocateFiscalNumber({ next: async () => 2 }, "../", 2026)).rejects.toThrow();
  });
});
describe("authorized refund lifecycle", () => {
  const refund = { refundId: "refund-1", providerOrderId: "bank-1", amountMinor: 1000, currency: "RON" as const, reason: "customer_refund" };
  const mock = () => ({
    authorize: jest.fn(async () => true),
    store: {
      reserve: jest.fn(async () => ({ kind: "reserved" as const })),
      markExecuting: jest.fn(async () => true),
      markSucceeded: jest.fn(async () => true),
      markReview: jest.fn(async () => {}),
    },
    transport: { refund: jest.fn(async () => ({ confirmedReference: "provider-ref-1" })) },
  });
  it("executes only after authorization and a committed provider receipt", async () => {
    const ports = mock();
    expect(await executeAuthorizedRefund(refund, ports)).toEqual({ kind: "succeeded" });
    expect(ports.store.reserve).toHaveBeenCalledTimes(1);
    expect(ports.store.markSucceeded).toHaveBeenCalledWith("refund-1", "provider-ref-1");
  });
  it("never submits an unauthorized refund", async () => {
    const ports = mock();
    ports.authorize.mockResolvedValueOnce(false);
    expect(await executeAuthorizedRefund(refund, ports)).toEqual({ kind: "not_authorized" });
    expect(ports.transport.refund).not.toHaveBeenCalled();
  });
  it("leaves an uncertain refund for manual review without repeating it", async () => {
    const ports = mock();
    ports.transport.refund.mockRejectedValueOnce(new Error("timeout"));
    expect(await executeAuthorizedRefund(refund, ports)).toEqual({ kind: "manual_review" });
    expect(ports.store.markReview).toHaveBeenCalledWith("refund-1", "refund_outcome_unknown");
  });
});

describe("Refund runtime authorization boundary", () => {
  const request = { refundId: "refund-2", providerOrderId: "bank-1", amountMinor: 100, currency: "RON" as const, reason: "fixture" };
  function ports() {
    return { authorize: jest.fn(async () => true), store: {
      reserve: jest.fn(async () => ({ kind: "reserved" as const })),
      markExecuting: jest.fn(async () => true), markSucceeded: jest.fn(async () => true),
      markReview: jest.fn(async () => {}),
    }, transport: { refund: jest.fn(async () => ({ confirmedReference: "receipt-1" })) } };
  }
  it("rejects unsupported currency before authorization", async () => {
    const p = ports();
    await expect(executeAuthorizedRefund({ ...request, currency: "USD" as "RON" }, p)).rejects.toThrow();
    expect(p.authorize).not.toHaveBeenCalled();
  });
  it("requires literal authorization", async () => {
    const p = ports();
    p.authorize.mockResolvedValueOnce("true" as unknown as boolean);
    expect(await executeAuthorizedRefund(request, p)).toEqual({ kind: "not_authorized" });
    expect(p.store.reserve).not.toHaveBeenCalled();
  });
  it("rejects unknown reservation outcomes before dispatch", async () => {
    const p = ports();
    p.store.reserve.mockResolvedValueOnce({ kind: "unknown" as "reserved" });
    expect(await executeAuthorizedRefund(request, p)).toEqual({ kind: "manual_review" });
    expect(p.transport.refund).not.toHaveBeenCalled();
  });
  it("requires a committed execution marker", async () => {
    const p = ports();
    p.store.markExecuting.mockResolvedValueOnce("true" as unknown as boolean);
    expect(await executeAuthorizedRefund(request, p)).toEqual({ kind: "manual_review" });
    expect(p.transport.refund).not.toHaveBeenCalled();
  });
  it("rejects invalid provider receipt references", async () => {
    const p = ports();
    p.transport.refund.mockResolvedValueOnce({ confirmedReference: "invalid reference" });
    expect(await executeAuthorizedRefund(request, p)).toEqual({ kind: "manual_review" });
    expect(p.store.markSucceeded).not.toHaveBeenCalled();
  });
  it("requires literal receipt persistence success", async () => {
    const p = ports();
    p.store.markSucceeded.mockResolvedValueOnce("true" as unknown as boolean);
    expect(await executeAuthorizedRefund(request, p)).toEqual({ kind: "manual_review" });
  });
});


describe("immutable authorized refund request", () => {
  const original = { refundId:"refund-fixed", providerOrderId:"bank-original", amountMinor:100, currency:"RON" as const, reason:"fixture" };
  function fixture(){
    return {authorize:jest.fn(async()=>true),store:{
      reserve:jest.fn(async()=>({kind:"reserved" as const})),
      markExecuting:jest.fn(async()=>true),markSucceeded:jest.fn(async()=>true),
      markReview:jest.fn(async()=>{}),
    },transport:{refund:jest.fn(async()=>({confirmedReference:"receipt-fixed"}))}};
  }
  it("retains the original identity and amount across authorization and reservation awaits",async()=>{
    const p=fixture(),request={...original};
    p.authorize.mockImplementationOnce(async()=>{request.amountMinor=999;request.providerOrderId="foreign-order";return true;});
    p.store.reserve.mockImplementationOnce(async()=>{request.refundId="foreign-refund";return {kind:"reserved"};});
    expect(await executeAuthorizedRefund(request,p)).toEqual({kind:"succeeded"});
    expect(p.authorize).toHaveBeenCalledWith(original);
    expect(p.store.reserve).toHaveBeenCalledWith(original);
    expect(p.transport.refund).toHaveBeenCalledWith(original);
    expect(p.store.markExecuting).toHaveBeenCalledWith(original.refundId);
    expect(p.store.markSucceeded).toHaveBeenCalledWith(original.refundId,"receipt-fixed");
    expect(Object.isFrozen((p.transport.refund.mock.calls as unknown as [unknown][])[0][0])).toBe(true);
  });
  it("rejects coercible identifiers, accessor properties and proxies before authorization",async()=>{
    const p=fixture(),coerce=jest.fn(()=>original.refundId),getter=jest.fn(()=>original.amountMinor),trap=jest.fn(()=>original.refundId);
    const malformed=[{...original,refundId:{toString:coerce}},
      Object.defineProperty({...original},"amountMinor",{get:getter,enumerable:true}),
      new Proxy(original,{get:trap})];
    for(const input of malformed) await expect(executeAuthorizedRefund(input as unknown as typeof original,p)).rejects.toThrow("Invalid refund request");
    expect(coerce).not.toHaveBeenCalled();expect(getter).not.toHaveBeenCalled();expect(trap).not.toHaveBeenCalled();
    expect(p.authorize).not.toHaveBeenCalled();expect(p.transport.refund).not.toHaveBeenCalled();
  });
  it("returns manual review when transport and review persistence fail after the execution marker",async()=>{
    const p=fixture();p.transport.refund.mockRejectedValueOnce(Error("unknown transport"));p.store.markReview.mockRejectedValueOnce(Error("storage unavailable"));
    expect(await executeAuthorizedRefund(original,p)).toEqual({kind:"manual_review"});
    expect(p.store.markExecuting).toHaveBeenCalledTimes(1);expect(p.transport.refund).toHaveBeenCalledTimes(1);
    expect(p.store.markSucceeded).not.toHaveBeenCalled();
  });
});

describe("refund independent runtime validation and exact authorization",()=>{
  const request={refundId:"refund-3",providerOrderId:"bank-3",amountMinor:100,currency:"EUR" as const,reason:"synthetic refund"};
  function ports(){
    return {authorize:jest.fn(async()=>true),store:{reserve:jest.fn(async()=>({kind:"reserved" as const})),markExecuting:jest.fn(async()=>true),markSucceeded:jest.fn(async()=>true),markReview:jest.fn(async()=>{})},transport:{refund:jest.fn(async()=>({confirmedReference:"receipt-3"}))}};
  }
  it("rejects every independently malformed field before authorization",async()=>{
    const p=ports();
    for(const patch of [{refundId:""},{refundId:"x".repeat(129)},{providerOrderId:123},{providerOrderId:"bad id"},{amountMinor:0},{amountMinor:1.5},{amountMinor:Number.MAX_SAFE_INTEGER+1},{reason:123},{reason:" "},{reason:"x".repeat(257)},{reason:"line\nfeed"}]){
      await expect(executeAuthorizedRefund({...request,...patch} as unknown as typeof request,p)).rejects.toThrow("Invalid refund request");
    }
    expect(p.authorize).not.toHaveBeenCalled();expect(p.store.reserve).not.toHaveBeenCalled();expect(p.transport.refund).not.toHaveBeenCalled();
  });
  it("rejects malformed request prototypes and descriptors without accessing them",async()=>{
    const p=ports();
    for(const raw of [null,123,"refund",[],Object.create(request),Object.defineProperty({...request},"reason",{enumerable:false})]){
      await expect(executeAuthorizedRefund(raw as unknown as typeof request,p)).rejects.toThrow("Invalid refund request");
    }
    expect(p.authorize).not.toHaveBeenCalled();
    expect(await executeAuthorizedRefund(Object.assign(Object.create(null),request),p)).toEqual({kind:"succeeded"});
  });
  it("rejects malformed provider acknowledgement before marking success and retains the exact review reason",async()=>{
    for(const receipt of [null,{}, {confirmedReference:123},{confirmedReference:""},{confirmedReference:"x".repeat(129)}]){
      const p=ports();
      (p.transport.refund as jest.Mock).mockResolvedValueOnce(receipt);
      expect(await executeAuthorizedRefund(request,p)).toEqual({kind:"manual_review"});
      expect(p.store.markSucceeded).not.toHaveBeenCalled();
      expect(p.store.markReview).toHaveBeenCalledWith(request.refundId,"refund_receipt_uncommitted");
    }
  });
  it("accepts exact maximum-length identifiers and reason and preserves EUR economics",async()=>{
    const p=ports(),max={...request,refundId:"r".repeat(128),providerOrderId:"b".repeat(128),reason:"x".repeat(256)};
    expect(await executeAuthorizedRefund(max,p)).toEqual({kind:"succeeded"});
    expect(p.transport.refund).toHaveBeenCalledWith(max);
    expect(p.store.markSucceeded).toHaveBeenCalledWith(max.refundId,"receipt-3");
  });
});

describe("refund receipt trust boundary",()=>{
  const request={refundId:"refund-receipt",providerOrderId:"bank-receipt",amountMinor:100,currency:"RON" as const,reason:"synthetic"};
  function ports(){
    return {authorize:jest.fn(async()=>true),store:{reserve:jest.fn(async()=>({kind:"reserved" as const})),markExecuting:jest.fn(async()=>true),markSucceeded:jest.fn(async()=>true),markReview:jest.fn(async()=>{})},transport:{refund:jest.fn(async()=>({confirmedReference:"receipt-valid"}))}};
  }
  it("rejects executable, inherited and hidden receipt fields without committing a refund",async()=>{
    const getter=jest.fn().mockReturnValueOnce("receipt-valid").mockReturnValueOnce("receipt-valid").mockReturnValue("invalid reference");
    const trap=jest.fn((target:{confirmedReference:string},key:string|symbol)=>Reflect.get(target,key));
    const proxy=new Proxy({confirmedReference:"receipt-valid"},{get:trap});
    for(const receipt of [
      Object.defineProperty({},"confirmedReference",{get:getter,enumerable:true}),
      Object.create({confirmedReference:"receipt-valid"}),
      Object.defineProperty({},"confirmedReference",{value:"receipt-valid",enumerable:false}),
      proxy,
    ]){
      const p=ports();(p.transport.refund as jest.Mock).mockResolvedValueOnce(receipt);
      expect(await executeAuthorizedRefund(request,p)).toEqual({kind:"manual_review"});
      expect(p.store.markSucceeded).not.toHaveBeenCalled();
      expect(p.store.markReview).toHaveBeenCalledWith(request.refundId,"refund_receipt_uncommitted");
      expect(p.transport.refund).toHaveBeenCalledTimes(1);
    }
    expect(getter).not.toHaveBeenCalled();
    // Promise assimilation may read "then"; the receipt reference itself must not be accessed.
    expect(trap.mock.calls.some(([,key])=>key==="confirmedReference")).toBe(false);
  });
  it("persists the exact validated own reference once",async()=>{
    const p=ports(),receipt=Object.assign(Object.create(null),{confirmedReference:"receipt-original"});
    (p.transport.refund as jest.Mock).mockResolvedValueOnce(receipt);
    p.store.markSucceeded.mockImplementationOnce(async()=>{receipt.confirmedReference="changed";return true;});
    expect(await executeAuthorizedRefund(request,p)).toEqual({kind:"succeeded"});
    expect(p.store.markSucceeded).toHaveBeenCalledTimes(1);
    expect(p.store.markSucceeded).toHaveBeenCalledWith(request.refundId,"receipt-original");
  });
});

describe("Python backport: uncertain refund persistence acknowledgement",()=>{
  const request={refundId:"refund-uncertain",providerOrderId:"bank-1",amountMinor:100,currency:"RON" as const,reason:"synthetic"};
  it.each(["reserve","markExecuting"] as const)("never dispatches after %s rejects",async stage=>{
    const ports={authorize:jest.fn(async()=>true),store:{
      reserve:jest.fn(async()=>({kind:"reserved" as const})),
      markExecuting:jest.fn(async()=>true),markSucceeded:jest.fn(async()=>true),markReview:jest.fn(async()=>{}),
    },transport:{refund:jest.fn(async()=>({confirmedReference:"receipt"}))}};
    ports.store[stage].mockRejectedValueOnce(Error("lost acknowledgement"));
    expect(await executeAuthorizedRefund(request,ports)).toEqual({kind:"manual_review"});
    expect(ports.transport.refund).not.toHaveBeenCalled();
    expect(ports.store.markSucceeded).not.toHaveBeenCalled();
    if(stage==="reserve")expect(ports.store.markExecuting).not.toHaveBeenCalled();
  });
});

it("Python backport: never evaluates a refund reservation accessor",async()=>{
  const getter=jest.fn(()=>"reserved");
  const ports={authorize:jest.fn(async()=>true),store:{
    reserve:jest.fn(async()=>Object.defineProperty({kind:"reserved" as const},"kind",{enumerable:true,get:getter})),
    markExecuting:jest.fn(async()=>true),markSucceeded:jest.fn(async()=>true),markReview:jest.fn(async()=>{}),
  },transport:{refund:jest.fn(async()=>({confirmedReference:"receipt"}))}};
  expect(await executeAuthorizedRefund({refundId:"refund-1",providerOrderId:"order-1",amountMinor:100,currency:"RON",reason:"synthetic"},ports)).toEqual({kind:"manual_review"});
  expect(getter).not.toHaveBeenCalled();expect(ports.store.markExecuting).not.toHaveBeenCalled();
  expect(ports.transport.refund).not.toHaveBeenCalled();
});

it("enforces each tax-year limit independently before consuming an invoice sequence",async()=>{
  const store={next:jest.fn(async()=>1)};
  for(const year of [1999,10000,2026.5]){
    await expect(allocateFiscalNumber(store,"INV",year)).rejects.toThrow("Invalid fiscal invoice numbering parameters");
  }
  expect(store.next).not.toHaveBeenCalled();
  expect(await allocateFiscalNumber(store,"INV",2000)).toBe("INV-2000-000001");
  expect(await allocateFiscalNumber(store,"INV",9999)).toBe("INV-9999-000001");
});
