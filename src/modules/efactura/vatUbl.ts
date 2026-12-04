/**
 * @file Independent, VAT-aware UBL 2.1 Invoice and CreditNote generator.
 * @remarks Only the explicitly modeled VAT categories are supported; verify generated
 * XML against the current RO CIUS-RO Schematron before submitting real documents.
 */
import { createHash } from "node:crypto";
import {types} from "node:util";
import {ownData} from "./decisionSnapshot";

/** Supported currency codes for the current UBL renderer. */
export type FiscalCurrency = "RON" | "EUR";
/** UBL document categories supported by the renderer. */
export type FiscalDocumentType = "invoice" | "credit_note";

/** Structured postal address fields for an invoice party. */
export type FiscalAddress = {
  readonly street: string;
  readonly number: string;
  readonly city: string;
  readonly countrySubentity: string;
  readonly countryCode: string;
};

/** Legal party, tax identifier and address used in UBL rendering. */
export type FiscalParty = {
  readonly partyType: "company" | "individual";
  readonly name: string;
  readonly taxId?: string;
  readonly registrationNumber?: string;
  readonly email?: string;
  readonly address: FiscalAddress;
};

/** Line quantity, unit price and VAT rate represented in integer minor units and basis points. */
export type FiscalLine = {
  readonly id: string;
  readonly description: string;
  readonly quantity: number;
  readonly unitCode: string;
  readonly unitNetAmountMinor: number;
  readonly vatRateBasisPoints: number;
};

/** Immutable invoice payload accepted by the VAT-aware UBL renderer. */
export type FiscalInvoiceInput = {
  readonly invoiceNumber: string;
  readonly issueDate: string;
  readonly currency: FiscalCurrency;
  readonly issuer: FiscalParty;
  readonly customer: FiscalParty;
  readonly lines: readonly FiscalLine[];
};

/** Credit note payload with an explicit original-invoice reference. */
export type FiscalCreditNoteInput = FiscalInvoiceInput & {
  readonly originalInvoiceNumber: string;
  readonly originalInvoiceDate: string;
};

/** Totals calculated in minor currency units. */
export type FiscalTotals = {
  readonly netAmountMinor: number;
  readonly vatAmountMinor: number;
  readonly grossAmountMinor: number;
};

/** Raised for unsupported or incomplete invoice inputs. */
export class FiscalValidationError extends Error {
  readonly name = "FiscalValidationError";

  constructor(message: string) {
    super(message);
  }
}

const customizationId =
  "urn:cen.eu:en16931:2017#compliant#urn:efactura.mfinante.ro:CIUS-RO:1.0.1";
const profileId = "urn:fdc:peppol.eu:2017:poacc:billing:01:1.0";
const namespaces = {
  invoice:
    'xmlns="urn:oasis:names:specification:ubl:schema:xsd:Invoice-2" xmlns:cac="urn:oasis:names:specification:ubl:schema:xsd:CommonAggregateComponents-2" xmlns:cbc="urn:oasis:names:specification:ubl:schema:xsd:CommonBasicComponents-2"',
  credit_note:
    'xmlns="urn:oasis:names:specification:ubl:schema:xsd:CreditNote-2" xmlns:cac="urn:oasis:names:specification:ubl:schema:xsd:CommonAggregateComponents-2" xmlns:cbc="urn:oasis:names:specification:ubl:schema:xsd:CommonBasicComponents-2"',
} as const;

function snapshotRecord(raw:unknown):Record<string,unknown>{
  const row=ownData(raw);
  if(!row)throw new FiscalValidationError("Invalid fiscal document record");
  return row;
}
function snapshotLines(raw:unknown):FiscalLine[]{
  if(!Array.isArray(raw)||types.isProxy(raw)||raw.length>100)throw new FiscalValidationError("Invalid fiscal document lines");
  const lines:FiscalLine[]=[];
  for(let i=0;i<raw.length;i++){
    const d=Object.getOwnPropertyDescriptor(raw,String(i));
    if(!d||!Object.hasOwn(d,"value"))throw new FiscalValidationError("Invalid fiscal line");
    lines.push(snapshotRecord(d.value) as unknown as FiscalLine);
  }
  return lines;
}
function snapshotParty(raw:unknown):FiscalParty{
  const party=snapshotRecord(raw);
  party.address=snapshotRecord(party.address);
  return party as unknown as FiscalParty;
}
// Internal helper: keep the original document detached during reversal rendering.
function snapshotInvoice<T extends FiscalInvoiceInput>(raw:T):T{
  const row=snapshotRecord(raw);
  row.issuer=snapshotParty(row.issuer);row.customer=snapshotParty(row.customer);
  row.lines=snapshotLines(row.lines);
  return row as unknown as T;
}

