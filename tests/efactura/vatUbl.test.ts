import { createInvoiceUbl, createCreditNoteUbl, calculateFiscalTotals, sha256FiscalArtifact, sha256FiscalArtifactBytes, FiscalValidationError, type FiscalInvoiceInput } from "../../src/modules/efactura/vatUbl";
import { buildFiscalCreditNote } from "../../src/modules/efactura/fiscalReversal";

const party = {
  partyType: "company" as const,
  name: "Example Business",
  taxId: "EXAMPLE123",
  address: { street: "Example Street", number: "1", city: "Cluj", countrySubentity: "RO-CJ", countryCode: "RO" },
};
const fixture: FiscalInvoiceInput = {
  invoiceNumber: "INV-TEST-1",
  issueDate: "2026-11-23",
  currency: "RON",
  issuer: party,
  customer: { ...party, name: "Sample Buyer" },
  lines: [
    { id: "1", description: "Service A", quantity: 2, unitCode: "C62", unitNetAmountMinor: 1250, vatRateBasisPoints: 2100 },
    { id: "2", description: "Service B", quantity: 1, unitCode: "C62", unitNetAmountMinor: 1000, vatRateBasisPoints: 1100 },
  ],
};
describe("VAT-aware UBL and fiscal credit notes", () => {
  it("calculates mixed tax rates using integer minor amounts", () => {
    expect(calculateFiscalTotals(fixture)).toEqual({ netAmountMinor: 3500, vatAmountMinor: 635, grossAmountMinor: 4135 });
  });
  it("emits invoice with both VAT subtotals and XML escaping", () => {
    const xml = createInvoiceUbl({ ...fixture, customer: { ...fixture.customer, name: "A & B" } });
    expect(xml).toContain("<Invoice ");
    expect(xml).toContain("A &amp; B");
    expect(xml).toContain("<cbc:Percent>21.00</cbc:Percent>");
    expect(xml).toContain("<cbc:Percent>11.00</cbc:Percent>");
    expect(xml).toContain('currencyID="RON">41.35');
    expect(sha256FiscalArtifact(xml)).toHaveLength(64);
  });
  it("emits a full credit note linked to its original invoice", () => {
    const note = buildFiscalCreditNote({ creditNoteNumber: "CN-TEST-2", reversalIssueDate: "2026-11-24", originalInvoice: fixture, reason: "service_cancellation" });
    const xml = createCreditNoteUbl(note);
    expect(xml).toContain("<CreditNote ");
    expect(xml).toContain("INV-TEST-1");
  });
  it("rejects ambiguous partial credit notes with mixed VAT rates", () => {
    expect(() => buildFiscalCreditNote({ creditNoteNumber: "CN-TEST-3", reversalIssueDate: "2026-11-24", originalInvoice: fixture, reason: "customer_refund", partialAmountMinor: 121 })).toThrow(/mixed VAT/);
  });
  it("allows an exact partial reversal for a uniform VAT rate", () => {
    const single = { ...fixture, lines: [fixture.lines[0]] };
    const credit = buildFiscalCreditNote({ creditNoteNumber: "CN-TEST-4", reversalIssueDate: "2026-11-24", originalInvoice: single, reason: "customer_refund", partialAmountMinor: 121 });
    expect(calculateFiscalTotals(credit).grossAmountMinor).toBe(121);
  });
  it("rejects unsafe dates, invalid line amounts and wrong credit note ordering", () => {
    expect(() => createInvoiceUbl({ ...fixture, issueDate: "2026-02-30" })).toThrow(FiscalValidationError);
    expect(() => createInvoiceUbl({ ...fixture, lines: [{ ...fixture.lines[0], unitNetAmountMinor: -1 }] })).toThrow(FiscalValidationError);
    expect(() => buildFiscalCreditNote({ creditNoteNumber: "CN-TEST-5", reversalIssueDate: "2026-11-22", originalInvoice: fixture, reason: "customer_refund" })).toThrow();
  });
});

