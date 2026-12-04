import { createFiscalBuyerCipher, displayFiscalBuyer, snapshotFiscalBuyer, restoreFiscalBuyer, validateFiscalBuyer } from "../../src/modules/efactura/fiscalBuyer";

const company = { type: "company" as const, name: "Example Vendor LLC", companyCui: "12345674",
  street: "Example Avenue 12", city: "Cluj-Napoca", county: "CJ" };
const person = { type: "individual" as const, name: "Sample Customer",
  street: "Example Street 1", city: "Sector 3", county: "B" };

describe("fiscal buyer intake before payment", () => {
  it("collects all missing fields and declines to fabricate a taxpayer", () => {
    const result = validateFiscalBuyer({ ...company, name: "", street: "", companyCui: "invalid", city: "", county: "wrong" });
    expect(result.kind).toBe("invalid");
    if (result.kind === "invalid") expect(result.fields).toEqual(expect.arrayContaining(["name", "street", "companyCui", "county", "city"]));
  });
  it("normalizes valid issuer and buyer addresses and business IDs", () => {
    const result = validateFiscalBuyer(company);
    expect(result.kind).toBe("valid");
    if (result.kind === "valid") {
      expect(result.profile.type).toBe("company");
      expect(result.profile.county).toBe("RO-CJ");
      expect(displayFiscalBuyer(result.profile).companyCui).toBe("12345674");
    }
  });
  it("allows B2C without an optional national identifier by default", () => {
    const result = validateFiscalBuyer(person);
    expect(result.kind).toBe("valid");
    if (result.kind === "valid") {
      expect(result.profile.city).toBe("SECTOR3");
      const stored = snapshotFiscalBuyer(result.profile, { seal: () => { throw new Error("should not encrypt"); } });
      expect(stored).not.toHaveProperty("encryptedPersonalTaxId");
      expect(stored).not.toHaveProperty("personalTaxId");
    }
    const strict = validateFiscalBuyer(person, { requireIndividualTaxId: true });
    expect(strict.kind).toBe("invalid");
  });
  it("rejects a capital-city address with no sector", () => {
    expect(validateFiscalBuyer({ ...person, city: "Bucuresti" }).kind).toBe("invalid");
  });
  it("prevents cross-account decrypts and never includes plaintext sensitive IDs in snapshots", () => {
    const key = Buffer.alloc(32, 7);
    // Synthetic checksum-valid identifier built from a fictional date and deterministic control digit.
    const first12 = "500010101001";
    const weights = [2,7,9,1,4,6,3,5,8,2,7,9];
    const sum = first12.split("").reduce((n, v, i) => n + Number(v) * weights[i], 0) % 11;
    const taxId = first12 + String(sum === 10 ? 1 : sum);
    const valid = validateFiscalBuyer({ ...person, personalTaxId: taxId });
    expect(valid.kind).toBe("valid");
    if (valid.kind !== "valid") return;
    const cipher = createFiscalBuyerCipher(key, "merchant:one", "invoice:1");
    const stored = snapshotFiscalBuyer(valid.profile, cipher);
    expect(JSON.stringify(stored)).not.toContain(taxId);
    expect(cipher.open(stored.encryptedPersonalTaxId!)).toBe(taxId);
    const other = createFiscalBuyerCipher(key, "merchant:two", "invoice:1");
    expect(() => other.open(stored.encryptedPersonalTaxId!)).toThrow(/authentication failed/);
    expect(displayFiscalBuyer(valid.profile).personalTaxId).not.toBe(taxId);
  });
});

