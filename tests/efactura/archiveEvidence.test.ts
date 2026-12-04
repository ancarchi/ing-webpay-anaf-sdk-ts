import { deflateRawSync } from "node:zlib";
import { archiveOfficialFiscalResponse, inspectFiscalZip } from "../../src/modules/efactura/archiveEvidence";

function makeZip(name: string) {
  const filename = Buffer.from(name, "utf8");
  const local = Buffer.alloc(30 + filename.length);
  local.writeUInt32LE(0x04034b50, 0); // local header
  local.writeUInt16LE(filename.length, 26);
  filename.copy(local, 30);
  const dir = Buffer.alloc(46 + filename.length);
  dir.writeUInt32LE(0x02014b50, 0);
  dir.writeUInt16LE(filename.length, 28);
  filename.copy(dir, 46);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(1, 8);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(dir.length, 12);
  end.writeUInt32LE(local.length, 16);
  return Buffer.concat([local, dir, end]);
}
describe("official fiscal response custody", () => {
  it("inspects classic ZIP metadata but never claims a signature was verified", async () => {
    const zip = makeZip("invoice.xml");
    const result = inspectFiscalZip(zip);
    expect(result.memberNames).toEqual(["invoice.xml"]);
    const files = new Map<string, Uint8Array>();
    const record = await archiveOfficialFiscalResponse({
      issuerCui: "12345674",
      uploadIndex: "12345",
      client: {
        status: jest.fn(async () => ({ status: "ok", downloadId: "6789" })),
        listMessages: jest.fn(async () => [{ id: "6789", requestId: "12345", createdAt: "", messageType: "invoice", details: "" }]),
        download: jest.fn(async () => zip.buffer.slice(zip.byteOffset, zip.byteOffset + zip.byteLength) as ArrayBuffer),
      },
      storage: {
        put: async (key, content) => { files.set(key, Uint8Array.from(content)); },
        get: async key => files.get(key)!,
      },
    });
    expect(record).toMatchObject({ kind: "archived", signature: "unverified", documentStatus: "ok", memberNames: ["invoice.xml"] });
  });
  it("rejects path traversal and invalid archive signatures before storage", () => {
    expect(() => inspectFiscalZip(makeZip("../private.xml"))).toThrow();
    expect(() => inspectFiscalZip(Buffer.from("PK fake"))).toThrow();
  });
  it("requires exact authenticated upload-id matching before downloading", async () => {
    const download = jest.fn();
    const result = await archiveOfficialFiscalResponse({
      issuerCui: "12345674", uploadIndex: "12345",
      client: { status: async () => ({ status: "ok", downloadId: "7" }), listMessages: async () => [], download },
      storage: { put: jest.fn(), get: jest.fn() },
    });
    expect(result).toEqual({ kind: "hold", reason: "message_download_index_mismatch" });
    expect(download).not.toHaveBeenCalled();
  });
  it("reports rejected signatures only when an injected verifier rejects", async () => {
    const zip = makeZip("receipt.xml");
    const files = new Map<string, Uint8Array>();
    const result = await archiveOfficialFiscalResponse({
      issuerCui: "12345674", uploadIndex: "12345",
      client: {
        status: async () => ({ status: "nok", downloadId: "9" }),
        listMessages: async () => [{ id: "9", requestId: "12345", createdAt: "", messageType: "receipt", details: "" }],
        download: async () => zip.buffer.slice(zip.byteOffset, zip.byteOffset + zip.byteLength) as ArrayBuffer,
      },
      storage: { put: async (k, v) => { files.set(k, v); }, get: async k => files.get(k)! },
      verifier: { verify: async () => false },
    });
    expect(result).toMatchObject({ kind: "archived", signature: "rejected", documentStatus: "nok" });
  });
});

describe("Fiscal ZIP local-header integrity regressions", () => {
  it("rejects a different local filename", () => {
    const zip = makeZip("invoice.xml");
    zip[30] = "x".charCodeAt(0);
    expect(() => inspectFiscalZip(zip)).toThrow();
  });
  it("rejects local compression mismatch", () => {
    const zip = makeZip("invoice.xml");
    zip.writeUInt16LE(8, 8);
    expect(() => inspectFiscalZip(zip)).toThrow();
  });
  it("rejects a forged local size", () => {
    const zip = makeZip("invoice.xml");
    zip.writeUInt32LE(1, 18);
    expect(() => inspectFiscalZip(zip)).toThrow();
  });
  it("rejects mismatched CRC even if both headers agree", () => {
    const zip = makeZip("invoice.xml");
    const central = 30 + Buffer.from("invoice.xml").length;
    zip.writeUInt32LE(1, 14);
    zip.writeUInt32LE(1, central + 16);
    expect(() => inspectFiscalZip(zip)).toThrow();
  });
});

