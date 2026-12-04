/** AST mutation runner using locked TypeScript and Jest. Full acceptance is separate. */
import assert from "node:assert/strict";
import {mkdtempSync,cpSync,symlinkSync,readFileSync,writeFileSync,rmSync,mkdirSync,renameSync} from "node:fs";
import {tmpdir} from "node:os";
import {join,relative,resolve,dirname,isAbsolute} from "node:path";
import {spawnSync} from "node:child_process";
import {inventory,sourceIdentity,operatorFamily,digest,selectMutations} from "./mutation-inventory.mjs";
const root=process.cwd();
const report=resolve(process.env.SDK_MUTATION_REPORT??"coverage/mutation.json");
const limit=Number(process.env.SDK_MUTATION_LIMIT??12);
const shards=Number(process.env.SDK_MUTATION_SHARDS??1),shard=Number(process.env.SDK_MUTATION_SHARD??0);
assert(Number.isSafeInteger(limit)&&limit>=0&&Number.isSafeInteger(shards)&&shards>=1&&shards<=1024&&Number.isSafeInteger(shard)&&shard>=0&&shard<shards);
const source=sourceIdentity(root),candidates=inventory(root),inventorySha256=digest(candidates);
const diagnosticIds=process.env.SDK_MUTATION_IDS_FILE===undefined?undefined:JSON.parse(readFileSync(resolve(process.env.SDK_MUTATION_IDS_FILE),"utf8"));
const selected=selectMutations(candidates,{limit,shards,shard,diagnosticIds});
assert(selected.length>0,"Empty shard");
const work=mkdtempSync(join(tmpdir(),"sdk-mutants-"));
const rows=[],related=new Map();
const env={PATH:process.env.PATH,HOME:work,TMPDIR:work,CI:"true",NODE_ENV:"test",TZ:"UTC",LC_ALL:"C"};
function jest(args){
  const json=join(work,"result.json");rmSync(json,{force:true});
  const run=spawnSync(process.execPath,[join(root,"node_modules/jest/bin/jest.js"),"--config",join(work,"jest.config.cjs"),"--runInBand","--no-cache","--silent","--json","--outputFile",json,...args],{cwd:work,env,encoding:"utf8",timeout:60000,maxBuffer:8*1024*1024});
  let result=null;try{result=JSON.parse(readFileSync(json,"utf8"));}catch{}
  return {status:run.status,timeout:run.error?.code==="ETIMEDOUT",infrastructureError:!!run.error||!!run.signal,result};
}
function assertions(v){
  const r=v.result;
  if(v.infrastructureError||![0,1].includes(v.status)||!r||!Array.isArray(r.testResults)||r.numRuntimeErrorTestSuites!==0)return null;
  const ids=[],failed=[];
  for(const suite of r.testResults){
    const file=relative(work,suite.name).split("\\").join("/");
    if(!file.startsWith("tests/")||isAbsolute(file)||!Array.isArray(suite.assertionResults)||suite.assertionResults.length===0)return null;
    for(const a of suite.assertionResults){
      if(typeof a.fullName!=="string"||!["passed","failed"].includes(a.status))return null;
      const id=JSON.stringify([file,a.fullName]);ids.push(id);
      if(a.status==="failed")failed.push(id);
    }
  }
  ids.sort();failed.sort();
  if(new Set(ids).size!==ids.length||r.numTotalTests!==ids.length||r.numFailedTests!==failed.length||r.numPassedTests!==ids.length-failed.length||r.numPendingTests!==0||r.numTodoTests!==0)return null;
  if((failed.length===0)!==(v.status===0)||r.success!==(failed.length===0))return null;
  return {ids,failed};
}
let baselinePassed=false,baselineIds=[],completed=false;
try{
  for(const path of ["src","tests","jest.config.cjs","tsconfig.json","package.json"])cpSync(join(root,path),join(work,path),{recursive:true});
  symlinkSync(join(root,"node_modules"),join(work,"node_modules"),"dir");
  const baseline=assertions(jest([]));
  assert(baseline&&baseline.ids.length>0&&baseline.failed.length===0,"Unmutated baseline failed");
  baselineIds=baseline.ids;baselinePassed=true;
  const full=new Set(baselineIds);
  for(const m of selected){
    const file=join(work,m.file),body=readFileSync(file,"utf8");
    // Run the related selection on pristine source once per file. A mutant
    // must not silently remove, rename or skip tests to qualify as a survivor or kill.
    // The parser liveness test reads source text dynamically, so Jest's
    // dependency graph alone does not discover it.
    if(!related.has(m.file)){
      const pristine=assertions(jest(["--findRelatedTests",file]));
      assert(pristine&&pristine.ids.length>0&&pristine.failed.length===0&&pristine.ids.every(id=>full.has(id)),"Invalid related baseline: "+m.file);
      const ids=[...pristine.ids];
      if(m.file==="src/modules/payments/gateway/ing/strictJson.ts"){
        const extra=assertions(jest(["--runTestsByPath",join(work,"tests/payments/strictJsonLiveness.test.ts")]));
        assert(extra&&extra.ids.length>0&&extra.failed.length===0&&extra.ids.every(id=>full.has(id)),"Missing parser liveness baseline");
        ids.push(...extra.ids);
      }
      related.set(m.file,[...new Set(ids)].sort());
    }
    const ids=related.get(m.file);
    // Freeze the exact related suite paths from the pristine run. Mutated
    // dependency graphs cannot remove any of these suites.
    const selection=["--runTestsByPath",...new Set(ids.map(id=>join(work,JSON.parse(id)[0])))];
    let outcome="error",failed=[],observed=[];
    try{
      assert.equal(body.slice(m.start,m.end),m.from);
      writeFileSync(file,body.slice(0,m.start)+m.to+body.slice(m.end));
      const v=jest(selection),a=assertions(v);
      if(v.timeout)outcome="timeout";
      else if(v.result?.numTotalTests===0&&!v.infrastructureError)outcome="no_tests";
      else if(a){observed=a.ids;failed=a.failed;
        if(digest(observed)===digest(ids))outcome=failed.length?"killed":"survived";
      }
    }finally{writeFileSync(file,body);}
    rows.push({...m,outcome,testCount:observed.length,testIdsSha256:digest(observed),failedCount:failed.length,failedIds:failed});
    console.log(JSON.stringify(rows.at(-1)));
  }
  assert.deepEqual(sourceIdentity(root),source,"Source changed during mutation run");
  assert.equal(digest(inventory(root)),inventorySha256,"Inventory changed during mutation run");
  completed=true;
}finally{
  rmSync(work,{recursive:true,force:true});
  mkdirSync(dirname(report),{recursive:true});
  const counts=Object.fromEntries(["killed","survived","timeout","no_tests","error"].map(k=>[k,rows.filter(x=>x.outcome===k).length]));
  const summary={schemaVersion:2,operatorFamily,source,inventorySha256,baselinePassed,completed,baselineIds,baselineIdsSha256:digest(baselineIds),related:Object.fromEntries(related),totalCandidates:candidates.length,limit,...(diagnosticIds===undefined?{}:{diagnosticOnly:true,diagnosticIdsSha256:digest([...diagnosticIds].sort())}),shard,shards,selected:selected.length,executed:rows.length,...counts,score:rows.length?counts.killed/rows.length:null,mutants:rows};
  const tmp=report+".tmp-"+process.pid;
  writeFileSync(tmp,JSON.stringify(summary,null,2)+"\n",{flag:"wx",mode:0o600});renameSync(tmp,report);
  console.log(JSON.stringify({...summary,mutants:undefined,baselineIds:undefined,related:undefined}));
}
assert.equal(rows.length,selected.length);
assert(rows.every(x=>x.outcome==="killed"||x.outcome==="survived"),"Mutation infrastructure failure, timeout or missing tests");
// Samples and individual shards are diagnostic; only the full independent
// verifier can grant a mutation-gate pass for the entire candidate population.
