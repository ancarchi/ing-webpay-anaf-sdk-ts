# Feature Reference

This is the feature inventory of the TypeScript SDK. It documents **what code is actually implemented and exported** rather than a proposed product. Use the capability tables for discovery and the detailed function and method catalog for API-level coverage. See [README](../README.md) for installation and basic examples.

## Support levels

- **Client — implemented:** HTTP client or pure function is implemented, with mocked API or unit-test coverage in source. no certification or live production result is implied.
- **Orchestrator — implemented:** business process is implemented against interfaces, with offline test fixtures. You **must** supply durable and transactionally correct persistence, authorization and provider transport adapters.
- **Contract / gated:** an API boundary exists but the underlying external verification, permissions or supporting implementation is not supplied; success must remain blocked without it.

All software in this repository is TypeScript/Node.js. APIs remain experimental, and all operations involving actual money or legal fiscal records require independent integration tests.

## ING WebPay

| Functionality | Public export | Support level | Notes |
| --- | --- | --- | --- |
| Register hosted card checkout | `IngWebPay.createIngWebPayClient().initiate` | Client — implemented | Server-side credentials (1–30 printable ASCII characters); HTTPS callback and allowlisted hosted checkout |
| Preauthorize | `IngWebPay.createIngWebPayClient().preauthorize` | Client — implemented | Merchant bank agreement controls eligibility |
| Capture a preauthorization | `IngWebPay.createIngWebPayClient().capture` | Client — implemented | Do not blindly retry unknown bank results |
| Reverse a bank order | `IngWebPay.createIngWebPayClient().reverse` | Client — implemented | **Not** a guarantee of unrestricted post-settlement refund |
| Read extended payment status | `IngWebPay.createIngWebPayClient().status` | Client — implemented | Includes order, amount, currency and recurring IDs where provided |
| Check status codes | `IngStates` | Client — implemented | Unknown codes are not proof of payment |
| Match original payment amount and currency | `PaymentSafety` | Orchestrator — implemented | Raw authenticated status, evidence persistence |
| Verify additional recurring identifiers | `IngExtendedStatus` | Client — implemented | Binding ID, recurrence ID and client ID when expected |
| Reconcile deposited funds from two status endpoints | `IngCombinedEvidence` | Client — implemented | Extended status alone can omit deposited amount |
| Initiate exactly one payable checkout | `IngPaymentInitiation` | Orchestrator — implemented | Atomic reservations, no payable URL before durable completion |
| Reconcile stale sessions | `PaymentSafety` | Orchestrator — implemented | Never close an uncertain payment based on elapsed time alone |
| Bind a card / initiate recurring mandate | `IngWebPay.createIngWebPayClient().initiate` | Client — implemented | Recurrence details supplied at registration |
| Charge a stored card | `IngWebPay.createIngWebPayClient().chargeWithBinding` | Client — implemented | Explicit merchant rights and prior customer consent required |
| Unbind a card | `IngWebPay.createIngWebPayClient().unbindCard` | Client — implemented | Does not erase separate merchant records |
| Execute consent-gated recurring batches | `IngRecurringCharges` | Orchestrator — implemented | Claimed due jobs, status polling, uncertain charge review |
| Reserve one subscription renewal period | `IngRenewalPeriod` | Orchestrator — implemented | Uniqueness must be enforced by an ACID store across workers |
| Encrypt stored recurring binding references | `IngSecretVault` | Client — implemented | AES-256-GCM, scoped associated data, key-version rotation |
| Quarantine bank account statements and merchant reports | `IngBankEvidenceArchive` | Orchestrator — implemented | AES-256-GCM, independent HMAC index, authorized manifest admission; never payment proof |
| Track authorized refunds | `IngRefundLifecycle.executeAuthorizedRefund` | Orchestrator — implemented | Cumulative reservation, immutable identity, one-use execution marker; supported completed-refund transport required |
| Verify independent refund settlement | `IngRefundSettlement.dispatchRefund` / `reconcileRefundSettlement` | Orchestrator — implemented | Acceptance is not settlement; independent source and ACID store required |
| Recover lost refund response | `IngRefundSettlement.reconcileUnknownRefundSettlement` | Orchestrator — implemented | Durable original dispatch attempt, revision and independent exact correlation; no provider write or redispatch |
| Authorize and verify full capture | `IngCombinedEvidence.ensureAuthorizedCapture` | Orchestrator — implemented | One-use durable marker, exact preauthorization economics and independent deposit verification; no partial capture composition |
| Recover payment registration | `PaymentSafety.PaymentVerifier.reconcilePaymentRegistration` | Orchestrator — implemented | Durable receipt binding, read-only bank check, prior verified evidence preserved on contradiction |
| Admit bank evidence manifest | `IngBankEvidenceArchive.admitBankEvidence` | Orchestrator — implemented | Exact archive readback, authorization, create-only manifest and content deduplication |
| Audit bank archive recovery | `IngBankEvidenceArchive.auditBankEvidenceRecovery` | Orchestrator — implemented | Versioned inventory of missing, corrupt, unlinked and temporary artifacts; no deletion |

