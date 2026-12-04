import {
 createIssuerCredentialCipher, readIssuerCredentials, saveIssuerCredentials,
 type EncryptedIssuerCredentialRecord, type IssuerCredentialStore,
} from "../../src/modules/efactura/issuerCredentials";

const scope = {tenantId:"merchant:one",issuerCui:"12345674"};
const tokens = {accessToken:"synthetic-access",refreshToken:"synthetic-refresh"};

function fixture() {
  const records = new Map<string,EncryptedIssuerCredentialRecord>();
  const lookup=(s:{tenantId:string;issuerCui:string})=>s.tenantId+":"+s.issuerCui;
  const store:IssuerCredentialStore={
    read:async s=>records.get(lookup(s))??null,
    compareAndSwap:async ({scope,expectedVersion,next})=>{
      const old=records.get(lookup(scope));
      if ((old?.version??null)!==expectedVersion) return false;
      records.set(lookup(scope),next);return true;
    },
    revoke:async (s,v)=>{const old=records.get(lookup(s));if(old?.version!==v)return false;records.set(lookup(s),{...old,state:"revoked"});return true;},
  };
  const cipher=createIssuerCredentialCipher({
    activeKeyId:"v1",keys:{v1:Buffer.alloc(32,5),v2:Buffer.alloc(32,8)},
  });
  return {store,cipher,records};
}
describe("tenant- and issuer-scoped ANAF OAuth secrets",()=>{
  it("saves encrypted tokens and reads the correct issuer without plaintext persistence",async()=>{
    const f=fixture();
    expect(await saveIssuerCredentials(f.store,f.cipher,scope,tokens)).toBe(true);
    const record=f.records.values().next().value!;
    expect(JSON.stringify(record)).not.toContain("synthetic-refresh");
    expect(await readIssuerCredentials(f.store,f.cipher,scope)).toEqual(tokens);
  });
  it("rejects cross-tenant token use and unknown encryption keys",async()=>{
    const f=fixture();
    await saveIssuerCredentials(f.store,f.cipher,scope,tokens);
    const stored=f.records.values().next().value!;
    expect(()=>f.cipher.open(stored,{...scope,tenantId:"merchant:two"})).toThrow(/authentication failed/);
    expect(()=>f.cipher.open({...stored,keyId:"missing"},scope)).toThrow(/authentication failed/);
  });
  it("rejects unauthenticated ciphertext and incorrect document versions",async()=>{
    const f=fixture();
    await saveIssuerCredentials(f.store,f.cipher,scope,tokens);
    const record=f.records.values().next().value!;
    expect(()=>f.cipher.open({...record,version:record.version+1},scope)).toThrow();
    expect(()=>f.cipher.open({...record,encryptedTokens:record.encryptedTokens.slice(0,-5)+"xyz"},scope)).toThrow();
  });
  it("refuses unconditional overwrites and increments versions through CAS",async()=>{
    const f=fixture();
    await saveIssuerCredentials(f.store,f.cipher,scope,tokens);
    expect(await saveIssuerCredentials(f.store,f.cipher,scope,{...tokens,refreshToken:"refresh-new"})).toBe(true);
    expect(f.records.values().next().value?.version).toBe(2);
    expect(await readIssuerCredentials(f.store,f.cipher,scope)).toEqual({...tokens,refreshToken:"refresh-new"});
    expect(await f.store.revoke(scope,2)).toBe(true);
    expect(await readIssuerCredentials(f.store,f.cipher,scope)).toBeNull();
  });
});

describe("Issuer credential write fencing", () => {
  it("rejects a foreign issuer record before CAS", async () => {
    const f = fixture();
    await saveIssuerCredentials(f.store, f.cipher, scope, tokens);
    const prior = f.records.values().next().value!;
    f.store.read = async () => ({ ...prior, tenantId: "merchant:other" });
    const cas = jest.fn(async () => true);
    f.store.compareAndSwap = cas;
    await expect(saveIssuerCredentials(f.store, f.cipher, scope, tokens)).rejects.toThrow();
    expect(cas).not.toHaveBeenCalled();
  });
  it("cannot silently reactivate a revoked record", async () => {
    const f = fixture();
    await saveIssuerCredentials(f.store, f.cipher, scope, tokens);
    await f.store.revoke(scope, 1);
    await expect(saveIssuerCredentials(f.store, f.cipher, scope, tokens)).rejects.toThrow();
    expect(await readIssuerCredentials(f.store, f.cipher, scope)).toBeNull();
  });
  it("rejects oversized and noncanonical envelopes", async () => {
    const f = fixture();
    await saveIssuerCredentials(f.store, f.cipher, scope, tokens);
    const prior = f.records.values().next().value!;
    expect(() => f.cipher.open({ ...prior, encryptedTokens: "x".repeat(45000) }, scope)).toThrow();
    expect(() => f.cipher.open({ ...prior, encryptedTokens: prior.encryptedTokens + "=" }, scope)).toThrow();
  });
  it("requires a literal true from CAS", async () => {
    const f = fixture();
    f.store.compareAndSwap = async () => "true" as unknown as boolean;
    expect(await saveIssuerCredentials(f.store, f.cipher, scope, tokens)).toBe(false);
  });
});

