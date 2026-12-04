/** Canonical restricted-operator inventory shared by runner and report verifier. */
import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {execFileSync} from "node:child_process";
import {readFileSync,readdirSync,lstatSync} from "node:fs";
import {join,relative} from "node:path";
import ts from "typescript";
export const operatorFamily="strict equality, relational and logical substitutions";
export const sha=value=>createHash("sha256").update(value).digest("hex");
export const digest=value=>sha(JSON.stringify(value));
export const operators=new Map([
  [ts.SyntaxKind.EqualsEqualsEqualsToken,"!=="],[ts.SyntaxKind.ExclamationEqualsEqualsToken,"==="],
  [ts.SyntaxKind.LessThanToken,">="],[ts.SyntaxKind.LessThanEqualsToken,">"],
  [ts.SyntaxKind.GreaterThanToken,"<="],[ts.SyntaxKind.GreaterThanEqualsToken,"<"],
  [ts.SyntaxKind.AmpersandAmpersandToken,"||"],[ts.SyntaxKind.BarBarToken,"&&"],
]);
const cmp=(a,b)=>a<b?-1:a>b?1:0;
export function files(dir){
  assert(lstatSync(dir).isDirectory(),"Invalid inventory directory");
  return readdirSync(dir,{withFileTypes:true}).sort((a,b)=>cmp(a.name,b.name)).flatMap(e=>{
    const p=join(dir,e.name);
    if(e.isDirectory())return files(p);
    assert(e.isFile(),"Nonregular inventory entry");
    return [p];
  });
}
export function inventory(root){
  const groups=[];
  for(const file of files(join(root,"src")).filter(p=>p.endsWith(".ts"))){
    const body=readFileSync(file,"utf8"),src=ts.createSourceFile(file,body,ts.ScriptTarget.Latest,true),group=[];
    assert.equal(src.parseDiagnostics.length,0,"Malformed source: "+file);
    const visit=node=>{
      if(ts.isBinaryExpression(node)&&operators.has(node.operatorToken.kind)){
        const token=node.operatorToken,start=token.getStart(src),end=token.getEnd(),loc=src.getLineAndCharacterOfPosition(start);
        const row={file:relative(root,file).split("\\").join("/"),start,end,line:loc.line+1,column:loc.character+1,from:body.slice(start,end),to:operators.get(token.kind)};
        group.push({...row,id:digest([row.file,start,end,row.from,row.to,sha(body)])});
      }
      ts.forEachChild(node,visit);
    };visit(src);groups.push(group);
  }
  const total=groups.reduce((n,g)=>n+g.length,0),ordered=[];
  for(let i=0;ordered.length<total;i++)for(const g of groups)if(g[i])ordered.push(g[i]);
  assert(total>0&&new Set(ordered.map(x=>x.id)).size===total,"Invalid mutant inventory");
  return ordered;
}
export function sourceIdentity(root){
  const git=(...args)=>execFileSync("git",args,{cwd:root,encoding:"utf8",timeout:10000}).trim();
  assert.equal(git("status","--porcelain","--untracked-files=all"),"","Clean tracked and untracked checkout required");
  const revision=git("rev-parse","HEAD");assert.match(revision,/^[a-f0-9]{40}$/);
  const paths=[...files(join(root,"src")),...files(join(root,"tests")),...[
    "jest.config.cjs","tsconfig.json","package.json","package-lock.json",
    "integration-tests/advanced/mutation.mjs","integration-tests/advanced/mutation-inventory.mjs",
    "integration-tests/advanced/verify-mutation.mjs"
  ].map(p=>join(root,p))];
  const hashes=paths.map(p=>{assert(lstatSync(p).isFile());return [relative(root,p).split("\\").join("/"),sha(readFileSync(p))];}).sort((a,b)=>cmp(a[0],b[0]));
  return {revision,sourceSha256:digest(hashes),lockSha256:sha(readFileSync(join(root,"package-lock.json"))),node:process.version,typescript:ts.version};
}

/** A diagnostic selection never qualifies for full-population acceptance. */
export function selectMutations(candidates,{limit,shards,shard,diagnosticIds}){
  assert(Number.isSafeInteger(limit)&&limit>=0&&Number.isSafeInteger(shards)&&shards>=1&&shards<=1024&&Number.isSafeInteger(shard)&&shard>=0&&shard<shards,"Invalid mutation selection");
  if(diagnosticIds!==undefined){
    assert(Array.isArray(diagnosticIds)&&diagnosticIds.length>0&&diagnosticIds.every(id=>typeof id==="string"&&/^[a-f0-9]{64}$/.test(id)),"Invalid diagnostic IDs");
    const ids=new Set(diagnosticIds);
    assert.equal(ids.size,diagnosticIds.length,"Duplicate diagnostic IDs");
    assert(limit>0&&limit>=ids.size,"Diagnostic selection requires a nonzero limit covering every requested ID");
    const matched=candidates.filter(m=>ids.has(m.id));
    assert.equal(matched.length,ids.size,"Unknown or stale diagnostic mutant ID");
    assert(shards<=matched.length,"Empty diagnostic shard");
    return matched.filter((_,i)=>i%shards===shard);
  }
  const pool=candidates.filter((_,i)=>i%shards===shard);
  return limit===0?pool:pool.slice(0,limit);
}
