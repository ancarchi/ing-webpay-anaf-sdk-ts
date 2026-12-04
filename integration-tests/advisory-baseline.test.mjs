import assert from "node:assert/strict";
import {test} from "node:test";
import {inspectAdvisories} from "../scripts/check-advisory-baseline.mjs";
const report=(vulnerabilities={})=>({auditReportVersion:2,vulnerabilities,metadata:{vulnerabilities:{
  ...Object.fromEntries(["info","low","moderate","high","critical"].map(k=>[k,Object.values(vulnerabilities).filter(v=>v.severity===k).length])),
  total:Object.keys(vulnerabilities).length
}}});
const root={name:"glob",severity:"moderate",via:[{name:"glob",severity:"moderate",url:"https://github.com/"+"advisories/GHSA-3g3m-2fjr-6pw4"}]};
test("clean audit passes",()=>assert.deepEqual(inspectAdvisories(report(),report()),[]));
test("previously reviewed advisory and transitive effects now fail",()=>assert.ok(inspectAdvisories(report(),report({glob:root,jest:{name:"jest",severity:"moderate",via:["glob"]}})).length));
test("runtime advisory is rejected",()=>assert.ok(inspectAdvisories(report({glob:root}),report({glob:root})).length));
test("different advisory on reviewed package is rejected",()=>assert.ok(inspectAdvisories(report(),report({glob:{...root,via:[{...root.via[0],url:"https://example.test/advisory"}]}})).length));
test("new affected dependency is rejected",()=>assert.ok(inspectAdvisories(report(),report({glob:root,other:{name:"other",severity:"moderate",via:["glob"]}})).length));
test("cyclic or absent advisory provenance fails",()=>assert.ok(inspectAdvisories(report(),report({jest:{name:"jest",severity:"moderate",via:["jest"]}})).length));
test("registry errors and malformed counts fail",()=>{assert.ok(inspectAdvisories({error:{}},report()).length);const x=report();x.metadata.vulnerabilities.total=1;assert.ok(inspectAdvisories(report(),x).length);});

for (const severity of ["info","low","moderate","high","critical"]) {
  test("reject full audit finding at "+severity,()=>assert.ok(inspectAdvisories(report(),report({glob:{...root,severity}})).length));
}
