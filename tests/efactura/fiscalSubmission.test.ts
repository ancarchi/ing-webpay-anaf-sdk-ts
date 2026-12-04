import { submitFiscalDocument, validateAndSubmitFiscalDocument, type FiscalSubmissionStore, type FiscalSubmissionAttempt } from "../../src/modules/efactura/fiscalSubmission";
import { interpretAnafStatus, messagesForUpload } from "../../src/modules/efactura/statusEvidence";

function fixture() {
  const files = new Map<string, Uint8Array>();
  let saved: FiscalSubmissionAttempt | undefined;
  const calls: string[] = [];
  const store: FiscalSubmissionStore = {
    prepare: jest.fn(async value => {
      calls.push("prepare");
      if (saved) return { kind: "existing" as const, attempt: saved };
      saved = { submissionId: value.submissionId, issuerCui: value.issuerCui, xmlSha256: value.xmlSha256, standard:value.standard,b2c:value.b2c,state: "prepared" };
      return { kind: "prepared" as const, attempt: saved };
    }),
    markCallStarted: jest.fn(async () => { calls.push("started"); saved = { ...saved!, state: "call_started" }; return true; }),
    markAccepted: jest.fn(async (_id, uploadIndex) => { calls.push("accepted"); saved = { ...saved!, state: "accepted", uploadIndex }; return true; }),
    markVerifiedRejection: jest.fn(async () => { calls.push("rejected"); saved = { ...saved!, state: "verified_rejection" }; return true; }),
    markUncertain: jest.fn(async () => { calls.push("uncertain"); saved = { ...saved!, state: "uncertain" }; }),
  };
  const archive = {
    put: jest.fn(async (k: string, v: Uint8Array) => { calls.push("archive"); files.set(k, Uint8Array.from(v)); }),
    get: jest.fn(async (k: string) => { calls.push("readback"); return files.get(k)!; }),
  };
  const transport = { upload: jest.fn(async () => { calls.push("upload"); return { kind: "accepted" as const, uploadIndex: "12345" }; }) };
  const input = { submissionId: "invoice-01", issuerCui: "12345674", xml: "<Invoice/>", standard: "UBL" as const, b2c: false };
  return { input, ports: { store, archive, transport }, calls };
}
describe("durable fiscal submission", () => {
  it("commits the archive and call-start barrier before POST", async () => {
    const a = fixture();
    await expect(submitFiscalDocument(a.input, a.ports)).resolves.toEqual({ kind: "accepted", uploadIndex: "12345" });
    expect(a.calls).toEqual(["archive", "readback", "prepare", "started", "upload", "accepted"]);
    expect(await submitFiscalDocument(a.input, a.ports)).toEqual({ kind: "already_recorded", state: "accepted" });
    expect(a.ports.transport.upload).toHaveBeenCalledTimes(1);
  });
  it("keeps a potentially delivered upload as uncertain instead of retrying", async () => {
    const a = fixture();
    a.ports.transport.upload.mockRejectedValueOnce(new Error("timeout"));
    expect(await submitFiscalDocument(a.input, a.ports)).toEqual({ kind: "manual_review" });
    expect(await submitFiscalDocument(a.input, a.ports)).toEqual({ kind: "already_recorded", state: "uncertain" });
    expect(a.ports.transport.upload).toHaveBeenCalledTimes(1);
  });
  it("blocks a POST when archive readback does not match", async () => {
    const a = fixture();
    a.ports.archive.get.mockResolvedValueOnce(Buffer.from("<wrong/>"));
    await expect(submitFiscalDocument(a.input, a.ports)).rejects.toThrow(/artifact/);
    expect(a.ports.transport.upload).not.toHaveBeenCalled();
  });
  it("never turns an unpersisted positive response into a normal success", async () => {
    const a = fixture();
    a.ports.store.markAccepted = jest.fn(async () => false);
    expect(await submitFiscalDocument(a.input, a.ports)).toEqual({ kind: "manual_review", uploadIndex: "12345" });
  });
  it("fails closed on unverified transport status and never auto-posts again", async () => {
    const a = fixture();
    a.ports.transport.upload = jest.fn(async () => ({ kind: "accepted" as const, uploadIndex: "not-an-id" }));
    expect(await submitFiscalDocument(a.input, a.ports)).toEqual({ kind: "manual_review" });
  });
});
describe("official ANAF status correlation", () => {
  it("distinguishes processing, signed-package availability and explicit rejection", () => {
    expect(interpretAnafStatus({ status: "in prelucrare" })).toEqual({ kind: "processing" });
    expect(interpretAnafStatus({ status: "ok", downloadId: "123" })).toEqual({ kind: "ready", downloadId: "123" });
    expect(interpretAnafStatus({ status: "nok", downloadId: "456" })).toEqual({ kind: "rejected", downloadId: "456" });
    expect(interpretAnafStatus({ status: "ok" })).toEqual({ kind: "unknown" });
  });
  it("never correlates messages merely by date or textual similarity", () => {
    expect(messagesForUpload([
      { createdAt: "today", requestId: "123", messageType: "FACTURA", details: "sample", id: "10" },
      { createdAt: "today", requestId: "124", messageType: "FACTURA", details: "sample", id: "11" },
    ], "123")).toHaveLength(1);
  });
});

