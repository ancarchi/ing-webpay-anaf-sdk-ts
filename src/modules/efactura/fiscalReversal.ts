/**
 * @file Full and partial fiscal credit-note construction.
 * @remarks Mixed-VAT-rate partial reversals require an explicit allocation; the
 * helper refuses such requests instead of inventing a taxable base.
 */
import {
  calculateFiscalTotals,
  createInvoiceUbl,
  createCreditNoteUbl,
  sha256FiscalArtifact,
  FiscalValidationError,
  type FiscalCreditNoteInput,
  type FiscalInvoiceInput,
  type FiscalLine,
} from "./vatUbl";
import { normalizeCui } from "./fiscalIdentity";
import {ownData} from "./decisionSnapshot";
import {types} from "node:util";

/** Public immutable reversal contract. */
export type FiscalReversalReason =
  | "customer_refund"
  | "chargeback_dispute"
  | "billing_error"
  | "service_cancellation"
  | "goodwill";

/** Public immutable reversal contract. */
export interface FiscalReversalInput {
  readonly creditNoteNumber: string;
  readonly reversalIssueDate: string;
  readonly originalInvoice: FiscalInvoiceInput;
  readonly reason: FiscalReversalReason;
  readonly reasonDetails?: string | undefined;
  readonly partialAmountMinor?: number | undefined;
}

function snapshotReversal<T extends FiscalReversalInput>(input:T):T{
  const read=(raw:unknown)=>{const row=ownData(raw);if(!row)throw new FiscalValidationError("Invalid fiscal reversal record");return row;};
  const row=read(input),original=read(row.originalInvoice);
  for(const key of ["issuer","customer"]){const party=read(original[key]);party.address=read(party.address);original[key]=party;}
  const rows=original.lines;
  if(!Array.isArray(rows)||types.isProxy(rows)||rows.length>100)throw new FiscalValidationError("Invalid fiscal document lines");
  const lines=[];
  for(let i=0;i<rows.length;i++){
    const d=Object.getOwnPropertyDescriptor(rows,String(i));
    if(!d||!Object.hasOwn(d,"value"))throw new FiscalValidationError("Invalid fiscal line");
    lines.push(read(d.value));
  }
  original.lines=lines;row.originalInvoice=original;
  return row as unknown as T;
}
/** Validates original-invoice linkage, monetary amount and document dates. */
export function validateFiscalReversal(input: FiscalReversalInput): void {
  input=snapshotReversal(input);
  createInvoiceUbl(input.originalInvoice);
  if (typeof input.creditNoteNumber!=="string" || input.creditNoteNumber.trim() === "") {
    throw new FiscalValidationError("Credit note number is required");
  }

  if (
    input.creditNoteNumber.trim() === input.originalInvoice.invoiceNumber.trim()
  ) {
    throw new FiscalValidationError(
      "Credit note number must be distinct from original invoice number",
    );
  }

  if (typeof input.reversalIssueDate!=="string"||input.reversalIssueDate.length!==10||input.reversalIssueDate.startsWith("0000")||!/^\d{4}-\d{2}-\d{2}$/.test(input.reversalIssueDate)) {
    throw new FiscalValidationError(
      "Reversal issue date must follow YYYY-MM-DD format",
    );
  }

  const date=new Date(input.reversalIssueDate+"T00:00:00Z");
  if(!Number.isFinite(date.getTime())||date.toISOString().slice(0,10)!==input.reversalIssueDate)throw new FiscalValidationError("Invalid reversal date");
  if(!["customer_refund","chargeback_dispute","billing_error","service_cancellation","goodwill"].includes(input.reason))throw new FiscalValidationError("Invalid fiscal reversal reason");
  if (input.reversalIssueDate < input.originalInvoice.issueDate) {
    throw new FiscalValidationError(
      "Reversal issue date cannot precede original invoice issue date",
    );
  }

  if (input.partialAmountMinor !== undefined) {
    if (
      !Number.isSafeInteger(input.partialAmountMinor) ||
      input.partialAmountMinor <= 0
    ) {
      throw new FiscalValidationError(
        "Partial refund amount must be a positive integer",
      );
    }

    const originalTotals = calculateFiscalTotals(input.originalInvoice);
    if (input.partialAmountMinor > originalTotals.grossAmountMinor) {
      throw new FiscalValidationError(
        "Partial refund amount exceeds original invoice gross total",
      );
    }
  }
}

/** Builds a credit-note draft and binds it to the original document. */
export function buildFiscalCreditNote(
  input: FiscalReversalInput,
): FiscalCreditNoteInput {
  input=snapshotReversal(input);
  validateFiscalReversal(input);

  let lines: readonly FiscalLine[];

  if (input.partialAmountMinor !== undefined) {
    // Allocation across multiple VAT rates cannot be inferred from one gross amount.
    const vatRates = new Set(input.originalInvoice.lines.map(line => line.vatRateBasisPoints));
    if (vatRates.size !== 1) throw new FiscalValidationError("A partial credit note with mixed VAT rates requires explicit line allocation");
    const primaryLine = input.originalInvoice.lines[0];
    const vatRate = primaryLine ? primaryLine.vatRateBasisPoints : 0;
    const gross = BigInt(input.partialAmountMinor);
    const divisor = 10000n + BigInt(vatRate);
    const net = (gross * 10000n + divisor / 2n) / divisor;
    const netMinor = Number(net);

    const actualGross = net + (net * BigInt(vatRate) + 5000n) / 10000n;
    if (actualGross !== gross) throw new FiscalValidationError("Partial gross amount cannot be represented exactly with the VAT rate and minor units");
    lines = [
      {
        id: "1",
        description: `Partial reversal / credit note for ${input.originalInvoice.invoiceNumber} (${input.reason})`,
        quantity: 1,
        unitCode: "EA",
        unitNetAmountMinor: netMinor,
        vatRateBasisPoints: vatRate,
      },
    ];
  } else {
    lines = input.originalInvoice.lines.map((line, idx) => ({
      ...line,
      id: String(idx + 1),
      description: `Credit note: ${line.description}`,
    }));
  }

  return {
    invoiceNumber: input.creditNoteNumber.trim(),
    issueDate: input.reversalIssueDate.trim(),
    currency: input.originalInvoice.currency,
    issuer: input.originalInvoice.issuer,
    customer: input.originalInvoice.customer,
    lines,
    originalInvoiceNumber: input.originalInvoice.invoiceNumber.trim(),
    originalInvoiceDate: input.originalInvoice.issueDate.trim(),
  };
}

