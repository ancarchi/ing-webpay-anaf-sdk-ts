import assert from "node:assert/strict";
import { test } from "node:test";
import { parsePackManifest } from "../../scripts/npm-pack-manifest.mjs";

const valid = { name: "ing-webpay-anaf-sdk-ts", filename: "ing-webpay-anaf-sdk-ts-0.1.0.tgz",
  files: [{path:"package.json"}, {path:"dist/index.js"}] };
test("accepts exactly one package in all three npm JSON envelopes", () => {
  for (const input of [valid, [valid], {[valid.name]: valid}]) assert.deepEqual(parsePackManifest(JSON.stringify(input)), valid);
});
test("rejects malformed, multiple, foreign or unsafe manifests", () => {
  for (const input of [null, [], [valid,valid], {}, {foreign:valid}, {[valid.name]:null},
    {[valid.name]:valid,foreign:valid}, {[valid.name]:{...valid,name:"foreign"}}, { ...valid, name:"foreign" },
    { ...valid, entryCount:3 }, { ...valid, version:"9.9.9" },
    { ...valid, version:"0.1.0",id:"foreign@0.1.0" },
    { ...valid, filename:"../foreign.tgz" }, { ...valid, filename:"foreign.tgz\n" },
    { ...valid, files:[] }, { ...valid, files:[{path:"../foreign"}] },
    { ...valid, files:[{path:"/absolute"}] }, { ...valid, files:[{path:"dist\\foreign"}] },
    { ...valid, files:[{path:"package.json"},{path:"package.json"}] }]) {
    assert.throws(() => parsePackManifest(JSON.stringify(input)));
  }
  assert.throws(() => parsePackManifest("not JSON"));
});

test("accepts the name-keyed npm response with consistent identity and file count", () => {
  const entry = {...valid,id:valid.name+"@0.1.0",version:"0.1.0",entryCount:2,bundled:[]};
  assert.deepEqual(parsePackManifest(JSON.stringify({[valid.name]:entry})),entry);
});