describe("Fiscal ZIP structural and correlation hardening", () => {
  it("rejects a member on a different disk", () => {
    const zip = makeZip("invoice.xml");
    zip.writeUInt16LE(1, 30 + Buffer.from("invoice.xml").length + 34);
    expect(() => inspectFiscalZip(zip)).toThrow();
  });
  it("rejects Unix symbolic-link members", () => {
    const zip = makeZip("invoice.xml");
    const central = 30 + Buffer.from("invoice.xml").length;
    zip[central + 5] = 3;
    zip.writeUInt32LE(0xa0000000, central + 38);
    expect(() => inspectFiscalZip(zip)).toThrow();
  });
  it("rejects bytes hidden between the directory and EOCD", () => {
    const zip = makeZip("invoice.xml");
    const end = zip.length - 22;
    expect(() => inspectFiscalZip(Buffer.concat([
      zip.subarray(0, end), Buffer.from("hidden"), zip.subarray(end),
    ]))).toThrow();
  });
  it("rejects ambiguous duplicate SPV messages before download", async () => {
    const download = jest.fn();
    const message = { id: "7", requestId: "12345", createdAt: "", messageType: "invoice", details: "" };
    const result = await archiveOfficialFiscalResponse({
      issuerCui: "12345674", uploadIndex: "12345",
      client: { status: async () => ({ status: "ok", downloadId: "7" }),
        listMessages: async () => [message, { ...message }], download },
      storage: { put: jest.fn(), get: jest.fn() },
    });
    expect(result).toEqual({ kind: "hold", reason: "message_download_index_mismatch" });
    expect(download).not.toHaveBeenCalled();
  });
});

function nonemptyZip(trailing=false,stored=false) {
  const name="invoice.xml",bytes=Buffer.from("<Invoice>Synthetic</Invoice>");
  let crc=0xffffffff;
  for(const byte of bytes){crc^=byte;for(let bit=0;bit<8;bit++)crc=(crc>>>1)^(0xedb88320&-(crc&1));}
  crc=(crc^0xffffffff)>>>0;
  const packed=stored?bytes:Buffer.concat([deflateRawSync(bytes),...(trailing?[Buffer.from("hidden")]:[])]);
  const zip=makeZip(name),offset=30+name.length;
  const local=zip.subarray(0,offset),central=zip.subarray(offset,zip.length-22),end=zip.subarray(zip.length-22);
  local.writeUInt16LE(stored?0:8,8);central.writeUInt16LE(stored?0:8,10);
  local.writeUInt32LE(crc,14);central.writeUInt32LE(crc,16);
  local.writeUInt32LE(packed.length,18);central.writeUInt32LE(packed.length,20);
  local.writeUInt32LE(bytes.length,22);central.writeUInt32LE(bytes.length,24);
  end.writeUInt32LE(offset+packed.length,16);
  return Buffer.concat([local,packed,central,end]);
}
describe("ZIP payload completeness",()=>{
  it("accepts valid nonempty deflated and stored members",()=>{
    expect(inspectFiscalZip(nonemptyZip()).memberNames).toEqual(["invoice.xml"]);
    expect(inspectFiscalZip(nonemptyZip(false,true)).memberNames).toEqual(["invoice.xml"]);
  });
  it("rejects bytes appended inside the declared deflate member",()=>{
    expect(()=>inspectFiscalZip(nonemptyZip(true))).toThrow(/suffix/);
  });
});

