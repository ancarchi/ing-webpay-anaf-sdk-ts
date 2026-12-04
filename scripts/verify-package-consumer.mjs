/**
 * Offline package-distribution gate. Installs the npm tarball in an isolated
 * synthetic consumer without publishing or contacting a bank or fiscal API.
 */
import assert from "node:assert/strict";
import { parsePackManifest } from "./npm-pack-manifest.mjs";
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const tmp = mkdtempSync(join(tmpdir(), "financial-sdk-consumer-"));
const consumer = join(tmp, "isolated-consumer");
function run(command, args, cwd) {
  execFileSync(command, args, {
    cwd, encoding: "utf8", stdio: "inherit",
    timeout: 120_000,
    env: { ...process.env, npm_config_audit: "false", npm_config_fund: "false" },
  });
}
try {
  if (!existsSync(join(root, "dist/index.js")) || !existsSync(join(root, "dist/index.d.ts"))) {
    throw new Error("Build the SDK before running verify:package");
  }
  const packJson = execFileSync("npm", ["pack", "--ignore-scripts", "--json", "--pack-destination", tmp, root], {
    cwd: root, encoding: "utf8", timeout: 120_000,
  });
  const entry = parsePackManifest(packJson);
  assert.ok(entry && typeof entry.filename === "string", "npm pack returned no package");
  const names = entry.files.map((value) => value.path);
  for (const required of ["package.json", "dist/index.js", "dist/index.d.ts", "README.md", "LICENSE", "NOTICE"]) {
    assert.ok(names.includes(required), "Missing packed file: " + required);
  }
  for (const path of names) {
    assert.ok(!/^(src|tests|examples|scripts|integration-tests|\.github)\//.test(path),
      "Non-distribution file leaked into npm tarball: " + path);
    assert.ok(!/(\.pem|\.p12|\.pfx|\.key|\.env)(\.|$)/.test(path),
      "Sensitive file leaked into npm tarball: " + path);
  }
  mkdirSync(consumer, { recursive: true });
  // Give npm an explicit, private project root instead of an uninitialized directory.
  writeFileSync(join(consumer, "package.json"), JSON.stringify({
    name: "synthetic-sdk-consumer", version: "1.0.0", private: true, type: "commonjs",
  }) + "\n", { flag: "wx" });
  const fixtureDir = join(root, "examples/consumer");
  for (const filename of ["consumer.cjs", "consumer.mjs", "consumer.ts", "consumer.mts", "tsconfig.json"]) {
    copyFileSync(join(fixtureDir, filename), join(consumer, filename));
  }
  run("npm", ["install", "--offline", "--ignore-scripts", "--no-audit", "--no-fund",
    "--no-save", "--package-lock=false", join(tmp, entry.filename)], consumer);
  const installed = JSON.parse(readFileSync(join(consumer, "node_modules", entry.name, "package.json"), "utf8"));
  assert.equal(installed.name, entry.name, "Installed package name mismatch");
  if (entry.version !== undefined) assert.equal(installed.version, entry.version, "Installed package version mismatch");
  run(process.execPath, [join(consumer, "consumer.cjs")], consumer);
  run(process.execPath, [join(consumer, "consumer.mjs")], consumer);
  run(process.execPath, [join(root, "node_modules/typescript/bin/tsc"), "--project", join(consumer, "tsconfig.json")], consumer);
  console.log("Packaged consumer PASS: CJS, Node ESM, TypeScript CJS + .mts, offline install and file allowlist");
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
