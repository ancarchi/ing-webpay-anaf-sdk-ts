import { reapExpiredFiscalAttempts, type FiscalAttemptReaperStore } from "../../src/modules/efactura/fiscalAttemptReaper";

describe("ANAF crashed-attempt reaper", () => {
  it("never treats an expired outbound POST as definitely not sent", async () => {
    const store: FiscalAttemptReaperStore = {
      listExpired: async () => [
        { attemptId: "a1", state: "prepared", riskAuthorized: false },
        { attemptId: "a2", state: "prepared", riskAuthorized: true },
        { attemptId: "a3", state: "call_started", riskAuthorized: false },
        { attemptId: "a4", state: "call_started", riskAuthorized: true },
      ],
      transition: jest.fn(async () => true),
    };
    const out = await reapExpiredFiscalAttempts(store, { now: new Date("2026-11-23T12:00:00Z") });
    expect(out).toEqual({ inspected: 4, transitioned: 4, unchanged: 0 });
    const outcomes = (store.transition as jest.Mock).mock.calls.map(call => call[0].next);
    expect(outcomes).toEqual(["not_sent", "needs_operator", "uncertain", "uncertain"]);
  });
  it("leaves a raced state unchanged rather than overwriting it", async () => {
    const store: FiscalAttemptReaperStore = {
      listExpired: async () => [{ attemptId: "a", state: "call_started", riskAuthorized: false }],
      transition: async () => false,
    };
    expect(await reapExpiredFiscalAttempts(store, { now: new Date() }))
      .toEqual({ inspected: 1, transitioned: 0, unchanged: 1 });
  });
  it("rejects oversized batches without mutating attempts", async () => {
    const transition = jest.fn();
    const store: FiscalAttemptReaperStore = {
      listExpired: async () => Array(2).fill({ attemptId: "a", state: "prepared", riskAuthorized: false }),
      transition,
    };
    await expect(reapExpiredFiscalAttempts(store, { now: new Date(), limit: 1 })).rejects.toThrow();
    expect(transition).not.toHaveBeenCalled();
  });
});

describe("Python backport: entire reaper batch is validated before any write",()=>{
  const now=new Date("2026-11-23T12:00:00Z");
  const valid={attemptId:"a1",state:"prepared" as const,riskAuthorized:false};
  it("rejects malformed, duplicate, sparse and accessor rows before any transition",async()=>{
    const getter=jest.fn(()=>true);
    const accessor=Object.defineProperty({...valid,attemptId:"a2"},"riskAuthorized",{enumerable:true,get:getter});
    for(const rows of [[valid,{...valid,attemptId:1}],[valid,{...valid,attemptId:"a2\n"}],[valid,{...valid}],[valid,{...valid,attemptId:"a2",state:"other"}],[valid,accessor],[valid,,{...valid,attemptId:"a2"}],{length:0}]){
      const transition=jest.fn(async()=>true);
      const store:FiscalAttemptReaperStore={listExpired:async()=>rows as unknown as Awaited<ReturnType<FiscalAttemptReaperStore["listExpired"]>>,transition};
      await expect(reapExpiredFiscalAttempts(store,{now})).rejects.toThrow();
      expect(transition).not.toHaveBeenCalled();
    }
    expect(getter).not.toHaveBeenCalled();
  });
  it("uses the prevalidated batch even when its source is changed during the first CAS",async()=>{
    const second={attemptId:"a2",state:"call_started" as const,riskAuthorized:false};
    const rows=[{...valid},second];
    const transition=jest.fn(async (request:Parameters<FiscalAttemptReaperStore["transition"]>[0])=>{
      if(request.attemptId==="a1"){second.attemptId="foreign";second.riskAuthorized=true;rows.splice(1);}
      return request.attemptId==="a1";
    });
    const store:FiscalAttemptReaperStore={listExpired:async()=>rows,transition};
    expect(await reapExpiredFiscalAttempts(store,{now})).toEqual({inspected:2,transitioned:1,unchanged:1});
    expect(transition).toHaveBeenNthCalledWith(2,{attemptId:"a2",expectedState:"call_started",riskAuthorized:false,next:"uncertain",reason:"expired_without_confirmed_provider_outcome"});
  });
  it("only counts literal boolean confirmation and refuses invalid dates before reading",async()=>{
    const listExpired=jest.fn(async()=>[valid]);
    const transition=jest.fn(async()=>"true" as unknown as boolean);
    const store:FiscalAttemptReaperStore={listExpired,transition};
    await expect(reapExpiredFiscalAttempts(store,{now:new Date(NaN)})).rejects.toThrow();
    expect(listExpired).not.toHaveBeenCalled();
    expect(await reapExpiredFiscalAttempts(store,{now})).toEqual({inspected:1,transitioned:0,unchanged:1});
    expect(listExpired).toHaveBeenCalledWith(100,now);
    expect(listExpired.mock.calls).toHaveLength(1);
  });
});


describe("Independent expired attempt batch admission",()=>{
  const now=new Date("2026-11-23T12:00:00Z");
  const valid={attemptId:"a1",state:"prepared" as const,riskAuthorized:false};
  it("rejects an oversized batch of distinct otherwise-valid attempts before any transition",async()=>{
    const transition=jest.fn(async()=>true);
    const store:FiscalAttemptReaperStore={listExpired:async()=>[valid,{...valid,attemptId:"a2"}],transition};
    await expect(reapExpiredFiscalAttempts(store,{now,limit:1})).rejects.toThrow("Invalid bounded fiscal reaper batch");
    expect(transition).not.toHaveBeenCalled();
  });
  it("rejects malformed individual rows, descriptors and oversized identities before any transition",async()=>{
    const trap=jest.fn(()=>{throw Error("unexpected trap");});
    const rows=[null,123,Object.assign([],{...valid}),new Proxy(valid,{ownKeys:trap,getOwnPropertyDescriptor:trap}),
      Object.defineProperty({...valid},"state",{enumerable:false}),
      Object.defineProperty({...valid},"riskAuthorized",{enumerable:true,get:trap})];
    const transition=jest.fn(async()=>true);
    for(const raw of rows){
      const store:FiscalAttemptReaperStore={listExpired:async()=>[raw as typeof valid],transition};
      await expect(reapExpiredFiscalAttempts(store,{now})).rejects.toThrow("Invalid expired fiscal attempt");
    }
    await expect(reapExpiredFiscalAttempts({listExpired:async()=>[{...valid,attemptId:"x".repeat(129)}],transition},{now})).rejects.toThrow("Invalid or duplicate expired fiscal attempt");
    expect(trap).not.toHaveBeenCalled();expect(transition).not.toHaveBeenCalled();
  });
  it("accepts a null-prototype ordinary attempt with the exact fenced transition",async()=>{
    const transition=jest.fn(async()=>true);
    const store:FiscalAttemptReaperStore={listExpired:async()=>[Object.assign(Object.create(null),valid)],transition};
    expect(await reapExpiredFiscalAttempts(store,{now})).toEqual({inspected:1,transitioned:1,unchanged:0});
    expect(transition).toHaveBeenCalledWith({attemptId:"a1",expectedState:"prepared",riskAuthorized:false,next:"not_sent",reason:"expired_without_confirmed_provider_outcome"});
  });
});
