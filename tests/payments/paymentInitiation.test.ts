import { initiatePaymentSession, createIngProviderSessionControl, type PaymentInitiationStore, type BoundPaymentSession } from "../../src/modules/payments/safety/paymentInitiation";
import type { SessionRecord } from "../../src/modules/payments/safety/session-types";

function fixture() {
  const record: BoundPaymentSession = {
    liveKey:"order-1",amountMinor:1000,currency:"RON",
    attemptId: "attempt-1", orderId: "order-1", status: "awaiting_payment",
    provider: "ing", attemptRef: "stable-ref", providerOrderId: null, checkoutUrl: null,
    createdAt: new Date("2026-01-01T00:00:00.000Z"),
  };
  let session: BoundPaymentSession | null = null;
  const store: PaymentInitiationStore = {
    reserve: jest.fn(async () => {
      if (session !== null) return { kind: "existing" as const, session };
      session = record;
      return { kind: "reserved" as const, session };
    }),
    complete: jest.fn(async ({ providerOrderId, checkoutUrl }) => {
      if (!session) return false;
      session = { ...session, providerOrderId, checkoutUrl };
      return true;
    }),
    close: jest.fn(async () => { session = null; return true; }),
    markManualReview: jest.fn(async () => { if (session) session = { ...session, status: "manual_review" }; }),
  };
  const deps = {
    store, control: { ing: createIngProviderSessionControl(async () => ({ orderStatus: 0 })) },
    isSafeUrl: (url: string) => url.startsWith("https://securepay-uat.ing.ro/"),
    newAttemptRef: () => "stable-ref",
    now: () => new Date("2026-01-01T00:05:00.000Z"),
  };
  const input = { orderId: "order-1", liveKey: "order-1", provider: "ing",
    amountMinor: 1000, currency: "RON", createSession: jest.fn(async () => ({
      id: "bank-order-1", url: "https://securepay-uat.ing.ro/pay",
    })) };
  return { store, deps, input, setSession: (s: SessionRecord) => { session = {...s,liveKey:"order-1",amountMinor:1000,currency:"RON"}; } };
}
describe("durable payment start", () => {
  it("reserves before calling the provider and exposes only persisted checkouts", async () => {
    const { deps, input, store } = fixture();
    const result = await initiatePaymentSession(deps, input);
    expect(result).toMatchObject({ kind: "session", reused: false, sessionId: "bank-order-1" });
    expect(store.reserve).toHaveBeenCalledTimes(1);
    expect(store.complete).toHaveBeenCalledTimes(1);
    const reused = await initiatePaymentSession(deps, input);
    expect(reused).toMatchObject({ kind: "session", reused: true });
    expect(input.createSession).toHaveBeenCalledTimes(1);
  });
  it("never creates a second payable session after unknown bank results", async () => {
    const { deps, input, store } = fixture();
    input.createSession.mockRejectedValueOnce(new Error("timeout"));
    expect(await initiatePaymentSession(deps, input)).toMatchObject({ kind: "manual_review" });
    expect(await initiatePaymentSession(deps, input)).toMatchObject({ kind: "payment_in_progress" });
    expect(input.createSession).toHaveBeenCalledTimes(1);
    expect(store.close).not.toHaveBeenCalled();
  });
  it("never exposes a checkout URL if the database commit loses a race", async () => {
    const { deps, input, store } = fixture();
    (store.complete as jest.Mock).mockResolvedValueOnce(false);
    expect(await initiatePaymentSession(deps, input)).toMatchObject({ kind: "manual_review" });
  });
  it("blocks cross-order reuse and provider switching without confirmed closure", async () => {
    const { deps, input, setSession } = fixture();
    setSession({ attemptId: "old", orderId: "other", status: "awaiting_payment",
      provider: "ing", attemptRef: "old-ref", providerOrderId: "old-bank", checkoutUrl: "https://securepay-uat.ing.ro/pay",
      createdAt: new Date("2026-01-01T00:00:00.000Z") });
    expect(await initiatePaymentSession(deps, input)).toEqual({ kind: "provider_switch_blocked", currentProvider: "ing" });
    expect(input.createSession).not.toHaveBeenCalled();
  });
  it("never releases an abandoned unknown creation solely because its lease expired", async () => {
    const { deps, input, setSession, store } = fixture();
    setSession({ attemptId: "old", orderId: input.orderId, status: "awaiting_payment",
      provider: "ing", attemptRef: "old", providerOrderId: null, checkoutUrl: null,
      createdAt: new Date("2020-01-01T00:00:00Z") });
    expect(await initiatePaymentSession(deps, input)).toEqual({ kind: "manual_review" });
    expect(store.close).not.toHaveBeenCalled();
  });
  it("maps uncertain ING codes to unknown, never to cancellable sessions", async () => {
    const control = createIngProviderSessionControl(async () => ({ orderStatus: 6 }));
    const s = { ...fixture().deps, control };
    const record = { attemptId: "a", orderId: "o", status: "awaiting_payment" as const,
      provider: "ing", attemptRef: "a", providerOrderId: "bank", checkoutUrl: "https://securepay-uat.ing.ro/pay", createdAt: new Date() };
    expect(await control.readState(record)).toBe("unknown");
    expect(control.cancel).toBeUndefined();
  });
});

