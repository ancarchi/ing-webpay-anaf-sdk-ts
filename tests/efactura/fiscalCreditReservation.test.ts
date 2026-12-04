import { reserveFiscalCreditNote, type FiscalCreditReservation, type FiscalCreditReservationStore } from "../../src/modules/efactura/fiscalReversal";
import type { FiscalInvoiceInput } from "../../src/modules/efactura/vatUbl";

const party = {partyType:"company" as const,name:"Synthetic issuer",taxId:"12345674",
  address:{street:"Example",number:"1",city:"Cluj",countrySubentity:"RO-CJ",countryCode:"RO"}};
const originalInvoice: FiscalInvoiceInput = {invoiceNumber:"INV-CREDIT",issueDate:"2026-11-23",
  currency:"RON",issuer:party,customer:{...party,name:"Synthetic buyer"},
  lines:[{id:"1",description:"Service",quantity:1,unitCode:"C62",unitNetAmountMinor:1000,vatRateBasisPoints:0}]};
const input = {accountScope:"tenant-1",originalDocumentId:"invoice-1",originalInvoice,
  creditNoteNumber:"CN-1",reversalIssueDate:"2026-11-24",reason:"billing_error" as const,partialAmountMinor:600};
function fixture() {
  const rows = new Map<string,FiscalCreditReservation>();
  const store: FiscalCreditReservationStore = {async reserve(v) {
    const prior=rows.get(v.creditNoteNumber);
    if(prior) return JSON.stringify(prior)===JSON.stringify(v)?{kind:"existing",identity:prior}:{kind:"conflict"};
    if([...rows.values()].reduce((sum,r)=>sum+r.creditGrossMinor,0)+v.creditGrossMinor>v.originalGrossMinor)
      return {kind:"limit_exceeded"};
    rows.set(v.creditNoteNumber,v);return {kind:"reserved",identity:v};
  }};
  return {rows,store,authorize:jest.fn(async()=>true)};
}
it("reserves only once and refuses cumulative excess including outstanding notes",async()=>{
  const p=fixture();
  const a=await reserveFiscalCreditNote(input,p);
  expect(a.kind).toBe("reserved");
  expect((await reserveFiscalCreditNote(input,p)).kind).toBe("existing");
  expect((await reserveFiscalCreditNote({...input,creditNoteNumber:"CN-2"},p)).kind).toBe("limit_exceeded");
  expect((await reserveFiscalCreditNote({...input,creditNoteNumber:"CN-3",partialAmountMinor:400},p)).kind).toBe("reserved");
  expect(p.rows.size).toBe(2);
});
it("rejects changed facts on the same note number",async()=>{
  const p=fixture();await reserveFiscalCreditNote(input,p);
  expect(await reserveFiscalCreditNote({...input,partialAmountMinor:500},p)).toEqual({kind:"conflict"});
});
it("requires literal authorization before reserving",async()=>{
  const p=fixture();p.authorize.mockResolvedValueOnce("true" as unknown as boolean);
  expect(await reserveFiscalCreditNote(input,p)).toEqual({kind:"not_authorized"});expect(p.rows.size).toBe(0);
});
it("refuses mismatched durable identity",async()=>{
  const p=fixture();
  const store: FiscalCreditReservationStore={async reserve(v){return {kind:"reserved",identity:{...v,creditGrossMinor:1}};}};
  expect(await reserveFiscalCreditNote(input,{...p,store})).toEqual({kind:"manual_review"});
});
it("treats lost reservation acknowledgement as uncertain and exact replay as existing",async()=>{
  const p=fixture();
  const store: FiscalCreditReservationStore={async reserve(v){await p.store.reserve(v);throw Error("lost acknowledgement");}};
  expect(await reserveFiscalCreditNote(input,{...p,store})).toEqual({kind:"manual_review"});
  expect((await reserveFiscalCreditNote(input,p)).kind).toBe("existing");
});
it("refuses invalid original scope and excessive individual credits before storage",async()=>{
  const p=fixture();
  await expect(reserveFiscalCreditNote({...input,accountScope:""},p)).rejects.toThrow();
  await expect(reserveFiscalCreditNote({...input,partialAmountMinor:1001},p)).rejects.toThrow();
  expect(p.rows.size).toBe(0);
});