it("never seals an escaped token pair that cannot be opened",()=>{
  const f=fixture();
  expect(()=>f.cipher.seal(scope,1,{accessToken:'"'.repeat(16000),refreshToken:'"'.repeat(16000)})).toThrow(/payload limit/);
  const pair={accessToken:"x".repeat(16000),refreshToken:"y".repeat(16000)};
  const sealed=f.cipher.seal(scope,1,pair);
  expect(f.cipher.open({...scope,version:1,state:"active",...sealed},scope)).toEqual(pair);
});

it("validates key ring, tenant/issuer, version and token bounds",()=>{
  for(const conf of [{activeKeyId:"bad id",keys:{v1:Buffer.alloc(32)}},{activeKeyId:"missing",keys:{v1:Buffer.alloc(32)}},{activeKeyId:"v1",keys:{v1:Buffer.alloc(31)}},{activeKeyId:"v1",keys:{"bad id":Buffer.alloc(32),v1:Buffer.alloc(32)}}]){
    expect(()=>createIssuerCredentialCipher(conf as Parameters<typeof createIssuerCredentialCipher>[0])).toThrow();
  }
  const f=fixture();
  for(const s of [{...scope,tenantId:"bad id"},{...scope,issuerCui:"invalid"}])expect(()=>f.cipher.seal(s,1,tokens)).toThrow();
  for(const version of [0,-1,1.5])expect(()=>f.cipher.seal(scope,version,tokens)).toThrow();
  for(const patch of [{accessToken:""},{refreshToken:"bad token"},{accessToken:"x".repeat(16001)},{refreshToken:"x".repeat(16001)}])
    expect(()=>f.cipher.seal(scope,1,{...tokens,...patch})).toThrow();
});
it("rejects invalid active record and version before credential CAS",async()=>{
  const f=fixture();expect(await readIssuerCredentials(f.store,f.cipher,scope)).toBeNull();
  await saveIssuerCredentials(f.store,f.cipher,scope,tokens);
  const old=f.records.values().next().value!;
  const cas=jest.fn(async()=>true);f.store.compareAndSwap=cas;
  for(const version of [0,1.5,Number.MAX_SAFE_INTEGER]){
    f.store.read=async()=>({...old,version});
    await expect(saveIssuerCredentials(f.store,f.cipher,scope,tokens)).rejects.toThrow();
  }
  expect(cas).not.toHaveBeenCalled();
  for(const encryptedTokens of ["a.b","AA.AA.AA","x".repeat(44001)]){
    expect(()=>f.cipher.open({...old,encryptedTokens},scope)).toThrow();
  }
});

describe("authenticated issuer credential payload and write boundaries",()=>{
  it("rejects independently authenticated malformed plaintext, not merely an invalid GCM tag",()=>{
    const {createCipheriv}=require("node:crypto") as typeof import("node:crypto");
    const f=fixture();
    function record(payload:unknown):EncryptedIssuerCredentialRecord{
      const iv=Buffer.alloc(12,4),cipher=createCipheriv("aes-256-gcm",Buffer.alloc(32,5),iv);
      cipher.setAAD(Buffer.from(JSON.stringify(["anaf:issuer-credentials:v1",scope.tenantId,scope.issuerCui,1])));
      const encrypted=Buffer.concat([cipher.update(JSON.stringify(payload),"utf8"),cipher.final()]);
      return {...scope,keyId:"v1",version:1,state:"active",encryptedTokens:[iv,cipher.getAuthTag(),encrypted].map(b=>b.toString("base64url")).join(".")};
    }
    for(const payload of [null,[],123,"text",{}, {...tokens,accessToken:""}, {...tokens,refreshToken:""}, {...tokens,accessToken:"x".repeat(16001)}, {...tokens,refreshToken:"x".repeat(16001)}]){
      expect(()=>f.cipher.open(record(payload),scope)).toThrow("Issuer credential authentication failed");
    }
    expect(f.cipher.open(record(tokens),scope)).toEqual(tokens);
  });
  it("rejects each foreign or revoked persisted record before encryption or CAS",async()=>{
    const f=fixture(),sealed=f.cipher.seal(scope,1,tokens);
    const prior:EncryptedIssuerCredentialRecord={...scope,...sealed,version:1,state:"active"};
    const cas=jest.fn(async()=>true);
    f.store.compareAndSwap=cas;
    const seal=jest.spyOn(f.cipher,"seal");
    const open=jest.spyOn(f.cipher,"open");
    for(const patch of [{tenantId:"merchant:other"},{issuerCui:"12345682"},{state:"revoked"},{version:Number.MAX_SAFE_INTEGER},{version:0},{version:1.5}]){
      f.store.read=async()=>({...prior,...patch} as EncryptedIssuerCredentialRecord);
      await expect(saveIssuerCredentials(f.store,f.cipher,scope,tokens)).rejects.toThrow();
      expect(open).not.toHaveBeenCalled();
      expect(seal).not.toHaveBeenCalled();
      expect(cas).not.toHaveBeenCalled();
    }
  });
  it("binds issuer, state, version and exact envelope independently",()=>{
    const f=fixture(),sealed=f.cipher.seal(scope,1,tokens);
    const prior:EncryptedIssuerCredentialRecord={...scope,...sealed,version:1,state:"active"};
    for(const patch of [{issuerCui:"12345682"},{state:"revoked"},{encryptedTokens:123}]){
      expect(()=>f.cipher.open({...prior,...patch} as unknown as EncryptedIssuerCredentialRecord,scope)).toThrow("Issuer credential authentication failed");
    }
    expect(f.cipher.open(prior,scope)).toEqual(tokens);
  });
});