/** Validates and renders a VAT-aware UBL Invoice. The produced XML still requires official fiscal-schema validation. */
export function createInvoiceUbl(input: FiscalInvoiceInput): string {
  input=snapshotInvoice(input);
  validateFiscalInvoice(input);
  return renderDocument(input, "invoice");
}

/** Validates and renders a UBL CreditNote referring to its original Invoice. */
export function createCreditNoteUbl(input: FiscalCreditNoteInput): string {
  input=snapshotInvoice(input);
  validateFiscalInvoice(input);
  if (!input.originalInvoiceNumber || !input.originalInvoiceDate) {
    throw new FiscalValidationError(
      "Credit note requires the original invoice number and date",
    );
  }
  validateDocumentReference(
    input.originalInvoiceNumber,
    input.originalInvoiceDate,
  );
  return renderDocument(input, "credit_note");
}

/** Computes gross, VAT and net amounts from line items in integer minor units. */
export function calculateFiscalTotals(
  input: Pick<FiscalInvoiceInput, "lines">,
): FiscalTotals {
  return snapshotLines(snapshotRecord(input).lines).reduce<FiscalTotals>(
    (totals, line) => {
      const netAmountMinor = calculateLineNetAmount(line);
      const vatAmountMinor = calculateLineVatAmount(netAmountMinor, line.vatRateBasisPoints);
      return {
        netAmountMinor: safeMinor(BigInt(totals.netAmountMinor) + BigInt(netAmountMinor)),
        vatAmountMinor: safeMinor(BigInt(totals.vatAmountMinor) + BigInt(vatAmountMinor)),
        grossAmountMinor: safeMinor(BigInt(totals.grossAmountMinor) + BigInt(netAmountMinor) + BigInt(vatAmountMinor)),
      };
    },
    { netAmountMinor: 0, vatAmountMinor: 0, grossAmountMinor: 0 },
  );
}

/** Returns the SHA-256 digest of the exact UTF-8 XML string. */
export function sha256FiscalArtifact(xml: string): string {
  return createHash("sha256").update(xml, "utf8").digest("hex");
}

/** Returns the SHA-256 digest of the exact bytes of a fiscal artifact. */
export function sha256FiscalArtifactBytes(content: Uint8Array): string {
  return createHash("sha256").update(content).digest("hex");
}

function validateFiscalInvoice(input: FiscalInvoiceInput): void {
  validateDocumentNumber(input.invoiceNumber, "Fiscal document number");
  validateDate(input.issueDate, "Fiscal issue date");
  if (input.currency !== "RON" && input.currency !== "EUR") {
    throw new FiscalValidationError("Fiscal currency is unsupported");
  }
  validateParty(input.issuer, "Issuer");
  validateParty(input.customer, "Customer");
  if (input.lines.length < 1 || input.lines.length > 100) {
    throw new FiscalValidationError(
      "Fiscal document must contain 1 to 100 lines",
    );
  }
  for (const line of input.lines) validateLine(line);
  if (calculateFiscalTotals(input).grossAmountMinor <= 0) {
    throw new FiscalValidationError("Fiscal document total must be positive");
  }
}

function validateParty(party: FiscalParty, label: string): void {
  requireText(party.name, `${label} name`, 200);
  if(party.partyType!=="company"&&party.partyType!=="individual")throw new FiscalValidationError(`${label} party type is invalid`);
  if (party.partyType === "company" && !isValidPartyIdentifier(party.taxId)) {
    throw new FiscalValidationError(
      `${label} company tax ID is required and invalid`,
    );
  }
  if (party.partyType === "individual" && party.taxId !== undefined) {
    requireText(party.taxId, `${label} tax ID`, 32);
  }
  if (party.registrationNumber !== undefined) {
    requireText(party.registrationNumber, `${label} registration number`, 64);
  }
  if (party.email !== undefined)
    requireText(party.email, `${label} email`, 254);
  requireText(party.address.street, `${label} street`, 200);
  requireText(party.address.number, `${label} address number`, 32);
  requireText(party.address.city, `${label} city`, 120);
  requireText(party.address.countrySubentity, `${label} region`, 32);
  if (typeof party.address.countryCode!=="string"||party.address.countryCode.length<2||party.address.countryCode.length>3||/[^A-Za-z]/.test(party.address.countryCode)) {
    throw new FiscalValidationError(`${label} country code is invalid`);
  }
}