describe("fiscal submission runtime persistence boundary", () => {
  it("blocks a nonboolean call-start confirmation before transport", async () => {
    const f = fixture();
    f.ports.store.markCallStarted = async () => "true" as unknown as boolean;
    expect(await submitFiscalDocument(f.input, f.ports)).toEqual({kind:"manual_review"});
    expect(f.ports.transport.upload).not.toHaveBeenCalled();
  });
  it("does not accept a truthy nonboolean receipt commit", async () => {
    const f = fixture();
    f.ports.store.markAccepted = async () => "true" as unknown as boolean;
    expect(await submitFiscalDocument(f.input, f.ports)).toEqual({kind:"manual_review",uploadIndex:"12345"});
  });
});

describe("validated fiscal submission composition",()=>{
  const valid={valid:true,standard:"FACT1" as const,ruleCodes:[],messages:[]};
  it("validates exact XML before write-ahead archive and dispatch",async()=>{
    const f=fixture();
    const validate=jest.fn(async(xml:string)=>{expect(xml).toBe(f.input.xml);f.calls.push("validate");return valid;});
    expect(await validateAndSubmitFiscalDocument(f.input,{...f.ports,validate})).toEqual({kind:"accepted",uploadIndex:"12345"});
    expect(f.calls).toEqual(["validate","archive","readback","prepare","started","upload","accepted"]);
  });
  it.each([{...valid,valid:false},{...valid,valid:"true" as unknown as boolean},{...valid,standard:"FCN" as const}])("blocks invalid or contradictory validation %j",async verdict=>{
    const f=fixture();const result=await validateAndSubmitFiscalDocument(f.input,{...f.ports,validate:async()=>verdict});
    expect(result.kind).toMatch(/^validation_/);expect(f.calls).toEqual([]);
  });
  it("does not dispatch on validator outage or mismatched document type",async()=>{
    const f=fixture();const validate=jest.fn(async()=>{throw Error("unavailable");});
    expect(await validateAndSubmitFiscalDocument(f.input,{...f.ports,validate})).toEqual({kind:"validation_unavailable"});
    expect(await validateAndSubmitFiscalDocument({...f.input,standard:"CN"},{...f.ports,validate})).toEqual({kind:"validation_rejected"});
    expect(validate).toHaveBeenCalledTimes(1);expect(f.calls).toEqual([]);
  });
  it("uploads only bytes validated before concurrent caller mutation",async()=>{
    const f=fixture();const original=f.input.xml;
    const validate=async()=>{f.input.xml="<Invoice>changed</Invoice>";return valid;};
    expect((await validateAndSubmitFiscalDocument(f.input,{...f.ports,validate})).kind).toBe("accepted");
    expect(f.ports.transport.upload).toHaveBeenCalledWith(expect.objectContaining({xml:original}));
  });
  it("keeps raw submission input immutable during archive writes",async()=>{
    const f=fixture();const original=f.input.xml,put=f.ports.archive.put;
    f.ports.archive.put=jest.fn(async(k,v)=>{f.input.xml="<Invoice>changed</Invoice>";await put(k,v);});
    expect((await submitFiscalDocument(f.input,f.ports)).kind).toBe("accepted");
    expect(f.ports.transport.upload).toHaveBeenCalledWith(expect.objectContaining({xml:original}));
  });
});

