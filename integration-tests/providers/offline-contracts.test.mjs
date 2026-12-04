/**
 * Provider contract tests against the actual compiled SDK and injected fake fetch.
 * Zero real network I/O, no payment registration or fiscal submission.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
const require = createRequire(import.meta.url);
const root = dirname(fileURLToPath(import.meta.url));
const { IngWebPay, ANAFEfactura } = require("../../dist/index.js");
function mockedResponse(body, contentType = "application/json") {
  return {
    ok: true, status: 200, redirected: false,
    headers: { get: key => key === "content-type" ? contentType : null },
    text: async () => body,
    arrayBuffer: async () => new TextEncoder().encode(body).buffer,
  };
}
test("ING UAT status contract sends one authenticated fixed-host query and no charge", async () => {
  const calls=[];
  const fakeFetch=async (url, opts) => {
    calls.push({url:String(url),opts});
    return mockedResponse(JSON.stringify({
      errorCode:"0", orderStatus:"0", orderNumber:"SYNT-ORDER-1",
      amount:1200, depositAmount:0, currency:946,
    }));
  };
  const client=IngWebPay.createIngWebPayClient({
    userName:"synthetic-user", password:"synthetic-password", production:false,
    merchantSuppliesOrderNumber:false, reverseEnabled:false,
  },fakeFetch);
  const state=await client.status("synthetic-bank-order");
  assert.equal(calls.length,1);
  assert.equal(calls[0].url,
    "https://securepay-uat.ing.ro/mpi_uat/rest/getOrderStatusExtended.do");
  assert.equal(calls[0].opts.method,"POST"); // ING status query is a POST-form API call, read-only in purpose
  assert.equal(calls[0].opts.redirect,"error");
  assert.equal(calls[0].opts.credentials,"omit");
  assert.equal(calls[0].opts.cache,"no-store");
  assert.equal(calls[0].opts.referrerPolicy,"no-referrer");
  assert.equal(calls[0].opts.body.get("orderId"),"synthetic-bank-order");
  assert.equal(calls[0].opts.body.get("userName"),"synthetic-user");
  assert.equal(state.orderStatus,0);
  assert.equal(state.currency,"RON");
  assert.equal(state.depositAmountMinor,0);
});
test("ANAF TEST list and status use only GET against OAuth test endpoints",async()=>{
  const calls=[];
  const fakeFetch=async(url,opts)=>{
    const u=new URL(String(url));
    calls.push({u,opts});
    assert.equal(u.origin,"https://webserviceapl.anaf.ro");
    assert.ok(u.pathname.startsWith("/test/FCTEL/rest/"));
    assert.equal(opts.method??"GET","GET");
    assert.equal(opts.redirect,"error");
    assert.equal(opts.credentials,"omit");
    assert.equal(opts.cache,"no-store");
    assert.equal(opts.referrerPolicy,"no-referrer");
    assert.equal(opts.headers.authorization,"Bearer synthetic-only-token");
    if(u.pathname.endsWith("/listaMesajeFactura")){
      assert.equal(u.searchParams.get("zile"),"1");
      assert.equal(u.searchParams.get("cif"),"12345674");
      return mockedResponse(JSON.stringify({mesaje:[{
        id:"9217958",id_solicitare:"3828",tip:"FACTURA TRIMISA",
        data_creare:"202608251140",detalii:"synthetic",
      }]}));
    }
    if(u.pathname.endsWith("/stareMesaj")){
      assert.equal(u.searchParams.get("id_incarcare"),"3828");
      return mockedResponse('<header stare="in prelucrare"/>',"application/xml");
    }
    throw Error("Unexpected SDK endpoint");
  };
  const client=ANAFEfactura.createAnafClient({
    token:"synthetic-only-token",cui:"12345674",production:false,
  },fakeFetch);
  assert.equal((await client.listMessages(1))[0].id,"9217958");
  assert.equal((await client.status("3828")).status,"in prelucrare");
  assert.equal(calls.length,2);
});
test("ANAF rejects a fake HTTP-200 provider error as false empty inbox",async()=>{
  let calls=0;
  const fakeFetch=async()=>{
    calls++;
    return mockedResponse(JSON.stringify({eroare:"Nu aveti drept de interogare"}));
  };
  const client=ANAFEfactura.createAnafClient({
    token:"synthetic-only-token",cui:"12345674",production:false,
  },fakeFetch);
  await assert.rejects(client.listMessages(1),{name:"AnafAmbiguousError"});
  assert.equal(calls,1);
});
test("manual provider runner exits before fetching without authorization or secrets",()=>{
  const runner=join(root,"sandbox-readonly.mjs");
  const base={...process.env,SDK_PROVIDER_ENVIRONMENT:"uat",
    SDK_PROVIDER_READONLY_APPROVED:"",
    SDK_ING_UAT_USER:"",SDK_ING_UAT_PASSWORD:"",
    SDK_ING_UAT_ORDER_ID:"",SDK_ANAF_TEST_ACCESS_TOKEN:"",
    SDK_ANAF_TEST_ISSUER_CUI:""};
  for(const provider of ["ing","anaf"]){
    const withoutApproval=spawnSync(process.execPath,[runner,provider],{
      env:base,encoding:"utf8",timeout:5000,
    });
    assert.notEqual(withoutApproval.status,0);
    assert.match(withoutApproval.stderr,/authorization phrase is required/);
    const withoutSecrets=spawnSync(process.execPath,[runner,provider],{
      env:{...base,SDK_PROVIDER_READONLY_APPROVED:"I_HAVE_AUTHORIZED_READ_ONLY_UAT_TESTS"},
      encoding:"utf8",timeout:5000,
    });
    assert.notEqual(withoutSecrets.status,0);
    assert.match(withoutSecrets.stderr,/Missing protected environment variable/);
  }
});
