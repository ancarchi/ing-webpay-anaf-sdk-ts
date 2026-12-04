/**
 * @file Synthetic regression tests for the public financial and fiscal SDK.
 * @remarks No real merchants, customers, bank credentials, or production services are used.
 */
import { createIngWebPayStatusMatcher } from "../../../src/modules/payments/safety/ing-webpay-status-matcher";
import { createProviderPaymentVerifier, reconcilePaymentRegistration, type PaymentRecoveryAttempt } from "../../../src/modules/payments/safety/verify-provider-payment";

const binding = {
  bindingId: "binding-1",
  intentId: "intent-1",
  provider: "ing_webpay" as const,
  environment: "uat" as const,
  accountScope: "merchant-main",
  externalOrderId: "ing-order-1",
  providerOrderNumber: "IIQ1",
  amountMinor: 12500,
  currency: "RON" as const,
};
const response = {
  ErrorCode: "0",
  OrderStatus: 2,
  OrderNumber: "IIQ1",
  Amount: 12500,
  depositAmount: 12500,
  currency: "946",
  Pan: "****1234",
  cardholderName: "PRIVATE",
};

function dependencies(overrides: Record<string, unknown> = {}) {
  return {
    binding: { read: jest.fn().mockResolvedValue({ status: "found", binding }) },
    transport: {
      read: jest.fn().mockResolvedValue({
        status: "received",
        requestedExternalOrderId: "ing-order-1",
        response,
      }),
    },
    matcher: createIngWebPayStatusMatcher(),
    evidence: { record: jest.fn().mockResolvedValue({ status: "recorded" }) },
    ...overrides,
  };
}

describe("provider payment verification", () => {
  it("persists exact evidence before reporting verified", async () => {
    const ports = dependencies();
    const verifier = createProviderPaymentVerifier(ports);
    await expect(verifier.verify("binding-1")).resolves.toEqual({ status: "verified" });
    expect(ports.transport.read).toHaveBeenCalledWith({
      externalOrderId: "ing-order-1",
      environment: "uat",
      accountScope: "merchant-main",
    });
    expect(ports.transport.read).toHaveBeenCalledTimes(1);
    expect(ports.evidence.record).toHaveBeenCalledWith({
      bindingId: "binding-1",
      intentId: "intent-1",
      provider: "ing_webpay",
      environment: "uat",
      accountScope: "merchant-main",
      externalOrderId: "ing-order-1",
      providerOrderNumber: "IIQ1",
      providerStatus: 2,
      amountMinor: 12500,
      depositedAmountMinor: 12500,
      currency: "RON",
    });
    expect(ports.evidence.record).toHaveBeenCalledTimes(1);
  });

  it("rejects a different merchant order without minting evidence", async () => {
    const ports = dependencies({
      transport: {
        read: jest.fn().mockResolvedValue({
          status: "received",
          requestedExternalOrderId: "ing-order-1",
          response: { ...response, OrderNumber: "OTHER" },
        }),
      },
    });
    const verifier = createProviderPaymentVerifier(ports);
    await expect(verifier.verify("binding-1")).resolves.toEqual({ status: "review_required" });
    expect(ports.evidence.record).not.toHaveBeenCalled();
  });

  it("rejects a response fetched for another external order", async () => {
    const ports = dependencies({
      transport: {
        read: jest.fn().mockResolvedValue({
          status: "received",
          requestedExternalOrderId: "ing-order-other",
          response,
        }),
      },
    });
    const verifier = createProviderPaymentVerifier(ports);
    await expect(verifier.verify("binding-1")).resolves.toEqual({ status: "review_required" });
    expect(ports.evidence.record).not.toHaveBeenCalled();
  });

  it("does not report verified when evidence persistence is ambiguous", async () => {
    const ports = dependencies({
      evidence: { record: jest.fn().mockResolvedValue({ status: "outcome_unknown" }) },
    });
    const verifier = createProviderPaymentVerifier(ports);
    await expect(verifier.verify("binding-1")).resolves.toEqual({ status: "outcome_unknown" });
  });

  it("does not record a pending provider status", async () => {
    const ports = dependencies({
      transport: {
        read: jest.fn().mockResolvedValue({
          status: "received",
          requestedExternalOrderId: "ing-order-1",
          response: { ...response, OrderStatus: 1, depositAmount: 0 },
        }),
      },
    });
    const verifier = createProviderPaymentVerifier(ports);
    await expect(verifier.verify("binding-1")).resolves.toEqual({ status: "pending" });
    expect(ports.evidence.record).not.toHaveBeenCalled();
  });

  it("requires the deposited amount to equal the bound obligation", async () => {
    const ports = dependencies({
      transport: {
        read: jest.fn().mockResolvedValue({
          status: "received",
          requestedExternalOrderId: "ing-order-1",
          response: { ...response, depositAmount: 12499 },
        }),
      },
    });
    const verifier = createProviderPaymentVerifier(ports);
    await expect(verifier.verify("binding-1")).resolves.toEqual({ status: "review_required" });
    expect(ports.evidence.record).not.toHaveBeenCalled();
  });

  it("permits exact evidence replay after a fresh authenticated status read", async () => {
    const ports = dependencies({
      evidence: { record: jest.fn().mockResolvedValue({ status: "replayed" }) },
    });
    const verifier = createProviderPaymentVerifier(ports);
    await expect(verifier.verify("binding-1")).resolves.toEqual({ status: "verified" });
    expect(ports.transport.read).toHaveBeenCalledTimes(1);
  });

  it("never requests provider status for an absent binding", async () => {
    const ports = dependencies({
      binding: { read: jest.fn().mockResolvedValue({ status: "missing" }) },
    });
    const verifier = createProviderPaymentVerifier(ports);
    await expect(verifier.verify("binding-1")).resolves.toEqual({ status: "outcome_unknown" });
    expect(ports.transport.read).not.toHaveBeenCalled();
  });

  it("rejects caller-supplied payment claims before accessing storage", async () => {
    const ports = dependencies();
    const verifier = createProviderPaymentVerifier(ports);
    await expect(verifier.verify({ bindingId: "binding-1", paid: true })).resolves.toEqual({
      status: "invalid_request",
    });
    expect(ports.binding.read).not.toHaveBeenCalled();
  });
});