describe("archive structural and custody boundary matrix",()=>{
  it("rejects invalid directory and unsafe member metadata independently",()=>{
    const mutations:Array<(b:Buffer,c:number,e:number)=>void>=[
      (b,c,e)=>b.writeUInt16LE(1,e+4),(b,c,e)=>b.writeUInt16LE(1,e+6),(b,c,e)=>b.writeUInt16LE(65,e+10),
      (b,c,e)=>b.writeUInt16LE(0,e+8),(b,c,e)=>{b.writeUInt16LE(0,e+8);b.writeUInt16LE(0,e+10);},
      (b,c,e)=>b.writeUInt32LE(0xffffffff,e+12),(b,c,e)=>b.writeUInt32LE(0xffffffff,e+16),
      (b,c,e)=>b.writeUInt32LE(0,c),(b,c,e)=>b.writeUInt16LE(1,c+34),(b,c,e)=>b.writeUInt32LE(0x10,c+38),
      (b,c,e)=>{b[c+5]=3;b.writeUInt32LE(0xa0000000,c+38);},
      (b,c,e)=>b.writeUInt16LE(0,c+28),(b,c,e)=>b.writeUInt32LE(0xffffffff,c+20),(b,c,e)=>b.writeUInt32LE(0xffffffff,c+24),
      (b,c,e)=>b.writeUInt32LE(c,c+42),(b,c,e)=>b.writeUInt16LE(1,c+8),(b,c,e)=>b.writeUInt16LE(99,c+10),
      (b,c,e)=>b.writeUInt32LE(1,c+24),(b,c,e)=>{b.writeUInt32LE(1,c+20);b.writeUInt32LE(201,c+24);},
      (b,c,e)=>b.writeUInt16LE(65535,c+32),(b,c,e)=>b.writeUInt16LE(1,6),
      (b,c,e)=>b.writeUInt16LE(65535,28),(b,c,e)=>b.writeUInt16LE(1,26),
    ];
    for(const mutate of mutations){
      const b=makeZip("invoice.xml"),c=30+Buffer.byteLength("invoice.xml"),e=b.length-22;mutate(b,c,e);
      expect(()=>inspectFiscalZip(b)).toThrow();
    }
  });
  it.each(["/invoice.xml","\\invoice.xml","x\\invoice.xml","x:invoice.xml","x\u0000.xml","x\u0001.xml","x//invoice.xml","x/./invoice.xml","é.xml"])("rejects unsafe member name %#",name=>{
    expect(()=>inspectFiscalZip(makeZip(name))).toThrow();
  });
  it("holds unknown processing and archive integrity failures without signature approval",async()=>{
    const data=makeZip("invoice.xml");
    const fixture={issuerCui:"12345674",uploadIndex:"123",client:{
      status:jest.fn(async()=>({status:"ok",downloadId:"9"})),
      listMessages:jest.fn(async()=>[{id:"9",requestId:"123",createdAt:"",messageType:"invoice",details:""}]),
      download:jest.fn(async()=>Uint8Array.from(data).buffer),
    },storage:{put:jest.fn(async()=>{}),get:jest.fn(async()=>Buffer.from("corrupt"))}};
    await expect(archiveOfficialFiscalResponse({...fixture,issuerCui:"wrong"})).rejects.toThrow();
    await expect(archiveOfficialFiscalResponse({...fixture,listDays:0})).rejects.toThrow();
    fixture.client.status.mockResolvedValueOnce({status:"in prelucrare",downloadId:""});
    expect(await archiveOfficialFiscalResponse(fixture)).toEqual({kind:"processing"});
    fixture.client.status.mockResolvedValueOnce({status:"unknown",downloadId:"9"});
    expect(await archiveOfficialFiscalResponse(fixture)).toEqual({kind:"hold",reason:"unverified_upload_status"});
    fixture.client.download.mockResolvedValueOnce(Uint8Array.from([1,2]).buffer);
    expect(await archiveOfficialFiscalResponse(fixture)).toEqual({kind:"hold",reason:"unsafe_archive"});
    const verify=jest.fn(async()=>true);
    expect(await archiveOfficialFiscalResponse({...fixture,verifier:{verify}})).toEqual({kind:"hold",reason:"archive_integrity_failed"});
    expect(verify).not.toHaveBeenCalled();
    fixture.storage.get.mockResolvedValue(data);
    verify.mockRejectedValueOnce(Error("trust unavailable"));
    expect(await archiveOfficialFiscalResponse({...fixture,verifier:{verify}})).toMatchObject({kind:"archived",signature:"unverified"});
  });
});

