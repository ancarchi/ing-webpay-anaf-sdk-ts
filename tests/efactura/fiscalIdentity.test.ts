/**
 * @file Synthetic regression tests for the public financial and fiscal SDK.
 * @remarks No real merchants, customers, bank credentials, or production services are used.
 */

import { hasValidCuiChecksum, normalizeCui } from "../../src/modules/efactura/fiscalIdentity";
import { isoCountyCode, ciusCityName, normalizeNationalIdCard, normalizeCnp } from "../../src/modules/efactura/fiscalIdentity";
import { syntheticCnp, invalidSyntheticCnp } from "../helpers/syntheticFiscalIds";

describe("ANAF fiscal CUI", () => {
  it("Accepts synthetic checksum-valid business IDs and rejects mismatched controls", () => {

    expect(hasValidCuiChecksum("12345674")).toBe(true);
    expect(hasValidCuiChecksum("12345675")).toBe(false);
    expect(hasValidCuiChecksum("12345670")).toBe(false);
  });

  it("Rejects a business identifier previously refused by the checksum rules", () => {

    expect(hasValidCuiChecksum("87654321")).toBe(false);

    expect(hasValidCuiChecksum("87654329")).toBe(true);
  });

  it("Normalizes RO tax prefixes and whitespace without changing digits", () => {
    expect(normalizeCui(" ro 12345674 ")).toBe("12345674");
    expect(normalizeCui("RO12345674")).toBe("12345674");
  });

  it("Rejects empty, alphabetic or overlong business tax identifiers", () => {
    expect(normalizeCui("")).toBeNull();
    expect(normalizeCui("ABC")).toBeNull();
    expect(normalizeCui("12345678901234")).toBeNull();
  });

  it("Does not accept the individual placeholder as a business tax identifier", () => {


    expect(normalizeCui("0".repeat(13))).toBeNull();
  });
});

describe("ANAF county and city normalization", () => {
  it("Maps Romanian county names to ISO 3166-2:RO codes", () => {
    expect(isoCountyCode("CJ")).toBe("RO-CJ");
    expect(isoCountyCode("cluj")).toBe("RO-CJ");
    expect(isoCountyCode("MUNICIPIUL BUCUREŞTI")).toBe("RO-B");
    expect(isoCountyCode("RO-B")).toBe("RO-B");
  });

  it("Does not fabricate an unknown county code", () => {
    expect(isoCountyCode("Wallonia")).toBeNull();
    expect(isoCountyCode("")).toBeNull();
  });

  it("Normalizes Bucharest boroughs for CIUS-RO Schematron", () => {

    expect(ciusCityName("Sector 6 Mun. Bucureşti", "RO-B")).toBe("SECTOR6");
    expect(ciusCityName("sector 1", "RO-B")).toBe("SECTOR1");
    expect(ciusCityName("SECTOR3", "RO-B")).toBe("SECTOR3");
  });

  it("Preserves locality outside Bucharest", () => {
    expect(ciusCityName("Cluj-Napoca", "RO-CJ")).toBe("Cluj-Napoca");
  });

  it("Returns null for Bucharest addresses lacking a recognizable borough", () => {


    expect(ciusCityName("Bucuresti", "RO-B")).toBeNull();
    expect(ciusCityName("Sector 9", "RO-B")).toBeNull();
  });
});

