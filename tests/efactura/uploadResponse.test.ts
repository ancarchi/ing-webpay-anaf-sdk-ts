import { parseAnafUploadAcknowledgement } from "../../src/modules/efactura/uploadResponse";

describe("strict ANAF upload acknowledgement", () => {
  it("accepts only a confirmed status and valid upload index", () => {
    expect(parseAnafUploadAcknowledgement('<header ExecutionStatus="0" index_incarcare="12345"/>'))
      .toEqual({ kind: "accepted", uploadIndex: "12345" });
    expect(parseAnafUploadAcknowledgement('<?xml version="1.0"?><header xmlns="x" ExecutionStatus="0" index_incarcare="12345"/>'))
      .toEqual({ kind: "accepted", uploadIndex: "12345" });
  });
  it.each([
    '<header ExecutionStatus="1" index_incarcare="12345"/>',
    '<header ExecutionStatus="0"/>',
    '<header index_incarcare="12345"/>',
    '<header ExecutionStatus="0" index_incarcare="12345" index_incarcare="999"/>',
    '<header ExecutionStatus="0" ExecutionStatus="1" index_incarcare="12345"/>',
    '<html><header ExecutionStatus="0" index_incarcare="12345"/></html>',
    '<header ExecutionStatus="0" index_incarcare="../../etc/passwd"/>',
    '<!DOCTYPE header><header ExecutionStatus="0" index_incarcare="12345"/>',
    "",
  ])("fails closed for unverified provider responses (case %#)", xml => {
    expect(parseAnafUploadAcknowledgement(xml).kind).toBe("unverified");
  });
});

it.each([
  '<header ExecutionStatus="0" index_incarcare="12345"/>trailing',
  '<header ExecutionStatus="0" index_incarcare="12345">',
  '<header ExecutionStatus="0" index_incarcare="12345"><Errors/></header>',
  '<header ExecutionStatus="0" index_incarcare="12345" errorMessage="rejected"/>',
  '<header ExecutionStatus="0" index_incarcare="12345" broken/>',
  '<header ExecutionStatus="0" index_incarcare="12345" other="a" other="b"/>',
  '<header note=\' ExecutionStatus="0" index_incarcare="12345" \'/>',
  '<bad:header ExecutionStatus="0" index_incarcare="12345"/>',
])("rejects malformed or contradictory acknowledgement %s",xml=>{
  expect(parseAnafUploadAcknowledgement(xml).kind).toBe("unverified");
});
it("accepts a complete empty paired header and single quoted attributes",()=>{
  expect(parseAnafUploadAcknowledgement("<header ExecutionStatus='0' index_incarcare='12345'></header>")).toEqual({kind:"accepted",uploadIndex:"12345"});
});

it("accepts explicitly bound namespace and rejects other qualified attribute names",()=>{
  expect(parseAnafUploadAcknowledgement('<a:header xmlns:a="urn:synthetic" ExecutionStatus="0" index_incarcare="12345"/>')).toEqual({kind:"accepted",uploadIndex:"12345"});
  expect(parseAnafUploadAcknowledgement('<a:header xmlns:a="urn:synthetic" a:extra="x" ExecutionStatus="0" index_incarcare="12345"/>').kind).toBe("unverified");
  expect(parseAnafUploadAcknowledgement('<header a:extra="x" ExecutionStatus="0" index_incarcare="12345"/>').kind).toBe("unverified");
});
