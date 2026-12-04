/**
 * @file Synthetic regression tests for the public financial and fiscal SDK.
 * @remarks No real merchants, customers, bank credentials, or production services are used.
 */
import { createProviderPaymentVerifier } from "../../../src/modules/payments/safety/verify-provider-payment";
import { createIngWebPayStatusMatcher } from "../../../src/modules/payments/safety/ing-webpay-status-matcher";
import { createIngWebPayStatusTransport } from "../../../src/modules/payments/safety/ing-webpay-status-transport";

const input = {
  externalOrderId: "ing-order-123",
  environment: "uat" as const,
  accountScope: "merchant-main",
};

const providerResponse = {
  ErrorCode: "0",
  OrderStatus: 2,
  OrderNumber: "IIQ123",
  Amount: 12500,
  depositAmount: 12500,
  currency: "946",
  Pan: "****1234",
  cardholderName: "discard me",
};

const jsonResponse = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json" },
  });

describe("ING WebPay server-side status transport", () => {
  it("posts exact order and credentials only to fixed UAT endpoint and discards card fields", async () => {
    const fetcher = jest.fn(async () => jsonResponse(providerResponse));
    const credentials = jest.fn(async () => ({ userName: "api-user", password: "synthetic-pass" }));
    const transport = createIngWebPayStatusTransport({
      environment: "uat",
      accountScope: "merchant-main",
      credentials,
      fetcher,
    });

    await expect(transport.read(input)).resolves.toEqual({
      status: "received",
      requestedExternalOrderId: "ing-order-123",
      response: {
        ErrorCode: "0",
        OrderStatus: 2,
        OrderNumber: "IIQ123",
        Amount: 12500,
        depositAmount: 12500,
        currency: "946",
      },
    });
    expect(credentials).toHaveBeenCalledTimes(1);
    expect(fetcher).toHaveBeenCalledTimes(1);
    const [url, options] = fetcher.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://securepay-uat.ing.ro/mpi_uat/rest/getOrderStatus.do");
    expect(options.method).toBe("POST");
    expect(options.redirect).toBe("error");
    expect(options.body).toBeInstanceOf(URLSearchParams);
    expect(Object.fromEntries(options.body as URLSearchParams)).toEqual({
      orderId: "ing-order-123",
      userName: "api-user",
      password: "synthetic-pass",
    });
    expect(url).not.toContain("synthetic-pass");
  });

  it("refuses wrong account and malformed order before requesting credentials", async () => {
    const fetcher = jest.fn(async () => jsonResponse(providerResponse));
    const credentials = jest.fn(async () => ({ userName: "api-user", password: "synthetic-pass" }));
    const transport = createIngWebPayStatusTransport({
      environment: "uat",
      accountScope: "merchant-main",
      credentials,
      fetcher,
    });
    await expect(transport.read({ ...input, accountScope: "foreign" })).resolves.toEqual({
      status: "outcome_unknown",
    });
    await expect(transport.read({ ...input, externalOrderId: "../other" })).resolves.toEqual({
      status: "outcome_unknown",
    });
    expect(credentials).not.toHaveBeenCalled();
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("fails closed for hostile accessor input without looking up credentials", async () => {
    const fetcher = jest.fn(async () => jsonResponse(providerResponse));
    const credentials = jest.fn(async () => ({ userName: "api-user", password: "synthetic-pass" }));
    const transport = createIngWebPayStatusTransport({
      environment: "uat",
      accountScope: "merchant-main",
      credentials,
      fetcher,
    });
    const hostile = new Proxy(input, {
      get() {
        throw new Error("hostile accessor");
      },
    });
    await expect(transport.read(hostile)).resolves.toEqual({ status: "outcome_unknown" });
    expect(credentials).not.toHaveBeenCalled();
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("uses only the fixed live endpoint for a configured live account", async () => {
    const fetcher = jest.fn(async () => jsonResponse(providerResponse));
    const transport = createIngWebPayStatusTransport({
      environment: "live",
      accountScope: "merchant-main",
      credentials: async () => ({ userName: "api-user", password: "synthetic-pass" }),
      fetcher,
    });
    await transport.read({ ...input, environment: "live" });
    expect((fetcher.mock.calls[0] as unknown as [string, RequestInit])[0]).toBe(
      "https://securepay.ing.ro/mpi/rest/getOrderStatus.do",
    );
  });

  it("fails closed on malformed credentials, redirect, HTTP error, malformed or oversized body", async () => {
    const cases = [
      {
        credentials: async () => ({ userName: "", password: "synthetic-pass" }),
        response: jsonResponse(providerResponse),
      },
      {
        credentials: async () => ({ userName: "api-user", password: "synthetic-pass" }),
        response: new Response("", { status: 302 }),
      },
      {
        credentials: async () => ({ userName: "api-user", password: "synthetic-pass" }),
        response: jsonResponse(providerResponse, 503),
      },
      {
        credentials: async () => ({ userName: "api-user", password: "synthetic-pass" }),
        response: new Response("not json", { status: 200 }),
      },
      {
        credentials: async () => ({ userName: "api-user", password: "synthetic-pass" }),
        response: jsonResponse({ ...providerResponse, extra: "x".repeat(20_000) }),
      },
    ];
    for (const item of cases) {
      const transport = createIngWebPayStatusTransport({
        environment: "uat",
        accountScope: "merchant-main",
        credentials: item.credentials,
        fetcher: async () => item.response,
      });
      await expect(transport.read(input)).resolves.toEqual({ status: "outcome_unknown" });
    }
  });

  it("bounds a stalled credential lookup before any provider request", async () => {
    const fetcher = jest.fn(async () => jsonResponse(providerResponse));
    const transport = createIngWebPayStatusTransport({
      environment: "uat",
      accountScope: "merchant-main",
      credentials: async () => new Promise(() => {}),
      fetcher,
      timeoutMs: 10,
    });
    const result = await Promise.race([
      transport.read(input),
      new Promise((resolve) => setTimeout(() => resolve("hung"), 100)),
    ]);
    expect(result).toEqual({ status: "outcome_unknown" });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("bounds a stalled provider request", async () => {
    const transport = createIngWebPayStatusTransport({
      environment: "uat",
      accountScope: "merchant-main",
      credentials: async () => ({ userName: "api-user", password: "synthetic-pass" }),
      fetcher: async () => new Promise(() => {}),
      timeoutMs: 10,
    });
    const result = await Promise.race([
      transport.read(input),
      new Promise((resolve) => setTimeout(() => resolve("hung"), 100)),
    ]);
    expect(result).toEqual({ status: "outcome_unknown" });
  });

  it("composes with the strict matcher without exposing provider card fields", async () => {
    const evidence = jest.fn(async () => ({ status: "recorded" as const }));
    const verifier = createProviderPaymentVerifier({
      binding: {
        read: async () => ({
          status: "found" as const,
          binding: {
            bindingId: "binding-1",
            intentId: "intent-1",
            provider: "ing_webpay" as const,
            environment: "uat" as const,
            accountScope: "merchant-main",
            externalOrderId: "ing-order-123",
            providerOrderNumber: "IIQ123",
            amountMinor: 12500,
            currency: "RON" as const,
          },
        }),
      },
      transport: createIngWebPayStatusTransport({
        environment: "uat",
        accountScope: "merchant-main",
        credentials: async () => ({ userName: "api-user", password: "synthetic-pass" }),
        fetcher: async () => jsonResponse(providerResponse),
      }),
      matcher: createIngWebPayStatusMatcher(),
      evidence: { record: evidence },
    });
    await expect(verifier.verify("binding-1")).resolves.toEqual({ status: "verified" });
    expect(evidence).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(evidence.mock.calls)).not.toContain("****1234");
    expect(JSON.stringify(evidence.mock.calls)).not.toContain("discard me");
  });
});

describe("Basic status transport ambiguous evidence regressions", () => {
  it.each([
    '{"ErrorCode":"0","OrderStatus":1,"OrderStatus":2}',
    '{"ErrorCode":"0","Amount":1,"Am\\u006funt":12500}',
    '{"ErrorCode":"0","errorCode":"3","OrderStatus":2}',
    '{"ErrorCode":"0","OrderStatus":2,"orderStatus":1}',
    '{"ErrorCode":"0","Amount":12500,"amount":1}',
    '{"ErrorCode":"0","currency":"946","Currency":"978"}',
  ])("does not release ambiguous evidence %#", async body => {
    const transport = createIngWebPayStatusTransport({
      environment: "uat", accountScope: "merchant-main",
      credentials: async () => ({ userName: "api-user", password: "synthetic-pass" }),
      fetcher: async () => new Response(body),
    });
    await expect(transport.read(input)).resolves.toEqual({ status: "outcome_unknown" });
  });
});

describe("immutable status transport routing", () => {
  it("pins environment, account and credential resolver at construction", async () => {
    const fetcher = jest.fn(async () => jsonResponse(providerResponse));
    const credentials = jest.fn(async () => ({userName:"original",password:"synthetic-pass"}));
    const foreign = jest.fn(async () => ({userName:"foreign",password:"synthetic-pass"}));
    const options = {environment:"uat" as "uat"|"live",accountScope:"merchant-main",credentials,fetcher};
    const transport = createIngWebPayStatusTransport(options);
    options.environment="live"; options.accountScope="foreign"; options.credentials=foreign;
    expect(await transport.read({...input,environment:"live",accountScope:"foreign"})).toEqual({status:"outcome_unknown"});
    expect((await transport.read(input)).status).toBe("received");
    expect(foreign).not.toHaveBeenCalled();
    expect(credentials).toHaveBeenCalledTimes(1);
    expect((fetcher.mock.calls[0] as unknown as [string,RequestInit])[0]).toBe("https://securepay-uat.ing.ro/mpi_uat/rest/getOrderStatus.do");
  });
  it("pins request order before asynchronous credential resolution", async () => {
    const fetcher = jest.fn(async () => jsonResponse(providerResponse));
    let release!: (value:{userName:string;password:string})=>void;
    const pending = new Promise<{userName:string;password:string}>(resolve=>{release=resolve;});
    const transport=createIngWebPayStatusTransport({environment:"uat",accountScope:"merchant-main",credentials:()=>pending,fetcher});
    const request={...input};
    const result=transport.read(request);
    request.externalOrderId="foreign-order";request.accountScope="foreign";
    release({userName:"original",password:"synthetic-pass"});
    expect(await result).toMatchObject({status:"received",requestedExternalOrderId:input.externalOrderId});
    const [,sent]=fetcher.mock.calls[0] as unknown as [string,RequestInit];
    expect((sent.body as URLSearchParams).get("orderId")).toBe(input.externalOrderId);
  });
});

it("rejects independent routing and timeout mismatches before credential resolution",async()=>{
  const credentials=jest.fn(async()=>({userName:"api-user",password:"synthetic-pass"})),fetcher=jest.fn(async()=>jsonResponse(providerResponse));
  const base={environment:"uat" as const,accountScope:"merchant-main",credentials,fetcher};
  for(const patch of [{environment:"unknown"},{accountScope:"bad scope"},{timeoutMs:0},{timeoutMs:1.5},{timeoutMs:20001}]){
    const transport=createIngWebPayStatusTransport({...base,...patch} as Parameters<typeof createIngWebPayStatusTransport>[0]);
    expect(await transport.read(input)).toEqual({status:"outcome_unknown"});
  }
  const transport=createIngWebPayStatusTransport(base);
  for(const patch of [{environment:"live" as const},{accountScope:"other"},{externalOrderId:""}]){
    expect(await transport.read({...input,...patch})).toEqual({status:"outcome_unknown"});
  }
  expect(credentials).not.toHaveBeenCalled();
  expect(fetcher).not.toHaveBeenCalled();
});
it("rejects each malformed credential before bank I/O and accepts the exact length bound",async()=>{
  const fetcher=jest.fn(async()=>jsonResponse(providerResponse));
  const base={environment:"uat" as const,accountScope:"merchant-main",fetcher};
  for(const value of [null,{userName:123,password:"valid"},{userName:"valid",password:123},{userName:"valid",password:""},{userName:"valid",password:"x".repeat(31)},{userName:"x".repeat(31),password:"valid"},{userName:"valid",password:"a\nb"},{userName:"valid",password:"é"}]){
    const transport=createIngWebPayStatusTransport({...base,credentials:async()=>value as unknown as {userName:string;password:string}});
    expect(await transport.read(input)).toEqual({status:"outcome_unknown"});
    expect(fetcher).not.toHaveBeenCalled();
  }
  const transport=createIngWebPayStatusTransport({...base,credentials:async()=>({userName:"x".repeat(30),password:"y".repeat(30)})});
  expect(await transport.read(input)).toMatchObject({status:"received"});
});
it("rejects non-object JSON and redirected successful HTTP responses",async()=>{
  const base={environment:"uat" as const,accountScope:"merchant-main",credentials:async()=>({userName:"api-user",password:"synthetic-pass"})};
  const redirected=jsonResponse(providerResponse);
  Object.defineProperty(redirected,"redirected",{value:true});
  for(const reply of [redirected,...[null,123,true,"response",[]].map(x=>new Response(JSON.stringify(x)))]){
    const transport=createIngWebPayStatusTransport({...base,fetcher:async()=>reply});
    expect(await transport.read(input)).toEqual({status:"outcome_unknown"});
  }
  const transport=createIngWebPayStatusTransport({...base,fetcher:async()=>jsonResponse({...providerResponse,orderStatus:providerResponse.OrderStatus})});
  expect(await transport.read(input)).toMatchObject({status:"received"});
});