it("rejects invalid reversal and original identity without reservation",async()=>{
  const p=fixture();
  for(const patch of [{creditNoteNumber:""},{creditNoteNumber:originalInvoice.invoiceNumber},{reversalIssueDate:"invalid"},{partialAmountMinor:0},{partialAmountMinor:1.5},{originalDocumentId:""},{originalInvoice:{...originalInvoice,issuer:{...party,partyType:"individual" as const}}},{originalInvoice:{...originalInvoice,issuer:{...party,taxId:"invalid"}}}]){
    await expect(reserveFiscalCreditNote({...input,...patch},p)).rejects.toThrow();
  }
  expect(p.authorize).not.toHaveBeenCalled();expect(p.rows.size).toBe(0);
});
it("rejects a partial gross amount not representable in minor units at a uniform VAT rate",async()=>{
  const p=fixture(),invoice={...originalInvoice,lines:[{...originalInvoice.lines[0],vatRateBasisPoints:2100}]};
  await expect(reserveFiscalCreditNote({...input,originalInvoice:invoice,partialAmountMinor:3},p)).rejects.toThrow();
  expect(p.rows.size).toBe(0);
});

describe("credit reservation exact failure outcomes",()=>{
  it("rejects whitespace and missing credit note numbers at their owning boundary",async()=>{
    for(const creditNoteNumber of [""," ","\t"]){
      const p=fixture();
      await expect(reserveFiscalCreditNote({...input,creditNoteNumber},p)).rejects.toThrow("Credit note number is required");
      expect(p.authorize).not.toHaveBeenCalled();
    }
  });
  it("rejects nonpositive and unsafe partial amounts before authorization",async()=>{
    for(const partialAmountMinor of [0,-1,1.5,Number.MAX_SAFE_INTEGER+1]){
      const p=fixture();
      await expect(reserveFiscalCreditNote({...input,partialAmountMinor},p)).rejects.toThrow("Partial refund amount must be a positive integer");
      expect(p.authorize).not.toHaveBeenCalled();
    }
  });
  it("requires a recognized reservation kind and matching complete identity",async()=>{
    for(const reply of [null,{}, {kind:"reserved"},{kind:"existing",identity:null}]){
      const p=fixture(),reserve=jest.fn(async()=>reply);
      const store={reserve} as unknown as FiscalCreditReservationStore;
      expect(await reserveFiscalCreditNote(input,{...p,store})).toEqual({kind:"manual_review"});
      expect(reserve).toHaveBeenCalledTimes(1);
    }
    const p=fixture();
    const store={reserve:async(v:FiscalCreditReservation)=>({kind:"unexpected",identity:v})} as unknown as FiscalCreditReservationStore;
    expect(await reserveFiscalCreditNote(input,{...p,store})).toEqual({kind:"manual_review"});
  });
});

describe("Python backport: exact fiscal credit acknowledgement",()=>{
  it("refuses extra receipt fields and accessor identity without invoking getters",async()=>{
    const p=fixture(),getter=jest.fn(()=>600);
    const store: FiscalCreditReservationStore={async reserve(v){return {kind:"reserved",identity:Object.defineProperty({...v},"creditGrossMinor",{enumerable:true,get:getter})};}};
    expect(await reserveFiscalCreditNote(input,{...p,store})).toEqual({kind:"manual_review"});
    expect(getter).not.toHaveBeenCalled();
    expect(await reserveFiscalCreditNote(input,{...p,store:{async reserve(v){return {kind:"existing",identity:{...v,extra:"unexpected"}};}}})).toEqual({kind:"manual_review"});
  });
  it("rejects nonexistent reversal dates and unsupported reasons before authorization",async()=>{
    const p=fixture();
    for(const patch of [{reversalIssueDate:"2027-02-29"},{reason:"foreign"},{reversalIssueDate:"2026-11-24\n"}]){
      await expect(reserveFiscalCreditNote({...input,...patch} as typeof input,p)).rejects.toThrow();
    }
    expect(p.authorize).not.toHaveBeenCalled();expect(p.rows.size).toBe(0);
  });
});