describe("checkout reservation identity",()=>{
  it("never reuses a payable checkout with changed amount or currency",async()=>{
    const {deps,input}=fixture();
    expect((await initiatePaymentSession(deps,input)).kind).toBe("session");
    expect(await initiatePaymentSession(deps,{...input,amountMinor:2000})).toEqual({kind:"manual_review"});
    expect(await initiatePaymentSession(deps,{...input,currency:"EUR"})).toEqual({kind:"manual_review"});
    expect(input.createSession).toHaveBeenCalledTimes(1);
  });
  it("never dispatches when a new reservation returns the wrong order",async()=>{
    const {deps,input,store}=fixture();
    const original=store.reserve;
    store.reserve=async request=>{
      const r=await original(request);
      return {...r,session:{...r.session,orderId:"foreign-order"}};
    };
    expect(await initiatePaymentSession(deps,input)).toEqual({kind:"manual_review"});
    expect(input.createSession).not.toHaveBeenCalled();
  });
  it("rejects nonboolean completion and URL checks",async()=>{
    const f=fixture();
    (f.store.complete as jest.Mock).mockResolvedValueOnce("true");
    expect(await initiatePaymentSession(f.deps,f.input)).toEqual({kind:"manual_review"});
    const g=fixture();
    expect(await initiatePaymentSession({...g.deps,isSafeUrl:()=>"true" as unknown as boolean},g.input)).toEqual({kind:"manual_review"});
  });
  it("does not reuse a session when the provider state is outside its contract",async()=>{
    const f=fixture();await initiatePaymentSession(f.deps,f.input);
    const control={ing:{replayableCreate:false,readState:async()=>"unexpected" as "payable"}};
    expect(await initiatePaymentSession({...f.deps,control},f.input)).toEqual({kind:"manual_review"});
  });
});

it("does not release a checkout when the closure commit returns a truthy nonboolean",async()=>{
  const f=fixture();await initiatePaymentSession(f.deps,f.input);
  (f.store.close as jest.Mock).mockResolvedValueOnce("true");
  const control={ing:createIngProviderSessionControl(async()=>({orderStatus:0}))};
  const closed={...control.ing,readState:async()=>"closed" as const};
  expect(await initiatePaymentSession({...f.deps,control:{ing:closed}},f.input)).toEqual({kind:"initiation_in_progress"});
  expect(f.input.createSession).toHaveBeenCalledTimes(1);
});

describe("checkout immutable request and receipt",()=>{
  it("does not reuse a foreign checkout after caller mutates the requested order during reservation",async()=>{
    const f=fixture();
    f.setSession({attemptId:"foreign-attempt",orderId:"foreign-order",status:"awaiting_payment",provider:"ing",attemptRef:"foreign-ref",providerOrderId:"foreign-bank",checkoutUrl:"https://securepay-uat.ing.ro/foreign",createdAt:new Date()});
    const reserve=f.store.reserve;
    f.store.reserve=async request=>{const result=await reserve(request);f.input.orderId="foreign-order";return result;};
    expect(await initiatePaymentSession(f.deps,f.input)).toEqual({kind:"provider_switch_blocked",currentProvider:"ing"});
    expect(f.input.createSession).not.toHaveBeenCalled();
  });
  it("exposes only the exact receipt values committed even if the provider object changes",async()=>{
    const f=fixture(),receipt={id:"bank-original",url:"https://securepay-uat.ing.ro/original"};
    f.input.createSession.mockResolvedValueOnce(receipt);
    const complete=f.store.complete;
    f.store.complete=async request=>{const saved=await complete(request);receipt.id="bank-foreign";receipt.url="https://example.invalid/foreign";return saved;};
    expect(await initiatePaymentSession(f.deps,f.input)).toEqual({kind:"session",reused:false,provider:"ing",sessionId:"bank-original",checkoutUrl:"https://securepay-uat.ing.ro/original"});
  });
  it("rejects executable receipt properties without invoking them",async()=>{
    const f=fixture(),getter=jest.fn(()=>"bank-order-1");
    f.input.createSession.mockResolvedValueOnce(Object.defineProperty({id:"unused",url:"https://securepay-uat.ing.ro/pay"},"id",{get:getter,enumerable:true}));
    expect(await initiatePaymentSession(f.deps,f.input)).toEqual({kind:"manual_review"});
    expect(getter).not.toHaveBeenCalled();expect(f.store.complete).not.toHaveBeenCalled();
  });
});

