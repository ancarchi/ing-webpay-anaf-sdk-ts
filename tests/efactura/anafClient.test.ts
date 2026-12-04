/**
 * @file Synthetic regression tests for the public financial and fiscal SDK.
 * @remarks No real merchants, customers, bank credentials, or production services are used.
 */

import {
  AnafAmbiguousError,
  AnafAuthorizationError,
  AnafExplicitError,
  createAnafClient,
} from "../../src/modules/efactura/anafClient";


const CONFIG = { token: "token-de-test", cui: "12345674", production: false };


function createMockFetch(body: string, init: { status?: number; messageType?: string } = {}) {
  const calls: Array<{ url: string; method?: string; body?: unknown; headers?: Record<string, string> }> = [];
  const mockFetch = (async (url: string, opt: { method?: string; body?: unknown; headers?: Record<string, string> }) => {
    calls.push({ url: String(url), method: opt?.method, body: opt?.body, headers: opt?.headers });
    return {
      ok: (init.status ?? 200) < 400,
      status: init.status ?? 200,
      headers: { get: (name: string) => name.toLowerCase() === "content-type" ? (init.messageType ?? "application/xml") : null },
      text: async () => body,
      arrayBuffer: async () => new TextEncoder().encode(body).buffer,
    };
  }) as unknown as typeof fetch;
  return { mockFetch, calls };
}


const UPLOAD_OK =
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><header xmlns="mfp:anaf:dgti:spv:respUploadFisier:v1" dateResponse="202608251140" ExecutionStatus="0" index_incarcare="3828"/>';

describe("ANAF SPV document upload", () => {
  it("Posts Invoice to the correct upload URL with issuer CUI", async () => {
    const { mockFetch, calls } = createMockFetch(UPLOAD_OK);
    const client = createAnafClient(CONFIG, mockFetch);
    const result = await client.upload("<Invoice/>", "UBL", false);
    expect(result.uploadIndex).toBe("3828");
    expect(calls[0].url).toContain("https://webserviceapl.anaf.ro/test/FCTEL/rest/upload");
    expect(calls[0].url).toContain("standard=UBL");
    expect(calls[0].url).toContain("cif=12345674");
    expect(calls[0].method).toBe("POST");
    expect(calls[0].headers?.authorization).toBe("Bearer token-de-test");
  });

  it("Uses dedicated uploadb2c endpoint for consumer invoices", async () => {
    const { mockFetch, calls } = createMockFetch(UPLOAD_OK);
    await createAnafClient(CONFIG, mockFetch).upload("<Invoice/>", "UBL", true);
    expect(calls[0].url).toContain("/uploadb2c?");
    expect(calls[0].url).not.toContain("/upload?");
  });

  it("Uses CN standard for CreditNote documents", async () => {
    const { mockFetch, calls } = createMockFetch(UPLOAD_OK);
    await createAnafClient(CONFIG, mockFetch).upload("<CreditNote/>", "CN", false);
    expect(calls[0].url).toContain("standard=CN");
  });

  it("Selects production ANAF host explicitly", async () => {
    const { mockFetch, calls } = createMockFetch(UPLOAD_OK);
    await createAnafClient({ ...CONFIG, production: true }, mockFetch).upload("<Invoice/>", "UBL", false);
    expect(calls[0].url).toContain("https://webserviceapl.anaf.ro/prod/FCTEL/rest/upload");
  });

  it("Treats ExecutionStatus 1 as uncertain without a verified rejection", async () => {
    const { mockFetch } = createMockFetch(
      '<header ExecutionStatus="1"><Errors errorMessage="Fisierul transmis nu este valid."/></header>',
    );
    const client = createAnafClient(CONFIG, mockFetch);
    await expect(client.upload("<Invoice/>", "UBL", false)).rejects.toBeInstanceOf(AnafAmbiguousError);
  });

  it("Rejects a nominally successful response without upload index", async () => {


    const { mockFetch } = createMockFetch('<header ExecutionStatus="0"/>');
    await expect(createAnafClient(CONFIG, mockFetch).upload("<Invoice/>", "UBL", false))
      .rejects.toBeInstanceOf(AnafAmbiguousError);
  });

  it("Distinguishes 401 authorization failures from fiscal rejection", async () => {
    const { mockFetch } = createMockFetch('{"message":"Unauthorized","status":"401"}', { status: 401, messageType: "application/json" });
    await expect(createAnafClient(CONFIG, mockFetch).upload("<Invoice/>", "UBL", false))
      .rejects.toBeInstanceOf(AnafAuthorizationError);
  });

  it("Treats provider 429 and 5xx responses as unknown outcomes", async () => {
    for (const status of [429, 500, 503]) {
      const { mockFetch } = createMockFetch("upps", { status });
      await expect(createAnafClient(CONFIG, mockFetch).upload("<Invoice/>", "UBL", false))
        .rejects.toBeInstanceOf(AnafAmbiguousError);
    }
  });

  it("Treats a disconnected network as potentially delivered", async () => {
    const mockFetch = (async () => {
      throw new Error("ECONNRESET");
    }) as unknown as typeof fetch;
    await expect(createAnafClient(CONFIG, mockFetch).upload("<Invoice/>", "UBL", false))
      .rejects.toBeInstanceOf(AnafAmbiguousError);
  });

  it("Attaches an explicit timeout to outbound ANAF calls", async () => {


    const signals: Array<AbortSignal | undefined> = [];
    const mockFetch = (async (_url: string, opt: { signal?: AbortSignal }) => {
      signals.push(opt?.signal);
      return { ok: true, status: 200, text: async () => UPLOAD_OK };
    }) as unknown as typeof fetch;
    await createAnafClient(CONFIG, mockFetch).upload("<Invoice/>", "UBL", false);
    expect(signals[0]).toBeInstanceOf(AbortSignal);
  });

  it("Rejects documents exceeding the XML size limit before POST", async () => {
    const { mockFetch, calls } = createMockFetch(UPLOAD_OK);
    const oversizedXml = `<Invoice>${"x".repeat(5 * 1024 * 1024)}</Invoice>`;
    await expect(createAnafClient(CONFIG, mockFetch).upload(oversizedXml, "UBL", false))
      .rejects.toBeInstanceOf(AnafExplicitError);
    expect(calls).toHaveLength(0);
  });
});

