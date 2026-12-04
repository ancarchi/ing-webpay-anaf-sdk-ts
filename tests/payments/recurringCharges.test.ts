import { processRecurringChargeBatch, type RecurringCharge } from "../../src/modules/payments/safety/recurringCharges";
const job: RecurringCharge = {
  chargeId: "charge-1", agreementId: "agreement-1", status: "reserved",
  providerOrderNumber: "ORDER-123", providerOrderId: null,
  bindingId: "binding-1", recurrenceId: "recurrence-1", amountMinor: 2500,
  currency: "RON", consentVersion: "consent-1",
};
const match = { orderStatus: 2, orderNumber: "ORDER-123", amountMinor: 2500,
  depositAmountMinor: 2500, currency: "RON", maskedCard: undefined,
  bindingId: "binding-1", recurrenceId: "recurrence-1", clientId: undefined };
function fixture(current: RecurringCharge = job) {
  const store = {
    claimDue: jest.fn(async () => [current]),
    mayCharge: jest.fn(async () => true),
    recordProviderPending: jest.fn(async () => true),
    recordPaid: jest.fn(async () => true),
    scheduleStatusCheck: jest.fn(async () => {}),
    requireManualReview: jest.fn(async () => {}),
  };
  const transport = {
    createCharge: jest.fn(async () => ({ orderId: "bank-1" })),
    getStatus: jest.fn(async () => match),
  };
  return { store, transport, now: new Date("2026-11-23T10:00:00Z"), holder: "worker-1" };
}
describe("recurring-payment batch reconciliation", () => {
  it("reserves a recurring charge under consent then only records bank ID", async () => {
    const input = fixture();
    expect(await processRecurringChargeBatch(input)).toMatchObject({ claimed: 1, reviewRequired: 0 });
    expect(input.store.mayCharge).toHaveBeenCalledWith("charge-1", "consent-1", "worker-1");
    expect(input.store.recordProviderPending).toHaveBeenCalledTimes(1);
    expect(input.store.recordPaid).not.toHaveBeenCalled();
  });
  it("requires extended bank amount and deposited amount to settle", async () => {
    const input = fixture({ ...job, status: "provider_pending", providerOrderId: "bank-1" });
    expect(await processRecurringChargeBatch(input)).toMatchObject({ reviewRequired: 0 });
    expect(input.store.recordPaid).toHaveBeenCalledTimes(1);
    input.transport.getStatus.mockResolvedValueOnce({ ...match, depositAmountMinor: 1 });
    expect(await processRecurringChargeBatch(input)).toMatchObject({ reviewRequired: 1 });
  });
  it("never retries a recurring debit after an unknown bank response", async () => {
    const input = fixture();
    input.transport.createCharge.mockRejectedValueOnce(new Error("timeout"));
    expect(await processRecurringChargeBatch(input)).toMatchObject({ reviewRequired: 1 });
    expect(input.store.requireManualReview).toHaveBeenCalledWith("charge-1", "provider_charge_outcome_unknown","worker-1");
  });
  it("prevents a charge when stored consent is revoked", async () => {
    const input = fixture();
    input.store.mayCharge.mockResolvedValueOnce(false);
    expect(await processRecurringChargeBatch(input)).toMatchObject({ reviewRequired: 1 });
    expect(input.transport.createCharge).not.toHaveBeenCalled();
  });
  it("polls pending status read failures without recharging", async () => {
    const input = fixture({ ...job, status: "provider_pending", providerOrderId: "bank-1" });
    input.transport.getStatus.mockRejectedValueOnce(new Error("network"));
    await processRecurringChargeBatch(input);
    expect(input.store.scheduleStatusCheck).toHaveBeenCalledTimes(1);
    expect(input.transport.createCharge).not.toHaveBeenCalled();
  });
});

describe("Recurring charge runtime fencing", () => {
  it("rejects unsupported currency before provider dispatch", async () => {
    const input = fixture({ ...job, currency: "USD" as "RON" });
    expect(await processRecurringChargeBatch(input)).toMatchObject({ reviewRequired: 1 });
    expect(input.transport.createCharge).not.toHaveBeenCalled();
  });
  it("requires literal confirmation of the durable call-start marker", async () => {
    const input = fixture();
    input.store.mayCharge.mockResolvedValueOnce("true" as unknown as boolean);
    expect(await processRecurringChargeBatch(input)).toMatchObject({ reviewRequired: 1 });
    expect(input.transport.createCharge).not.toHaveBeenCalled();
  });
  it("rejects an existing bank order on a reserved debit", async () => {
    const input = fixture({ ...job, providerOrderId: "bank-existing" });
    expect(await processRecurringChargeBatch(input)).toMatchObject({ reviewRequired: 1 });
    expect(input.transport.createCharge).not.toHaveBeenCalled();
  });
});