describe("checkout branch and economic safety matrix",()=>{
  it("rejects invalid input shapes and individual invalid economic fields before any reservation",async()=>{
    const f=fixture();
    for(const input of [null,[],new Proxy(f.input,{}),Object.create(f.input),{...f.input,createSession:null},...[
      {orderId:""},{liveKey:"bad key"},{provider:""},{amountMinor:0},{amountMinor:1.5},{currency:"ron"},{currency:123},
    ].map(p=>({...f.input,...p}))]){
      await expect(initiatePaymentSession(f.deps,input as typeof f.input)).rejects.toThrow();
    }
    expect(f.store.reserve).not.toHaveBeenCalled();expect(f.input.createSession).not.toHaveBeenCalled();
  });
  it("rejects invalid generated attempt reference before reservation and supports defaults",async()=>{
    const f=fixture();
    await expect(initiatePaymentSession({...f.deps,newAttemptRef:()=>""},f.input)).rejects.toThrow();
    expect(f.store.reserve).not.toHaveBeenCalled();
    const g=fixture();
    const original=g.store.reserve;
    g.store.reserve=async x=>{const v=await original(x);return {...v,session:{...v.session,attemptRef:x.attemptRef}};};
    expect((await initiatePaymentSession({...g.deps,newAttemptRef:undefined,now:undefined},g.input)).kind).toBe("session");
  });
  it("closes only an explicitly definitive rejection and reports a raced closure",async()=>{
    for(const closed of [true,false]){
      const f=fixture();f.input.createSession.mockRejectedValueOnce(new Error("synthetic rejection"));
      (f.store.close as jest.Mock).mockResolvedValueOnce(closed);
      expect(await initiatePaymentSession({...f.deps,isDefinitiveFailure:()=>true},f.input)).toEqual({kind:closed?"definitive_failure":"manual_review"});
      expect(f.store.close).toHaveBeenCalledWith({attemptId:"attempt-1",reason:"failed",unpersistedOnly:true});
    }
  });
  it("keeps unknown creation gated when review write fails",async()=>{
    const f=fixture();f.input.createSession.mockRejectedValueOnce(new Error("lost reply"));
    (f.store.markManualReview as jest.Mock).mockRejectedValueOnce(new Error("unavailable"));
    expect(await initiatePaymentSession(f.deps,f.input)).toEqual({kind:"manual_review"});
    expect(f.store.close).not.toHaveBeenCalled();
    expect(await initiatePaymentSession(f.deps,f.input)).toEqual({kind:"manual_review"});
    expect(f.input.createSession).toHaveBeenCalledTimes(1);
  });
  it("rejects malformed receipts, including missing values and proxy objects",async()=>{
    for(const receipt of [null,[],{},new Proxy({id:"a",url:"https://securepay-uat.ing.ro/pay"},{}),{id:"",url:"https://securepay-uat.ing.ro/pay"},{id:"a",url:null},{id:"a",url:""}]){
      const f=fixture();f.input.createSession.mockResolvedValueOnce(receipt as Awaited<ReturnType<typeof f.input.createSession>>);
      expect(await initiatePaymentSession(f.deps,f.input)).toEqual({kind:"manual_review"});expect(f.store.complete).not.toHaveBeenCalled();
    }
  });
  it("never exposes a checkout when completion throws",async()=>{
    const f=fixture();(f.store.complete as jest.Mock).mockRejectedValueOnce(Error("commit unavailable"));
    expect(await initiatePaymentSession(f.deps,f.input)).toEqual({kind:"manual_review"});
    expect(f.store.markManualReview).toHaveBeenCalledWith({attemptId:"attempt-1",reason:"checkout_completion_unavailable"});
  });
  it("blocks fresh unpersisted attempts except explicitly replayable providers",async()=>{
    for(const replayableCreate of [false,true]){
      const f=fixture();f.setSession({attemptId:"old",orderId:"order-1",status:"awaiting_payment",provider:"ing",attemptRef:"old",providerOrderId:null,checkoutUrl:null,createdAt:f.deps.now()});
      const control={ing:{replayableCreate,readState:async()=>"unknown" as const}};
      expect((await initiatePaymentSession({...f.deps,control},f.input)).kind).toBe(replayableCreate?"session":"initiation_in_progress");
      expect(f.input.createSession).toHaveBeenCalledTimes(replayableCreate?1:0);
    }
  });
  it("handles provider unavailable, in-progress, closed and unsafe stored checkout",async()=>{
    for(const state of ["missing","throw","in_progress","closed","payable"] as const){
      const f=fixture();await initiatePaymentSession(f.deps,f.input);
      const control=state==="missing"?{}:{ing:{replayableCreate:false,readState:async()=>{if(state==="throw")throw Error("offline");return state;}}};
      if(state==="closed"){
        (f.store.close as jest.Mock).mockResolvedValueOnce(false);
        expect(await initiatePaymentSession({...f.deps,control},f.input)).toEqual({kind:"initiation_in_progress"});
      }else{
        expect((await initiatePaymentSession({...f.deps,control,isSafeUrl:()=>false},f.input)).kind).toBe(state==="in_progress"?"payment_in_progress":"manual_review");
      }
      expect(f.input.createSession).toHaveBeenCalledTimes(1);
    }
  });
  it("requires provider cancellation followed by independent closed-state read before switching",async()=>{
    for(const outcome of ["in_progress","cancelled","already_closed","unexpected","throw"] as const){
      const f=fixture();
      f.setSession({attemptId:"old",orderId:"other",status:"awaiting_payment",provider:"old-provider",attemptRef:"old",providerOrderId:"old-bank",checkoutUrl:"https://securepay-uat.ing.ro/pay",createdAt:f.deps.now()});
      let reads=0;
      const cancel=jest.fn(async()=>{if(outcome==="throw")throw Error("offline");return outcome as "cancelled"|"already_closed"|"in_progress";});
      const control={"old-provider":{replayableCreate:false,readState:async()=>++reads===1?"payable" as const:"closed" as const,cancel}};
      const result=await initiatePaymentSession({...f.deps,control},f.input);
      expect(result.kind).toBe(outcome==="in_progress"?"payment_in_progress":outcome==="cancelled"||outcome==="already_closed"?"session":"provider_switch_blocked");
      expect(f.store.close).toHaveBeenCalledTimes(outcome==="cancelled"||outcome==="already_closed"?1:0);
    }
  });
  it("does not close a switched session if cancellation acknowledgement contradicts reread",async()=>{
    const f=fixture();f.setSession({attemptId:"old",orderId:"other",status:"awaiting_payment",provider:"ing",attemptRef:"old",providerOrderId:"old-bank",checkoutUrl:"https://securepay-uat.ing.ro/pay",createdAt:f.deps.now()});
    const control={ing:{replayableCreate:false,readState:async()=>"payable" as const,cancel:async()=>"cancelled" as const}};
    expect((await initiatePaymentSession({...f.deps,control},f.input)).kind).toBe("provider_switch_blocked");
    expect(f.store.close).not.toHaveBeenCalled();
  });
  it("bounds repeated provider-confirmed closure races",async()=>{
    const f=fixture();
    f.store.reserve=async x=>({kind:"existing",session:{...x,attemptId:"old",status:"awaiting_payment",providerOrderId:"bank",checkoutUrl:"https://securepay-uat.ing.ro/pay",createdAt:f.deps.now()}});
    const control={ing:{replayableCreate:false,readState:async()=>"closed" as const}};
    expect(await initiatePaymentSession({...f.deps,control},f.input)).toEqual({kind:"initiation_in_progress"});
    expect(f.store.close).toHaveBeenCalledTimes(4);expect(f.input.createSession).not.toHaveBeenCalled();
  });
  it("rejects invalid store results and row identities before dispatch",async()=>{
    const f=fixture();
    const row={liveKey:"order-1",amountMinor:1000,currency:"RON",attemptId:"attempt-1",orderId:"order-1",status:"awaiting_payment",provider:"ing",attemptRef:"stable-ref",providerOrderId:null,checkoutUrl:null,createdAt:f.deps.now()};
    for(const invalid of [null,{kind:"unexpected"},{kind:"reserved",session:null},...[
      {attemptId:""},{orderId:""},{provider:""},{attemptRef:""},{liveKey:"foreign"},{amountMinor:0},{amountMinor:1.1},{currency:1},{currency:"ron"},{createdAt:"wrong"},{createdAt:new Date(NaN)},{status:"invalid"},{providerOrderId:"bad id"},{checkoutUrl:5},{checkoutUrl:""},{providerOrderId:"bank"},{provider:"other"},{attemptRef:"foreign"},{status:"processing"},{providerOrderId:"bank",checkoutUrl:"https://securepay-uat.ing.ro/pay"}
    ].map(p=>({kind:"reserved",session:{...row,...p}}))]){
      f.store.reserve=async()=>invalid as Awaited<ReturnType<PaymentInitiationStore["reserve"]>>;
      expect(await initiatePaymentSession(f.deps,f.input)).toEqual({kind:"manual_review"});
    }
    expect(f.input.createSession).not.toHaveBeenCalled();
  });
  it("maps missing order and authorized status without exposing cancellation",async()=>{
    const status=jest.fn(async()=>({orderStatus:2}));const control=createIngProviderSessionControl(status);
    const row={attemptId:"a",orderId:"o",status:"awaiting_payment" as const,provider:"ing",attemptRef:"r",providerOrderId:null,checkoutUrl:null,createdAt:new Date()};
    expect(await control.readState(row)).toBe("unknown");expect(status).not.toHaveBeenCalled();
    expect(await control.readState({...row,providerOrderId:"bank"})).toBe("in_progress");
  });
});

