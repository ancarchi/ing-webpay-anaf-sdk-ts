import assert from "node:assert/strict";
import {test} from "node:test";
import {verifyReports} from "./verify-mutation.mjs";
import {digest,operatorFamily,selectMutations} from "./mutation-inventory.mjs";

const source={revision:"a".repeat(40),sourceSha256:"b".repeat(64),lockSha256:"c".repeat(64),node:"v22.synthetic",typescript:"synthetic"};
const ids=['["tests/a.test.ts","assertion A"]','["tests/a.test.ts","assertion B"]'];
const candidates=Array.from({length:20},(_,i)=>({file:"src/a.ts",start:i*3,end:i*3+3,line:i+1,column:1,from:"===",to:"!==",id:digest(["synthetic",i])}));
function fixture(){
  return [0,1].map(shard=>{
    const mutants=candidates.filter((_,i)=>i%2===shard).map((m,i)=>{
      const failedIds=shard===1&&i===9?[]:[ids[0]];
      return {...m,outcome:failedIds.length?"killed":"survived",testCount:ids.length,testIdsSha256:digest(ids),failedCount:failedIds.length,failedIds};
    });
    const killed=mutants.filter(m=>m.outcome==="killed").length;
    return {schemaVersion:2,operatorFamily,source:{...source},inventorySha256:digest(candidates),baselinePassed:true,completed:true,baselineIds:[...ids],baselineIdsSha256:digest(ids),related:{"src/a.ts":[...ids]},totalCandidates:candidates.length,limit:0,shard,shards:2,selected:mutants.length,executed:mutants.length,killed,survived:mutants.length-killed,timeout:0,no_tests:0,error:0,score:killed/mutants.length,mutants};
  });
}
test("accepts exactly 95 percent on the full canonical population, not a release",()=>{
  const result=verifyReports(fixture(),source,candidates);
  assert.equal(result.killed,19);assert.equal(result.minimumKills,19);
  assert.equal(result.score,.95);assert.equal(result.releaseAccepted,false);
});
test("rejects omitted, duplicated, reordered, stale, sampled or incomplete evidence",()=>{
  const alterations=[
    r=>r.pop(),r=>{r[1].shard=0;},r=>{r[0].mutants.reverse();},
    r=>{r[0].mutants[0].id="f".repeat(64);},r=>{r[0].source.revision="f".repeat(40);},
    r=>{r[0].limit=12;},r=>{r[0].completed=false;},r=>{r[0].inventorySha256="f".repeat(64);},
    r=>{r[0].related["src/a.ts"].pop();},r=>{r[0].baselineIds.pop();},
    r=>{r[0].mutants[0].failedIds=[];},r=>{r[0].mutants[0].failedIds=["invented"];},
    r=>{r[0].mutants[0].testCount=1;},r=>{r[0].mutants[0].outcome="timeout";},
    r=>{r[0].mutants[0].outcome="no_tests";},r=>{r[0].killed=0;},r=>{r[0].score=1.1;}
  ];
  for(const change of alterations){const reports=fixture();change(reports);assert.throws(()=>verifyReports(reports,source,candidates));}
});
test("rejects a correctly reported full campaign below 95 percent",()=>{
  const r=fixture(),m=r[0].mutants[0];
  Object.assign(m,{outcome:"survived",failedCount:0,failedIds:[]});
  r[0].killed--;r[0].survived++;r[0].score=r[0].killed/r[0].selected;
  assert.throws(()=>verifyReports(r,source,candidates),/threshold not met/);
});

test("selects only requested diagnostic IDs in canonical order without dropping shard members",()=>{
  const selectedIds=[candidates[11].id,candidates[3].id,candidates[7].id,candidates[19].id];
  const base={limit:4,shards:2,diagnosticIds:selectedIds};
  assert.deepEqual(selectMutations(candidates,{...base,shard:0}),[candidates[3],candidates[11]]);
  assert.deepEqual(selectMutations(candidates,{...base,shard:1}),[candidates[7],candidates[19]]);
  assert.deepEqual(selectMutations(candidates,{limit:0,shards:2,shard:0}),candidates.filter((_,i)=>i%2===0));
  assert.deepEqual(selectMutations(candidates,{limit:2,shards:2,shard:1}),[candidates[1],candidates[3]]);
});
test("rejects stale duplicate empty or misleading diagnostic selections before execution",()=>{
  const id=candidates[0].id,base={limit:2,shards:1,shard:0};
  for(const patch of [{diagnosticIds:[]},{diagnosticIds:[id,id]},{diagnosticIds:["f".repeat(64)]},{diagnosticIds:[null]},{diagnosticIds:"bad"},{diagnosticIds:[id],limit:0},{diagnosticIds:[id,candidates[1].id],limit:1},{diagnosticIds:[id],shards:2}]){
    assert.throws(()=>selectMutations(candidates,{...base,...patch}));
  }
});
test("rejects diagnostic-labelled reports even when all other full-population fields match",()=>{
  const reports=fixture();reports[0].diagnosticOnly=true;
  assert.throws(()=>verifyReports(reports,source,candidates),/Diagnostic reports/);
});
