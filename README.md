# ING WebPay & ANAF e-Factura SDK for TypeScript

[![Version: 0.1.0](https://img.shields.io/badge/version-0.1.0-blue)](package.json)
[![License: Apache-2.0](https://img.shields.io/badge/License-Apache--2.0-blue)](LICENSE)
[![Node.js >=20](https://img.shields.io/badge/Node.js-%3E%3D20-339933?logo=nodedotjs&logoColor=white)](package.json)
[![TypeScript >=5.9](https://img.shields.io/badge/TypeScript-%3E%3D5.9-3178C6?logo=typescript&logoColor=white)](package.json)
[![Status: Experimental](https://img.shields.io/badge/status-experimental-yellow)](docs/SECURITY-AND-PARITY-GATES.md)

An independent, server-side TypeScript SDK for developers integrating **ING WebPay** online card payments and **Romania's ANAF e-Factura / SPV** electronic invoicing directly into their own products. Build checkout, recurring billing, invoice and credit-note workflows, and durable financial reconciliation without adopting a particular web framework, ORM or database schema. Licensed under Apache-2.0; not affiliated with or endorsed by ING or ANAF.

> **Experimental v0.1.0 — not published to npm, not production-certified.** API compatibility may change. All automated offline provider tests use synthetic responses. Independent security review and provider certification are separate from offline verification.

**Companion SDK:** [Python](https://github.com/ancarchi/ing-webpay-anaf-sdk-py).

**Documentation:** [Feature Reference](docs/FEATURES.md) · [Integrator responsibilities](docs/INTEGRATION.md) · [Architecture & safety](docs/ARCHITECTURE.md) · [ACID ports guide](docs/ACID-PORTS.md) · [Security & verification](docs/SECURITY-AND-PARITY-GATES.md) · [Supply chain](docs/SUPPLY-CHAIN.md) · [Distribution checklist](docs/DISTRIBUTION.md)

## Why use this SDK?

- **Bank payment evidence is not a redirect:** ING results are matched against the original order, amount and currency; unknown results require reconciliation before fulfillment.
- **An ANAF HTTP response is not invoice evidence:** submission IDs, official SPV messages, immutable XML, archive integrity and separately trusted signature checks have distinct roles.
- **Concurrent workers need durable decisions:** reusable orchestration contracts cover write-ahead attempts, lease ownership, conditional updates, token refresh rotation and risk-accepted retries.
- **Recover uncertain operations without blind retries:** read-only registration recovery, full-capture reconciliation, independent refund settlement (including lost acknowledgements), fiscal late receipts and two-operator manual reconciliation.
- **Fiscal identity and money are explicit:** CUI validation, company lookup, ONRC registration-number parsing, explicit EUID, buyer snapshots, decimal line rounding for non-VAT UBL, VAT-aware UBL, cumulative credit reservations, numbering and policy-driven deadlines.
- **Sensitive references stay server-side:** account-scoped encryption, independent keyed fingerprints, issuer-scoped token custody and authenticated audit checkpoints are reusable primitives; the application must provide keys, persistent stores and operational controls.

These are safeguards **when correctly integrated with transactional host persistence and authorized provider transport**, not unconditional guarantees against duplicate payments or invoice submissions.

## Quick start — offline, safe to run

The following TypeScript example uses only pure helpers; it performs **no bank or ANAF requests**. The same imports are verified by the package-consumer tests.

~~~ts
import { ANAFIdentity, IngStates } from "ing-webpay-anaf-sdk-ts";

const normalizedCui = ANAFIdentity.normalizeCui("RO12345674"); // synthetic
const state = IngStates.classifyPaymentOutcome(42); // "pending" for an unknown status

console.log({ normalizedCui, state });
~~~

A status classifier is **not** proof of bank settlement. To authorize fulfillment, use the full authenticated evidence and durable ledger integration described in [Integrator responsibilities](docs/INTEGRATION.md).

### Configure a server-side ING client (does not initiate a payment)

~~~ts
import { IngWebPay } from "ing-webpay-anaf-sdk-ts";

const ing = IngWebPay.createIngWebPayClient({
  userName: process.env.ING_API_USER ?? "",
  password: process.env.ING_API_PASSWORD ?? "",
  production: false,
  merchantSuppliesOrderNumber: false, // enable only if ING grants this merchant capability
  reverseEnabled: false,
});

// Do not grant entitlements based on a browser return URL or one raw status.
~~~

### Build a synthetic non-VAT UBL invoice (no submission)

~~~ts
import { ANAFUBL } from "ing-webpay-anaf-sdk-ts";

const { xml, standard } = ANAFUBL.buildCiusXml({
  kind: "invoice",
  number: "INV-0001",
  issueDate: "2026-11-23",
  dueDate: "2026-12-07",
  supplier: {
    name: "Synthetic Supplier SRL", taxId: "12345674", tradeRegister: "J12/345/2026",
    street: "Example Street 1", city: "Cluj-Napoca", county: "CJ", country: "RO",
  },
  client: {
    name: "Synthetic Buyer SRL", taxId: "87654329",
    street: "Example Street 2", city: "Sector 1", county: "B", country: "RO",
  },
  lines: [{ name: "Example service", quantity: 1, unitPrice: 100 }],
  currency: "RON",
  vatExemptionNote: "Illustrative only; verify the applicable legal basis.",
});

console.log(standard, xml.length);
~~~

The non-VAT `ANAFUBL` and VAT-aware `ANAFVatUBL` generators model different issuer profiles. The non-VAT renderer preserves fractional unit prices, rounds line amounts using decimal half-up and sums the resulting line amounts. Do not regenerate historical XML as evidence of its original bytes. Generated XML must pass the applicable current official validation and independent fiscal/legal review before live submission. Do **not** copy these fictional invoice fields into an actual fiscal operation.

## Installation and packaging

**Source installation (not published to npm):**

~~~bash
git clone https://github.com/ancarchi/ing-webpay-anaf-sdk-ts.git
cd ing-webpay-anaf-sdk-ts
~~~

Then build:

~~~bash
npm ci --ignore-scripts
npm run check
npm run verify:package
~~~

`npm run verify:package` packs the built library into a temporary tarball, installs it **offline** into an isolated synthetic consumer, checks CommonJS and Node ESM imports and typechecks TypeScript consumer fixtures. It does not publish anything and does not call ING or ANAF. To install a local build in another development project, run `npm run build` and `npm pack` in the SDK checkout, then `npm install /path/to/the-generated-package.tgz` in the consumer. The package is currently marked private to prevent accidental registry publication.

- Node.js **20+**; TypeScript **5.9+** for TypeScript consumers.
- Currently the package **emits CommonJS**; Node ESM consumers import its named exports through Node's CJS interoperability. A native dual-build ESM target has **not** been promised.
- Never ship provider credentials, binding IDs, OAuth refresh tokens or raw fiscal personal data to the browser.

## Architecture & production safety

~~~mermaid
flowchart TD
    A["Authorized host application"] --> D["Host ACID store and append-only audit"]
    D --> P["SDK payment / fiscal orchestrators"]
    P --> I["ING WebPay client"]
    P --> F["ANAF SPV client"]
    I --> E["Authenticated evidence and reconciliation"]
    F --> E
    E --> D
    D --> G["Host decides paid / fiscal document verified"]
~~~

The payment and fiscal submission lifecycles are **independent**: no automatic bank-payment-to-invoice workflow, accounting ledger or database schema is bundled. The host is responsible for multi-process uniqueness, atomic transitions, lease enforcement, access control, incident review and correct tax treatment.

Official fiscal signature verification requires a separate trusted verifier; a ZIP hash or HTTP `200` response is insufficient. Unknown POST outcomes must **not** be retried blindly. See [Architecture](docs/ARCHITECTURE.md), [Integrator responsibilities](docs/INTEGRATION.md) and [ACID ports guide](docs/ACID-PORTS.md).

## Capability summary

| Area | Implemented primitives | What the host still supplies |
| --- | --- | --- |
| ING checkout and settlement | Hosted checkout, preauthorization, capture, reversal gating, exact order/economic matching, stale sessions and read-only recovery | Merchant permissions, transactional claims, independent evidence, fulfillment |
| Recurring billing | Card binding/unbinding, consent-gated charges, encrypted references, unique renewal periods and lease fencing | Consent lifecycle, account keys, scheduler and durable stores |
| Refunds and bank evidence | Authorized cumulative reservations, independent settlement, lost-response recovery, encrypted bank-source admission and inventory | Supported refund transport, authenticated settlement source and ACID ledger |
| ANAF e-Factura / SPV | OAuth authorization and rotation, issuer custody, B2B/B2C upload, status/messages/download, validation-before-upload, workers and reconciliation | Qualified authorization, production stores, operator permissions |
| Fiscal data and documents | CUI/CNP helpers, strict company address parsing, ONRC/EUID parsing, buyer preflight, decimal-rounded non-VAT and minor-unit VAT UBL, credit-note reservation, numbering, deadlines | Authenticated source records, fiscal policies, accounting and tax decisions |
| Security & audit | Bounded strict transports, encrypted write-once archive, ZIP inspection, signature/claims ports, HMAC audit chain and readback | KMS, transactional audit store, official trust-chain verifier, monitoring |

## API overview

| Export | Purpose |
| --- | --- |
| `IngWebPay` | Checkout, preauthorization, capture, reversal, and recurring card operations |
| `IngStates` | Conservative bank order-state classification |
| `PaymentSafety` | Fixed-host basic status transport, economic matcher, durable payment verification, stale sessions and read-only registration recovery |
| `IngExtendedStatus` | Extended bank status, deposited-amount and recurring-binding checks |
| `IngCombinedEvidence` | Independent basic/extended bank evidence and authorized full-capture orchestration with read-only recovery |
| `IngPaymentInitiation` | Write-ahead, idempotent checkout session orchestration |
| `IngRecurringCharges` | Consent-gated, persistent recurring-charge worker |
| `IngRenewalPeriod` | Exactly-one subscription period reservation and economic fingerprinting |
| `IngSecretVault` | Versioned AES-256-GCM payment binding encryption |
| `IngBankEvidenceArchive` | Encrypted bank-source quarantine, exact manifest admission/deduplication and read-only recovery inventory; never payment authority |
| `IngRefundLifecycle` | Authorized refund reservation and single-dispatch lifecycle; supported transport supplied by caller |
| `IngRefundSettlement` | Separates acceptance from independently verified settlement; recovers uncertain dispatches without resending |
| `ANAFEfactura` | Direct SPV upload, status, messages and archive download |
| `ANAFOAuth` | OAuth refresh token exchange |
| `ANAFOAuthAuthorization` | One-use, browser-bound Authorization Code flow |
| `ANAFOAuthRotation` | Durable refresh-token rotation with lease and compare-and-set semantics |
| `ANAFIssuerCredentials` | Tenant/issuer-scoped AES-256-GCM OAuth credential storage with key versions and CAS |
| `ANAFUBL` | Invoice/CreditNote XML generation for non-VAT issuers |
| `ANAFVatUBL` | VAT-aware invoice/credit-note XML and artifact hashing |
| `ANAFReversal` | Full/partial fiscal credit-note drafts and atomic cumulative credit reservations with explicit VAT constraints |
| `ANAFSubmission` | Immutable, content-addressed write-ahead upload ledger and validation-before-submission composition |
| `ANAFRetryApproval` | Two-operator authorization for risk-accepted fiscal resubmissions |
| `ANAFReaper` | Bounded, prevalidated batch reconciliation of expired fiscal attempts |
| `ANAFBuyer` | Fiscal buyer validation, encrypted personal identifiers, masked UI summaries |
| `ANAFSourcePreflight` | Compares confirmed order, buyer account binding, version, pricing and approved VAT profiles before emission |
| `ANAFUploadResponse` | Strict upload receipt interpretation |
| `ANAFStatusEvidence` | Upload-status and SPV message correlation |
| `ANAFArchiveEvidence` | Bounded response archive inspection, integrity and signature-verifier ports |
| `ANAFOfficialEvidence` | Read-only status, official SPV message, signature, signed document identity and audited evidence |
| `ANAFLateResponse` | Late authenticated upload receipts, fenced reconciliation, duplicate-risk incident handling |
| `ANAFSubmissionWorker` | Lease-bounded, explicitly enabled worker for prepared submissions |
| `FinancialAudit` | Deterministic HMAC-SHA256 event chain, verification and tamper detection |
| `ANAFValidation` | Official ANAF public XML validator |
| `ANAFNumbering` | Transactional invoice-number allocator |
| `ANAFIdentity` | Fiscal identifier normalization and validation |
| `ANAFCompany` | ANAF public company lookup; CUI matching, VAT/inactivity, registered office, ONRC number and explicit EUID |
| `ANAFDeadline` | Policy-driven calendar/business-day deadlines with explicit holiday data |
| `ANAFLocalArchive` | Encrypted create-only local fiscal artifact custody, directory identity checks and exact readback |
| `ANAFManualReconciliation` | Evidence-bound two-operator manual reconciliation, without resending or asserting official signature authenticity |

For the complete callable feature catalog, including factory methods, identity utilities, cryptography, status interpretation and reconciliation, see [Feature Reference — detailed function and method catalog](docs/FEATURES.md#detailed-function-and-method-catalog). For signatures, consult the exported TypeScript types and TSDoc comments under `src/`.

## Offline verification

~~~bash
npm ci --ignore-scripts
npm run typecheck
npm test
npm run build
npm run verify:package
~~~

`npm run check` runs source privacy and supply-chain policy checks, TypeScript checks, offline regressions, build, provider contract and package-consumer verification. The measured offline mutation gate killed **2,722 of 2,854 mutants (95.37%)**, with zero invalid outcomes and timeouts; 1,112 regression tests passed in 42 suites. These are isolated maintainer-reported offline results, not real bank transactions, database benchmarks or independent security attestations. See [Security & verification](docs/SECURITY-AND-PARITY-GATES.md) for scope and quality gates.

The source privacy gate checks for unsafe fingerprints and patterns. See [Distribution checklist](docs/DISTRIBUTION.md) for source and package verification.

## Project layout

~~~text
src/                Library and exported namespaces
tests/              Offline unit and regression tests
integration-tests/  Provider contracts, PostgreSQL and advanced verification
scripts/            Verification and packaging tools
examples/           Integration examples
docs/               Integration and reference documentation
~~~

## Security, contribution and licensing

Keep bank/fiscal configuration server-side, store write-ahead evidence before outbound POST and reconcile uncertain results through authenticated provider sources. See [SECURITY.md](SECURITY.md) for vulnerability reporting and [CONTRIBUTING.md](CONTRIBUTING.md) for contributions. See [Support](SUPPORT.md) and [Code of conduct](CODE_OF_CONDUCT.md).

Apache-2.0; see [LICENSE](LICENSE) and [NOTICE](NOTICE). This project is not affiliated with ING Bank or ANAF.
