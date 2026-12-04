import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
const root=fileURLToPath(new URL("../",import.meta.url));
const out=resolve(process.argv[2]);
mkdirSync(out,{recursive:true});
const lock=JSON.parse(readFileSync(join(root,"package-lock.json"),"utf8"));
const sha=b=>createHash("sha256").update(b).digest("hex");
const report=[];
const errors=[];
for(const [path,entry] of Object.entries(lock.packages)) {
  if(!path) continue;
  if(!path.startsWith("node_modules/")||path.split("/").includes("..")) throw Error("Invalid package path");
  const dir=join(root,path);
  if(!existsSync(dir)) {
    report.push({path,version:entry.version,license:entry.license,state:"NOT_INSTALLED_ON_RUNNER"});
    if(!entry.optional) errors.push("Required package absent: "+path);
    continue;
  }
  if(!lstatSync(dir).isDirectory()||lstatSync(dir).isSymbolicLink()) throw Error("Invalid installed directory: "+path);
  const manifest=JSON.parse(readFileSync(join(dir,"package.json"),"utf8"));
  const texts=[];
  for(const name of readdirSync(dir).sort()) {
    if(!/^(licen[cs]e|copying|notice|copyright)([._-].*)?$/i.test(name)) continue;
    const file=join(dir,name);
    if(!lstatSync(file).isFile()) continue;
    const bytes=readFileSync(file);
    if(bytes.length===0||bytes.length>2000000) {errors.push("Invalid license text: "+path+"/"+name);continue;}
    const digest=sha(bytes);
    writeFileSync(join(out,digest+".txt"),bytes);
    texts.push({name,sha256:digest,bytes:bytes.length});
  }
  const state=texts.length?"TEXT_CAPTURED":"TEXT_NOT_FOUND";
  report.push({path,name:manifest.name,version:manifest.version,lockLicense:entry.license,installedLicense:manifest.license,state,texts});
  if(manifest.version!==entry.version||JSON.stringify(manifest.license)!==JSON.stringify(entry.license)) errors.push("Metadata mismatch: "+path);
}
writeFileSync(join(out,"license-inventory.json"),JSON.stringify({report,errors},null,2)+"\n");
console.log("License evidence: "+report.filter(x=>x.state==="TEXT_CAPTURED").length+" captured; "+report.filter(x=>x.state==="TEXT_NOT_FOUND").length+" missing texts; "+report.filter(x=>x.state==="NOT_INSTALLED_ON_RUNNER").length+" not installed on this platform");
for(const item of report.filter(x=>x.state==="TEXT_NOT_FOUND")) console.log("License text missing: "+item.path+"@"+item.version+" ("+item.installedLicense+")");
if(errors.length){console.error(errors.join("\n"));process.exitCode=1;}
