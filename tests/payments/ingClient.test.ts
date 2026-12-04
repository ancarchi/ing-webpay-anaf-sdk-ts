import { parseStrictProviderJson } from "../../src/modules/payments/gateway/ing/strictJson";
/**
 * @file Synthetic regression tests for the public financial and fiscal SDK.
 * @remarks No real merchants, customers, bank credentials, or production services are used.
 */

import {
  configFromEnvironment,
  currencyFromCode,
  createIngWebPayClient,
  IngAmbiguousError,
  IngExplicitError,
  mandateEndDate,
  formatIngDate,
} from "../../src/modules/payments/gateway/ing/ingClient";
import { orderStatusLabel, classifyPaymentOutcome, paymentVerdict } from "../../src/modules/payments/gateway/ing/paymentStatus";


const CONFIG = { userName: "u_test", password: "p_test", production: false,
  merchantSuppliesOrderNumber: true, reverseEnabled: true };


function createMockFetch(body: unknown, init?: { status?: number; text?: string }) {
  const calls: Array<{ url: string; fields: URLSearchParams }> = [];
  const mockFetch = (async (url: string, opt: { body: URLSearchParams }) => {
    calls.push({ url: String(url), fields: opt.body });
    return {
      ok: (init?.status ?? 200) < 400,
      status: init?.status ?? 200,
      text: async () => init?.text ?? JSON.stringify(body),
    };
  }) as unknown as typeof fetch;
  return { mockFetch, calls };
}

describe("ING WebPay client", () => {
  it("Checks application-level error codes on HTTP 200 responses", async () => {

    const { mockFetch } = createMockFetch({ errorCode: "3", errorMessage: "Monedă unknownStatusă" });
    const client = createIngWebPayClient(CONFIG, mockFetch);
    await expect(client.status("abc")).rejects.toBeInstanceOf(IngExplicitError);
  });

  it("Classifies disconnected network as ambiguous rather than failed", async () => {

    const mockFetch = (async () => {
      throw new Error("ECONNRESET");
    }) as unknown as typeof fetch;
    await expect(createIngWebPayClient(CONFIG, mockFetch).status("abc")).rejects.toBeInstanceOf(IngAmbiguousError);
  });

  it("Treats unparseable JSON as an ambiguous outcome", async () => {
    const { mockFetch } = createMockFetch(null, { text: "<html>eroare de proxy</html>" });
    await expect(createIngWebPayClient(CONFIG, mockFetch).status("abc")).rejects.toBeInstanceOf(IngAmbiguousError);
  });

  it("Treats HTTP 500 without a provider code as ambiguous", async () => {
    const { mockFetch } = createMockFetch({}, { status: 500 });
    await expect(createIngWebPayClient(CONFIG, mockFetch).status("abc")).rejects.toBeInstanceOf(IngAmbiguousError);
  });

  it("Registers recurrence with documented date and 3DS parameters", async () => {
    const { mockFetch, calls } = createMockFetch({ errorCode: "0", orderId: "o1", formUrl: "https://securepay-uat.ing.ro/mpi_uat/merchants/sample/payment_ro.html?mdOrder=o1" });
    const client = createIngWebPayClient(CONFIG, mockFetch);
    const start = new Date(Date.UTC(2026, 7, 18));
    const r = await client.initiate({
      orderNumber: "ORDER-1",
      amountMinor: 19999,
      currency: "RON",
      description: "Monthly software subscription",
      returnUrl: "https://merchant.example.test/account",
      clientId: "42",
      recurrence: { start, end: mandateEndDate(start) },
    });
    expect(r).toEqual({ orderId: "o1", formUrl: "https://securepay-uat.ing.ro/mpi_uat/merchants/sample/payment_ro.html?mdOrder=o1" });

    const c = calls[0].fields;
    expect(calls[0].url).toContain("securepay-uat");
    expect(c.get("currency")).toBe("946");
    expect(c.get("amount")).toBe("19999");
    expect(c.get("recurrenceType")).toBe("MANUAL");
    expect(c.get("recurrenceStartDate")).toBe("20260818");
    expect(c.get("recurrenceEndDate")).toBe("20290818");
    const jp = JSON.parse(c.get("jsonParams")!) as Record<string, string>;
    expect(jp["3DSecureUsage"]).toBe("YES");
    expect(jp.OrderType).toBe("msfunding");
    expect(jp.ProcessingCode).toBe("000000");

    expect(c.get("userName")).toBe("u_test");
  });

  it("Parses provider responses with alternative field casing", async () => {

    const { mockFetch } = createMockFetch({ errorCode: "0", OrderStatus: 2, OrderNumber: "ORDER-9" });
    const s = await createIngWebPayClient(CONFIG, mockFetch).status("o1");
    expect(s.orderStatus).toBe(2);
    expect(s.orderNumber).toBe("ORDER-9");
  });

  it("Normalizes numeric recurrence IDs to strings", async () => {
    const { mockFetch } = createMockFetch({
      errorCode: "0",
      orderStatus: 2,
      recurrenceId: 23,
      bindingInfo: { clientId: "12345", bindingId: "6264f342-cf97-473d-86a9-72d8c72763c4" },
      cardAuthInfo: { pan: "425603**0437", expiration: "201802" },
    });
    const s = await createIngWebPayClient(CONFIG, mockFetch).status("o1");
    expect(s.recurrenceId).toBe("23");
    expect(typeof s.recurrenceId).toBe("string");
    expect(s.bindingId).toBe("6264f342-cf97-473d-86a9-72d8c72763c4");
    expect(s.clientId).toBe("12345");
    expect(s.maskedCard).toBe("425603**0437");
  });

  it("Extracts masked card numbers from the top-level response", async () => {
    const { mockFetch } = createMockFetch({ errorCode: "0", orderStatus: 2, pan: "411111**1111" });
    expect((await createIngWebPayClient(CONFIG, mockFetch).status("o1")).maskedCard).toBe("411111**1111");
  });

  it("Sends bindId rather than bindingId for recurring charges", async () => {
    const { mockFetch, calls } = createMockFetch({ errorCode: "0", orderId: "o2" });
    await createIngWebPayClient(CONFIG, mockFetch).chargeWithBinding({
      orderNumber: "ORDER-2",
      amountMinor: 19999,
      currency: "RON",
      bindingId: "b-1",
      recurrenceId: "23",
    });
    const c = calls[0].fields;
    expect(c.get("bindId")).toBe("b-1");
    expect(c.get("bindingId")).toBeNull();

    expect(c.get("createSubsequentRecurrentPayment")).toBe("true");
  });

  it("Rejects incomplete checkout registration responses as ambiguous", async () => {
    const { mockFetch } = createMockFetch({ errorCode: "0", orderId: "o1" });
    await expect(
      createIngWebPayClient(CONFIG, mockFetch).initiate({
        orderNumber: "ORDER-3",
        amountMinor: 100,
        currency: "RON",
        description: "x",
        returnUrl: "https://x",
        clientId: "1",
      }),
    ).rejects.toBeInstanceOf(IngAmbiguousError);
  });
});

