# SDK distribution and public release

The SDK is designed for independent use under Apache-2.0. Source distribution and registry publication are separate from live provider activation.

## Verify a source distribution

Use a clean source checkout on an isolated Linux build machine with Git and cached locked npm dependencies:

~~~bash
npm ci --ignore-scripts
node --test integration-tests/clean-history.test.mjs
node scripts/export-clean-history.mjs /tmp/sdk-export
~~~

The export utility selects only explicitly reviewed paths, excludes the optional provider-specific manual workflow, rejects symlinks, submodules, executable files, unsafe paths and unexpected files, and verifies the isolated source and npm package. It runs the full SDK checks using offline dependency installation. Review the resulting source archive and package before distribution.

Outputs include a source archive (`sdk-source.tar.gz`), an isolated Git bundle, a tested npm tarball and a verification manifest. Verification manifests and build artifacts are for the release operator; do not redistribute artifacts containing sensitive metadata. Update the explicit path inventory when adding or removing reviewed files. Automated privacy checks do not replace a source-ownership or license review.

## Release requirements

Review the exact distribution contents, source provenance, dependency notices, test results and package metadata. Keep customer data, credentials, deployment identifiers and proprietary application logic out of public distributions. Do not publish unreviewed artifacts. The SDK emits CommonJS with TypeScript declarations and Node ESM interoperability. The npm manifest retains `private: true` to prevent accidental registry publication. Publication to a registry requires a separate decision.

Provider-specific authorization, trust material, consumer database integration and applicable fiscal review remain deployment responsibilities. No production certification is claimed.
