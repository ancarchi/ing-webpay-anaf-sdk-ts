/**
 * @file Synthetic regression tests for the public financial and fiscal SDK.
 * @remarks No real merchants, customers, bank credentials, or production services are used.
 */

import { validateFiscalParty, buildCiusXml, IncompleteFiscalDataError, type FiscalDocument } from "../../src/modules/efactura/cius";
import { syntheticCnp, invalidSyntheticCnp } from "../helpers/syntheticFiscalIds";


const SELLER = {
  name: "Example Seller SRL",
  taxId: "12345674",
  tradeRegister: "J12/345/2026",
  street: "Example Street 1",
  city: "Cluj-Napoca",
  county: "CJ",
  country: "RO",
};


const BUSINESS_BUYER = {
  name: "Example Buyer SRL",
  taxId: "87654329",
  street: "Sample Customer Street 2",
  city: "Sector 1",
  county: "B",
  country: "RO",
};


const INDIVIDUAL_BUYER = {
  name: "Example Individual",
  taxId: "0".repeat(13),
  street: "Nespecificat",
  city: "Nespecificat",
  county: "CJ",
  country: "RO",
};


function invoice(overrides: Partial<FiscalDocument> = {}): FiscalDocument {
  return {
    kind: "invoice",
    number: "INV-000001",
    issueDate: "2026-08-25",
    supplier: SELLER,
    client: BUSINESS_BUYER,
    lines: [{ name: "Monthly software service", quantity: 1, unitPrice: 199.99 }],
    currency: "RON",
    vatExemptionNote: "TVA neaplicabila, art. 310 Cod fiscal - regim special de scutire.",
    ...overrides,
  };
}

describe("CIUS-RO UBL Invoice", () => {
  it("Emits UBL XML with current CIUS-RO customization identifier", () => {
    const { xml, standard } = buildCiusXml(invoice());
    expect(standard).toBe("UBL");
    expect(xml).toContain("<?xml version=\"1.0\" encoding=\"UTF-8\"?>");
    expect(xml).toContain(
      "<cbc:CustomizationID>urn:cen.eu:en16931:2017#compliant#urn:efactura.mfinante.ro:CIUS-RO:1.0.1</cbc:CustomizationID>",
    );
    expect(xml).toContain("<cbc:InvoiceTypeCode>380</cbc:InvoiceTypeCode>");
  });

  it("Requires invoice payment due date", () => {

    const { xml } = buildCiusXml(invoice());
    expect(xml).toContain("<cbc:DueDate>2026-08-25</cbc:DueDate>");
  });

  it("Avoids inappropriate VAT rates in non-VAT issuer lines", () => {
    const { xml } = buildCiusXml(invoice());

    const linie = xml.slice(xml.indexOf("<cac:ClassifiedTaxCategory>"));
    expect(linie).toContain("<cbc:ID>O</cbc:ID>");
    expect(linie).not.toContain("<cbc:Percent>");
  });

  it("Emits non-VAT category and exemption reason in VAT breakdown", () => {
    const { xml } = buildCiusXml(invoice());
    expect(xml).toContain("<cbc:TaxExemptionReasonCode>VATEX-EU-O</cbc:TaxExemptionReasonCode>");
    expect(xml).toContain("<cbc:TaxAmount currencyID=\"RON\">0.00</cbc:TaxAmount>");
  });

  it("Writes applicable VAT exemption explanation into invoice note", () => {
    const { xml } = buildCiusXml(invoice());
    expect(xml).toContain("<cbc:Note>TVA neaplicabila, art. 310 Cod fiscal - regim special de scutire.</cbc:Note>");
  });

  it("Includes issuer tax identity even without VAT registration", () => {
    const { xml } = buildCiusXml(invoice());

    expect(xml).toContain("<cbc:CompanyID>12345674</cbc:CompanyID>");
    expect(xml).toContain("<cac:TaxScheme><cbc:ID>!</cbc:ID></cac:TaxScheme>");
  });

  it("Normalizes Bucharest borough as CIUS locality", () => {
    const { xml } = buildCiusXml(invoice());
    expect(xml).toContain("<cbc:CityName>SECTOR1</cbc:CityName>");
    expect(xml).toContain("<cbc:CountrySubentity>RO-B</cbc:CountrySubentity>");
    expect(xml).not.toContain("Sector 1");
  });

  it("Calculates invoice totals from source lines with decimal precision", () => {
    const { xml } = buildCiusXml(
      invoice({ lines: [{ name: "Sample digital service", quantity: 2, unitPrice: 24.99 }] }),
    );
    expect(xml).toContain("<cbc:PayableAmount currencyID=\"RON\">49.98</cbc:PayableAmount>");
    expect(xml).toContain("<cbc:LineExtensionAmount currencyID=\"RON\">49.98</cbc:LineExtensionAmount>");
    expect(xml).toContain("<cbc:InvoicedQuantity unitCode=\"C62\">2</cbc:InvoicedQuantity>");
  });
});