describe("ANAF SPV upload status", () => {
  it("Reads provider upload status and download ID", async () => {
    const { mockFetch, calls } = createMockFetch(
      '<header xmlns="mfp:anaf:dgti:efactura:stareMesajFactura:v1" stare="ok" id_descarcare="9217958"/>',
    );
    const result = await createAnafClient(CONFIG, mockFetch).status("3828");
    expect(result).toEqual({ status: "ok", downloadId: "9217958" });
    expect(calls[0].url).toContain("stareMesaj?id_incarcare=3828");
  });

  it("Preserves processing state without inventing a final outcome", async () => {
    const { mockFetch } = createMockFetch('<header stare="in prelucrare"/>');
    expect(await createAnafClient(CONFIG, mockFetch).status("3828")).toEqual({ status: "in prelucrare" });
  });

  it("Treats NOK as a fiscal processing result, not network failure", async () => {
    const { mockFetch } = createMockFetch('<header stare="nok" id_descarcare="42"/>');
    expect(await createAnafClient(CONFIG, mockFetch).status("3828")).toEqual({ status: "nok", downloadId: "42" });
  });

  it("Rejects unsafe upload IDs before building provider URLs", async () => {
    const { mockFetch, calls } = createMockFetch('<header stare="ok"/>');
    await expect(createAnafClient(CONFIG, mockFetch).status("3828&cif=999")).rejects.toBeInstanceOf(AnafExplicitError);
    expect(calls).toHaveLength(0);
  });
});

describe("ANAF SPV message list", () => {
  it("Queries messages by days and issuer fiscal identifier", async () => {
    const { mockFetch, calls } = createMockFetch(
      JSON.stringify({
        mesaje: [
          { data_creare: "202608251140", "tip": "FACTURA TRIMISA", id_solicitare: "3828", "detalii": "ok", id: "9217958" },
        ],
      }),
      { messageType: "application/json" },
    );
    const messages = await createAnafClient(CONFIG, mockFetch).listMessages(3);
    expect(calls[0].url).toContain("listaMesajeFactura?zile=3&cif=12345674");
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({ requestId: "3828", messageType: "FACTURA TRIMISA", id: "9217958" });
  });

  it("Rejects message lookups beyond provider window", async () => {

    const { mockFetch, calls } = createMockFetch("{}");
    await expect(createAnafClient(CONFIG, mockFetch).listMessages(61)).rejects.toBeInstanceOf(AnafExplicitError);
    expect(calls).toHaveLength(0);
  });

  it("Treats a documented no-messages response as an empty list", async () => {

    const { mockFetch } = createMockFetch(JSON.stringify({ errorMessage: "Nu exista mesaje in ultimele 3 zile" }), {
      messageType: "application/json",
    });
    expect(await createAnafClient(CONFIG, mockFetch).listMessages(3)).toEqual([]);
  });
});