function validateLine(line: FiscalLine): void {
  requireText(line.id, "Fiscal line ID", 32);
  requireText(line.description, "Fiscal line description", 200);
  if (
    !Number.isFinite(line.quantity) ||
    line.quantity <= 0 ||
    line.quantity > 1_000_000
  ) {
    throw new FiscalValidationError("Fiscal line quantity is invalid");
  }
  if (
    Math.abs(line.quantity * 1000 - Math.round(line.quantity * 1000)) > 1e-9
  ) {
    throw new FiscalValidationError(
      "Fiscal line quantity supports at most three decimals",
    );
  }
  requireText(line.unitCode, "Fiscal line unit code", 10);
  if (/[^A-Za-z0-9-]/.test(line.unitCode)) {
    throw new FiscalValidationError("Fiscal line unit code is invalid");
  }
  if (
    !Number.isSafeInteger(line.unitNetAmountMinor) ||
    line.unitNetAmountMinor < 0
  ) {
    throw new FiscalValidationError(
      "Fiscal line amount must be a non-negative integer",
    );
  }
  if (
    !Number.isInteger(line.vatRateBasisPoints) ||
    line.vatRateBasisPoints < 0 ||
    line.vatRateBasisPoints > 10_000
  ) {
    throw new FiscalValidationError("Fiscal line VAT rate is invalid");
  }
}

function validateDocumentReference(number: string, date: string): void {
  validateDocumentNumber(number, "Original invoice number");
  validateDate(date, "Original invoice date");
}

function validateDocumentNumber(value: string, label: string): void {
  if (typeof value!=="string"||value.length<1||value.length>64||!/^[A-Za-z0-9]/.test(value)||/[^A-Za-z0-9._/-]/.test(value)) {
    throw new FiscalValidationError(`${label} is invalid`);
  }
}

function validateDate(value: string, label: string): void {
  if (typeof value!=="string"||value.length!==10||value.startsWith("0000")||!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new FiscalValidationError(`${label} is invalid`);
  }
  const date = new Date(`${value}T00:00:00.000Z`);
  if (
    Number.isNaN(date.getTime()) ||
    date.toISOString().slice(0, 10) !== value
  ) {
    throw new FiscalValidationError(`${label} is invalid`);
  }
}

function requireText(value: string, label: string, maxLength: number): void {
  if (typeof value!=="string"||value.trim() === "" || value.length > maxLength || /[\x00-\x08\x0b\x0c\x0e-\x1f\ud800-\udfff\ufffe\uffff]/u.test(value)) {
    throw new FiscalValidationError(`${label} is invalid`);
  }
}

function isValidPartyIdentifier(value: string | undefined): boolean {
  return typeof value==="string"&&value.trim().length>=2&&value.trim().length<=32&&!/[^A-Za-z0-9.-]/.test(value.trim());
}

function safeMinor(value: bigint): number {
  if (value < 0n || value > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new FiscalValidationError("Fiscal monetary total exceeds safe integer range");
  }
  return Number(value);
}

function calculateLineNetAmount(line: FiscalLine): number {
  const scaled = line.quantity * 1000;
  const quantityThousandths = Math.round(scaled);
  if (!Number.isFinite(line.quantity) || line.quantity <= 0 || line.quantity > 1_000_000 ||
      !Number.isSafeInteger(quantityThousandths) || quantityThousandths<1 || Math.abs(scaled - quantityThousandths) > 1e-9 ||
      !Number.isSafeInteger(line.unitNetAmountMinor) || line.unitNetAmountMinor < 0) {
    throw new FiscalValidationError("Invalid fiscal line economics");
  }
  return safeMinor((BigInt(line.unitNetAmountMinor) * BigInt(quantityThousandths) + 500n) / 1000n);
}

