import { verifyCombinedIngPayment, ensureAuthorizedCapture } from "../../src/modules/payments/safety/combinedEvidence";
import type { OrderStatus } from "../../src/modules/payments/gateway/ing/ingClient";
const expected = { externalOrderId: "bank-123", orderNumber: "ORDER-123", amountMinor: 1500, currency: "EUR" as const, bindingId: "binding-123" };
const extended: OrderStatus = {
  orderStatus: 2, orderNumber: "ORDER-123", amountMinor: 1500, currency: "EUR",
  maskedCard: undefined, bindingId: "binding-123", recurrenceId: undefined,
  clientId: undefined,
};
const basic = { ErrorCode: "0", OrderStatus: 2, OrderNumber: "ORDER-123",
  Amount: 1500, depositAmount: 1500, currency: 978 };
describe("combined authenticated basic and extended bank evidence", () => {
  it("verifies an extended status with a separate basic deposited-amount response", () => {
    expect(verifyCombinedIngPayment({ expected, extended, basic }))
      .toEqual({ kind: "verified", captureEvidence: "basic" });
  });
  it("never infers capture from extended authorization alone", () => {
    expect(verifyCombinedIngPayment({ expected, extended }))
      .toEqual({ kind: "review_required", reason: "deposit_unverified" });
  });
  it("accepts an extended response only if deposited amount is included and exact", () => {
    expect(verifyCombinedIngPayment({ expected, extended: { ...extended, depositAmountMinor: 1500 } }))
      .toEqual({ kind: "verified", captureEvidence: "extended" });
  });
  it("rejects a contradictory basic order or different currency", () => {
    expect(verifyCombinedIngPayment({ expected, extended, basic: { ...basic, OrderNumber: "OTHER" } }).kind)
      .toBe("review_required");
    expect(verifyCombinedIngPayment({ expected, extended, basic: { ...basic, currency: 946 } }).kind)
      .toBe("review_required");
  });
  it("blocks a forged recurring binding regardless of basic successful capture", () => {
    expect(verifyCombinedIngPayment({ expected, extended: { ...extended, bindingId: "unrelated" }, basic }).kind)
      .toBe("review_required");
  });
});

it("never replaces explicit conflicting deposit evidence with a successful basic observation",()=>{
  for(const amount of [0,1499,1501]){
    expect(verifyCombinedIngPayment({expected,extended:{...extended,depositAmountMinor:amount},basic}).kind).toBe("review_required");
  }
});
it("never ignores a conflicting basic observation when extended evidence says paid",()=>{
  expect(verifyCombinedIngPayment({expected,extended:{...extended,depositAmountMinor:1500},basic:{...basic,depositAmount:1}}).kind).toBe("review_required");
});
it("rejects unsupported currency and invalid optional identity even with matching observations",()=>{
  expect(verifyCombinedIngPayment({expected:{...expected,currency:"USD" as "RON"},extended:{...extended,currency:"USD",depositAmountMinor:1500}}).kind).toBe("review_required");
  expect(verifyCombinedIngPayment({expected:{...expected,bindingId:""},extended,basic}).kind).toBe("review_required");
});