## ANAF e-Factura / SPV

| Functionality | Public export | Support level | Notes |
| --- | --- | --- | --- |
| OAuth Authorization Code login | `ANAFOAuthAuthorization` | Orchestrator — implemented | One-use browser-bound state; qualified certificate flow depends on ANAF |
| Refresh OAuth tokens | `ANAFOAuth` | Client — implemented | Server-side credential handling |
| Rotate and persist refresh tokens | `ANAFOAuthRotation` | Orchestrator — implemented | Durable lease, CAS and encrypted credential storage |
| Store credentials for multiple issuers | `ANAFIssuerCredentials` | Orchestrator — implemented | AES-256-GCM, tenant/issuer binding, key versions and CAS storage port |
| Generate UBL Invoice / CreditNote (non-VAT issuer) | `ANAFUBL` | Client — implemented | Specific modeled fiscal profile, not universal |
| Generate VAT-aware UBL Invoice / CreditNote | `ANAFVatUBL` | Client — implemented | Mixed rates; validate against current official Schematron |
| Generate full or partial credit-note drafts | `ANAFReversal` | Client — implemented | Mixed-rate partial allocation is deliberately blocked |
| Reserve cumulative credit amount | `ANAFReversal.reserveFiscalCreditNote` | Orchestrator — implemented | Original XML digest, issuer, exact economics, atomic cap over issued and unresolved credits; not issuance |
| Validate XML with ANAF public validator | `ANAFValidation` | Client — implemented | Different routes for Invoice and CreditNote |
| Upload Invoice / CreditNote to SPV | `ANAFEfactura` | Client — implemented | B2B and B2C; XML type determines standard |
| Classify upload acknowledgements | `ANAFUploadResponse` | Client — implemented | No accepted state without a valid root and upload index |
| Persist write-ahead outbound invoice attempt | `ANAFSubmission` | Orchestrator — implemented | Exact XML bytes, issuer, standard and B2B/B2C route archived before external POST |
| Validate exact XML before submission | `ANAFSubmission.validateAndSubmitFiscalDocument` | Orchestrator — implemented | Trusted validator port, immutable XML and matching document standard |
| Compose OAuth exchange with durable rotation | `ANAFOAuthRotation.rotateAnafCredentials` | Orchestrator — implemented | Actual refresh exchange behind lease and CAS; unknown outcome blocks replay |
| Check upload processing status | `ANAFEfactura` / `ANAFStatusEvidence` | Client — implemented | Read-only operation |
| Read / correlate official SPV message list | `ANAFEfactura` / `ANAFStatusEvidence` | Client — implemented | Exact upload index correlation |
| Download and archive ANAF response ZIP | `ANAFArchiveEvidence` | Orchestrator — implemented | Bounded extraction, CRC, expanded-size and local/central header checks, SHA-256 readback |
| Verify Ministry signature and trust chain | `ANAFArchiveEvidence.OfficialPackageVerifier` | Contract / gated | **No official signature-verifier implementation is bundled** |
| Request risk-accepted retry after uncertain POST | `ANAFRetryApproval` | Orchestrator — implemented | Never automatic; risk explicitly acknowledged |
| Require independent second operator approval | `ANAFRetryApproval` | Orchestrator — implemented | ACID store must enforce operator identity, expiry and single use |
| Reap expired fiscal attempts | `ANAFReaper` | Orchestrator — implemented | CALL_STARTED becomes uncertain; no blind retry |
| Reconcile authenticated late upload receipts | `ANAFLateResponse` | Orchestrator — implemented | Fenced same-XML reconciliation; closed attempts become incidents |
| Run bounded fiscal submission jobs | `ANAFSubmissionWorker` | Orchestrator — implemented | Kill switch; claims only prepared jobs with leases |
| Verify official fiscal document evidence | `ANAFOfficialEvidence` | Contract / gated | Exact SPV message, archive, official signature and signed XML claims required |
| Create and inspect HMAC audit chains | `FinancialAudit` | Client — implemented | Database must provide transactional, append-only commit guarantee |
| Allocate sequential invoice numbers | `ANAFNumbering` | Orchestrator — implemented | Unique atomic persistent counter required |
| Validate pre-payment fiscal buyer identity | `ANAFBuyer` | Client — implemented | Corporate CUI, optional individual CNP and structured address |
| Reconcile confirmed order, buyer account binding, prices, VAT profiles and totals | `ANAFSourcePreflight` | Client — implemented | Candidate and deterministic fingerprint only, NOT issuance approval |
| Encrypt sensitive buyer snapshots | `ANAFBuyer` | Client — implemented | AES-256-GCM scoped by account and document |
| Normalize CUI, CNP, national ID card, county and locality | `ANAFIdentity` | Client — implemented | Romanian identifier and structural validation, not identity authentication |
| Calculate fiscal deadlines | `ANAFDeadline.calculateFiscalDueDate` | Client — implemented | Explicit calendar/business-day policy and holidays; no inferred statutory rule |
| Encrypt and archive fiscal artifacts locally | `ANAFLocalArchive.createLocalFiscalArchive` | Client — implemented | AES-256-GCM, private POSIX directory, atomic no-overwrite, readback |
| Manual fiscal reconciliation | `ANAFManualReconciliation` | Orchestrator — implemented | Independent operators, evidence-bound revision/expiry, atomic decision and audit; no resend or signature assertion |
| Public company-information lookup | `ANAFCompany` | Client — implemented | ANAF v9 `nrRegCom` retained as-is; structurally parsed legacy/new RC and explicitly provided EUID exposed separately; registered-office fields may be incomplete; no inferred EUID or ONRC legal identity certification; ANAF rate limits apply |

