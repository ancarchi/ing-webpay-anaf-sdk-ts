import { prepareFiscalSourceCandidate, type FiscalSourceEvidence } from "../../src/modules/efactura/fiscalSourcePreflight";
const evidence: FiscalSourceEvidence = {
  order: {orderId:"order-1",accountScope:"merchant:one",buyerAccountId:"buyer-1",version:2,status:"confirmed",
    lines:[{lineId:"line-1",skuId:"sku-1",quantity:1,kind:"paid"}]},
  pricing: {orderId:"order-1",accountScope:"merchant:one",orderVersion:2,currency:"RON",grossTotalMinor:12100,
    lines:[{lineId:"line-1",skuId:"sku-1",quantity:1,kind:"paid",unitPriceMinor:10000,lineGrossMinor:12100}]},
  issuerCui:"12345674",buyer:{type:"individual",name:"Example Customer",street:"Street 1",city:"SECTOR3",county:"RO-B"},
  buyerBinding:{accountScope:"merchant:one",buyerAccountId:"buyer-1",orderId:"order-1",orderVersion:2},
  taxProfiles:[{skuId:"sku-1",version:1,approved:true,vatRateBasisPoints:2100,priceIncludesVat:false}],
};

describe("fiscal-source evidence preflight",()=>{
  it("creates a comparison fingerprint only after exact order, price and VAT evidence match",()=>{
    const result=prepareFiscalSourceCandidate(evidence);
    expect(result.status).toBe("candidate_only");
    if(result.status!=="candidate_only")return;
    expect(result.candidate.netAmountMinor).toBe(10000);
    expect(result.candidate.vatAmountMinor).toBe(2100);
    expect(result.candidate.grossAmountMinor).toBe(12100);
    expect(result.fingerprint).toHaveLength(64);
    expect(prepareFiscalSourceCandidate({...evidence})).toEqual(result);
  });
  it("accepts round-tripping VAT-inclusive prices without inventing net values",()=>{
    const result=prepareFiscalSourceCandidate({...evidence,
      pricing:{...evidence.pricing,lines:[{...evidence.pricing.lines[0],unitPriceMinor:12100}]},
      taxProfiles:[{...evidence.taxProfiles[0],priceIncludesVat:true}],
    });
    expect(result.status).toBe("candidate_only");
    if(result.status==="candidate_only")expect(result.candidate.netAmountMinor).toBe(10000);
  });
  it("blocks a stale order version, unconfirmed order or missing buyer",()=>{
    expect(prepareFiscalSourceCandidate({...evidence,pricing:{...evidence.pricing,orderVersion:1}}))
      .toEqual({status:"blocked",reason:"ORDER_VERSION_CHANGED"});
    expect(prepareFiscalSourceCandidate({...evidence,order:{...evidence.order,status:"pending"}}))
      .toEqual({status:"blocked",reason:"ORDER_NOT_CONFIRMED"});
    expect(prepareFiscalSourceCandidate({...evidence,buyer:null}))
      .toEqual({status:"blocked",reason:"BUYER_IDENTITY_MISSING"});
  });
  it("rejects tampered money and unapproved SKU fiscal rules",()=>{
    expect(prepareFiscalSourceCandidate({...evidence,pricing:{...evidence.pricing,grossTotalMinor:1}}))
      .toEqual({status:"blocked",reason:"COMMERCIAL_EVIDENCE_MISMATCH"});
    expect(prepareFiscalSourceCandidate({...evidence,taxProfiles:[{...evidence.taxProfiles[0],approved:false}]}))
      .toEqual({status:"blocked",reason:"SKU_PROFILE_INVALID"});
  });
  it("rejects duplicate line IDs and prices with inconsistent VAT rounding",()=>{
    expect(prepareFiscalSourceCandidate({...evidence,
      order:{...evidence.order,lines:[...evidence.order.lines,evidence.order.lines[0]]},
      pricing:{...evidence.pricing,lines:[...evidence.pricing.lines,evidence.pricing.lines[0]]},
    }).status).toBe("blocked");
    expect(prepareFiscalSourceCandidate({...evidence,
      pricing:{...evidence.pricing,lines:[{...evidence.pricing.lines[0],lineGrossMinor:12099}]},
    }).status).toBe("blocked");
  });
});