describe("durable preauthorization capture",()=>{
  const input={...expected,accountScope:"merchant-1"};
  const authorized={...extended,orderStatus:1,depositAmountMinor:0};
  const paid={...extended,depositAmountMinor:1500};
  function fixture(){
    let started=false;
    const store={
      begin:jest.fn(async()=>{if(started)return "existing" as const;started=true;return "started" as const;}),
      recordVerified:jest.fn(async()=>true),
      markUnknown:jest.fn(async()=>{}),
    };
    return {store,authorize:jest.fn(async()=>true),transport:{
      status:jest.fn(async(_id:string):Promise<OrderStatus>=>authorized),
      capture:jest.fn(async(_input:{orderId:string;amountMinor:number})=>{}),
    }};
  }
  it("persists call-start before capture and independently verifies the exact deposited amount",async()=>{
    const f=fixture();f.transport.status.mockResolvedValueOnce(authorized).mockResolvedValueOnce(paid);
    expect(await ensureAuthorizedCapture(input,f)).toEqual({kind:"verified"});
    expect(f.store.begin.mock.invocationCallOrder[0]).toBeLessThan(f.transport.capture.mock.invocationCallOrder[0]);
    expect(f.transport.capture).toHaveBeenCalledWith({orderId:input.externalOrderId,amountMinor:1500});
    expect(f.store.recordVerified).toHaveBeenCalledWith(expect.objectContaining(input),paid);
  });
  it("never captures an already paid order again",async()=>{
    const f=fixture();f.transport.status.mockResolvedValueOnce(paid);
    expect(await ensureAuthorizedCapture(input,f)).toEqual({kind:"verified"});
    expect(f.store.begin).not.toHaveBeenCalled();expect(f.transport.capture).not.toHaveBeenCalled();
  });
  it("blocks mismatched identity, amount, binding and partial capture",async()=>{
    for(const bad of [{...authorized,orderNumber:"foreign"},{...authorized,amountMinor:1},{...authorized,bindingId:"foreign"},{...authorized,depositAmountMinor:1}]){
      const f=fixture();f.transport.status.mockResolvedValueOnce(bad);
      expect(await ensureAuthorizedCapture(input,f)).toEqual({kind:"manual_review"});
      expect(f.store.begin).not.toHaveBeenCalled();expect(f.transport.capture).not.toHaveBeenCalled();
    }
  });
  it("never repeats a possibly delivered capture, but can reconcile a subsequent verified read",async()=>{
    const f=fixture();f.transport.capture.mockRejectedValueOnce(Error("lost response"));
    expect(await ensureAuthorizedCapture(input,f)).toEqual({kind:"manual_review"});
    expect(await ensureAuthorizedCapture(input,f)).toEqual({kind:"manual_review"});
    expect(f.transport.capture).toHaveBeenCalledTimes(1);expect(f.store.markUnknown).toHaveBeenCalledTimes(1);
    f.transport.status.mockResolvedValueOnce(paid);
    expect(await ensureAuthorizedCapture(input,f)).toEqual({kind:"verified"});
    expect(f.transport.capture).toHaveBeenCalledTimes(1);
  });
  it("requires authorization and confirmed settlement persistence",async()=>{
    const f=fixture();f.authorize.mockResolvedValueOnce(false);
    expect(await ensureAuthorizedCapture(input,f)).toEqual({kind:"not_authorized"});expect(f.transport.status).not.toHaveBeenCalled();
    f.transport.status.mockResolvedValueOnce(authorized).mockResolvedValueOnce(paid);
    f.store.recordVerified.mockResolvedValueOnce(false);
    expect(await ensureAuthorizedCapture(input,f)).toEqual({kind:"manual_review"});expect(f.store.markUnknown).toHaveBeenCalledTimes(1);
  });
  it("requires exact post-capture deposit evidence, never bank acknowledgement alone",async()=>{
    const f=fixture();f.transport.status.mockResolvedValueOnce(authorized).mockResolvedValueOnce({...paid,depositAmountMinor:100});
    expect(await ensureAuthorizedCapture(input,f)).toEqual({kind:"manual_review"});expect(f.store.recordVerified).not.toHaveBeenCalled();
  });
});

it("rejects each independent extended-status mismatch despite successful basic evidence",()=>{
  for(const patch of [{orderStatus:1},{orderNumber:"foreign"},{amountMinor:0},{currency:"RON"},{bindingId:"foreign"}]){
    expect(verifyCombinedIngPayment({expected,extended:{...extended,...patch},basic}).kind).toBe("review_required");
  }
  for(const patch of [{externalOrderId:""},{externalOrderId:"bad id"},{amountMinor:0},{amountMinor:1.5},{orderNumber:""},{recurrenceId:"rec"},{clientId:"customer"}]){
    expect(verifyCombinedIngPayment({expected:{...expected,...patch},extended,basic}).kind).toBe("review_required");
  }
  expect(verifyCombinedIngPayment({expected,extended:{...extended,depositAmountMinor:1500},basic})).toEqual({kind:"verified",captureEvidence:"extended"});
});
it("blocks invalid capture identity before authorization or bank I/O",async()=>{
  const input={...expected,accountScope:"merchant-1"};
  const ports={authorize:jest.fn(async()=>true),store:{begin:jest.fn(async()=>"started" as const),recordVerified:jest.fn(async()=>true),markUnknown:jest.fn(async()=>{})},transport:{status:jest.fn(async()=>extended),capture:jest.fn(async()=>{})}};
  for(const patch of [{accountScope:""},{externalOrderId:"bad id"},{orderNumber:""},{amountMinor:0},{amountMinor:1.5},{currency:"USD" as "EUR"},{bindingId:"bad binding"}]){
    expect(await ensureAuthorizedCapture({...input,...patch},ports)).toEqual({kind:"manual_review"});
  }
  expect(ports.authorize).not.toHaveBeenCalled();expect(ports.transport.status).not.toHaveBeenCalled();
});

