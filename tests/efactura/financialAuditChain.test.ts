import { AUDIT_GENESIS_DIGEST, createFinancialAuditChain, type AuditEvent } from "../../src/modules/efactura/financialAuditChain";
const event: AuditEvent={sequence:1,operationId:"operation-1",actorId:"user-1",kind:"fiscal_document_prepared",
  ledgerKinds:["submission_created"],details:{approved:true,issuer:"synthetic"}};
describe("transactional financial audit-chain primitives",()=>{
  it("signs and verifies a linked, ordered sequence",()=>{
    const chain=createFinancialAuditChain(Buffer.alloc(32,21));
    const first=chain.sign(event,AUDIT_GENESIS_DIGEST);
    const second=chain.sign({...event,sequence:2,operationId:"operation-2",kind:"fiscal_document_sent"},first.digest);
    expect(chain.verify(first,AUDIT_GENESIS_DIGEST)).toBe(true);
    expect(chain.verifyChain([first,second])).toBe(true);
  });
  it("rejects reordering, modified amounts and the wrong signing key",()=>{
    const chain=createFinancialAuditChain(Buffer.alloc(32,21));
    const first=chain.sign(event,AUDIT_GENESIS_DIGEST);
    expect(chain.verify({...first,event:{...event,details:{approved:false}}},AUDIT_GENESIS_DIGEST)).toBe(false);
    expect(chain.verify(first,"1".repeat(64))).toBe(false);
    const other=createFinancialAuditChain(Buffer.alloc(32,22));
    expect(other.verify(first,AUDIT_GENESIS_DIGEST)).toBe(false);
  });
  it("rejects invalid event fields and nonconsecutive ledger entries",()=>{
    const chain=createFinancialAuditChain(Buffer.alloc(32,21));
    expect(()=>chain.sign({...event,actorId:"../other"},AUDIT_GENESIS_DIGEST)).toThrow();
    const first=chain.sign(event,AUDIT_GENESIS_DIGEST);
    const third=chain.sign({...event,sequence:3,operationId:"operation-3"},first.digest);
    expect(chain.verifyChain([first,third])).toBe(false);
  });
  it("uses canonical payload key ordering to keep HMAC stable across object insertion order",()=>{
    const chain=createFinancialAuditChain(Buffer.alloc(32,21));
    const a=chain.sign({...event,details:{a:1,b:2}},AUDIT_GENESIS_DIGEST);
    const b=chain.sign({...event,details:{b:2,a:1}},AUDIT_GENESIS_DIGEST);
    expect(a.digest).toBe(b.digest);
  });
});

describe("Financial audit completeness", () => {
  it("rejects a genesis chain starting at sequence two", () => {
    const chain=createFinancialAuditChain(Buffer.alloc(32,21));
    const second = chain.sign({ ...event, sequence: 2 }, AUDIT_GENESIS_DIGEST);
    expect(chain.verifyChain([second])).toBe(false);
  });
  it("detects a truncated suffix against an independently supplied checkpoint", () => {
    const chain=createFinancialAuditChain(Buffer.alloc(32,21));
    const first = chain.sign(event, AUDIT_GENESIS_DIGEST);
    const second = chain.sign({ ...event, sequence: 2 }, first.digest);
    const checkpoint = { sequence: 2, digest: second.digest };
    expect(chain.verifyCompleteChain([first, second], checkpoint)).toBe(true);
    expect(chain.verifyCompleteChain([first], checkpoint)).toBe(false);
    expect(chain.verifyCompleteChain([], checkpoint)).toBe(false);
    expect(chain.verifyCompleteChain([first, second], { ...checkpoint, digest: first.digest })).toBe(false);
  });
  it("accepts only the exact empty genesis checkpoint for an empty chain", () => {
    const chain=createFinancialAuditChain(Buffer.alloc(32,21));
    expect(chain.verifyCompleteChain([], { sequence: 0, digest: AUDIT_GENESIS_DIGEST })).toBe(true);
    expect(chain.verifyCompleteChain([], { sequence: 0, digest: "a".repeat(64) })).toBe(false);
  });
  it("fails closed for malformed runtime chain entries", () => {
    const chain=createFinancialAuditChain(Buffer.alloc(32,21));
    expect(chain.verifyChain([null as unknown as ReturnType<typeof chain.sign>])).toBe(false);
  });
});

