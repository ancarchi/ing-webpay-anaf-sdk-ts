import {
  ANAF_AUTHORIZATION_URL,
  ANAF_AUTHORIZATION_TOKEN_URL,
  AnafAuthorizationFlowError,
  createAnafAuthorizationRequest,
  exchangeAnafAuthorizationCode,
  type AuthorizationStateStore,
} from "../../src/modules/efactura/oauthAuthorization";

function storeFixture(): AuthorizationStateStore {
  const data = new Map<string, { browserHash: string; expiresAt: Date }>();
  return {
    save: async ({ stateHash, browserHash, expiresAt }) => { data.set(stateHash, { browserHash, expiresAt }); },
    consume: async ({ stateHash, browserHash }) => {
      const item = data.get(stateHash);
      if (!item || item.browserHash !== browserHash || item.expiresAt < new Date()) return false;
      data.delete(stateHash);
      return true;
    },
  };
}
const app = { clientId: "public-client-example", redirectUri: "https://merchant.example.test/oauth/callback" };
const response = () => new Response(JSON.stringify({ access_token: "synthetic-access", refresh_token: "synthetic-refresh", expires_in: 3600 }), { status: 200 });

describe("ANAF OAuth2 certificate authorization", () => {
  it("creates a registered HTTPS redirect and opaque one-use browser binding", async () => {
    const states = storeFixture();
    const auth = await createAnafAuthorizationRequest(app, states);
    const uri = new URL(auth.authorizationUrl);
    expect(uri.origin + uri.pathname).toBe(ANAF_AUTHORIZATION_URL);
    expect(uri.searchParams.get("response_type")).toBe("code");
    expect(uri.searchParams.get("client_id")).toBe(app.clientId);
    expect(uri.searchParams.get("redirect_uri")).toBe(app.redirectUri);
    expect(auth.state).not.toBe(auth.browserNonce);
    const fetcher = jest.fn(async () => response()) as unknown as typeof fetch;
    const tokens = await exchangeAnafAuthorizationCode({
      code: "synthetic-authorization-code", state: auth.state, browserNonce: auth.browserNonce,
      app, clientSecret: "synthetic-client-secret", states,
    }, fetcher);
    expect(tokens.accessToken).toBe("synthetic-access");
    expect(tokens.refreshToken).toBe("synthetic-refresh");
    expect(fetcher).toHaveBeenCalledWith(ANAF_AUTHORIZATION_TOKEN_URL,
      expect.objectContaining({ method: "POST", redirect: "error" }));
  });
  it("rejects a mismatched browser nonce and consumes callbacks only once", async () => {
    const states = storeFixture();
    const auth = await createAnafAuthorizationRequest(app, states);
    const fetcher = jest.fn(async () => response()) as unknown as typeof fetch;
    const params = { code: "sample", state: auth.state, app, clientSecret: "secret", states };
    await expect(exchangeAnafAuthorizationCode({ ...params, browserNonce: auth.state }, fetcher))
      .rejects.toBeInstanceOf(AnafAuthorizationFlowError);
    expect(fetcher).not.toHaveBeenCalled();
    await exchangeAnafAuthorizationCode({ ...params, browserNonce: auth.browserNonce }, fetcher);
    await expect(exchangeAnafAuthorizationCode({ ...params, browserNonce: auth.browserNonce }, fetcher))
      .rejects.toBeInstanceOf(AnafAuthorizationFlowError);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it("does not allow arbitrary callback hosts or HTTP redirect URIs", async () => {
    await expect(createAnafAuthorizationRequest({ ...app, redirectUri: "http://invalid.example.test/callback" }, storeFixture()))
      .rejects.toBeInstanceOf(AnafAuthorizationFlowError);
  });
  it("rejects incomplete token responses without treating them as authorized", async () => {
    const states = storeFixture();
    const auth = await createAnafAuthorizationRequest(app, states);
    const f = jest.fn(async () => new Response(JSON.stringify({ access_token: "x", expires_in: 3600 }))) as unknown as typeof fetch;
    await expect(exchangeAnafAuthorizationCode({
      code: "code", state: auth.state, browserNonce: auth.browserNonce, app, clientSecret: "secret", states,
    }, f)).rejects.toBeInstanceOf(AnafAuthorizationFlowError);
  });
  it("rejects transport failure and does not expose credentials in exception text", async () => {
    const states = storeFixture();
    const auth = await createAnafAuthorizationRequest(app, states);
    const f = jest.fn(async () => { throw new Error("synthetic network failure"); }) as unknown as typeof fetch;
    await expect(exchangeAnafAuthorizationCode({
      code: "code", state: auth.state, browserNonce: auth.browserNonce, app, clientSecret: "my-test-secret", states,
    }, f)).rejects.toThrow("ANAF OAuth code exchange unavailable");
  });
});

describe("OAuth code exchange response integrity", () => {
  it.each([
    '{"access_token":"a","access_token":"b","refresh_token":"r","expires_in":3600}',
    '{"access_token":"a","refresh_token":"r","expires_in":3600,"error":"invalid_grant"}',
    '{"access_token":"a b","refresh_token":"r","expires_in":3600}',
  ])("rejects ambiguous token response %#", async raw => {
    const states = storeFixture();
    const auth = await createAnafAuthorizationRequest(app, states);
    await expect(exchangeAnafAuthorizationCode({
      code: "code", state: auth.state, browserNonce: auth.browserNonce, app, clientSecret: "secret", states,
    }, async () => new Response(raw))).rejects.toBeInstanceOf(AnafAuthorizationFlowError);
  });
});

it("binds the callback state to the initiating registered application",async()=>{
  const states=storeFixture();const auth=await createAnafAuthorizationRequest(app,states);
  const fetcher=jest.fn(async()=>response()) as unknown as typeof fetch;
  const input={code:"code",state:auth.state,browserNonce:auth.browserNonce,app,clientSecret:"secret",states};
  await expect(exchangeAnafAuthorizationCode({...input,app:{...app,clientId:"another-client"}},fetcher)).rejects.toBeInstanceOf(AnafAuthorizationFlowError);
  await expect(exchangeAnafAuthorizationCode({...input,app:{...app,redirectUri:"https://merchant.example.test/other"}},fetcher)).rejects.toBeInstanceOf(AnafAuthorizationFlowError);
  expect(fetcher).not.toHaveBeenCalled();
  expect((await exchangeAnafAuthorizationCode(input,fetcher)).accessToken).toBe("synthetic-access");
});
it("rejects truthy nonboolean state consumption without exchanging a code",async()=>{
  const states=storeFixture();const auth=await createAnafAuthorizationRequest(app,states);
  const fetcher=jest.fn(async()=>response()) as unknown as typeof fetch;
  states.consume=async()=>"true" as unknown as boolean;
  await expect(exchangeAnafAuthorizationCode({code:"code",state:auth.state,browserNonce:auth.browserNonce,app,clientSecret:"secret",states},fetcher)).rejects.toBeInstanceOf(AnafAuthorizationFlowError);
  expect(fetcher).not.toHaveBeenCalled();
});

it("rejects unregistered callback shapes and invalid state before exchange",async()=>{
  for(const patch of [{clientId:""},{clientId:"bad client"},{redirectUri:"invalid"},{redirectUri:"https://user:pass@merchant.example.test/callback"},{redirectUri:"https://merchant.example.test/callback?x=1"},{redirectUri:"https://merchant.example.test/callback#x"}]){
    await expect(createAnafAuthorizationRequest({...app,...patch},storeFixture())).rejects.toBeInstanceOf(AnafAuthorizationFlowError);
  }
  const states=storeFixture(),auth=await createAnafAuthorizationRequest(app,states);
  const f=jest.fn(async()=>response()) as unknown as typeof fetch;
  const input={code:"code",state:auth.state,browserNonce:auth.browserNonce,app,clientSecret:"secret",states};
  for(const patch of [{state:"bad"},{browserNonce:"bad"},{code:""},{clientSecret:""},{code:1},{state:1},{browserNonce:1},{clientSecret:1}]){
    await expect(exchangeAnafAuthorizationCode({...input,...patch} as typeof input,f)).rejects.toBeInstanceOf(AnafAuthorizationFlowError);
  }
  expect(f).not.toHaveBeenCalled();
  expect((await exchangeAnafAuthorizationCode(input,f)).accessToken).toBe("synthetic-access");
});
it("requires valid complete bounded token exchange and handles numeric string expiry",async()=>{
  const valid={access_token:"synthetic-access",refresh_token:"synthetic-refresh",expires_in:"60"};
  const exchange=async(fetcher:typeof fetch)=>{
    const states=storeFixture(),auth=await createAnafAuthorizationRequest(app,states);
    return exchangeAnafAuthorizationCode({code:"code",state:auth.state,browserNonce:auth.browserNonce,app,clientSecret:"secret",states},fetcher);
  };
  expect((await exchange(async()=>new Response(JSON.stringify(valid)))).refreshToken).toBe("synthetic-refresh");
  for(const payload of [null,[],{...valid,expires_in:0},{...valid,expires_in:1.5},{...valid,expires_in:366*86400},{...valid,expires_in:"bad"},{...valid,refresh_token:"bad token"}]){
    await expect(exchange(async()=>new Response(JSON.stringify(payload)))).rejects.toBeInstanceOf(AnafAuthorizationFlowError);
  }
  await expect(exchange(async()=>new Response("{}",{status:401}))).rejects.toBeInstanceOf(AnafAuthorizationFlowError);
  await expect(exchange(async()=>new Response("x".repeat(65537)))).rejects.toBeInstanceOf(AnafAuthorizationFlowError);
});

it("rejects each invalid registered application before creating durable state",async()=>{
  for(const raw of [null,{...app,clientId:123},{...app,redirectUri:123},{...app,redirectUri:"https://user@merchant.example.test/callback"},{...app,redirectUri:"https://:secret@merchant.example.test/callback"}]){
    const states=storeFixture(),save=jest.spyOn(states,"save");
    await expect(createAnafAuthorizationRequest(raw as unknown as typeof app,states)).rejects.toBeInstanceOf(AnafAuthorizationFlowError);
    expect(save).not.toHaveBeenCalled();
  }
});
it("rejects malformed callbacks before consuming the one-use state",async()=>{
  const states=storeFixture(),auth=await createAnafAuthorizationRequest(app,states);
  const consume=jest.spyOn(states,"consume"),fetcher=jest.fn(async()=>response());
  const input={code:"code",state:auth.state,browserNonce:auth.browserNonce,app,clientSecret:"secret",states};
  for(const patch of [{state:123},{browserNonce:123},{code:123},{clientSecret:123},{state:"x".repeat(31)},{browserNonce:"x".repeat(129)},{code:"x".repeat(4097)},{clientSecret:"x".repeat(4097)}]){
    await expect(exchangeAnafAuthorizationCode({...input,...patch} as unknown as typeof input,fetcher)).rejects.toThrow("Invalid OAuth callback or client credentials");
    expect(consume).not.toHaveBeenCalled();
    expect(fetcher).not.toHaveBeenCalled();
  }
});
it("distinguishes rejected HTTP exchange, malformed token object and incomplete credentials",async()=>{
  async function exchange(reply:Response){
    const states=storeFixture(),auth=await createAnafAuthorizationRequest(app,states);
    return exchangeAnafAuthorizationCode({code:"code",state:auth.state,browserNonce:auth.browserNonce,app,clientSecret:"secret",states},async()=>reply);
  }
  const valid={access_token:"synthetic-access",refresh_token:"synthetic-refresh",expires_in:60};
  const redirected=new Response(JSON.stringify(valid));
  Object.defineProperty(redirected,"redirected",{value:true});
  await expect(exchange(redirected)).rejects.toThrow("ANAF authorization code rejected");
  await expect(exchange(new Response(JSON.stringify(valid),{status:401}))).rejects.toThrow("ANAF authorization code rejected");
  for(const payload of [null,123,true,"token",[]]){
    await expect(exchange(new Response(JSON.stringify(payload)))).rejects.toThrow("Invalid ANAF OAuth token object");
  }
  for(const patch of [{access_token:""},{refresh_token:""},{expires_in:"1e2"},{expires_in:true},{expires_in:"0"},{expires_in:31536001}]){
    await expect(exchange(new Response(JSON.stringify({...valid,...patch})))).rejects.toThrow("Incomplete ANAF OAuth token response");
  }
  expect(await exchange(new Response(JSON.stringify({...valid,expires_in:"31536000"})))).toMatchObject({accessToken:valid.access_token,refreshToken:valid.refresh_token});
});

describe("Python backport: strict callback admission before consuming state",()=>{
  it("rejects normalized or ambiguous redirect strings before storing state",async()=>{
    const states={save:jest.fn(async()=>{}),consume:jest.fn(async()=>true)};
    for(const redirectUri of [app.redirectUri+"?",app.redirectUri+"#",app.redirectUri+"\n","https:\\merchant.example.test/callback"," "+app.redirectUri,app.redirectUri+"x".repeat(2048)]){
      await expect(createAnafAuthorizationRequest({...app,redirectUri},states)).rejects.toBeInstanceOf(AnafAuthorizationFlowError);
    }
    const getter=jest.fn(()=>app.clientId);
    await expect(createAnafAuthorizationRequest(Object.defineProperty({...app},"clientId",{enumerable:true,get:getter}),states)).rejects.toBeInstanceOf(AnafAuthorizationFlowError);
    expect(states.save).not.toHaveBeenCalled();expect(getter).not.toHaveBeenCalled();
  });
  it("rejects callback control characters without consuming a valid state",async()=>{
    const states=storeFixture(),auth=await createAnafAuthorizationRequest(app,states);
    const fetcher=jest.fn(async()=>response()) as unknown as typeof fetch;
    const input={code:"code",state:auth.state,browserNonce:auth.browserNonce,app,clientSecret:"secret",states};
    for(const patch of [{code:"code\n"},{clientSecret:"secret\n"},{state:auth.state+"\n"},{browserNonce:auth.browserNonce+"\n"}]){
      await expect(exchangeAnafAuthorizationCode({...input,...patch},fetcher)).rejects.toBeInstanceOf(AnafAuthorizationFlowError);
    }
    expect(fetcher).not.toHaveBeenCalled();
    expect((await exchangeAnafAuthorizationCode(input,fetcher)).accessToken).toBe("synthetic-access");
  });
});

it("rejects empty or oversized OAuth state before consuming any browser binding",async()=>{
  const states={save:jest.fn(async()=>{}),consume:jest.fn(async()=>true)};
  const fetcher=jest.fn(async()=>response());
  for(const state of ["","a".repeat(31),"a".repeat(129),"a".repeat(32)+"!"]){
    await expect(exchangeAnafAuthorizationCode({code:"code",state,browserNonce:"b".repeat(43),app,clientSecret:"secret",states},fetcher)).rejects.toThrow("Invalid OAuth callback or client credentials");
  }
  expect(states.consume).not.toHaveBeenCalled();expect(fetcher).not.toHaveBeenCalled();
});
it("rejects callback user information before creating state",async()=>{
  const states={save:jest.fn(async()=>{}),consume:jest.fn(async()=>true)};
  for(const redirectUri of ["https://user@merchant.example.test/callback","https://:password@merchant.example.test/callback"]){
    await expect(createAnafAuthorizationRequest({...app,redirectUri},states)).rejects.toThrow("Registered callback URL must use HTTPS");
  }
  expect(states.save).not.toHaveBeenCalled();
});
