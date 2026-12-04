/**
 * @file Synthetic regression tests for the public financial and fiscal SDK.
 * @remarks No real merchants, customers, bank credentials, or production services are used.
 */
import { createIngWebPayStatusMatcher } from "../../../src/modules/payments/safety/ing-webpay-status-matcher";

const expected = {
  externalOrderId: "ing-order-123",
  amountMinor: 22000,
  currency: "RON" as const,
};

const paidResponse = {
  ErrorCode: "0",
  ErrorMessage: "Success",
  OrderNumber: "merchant-order-123",
  OrderStatus: 2,
  Amount: 22000,
  depositAmount: 22000,
  currency: "946",
  expiration: "203012",
  cardholderName: "MUST NOT ESCAPE",
  approvalCode: "123456",
  Pan: "425603**0080",
};

describe("ING WebPay status matcher", () => {
  const matcher = createIngWebPayStatusMatcher();

  it("matches exact RON getOrderStatus economics without minting payment authority", () => {
    expect(matcher.match({ expected, response: paidResponse })).toEqual({
      status: "matched_success",
      observation: {
        provider: "ing_webpay",
        requestedExternalOrderId: "ing-order-123",
        providerOrderNumber: "merchant-order-123",
        providerStatus: 2,
        amountMinor: 22000,
        depositedAmountMinor: 22000,
        currency: "RON",
      },
    });
  });

  it.each([0, 1, 5])(
    "classifies provider status %s as pending without authority",
    (OrderStatus) => {
      expect(
        matcher.match({
          expected,
          response: { ...paidResponse, OrderStatus, depositAmount: 0 },
        }),
      ).toEqual({ status: "pending", providerStatus: OrderStatus });
    },
  );

  it.each([3, 4, 6])(
    "classifies provider status %s as not paid without authority",
    (OrderStatus) => {
      expect(
        matcher.match({
          expected,
          response: { ...paidResponse, OrderStatus, depositAmount: 0 },
        }),
      ).toEqual({ status: "not_paid", providerStatus: OrderStatus });
    },
  );

  it("fails closed on a provider error even when the payload also claims status 2", () => {
    expect(
      matcher.match({
        expected,
        response: { ...paidResponse, ErrorCode: "5" },
      }),
    ).toEqual({ status: "provider_error", errorCode: 5 });
  });

  it("treats the documented declined-payment error as provider_error before status semantics", () => {
    expect(
      matcher.match({
        expected,
        response: {
          ...paidResponse,
          ErrorCode: "2",
          ErrorMessage: "Payment is declined",
          OrderStatus: 6,
          depositAmount: 0,
        },
      }),
    ).toEqual({ status: "provider_error", errorCode: 2 });
  });

  it("rejects an authorized response for a different amount", () => {
    expect(
      matcher.match({
        expected,
        response: { ...paidResponse, Amount: 21999, depositAmount: 21999 },
      }),
    ).toEqual({ status: "mismatch", reason: "amount" });
  });

  it("rejects an authorized response whose collected amount is not the exact obligation", () => {
    expect(
      matcher.match({
        expected,
        response: { ...paidResponse, depositAmount: 21999 },
      }),
    ).toEqual({ status: "mismatch", reason: "deposit_amount" });
  });

  it("rejects a payment in another currency", () => {
    expect(
      matcher.match({
        expected,
        response: { ...paidResponse, currency: "978" },
      }),
    ).toEqual({ status: "mismatch", reason: "currency" });
  });

  it.each([
    null,
    {},
    { ...paidResponse, ErrorCode: undefined },
    { ...paidResponse, OrderStatus: undefined },
    { ...paidResponse, OrderStatus: 7 },
    { ...paidResponse, Amount: Number.MAX_SAFE_INTEGER + 1 },
    { ...paidResponse, Amount: -1 },
    { ...paidResponse, Amount: 1.5 },
    { ...paidResponse, depositAmount: undefined },
    { ...paidResponse, currency: undefined },
    { ...paidResponse, OrderNumber: undefined },
  ])("fails closed on malformed/unknown response: %o", (response) => {
    expect(matcher.match({ expected, response })).toEqual({ status: "invalid_response" });
  });

  it("rejects the distinct getOrderStatusExtended response shape", () => {
    expect(
      matcher.match({
        expected,
        response: {
          errorCode: "0",
          errorMessage: "Success",
          orderNumber: "merchant-order-123",
          orderStatus: 2,
          amount: 22000,
          currency: "946",
          date: 1_798_000_000_000,
          cardAuthInfo: { pan: "425603**0080" },
        },
      }),
    ).toEqual({ status: "invalid_response" });
  });

  it("accepts documented numeric fields when decoding yields decimal strings", () => {
    expect(
      matcher.match({
        expected,
        response: {
          ...paidResponse,
          OrderStatus: "2",
          Amount: "22000",
          depositAmount: "22000",
          currency: 946,
        },
      }),
    ).toEqual(expect.objectContaining({ status: "matched_success" }));
  });

  it("never propagates cardholder, PAN, expiration or authorization-code fields", () => {
    const result = matcher.match({ expected, response: paidResponse });
    const serialized = JSON.stringify(result);

    expect(serialized).not.toContain("MUST NOT ESCAPE");
    expect(serialized).not.toContain("425603");
    expect(serialized).not.toContain("203012");
    expect(serialized).not.toContain("123456");
  });

  it("never labels an unauthenticated raw payload as verified evidence", () => {
    const serialized = JSON.stringify(matcher.match({ expected, response: paidResponse }));
    expect(serialized).not.toContain('"status":"verified"');
    expect(serialized).not.toContain('"evidence"');
  });

  it.each([
    { ...expected, externalOrderId: "" },
    { ...expected, externalOrderId: "bad order" },
    { ...expected, amountMinor: 0 },
    { ...expected, amountMinor: Number.MAX_SAFE_INTEGER + 1 },
  ])(
    "rejects an invalid trusted snapshot instead of interpreting provider data: %o",
    (invalidExpected) => {
      expect(
        matcher.match({
          expected: invalidExpected,
          response: paidResponse,
        }),
      ).toEqual({ status: "invalid_expected_payment" });
    },
  );

  it("rejects accessor-backed provider fields without executing getters", () => {
    let getterCalls = 0;
    const response = Object.defineProperty({ ...paidResponse }, "OrderStatus", {
      enumerable: true,
      get() {
        getterCalls += 1;
        throw new Error("provider getter must never execute");
      },
    });
    expect(matcher.match({ expected, response })).toEqual({ status: "invalid_response" });
    expect(getterCalls).toBe(0);
  });

  it("rejects accessor-backed trusted economics without executing getters", () => {
    let getterCalls = 0;
    const hostileExpected = Object.defineProperty({ ...expected }, "amountMinor", {
      enumerable: true,
      get() {
        getterCalls += 1;
        throw new Error("expected amount getter must never execute");
      },
    });
    expect(matcher.match({ expected: hostileExpected, response: paidResponse })).toEqual({
      status: "invalid_expected_payment",
    });
    expect(getterCalls).toBe(0);
  });

  it("fails closed on proxy-backed envelope, provider data, and expected values", () => {
    const hostile = <T extends object>(value: T): T =>
      new Proxy(value, {
        get() {
          throw new Error("proxy getter must never execute");
        },
        getPrototypeOf() {
          throw new Error("proxy prototype trap must never execute");
        },
      });

    expect(matcher.match({ expected, response: hostile(paidResponse) })).toEqual({
      status: "invalid_response",
    });
    expect(matcher.match({ expected: hostile(expected), response: paidResponse })).toEqual({
      status: "invalid_expected_payment",
    });
    expect(matcher.match(hostile({ expected, response: paidResponse }))).toEqual({
      status: "invalid_response",
    });
  });

  it("rejects inherited provider properties and symbol-keyed payloads", () => {
    const inherited = Object.create(paidResponse) as Record<string, unknown>;
    const symbolKeyed = { ...paidResponse, [Symbol("extra")]: "hostile" };
    expect(matcher.match({ expected, response: inherited })).toEqual({
      status: "invalid_response",
    });
    expect(matcher.match({ expected, response: symbolKeyed })).toEqual({
      status: "invalid_response",
    });
  });
});