## Detailed function and method catalog

The capability tables above are a quick reference. This catalog maps the callable package surface to concrete behavior, including methods returned by factory functions. Symbols are relative to the package root; `().method` denotes a method on the factory result. Type-only interfaces define required consumer ports, not bundled implementations. Provider-facing functions require authorization; orchestration depends on the host guarantees in [INTEGRATION.md](INTEGRATION.md) and [ACID-PORTS.md](ACID-PORTS.md). The source and declarations remain authoritative for signatures.

### ING client and status utilities

| Public callable | Implemented behavior and boundary |
| --- | --- |
| `IngWebPay.configFromEnvironment` | Read server-side configuration from an environment object; merchant capabilities remain explicit. |
| `IngWebPay.createIngWebPayClient` | Construct a fixed-environment, injectable HTTP client with bounded credential admission; exposes read-only production and allowedHosts properties. |
| `IngWebPay.createIngWebPayClient().initiate` | Register an ordinary hosted checkout or a recurring-card mandate; validate amount, currency, order number, HTTPS return URL and returned bank-hosted checkout. |
| `IngWebPay.createIngWebPayClient().preauthorize` | Register a preauthorized payment without a recurring mandate. |
| `IngWebPay.createIngWebPayClient().capture` | Submit deposit.do for the specified bank order and optional minor-unit amount; acknowledgement is not independent capture evidence. |
| `IngWebPay.createIngWebPayClient().reverse` | Request reverse.do only when the configured merchant capability is enabled; not a generic refund operation. |
| `IngWebPay.createIngWebPayClient().status` | Read extended order status, amount, deposited amount, currency, masked card and binding/recurrence/client identifiers when supplied; reject conflicting aliases. |
| `IngWebPay.createIngWebPayClient().chargeWithBinding` | Request a recurring charge using an authorized card binding, recurrence identifier, order number and monetary facts. |
| `IngWebPay.createIngWebPayClient().unbindCard` | Request bank-side removal of a stored card binding. |
| `IngWebPay.currencyFromCode` | Translate supported numeric currency codes to their SDK currency labels. |
| `IngWebPay.formatIngDate` | Format a mandate date in UTC using the bank date representation. |
| `IngWebPay.mandateEndDate` | Calculate a mandate end-date candidate using the supplied year interval; host sets lawful mandate validity. |
| `IngStates.paymentVerdict` | Classify the recognized authorized status as paid; this is a status-only helper, not settlement authority. |
| `IngStates.orderStatusLabel` | Provide readable known status labels and an unknown fallback. |
| `IngStates.classifyPaymentOutcome` | Classify status into paid, failed or pending; unrecognized values remain pending. |

### Payment evidence, checkout and capture

