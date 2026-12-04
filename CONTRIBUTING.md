# Contributing

This library welcomes independent, original contributions from developers integrating ING WebPay or Romanian e-Factura under Apache License 2.0. Useful contributions include documented provider contracts, interoperability improvements, fiscal fixtures, transactional port examples, and reproducible regression tests.
Describe proposed behavior and attach synthetic, mocked tests for payment and fiscal flows.
Do not disclose confidential information, contract-specific bank material, tokens, taxpayer data or code without redistribution rights.
Review both documented provider behavior and error cases. Never infer a successful payment or fiscal upload solely from an HTTP 200.
Run `npm ci --ignore-scripts` and `npm run check` before submitting a pull request. Include the affected public export, expected behavior, synthetic negative cases and any API compatibility impact. For storage or concurrency changes, include a disposable PostgreSQL regression where appropriate. Do not require real credentials to reproduce a bug.
Contributors retain rights to their original contributions; section 5 of Apache 2.0 governs intentionally submitted patches unless separately agreed.

Follow [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md). For vulnerability reporting, use [SECURITY.md](SECURITY.md).
