/**
 * @file Public ANAF e-Factura SDK module.
 * @remarks Keep provider credentials and customer records out of source control.
 * Bank or fiscal transport timeouts are indeterminate outcomes that require reconciliation.
 */

const CUSTOMIZATION_ID = "urn:cen.eu:en16931:2017#compliant#urn:efactura.mfinante.ro:CIUS-RO:1.0.1";

const UNIT_CODE_EACH = "C62";

const VAT_EXEMPTION_REASON = "VATEX-EU-O";

const VAT_CATEGORY = "O";

import { types } from "node:util";
import { INDIVIDUAL_PLACEHOLDER_ID, isoCountyCode, ciusCityName, normalizeCnp, normalizeCui } from "./fiscalIdentity";

/**
 * Legal and postal details of an invoicing party.
 */
export interface FiscalParty {

  name: string;

  taxId: string;

  tradeRegister?: string;

  street: string;

  city: string;

  county: string;

  country: string;
}

/**
 * A line item in a UBL Invoice or CreditNote.
 */
export interface FiscalLine {

  name: string;

  quantity: number;

  unitPrice: number;
}

/**
 * Input contract for generating an Invoice or CreditNote in the supported CIUS-RO profile.
 */
export interface FiscalDocument {

  kind: "invoice" | "credit_note";

  number: string;

  issueDate: string;

  dueDate?: string;

  reverse?: { number: string; issueDate: string };

  supplier: FiscalParty;

  client: FiscalParty;

  lines: FiscalLine[];

  currency: string;

  vatExemptionNote: string;
}

/**
 * Indicates that a required fiscal identifier or invoice field is invalid or missing.
 */
export class IncompleteFiscalDataError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "IncompleteFiscalDataError";
  }
}

function escapeXml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function element(name: string, text: string | number): string {
  return `<${name}>${escapeXml(String(text))}</${name}>`;
}

// Parse the shortest decimal representation of each Number; never multiply
// currency operands as binary floating-point or round the aggregate twice.
const MAX_MINOR = 10n ** 23n;
function decimalParts(value: number): { coefficient: bigint; scale: number } {
  if (typeof value !== "number" || !Number.isFinite(value) || Math.abs(value) >= 1e21) {
    throw new IncompleteFiscalDataError("Invalid fiscal quantity or price.");
  }
  const [mantissa, exponent = "0"] = Math.abs(value).toString().split("e");
  const [whole, fraction = ""] = mantissa.split(".");
  return { coefficient: BigInt(whole + fraction), scale: fraction.length - Number(exponent) };
}
function decimalText(value: number): string {
  const {coefficient, scale} = decimalParts(value);
  if (coefficient === 0n) return "0";
  const digits = coefficient.toString();
  if (scale <= 0) return digits + "0".repeat(-scale);
  const padded = digits.padStart(scale + 1, "0");
  return (padded.slice(0, -scale) + "." + padded.slice(-scale)).replace(/0+$/, "").replace(/\.$/, "");
}
function priceText(value: number): string {
  const [whole, fraction = ""] = decimalText(value).split(".");
  return whole + "." + fraction.padEnd(2, "0");
}
function lineMinor(quantity: number, price: number): bigint {
  const q = decimalParts(quantity), p = decimalParts(price);
  const coefficient = q.coefficient * p.coefficient;
  const scale = q.scale + p.scale - 2;
  const divisor = scale > 0 ? 10n ** BigInt(scale) : 1n;
  const scaled = scale > 0 ? coefficient : coefficient * 10n ** BigInt(-scale);
  if (scaled >= MAX_MINOR * divisor) throw new IncompleteFiscalDataError("Invalid monetary value.");
  return (scaled + divisor / 2n) / divisor;
}
function moneyElement(name: string, minor: bigint, currency: string): string {
  return `<${name} currencyID="${escapeXml(currency)}">${minor / 100n}.${(minor % 100n).toString().padStart(2, "0")}</${name}>`;
}

