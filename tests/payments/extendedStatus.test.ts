import { verifyExtendedPaymentStatus } from "../../src/modules/payments/safety/extendedStatus";
import type { OrderStatus } from "../../src/modules/payments/gateway/ing/ingClient";
const expected = { orderNumber: "ORDER-123", amountMinor: 1500, currency: "RON" as const };
const response: OrderStatus = { orderStatus: 2, orderNumber: "ORDER-123", amountMinor: 1500,
  depositAmountMinor: 1500, currency: "RON", maskedCard: undefined, bindingId: undefined,
  recurrenceId: undefined, clientId: undefined };
describe("extended bank status verification", () => {
  it("allows exact amount, deposited sum, currency, order and authorization", () => {
    expect(verifyExtendedPaymentStatus(response, expected)).toEqual({ kind: "verified" });
  });
  it.each([
    [{ depositAmountMinor: undefined }, "deposit_unverified"],
    [{ depositAmountMinor: 1499 }, "deposit_unverified"],
    [{ orderStatus: 1 }, "not_authorized"],
    [{ orderNumber: "other" }, "order_mismatch"],
    [{ amountMinor: 500 }, "amount_mismatch"],
    [{ currency: "EUR" }, "currency_mismatch"],
  ])("blocks any mismatch: %s", (delta, reason) => {
    expect(verifyExtendedPaymentStatus({ ...response, ...delta }, expected)).toEqual({ kind: "review_required", reason });
  });
  it("also binds optional recurring identifiers when present", () => {
    expect(verifyExtendedPaymentStatus(response, { ...expected, bindingId: "required" }).kind).toBe("review_required");
  });
});

it("rejects equal but unsupported currency and empty configured identity",()=>{
  expect(verifyExtendedPaymentStatus({...response,currency:"USD"},{...expected,currency:"USD" as "RON"}).kind).toBe("review_required");
  expect(verifyExtendedPaymentStatus(response,{...expected,bindingId:""}).kind).toBe("review_required");
});

it("distinguishes malformed identity and monetary facts before comparing provider evidence",()=>{
  for(const patch of [{orderNumber:123},{orderNumber:"bad id"},{orderNumber:""}]){
    expect(verifyExtendedPaymentStatus({...response,...patch} as unknown as OrderStatus,{...expected,...patch} as unknown as typeof expected)).toEqual({kind:"review_required",reason:"order_mismatch"});
  }
  for(const amountMinor of [0,-1,1.5,Number.MAX_SAFE_INTEGER+1]){
    expect(verifyExtendedPaymentStatus({...response,amountMinor,depositAmountMinor:amountMinor},{...expected,amountMinor})).toEqual({kind:"review_required",reason:"amount_mismatch"});
  }
  expect(verifyExtendedPaymentStatus(null as unknown as OrderStatus,expected)).toEqual({kind:"review_required",reason:"invalid_evidence"});
  expect(verifyExtendedPaymentStatus(response,null as unknown as typeof expected)).toEqual({kind:"review_required",reason:"invalid_evidence"});
  for(const field of ["bindingId","recurrenceId","clientId"] as const){
    expect(verifyExtendedPaymentStatus(response,{...expected,[field]:123})).toEqual({kind:"review_required",reason:"invalid_evidence"});
    expect(verifyExtendedPaymentStatus({...response,[field]:"valid-id"},{...expected,[field]:"valid-id"})).toEqual({kind:"verified"});
  }
  expect(verifyExtendedPaymentStatus({...response,currency:"EUR"},{...expected,currency:"EUR"})).toEqual({kind:"verified"});
});