describe("CIUS-RO consumer invoice", () => {
  it("Supports consumer identity placeholder when legally appropriate", () => {
    const { xml, standard } = buildCiusXml(invoice({ client: INDIVIDUAL_BUYER }));
    expect(standard).toBe("UBL");
    expect(xml).toContain(`<cbc:CompanyID>${syntheticCnp("000000000000")}</cbc:CompanyID>`);
  });
});

describe("CIUS-RO CreditNote", () => {

  const creditNote = (overrides: Partial<FiscalDocument> = {}): FiscalDocument =>
    invoice({ kind: "credit_note", number: "INV-000003", reverse: { number: "INV-000001", issueDate: "2026-08-25" }, ...overrides });

  it("Creates a CreditNote document using the CN transport standard", () => {
    const { xml, standard } = buildCiusXml(creditNote());
    expect(standard).toBe("CN");
    expect(xml).toContain("<CreditNote xmlns=\"urn:oasis:names:specification:ubl:schema:xsd:CreditNote-2\"");
    expect(xml).toContain("<cbc:CreditNoteTypeCode>381</cbc:CreditNoteTypeCode>");
    expect(xml).not.toContain("<cbc:InvoiceTypeCode>");
    expect(xml).toContain("<cac:CreditNoteLine>");
    expect(xml).toContain("<cbc:CreditedQuantity unitCode=\"C62\">1</cbc:CreditedQuantity>");
  });

  it("References the original invoiced document", () => {
    const { xml } = buildCiusXml(creditNote());
    expect(xml).toContain("<cac:BillingReference>");
    expect(xml).toContain("<cbc:ID>INV-000001</cbc:ID>");
  });

  it("Uses positive UBL amounts for reversing a negative internal balance", () => {

    const { xml } = buildCiusXml(creditNote({ lines: [{ name: "Sample digital service", quantity: 1, unitPrice: -24.99 }] }));
    expect(xml).toContain("<cbc:PayableAmount currencyID=\"RON\">24.99</cbc:PayableAmount>");
    expect(xml).not.toContain("-24.99");
  });
});

describe("CIUS-RO rejection conditions", () => {
  it("Escapes special characters in XML text", () => {
    const { xml } = buildCiusXml(
      invoice({ client: { ...BUSINESS_BUYER, name: "Example & Co <SRL> \"Prim\"" } }),
    );
    expect(xml).toContain("Example &amp; Co &lt;SRL&gt; &quot;Prim&quot;");
    expect(xml).not.toContain("<SRL>");
  });

  it("Rejects an unrecognized Romanian county", () => {
    expect(() => buildCiusXml(invoice({ supplier: { ...SELLER, county: "Wallonia" } })))
      .toThrow(IncompleteFiscalDataError);
  });

  it("Rejects Bucharest addresses without a borough", () => {
    expect(() => buildCiusXml(invoice({ client: { ...BUSINESS_BUYER, city: "Bucuresti" } })))
      .toThrow(IncompleteFiscalDataError);
  });

  it("Rejects an invalid issuer CUI", () => {
    expect(() => buildCiusXml(invoice({ supplier: { ...SELLER, taxId: "[CUI — de completat]" } })))
      .toThrow(IncompleteFiscalDataError);
  });

  it("Rejects malformed company buyer CUI without blocking valid individual placeholder", () => {
    expect(() => buildCiusXml(invoice({ client: { ...BUSINESS_BUYER, taxId: "87654321" } })))
      .toThrow(IncompleteFiscalDataError);
    expect(() => buildCiusXml(invoice({ client: INDIVIDUAL_BUYER }))).not.toThrow();
  });

  it("Rejects invoices without any lines", () => {
    expect(() => buildCiusXml(invoice({ lines: [] }))).toThrow(IncompleteFiscalDataError);
  });
});