it("freezes fiscal candidate facts independently of mutable input",()=>{
  const buyer={...evidence.buyer!};
  const result=prepareFiscalSourceCandidate({...evidence,buyer});
  expect(result.status).toBe("candidate_only");
  if(result.status!=="candidate_only")return;
  Object.assign(buyer,{name:"Changed"});
  expect(result.candidate.buyer.name).toBe("Example Customer");
  expect(Object.isFrozen(result.candidate.buyer)).toBe(true);
  expect(Object.isFrozen(result.candidate.lines[0])).toBe(true);
});
it("blocks invalid persisted buyer identity before producing fiscal evidence",()=>{
  expect(prepareFiscalSourceCandidate({...evidence,buyer:{...evidence.buyer!,city:"Bucuresti"}})).toEqual({status:"blocked",reason:"BUYER_IDENTITY_MISSING"});
});

it("rejects valid buyer details independently bound to another buyer account",()=>{
  expect(prepareFiscalSourceCandidate({...evidence,buyerBinding:{...evidence.buyerBinding,buyerAccountId:"buyer-2"}}))
    .toEqual({status:"blocked",reason:"SOURCE_IDENTITY_MISMATCH"});
});
it("rejects cross-tenant pricing or buyer evidence",()=>{
  expect(prepareFiscalSourceCandidate({...evidence,pricing:{...evidence.pricing,accountScope:"merchant:two"}}))
    .toEqual({status:"blocked",reason:"SOURCE_IDENTITY_MISMATCH"});
  expect(prepareFiscalSourceCandidate({...evidence,buyerBinding:{...evidence.buyerBinding,accountScope:"merchant:two"}}))
    .toEqual({status:"blocked",reason:"SOURCE_IDENTITY_MISMATCH"});
});
it("rejects buyer evidence for another order or stale revision",()=>{
  for(const patch of [{orderId:"order-2"},{orderVersion:1}])
    expect(prepareFiscalSourceCandidate({...evidence,buyerBinding:{...evidence.buyerBinding,...patch}}))
      .toEqual({status:"blocked",reason:"SOURCE_IDENTITY_MISMATCH"});
});
it("requires explicit buyer binding rather than silently accepting old shapes",()=>{
  const {buyerBinding,...legacy}=evidence;
  expect(prepareFiscalSourceCandidate(legacy as FiscalSourceEvidence)).toEqual({status:"blocked",reason:"SOURCE_IDENTITY_MISMATCH"});
});
it("binds the independently validated buyer account to the versioned fingerprint",()=>{
  const a=prepareFiscalSourceCandidate(evidence);
  const b=prepareFiscalSourceCandidate({...evidence,order:{...evidence.order,buyerAccountId:"buyer-2"},
    buyerBinding:{...evidence.buyerBinding,buyerAccountId:"buyer-2"}});
  expect(a.status).toBe("candidate_only");expect(b.status).toBe("candidate_only");
  if(a.status==="candidate_only"&&b.status==="candidate_only"){
    expect(a.candidate.buyerAccountId).toBe("buyer-1");expect(b.fingerprint).not.toBe(a.fingerprint);
  }
});
it("rejects getters and proxies without invoking them",()=>{
  let invoked=0;
  const malicious=Object.defineProperty({...evidence},"buyerBinding",{enumerable:true,get(){invoked++;return evidence.buyerBinding;}});
  const proxy=new Proxy(evidence.order,{get(){invoked++;throw Error("trap");}});
  expect(prepareFiscalSourceCandidate(malicious).status).toBe("blocked");
  expect(prepareFiscalSourceCandidate({...evidence,order:proxy}).status).toBe("blocked");
  expect(invoked).toBe(0);
});
it("blocks malformed nested data without throwing or coercing identities",()=>{
  for(const patch of [{issuerCui:null},{order:{...evidence.order,orderId:undefined}},
    {order:{...evidence.order,lines:[null]}},{pricing:{...evidence.pricing,lines:[null]}},
    {taxProfiles:[null]},{buyerBinding:{...evidence.buyerBinding,buyerAccountId:123}}]){
    expect(prepareFiscalSourceCandidate({...evidence,...patch} as unknown as FiscalSourceEvidence).status).toBe("blocked");
  }
});