it("validates ZIP extra-field structure and multiple distinct local ranges",()=>{
  const name="invoice.xml",base=makeZip(name),localEnd=30+name.length,centralEnd=base.length-22;
  function withExtra(extra:Buffer){
    const local=Buffer.from(base.subarray(0,localEnd)),dir=Buffer.from(base.subarray(localEnd,centralEnd)),end=Buffer.from(base.subarray(centralEnd));
    local.writeUInt16LE(extra.length,28);dir.writeUInt16LE(extra.length,30);
    end.writeUInt32LE(dir.length+extra.length,12);end.writeUInt32LE(local.length+extra.length,16);
    return Buffer.concat([local,extra,dir,extra,end]);
  }
  expect(inspectFiscalZip(withExtra(Buffer.from([0x34,0x12,0,0]))).memberNames).toEqual([name]);
  for(const extra of [Buffer.from([1]),Buffer.from([0x34,0x12,5,0]),Buffer.from([1,0,0,0]),Buffer.from([0x75,0x70,0,0]),Buffer.from([0x75,0x63,0,0])]){
    expect(()=>inspectFiscalZip(withExtra(extra))).toThrow();
  }
  const second=makeZip("other.xml"),secondLocalEnd=30+"other.xml".length;
  const l1=base.subarray(0,localEnd),l2=second.subarray(0,secondLocalEnd),d1=base.subarray(localEnd,centralEnd),d2=Buffer.from(second.subarray(secondLocalEnd,second.length-22)),end=Buffer.from(base.subarray(centralEnd));
  d2.writeUInt32LE(l1.length,42);
  end.writeUInt16LE(2,8);end.writeUInt16LE(2,10);end.writeUInt32LE(d1.length+d2.length,12);end.writeUInt32LE(l1.length+l2.length,16);
  expect(inspectFiscalZip(Buffer.concat([l1,l2,d1,d2,end])).memberNames).toEqual([name,"other.xml"]);
  // A local header gap remains invalid even when directory offsets are adjusted.
  d2.writeUInt32LE(l1.length+1,42);end.writeUInt32LE(l1.length+l2.length+1,16);
  expect(()=>inspectFiscalZip(Buffer.concat([l1,Buffer.from([0]),l2,d1,d2,end]))).toThrow(/between/);
});
it("reports verified archive signature only after injected verification and exact readback",async()=>{
  const bytes=makeZip("invoice.xml"),verify=jest.fn(async()=>true);
  const result=await archiveOfficialFiscalResponse({issuerCui:"12345674",uploadIndex:"123",client:{status:async()=>({status:"ok",downloadId:"9"}),listMessages:async()=>[{id:"9",requestId:"123",createdAt:"",messageType:"invoice",details:""}],download:async()=>Uint8Array.from(bytes).buffer},storage:{put:async()=>{},get:async()=>bytes},verifier:{verify}});
  expect(result).toMatchObject({kind:"archived",signature:"verified"});expect(verify).toHaveBeenCalledTimes(1);
});