it("rejects non-data payment request descriptors before executing the provider",async()=>{
  const f=fixture(),getter=jest.fn(()=>f.input.orderId);
  for(const raw of [123,"request",false,Object.defineProperty({...f.input},"orderId",{get:getter,enumerable:true}),Object.defineProperty({...f.input},"orderId",{enumerable:false})]){
    await expect(initiatePaymentSession(f.deps,raw as unknown as typeof f.input)).rejects.toThrow("Invalid bound payment request");
  }
  expect(getter).not.toHaveBeenCalled();
  expect(f.store.reserve).not.toHaveBeenCalled();
  expect((await initiatePaymentSession(f.deps,Object.assign(Object.create(null),f.input))).kind).toBe("session");
});
it("never invokes URL policy or persistence for untrusted provider receipt descriptors",async()=>{
  for(const raw of [123,"receipt",false,Object.defineProperty({id:"bank"},"url",{get(){throw Error("getter must not run");},enumerable:true}),{id:"bank",url:123}]){
    const f=fixture(),isSafeUrl=jest.fn(()=>true);
    f.input.createSession.mockResolvedValueOnce(raw as unknown as Awaited<ReturnType<typeof f.input.createSession>>);
    expect(await initiatePaymentSession({...f.deps,isSafeUrl},f.input)).toEqual({kind:"manual_review"});
    expect(isSafeUrl).not.toHaveBeenCalled();
    expect(f.store.complete).not.toHaveBeenCalled();
    expect(f.store.markManualReview).toHaveBeenCalledWith({attemptId:"attempt-1",reason:"untrusted_checkout_return"});
  }
});
it("rejects each mismatched reserved row without any external side effects",async()=>{
  const f=fixture();
  const row={liveKey:"order-1",amountMinor:1000,currency:"RON",attemptId:"attempt-1",orderId:"order-1",status:"awaiting_payment",provider:"ing",attemptRef:"stable-ref",providerOrderId:null,checkoutUrl:null,createdAt:f.deps.now()};
  for(const patch of [{attemptId:""},{orderId:""},{provider:""},{attemptRef:""},{liveKey:"foreign"},{amountMinor:0},{amountMinor:1.1},{currency:123},{currency:"ron"},{createdAt:"wrong"},{createdAt:new Date(NaN)},{status:"invalid"},{providerOrderId:"bad id",checkoutUrl:"https://securepay-uat.ing.ro/pay"},{providerOrderId:null,checkoutUrl:"https://securepay-uat.ing.ro/pay"},{providerOrderId:"bank",checkoutUrl:""},{providerOrderId:"bank",checkoutUrl:123},{orderId:"foreign"},{provider:"foreign"},{attemptRef:"foreign"},{status:"manual_review"},{amountMinor:1001},{currency:"EUR"}]){
    f.store.reserve=async()=>({kind:"reserved",session:{...row,...patch}} as unknown as Awaited<ReturnType<PaymentInitiationStore["reserve"]>>);
    expect(await initiatePaymentSession(f.deps,f.input)).toEqual({kind:"manual_review"});
    expect(f.input.createSession).not.toHaveBeenCalled();
    expect(f.store.complete).not.toHaveBeenCalled();
    expect(f.store.close).not.toHaveBeenCalled();
    expect(f.store.markManualReview).not.toHaveBeenCalled();
  }
});