function record(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw) || types.isProxy(raw))
    throw new IncompleteFiscalDataError("Invalid fiscal record.");
  const proto = Object.getPrototypeOf(raw);
  if (proto !== Object.prototype && proto !== null) throw new IncompleteFiscalDataError("Invalid fiscal record.");
  const descriptors = Object.getOwnPropertyDescriptors(raw);
  return Object.fromEntries(Reflect.ownKeys(descriptors).map(key => {
    if (typeof key !== "string" || !descriptors[key].enumerable || !Object.hasOwn(descriptors[key], "value"))
      throw new IncompleteFiscalDataError("Invalid fiscal record field.");
    return [key, descriptors[key].value];
  }));
}
function text(value: unknown, limit: number, empty = false): asserts value is string {
  if (typeof value !== "string" || Array.from(value).length > limit || (!empty && !value.trim()) ||
      /[\x00-\x08\x0b\x0c\x0e-\x1f\ud800-\udfff\ufffe\uffff]/u.test(value))
    throw new IncompleteFiscalDataError("Invalid fiscal document text.");
}
function calendarDate(value: unknown): asserts value is string {
  if (typeof value !== "string" || value.length !== 10 || !/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(value) || value.startsWith("0000"))
    throw new IncompleteFiscalDataError("Invalid fiscal document date.");
  const instant = new Date(value + "T00:00:00Z");
  if (!Number.isFinite(instant.getTime()) || instant.toISOString().slice(0,10) !== value)
    throw new IncompleteFiscalDataError("Invalid fiscal document date.");
}
function partySnapshot(value: unknown): FiscalParty {
  const p = record(value);
  text(p.name,200); text(p.street,255); text(p.city,128); text(p.county,128);
  text(p.taxId,64); text(p.country,3,true);
  if (p.country && (p.country.length<2 || /[^A-Za-z]/.test(p.country))) throw new IncompleteFiscalDataError("Invalid fiscal country.");
  if (Object.hasOwn(p,"tradeRegister")) text(p.tradeRegister,64,true);
  return p as unknown as FiscalParty;
}
function documentSnapshot(value: unknown): FiscalDocument {
  const doc = record(value);
  if (doc.kind !== "invoice" && doc.kind !== "credit_note") throw new IncompleteFiscalDataError("Invalid fiscal document kind.");
  if (doc.currency !== "RON" && doc.currency !== "EUR") throw new IncompleteFiscalDataError("Invalid fiscal currency.");
  text(doc.number,64); calendarDate(doc.issueDate); text(doc.vatExemptionNote,2000);
  if (Object.hasOwn(doc,"dueDate")) calendarDate(doc.dueDate);
  if (doc.kind === "credit_note" || doc.reverse != null) {
    const ref = record(doc.reverse);
    text(ref.number,64); calendarDate(ref.issueDate);
    if (doc.kind === "credit_note" && (ref.number === doc.number || ref.issueDate > doc.issueDate))
      throw new IncompleteFiscalDataError("Invalid original invoice reference.");
    doc.reverse = ref;
  }
  doc.supplier = partySnapshot(doc.supplier);
  doc.client = partySnapshot(doc.client);
  const rows = doc.lines;
  if (!Array.isArray(rows) || types.isProxy(rows) || rows.length < 1 || rows.length > 100)
    throw new IncompleteFiscalDataError("Invoice must contain 1 to 100 lines.");
  const lines: FiscalLine[] = [];
  for (let i=0;i<rows.length;i++) {
    const entry = Object.getOwnPropertyDescriptor(rows,String(i));
    if (!entry || !Object.hasOwn(entry,"value")) throw new IncompleteFiscalDataError("Invalid fiscal line.");
    const line = record(entry.value);
    text(line.name,200);
    if (typeof line.quantity !== "number" || typeof line.unitPrice !== "number" ||
        line.quantity <= 0 || (doc.kind === "invoice" && line.unitPrice < 0))
      throw new IncompleteFiscalDataError("Invalid fiscal quantity or price.");
    decimalParts(line.quantity); decimalParts(line.unitPrice);
    lines.push({name:line.name,quantity:line.quantity,unitPrice:line.unitPrice});
  }
  doc.lines = lines;
  return doc as unknown as FiscalDocument;
}