it("rejects oversized, sparse and non-data evidence without evaluating accessors",()=>{
  const nested={a:{b:{c:{d:{e:{f:{g:1}}}}}}};
  const sparse=Array(1),getter=jest.fn(()=>evidence.order.lines[0]);
  const accessor=[evidence.order.lines[0]];Object.defineProperty(accessor,"0",{get:getter,enumerable:true});
  const huge=Object.fromEntries(Array.from({length:33},(_,i)=>["field"+i,1]));
  for(const input of [null,[],{...evidence,nested},{...evidence,extra:huge},{...evidence,extra:"x".repeat(4097)},{...evidence,extra:()=>{}},{...evidence,[Symbol("field")]:1},Object.assign(Object.create({}),evidence),
    {...evidence,order:{...evidence.order,lines:sparse}},{...evidence,order:{...evidence.order,lines:accessor}},{...evidence,order:{...evidence.order,lines:Array(129).fill(evidence.order.lines[0])}},
    {...evidence,extra:Object.defineProperty({},"constructor",{value:1,enumerable:true})}]){
    expect(prepareFiscalSourceCandidate(input as FiscalSourceEvidence)).toEqual({status:"blocked",reason:"INVALID_SOURCE"});
  }
  expect(getter).not.toHaveBeenCalled();
});
it("requires all independent economic and approved tax profile facts",()=>{
  const price=evidence.pricing.lines[0],line=evidence.order.lines[0],tax=evidence.taxProfiles[0];
  for(const patch of [{lineId:""},{skuId:""},{quantity:0},{unitPriceMinor:-1},{lineGrossMinor:1.5},{skuId:"other"},{quantity:2},{kind:"promotional_free"},{unitPriceMinor:0}]){
    expect(prepareFiscalSourceCandidate({...evidence,pricing:{...evidence.pricing,lines:[{...price,...patch}]} } as FiscalSourceEvidence)).toEqual({status:"blocked",reason:"COMMERCIAL_EVIDENCE_MISMATCH"});
  }
  for(const patch of [{skuId:""},{version:0},{vatRateBasisPoints:-1},{vatRateBasisPoints:10001},{priceIncludesVat:"yes"}]){
    expect(prepareFiscalSourceCandidate({...evidence,taxProfiles:[{...tax,...patch}]} as FiscalSourceEvidence)).toEqual({status:"blocked",reason:"SKU_PROFILE_INVALID"});
  }
  expect(prepareFiscalSourceCandidate({...evidence,taxProfiles:[]})).toEqual({status:"blocked",reason:"SKU_PROFILE_MISSING"});
  for(const patch of [{skuId:""},{quantity:0},{kind:"other"}]){
    expect(prepareFiscalSourceCandidate({...evidence,order:{...evidence.order,lines:[{...line,...patch}]} } as FiscalSourceEvidence)).toEqual({status:"blocked",reason:"COMMERCIAL_EVIDENCE_MISMATCH"});
  }
});
it("preserves deterministic line ordering, exact free promotions and safe monetary bounds",()=>{
  const paid=evidence.order.lines[0],priced=evidence.pricing.lines[0];
  const free={...paid,lineId:"line-2",kind:"promotional_free" as const};
  const freePrice={...priced,...free,unitPriceMinor:0,lineGrossMinor:0};
  const source={...evidence,order:{...evidence.order,lines:[free,paid]},pricing:{...evidence.pricing,lines:[freePrice,priced]}};
  const result=prepareFiscalSourceCandidate(source);
  expect(result).toEqual(prepareFiscalSourceCandidate({...source,order:{...source.order,lines:[paid,free]}}));
  expect(result).toMatchObject({status:"candidate_only",candidate:{grossAmountMinor:12100,lines:[{lineId:"line-1"},{lineId:"line-2",unitNetAmountMinor:0}]}});
  expect(prepareFiscalSourceCandidate({...source,pricing:{...source.pricing,lines:[{...freePrice,unitPriceMinor:1},priced]}})).toEqual({status:"blocked",reason:"COMMERCIAL_EVIDENCE_MISMATCH"});
  expect(prepareFiscalSourceCandidate({...evidence,order:{...evidence.order,lines:[{...paid,quantity:2}]},pricing:{...evidence.pricing,lines:[{...priced,quantity:2,unitPriceMinor:Number.MAX_SAFE_INTEGER,lineGrossMinor:Number.MAX_SAFE_INTEGER}]}})).toEqual({status:"blocked",reason:"COMMERCIAL_EVIDENCE_MISMATCH"});
});

