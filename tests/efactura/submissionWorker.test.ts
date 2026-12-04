import { runFiscalSubmissionBatch, type FiscalSubmissionJobStore } from "../../src/modules/efactura/submissionWorker";
const job={jobId:"job-1",issuerCui:"12345674",submissionId:"submission-1",state:"prepared" as const};
function fixture() {
  const store:FiscalSubmissionJobStore={
    claimPrepared:jest.fn(async()=>[job]),
    authorizedToDispatch:jest.fn(async()=>true),
    requireReview:jest.fn(async()=>{}),
  };
  const handler={process:jest.fn(async()=> "accepted" as const)};
  return {enabled:true,store,handler,now:new Date("2026-11-23T11:00:00Z"),workerId:"worker-1"};
}
describe("ANAF leased fiscal submission worker",()=>{
  it("claims and handles only prepared jobs through a caller-controlled write-ahead handler",async()=>{
    const f=fixture();
    expect(await runFiscalSubmissionBatch(f)).toEqual({claimed:1,processed:1,reviewRequired:0});
    expect(f.store.authorizedToDispatch).toHaveBeenCalledWith(job.jobId,expect.stringContaining("worker-1:"));
    expect(f.handler.process).toHaveBeenCalledTimes(1);
  });
  it("defaults to no actions unless explicitly enabled",async()=>{
    const f=fixture();
    expect(await runFiscalSubmissionBatch({...f,enabled:false})).toEqual({claimed:0,processed:0,reviewRequired:0});
    expect(f.store.claimPrepared).not.toHaveBeenCalled();
  });
  it("does not execute a stale lease or overlapping provider submission",async()=>{
    const f=fixture();
    (f.store.authorizedToDispatch as jest.Mock).mockResolvedValueOnce(false);
    expect(await runFiscalSubmissionBatch(f)).toEqual({claimed:1,processed:0,reviewRequired:1});
    expect(f.handler.process).not.toHaveBeenCalled();
  });
  it("escalates all uncertain POST results; never retries them",async()=>{
    const f=fixture();
    f.handler.process.mockRejectedValueOnce(new Error("connection closed"));
    expect(await runFiscalSubmissionBatch(f)).toEqual({claimed:1,processed:0,reviewRequired:1});
    expect(f.handler.process).toHaveBeenCalledTimes(1);
    expect(f.store.requireReview).toHaveBeenCalledTimes(1);
  });
  it("rejects non-PREPARED and duplicated rows before dispatch",async()=>{
    const f=fixture();
    (f.store.claimPrepared as jest.Mock).mockResolvedValueOnce([{...job,state:"call_started"}]);
    await expect(runFiscalSubmissionBatch(f)).rejects.toThrow();
    expect(f.handler.process).not.toHaveBeenCalled();
  });
});

it("rejects a malformed later claim before dispatching any job",async()=>{
  const f=fixture();(f.store.claimPrepared as jest.Mock).mockResolvedValueOnce([job,{...job,jobId:"job-2"}]);
  await expect(runFiscalSubmissionBatch(f)).rejects.toThrow(/duplicate/);
  expect(f.handler.process).not.toHaveBeenCalled();
});
it("requires a literal authorization confirmation and freezes claimed identity",async()=>{
  const f=fixture();(f.store.authorizedToDispatch as jest.Mock).mockResolvedValueOnce("true");
  expect((await runFiscalSubmissionBatch(f)).reviewRequired).toBe(1);
  expect(f.handler.process).not.toHaveBeenCalled();
  const mutable={...job};(f.store.claimPrepared as jest.Mock).mockResolvedValueOnce([mutable]);
  (f.store.authorizedToDispatch as jest.Mock).mockImplementationOnce(async()=>{mutable.issuerCui="999999";return true;});
  await runFiscalSubmissionBatch(f);
  expect(f.handler.process).toHaveBeenCalledWith(expect.objectContaining({issuerCui:job.issuerCui}),expect.any(String));
});

it("rejects each invalid option before acquiring jobs",async()=>{
  const f=fixture();
  for(const patch of [{batchSize:0},{batchSize:101},{batchSize:1.5},{leaseMs:999},{leaseMs:3600001},{leaseMs:1.5},{workerId:"bad id"},{workerId:1},{now:"invalid"},{now:new Date(NaN)}]){
    await expect(runFiscalSubmissionBatch({...f,...patch} as Parameters<typeof runFiscalSubmissionBatch>[0])).rejects.toThrow();
  }
  expect(f.store.claimPrepared).not.toHaveBeenCalled();
});
it("rejects malformed job lists and individual identities before dispatch",async()=>{
  const f=fixture();
  for(const rows of [null,Array(21).fill(job),[null],[{...job,jobId:1}],[{...job,submissionId:1}],[{...job,issuerCui:1}],[{...job,jobId:"bad id"}],[{...job,submissionId:"bad id"}],[{...job,issuerCui:"bad"}],[job,{...job,submissionId:"other"}]]){
    (f.store.claimPrepared as jest.Mock).mockResolvedValueOnce(rows);
    await expect(runFiscalSubmissionBatch(f)).rejects.toThrow();
  }
  expect(f.handler.process).not.toHaveBeenCalled();
});
it("counts confirmed rejection and replay separately from unverified outcomes",async()=>{
  for(const outcome of ["already_recorded","verified_rejection","manual_review","unknown"]){
    const f=fixture();(f.handler.process as jest.Mock).mockResolvedValueOnce(outcome);
    const processed=outcome==="already_recorded"||outcome==="verified_rejection"?1:0;
    expect(await runFiscalSubmissionBatch(f)).toEqual({claimed:1,processed,reviewRequired:1-processed});
    expect(f.store.requireReview).toHaveBeenCalledTimes(1-processed);
  }
  const f=fixture();f.handler.process.mockRejectedValueOnce(Error("offline"));
  (f.store.requireReview as jest.Mock).mockRejectedValueOnce(Error("ledger unavailable"));
  expect(await runFiscalSubmissionBatch(f)).toEqual({claimed:1,processed:0,reviewRequired:1});
});


it("rejects oversized batches of distinct valid fiscal jobs before authorization",async()=>{
  const f=fixture();
  (f.store.claimPrepared as jest.Mock).mockResolvedValueOnce([job,{...job,jobId:"job-2",submissionId:"submission-2"}]);
  await expect(runFiscalSubmissionBatch({...f,batchSize:1})).rejects.toThrow("Fiscal worker returned invalid claims");
  expect(f.store.authorizedToDispatch).not.toHaveBeenCalled();expect(f.handler.process).not.toHaveBeenCalled();
});