describe("UBL validation branch matrix",()=>{
  it.each([
    {invoiceNumber:"!"},{issueDate:"2026-2-01"},{issueDate:"2026-99-99"},{currency:"USD"},{lines:[]},
    {lines:Array(101).fill(fixture.lines[0])},{lines:[{...fixture.lines[0],unitNetAmountMinor:0}]},
    {issuer:{...party,taxId:undefined}},{issuer:{...party,taxId:"?"}},{issuer:{...party,name:" "}},
    {issuer:{...party,address:{...party.address,countryCode:"123"}}},
    {customer:{...party,partyType:"individual",taxId:" "}},
    {issuer:{...party,registrationNumber:"x".repeat(65)}},{issuer:{...party,email:"x".repeat(255)}},
  ])("rejects invalid document boundary %#",patch=>{
    expect(()=>createInvoiceUbl({...fixture,...patch} as FiscalInvoiceInput)).toThrow(FiscalValidationError);
  });
  it.each([
    {quantity:NaN},{quantity:0},{quantity:1000001},{quantity:1.0001},{unitCode:"C 62"},
    {unitNetAmountMinor:1.5},{vatRateBasisPoints:-1},{vatRateBasisPoints:10001},{vatRateBasisPoints:1.5},
    {unitNetAmountMinor:Number.MAX_SAFE_INTEGER,quantity:2},{id:""},{description:"x".repeat(201)},
  ])("rejects invalid line boundary %#",patch=>{
    expect(()=>createInvoiceUbl({...fixture,lines:[{...fixture.lines[0],...patch}]})).toThrow(FiscalValidationError);
  });
  it("validates credit note references and renders zero VAT, optional IDs, escaped text and fractional quantity",()=>{
    const doc={...fixture,currency:"EUR" as const,issuer:{...party,registrationNumber:"J-TEST",email:"issuer@example.test"},customer:{...party,partyType:"individual" as const,taxId:undefined,name:"A < B > C \"D\" 'E'"},lines:[{...fixture.lines[0],quantity:1.125,vatRateBasisPoints:0}]};
    const xml=createInvoiceUbl(doc);
    expect(xml).toContain("1.125");expect(xml).toContain("Not subject to VAT");expect(xml).toContain("&lt;");expect(xml).toContain("&gt;");expect(xml).toContain("&quot;");expect(xml).toContain("&apos;");
    expect(xml).toContain("J-TEST");expect(xml).toContain("issuer@example.test");
    const note={...doc,originalInvoiceNumber:"INV-ORIGINAL",originalInvoiceDate:"2026-11-01"};
    expect(createCreditNoteUbl(note)).toContain("INV-ORIGINAL");
    for(const patch of [{originalInvoiceNumber:""},{originalInvoiceDate:""},{originalInvoiceNumber:"!"},{originalInvoiceDate:"invalid"}])
      expect(()=>createCreditNoteUbl({...note,...patch})).toThrow(FiscalValidationError);
  });
});

it("hashes exact raw artifact bytes",()=>{const xml=createInvoiceUbl(fixture);expect(sha256FiscalArtifactBytes(Buffer.from(xml))).toBe(sha256FiscalArtifact(xml));});