describe("existing checkout cross-order and provider isolation",()=>{
  const existing={attemptId:"old",orderId:"other",status:"awaiting_payment" as const,provider:"old-provider",attemptRef:"old-ref",providerOrderId:"old-bank",checkoutUrl:"https://securepay-uat.ing.ro/pay",createdAt:new Date("2026-01-01T00:00:00Z")};
  it("never cancels a cross-provider session whose status is unknown",async()=>{
    const f=fixture();f.setSession(existing);
    const cancel=jest.fn(async()=>"cancelled" as const);
    const readState=jest.fn(async()=>"unknown" as const);
    expect(await initiatePaymentSession({...f.deps,control:{"old-provider":{replayableCreate:false,readState,cancel}}},f.input)).toEqual({kind:"provider_switch_blocked",currentProvider:"old-provider"});
    expect(readState).toHaveBeenCalledTimes(1);expect(cancel).not.toHaveBeenCalled();
    expect(f.store.close).not.toHaveBeenCalled();expect(f.input.createSession).not.toHaveBeenCalled();
  });
  it("requires literal closure confirmation on a foreign closed session before retry",async()=>{
    for(const confirmation of [false,"true",true]){
      const f=fixture();f.setSession(existing);
      if(confirmation!==true)(f.store.close as jest.Mock).mockResolvedValueOnce(confirmation);
      const readState=jest.fn(async()=>"closed" as const);
      const result=await initiatePaymentSession({...f.deps,control:{"old-provider":{replayableCreate:false,readState}}},f.input);
      if(confirmation===true){expect(result).toMatchObject({kind:"session",reused:false});expect(f.input.createSession).toHaveBeenCalledTimes(1);}
      else{expect(result).toEqual({kind:"initiation_in_progress"});expect(f.input.createSession).not.toHaveBeenCalled();}
      expect(f.store.close).toHaveBeenCalledWith({attemptId:"old",reason:"expired"});
    }
  });
  it("rejects malformed existing rows before provider reads, including when they belong to another order",async()=>{
    for(const patch of [{attemptId:""},{orderId:""},{provider:""},{attemptRef:""},{amountMinor:0},{amountMinor:1.5},{currency:123},{currency:"ron"},{status:"invalid"},{createdAt:new Date(NaN)},{providerOrderId:"bad id"},{checkoutUrl:""},{checkoutUrl:123}]){
      const f=fixture(),readState=jest.fn(async()=>"payable" as const);
      const row={...existing,provider:"ing",liveKey:f.input.liveKey,amountMinor:1000,currency:"RON",...patch};
      f.store.reserve=async()=>({kind:"existing",session:row} as unknown as Awaited<ReturnType<PaymentInitiationStore["reserve"]>>);
      expect(await initiatePaymentSession({...f.deps,control:{ing:{replayableCreate:false,readState}}},f.input)).toEqual({kind:"manual_review"});
      expect(readState).not.toHaveBeenCalled();expect(f.input.createSession).not.toHaveBeenCalled();expect(f.store.close).not.toHaveBeenCalled();
    }
  });
});