describe("authenticated EUR payment verification", () => {
  it("records EUR 978 as EUR rather than rejecting or rewriting currency", async () => {
    const ports = dependencies({
      binding: { read: jest.fn().mockResolvedValue({ status: "found", binding: { ...binding, currency: "EUR" } }) },
      transport: { read: jest.fn().mockResolvedValue({
        status: "received", requestedExternalOrderId: binding.externalOrderId,
        response: { ...response, currency: "978" },
      }) },
    });
    await expect(createProviderPaymentVerifier(ports).verify(binding.bindingId))
      .resolves.toEqual({ status: "verified" });
    expect(ports.evidence.record).toHaveBeenCalledWith(expect.objectContaining({ currency: "EUR" }));
  });
  it("refuses to persist a EUR binding with conflicting RON bank evidence", async () => {
    const ports = dependencies({
      binding: { read: jest.fn().mockResolvedValue({ status: "found", binding: { ...binding, currency: "EUR" } }) },
    });
    await expect(createProviderPaymentVerifier(ports).verify(binding.bindingId))
      .resolves.toEqual({ status: "review_required" });
    expect(ports.evidence.record).not.toHaveBeenCalled();
  });
});

describe("durable payment registration recovery",()=>{
  const scope={attemptId:"attempt-1",accountScope:binding.accountScope};
  function setup(){
    const row:PaymentRecoveryAttempt={...scope,revision:1,binding:{...binding},previouslyVerified:false};
    return {authorize:jest.fn(async()=>true),readAttempt:jest.fn(async()=>row),
      bindRecovered:jest.fn(async()=>"bound" as const),verification:dependencies(),
      recordObservation:jest.fn(async()=>"recorded" as "recorded"|"outcome_unknown")};
  }
  it("restores a durable binding and verifies it before committed recovery",async()=>{
    const f=setup();
    expect(await reconcilePaymentRegistration(scope,f)).toEqual({status:"verified"});
    expect(f.recordObservation).toHaveBeenCalledWith({...scope,expectedRevision:1,status:"verified",contradiction:false});
    expect(f.verification.transport.read).toHaveBeenCalledTimes(1);
  });
  it("requires review if no provider receipt was durably captured",async()=>{
    const f=setup();f.readAttempt.mockResolvedValueOnce({...await f.readAttempt(),binding:null});
    expect(await reconcilePaymentRegistration(scope,f)).toEqual({status:"manual_review_required"});
    expect(f.bindRecovered).not.toHaveBeenCalled();expect(f.verification.transport.read).not.toHaveBeenCalled();
  });
  it("denies unauthorized and mismatched recovered bindings",async()=>{
    const f=setup();f.authorize.mockResolvedValueOnce(false);
    expect(await reconcilePaymentRegistration(scope,f)).toEqual({status:"not_authorized"});expect(f.readAttempt).not.toHaveBeenCalled();
    f.verification.binding.read.mockResolvedValueOnce({status:"found",binding:{...binding,amountMinor:1}});
    expect(await reconcilePaymentRegistration(scope,f)).toEqual({status:"outcome_unknown"});expect(f.verification.transport.read).not.toHaveBeenCalled();
  });
  it("records contradictions without downgrading previously verified evidence",async()=>{
    const f=setup();f.readAttempt.mockResolvedValueOnce({...await f.readAttempt(),previouslyVerified:true});
    f.verification.transport.read.mockResolvedValueOnce({status:"received",requestedExternalOrderId:binding.externalOrderId,response:{...response,OrderStatus:1,depositAmount:0}});
    expect(await reconcilePaymentRegistration(scope,f)).toEqual({status:"review_required"});
    expect(f.recordObservation).toHaveBeenCalledWith({...scope,expectedRevision:1,status:"review_required",contradiction:true});
  });
  it("does not claim recovery when observation commit is unknown",async()=>{
    const f=setup();f.recordObservation.mockResolvedValueOnce("outcome_unknown");
    expect(await reconcilePaymentRegistration(scope,f)).toEqual({status:"outcome_unknown"});
  });
});

 describe("verified evidence scope",()=>{
  it("passes exact live merchant identity to the durable writer",async()=>{
    const scoped={...binding,environment:"live" as const,accountScope:"merchant-secondary"};
    const ports=dependencies({binding:{read:jest.fn().mockResolvedValue({status:"found",binding:scoped})}});
    expect(await createProviderPaymentVerifier(ports).verify(binding.bindingId)).toEqual({status:"verified"});
    expect(ports.evidence.record).toHaveBeenCalledWith(expect.objectContaining({provider:"ing_webpay",environment:"live",accountScope:"merchant-secondary"}));
  });
  it("rejects accessor and proxy binding evidence without invoking traps or transport",async()=>{
    const getter=jest.fn(()=>binding.accountScope);
    const malformed=Object.defineProperty({...binding},"accountScope",{get:getter,enumerable:true});
    const trap=jest.fn(()=>binding.accountScope);
    const proxied=new Proxy(binding,{get:trap});
    for(const raw of [malformed,proxied]){
      const ports=dependencies({binding:{read:jest.fn().mockResolvedValue({status:"found",binding:raw})}});
      expect(await createProviderPaymentVerifier(ports).verify(binding.bindingId)).toEqual({status:"outcome_unknown"});
      expect(ports.transport.read).not.toHaveBeenCalled();expect(ports.evidence.record).not.toHaveBeenCalled();
    }
    expect(getter).not.toHaveBeenCalled();expect(trap).not.toHaveBeenCalled();
  });
});

