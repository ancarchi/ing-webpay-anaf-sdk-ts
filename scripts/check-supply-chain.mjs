/** Offline fail-closed lockfile policy. No registry calls. */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
const allowedLicenses = new Set(["Apache-2.0","MIT","ISC","BSD-3-Clause","Apache-2.0 AND MIT","CC-BY-4.0","BSD-2-Clause","BlueOak-1.0.0","(MIT OR CC0-1.0)"]);
const allowedScripts = new Set(["node_modules/@parcel/watcher","node_modules/@swc/core"]);
const canonical = value => JSON.stringify(Object.entries(value ?? {}).sort(([a],[b])=>a < b ? -1 : a > b ? 1 : 0));
export function inspectSupplyChain(manifest, lock) {
  const problems = [];
  const root = lock?.packages?.[""];
  if (manifest.private !== true) problems.push("package must remain private pending release approval");
  for (const field of ["dependencies","optionalDependencies","peerDependencies","bundledDependencies","bundleDependencies"]) {
    if (Object.keys(manifest[field] ?? {}).length || Object.keys(root?.[field] ?? {}).length) problems.push("unexpected runtime dependency field: "+field);
  }
  if (lock?.lockfileVersion !== 3 || !root || lock.name !== manifest.name || lock.version !== manifest.version ||
      root.name !== manifest.name || root.version !== manifest.version ||
      canonical(root.devDependencies) !== canonical(manifest.devDependencies)) problems.push("manifest/lock mismatch");
  const packages = Object.entries(lock?.packages ?? {}).filter(([path])=>path!=="");
  for (const [path,item] of packages) {
    if (!path.startsWith("node_modules/") || item.dev !== true || item.link === true || item.inBundle === true) problems.push("unexpected package scope: "+path);
    let url;
    try { url = new URL(item.resolved); } catch {}
    if (!url || url.origin !== "https://registry.npmjs.org" || url.username || url.password || url.search || url.hash) problems.push("unapproved registry: "+path);
    if (typeof item.integrity !== "string" || !/^sha512-[A-Za-z0-9+/]{86}==$/.test(item.integrity)) problems.push("missing strong integrity: "+path);
    if (!allowedLicenses.has(item.license)) problems.push("unreviewed license metadata: "+path);
    if (item.hasInstallScript && !allowedScripts.has(path)) problems.push("unreviewed install script: "+path);
  }
  return {problems,packages:packages.length,runtime:packages.filter(([,item])=>item.dev!==true).length};
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const manifest=JSON.parse(readFileSync(new URL("../package.json",import.meta.url),"utf8"));
  const lock=JSON.parse(readFileSync(new URL("../package-lock.json",import.meta.url),"utf8"));
  const result=inspectSupplyChain(manifest,lock);
  if(result.problems.length) { console.error(result.problems.join("\n")); process.exitCode=1; }
  else console.log("Supply chain lockfile PASS: "+result.packages+" development entries, "+result.runtime+" runtime entries");
}
