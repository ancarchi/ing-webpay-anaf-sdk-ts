import assert from "node:assert/strict";
import { parsePackManifest } from "./npm-pack-manifest.mjs";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
const root=fileURLToPath(new URL("../",import.meta.url));
const temp=mkdtempSync(join(tmpdir(),"sdk-repro-"));
const out=resolve(process.argv[2] ?? join(temp,"evidence"));
const sha=bytes=>createHash("sha256").update(bytes).digest("hex");
function run(cmd,args,cwd) {
  return execFileSync(cmd,args,{cwd,encoding:"utf8",timeout:180000,stdio:["ignore","pipe","inherit"],env:{...process.env,TZ:"UTC",LC_ALL:"C",npm_config_audit:"false",npm_config_fund:"false"}});
}
function inventory(dir,prefix="") {
  const files={};
  for(const entry of readdirSync(dir,{withFileTypes:true}).sort((a,b)=>a.name<b.name?-1:a.name>b.name?1:0)) {
    const key=prefix+entry.name;
    if(entry.isDirectory()) Object.assign(files,inventory(join(dir,entry.name),key+"/"));
    else if(entry.isFile()) files[key]=sha(readFileSync(join(dir,entry.name)));
    else throw Error("Unexpected non-regular build output: "+key);
  }
  return files;
}
try {
  mkdirSync(out,{recursive:true});
  const results=[];
  for(const name of ["first","independent-second-directory"]) {
    const cwd=join(temp,name);
    mkdirSync(cwd);
    for(const item of ["src","docs","README.md","LICENSE","NOTICE","package.json","package-lock.json","tsconfig.json","tsconfig.build.json"]) cpSync(join(root,item),join(cwd,item),{recursive:true});
    run("npm",["ci","--ignore-scripts","--no-audit","--no-fund"],cwd);
    run("npm",["run","build"],cwd);
    const pack=parsePackManifest(run("npm",["pack","--ignore-scripts","--json"],cwd));
    const bytes=readFileSync(join(cwd,pack.filename));
    results.push({files:inventory(join(cwd,"dist")),tarballSha256:sha(bytes),lockSha256:sha(readFileSync(join(cwd,"package-lock.json"))),packageFiles:pack.files.map(x=>x.path).sort()});
  }
  writeFileSync(join(out,"reproducibility.json"),JSON.stringify({node:process.version,npm:run("npm",["--version"],root).trim(),results},null,2)+"\n");
  assert.ok(Object.keys(results[0].files).length>0,"empty build");
  assert.deepEqual(results[0],results[1],"Independent build or package differs");
  const revision=run("git",["rev-parse","HEAD"],root).trim();
  assert.match(revision,/^[a-f0-9]{40}$/);
  writeFileSync(join(out,"build-provenance.json"),JSON.stringify({schema:"sdk-build-evidence-v1",revision,workflowRun:process.env.GITHUB_RUN_ID??null,workflowAttempt:process.env.GITHUB_RUN_ATTEMPT??null,node:process.version,npm:run("npm",["--version"],root).trim(),lockSha256:results[0].lockSha256,tarballSha256:results[0].tarballSha256,files:results[0].files},null,2)+"\n");
  console.log("Reproducibility PASS: "+Object.keys(results[0].files).length+" files, tarball SHA-256 "+results[0].tarballSha256);
} finally {rmSync(temp,{recursive:true,force:true});}
