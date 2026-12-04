# Integrator responsibilities

This package supplies direct provider transports, pure functions and business-process orchestrators. It is not a hosted payment or fiscal service. Start with the [detailed function and method catalog](FEATURES.md#detailed-function-and-method-catalog) to select the exact public API and then use this guide for production integration requirements.

## Secure configuration

Read provider credentials from a secret manager or protected environment on the server only. Never send merchant credentials, raw binding IDs, OAuth refresh tokens or unredacted fiscal identity data to browsers. Separate test and production bank credentials and ANAF environments. Set `merchantSuppliesOrderNumber: true` only after the bank confirms that your merchant account supports supplied `orderNumber` values. `reverseEnabled` defaults to disabled and requires explicit banking permission. Both ING transports apply a local credential admission policy of 1–30 printable ASCII characters; verify account eligibility with the bank separately.

## Provider authorization and response hygiene

ING hosted checkout pages must match both the expected bank-hosted merchant path and the bank-returned order ID. Credentials are never sent with redirects or to caller-provided hosts. Merchant-supplied `orderNumber` and `reverse.do` calls require separately enabled bank permissions.

`IngBankEvidenceArchive` retains raw bank statements and merchant reports only as unverified encrypted documents; it does not reconcile transactions or grant financial authority. Use authorized manifest admission and the read-only recovery inventory to detect duplicate, missing, corrupt or unlinked artifacts without silently deleting them.

## Database correctness

Implement the following with real cross-process transactions. The SDK cannot reproduce these guarantees through JavaScript locks:

1. A single active payable checkout for each order binding, with atomic conditional completion.
2. One subscription renewal claim per account, subscription and billing period.
3. Stable monetary amount, original order reference, currency and consent version.
4. A write-ahead fiscal submission entry **committed before the external POST**.
5. Immutable fiscal XML archive and SHA-256 read-after-write evidence. Source order, price and approved SKU VAT profile observations must be read from authenticated repositories before using `ANAFSourcePreflight`.
6. An authorization journal for unknown fiscal outcomes. Risk-accepted resubmission requires a different authenticated approving operator and one-time consumption.
7. Tenant/issuer scoped ANAF tokens with encryption, rotation leases and conditional updates. Use `ANAFIssuerCredentials` for encrypted token custody and `ANAFOAuthRotation` for durable refresh-token lease semantics.
8. Durable single-use capture and refund markers, original card/order binding, cumulative captured-minus-reserved balance and independent settlement references. Preserve unknown attempts and fence their revisions.
9. Atomic numbering per issuer/series/year and cumulative credit reservation against the original immutable invoice, including outstanding credits.
10. Exact authorized bank manifest admission, transactional audit, and independently trusted checkpoint/readback. The returned acknowledgement must represent committed data. For conditional transitions return literal success only after commit; exceptions or uncertain acknowledgements require reconciliation, not automatic external replay.

## Provider semantics

The bank return URL is **not** proof of payment. Query the bank server-to-server and reconcile the order, amount, currency and captured or deposited sum. A missing deposited amount requires a separate authenticated source, not inference. Use `IngCombinedEvidence.ensureAuthorizedCapture` only for the supported full-capture workflow. The payment-registration recovery function has no registration port and must preserve previously verified facts.

For recurring billing, bind mandate consent to account, customer, amount and period, recheck authorization and consent before dispatch, and use a fenced worker claim. For refunds, distinguish an accepted provider acknowledgement from independent settlement. `IngRefundSettlement.reconcileUnknownRefundSettlement` requires a durable original dispatch attempt and independently authenticated correlation; never invent a recovered reference or reuse the dispatch port. See [ACID ports](ACID-PORTS.md).

ANAF HTTP 200 does not independently prove successful invoice submission. Reconcile against the upload index, later processing state and official message index. Unknown outcomes cannot be marked NOT_SENT or retried automatically. A late authenticated ANAF response must be bound to the original XML digest and original durable attempt; a superseded attempt is an incident rather than a retroactive successful submission. `ANAFSubmissionWorker` may only claim PREPARED jobs and must delegate to the write-ahead transport.

Archives downloaded from ANAF are untrusted ZIP inputs. Archive metadata checks and digests do not validate an official signature. Install an independently verified trust-chain implementation before asserting signature authenticity. `ANAFOfficialEvidence` additionally requires the signed invoice identifier and issuer to match the exact original document.

## Fiscal validation

For non-VAT documents the SDK preserves fractional unit prices, rounds individual line amounts half-up, and sums those values. VAT-aware documents use modeled minor-unit amounts. Preserve original issued and archived bytes and their digests even when rendering rules change. Run generated UBL through the current official validation service and verify applicable fiscal law with a qualified accountant or fiscal professional. A technical XML validation result is not a legal conclusion about tax treatment. The SDK has modeled VAT and non-VAT profiles; it is not a general tax advice engine.

For deadlines, supply the applicable effective policy and holiday calendar to `ANAFDeadline`; for credit notes, use `ANAFReversal.reserveFiscalCreditNote` with independently verified original XML and cumulative amount controls. Neither helper chooses the legally applicable treatment.

## Local verification

```bash
npm ci --ignore-scripts
npm run check
```

Automated tests exercise synthetic responses, in-memory ports and disposable PostgreSQL transaction fixtures. The integrated payment-to-invoice scenario uses compiled SDK transports with injected synthetic responses, never real provider traffic. Verify your real database adapters through concurrency, crash recovery, race-condition and exact-provider-schema tests before launch.

## ONRC number and EUID handling in ANAF company results

The official public [ANAF v9 response structure](https://static.anaf.ro/static/10/Anaf/Informatii_R/Servicii_web/doc_WS_V9.txt) documents `date_generale.nrRegCom` but not a separate EUID field. `ANAFCompany.lookupCompany` preserves the raw `tradeRegister` value, independently exposes `tradeRegisterNumber`, a structural `tradeRegisterFormat` (`legacy` / `modern` / `null`), and `euid` **only when an explicit `ROONRC.` prefix occurs in supplied input**. A modern number alone is NOT promoted to a verified EUID. Neither the structural parser nor an ANAF v9 company lookup validates ONRC registration or the modern check digit. The caller must obtain independently verified ONRC evidence where authoritative identity is required.

The lookup rejects non-object structured address containers and non-string known address fields rather than coercing them. The additional `registeredOffice` field concatenates only the address components ANAF provides; it may be partial and is `null` when no structured office fields are available. Older `street`, `city`, `county`, `tradeRegister`, `name` and `cui` fields retain their existing semantics for compatibility. No OAuth enrollment or live SPV transaction is required for these pure parsing changes.

## Official ANAF transport base URLs

The SDK's e-Factura test and production URL constants follow the [official ANAF endpoint directory](https://static.anaf.ro/static/10/Anaf/Informatii_R/Servicii_web/url_eFactura.html): `https://webserviceapl.anaf.ro/test/FCTEL/rest` and `https://webserviceapl.anaf.ro/prod/FCTEL/rest`. These base URLs are fixed (not caller-supplied) and reject HTTP redirects carrying bearer credentials. **Mocked route tests are not authenticated provider verification.** The public company-lookup endpoint is a separate service at `webservicesp.anaf.ro/api/PlatitorTvaRest/v9/tva`.

## Optional encrypted filesystem archive and manual reconciliation

`ANAFLocalArchive.createLocalFiscalArchive` accepts a pre-created canonical private POSIX directory (mode 0700), tenant identity, key ID and a 32-byte encryption key. The adapter checks the original directory device/inode and private regular-file permissions. Keep the directory and ancestors protected from untrusted local writers and concurrent renames; Node.js pathname operations do not provide directory-descriptor-relative race immunity. Use an independently trusted archive adapter if this host assumption cannot be enforced. The adapter requires hard links, no-follow opens and directory fsync; never silently switch to overwrite on an unsupported filesystem. Archive key rotation requires preserving the original decryption key and key ID or an explicitly audited migration.

`ANAFManualReconciliation` is a separate operator-driven path, not a retry. The application authenticates and authorizes both operators and gathers independent evidence before request. The store must atomically enforce the decision revision, evidence digest, expiry, distinct approver, source attempt state, absence of a competing retry, invoice transition and audit. Do not label manual reconciliation as a verified Ministry signature.

For an integrated validation-before-upload flow, use `ANAFSubmission.validateAndSubmitFiscalDocument` with the trusted `ANAFValidation.validateAnafXml` port. It validates the exact snapshotted XML and rejects mismatched document standards before initiating submission. `submitFiscalDocument` remains the lower-level primitive for already-validated documents. For the direct OAuth refresh plus durable CAS, use `ANAFOAuthRotation.rotateAnafCredentials`; cache and access authorization remain consumer responsibilities. A failed exchange does not release the unresolved rotation lease. Bind the token version and expiry to the committed credential transition; never expose a newly returned token before persistence succeeds.

### Fiscal preflight buyer binding (v2)

Read the merchant/account scope, buyer account identity, order ID and revision from authenticated repositories in a single consistent snapshot. Supply `order.buyerAccountId`, `pricing.accountScope` and the independently read `buyerBinding` (accountScope, buyerAccountId, orderId, orderVersion). Never synthesize the binding from the request or copy it blindly from the order. The SDK rejects cross-account/tenant and stale buyer evidence and non-plain source objects. This is a comparison, not authentication: lock or version-fence the underlying sources and reserve the resulting intent in the same host transaction. The fingerprint domain is now fiscal-preflight:v2; preserve already persisted v1 fingerprints for historical reconciliation and do not silently rehash them. Legacy unbound inputs are blocked. No change to issued XML or provider receipts.