describe("ZIP validation stage and exact structural limits",()=>{
  it("rejects independently invalid EOCD and directory bounds at their owning validation stage",()=>{
    expect(()=>inspectFiscalZip(Buffer.alloc(21))).toThrow("Invalid fiscal ZIP size");
    expect(()=>inspectFiscalZip(Buffer.alloc(10*1024*1024+1))).toThrow("Invalid fiscal ZIP size");
    const base=makeZip("invoice.xml");
    const e=base.length-22;
    for(const patch of [(b:Buffer)=>b.writeUInt16LE(1,e+20),(b:Buffer)=>b.writeUInt32LE(0,e)]){
      const b=Buffer.from(base);patch(b);
      expect(()=>inspectFiscalZip(b)).toThrow("Missing ZIP end-of-directory");
    }
    const comment=Buffer.alloc(22);comment.writeUInt32LE(0x06054b50,0);comment.writeUInt16LE(1,20);
    const valid=Buffer.from(base);valid.writeUInt16LE(comment.length,e+20);
    expect(inspectFiscalZip(Buffer.concat([valid,comment])).memberNames).toEqual(["invoice.xml"]);
    for(const patch of [(b:Buffer)=>b.writeUInt32LE(0xffffffff,e+12),(b:Buffer)=>b.writeUInt32LE(0xffffffff,e+16),(b:Buffer)=>b.writeUInt32LE(0,e+12)]){
      const b=Buffer.from(base);patch(b);
      expect(()=>inspectFiscalZip(b)).toThrow("Invalid ZIP directory range");
    }
  });
  it("rejects each unsafe central member field before checking the local header",()=>{
    const name="invoice.xml",c=30+name.length;
    const patches=[
      (b:Buffer)=>b.writeUInt16LE(0,c+28),
      (b:Buffer)=>b.writeUInt32LE(0xffffffff,c+20),
      (b:Buffer)=>b.writeUInt32LE(0xffffffff,c+24),
      (b:Buffer)=>b.writeUInt32LE(c,c+42),
      (b:Buffer)=>b.writeUInt16LE(1,c+8),
      (b:Buffer)=>b.writeUInt16LE(99,c+10),
      (b:Buffer)=>b.writeUInt32LE(1,c+24),
      (b:Buffer)=>{b.writeUInt32LE(1,c+20);b.writeUInt32LE(201,c+24);},
      (b:Buffer)=>{b[c+5]=3;b.writeUInt32LE(0xa0000000,c+38);},
    ];
    for(const patch of patches){
      const b=makeZip(name);patch(b);
      expect(()=>inspectFiscalZip(b)).toThrow("Unsupported or unsafe ZIP member");
    }
    const regular=makeZip(name);regular[c+5]=3;regular.writeUInt32LE(0x80000000,c+38);
    expect(inspectFiscalZip(regular).memberNames).toEqual([name]);
  });
  it("checks the local reference and exact header correlation before decoding payloads",()=>{
    const name="invoice.xml",c=30+name.length;
    for(const patch of [(b:Buffer)=>b.writeUInt32LE(0,0),(b:Buffer)=>b.writeUInt32LE(c-1,c+42)]){
      const b=makeZip(name);patch(b);
      expect(()=>inspectFiscalZip(b)).toThrow("Invalid ZIP local header reference");
    }
    for(const patch of [(b:Buffer)=>b.writeUInt32LE(1,22),(b:Buffer)=>b.writeUInt16LE(1,26),(b:Buffer)=>b.writeUInt16LE(65535,28)]){
      const b=makeZip(name);patch(b);
      expect(()=>inspectFiscalZip(b)).toThrow("ZIP local and central headers disagree");
    }
  });
  it("accepts the exact compression ratio limit without inflating an unsafe expansion",()=>{
    // Raw DEFLATE may have different compression ratios across zlib builds.
    // Construct a valid stored member and manipulate only declared central metadata.
    const b=makeZip("invoice.xml"),c=30+"invoice.xml".length;
    b.writeUInt32LE(1,c+20);b.writeUInt32LE(201,c+24);b.writeUInt16LE(8,c+10);
    expect(()=>inspectFiscalZip(b)).toThrow("Unsupported or unsafe ZIP member");
    b.writeUInt32LE(200,c+24);
    expect(()=>inspectFiscalZip(b)).toThrow("ZIP local and central headers disagree");
  });
  it("rejects duplicate names even when each local member is individually valid",()=>{
    const name="invoice.xml",base=makeZip(name),c=30+name.length,e=base.length-22;
    const local=base.subarray(0,c),d1=base.subarray(c,e),d2=Buffer.from(d1),end=Buffer.from(base.subarray(e));
    d2.writeUInt32LE(local.length,42);
    end.writeUInt16LE(2,8);end.writeUInt16LE(2,10);end.writeUInt32LE(d1.length+d2.length,12);end.writeUInt32LE(local.length*2,16);
    expect(()=>inspectFiscalZip(Buffer.concat([local,local,d1,d2,end]))).toThrow("Unsafe or duplicate ZIP member name");
  });
});

