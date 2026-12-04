/**
 * @file Public-release privacy and secret scanning gate.
 * @remarks Sensitive source identifiers are represented only by fingerprints.
 */
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
const root = fileURLToPath(new URL("../", import.meta.url));
const blockedFingerprints = new Set(["6372826b9be7c611c0a8e3c0184c908c84d18d58690cb63e42c58979e168b5c5","026447f259d3974a6aadaa2c03a0c63f51af56504000932f2afc3dce04ae2372","3f81079e71c8dc56002b6dd54c443e8c4e89f6cce8b4afd5a49ab3382a044a07","d8939933ee759548db51b7fbbb36134ef24b7917349f919ab879d2650acc34f8","a90833a38bd021a165c69016021240baf90bfc07391192ea2f3654099012200c","3bd46f16cf41f55abebd472e04bb45bc64b357f61a06f56352f5c8b117e4d999","b237aff6b7126b959eec7f6af255a6356e85b5238e7ab2e305979178022659be","350cb9c5ab2ac384cd44992208734e6c526be8bbc366d7abc48c12a571fc182c","ffb99f972ba824bf3ab611f85c9ac48ebab3ffed74b43789da0c86291f807fc7","65f07a68a8d4b95cb42dcc71e8b00c58d95a6bba2f2326eae70a0cb847a465f3","9a409d01ca77b7196dc0729f753976b152cb910e0ab47e2d6d0f894bdbfaebd2","6def4825882c2dca158f975c51be41faa993af1c53f501acf6a9b46d473e82ea","054575e105cfa4c91d2899339ed13109de956f008888465c455ea8774a30bbcb","7f4277eefe2d1cf2608c50438403e6fd61f23e6f810949a0d03a1e3200895677","6141696043853c80b2297aae466a2310dc731968cec1728f5741502dd8f49e91"]);
const exclude = new Set([".git", "node_modules", "dist", "coverage", ".cache"]);
const extensions = new Set([".ts", ".tsx", ".js", ".mjs", ".cjs", ".json", ".md", ".yml", ".yaml", ".toml", ".py"]);
const exceptions = new Set(["LICENSE"]);
let failures = 0;
function inspect(path) {
  const name = relative(root, path).replaceAll("\\", "/");
  if (exceptions.has(name)) return;
  const body = readFileSync(path, "utf8");
  const labels = body.toLowerCase().match(/[a-z][a-z0-9_-]*/g) ?? [];
  for (const label of labels) {
    const fingerprint = createHash("sha256").update(label).digest("hex");
    if (blockedFingerprints.has(fingerprint)) {
      failures++;
      process.stderr.write(`Disallowed internal-source label detected: ${name}\n`);
      break;
    }
  }
  // Generate checksum-valid synthetic tax identifiers at test runtime; literal
  // CNP-like values are not acceptable in public fiscal test fixtures.
  if (name.startsWith("tests/efactura/") && /\b[1-9]\d{12}\b/.test(body)) {
    failures++;
    process.stderr.write(`Literal personal-ID-like value in fiscal tests: ${name}\n`);
  }
  const sensitive = [
    /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/,
    /\bgh[pousr]_[A-Za-z0-9]{28,}\b/,
    /\bsk_live_[A-Za-z0-9]{10,}\b/,
    ...(name === "package-lock.json" ? [] : [/https?:\/\/github\.com\/[A-Za-z0-9_-]+\/(?!ing-webpay-anaf-sdk-(?:ts|py)\b)[A-Za-z0-9_.-]+/i]),
    /\/root\/[A-Za-z0-9_-]+\//,
    /\/home\/[A-Za-z0-9_-]+\//,
  ];
  if (sensitive.some(pattern => pattern.test(body))) {
    failures++;
    process.stderr.write(`Possible secret, private workspace path, or source-repo reference: ${name}\n`);
  }
}
function walk(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (exclude.has(entry.name)) continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) walk(path);
    else if (extensions.has(entry.name.slice(entry.name.lastIndexOf(".")))) inspect(path);
  }
}
walk(root);
if (failures !== 0) process.exit(1);
process.stdout.write("Public-content privacy gate PASS\n");