it("never treats a conflicting fiscal upload route as an idempotent replay",async()=>{
  const f=fixture();await submitFiscalDocument(f.input,f.ports);
  expect(await submitFiscalDocument({...f.input,b2c:true},f.ports)).toEqual({kind:"manual_review"});
  expect(await submitFiscalDocument({...f.input,standard:"CN"},f.ports)).toEqual({kind:"manual_review"});
  expect(f.ports.transport.upload).toHaveBeenCalledTimes(1);
});
it("rejects a malformed existing acceptance without an upload index",async()=>{
  const f=fixture();await submitFiscalDocument(f.input,f.ports);
  const prepare=f.ports.store.prepare;
  f.ports.store.prepare=async input=>{const result=await prepare(input);return {...result,attempt:{...result.attempt,uploadIndex:undefined}};};
  expect(await submitFiscalDocument(f.input,f.ports)).toEqual({kind:"manual_review"});
});

describe("submission negative branch matrix",()=>{
  it("rejects invalid metadata before archive and validation",async()=>{
    const f=fixture(),validate=jest.fn();
    for(const patch of [{submissionId:"bad id"},{issuerCui:"bad"},{xml:""},{xml:"x".repeat(5000001)},{standard:"invalid"},{b2c:1},{submissionId:12},{issuerCui:12},{xml:12}]){
      const input={...f.input,...patch} as typeof f.input;
      await expect(submitFiscalDocument(input,f.ports)).rejects.toThrow();
      expect((await validateAndSubmitFiscalDocument(input,{...f.ports,validate})).kind).toMatch(/^validation_/);
    }
    expect(f.ports.archive.put).not.toHaveBeenCalled();expect(validate).not.toHaveBeenCalled();
  });
  it("requires exact prepared identity and state before call-start",async()=>{
    for(const patch of [{submissionId:"other"},{issuerCui:"99999999"},{xmlSha256:"bad"},{state:"unknown"},{state:"call_started"}]){
      const f=fixture(),prepare=f.ports.store.prepare;
      f.ports.store.prepare=async x=>{const v=await prepare(x);return {...v,attempt:{...v.attempt,...patch} as FiscalSubmissionAttempt};};
      expect(await submitFiscalDocument(f.input,f.ports)).toEqual({kind:"manual_review"});
      expect(f.ports.store.markCallStarted).not.toHaveBeenCalled();expect(f.ports.transport.upload).not.toHaveBeenCalled();
    }
  });
  it("records authenticated rejection only on confirmed persistence; unknown writes remain blocked",async()=>{
    for(const outcome of ["committed","false","throw"] as const){
      const f=fixture();
      const transport={upload:jest.fn(async()=>({kind:"verified_rejection" as const,reason:"synthetic rejection"}))};
      f.ports.store.markVerifiedRejection=jest.fn(async()=>{if(outcome==="throw")throw Error("offline");return outcome==="committed";});
      expect(await submitFiscalDocument(f.input,{...f.ports,transport})).toEqual({kind:outcome==="committed"?"verified_rejection":"manual_review"});
      expect(f.ports.store.markUncertain).toHaveBeenCalledTimes(outcome==="committed"?0:1);
    }
  });
  it("holds a lost accepted receipt even when uncertainty persistence fails",async()=>{
    const f=fixture();
    (f.ports.store.markAccepted as jest.Mock).mockRejectedValueOnce(Error("offline"));
    (f.ports.store.markUncertain as jest.Mock).mockRejectedValueOnce(Error("offline"));
    expect(await submitFiscalDocument(f.input,f.ports)).toEqual({kind:"manual_review",uploadIndex:"12345"});
    expect(await submitFiscalDocument(f.input,f.ports)).toEqual({kind:"already_recorded",state:"call_started"});
    expect(f.ports.transport.upload).toHaveBeenCalledTimes(1);
  });
});