it("passes the original lease holder to every settlement update",async()=>{
  const f=fixture({...job,status:"provider_pending",providerOrderId:"bank-1"});
  f.store.recordPaid.mockResolvedValueOnce(false);
  expect((await processRecurringChargeBatch(f)).reviewRequired).toBe(1);
  expect(f.store.recordPaid).toHaveBeenCalledWith("charge-1","bank-1","worker-1");
  expect(f.store.requireManualReview).toHaveBeenCalledWith("charge-1","settlement_commit_not_confirmed","worker-1");
});
it("rejects a duplicate claimed batch before any bank operation",async()=>{
  const f=fixture();f.store.claimDue.mockResolvedValueOnce([job,job]);
  await expect(processRecurringChargeBatch(f)).rejects.toThrow(/batch/);
  expect(f.store.mayCharge).not.toHaveBeenCalled();
  expect(f.transport.createCharge).not.toHaveBeenCalled();
});
it("does not dispatch mutated charge economics after consent check",async()=>{
  const mutable={...job},f=fixture(mutable);
  f.store.mayCharge.mockImplementationOnce(async()=>{mutable.amountMinor=1;return true;});
  await processRecurringChargeBatch(f);
  expect(f.transport.createCharge).toHaveBeenCalledWith(expect.objectContaining({amountMinor:2500}));
});

it("blocks invalid worker options and malformed claim batches before any dispatch",async()=>{
  const f=fixture();
  for(const patch of [{maxCount:0},{maxCount:51},{maxCount:1.5},{holder:"bad holder"},{now:new Date(NaN)},{now:"bad"}]){
    await expect(processRecurringChargeBatch({...f,...patch} as Parameters<typeof processRecurringChargeBatch>[0])).rejects.toThrow();
  }
  expect(f.store.claimDue).not.toHaveBeenCalled();
  for(const rows of [null,[null],Array(21).fill(job),[{...job,chargeId:""}]]){
    (f.store.claimDue as jest.Mock).mockResolvedValueOnce(rows);
    await expect(processRecurringChargeBatch(f)).rejects.toThrow();
  }
  expect(f.transport.createCharge).not.toHaveBeenCalled();expect(f.transport.getStatus).not.toHaveBeenCalled();
});
it("holds every inconsistent charge identity and uncommitted bank receipt",async()=>{
  for(const patch of [{agreementId:""},{consentVersion:""},{status:"unknown"},{bindingId:"bad id"},{recurrenceId:"bad id"},{amountMinor:0},{amountMinor:1.5},{providerOrderNumber:""}]){
    const f=fixture({...job,...patch} as RecurringCharge);
    expect(await processRecurringChargeBatch(f)).toMatchObject({reviewRequired:1});
    expect(f.store.mayCharge).not.toHaveBeenCalled();expect(f.transport.createCharge).not.toHaveBeenCalled();
  }
  for(const reply of [null,{orderId:1},{orderId:"bad id"}]){
    const f=fixture();(f.transport.createCharge as jest.Mock).mockResolvedValueOnce(reply);
    expect(await processRecurringChargeBatch(f)).toMatchObject({reviewRequired:1});
    expect(f.store.recordProviderPending).not.toHaveBeenCalled();
  }
  const f=fixture();f.store.recordProviderPending.mockResolvedValueOnce(false);
  expect(await processRecurringChargeBatch(f)).toMatchObject({reviewRequired:1});
  expect(f.store.recordPaid).not.toHaveBeenCalled();
});
it("requires original bank order and polls only pending states without another debit",async()=>{
  const f=fixture({...job,status:"provider_pending",providerOrderId:null});
  expect(await processRecurringChargeBatch(f)).toMatchObject({reviewRequired:1});
  expect(f.transport.getStatus).not.toHaveBeenCalled();
  for(const orderStatus of [0,1,5]){
    const p=fixture({...job,status:"provider_pending",providerOrderId:"bank-1"});
    p.transport.getStatus.mockResolvedValueOnce({...match,orderStatus,depositAmountMinor:0});
    expect(await processRecurringChargeBatch(p)).toMatchObject({reviewRequired:0});
    expect(p.store.scheduleStatusCheck).toHaveBeenCalledTimes(1);
    expect(p.store.recordPaid).not.toHaveBeenCalled();expect(p.transport.createCharge).not.toHaveBeenCalled();
  }
});


it("rejects oversized batches of distinct valid recurring charges before consent admission",async()=>{
  const f=fixture();
  f.store.claimDue.mockResolvedValueOnce([job,{...job,chargeId:"charge-2"}]);
  await expect(processRecurringChargeBatch({...f,maxCount:1})).rejects.toThrow("Invalid recurring claim batch");
  expect(f.store.mayCharge).not.toHaveBeenCalled();expect(f.transport.createCharge).not.toHaveBeenCalled();
});

it("security review: rejects a dynamic bank order identifier without evaluating it",async()=>{
  const f=fixture(),getter=jest.fn()
    .mockReturnValueOnce("bank-1")
    .mockReturnValueOnce("bank-1")
    .mockReturnValue("invalid id");
  (f.transport.createCharge as jest.Mock).mockResolvedValueOnce(Object.defineProperty({},"orderId",{enumerable:true,get:getter}));
  expect(await processRecurringChargeBatch(f)).toMatchObject({reviewRequired:1});
  expect(getter).not.toHaveBeenCalled();
  expect(f.store.recordProviderPending).not.toHaveBeenCalled();
  expect(f.store.requireManualReview).toHaveBeenCalledWith(job.chargeId,"provider_charge_outcome_uncommitted","worker-1");
});