it("rejects every invalid audit metadata and field boundary",()=>{
    const chain=createFinancialAuditChain(Buffer.alloc(32,21));
  for(const patch of [{sequence:0},{sequence:1.5},{operationId:""},{actorId:123},{kind:"bad kind"},{ledgerKinds:null},{ledgerKinds:Array(1001).fill("entry")},{ledgerKinds:[123]},{details:Object.fromEntries(Array.from({length:65},(_,i)=>["k"+i,i]))},{details:{"bad key":1}},{details:{value:Infinity}},{details:{value:"x".repeat(1025)}},{details:{value:[]}}]){
    expect(()=>chain.sign({...event,...patch} as AuditEvent,AUDIT_GENESIS_DIGEST)).toThrow();
  }
  expect(()=>createFinancialAuditChain(Buffer.alloc(31))).toThrow();
  expect(()=>chain.sign(event,"bad")).toThrow();
});
it("checks non-genesis suffix and invalid checkpoint data",()=>{
    const chain=createFinancialAuditChain(Buffer.alloc(32,21));
  const first=chain.sign(event,AUDIT_GENESIS_DIGEST),second=chain.sign({...event,sequence:2},first.digest);
  expect(chain.verifyChain([second],first.digest)).toBe(true);
  expect(chain.verifyChain([second],"bad")).toBe(false);
  expect(chain.verify({...first,digest:"bad"},AUDIT_GENESIS_DIGEST)).toBe(false);
  expect(chain.verify(null as unknown as typeof first,AUDIT_GENESIS_DIGEST)).toBe(false);
  for(const checkpoint of [null,{sequence:-1,digest:first.digest},{sequence:1.5,digest:first.digest},{sequence:1,digest:"bad"},{sequence:1,digest:123}]){
    expect(chain.verifyCompleteChain([first],checkpoint as Parameters<typeof chain.verifyCompleteChain>[1])).toBe(false);
  }
  expect(chain.verifyCompleteChain(null as unknown as readonly typeof first[],{sequence:1,digest:first.digest})).toBe(false);
});

it("binds the digest to exact canonical field ordering and independently computed HMAC",()=>{
    const chain=createFinancialAuditChain(Buffer.alloc(32,21));
  const {createHmac}=require("node:crypto") as typeof import("node:crypto");
  const data={...event,details:{z:null,m:false,a:7}};
  const expected=createHmac("sha256",Buffer.alloc(32,21)).update(JSON.stringify([
    "financial-audit-chain:v1",AUDIT_GENESIS_DIGEST,1,event.operationId,event.actorId,event.kind,
    ["submission_created"],[["a",7],["m",false],["z",null]],
  ])).digest("hex");
  expect(chain.sign(data,AUDIT_GENESIS_DIGEST).digest).toBe(expected);
});
it("rejects malformed audit fields without coercing input into valid identities",()=>{
    const chain=createFinancialAuditChain(Buffer.alloc(32,21));
  for(const patch of [{details:null},{details:[]},{details:"text"},{operationId:123},{actorId:""},{kind:123},{kind:""},{ledgerKinds:["invalid kind"]},{ledgerKinds:"entry"},{details:{value:undefined}}]){
    expect(()=>chain.sign({...event,...patch} as unknown as AuditEvent,AUDIT_GENESIS_DIGEST)).toThrow();
  }
  expect(()=>chain.sign(null as unknown as AuditEvent,AUDIT_GENESIS_DIGEST)).toThrow();
  expect(()=>chain.sign(event,123 as unknown as string)).toThrow();
  expect(()=>createFinancialAuditChain(Array(32).fill(21) as unknown as Uint8Array)).toThrow();
  expect(chain.verifyChain([],123 as unknown as string)).toBe(false);
  expect(chain.verifyChain(null as unknown as readonly ReturnType<typeof chain.sign>[])).toBe(false);
});
it("rejects independently malformed checkpoints even for empty valid chains",()=>{
    const chain=createFinancialAuditChain(Buffer.alloc(32,21));
  const first=chain.sign(event,AUDIT_GENESIS_DIGEST);
  const invalid=[{sequence:0,digest:123},{sequence:0,digest:"bad"},{sequence:"0",digest:AUDIT_GENESIS_DIGEST},{sequence:-1,digest:AUDIT_GENESIS_DIGEST},{sequence:0,digest:first.digest}];
  for(const checkpoint of invalid)expect(chain.verifyCompleteChain([],checkpoint as unknown as Parameters<typeof chain.verifyCompleteChain>[1])).toBe(false);
  expect(chain.verifyCompleteChain([first],{sequence:1,digest:first.digest})).toBe(true);
});

