/** Prepare a private, history-independent SDK source snapshot and npm package.
 * This command never pushes, creates a remote repository, invokes providers, or publishes.
 */
import assert from "node:assert/strict";
import { parsePackManifest } from "./npm-pack-manifest.mjs";
import {createHash} from "node:crypto";
import {execFileSync} from "node:child_process";
import {mkdirSync,mkdtempSync,readFileSync,readdirSync,rmSync,writeFileSync,realpathSync} from "node:fs";
import {tmpdir} from "node:os";
import {dirname,join,resolve,relative,isAbsolute} from "node:path";
import {fileURLToPath} from "node:url";

const root=fileURLToPath(new URL("../",import.meta.url));
const omitted=new Set([".github/workflows/provider-readonly.yml"]);
const hash=bytes=>createHash("sha256").update(bytes).digest("hex");
export function validateSnapshotTree(entries,allowlist){
  assert.ok(Array.isArray(entries)&&Array.isArray(allowlist)&&allowlist.length>0,"Invalid snapshot inventory");
  const safe=p=>typeof p==="string"&&p.length<=240&&/^[A-Za-z0-9_.\/-]+$/.test(p)&&
    p.split("/").every(x=>x&&x!=="."&&x!==".."&&x.toLowerCase()!==".git"&&x!=="node_modules"&&x!=="dist")&&
    !/(^|\/)\.env(?:\.|$)|\.(?:pem|p12|pfx|key)$/i.test(p);
  assert.ok(allowlist.every(safe)&&new Set(allowlist).size===allowlist.length,"Unsafe or duplicate allowlist path");
  const actual=[];
  for(const entry of entries){
    assert.ok(entry&&safe(entry.path)&&entry.type==="blob"&&entry.mode==="100644"&&/^[a-f0-9]{40}$/.test(entry.sha),"Unexpected Git tree entry");
    if(!omitted.has(entry.path))actual.push(entry.path);
  }
  assert.deepEqual(actual.sort(),[...allowlist].sort(),"Tracked files differ from reviewed snapshot allowlist");
  return actual;
}

