import {createLocalFiscalArchive} from "../../src/modules/efactura/localFiscalArchive";
import {mkdtemp,rm,readdir,readFile,writeFile,unlink,symlink,chmod,rename,mkdir} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
let directory:string;
beforeEach(async()=>{directory=await mkdtemp(join(tmpdir(),"sdk-fiscal-"));});
afterEach(async()=>{await rm(directory,{recursive:true,force:true});});
const config=()=>({directory,tenantId:"tenant",keyId:"key-1",key:Buffer.alloc(32,42)});
const key="fiscal/issuer/original.xml",value=Buffer.from("<Invoice>synthetic</Invoice>");
describe("encrypted local fiscal archive",()=>{
  it("persists encrypted bytes and supports reopen and idempotent concurrent writes",async()=>{
    const a=await createLocalFiscalArchive(config());
    await Promise.all(Array.from({length:8},()=>a.put(key,value)));
    const b=await createLocalFiscalArchive(config());
    expect(await b.get(key)).toEqual(value);
    const files=await readdir(directory);expect(files).toHaveLength(1);
    expect(await readFile(join(directory,files[0]))).not.toEqual(value);
  });
  it("preserves one original when concurrent conflicting writes race",async()=>{
    const a=await createLocalFiscalArchive(config()),other=Buffer.from("other");
    const results=await Promise.allSettled([a.put(key,value),a.put(key,other)]);
    expect(results.filter(x=>x.status==="fulfilled")).toHaveLength(1);
    const saved=await a.get(key);
    expect(saved).toEqual(results[0].status==="fulfilled"?value:other);
  });
  it("never overwrites corrupted or wrongly encrypted objects",async()=>{
    const a=await createLocalFiscalArchive(config());await a.put(key,value);
    const file=join(directory,(await readdir(directory))[0]);
    const bytes=await readFile(file);bytes[12]^=1;await writeFile(file,bytes);
    await expect(a.get(key)).rejects.toThrow(/authentication/);
    await expect(a.put(key,value)).rejects.toThrow(/authentication/);
    expect(await readFile(file)).toEqual(bytes);
  });
  it("rejects wrong keys, traversal and symbolic links",async()=>{
    const a=await createLocalFiscalArchive(config());await a.put(key,value);
    const wrong=await createLocalFiscalArchive({...config(),key:Buffer.alloc(32,43)});
    await expect(wrong.get(key)).rejects.toThrow(/authentication/);
    await expect(a.put("../escape",value)).rejects.toThrow(/key/);
    const file=join(directory,(await readdir(directory))[0]);await unlink(file);await symlink("/dev/null",file);
    await expect(a.get(key)).rejects.toThrow();
    await expect(a.put(key,value)).rejects.toThrow();
  });
});

describe("archive configuration and exact byte limits",()=>{
  it("rejects invalid configuration and unsafe directory permissions",async()=>{
    for(const patch of [{directory:""},{tenantId:"bad tenant"},{keyId:""},{key:Buffer.alloc(31)}]){
      await expect(createLocalFiscalArchive({...config(),...patch})).rejects.toThrow();
    }
    await chmod(directory,0o755);
    await expect(createLocalFiscalArchive(config())).rejects.toThrow(/private canonical/);
  });
  it("rejects invalid keys and payload sizes without creating files",async()=>{
    const a=await createLocalFiscalArchive(config());
    for(const k of ["","/absolute","x//y","x/./y","x/../y","x".repeat(241),"x:y"]){
      await expect(a.put(k,value)).rejects.toThrow(/key/);
    }
    for(const v of [Buffer.alloc(0),Buffer.alloc(10*1024*1024+1),"invalid" as unknown as Uint8Array]){
      await expect(a.put(key,v)).rejects.toThrow(/payload/);
    }
    expect(await readdir(directory)).toEqual([]);
  });
  it("rejects truncated stored ciphertext rather than overwriting it",async()=>{
    const a=await createLocalFiscalArchive(config());await a.put(key,value);
    const file=join(directory,(await readdir(directory))[0]);await writeFile(file,Buffer.alloc(28));
    await expect(a.get(key)).rejects.toThrow(/object/);
    await expect(a.put(key,value)).rejects.toThrow(/object/);
    expect(await readFile(file)).toHaveLength(28);
  });
});

