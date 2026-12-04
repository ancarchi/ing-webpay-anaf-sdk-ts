# Supply chain controls (experimental SDK)

The SDK declares no runtime npm dependencies. Development dependencies remain part of the build trust boundary.

- Install using the lockfile and `npm ci --ignore-scripts`.
- Offline policy requires matching manifest and lock metadata, development-only entries, HTTPS official npm registry tarballs, SHA-512 integrity, reviewed license labels and an explicit install-script allowlist. The package is marked private to prevent accidental registry publication.
- CI actions and the PostgreSQL integration image use immutable identifiers; checkout credentials are not persisted.
- Provider credentials must never be available to dependency installation, compilation or automated offline tests.
- Runtime and full-tree npm audit gate all reported advisory severities. Registry or malformed evidence errors fail closed.
- Generate CycloneDX runtime and full SBOM, dependency license inventory and reproducible distribution evidence.

## Dependency selection

The lockfile uses explicit transitive overrides for glob and minimatch to address reported development dependency advisories. These overrides cross upstream semver ranges; retain regression tests and remove overrides only after upstream dependency resolution and advisory verification support doing so. Advisory results are point-in-time; audit the exact locked dependency set.

## Distribution verification

The distribution workflow compares two independently installed clean builds and npm tarballs per supported Node version. It records file and tarball hashes, tests package consumers and inventories dependency license and notice files. This tests reproducibility within a runner, not across all operating systems or compiler versions.

Missing texts and platform-specific absent optional packages are explicitly inventoried, not treated as legally cleared. The license tooling retrieves exact registry tarballs for missing installed texts and absent platform entries, verifies SHA-512 integrity, and reads selected members without executing package code. README candidates are not a substitute for verified license texts.

Review applicable notices, actual license obligations and source provenance before redistribution. No installed development dependency tree is bundled in the SDK package. Automated inventory is not legal clearance or a signed release attestation. Publishing source and publishing an npm package are separate operations.