describe("ING WebPay configuration", () => {
  it("Requires explicitly configured merchant credentials", () => {
    expect(() => configFromEnvironment({})).toThrow(/merchant credentials are missing/);
    expect(() => configFromEnvironment({ ING_API_USER: "u" })).toThrow(/merchant credentials are missing/);
  });

  it("Enables production only with explicit environment selection", () => {
    const baseUrl = { ING_API_USER: "u", ING_API_PASSWORD: "p" };
    expect(configFromEnvironment({ ...baseUrl, ING_ENV: "live" }).production).toBe(true);

    for (const invalidEnvironment of ["prod", "production", "LIVE", "", undefined]) {
      expect(configFromEnvironment({ ...baseUrl, ING_ENV: invalidEnvironment }).production).toBe(false);
    }
  });
});

describe("ING WebPay payment verdict", () => {
  it("Treats only provider status 2 as a paid outcome", () => {
    expect(paymentVerdict(2)).toBe("paid");
    expect(paymentVerdict("2")).toBe("paid");

    for (const otherStatus of [0, 1, 3, 4, 5, 6, 99, undefined, null, "", "2a", NaN]) {
      expect(paymentVerdict(otherStatus)).toBe("unpaid");
    }
  });

  it("Reports unknown provider statuses without invented meanings", () => {
    expect(orderStatusLabel(2)).toBe("Authorized");
    expect(orderStatusLabel(1)).toBe("Preauthorized");
    expect(orderStatusLabel(42)).toContain("Unknown");
  });
});

describe("ING WebPay recurring mandate", () => {
  it("Formats recurring dates as UTC YYYYMMDD", () => {
    expect(formatIngDate(new Date(Date.UTC(2026, 0, 5)))).toBe("20260105");
    expect(formatIngDate(new Date(Date.UTC(2026, 11, 31, 23, 59)))).toBe("20261231");
  });

  it("Limits recurring mandate to an explicit end date", () => {
    const start = new Date(Date.UTC(2026, 7, 18));
    expect(formatIngDate(mandateEndDate(start))).toBe("20290818");
    expect(formatIngDate(mandateEndDate(start, 1))).toBe("20270818");
  });
});

describe("ING WebPay provider error retry policy", () => {

  const bankError = (code: string) => new IngExplicitError(code, "x");

  it("Does not retry duplicate-order provider errors blindly", () => {

    expect(bankError("1").retryable).toBe(false);
  });

  it("Does not retry invalid parameter provider errors", () => {
    for (const c of ["3", "4", "5"]) expect(bankError(c).retryable).toBe(false);
  });

  it("Marks provider system error code 7 as potentially retryable", () => {
    expect(bankError("7").retryable).toBe(true);
  });

  it("Never retries unknown provider errors blindly", () => {
    expect(bankError("99").retryable).toBe(false);
  });
});

