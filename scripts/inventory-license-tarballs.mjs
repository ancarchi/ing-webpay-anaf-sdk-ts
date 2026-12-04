/** Inspect exact locked npm tarballs without installation or execution. */
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
const root=fileURLToPath(new URL("../",import.meta.url));
const sha=b=>createHash("sha256").update(b).digest("hex");
const maxArchive=128*1024*1024;
export function validateLockedTarball(entry,bytes) {
  const url=new URL(entry.resolved);
  if(url.origin!=="https://registry.npmjs.org"||url.username||url.password||url.search||url.hash||!url.pathname.endsWith(".tgz")) throw Error("Unapproved tarball URL");
  if(typeof entry.integrity!=="string"||!/^sha512-[A-Za-z0-9+/]{86}==$/.test(entry.integrity)) throw Error("Missing SHA-512 integrity");
  if(bytes.length===0||bytes.length>maxArchive||"sha512-"+createHash("sha512").update(bytes).digest("base64")!==entry.integrity) throw Error("Tarball integrity mismatch");
}
export function classifyMembers(names) {
  const safe=names.filter(n=>/^package\/(?:[A-Za-z0-9_.@+-]+\/){0,3}[A-Za-z0-9_.@+-]+$/.test(n)&&!n.split("/").some(s=>s===".."||s==="."));
  const unique=new Set(safe);
  if(unique.size!==safe.length) throw Error("Duplicate tar member");
  const texts=safe.filter(n=>/^(licen[cs]e|copying|notice|copyright)([._-].*)?$/i.test(n.split("/").at(-1)));
  const readmes=safe.filter(n=>/^package\/readme([._-].*)?$/i.test(n));
  if(texts.length+readmes.length>32) throw Error("Excessive license candidates");
  return {texts,readmes};
}
async function download(entry) {
  const url=new URL(entry.resolved);
  if(url.origin!=="https://registry.npmjs.org"||url.username||url.password||url.search||url.hash||!url.pathname.endsWith(".tgz")) throw Error("Unapproved tarball URL");
  const response=await fetch(url,{redirect:"error",signal:AbortSignal.timeout(45000)});
  if(!response.ok||!response.body)throw Error("Registry download failed: "+response.status);
  const reader=response.body.getReader(),chunks=[];let size=0;
  try {
    for(;;){const {done,value}=await reader.read();if(done)break;size+=value.byteLength;if(size>maxArchive)throw Error("Tarball exceeds limit");chunks.push(Buffer.from(value));}
  } finally {await reader.cancel().catch(()=>{});}
  const bytes=Buffer.concat(chunks,size);validateLockedTarball(entry,bytes);return bytes;
}
async function main() {
  const out=resolve(process.argv[2]);
  const lock=JSON.parse(readFileSync(join(root,"package-lock.json"),"utf8"));
  const prior=JSON.parse(readFileSync(join(out,"license-inventory.json"),"utf8"));
  const targets=prior.report.filter(x=>x.state!=="TEXT_CAPTURED");
  const temp=mkdtempSync(join(tmpdir(),"sdk-license-tar-"));
  const results=new Array(targets.length);let next=0;
  mkdirSync(out,{recursive:true});
  async function worker() {
    for(;;) {
      const i=next++;if(i>=targets.length)return;
      const item=targets[i],entry=lock.packages[item.path],archive=join(temp,i+".tgz");
      try {
        const bytes=await download(entry);writeFileSync(archive,bytes);
        const tar=(args,maxBuffer)=>execFileSync("tar",[...args,"--file",archive],{timeout:30000,maxBuffer,stdio:["ignore","pipe","pipe"]});
        const names=tar(["--list","--gzip"],8*1024*1024).toString("utf8").split("\n").filter(Boolean);
        const {texts,readmes}=classifyMembers(names);
        function capture(name) {
          const content=execFileSync("tar",["--extract","--gzip","--to-stdout","--file",archive,"--",name],{timeout:30000,maxBuffer:2*1024*1024,stdio:["ignore","pipe","pipe"]});
          if(!content.length)throw Error("Empty or nonregular candidate");
          const digest=sha(content);writeFileSync(join(out,digest+".txt"),content);return {name,sha256:digest,bytes:content.length};
        }
        const manifest=JSON.parse(execFileSync("tar",["--extract","--gzip","--to-stdout","--file",archive,"--","package/package.json"],{timeout:30000,maxBuffer:1024*1024}).toString("utf8"));
        if(manifest.version!==entry.version||JSON.stringify(manifest.license)!==JSON.stringify(entry.license))throw Error("Tarball metadata mismatch");
        results[i]={path:item.path,version:entry.version,license:entry.license,integrity:entry.integrity,state:texts.length?"TARBALL_TEXT_CAPTURED":"UPSTREAM_REVIEW_REQUIRED",texts:texts.map(capture),readmeCandidates:texts.length?[]:readmes.map(capture)};
      }catch(error){results[i]={path:item.path,state:"RETRIEVAL_FAILED",error:String(error.message).slice(0,200)};}
      finally{rmSync(archive,{force:true});}
    }
  }
  try {
    await Promise.all(Array.from({length:3},worker));
    writeFileSync(join(out,"license-tarball-inventory.json"),JSON.stringify({results},null,2)+"\n");
    for(const item of results)console.log(item.state+": "+item.path);
    console.log("Tarball license evidence: "+results.filter(x=>x.state==="TARBALL_TEXT_CAPTURED").length+" captured; "+results.filter(x=>x.state==="UPSTREAM_REVIEW_REQUIRED").length+" upstream review; "+results.filter(x=>x.state==="RETRIEVAL_FAILED").length+" retrieval failed");
    if(results.some(x=>x.state==="RETRIEVAL_FAILED"))process.exitCode=1;
  }finally{rmSync(temp,{recursive:true,force:true});}
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url))await main();