| Public callable | Implemented behavior and boundary |
| --- | --- |
| `PaymentSafety.BasicTransport.createIngWebPayStatusTransport` | Create merchant/account/environment-bound basic status transport with injectable credentials and fixed HTTPS endpoints. |
| `PaymentSafety.BasicTransport.createIngWebPayStatusTransport().read` | Read basic bank status for the exact order; bind scope and environment, limit body, reject redirects and normalize ambiguity. |
| `PaymentSafety.BasicStatus.createIngWebPayStatusMatcher` | Construct the independent basic-status matcher. |
| `PaymentSafety.BasicStatus.createIngWebPayStatusMatcher().match` | Compare the authenticated response with expected order, amount, currency and deposit facts; distinguish pending, mismatch and successful match. |
| `PaymentSafety.PaymentVerifier.createProviderPaymentVerifier` | Compose durable binding reader, authenticated transport, matcher and atomic evidence writer. |
| `PaymentSafety.PaymentVerifier.createProviderPaymentVerifier().verify` | Verify the original merchant-scoped binding and record exact payment evidence before returning verified. |
| `PaymentSafety.PaymentVerifier.reconcilePaymentRegistration` | Recover existing durable registration using a read-only verification path, revision-bound observations and contradiction audit; never register again. |
| `PaymentSafety.StaleSessions.reconcileStaleAttempts` | Bounded stale-session scan with detached batch and provider-control snapshots, duplicate exclusion, provider state checks, optional cancellation/re-read, conditional release, escalation and alerts; supports abort and timeout. |
| `IngExtendedStatus.verifyExtendedPaymentStatus` | Match extended status against expected economics and optional binding, recurrence and customer identifiers; require deposited funds. |
| `IngCombinedEvidence.verifyCombinedIngPayment` | Cross-check basic and extended observations; reject contradictory identity or monetary facts; do not infer missing deposits. |
| `IngCombinedEvidence.ensureAuthorizedCapture` | Compose authorized full capture with a durable one-use marker and independent exact-deposit verification; recover uncertain response without repeat dispatch. |
| `IngPaymentInitiation.initiatePaymentSession` | Reserve before create, bind immutable economics, control checkout reuse/provider switching, validate and commit the exact returned receipt; hold unknown outcomes, including uncertain closure acknowledgements. |
| `IngPaymentInitiation.createIngProviderSessionControl` | Create conservative ING session control without replayable registration or unsupported cancellation. |
| `IngPaymentInitiation.createIngProviderSessionControl().readState` | Map bank status to payable, in-progress or unknown for session safety; not a payment settlement decision. |

### Recurring billing, refunds and bank archive

| Public callable | Implemented behavior and boundary |
| --- | --- |
| `IngRecurringCharges.processRecurringChargeBatch` | Process bounded claimed recurring jobs, recheck consent and cancellation, dispatch once, bind provider ID, verify settlement and fence lease mutations. |
| `IngRenewalPeriod.renewalPeriodFingerprint` | Calculate deterministic immutable economic fingerprint for a subscription period. |
| `IngRenewalPeriod.reserveRecurringPeriod` | Reserve one renewal period with a durable host uniqueness constraint; existing claims do not authorize another debit. |
| `IngSecretVault.createSecretVault` | Create versioned AES-256-GCM key-ring helper for account-scoped payment references; snapshot key selection and purpose, require separate fingerprint key. |
| `IngSecretVault.createSecretVault().encrypt` | Encrypt a reference with account-bound authenticated data and active key metadata. |
| `IngSecretVault.createSecretVault().decrypt` | Authenticate and decrypt a bounded canonical ciphertext envelope using the stored key version and correct account scope. |
| `IngSecretVault.createSecretVault().fingerprint` | Derive a keyed non-reversible reference lookup fingerprint scoped to the account. |
| `IngRefundLifecycle.executeAuthorizedRefund` | Authorize, reserve cumulative available balance, persist single-use execution marker and record a contractually supported completed-refund receipt. |
| `IngRefundSettlement.dispatchRefund` | Reserve and dispatch once; persist acceptance separately from settlement and retain unknown outcomes. |
| `IngRefundSettlement.reconcileRefundSettlement` | Read independent settlement evidence for an accepted refund, require an exact data schema and matching identity, economics and settlement reference, and commit through the host. |
| `IngRefundSettlement.reconcileUnknownRefundSettlement` | Recover independent settlement of a durably dispatched unknown refund, with original attempt/revision, exact identity and source version; no redispatch. |
| `IngBankEvidenceArchive.normalizeBankEvidenceCandidate` | Validate and canonicalize the exact actor, account, source-kind/format, digest and byte-length manifest. |
| `IngBankEvidenceArchive.createBankEvidenceArchive` | Build encrypted create-only archive using separate encryption and HMAC indexing keys. |
| `IngBankEvidenceArchive.createBankEvidenceArchive().identify` | Derive opaque object identity for a valid unverified candidate. |
| `IngBankEvidenceArchive.createBankEvidenceArchive().archive` | Check original bytes, encrypt and persist create-only; inspect existing/readback data rather than overwrite. |
| `IngBankEvidenceArchive.createBankEvidenceArchive().inspect` | Authenticate stored evidence and verify candidate identity, byte length and digest; no settlement verdict. |
| `IngBankEvidenceArchive.admitBankEvidence` | Authorize intake, establish original encrypted custody and exact committed manifest; host deduplicates account/source/digest. |
| `IngBankEvidenceArchive.auditBankEvidenceRecovery` | Compare versioned manifest and object inventories; detect missing, corrupt, unlinked and temporary artifacts without deleting them. |

