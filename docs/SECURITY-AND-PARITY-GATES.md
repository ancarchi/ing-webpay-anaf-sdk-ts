# Security and functional verification

**Status: EXPERIMENTAL / OFFLINE VERIFICATION AVAILABLE / NOT PRODUCTION-CERTIFIED.** This is a capability and evidence matrix, not an exhaustive proof of all source paths or a provider approval.

## First principles

- Distinguish direct provider transport, domain-level orchestration, host ACID persistence, and third-party invoicing intermediaries.
- Provider HTTP 200 never proves money received, tax state known, official document authenticity or authorized submission.
- Never include application-specific database migrations, tenant IDs, credentials, production fixtures, trade secrets or proprietary workflows in reusable SDK source.
- A timeout after an irreversible provider POST means **unknown**, not `safe_to_retry`.
- Mocked transports validate SDK logic but cannot prove official provider acceptance.

## Functional capability assessment

| Feature family | SDK implementation | Evidence and remaining gap |
| --- | --- | --- |
| ING checkout / preauth / capture | Direct server-side transport and safety modules | Merchant capability controls and offline test contracts; authorized UAT not run |
| ING status / paid decision | Basic and extended status readers; original amount, currency, order and deposit matching | Real bank reconciliation and accounting data not validated |
| ING recurring and binding | Encrypted binding abstractions, consent and period reservations | Host multi-process storage and bank merchant rights pending |
| ING reversal | Explicitly gated provider operation | Merchant-specific bank entitlement unconfirmed |
| ING refund | Authorized durable reservation, independent settlement and lost-response recovery | Supported refund transport and independent authenticated bank settlement source required |
| Bank archive | Encrypted quarantine, manifest admission, deduplication and recovery inventory | Unverified source custody; does not authorize settlement |
| Fiscal credit/deadline | Cumulative credit reservation and explicit policy-driven due date | Host supplies authenticated original invoice and applicable legal policy |
| Fiscal reconciliation and custody | Encrypted write-once local archive, manual two-operator decision and exact evidence readback | Host supplies protected storage, independent actors and trust ports |
| ANAF Invoice / CreditNote | UBL generators, preflight, validation adapters | Tax law and exact live schema verification pending |
| ANAF OAuth and multiple issuers | OAuth helpers, encrypted custody / rotation ports | Host keys, transactional token stores and authorized credentials not tested |
| ANAF upload / status / messages / download | Direct fixed-host client and guarded response interpretation | URLs aligned to official endpoint directory; tests offline only |
| ANAF submission / leases / recovery | Write-ahead orchestration and late-response evidence | Real PostgreSQL test adapters covered; each consumer's production DB remains outside the SDK |
| ANAF signed archive | Evidence and external trust-verifier contracts | Official seal trust chain and independently authenticated signed identity are NOT implemented |
| ANAF company / ONRC identity | Public company lookup, legacy/modern RC parsing, explicit EUID only | Returned CUI equality, explicit VAT/inactivity flags and bounded body required; no ONRC register attestation |
| Billing through other invoicing platforms | Not part of direct ING/ANAF provider SDK | Platform-specific transports, invoices and reconciliation belong to their individual integrations |

## Security acceptance gates

1. **Company-substitution defense:** request CUI must match the returned general-record CUI. Contradictory/multiple or unknown `found/notFound` results fail closed.
2. **Fiscal evidence completeness:** unknown VAT status, inactivity flag or legal company name must never become valid negative/empty information.
3. **Remote response hygiene:** bound size, reject redirects, omit ambient credentials/referrers, suppress raw transport errors and reject malformed envelopes.
4. **Bank duplicate protection:** cross-process active order uniqueness and immutable amount/currency plus durable reconciliation before granting entitlements.
5. **Fiscal duplicate protection:** immutable original XML hash and audit committed before outbound POST, with fencing and read-only recovery after crashes.
6. **Refund policy:** no transport invoked without merchant capability, domain authorization and a durable reservation against captured-minus-refunded totals.
7. **Credential separation:** configure separate protected environments for bank and fiscal credentials; automated offline tests never use live credentials.
8. **Provider authorization:** no automatic ING enrollment or ANAF OAuth application registration.
9. **Distribution privacy:** exclude credentials, proprietary application logic, personal data and deployment configuration from source and package distribution.

## Evidence ladder and limitations

| Level | Evidence | Assessment |
| --- | --- | --- |
| A — scoped static review | Reviewed direct provider behaviors, financial orchestration and host boundaries; identified gaps addressed | Bounded review, not exhaustive semantic certification |
| B — mocked tests and packaged consumers | TypeScript unit tests, injected fake transports, source privacy checks and npm tarball installed offline | Covered by GitHub CI |
| C — actual relational database | Isolated PostgreSQL 18 against synthetic ACID ports, concurrent operations and crash-after-POST simulation | Covered by separate CI, but **not** any real host application schema |
| D — exhaustive proof and live trust | Complete semantic coverage, provider-authorized UAT, official signatures and production recovery | **Not certified**; independent application acceptance required |

## Acceptance scope: offline SDK versus application launch

