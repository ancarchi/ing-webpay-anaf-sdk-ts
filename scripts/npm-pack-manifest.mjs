import assert from "node:assert/strict";
import { basename } from "node:path";

/** Admit exactly one npm pack manifest, whether npm returns an array, direct object or name-keyed object. */
export function parsePackManifest(raw) {
  const decoded = JSON.parse(raw);
  const packageName = "ing-webpay-anaf-sdk-ts";
  let entries;
  if (Array.isArray(decoded)) {
    entries = decoded;
  } else if (decoded && typeof decoded === "object" && !Object.hasOwn(decoded, "name")) {
    // Newer npm versions key pack results by package name.
    const keys = Object.keys(decoded);
    assert.deepEqual(keys, [packageName], "Expected exactly one named packed package");
    entries = [decoded[packageName]];
  } else {
    entries = [decoded];
  }
  assert.equal(entries.length, 1, "Expected exactly one packed package");
  const entry = entries[0];
  assert.ok(entry && typeof entry === "object" && !Array.isArray(entry), "Invalid npm pack manifest");
  assert.equal(entry.name, packageName, "Unexpected package name");
  assert.ok(typeof entry.filename === "string" &&
    /^[A-Za-z0-9._-]+\.tgz$/.test(entry.filename) &&
    basename(entry.filename) === entry.filename && !/[\r\n]/.test(entry.filename), "Invalid packed filename");
  assert.ok(Array.isArray(entry.files) && entry.files.length > 0, "Missing packed file inventory");
  if (Object.hasOwn(entry, "entryCount")) {
    assert.equal(entry.entryCount, entry.files.length, "Packed file count mismatch");
  }
  if (Object.hasOwn(entry, "version")) {
    assert.ok(typeof entry.version === "string" && /^[0-9A-Za-z.+-]+$/.test(entry.version) &&
      !/[\r\n]/.test(entry.version), "Invalid package version");
    assert.equal(entry.filename, packageName + "-" + entry.version + ".tgz", "Packed filename mismatch");
    if (Object.hasOwn(entry, "id")) assert.equal(entry.id, packageName + "@" + entry.version, "Packed ID mismatch");
  }
  const names = new Set();
  for (const file of entry.files) {
    assert.ok(file && typeof file.path === "string" && file.path.length > 0 &&
      !/[\\\x00-\x1f\x7f]/.test(file.path) &&
      file.path.split("/").every(p => p && p !== "." && p !== "..") &&
      !names.has(file.path), "Invalid or duplicate packed file path");
    names.add(file.path);
  }
  return entry;
}