it("validates each source identity and snapshot prerequisite independently",()=>{
  for(const patch of [{order:null},{pricing:null},{order:{...evidence.order,lines:null}},{pricing:{...evidence.pricing,lines:null}},{taxProfiles:null},{order:{...evidence.order,accountScope:""}},{order:{...evidence.order,buyerAccountId:""}},{order:{...evidence.order,version:0}},{issuerCui:"invalid"},{order:{...evidence.order,lines:[]}},{pricing:{...evidence.pricing,lines:[]}},{pricing:{...evidence.pricing,currency:"USD"}}]){
    expect(prepareFiscalSourceCandidate({...evidence,...patch} as unknown as FiscalSourceEvidence)).toEqual({status:"blocked",reason:"INVALID_SOURCE"});
  }
  expect(prepareFiscalSourceCandidate({...evidence,pricing:{...evidence.pricing,orderId:"other"}})).toEqual({status:"blocked",reason:"ORDER_VERSION_CHANGED"});
  for(const patch of [{pricing:{...evidence.pricing,accountScope:""}},{buyerBinding:{...evidence.buyerBinding,accountScope:""}},{buyerBinding:{...evidence.buyerBinding,buyerAccountId:""}}]){
    expect(prepareFiscalSourceCandidate({...evidence,...patch})).toEqual({status:"blocked",reason:"SOURCE_IDENTITY_MISMATCH"});
  }
  for(const grossTotalMinor of [0,-1,1.5,Number.MAX_SAFE_INTEGER+1]){
    expect(prepareFiscalSourceCandidate({...evidence,pricing:{...evidence.pricing,grossTotalMinor}})).toEqual({status:"blocked",reason:"COMMERCIAL_EVIDENCE_MISMATCH"});
  }
});
it("checks independently approved VAT bounds and exact maximum safe gross",()=>{
  const tax=evidence.taxProfiles[0],price=evidence.pricing.lines[0];
  expect(prepareFiscalSourceCandidate({...evidence,taxProfiles:[tax,tax]})).toEqual({status:"blocked",reason:"SKU_PROFILE_INVALID"});
  expect(prepareFiscalSourceCandidate({...evidence,taxProfiles:[tax,{...tax,skuId:"unused"}]})).toEqual({status:"blocked",reason:"COMMERCIAL_EVIDENCE_MISMATCH"});
  const maximum=Number.MAX_SAFE_INTEGER;
  expect(prepareFiscalSourceCandidate({...evidence,taxProfiles:[{...tax,vatRateBasisPoints:0}],pricing:{...evidence.pricing,grossTotalMinor:maximum,lines:[{...price,unitPriceMinor:maximum,lineGrossMinor:maximum}]}})).toMatchObject({status:"candidate_only",candidate:{grossAmountMinor:maximum,vatAmountMinor:0}});
  expect(prepareFiscalSourceCandidate({...evidence,taxProfiles:[{...tax,vatRateBasisPoints:10000}],pricing:{...evidence.pricing,grossTotalMinor:20000,lines:[{...price,lineGrossMinor:20000}]}})).toMatchObject({status:"candidate_only",candidate:{grossAmountMinor:20000,vatAmountMinor:10000}});
});