function party(p: FiscalParty, role: string): { county: string; city: string; code: string } {

  if (!p.name.trim()) throw new IncompleteFiscalDataError(`${role}: legal name is missing.`);

  if (!p.street.trim()) throw new IncompleteFiscalDataError(`${role}: postal street address is missing.`);

  const county = isoCountyCode(p.county);
  if (!county) throw new IncompleteFiscalDataError(`${role}: unrecognized county.`);

  const city = ciusCityName(p.city, county);
  if (!city) {
    throw new IncompleteFiscalDataError(
      `${role}: city does not match the county. Bucharest requires SECTOR1 through SECTOR6.`,
    );
  }

  const raw = p.taxId.trim();
  const code = raw === INDIVIDUAL_PLACEHOLDER_ID
    ? INDIVIDUAL_PLACEHOLDER_ID
    : raw.length === 13
      ? normalizeCnp(raw)
      : normalizeCui(raw);

  if (!code) {
    throw new IncompleteFiscalDataError(`${role}: invalid tax identifier (${raw.length} characters).`);
  }

  return { county, city, code };
}

/**
 * Validates the fiscal and address details of one invoicing party.
 * @returns A verified or normalized value, or a typed outcome to be handled by the caller.
 */
export function validateFiscalParty(p: FiscalParty, role: string): string | null {
  try {
    party(partySnapshot(p), role);

    return null;
  } catch (e) {

    if (e instanceof IncompleteFiscalDataError) return e.message;
    throw e;
  }
}

function address(p: FiscalParty, county: string, city: string): string {
  return [
    "<cac:PostalAddress>",
    element("cbc:StreetName", p.street.trim()),
    element("cbc:CityName", city),
    element("cbc:CountrySubentity", county),
    `<cac:Country>${element("cbc:IdentificationCode", p.country || "RO")}</cac:Country>`,
    "</cac:PostalAddress>",
  ].join("");
}

function supplier(p: FiscalParty, county: string, city: string, code: string): string {
  return [
    "<cac:AccountingSupplierParty><cac:Party>",
    address(p, county, city),
    `<cac:PartyTaxScheme>${element("cbc:CompanyID", code)}<cac:TaxScheme><cbc:ID>!</cbc:ID></cac:TaxScheme></cac:PartyTaxScheme>`,
    "<cac:PartyLegalEntity>",
    element("cbc:RegistrationName", p.name.trim()),
    element("cbc:CompanyID", p.tradeRegister?.trim() || code),
    "</cac:PartyLegalEntity>",
    "</cac:Party></cac:AccountingSupplierParty>",
  ].join("");
}

function client(p: FiscalParty, county: string, city: string, code: string): string {
  return [
    "<cac:AccountingCustomerParty><cac:Party>",
    address(p, county, city),
    "<cac:PartyLegalEntity>",
    element("cbc:RegistrationName", p.name.trim()),
    element("cbc:CompanyID", code),
    "</cac:PartyLegalEntity>",
    "</cac:Party></cac:AccountingCustomerParty>",
  ].join("");
}

function renderTaxTotals(net: bigint, currency: string): string {
  return [
    "<cac:TaxTotal>",
    moneyElement("cbc:TaxAmount", 0n, currency),
    "<cac:TaxSubtotal>",
    moneyElement("cbc:TaxableAmount", net, currency),
    moneyElement("cbc:TaxAmount", 0n, currency),
    "<cac:TaxCategory>",
    element("cbc:ID", VAT_CATEGORY),
    "<cbc:Percent>0.00</cbc:Percent>",
    element("cbc:TaxExemptionReasonCode", VAT_EXEMPTION_REASON),
    "<cac:TaxScheme><cbc:ID>VAT</cbc:ID></cac:TaxScheme>",
    "</cac:TaxCategory>",
    "</cac:TaxSubtotal>",
    "</cac:TaxTotal>",
    "<cac:LegalMonetaryTotal>",
    moneyElement("cbc:LineExtensionAmount", net, currency),
    moneyElement("cbc:TaxExclusiveAmount", net, currency),
    moneyElement("cbc:TaxInclusiveAmount", net, currency),
    moneyElement("cbc:PayableAmount", net, currency),
    "</cac:LegalMonetaryTotal>",
  ].join("");
}