describe("CIUS-RO buyer personal identification", () => {

  const BUYER_WITH_CNP = {
    name: "Synthetic Test Buyer",
    taxId: syntheticCnp("190010141001"),
    street: "Fictional Test Street 12",
    city: "Cluj-Napoca",
    county: "CJ",
    country: "RO",
  };

  it("Emits the validated personal identifier in the intended UBL field", () => {
    const { xml } = buildCiusXml(invoice({ client: BUYER_WITH_CNP }));

    const bloc = xml.slice(xml.indexOf("<cac:AccountingCustomerParty>"));
    expect(bloc).toContain(`<cbc:CompanyID>${syntheticCnp("190010141001")}</cbc:CompanyID>`);
    expect(bloc).toContain("<cbc:RegistrationName>Synthetic Test Buyer</cbc:RegistrationName>");
  });

  it("Uses a synthetic complete test address", () => {
    const { xml } = buildCiusXml(invoice({ client: BUYER_WITH_CNP }));
    const bloc = xml.slice(xml.indexOf("<cac:AccountingCustomerParty>"));
    expect(bloc).toContain("<cbc:StreetName>Fictional Test Street 12</cbc:StreetName>");
    expect(bloc).toContain("<cbc:CityName>Cluj-Napoca</cbc:CityName>");
    expect(bloc).toContain("<cbc:CountrySubentity>RO-CJ</cbc:CountrySubentity>");

    expect(xml).not.toContain("Nespecificat");
  });

  it("Does not echo full fiscal IDs in validation errors", () => {

    try {
      buildCiusXml(invoice({ client: { ...BUYER_WITH_CNP, taxId: invalidSyntheticCnp("190010141001") } }));
      throw new Error("trebuia să arunce");
    } catch (e) {
      expect((e as Error).message).not.toContain(invalidSyntheticCnp("190010141001"));

      expect((e as Error).message).toMatch(/tax identifier/i);
    }
  });

  it("Rejects incorrect personal identifier checksum before XML generation", () => {


    expect(() => buildCiusXml(invoice({ client: { ...BUYER_WITH_CNP, taxId: invalidSyntheticCnp("190010141001") } })))
      .toThrow(IncompleteFiscalDataError);
  });

  it("Rejects a 13-digit identifier that is neither valid nor a B2C placeholder", () => {
    expect(() => buildCiusXml(invoice({ client: { ...BUYER_WITH_CNP, taxId: "9".repeat(13) } })))
      .toThrow(IncompleteFiscalDataError);
  });

  it("Does not confuse a personal tax ID with a business CUI", () => {


    const { xml } = buildCiusXml(invoice({ client: { ...BUYER_WITH_CNP, taxId: syntheticCnp("900010141001") } }));
    expect(xml).toContain(`<cbc:CompanyID>${syntheticCnp("900010141001")}</cbc:CompanyID>`);
  });
});

it("exposes party validation as a diagnostic without treating runtime exceptions as valid",()=>{
  expect(validateFiscalParty(SELLER,"supplier")).toBeNull();
  for(const patch of [{name:""},{street:""},{county:"bad"},{taxId:"1"}]){
    expect(validateFiscalParty({...SELLER,...patch},"supplier")).toEqual(expect.any(String));
  }
  expect(validateFiscalParty({...SELLER,name:null} as unknown as typeof SELLER,"supplier")).toEqual(expect.any(String));
});

