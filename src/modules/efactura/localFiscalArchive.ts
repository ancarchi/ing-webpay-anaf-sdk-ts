/** Encrypted, create-only fiscal artifact custody. No signature or submission verdict. */
import {createCipheriv,createDecipheriv,createHash,randomBytes} from "node:crypto";
import {constants} from "node:fs";
import {open,link,unlink,lstat,realpath} from "node:fs/promises";
import {join,resolve} from "node:path";
import {types} from "node:util";
import {ownData} from "./decisionSnapshot";
import type {OriginalFiscalArchive} from "./fiscalSubmission";

const MAX_BYTES=10*1024*1024;
const validId=(v:unknown):v is string=>typeof v==="string"&&v.length>=1&&v.length<=128&&!/[^A-Za-z0-9._:@-]/.test(v);
const validKey=(v:unknown):v is string=>typeof v==="string"&&v.length>=1&&v.length<=240&&!/[^A-Za-z0-9._/-]/.test(v)&&v.split("/").every(p=>p!==""&&p!=="."&&p!=="..");
const missing=(e:unknown)=>(e as NodeJS.ErrnoException)?.code==="ENOENT";

/** The root must be a pre-created, access-controlled private directory on a local POSIX filesystem.
 * No attacker may rename its ancestors or write to the directory. Object names are hashed, not paths.
 * Hard links and fsync are required; unsupported filesystems fail closed.
 * Node pathname operations cannot provide openat/linkat race immunity. Root
 * identity checks detect replacement but do not replace the trusted-host rule.
 */
export async function createLocalFiscalArchive(config:{
  readonly directory:string;readonly tenantId:string;readonly keyId:string;readonly key:Uint8Array;
}):Promise<OriginalFiscalArchive> {
  config=ownData(config) as unknown as typeof config;
  if(!config||typeof config.directory!=="string"||!config.directory||!validId(config.tenantId)||!validId(config.keyId)||
     types.isProxy(config.key)||!(config.key instanceof Uint8Array)||config.key.buffer instanceof SharedArrayBuffer||config.key.length!==32)throw Error("Invalid fiscal archive configuration");
  if (process.platform==="win32" || [constants.O_NOFOLLOW,constants.O_NONBLOCK,constants.O_DIRECTORY].some(v=>typeof v!=="number"||v===0))
    throw Error("Safe file open unavailable");
  const root=resolve(config.directory),secret=Buffer.from(config.key),tenant=config.tenantId,keyId=config.keyId;
  const st=await lstat(root,{bigint:true});
  if(!st.isDirectory()||st.isSymbolicLink()||await realpath(root)!==root||(st.mode&0o077n)!==0n)
    throw Error("Fiscal archive requires a private canonical directory");
  function checkIdentity(info:typeof st) {
    if(!info.isDirectory()||info.isSymbolicLink()||info.dev!==st.dev||info.ino!==st.ino||(info.mode&0o077n)!==0n)
      throw Error("Fiscal archive directory identity changed");
  }
  async function checkRoot(){
    checkIdentity(await lstat(root,{bigint:true}));
    if(await realpath(root)!==root)throw Error("Fiscal archive directory identity changed");
    checkIdentity(await lstat(root,{bigint:true}));
  }
  await checkRoot();
  const objectPath=(key:string)=>{
    if(!validKey(key))throw Error("Invalid fiscal archive object key");
    return join(root,createHash("sha256").update(JSON.stringify(["fiscal-archive:v1",tenant,key])).digest("hex")+".bin");
  };
  const aad=(key:string)=>Buffer.from(JSON.stringify(["fiscal-archive:v1",tenant,keyId,key]));
  function seal(key:string,bytes:Buffer) {
    const iv=randomBytes(12),cipher=createCipheriv("aes-256-gcm",secret,iv);
    cipher.setAAD(aad(key));
    const ciphertext=Buffer.concat([cipher.update(bytes),cipher.final()]);
    return Buffer.concat([iv,cipher.getAuthTag(),ciphertext]);
  }
  async function get(key:string):Promise<Buffer> {
    const path=objectPath(key);
    await checkRoot();
    const f=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
    try {
      const info=await f.stat();
      if(!info.isFile()||(info.mode&0o077)!==0||info.size<29||info.size>MAX_BYTES+28)throw Error("Invalid fiscal archive object");
      const raw=Buffer.alloc(info.size);
      let pos=0;
      while(pos<raw.length){const {bytesRead}=await f.read(raw,pos,raw.length-pos,pos);if(!bytesRead)throw Error("Truncated fiscal archive object");pos+=bytesRead;}
      const after=await f.stat();
      if(after.size!==info.size||(after.mode&0o077)!==0)throw Error("Fiscal archive object changed");
      await checkRoot();
      try {
        const d=createDecipheriv("aes-256-gcm",secret,raw.subarray(0,12));
        d.setAAD(aad(key));d.setAuthTag(raw.subarray(12,28));
        return Buffer.concat([d.update(raw.subarray(28)),d.final()]);
      }catch{throw Error("Fiscal archive authentication failed");}
    }finally{await f.close();}
  }
  async function syncDirectory(){
    await checkRoot();
    const dir=await open(root,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);
    try{checkIdentity(await dir.stat({bigint:true}));await dir.sync();await checkRoot();}finally{await dir.close();}
  }
  return {
    get,
    async put(key,value){
      const path=objectPath(key);
      if(types.isProxy(value)||!(value instanceof Uint8Array)||value.buffer instanceof SharedArrayBuffer||value.byteLength<1||value.byteLength>MAX_BYTES)throw Error("Invalid fiscal archive payload");
      const bytes=Buffer.from(value);
      try {
        const prior=await get(key);
        if(!prior.equals(bytes))throw Error("Fiscal archive write-once conflict");
        await syncDirectory();return;
      }catch(e){if(!missing(e))throw e;}
      const tmp=join(root,".tmp-"+randomBytes(24).toString("hex"));
      let created=false;
      try {
        await checkRoot();
        const f=await open(tmp,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);created=true;
        try{await f.writeFile(seal(key,bytes));await f.sync();}finally{await f.close();}
        await checkRoot();
        try{await link(tmp,path);}catch(e){if((e as NodeJS.ErrnoException).code!=="EEXIST")throw e;}
        const saved=await get(key);
        if(!saved.equals(bytes))throw Error("Fiscal archive write-once conflict");
        await syncDirectory();
      }finally{if(created){await checkRoot();await unlink(tmp);await syncDirectory();}}
    },
  };
}