function calculateLineVatAmount(net: number, rate: number): number {
  if (!Number.isInteger(rate) || rate < 0 || rate > 10_000) {
    throw new FiscalValidationError("Fiscal line VAT rate is invalid");
  }
  return safeMinor((BigInt(net) * BigInt(rate) + 5000n) / 10000n);
}

function renderDocument(
  input: FiscalInvoiceInput | FiscalCreditNoteInput,
  documentType: FiscalDocumentType,
): string {
  const isCreditNote = documentType === "credit_note";
  const creditNote = isCreditNote
    ? (input as FiscalCreditNoteInput)
    : undefined;
  const totals = calculateFiscalTotals(input);
  const rootName = isCreditNote ? "CreditNote" : "Invoice";
  const lines = input.lines
    .map((line) => renderLine(line, input.currency, isCreditNote))
    .join("");
  const taxSubtotals = renderTaxSubtotals(input, totals);
  const reference = isCreditNote
    ? `<cac:BillingReference><cac:InvoiceDocumentReference><cbc:ID>${escapeXml(creditNote!.originalInvoiceNumber)}</cbc:ID><cbc:IssueDate>${escapeXml(creditNote!.originalInvoiceDate)}</cbc:IssueDate></cac:InvoiceDocumentReference></cac:BillingReference>`
    : "";

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<${rootName} ${namespaces[documentType]}>`,
    `<cbc:CustomizationID>${customizationId}</cbc:CustomizationID>`,
    `<cbc:ProfileID>${profileId}</cbc:ProfileID>`,
    `<cbc:ID>${escapeXml(input.invoiceNumber)}</cbc:ID>`,
    `<cbc:IssueDate>${escapeXml(input.issueDate)}</cbc:IssueDate>`,
    `<cbc:${isCreditNote ? "CreditNoteTypeCode" : "InvoiceTypeCode"}>${isCreditNote ? "381" : "380"}</cbc:${isCreditNote ? "CreditNoteTypeCode" : "InvoiceTypeCode"}>`,
    `<cbc:DocumentCurrencyCode>${input.currency}</cbc:DocumentCurrencyCode>`,
    reference,
    renderParty("cac:AccountingSupplierParty", input.issuer),
    renderParty("cac:AccountingCustomerParty", input.customer),
    `<cac:TaxTotal><cbc:TaxAmount currencyID="${input.currency}">${formatMoney(totals.vatAmountMinor)}</cbc:TaxAmount>${taxSubtotals}</cac:TaxTotal>`,
    `<cac:LegalMonetaryTotal><cbc:LineExtensionAmount currencyID="${input.currency}">${formatMoney(totals.netAmountMinor)}</cbc:LineExtensionAmount><cbc:TaxExclusiveAmount currencyID="${input.currency}">${formatMoney(totals.netAmountMinor)}</cbc:TaxExclusiveAmount><cbc:TaxInclusiveAmount currencyID="${input.currency}">${formatMoney(totals.grossAmountMinor)}</cbc:TaxInclusiveAmount><cbc:PayableAmount currencyID="${input.currency}">${formatMoney(totals.grossAmountMinor)}</cbc:PayableAmount></cac:LegalMonetaryTotal>`,
    lines,
    `</${rootName}>`,
  ].join("");
}

function renderParty(element: string, party: FiscalParty): string {
  const identifier =
    party.taxId === undefined
      ? ""
      : `<cac:PartyTaxScheme><cbc:CompanyID>${escapeXml(party.taxId)}</cbc:CompanyID><cac:TaxScheme><cbc:ID>VAT</cbc:ID></cac:TaxScheme></cac:PartyTaxScheme>`;
  const personalIdentifier =
    party.partyType === "individual" && party.taxId !== undefined
      ? `<cac:PartyIdentification><cbc:ID>${escapeXml(party.taxId)}</cbc:ID></cac:PartyIdentification>`
      : "";
  const legalIdentifier = party.registrationNumber ?? party.taxId;
  const legal =
    legalIdentifier === undefined
      ? ""
      : `<cac:PartyLegalEntity><cbc:RegistrationName>${escapeXml(party.name)}</cbc:RegistrationName><cbc:CompanyID>${escapeXml(legalIdentifier)}</cbc:CompanyID></cac:PartyLegalEntity>`;
  const contact =
    party.email === undefined
      ? ""
      : `<cac:Contact><cbc:ElectronicMail>${escapeXml(party.email)}</cbc:ElectronicMail></cac:Contact>`;

  return `<${element}><cac:Party><cac:PartyName><cbc:Name>${escapeXml(party.name)}</cbc:Name></cac:PartyName>${personalIdentifier}<cac:PostalAddress><cbc:StreetName>${escapeXml(`${party.address.street} ${party.address.number}`)}</cbc:StreetName><cbc:CityName>${escapeXml(party.address.city)}</cbc:CityName><cbc:CountrySubentity>${escapeXml(party.address.countrySubentity)}</cbc:CountrySubentity><cac:Country><cbc:IdentificationCode>${escapeXml(party.address.countryCode.toUpperCase())}</cbc:IdentificationCode></cac:Country></cac:PostalAddress>${identifier}${legal}${contact}</cac:Party></${element}>`;
}

function renderTaxSubtotals(
  input: FiscalInvoiceInput,
  totals: FiscalTotals,
): string {
  const byRate = new Map<number, { net: number; vat: number }>();
  for (const line of input.lines) {
    const net = calculateLineNetAmount(line);
    const current = byRate.get(line.vatRateBasisPoints) ?? { net: 0, vat: 0 };
    const vat = calculateLineVatAmount(net, line.vatRateBasisPoints);
    byRate.set(line.vatRateBasisPoints, {
      net: current.net + net,
      vat: current.vat + vat,
    });
  }
  return [...byRate.entries()]
    .map(([rate, amounts]) => {
      const category = rate > 0 ? "S" : "O";
      const exemption =
        category === "O"
          ? "<cbc:TaxExemptionReason>Not subject to VAT</cbc:TaxExemptionReason>"
          : "";
      return `<cac:TaxSubtotal><cbc:TaxableAmount currencyID="${input.currency}">${formatMoney(amounts.net)}</cbc:TaxableAmount><cbc:TaxAmount currencyID="${input.currency}">${formatMoney(amounts.vat)}</cbc:TaxAmount><cac:TaxCategory><cbc:ID>${category}</cbc:ID>${rate > 0 ? `<cbc:Percent>${(rate / 100).toFixed(2)}</cbc:Percent>` : ""}${exemption}<cac:TaxScheme><cbc:ID>VAT</cbc:ID></cac:TaxScheme></cac:TaxCategory></cac:TaxSubtotal>`;
    })
    .join("");
}

function renderLine(
  line: FiscalLine,
  currency: FiscalCurrency,
  isCreditNote: boolean,
): string {
  const net = calculateLineNetAmount(line);
  const category = line.vatRateBasisPoints > 0 ? "S" : "O";
  const exemption =
    category === "O"
      ? "<cbc:TaxExemptionReason>Not subject to VAT</cbc:TaxExemptionReason>"
      : "";
  const quantityElement = isCreditNote
    ? "CreditedQuantity"
    : "InvoicedQuantity";
  const lineElement = isCreditNote ? "CreditNoteLine" : "InvoiceLine";
  return `<cac:${lineElement}><cbc:ID>${escapeXml(line.id)}</cbc:ID><cbc:${quantityElement} unitCode="${escapeXml(line.unitCode)}">${formatQuantity(line.quantity)}</cbc:${quantityElement}><cbc:LineExtensionAmount currencyID="${currency}">${formatMoney(net)}</cbc:LineExtensionAmount><cac:Item><cbc:Name>${escapeXml(line.description)}</cbc:Name><cac:ClassifiedTaxCategory><cbc:ID>${category}</cbc:ID>${line.vatRateBasisPoints > 0 ? `<cbc:Percent>${(line.vatRateBasisPoints / 100).toFixed(2)}</cbc:Percent>` : ""}${exemption}<cac:TaxScheme><cbc:ID>VAT</cbc:ID></cac:TaxScheme></cac:ClassifiedTaxCategory></cac:Item><cac:Price><cbc:PriceAmount currencyID="${currency}">${formatMoney(line.unitNetAmountMinor)}</cbc:PriceAmount></cac:Price></cac:${lineElement}>`;
}

function formatMoney(minor: number): string {
  const amount = BigInt(minor);
  return (amount / 100n).toString() + "." + (amount % 100n).toString().padStart(2, "0");
}

function formatQuantity(quantity: number): string {
  return quantity.toFixed(3).replace(/0+$/, "").replace(/\.$/, "");
}

function escapeXml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}