describe("buyer snapshot restoration",()=>{
  it("round-trips corporate and anonymous individual profiles",()=>{
    for(const input of [company,person]) {
      const v=validateFiscalBuyer(input);
      if(v.kind!=="valid")throw Error("fixture invalid");
      const cipher=createFiscalBuyerCipher(Buffer.alloc(32,7),"account","document");
      expect(restoreFiscalBuyer(snapshotFiscalBuyer(v.profile,cipher),cipher)).toEqual(v);
    }
  });
  it("rejects confused corporate/personal identity and malformed records",()=>{
    const cipher=createFiscalBuyerCipher(Buffer.alloc(32,7),"account","document");
    expect(restoreFiscalBuyer({...company,encryptedPersonalTaxId:"wrong"},cipher).kind).toBe("invalid");
    expect(restoreFiscalBuyer({...person,personalTaxId:"raw"},cipher).kind).toBe("invalid");
    expect(restoreFiscalBuyer({...person,county:123},cipher).kind).toBe("invalid");
  });
  it("separates scope components even with delimiter collisions",()=>{
    const a=createFiscalBuyerCipher(Buffer.alloc(32,7),"a:b","c");
    const b=createFiscalBuyerCipher(Buffer.alloc(32,7),"a","b:c");
    const taxId="500010101001"+String("500010101001".split("").reduce((n,v,i)=>n+Number(v)*[2,7,9,1,4,6,3,5,8,2,7,9][i],0)%11===10?1:"500010101001".split("").reduce((n,v,i)=>n+Number(v)*[2,7,9,1,4,6,3,5,8,2,7,9][i],0)%11);
    const stored=a.seal(taxId);
    expect(a.open(stored)).toBe(taxId);
    expect(()=>b.open(stored)).toThrow(/authentication failed/);
    expect(restoreFiscalBuyer({...person,encryptedPersonalTaxId:stored},a).kind).toBe("valid");
    expect(restoreFiscalBuyer({...person,encryptedPersonalTaxId:stored},b).kind).toBe("invalid");
  });
});

describe("fiscal buyer branch and ciphertext validation",()=>{
  it("rejects each invalid runtime and optional identity field",()=>{
    for(const patch of [{name:"x".repeat(201)},{name:"A\u0001B"},{street:"x".repeat(256)},{street:"A\u0001B"},{registrationNumber:123},{registrationNumber:"x".repeat(65)},{registrationNumber:"A\u0001B"},{city:"x".repeat(129)},{type:"unknown"}]){
      expect(validateFiscalBuyer({...company,...patch} as typeof company).kind).toBe("invalid");
    }
    for(const patch of [{personalTaxId:123},{personalTaxId:"invalid"}])expect(validateFiscalBuyer({...person,...patch} as typeof person).kind).toBe("invalid");
    expect(validateFiscalBuyer({...company,registrationNumber:" J-TEST "})).toMatchObject({kind:"valid",profile:{registrationNumber:"J-TEST"}});
  });
  it("rejects invalid encryption configuration and malformed envelopes",()=>{
    const key=Buffer.alloc(32,7);
    for(const [k,a,r] of [[Buffer.alloc(31),"acct","doc"],[key,"bad scope","doc"],[key,"acct",""]] as const)
      expect(()=>createFiscalBuyerCipher(k,a,r)).toThrow();
    const cipher=createFiscalBuyerCipher(key,"acct","doc");
    expect(()=>cipher.seal("invalid")).toThrow();
    for(const envelope of ["v1.AA.AA.AA","v2.AA.AA","v2.AA.AA.!!!","v2.AA.AA.AA","x".repeat(257),null])
      expect(()=>cipher.open(envelope as string)).toThrow();
    const invalid="1".repeat(13);expect(()=>cipher.open(cipher.seal(invalid))).toThrow();
  });
  it("rejects invalid archived profiles and checks decrypted identifier independently",()=>{
    const cipher={open:jest.fn(()=>"invalid")};
    for(const snapshot of [null,[],{...company,type:"unknown"},{...company,companyCui:123},{...company,registrationNumber:123},{...person,registrationNumber:"J-TEST"},{...person,companyCui:"12345674"},{...person,encryptedPersonalTaxId:123},{...person,encryptedPersonalTaxId:"opaque"}]){
      expect(restoreFiscalBuyer(snapshot,cipher).kind).toBe("invalid");
    }
  });
});

it("reports exact individual invalid fields even when every other field is valid",()=>{
  for(const [patch,fields] of [[{name:123},["profile"]],[{street:123},["profile"]],[{city:123},["profile"]],[{county:123},["profile"]],[{name:"A"},["name"]],[{name:""},["name"]],[{street:""},["street"]],[{companyCui:123},["companyCui"]],[{registrationNumber:123},["registrationNumber"]]] as const){
    expect(validateFiscalBuyer({...company,...patch} as unknown as typeof company)).toEqual({kind:"invalid",fields});
  }
  for(const patch of [{personalTaxId:123},{personalTaxId:"bad"}]){
    expect(validateFiscalBuyer({...person,...patch} as unknown as typeof person)).toEqual({kind:"invalid",fields:["personalTaxId"]});
  }
  expect(displayFiscalBuyer(person)).toMatchObject({companyCui:null,personalTaxId:null});
  expect(displayFiscalBuyer(company)).toMatchObject({companyCui:company.companyCui,personalTaxId:null});
});
it("rejects each malformed archived identity at the snapshot boundary before decrypting",()=>{
  const cipher={open:jest.fn(()=>"invalid")};
  for(const patch of [{name:123},{street:123},{city:123},{county:123},{personalTaxId:undefined},{companyCui:undefined},{registrationNumber:undefined},{encryptedPersonalTaxId:123}]){
    expect(restoreFiscalBuyer({...person,...patch},cipher)).toEqual({kind:"invalid",fields:["snapshot"]});
  }
  for(const patch of [{companyCui:123},{encryptedPersonalTaxId:undefined},{registrationNumber:123}]){
    expect(restoreFiscalBuyer({...company,...patch},cipher)).toEqual({kind:"invalid",fields:["snapshot"]});
  }
  expect(cipher.open).not.toHaveBeenCalled();
  expect(restoreFiscalBuyer({...person,encryptedPersonalTaxId:"opaque"},cipher)).toEqual({kind:"invalid",fields:["snapshot"]});
  expect(cipher.open).toHaveBeenCalledWith("opaque");
});

