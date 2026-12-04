import {
  ANAF_VALIDATOR_BASE_URL,
  AnafValidationUnavailable,
  detectFiscalValidationStandard,
  validateAnafXml,
} from "../../src/modules/efactura/validator";
const INVOICE = '<?xml version="1.0" encoding="UTF-8"?><Invoice xmlns="urn:oasis:names:specification:ubl:schema:xsd:Invoice-2"/>';
const CREDIT_NOTE = '<CreditNote xmlns="urn:oasis:names:specification:ubl:schema:xsd:CreditNote-2"/>';
const respond = (body: unknown, status = 200): typeof fetch =>
  jest.fn(async () => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })) as unknown as typeof fetch;

describe("official ANAF public XML validator", () => {
  it("routes an invoice and a credit note according to the XML root", () => {
    expect(detectFiscalValidationStandard(INVOICE)).toBe("FACT1");
    expect(detectFiscalValidationStandard(CREDIT_NOTE)).toBe("FCN");
    expect(() => detectFiscalValidationStandard("<Order/>")).toThrow(AnafValidationUnavailable);
    expect(() => detectFiscalValidationStandard('<!DOCTYPE xml><Invoice/>')).toThrow(AnafValidationUnavailable);
  });
  it("requires authoritative stare=ok rather than relying on successful report messages", async () => {
    const fetcher = respond({ stare: "nok", Messages: [{ message: "codEroare=BR-RO-101; report successful" }] });
    const result = await validateAnafXml(INVOICE, fetcher);
    expect(result).toEqual({ valid: false, standard: "FACT1", ruleCodes: ["BR-RO-101"], messages: ["codEroare=BR-RO-101; report successful"] });
    expect(fetcher).toHaveBeenCalledWith(ANAF_VALIDATOR_BASE_URL + "/FACT1", expect.objectContaining({ method: "POST", body: INVOICE }));
  });
  it("handles successful credit-note validation without assuming invoice routing", async () => {
    const fetcher = respond({ stare: "ok", Messages: [] });
    expect(await validateAnafXml(CREDIT_NOTE, fetcher)).toEqual({ valid: true, standard: "FCN", ruleCodes: [], messages: [] });
    expect(fetcher).toHaveBeenCalledWith(ANAF_VALIDATOR_BASE_URL + "/FCN", expect.anything());
  });
  it.each([{ stare: "pending" }, {}, [], null, { stare: "ok", Messages: "invalid" }])(
    "rejects inconclusive validation envelopes: %s", async body => {
      await expect(validateAnafXml(INVOICE, respond(body))).rejects.toBeInstanceOf(AnafValidationUnavailable);
    },
  );
  it("rejects HTTP failures and malformed responses rather than treating them as invalid invoices", async () => {
    await expect(validateAnafXml(INVOICE, respond({}, 503))).rejects.toBeInstanceOf(AnafValidationUnavailable);
    const fetcher = jest.fn(async () => new Response("<html>error</html>")) as unknown as typeof fetch;
    await expect(validateAnafXml(INVOICE, fetcher)).rejects.toBeInstanceOf(AnafValidationUnavailable);
  });
  it("rejects oversized and malformed rule details", async () => {
    await expect(validateAnafXml(INVOICE, respond({ stare: "ok", Messages: [{ message: "x".repeat(5000) }] })))
      .rejects.toBeInstanceOf(AnafValidationUnavailable);
    const fetcher = jest.fn(async () => new Response("x".repeat(1_100_000))) as unknown as typeof fetch;
    await expect(validateAnafXml(INVOICE, fetcher)).rejects.toBeInstanceOf(AnafValidationUnavailable);
  });
  it("handles network failures without claiming a document was rejected", async () => {
    const fetcher = jest.fn(async () => { throw new Error("connection closed"); }) as unknown as typeof fetch;
    await expect(validateAnafXml(INVOICE, fetcher)).rejects.toBeInstanceOf(AnafValidationUnavailable);
  });
});

it("rejects conflicting duplicate validator status", async () => {
  await expect(validateAnafXml(INVOICE, async () => new Response('{"stare":"nok","stare":"ok"}')))
    .rejects.toBeInstanceOf(AnafValidationUnavailable);
});