it("enforces canonical sorting and exact field size boundaries with an independent digest",()=>{
    const chain=createFinancialAuditChain(Buffer.alloc(32,21));
  const {createHmac}=require("node:crypto") as typeof import("node:crypto");
  const details={z:"x".repeat(1024),a:0,b:null};
  const expected=createHmac("sha256",Buffer.alloc(32,21)).update(JSON.stringify(["financial-audit-chain:v1",AUDIT_GENESIS_DIGEST,1,event.operationId,event.actorId,event.kind,event.ledgerKinds,[["a",0],["b",null],["z",details.z]]])).digest("hex");
  expect(chain.sign({...event,details},AUDIT_GENESIS_DIGEST).digest).toBe(expected);
  expect(()=>chain.sign({...event,details:{z:"x".repeat(1025)}},AUDIT_GENESIS_DIGEST)).toThrow("Invalid financial audit field");
  for(const patch of [{details:null},{details:[]},{details:"text"},{operationId:123},{actorId:123},{kind:123}]){
    expect(()=>chain.sign({...event,...patch} as unknown as AuditEvent,AUDIT_GENESIS_DIGEST)).toThrow("Invalid financial audit event identity");
  }
});

describe("Python backport: authenticated audit snapshots",()=>{
  it("detaches the signed event from mutable caller data",()=>{
    const chain=createFinancialAuditChain(Buffer.alloc(32,21));
    const input={...event,ledgerKinds:["first"],details:{amount:123}};
    const signed=chain.sign(input,AUDIT_GENESIS_DIGEST);
    input.ledgerKinds.push("foreign");input.details.amount=456;input.sequence=2;
    expect(signed.event.sequence).toBe(1);
    expect(signed.event.ledgerKinds).toEqual(["first"]);
    expect(signed.event.details).toEqual({amount:123});
    expect(chain.verify(signed,AUDIT_GENESIS_DIGEST)).toBe(true);
  });
  it("rejects accessor and proxy records without executing their getters",()=>{
    const chain=createFinancialAuditChain(Buffer.alloc(32,21));
    const signed=chain.sign(event,AUDIT_GENESIS_DIGEST);
    const get=jest.fn(()=>signed.digest);
    const altered={...signed};Object.defineProperty(altered,"digest",{enumerable:true,get});
    expect(chain.verify(altered,AUDIT_GENESIS_DIGEST)).toBe(false);
    expect(chain.verifyCompleteChain([altered],{sequence:1,digest:signed.digest})).toBe(false);
    expect(get).not.toHaveBeenCalled();
    const trap=jest.fn(()=>{throw Error("unexpected trap");});
    expect(chain.verify(new Proxy(signed,{get:trap}),AUDIT_GENESIS_DIGEST)).toBe(false);
    expect(trap).not.toHaveBeenCalled();
  });
  it("rejects sparse ledgers and forged checkpoint digests",()=>{
    const chain=createFinancialAuditChain(Buffer.alloc(32,21));
    expect(()=>chain.sign({...event,ledgerKinds:Array(1)},AUDIT_GENESIS_DIGEST)).toThrow();
    const signed=chain.sign(event,AUDIT_GENESIS_DIGEST);
    expect(chain.verifyCompleteChain([signed],{sequence:1,digest:"f".repeat(64)})).toBe(false);
  });
});

it("enforces the audit key minimum in bytes independently of fixture construction",()=>{
  for(const size of [0,1,16,30,31]){
    expect(()=>createFinancialAuditChain(new Uint8Array(size))).toThrow("Private 256-bit audit key required");
  }
  for(const size of [32,33,64]){
    const codec=createFinancialAuditChain(new Uint8Array(size).fill(21));
    const signed=codec.sign(event,AUDIT_GENESIS_DIGEST);
    expect(codec.verify(signed,AUDIT_GENESIS_DIGEST)).toBe(true);
  }
  expect(()=>createFinancialAuditChain("x".repeat(32) as unknown as Uint8Array)).toThrow("Private 256-bit audit key required");
});