describe("ING WebPay three-way outcome classification", () => {
  it("Classifies paid, definitive failed and pending statuses", () => {
    expect(classifyPaymentOutcome(2)).toBe("paid");
    for (const terminal of [3, 4, 6]) expect(classifyPaymentOutcome(terminal)).toBe("failed");

    for (const pendingStatus of [0, 1, 5]) expect(classifyPaymentOutcome(pendingStatus)).toBe("pending");
  });

  it("Never treats an unknown provider status as definitively failed", () => {
    for (const unknownStatus of [7, 42, undefined, null, "x", NaN]) {
      expect(classifyPaymentOutcome(unknownStatus)).toBe("pending");
    }
  });
});


describe("Defensive ING status transport", () => {
  it("Rejects oversized JSON responses", async () => {
    const { mockFetch } = createMockFetch({ errorCode: "0", extra: "x".repeat(300_000) });
    await expect(createIngWebPayClient(CONFIG, mockFetch).status("bank-order"))
      .rejects.toBeInstanceOf(IngAmbiguousError);
  });
  it("Rejects primitive JSON instead of an object response", async () => {
    const { mockFetch } = createMockFetch(null, { text: "42" });
    await expect(createIngWebPayClient(CONFIG, mockFetch).status("bank-order"))
      .rejects.toBeInstanceOf(IngAmbiguousError);
  });
});


describe("Public payment input and hosted redirect validation", () => {
  it("Validates amounts and callback addresses before bank requests", async () => {
    const { mockFetch, calls } = createMockFetch({
      errorCode: "0", orderId: "bank-1", formUrl: "https://securepay-uat.ing.ro/mpi_uat/merchants/sample/payment_ro.html?mdOrder=bank-1",
    });
    const client = createIngWebPayClient(CONFIG, mockFetch);
    const valid = { orderNumber: "ORDER-1", amountMinor: 1500, currency: "RON" as const,
      description: "Example product", returnUrl: "https://merchant.example.test/return" };
    await expect(client.initiate({ ...valid, amountMinor: -1 })).rejects.toBeInstanceOf(IngExplicitError);
    await expect(client.initiate({ ...valid, returnUrl: "http://merchant.example.test/return" })).rejects.toBeInstanceOf(IngExplicitError);
    await expect(client.initiate({ ...valid, orderNumber: "../unsafe" })).rejects.toBeInstanceOf(IngExplicitError);
    expect(calls).toHaveLength(0);
  });
  it("Rejects hosted checkout URL on a hostile domain", async () => {
    const { mockFetch } = createMockFetch({
      errorCode: "0", orderId: "bank-1", formUrl: "https://evil.example.test/phishing",
    });
    const client = createIngWebPayClient(CONFIG, mockFetch);
    await expect(client.initiate({
      orderNumber: "ORDER-1", amountMinor: 1500, currency: "RON",
      description: "Example product", returnUrl: "https://merchant.example.test/return",
    })).rejects.toBeInstanceOf(IngAmbiguousError);
  });
  it("Rejects invalid capture amounts and binding IDs before requests", async () => {
    const { mockFetch, calls } = createMockFetch({ errorCode: "0" });
    const client = createIngWebPayClient(CONFIG, mockFetch);
    await expect(client.capture({ orderId: "bank-1", amountMinor: -10 })).rejects.toBeInstanceOf(IngExplicitError);
    await expect(client.unbindCard("../binding")).rejects.toBeInstanceOf(IngExplicitError);
    expect(calls).toHaveLength(0);
  });
});

describe("Bank-hosted checkout binds to returned order", () => {
  it("Rejects a different order on the same bank hostname", async () => {
    const {mockFetch}=createMockFetch({errorCode:"0",orderId:"bank-1",
      formUrl:"https://securepay-uat.ing.ro/mpi_uat/merchants/example/payment_ro.html?mdOrder=bank-2"});
    await expect(createIngWebPayClient(CONFIG,mockFetch).initiate({
      orderNumber:"ORDER-1",amountMinor:1234,currency:"RON",
      description:"Synthetic order",returnUrl:"https://merchant.example.test/payment/return",
    })).rejects.toBeInstanceOf(IngAmbiguousError);
  });
  it("Rejects unsafe checkout paths on the bank hostname", async () => {
    const {mockFetch}=createMockFetch({errorCode:"0",orderId:"bank-1",
      formUrl:"https://securepay-uat.ing.ro/other?mdOrder=bank-1"});
    await expect(createIngWebPayClient(CONFIG,mockFetch).initiate({
      orderNumber:"ORDER-1",amountMinor:1234,currency:"RON",
      description:"Synthetic order",returnUrl:"https://merchant.example.test/payment/return",
    })).rejects.toBeInstanceOf(IngAmbiguousError);
  });
});

