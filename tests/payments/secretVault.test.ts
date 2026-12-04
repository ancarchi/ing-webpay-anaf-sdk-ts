import { randomBytes, createHmac } from "node:crypto";
import { createSecretVault } from "../../src/modules/payments/safety/secretVault";

const key1 = Buffer.alloc(32, 11);
const key2 = Buffer.alloc(32, 22);
const fingerprintKey = Buffer.alloc(32, 33);
const make = (activeKeyId: string) => createSecretVault({
  activeKeyId,
  keys: { v1: key1, v2: key2 },
  fingerprintKey,
  purpose: "recurring-binding",
});
describe("opaque recurring payment binding vault", () => {
  it("round-trips and retains access to old versions after rotation", () => {
    const encrypted = make("v1").encrypt("opaque-bank-binding", "merchant:one");
    expect(encrypted.envelope).not.toContain("opaque-bank-binding");
    expect(make("v2").decrypt(encrypted, "merchant:one")).toBe("opaque-bank-binding");
    expect(make("v2").encrypt("opaque-bank-binding", "merchant:one").keyId).toBe("v2");
  });
  it("rejects a different account scope, a tampered ciphertext and missing keys", () => {
    const vault = make("v1");
    const encrypted = vault.encrypt("binding", "merchant:one");
    expect(() => vault.decrypt(encrypted, "merchant:two")).toThrow();
    expect(() => vault.decrypt({ ...encrypted, envelope: encrypted.envelope.slice(0, -3) + "!!!" }, "merchant:one")).toThrow();
    expect(() => createSecretVault({ activeKeyId: "missing", keys: { v1: key1 }, fingerprintKey, purpose: "recurring-binding" })).toThrow();
  });
  it("uses a scoped keyed fingerprint that does not reveal the binding", () => {
    const vault = make("v1");
    const hash = vault.fingerprint("binding", "merchant:one");
    expect(hash).toHaveLength(64);
    expect(hash).toBe(vault.fingerprint("binding", "merchant:one"));
    expect(hash).not.toBe(vault.fingerprint("binding", "merchant:two"));
    expect(() => vault.encrypt("", "merchant:one")).toThrow();
  });
});

describe("vault configuration and envelope boundaries",()=>{
  const config={activeKeyId:"v1",keys:{v1:key1},fingerprintKey,purpose:"binding"};
  it.each([{activeKeyId:"bad key"},{purpose:"bad purpose"},{keys:{"bad key":key1}},{keys:{v1:Buffer.alloc(31)}},{fingerprintKey:Buffer.alloc(31)}])("rejects invalid configuration %#",patch=>{
    expect(()=>createSecretVault({...config,...patch} as Parameters<typeof createSecretVault>[0])).toThrow();
  });
  it("rejects oversized references, invalid scope, unknown versions and malformed envelopes",()=>{
    const v=createSecretVault(config);const e=v.encrypt("binding","merchant");
    expect(()=>v.encrypt("x".repeat(4097),"merchant")).toThrow();
    expect(()=>v.encrypt("binding","")).toThrow();
    expect(()=>v.decrypt(e,"bad scope")).toThrow();
    expect(()=>v.decrypt({...e,keyId:"missing"},"merchant")).toThrow();
    const [iv,tag,payload]=e.envelope.split(".");
    for(const envelope of ["invalid",[iv,tag].join("."),["AA",tag,payload].join("."),[iv,"AA",payload].join("."),[iv,tag,Buffer.alloc(8193).toString("base64url")].join(".")])
      expect(()=>v.decrypt({...e,envelope},"merchant")).toThrow();
  });
});

