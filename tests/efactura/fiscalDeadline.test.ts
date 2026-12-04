import {calculateFiscalDueDate} from "../../src/modules/efactura/fiscalDeadline";
describe("fiscal deadline policy",()=>{
  it("uses an explicit calendar-day policy across year boundary",()=>{
    expect(calculateFiscalDueDate({issueDate:"2026-12-29",days:5,basis:"calendar"})).toBe("2027-01-03");
  });
  it("skips weekends and explicitly supplied holidays",()=>{
    expect(calculateFiscalDueDate({issueDate:"2026-11-27",days:2,basis:"business",holidays:["2026-11-30","2026-12-01"]})).toBe("2026-12-03");
  });
  it("requires a holiday calendar for business-day calculations",()=>{
    expect(()=>calculateFiscalDueDate({issueDate:"2026-11-24",days:5,basis:"business"})).toThrow(/holiday/);
  });
  it("rejects invalid calendar dates and policies",()=>{
    expect(()=>calculateFiscalDueDate({issueDate:"2026-02-30",days:5,basis:"calendar"})).toThrow();
    expect(()=>calculateFiscalDueDate({issueDate:"2026-11-24",days:0,basis:"calendar"})).toThrow();
  });
});

it("enforces independent deadline policy and date boundaries",()=>{
  const valid={issueDate:"2026-11-24",days:1,basis:"calendar" as const};
  for(const patch of [{issueDate:null},{issueDate:"2026-1-01"},{issueDate:"1999-12-31"},{issueDate:"2026-13-01"},{days:1.5},{days:367},{basis:"other"},{holidays:"invalid"},{holidays:Array(3661).fill("2026-11-24")}])
    expect(()=>calculateFiscalDueDate({...valid,...patch} as unknown as Parameters<typeof calculateFiscalDueDate>[0])).toThrow();
  expect(calculateFiscalDueDate({...valid,issueDate:"2000-01-01"})).toBe("2000-01-02");
  expect(calculateFiscalDueDate({...valid,issueDate:"2024-01-01",days:366})).toBe("2025-01-01");
  expect(()=>calculateFiscalDueDate({...valid,issueDate:"9999-12-31"})).toThrow();
  expect(calculateFiscalDueDate({...valid,issueDate:"2026-11-27",holidays:["2026-11-28"]})).toBe("2026-11-28");
});

it("rejects coercible non-string issue dates without invoking conversion",()=>{
  const toString=jest.fn(()=>"2026-11-24");
  const value={toString};
  expect(()=>calculateFiscalDueDate({issueDate:value as unknown as string,days:1,basis:"calendar"})).toThrow("Invalid fiscal calendar date");
  expect(toString).not.toHaveBeenCalled();
});

it("rejects coercible non-string holiday entries without invoking conversion",()=>{
  const toString=jest.fn(()=>"2026-11-24");
  const value={toString};
  expect(()=>calculateFiscalDueDate({issueDate:"2026-11-23",days:1,basis:"business",holidays:[value as unknown as string]})).toThrow("Invalid fiscal calendar date");
  expect(toString).not.toHaveBeenCalled();
});