### ANAF direct transport and response interpretation

| Public callable | Implemented behavior and boundary |
| --- | --- |
| `ANAFEfactura.createAnafClient` | Construct fixed test/production SPV client with issuer and bearer token, injectable fetch and bounded responses. |
| `ANAFEfactura.createAnafClient().upload` | Submit exact UBL Invoice or CreditNote XML using matching standard and B2B/B2C route; require positive upload acknowledgement. |
| `ANAFEfactura.createAnafClient().status` | Read processing status and optional validated download identifier for the original upload index. |
| `ANAFEfactura.createAnafClient().listMessages` | Read bounded SPV message list for the configured issuer; distinguish explicitly empty inbox from malformed or contradictory reply. |
| `ANAFEfactura.createAnafClient().download` | Download bounded raw archive bytes by validated download identifier; no signature claim. |
| `ANAFUploadResponse.parseAnafUploadAcknowledgement` | Interpret recognized ANAF XML acknowledgement and valid upload identity; otherwise return conservative unknown/rejection evidence. |
| `ANAFStatusEvidence.interpretAnafStatus` | Distinguish processing, ready, rejected and unknown responses; require valid download ID for final states. |
| `ANAFStatusEvidence.messagesForUpload` | Filter authenticated SPV messages by exact original upload index and valid message identity. |
| `ANAFValidation.detectFiscalValidationStandard` | Detect supported Invoice or CreditNote root and corresponding official validation standard. |
| `ANAFValidation.validateAnafXml` | Invoke the fixed official public validator with the appropriate document type; bound and interpret response without claiming legal correctness. |

### ANAF OAuth and issuer credential custody

| Public callable | Implemented behavior and boundary |
| --- | --- |
| `ANAFOAuthAuthorization.createAnafAuthorizationRequest` | Prepare an authorization-code request with browser-bound one-use state tied to the registered application and redirect URI. |
| `ANAFOAuthAuthorization.exchangeAnafAuthorizationCode` | Consume the stored state and exchange a valid authorization code once; return validated token data through the authorized flow. |
| `ANAFOAuth.refreshAccessToken` | Exchange refresh token, distinguish authorization rejection from ambiguity, validate token expiry and use JWT expiry only as an expiry fallback, not signature verification. |
| `ANAFOAuthRotation.rotateRefreshToken` | Acquire durable versioned refresh lease, bind version and ciphertext, invoke exchange, conditionally persist detached rotated credentials; expose access token only after confirmed persistence. |
| `ANAFOAuthRotation.rotateAnafCredentials` | Compose the ANAF refresh exchange with the durable rotation contract. |
| `ANAFIssuerCredentials.createIssuerCredentialCipher` | Create tenant/issuer-bound encrypted token key ring with version metadata. |
| `ANAFIssuerCredentials.createIssuerCredentialCipher().seal` | Encrypt access/refresh token payload for exact tenant, issuer, version and key. |
| `ANAFIssuerCredentials.createIssuerCredentialCipher().open` | Authenticate and decrypt a credential record against the expected issuer and tenant. |
| `ANAFIssuerCredentials.saveIssuerCredentials` | Persist a new encrypted version through conditional store operations; enforce expected scope and active record rules. |
| `ANAFIssuerCredentials.readIssuerCredentials` | Read and decrypt an active, correctly scoped credential record; inactive/missing records are not usable. |

### Romanian company and fiscal identity

| Public callable | Implemented behavior and boundary |
| --- | --- |
| `ANAFIdentity.hasValidCuiChecksum` | Verify Romanian CUI checksum and supported numeric structure. |
| `ANAFIdentity.normalizeCui` | Normalize a CUI including optional RO prefix and reject invalid checksum. |
| `ANAFIdentity.isoCountyCode` | Normalize Romanian county names/codes to ISO-style Romanian subdivision codes. |
| `ANAFIdentity.ciusCityName` | Normalize locality for the fiscal XML profile, including Bucharest sector handling. |
| `ANAFIdentity.normalizeCnp` | Validate personal identifier structure, calendar date and checksum; not proof of identity. |
| `ANAFIdentity.normalizeNationalIdCard` | Validate and normalize national identity-card series and number; not official identity verification. |
| `ANAFCompany.lookupCompany` | Lookup public ANAF v9 company data with exact CUI correlation, legal name, VAT/inactivity flags, raw register value and strictly typed available registered-office/address fields. |
| `ANAFCompany.parseRegistryIdentifiers` | Parse legacy/modern ONRC number structure and explicit ROONRC EUID without inventing identifiers or claiming register verification. |
| `ANAFBuyer.validateFiscalBuyer` | Validate company or individual buyer profile and structured fiscal address before use. |
| `ANAFBuyer.createFiscalBuyerCipher` | Create scoped buyer identifier cipher using authenticated encryption. |
| `ANAFBuyer.createFiscalBuyerCipher().seal` | Encrypt a sensitive buyer identifier for the configured scope. |
| `ANAFBuyer.createFiscalBuyerCipher().open` | Authenticate and decrypt the scoped identifier envelope. |
| `ANAFBuyer.snapshotFiscalBuyer` | Produce a persisted buyer snapshot with protected personal identifier where applicable. |
| `ANAFBuyer.displayFiscalBuyer` | Produce a masked display summary without exposing raw sensitive identifiers. |
| `ANAFBuyer.restoreFiscalBuyer` | Validate and restore a persisted snapshot through the scoped cipher; reject invalid or cross-scope input. |
| `ANAFSourcePreflight.prepareFiscalSourceCandidate` | Compare immutable confirmed order, buyer binding, pricing/version, approved tax profiles and monetary totals; produce fingerprinted candidate, not issuance permission. |