describe("validation transport limits and rule extraction",()=>{
  it("rejects oversized XML before transport and unknown response lengths",async()=>{
    const f=jest.fn(async()=>new Response("{}"));
    await expect(validateAnafXml("",f as unknown as typeof fetch)).rejects.toBeInstanceOf(AnafValidationUnavailable);
    await expect(validateAnafXml("<Invoice>"+ "x".repeat(5*1024*1024)+"</Invoice>",f as unknown as typeof fetch)).rejects.toBeInstanceOf(AnafValidationUnavailable);
    expect(f).not.toHaveBeenCalled();
    for(const length of ["invalid","1048577"]){
      await expect(validateAnafXml(INVOICE,async()=>new Response("{}",{headers:{"content-length":length}}))).rejects.toBeInstanceOf(AnafValidationUnavailable);
    }
  });
  it("bounds nonstreamed and malformed UTF-8 responses",async()=>{
    const mock=(text:()=>Promise<string>)=>async()=>({ok:true,status:200,text}) as unknown as Response;
    expect(await validateAnafXml(INVOICE,mock(async()=>JSON.stringify({stare:"ok"})))).toMatchObject({valid:true});
    await expect(validateAnafXml(INVOICE,mock(async()=>"x".repeat(1048577)))).rejects.toBeInstanceOf(AnafValidationUnavailable);
    await expect(validateAnafXml(INVOICE,mock(async()=>{throw Error("offline");}))).rejects.toBeInstanceOf(AnafValidationUnavailable);
    await expect(validateAnafXml(INVOICE,async()=>new Response(Uint8Array.from([255])))).rejects.toBeInstanceOf(AnafValidationUnavailable);
  });
  it("validates bounded message arrays and deduplicates extracted rule codes",async()=>{
    for(const Messages of [Array(257).fill({}),[null],[[]],[{message:42}]]){
      await expect(validateAnafXml(INVOICE,respond({stare:"ok",Messages}))).rejects.toBeInstanceOf(AnafValidationUnavailable);
    }
    expect(await validateAnafXml(INVOICE,respond({stare:"nok",Messages:[{}, {message:""}, {message:"warning"},{message:"codEroare=RULE-1"},{message:"codEroare=RULE-1"}]}))).toEqual({
      valid:false,standard:"FACT1",ruleCodes:["RULE-1"],messages:["warning","codEroare=RULE-1","codEroare=RULE-1"]
    });
  });
});

describe("validator exact response limits and stage-specific rejection",()=>{
  it("rejects bad announced length before reading the body",async()=>{
    for(const length of ["invalid","-1","01","1048577"]){
      const text=jest.fn(async()=>JSON.stringify({stare:"ok"}));
      const response={ok:true,headers:new Headers({"content-length":length}),text} as unknown as Response;
      await expect(validateAnafXml(INVOICE,async()=>response)).rejects.toThrow("ANAF validation response is too large");
      expect(text).not.toHaveBeenCalled();
    }
  });
  it("accepts exactly the configured maximum response size",async()=>{
    const body=JSON.stringify({stare:"ok"}).padEnd(1048576," ");
    const response=new Response(body,{headers:{"content-length":"1048576"}});
    expect(await validateAnafXml(INVOICE,async()=>response)).toMatchObject({valid:true});
  });
  it("supports fallback reading if the supplied body lacks a stream reader",async()=>{
    const text=jest.fn(async()=>JSON.stringify({stare:"ok"}));
    const response={ok:true,body:{},text} as unknown as Response;
    expect(await validateAnafXml(INVOICE,async()=>response)).toMatchObject({valid:true});
    expect(text).toHaveBeenCalledTimes(1);
  });
  it("rejects redirected success without reading the response",async()=>{
    const text=jest.fn(async()=>JSON.stringify({stare:"ok"}));
    const response={ok:true,redirected:true,text} as unknown as Response;
    await expect(validateAnafXml(INVOICE,async()=>response)).rejects.toThrow("ANAF validation service unavailable");
    expect(text).not.toHaveBeenCalled();
  });
  it("rejects nonobject JSON at the envelope boundary",async()=>{
    for(const value of [null,false,123,"text",[]]){
      await expect(validateAnafXml(INVOICE,respond(value))).rejects.toThrow("ANAF returned an invalid validation envelope");
    }
  });
});
