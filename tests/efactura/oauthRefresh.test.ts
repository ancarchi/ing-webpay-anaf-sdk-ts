import {readOAuthBody} from "../../src/modules/efactura/oauthBody";
/**
 * @file Synthetic regression tests for the public financial and fiscal SDK.
 * @remarks No real merchants, customers, bank credentials, or production services are used.
 */
import { refreshAccessToken } from "../../src/modules/efactura/oauth";
import { AnafAmbiguousError, AnafAuthorizationError } from "../../src/modules/efactura/anafClient";

const config = { clientId: "client-test", clientSecret: "secret-test" };
const now = () => new Date("2026-08-25T10:00:00Z");
const fake = (status: number, payload: unknown): typeof fetch =>
  (async () => ({
    status,
    ok: status >= 200 && status < 300,
    text: async () => JSON.stringify(payload),
  })) as unknown as typeof fetch;

describe("ANAF OAuth refresh (isolated SDK)", () => {
  it("retains previous refresh token if provider does not rotate", async () => {
    const res = await refreshAccessToken(config, "old-refresh", fake(200, { access_token: "new-access", expires_in: 3600 }), now);
    expect(res.refresh).toBe("old-refresh");
    expect(res.accessToken).toBe("new-access");
  });
  it("rejects invalid grants as authorization failure", async () => {
    await expect(refreshAccessToken(config, "expired", fake(401, { error: "invalid_grant" }), now))
      .rejects.toBeInstanceOf(AnafAuthorizationError);
  });
  it("treats server failure as ambiguous, not revoked", async () => {
    await expect(refreshAccessToken(config, "old-refresh", fake(503, { error: "unavailable" }), now))
      .rejects.toBeInstanceOf(AnafAmbiguousError);
  });
});

describe("OAuth refresh transport integrity", () => {
  it("suppresses transport exception text", async () => {
    const f = (async () => { throw new Error("synthetic-sensitive-marker"); }) as typeof fetch;
    await expect(refreshAccessToken(config, "old-refresh", f, now))
      .rejects.toThrow("ANAF OAuth refresh did not complete");
  });
  it.each([
    '{"access_token":"a","access_token":"b","expires_in":3600}',
    '{"access_token":"a","refresh_token":null,"expires_in":3600}',
    '{"access_token":"a","expires_in":true}',
    '{"access_token":"a","expires_in":3600,"error":"invalid_grant"}',
    'null',
  ])("rejects ambiguous OAuth payload %#", async raw => {
    await expect(refreshAccessToken(config, "old-refresh", async () => new Response(raw), now))
      .rejects.toBeInstanceOf(AnafAmbiguousError);
  });
  it("forbids redirect and ambient credentials", async () => {
    const f = jest.fn(async () => new Response(JSON.stringify({ access_token: "a", expires_in: 3600 })));
    await refreshAccessToken(config, "old-refresh", f as unknown as typeof fetch, now);
    expect(f).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({
      redirect: "error", credentials: "omit", cache: "no-store", referrerPolicy: "no-referrer",
    }));
  });
  it("rejects an oversized streamed response", async () => {
    await expect(refreshAccessToken(config, "old-refresh", async () => new Response("x".repeat(70000)), now))
      .rejects.toBeInstanceOf(AnafAmbiguousError);
  });
});