it("renders exact positive and zero-rate XML categories and individual identifiers in their proper sections",()=>{
  const customer={...party,partyType:"individual" as const,taxId:"SYNTHETIC-ID"};
  const xml=createInvoiceUbl({...fixture,customer,lines:[fixture.lines[0],{...fixture.lines[1],vatRateBasisPoints:0}]});
  const sections=(tag:string)=>Array.from(xml.matchAll(new RegExp("<cac:"+tag+">([\\s\\S]*?)</cac:"+tag+">","g")),m=>m[1]);
  for(const tag of ["TaxCategory","ClassifiedTaxCategory"]){
    const [standard,zero]=sections(tag);
    expect(standard).toContain("<cbc:ID>S</cbc:ID>");
    expect(standard).toContain("<cbc:Percent>21.00</cbc:Percent>");
    expect(standard).not.toContain("TaxExemptionReason");
    expect(zero).toContain("<cbc:ID>O</cbc:ID>");
    expect(zero).not.toContain("<cbc:Percent>");
    expect(zero).toContain("<cbc:TaxExemptionReason>Not subject to VAT</cbc:TaxExemptionReason>");
  }
  expect(sections("AccountingSupplierParty")[0]).not.toContain("<cac:PartyIdentification>");
  expect(sections("AccountingCustomerParty")[0]).toContain("<cac:PartyIdentification><cbc:ID>SYNTHETIC-ID</cbc:ID></cac:PartyIdentification>");
});
it("rejects each missing credit reference before reference parsing and rejects invalid quantity at its owning boundary",()=>{
  const note={...fixture,originalInvoiceNumber:"INV-ORIGINAL",originalInvoiceDate:"2026-11-01"};
  for(const patch of [{originalInvoiceNumber:""},{originalInvoiceDate:""}]){
    expect(()=>createCreditNoteUbl({...note,...patch})).toThrow("Credit note requires the original invoice number and date");
  }
  for(const quantity of [NaN,Infinity,0,-1,1000001]){
    expect(()=>createInvoiceUbl({...fixture,lines:[{...fixture.lines[0],quantity}]})).toThrow("Fiscal line quantity is invalid");
  }
});

describe("exact minor-unit arithmetic and overflow rejection",()=>{
  it("rounds fractional quantities exactly at half a minor unit",()=>{
    const doc={...fixture,lines:[{...fixture.lines[0],quantity:1.005,unitNetAmountMinor:100,vatRateBasisPoints:0}]};
    expect(calculateFiscalTotals(doc)).toEqual({netAmountMinor:101,vatAmountMinor:0,grossAmountMinor:101});
    expect(createInvoiceUbl(doc)).toContain('<cbc:PayableAmount currencyID="RON">1.01</cbc:PayableAmount>');
  });
  it("keeps large VAT amounts exact in totals and tax subtotals",()=>{
    const doc={...fixture,lines:[{...fixture.lines[0],quantity:1,unitNetAmountMinor:4000000000000069,vatRateBasisPoints:2100}]};
    expect(calculateFiscalTotals(doc)).toEqual({netAmountMinor:4000000000000069,vatAmountMinor:840000000000014,grossAmountMinor:4840000000000083});
    const xml=createInvoiceUbl(doc);
    // Derive the expected monetary XML from the synthetic minor-unit fixture, not an ID-like literal.
    const taxText = (840_000_000_000_014n / 100n).toString() + ".14";
    const taxElement = '<cbc:TaxAmount currencyID="RON">' + taxText + '</cbc:TaxAmount>';
    expect(xml.split(taxElement)).toHaveLength(3);
    expect(xml).toContain('<cbc:PayableAmount currencyID="RON">48400000000000.83</cbc:PayableAmount>');
  });
  it("rejects aggregate and tax-inclusive overflow even when each net line is individually safe",()=>{
    const line={...fixture.lines[0],quantity:1,unitNetAmountMinor:Number.MAX_SAFE_INTEGER,vatRateBasisPoints:0};
    const max={...fixture,lines:[line]};
    expect(calculateFiscalTotals(max).grossAmountMinor).toBe(Number.MAX_SAFE_INTEGER);
    expect(createInvoiceUbl(max)).toContain('<cbc:PayableAmount currencyID="RON">90071992547409.91</cbc:PayableAmount>');
    for(const lines of [[line,{...line,id:"2",unitNetAmountMinor:2}],[{...line,vatRateBasisPoints:2100}]]){
      const doc={...fixture,lines};
      expect(()=>calculateFiscalTotals(doc)).toThrow(FiscalValidationError);
      expect(()=>createInvoiceUbl(doc)).toThrow(FiscalValidationError);
      expect(()=>createCreditNoteUbl({...doc,originalInvoiceNumber:"INV-ORIGINAL",originalInvoiceDate:"2026-11-01"})).toThrow(FiscalValidationError);
    }
  });
  it("round-trips an exact large partial credit amount using the same integer policy",()=>{
    const original={...fixture,lines:[{...fixture.lines[0],quantity:1,unitNetAmountMinor:4000000000000069,vatRateBasisPoints:2100}]};
    const gross=4840000000000083;
    const note=buildFiscalCreditNote({creditNoteNumber:"CN-LARGE",reversalIssueDate:"2026-11-24",originalInvoice:original,reason:"customer_refund",partialAmountMinor:gross});
    expect(calculateFiscalTotals(note).grossAmountMinor).toBe(gross);
    expect(createCreditNoteUbl(note)).toContain('<cbc:PayableAmount currencyID="RON">48400000000000.83</cbc:PayableAmount>');
  });
});