### UBL documents, credit notes, numbering and deadlines

| Public callable | Implemented behavior and boundary |
| --- | --- |
| `ANAFUBL.validateFiscalParty` | Validate party details required by the modeled non-VAT CIUS profile and return a diagnostic for malformed input. |
| `ANAFUBL.buildCiusXml` | Generate non-VAT Invoice or CreditNote XML with validated identity, dates, currency and bounded line inputs; preserve fractional unit prices, round each line half-up using scaled integers, sum rounded amounts, and return XML and upload standard. |
| `ANAFVatUBL.createInvoiceUbl` | Generate VAT-aware Invoice XML with validated parties, lines and tax totals. |
| `ANAFVatUBL.createCreditNoteUbl` | Generate VAT-aware CreditNote XML with original document reference and validated amounts. |
| `ANAFVatUBL.calculateFiscalTotals` | Calculate modeled line/net/VAT/gross totals in minor units and grouped tax subtotals from bounded, detached line records. |
| `ANAFVatUBL.sha256FiscalArtifact` | Calculate SHA-256 of the exact UTF-8 XML artifact. |
| `ANAFVatUBL.sha256FiscalArtifactBytes` | Calculate SHA-256 of raw artifact bytes without reserializing XML. |
| `ANAFReversal.validateFiscalReversal` | Validate proposed full or partial fiscal reversal against supported original facts and VAT constraints. |
| `ANAFReversal.buildFiscalCreditNote` | Construct supported credit-note draft from original fiscal document and explicit reversal reason. |
| `ANAFReversal.reserveFiscalCreditNote` | Reserve cumulative credit amount using immutable original invoice identity, XML hash and host transactional balance; never imply issuance or bank refund. |
| `ANAFNumbering.allocateFiscalNumber` | Normalize series/year, obtain durable next sequence from issuer-scoped host store and format a candidate invoice number. |
| `ANAFDeadline.calculateFiscalDueDate` | Calculate explicit calendar/business-day due date in UTC with caller-provided holiday calendar; no statutory policy inference. |

### Fiscal submission, recovery and official evidence

| Public callable | Implemented behavior and boundary |
| --- | --- |
| `ANAFSubmission.submitFiscalDocument` | Archive exact immutable XML, reserve issuer/standard/route, commit call-start and submit once; hold uncertain outcomes. |
| `ANAFSubmission.validateAndSubmitFiscalDocument` | Validate exact XML and matching standard through a trusted validator before write-ahead submission. |
| `ANAFSubmissionWorker.runFiscalSubmissionBatch` | Run bounded, explicitly enabled prepared-job batch with lease fencing and outcome accounting. |
| `ANAFReaper.reapExpiredFiscalAttempts` | Validate and detach the complete bounded batch before any transition, reject duplicate attempt IDs and count only literal committed acknowledgements; call-started operations stay uncertain. |
| `ANAFLateResponse.reconcileFiscalLateResponse` | Bind late authenticated receipt to original attempt and XML; record superseded-attempt incident rather than overwrite. |
| `ANAFRetryApproval.requestFiscalRetry` | Create evidence-bound explicit risk-accepted retry request. |
| `ANAFRetryApproval.approveFiscalRetry` | Require a distinct authenticated approver, stable decision revision, evidence digest and valid expiry instant before the fenced approval. |
| `ANAFRetryApproval.consumeFiscalRetry` | Atomically consume a valid approved retry permission once; host fences original attempt and competing operations. |
| `ANAFManualReconciliation.requestManualReconciliation` | Request operator reconciliation using original fiscal facts and independent evidence digest. |
| `ANAFManualReconciliation.approveManualReconciliation` | Approve with independent actor, current source revision/evidence and expiry; atomic host decision, no resend. |
| `ANAFArchiveEvidence.inspectFiscalZip` | Inspect bounded ZIP central/local headers, compressed and expanded contents, CRC and overlapping entry ranges; not signature verification. |
| `ANAFArchiveEvidence.archiveOfficialFiscalResponse` | Archive exact bounded official-response bytes, require exact readback and digest before invoking trusted signature-verifier port; report holds for uncertain custody. Integrity is not authenticity. |
| `ANAFOfficialEvidence.verifyOfficialFiscalEvidence` | Correlate status, SPV message, archive, external signature and authenticated signed issuer/document claims, then require exact committed audit readback. |
| `ANAFLocalArchive.createLocalFiscalArchive` | Create encrypted create-only artifact adapter for a protected canonical POSIX filesystem with pinned directory identity. |
| `ANAFLocalArchive.createLocalFiscalArchive().put` | Encrypt original bytes, atomically publish without overwrite, fsync and verify exact readback; identical replay only. |
| `ANAFLocalArchive.createLocalFiscalArchive().get` | Read bounded private regular file without following symlinks, verify directory identity, authenticate associated data and decrypt original artifact. |