describe("Python backport: immutable vault and independent fingerprint",()=>{
  it("binds purpose, active key and fingerprint key at construction",()=>{
    const config={activeKeyId:"v1",keys:{v1:Buffer.alloc(32,17),v2:Buffer.alloc(32,18)},fingerprintKey:Buffer.alloc(32,19),purpose:"fixture"};
    const vault=createSecretVault(config),scope="fixture-account",value="synthetic-é-reference";
    const expected=createHmac("sha256",Buffer.alloc(32,19)).update("ing-webpay:fixture:fixture-account").update(Buffer.from([0])).update(value).digest("hex");
    config.activeKeyId="v2";config.purpose="foreign";config.fingerprintKey.fill(0);config.keys.v1.fill(0);
    expect(vault.fingerprint(value,scope)).toBe(expected);
    const sealed=vault.encrypt(value,scope);
    expect(sealed.keyId).toBe("v1");expect(vault.decrypt(sealed,scope)).toBe(value);
    const leadingBom="\ufeffsynthetic";
    expect(vault.decrypt(vault.encrypt(leadingBom,scope),scope)).toBe(leadingBom);
  });
  it("rejects reused or shared keys, malformed text and noncanonical envelopes",()=>{
    const key=Buffer.alloc(32,17);
    expect(()=>createSecretVault({activeKeyId:"v1",keys:{v1:key},fingerprintKey:key,purpose:"fixture"})).toThrow();
    expect(()=>createSecretVault({activeKeyId:"v1",keys:{v1:new Uint8Array(new SharedArrayBuffer(32))},fingerprintKey:Buffer.alloc(32,19),purpose:"fixture"})).toThrow();
    const vault=make("v1"),value=vault.encrypt("binding","merchant");
    for(const bad of ["", "x".repeat(4097), "\ud800", "€".repeat(3000)]){
      expect(()=>vault.encrypt(bad,"merchant")).toThrow();expect(()=>vault.fingerprint(bad,"merchant")).toThrow();
    }
    const parts=value.envelope.split(".");parts[0]+="=";
    expect(()=>vault.decrypt({...value,envelope:parts.join(".")},"merchant")).toThrow();
    const getter=jest.fn(()=>value.envelope);
    expect(()=>vault.decrypt(Object.defineProperty({...value},"envelope",{enumerable:true,get:getter}),"merchant")).toThrow();
    expect(getter).not.toHaveBeenCalled();
  });
});


describe("Vault independent admission and authenticated envelope validation",()=>{
  const config={activeKeyId:"v1",keys:{v1:key1},fingerprintKey,purpose:"binding"};
  it("rejects malformed configuration records at their owning boundary",()=>{
    const trap=jest.fn(()=>{throw Error("unexpected trap");});
    const malformed=[null,123,Object.assign([],{...config}),new Proxy(config,{ownKeys:trap}),
      {...config,[Symbol("foreign")]:true},Object.defineProperty({...config},"hidden",{value:true}),
      {...config,keys:null},{...config,keys:123}];
    for(const raw of malformed)expect(()=>createSecretVault(raw as unknown as Parameters<typeof createSecretVault>[0])).toThrow("Invalid key ID or encryption purpose");
    expect(trap).not.toHaveBeenCalled();
    for(const keys of [{},Object.fromEntries(Array.from({length:65},(_,i)=>["v"+(i+1),key1]))]){
      expect(()=>createSecretVault({...config,keys})).toThrow("Expected named 256-bit keys");
    }
    const plain=Object.assign(Object.create(null),config) as typeof config;
    expect(createSecretVault(plain).activeKeyId).toBe("v1");
  });
  it("rejects invalid ciphertext records before inspecting encrypted fields",()=>{
    const v=make("v1"),value=v.encrypt("binding","merchant");
    const trap=jest.fn(()=>{throw Error("unexpected trap");});
    const malformed=[null,123,Object.assign([],{...value}),new Proxy(value,{ownKeys:trap}),
      {...value,[Symbol("foreign")]:1},Object.defineProperty({...value},"hidden",{value:1}),
      {...value,keyId:123},{...value,envelope:123},{...value,extra:true},{...value,envelope:"x".repeat(11001)}];
    for(const raw of malformed)expect(()=>v.decrypt(raw as unknown as typeof value,"merchant")).toThrow("Invalid ciphertext envelope");
    expect(trap).not.toHaveBeenCalled();
    expect(v.decrypt(Object.assign(Object.create(null),value),"merchant")).toBe("binding");
  });
  it("rejects independent envelope structure and binary size failures with precise errors",()=>{
    const v=make("v1"),value=v.encrypt("binding","merchant"),[iv,tag,payload]=value.envelope.split(".");
    for(const envelope of [[iv,tag,""].join("."),[iv,tag,payload+"="].join("."),[iv,tag,payload,"x"].join(".")]){
      expect(()=>v.decrypt({...value,envelope},"merchant")).toThrow("Invalid ciphertext envelope");
    }
    for(const envelope of [[Buffer.alloc(11).toString("base64url"),tag,payload].join("."),[iv,Buffer.alloc(15).toString("base64url"),payload].join("."),[iv,tag,Buffer.alloc(8193).toString("base64url")].join(".")]){
      expect(()=>v.decrypt({...value,envelope},"merchant")).toThrow("Invalid ciphertext parameters");
    }
    expect(()=>v.fingerprint("binding","x".repeat(129))).toThrow("Invalid account scope");
  });
});