it("rejects all malformed binding fields before provider I/O",async()=>{
  const p=dependencies();
  for(const value of [null,[],Object.create(binding),new Proxy(binding,{}),...[
    {bindingId:"foreign"},{intentId:""},{provider:"other"},{environment:"other"},{accountScope:"bad scope"},{externalOrderId:"bad order"},{providerOrderNumber:12},{providerOrderNumber:"bad order"},{amountMinor:0},{amountMinor:1.5},{currency:"USD"}
  ].map(patch=>({...binding,...patch}))]){
    p.binding.read.mockResolvedValueOnce({status:"found",binding:value});
    expect(await createProviderPaymentVerifier(p).verify(binding.bindingId)).toEqual({status:"outcome_unknown"});
  }
  expect(p.transport.read).not.toHaveBeenCalled();expect(p.evidence.record).not.toHaveBeenCalled();
});
it("rejects every independently inconsistent successful matcher result",async()=>{
  const observation={provider:binding.provider,requestedExternalOrderId:binding.externalOrderId,providerOrderNumber:binding.providerOrderNumber,providerStatus:2,amountMinor:binding.amountMinor,depositedAmountMinor:binding.amountMinor,currency:binding.currency};
  const p=dependencies();const match=jest.spyOn(p.matcher,"match");
  for(const patch of [{provider:"other"},{requestedExternalOrderId:"other"},{providerOrderNumber:"other"},{providerStatus:1},{amountMinor:1},{depositedAmountMinor:1},{currency:"EUR"}]){
    (match as jest.Mock).mockReturnValueOnce({status:"matched_success",observation:{...observation,...patch}});
    expect(await createProviderPaymentVerifier(p).verify(binding.bindingId)).toEqual({status:"review_required"});
  }
  (match as jest.Mock).mockReturnValueOnce({status:"not_paid"});
  expect(await createProviderPaymentVerifier(p).verify(binding.bindingId)).toEqual({status:"not_paid"});
  (match as jest.Mock).mockReturnValueOnce({status:"outcome_unknown"});
  expect(await createProviderPaymentVerifier(p).verify(binding.bindingId)).toEqual({status:"outcome_unknown"});
  p.transport.read.mockResolvedValueOnce({status:"outcome_unknown"});
  expect(await createProviderPaymentVerifier(p).verify(binding.bindingId)).toEqual({status:"outcome_unknown"});
  p.transport.read.mockRejectedValueOnce(Error("offline"));
  expect(await createProviderPaymentVerifier(p).verify(binding.bindingId)).toEqual({status:"outcome_unknown"});
  expect(p.evidence.record).not.toHaveBeenCalled();
});
it("blocks malformed recovery scope, attempt and uncommitted binding before bank access",async()=>{
  const scope={attemptId:"attempt-1",accountScope:binding.accountScope},row={...scope,revision:1,binding,previouslyVerified:false};
  const p={authorize:jest.fn(async()=>true),readAttempt:jest.fn(async()=>row),bindRecovered:jest.fn(async()=>"bound" as const),verification:dependencies(),recordObservation:jest.fn(async()=>"recorded" as const)};
  for(const patch of [{attemptId:""},{accountScope:"bad scope"}])
    expect(await reconcilePaymentRegistration({...scope,...patch},p)).toEqual({status:"not_authorized"});
  expect(p.authorize).not.toHaveBeenCalled();
  for(const value of [null,{...row,attemptId:"other"},{...row,accountScope:"other"},{...row,revision:0},{...row,revision:1.5},{...row,previouslyVerified:"true"},{...row,binding:{...binding,bindingId:""}},{...row,binding:{...binding,accountScope:"other"}}]){
    (p.readAttempt as jest.Mock).mockResolvedValueOnce(value);
    expect(await reconcilePaymentRegistration(scope,p)).toEqual({status:"outcome_unknown"});
  }
  (p.bindRecovered as jest.Mock).mockResolvedValueOnce("outcome_unknown");
  expect(await reconcilePaymentRegistration(scope,p)).toEqual({status:"outcome_unknown"});
  expect(p.verification.transport.read).not.toHaveBeenCalled();
  expect(p.recordObservation).not.toHaveBeenCalled();
  p.readAttempt.mockRejectedValueOnce(Error("offline"));
  expect(await reconcilePaymentRegistration(scope,p)).toEqual({status:"outcome_unknown"});
});

