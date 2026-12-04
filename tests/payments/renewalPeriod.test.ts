import {
  renewalPeriodFingerprint, reserveRecurringPeriod, type RenewalPeriod, type RenewalPeriodStore,
} from "../../src/modules/payments/safety/renewalPeriod";

const commitment: RenewalPeriod = {
  accountScope: "merchant:one", subscriptionId: "subscription-1",
  periodStart: "2026-11-01", periodEnd: "2026-12-01",
  amountMinor: 12100, currency: "RON", consentVersion: "consent-1",
};

describe("subscription renewal exactly-one reservation", () => {
  it("hashes the immutable billing-period commitment deterministically", () => {
    expect(renewalPeriodFingerprint(commitment)).toHaveLength(64);
    expect(renewalPeriodFingerprint(commitment)).toBe(renewalPeriodFingerprint({ ...commitment }));
    expect(renewalPeriodFingerprint({ ...commitment, amountMinor: 12101 })).not.toBe(renewalPeriodFingerprint(commitment));
    expect(renewalPeriodFingerprint({ ...commitment, consentVersion: "consent-2" })).not.toBe(renewalPeriodFingerprint(commitment));
  });
  it("allows only the first atomic claimant to execute a bank debit", async () => {
    let current: { reservationId: string; fingerprint: string; status: "reserved" } | null = null;
    const store: RenewalPeriodStore = {
      claim: jest.fn(async input => {
        if (current !== null) return { kind: "existing" as const, reservation: current };
        current = { reservationId: "reserved-1", fingerprint: input.fingerprint, status: "reserved" };
        return { kind: "claimed" as const, reservation: current };
      }),
      markUnknown: jest.fn(async () => {}),
    };
    const [a, b] = await Promise.all([
      reserveRecurringPeriod(store, commitment), reserveRecurringPeriod(store, commitment),
    ]);
    expect([a.kind, b.kind].sort()).toEqual(["claimed", "existing"]);
  });
  it("never reuses a period reservation after a price change", async () => {
    const fingerprint = renewalPeriodFingerprint(commitment);
    const markUnknown = jest.fn(async () => {});
    const store: RenewalPeriodStore = {
      claim: async () => ({
        kind: "existing" as const,
        reservation: { reservationId: "reservation-1", fingerprint, status: "reserved" as const },
      }),
      markUnknown,
    };
    expect(await reserveRecurringPeriod(store, { ...commitment, amountMinor: 100 }))
      .toEqual({ kind: "manual_review" });
    expect(markUnknown).toHaveBeenCalledWith("reservation-1", "renewal_economic_commitment_mismatch");
  });
  it("does not authorize charges for already settled or manually reviewed periods", async () => {
    const store: RenewalPeriodStore = {
      claim: async input => ({
        kind: "existing" as const,
        reservation: { reservationId: "reservation-1", fingerprint: input.fingerprint, status: "settled" as const },
      }),
      markUnknown: async () => {},
    };
    expect(await reserveRecurringPeriod(store, commitment))
      .toEqual({ kind: "existing", reservationId: "reservation-1", status: "settled" });
  });
  it("rejects invalid dates, incomplete consent and non-integer amounts", async () => {
    const stub = { claim: jest.fn(), markUnknown: jest.fn() };
    await expect(reserveRecurringPeriod(stub, { ...commitment, periodEnd: "2026-11-01" })).rejects.toThrow();
    await expect(reserveRecurringPeriod(stub, { ...commitment, consentVersion: "" })).rejects.toThrow();
    await expect(reserveRecurringPeriod(stub, { ...commitment, amountMinor: 0.1 })).rejects.toThrow();
    expect(stub.claim).not.toHaveBeenCalled();
  });
});

it("does not authorize a debit for an unknown claim outcome", async () => {
  const store: RenewalPeriodStore = {
    claim: async input => ({ kind: "unknown" as "claimed",
      reservation: { reservationId: "r1", fingerprint: input.fingerprint, status: "reserved" } }),
    markUnknown: jest.fn(async () => {}),
  };
  expect(await reserveRecurringPeriod(store, commitment)).toEqual({ kind: "manual_review" });
});

it("rejects each invalid period field before claim",async()=>{
  const store={claim:jest.fn(),markUnknown:jest.fn()};
  for(const patch of [{accountScope:""},{subscriptionId:"bad id"},{consentVersion:""},{amountMinor:0},{currency:"USD" as "RON"},{periodStart:"bad"},{periodEnd:"bad"},{periodStart:"2026-99-99"},{periodEnd:"2026-99-99"},{periodStart:"2026-02-30"},{periodEnd:"2026-11-31"}]){
    await expect(reserveRecurringPeriod(store,{...commitment,...patch})).rejects.toThrow();
  }
  expect(store.claim).not.toHaveBeenCalled();
});
it("does not accept malformed or nonreserved newly claimed renewal records",async()=>{
  const fingerprint=renewalPeriodFingerprint(commitment);
  const base={reservationId:"r1",fingerprint,status:"reserved" as const};
  const store={claim:jest.fn(),markUnknown:jest.fn(async()=>{})};
  store.claim.mockResolvedValueOnce({kind:"ineligible",reason:"revoked"});
  expect(await reserveRecurringPeriod(store,commitment)).toEqual({kind:"ineligible",reason:"revoked"});
  for(const rec of [null,{...base,reservationId:""},{...base,reservationId:123},{...base,status:"unknown"}]){
    store.claim.mockResolvedValueOnce({kind:"claimed",reservation:rec});
    expect(await reserveRecurringPeriod(store,commitment)).toEqual({kind:"manual_review"});
  }
  store.claim.mockResolvedValueOnce({kind:"claimed",reservation:{...base,status:"settled"}});
  expect(await reserveRecurringPeriod(store,commitment)).toEqual({kind:"manual_review"});
  expect(store.markUnknown).toHaveBeenCalledWith("r1","invalid_new_renewal_claim_state");
});


it("rejects an invalid reservation identifier even when the fingerprint matches exactly",async()=>{
  const fingerprint=renewalPeriodFingerprint(commitment);
  const markUnknown=jest.fn(async()=>{});
  const store:RenewalPeriodStore={claim:async()=>({kind:"claimed",reservation:{reservationId:"invalid id",fingerprint,status:"reserved"}}),markUnknown};
  expect(await reserveRecurringPeriod(store,commitment)).toEqual({kind:"manual_review"});
  expect(markUnknown).not.toHaveBeenCalled();
});
it("rejects independently malformed date inputs with the commitment error rather than a calendar exception",async()=>{
  const store={claim:jest.fn(),markUnknown:jest.fn()};
  for(const patch of [{periodStart:"2026/11/01"},{periodEnd:"2026-12-1"},{periodStart:"2026-99-99"},{periodEnd:"2026-99-99"}]){
    await expect(reserveRecurringPeriod(store,{...commitment,...patch})).rejects.toThrow("Invalid renewal-period commitment");
  }
  expect(store.claim).not.toHaveBeenCalled();
});
