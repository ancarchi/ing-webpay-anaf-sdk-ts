/** Seeded offline properties, parser fuzz and process-local load probes. */
import assert from "node:assert/strict";
import {createRequire} from "node:module";
import {createHash,createHmac} from "node:crypto";
import {performance,monitorEventLoopDelay} from "node:perf_hooks";
import {writeFileSync,mkdirSync,readFileSync,renameSync} from "node:fs";
import {dirname,relative,join} from "node:path";
import {files,sourceIdentity,digest} from "./mutation-inventory.mjs";
const require=createRequire(import.meta.url);
globalThis.fetch=async()=>{throw Error("Network forbidden in advanced fixture");};
const sdk=require("../../dist/index.js");
const {parseStrictProviderJson}=require("../../dist/modules/payments/gateway/ing/strictJson.js");
const {parseAnafHeader}=require("../../dist/modules/efactura/anafHeader.js");
const mode=process.argv[2]??"all";
const seed=Number(process.env.SDK_TEST_SEED??"2601124");
assert(Number.isSafeInteger(seed)&&seed>0&&seed<=0xffffffff);
let state=seed>>>0;
const next=()=>{state^=state<<13;state^=state>>>17;state^=state<<5;return state>>>0;};
const int=n=>next()%n;
const text=()=>Array.from({length:int(32)+1},()=>String.fromCharCode(32+int(95))).join("");
const count=(name,fallback,max)=>{const v=Number(process.env[name]??fallback);assert(Number.isSafeInteger(v)&&v>0&&v<=max,name);return v;};
const hash=b=>createHash("sha256").update(b).digest("hex");
const root=process.cwd(),source=sourceIdentity(root);
const distManifest=()=>files(join(root,"dist")).map(p=>[relative(root,p),hash(readFileSync(p))]);
const dist=distManifest();
assert(dist.length>0&&dist.some(([p])=>p==="dist/index.js"),"Prebuilt candidate required");
const evidence={schemaVersion:2,mode,seed,node:process.version,source,distSha256:digest(dist),distFiles:dist,results:[],releaseAccepted:false};
const run=async(name,cases,fn)=>{
  const start=performance.now();
  for(let i=0;i<cases;i++){
    try{await fn(i);}catch(e){console.error(JSON.stringify({name,seed,case:i,state}));throw e;}
  }
  const row={name,cases,ms:Math.round(performance.now()-start)};
  evidence.results.push(row);console.log(JSON.stringify(row));
};
const vault=sdk.IngSecretVault.createSecretVault({activeKeyId:"test",keys:{test:Buffer.alloc(32,11)},fingerprintKey:Buffer.alloc(32,12),purpose:"synthetic"});
const chain=sdk.FinancialAudit.createFinancialAuditChain(Buffer.alloc(32,13));
const genesis=sdk.FinancialAudit.AUDIT_GENESIS_DIGEST;
async function properties(){
  const n=count("SDK_PROPERTY_CASES",10000,1000000);
  await run("property: exact deposited payment and economic/identity mismatches",n,i=>{
    const e={orderNumber:"order-"+i,amountMinor:1+int(10000000),currency:i%2?"RON":"EUR",bindingId:"binding-"+i,recurrenceId:"rec-"+i,clientId:"client-"+i};
    const p={...e,orderStatus:2,depositAmountMinor:e.amountMinor};
    assert.equal(sdk.IngExtendedStatus.verifyExtendedPaymentStatus(p,e).kind,"verified");
    for(const patch of [{orderStatus:1},{orderNumber:e.orderNumber+"x"},{amountMinor:e.amountMinor+1},{depositAmountMinor:e.amountMinor-1},{currency:e.currency==="RON"?"EUR":"RON"},{bindingId:"other"},{recurrenceId:"other"},{clientId:"other"},{depositAmountMinor:undefined}])
      assert.notEqual(sdk.IngExtendedStatus.verifyExtendedPaymentStatus({...p,...patch},e).kind,"verified");
  });
  await run("property: VAT totals vs independent bigint arithmetic",n,()=>{
    const lines=Array.from({length:1+int(8)},(_,i)=>({id:String(i),description:"Synthetic",quantity:1+int(99),unitCode:"C62",unitNetAmountMinor:1+int(100000),vatRateBasisPoints:[0,1100,2100][int(3)]}));
    let net=0n,vat=0n;
    for(const l of lines){const v=BigInt(l.quantity)*BigInt(l.unitNetAmountMinor);net+=v;vat+=(v*BigInt(l.vatRateBasisPoints)+5000n)/10000n;}
    assert.deepEqual(sdk.ANAFVatUBL.calculateFiscalTotals({lines}),{netAmountMinor:Number(net),vatAmountMinor:Number(vat),grossAmountMinor:Number(net+vat)});
  });
  await run("property: CIUS rounded line arithmetic vs scaled integer oracle",n,i=>{
    const money=minor=>String(minor/100n)+"."+String(minor%100n).padStart(2,"0");
    const number=(units,scale)=>String(Math.floor(units/scale))+"."+String(units%scale).padStart(String(scale).length-1,"0");
    const rows=Array.from({length:1+int(5)},(_,j)=>{
      const q=1+int(100000),p=1+int(100000);
      const quantity=Number(number(q,100)),unitPrice=Number(number(p,1000));
      // hundredths of quantity times thousandths of price -> minor units:
      const minor=(BigInt(q)*BigInt(p)+500n)/1000n;
      return {line:{name:"Synthetic "+j,quantity,unitPrice},minor,price:number(p,1000).replace(/0$/,"")};
    });
    const party={name:"Synthetic company",taxId:"12345674",street:"Example 1",city:"Cluj-Napoca",county:"CJ",country:"RO"};
    const credit=i%2===1,doc={kind:credit?"credit_note":"invoice",number:credit?"CN-"+i:"INV-"+i,issueDate:"2026-11-24",supplier:party,client:party,lines:rows.map(r=>({...r.line,unitPrice:credit?-r.line.unitPrice:r.line.unitPrice})),currency:"RON",vatExemptionNote:"Synthetic exemption"};
    if(credit)doc.reverse={number:"ORIGINAL-"+i,issueDate:"2026-11-23"};
    const {xml,standard}=sdk.ANAFUBL.buildCiusXml(doc);
    assert.equal(standard,credit?"CN":"UBL");
    const total=money(rows.reduce((a,r)=>a+r.minor,0n));
    for(const tag of ["TaxableAmount","TaxExclusiveAmount","TaxInclusiveAmount","PayableAmount"])
      assert.deepEqual([...xml.matchAll(new RegExp('<cbc:'+tag+' currencyID="RON">([^<]+)</cbc:'+tag+'>','g'))].map(m=>m[1]),[total]);
    const amounts=[...xml.matchAll(/<cbc:LineExtensionAmount currencyID="RON">([^<]+)<\/cbc:LineExtensionAmount>/g)].map(m=>m[1]);
    assert.deepEqual(amounts,[total,...rows.map(r=>money(r.minor))]);
    assert.deepEqual([...xml.matchAll(/<cbc:PriceAmount currencyID="RON">([^<]+)<\/cbc:PriceAmount>/g)].map(m=>m[1]),rows.map(r=>r.price));
  });
  await run("property: renewal fingerprint identity and economics",n,i=>{
    const e={accountScope:"acct-"+i,subscriptionId:"sub",periodStart:"2026-01-01",periodEnd:"2026-02-01",amountMinor:1+int(100000),currency:"RON",consentVersion:"v1"};
    const f=sdk.IngRenewalPeriod.renewalPeriodFingerprint(e);
    assert.equal(f,hash(JSON.stringify(["recurring-renewal:v1",e.accountScope,e.subscriptionId,e.periodStart,e.periodEnd,e.amountMinor,e.currency,e.consentVersion])));
    assert.equal(f,sdk.IngRenewalPeriod.renewalPeriodFingerprint({...e}));
    for(const patch of [{accountScope:"other"},{subscriptionId:"other"},{periodStart:"2026-01-02"},{periodEnd:"2026-02-02"},{amountMinor:e.amountMinor+1},{currency:"EUR"},{consentVersion:"v2"}])assert.notEqual(f,sdk.IngRenewalPeriod.renewalPeriodFingerprint({...e,...patch}));
  });
  await run("property: vault scope and tamper isolation",n,i=>{
    const scope="acct-"+i,v=text(),e=vault.encrypt(v,scope);
    assert.equal(vault.decrypt(e,scope),v);assert.throws(()=>vault.decrypt(e,scope+"x"));
    const parts=e.envelope.split("."),tag=Buffer.from(parts[1],"base64url");tag[0]^=1;parts[1]=tag.toString("base64url");
    assert.throws(()=>vault.decrypt({...e,envelope:parts.join(".")},scope));
    assert.equal(vault.fingerprint(v,scope),createHmac("sha256",Buffer.alloc(32,12)).update("ing-webpay:synthetic:"+scope).update(Buffer.from([0])).update(v).digest("hex"));
    assert.notEqual(vault.fingerprint(v,scope),vault.fingerprint(v,scope+"x"));
  });
  await run("property: audit checkpoint and semantic tamper",n,i=>{
    const e={sequence:1,operationId:"op-"+i,actorId:"actor",kind:"payment",ledgerKinds:["payment"],details:{amount:1+int(100000),label:text()}};
    const signed=chain.sign(e,genesis),checkpoint={sequence:1,digest:signed.digest};
    const message=JSON.stringify(["financial-audit-chain:v1","0".repeat(64),1,"op-"+i,"actor","payment",["payment"],[["amount",e.details.amount],["label",e.details.label]]]);
    assert.equal(signed.digest,createHmac("sha256",Buffer.alloc(32,13)).update(message).digest("hex"));
    assert(chain.verifyCompleteChain([signed],checkpoint));assert(!chain.verifyCompleteChain([],checkpoint));
    assert(!chain.verify({...signed,event:{...e,details:{...e.details,amount:e.details.amount+1}}},genesis));
  });
  await run("property: calendar deadline independent epoch arithmetic",n,()=>{
    const start=Date.UTC(2026,int(12),1+int(28)),days=1+int(366),issueDate=new Date(start).toISOString().slice(0,10);
    assert.equal(sdk.ANAFDeadline.calculateFiscalDueDate({issueDate,days,basis:"calendar"}),new Date(start+days*86400000).toISOString().slice(0,10));
  });
}
function zip(name){
  const n=Buffer.from(name),l=Buffer.alloc(30+n.length),c=Buffer.alloc(46+n.length),e=Buffer.alloc(22);
  l.writeUInt32LE(0x04034b50);l.writeUInt16LE(n.length,26);n.copy(l,30);
  c.writeUInt32LE(0x02014b50);c.writeUInt16LE(n.length,28);n.copy(c,46);
  e.writeUInt32LE(0x06054b50);e.writeUInt16LE(1,8);e.writeUInt16LE(1,10);e.writeUInt32LE(c.length,12);e.writeUInt32LE(l.length,16);
  return Buffer.concat([l,c,e]);
}
async function fuzz(){
  const n=count("SDK_FUZZ_CASES",100000,1000000);
  await run("fuzz: strict JSON differential, duplicate keys and malformed bytes",n,i=>{
    const v={a:int(1000000),s:text(),x:[null,true,int(9)]},valid=JSON.stringify(v);
    if(i%4===0){assert.deepEqual(parseStrictProviderJson(valid),v);return;}
    if(i%4===1){assert.throws(()=>parseStrictProviderJson('{"a":1,"\\u0061":2}'));return;}
    const s=i%4===2?valid.slice(0,int(valid.length)):text();
    let ordinary,ok=true;try{ordinary=JSON.parse(s);}catch{ok=false;}
    let parsed,accepted=true;try{parsed=parseStrictProviderJson(s);}catch{accepted=false;}
    if(accepted){assert(ok);assert.deepEqual(parsed,ordinary);}
  });
  await run("fuzz: restricted XML header and upload acknowledgement",n,i=>{
    const id=String(1+int(1000000000)),good='<header ExecutionStatus="0" index_incarcare="'+id+'"/>';
    const variants=[good,good.replace('ExecutionStatus="0"','ExecutionStatus="1"'),good.replace('/>',' index_incarcare="9"/>'),'<wrapper>'+good+'</wrapper>','<!DOCTYPE header>'+good,good.replace('/>',' errorMessage="failure"/>'),good.slice(0,-1),text()];
    const k=i%variants.length,s=variants[k],r=sdk.ANAFUploadResponse.parseAnafUploadAcknowledgement(s);
    if(k===0)assert.deepEqual(r,{kind:"accepted",uploadIndex:id});else assert.notEqual(r.kind,"accepted");
    if(k===2||k===3||k===4||k===6)assert.equal(parseAnafHeader(s),null);
  });
  await run("fuzz: ZIP structural mutation and rejection invariants",n,i=>{
    const name="invoice-"+int(1000000)+".xml",good=zip(name),k=i%5;
    if(k===0){assert.deepEqual(sdk.ANAFArchiveEvidence.inspectFiscalZip(good).memberNames,[name]);return;}
    if(k===1){const b=Buffer.from(good);b[0]^=1;assert.throws(()=>sdk.ANAFArchiveEvidence.inspectFiscalZip(b));return;}
    if(k===2){assert.throws(()=>sdk.ANAFArchiveEvidence.inspectFiscalZip(zip("../"+name)));return;}
    const b=k===3?good.subarray(0,int(good.length)):Buffer.from(good);
    if(k===4)b[int(b.length)]^=1+int(255);
    let result;try{result=sdk.ANAFArchiveEvidence.inspectFiscalZip(b);}catch{return;}
    assert.equal(result.sha256,hash(b));assert(result.memberNames.every(x=>!x.split("/").includes("..")&&!x.includes("\\")&&!x.startsWith("/")));
  });
  await run("fuzz: UBL root dispatch rejects unsupported roots and DTD",n,i=>{
    const root=i%2?"Invoice":"CreditNote",good="<"+root+" xmlns=\"urn:synthetic\" data-case=\""+int(1000000)+"\"/>";
    if(i%3===0){assert.equal(sdk.ANAFValidation.detectFiscalValidationStandard(good),root==="Invoice"?"FACT1":"FCN");return;}
    assert.throws(()=>sdk.ANAFValidation.detectFiscalValidationStandard(i%3===1?"<!DOCTYPE "+root+">"+good:"<Other>"+good+"</Other>"));
  });
}
async function checkout(i,width,unknown){
  let session=null,sends=0;
  const now=new Date("2026-01-01T00:00:00Z"),id="order-"+i,url="https://example.test/pay";
  const store={
    async reserve(x){if(session)return {kind:"existing",session};session={...x,attemptId:id,createdAt:now,status:"awaiting_payment",providerOrderId:null,checkoutUrl:null};return {kind:"reserved",session};},
    async complete(x){assert.equal(x.attemptId,id);session={...session,providerOrderId:x.providerOrderId,checkoutUrl:x.checkoutUrl};return true;},
    async close(){throw Error("Unexpected closure");},
    async markManualReview(){session={...session,status:"manual_review"};}
  };
  const deps={store,control:{ing:sdk.IngPaymentInitiation.createIngProviderSessionControl(async()=>({orderStatus:0}))},now:()=>now,newAttemptRef:()=>id,isSafeUrl:x=>x===url};
  const input={orderId:id,liveKey:id,provider:"ing",amountMinor:1000,currency:"RON",async createSession(){sends++;await new Promise(resolve=>setImmediate(resolve));if(unknown)throw Error("synthetic lost response");return {id:"bank-"+id,url};}};
  const results=await Promise.all(Array.from({length:width},()=>sdk.IngPaymentInitiation.initiatePaymentSession(deps,input)));
  const replay=await sdk.IngPaymentInitiation.initiatePaymentSession(deps,input);
  assert.equal(sends,1);
  if(unknown){assert(results.every(x=>x.kind!=="session"));assert.notEqual(replay.kind,"session");}
  else{assert.equal(results.filter(x=>x.kind==="session"&&!x.reused).length,1);assert.equal(replay.kind,"session");assert.equal(replay.reused,true);}
  return width+1;
}
async function load(seconds,width){
  const start=performance.now(),lag=monitorEventLoopDelay({resolution:20});lag.enable();
  let batches=0,operations=0,maxRss=0;const samples=[];
  while(performance.now()-start<seconds*1000){
    const t=performance.now();
    operations+=await checkout(batches,width,batches%7===0);
    if(samples.length<100000)samples.push(performance.now()-t);
    batches++;if(batches%100===0){maxRss=Math.max(maxRss,process.memoryUsage().rss);await new Promise(r=>setImmediate(r));}
    if(batches%10000===0)console.log(JSON.stringify({progress:batches,operations,rss:process.memoryUsage().rss}));
  }
  lag.disable();samples.sort((a,b)=>a-b);
  const elapsed=performance.now()-start;
  const row={name:"load: process-local synthetic checkout contention",seconds:elapsed/1000,width,batches,operations,duplicateDispatches:0,opsPerSecond:operations/(elapsed/1000),batchP95ms:samples[Math.floor(samples.length*.95)]??null,maxRssBytes:Math.max(maxRss,process.memoryUsage().rss),eventLoopP99ms:lag.percentile(99)/1e6};
  evidence.results.push(row);console.log(JSON.stringify(row));
}
try{
  assert(["all","properties","fuzz","load","endurance"].includes(mode));
  if(mode==="all"||mode==="properties")await properties();
  if(mode==="all"||mode==="fuzz")await fuzz();
  if(mode==="all"||mode==="load"){await load(count("SDK_LOAD_SECONDS",5,3600),32);await load(count("SDK_STRESS_SECONDS",5,3600),256);}
  if(mode==="endurance")await load(count("SDK_ENDURANCE_SECONDS",86400,86400),32);
  assert.deepEqual(sourceIdentity(root),source,"Candidate source changed");
  assert.deepEqual(distManifest(),dist,"Candidate distribution changed");
  evidence.status="pass";
}catch(e){evidence.status="fail";throw e;}
finally{if(process.env.SDK_ADVANCED_REPORT){mkdirSync(dirname(process.env.SDK_ADVANCED_REPORT),{recursive:true});const tmp=process.env.SDK_ADVANCED_REPORT+".tmp-"+process.pid;writeFileSync(tmp,JSON.stringify(evidence,null,2)+"\n",{flag:"wx",mode:0o600});renameSync(tmp,process.env.SDK_ADVANCED_REPORT);}}