### Financial audit chain

| Public callable | Implemented behavior and boundary |
| --- | --- |
| `FinancialAudit.createFinancialAuditChain` | Create deterministic HMAC-SHA256 chain helper with canonical typed event serialization. |
| `FinancialAudit.createFinancialAuditChain().sign` | Sign a canonical event linked to the previous digest. |
| `FinancialAudit.createFinancialAuditChain().verify` | Authenticate a signed event and expected predecessor. |
| `FinancialAudit.createFinancialAuditChain().verifyChain` | Verify ordered event linkage from a specified starting digest; linked-prefix verification does not prove completeness. |
| `FinancialAudit.createFinancialAuditChain().verifyCompleteChain` | Verify authenticated event snapshots against an independently trusted final sequence and digest checkpoint, including suffix deletion detection. |

### Public constants, error types and configuration

- `IngWebPay`: `RECURRING_TYPE`, `CURRENCY_CODES`, `DEFAULT_ING_TIMEOUT_MS`; `IngExplicitError` and `IngAmbiguousError` distinguish explicit local/provider outcomes from uncertainty. The client exposes `production` and `allowedHosts`.
- `IngStates`: `ORDER_STATUS_LABELS`, `PAID_ORDER_STATUS`; status codes alone do not grant fulfillment.
- `PaymentSafety.StaleSessions`: `DEFAULT_CHECK_AFTER_MS`, `DEFAULT_MANUAL_REVIEW_AFTER_MS`, `DEFAULT_PROVIDER_TIMEOUT_MS` define configurable reconciliation thresholds, not automatic release authority.
- `ANAFEfactura`: `AnafExplicitError`, `AnafAuthorizationError`, `AnafAmbiguousError` identify explicit, credential-related and uncertain failures.
- `ANAFOAuthAuthorization`: `ANAF_AUTHORIZATION_URL`, `ANAF_AUTHORIZATION_TOKEN_URL`, `AnafAuthorizationFlowError`; `ANAFOAuthRotation.VerifiedRefreshRejection` represents a confirmed refresh rejection.
- `ANAFValidation`: `ANAF_VALIDATOR_BASE_URL`, `AnafValidationUnavailable`; `ANAFUBL.IncompleteFiscalDataError` and `ANAFVatUBL.FiscalValidationError` distinguish invalid modeled fiscal input.
- `ANAFIdentity.INDIVIDUAL_PLACEHOLDER_ID` is an explicit modeled placeholder, not an authenticated personal identifier. `ANAFRetryApproval.FiscalReviewRequired` signals a decision requiring review. `FinancialAudit.AUDIT_GENESIS_DIGEST` identifies the audit chain starting digest.

### Internal implementation safeguards (not additional public APIs)

The callable catalog intentionally does not promote internal implementation details to public APIs. The implementation also includes strict JSON parsing that rejects duplicate keys (including equivalent escaped keys), strict ANAF header parsing, bounded OAuth response and token validation, timeout signals, fixed-host HTTPS transport, redacted errors, explicit receipt classification, input/economic validation, canonical serialization, registry structure parsing, bounded ZIP extraction and CRC checks, authenticated encryption, scoped fingerprints, exact byte hashing, XML escaping and fiscal line/tax rendering, filesystem safety and conditional recovery. Internal helper modules (`strictJson.ts`, `anafHeader.ts`, `anafTimeout.ts`, `oauthBody.ts`, `registryIdentity.ts`, `decisionSnapshot.ts`, `credentialAdmission.ts`) support these behaviors; registry parsing is intentionally re-exported as `ANAFCompany.parseRegistryIdentifiers`. Type-only `payment-status-matcher.ts` and `session-types.ts` describe injected status and session contracts. None of these helpers imply an additional network service or production persistence adapter.