describe("Python backport: immutable issuer credential inputs",()=>{
  it("retains active key ID after caller changes cipher configuration",()=>{
    const config={activeKeyId:"v1",keys:{v1:Buffer.alloc(32,5),v2:Buffer.alloc(32,8)}};
    const cipher=createIssuerCredentialCipher(config);
    config.activeKeyId="v2";config.keys.v1.fill(0);
    const sealed=cipher.seal(scope,1,tokens);
    expect(sealed.keyId).toBe("v1");
    expect(cipher.open({...scope,...sealed,version:1,state:"active"},scope)).toEqual(tokens);
  });
  it("binds token pair and scope before store reads",async()=>{
    const f=fixture(),mutable={...tokens},identity={...scope};
    const read=f.store.read;
    f.store.read=async s=>{mutable.accessToken="foreign";identity.tenantId="foreign";return read(s);};
    expect(await saveIssuerCredentials(f.store,f.cipher,identity,mutable)).toBe(true);
    expect(await readIssuerCredentials(f.store,f.cipher,scope)).toEqual(tokens);
  });
  it("rejects shared keys, extra token fields and executable credential fields",()=>{
    expect(()=>createIssuerCredentialCipher({activeKeyId:"v1",keys:{v1:new Uint8Array(new SharedArrayBuffer(32))}})).toThrow();
    const f=fixture(),get=jest.fn(()=>tokens.accessToken);
    expect(()=>f.cipher.seal(scope,1,Object.defineProperty({...tokens},"accessToken",{enumerable:true,get}))).toThrow();
    const extra={...tokens,unexpected:"field"};
    expect(()=>f.cipher.seal(scope,1,extra)).toThrow();
    expect(get).not.toHaveBeenCalled();
  });
});


describe("Independent issuer key ring and tenant admission",()=>{
  it("rejects each malformed key ring and never executes proxy reflection",()=>{
    const key=Buffer.alloc(32,5),config={activeKeyId:"v1",keys:{v1:key}};
    const trap=jest.fn(()=>{throw Error("unexpected trap");});
    for(const raw of [null,123,{...config,keys:null},{...config,keys:{}},
      {...config,keys:Object.fromEntries(Array.from({length:65},(_,i)=>["v"+(i+1),key]))},
      {...config,keys:{v1:new Proxy(key,{get:trap})}},new Proxy(config,{ownKeys:trap})]){
      expect(()=>createIssuerCredentialCipher(raw as typeof config)).toThrow("Invalid issuer encryption key");
    }
    expect(trap).not.toHaveBeenCalled();
    expect(createIssuerCredentialCipher(Object.assign(Object.create(null),config)).readonlyActiveKeyId).toBe("v1");
  });
  it("rejects invalid tenant scope before any durable read or compare-and-swap",async()=>{
    const f=fixture(),read=jest.spyOn(f.store,"read"),cas=jest.spyOn(f.store,"compareAndSwap");
    for(const raw of [null,{...scope,tenantId:123},{...scope,tenantId:""},{...scope,tenantId:"x".repeat(129)},{...scope,tenantId:"bad scope"}]){
      await expect(saveIssuerCredentials(f.store,f.cipher,raw as typeof scope,tokens)).rejects.toThrow("Invalid tenant scope");
    }
    expect(read).not.toHaveBeenCalled();expect(cas).not.toHaveBeenCalled();
    expect(f.cipher.normalizeScope({...scope,tenantId:"x".repeat(128)}).tenantId).toHaveLength(128);
  });
  it("rejects independent malformed envelope shapes without releasing credentials",()=>{
    const f=fixture(),sealed=f.cipher.seal(scope,1,tokens);
    const record:EncryptedIssuerCredentialRecord={...scope,...sealed,version:1,state:"active"};
    const [iv,tag,payload]=record.encryptedTokens.split(".");
    for(const patch of [{keyId:123},{encryptedTokens:123},{encryptedTokens:[iv,tag,payload,"x"].join(".")},
      {encryptedTokens:[iv,tag,payload+"="].join(".")},{encryptedTokens:[Buffer.alloc(11).toString("base64url"),tag,payload].join(".")},
      {encryptedTokens:[iv,Buffer.alloc(15).toString("base64url"),payload].join(".")} ]){
      expect(()=>f.cipher.open({...record,...patch} as EncryptedIssuerCredentialRecord,scope)).toThrow("Issuer credential authentication failed");
    }
    expect(f.cipher.open(record,scope)).toEqual(tokens);
  });
});
