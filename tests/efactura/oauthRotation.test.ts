import { rotateRefreshToken, rotateAnafCredentials, VerifiedRefreshRejection, type RefreshTokenRotationStore } from "../../src/modules/efactura/oauthRotation";
const farFuture = new Date("2099-01-01T00:00:00Z");
function fixture() {
  const store: RefreshTokenRotationStore = {
    current: jest.fn(async () => ({ version: 1, state: "current" as const, ciphertext: Buffer.from("sealed-old") })),
    acquire: jest.fn(async () => "acquired" as const),
    persist: jest.fn(async () => true),
    releaseVerifiedFailure: jest.fn(async () => {}),
  };
  const sealer = { seal: jest.fn((v: string) => Buffer.from(v)), open: jest.fn(() => "old-refresh") };
  const exchange = jest.fn(async () => ({ accessToken: "new-access", refreshToken: "new-refresh", expiresAt: farFuture }));
  return { store, sealer, exchange };
}
describe("durable OAuth refresh token rotation", () => {
  it("returns the access token only after encrypted next-version CAS commit", async () => {
    const f = fixture();
    expect(await rotateRefreshToken(f, "worker-1")).toEqual({ kind: "rotated", accessToken: "new-access", expiresAt: farFuture });
    expect(f.sealer.seal).toHaveBeenCalledWith("new-refresh", 2);
    expect(f.store.persist).toHaveBeenCalledTimes(1);
  });
  it("retains unresolved leases after connection loss", async () => {
    const f = fixture();
    f.exchange.mockRejectedValueOnce(new Error("timeout"));
    expect(await rotateRefreshToken(f, "worker-1")).toEqual({ kind: "reauthorization_required" });
    expect(f.store.releaseVerifiedFailure).not.toHaveBeenCalled();
  });
  it("does not return tokens when local persistence fails", async () => {
    const f = fixture();
    f.store.persist = jest.fn(async () => false);
    expect(await rotateRefreshToken(f, "worker-1")).toEqual({ kind: "reauthorization_required" });
  });
  it("releases a lease only after a verified rejection", async () => {
    const f = fixture();
    f.exchange.mockRejectedValueOnce(new VerifiedRefreshRejection());
    expect(await rotateRefreshToken(f, "worker-1")).toEqual({ kind: "verified_rejection" });
    expect(f.store.releaseVerifiedFailure).toHaveBeenCalledTimes(1);
  });
  it("rejects incomplete successful responses without exposing a token", async () => {
    const f = fixture();
    f.exchange.mockResolvedValueOnce({ accessToken: "a", refreshToken: "", expiresAt: farFuture });
    expect(await rotateRefreshToken(f, "worker-1")).toEqual({ kind: "reauthorization_required" });
  });
});

describe("OAuth rotation runtime boundary", () => {
  it.each([0, -1, NaN, Number.MAX_SAFE_INTEGER])("refuses invalid version %s before exchange", async version => {
    const f = fixture();
    f.store.current = async () => ({ version, state: "current", ciphertext: Buffer.from("sealed") });
    expect(await rotateRefreshToken(f, "worker-1")).toEqual({ kind: "reauthorization_required" });
    expect(f.store.acquire).not.toHaveBeenCalled();
    expect(f.exchange).not.toHaveBeenCalled();
  });
  it("requires explicit acquired lease", async () => {
    const f = fixture();
    f.store.acquire = async () => "unknown" as "acquired";
    expect(await rotateRefreshToken(f, "worker-1")).toEqual({ kind: "reauthorization_required" });
    expect(f.exchange).not.toHaveBeenCalled();
  });
  it("does not release access on a truthy nonboolean CAS result", async () => {
    const f = fixture();
    f.store.persist = async () => "true" as unknown as boolean;
    expect(await rotateRefreshToken(f, "worker-1")).toEqual({ kind: "reauthorization_required" });
  });
  it("refuses malformed token pairs from injected adapters", async () => {
    const f = fixture();
    f.exchange.mockResolvedValueOnce({ accessToken: "a b", refreshToken: "r", expiresAt: farFuture });
    expect(await rotateRefreshToken(f, "worker-1")).toEqual({ kind: "reauthorization_required" });
    expect(f.store.persist).not.toHaveBeenCalled();
  });
});

it("never releases a refresh lease on an exception raised by local decryption", async () => {
  const f=fixture();
  f.sealer.open.mockImplementationOnce(()=>{throw new VerifiedRefreshRejection();});
  expect(await rotateRefreshToken(f,"worker-1")).toEqual({kind:"reauthorization_required"});
  expect(f.exchange).not.toHaveBeenCalled();
  expect(f.store.releaseVerifiedFailure).not.toHaveBeenCalled();
});

describe("official refresh and durable rotation composition",()=>{
  it("passes the actual exchange through the versioned commit barrier",async()=>{
    const f=fixture();
    const fetcher=jest.fn(async()=>Response.json({access_token:"new-access",refresh_token:"new-refresh",expires_in:3600})) as unknown as typeof fetch;
    const result=await rotateAnafCredentials({config:{clientId:"synthetic",clientSecret:"synthetic"},store:f.store,sealer:f.sealer,holder:"worker",fetcher});
    expect(result.kind).toBe("rotated");expect(fetcher).toHaveBeenCalledTimes(1);
    expect(f.sealer.seal).toHaveBeenCalledWith("new-refresh",2);expect(f.store.persist).toHaveBeenCalledTimes(1);
  });
  it("retains the lease on ambiguous HTTP response and returns no usable token",async()=>{
    const f=fixture();const fetcher=jest.fn(async()=>new Response("",{status:503})) as unknown as typeof fetch;
    expect(await rotateAnafCredentials({config:{clientId:"synthetic",clientSecret:"synthetic"},store:f.store,sealer:f.sealer,holder:"worker",fetcher})).toEqual({kind:"reauthorization_required"});
    expect(f.store.releaseVerifiedFailure).not.toHaveBeenCalled();expect(f.store.persist).not.toHaveBeenCalled();
  });
});