describe("fiscal source copy and independent economic bounds",()=>{
  const invalid={status:"blocked",reason:"INVALID_SOURCE"};
  const mismatch={status:"blocked",reason:"COMMERCIAL_EVIDENCE_MISMATCH"};
  it("rejects hidden or noncanonical properties before business validation",()=>{
    const arr=[evidence.order.lines[0]];
    Object.defineProperty(arr,"0",{enumerable:false});
    const extraArray=Object.assign([evidence.order.lines[0]],{extra:true});
    const longKey="x".repeat(129);
    for(const raw of [123,"source",true,{...evidence,extra:{[longKey]:1}},{...evidence,extra:Object.defineProperty({},"field",{value:1,enumerable:false})},{...evidence,extra:Object.defineProperty({},"prototype",{value:1,enumerable:true})},{...evidence,order:{...evidence.order,lines:arr}},{...evidence,order:{...evidence.order,lines:extraArray}}]){
      expect(prepareFiscalSourceCandidate(raw as unknown as FiscalSourceEvidence)).toEqual(invalid);
    }
    expect(prepareFiscalSourceCandidate(Object.assign(Object.create(null),evidence))).toEqual(prepareFiscalSourceCandidate(evidence));
  });
  it("rejects malformed commercial line shapes independently",()=>{
    const line=evidence.order.lines[0],price=evidence.pricing.lines[0];
    for(const invalidLine of [null,123,"line",{...line,lineId:""},{...line,quantity:1.5}]){
      expect(prepareFiscalSourceCandidate({...evidence,order:{...evidence.order,lines:[invalidLine]}} as unknown as FiscalSourceEvidence)).toEqual(mismatch);
    }
    for(const invalidPrice of [null,123,"price",{...price,lineId:""},{...price,quantity:1.5}]){
      expect(prepareFiscalSourceCandidate({...evidence,pricing:{...evidence.pricing,lines:[invalidPrice]}} as unknown as FiscalSourceEvidence)).toEqual(mismatch);
    }
    expect(prepareFiscalSourceCandidate({...evidence,pricing:{...evidence.pricing,lines:[{...price,lineId:"other"}]}})).toEqual(mismatch);
  });
  it("rejects duplicated order identity even when the price rows remain distinct",()=>{
    const line=evidence.order.lines[0],price=evidence.pricing.lines[0];
    expect(prepareFiscalSourceCandidate({...evidence,order:{...evidence.order,lines:[line,line]},pricing:{...evidence.pricing,lines:[price,{...price,lineId:"line-2"}],grossTotalMinor:24200}})).toEqual(mismatch);
    expect(prepareFiscalSourceCandidate({...evidence,order:{...evidence.order,lines:[line,{...line,lineId:"line-2"}]},pricing:{...evidence.pricing,lines:[price,price],grossTotalMinor:24200}})).toEqual(mismatch);
  });
  it("preserves EUR and canonical descending-to-ascending line ordering in the exact fingerprint",()=>{
    const line=evidence.order.lines[0],price=evidence.pricing.lines[0],tax=evidence.taxProfiles[0];
    const other={...line,lineId:"line-2",skuId:"sku-2"};
    const otherPrice={...price,lineId:"line-2",skuId:"sku-2"};
    const source:FiscalSourceEvidence={...evidence,order:{...evidence.order,lines:[other,line]},pricing:{...evidence.pricing,currency:"EUR",lines:[otherPrice,price],grossTotalMinor:24200},taxProfiles:[tax,{...tax,skuId:"sku-2"}]};
    const result=prepareFiscalSourceCandidate(source);
    expect(result).toMatchObject({status:"candidate_only",candidate:{currency:"EUR",grossAmountMinor:24200,netAmountMinor:20000,vatAmountMinor:4200,lines:[{lineId:"line-1"},{lineId:"line-2"}]}});
    expect(prepareFiscalSourceCandidate({...source,order:{...source.order,lines:[line,other]}})).toEqual(result);
  });
});