describe("multiple supported bank currencies", () => {
  it("verifies captured EUR with numeric ISO code 978", () => {
    const result = createIngWebPayStatusMatcher().match({
      expected: { externalOrderId: "bank-123", amountMinor: 1500, currency: "EUR" },
      response: { ErrorCode: "0", OrderStatus: 2, Amount: 1500,
        depositAmount: 1500, currency: "978", OrderNumber: "ORDER-123" },
    });
    expect(result.status).toBe("matched_success");
    if (result.status === "matched_success") expect(result.observation.currency).toBe("EUR");
  });
  it("rejects an unexpected numeric currency for an otherwise matching charge", () => {
    expect(createIngWebPayStatusMatcher().match({
      expected: { externalOrderId: "bank-123", amountMinor: 1500, currency: "EUR" },
      response: { ErrorCode: "0", OrderStatus: 2, Amount: 1500,
        depositAmount: 1500, currency: "946", OrderNumber: "ORDER-123" },
    })).toEqual({ status: "mismatch", reason: "currency" });
  });
});

it("rejects isolated malformed monetary and status fields before any semantic comparison",()=>{
  const matcher=createIngWebPayStatusMatcher();
  for(const patch of [{OrderStatus:7},{OrderStatus:"bad"},{Amount:0},{Amount:"bad"},{Amount:"22000.0"},{depositAmount:"bad"},{currency:"bad"},{ErrorCode:true},{ErrorCode:"-1"},{OrderNumber:123},{OrderNumber:""},{OrderNumber:"x".repeat(33)},{OrderNumber:"a\nb"},{OrderNumber:"a\u007fb"}]){
    expect(matcher.match({expected,response:{...paidResponse,...patch}})).toEqual({status:"invalid_response"});
  }
  for(const response of [123,true,"response",[],Object.defineProperty({...paidResponse},"Amount",{enumerable:false})]){
    expect(matcher.match({expected,response})).toEqual({status:"invalid_response"});
  }
  expect(matcher.match({expected,response:{...paidResponse,OrderNumber:"x".repeat(32)}})).toMatchObject({status:"matched_success"});
  expect(matcher.match({expected:Object.assign(Object.create(null),expected),response:Object.assign(Object.create(null),paidResponse)})).toMatchObject({status:"matched_success"});
});


it("rejects complete array and proxy payloads before reflecting otherwise valid paid evidence",()=>{
  const matcher=createIngWebPayStatusMatcher(),trap=jest.fn(()=>{throw Error("unexpected trap");});
  const proxy=new Proxy(paidResponse,{ownKeys:trap,getOwnPropertyDescriptor:trap,getPrototypeOf:trap});
  for(const response of [Object.assign([],{...paidResponse}),proxy]){
    expect(matcher.match({expected,response})).toEqual({status:"invalid_response"});
  }
  expect(trap).not.toHaveBeenCalled();
  expect(matcher.match({expected:Object.assign([],{...expected}),response:paidResponse})).toEqual({status:"invalid_expected_payment"});
});
