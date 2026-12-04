/**
 * @file Synthetic regression tests for the public financial and fiscal SDK.
 * @remarks No real merchants, customers, bank credentials, or production services are used.
 */

import { lookupCompany, parseRegistryIdentifiers } from "../../src/modules/efactura/companyDetails";
import { AnafAmbiguousError } from "../../src/modules/efactura/anafClient";


/** Synthetic ANAF v9 payload: all names, identifiers and addresses are fictional. */
const SYNTHETIC_RESPONSE = {
  found: [
    {
      date_generale: {
        cui: 12345674,
        "denumire": "Example Commerce SRL",
        address: "Example registered-office address",
        nrRegCom: "J00/0000/2026",
        stare_inregistrare: "REGISTERED",
        statusRO_e_Factura: false,
      },
      inregistrare_scop_Tva: { scpTVA: true },
      stare_inactiv: { statusInactivi: false },
      adresa_sediu_social: {
        sdenumire_Localitate: "Sector 6 Bucuresti",
        sdenumire_Strada: "Sample Street",
        snumar_Strada: "148",
        sdenumire_Judet: "Bucuresti",
        scod_JudetAuto: "B",
        sdetalii_Adresa: "Suite 12",
      },
    },
  ],
  notFound: [],
};


function createMockFetch(body: unknown, init: { status?: number; text?: string } = {}) {
  const calls: Array<{ url: string; body?: unknown; headers?: Record<string, string> }> = [];
  const fetchImpl = (async (url: string, opt: { body?: unknown; headers?: Record<string, string> }) => {
    calls.push({ url: String(url), body: opt?.body, headers: opt?.headers });
    return {
      ok: (init.status ?? 200) < 400,
      status: init.status ?? 200,
      text: async () => init.text ?? JSON.stringify(body),
    };
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}

describe("ANAF public company registry", () => {
  it("Posts the public company lookup with the supported version and date", async () => {
    const { fetchImpl, calls } = createMockFetch(SYNTHETIC_RESPONSE);
    await lookupCompany("RO 12345674", fetchImpl, () => new Date("2026-08-25T10:00:00.000Z"));
    expect(calls[0].url).toBe("https://webservicesp.anaf.ro/api/PlatitorTvaRest/v9/tva");
    expect(JSON.parse(String(calls[0].body))).toEqual([{ cui: 12345674, data: "2026-08-25" }]);
  });

  it("Builds structured CIUS-compliant addresses from registry information", async () => {
    const { fetchImpl } = createMockFetch(SYNTHETIC_RESPONSE);
    const company = await lookupCompany("12345674", fetchImpl, () => new Date("2026-08-25T10:00:00.000Z"));
    expect(company).toMatchObject({
      cui: "12345674",
      name: "Example Commerce SRL",
      tradeRegister: "J00/0000/2026",
      tradeRegisterNumber: "J00/0000/2026",
      tradeRegisterFormat: "legacy",
      euid: null,
      registeredOffice: "Sector 6 Bucuresti, Bucuresti, Sample Street, nr. 148, Suite 12",
      county: "RO-B",

      city: "SECTOR6",
    });

    expect(company?.street).toContain("Sample Street");
    expect(company?.street).toContain("148");
  });

  it("Preserves VAT status and inactivity indicators", async () => {
    const { fetchImpl } = createMockFetch(SYNTHETIC_RESPONSE);
    const company = await lookupCompany("12345674", fetchImpl, () => new Date("2026-08-25T10:00:00.000Z"));
    expect(company).toMatchObject({ vatRegistered: true, inactive: false });
  });

  it("Returns null for absent registry entries", async () => {
    const { fetchImpl } = createMockFetch({ found: [], notFound: [12345674] });
    expect(await lookupCompany("12345674", fetchImpl, () => new Date("2026-08-25T10:00:00.000Z"))).toBeNull();
  });

  it("Rejects invalid company tax IDs before calling ANAF", async () => {
    const { fetchImpl, calls } = createMockFetch(SYNTHETIC_RESPONSE);
    await expect(lookupCompany("87654321", fetchImpl, () => new Date("2026-08-25T10:00:00.000Z"))).rejects.toThrow();
    expect(calls).toHaveLength(0);
  });

  it("Treats ANAF outages as ambiguous without deleting saved fiscal records", async () => {
    const { fetchImpl } = createMockFetch({}, { status: 503 });
    await expect(lookupCompany("12345674", fetchImpl, () => new Date("2026-08-25T10:00:00.000Z")))
      .rejects.toBeInstanceOf(AnafAmbiguousError);
  });

  it("Leaves unavailable structured address fields unset instead of inventing data", async () => {
    const incompleteRecord = { found: [{ ...SYNTHETIC_RESPONSE.found[0], adresa_sediu_social: {} }], notFound: [] };
    const { fetchImpl } = createMockFetch(incompleteRecord);
    const company = await lookupCompany("12345674", fetchImpl, () => new Date("2026-08-25T10:00:00.000Z"));
    expect(company?.name).toBe("Example Commerce SRL");
    expect(company?.street).toBe("");
    expect(company?.registeredOffice).toBeNull();
    expect(company?.county).toBeNull();
  });
});

describe("ONRC company identity — legacy, modern and explicit EUID", () => {
  // Clearly synthetic year-2099 numbers: structural examples, not actual firms.
  const syntheticModern = ["J","2099","000000","00","0"].join("");
  const syntheticEuid = "ROONRC." + syntheticModern;

  it("keeps legacy registry numbers without inventing modern numbers or EUID", () => {
    expect(parseRegistryIdentifiers(" J00/0000/2099 ")).toEqual({
      tradeRegisterNumber: "J00/0000/2099",
      tradeRegisterFormat: "legacy",
      euid: null,
    });
  });

  it("recognizes the post-2024 number structure but does not auto-generate EUID", () => {
    expect(parseRegistryIdentifiers(syntheticModern)).toEqual({
      tradeRegisterNumber: syntheticModern,
      tradeRegisterFormat: "modern",
      euid: null,
    });
  });

  it("extracts an EUID only when actually supplied in the input", () => {
    expect(parseRegistryIdentifiers(" roonrc." + syntheticModern.toLowerCase() + " ")).toEqual({
      tradeRegisterNumber: syntheticModern,
      tradeRegisterFormat: "modern",
      euid: syntheticEuid,
    });
  });

  it("supports J, F and C registration types without assuming every entity is a company", () => {
    for (const prefix of ["J", "F", "C"]) {
      expect(parseRegistryIdentifiers(prefix + ["2099","000000","00","0"].join("")).tradeRegisterFormat).toBe("modern");
      expect(parseRegistryIdentifiers(prefix + "40/123/2018").tradeRegisterFormat).toBe("legacy");
    }
  });

  it("rejects missing or malformed registration structure without manufacturing a prefix", () => {
    for (const value of ["", syntheticModern.slice(1), "ROONRC.", "J40/abc/2018",
      syntheticModern + "suffix", "ROONRC." + syntheticModern + "suffix", 123456, null]) {
      expect(parseRegistryIdentifiers(value)).toEqual({
        tradeRegisterNumber: null, tradeRegisterFormat: null, euid: null,
      });
    }
  });

  it("maps modern nrRegCom from the ANAF payload, leaving EUID unknown", async () => {
    const synthetic = {
      ...SYNTHETIC_RESPONSE,
      found: [{
        ...SYNTHETIC_RESPONSE.found[0],
        date_generale: {
          ...SYNTHETIC_RESPONSE.found[0].date_generale,
          nrRegCom: syntheticModern,
        },
      }],
    };
    const { fetchImpl } = createMockFetch(synthetic);
    const result = await lookupCompany("12345674", fetchImpl);
    expect(result).toMatchObject({
      tradeRegister: syntheticModern,
      tradeRegisterNumber: syntheticModern,
      tradeRegisterFormat: "modern",
      euid: null,
    });
  });

  it("preserves an explicitly supplied EUID in nrRegCom but never fabricates one", async () => {
    const synthetic = {
      ...SYNTHETIC_RESPONSE,
      found: [{
        ...SYNTHETIC_RESPONSE.found[0],
        date_generale: {
          ...SYNTHETIC_RESPONSE.found[0].date_generale,
          nrRegCom: syntheticEuid,
        },
      }],
    };
    const { fetchImpl } = createMockFetch(synthetic);
    const result = await lookupCompany("12345674", fetchImpl);
    expect(result).toMatchObject({
      tradeRegister: syntheticEuid,
      tradeRegisterNumber: syntheticModern,
      tradeRegisterFormat: "modern",
      euid: syntheticEuid,
    });
  });

  it("preserves an unknown raw ANAF registry field for diagnosis but marks parsed identity absent", async () => {
    const synthetic = {
      ...SYNTHETIC_RESPONSE,
      found: [{
        ...SYNTHETIC_RESPONSE.found[0],
        date_generale: {
          ...SYNTHETIC_RESPONSE.found[0].date_generale,
          nrRegCom: "incomplete-registry-field",
        },
      }],
    };
    const { fetchImpl } = createMockFetch(synthetic);
    const result = await lookupCompany("12345674", fetchImpl);
    expect(result).toMatchObject({
      tradeRegister: "incomplete-registry-field",
      tradeRegisterNumber: null,
      tradeRegisterFormat: null,
      euid: null,
    });
  });
});

describe("ANAF public company identity and transport fail-closed gates", () => {
  const synthetic = (cui: number | string | undefined) => ({
    ...SYNTHETIC_RESPONSE,
    found: [{
      ...SYNTHETIC_RESPONSE.found[0],
      date_generale: { ...SYNTHETIC_RESPONSE.found[0].date_generale, cui },
    }],
  });

  it("rejects a returned company with a different CUI, not the first arbitrary result", async () => {
    const { fetchImpl } = createMockFetch(synthetic(12345676));
    await expect(lookupCompany("12345674", fetchImpl))
      .rejects.toBeInstanceOf(AnafAmbiguousError);
  });

  it("rejects a missing or invalid response CUI", async () => {
    for (const cui of [undefined, null, "unexpected", {}, -1]) {
      const { fetchImpl } = createMockFetch(synthetic(cui as number | string | undefined));
      await expect(lookupCompany("12345674", fetchImpl))
        .rejects.toBeInstanceOf(AnafAmbiguousError);
    }
  });

  it("accepts an exactly matching CUI supplied as a string with RO prefix", async () => {
    const { fetchImpl } = createMockFetch(synthetic("RO12345674"));
    expect((await lookupCompany("12345674", fetchImpl))?.cui).toBe("12345674");
  });

  it("refuses mixed found and notFound results and duplicate company matches", async () => {
    for (const value of [
      { found: SYNTHETIC_RESPONSE.found, notFound: [12345674] },
      { found: [SYNTHETIC_RESPONSE.found[0], SYNTHETIC_RESPONSE.found[0]], notFound: [] },
      { found: [], notFound: [] }, { found: [], notFound: [12345676] },
      { found: [], notFound: [12345674, 12345676] },
      { found: "not-an-array" }, { notFound: { cui: 12345674 } },
      {}, null, [],
    ]) {
      const { fetchImpl } = createMockFetch(value);
      await expect(lookupCompany("12345674", fetchImpl))
        .rejects.toBeInstanceOf(AnafAmbiguousError);
    }
  });

  it("rejects oversized company lookup results even when HTTP 200", async () => {
    const { fetchImpl } = createMockFetch({ found: SYNTHETIC_RESPONSE.found, junk: "a".repeat(280000) });
    await expect(lookupCompany("12345674", fetchImpl))
      .rejects.toBeInstanceOf(AnafAmbiguousError);
  });

  it("refuses a declared oversized response before reading or interpreting it", async () => {
    let readCount = 0;
    const fake = (async () => ({
      ok: true, status: 200,
      headers: { get: (key: string) => key === "content-length" ? "999999" : null },
      text: async () => { readCount++; return JSON.stringify(SYNTHETIC_RESPONSE); },
    })) as unknown as typeof fetch;
    await expect(lookupCompany("12345674", fake)).rejects.toBeInstanceOf(AnafAmbiguousError);
    expect(readCount).toBe(0);
  });

  it("blocks redirects and browser ambient credentials", async () => {
    let calls = 0;
    const fake = (async (_url: string, init: RequestInit) => {
      calls++;
      expect(init.method).toBe("POST");
      expect(init.redirect).toBe("error");
      expect(init.credentials).toBe("omit");
      expect(init.cache).toBe("no-store");
      expect(init.referrerPolicy).toBe("no-referrer");
      return {
        ok: true, status: 200, redirected: true,
        text: async () => JSON.stringify(SYNTHETIC_RESPONSE),
      };
    }) as unknown as typeof fetch;
    await expect(lookupCompany("12345674", fake)).rejects.toBeInstanceOf(AnafAmbiguousError);
    expect(calls).toBe(1);
  });

  it("does not leak injected fetch errors to caller", async () => {
    const secret = "synthetic-private-error-value";
    const fake = (async () => { throw new Error(secret); }) as unknown as typeof fetch;
    await expect(lookupCompany("12345674", fake))
      .rejects.toThrow("ANAF company lookup did not complete.");
    try { await lookupCompany("12345674", fake); }
    catch (error) { expect(String(error)).not.toContain(secret); }
  });
});

describe("ANAF company status evidence cannot silently default to non-VAT/active", () => {
  it("rejects missing or malformed VAT and inactivity flags", async () => {
    for (const values of [
      { inregistrare_scop_Tva: undefined },
      { inregistrare_scop_Tva: { scpTVA: null } },
      { inregistrare_scop_Tva: { scpTVA: "false" } },
      { stare_inactiv: undefined },
      { stare_inactiv: { statusInactivi: null } },
      { stare_inactiv: { statusInactivi: "false" } },
    ]) {
      const source = {
        ...SYNTHETIC_RESPONSE,
        found: [{ ...SYNTHETIC_RESPONSE.found[0], ...values }],
      };
      const { fetchImpl } = createMockFetch(source);
      await expect(lookupCompany("12345674", fetchImpl))
        .rejects.toBeInstanceOf(AnafAmbiguousError);
    }
  });

  it("rejects a missing or empty verified legal name", async () => {
    for (const denumire of [undefined, "", "   ", null]) {
      const source = {
        ...SYNTHETIC_RESPONSE,
        found: [{
          ...SYNTHETIC_RESPONSE.found[0],
          date_generale: { ...SYNTHETIC_RESPONSE.found[0].date_generale, denumire },
        }],
      };
      const { fetchImpl } = createMockFetch(source);
      await expect(lookupCompany("12345674", fetchImpl))
        .rejects.toBeInstanceOf(AnafAmbiguousError);
    }
  });

  it("distinguishes explicit false VAT/inactivity from unavailable evidence", async () => {
    const source = {
      ...SYNTHETIC_RESPONSE,
      found: [{
        ...SYNTHETIC_RESPONSE.found[0],
        inregistrare_scop_Tva: { scpTVA: false },
        stare_inactiv: { statusInactivi: false },
      }],
    };
    const { fetchImpl } = createMockFetch(source);
    const company = await lookupCompany("12345674", fetchImpl);
    expect(company).toMatchObject({vatRegistered: false, inactive: false});
  });
});

it("uses real streamed responses and rejects bounded or malformed transport data",async()=>{
  const result=await lookupCompany("12345674",async()=>new Response(JSON.stringify(SYNTHETIC_RESPONSE)));
  expect(result?.cui).toBe("12345674");
  for(const make of [()=>new Response("x".repeat(262145)),()=>new Response("{}",{headers:{"content-length":"262145"}}),()=>new Response("{}",{headers:{"content-length":"invalid"}}),()=>new Response(Uint8Array.from([255])),()=>new Response(new ReadableStream({start(c){c.error(Error("offline"));}}))]){
    await expect(lookupCompany("12345674",async()=>make())).rejects.toBeInstanceOf(AnafAmbiguousError);
  }
  await expect(lookupCompany("12345674",async()=>({ok:true,status:200,text:async()=>{throw Error("offline");}}) as unknown as Response)).rejects.toBeInstanceOf(AnafAmbiguousError);
});
it("rejects nonrecord company results and redirected responses",async()=>{
  for(const found of [[null],[[]],[42]]){
    await expect(lookupCompany("12345674",createMockFetch({found,notFound:[]}).fetchImpl)).rejects.toBeInstanceOf(AnafAmbiguousError);
  }
  await expect(lookupCompany("12345674",async()=>({redirected:true,ok:true}) as unknown as Response)).rejects.toBeInstanceOf(AnafAmbiguousError);
  const withoutAddress={...SYNTHETIC_RESPONSE.found[0],adresa_sediu_social:undefined};
  expect(await lookupCompany("12345674",createMockFetch({found:[withoutAddress],notFound:[]}).fetchImpl)).toMatchObject({registeredOffice:null,street:"",county:null,city:null});
});

it("distinguishes malformed company envelopes from unverified absence",async()=>{
  for(const value of [{found:[],notFound:"invalid"},{found:"invalid",notFound:[]},{},{found:null,notFound:[]}]){
    await expect(lookupCompany("12345674",createMockFetch(value).fetchImpl)).rejects.toThrow("invalid result set");
  }
  for(const value of [123,true,"response",null,[]]){
    await expect(lookupCompany("12345674",createMockFetch(value).fetchImpl)).rejects.toThrow("Invalid ANAF company response envelope");
  }
  for(const value of [{notFound:[]},{found:[]},{found:[],notFound:[12345674,12345674]}]){
    await expect(lookupCompany("12345674",createMockFetch(value).fetchImpl)).rejects.toThrow("absence was not verified");
  }
  expect(await lookupCompany("12345674",createMockFetch({notFound:[" RO12345674 "]}).fetchImpl)).toBeNull();
  expect(await lookupCompany("12345674",createMockFetch({found:SYNTHETIC_RESPONSE.found}).fetchImpl)).toMatchObject({cui:"12345674"});
});
it("validates bounded transport headers before reading and accepts the exact byte limit",async()=>{
  const body=JSON.stringify(SYNTHETIC_RESPONSE);
  for(const length of ["invalid","262145"]){
    const read=jest.fn(async()=>body);
    const transport=async()=>({ok:true,status:200,headers:{get:()=>length},text:read}) as unknown as Response;
    await expect(lookupCompany("12345674",transport)).rejects.toThrow("exceeds size limit");
    expect(read).not.toHaveBeenCalled();
  }
  const exact=body+" ".repeat(262144-Buffer.byteLength(body));
  expect(await lookupCompany("12345674",async()=>new Response(exact,{headers:{"content-length":"262144"}}))).toMatchObject({cui:"12345674"});
  const cancel=jest.fn();
  const stream=new ReadableStream<Uint8Array>({start(c){c.enqueue(new Uint8Array(262145));},cancel});
  await expect(lookupCompany("12345674",async()=>new Response(stream))).rejects.toThrow("could not be read safely");
  expect(cancel).toHaveBeenCalledTimes(1);
});

describe("Python backport: ANAF address evidence is never coerced",()=>{
  const lookup=(address:unknown)=>lookupCompany("12345674",createMockFetch({found:[{...SYNTHETIC_RESPONSE.found[0],adresa_sediu_social:address}],notFound:[]}).fetchImpl);
  it("rejects malformed containers and every non-string known address field",async()=>{
    for(const value of [false,0,42,"street",[],["street"]])await expect(lookup(value)).rejects.toBeInstanceOf(AnafAmbiguousError);
    const fields=["sdenumire_Localitate","sdenumire_Strada","snumar_Strada","sdenumire_Judet","scod_JudetAuto","sdetalii_Adresa"];
    for(const key of fields)for(const value of [0,148,false,{},[]])
      await expect(lookup({...SYNTHETIC_RESPONSE.found[0].adresa_sediu_social,[key]:value})).rejects.toBeInstanceOf(AnafAmbiguousError);
  });
  it("preserves absent and partial addresses without inventing fields",async()=>{
    for(const value of [null,undefined,{}])expect(await lookup(value)).toMatchObject({street:"",registeredOffice:null,city:null,county:null});
    expect(await lookup({sdenumire_Strada:"Sample Street",snumar_Strada:null,scod_JudetAuto:"CJ"})).toMatchObject({street:"Sample Street",registeredOffice:"Sample Street",county:"RO-CJ",city:null});
    expect(await lookup({sdenumire_Strada:"Sample Street",snumar_Strada:"0"})).toMatchObject({street:"Sample Street, nr. 0"});
  });
});