describe("preflight independent shape and commercial constraints",()=>{
  const invalid={status:"blocked",reason:"INVALID_SOURCE"};
  const mismatch={status:"blocked",reason:"COMMERCIAL_EVIDENCE_MISMATCH"};
  it("enforces bounds on ignored metadata even when every business field remains valid",()=>{
    const baseline=prepareFiscalSourceCandidate(evidence);
    expect(baseline.status).toBe("candidate_only");
    expect(prepareFiscalSourceCandidate({...evidence,extra:Array(128).fill(0)} as FiscalSourceEvidence)).toEqual(baseline);
    for(const extra of [Array(129).fill(0),Object.assign([0],{unexpected:1})]){
      expect(prepareFiscalSourceCandidate({...evidence,extra} as FiscalSourceEvidence)).toEqual(invalid);
    }
    for(const raw of [[],null,0,"",false]){
      expect(prepareFiscalSourceCandidate(raw as unknown as FiscalSourceEvidence)).toEqual(invalid);
    }
  });
  it("rejects a zero-priced paid line even when the invoice has other paid value",()=>{
    const line=evidence.order.lines[0],price=evidence.pricing.lines[0];
    const second={...line,lineId:"line-2"};
    const secondPrice={...price,lineId:"line-2",unitPriceMinor:0,lineGrossMinor:0};
    const source:FiscalSourceEvidence={...evidence,order:{...evidence.order,lines:[line,second]},pricing:{...evidence.pricing,lines:[price,secondPrice]}};
    expect(prepareFiscalSourceCandidate(source)).toEqual(mismatch);
    expect(prepareFiscalSourceCandidate({...source,order:{...source.order,lines:[line,{...second,kind:"promotional_free"}]},pricing:{...source.pricing,lines:[price,{...secondPrice,kind:"promotional_free"}]}})).toMatchObject({status:"candidate_only",candidate:{grossAmountMinor:12100}});
  });
  it("rejects independently inconsistent quantity when all money and identity fields match",()=>{
    const line=evidence.order.lines[0],price=evidence.pricing.lines[0];
    for(const quantity of [0,-1,1.5]){
      expect(prepareFiscalSourceCandidate({...evidence,order:{...evidence.order,lines:[{...line,quantity}]},pricing:{...evidence.pricing,lines:[{...price,quantity}]}})).toEqual(mismatch);
    }
  });
  it("canonicalizes all six permutations of three distinct order lines",()=>{
    const baseLine=evidence.order.lines[0],basePrice=evidence.pricing.lines[0],baseTax=evidence.taxProfiles[0];
    const lines=[1,2,3].map(i=>({...baseLine,lineId:"line-"+i,skuId:"sku-"+i}));
    const prices=[1,2,3].map(i=>({...basePrice,lineId:"line-"+i,skuId:"sku-"+i}));
    const taxProfiles=[1,2,3].map(i=>({...baseTax,skuId:"sku-"+i}));
    const source:FiscalSourceEvidence={...evidence,order:{...evidence.order,lines},pricing:{...evidence.pricing,lines:prices,grossTotalMinor:36300},taxProfiles};
    const expected=prepareFiscalSourceCandidate(source);
    expect(expected).toMatchObject({status:"candidate_only",candidate:{lines:[{lineId:"line-1"},{lineId:"line-2"},{lineId:"line-3"}],grossAmountMinor:36300}});
    for(const permutation of [[0,1,2],[0,2,1],[1,0,2],[1,2,0],[2,0,1],[2,1,0]]){
      expect(prepareFiscalSourceCandidate({...source,order:{...source.order,lines:permutation.map(i=>lines[i])}})).toEqual(expected);
    }
  });
});


