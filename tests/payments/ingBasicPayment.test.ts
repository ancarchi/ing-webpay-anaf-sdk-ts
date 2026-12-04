/**
 * @file Synthetic regression tests for the public financial and fiscal SDK.
 * @remarks No real merchants, customers, bank credentials, or production services are used.
 */

import {
  createIngWebPayClient,
  IngAmbiguousError,
  IngExplicitError,
} from "../../src/modules/payments/gateway/ing/ingClient";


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


const ONE_TIME_PAYMENT_PARAMS = {
  orderNumber: "order-1755000000000-abcdef123456",
  amountMinor: 2499,
  currency: "RON" as const,
  description: "Sample digital service",
  returnUrl: "https://merchant.example.test/payments/return",
  clientId: "42",
};

describe("ING one-time payment without card storage", () => {
  it("Sends documented order bundle and 3DS parameters", async () => {
    const { mockFetch, calls } = createMockFetch({ errorCode: "0", orderId: "o1", formUrl: "https://securepay-uat.ing.ro/mpi_uat/merchants/sample/payment_ro.html?mdOrder=o1" });
    await createIngWebPayClient(CONFIG, mockFetch).initiate(ONE_TIME_PAYMENT_PARAMS);

    const c = calls[0]!.fields;
    expect(calls[0]!.url).toContain("/register.do");
    expect(c.get("orderBundle")).toBe("{}");

    expect(JSON.parse(c.get("jsonParams")!)).toEqual({ FORCE_3DS2: "true" });
  });

  it("Omits recurring fields for one-time payments", async () => {

    const { mockFetch, calls } = createMockFetch({ errorCode: "0", orderId: "o1", formUrl: "https://securepay-uat.ing.ro/mpi_uat/merchants/sample/payment_ro.html?mdOrder=o1" });
    await createIngWebPayClient(CONFIG, mockFetch).initiate(ONE_TIME_PAYMENT_PARAMS);

    const c = calls[0]!.fields;
    expect(c.get("recurrenceType")).toBeNull();
    expect(c.get("recurrenceStartDate")).toBeNull();
    expect(c.get("recurrenceEndDate")).toBeNull();
  });

  it("Omits client ID in standard one-time payment registration", async () => {

    const { mockFetch, calls } = createMockFetch({ errorCode: "0", orderId: "o1", formUrl: "https://securepay-uat.ing.ro/mpi_uat/merchants/sample/payment_ro.html?mdOrder=o1" });
    await createIngWebPayClient(CONFIG, mockFetch).initiate(ONE_TIME_PAYMENT_PARAMS);
    expect(calls[0]!.fields.get("clientId")).toBeNull();
  });

  it("Preserves recurring checkout registration parameters", async () => {
    const { mockFetch, calls } = createMockFetch({ errorCode: "0", orderId: "o1", formUrl: "https://securepay-uat.ing.ro/mpi_uat/merchants/sample/payment_ro.html?mdOrder=o1" });
    const start = new Date(Date.UTC(2026, 7, 24));
    await createIngWebPayClient(CONFIG, mockFetch).initiate({
      ...ONE_TIME_PAYMENT_PARAMS,
      recurrence: { start, end: new Date(Date.UTC(2029, 7, 24)) },
    });

    const jp = JSON.parse(calls[0]!.fields.get("jsonParams")!) as Record<string, string>;
    expect(jp.OrderType).toBe("msfunding");
    expect(jp["3DSecureUsage"]).toBe("YES");
    expect(jp.FORCE_3DS2).toBeUndefined();
    expect(calls[0]!.fields.get("recurrenceType")).toBe("MANUAL");
  });

  it("Truncates reconciliation ID to the documented 20 characters", async () => {


    const { mockFetch, calls } = createMockFetch({ errorCode: "0", orderId: "o1", formUrl: "https://securepay-uat.ing.ro/mpi_uat/merchants/sample/payment_ro.html?mdOrder=o1" });
    await createIngWebPayClient(CONFIG, mockFetch).initiate({
      ...ONE_TIME_PAYMENT_PARAMS,
      reconciliationId: "order-1755000000000-abcdef123456",
    });

    const rid = calls[0]!.fields.get("reconciliationId")!;
    expect(rid.length).toBeLessThanOrEqual(20);

    expect("order-1755000000000-abcdef123456".endsWith(rid)).toBe(true);
  });
});