describe("Python backport: exact CIUS arithmetic",()=>{
  it("adds rounded line amounts and preserves fractional unit prices",()=>{
    const {xml}=buildCiusXml(invoice({lines:Array.from({length:3},()=>({name:"Synthetic service",quantity:1,unitPrice:0.006}))}));
    expect(xml).toContain('<cbc:PayableAmount currencyID="RON">0.03</cbc:PayableAmount>');
    expect(xml.match(/<cbc:PriceAmount currencyID="RON">0\.006<\/cbc:PriceAmount>/g)).toHaveLength(3);
    expect(xml.match(/<cbc:LineExtensionAmount currencyID="RON">0\.01<\/cbc:LineExtensionAmount>/g)).toHaveLength(3);
  });
  it("rounds decimal ties and serializes scientific notation without exponent",()=>{
    const {xml}=buildCiusXml(invoice({lines:[{name:"A",quantity:3,unitPrice:0.006},{name:"B",quantity:1,unitPrice:1.005},{name:"C",quantity:1e-7,unitPrice:1e7}]}));
    expect(xml).toContain('<cbc:PayableAmount currencyID="RON">2.03</cbc:PayableAmount>');
    expect(xml).toContain('<cbc:InvoicedQuantity unitCode="C62">0.0000001</cbc:InvoicedQuantity>');
    expect(xml).toContain('<cbc:PriceAmount currencyID="RON">1.005</cbc:PriceAmount>');
  });
  it("rejects nonfinite, zero and negative invoice operands",()=>{
    for(const line of [{name:"A",quantity:0,unitPrice:1},{name:"A",quantity:-1,unitPrice:1},{name:"A",quantity:1,unitPrice:-1},{name:"A",quantity:1,unitPrice:Infinity},{name:"A",quantity:NaN,unitPrice:1}]){
      expect(()=>buildCiusXml(invoice({lines:[line]}))).toThrow(IncompleteFiscalDataError);
    }
  });
});

describe("Python backport: strict CIUS document admission",()=>{
  it("rejects invalid calendar dates, currencies and reversal references",()=>{
    for(const patch of [{issueDate:"2026-02-29"},{issueDate:"0000-01-01"},{dueDate:"2026-04-31"},{currency:"USD"},{number:""},{vatExemptionNote:""},{kind:"unknown"}]){
      expect(()=>buildCiusXml(invoice(patch as Partial<FiscalDocument>))).toThrow(IncompleteFiscalDataError);
    }
    for(const reverse of [{number:"INV-000001",issueDate:"2026-08-25"},{number:"other",issueDate:"2026-08-26"}])
      expect(()=>buildCiusXml(invoice({kind:"credit_note",reverse}))).toThrow(IncompleteFiscalDataError);
    expect(()=>buildCiusXml(invoice({issueDate:"2024-02-29"}))).not.toThrow();
  });
  it("rejects invalid XML characters, oversized records and non-company issuers",()=>{
    for(const patch of [{name:"A\u0000B"},{name:"A\ud800B"},{name:"x".repeat(201)},{country:"R0"},{taxId:"0".repeat(13)}]){
      expect(()=>buildCiusXml(invoice({supplier:{...SELLER,...patch}}))).toThrow(IncompleteFiscalDataError);
    }
    expect(()=>buildCiusXml(invoice({lines:Array.from({length:101},()=>({name:"A",quantity:1,unitPrice:1}))}))).toThrow(IncompleteFiscalDataError);
    expect(()=>buildCiusXml(invoice({lines:Array(1)}))).toThrow(IncompleteFiscalDataError);
    expect(buildCiusXml(invoice({client:{...BUSINESS_BUYER,name:"Synthetic \u{1f600}"}})).xml).toContain("Synthetic \u{1f600}");
  });
  it("rejects accessor and proxy records without executing untrusted getters",()=>{
    const getter=jest.fn(()=>1);
    const line=Object.defineProperty({name:"A",quantity:1,unitPrice:1},"unitPrice",{enumerable:true,get:getter});
    expect(()=>buildCiusXml(invoice({lines:[line]}))).toThrow(IncompleteFiscalDataError);
    const proxy=new Proxy(SELLER,{get:getter});
    expect(()=>buildCiusXml(invoice({supplier:proxy}))).toThrow(IncompleteFiscalDataError);
    expect(getter).not.toHaveBeenCalled();
  });
});