describe("Independent source identities and matching commercial evidence",()=>{
  it("rejects a matching but invalid order and pricing identity",()=>{
    const line=evidence.order.lines[0],price=evidence.pricing.lines[0],mismatch={status:"blocked",reason:"COMMERCIAL_EVIDENCE_MISMATCH"};
    for(const patch of [{lineId:"bad id"},{skuId:"bad id"},{quantity:0},{quantity:-1},{quantity:1.5}]){
      const source={...evidence,order:{...evidence.order,lines:[{...line,...patch}]},pricing:{...evidence.pricing,lines:[{...price,...patch}]}};
      expect(prepareFiscalSourceCandidate(source)).toEqual(mismatch);
    }
    expect(prepareFiscalSourceCandidate({...evidence,order:{...evidence.order,lines:[]},pricing:{...evidence.pricing,lines:[]}})).toEqual({status:"blocked",reason:"INVALID_SOURCE"});
  });
  it("rejects an invalid buyer identity even when order and pricing agree",()=>{
    for(const buyerAccountId of ["bad id","","a".repeat(129)]){
      expect(prepareFiscalSourceCandidate({...evidence,order:{...evidence.order,buyerAccountId},buyerBinding:{...evidence.buyerBinding,buyerAccountId}})).toEqual({status:"blocked",reason:"INVALID_SOURCE"});
    }
  });
  it("rejects unsafe aggregate totals even when each independently priced line fits",()=>{
    const line=evidence.order.lines[0],price=evidence.pricing.lines[0],max=Number.MAX_SAFE_INTEGER;
    const other={...line,lineId:"line-2"};
    const p={...price,unitPriceMinor:max,lineGrossMinor:max};
    const second={...price,lineId:"line-2",unitPriceMinor:1,lineGrossMinor:1};
    expect(prepareFiscalSourceCandidate({...evidence,order:{...evidence.order,lines:[line,other]},pricing:{...evidence.pricing,lines:[p,second],grossTotalMinor:max},taxProfiles:[{...evidence.taxProfiles[0],vatRateBasisPoints:0}]})).toEqual({status:"blocked",reason:"COMMERCIAL_EVIDENCE_MISMATCH"});
  });
});


describe("Independent preflight commercial and metadata constraints",()=>{
  it("refuses an unknown line kind with otherwise identical order, price and tax facts",()=>{
    const kind="unknown" as FiscalSourceEvidence["order"]["lines"][number]["kind"];
    expect(prepareFiscalSourceCandidate({...evidence,order:{...evidence.order,lines:[{...evidence.order.lines[0],kind}]},pricing:{...evidence.pricing,lines:[{...evidence.pricing.lines[0],kind}]}})).toEqual({status:"blocked",reason:"COMMERCIAL_EVIDENCE_MISMATCH"});
  });
  it("does not accept a mismatched SKU or a nonzero promotional price",()=>{
    const line=evidence.order.lines[0],price=evidence.pricing.lines[0];
    const tax=evidence.taxProfiles[0];
    expect(prepareFiscalSourceCandidate({...evidence,pricing:{...evidence.pricing,lines:[{...price,skuId:"other"}]}})).toEqual({status:"blocked",reason:"COMMERCIAL_EVIDENCE_MISMATCH"});
    const promotional={...line,lineId:"line-2",kind:"promotional_free" as const};
    const paidPromo={...price,lineId:"line-2",kind:"promotional_free" as const};
    expect(prepareFiscalSourceCandidate({...evidence,order:{...evidence.order,lines:[line,promotional]},pricing:{...evidence.pricing,lines:[price,paidPromo],grossTotalMinor:24200},taxProfiles:[tax]})).toEqual({status:"blocked",reason:"COMMERCIAL_EVIDENCE_MISMATCH"});
  });
  it("refuses oversized or structurally sparse ignored arrays before candidate generation",()=>{
    for(const metadata of [Array(129).fill(0),Array(2),Object.assign([0],{extra:true})]){
      expect(prepareFiscalSourceCandidate({...evidence,metadata} as FiscalSourceEvidence)).toEqual({status:"blocked",reason:"INVALID_SOURCE"});
    }
  });
});