describe("fiscal submission exact trust-boundary outcomes",()=>{
  it("classifies malformed issuer and XML before entering any port",async()=>{
    const f=fixture(),validate=jest.fn();
    for(const patch of [{issuerCui:null},{issuerCui:12345674},{xml:123},{xml:"x".repeat(5000001)},{standard:"INVALID"},{b2c:null}]){
      const request={...f.input,...patch} as unknown as typeof f.input;
      await expect(submitFiscalDocument(request,f.ports)).rejects.toThrow("Invalid fiscal submission request");
      expect(await validateAndSubmitFiscalDocument(request,{...f.ports,validate})).toEqual({kind:"validation_rejected"});
    }
    expect(validate).not.toHaveBeenCalled();expect(f.calls).toEqual([]);
  });
  it("does not throw or dispatch when the durable reservation envelope is absent or invalid",async()=>{
    for(const response of [null,undefined,{}, {kind:"prepared",attempt:null},{kind:"unexpected"}]){
      const f=fixture();(f.ports.store.prepare as jest.Mock).mockResolvedValueOnce(response);
      expect(await submitFiscalDocument(f.input,f.ports)).toEqual({kind:"manual_review"});
      expect(f.ports.store.markCallStarted).not.toHaveBeenCalled();expect(f.ports.transport.upload).not.toHaveBeenCalled();
    }
  });
  it("rejects a nonnumeric receipt in an existing accepted record",async()=>{
    const f=fixture();const prepare=f.ports.store.prepare;
    f.ports.store.prepare=async x=>{const v=await prepare(x);return {kind:"existing",attempt:{...v.attempt,state:"accepted",uploadIndex:"not-numeric"}};};
    expect(await submitFiscalDocument(f.input,f.ports)).toEqual({kind:"manual_review"});
    expect(f.ports.transport.upload).not.toHaveBeenCalled();
  });
  it("does not persist an empty, oversized or nonstring rejection reason as definitive",async()=>{
    for(const reason of ["","x".repeat(257),123,null]){
      const f=fixture();(f.ports.transport.upload as jest.Mock).mockResolvedValueOnce({kind:"verified_rejection",reason});
      expect(await submitFiscalDocument(f.input,f.ports)).toEqual({kind:"manual_review"});
      expect(f.ports.store.markVerifiedRejection).not.toHaveBeenCalled();
      expect(f.ports.store.markUncertain).toHaveBeenCalledWith(f.input.submissionId,"unverified_provider_response");
    }
  });
  it("accepts an exact 256-character verified rejection",async()=>{
    const f=fixture(),reason="x".repeat(256);
    (f.ports.transport.upload as jest.Mock).mockResolvedValueOnce({kind:"verified_rejection",reason});
    expect(await submitFiscalDocument(f.input,f.ports)).toEqual({kind:"verified_rejection"});
    expect(f.ports.store.markVerifiedRejection).toHaveBeenCalledWith(f.input.submissionId,reason);
  });
});