export function exportSnapshot(output){
  const out=resolve(output);
  assert.ok(out!==resolve(root)&&!out.startsWith(resolve(root)+"/"),"Output must be outside the source repository");
  mkdirSync(out,{recursive:true});
  const real=realpathSync(out),source=realpathSync(root);
  assert.ok(real!==source&&!real.startsWith(source+"/"),"Output resolves into source repository");
  const temp=mkdtempSync(join(tmpdir(),"sdk-clean-history-"));
  const cwd=join(temp,"snapshot"),home=join(temp,"home");
  mkdirSync(cwd);mkdirSync(home);
  const gitEnv={...Object.fromEntries(Object.entries(process.env).filter(([k])=>!k.startsWith("GIT_"))),
    HOME:home,XDG_CONFIG_HOME:home,GIT_CONFIG_NOSYSTEM:"1",GIT_CONFIG_GLOBAL:"/dev/null",
    GIT_AUTHOR_NAME:"SDK snapshot",GIT_AUTHOR_EMAIL:"snapshot@example.invalid",
    GIT_COMMITTER_NAME:"SDK snapshot",GIT_COMMITTER_EMAIL:"snapshot@example.invalid",
    GIT_AUTHOR_DATE:"2000-01-01T00:00:00Z",GIT_COMMITTER_DATE:"2000-01-01T00:00:00Z"};
  const run=(cmd,args,where,env=process.env)=>execFileSync(cmd,args,{cwd:where,env,timeout:180000,maxBuffer:32*1024*1024,stdio:["ignore","pipe","inherit"]});
  const git=(args,where=root)=>run("git",["-c","core.hooksPath=/dev/null",...args],where,gitEnv);
  try{
    const revision=git(["rev-parse","HEAD"]).toString().trim();
    const raw=git(["ls-tree","-rz",revision]).toString("utf8").split("\0").filter(Boolean);
    const entries=raw.map(line=>{
      const m=/^(\d+) (\w+) ([a-f0-9]{40})\t(.+)$/.exec(line);
      assert.ok(m,"Invalid tree metadata");
      return {mode:m[1],type:m[2],sha:m[3],path:m[4]};
    });
    const allowlist=JSON.parse(git(["show",revision+":scripts/clean-history-files.json"]).toString());
    const paths=validateSnapshotTree(entries,allowlist);
    const manifest={};
    for(const path of paths){
      const data=git(["show",revision+":"+path]);
      assert.ok(data.length<=5*1024*1024,"Snapshot member too large");
      mkdirSync(dirname(join(cwd,path)),{recursive:true});
      writeFileSync(join(cwd,path),data,{mode:0o644});
      manifest[path]=hash(data);
    }
    git(["init","--quiet","--template=","--initial-branch=main"],cwd);
    git(["add","--all"],cwd);
    git(["-c","commit.gpgsign=false","commit","--quiet","-m","Private SDK source snapshot"],cwd);
    const snapshot=git(["rev-parse","HEAD"],cwd).toString().trim();
    assert.equal(git(["rev-list","--count","HEAD"],cwd).toString().trim(),"1");
    assert.equal(git(["rev-list","--parents","HEAD"],cwd).toString().trim(),snapshot);
    assert.equal(git(["remote"],cwd).toString().trim(),"");
    const tracked=git(["ls-tree","-r","--name-only","HEAD"],cwd).toString().trim().split("\n").sort();
    assert.deepEqual(tracked,paths);
    for(const path of paths)assert.equal(hash(git(["show","HEAD:"+path],cwd)),manifest[path],"Snapshot content mismatch");
    git(["fsck","--full","--strict"],cwd);
    // Run all package gates from the clean snapshot, not the original checkout.
    const env={...process.env,npm_config_audit:"false",npm_config_fund:"false"};
    run("npm",["ci","--offline","--ignore-scripts","--no-audit","--no-fund"],cwd,env);
    run("npm",["run","check"],cwd,env);
    assert.equal(git(["status","--porcelain","--untracked-files=all"],cwd).toString().trim(),"");
    assert.equal(JSON.parse(readFileSync(join(cwd,"package.json"),"utf8")).private,true);
    const sourceBytes=git(["archive","--format=tar.gz","--prefix=sdk/","HEAD"],cwd);
    const pack=parsePackManifest(run("npm",["pack","--ignore-scripts","--json"],cwd,env).toString());
    const packageBytes=readFileSync(join(cwd,pack.filename));
    writeFileSync(join(out,"sdk-source.tar.gz"),sourceBytes);
    writeFileSync(join(out,"sdk-private.tgz"),packageBytes);
    // Bundle is a single root commit, no refs to original history.
    git(["bundle","create",join(out,"sdk-clean-history.bundle"),"HEAD","refs/heads/main"],cwd);
    git(["bundle","verify",join(out,"sdk-clean-history.bundle")],cwd);
    const verifiedBundle=join(temp,"verify-bundle");
    git(["clone","--quiet","--no-local","--branch","main",join(out,"sdk-clean-history.bundle"),verifiedBundle],cwd);
    assert.equal(git(["rev-list","--all","--count"],verifiedBundle).toString().trim(),"1");
    assert.equal(git(["rev-parse","HEAD"],verifiedBundle).toString().trim(),snapshot);
    const result={schema:"private-sdk-snapshot-v1",sourceRevision:revision,snapshotRevision:snapshot,historyCommits:1,sourceFiles:paths.length,
      sourceSha256:hash(sourceBytes),packageSha256:hash(packageBytes),bundleSha256:hash(readFileSync(join(out,"sdk-clean-history.bundle"))),files:manifest};
    writeFileSync(join(out,"clean-history-evidence.json"),JSON.stringify(result,null,2)+"\n");
    console.log("Clean-history private snapshot PASS: "+paths.length+" files, one root commit, no publication");
  }finally{rmSync(temp,{recursive:true,force:true});}
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  assert.ok(process.argv[2],"Explicit private output directory required");
  exportSnapshot(process.argv[2]);
}