describe("OAuth expiry and credential branch matrix",()=>{
  it("rejects missing client credentials or refresh before fetch",async()=>{
    const f=jest.fn(async()=>new Response("{}"));
    for(const [c,token] of [[{...config,clientId:""},"refresh"],[{...config,clientSecret:" "},"refresh"],[config," "]] as const){
      await expect(refreshAccessToken(c,token,f as unknown as typeof fetch,now)).rejects.toBeInstanceOf(AnafAuthorizationError);
    }
    expect(f).not.toHaveBeenCalled();
  });
  it.each([400,403])("requires reauthorization on explicit rejection %i",async status=>{
    await expect(refreshAccessToken(config,"refresh",fake(status,{}),now)).rejects.toBeInstanceOf(AnafAuthorizationError);
  });
  it("accepts rotated refresh and explicit numeric-string expiry",async()=>{
    const result=await refreshAccessToken(config,"old",fake(200,{access_token:"new",refresh_token:"rotated",expires_in:"60"}),now);
    expect(result).toEqual({accessToken:"new",refresh:"rotated",expiresAt:new Date(now().getTime()+60000)});
  });
  it("uses bounded JWT expiry fallback only when explicit expiry is absent",async()=>{
    const token="header."+Buffer.from(JSON.stringify({exp:now().getTime()/1000+60})).toString("base64url")+".synthetic";
    expect((await refreshAccessToken(config,"old",fake(200,{access_token:token}),now)).expiresAt).toEqual(new Date(now().getTime()+60000));
    for(const payload of [{exp:"123"},{exp:0},{exp:now().getTime()/1000+367*86400},null]){
      const t="header."+Buffer.from(JSON.stringify(payload)).toString("base64url")+".synthetic";
      await expect(refreshAccessToken(config,"old",fake(200,{access_token:t}),now)).rejects.toBeInstanceOf(AnafAmbiguousError);
    }
    await expect(refreshAccessToken(config,"old",fake(200,{access_token:"not-a-jwt"}),now)).rejects.toBeInstanceOf(AnafAmbiguousError);
  });
  it.each([0,-1,1.5,366*86400+1,"invalid","",null])("rejects invalid explicit expiry %#",async expires_in=>{
    await expect(refreshAccessToken(config,"old",fake(200,{access_token:"new",expires_in}),now)).rejects.toBeInstanceOf(AnafAmbiguousError);
  });
  it("rejects redirected, oversized announced and nonstreamed responses",async()=>{
    for(const response of [{redirected:true,status:200,ok:true},{status:200,ok:true,headers:new Headers({"content-length":"70000"})},{status:200,ok:true,text:async()=>"x".repeat(70000)}]){
      await expect(refreshAccessToken(config,"old",async()=>response as unknown as Response,now)).rejects.toBeInstanceOf(AnafAmbiguousError);
    }
  });
});

describe("OAuth exact error ownership and expiry precedence",()=>{
  it("rejects nonobject envelopes at the envelope boundary",async()=>{
    for(const body of [null,false,123,"text",[]]){
      await expect(refreshAccessToken(config,"old",fake(200,body),now)).rejects.toThrow("Invalid ANAF OAuth response.");
    }
  });
  it("rejects explicit invalid expiry even when JWT expiry is independently valid",async()=>{
    const token="header."+Buffer.from(JSON.stringify({exp:now().getTime()/1000+60})).toString("base64url")+".synthetic";
    for(const expires_in of [0,-1,1.5," 60","6e1","+60","60.0","12345678901",366*86400+1]){
      await expect(refreshAccessToken(config,"old",fake(200,{access_token:token,expires_in}),now)).rejects.toThrow("Invalid ANAF OAuth expiration.");
    }
  });
  it("accepts the exact maximum explicit expiry and gives it precedence over JWT",async()=>{
    const seconds=366*86400;
    const token="header."+Buffer.from(JSON.stringify({exp:now().getTime()/1000+60})).toString("base64url")+".synthetic";
    expect((await refreshAccessToken(config,"old",fake(200,{access_token:token,expires_in:seconds}),now)).expiresAt).toEqual(new Date(now().getTime()+seconds*1000));
  });
});

describe("Independent bounded OAuth body transport",()=>{
  it("rejects malformed or oversized advertised lengths before invoking any body reader",async()=>{
    const text=jest.fn(async()=>"synthetic");
    for(const header of ["invalid","-1","1.5","65537"]){
      const response={headers:{get:()=>header},text} as unknown as Response;
      await expect(readOAuthBody(response)).rejects.toThrow("OAuth response too large");
    }
    expect(text).not.toHaveBeenCalled();
    expect(await readOAuthBody({headers:{get:()=>"65536"},text} as unknown as Response)).toBe("synthetic");
    expect(text).toHaveBeenCalledTimes(1);
  });
  it("uses the actual stream rather than falling back to an untrusted alternate body",async()=>{
    const response=new Response("synthetic");
    const fallback=jest.spyOn(response,"text").mockRejectedValue(Error("fallback forbidden"));
    try{
      expect(await readOAuthBody(response)).toBe("synthetic");
      expect(fallback).not.toHaveBeenCalled();
      expect(response.body?.locked).toBe(false);
    }finally{fallback.mockRestore();}
  });
});