describe("Independent financial audit shape, digest and checkpoint evidence",()=>{
  it("rejects malformed event and descriptor records at the owning boundary",()=>{
    const chain=createFinancialAuditChain(Buffer.alloc(32,21));
    const trap=jest.fn(()=>{throw Error("unexpected trap");});
    const invalid=[null,123,Object.assign([],{...event}),new Proxy(event,{ownKeys:trap}),
      {...event,[Symbol("foreign")]:true},{...event,extra:true},
      {sequence:1,operationId:event.operationId,actorId:event.actorId,kind:event.kind,ledgerKinds:event.ledgerKinds,unknown:event.details},
      Object.defineProperty({...event},"sequence",{enumerable:false}),
      Object.defineProperty({...event},"sequence",{get:trap,enumerable:true})];
    for(const raw of invalid)expect(()=>chain.sign(raw as AuditEvent,AUDIT_GENESIS_DIGEST)).toThrow(/Invalid financial audit record/);
    const ledgerKinds=Object.defineProperty(["entry"],"0",{get:trap,enumerable:true});
    expect(()=>chain.sign({...event,ledgerKinds},AUDIT_GENESIS_DIGEST)).toThrow("Invalid financial audit array entry");
    expect(trap).not.toHaveBeenCalled();
    const ordinary=Object.assign(Object.create(null),event) as AuditEvent;
    expect(chain.sign(ordinary,AUDIT_GENESIS_DIGEST)).toEqual(chain.sign(event,AUDIT_GENESIS_DIGEST));
  });
  it("binds prior link independently of a valid event digest",()=>{
    const chain=createFinancialAuditChain(Buffer.alloc(32,21));
    const signed=chain.sign(event,AUDIT_GENESIS_DIGEST);
    for(const previousDigest of ["a".repeat(64),null,123]){
      expect(chain.verify({...signed,previousDigest} as typeof signed,AUDIT_GENESIS_DIGEST)).toBe(false);
    }
    const coerce=jest.fn(()=>signed.digest);
    expect(chain.verify({...signed,digest:{toString:coerce}} as unknown as typeof signed,AUDIT_GENESIS_DIGEST)).toBe(false);
    expect(chain.verifyChain([], {toString:()=>AUDIT_GENESIS_DIGEST} as unknown as string)).toBe(false);
    expect(coerce).not.toHaveBeenCalled();
    expect(chain.verify(signed,AUDIT_GENESIS_DIGEST)).toBe(true);
  });
  it("rejects nonordinary checkpoint records and proxied ledgers without reflection",()=>{
    const chain=createFinancialAuditChain(Buffer.alloc(32,21));
    const first=chain.sign(event,AUDIT_GENESIS_DIGEST),checkpoint={sequence:1,digest:first.digest};
    const trap=jest.fn(()=>{throw Error("unexpected trap");});
    for(const raw of [{...checkpoint,extra:true},{...checkpoint,[Symbol("extra")]:true},Object.defineProperty({...checkpoint},"digest",{enumerable:false}),new Proxy(checkpoint,{ownKeys:trap})]){
      expect(chain.verifyCompleteChain([first],raw)).toBe(false);
    }
    expect(chain.verifyCompleteChain(new Proxy([first],{get:trap}),checkpoint)).toBe(false);
    expect(trap).not.toHaveBeenCalled();
    expect(chain.verifyCompleteChain([first],Object.assign(Object.create(null),checkpoint))).toBe(true);
  });
  it("canonicalizes every permutation of three independent audit fields",()=>{
    const chain=createFinancialAuditChain(Buffer.alloc(32,21));
    const pairs=[["a",1],["b",2],["c",3]] as const;
    const canonical=chain.sign({...event,details:Object.fromEntries(pairs)},AUDIT_GENESIS_DIGEST);
    for(const order of [[0,1,2],[0,2,1],[1,0,2],[1,2,0],[2,0,1],[2,1,0]]){
      const details=Object.fromEntries(order.map(i=>pairs[i]));
      expect(chain.sign({...event,details},AUDIT_GENESIS_DIGEST).digest).toBe(canonical.digest);
    }
  });
});
