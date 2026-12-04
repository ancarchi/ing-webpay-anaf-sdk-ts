import {spawnSync} from "node:child_process";
import {readFileSync} from "node:fs";
import {resolve} from "node:path";
import ts from "typescript";

it("strict provider JSON parser terminates on valid scalar tokens and malformed input",()=>{
  const path=resolve(__dirname,"../../src/modules/payments/gateway/ing/strictJson.ts");
  const compiled=ts.transpileModule(readFileSync(path,"utf8"),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText;
  const code=compiled+"\nconst assert=require('node:assert/strict'); const parse=exports.parseStrictProviderJson; assert.deepEqual(parse('{\\\"x\\\":2}'),{x:2}); assert.equal(parse('42'),42); assert.throws(()=>parse('true false'));";
  const result=spawnSync(process.execPath,["-e",code],{encoding:"utf8",timeout:3000,maxBuffer:1024*1024});
  expect((result.error as NodeJS.ErrnoException | undefined)?.code).not.toBe("ETIMEDOUT");
  expect(result.error).toBeUndefined();
  expect(result.status).toBe(0);
});

it("strict JSON scalar scanning preserves exact input boundaries",()=>{
  const path=resolve(__dirname,"../../src/modules/payments/gateway/ing/strictJson.ts");
  const compiled=ts.transpileModule(readFileSync(path,"utf8"),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText;
  const code=compiled+ "\nconst assert=require('node:assert/strict');const parse=exports.parseStrictProviderJson;for(const value of [0,-123.5,true,false,null,[1,2],{a:1,b:2}]){const raw=JSON.stringify(value);assert.deepEqual(parse(raw),value);assert.deepEqual(parse(raw+' '),value);}assert.throws(()=>parse('123x'));";
  const result=spawnSync(process.execPath,["-e",code],{encoding:"utf8",timeout:3000,maxBuffer:1024*1024});
  expect(result.error).toBeUndefined();expect(result.status).toBe(0);
});