describe("ING preauthorization registration", () => {
  it("Calls the documented preauthorization endpoint", async () => {
    const { mockFetch, calls } = createMockFetch({ errorCode: "0", orderId: "o9", formUrl: "https://securepay-uat.ing.ro/mpi_uat/merchants/sample/payment_ro.html?mdOrder=o9" });
    const r = await createIngWebPayClient(CONFIG, mockFetch).preauthorize(ONE_TIME_PAYMENT_PARAMS);

    expect(r).toEqual({ orderId: "o9", formUrl: "https://securepay-uat.ing.ro/mpi_uat/merchants/sample/payment_ro.html?mdOrder=o9" });
    expect(calls[0]!.url).toContain("/registerPreAuth.do");
    expect(calls[0]!.url).not.toContain("/register.do");
    expect(calls[0]!.fields.get("orderBundle")).toBe("{}");
    expect(JSON.parse(calls[0]!.fields.get("jsonParams")!)).toEqual({ FORCE_3DS2: "true" });
  });

  it("Rejects recurring mandates combined with preauthorization", async () => {
    const { mockFetch, calls } = createMockFetch({ errorCode: "0", orderId: "o9", formUrl: "https://securepay-uat.ing.ro/mpi_uat/merchants/sample/payment_ro.html?mdOrder=o9" });
    const start = new Date(Date.UTC(2026, 7, 24));
    await expect(
      createIngWebPayClient(CONFIG, mockFetch).preauthorize({
        ...ONE_TIME_PAYMENT_PARAMS,
        recurrence: { start, end: new Date(Date.UTC(2029, 7, 24)) },
      }),
    ).rejects.toBeInstanceOf(IngExplicitError);

    expect(calls).toHaveLength(0);
  });
});

describe("ING preauthorization capture", () => {
  it("Sends order ID, amount and language for capture", async () => {
    const { mockFetch, calls } = createMockFetch({ errorCode: "0" });
    await createIngWebPayClient(CONFIG, mockFetch).capture({ orderId: "ord-1", amountMinor: 2499 });

    const c = calls[0]!.fields;
    expect(calls[0]!.url).toContain("/deposit.do");
    expect(c.get("orderId")).toBe("ord-1");
    expect(c.get("amount")).toBe("2499");
    expect(c.get("language")).toBe("ro");
  });

  it("Uses zero amount for documented full capture", async () => {
    const { mockFetch, calls } = createMockFetch({ errorCode: "0" });
    await createIngWebPayClient(CONFIG, mockFetch).capture({ orderId: "ord-1" });
    expect(calls[0]!.fields.get("amount")).toBe("0");
  });

  it("Classifies explicit bank capture rejection correctly", async () => {
    const { mockFetch } = createMockFetch({ errorCode: "5", errorMessage: "Incorrect value" });
    await expect(createIngWebPayClient(CONFIG, mockFetch).capture({ orderId: "ord-1" })).rejects.toBeInstanceOf(
      IngExplicitError,
    );
  });
});

describe("ING bank order reversal", () => {
  it("Sends only the documented reversal request fields", async () => {
    const { mockFetch, calls } = createMockFetch({ errorCode: "0" });
    await createIngWebPayClient(CONFIG, mockFetch).reverse("ord-2");

    const c = calls[0]!.fields;
    expect(calls[0]!.url).toContain("/reverse.do");
    expect(c.get("orderId")).toBe("ord-2");
    expect([...c.keys()].sort()).toEqual(["orderId", "password", "userName"]);
  });

  it("Handles explicit bank rejection after capture", async () => {
    const { mockFetch } = createMockFetch({ errorCode: "6", errorMessage: "Unregistered OrderId" });
    await expect(createIngWebPayClient(CONFIG, mockFetch).reverse("ord-2")).rejects.toBeInstanceOf(IngExplicitError);
  });

  it("Treats network failure during reversal as ambiguous", async () => {


    const mockFetch = (async () => {
      throw new Error("ETIMEDOUT");
    }) as unknown as typeof fetch;
    await expect(createIngWebPayClient(CONFIG, mockFetch).reverse("ord-2")).rejects.toBeInstanceOf(IngAmbiguousError);
  });

  it("Rejects malformed order IDs before sending reversal requests", async () => {
    const { mockFetch, calls } = createMockFetch({ errorCode: "0" });
    await expect(createIngWebPayClient(CONFIG, mockFetch).reverse("../../etc/passwd")).rejects.toBeInstanceOf(
      IngExplicitError,
    );
    expect(calls).toHaveLength(0);
  });
});