describe("ANAF SPV response download", () => {
  it("Returns archive response as original bytes", async () => {
    const { mockFetch, calls } = createMockFetch("PK-zip-fals");
    const arhiva = await createAnafClient(CONFIG, mockFetch).download("9217958");
    expect(Buffer.from(arhiva).toString()).toBe("PK-zip-fals");
    expect(calls[0].url).toContain("descarcare?id=9217958");
  });
});


describe("Defensive ANAF XML parsing and bounded response reads", () => {
  it("Rejects duplicated upload indexes", async () => {
    const { mockFetch } = createMockFetch('<header index_incarcare="123" index_incarcare="456"/>');
    await expect(createAnafClient(CONFIG, mockFetch).upload("<Invoice/>", "UBL", false))
      .rejects.toBeInstanceOf(AnafAmbiguousError);
  });
  it("Rejects XML DTDs and entity declarations", async () => {
    const { mockFetch } = createMockFetch('<!DOCTYPE foo><header index_incarcare="123"/>');
    await expect(createAnafClient(CONFIG, mockFetch).upload("<Invoice/>", "UBL", false))
      .rejects.toBeInstanceOf(AnafAmbiguousError);
  });
  it("Rejects oversized provider XML responses", async () => {
    const { mockFetch } = createMockFetch('<header index_incarcare="123" extra="' + "x".repeat(70_000) + '"/>');
    await expect(createAnafClient(CONFIG, mockFetch).upload("<Invoice/>", "UBL", false))
      .rejects.toBeInstanceOf(AnafAmbiguousError);
  });
});

describe("ANAF Invoice and CreditNote routing", () => {
  it("Rejects a mismatched document type and upload standard before POST", async () => {
    const { mockFetch, calls } = createMockFetch(UPLOAD_OK);
    const client = createAnafClient(CONFIG, mockFetch);
    await expect(client.upload("<CreditNote/>", "UBL", false)).rejects.toBeInstanceOf(AnafExplicitError);
    await expect(client.upload("<Invoice/>", "CN", false)).rejects.toBeInstanceOf(AnafExplicitError);
    await expect(client.upload("<Order/>", "UBL", false)).rejects.toBeInstanceOf(AnafExplicitError);
    expect(calls).toHaveLength(0);
  });
});


