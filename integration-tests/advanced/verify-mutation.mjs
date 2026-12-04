/** Full-population acceptance. Never accepts samples, missing shards or old reports. */
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {resolve} from "node:path";
import {isDeepStrictEqual} from "node:util";
import {fileURLToPath} from "node:url";
import {inventory,sourceIdentity,operatorFamily,digest} from "./mutation-inventory.mjs";

const sortedUnique=ids=>Array.isArray(ids)&&ids.length>0&&ids.every((id,i)=>typeof id==="string"&&id.length>0&&(i===0||ids[i-1]<id));
export function verifyReports(reports,source,candidates){
  assert(Array.isArray(reports)&&reports.length>0&&candidates.length>0);
  const shards=reports.length,inventorySha256=digest(candidates),seen=new Set(),baseline=reports[0].baselineIds;
  assert(sortedUnique(baseline),"Invalid full baseline");
  const baselineSet=new Set(baseline),related=new Map();
  let killed=0,survived=0;
  for(const r of reports){
    assert.equal(r.schemaVersion,2);
    assert.equal(r.operatorFamily,operatorFamily);
    assert.deepEqual(r.source,source,"Wrong source or toolchain");
    assert.equal(r.inventorySha256,inventorySha256);
    assert.equal(r.baselinePassed,true);assert.equal(r.completed,true);
    assert.deepEqual(r.baselineIds,baseline);
    assert.equal(r.baselineIdsSha256,digest(baseline));
    assert.notEqual(r.diagnosticOnly,true,"Diagnostic reports are not acceptance evidence");
    assert.equal(r.limit,0,"Sample reports are not acceptance evidence");
    assert.equal(r.shards,shards);
    assert(Number.isSafeInteger(r.shard)&&r.shard>=0&&r.shard<shards&&!seen.has(r.shard),"Invalid or duplicate shard");
    seen.add(r.shard);
    const expected=candidates.filter((_,i)=>i%shards===r.shard);
    assert(expected.length>0);assert.equal(r.totalCandidates,candidates.length);
    assert.equal(r.selected,expected.length);assert.equal(r.executed,expected.length);
    assert(Array.isArray(r.mutants));assert.equal(r.mutants.length,expected.length);
    const paths=[...new Set(expected.map(x=>x.file))].sort();
    assert(r.related&&typeof r.related==="object"&&!Array.isArray(r.related));
    assert.deepEqual(Object.keys(r.related).sort(),paths);
    for(const file of paths){
      const ids=r.related[file];
      assert(sortedUnique(ids)&&ids.every(id=>baselineSet.has(id)),"Invalid related assertions");
      if(related.has(file))assert.deepEqual(ids,related.get(file),"Related selection differs across shards");
      related.set(file,ids);
    }
    let k=0,s=0;
    for(let i=0;i<expected.length;i++){
      const row=r.mutants[i],m=expected[i];
      const {outcome,testCount,testIdsSha256,failedCount,failedIds,...identity}=row;
      assert.deepEqual(identity,m,"Missing, reordered or substituted mutant");
      const ids=related.get(m.file),idSet=new Set(ids);
      assert.equal(testCount,ids.length);assert.equal(testIdsSha256,digest(ids));
      assert(Array.isArray(failedIds)&&failedIds.every((id,j)=>idSet.has(id)&&(j===0||failedIds[j-1]<id)));
      assert.equal(failedCount,failedIds.length);
      if(outcome==="killed"){assert(failedCount>0);k++;}
      else if(outcome==="survived"){assert.equal(failedCount,0);s++;}
      else throw Error("Non-assertion or infrastructure outcome: "+outcome);
    }
    assert.equal(r.killed,k);assert.equal(r.survived,s);
    for(const key of ["timeout","no_tests","error"])assert.equal(r[key],0);
    assert.equal(r.score,k/expected.length);
    killed+=k;survived+=s;
  }
  assert.equal(killed+survived,candidates.length);
  const minimumKills=Math.ceil(candidates.length*95/100);
  assert(killed>=minimumKills,`Mutation threshold not met: ${killed}/${candidates.length}; required ${minimumKills}`);
  return {schemaVersion:1,gate:"mutation",source,inventorySha256,baselineIdsSha256:digest(baseline),shards,executed:candidates.length,killed,survived,minimumKills,score:killed/candidates.length,status:"pass",releaseAccepted:false};
}
if(process.argv[1]&&resolve(process.argv[1])===resolve(fileURLToPath(import.meta.url))){
  assert(process.argv.length>2,"Supply every full shard report");
  const root=process.cwd(),source=sourceIdentity(root),candidates=inventory(root);
  const reports=process.argv.slice(2).map(p=>JSON.parse(readFileSync(p,"utf8")));
  const result=verifyReports(reports,source,candidates);
  assert(isDeepStrictEqual(sourceIdentity(root),source),"Checkout changed");
  console.log(JSON.stringify(result,null,2));
}