describe("Python backport: local archive root and file custody",()=>{
  it("refuses a root replaced after archive creation",async()=>{
    const a=await createLocalFiscalArchive(config());await a.put(key,value);
    const old=directory+"-old";
    await rename(directory,old);
    try{
      await mkdir(directory,{mode:0o700});
      await expect(a.get(key)).rejects.toThrow(/directory identity/);
      await expect(a.put(key,value)).rejects.toThrow(/directory identity/);
      expect(await readdir(directory)).toEqual([]);
      expect(await readdir(old)).toHaveLength(1);
    }finally{await rm(directory,{recursive:true,force:true});await rename(old,directory);}
  });
  it("rejects relaxed root and object permissions without overwriting",async()=>{
    const a=await createLocalFiscalArchive(config());await a.put(key,value);
    const file=join(directory,(await readdir(directory))[0]);
    const original=await readFile(file);
    await chmod(file,0o644);
    await expect(a.get(key)).rejects.toThrow(/object/);
    await expect(a.put(key,value)).rejects.toThrow(/object/);
    expect(await readFile(file)).toEqual(original);
    await chmod(file,0o600);await chmod(directory,0o755);
    await expect(a.get(key)).rejects.toThrow(/directory identity/);
    await chmod(directory,0o700);
    expect(await a.get(key)).toEqual(value);
  });
  it("detaches config before filesystem reads and rejects shared or newline inputs",async()=>{
    const c=config(),aPromise=createLocalFiscalArchive(c);
    c.key.fill(0);c.tenantId="foreign";
    const a=await aPromise;await a.put(key,value);
    expect(await (await createLocalFiscalArchive(config())).get(key)).toEqual(value);
    await expect(a.put("object\n",value)).rejects.toThrow(/key/);
    await expect(a.put(key,new Uint8Array(new SharedArrayBuffer(value.length)))).rejects.toThrow(/payload/);
  });
});


describe("Independent filesystem and archive configuration boundaries",()=>{
  it("rejects malformed configuration and proxied or shared keys before file operations",async()=>{
    const c=config(),trap=jest.fn(()=>{throw Error("unexpected trap");});
    for(const raw of [null,{...c,directory:123},{...c,key:new Proxy(c.key,{get:trap})},
      {...c,key:[]},{...c,key:new Uint8Array(new SharedArrayBuffer(32))}]){
      await expect(createLocalFiscalArchive(raw as typeof c)).rejects.toThrow("Invalid fiscal archive configuration");
    }
    expect(trap).not.toHaveBeenCalled();expect(await readdir(directory)).toEqual([]);
  });
  it("rejects unsupported operating system before opening archive objects",async()=>{
    const original=Object.getOwnPropertyDescriptor(process,"platform");
    if(!original?.configurable)throw Error("Test requires a configurable platform descriptor");
    Object.defineProperty(process,"platform",{...original,value:"win32"});
    try{
      expect(process.platform).toBe("win32");
      await expect(createLocalFiscalArchive(config())).rejects.toThrow("Safe file open unavailable");
    }finally{Object.defineProperty(process,"platform",original);}
    expect(Object.getOwnPropertyDescriptor(process,"platform")).toEqual(original);
  });
  it("rejects a regular file, a root symlink and a symlinked ancestor as archive directories",async()=>{
    const file=join(directory,"regular"),actual=join(directory,"actual"),alias=join(directory,"alias");
    await writeFile(file,"synthetic",{mode:0o600});await mkdir(actual,{mode:0o700});await mkdir(join(actual,"child"),{mode:0o700});
    await symlink(actual,alias);
    for(const path of [file,alias,join(alias,"child")]){
      await expect(createLocalFiscalArchive({...config(),directory:path})).rejects.toThrow("Fiscal archive requires a private canonical directory");
    }
    expect(await readFile(file,"utf8")).toBe("synthetic");
  });
  it("rejects a directory substituted for a sealed object without modifying it",async()=>{
    const a=await createLocalFiscalArchive(config());await a.put(key,value);
    const file=join(directory,(await readdir(directory))[0]);
    await unlink(file);await mkdir(file,{mode:0o700});
    await expect(a.get(key)).rejects.toThrow("Invalid fiscal archive object");
    await expect(a.put(key,value)).rejects.toThrow("Invalid fiscal archive object");
    expect(await readdir(file)).toEqual([]);
  });
});
