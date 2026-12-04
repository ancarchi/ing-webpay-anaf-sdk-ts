import { ownData, decisionSnapshot } from "../../src/modules/efactura/decisionSnapshot";
import { parseAnafHeader } from "../../src/modules/efactura/anafHeader";
import { anafTimeoutSignal } from "../../src/modules/efactura/anafTimeout";
import { createFinancialAuditChain, AUDIT_GENESIS_DIGEST, type AuditEvent } from "../../src/modules/efactura/financialAuditChain";
import { reapExpiredFiscalAttempts } from "../../src/modules/efactura/fiscalAttemptReaper";
import { validateFiscalBuyer, type FiscalBuyerInput } from "../../src/modules/efactura/fiscalBuyer";
import { reconcileFiscalLateResponse } from "../../src/modules/efactura/fiscalLateResponse";
import { calculateFiscalDueDate } from "../../src/modules/efactura/fiscalDeadline";
import { createIngWebPayClient } from "../../src/modules/payments/gateway/ing/ingClient";
import { createAnafClient } from "../../src/modules/efactura/anafClient";

describe("Advanced adversarial trust-boundary regression probes",()=>{
  it("rejects non-string and oversized ANAF header input before parsing",()=>{
    expect(parseAnafHeader(null)).toBeNull();
    expect(parseAnafHeader(123)).toBeNull();
    expect(parseAnafHeader('<header x="'+ "a".repeat(65536)+'"/>')).toBeNull();
  });
  it("does not pass invalid local timeout settings into AbortSignal",()=>{
    const previous=process.env.ANAF_TIMEOUT_MS;
    const spy=jest.spyOn(AbortSignal,"timeout").mockReturnValue(new AbortController().signal);
    try{
      for(const value of ["-1","0","Infinity","NaN"]){
        process.env.ANAF_TIMEOUT_MS=value;anafTimeoutSignal();
        expect(spy).toHaveBeenLastCalledWith(30000);
      }
      process.env.ANAF_TIMEOUT_MS="125";anafTimeoutSignal();
      expect(spy).toHaveBeenLastCalledWith(125);
    }finally{spy.mockRestore();if(previous===undefined)delete process.env.ANAF_TIMEOUT_MS;else process.env.ANAF_TIMEOUT_MS=previous;}
  });
  it("rejects primitive and array audit detail containers",()=>{
    const chain=createFinancialAuditChain(Buffer.alloc(32,7));
    const base={sequence:1,operationId:"op",actorId:"actor",kind:"payment",ledgerKinds:["payment"]};
    for(const details of ["abc",42,["amount"],null]){
      expect(()=>chain.sign({...base,details} as unknown as AuditEvent,AUDIT_GENESIS_DIGEST)).toThrow();
    }
  });
  it("validates reaper options before reading the ledger",async()=>{
    const store={listExpired:jest.fn(async()=>[]),transition:jest.fn(async()=>true)};
    for(const limit of [-1,0,1001,1.5,NaN]){
      await expect(reapExpiredFiscalAttempts(store,{now:new Date(),limit})).rejects.toThrow();
    }
    expect(store.listExpired).not.toHaveBeenCalled();
    expect(store.transition).not.toHaveBeenCalled();
  });
  it("rejects non-string buyer fields at the runtime boundary",()=>{
    const valid={type:"company",name:"Synthetic Company",companyCui:"12345674",street:"Example",city:"Cluj",county:"CJ"};
    for(const key of ["name","street","city","county"]){
      expect(validateFiscalBuyer({...valid,[key]:123} as unknown as FiscalBuyerInput)).toEqual({kind:"invalid",fields:["profile"]});
    }
  });
  it("blocks invalid late receipt identifiers before reading a ledger or transport",async()=>{
    const store={readAttempt:jest.fn(async()=>null),reconcile:jest.fn(async()=>false),recordIncident:jest.fn(async()=>false)};
    const transport={originalReceipt:jest.fn(async()=>({kind:"unavailable" as const}))};
    for(const attemptId of ["","../attempt","a b","a".repeat(129)]){
      expect(await reconcileFiscalLateResponse({attemptId,store,transport})).toEqual({kind:"manual_review",reason:"invalid_attempt_id"});
    }
    expect(store.readAttempt).not.toHaveBeenCalled();expect(transport.originalReceipt).not.toHaveBeenCalled();
  });
  it("rejects malformed calendar values instead of rolling them into another date",()=>{
    for(const issueDate of ["2026-2-01","2026-02-30","2026-01-01T00:00:00Z","invalid"]){
      expect(()=>calculateFiscalDueDate({issueDate,days:1,basis:"calendar"})).toThrow();
    }
  });
  it("cannot expose a checkout URL pointing at an unrelated origin",async()=>{
    const transport=jest.fn(async()=>new Response(JSON.stringify({errorCode:"0",orderId:"synthetic",formUrl:"https://attacker.example.test/pay?mdOrder=synthetic"})));
    const client=createIngWebPayClient({userName:"synthetic",password:"synthetic",production:false,merchantSuppliesOrderNumber:true},transport as unknown as typeof fetch);
    await expect(client.initiate({orderNumber:"synthetic",amountMinor:100,currency:"RON",description:"Example",returnUrl:"https://merchant.example.test/return"})).rejects.toThrow();
    expect(transport).toHaveBeenCalledTimes(1);
  });
  it("cannot promote a nested fake ANAF upload receipt to an accepted index",async()=>{
    const transport=jest.fn(async()=>new Response('<wrapper><header ExecutionStatus="0" index_incarcare="123"/></wrapper>'));
    const client=createAnafClient({token:"synthetic",cui:"12345674",production:false},transport as unknown as typeof fetch);
    await expect(client.upload('<Invoice xmlns="urn:synthetic"/>',"UBL",false)).rejects.toThrow();
    expect(transport).toHaveBeenCalledTimes(1);
  });
});