describe("Python backport: payment policy and persistence failures",()=>{
  it("blocks checkout exposure when URL policy throws",async()=>{
    const f=fixture();
    expect(await initiatePaymentSession({...f.deps,isSafeUrl:()=>{throw Error("unavailable");}},f.input)).toEqual({kind:"manual_review"});
    expect(f.store.complete).not.toHaveBeenCalled();
  });
  it("does not close when definitive failure classifier throws",async()=>{
    const f=fixture();f.input.createSession.mockRejectedValueOnce(Error("timeout"));
    expect(await initiatePaymentSession({...f.deps,isDefinitiveFailure:()=>{throw Error("unknown");}},f.input)).toEqual({kind:"manual_review"});
    expect(f.store.close).not.toHaveBeenCalled();
  });
  it("keeps the original reservation when a confirmed close acknowledgement is lost",async()=>{
    const f=fixture();f.input.createSession.mockRejectedValueOnce(Error("verified rejection"));
    f.store.close=jest.fn(async()=>{throw Error("lost acknowledgement");});
    expect(await initiatePaymentSession({...f.deps,isDefinitiveFailure:()=>true},f.input)).toEqual({kind:"manual_review"});
    expect(f.store.markManualReview).toHaveBeenCalledWith({attemptId:"attempt-1",reason:"definitive_close_unavailable"});
    expect(f.input.createSession).toHaveBeenCalledTimes(1);
  });
  it("does not re-create a checkout when expired close acknowledgement is lost",async()=>{
    const f=fixture();await initiatePaymentSession(f.deps,f.input);
    f.store.close=jest.fn(async()=>{throw Error("lost acknowledgement");});
    const control={ing:{replayableCreate:false,readState:async()=>"closed" as const}};
    expect(await initiatePaymentSession({...f.deps,control},f.input)).toEqual({kind:"initiation_in_progress"});
    expect(f.input.createSession).toHaveBeenCalledTimes(1);
  });
});