it("rejects invalid holder, stored ciphertext and state before a lease",async()=>{
  const f=fixture();
  await expect(rotateRefreshToken(f,"bad holder")).rejects.toThrow();
  const valid=await f.store.current();
  for(const row of [null,{...valid,ciphertext:"plain"},{...valid,ciphertext:Buffer.alloc(0)},{...valid,ciphertext:Buffer.alloc(131073)},{...valid,state:"reauthorization_required"}]){
    (f.store.current as jest.Mock).mockResolvedValueOnce(row);
    expect(await rotateRefreshToken(f,"worker")).toEqual({kind:"reauthorization_required"});
  }
  expect(f.store.acquire).not.toHaveBeenCalled();expect(f.exchange).not.toHaveBeenCalled();
});
it("blocks busy lease, invalid decrypted token and failed verified-release commit",async()=>{
  const f=fixture();(f.store.acquire as jest.Mock).mockResolvedValueOnce("busy");
  expect(await rotateRefreshToken(f,"worker")).toEqual({kind:"busy"});
  f.sealer.open.mockReturnValueOnce("bad token");
  expect(await rotateRefreshToken(f,"worker")).toEqual({kind:"reauthorization_required"});
  expect(f.exchange).not.toHaveBeenCalled();
  f.exchange.mockRejectedValueOnce(new VerifiedRefreshRejection());
  (f.store.releaseVerifiedFailure as jest.Mock).mockRejectedValueOnce(Error("offline"));
  expect(await rotateRefreshToken(f,"worker")).toEqual({kind:"reauthorization_required"});
});
it("never returns access credentials with invalid expiry, encrypted bytes or thrown CAS",async()=>{
  const f=fixture(),good={accessToken:"new-access",refreshToken:"new-refresh",expiresAt:farFuture};
  for(const value of [null,{...good,expiresAt:"bad"},{...good,expiresAt:new Date(NaN)},{...good,expiresAt:new Date(0)}]){
    (f.exchange as jest.Mock).mockResolvedValueOnce(value);
    expect(await rotateRefreshToken(f,"worker")).toEqual({kind:"reauthorization_required"});
  }
  for(const value of ["plain",Buffer.alloc(0),Buffer.alloc(131073)]){
    (f.sealer.seal as jest.Mock).mockReturnValueOnce(value);
    expect(await rotateRefreshToken(f,"worker")).toEqual({kind:"reauthorization_required"});
  }
  expect(f.store.persist).not.toHaveBeenCalled();
  (f.store.persist as jest.Mock).mockRejectedValueOnce(Error("offline"));
  expect(await rotateRefreshToken(f,"worker")).toEqual({kind:"reauthorization_required"});
  expect(f.store.releaseVerifiedFailure).not.toHaveBeenCalled();
});

describe("Python backport: stable OAuth version and token receipt",()=>{
  it("binds version and ciphertext before acquiring the lease and token values before persistence",async()=>{
    const f=fixture(),current={version:1,state:"current" as const,ciphertext:Buffer.from("sealed-old")};
    const result={accessToken:"new-access",refreshToken:"new-refresh",expiresAt:new Date(farFuture)};
    f.store.current=async()=>current;
    f.store.acquire=async()=>{current.version=99;current.ciphertext.fill(0);return "acquired";};
    f.exchange.mockResolvedValueOnce(result);
    f.store.persist=jest.fn(async()=>{result.accessToken="foreign";result.expiresAt.setTime(0);return true;});
    expect(await rotateRefreshToken(f,"worker-1")).toEqual({kind:"rotated",accessToken:"new-access",expiresAt:farFuture});
    expect(f.sealer.open).toHaveBeenCalledWith(Uint8Array.from(Buffer.from("sealed-old")),1);
    expect(f.sealer.seal).toHaveBeenCalledWith("new-refresh",2);
    expect(f.store.persist).toHaveBeenCalledWith(expect.objectContaining({expectedVersion:1,holder:"worker-1"}));
  });
  it("rejects shared ciphertext before acquiring a lease",async()=>{
    const f=fixture();
    f.store.current=async()=>({version:1,state:"current",ciphertext:new Uint8Array(new SharedArrayBuffer(32))});
    expect(await rotateRefreshToken(f,"worker-1")).toEqual({kind:"reauthorization_required"});
    expect(f.store.acquire).not.toHaveBeenCalled();
  });
});

it("rejects independently empty and oversized lease holders before credential reads",async()=>{
  const f=fixture();
  for(const holder of ["","x".repeat(129),"bad holder"]){
    await expect(rotateRefreshToken(f,holder)).rejects.toThrow("Invalid worker identity");
  }
  expect(f.store.current).not.toHaveBeenCalled();expect(f.store.acquire).not.toHaveBeenCalled();expect(f.exchange).not.toHaveBeenCalled();
  expect(await rotateRefreshToken(f,"x".repeat(128))).toMatchObject({kind:"rotated"});
});