describe("ANAF authorized HTTP transport isolation", () => {
  it("rejects redirects and suppresses ambient credentials and referrers", async () => {
    const fetcher = jest.fn(async (_url: string, init: RequestInit) => {
      expect(init.redirect).toBe("error");
      expect(init.credentials).toBe("omit");
      expect(init.cache).toBe("no-store");
      expect(init.referrerPolicy).toBe("no-referrer");
      return { ok: true, status: 200, text: async () => '<header stare="ok"/>' };
    }) as unknown as typeof fetch;
    expect(await createAnafClient(CONFIG, fetcher).status("3828")).toEqual({ status: "ok" });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it("treats an already-followed redirect as an indeterminate provider result", async () => {
    const fetcher = (async () => ({
      ok: true, redirected: true, status: 200, text: async () => '<header stare="ok"/>',
    })) as unknown as typeof fetch;
    await expect(createAnafClient(CONFIG, fetcher).status("3828"))
      .rejects.toBeInstanceOf(AnafAmbiguousError);
  });
});

describe("ANAF message-list fail-closed provider contract", () => {
  it("accepts the explicit empty-list message in both supported provider envelopes", async () => {
    const known = [
      { errorMessage: "Nu exista mesaje in ultimele 3 zile" },
      { eroare: "Nu exista mesaje in intervalul selectat", titlu: "Lista Mesaje" },
      { mesaje: [] },
    ];
    for (const value of known) {
      const { mockFetch } = createMockFetch(JSON.stringify(value), { messageType: "application/json" });
      expect(await createAnafClient(CONFIG, mockFetch).listMessages(3)).toEqual([]);
    }
  });
  it("does not disguise unauthorized or unexpected HTTP-200 provider replies as an empty inbox", async () => {
    const responses = [
      {}, null, [], { eroare: "Nu aveti drept de interogare pentru CIF" },
      { errorMessage: "Token expirat" }, { mesaje: null },
      { mesaje: [], eroare: "Interogare refuzata" },
      { mesaje: [null] }, { mesaje: [{}] },
      { mesaje: [{ id: "123", tip: "" }] },
    ];
    for (const value of responses) {
      const { mockFetch } = createMockFetch(JSON.stringify(value), { messageType: "application/json" });
      await expect(createAnafClient(CONFIG, mockFetch).listMessages(1))
        .rejects.toBeInstanceOf(AnafAmbiguousError);
    }
  });
  it("preserves a valid and authenticated synthetic message-list response", async () => {
    const { mockFetch } = createMockFetch(JSON.stringify({
      mesaje: [{ id: "9217958", id_solicitare: "3828", tip: "FACTURA TRIMISA",
        data_creare: "202608251140", detalii: "synthetic" }],
    }), { messageType: "application/json" });
    const messages = await createAnafClient(CONFIG, mockFetch).listMessages(1);
    expect(messages).toHaveLength(1);
    expect(messages[0].id).toBe("9217958");
  });
});

describe("ANAF transport error minimization", () => {
  it("does not expose arbitrary transport error text from a custom fetch implementation", async () => {
    const marker = "synthetic-sensitive-error-message";
    const fakeFetch = (async () => {
      throw new Error("remote error detail includes " + marker);
    }) as unknown as typeof fetch;
    const client = createAnafClient(CONFIG, fakeFetch);
    for (const call of [() => client.status("3828"), () => client.listMessages(1)]) {
      try {
        await call();
        throw new Error("Expected a conservative ANAF transport failure");
      } catch (error) {
        expect(error).toBeInstanceOf(AnafAmbiguousError);
        expect(String(error)).not.toContain(marker);
      }
    }
  });
});

describe("ANAF status structural boundary",()=>{
  it.each([
    '<html><header stare="ok" id_descarcare="42"/></html>',
    '<header note=\' stare="ok" id_descarcare="42" \'/>',
    '<header stare="ok" id_descarcare="42">',
    '<header stare="ok" id_descarcare="42"/>junk',
    '<header stare="ok" id_descarcare="42"><Errors/></header>',
    '<header stare="ok" id_descarcare="42" bad="x" bad="y"/>',
    '<header stare="ok" id_descarcare="not-a-number"/>',
  ])("rejects an unverified status envelope %s",async xml=>{
    const {mockFetch}=createMockFetch(xml);
    await expect(createAnafClient(CONFIG,mockFetch).status("3828")).rejects.toBeInstanceOf(AnafAmbiguousError);
  });
});

it("cannot switch the configured issuer or environment after construction",async()=>{
  const config={...CONFIG};const {mockFetch,calls}=createMockFetch(UPLOAD_OK);
  const client=createAnafClient(config,mockFetch);config.cui="999999";config.production=true;config.token="other";
  await client.upload("<Invoice/>","UBL",false);
  expect(calls[0].url).toContain("/test/");expect(calls[0].url).toContain("cif=12345674");
  expect(calls[0].headers?.authorization).toBe("Bearer token-de-test");
});
it("rejects invalid runtime upload route and nonnumeric provider IDs before network access",async()=>{
  const {mockFetch,calls}=createMockFetch(UPLOAD_OK);const client=createAnafClient(CONFIG,mockFetch);
  await expect(client.upload("<Invoice/>","UBL","false" as unknown as boolean)).rejects.toBeInstanceOf(AnafExplicitError);
  await expect(client.status("not-an-index")).rejects.toBeInstanceOf(AnafExplicitError);
  await expect(client.download("not-an-id")).rejects.toBeInstanceOf(AnafExplicitError);
  expect(()=>createAnafClient({...CONFIG,production:"false" as unknown as boolean},mockFetch)).toThrow();
  expect(calls).toHaveLength(0);
});

describe("SPV transport and correlation boundaries",()=>{
  it("rejects invalid client and token before transport",async()=>{
    const f=jest.fn(async()=>new Response(UPLOAD_OK)) as unknown as typeof fetch;
    for(const patch of [{production:undefined},{cui:123},{cui:"bad"}])
      expect(()=>createAnafClient({...CONFIG,...patch} as typeof CONFIG,f)).toThrow(AnafExplicitError);
    await expect(createAnafClient({...CONFIG,token:""},f).status("123")).rejects.toBeInstanceOf(AnafAuthorizationError);
    expect(f).not.toHaveBeenCalled();
  });
  it("bounds streamed and fallback response reads",async()=>{
    for(const response of [
      ()=>new Response(UPLOAD_OK,{headers:{"content-length":"bad"}}),
      ()=>new Response(UPLOAD_OK,{headers:{"content-length":"65537"}}),
      ()=>new Response("x".repeat(65537)),
      ()=>new Response(new ReadableStream({start(c){c.error(Error("offline"));}})),
      ()=>({ok:true,status:200,text:async()=>"x".repeat(65537)}) as unknown as Response,
      ()=>({ok:true,status:200,text:async()=>{throw Error("offline");}}) as unknown as Response
    ]){
      await expect(createAnafClient(CONFIG,async()=>response()).upload("<Invoice/>","UBL",false)).rejects.toBeInstanceOf(AnafAmbiguousError);
    }
    expect(await createAnafClient(CONFIG,async()=>({ok:true,status:200,text:async()=>UPLOAD_OK}) as unknown as Response).upload("<Invoice/>","UBL",false)).toEqual({uploadIndex:"3828"});
  });
  it("rejects wrong route and unsupported or excessive XML before POST",async()=>{
    const f=jest.fn() as unknown as typeof fetch;const c=createAnafClient(CONFIG,f);
    await expect(c.upload("<Unknown/>","UBL",false)).rejects.toBeInstanceOf(AnafExplicitError);
    await expect(c.upload("<Invoice/>","CN",false)).rejects.toBeInstanceOf(AnafExplicitError);
    await expect(c.upload("<Invoice>"+ "x".repeat(10*1024*1024)+"</Invoice>","UBL",false)).rejects.toBeInstanceOf(AnafExplicitError);
    await expect(c.status(123 as unknown as string)).rejects.toBeInstanceOf(AnafExplicitError);
    expect(f).not.toHaveBeenCalled();
  });
  it("rejects missing message arrays and inconsistent messages",async()=>{
    for(const payload of [{},{mesaje:[],eroare:"failure"},{mesaje:[42]},{mesaje:[{id:"bad",tip:"invoice"}]},{mesaje:[{id:"123",tip:""}]}]){
      await expect(createAnafClient(CONFIG,async()=>new Response(JSON.stringify(payload))).listMessages(30)).rejects.toBeInstanceOf(AnafAmbiguousError);
    }
    expect(await createAnafClient(CONFIG,async()=>new Response(JSON.stringify({eroare:"Nu exista mesaje"}))).listMessages(30)).toEqual([]);
  });
});


describe("Independent ANAF list transport and bounded admission",()=>{
  it("rejects invalid intervals before any HTTP request",async()=>{
    const {mockFetch,calls}=createMockFetch('{"mesaje":[]}');
    const client=createAnafClient(CONFIG,mockFetch);
    for(const days of [0,61,1.5]){
      await expect(client.listMessages(days)).rejects.toThrow("Invalid message-list interval");
    }
    expect(calls).toHaveLength(0);
    expect(await client.listMessages(1)).toEqual([]);
    expect(await client.listMessages(60)).toEqual([]);
  });
  it("uses the streamed bytes and never consults a contradictory fallback",async()=>{
    const response=new Response('{"mesaje":[]}');
    const fallback=jest.spyOn(response,"arrayBuffer").mockRejectedValue(Error("fallback forbidden"));
    try{
      expect(await createAnafClient(CONFIG,async()=>response).listMessages(1)).toEqual([]);
      expect(fallback).not.toHaveBeenCalled();
      expect(response.body?.locked).toBe(false);
    }finally{fallback.mockRestore();}
  });
  it("distinguishes malformed envelopes and malformed rows from missing identities",async()=>{
    for(const payload of [[],null,123,"bad"]){
      const {mockFetch}=createMockFetch(JSON.stringify(payload));
      await expect(createAnafClient(CONFIG,mockFetch).listMessages(1)).rejects.toThrow("ANAF message list envelope is invalid.");
    }
    for(const row of [[],null,123,"bad"]){
      const {mockFetch}=createMockFetch(JSON.stringify({mesaje:[row]}));
      await expect(createAnafClient(CONFIG,mockFetch).listMessages(1)).rejects.toThrow("ANAF message list contains a malformed item.");
    }
  });
});