describe("Python backport: lost predispatch acknowledgement",()=>{
  it("blocks upload if preparation throws",async()=>{
    const f=fixture();f.ports.store.prepare=async()=>{throw Error("lost acknowledgement");};
    expect(await submitFiscalDocument(f.input,f.ports)).toEqual({kind:"manual_review"});
    expect(f.ports.store.markCallStarted).not.toHaveBeenCalled();
    expect(f.ports.transport.upload).not.toHaveBeenCalled();
  });
  it("never posts after a committed call-start marker with lost acknowledgement",async()=>{
    const f=fixture(),start=f.ports.store.markCallStarted;
    f.ports.store.markCallStarted=async id=>{await start(id);throw Error("lost acknowledgement");};
    expect(await submitFiscalDocument(f.input,f.ports)).toEqual({kind:"manual_review"});
    expect(await submitFiscalDocument(f.input,f.ports)).toEqual({kind:"already_recorded",state:"call_started"});
    expect(f.ports.transport.upload).not.toHaveBeenCalled();
  });
});


it("rejects matching archive content returned in the wrong representation before ledger admission",async()=>{
  const f=fixture();
  const raw=Buffer.from(f.input.xml);
  f.ports.archive.get.mockResolvedValueOnce(Uint8Array.from(raw).buffer as unknown as Uint8Array<ArrayBuffer>);
  await expect(submitFiscalDocument(f.input,f.ports)).rejects.toThrow("Original fiscal artifact could not be verified");
  expect(f.ports.store.prepare).not.toHaveBeenCalled();expect(f.ports.transport.upload).not.toHaveBeenCalled();
});
it("does not interpret malformed nonempty download identifiers as official readiness or rejection",()=>{
  for(const downloadId of ["bad","1".repeat(33),"123x"]){
    for(const status of ["ok","nok"]){
      expect(interpretAnafStatus({status,downloadId})).toEqual({kind:"unknown"});
    }
  }
});
it("validates and dispatches a correctly declared credit note through the same durable barrier",async()=>{
  const f=fixture(),xml="<CreditNote/>";
  const validate=jest.fn(async()=>({valid:true,standard:"FCN" as const,ruleCodes:[],messages:[]}));
  expect(await validateAndSubmitFiscalDocument({...f.input,xml,standard:"CN"},{...f.ports,validate})).toEqual({kind:"accepted",uploadIndex:"12345"});
  expect(validate).toHaveBeenCalledWith(xml);
  expect(f.ports.store.prepare).toHaveBeenCalledWith(expect.objectContaining({standard:"CN"}));
});

describe("Security review: immutable accepted upload receipt",()=>{
  it("returns exactly the committed index when the transport object changes during persistence",async()=>{
    for(const committed of [true,false]){
      const f=fixture(),receipt={kind:"accepted" as const,uploadIndex:"12345"};
      f.ports.transport.upload.mockResolvedValueOnce(receipt);
      f.ports.store.markAccepted=jest.fn(async(_id,index)=>{
        expect(index).toBe("12345");
        receipt.uploadIndex="99999";
        return committed;
      });
      expect(await submitFiscalDocument(f.input,f.ports)).toEqual({kind:committed?"accepted":"manual_review",uploadIndex:"12345"});
      expect(f.ports.store.markAccepted).toHaveBeenCalledWith(f.input.submissionId,"12345");
    }
  });
  it("never evaluates an accessor or commits an untrusted accepted receipt",async()=>{
    const f=fixture(),getter=jest.fn(()=>"12345");
    const receipt=Object.defineProperty({kind:"accepted"},"uploadIndex",{enumerable:true,get:getter});
    (f.ports.transport.upload as jest.Mock).mockResolvedValueOnce(receipt);
    expect(await submitFiscalDocument(f.input,f.ports)).toEqual({kind:"manual_review"});
    expect(getter).not.toHaveBeenCalled();
    expect(f.ports.store.markAccepted).not.toHaveBeenCalled();
    expect(f.ports.store.markUncertain).toHaveBeenCalledWith(f.input.submissionId,"unverified_provider_response");
  });
});