describe("Independent payment initiation trust boundaries",()=>{
  it("rejects malformed requests before the first reservation",async()=>{
    const f=fixture(),trap=jest.fn(()=>{throw Error("unexpected trap");});
    for(const raw of [null,123,Object.assign([],{...f.input}),new Proxy(f.input,{ownKeys:trap,getOwnPropertyDescriptor:trap})]){
      await expect(initiatePaymentSession(f.deps,raw as typeof f.input)).rejects.toThrow("Invalid bound payment request");
    }
    expect(trap).not.toHaveBeenCalled();expect(f.store.reserve).not.toHaveBeenCalled();
  });
  it("rejects exotic provider controls before reservation and accepts ordinary null-prototype controls",async()=>{
    const f=fixture(),control=f.deps.control.ing,trap=jest.fn(()=>{throw Error("unexpected trap");});
    for(const raw of [Object.assign([],{ing:control}),new Proxy({ing:control},{ownKeys:trap}),
      {...f.deps.control,[Symbol("foreign")]:true},Object.defineProperty({...f.deps.control},"hidden",{value:true})]){
      await expect(initiatePaymentSession({...f.deps,control:raw as typeof f.deps.control},f.input)).rejects.toThrow("Invalid payment provider controls");
    }
    for(const ing of [null,{},Object.assign([],{...control}),new Proxy(control,{ownKeys:trap})]){
      await expect(initiatePaymentSession({...f.deps,control:{ing} as typeof f.deps.control},f.input)).rejects.toThrow("Invalid payment provider control");
    }
    expect(trap).not.toHaveBeenCalled();expect(f.store.reserve).not.toHaveBeenCalled();
    expect(await initiatePaymentSession({...f.deps,control:Object.assign(Object.create(null),f.deps.control)},f.input)).toMatchObject({kind:"session",reused:false});
  });
  it("never persists an array-shaped or reflected checkout receipt even when its fields match",async()=>{
    for(const kind of ["array","proxy"]){
      const f=fixture(),trap=jest.fn(()=>{throw Error("unexpected trap");});
      const receipt={id:"bank-order-1",url:"https://securepay-uat.ing.ro/pay"};
      const raw=kind==="array"?Object.assign([],{...receipt}):new Proxy(receipt,{ownKeys:trap,getOwnPropertyDescriptor:trap});
      f.input.createSession.mockResolvedValueOnce(raw);
      expect(await initiatePaymentSession(f.deps,f.input)).toEqual({kind:"manual_review"});
      expect(f.store.complete).not.toHaveBeenCalled();expect(trap).not.toHaveBeenCalled();
      expect(f.store.markManualReview).toHaveBeenCalledWith({attemptId:"attempt-1",reason:"untrusted_checkout_return"});
    }
  });
});