## Integration boundaries

The SDK intentionally contains no application-specific Prisma/Drizzle schema, production database migration, worker scheduler, credentials, user management, billing product catalog or production environment configuration. Ports requiring an ACID implementation include:

- Transactional checkout reservation with a cross-process unique constraint on the live-order key.
- Subscription renewal-period claim uniqueness; claimed recurring jobs, consent and cancellation checks.
- Fiscal submission state, immutable XML archival, audit logs, tenant-scoped token storage and recovery.
- Independent operator identities and two-person approvals for explicitly risk-accepted fiscal retries.
- External provider trust-chain verification and signed-XML claims extraction for downloaded documents.
- Cumulative refund/credit reservations, original dispatch correlation, atomic settlement and manifest admission.
- Independently trusted audit checkpoints and exact committed evidence readback.

These are **required host integrations**, not features automatically supplied by installing the package.

## Not included / not certified

- No verified production payments, recurring billing, or actual ANAF invoice deliveries.
- No complete set of persistence adapters/migrations for particular database engines.
- No universal fiscal rules engine for all Romanian tax treatments, exemptions and complex partial corrections.
- No built-in official Ministry of Finance cryptographic signature verification.
- No unrestricted post-settlement bank refund API. Bank permissions and endpoint contracts must be checked.
- No external invoicing intermediary or third-party payment gateway integrations.
- No PDF rendering, user-facing dashboard or general-purpose accounting system.
- No guarantee that tests with synthetic provider fixtures reproduce the exact current live contract.

## Release verification

Use `npm run check` for the privacy gate, TypeScript typecheck, mocked regression tests and package build. For production adoption, additionally require verified sandbox/live provider contracts, database concurrency tests, invoice Schematron validation, operational authorization checks and incident/reconciliation procedures.

The support levels describe implemented source and test coverage in source, not a passing result for every current path. See [Security and functional verification](SECURITY-AND-PARITY-GATES.md) for measured results, acceptance criteria and limitations.

## Operational details and compatibility

`ANAFBuyer.restoreFiscalBuyer` validates persisted company and individual snapshots, decrypts identifiers only through the scoped server-side cipher, and rejects malformed or cross-scope evidence. New envelopes use v2 unambiguous scope encoding. Pre-v2 experimental envelopes must be migrated from authenticated source records; automatic ambiguous legacy decryption is not supported.

`ANAFDeadline.calculateFiscalDueDate` computes operational calendar or business-day deadlines using explicit caller policy and holiday data. It does not claim a statutory deadline or supply a legal holiday calendar.

`ANAFLocalArchive.createLocalFiscalArchive` provides encrypted local write-once custody for original XML and response packages, with private directory and file permissions, pinned directory identity, atomic no-overwrite publication and readback. Node.js pathname checks are not directory-descriptor-relative race protection; the host must prevent untrusted changes to the archive directory and ancestors. `ANAFManualReconciliation` provides matching document facts, evidence-bound independent operator approval and atomic host reconciliation; it does not assert official signature verification or resend a document.

`IngRefundSettlement` separates accepted refund dispatch from independently observed settlement. Its separate unknown-dispatch recovery function also permits independent settlement when the original response was lost, subject to durable attempt/revision and exact authenticated source correlation. Use it when provider acknowledgement does not prove funds have been returned. The authorized host supplies the actual transport, settlement source and transactional reservation/evidence store; no undocumented bank API is assumed.

`IngBankEvidenceArchive.auditBankEvidenceRecovery` compares complete versioned manifest and opaque object inventories, inspects encrypted originals, and reports missing, corrupt, unlinked and temporary artifacts. It is read-only and never authorizes settlement or deletion. `PaymentSafety.PaymentVerifier.reconcilePaymentRegistration` rebinds a persisted provider receipt and independently checks payment evidence; missing receipts require review, and contradictions to prior verified evidence are audited without downgrading it. No provider registration is available in the recovery path.

`IngCombinedEvidence.ensureAuthorizedCapture` composes authenticated preauthorization status, a durable single-use full-capture marker, explicit capture and independent exact-deposit verification. Unknown dispatch remains review-only; a subsequent authenticated positive status may reconcile it without repeating capture.

The non-VAT CIUS generator accepts RON/EUR and bounded document lines, validates calendar dates and XML text, requires a valid company issuer and preserves fractional unit prices. Preserve exact historical XML and digest; never replace the source of a prior fiscal operation with a newly rendered document. Official fiscal validation remains required.

The fiscal submission and refund orchestrators return conservative review outcomes when reservation or write-ahead acknowledgement is uncertain. Detached data snapshots and exact receipt checks protect identity and economic bindings across asynchronous calls; these controls do not replace authenticated host ports or transactionally committed persistence.
