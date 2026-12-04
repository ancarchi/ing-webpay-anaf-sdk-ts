import assert from "node:assert/strict";
import test from "node:test";
import {validateSnapshotTree} from "../scripts/export-clean-history.mjs";
const entry=(path,mode="100644",type="blob")=>({path,mode,type,sha:"a".repeat(40)});
test("allows only explicitly reviewed tracked files and omits the real-provider workflow",()=>{
  assert.deepEqual(validateSnapshotTree([entry("src/index.ts"),entry(".github/workflows/provider-readonly.yml")],["src/index.ts"]),["src/index.ts"]);
});
test("rejects unreviewed or missing tracked content",()=>{
  assert.throws(()=>validateSnapshotTree([entry("src/index.ts"),entry("secret.txt")],["src/index.ts"]));
  assert.throws(()=>validateSnapshotTree([],["src/index.ts"]));
});
test("rejects links, gitlinks, unsafe paths and executable entries",()=>{
  for(const value of [entry("src/index.ts","120000"),entry("src/index.ts","160000","commit"),entry("src/index.ts","100755"),entry("../escape"),entry("nested/.git/config"),entry(".env"),entry("secret.pem")]){
    assert.throws(()=>validateSnapshotTree([value],[value.path]));
  }
});
test("rejects duplicate allowlist entries and provider workflow inclusion",()=>{
  assert.throws(()=>validateSnapshotTree([entry("src/index.ts")],["src/index.ts","src/index.ts"]));
  assert.throws(()=>validateSnapshotTree([entry(".github/workflows/provider-readonly.yml")],[".github/workflows/provider-readonly.yml"]));
});