describe("Explicit merchant capabilities and safe bank transport", () => {
  it("Rejects registration without bank-enabled merchant order numbers", async () => {
    const {mockFetch,calls}=createMockFetch({errorCode:"0"});
    await expect(createIngWebPayClient({...CONFIG,merchantSuppliesOrderNumber:false},mockFetch).initiate({
      orderNumber:"ORDER-1",amountMinor:100,currency:"RON",description:"Fixture",
      returnUrl:"https://merchant.example.test/checkout/return",
    })).rejects.toBeInstanceOf(IngExplicitError);
    expect(calls).toHaveLength(0);
  });
  it("Disables reversal unless explicitly enabled for the merchant", async () => {
    const {mockFetch,calls}=createMockFetch({errorCode:"0"});
    await expect(createIngWebPayClient({...CONFIG,reverseEnabled:false},mockFetch).reverse("bank-1"))
      .rejects.toBeInstanceOf(IngExplicitError);
    expect(calls).toHaveLength(0);
  });
  it("Never follows redirects on money-moving bank POST requests", async () => {
    const {mockFetch}=createMockFetch({errorCode:"0"});
    await createIngWebPayClient(CONFIG,mockFetch).status("bank-1");
    // The transport is defined by RequestInit, not arbitrary merchant URLs.
    const fetcher=jest.fn(async (_url:string,init:RequestInit)=>{
      expect(init.redirect).toBe("error");
      expect(init.credentials).toBe("omit");
      expect(init.cache).toBe("no-store");
      return {ok:true,status:200,text:async()=>JSON.stringify({errorCode:"0",OrderStatus:1})};
    }) as unknown as typeof fetch;
    await createIngWebPayClient(CONFIG,fetcher).status("bank-1");
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
});


describe("ING WebPay currency fail-closed regression", () => {
  it("rejects unsupported runtime currencies before checkout or recurring bank POST", async () => {
    const { mockFetch, calls } = createMockFetch({ errorCode: "0" });
    const client = createIngWebPayClient(CONFIG, mockFetch);
    const invalidCurrency = "GBP" as unknown as "RON";
    await expect(client.initiate({
      orderNumber: "ORDER-1", amountMinor: 100, currency: invalidCurrency,
      description: "Synthetic order", returnUrl: "https://merchant.example.test/return",
    })).rejects.toBeInstanceOf(IngExplicitError);
    await expect(client.chargeWithBinding({
      orderNumber: "ORDER-2", amountMinor: 100, currency: invalidCurrency,
      bindingId: "binding-1", recurrenceId: "recurrence-1",
    })).rejects.toBeInstanceOf(IngExplicitError);
    expect(calls).toHaveLength(0);
  });
});

describe("ING provider response integrity regressions", () => {
  it("does not expose provider-controlled error text", async () => {
    const { mockFetch } = createMockFetch({ errorCode: "3", errorMessage: "synthetic-sensitive-marker" });
    await expect(createIngWebPayClient(CONFIG, mockFetch).status("bank-order"))
      .rejects.toMatchObject({ code: "3", message: "ING rejected getOrderStatusExtended.do" });
  });
  it.each([
    { errorCode: "0", ErrorCode: "3" },
    { errorCode: "synthetic-sensitive-marker" },
    { errorCode: {} },
    { errorCode: null },
  ])("rejects malformed or conflicting provider codes %#", async payload => {
    const { mockFetch } = createMockFetch(payload);
    await expect(createIngWebPayClient(CONFIG, mockFetch).status("bank-order"))
      .rejects.toBeInstanceOf(IngAmbiguousError);
  });
  it("does not normalize unsafe integer amounts", async () => {
    const { mockFetch } = createMockFetch({ errorCode: "0", amount: "9007199254740992" });
    expect((await createIngWebPayClient(CONFIG, mockFetch).status("bank-order")).amountMinor).toBeUndefined();
  });
  it("rejects malformed recurring order identifiers", async () => {
    const { mockFetch } = createMockFetch({ errorCode: "0", orderId: "../invalid" });
    await expect(createIngWebPayClient(CONFIG, mockFetch).chargeWithBinding({
      orderNumber: "ORDER-1", amountMinor: 100, currency: "RON",
      bindingId: "binding-1", recurrenceId: "recurrence-1",
    })).rejects.toBeInstanceOf(IngAmbiguousError);
  });
});

describe("Strict ING JSON decoding", () => {
  it.each([
    '{"errorCode":"3","errorCode":"0"}',
    '{"errorCode":"3","error\\u0043ode":"0"}',
    '{"errorCode":"0","bindingInfo":{"clientId":"a","clientId":"b"}}',
    '{"errorCode":"0","extra":[{"x":1,"x":2}]}',
    '{"errorCode":"0","extra":' + "[".repeat(70) + "0" + "]".repeat(70) + "}",
  ])("rejects ambiguous or deeply nested JSON %#", async text => {
    const { mockFetch } = createMockFetch(null, { text });
    await expect(createIngWebPayClient(CONFIG, mockFetch).status("bank-order"))
      .rejects.toBeInstanceOf(IngAmbiguousError);
  });
  it("accepts independent object scopes and escaped string content", async () => {
    const { mockFetch } = createMockFetch(null, {
      text: '{"errorCode":"0","orderStatus":2,"extra":[{"x":"a\\"b"},{"x":2}]}',
    });
    expect((await createIngWebPayClient(CONFIG, mockFetch).status("bank-order")).orderStatus).toBe(2);
  });
});

describe("bank acknowledgement and aliases",()=>{
  it("does not treat an empty acknowledgement as successful capture or reversal",async()=>{
    const {mockFetch}=createMockFetch({});
    const c=createIngWebPayClient({...CONFIG,reverseEnabled:true},mockFetch);
    await expect(c.capture({orderId:"bank-1"})).rejects.toBeInstanceOf(IngAmbiguousError);
    await expect(c.reverse("bank-1")).rejects.toBeInstanceOf(IngAmbiguousError);
    await expect(c.unbindCard("binding-1")).rejects.toBeInstanceOf(IngAmbiguousError);
  });
  it("rejects contradictory numeric economic aliases",async()=>{
    const {mockFetch}=createMockFetch({errorCode:"0",orderStatus:2,amount:1200,Amount:1300});
    await expect(createIngWebPayClient(CONFIG,mockFetch).status("bank-1")).rejects.toBeInstanceOf(IngAmbiguousError);
  });
  it("never coerces arbitrary objects to paid status",()=>{
    expect(paymentVerdict([2])).toBe("unpaid");
    expect(classifyPaymentOutcome({valueOf:()=>2})).toBe("pending");
  });
});

describe("registration transport parity and bounded deadline",()=>{
  it("does not accept an order and URL without explicit bank acknowledgement",async()=>{
    const {mockFetch}=createMockFetch({orderId:"o1",formUrl:"https://securepay-uat.ing.ro/mpi_uat/merchants/sample/payment_ro.html?mdOrder=o1"});
    await expect(createIngWebPayClient(CONFIG,mockFetch).initiate({orderNumber:"ORDER-1",amountMinor:1200,currency:"RON",description:"Synthetic",returnUrl:"https://merchant.example.test/return"})).rejects.toBeInstanceOf(IngAmbiguousError);
  });
  it("never treats an HTTP 500 with a bank error code as definite rejection",async()=>{
    const {mockFetch}=createMockFetch({errorCode:"3"},{status:500});
    await expect(createIngWebPayClient(CONFIG,mockFetch).status("bank-1")).rejects.toBeInstanceOf(IngAmbiguousError);
  });
  it("bounds a transport that ignores its abort signal",async()=>{
    const fetcher=(()=>new Promise<Response>(()=>{})) as typeof fetch;
    await expect(createIngWebPayClient({...CONFIG,timeoutMs:10},fetcher).status("bank-1")).rejects.toBeInstanceOf(IngAmbiguousError);
  });
  it("bounds a response body that never resolves",async()=>{
    const fetcher=(async()=>({ok:true,status:200,text:()=>new Promise<string>(()=>{})})) as unknown as typeof fetch;
    await expect(createIngWebPayClient({...CONFIG,timeoutMs:10},fetcher).status("bank-1")).rejects.toBeInstanceOf(IngAmbiguousError);
  });
});

it("rejects contradictory nested and top-level bank binding evidence",async()=>{
  const {mockFetch}=createMockFetch({errorCode:"0",orderStatus:2,bindingInfo:{bindingId:"binding-1"},bindingId:"binding-2"});
  await expect(createIngWebPayClient(CONFIG,mockFetch).status("bank-1")).rejects.toBeInstanceOf(IngAmbiguousError);
});
it("rejects conflicting nested aliases instead of choosing one",async()=>{
  const {mockFetch}=createMockFetch({errorCode:"0",orderStatus:2,bindingInfo:{clientId:"client-1"},BindingInfo:{clientId:"client-2"}});
  await expect(createIngWebPayClient(CONFIG,mockFetch).status("bank-1")).rejects.toBeInstanceOf(IngAmbiguousError);
});
it("snapshots provider configuration and never switches environment after construction",async()=>{
  const cfg={...CONFIG};const {mockFetch,calls}=createMockFetch({errorCode:"0",orderStatus:0});
  const client=createIngWebPayClient(cfg,mockFetch);
  cfg.production=true;cfg.userName="changed";
  await client.status("bank-1");
  expect(calls[0].url).toContain("securepay-uat.ing.ro");
  expect(calls[0].fields.get("userName")).toBe(CONFIG.userName);
  expect(()=>createIngWebPayClient({...CONFIG,production:"false" as unknown as boolean},mockFetch)).toThrow();
});

describe("ING configuration and transport branch boundaries",()=>{
  it("validates individual configuration fields and currency decoding",async()=>{
    expect(currencyFromCode(undefined)).toBeUndefined();expect(currencyFromCode("946")).toBe("RON");
    expect(currencyFromCode("978")).toBe("EUR");expect(currencyFromCode("999")).toBe("999");
    const f=jest.fn(async()=>new Response("{}")) as unknown as typeof fetch;
    expect(()=>createIngWebPayClient({...CONFIG,production:undefined} as unknown as typeof CONFIG,f)).toThrow(IngExplicitError);
    for(const patch of [{userName:""},{password:""},{timeoutMs:0},{timeoutMs:60001},{timeoutMs:1.5}]){
      await expect(createIngWebPayClient({...CONFIG,...patch},f).status("order")).rejects.toBeInstanceOf(IngExplicitError);
    }
    expect(f).not.toHaveBeenCalled();
    expect(createIngWebPayClient(CONFIG,f).production).toBe(false);
    expect(createIngWebPayClient(CONFIG,f).allowedHosts).toEqual(["securepay-uat.ing.ro"]);
  });
  it("rejects malformed provider bodies and headers without leaking raw values",async()=>{
    const responses=[
      ()=>new Response("{}",{headers:{"content-length":"invalid"}}),
      ()=>new Response("{}",{headers:{"content-length":"262145"}}),
      ()=>new Response("x".repeat(262145)),
      ()=>new Response(Uint8Array.from([255])),
      ()=>new Response(""),
      ()=>new Response(JSON.stringify({errorCode:0,ErrorCode:"1"})),
      ()=>new Response(JSON.stringify({ErrorCode:-1})),
      ()=>new Response(JSON.stringify({ErrorCode:100000000})),
    ];
    for(const make of responses)await expect(createIngWebPayClient(CONFIG,async()=>make()).status("order")).rejects.toBeInstanceOf(IngAmbiguousError);
    for(const name of ["TimeoutError","AbortError"]){
      await expect(createIngWebPayClient(CONFIG,async()=>{const e=Error("synthetic");e.name=name;throw e;}).status("order")).rejects.toThrow(/timed out/);
    }
  });
  it("validates return URL, hosted receipt, mandate dates and description individually",async()=>{
    const p={orderNumber:"ORDER-1",amountMinor:100,currency:"RON" as const,description:"Synthetic",returnUrl:"https://merchant.example.test/return"};
    const {mockFetch,calls}=createMockFetch({errorCode:"0",orderId:"order",formUrl:"https://securepay-uat.ing.ro/mpi_uat/merchants/sample/payment_ro.html?mdOrder=order"});
    const client=createIngWebPayClient(CONFIG,mockFetch);
    for(const patch of [{orderNumber:"bad id"},{description:""},{description:"x".repeat(256)},{description:"x\n"},{returnUrl:"invalid"},{returnUrl:"https://u:p@merchant.example.test/return"},{returnUrl:"https://merchant.example.test/return#x"},{recurrence:{start:new Date(NaN),end:new Date()}},{recurrence:{start:new Date("2026-02-01"),end:new Date("2026-01-01")}}]){
      await expect(client.initiate({...p,...patch})).rejects.toBeInstanceOf(IngExplicitError);
    }
    await expect(client.preauthorize({...p,recurrence:{start:new Date(),end:new Date(Date.now()+10000)}})).rejects.toBeInstanceOf(IngExplicitError);
    expect(calls).toHaveLength(0);
    await client.initiate({...p,reconciliationId:"x".repeat(25)});
    expect(calls[0].fields.get("reconciliationId")).toBe("x".repeat(20));
    for(const [orderId,formUrl] of [["bad id","https://securepay-uat.ing.ro/mpi_uat/merchants/sample/payment_ro.html?mdOrder=order"],["order","invalid"],["order","https://securepay-uat.ing.ro/mpi_uat/merchants/sample/payment_ro.html?mdOrder=order&extra=x"],["order","https://securepay-uat.ing.ro/mpi_uat/merchants/sample/payment_ro.html?mdOrder=order#x"]]){
      await expect(createIngWebPayClient(CONFIG,createMockFetch({errorCode:"0",orderId,formUrl}).mockFetch).initiate(p)).rejects.toBeInstanceOf(IngAmbiguousError);
    }
  });
  it("rejects unsupported nested status and invalid binding charge before transport",async()=>{
    for(const value of [null,[],123]){
      await expect(createIngWebPayClient(CONFIG,createMockFetch({errorCode:"0",cardAuthInfo:value}).mockFetch).status("order")).rejects.toBeInstanceOf(IngAmbiguousError);
    }
    const f=jest.fn() as unknown as typeof fetch;
    const req={orderNumber:"order",amountMinor:100,currency:"RON" as const,bindingId:"bind",recurrenceId:"rec"};
    await expect(createIngWebPayClient({...CONFIG,merchantSuppliesOrderNumber:false},f).chargeWithBinding(req)).rejects.toBeInstanceOf(IngExplicitError);
    for(const patch of [{bindingId:""},{recurrenceId:"bad id"}])await expect(createIngWebPayClient(CONFIG,f).chargeWithBinding({...req,...patch})).rejects.toBeInstanceOf(IngExplicitError);
    expect(f).not.toHaveBeenCalled();
  });
  it("classifies canonical string status without treating unknown string values as paid",()=>{
    expect(orderStatusLabel("2")).toBe(orderStatusLabel(2));expect(classifyPaymentOutcome("2")).toBe("paid");
    expect(classifyPaymentOutcome("6")).toBe("failed");expect(classifyPaymentOutcome("unknown")).toBe("pending");
    expect(orderStatusLabel("unknown")).toBe("Unknown");
  });
});

it("rejects truncated string tokens, invalid separators and excessive JSON nesting",()=>{
  for(const raw of ['"unterminated','{"a":1,}','{"a" 1}','[1 2]','[1,]','{"a":}',"[".repeat(66)+"0"+"]".repeat(66),"true false"]){
    expect(()=>parseStrictProviderJson(raw)).toThrow();
  }
  expect(parseStrictProviderJson(' { "a" : [ {}, [], "escaped\\\"quote", -1.25e2, true, null ] } ')).toEqual({a:[{},[],'escaped"quote',-125,true,null]});
});

describe("independent ING transport and hosted checkout invariants",()=>{
  const p={orderNumber:"ORDER-1",amountMinor:100,currency:"RON" as const,description:"Synthetic",returnUrl:"https://merchant.example.test/return"};
  it("reads only explicit environment permissions and positive finite timeout overrides",()=>{
    const env={ING_API_USER:" user ",ING_API_PASSWORD:" password "};
    const defaults=configFromEnvironment(env);
    expect(defaults).toMatchObject({userName:"user",password:"password",production:false,reverseEnabled:false,merchantSuppliesOrderNumber:false});
    for(const ING_TIMEOUT_MS of ["0","-1","Infinity","invalid"])expect(configFromEnvironment({...env,ING_TIMEOUT_MS}).timeoutMs).toBe(defaults.timeoutMs);
    expect(configFromEnvironment({...env,ING_TIMEOUT_MS:"42",ING_ENV:"live",ING_REVERSE_ENABLED:"true",ING_MERCHANT_ORDER_NUMBER_ENABLED:"true"})).toMatchObject({timeoutMs:42,production:true,reverseEnabled:true,merchantSuppliesOrderNumber:true});
    expect(configFromEnvironment({...env,ING_REVERSE_ENABLED:"false",ING_MERCHANT_ORDER_NUMBER_ENABLED:"1"})).toMatchObject({reverseEnabled:false,merchantSuppliesOrderNumber:false});
  });
  it("distinguishes non-Error transport rejection and accepts canonical numeric bank codes",async()=>{
    await expect(createIngWebPayClient(CONFIG,async()=>{throw "AbortError";}).status("order")).rejects.toThrow(/received no response/);
    expect((await createIngWebPayClient(CONFIG,createMockFetch({errorCode:0,orderStatus:"2",amount:"100"}).mockFetch).status("order")).orderStatus).toBe(2);
    for(const errorCode of [0.5,"-1",true,100000000]){
      await expect(createIngWebPayClient(CONFIG,createMockFetch({errorCode}).mockFetch).status("order")).rejects.toBeInstanceOf(IngAmbiguousError);
    }
  });
  it("bounds streamed bytes at the exact limit and cancels oversized streams",async()=>{
    const payload=JSON.stringify({errorCode:"0",orderStatus:2});
    const exact=payload+" ".repeat(262144-payload.length);
    expect((await createIngWebPayClient(CONFIG,async()=>new Response(exact)).status("order")).orderStatus).toBe(2);
    const cancel=jest.fn();
    const stream=new ReadableStream<Uint8Array>({start(controller){controller.enqueue(new Uint8Array(262145));},cancel});
    await expect(createIngWebPayClient(CONFIG,async()=>new Response(stream)).status("order")).rejects.toBeInstanceOf(IngAmbiguousError);
    expect(cancel).toHaveBeenCalledTimes(1);
  });
  it("rejects independent hosted URL and callback identity violations",async()=>{
    const root="https://securepay-uat.ing.ro/mpi_uat/merchants/sample/payment_ro.html?mdOrder=order";
    for(const returnUrl of ["http://merchant.example.test/return","https://user@merchant.example.test/return","https://:password@merchant.example.test/return"]){
      const {mockFetch,calls}=createMockFetch({});
      await expect(createIngWebPayClient(CONFIG,mockFetch).initiate({...p,returnUrl})).rejects.toBeInstanceOf(IngExplicitError);
      expect(calls).toHaveLength(0);
    }
    for(const formUrl of [root.replace("securepay-uat.ing.ro","user@securepay-uat.ing.ro"),root.replace("securepay-uat.ing.ro",":password@securepay-uat.ing.ro"),root.replace("mpi_uat","mpi"),root.replace("payment_ro.html","other.html"),root.replace("mdOrder=order","mdOrder=wrong"),root+"x".repeat(2049)]){
      await expect(createIngWebPayClient(CONFIG,createMockFetch({errorCode:"0",orderId:"order",formUrl}).mockFetch).initiate(p)).rejects.toBeInstanceOf(IngAmbiguousError);
    }
    expect(await createIngWebPayClient(CONFIG,createMockFetch({errorCode:"0",orderId:"order",formUrl:" "+root+" "}).mockFetch).initiate(p)).toEqual({orderId:"order",formUrl:root});
    for(const reply of [{errorCode:"0",orderId:"order"},{errorCode:"0",formUrl:root}]){
      await expect(createIngWebPayClient(CONFIG,createMockFetch(reply).mockFetch).initiate(p)).rejects.toBeInstanceOf(IngAmbiguousError);
    }
  });
  it("never accepts non-string recurring references by coercion",async()=>{
    const fetcher=jest.fn() as unknown as typeof fetch;
    const request={orderNumber:"order",amountMinor:100,currency:"RON" as const,bindingId:"bind",recurrenceId:"rec"};
    for(const patch of [{bindingId:123},{recurrenceId:123}]){
      await expect(createIngWebPayClient(CONFIG,fetcher).chargeWithBinding({...request,...patch} as unknown as typeof request)).rejects.toBeInstanceOf(IngExplicitError);
    }
    expect(fetcher).not.toHaveBeenCalled();
  });
});

describe("Python backport: shared ING credential admission",()=>{
  it("rejects invalid credentials locally before provider I/O",async()=>{
    for(const invalid of ["","x".repeat(31),"synthetic\nuser","synthetic\x7fuser","synthetic-é",true,123]){
      for(const field of ["userName","password"] as const){
        const {mockFetch,calls}=createMockFetch({errorCode:0});
        const client=createIngWebPayClient({...CONFIG,[field]:invalid} as typeof CONFIG,mockFetch);
        await expect(client.status("order-1")).rejects.toMatchObject({code:"local"});
        expect(calls).toHaveLength(0);
      }
    }
  });
  it("accepts the exact 30 printable ASCII character boundary",async()=>{
    const {mockFetch,calls}=createMockFetch({errorCode:0,OrderStatus:2});
    await createIngWebPayClient({...CONFIG,userName:"u".repeat(30),password:"p".repeat(30)},mockFetch).status("order-1");
    expect(calls).toHaveLength(1);
    expect(calls[0].fields.get("userName")).toBe("u".repeat(30));
    expect(calls[0].fields.get("password")).toBe("p".repeat(30));
  });
});


describe("Independent ING normalization and registration boundaries",()=>{
  it("distinguishes transport failure from genuine timeout without exposing provider exceptions",async()=>{
    for(const raw of [new Error("private diagnostic"),{name:"TimeoutError"},{name:"AbortError"},null]){
      const fetchImpl=jest.fn(async()=>{throw raw;}) as unknown as typeof fetch;
      await expect(createIngWebPayClient(CONFIG,fetchImpl).status("o1")).rejects.toThrow("received no response");
    }
    for(const name of ["TimeoutError","AbortError"]){
      const error=new Error("private diagnostic");error.name=name;
      const fetchImpl=jest.fn(async()=>{throw error;}) as unknown as typeof fetch;
      await expect(createIngWebPayClient(CONFIG,fetchImpl).status("o1")).rejects.toThrow("timed out");
    }
  });
  it("does not normalize noninteger numbers to bank IDs or monetary observations",async()=>{
    const {mockFetch}=createMockFetch({errorCode:"0",orderStatus:2.5,orderNumber:1.5,amount:100.5,depositAmount:"100.5",recurrenceId:2.5});
    const result=await createIngWebPayClient(CONFIG,mockFetch).status("o1");
    expect(result.orderStatus).toBeUndefined();expect(result.orderNumber).toBeUndefined();
    expect(result.amountMinor).toBeUndefined();expect(result.depositAmountMinor).toBeUndefined();
    expect(result.recurrenceId).toBeUndefined();
  });
  it("rejects a missing registration ID and an oversized otherwise-matching hosted checkout",async()=>{
    const url="https://securepay-uat.ing.ro/mpi_uat/merchants/sample/payment_ro.html?mdOrder=o1";
    const input={orderNumber:"ORDER-1",amountMinor:100,currency:"RON" as const,description:"Synthetic",returnUrl:"https://merchant.example.test/return",clientId:"1"};
    const missing=createMockFetch({errorCode:"0",formUrl:url});
    await expect(createIngWebPayClient(CONFIG,missing.mockFetch).initiate(input)).rejects.toThrow("incomplete registration response");
    const oversized=createMockFetch({errorCode:"0",orderId:"o1",formUrl:url.replace("sample","a".repeat(2050))});
    await expect(createIngWebPayClient(CONFIG,oversized.mockFetch).initiate(input)).rejects.toThrow("Invalid hosted checkout reference");
  });
});

it("never authorizes or classifies a noncanonical numeric-string or coercible object as a bank status",()=>{
  for(const raw of ["02"," 2","2.0","+2","2e0",["2"],{valueOf:()=>2}]){
    expect(paymentVerdict(raw)).toBe("unpaid");
    expect(classifyPaymentOutcome(raw)).toBe("pending");
    expect(orderStatusLabel(raw)).toBe("Unknown");
  }
  expect(paymentVerdict("2")).toBe("paid");
  expect(classifyPaymentOutcome("2")).toBe("paid");
  expect(orderStatusLabel("2")).toBe("Authorized");
});