/** Exact fiscal reservation identity; no bank refund or ANAF submission is implied. */
export type FiscalCreditReservation = Readonly<{
  accountScope: string;
  issuerCui: string;
  originalDocumentId: string;
  originalXmlSha256: string;
  originalInvoiceNumber: string;
  originalInvoiceDate: string;
  originalGrossMinor: number;
  creditNoteNumber: string;
  creditXmlSha256: string;
  creditGrossMinor: number;
  currency: "RON" | "EUR";
}>;

/** Atomically match the authoritative original invoice (including its snapshot-derived XML
 * digest and gross), enforce unique issuer/document number and count ALL issued and outstanding
 * reservations against that original. Never free an uncertain reservation on expiry.
 * Exact replay returns the previously committed identity; changed facts are conflict.
 * The store must scope authorization to the original and preserve reservations across crashes.
 */
export interface FiscalCreditReservationStore {
  reserve(identity: FiscalCreditReservation): Promise<
    | { kind: "reserved" | "existing"; identity: FiscalCreditReservation }
    | { kind: "limit_exceeded" | "conflict" }
  >;
}

export type FiscalCreditReservationResult =
  | { kind: "reserved" | "existing"; identity: FiscalCreditReservation; xml: string }
  | { kind: "limit_exceeded" | "conflict" | "not_authorized" | "manual_review" };

/** Prepares exact XML and reserves its gross amount before issuance. This does not issue,
 * submit, or authorize a bank refund. Subsequent issuance must be idempotent against the
 * committed identity and enforce all applicable tax allocation rules. */
export async function reserveFiscalCreditNote(
  input: FiscalReversalInput & { accountScope: string; originalDocumentId: string },
  ports: {
    authorize: (identity: FiscalCreditReservation) => Promise<boolean>;
    store: FiscalCreditReservationStore;
  },
): Promise<FiscalCreditReservationResult> {
  const validId = (v: unknown): v is string =>
    typeof v === "string" && v.length>=1&&v.length<=128&&!/[^A-Za-z0-9._:@-]/.test(v);
  input=snapshotReversal(input);
  if (!validId(input.accountScope) || !validId(input.originalDocumentId) ||
      input.originalInvoice.issuer.partyType !== "company" ||
      typeof input.originalInvoice.issuer.taxId !== "string") {
    throw new FiscalValidationError("Invalid fiscal credit reservation scope");
  }
  const issuerCui = normalizeCui(input.originalInvoice.issuer.taxId);
  if (!issuerCui) throw new FiscalValidationError("Invalid original issuer");
  const originalXml = createInvoiceUbl(input.originalInvoice);
  const originalGrossMinor = calculateFiscalTotals(input.originalInvoice).grossAmountMinor;
  const note = buildFiscalCreditNote(input);
  const xml = createCreditNoteUbl(note);
  const creditGrossMinor = calculateFiscalTotals(note).grossAmountMinor;
  if (!Number.isSafeInteger(originalGrossMinor) || !Number.isSafeInteger(creditGrossMinor) ||
      creditGrossMinor <= 0 || creditGrossMinor > originalGrossMinor) {
    throw new FiscalValidationError("Invalid fiscal credit reservation amount");
  }
  const identity: FiscalCreditReservation = Object.freeze({
    accountScope: input.accountScope, issuerCui, originalDocumentId: input.originalDocumentId,
    originalXmlSha256: sha256FiscalArtifact(originalXml),
    originalInvoiceNumber: input.originalInvoice.invoiceNumber,
    originalInvoiceDate: input.originalInvoice.issueDate,
    originalGrossMinor, creditNoteNumber: note.invoiceNumber,
    creditXmlSha256: sha256FiscalArtifact(xml), creditGrossMinor, currency: note.currency,
  });
  if (await ports.authorize(identity) !== true) return { kind: "not_authorized" };
  try {
    const result = ownData(await ports.store.reserve(identity));
    if (result?.kind === "limit_exceeded" || result?.kind === "conflict") return { kind: result.kind };
    const receipt=ownData(result?.identity);
    if (!result || (result.kind !== "reserved" && result.kind !== "existing") ||
        !receipt || Object.keys(receipt).length!==Object.keys(identity).length || Object.keys(identity).some(key =>
          !Object.hasOwn(receipt,key)||receipt[key] !== identity[key as keyof FiscalCreditReservation])) {
      return { kind: "manual_review" };
    }
    return { kind: result.kind, identity, xml };
  } catch {
    return { kind: "manual_review" };
  }
}