it("checks malformed binding descriptors without relying on a subsequent matcher rejection",async()=>{
  const p=dependencies();
  for(const raw of [false,123,"binding",Object.defineProperty({...binding},"accountScope",{enumerable:false}),{...binding,[Symbol("extra")]:true}]){
    p.binding.read.mockResolvedValueOnce({status:"found",binding:raw});
    expect(await createProviderPaymentVerifier(p).verify(binding.bindingId)).toEqual({status:"outcome_unknown"});
  }
  expect(p.transport.read).not.toHaveBeenCalled();
  const scoped=Object.assign(Object.create(null),binding);
  p.binding.read.mockResolvedValueOnce({status:"found",binding:scoped});
  expect(await createProviderPaymentVerifier(p).verify(binding.bindingId)).toEqual({status:"verified"});
});
it("preserves verified evidence independently for every contradictory recovery outcome",async()=>{
  const scope={attemptId:"attempt-1",accountScope:binding.accountScope};
  for(const status of ["pending","not_paid","mismatch","outcome_unknown"] as const){
    const row:PaymentRecoveryAttempt={...scope,revision:2,binding,previouslyVerified:true};
    const p={authorize:jest.fn(async()=>true),readAttempt:jest.fn(async()=>row),bindRecovered:jest.fn(async()=>"bound" as const),verification:dependencies(),recordObservation:jest.fn(async()=>"recorded" as const)};
    jest.spyOn(p.verification.matcher,"match").mockReturnValue({status} as ReturnType<typeof p.verification.matcher.match>);
    const contradiction=status!=="outcome_unknown";
    const expectedStatus=contradiction?"review_required":"outcome_unknown";
    expect(await reconcilePaymentRegistration(scope,p)).toEqual({status:expectedStatus});
    expect(p.recordObservation).toHaveBeenCalledWith({...scope,expectedRevision:2,status:expectedStatus,contradiction});
  }
  const row:PaymentRecoveryAttempt={...scope,revision:2,binding:null,previouslyVerified:true};
  const p={authorize:jest.fn(async()=>true),readAttempt:jest.fn(async()=>row),bindRecovered:jest.fn(async()=>"bound" as const),verification:dependencies(),recordObservation:jest.fn(async()=>"replayed" as const)};
  expect(await reconcilePaymentRegistration(scope,p)).toEqual({status:"review_required"});
  expect(p.recordObservation).toHaveBeenCalledWith({...scope,expectedRevision:2,status:"review_required",contradiction:true});
  expect(p.verification.transport.read).not.toHaveBeenCalled();
});