describe("ANAF personal identifier", () => {
  it("Accepts a correctly formatted synthetic personal identifier", () => {
    expect(normalizeCnp(syntheticCnp("190010141001"))).toBe(syntheticCnp("190010141001"));

    expect(normalizeCnp(" " + syntheticCnp("190010141001") + " ")).toBe(syntheticCnp("190010141001"));
  });

  it("Rejects invalid personal identifier checksums", () => {

    expect(normalizeCnp(invalidSyntheticCnp("190010141001"))).toBeNull();
    expect(normalizeCnp("9".repeat(13))).toBeNull();
  });

  it("Rejects impossible calendar dates even with valid checksum", () => {

    expect(normalizeCnp(syntheticCnp("190130141001"))).toBeNull();
    expect(normalizeCnp(syntheticCnp("190123241001"))).toBeNull();
    expect(normalizeCnp(syntheticCnp("190010041001"))).toBeNull();
  });

  it("Honors leap-year rules for the encoded century", () => {

    expect(normalizeCnp(syntheticCnp("196022941001"))).toBe(syntheticCnp("196022941001"));
    expect(normalizeCnp(syntheticCnp("500022941001"))).toBe(syntheticCnp("500022941001"));
    expect(normalizeCnp(syntheticCnp("197022941001"))).toBeNull();
    expect(normalizeCnp(syntheticCnp("100022941001"))).toBeNull();
  });

  it("Rejects invalid month lengths", () => {
    expect(normalizeCnp(syntheticCnp("190023041001"))).toBeNull();
    expect(normalizeCnp(syntheticCnp("190043141001"))).toBeNull();
  });

  it("Rejects invalid initial digits but accepts eligible foreign taxpayer codes", () => {
    expect(normalizeCnp(syntheticCnp("090010141001"))).toBeNull();
    expect(normalizeCnp(syntheticCnp("900010141001"))).toBe(syntheticCnp("900010141001"));
  });

  it("Allows county placeholder digits accepted by validation rules", () => {


    expect(normalizeCnp(syntheticCnp("190010100101"))).toBe(syntheticCnp("190010100101"));
  });

  it("Rejects invalid identifier lengths and consumer placeholders", () => {
    expect(normalizeCnp("")).toBeNull();
    expect(normalizeCnp("190010141001")).toBeNull();
    expect(normalizeCnp(syntheticCnp("190010141001") + "2")).toBeNull();

    expect(normalizeCnp("0".repeat(13))).toBeNull();
  });
});

describe("National identity card normalization", () => {
  it("Normalizes the documented letters-and-digits structure", () => {
    expect(normalizeNationalIdCard("cj", "123456")).toBe("CJ123456");
    expect(normalizeNationalIdCard(" CJ ", " 123456 ")).toBe("CJ123456");
  });

  it("Rejects malformed national identity card numbers", () => {
    expect(normalizeNationalIdCard("C", "123456")).toBeNull();
    expect(normalizeNationalIdCard("CJ1", "123456")).toBeNull();
    expect(normalizeNationalIdCard("C1", "123456")).toBeNull();
    expect(normalizeNationalIdCard("CJ", "12345")).toBeNull();
    expect(normalizeNationalIdCard("CJ", "1234567")).toBeNull();
    expect(normalizeNationalIdCard("CJ", "12345A")).toBeNull();
    expect(normalizeNationalIdCard("", "")).toBeNull();
  });
});

it("checks checksum remainder-ten boundaries and empty localities",()=>{
  expect(hasValidCuiChecksum("x")).toBe(false);
  // Generate a synthetic body with remainder ten using independent arithmetic.
  const weights=[7,5,3,2,1,7,5,3,2];
  const bodies=Array.from({length:100},(_,i)=>String(i+10));
  const body=bodies.find(b=>Array.from(b.padStart(9,"0")).reduce((s,c,i)=>s+Number(c)*weights[i],0)*10%11===10)!;
  expect(hasValidCuiChecksum(body+"0")).toBe(true);
  expect(hasValidCuiChecksum(body+"1")).toBe(false);
  expect(ciusCityName(" ","RO-CJ")).toBeNull();
  const personalWeights=[2,7,9,1,4,6,3,5,8,2,7,9];
  const personal=Array.from({length:100},(_,i)=>"190010141"+String(i).padStart(3,"0")).find(b=>Array.from(b).reduce((s,c,i)=>s+Number(c)*personalWeights[i],0)%11===10)!;
  expect(normalizeCnp(syntheticCnp(personal))).toBe(personal+"1");
});