function renderInvoiceLine(l: FiscalLine, index: number, currency: string, creditNote: boolean): string {

  const value = lineMinor(l.quantity, l.unitPrice);
  return [
    creditNote ? "<cac:CreditNoteLine>" : "<cac:InvoiceLine>",
    element("cbc:ID", index + 1),
    `<${creditNote ? "cbc:CreditedQuantity" : "cbc:InvoicedQuantity"} unitCode="${UNIT_CODE_EACH}">${decimalText(l.quantity)}</${creditNote ? "cbc:CreditedQuantity" : "cbc:InvoicedQuantity"}>`,
    moneyElement("cbc:LineExtensionAmount", value, currency),
    "<cac:Item>",
    element("cbc:Name", l.name),

    `<cac:ClassifiedTaxCategory>${element("cbc:ID", VAT_CATEGORY)}<cac:TaxScheme><cbc:ID>VAT</cbc:ID></cac:TaxScheme></cac:ClassifiedTaxCategory>`,
    "</cac:Item>",
    `<cac:Price><cbc:PriceAmount currencyID="${escapeXml(currency)}">${priceText(l.unitPrice)}</cbc:PriceAmount></cac:Price>`,
    creditNote ? "</cac:CreditNoteLine>" : "</cac:InvoiceLine>",
  ].join("");
}

/**
 * Generates Invoice or CreditNote UBL 2.1 XML for non-VAT issuers. Validate with the current official ANAF rules.
 * @returns A verified or normalized value, or a typed outcome to be handled by the caller.
 */
export function buildCiusXml(doc: FiscalDocument): { xml: string; standard: "UBL" | "CN" } {

  doc = documentSnapshot(doc);

  const creditNote = doc.kind === "credit_note";

  if (creditNote && !doc.reverse) throw new IncompleteFiscalDataError("Credit note must reference the original invoice.");

  const f = party(doc.supplier, "Seller");
  const c = party(doc.client, "Buyer");
  if (!normalizeCui(f.code)) throw new IncompleteFiscalDataError("Seller requires a valid company tax identifier.");

  if (doc.currency !== "RON" && doc.currency !== "EUR") throw new IncompleteFiscalDataError("Invalid fiscal currency.");
  if (doc.kind !== "invoice" && doc.kind !== "credit_note") throw new IncompleteFiscalDataError("Invalid fiscal document kind.");
  const net = doc.lines.reduce((sum, l) => {
    if (typeof l.quantity !== "number" || l.quantity <= 0 || (!creditNote && l.unitPrice < 0))
      throw new IncompleteFiscalDataError("Invalid fiscal quantity or price.");
    return sum + lineMinor(l.quantity, l.unitPrice);
  }, 0n);
  if (net >= MAX_MINOR) throw new IncompleteFiscalDataError("Invalid monetary total.");

  const root = creditNote ? "CreditNote" : "Invoice";

  const ns = creditNote
    ? "urn:oasis:names:specification:ubl:schema:xsd:CreditNote-2"
    : "urn:oasis:names:specification:ubl:schema:xsd:Invoice-2";

  const body = [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<${root} xmlns="${ns}" xmlns:cac="urn:oasis:names:specification:ubl:schema:xsd:CommonAggregateComponents-2" xmlns:cbc="urn:oasis:names:specification:ubl:schema:xsd:CommonBasicComponents-2">`,
    element("cbc:CustomizationID", CUSTOMIZATION_ID),
    element("cbc:ID", doc.number),
    element("cbc:IssueDate", doc.issueDate),

    creditNote ? "" : element("cbc:DueDate", doc.dueDate ?? doc.issueDate),
    creditNote ? element("cbc:CreditNoteTypeCode", "381") : element("cbc:InvoiceTypeCode", "380"),
    element("cbc:Note", doc.vatExemptionNote),
    element("cbc:DocumentCurrencyCode", doc.currency),
    doc.reverse
      ? `<cac:BillingReference><cac:InvoiceDocumentReference>${element("cbc:ID", doc.reverse.number)}${element("cbc:IssueDate", doc.reverse.issueDate)}</cac:InvoiceDocumentReference></cac:BillingReference>`
      : "",
    supplier(doc.supplier, f.county, f.city, f.code),
    client(doc.client, c.county, c.city, c.code),
    renderTaxTotals(net, doc.currency),
    ...doc.lines.map((l, i) => renderInvoiceLine(l, i, doc.currency, creditNote)),
    `</${root}>`,
  ].join("");

  return { xml: body, standard: creditNote ? "CN" : "UBL" };
}