it("distinguishes each rejected combined observation from other rejection reasons",()=>{
  const cases=[
    [{expected:null},"invalid_evidence"],
    [{extended:null},"invalid_evidence"],
    [{expected:{...expected,currency:"USD"}},"invalid_evidence"],
    [{expected:{...expected,externalOrderId:""}},"invalid_external_order"],
    [{expected:{...expected,orderNumber:""},extended:{...extended,orderNumber:""}},"order_mismatch"],
    [{expected:{...expected,amountMinor:0},extended:{...extended,amountMinor:0}},"amount_mismatch"],
    [{expected:{...expected,amountMinor:1.5},extended:{...extended,amountMinor:1.5}},"amount_mismatch"],
    [{expected:{...expected,bindingId:"bad id"},extended:{...extended,bindingId:"bad id"}},"invalid_evidence"],
    [{expected:{...expected,clientId:"client"},extended:{...extended,clientId:"other"}},"client_mismatch"],
    [{expected:{...expected,recurrenceId:"rec"},extended:{...extended,recurrenceId:"other"}},"recurrence_mismatch"],
  ] as const;
  for(const [patch,reason] of cases){
    expect(verifyCombinedIngPayment({...{expected,extended,basic},...patch} as unknown as Parameters<typeof verifyCombinedIngPayment>[0])).toEqual({kind:"review_required",reason});
  }
  expect(verifyCombinedIngPayment({expected,extended:{...extended,depositAmountMinor:1500},basic})).toEqual({kind:"verified",captureEvidence:"extended"});
});
it("captures a verified EUR authorization without a previously reported deposit",async()=>{
  const input={...expected,accountScope:"merchant-1"};
  const authorized={...extended,orderStatus:1,depositAmountMinor:undefined};
  const paid={...extended,depositAmountMinor:1500};
  const ports={authorize:jest.fn(async()=>true),store:{begin:jest.fn(async()=>"started" as const),recordVerified:jest.fn(async()=>true),markUnknown:jest.fn(async()=>{})},transport:{status:jest.fn(async():Promise<OrderStatus>=>authorized),capture:jest.fn(async(_input:{orderId:string;amountMinor:number})=>{})}};
  for(const patch of [{externalOrderId:123},{externalOrderId:""},{orderNumber:123},{amountMinor:1.5}]){
    expect(await ensureAuthorizedCapture({...input,...patch} as unknown as typeof input,ports)).toEqual({kind:"manual_review"});
  }
  expect(ports.authorize).not.toHaveBeenCalled();
  ports.transport.status.mockResolvedValueOnce(authorized).mockResolvedValueOnce(paid);
  expect(await ensureAuthorizedCapture(input,ports)).toEqual({kind:"verified"});
  expect(ports.transport.capture).toHaveBeenCalledWith({orderId:input.externalOrderId,amountMinor:1500});
});

describe("combined evidence reason preservation and capture barriers",()=>{
  it("preserves exact deposit conflict and basic order mismatch reasons",()=>{
    expect(verifyCombinedIngPayment({expected,extended:{...extended,depositAmountMinor:0},basic})).toEqual({kind:"review_required",reason:"deposit_unverified"});
    expect(verifyCombinedIngPayment({expected,extended,basic:{...basic,OrderNumber:"OTHER"}})).toEqual({kind:"review_required",reason:"basic_order_mismatch"});
    expect(verifyCombinedIngPayment({expected:{...expected,externalOrderId:"bad id"},extended,basic})).toEqual({kind:"review_required",reason:"invalid_external_order"});
  });
  it("does not read bank status for independently invalid capture economics and identity",async()=>{
    const input={...expected,accountScope:"merchant-1"};
    const ports={authorize:jest.fn(async()=>true),store:{begin:jest.fn(async()=>"started" as const),recordVerified:jest.fn(async()=>true),markUnknown:jest.fn(async()=>{})},transport:{status:jest.fn(async()=>extended),capture:jest.fn(async()=>{})}};
    for(const patch of [{accountScope:null},{externalOrderId:"x".repeat(65)},{orderNumber:"bad id"},{amountMinor:-1},{amountMinor:NaN},{currency:"USD"}]){
      expect(await ensureAuthorizedCapture({...input,...patch} as unknown as typeof input,ports)).toEqual({kind:"manual_review"});
    }
    expect(ports.authorize).not.toHaveBeenCalled();expect(ports.transport.status).not.toHaveBeenCalled();expect(ports.store.begin).not.toHaveBeenCalled();
  });
  it("requires authorized status and exact zero or absent previous deposit before beginning capture",async()=>{
    const input={...expected,accountScope:"merchant-1"};
    for(const status of [{...extended,orderStatus:0,depositAmountMinor:0},{...extended,orderStatus:1,depositAmountMinor:1},{...extended,orderStatus:1,depositAmountMinor:null}]){
      const ports={authorize:jest.fn(async()=>true),store:{begin:jest.fn(async()=>"started" as const),recordVerified:jest.fn(async()=>true),markUnknown:jest.fn(async()=>{})},transport:{status:jest.fn(async()=>status as OrderStatus),capture:jest.fn(async()=>{})}};
      expect(await ensureAuthorizedCapture(input,ports)).toEqual({kind:"manual_review"});
      expect(ports.store.begin).not.toHaveBeenCalled();expect(ports.transport.capture).not.toHaveBeenCalled();expect(ports.store.recordVerified).not.toHaveBeenCalled();
    }
  });
});

