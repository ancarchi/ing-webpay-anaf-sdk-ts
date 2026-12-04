# SDK integration tests — isolated evidence

These tests are not part of the distributable npm library. The fixtures contain no production database schema, customer records or live credentials.

## PostgreSQL 18 — executable acceptance

`integration-tests/postgres/run.mjs` imports the real compiled SDK functions:
including payment initiation and verification, full capture, refunds and independent settlement, renewal and recurring charges, fiscal submission and workers, OAuth rotation, numbering, credit reservation, manual reconciliation, audit and bank evidence admission.

It implements **synthetic test-only** versions of their injected persistence ports using PostgreSQL transactions, partial unique indexes, transaction-scoped advisory locks, conditional updates, immutable binary archive and a transactional audit table. Unlike in-memory mocks, separate `psql` processes race against the **same real database**.

Test cases cover:
- Concurrent checkout reservation with exactly one synthetic provider-create call; immutable payment facts; stale-close refusal.
- Bank timeout/manual-review gate against duplicate checkout initiation.
- Concurrent fiscal write-ahead submission with exactly one synthetic external POST.
- Lost ANAF response; accepted receipt that cannot be committed; safe replay fencing.
- Transaction rollback if call-start audit insertion fails, before outbound POST.
- Concurrent leased worker claims with `SKIP LOCKED`, shared claim ownership and one synthetic handler.
- OAuth exchange concurrency, expired/foreign leases and process loss before credential persistence.
- Exactly-one renewal claim, revoked consent, recurring debit process loss and stale status workers.
- Concurrent refund caps, lost acknowledgement, independent settlement of unknown dispatch and no redispatch.
- Single-use capture and independent capture recovery.
- Unique numbering, HMAC audit chain concurrency/rollback, late fiscal receipt versus retry and independent manual reconciliation.
- Cumulative credit-note reservation, buyer/economic mismatch, immutable B2B/B2C route and bank manifest deduplication.
- Integrated compiled SDK checkout, authenticated synthetic bank evidence, UBL, ANAF upload and exact SPV archive.

The suite covers 35 synthetic PostgreSQL scenario families; no live provider certification is implied.

**Scope:** These are integration tests of selected contracts and a reference *test adapter*, not evidence that adapters in other applications or an actual provider are production-ready. They never make external HTTP requests. Test data are generated locally. A separate destructive disposable database is mandatory.

### Run locally

Prerequisites: Node 20+, `psql` on PATH, and an **isolated** PostgreSQL database named exactly `sdk_integration_test`. Only use a disposable instance; `schema.sql` drops and recreates the `sdk_test_*` fixtures.

```bash
npm ci
npm run build
PGHOST=127.0.0.1 PGPORT=5432 PGUSER=sdk_fixture \
  PGPASSWORD=<test-only-password> PGDATABASE=sdk_integration_test \
  SDK_TEST_DB_CONFIRM=synthetic-disposable npm run test:integration:postgres
```

The [PostgreSQL integration workflow](../.github/workflows/integration-postgres.yml) runs against a PostgreSQL 18 service automatically in CI. The ordinary `npm run check` remains a fast, database-free gate.

## ING / ANAF — approved UAT read-only checks

`integration-tests/providers/sandbox-readonly.mjs` exposes only:
- ING `getOrderStatusExtended.do` against the SDK's fixed **UAT** host, using an already approved test order.
- ANAF `listaMesajeFactura` (one day) and optional `stareMesaj` against the SDK's fixed **test** host.

There is **no** charge, payment registration, preauthorization, capture, reversal, refund, OAuth exchange, XML upload or third-party invoice issuance. Read-only tests confirm only basic authenticated interoperability; they do **not** certify fiscal signatures, live commerce or legal correctness.

Never run against customer order IDs or real personal data. Require provider authorization, an explicit operator approval phrase, and secrets injected through an approved secret manager or separately protected provider-specific environments. Do not print token values, raw provider results or fiscal message content.