describe("Fiscal authorization decision snapshot trust boundary",()=>{
  it("rejects a plain-object proxy before any reflective trap can execute",()=>{
    const trap=jest.fn(()=>{throw Error("unexpected proxy reflection");});
    const value=new Proxy({requestedAt:new Date("2026-11-27T00:00:00Z"),expiresAt:new Date("2026-11-28T00:00:00Z")},{
      getPrototypeOf:trap,ownKeys:trap,getOwnPropertyDescriptor:trap,get:trap,
    });
    expect(ownData(value)).toBeNull();
    expect(decisionSnapshot(value)).toBeNull();
    expect(trap).not.toHaveBeenCalled();
  });
  it("rejects accessors without evaluating them and accepts independent plain data",()=>{
    const getter=jest.fn(()=>new Date("2026-11-27T00:00:00Z"));
    const value={get requestedAt(){return getter();},expiresAt:new Date("2026-11-28T00:00:00Z")};
    expect(decisionSnapshot(value)).toBeNull();
    expect(getter).not.toHaveBeenCalled();
    const requestedAt=new Date("2026-11-27T00:00:00Z"),expiresAt=new Date("2026-11-28T00:00:00Z");
    const result=decisionSnapshot({requestedAt,expiresAt});
    expect(result).toEqual({requestedAt,expiresAt});
    expect(result?.requestedAt).not.toBe(requestedAt);
    expect(result?.expiresAt).not.toBe(expiresAt);
    requestedAt.setUTCFullYear(2030);
    expiresAt.setUTCFullYear(2031);
    expect(result?.requestedAt.toISOString()).toBe("2026-11-27T00:00:00.000Z");
    expect(result?.expiresAt.toISOString()).toBe("2026-11-28T00:00:00.000Z");
  });
});


describe("Independent plain data fiscal decision inputs",()=>{
  it("rejects each exotic record and accepts a null prototype without mutation",()=>{
    const trap=jest.fn(()=>{throw Error("unexpected trap");});
    const valid={requestedAt:new Date("2026-11-27T00:00:00Z"),expiresAt:new Date("2026-11-28T00:00:00Z")};
    const malformed=[null,123,Object.assign([],{...valid}),new Proxy(valid,{ownKeys:trap}),
      {...valid,[Symbol("extra")]:true},Object.defineProperty({...valid},"extra",{value:true})];
    for(const raw of malformed)expect(ownData(raw)).toBeNull();
    expect(trap).not.toHaveBeenCalled();
    expect(ownData(Object.assign(Object.create(null),valid))).toEqual(valid);
  });
  it("rejects invalid or reversed decision dates independently",()=>{
    const valid={requestedAt:new Date("2026-11-27T00:00:00Z"),expiresAt:new Date("2026-11-28T00:00:00Z")};
    for(const patch of [{requestedAt:new Date(NaN)},{expiresAt:new Date(NaN)},{expiresAt:valid.requestedAt},{expiresAt:new Date("2026-11-26T00:00:00Z")}]){
      expect(decisionSnapshot({...valid,...patch})).toBeNull();
    }
  });
});