describe("Python backport: explicit archive custody uncertainty",()=>{
  function fixture(){
    const zip=makeZip("invoice.xml");
    const client={
      status:jest.fn(async()=>({status:"ok",downloadId:"7"})),
      listMessages:jest.fn(async()=>[{id:"7",requestId:"12345",createdAt:"",messageType:"invoice",details:""}]),
      download:jest.fn(async()=>zip.buffer.slice(zip.byteOffset,zip.byteOffset+zip.byteLength) as ArrayBuffer),
    };
    const storage={put:jest.fn(async(_key:string,_bytes:Uint8Array)=>{}),get:jest.fn(async()=>Uint8Array.from(zip))};
    const verifier={verify:jest.fn(async()=>true)};
    return {issuerCui:"12345674",uploadIndex:"12345",client,storage,verifier};
  }
  it("reports lost archive acknowledgement without claiming custody or verifying signature",async()=>{
    const f=fixture();f.storage.put.mockRejectedValueOnce(Error("lost acknowledgement"));
    expect(await archiveOfficialFiscalResponse(f)).toEqual({kind:"hold",reason:"archive_write_unconfirmed"});
    expect(f.storage.get).not.toHaveBeenCalled();expect(f.verifier.verify).not.toHaveBeenCalled();
  });
  it("reports unavailable provider reads and corrupt readback without signature verification",async()=>{
    for(const [stage,reason] of [["status","provider_status_unavailable"],["listMessages","message_inventory_unavailable"],["download","unsafe_archive"]] as const){
      const f=fixture();f.client[stage].mockRejectedValueOnce(Error("offline"));
      expect(await archiveOfficialFiscalResponse(f)).toEqual({kind:"hold",reason});
      expect(f.storage.put).not.toHaveBeenCalled();
    }
    const f=fixture();f.storage.get.mockResolvedValueOnce(Uint8Array.from([1]));
    expect(await archiveOfficialFiscalResponse(f)).toEqual({kind:"hold",reason:"archive_integrity_failed"});
    expect(f.verifier.verify).not.toHaveBeenCalled();
  });
  it("validates the lookup window before provider I/O",async()=>{
    const f=fixture();
    await expect(archiveOfficialFiscalResponse({...f,listDays:61})).rejects.toThrow();
    expect(f.client.status).not.toHaveBeenCalled();
  });
});


describe("Independent fiscal archive correlation and readback boundaries",()=>{
  function fixture(){
    const zip=makeZip("invoice.xml"),bytes=Uint8Array.from(zip);
    const status=jest.fn(async()=>({status:"ok" as const,downloadId:"6789"}));
    const listMessages=jest.fn(async()=>[{id:"6789",requestId:"12345",createdAt:"",messageType:"invoice",details:""}]);
    const download=jest.fn(async()=>bytes.buffer as ArrayBuffer);
    const put=jest.fn(async(_key:string,_content:Uint8Array)=>{});
    const get=jest.fn(async(_key:string)=>bytes);
    const verify=jest.fn(async()=>true);
    return {issuerCui:"12345674",uploadIndex:"12345",client:{status,listMessages,download},storage:{put,get},verifier:{verify}};
  }
  it("rejects each invalid correlation identifier before provider I/O",async()=>{
    const f=fixture();
    for(const patch of [{issuerCui:123},{issuerCui:"1"},{issuerCui:"1".repeat(13)},{issuerCui:"12x"},
      {uploadIndex:123},{uploadIndex:""},{uploadIndex:"1".repeat(33)},{uploadIndex:"123x"}]){
      await expect(archiveOfficialFiscalResponse({...f,...patch} as typeof f)).rejects.toThrow("Invalid ANAF evidence correlation key");
    }
    expect(f.client.status).not.toHaveBeenCalled();expect(f.storage.put).not.toHaveBeenCalled();
  });
  it("holds unsafe download types and lengths without storing or verifying",async()=>{
    const f=fixture();
    for(const received of [new ArrayBuffer(0),new Uint8Array([1,2]),null]){
      f.client.download.mockResolvedValueOnce(received as ArrayBuffer);
      expect(await archiveOfficialFiscalResponse(f)).toEqual({kind:"hold",reason:"unsafe_archive"});
    }
    expect(f.storage.put).not.toHaveBeenCalled();expect(f.verifier.verify).not.toHaveBeenCalled();
  });
  it("holds invalid or mismatched readback before consulting the signature verifier",async()=>{
    const f=fixture();
    const wrong=Uint8Array.from(makeZip("receipt.xml"));
    for(const received of [new Uint8Array(0),wrong,wrong.buffer,null]){
      f.storage.get.mockResolvedValueOnce(received as Uint8Array<ArrayBuffer>);
      expect(await archiveOfficialFiscalResponse(f)).toEqual({kind:"hold",reason:"archive_integrity_failed"});
    }
    expect(f.verifier.verify).not.toHaveBeenCalled();
    expect(await archiveOfficialFiscalResponse(f)).toMatchObject({kind:"archived",signature:"verified"});
  });
});