For local authorized invocation, after building and **after configuring only the selected provider's credentials**:
```bash
SDK_PROVIDER_READONLY_APPROVED=I_HAVE_AUTHORIZED_READ_ONLY_UAT_TESTS \
SDK_PROVIDER_ENVIRONMENT=uat \
node integration-tests/providers/sandbox-readonly.mjs ing
```
Substitute `anaf` and its approved ANAF test credentials for the other provider. Both modes fail closed if required variables are missing. The local read-only harness requires approved test credentials and explicit authorization. Offline tests do not use provider credentials.

### Prevent accidental provider use

- CI runs `npm run test:provider:contracts` with **only injected mocked transports**. These tests assert the exact HTTPS UAT/TEST hostnames, endpoint paths, request methods, non-redirect behavior, required authentication headers and fail-closed JSON handling.
- If a maintainer independently configures an authorized manual workflow, use **separate GitHub Environments** and only loads the selected provider's secrets. Configure environment-level access rules, required reviewers (preferably distinct from the triggering operator), and environment-scoped secrets **before** any manual dispatch; an environment name alone does not enforce review.
- Never copy real bank/API credentials into repository code, GitHub Issues, workflow inputs or chat. The approval phrase is an intentional guard, **not proof of provider authorization**.
- The ING status query is an HTTP POST form to a read-only `getOrderStatusExtended.do` endpoint; no `register.do`, `deposit.do` or `reverse.do` calls are made.
- The ANAF read-only calls are limited to `listaMesajeFactura` and, when a synthetic or explicitly approved test upload index is available, `stareMesaj`. An unknown HTTP-200 envelope is **not** an empty inbox.
- Official sources: [ING WebPay e-commerce guide](https://ing.ro/dam/ingro/doc/contractuale/pers-juridice/en/Annex-E-commerce-Services-Guide.pdf) and [ANAF OAuth integration guide](https://static.anaf.ro/static/10/Anaf/Informatii_R/API/Oauth_procedura_inregistrare_aplicatii_portal_ANAF.pdf).
- No live provider UAT certification is claimed.

## ANAF endpoint verification boundary

The [official ANAF e-Factura URL directory](https://static.anaf.ro/static/10/Anaf/Informatii_R/Servicii_web/url_eFactura.html) lists `webserviceapl.anaf.ro` with fixed `test/FCTEL/rest` and `prod/FCTEL/rest` routes for upload, status, messages and downloads. The SDK host constants and mocked contract assertions match that directory. This is **documentation-grounded only**: no authenticated provider calls were made.

Do not auto-fallback to alternate hosts or follow redirects with bearer credentials. Actual interoperability and issuer access require separately authorized sandbox tests.

## Application-launch integration acceptance (separate scope)

Real provider responses, official ANAF signature and signed-document identity verification, multi-process recovery under the consumer's actual schema, supplier approval and qualified fiscal review require separate authorized application acceptance. See [security and verification](../docs/SECURITY-AND-PARITY-GATES.md).

## Advanced offline verification

The advanced harness uses the existing locked toolchain and Node built-ins; it adds no runtime or development dependencies. It runs reproducible seeded generated properties and parser mutation inputs, not a claim of equivalence to fast-check or coverage-guided fuzzers. The generated tests use compiled SDK functions and explicitly deny global fetch.

```bash
npm ci --ignore-scripts
npm run build
npx --no-install jest --runInBand --coverage --collectCoverageFrom='src/**/*.ts' --coverageReporters=text --coverageReporters=json-summary --coverageReporters=json
SDK_ADVANCED_REPORT=coverage/advanced.json node integration-tests/advanced/generated.mjs all
node integration-tests/advanced/mutation.mjs
```

The generated verification suite is configured for 10,000 cases for each of seven properties (70,000 total), including an independent scaled-integer CIUS line-rounding oracle, and 100,000 inputs for each of four parser campaigns (400,000 total). These are configured case counts. The renewal, vault and audit properties also recompute canonical commitments independently. The seed and failing case are printed for reproduction. The load/stress probes measure synthetic in-process checkout contention with 32 and 256 concurrent calls per batch. They are not a database throughput benchmark; the real PostgreSQL integration suite is separate. CI retains detailed coverage and generated reports.

The mutation runner enumerates strict equality, relational and logical binary substitutions across all TypeScript sources using the TypeScript AST and defaults to a diagnostic 12-mutant interleaved sample. It first establishes the pristine full assertion inventory and then a pristine related-suite selection per source file. Each mutant runs those same fixed suite paths in an isolated temporary source copy; changed, removed, skipped or added assertions, runtime suite errors, missing tests and timeouts cannot count as valid kills or survivors. The parser liveness regression is included explicitly. Reports distinguish killed, surviving, no-test, timeout and infrastructure-error outcomes. The full enumerated operator population can run across eight disjoint shards. The dedicated trust-boundary regression suite exercises invalid runtime values, malformed receipts, foreign checkout URLs and fail-before-ledger-read checks. It is an internal adversarial exercise, not an independent penetration test. This is a restricted operator family, not a complete Stryker campaign; run the entire enumerated population in a dedicated disposable runner by setting SDK_MUTATION_LIMIT=0, optionally with SDK_MUTATION_SHARDS and SDK_MUTATION_SHARD (zero-based). Preserve separate reports per shard; do not extrapolate a sample score to the whole repository.

The acceptance target is at least 95% of the full enumerated mutation population with zero timeouts, errors and no-test outcomes. No sample extrapolation or survivor exclusion is permitted. See [security and verification](../docs/SECURITY-AND-PARITY-GATES.md) for the measured results and their scope.

### Full mutation acceptance — source-bound reports

Run only on an explicitly authorized clean candidate checkout with the reviewed locked toolchain already installed. Build and execution evidence must correspond to the same reviewed revision.

```bash
node --test integration-tests/advanced/verify-mutation.test.mjs

# Use a fresh private evidence directory outside the checkout.
EVIDENCE="$(mktemp -d)"
for shard in 0 1 2 3 4 5 6 7; do
  SDK_MUTATION_LIMIT=0 SDK_MUTATION_SHARDS=8 SDK_MUTATION_SHARD="$shard" \
    SDK_MUTATION_REPORT="$EVIDENCE/mutation-$shard.json" \
    node integration-tests/advanced/mutation.mjs || exit 1
done

node integration-tests/advanced/verify-mutation.mjs \
  "$EVIDENCE"/mutation-*.json > "$EVIDENCE/mutation-gate.json"
```

The verifier reconstructs the exact source AST mutant inventory, checks every shard and row in canonical order, candidate revision and hashes, toolchain identity, pristine assertion IDs, observed test-ID hashes, actual failed assertion IDs and counts. All outcomes must be killed or survived, and the total killed must reach the integer ceiling of 95% of the entire current inventory. A sample or an individual shard cannot authorize acceptance. Reports bind checked files and claim outcomes, not an independently authenticated execution attestation. Retain the logs and have the reviewer run the command on an isolated trusted runner. A pass sets only the mutation gate, never release acceptance. The generated advanced report also records the candidate and distribution hashes before and after the run; hash binding alone does not establish that the distribution was built from the candidate. Verify build provenance independently.

The restricted operator family remains unchanged; do not lower the threshold or remove tests/mutants merely to reach it.

### Continuous endurance verification

On an isolated nonproduction runner, install with the lockfile, build and run:

```bash
mkdir -p coverage
SDK_ENDURANCE_SECONDS=86400 SDK_ADVANCED_REPORT=coverage/endurance.json node integration-tests/advanced/generated.mjs endurance > coverage/endurance.log 2>&1
```

The test uses only disposable process-local fixtures and synthetic provider results. It asserts one dispatch per checkout identity, including lost response cases, and measures throughput, batch latency, process RSS and event-loop delay. Run with external resource monitoring and a persistent terminal or service on the isolated runner. A completed report is required before claiming 24-hour stability; no real bank or fiscal endpoints may be contacted. No independent third-party penetration-test attestation is implied.