- Use the public [feature inventory](FEATURES.md) and SDK types/tests as the integration contract. The SDK implements the documented contracts; exhaustive semantic coverage is not claimed.
- Verify each consumer's actual transactional adapters against crash, concurrency, lease fencing, and captured/refunded limits.
- At authorized application launch, supply the official trust anchor, seal/signature profile, verified signed-XML claim reader and negative/positive provider samples. This is a deployment dependency, not a missing offline verification port.
- Provider activation, live validation and real money-moving tests require separate authorization at application launch.
- Review applicable license obligations and source provenance before distribution. Signed release attestations are not currently provided.

**Do not activate provider services, register OAuth applications, run live transactions or publish packages without the relevant authorization.**

The SDK is designed for independent application developers, including commercial and open-source consumers. Provider trust material, actual credentials and production database adapters remain deployment responsibilities. Offline test evidence is not proof of all possible behaviors or legal authorization.

## Offline cryptographic evidence acceptance boundary

The offline SDK implements the exact receipt/status/SPV correlation, bounded archive inspection and digest readback, independently trusted `OfficialPackageVerifier` and `VerifiedFiscalClaimsReader` contracts, signed issuer/document identity matching and confirmed audit persistence. The verifier must authenticate the actual Ministry signature and chain for the exact bytes, reject untrusted or revoked signers under the applicable profile, and validate the relevant signed document rather than arbitrary XML. The claims reader must extract identity from those same authenticated bytes. Missing, false, throwing or conflicting ports fail closed. The trust profile, authentic samples and official anchor are supplied and validated at application launch; no substitute or bundled official signature implementation is claimed. This fulfills the scoped offline verification contract; the actual official trust material remains external. Live cryptographic verification is not certified.

## ING offline hardening acceptance controls

The verification scope includes transport fixed-origin and bounded responses; explicit operation acknowledgement; conflicting evidence rejection; economic identity, bank binding and capture matching; durable checkout and recovery; consent and exactly-one renewal; lease-fenced recurring outcomes; encrypted bank-source custody; and authorization-gated refund dispatch and independent settlement. Combined evidence must never let one contradictory observation override another. The recurring store receives the lease holder and provider order identity for fenced writes. The offline tests and disposable PostgreSQL fixture exercise these boundaries. Merchant rights, real provider responses and consumer production persistence are application-launch responsibilities, not additional offline SDK acceptance criteria.

## ANAF offline hardening acceptance controls

The verification scope covers immutable issuer/route identity and content, bounded provider responses, strict XML/JSON envelopes, explicit positive upload receipt, SPV correlation, archive integrity, protected OAuth state and durable rotation, write-ahead transitions, worker fencing, retry approval and late receipts, fiscal identity/preflight and external signature trust boundary. Tests use synthetic provider transports and disposable PostgreSQL. Actual authorized SPV access and official trust material remain application-launch responsibilities, not additional offline criteria.


## Offline verification summary

| Verification | Maintainer-reported result |
| --- | --- |
| Regression | 1,112 passing tests in 42 suites |
| Full mutation | 2,722/2,854 killed (95.37%); 132 survivors; eight shards; zero invalid outcomes/timeouts; PASS |

The regression and mutation measurements describe the tested v0.1.0 implementation. These are isolated maintainer-reported results, not independent attestations or live provider/production throughput evidence.

The test harness also supports unit coverage, generated properties, parser fuzzing, synthetic load/stress, 35 PostgreSQL scenario families, dependency checks and offline package-consumer verification. Exact-release evidence must be evaluated for the intended artifact. Independent penetration testing is not certified.

## Independent security review

An independent authorized reviewer should map exported functions and their financial, identity, credential, storage and network boundaries; challenge monetary authorization, duplicate dispatch, tenant isolation, stale leases, lost acknowledgements, malformed runtime values, arithmetic, strict JSON/XML, ZIP extraction, redirects, encryption and audit integrity. Use only isolated synthetic fixtures; never probe live providers or use real secrets without authorization. Record the reviewed SDK version, test commands, results, affected functions and reproducible evidence. Report untested surfaces explicitly. Resolve critical/high findings in scope and rerun relevant regression, adversarial, QA, use-case, edge-case, evaluation and end-to-end tests before acceptance. Do not infer a security certification from passing offline tests.

## Current verification methodology

The full mutation acceptance gate reconstructs the canonical restricted-operator inventory from clean source, requires every shard and exact ordered mutant, compares pristine and observed assertion identities, rejects missing tests, infrastructure errors and timeouts, and requires at least 95% actual assertion kills. Only complete evidence for the reviewed source satisfies the gate.

The generated campaign is configured for seven properties (70,000 cases at default settings) and four parser campaigns (400,000 inputs). It checks non-VAT invoice and credit-note line rounding against independent scaled integers, recomputes renewal SHA-256, vault and audit HMAC, and records source and distribution identities before and after the campaign. Unit fixtures independently verify bank object identity. These are configured checks. Hash-bound reports do not establish trusted execution or source-to-build provenance without independent verification.

Security boundaries include immutable identity snapshots, strict receipt schemas, conservative handling of uncertain write acknowledgements, key separation, canonical ciphertext envelopes and exact archive readback. The optional local archive requires a protected private filesystem; pathname identity checks do not provide immunity to concurrent untrusted directory replacement. Preserve canonical historical ciphertext and original fiscal XML rather than rewriting records after validation or rendering changes.

See [local mutation acceptance](../integration-tests/README.md#full-mutation-acceptance--source-bound-reports). Release approval still requires exact-candidate evidence review and independent security acceptance. Continuous endurance evidence must be verified for the intended release artifact. Live provider approval is separate.