describe("standalone monetary calculation runtime contract",()=>{
  it("rejects malformed economics in the standalone totals API, independently of XML validation",()=>{
    const line=fixture.lines[0];
    for(const patch of [{quantity:NaN},{quantity:Infinity},{quantity:0},{quantity:-1},{quantity:1000001},{quantity:1.0001},{unitNetAmountMinor:-1},{unitNetAmountMinor:1.5},{unitNetAmountMinor:Number.MAX_SAFE_INTEGER+1}]){
      expect(()=>calculateFiscalTotals({lines:[{...line,...patch}]})).toThrow("Invalid fiscal line economics");
    }
    for(const vatRateBasisPoints of [NaN,Infinity,-1,10001,1.5]){
      expect(()=>calculateFiscalTotals({lines:[{...line,vatRateBasisPoints}]})).toThrow("Fiscal line VAT rate is invalid");
    }
  });
  it("calculates the maximum allowed quantity and VAT and the minimum fractional quantity exactly",()=>{
    const line=fixture.lines[0];
    expect(calculateFiscalTotals({lines:[{...line,quantity:1000000,unitNetAmountMinor:1,vatRateBasisPoints:10000}]})).toEqual({netAmountMinor:1000000,vatAmountMinor:1000000,grossAmountMinor:2000000});
    expect(calculateFiscalTotals({lines:[{...line,quantity:0.001,unitNetAmountMinor:500,vatRateBasisPoints:0}]})).toEqual({netAmountMinor:1,vatAmountMinor:0,grossAmountMinor:1});
  });
});

describe("Python backport: UBL runtime data and calendar boundaries",()=>{
  it("rejects malformed types, invalid XML and sub-thousandth zero quantities",()=>{
    for(const patch of [{invoiceNumber:123},{invoiceNumber:"INV\n"},{issueDate:"0000-01-01"},{issuer:{...party,partyType:"other"}},{issuer:{...party,name:"bad\u0000text"}},{issuer:{...party,address:{...party.address,countryCode:"RO\n"}}}]){
      expect(()=>createInvoiceUbl({...fixture,...patch} as FiscalInvoiceInput)).toThrow(FiscalValidationError);
    }
    expect(()=>calculateFiscalTotals({lines:[{...fixture.lines[0],quantity:1e-14}]})).toThrow(FiscalValidationError);
    expect(()=>calculateFiscalTotals({lines:Array(101).fill(fixture.lines[0])})).toThrow(FiscalValidationError);
  });
  it("does not execute line accessors or accept sparse arrays",()=>{
    const getter=jest.fn(()=>1000);
    const line=Object.defineProperty({...fixture.lines[0]},"unitNetAmountMinor",{enumerable:true,get:getter});
    expect(()=>createInvoiceUbl({...fixture,lines:[line]})).toThrow(FiscalValidationError);
    expect(()=>calculateFiscalTotals({lines:Array(1)})).toThrow(FiscalValidationError);
    expect(getter).not.toHaveBeenCalled();
  });
});