describe("Python backport: capture own-data boundary",()=>{
  it("does not evaluate expected payment or bank evidence getters",async()=>{
    const getter=jest.fn(()=>2);
    const forged=Object.defineProperty({...extended,depositAmountMinor:1500},"orderStatus",{enumerable:true,get:getter});
    expect(verifyCombinedIngPayment({expected,extended:forged})).toEqual({kind:"review_required",reason:"invalid_evidence"});
    const input={...expected,accountScope:"merchant-1"};
    const ports={authorize:jest.fn(async()=>true),store:{begin:jest.fn(async()=>"started" as const),recordVerified:jest.fn(async()=>true),markUnknown:jest.fn(async()=>{})},transport:{status:jest.fn(async()=>forged),capture:jest.fn(async()=>{})}};
    expect(await ensureAuthorizedCapture(input,ports)).toEqual({kind:"manual_review"});
    expect(getter).not.toHaveBeenCalled();expect(ports.store.begin).not.toHaveBeenCalled();expect(ports.store.recordVerified).not.toHaveBeenCalled();
    expect(ports.transport.capture).not.toHaveBeenCalled();
  });
});


describe("Independent combined payment and capture admission",()=>{
  it("rejects exotic evidence shapes without reflection and accepts ordinary null-prototype evidence",()=>{
    const trap=jest.fn(()=>{throw Error("unexpected trap");});
    const input={expected,extended,basic};
    for(const raw of [Object.assign([],{...input}),new Proxy(input,{ownKeys:trap}),{...input,[Symbol("foreign")]:true},
      Object.defineProperty({...input},"hidden",{value:true}),{...input,expected:new Proxy(expected,{ownKeys:trap})}]){
      expect(verifyCombinedIngPayment(raw)).toEqual({kind:"review_required",reason:"invalid_evidence"});
    }
    expect(trap).not.toHaveBeenCalled();
    expect(verifyCombinedIngPayment(Object.assign(Object.create(null),input))).toEqual({kind:"verified",captureEvidence:"basic"});
  });
  it("checks order and amount independently even when both observations contain matching invalid values",()=>{
    expect(verifyCombinedIngPayment({expected:{...expected,orderNumber:""},extended:{...extended,orderNumber:""},basic})).toEqual({kind:"review_required",reason:"order_mismatch"});
    for(const amountMinor of [0,-1,1.5]){
      expect(verifyCombinedIngPayment({expected:{...expected,amountMinor},extended:{...extended,amountMinor},basic})).toEqual({kind:"review_required",reason:"amount_mismatch"});
    }
  });
  it("does not require unrequested recurrence and customer identifiers",()=>{
    const observation={...extended,recurrenceId:"rec-123",clientId:"customer-123",depositAmountMinor:1500};
    expect(verifyCombinedIngPayment({expected,extended:observation})).toEqual({kind:"verified",captureEvidence:"extended"});
    expect(verifyCombinedIngPayment({expected:{...expected,recurrenceId:"rec-123",clientId:"customer-123"},extended:observation})).toEqual({kind:"verified",captureEvidence:"extended"});
  });
  it("blocks independent capture limits and preserves a valid RON captured order",async()=>{
    const input={...expected,accountScope:"merchant-1"};
    const paid={...extended,currency:"RON",depositAmountMinor:1500};
    const ports={authorize:jest.fn(async()=>true),store:{begin:jest.fn(async()=>"started" as const),recordVerified:jest.fn(async()=>true),markUnknown:jest.fn(async()=>{})},transport:{status:jest.fn(async()=>paid),capture:jest.fn(async()=>{})}};
    for(const patch of [{externalOrderId:"a".repeat(65)},{externalOrderId:"bad id"},{amountMinor:0},{amountMinor:-1},{amountMinor:1.5}]){
      expect(await ensureAuthorizedCapture({...input,...patch},ports)).toEqual({kind:"manual_review"});
    }
    expect(ports.authorize).not.toHaveBeenCalled();expect(ports.transport.status).not.toHaveBeenCalled();
    expect(await ensureAuthorizedCapture({...input,currency:"RON"},ports)).toEqual({kind:"verified"});
    expect(ports.transport.capture).not.toHaveBeenCalled();
  });
});