describe("buyer privacy and independent snapshot shape",()=>{
  it("masks exactly the middle nine digits of a generated valid identifier and never masks a company",()=>{
    const first12="500010101001",weights=[2,7,9,1,4,6,3,5,8,2,7,9];
    const control=first12.split("").reduce((sum,d,i)=>sum+Number(d)*weights[i],0)%11;
    const taxId=first12+String(control===10?1:control);
    const v=validateFiscalBuyer({...person,personalTaxId:taxId});
    if(v.kind!=="valid")throw Error("synthetic fixture invalid");
    const display=displayFiscalBuyer(v.profile);
    expect(display.personalTaxId).toBe(taxId.slice(0,2)+"*********"+taxId.slice(-2));
    expect(display.companyCui).toBeNull();
    expect(JSON.stringify(display)).not.toContain(taxId);
    expect(displayFiscalBuyer(company)).toMatchObject({companyCui:company.companyCui,personalTaxId:null});
  });
  it("rejects primitive snapshots and array-shaped snapshots before decrypting even if they carry valid fields",()=>{
    const open=jest.fn(()=>"invalid");
    for(const raw of [false,1,"snapshot",Object.assign([],person,{encryptedPersonalTaxId:"opaque"})]){
      expect(restoreFiscalBuyer(raw,{open})).toEqual({kind:"invalid",fields:["snapshot"]});
    }
    expect(open).not.toHaveBeenCalled();
  });
});


describe("Independent fiscal buyer identity and encrypted envelope admission",()=>{
  it("rejects nonrecord buyer input and invalid company identity even with a valid locality",()=>{
    for(const raw of [null,123,"buyer"]){
      expect(validateFiscalBuyer(raw as unknown as typeof person)).toEqual({kind:"invalid",fields:["profile"]});
    }
    expect(validateFiscalBuyer({...company,companyCui:"invalid"})).toEqual({kind:"invalid",fields:["companyCui"]});
    expect(validateFiscalBuyer({...person,name:""})).toEqual({kind:"invalid",fields:["name"]});
  });
  it("never accepts a different envelope version or an extra segment with authentic ciphertext",()=>{
    const cipher=createFiscalBuyerCipher(Buffer.alloc(32,7),"account","document");
    const first12="500010101001",remainder=first12.split("").reduce((n,v,i)=>n+Number(v)*[2,7,9,1,4,6,3,5,8,2,7,9][i],0)%11;
    const taxId=first12+String(remainder===10?1:remainder);
    const sealed=cipher.seal(taxId);
    expect(cipher.open(sealed)).toBe(taxId);
    const [,iv,tag,payload]=sealed.split(".");
    for(const envelope of [["v1",iv,tag,payload].join("."),[sealed,"extra"].join("."),
      ["v2",iv,tag,payload+"="].join("."),["v2",Buffer.alloc(11).toString("base64url"),tag,payload].join("."),
      ["v2",iv,Buffer.alloc(15).toString("base64url"),payload].join(".")]){
      expect(()=>cipher.open(envelope)).toThrow("Fiscal buyer identity authentication failed");
    }
  });
  it("rejects malformed restored buyer structures without calling decryption",()=>{
    const open=jest.fn(()=>{throw Error("must not decrypt");});
    for(const raw of [null,123,Object.assign([],{...person,encryptedPersonalTaxId:"opaque"})]){
      expect(restoreFiscalBuyer(raw,{open})).toEqual({kind:"invalid",fields:["snapshot"]});
    }
    expect(open).not.toHaveBeenCalled();
  });
});