describe("Independent VAT document admission and exact arithmetic boundaries",()=>{
  it("rejects proxied line batches before any reflective or indexed read",()=>{
    const trap=jest.fn(()=>{throw Error("unexpected trap");});
    const lines=new Proxy([...fixture.lines],{get:trap,ownKeys:trap,getOwnPropertyDescriptor:trap});
    expect(()=>createInvoiceUbl({...fixture,lines})).toThrow("Invalid fiscal document lines");
    expect(()=>calculateFiscalTotals({lines})).toThrow("Invalid fiscal document lines");
    expect(trap).not.toHaveBeenCalled();
  });
  it("rejects each country code, number and date independently at its owning boundary",()=>{
    for(const countryCode of [123,"R","ROMA","R0"]){
      expect(()=>createInvoiceUbl({...fixture,issuer:{...party,address:{...party.address,countryCode:countryCode as string}}})).toThrow("Issuer country code is invalid");
    }
    const coerce=jest.fn(()=>"INV-1");
    for(const invoiceNumber of [{toString:coerce},"","X".repeat(65),"-INV","INV!"]){
      expect(()=>createInvoiceUbl({...fixture,invoiceNumber:invoiceNumber as string})).toThrow("Fiscal document number is invalid");
    }
    expect(coerce).not.toHaveBeenCalled();
    for(const issueDate of [123,"2026-1-01","0000-01-01","2026/01/01"]){
      expect(()=>createInvoiceUbl({...fixture,issueDate:issueDate as string})).toThrow("Fiscal issue date is invalid");
    }
  });
  it("rejects independent malformed unit amounts and VAT before rendering XML",()=>{
    const line=fixture.lines[0];
    for(const unitNetAmountMinor of [1.5,-1,Number.MAX_SAFE_INTEGER+1]){
      expect(()=>createInvoiceUbl({...fixture,lines:[{...line,unitNetAmountMinor}]})).toThrow("Fiscal line amount must be a non-negative integer");
    }
    for(const vatRateBasisPoints of [1.5,-1,10001]){
      expect(()=>createInvoiceUbl({...fixture,lines:[{...line,vatRateBasisPoints}]})).toThrow("Fiscal line VAT rate is invalid");
    }
    for(const quantity of [NaN,0,-1,1000001]){
      expect(()=>calculateFiscalTotals({lines:[{...line,quantity}]})).toThrow("Invalid fiscal line economics");
    }
    expect(calculateFiscalTotals({lines:[{...line,quantity:1000000,unitNetAmountMinor:1,vatRateBasisPoints:10000}]})).toEqual({netAmountMinor:1000000,vatAmountMinor:1000000,grossAmountMinor:2000000});
  });
  it("rejects exotic reversal line batches and invalid independent reversal parameters",()=>{
    const trap=jest.fn(()=>{throw Error("unexpected trap");});
    const base={creditNoteNumber:"CN-TEST-9",reversalIssueDate:"2026-11-24",originalInvoice:fixture,reason:"customer_refund" as const};
    const lines=new Proxy([...fixture.lines],{get:trap,ownKeys:trap,getOwnPropertyDescriptor:trap});
    for(const raw of [lines,null,Array(101).fill(fixture.lines[0])]){
      expect(()=>buildFiscalCreditNote({...base,originalInvoice:{...fixture,lines:raw as typeof fixture.lines}})).toThrow("Invalid fiscal document lines");
    }
    expect(trap).not.toHaveBeenCalled();
    for(const reversalIssueDate of [123,"2026-1-01","0000-01-01","2026/01/01"]){
      expect(()=>buildFiscalCreditNote({...base,reversalIssueDate:reversalIssueDate as string})).toThrow("Reversal issue date must follow YYYY-MM-DD format");
    }
    for(const partialAmountMinor of [-1,0,1.5,Number.MAX_SAFE_INTEGER+1]){
      expect(()=>buildFiscalCreditNote({...base,partialAmountMinor})).toThrow("Partial refund amount must be a positive integer");
    }
  });
});