describe("Independent CIUS document and party admission",()=>{
  it("rejects malformed records at the fiscal record boundary",()=>{
    const doc=invoice(),trap=jest.fn(()=>{throw Error("unexpected trap");});
    for(const raw of [null,123,Object.assign([],{...doc}),new Proxy(doc,{ownKeys:trap})]){
      expect(()=>buildCiusXml(raw as FiscalDocument)).toThrow("Invalid fiscal record.");
    }
    for(const raw of [{...doc,[Symbol("foreign")]:true},Object.defineProperty({...doc},"number",{enumerable:false})]){
      expect(()=>buildCiusXml(raw)).toThrow("Invalid fiscal record field.");
    }
    expect(trap).not.toHaveBeenCalled();
    expect(buildCiusXml(Object.assign(Object.create(null),doc))).toEqual(buildCiusXml(doc));
  });
  it("rejects independent malformed dates before coercion and serialization",()=>{
    const toString=jest.fn(()=>"2026-08-25");
    for(const issueDate of [{toString},"2026-8-25","2026/08/25","2026-08-25T00:00:00Z"]){
      expect(()=>buildCiusXml(invoice({issueDate:issueDate as string}))).toThrow("Invalid fiscal document date.");
    }
    expect(toString).not.toHaveBeenCalled();
    expect(()=>buildCiusXml(invoice({kind:"credit_note"}))).toThrow("Invalid fiscal record.");
    expect(()=>buildCiusXml(invoice({reverse:{number:"other",issueDate:"invalid"}}))).toThrow("Invalid fiscal document date.");
  });
  it("preserves EUR, default country and legal registration fallback in exact XML fields",()=>{
    const {tradeRegister:_registration,...seller}=SELLER;
    const {xml,standard}=buildCiusXml(invoice({currency:"EUR",supplier:{...seller,country:""},client:{...BUSINESS_BUYER,country:""}}));
    expect(standard).toBe("UBL");
    expect(xml).toContain("<cbc:DocumentCurrencyCode>EUR</cbc:DocumentCurrencyCode>");
    expect(xml).toContain('<cbc:PayableAmount currencyID="EUR">199.99</cbc:PayableAmount>');
    expect(xml.match(/<cbc:IdentificationCode>RO<\/cbc:IdentificationCode>/g)).toHaveLength(2);
    const supplierXml=xml.slice(xml.indexOf("<cac:AccountingSupplierParty>"),xml.indexOf("</cac:AccountingSupplierParty>"));
    expect(supplierXml).toContain("<cac:PartyLegalEntity><cbc:RegistrationName>Example Seller SRL</cbc:RegistrationName><cbc:CompanyID>12345674</cbc:CompanyID>");
  });
  it("rejects proxied line batches before any row inspection",()=>{
    const trap=jest.fn(()=>{throw Error("unexpected trap");});
    const lines=new Proxy(invoice().lines,{get:trap,ownKeys:trap});
    expect(()=>buildCiusXml(invoice({lines}))).toThrow("Invoice must contain 1 to 100 lines.");
    expect(trap).not.toHaveBeenCalled();
  });
  it("rejects nonnumeric price and quantity at the independent line boundary",()=>{
    const line=invoice().lines[0];
    for(const patch of [{quantity:"1"},{unitPrice:"199.99"},{quantity:null},{unitPrice:null},{quantity:0},{unitPrice:-1}]){
      expect(()=>buildCiusXml(invoice({lines:[{...line,...patch} as typeof line]}))).toThrow("Invalid fiscal quantity or price.");
    }
  });
});
