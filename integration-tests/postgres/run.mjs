/**
 * Real PostgreSQL 18 acceptance exercise of selected injected SDK ACID ports.
 * Uses only a local psql client and synthetic records; never performs HTTP.
 * These minimal adapters are test fixtures, not production persistence.
 */
import assert from "node:assert/strict";
import { createHash, randomUUID, randomBytes, createCipheriv, createDecipheriv } from "node:crypto";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { IngPaymentInitiation, ANAFSubmission, ANAFSubmissionWorker, ANAFOAuthRotation, IngRenewalPeriod, IngRefundLifecycle, IngRecurringCharges, ANAFNumbering, FinancialAudit, ANAFLateResponse, ANAFRetryApproval, IngWebPay, PaymentSafety, ANAFVatUBL, ANAFEfactura, ANAFOfficialEvidence, ANAFValidation, IngRefundSettlement, ANAFManualReconciliation } = require("../../dist/index.js");
const { initiatePaymentSession } = IngPaymentInitiation;
const { submitFiscalDocument } = ANAFSubmission;
const dir = dirname(fileURLToPath(import.meta.url));
if (!process.env.PGHOST || !process.env.PGUSER || !process.env.PGDATABASE) {
  throw new Error("PGHOST, PGUSER and PGDATABASE must target an isolated test database");
}
if (process.env.SDK_TEST_DB_CONFIRM !== "synthetic-disposable") {
  throw new Error("Refusing to drop fixtures without SDK_TEST_DB_CONFIRM=synthetic-disposable");
}
if (process.env.PGDATABASE !== "sdk_integration_test") {
  throw new Error("Refusing to run destructive test SQL on a non-test database");
}
function psql(sql) {
  return new Promise((resolve, reject) => {
    const child = spawn("psql", ["-X","-q","-t","-A","-v","ON_ERROR_STOP=1"], {
      env: { ...process.env, PGCONNECT_TIMEOUT: "5" },
      stdio: ["pipe","pipe","pipe"],
    });
    let output = "", errors = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", s => output += s);
    child.stderr.on("data", s => errors += s);
    child.on("error", reject);
    child.on("close", code => code === 0 ? resolve(output.trim()) :
      reject(new Error("PostgreSQL test query failed (exit " + code + "): " + errors.slice(0,1200))));
    child.stdin.end(sql);
  });
}
async function json(sql) {
  const result = await psql(sql);
  const line = result.split(/\r?\n/).filter(x => x.trim().startsWith("{") || x.trim().startsWith("[" )).at(-1);
  if (!line) throw new Error("Expected JSON response from PostgreSQL");
  return JSON.parse(line);
}
// Every value is encoded as hex; SQL fragments never interpolate caller-supplied syntax.
const q = value => "convert_from(decode('" + Buffer.from(String(value),"utf8").toString("hex") + "','hex'),'UTF8')";
async function count(table, condition = "true") {
  if (!["sdk_test_payment_sessions","sdk_test_fiscal_attempts","sdk_test_fiscal_audit","sdk_test_fiscal_jobs"].includes(table)) throw new Error("Unsafe test table");
  const result = await json("SELECT json_build_object('count', count(*)::int)::text FROM " + table + " WHERE " + condition + ";");
  return result.count;
}
const projection = row => ({
  attemptId: row.attempt_id, orderId: row.order_id, provider: row.provider,
  liveKey:row.live_key,amountMinor:Number(row.amount_minor),currency:row.currency,
  attemptRef: row.attempt_ref, status: row.status,
  providerOrderId: row.provider_order_id, checkoutUrl: row.checkout_url,
  createdAt: new Date(row.created_at),
});
const paymentStore = {
  async reserve(input) {
    const live = q(input.liveKey);
    const sql = `BEGIN;
      SELECT pg_advisory_xact_lock(hashtextextended(${live}, 0));
      WITH inserted AS (
        INSERT INTO sdk_test_payment_sessions
          (attempt_id,live_key,order_id,provider,attempt_ref,amount_minor,currency)
        VALUES (${q(input.attemptRef)},${live},${q(input.orderId)},${q(input.provider)},
          ${q(input.attemptRef)},${input.amountMinor},${q(input.currency)})
        ON CONFLICT DO NOTHING RETURNING *
      ), chosen AS (
        SELECT * FROM inserted
        UNION ALL SELECT * FROM sdk_test_payment_sessions
          WHERE live_key=${live} AND status <> 'closed'
          AND NOT EXISTS (SELECT 1 FROM inserted)
      )
      SELECT json_build_object('created', EXISTS(SELECT 1 FROM inserted),
        'row', (SELECT row_to_json(chosen) FROM chosen LIMIT 1))::text;
      COMMIT;`;
    const result = await json(sql);
    const row = result.row;
    if (!row) throw new Error("No live session returned");
    if (row.order_id !== input.orderId || row.provider !== input.provider ||
        Number(row.amount_minor) !== input.amountMinor || row.currency !== input.currency) {
      throw new Error("immutable_payment_identity_mismatch");
    }
    return { kind: result.created ? "reserved" : "existing", session: projection(row) };
  },
  async complete({attemptId,providerOrderId,checkoutUrl}) {
    const result = await json(`WITH changed AS (
      UPDATE sdk_test_payment_sessions SET provider_order_id=${q(providerOrderId)},
        checkout_url=${q(checkoutUrl)}
      WHERE attempt_id=${q(attemptId)} AND status='awaiting_payment'
        AND provider_order_id IS NULL AND checkout_url IS NULL
      RETURNING 1
    ) SELECT json_build_object('ok', EXISTS(SELECT 1 FROM changed))::text;`);
    return result.ok;
  },
  async close({attemptId,unpersistedOnly}) {
    const result = await json(`WITH changed AS (
      UPDATE sdk_test_payment_sessions SET status='closed'
      WHERE attempt_id=${q(attemptId)} AND status='awaiting_payment'
      ${unpersistedOnly ? "AND provider_order_id IS NULL" : ""}
      RETURNING 1
    ) SELECT json_build_object('ok', EXISTS(SELECT 1 FROM changed))::text;`);
    return result.ok;
  },
  async markManualReview({attemptId}) {
    await psql(`UPDATE sdk_test_payment_sessions SET status='manual_review'
      WHERE attempt_id=${q(attemptId)} AND status='awaiting_payment';`);
  },
};
const archive = {
  async put(key, value) {
    const bytes = Buffer.from(value);
    const digest = createHash("sha256").update(bytes).digest("hex");
    await psql(`INSERT INTO sdk_test_fiscal_artifacts (artifact_key,content,digest)
      VALUES (${q(key)},decode('${bytes.toString("hex")}','hex'),${q(digest)})
      ON CONFLICT (artifact_key) DO NOTHING;`);
  },
  async get(key) {
    const data = await json(`SELECT json_build_object('hex',
      (SELECT encode(content,'hex') FROM sdk_test_fiscal_artifacts
       WHERE artifact_key=${q(key)}))::text;`);
    if (typeof data.hex !== "string") throw new Error("Missing fiscal archive");
    return Buffer.from(data.hex,"hex");
  },
};
function fiscalStep(submissionId, oldState, newState, event, extra = "") {
  return json(`WITH moved AS (
    UPDATE sdk_test_fiscal_attempts SET state=${q(newState)} ${extra}
    WHERE submission_id=${q(submissionId)} AND state=${q(oldState)}
    RETURNING submission_id
  ), audit AS (
    INSERT INTO sdk_test_fiscal_audit (submission_id,event_type)
    SELECT submission_id,${q(event)} FROM moved RETURNING id
  ) SELECT json_build_object('ok',EXISTS(SELECT 1 FROM audit))::text;`).then(x=>x.ok);
}
const fiscalStore = {
  async prepare(input) {
    const id=q(input.submissionId);
    const result=await json(`BEGIN;
      SELECT pg_advisory_xact_lock(hashtextextended(${id},0));
      WITH inserted AS (
        INSERT INTO sdk_test_fiscal_attempts
          (submission_id,issuer_cui,xml_sha256,artifact_key,state,standard,b2c)
        VALUES (${id},${q(input.issuerCui)},${q(input.xmlSha256)},
          ${q(input.artifactKey)},'prepared',${q(input.standard)},${input.b2c===true})
        ON CONFLICT DO NOTHING RETURNING *
      ), chosen AS (
        SELECT * FROM inserted
        UNION ALL SELECT * FROM sdk_test_fiscal_attempts
        WHERE submission_id=${id} AND NOT EXISTS (SELECT 1 FROM inserted)
      )
      SELECT json_build_object('created',EXISTS(SELECT 1 FROM inserted),
        'row',(SELECT row_to_json(chosen) FROM chosen LIMIT 1))::text;
      COMMIT;`);
    if (!result.row) throw new Error("Missing fiscal attempt");
    const row=result.row;
    return {kind:result.created?"prepared":"existing",attempt:{
      submissionId:row.submission_id,issuerCui:row.issuer_cui,
      xmlSha256:row.xml_sha256,standard:row.standard,b2c:row.b2c,state:row.state,uploadIndex:row.upload_index ?? undefined,
    }};
  },
  markCallStarted(id) { return fiscalStep(id,"prepared","call_started","call_started"); },
  markAccepted(id,index) {
    return fiscalStep(id,"call_started","accepted","accepted",
      ", upload_index="+q(index));
  },
  markVerifiedRejection(id) {
    return fiscalStep(id,"call_started","verified_rejection","verified_rejection");
  },
  async markUncertain(id) {
    await fiscalStep(id,"call_started","uncertain","uncertain");
  },
};
async function attemptState(id) {
  return json(`SELECT json_build_object('state',
      (SELECT state FROM sdk_test_fiscal_attempts WHERE submission_id=${q(id)}))::text;`);
}
function fiscalInput(id) {
  return {submissionId:id,issuerCui:"12345674",xml:"<Invoice xmlns='urn:oasis:names:specification:ubl:schema:xsd:Invoice-2'><ID>SYNTHETIC</ID></Invoice>",standard:"UBL",b2c:false};
}
const sleep = ms => new Promise(done=>setTimeout(done,ms));
function options(transport) { return {store:fiscalStore,archive,transport}; }
const acceptance = [];
async function test(name,cb){await cb();acceptance.push(name);console.log("PASS "+name);}

// Separate Node process: terminate after the simulated external service accepted
// the POST but before any acknowledgement can be committed in the local ledger.
if (process.argv[2] === "--simulate-post-crash") {
  await submitFiscalDocument(fiscalInput("INV-CHILD-CRASH"),options({
    upload:async()=>{
      await psql(`INSERT INTO sdk_test_fiscal_audit (submission_id,event_type)
        VALUES (${q("INV-CHILD-CRASH")},${q("synthetic_provider_received")});`);
      process.exit(93);
    },
  }));
  process.exit(94); // The child must never reach this line.
}


const { rotateRefreshToken, VerifiedRefreshRejection } = ANAFOAuthRotation;
// Test-only key. Never use deterministic fixture keys in application persistence.
const fixtureKey = Buffer.alloc(32, 23);
const tokenSealer = {
  seal(value, version) {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", fixtureKey, iv);
    cipher.setAAD(Buffer.from(String(version)));
    return Buffer.concat([iv, cipher.update(value, "utf8"), cipher.final(), cipher.getAuthTag()]);
  },
  open(value, version) {
    const bytes = Buffer.from(value);
    const cipher = createDecipheriv("aes-256-gcm", fixtureKey, bytes.subarray(0,12));
    cipher.setAAD(Buffer.from(String(version)));
    cipher.setAuthTag(bytes.subarray(-16));
    return Buffer.concat([cipher.update(bytes.subarray(12,-16)),cipher.final()]).toString("utf8");
  },
};
const hexBytes = value => "decode('" + Buffer.from(value).toString("hex") + "','hex')";
const seedOAuth = id => psql(`INSERT INTO sdk_test_oauth_rotation(scope_id,version,ciphertext)
  VALUES (${q(id)},1,${hexBytes(tokenSealer.seal("fixture-refresh",1))});`);
function rotationStore(id) {
  const key = q(id);
  return {
    async current() {
      const row = await json(`SELECT json_build_object('version',version,'state',state,
        'ciphertext',encode(ciphertext,'hex'))::text FROM sdk_test_oauth_rotation WHERE scope_id=${key};`);
      return {version:row.version,state:row.state,ciphertext:Buffer.from(row.ciphertext,"hex")};
    },
    async acquire(version,holder,seconds) {
      if (!Number.isSafeInteger(version) || !Number.isSafeInteger(seconds)) throw new Error("Invalid fixture lease");
      // Row lock is acquired in a separate statement before reading the latest state.
      const row = await json(`BEGIN;
        SELECT scope_id FROM sdk_test_oauth_rotation WHERE scope_id=${key} FOR UPDATE;
        UPDATE sdk_test_oauth_rotation SET state='reauthorization_required'
          WHERE scope_id=${key} AND state='current' AND holder IS NOT NULL AND lease_until<=clock_timestamp();
        WITH claimed AS (
          UPDATE sdk_test_oauth_rotation SET holder=${q(holder)},lease_until=clock_timestamp()+make_interval(secs=>${seconds})
          WHERE scope_id=${key} AND version=${version} AND state='current' AND holder IS NULL RETURNING 1
        ) SELECT json_build_object('outcome',CASE
          WHEN EXISTS(SELECT 1 FROM claimed) THEN 'acquired'
          WHEN EXISTS(SELECT 1 FROM sdk_test_oauth_rotation WHERE scope_id=${key} AND state='reauthorization_required')
          THEN 'reauthorization_required' ELSE 'busy' END)::text;
        COMMIT;`);
      return row.outcome;
    },
    async persist({expectedVersion,holder,ciphertext}) {
      if (!Number.isSafeInteger(expectedVersion)) throw new Error("Invalid fixture version");
      const row = await json(`WITH changed AS (
        UPDATE sdk_test_oauth_rotation SET version=version+1,ciphertext=${hexBytes(ciphertext)},
          holder=NULL,lease_until=NULL
        WHERE scope_id=${key} AND version=${expectedVersion} AND holder=${q(holder)}
          AND state='current' AND lease_until>clock_timestamp() RETURNING 1
      ) SELECT json_build_object('ok',EXISTS(SELECT 1 FROM changed))::text;`);
      return row.ok;
    },
    async releaseVerifiedFailure(version,holder) {
      if (!Number.isSafeInteger(version)) throw new Error("Invalid fixture version");
      await psql(`UPDATE sdk_test_oauth_rotation SET holder=NULL,lease_until=NULL
        WHERE scope_id=${key} AND version=${version} AND holder=${q(holder)}
          AND state='current' AND lease_until>clock_timestamp();`);
    },
  };
}
const expireOAuth = id => psql(`UPDATE sdk_test_oauth_rotation SET lease_until=clock_timestamp()-interval '1 second'
  WHERE scope_id=${q(id)} AND holder IS NOT NULL;`);
const rotatedFixture = () => ({accessToken:"fixture-access",refreshToken:"fixture-rotated",expiresAt:new Date(Date.now()+3600000)});
const rotationPorts = (id,exchange) => ({store:rotationStore(id),sealer:tokenSealer,exchange});
if (process.argv[2] === "--simulate-oauth-crash") {
  await rotateRefreshToken(rotationPorts("oauth-crash",async()=>{
    await psql("UPDATE sdk_test_oauth_rotation SET simulated_calls=simulated_calls+1 WHERE scope_id='oauth-crash';");
    process.exit(95);
  }),"crash-worker");
  process.exit(96);
}


const { reserveRecurringPeriod } = IngRenewalPeriod;
const { executeAuthorizedRefund } = IngRefundLifecycle;
const { processRecurringChargeBatch } = IngRecurringCharges;
const renewalFixture = {
  accountScope:"fixture-merchant",subscriptionId:"fixture-subscription",
  periodStart:"2026-11-01",periodEnd:"2026-12-01",amountMinor:1200,currency:"RON",consentVersion:"v1",
};
const renewalStore = {
  async claim(input) {
    const key = q(input.accountScope);
    const subscription = q(input.subscriptionId);
    const period = `account_scope=${key} AND subscription_id=${subscription}
      AND period_start=${q(input.periodStart)}::date AND period_end=${q(input.periodEnd)}::date`;
    const row = await json(`BEGIN;
      SELECT subscription_id FROM sdk_test_subscriptions WHERE account_scope=${key}
        AND subscription_id=${subscription} FOR UPDATE;
      WITH eligible AS (
        SELECT 1 FROM sdk_test_subscriptions WHERE account_scope=${key}
          AND subscription_id=${subscription} AND active AND consent_version=${q(input.consentVersion)}
          AND amount_minor=${input.amountMinor} AND currency=${q(input.currency)}
      ), inserted AS (
        INSERT INTO sdk_test_renewals(reservation_id,account_scope,subscription_id,period_start,period_end,fingerprint)
        SELECT ${q(randomUUID())},${key},${subscription},${q(input.periodStart)}::date,${q(input.periodEnd)}::date,${q(input.fingerprint)}
        FROM eligible ON CONFLICT DO NOTHING RETURNING *
      ), chosen AS (
        SELECT * FROM inserted UNION ALL SELECT * FROM sdk_test_renewals
        WHERE ${period} AND EXISTS(SELECT 1 FROM eligible) AND NOT EXISTS(SELECT 1 FROM inserted)
      )
      SELECT json_build_object('created',EXISTS(SELECT 1 FROM inserted),
        'row',(SELECT row_to_json(chosen) FROM chosen LIMIT 1))::text;
      COMMIT;`);
    if(!row.row) return {kind:"ineligible",reason:"subscription_not_eligible"};
    return {kind:row.created?"claimed":"existing",reservation:{
      reservationId:row.row.reservation_id,fingerprint:row.row.fingerprint,status:row.row.status,
    }};
  },
  async markUnknown(id) {
    await psql(`UPDATE sdk_test_renewals SET status='manual_review' WHERE reservation_id=${q(id)} AND status<>'settled';`);
  },
};
const seedCaptured = (id,amount=1000) => psql(`INSERT INTO sdk_test_captured_payments(provider_order_id,captured_minor,currency)
  VALUES(${q(id)},${amount},'RON');`);
const refundFixture = (order,id,amount) => ({refundId:id,providerOrderId:order,amountMinor:amount,currency:"RON",reason:"fixture_refund"});
const refundStore = {
  async reserve(input) {
    const id=q(input.refundId), order=q(input.providerOrderId);
    const result=await json(`BEGIN;
      SELECT provider_order_id FROM sdk_test_captured_payments WHERE provider_order_id=${order} FOR UPDATE;
      WITH inserted AS (
        INSERT INTO sdk_test_refunds(refund_id,provider_order_id,amount_minor,currency,reason)
        SELECT ${id},p.provider_order_id,${input.amountMinor},p.currency,${q(input.reason)}
        FROM sdk_test_captured_payments p WHERE p.provider_order_id=${order}
        AND p.currency=${q(input.currency)} AND p.captured_minor-
          COALESCE((SELECT sum(amount_minor) FROM sdk_test_refunds WHERE provider_order_id=${order}),0)>=${input.amountMinor}
        ON CONFLICT DO NOTHING RETURNING *
      ), chosen AS (
        SELECT * FROM inserted UNION ALL SELECT * FROM sdk_test_refunds
        WHERE refund_id=${id} AND NOT EXISTS(SELECT 1 FROM inserted)
      ) SELECT json_build_object('created',EXISTS(SELECT 1 FROM inserted),
        'row',(SELECT row_to_json(chosen) FROM chosen LIMIT 1))::text;
      COMMIT;`);
    const row=result.row;
    if(!row) throw new Error("refund_capacity_exceeded");
    if(row.provider_order_id!==input.providerOrderId || Number(row.amount_minor)!==input.amountMinor ||
      row.currency!==input.currency || row.reason!==input.reason) throw new Error("refund_identity_conflict");
    return result.created?{kind:"reserved"}:{kind:"existing",state:row.state==="succeeded"?"succeeded":row.state==="manual_review"?"manual_review":"processing"};
  },
  async markExecuting(id) {
    const row=await json(`WITH changed AS (
      UPDATE sdk_test_refunds SET state='executing' WHERE refund_id=${q(id)} AND state='reserved' RETURNING 1
    ) SELECT json_build_object('ok',EXISTS(SELECT 1 FROM changed))::text;`);
    return row.ok;
  },
  async markSucceeded(id,reference) {
    const row=await json(`WITH changed AS (
      UPDATE sdk_test_refunds SET state='succeeded',reference=${q(reference)}
      WHERE refund_id=${q(id)} AND state='executing' RETURNING 1
    ) SELECT json_build_object('ok',EXISTS(SELECT 1 FROM changed))::text;`);
    return row.ok;
  },
  async markReview(id) {
    await psql(`UPDATE sdk_test_refunds SET state='manual_review' WHERE refund_id=${q(id)} AND state='executing';`);
  },
};
const refundPorts = (refund,reservationErrors) => ({authorize:async()=>true,store:reservationErrors?{
  ...refundStore,async reserve(input){
    try{return await refundStore.reserve(input);}
    catch(error){reservationErrors.push(error.message);throw error;}
  },
}:refundStore,transport:{refund}});
async function refundTotals(order) {
  return json(`SELECT json_build_object('count',count(*)::int,'amount',COALESCE(sum(amount_minor),0)::int)::text
    FROM sdk_test_refunds WHERE provider_order_id=${q(order)};`);
}
if (process.argv[2]==="--simulate-refund-crash") {
  await executeAuthorizedRefund(refundFixture("refund-crash-order","refund-crash",600),refundPorts(async()=>{
    await psql("UPDATE sdk_test_refunds SET simulated_calls=simulated_calls+1 WHERE refund_id='refund-crash';");
    process.exit(97);
  }));
  process.exit(98);
}
const recurringJob = id => ({
  chargeId:id,agreementId:"fixture-agreement",status:"reserved",providerOrderNumber:id,
  providerOrderId:null,bindingId:"fixture-binding",recurrenceId:"fixture-recurrence",
  amountMinor:1200,currency:"RON",consentVersion:"v1",
});
const seedCharge = id => psql(`INSERT INTO sdk_test_recurring_charges(charge_id) VALUES(${q(id)});`);
function chargeStore(id) {
  const key=q(id);
  return {
    async claimDue({holder,leaseExpiresAt}) {
      const row=await json(`WITH changed AS (
        UPDATE sdk_test_recurring_charges SET holder=${q(holder)},lease_until=${q(leaseExpiresAt.toISOString())}::timestamptz
        WHERE charge_id=${key} AND state IN ('reserved','provider_pending')
          AND (holder IS NULL OR lease_until<=clock_timestamp()) RETURNING state,provider_order_id
      ) SELECT json_build_object('row',(SELECT row_to_json(changed) FROM changed LIMIT 1))::text;`);
      return row.row?[{...recurringJob(id),status:row.row.state,providerOrderId:row.row.provider_order_id}]:[];
    },
    async mayCharge(chargeId,consentVersion,holder) {
      const row=await json(`WITH changed AS (
        UPDATE sdk_test_recurring_charges SET state='call_started'
        WHERE charge_id=${q(chargeId)} AND charge_id=${key} AND state='reserved'
          AND consent_active AND consent_version=${q(consentVersion)} AND holder=${q(holder)}
          AND lease_until>clock_timestamp() RETURNING 1
      ) SELECT json_build_object('ok',EXISTS(SELECT 1 FROM changed))::text;`);
      return row.ok;
    },
    async recordProviderPending(chargeId,providerOrderId,_checkAfter,holder) {
      const row=await json(`WITH changed AS (
        UPDATE sdk_test_recurring_charges SET state='provider_pending',provider_order_id=${q(providerOrderId)},
          holder=NULL,lease_until=NULL
        WHERE charge_id=${key} AND charge_id=${q(chargeId)} AND state='call_started' AND holder=${q(holder)} RETURNING 1
      ) SELECT json_build_object('ok',EXISTS(SELECT 1 FROM changed))::text;`);
      return row.ok;
    },
    async recordPaid(chargeId,providerOrderId,holder) {
      const row=await json(`WITH changed AS (
        UPDATE sdk_test_recurring_charges SET state='settled',holder=NULL,lease_until=NULL
        WHERE charge_id=${key} AND charge_id=${q(chargeId)} AND state='provider_pending' AND provider_order_id=${q(providerOrderId)} AND holder=${q(holder)} AND lease_until>clock_timestamp() RETURNING 1
      ) SELECT json_build_object('ok',EXISTS(SELECT 1 FROM changed))::text;`);
      return row.ok;
    },
    async scheduleStatusCheck() {},
    async requireManualReview(chargeId,_reason,holder) {
      await psql(`UPDATE sdk_test_recurring_charges SET state='manual_review'
        WHERE charge_id=${key} AND charge_id=${q(chargeId)} AND state<>'settled' AND holder=${q(holder)};`);
    },
  };
}
const chargeWorker = (id,holder,createCharge,getStatus=async()=>{throw new Error("unexpected status");}) =>
  processRecurringChargeBatch({store:chargeStore(id),transport:{createCharge,getStatus},holder,now:new Date(),maxCount:1});
if(process.argv[2]==="--simulate-recurring-crash") {
  await chargeWorker("charge-crash","crash-worker",async()=>{
    await psql("UPDATE sdk_test_recurring_charges SET simulated_calls=simulated_calls+1 WHERE charge_id='charge-crash';");
    process.exit(99);
  });
  process.exit(100);
}
async function childExit(mode,expected) {
  const proc=spawn(process.execPath,[fileURLToPath(import.meta.url),mode],{env:{...process.env},stdio:["ignore","pipe","pipe"]});
  let errors="";
  proc.stderr.setEncoding("utf8");
  proc.stderr.on("data",chunk=>errors+=chunk);
  const code=await new Promise((resolve,reject)=>{proc.on("error",reject);proc.on("close",resolve);});
  assert.equal(code,expected,errors.slice(0,600));
}

await psql(readFileSync(join(dir,"schema.sql"),"utf8"));
await test("payment: concurrent live-key reservation dispatches at most once",async()=>{
  let outbound=0;
  const deps={store:paymentStore,
    control:{ing_webpay:{replayableCreate:false,readState:async()=>"payable"}},
    isSafeUrl:value=>value==="https://securepay-uat.ing.ro/mpi_uat/merchants/synthetic/payment_ro.html?mdOrder=synthetic-1",
    newAttemptRef:()=>randomUUID()};
  const input={orderId:"ORDER-001",liveKey:"order-001",provider:"ing_webpay",amountMinor:1500,currency:"RON",
    createSession:async()=>{outbound++;await sleep(80);return{
      id:"synthetic-1",url:"https://securepay-uat.ing.ro/mpi_uat/merchants/synthetic/payment_ro.html?mdOrder=synthetic-1"};}};
  const results=await Promise.all(Array.from({length:6},()=>initiatePaymentSession(deps,input)));
  assert.equal(outbound,1);
  assert.equal(await count("sdk_test_payment_sessions","live_key="+q("order-001")),1);
  assert.equal(results.filter(x=>x.kind==="session"&&!x.reused).length,1);
  const replay=await initiatePaymentSession(deps,input);
  assert.equal(replay.kind,"session");
  assert.equal(replay.reused,true);
  assert.equal(outbound,1);
  await assert.rejects(initiatePaymentSession(deps,{...input,amountMinor:1600}),/immutable_payment_identity_mismatch/);
  assert.equal(outbound,1);
  const row=await json(`SELECT json_build_object('attempt_id',attempt_id)::text
     FROM sdk_test_payment_sessions WHERE live_key=${q("order-001")};`);
  assert.equal(await paymentStore.close({attemptId:row.attempt_id,reason:"failed",unpersistedOnly:true}),false);
});
await test("payment: timeout keeps durable live reservation, never creates a second checkout",async()=>{
  let calls=0;
  const deps={store:paymentStore,control:{ing_webpay:{replayableCreate:false,readState:async()=>"unknown"}},
    newAttemptRef:()=>randomUUID(),isSafeUrl:()=>true};
  const input={orderId:"ORDER-UNKNOWN",liveKey:"order-unknown",provider:"ing_webpay",
    amountMinor:2000,currency:"RON",createSession:async()=>{calls++;throw new Error("simulated network failure");}};
  assert.equal((await initiatePaymentSession(deps,input)).kind,"manual_review");
  assert.equal((await initiatePaymentSession(deps,input)).kind,"payment_in_progress");
  assert.equal(calls,1);
  assert.equal(await count("sdk_test_payment_sessions","live_key="+q(input.liveKey)+" AND status='manual_review'"),1);
});
await test("fiscal: concurrent immutable submission performs one write-ahead POST",async()=>{
  let posts=0;
  const transport={upload:async()=>{posts++;await sleep(100);return {kind:"accepted",uploadIndex:"40001"};}};
  const result=await Promise.all(Array.from({length:5},()=>submitFiscalDocument(fiscalInput("INV-SYN-001"),options(transport))));
  assert.equal(posts,1);
  assert.equal(result.filter(x=>x.kind==="accepted").length,1);
  assert.equal((await attemptState("INV-SYN-001")).state,"accepted");
  assert.equal(await count("sdk_test_fiscal_audit","submission_id="+q("INV-SYN-001")),2);
  assert.deepEqual(await submitFiscalDocument(fiscalInput("INV-SYN-001"),options(transport)),
    {kind:"already_recorded",state:"accepted"});
  assert.equal(posts,1);
});
await test("fiscal: POST timeout remains uncertain and blocks blind retry",async()=>{
  let posts=0;
  const transport={upload:async()=>{posts++;throw new Error("simulated lost ACK");}};
  assert.equal((await submitFiscalDocument(fiscalInput("INV-TIMEOUT"),options(transport))).kind,"manual_review");
  assert.deepEqual(await submitFiscalDocument(fiscalInput("INV-TIMEOUT"),options(transport)),
    {kind:"already_recorded",state:"uncertain"});
  assert.equal(posts,1);
  assert.equal((await attemptState("INV-TIMEOUT")).state,"uncertain");
});
await test("fiscal: lost receipt persistence cannot authorize a second POST",async()=>{
  let posts=0;
  const port={...fiscalStore,markAccepted:async()=>{throw new Error("simulated database disconnect after provider accepted");}};
  const transport={upload:async()=>{posts++;return {kind:"accepted",uploadIndex:"40002"};}};
  assert.equal((await submitFiscalDocument(fiscalInput("INV-LOST-RECEIPT"),{store:port,archive,transport})).kind,"manual_review");
  assert.deepEqual(await submitFiscalDocument(fiscalInput("INV-LOST-RECEIPT"),options(transport)),
    {kind:"already_recorded",state:"uncertain"});
  assert.equal(posts,1);
});
await test("fiscal: failed audit append rolls back call-start and prevents outbound POST",async()=>{
  let posts=0;
  await psql(`INSERT INTO sdk_test_fiscal_audit (submission_id,event_type)
     VALUES (${q("INV-AUDIT-FAIL")},${q("call_started")});`);
  let databaseError;
  const store={...fiscalStore,async markCallStarted(id){
    try{return await fiscalStore.markCallStarted(id);}
    catch(error){databaseError=error;throw error;}
  }};
  const transport={upload:async()=>{posts++;return {kind:"accepted",uploadIndex:"999"};}};
  assert.deepEqual(await submitFiscalDocument(fiscalInput("INV-AUDIT-FAIL"),{store,archive,transport}),{kind:"manual_review"});
  assert.match(databaseError?.message??"",/PostgreSQL test query failed/);
  assert.match(databaseError?.message??"",/duplicate key/i);
  assert.equal(posts,0);
  assert.equal((await attemptState("INV-AUDIT-FAIL")).state,"prepared");
  assert.equal(await count("sdk_test_fiscal_audit","submission_id="+q("INV-AUDIT-FAIL")),1);
  assert.deepEqual(await submitFiscalDocument(fiscalInput("INV-AUDIT-FAIL"),options(transport)),
    {kind:"already_recorded",state:"prepared"});
  assert.equal(posts,0);
});
await test("worker: overlapping lease claims cannot dispatch the same prepared job",async()=>{
  // The worker only receives synthetic prepared rows; its handler is a test stub.
  // This validates leasing, NOT a completed live ANAF provider integration.
  const id="INV-WORKER";
  await archive.put("fixture/"+id,Buffer.from("test"));
  const fixtureHash=createHash("sha256").update("test").digest("hex");
  await fiscalStore.prepare({submissionId:id,issuerCui:"12345674",xmlSha256:fixtureHash,
    artifactKey:"fixture/"+id,state:"prepared",standard:"UBL",b2c:false});
  await psql(`INSERT INTO sdk_test_fiscal_jobs(job_id,submission_id,issuer_cui)
    VALUES (${q("job-worker")},${q(id)},${q("12345674")});`);
  function store() {return {
    async claimPrepared({claimId,leaseUntil,maxCount}) {
      return json(`WITH picked AS (
        SELECT job_id FROM sdk_test_fiscal_jobs
        WHERE state='prepared' AND (lease_until IS NULL OR lease_until<now())
        ORDER BY job_id FOR UPDATE SKIP LOCKED LIMIT ${Number(maxCount)}
      ), changed AS (
        UPDATE sdk_test_fiscal_jobs j SET claim_id=${q(claimId)},
          lease_until=${q(leaseUntil.toISOString())}::timestamptz
        FROM picked p WHERE j.job_id=p.job_id
        RETURNING j.job_id,j.submission_id,j.issuer_cui
      )
      SELECT COALESCE(json_agg(json_build_object('jobId',job_id,
        'submissionId',submission_id,'issuerCui',issuer_cui,'state','prepared')),
        '[]'::json)::text FROM changed;`);
    },
    async authorizedToDispatch(jobId,claimId){
      const value=await json(`SELECT json_build_object('ok',EXISTS(
        SELECT 1 FROM sdk_test_fiscal_jobs j
        JOIN sdk_test_fiscal_attempts f ON f.submission_id=j.submission_id
        WHERE j.job_id=${q(jobId)} AND j.claim_id=${q(claimId)}
        AND j.lease_until>now() AND j.state='prepared' AND f.state='prepared'
      ))::text;`);return value.ok;
    },
    async requireReview(jobId,claimId) {
      await psql(`UPDATE sdk_test_fiscal_jobs SET state='manual_review'
        WHERE job_id=${q(jobId)} AND claim_id=${q(claimId)};`);
    },
  };}
  let handled=0;
  const handler={process:async(job,claimId)=>{
    handled++;await sleep(70);
    await psql(`UPDATE sdk_test_fiscal_jobs SET state='processed'
      WHERE job_id=${q(job.jobId)} AND claim_id=${q(claimId)}
      AND state='prepared';`);
    return "accepted";
  }};
  const worker=workerId=>ANAFSubmissionWorker.runFiscalSubmissionBatch({
    enabled:true,workerId,now:new Date(),batchSize:1,leaseMs:5000,
    store:store(),handler,
  });
  const results=await Promise.all([worker("one"),worker("two")]);
  assert.equal(results.reduce((sum,r)=>sum+r.claimed,0),1);
  assert.equal(handled,1);
  assert.equal(await count("sdk_test_fiscal_jobs","state='processed'"),1);
});
await test("fiscal: killed Node process after synthetic provider POST does not permit another POST",async()=>{
  const proc=spawn(process.execPath,[fileURLToPath(import.meta.url),"--simulate-post-crash"],{
    env:{...process.env},stdio:["ignore","pipe","pipe"],
  });
  let childError="";
  proc.stderr.setEncoding("utf8");
  proc.stderr.on("data",chunk=>childError+=chunk);
  const exitCode=await new Promise((resolve,reject)=>{
    proc.on("error",reject);
    proc.on("close",(code)=>resolve(code));
  });
  assert.equal(exitCode,93,"Child must exit at the intentional crash boundary: "+childError.slice(0,600));
  assert.equal((await attemptState("INV-CHILD-CRASH")).state,"call_started");
  assert.equal(await count("sdk_test_fiscal_audit",
    "submission_id="+q("INV-CHILD-CRASH")+" AND event_type="+q("synthetic_provider_received")),1);
  let duplicatePosts=0;
  const attempted=await submitFiscalDocument(fiscalInput("INV-CHILD-CRASH"),options({
    upload:async()=>{duplicatePosts++;return {kind:"accepted",uploadIndex:"999999"};},
  }));
  assert.deepEqual(attempted,{kind:"already_recorded",state:"call_started"});
  assert.equal(duplicatePosts,0);
});

await test("oauth: concurrent workers sharing a version dispatch one exchange",async()=>{
  const id="oauth-concurrent";
  await seedOAuth(id);
  let calls=0;
  // Keep the winning exchange open until all other workers have attempted their claim.
  let release;
  const gate=new Promise(resolve=>{release=resolve;});
  let started;
  const began=new Promise(resolve=>{started=resolve;});
  const exchange=async refresh=>{assert.equal(refresh,"fixture-refresh");calls++;started();await gate;return rotatedFixture();};
  const first=rotateRefreshToken(rotationPorts(id,exchange),"worker-first");
  await began;
  try {
    const rest=await Promise.all(Array.from({length:5},(_,i)=>rotateRefreshToken(rotationPorts(id,exchange),"worker-"+i)));
    assert.ok(rest.every(x=>x.kind==="busy"));
    assert.equal(calls,1);
  } finally { release(); }
  assert.equal((await first).kind,"rotated");
  const current=await rotationStore(id).current();
  assert.equal(current.version,2);
  assert.equal(tokenSealer.open(current.ciphertext,2),"fixture-rotated");
});
await test("oauth: uncertain exchange blocks retry even after lease expiration",async()=>{
  const id="oauth-uncertain";
  await seedOAuth(id);
  let calls=0;
  const ports=rotationPorts(id,async()=>{calls++;throw new Error("synthetic lost acknowledgement");});
  assert.equal((await rotateRefreshToken(ports,"worker-one")).kind,"reauthorization_required");
  assert.equal((await rotateRefreshToken(ports,"worker-two")).kind,"busy");
  await expireOAuth(id);
  assert.equal((await rotateRefreshToken(ports,"worker-three")).kind,"reauthorization_required");
  assert.equal((await rotationStore(id).current()).state,"reauthorization_required");
  assert.equal(calls,1);
});
await test("oauth: expired or foreign lease cannot commit rotated credentials",async()=>{
  const id="oauth-fence";
  await seedOAuth(id);
  const store=rotationStore(id);
  assert.equal(await store.acquire(1,"owner",60),"acquired");
  const ciphertext=tokenSealer.seal("fixture-rotated",2);
  assert.equal(await store.persist({expectedVersion:1,holder:"foreign",ciphertext}),false);
  await expireOAuth(id);
  assert.equal(await store.persist({expectedVersion:1,holder:"owner",ciphertext}),false);
  assert.equal((await store.current()).version,1);
  assert.equal(await store.acquire(1,"next",60),"reauthorization_required");
});
await test("oauth: verified nonrotation releases lease; unconfirmed persist does not",async()=>{
  const id="oauth-rejection";
  await seedOAuth(id);
  const ports=rotationPorts(id,async()=>{throw new VerifiedRefreshRejection();});
  assert.equal((await rotateRefreshToken(ports,"worker-one")).kind,"verified_rejection");
  assert.equal((await rotationStore(id).current()).version,1);
  const next=rotationPorts(id,async()=>rotatedFixture());
  next.store.persist=async()=>{throw new Error("synthetic database write failure");};
  assert.equal((await rotateRefreshToken(next,"worker-two")).kind,"reauthorization_required");
  assert.equal((await rotateRefreshToken(rotationPorts(id,async()=>rotatedFixture()),"worker-three")).kind,"busy");
});
await test("oauth: independent process exits after synthetic exchange before persistence",async()=>{
  const id="oauth-crash";
  await seedOAuth(id);
  const proc=spawn(process.execPath,[fileURLToPath(import.meta.url),"--simulate-oauth-crash"],{
    env:{...process.env},stdio:["ignore","pipe","pipe"],
  });
  let errors="";
  proc.stderr.setEncoding("utf8");
  proc.stderr.on("data",chunk=>errors+=chunk);
  const code=await new Promise((resolve,reject)=>{proc.on("error",reject);proc.on("close",resolve);});
  assert.equal(code,95,errors.slice(0,600));
  const row=await json("SELECT json_build_object('calls',simulated_calls,'version',version)::text FROM sdk_test_oauth_rotation WHERE scope_id='oauth-crash';");
  assert.deepEqual(row,{calls:1,version:1});
  await expireOAuth(id);
  let repeated=0;
  assert.equal((await rotateRefreshToken(rotationPorts(id,async()=>{repeated++;return rotatedFixture();}),"recovery")).kind,"reauthorization_required");
  assert.equal(repeated,0);
});


await test("renewal: concurrent eligible claims reserve exactly one billing period",async()=>{
  await psql("INSERT INTO sdk_test_subscriptions(account_scope,subscription_id,consent_version,amount_minor,currency) VALUES('fixture-merchant','fixture-subscription','v1',1200,'RON');");
  const outcomes=await Promise.all(Array.from({length:6},()=>reserveRecurringPeriod(renewalStore,renewalFixture)));
  assert.equal(outcomes.filter(x=>x.kind==="claimed").length,1);
  assert.equal(outcomes.filter(x=>x.kind==="existing").length,5);
  assert.equal(new Set(outcomes.map(x=>x.reservationId)).size,1);
  await psql("UPDATE sdk_test_subscriptions SET active=false WHERE subscription_id='fixture-subscription';");
  assert.equal((await reserveRecurringPeriod(renewalStore,{...renewalFixture,periodStart:"2026-12-01",periodEnd:"2027-01-01"})).kind,"ineligible");
});
await test("refund: concurrent reservations cannot exceed captured funds",async()=>{
  await seedCaptured("refund-capacity");
  let calls=0;
  const errors=[];
  const ports=refundPorts(async()=>{calls++;return{confirmedReference:"fixture-reference"};},errors);
  const outcomes=await Promise.all([
    executeAuthorizedRefund(refundFixture("refund-capacity","refund-a",700),ports),
    executeAuthorizedRefund(refundFixture("refund-capacity","refund-b",700),ports),
  ]);
  assert.deepEqual(outcomes.map(x=>x.kind).sort(),["manual_review","succeeded"]);
  assert.deepEqual(errors,["refund_capacity_exceeded"]);
  assert.deepEqual(await refundTotals("refund-capacity"),{count:1,amount:700});
  assert.equal(calls,1);
});
await test("refund: repeated identity and unknown outcome retain reserved funds",async()=>{
  await seedCaptured("refund-unknown");
  let calls=0;
  const request=refundFixture("refund-unknown","refund-unknown-id",800);
  const errors=[];
  const ports=refundPorts(async()=>{calls++;throw new Error("synthetic lost acknowledgement");},errors);
  assert.equal((await executeAuthorizedRefund(request,ports)).kind,"manual_review");
  assert.equal((await executeAuthorizedRefund(request,ports)).kind,"already_recorded");
  assert.deepEqual(await executeAuthorizedRefund({...request,amountMinor:700},ports),{kind:"manual_review"});
  assert.deepEqual(await executeAuthorizedRefund(refundFixture("refund-unknown","refund-other",300),ports),{kind:"manual_review"});
  assert.deepEqual(errors,["refund_identity_conflict","refund_capacity_exceeded"]);
  assert.deepEqual(await refundTotals("refund-unknown"),{count:1,amount:800});
  assert.equal(calls,1);
});
await test("refund: process exit after provider dispatch preserves execution marker and capacity",async()=>{
  await seedCaptured("refund-crash-order");
  await childExit("--simulate-refund-crash",97);
  const row=await json("SELECT json_build_object('state',state,'calls',simulated_calls)::text FROM sdk_test_refunds WHERE refund_id='refund-crash';");
  assert.deepEqual(row,{state:"executing",calls:1});
  let calls=0;
  const errors=[];
  const ports=refundPorts(async()=>{calls++;return{confirmedReference:"fixture-reference"};},errors);
  assert.equal((await executeAuthorizedRefund(refundFixture("refund-crash-order","refund-crash",600),ports)).kind,"already_recorded");
  assert.deepEqual(await executeAuthorizedRefund(refundFixture("refund-crash-order","refund-other-crash",500),ports),{kind:"manual_review"});
  assert.deepEqual(errors,["refund_capacity_exceeded"]);
  assert.deepEqual(await refundTotals("refund-crash-order"),{count:1,amount:600});
  assert.deepEqual(await json("SELECT json_build_object('state',state,'calls',simulated_calls)::text FROM sdk_test_refunds WHERE refund_id='refund-crash';"),row);
  assert.equal(calls,0);
});
await test("recurring: concurrent workers dispatch once and authenticated matching status settles",async()=>{
  await seedCharge("charge-concurrent");
  let calls=0;
  let release,started;
  const gate=new Promise(resolve=>{release=resolve;});
  const began=new Promise(resolve=>{started=resolve;});
  const createCharge=async()=>{calls++;started();await gate;return{orderId:"fixture-order"};};
  const first=chargeWorker("charge-concurrent","worker-first",createCharge);
  await began;
  try {
    const others=await Promise.all(Array.from({length:5},(_,i)=>chargeWorker("charge-concurrent","worker-"+i,createCharge)));
    assert.equal(others.reduce((sum,x)=>sum+x.claimed,0),0);
  } finally {release();}
  assert.equal((await first).reviewRequired,0);
  assert.equal(calls,1);
  const result=await chargeWorker("charge-concurrent","status-worker",createCharge,async()=>({
    orderStatus:2,orderNumber:"charge-concurrent",amountMinor:1200,depositAmountMinor:1200,
    currency:"RON",bindingId:"fixture-binding",recurrenceId:"fixture-recurrence",
  }));
  assert.equal(result.reviewRequired,0);
  assert.equal((await json("SELECT json_build_object('state',state)::text FROM sdk_test_recurring_charges WHERE charge_id='charge-concurrent';")).state,"settled");
  assert.equal(calls,1);
});
await test("recurring: revoked consent prevents provider dispatch",async()=>{
  await seedCharge("charge-revoked");
  await psql("UPDATE sdk_test_recurring_charges SET consent_active=false WHERE charge_id='charge-revoked';");
  let calls=0;
  const result=await chargeWorker("charge-revoked","worker",async()=>{calls++;return{orderId:"fixture-order"};});
  assert.equal(result.reviewRequired,1);
  assert.equal(calls,0);
});
await test("recurring: process exit after debit cannot be reclaimed on lease expiration",async()=>{
  await seedCharge("charge-crash");
  await childExit("--simulate-recurring-crash",99);
  await psql("UPDATE sdk_test_recurring_charges SET lease_until=clock_timestamp()-interval '1 second' WHERE charge_id='charge-crash';");
  let calls=0;
  const result=await chargeWorker("charge-crash","recovery",async()=>{calls++;return{orderId:"fixture-order"};});
  assert.equal(result.claimed,0);
  const row=await json("SELECT json_build_object('state',state,'calls',simulated_calls)::text FROM sdk_test_recurring_charges WHERE charge_id='charge-crash';");
  assert.deepEqual(row,{state:"call_started",calls:1});
  assert.equal(calls,0);
});


await test("recurring: expired status worker cannot settle or overwrite a successor's claim",async()=>{
  const id="charge-status-race";
  await seedCharge(id);
  await chargeWorker(id,"starter",async()=>({orderId:"fixture-race"}));
  let release,started;
  const gate=new Promise(resolve=>{release=resolve;});
  const began=new Promise(resolve=>{started=resolve;});
  const evidence={orderStatus:2,orderNumber:id,amountMinor:1200,depositAmountMinor:1200,currency:"RON",bindingId:"fixture-binding",recurrenceId:"fixture-recurrence"};
  const noCharge=async()=>{throw Error("No repeat charge");};
  const first=chargeWorker(id,"old-status",noCharge,async()=>{started();await gate;return evidence;});
  await began;
  try {
    await psql("UPDATE sdk_test_recurring_charges SET lease_until=clock_timestamp()-interval '1 second' WHERE charge_id='charge-status-race';");
    const second=await chargeStore(id).claimDue({holder:"new-status",leaseExpiresAt:new Date(Date.now()+60000)});
    assert.equal(second.length,1);
  }finally{release();}
  assert.equal((await first).reviewRequired,1);
  const row=await json("SELECT json_build_object('state',state,'holder',holder)::text FROM sdk_test_recurring_charges WHERE charge_id='charge-status-race';");
  assert.deepEqual(row,{state:"provider_pending",holder:"new-status"});
  assert.equal(await chargeStore(id).recordPaid(id,"fixture-race","new-status"),true);
});
const { allocateFiscalNumber } = ANAFNumbering;
const { createFinancialAuditChain, AUDIT_GENESIS_DIGEST } = FinancialAudit;
const { reconcileFiscalLateResponse } = ANAFLateResponse;
const { consumeFiscalRetry } = ANAFRetryApproval;
function sequenceStore(issuer) {
  return { async next({series,year}) {
    const row=await json(`WITH changed AS (
      INSERT INTO sdk_test_invoice_sequences(issuer,series,tax_year,next_value)
      VALUES(${q(issuer)},${q(series)},${year},1)
      ON CONFLICT(issuer,series,tax_year) DO UPDATE SET next_value=sdk_test_invoice_sequences.next_value+1
      RETURNING next_value
    ) SELECT json_build_object('value',next_value)::text FROM changed;`);
    return row.value;
  }};
}
await test("numbering: concurrent allocations are unique and isolated by issuer, series and year",async()=>{
  const numbers=await Promise.all(Array.from({length:12},()=>allocateFiscalNumber(sequenceStore("issuer-a"),"inv",2026)));
  assert.equal(new Set(numbers).size,12);
  assert.deepEqual(numbers.sort(),Array.from({length:12},(_,i)=>"INV-2026-"+String(i+1).padStart(6,"0")));
  assert.equal(await allocateFiscalNumber(sequenceStore("issuer-b"),"INV",2026),"INV-2026-000001");
  assert.equal(await allocateFiscalNumber(sequenceStore("issuer-a"),"INV",2027),"INV-2027-000001");
  assert.equal(await allocateFiscalNumber(sequenceStore("issuer-a"),"CRN",2026),"CRN-2026-000001");
  assert.equal(await allocateFiscalNumber(sequenceStore("issuer-a"),"INV",2026),"INV-2026-000013");
});
const auditCodec=createFinancialAuditChain(Buffer.alloc(32,41));
async function appendAuditedOperation(id,amount,failAudit=false) {
  // Optimistic signed append: CAS on trusted head; retry only local conflicts, never provider calls.
  for(let retry=0;retry<30;retry++) {
    const head=await json("SELECT json_build_object('sequence',sequence,'digest',digest)::text FROM sdk_test_audit_head WHERE id=1;");
    const item=auditCodec.sign({sequence:head.sequence+1,operationId:id,actorId:"fixture-actor",kind:"fixture_credit",
      ledgerKinds:["credit_recorded"],details:{amount}},head.digest);
    const result=await json(`WITH locked AS (
      UPDATE sdk_test_audit_head SET sequence=${item.event.sequence},digest=${q(item.digest)}
      WHERE id=1 AND sequence=${head.sequence} AND digest=${q(head.digest)} RETURNING 1
    ), operation AS (
      INSERT INTO sdk_test_audited_operations(operation_id,amount_minor)
      SELECT ${q(id)},${amount} FROM locked RETURNING operation_id
    ), audit AS (
      INSERT INTO sdk_test_signed_audit(sequence,operation_id,payload,previous_digest,digest)
      SELECT ${item.event.sequence},operation_id,${q(JSON.stringify(item.event))}::jsonb,${q(item.previousDigest)},${q(failAudit?"invalid":item.digest)}
      FROM operation RETURNING 1
    ) SELECT json_build_object('ok',EXISTS(SELECT 1 FROM audit))::text;`);
    if(result.ok)return item;
  }
  throw new Error("Fixture audit CAS exhausted");
}
async function readSignedAudit() {
  return json("SELECT COALESCE(json_agg(json_build_object('event',payload,'previousDigest',previous_digest,'digest',digest) ORDER BY sequence),'[]'::json)::text FROM sdk_test_signed_audit;");
}
await test("audit: concurrent operation and HMAC appends share one contiguous committed chain",async()=>{
  await psql(`INSERT INTO sdk_test_audit_head(id,sequence,digest) VALUES(1,0,${q(AUDIT_GENESIS_DIGEST)});`);
  const items=await Promise.all(Array.from({length:6},(_,i)=>appendAuditedOperation("audit-op-"+i,100+i)));
  const last=items.find(x=>x.event.sequence===6);
  const checkpoint={sequence:6,digest:last.digest};
  const rows=await readSignedAudit();
  assert.equal(auditCodec.verifyCompleteChain(rows,checkpoint),true);
  assert.equal(auditCodec.verifyCompleteChain(rows.slice(0,-1),checkpoint),false);
  assert.equal((await json("SELECT json_build_object('count',count(*)::int)::text FROM sdk_test_audited_operations;")).count,6);
  const tampered=rows.map((x,i)=>i===0?{...x,event:{...x.event,details:{amount:999}}}:x);
  assert.equal(auditCodec.verifyCompleteChain(tampered,checkpoint),false);
});
await test("audit: failed append rolls back operation and head atomically",async()=>{
  const before=await readSignedAudit();
  await assert.rejects(appendAuditedOperation("audit-failed",999,true),/PostgreSQL test query failed/);
  assert.deepEqual(await readSignedAudit(),before);
  const head=await json("SELECT json_build_object('sequence',sequence,'digest',digest)::text FROM sdk_test_audit_head WHERE id=1;");
  assert.equal(head.sequence,6);
  assert.equal(head.digest,before.at(-1).digest);
  assert.equal((await json("SELECT json_build_object('count',count(*)::int)::text FROM sdk_test_audited_operations WHERE operation_id='audit-failed';")).count,0);
});
const lateBytes=Buffer.from("<Invoice><ID>FIXTURE</ID></Invoice>");
const lateHash=createHash("sha256").update(lateBytes).digest("hex");
async function seedLate(id) {
  await psql(`INSERT INTO sdk_test_late_attempts(attempt_id,xml_sha256) VALUES(${q(id)},${q(lateHash)});
    INSERT INTO sdk_test_late_decisions(decision_id,attempt_id) VALUES(${q(id+"-decision")},${q(id)});`);
}
function latePorts(id) {
  return {attemptId:id,transport:{originalReceipt:async()=>({kind:"observed",receipt:{
    attemptId:id,xmlSha256:lateHash,uploadIndex:"812345",origin:"original_authenticated_post",
  }})},store:{
    async readAttempt(attemptId) {
      return json(`SELECT json_build_object('attemptId',attempt_id,'issuerCui','12345674','xmlSha256',xml_sha256,
        'state',state,'uploadIndex',upload_index)::text FROM sdk_test_late_attempts WHERE attempt_id=${q(attemptId)};`);
    },
    async reconcile({attemptId,xmlSha256,uploadIndex,expectedState}) {
      return (await json(`WITH changed AS (
        UPDATE sdk_test_late_attempts SET state='reconciled',upload_index=${q(uploadIndex)}
        WHERE attempt_id=${q(attemptId)} AND xml_sha256=${q(xmlSha256)} AND state=${q(expectedState)} RETURNING attempt_id
      ), audit AS (
        INSERT INTO sdk_test_late_events(attempt_id,event_type) SELECT attempt_id,'reconciled' FROM changed RETURNING 1
      ) SELECT json_build_object('ok',EXISTS(SELECT 1 FROM audit))::text;`)).ok;
    },
    async recordIncident({attemptId,xmlSha256,reason}) {
      return (await json(`WITH inserted AS (
        INSERT INTO sdk_test_late_events(attempt_id,event_type)
        SELECT attempt_id,${q(reason)} FROM sdk_test_late_attempts WHERE attempt_id=${q(attemptId)}
        AND xml_sha256=${q(xmlSha256)} AND state IN ('retry_authorized_with_risk','reconciled','accepted')
        ON CONFLICT DO NOTHING RETURNING 1
      ) SELECT json_build_object('ok',EXISTS(SELECT 1 FROM inserted))::text;`)).ok;
    },
  }};
}
function retryStore(id) {
  return {async consume(decisionId,operatorId) {
    if(operatorId!=="fixture-approver") return null;
    const row=await json(`WITH moved AS (
      UPDATE sdk_test_late_attempts a SET state='retry_authorized_with_risk'
      WHERE a.attempt_id=${q(id)} AND a.state='uncertain' AND EXISTS(
        SELECT 1 FROM sdk_test_late_decisions d WHERE d.decision_id=${q(decisionId)}
          AND d.attempt_id=a.attempt_id AND d.state='approved')
      RETURNING a.attempt_id,a.xml_sha256
    ), consumed AS (
      UPDATE sdk_test_late_decisions d SET state='consumed' FROM moved m
      WHERE d.decision_id=${q(decisionId)} AND d.attempt_id=m.attempt_id AND d.state='approved' RETURNING m.attempt_id,m.xml_sha256
    ), prepared AS (
      INSERT INTO sdk_test_late_retries(new_attempt_id,original_attempt_id,xml_sha256)
      SELECT ${q(id+"-retry")},attempt_id,xml_sha256 FROM consumed RETURNING *
    ), audit AS (
      INSERT INTO sdk_test_late_events(attempt_id,event_type) SELECT original_attempt_id,'retry_consumed' FROM prepared RETURNING 1
    ) SELECT json_build_object('attempt',(SELECT json_build_object('newAttemptId',new_attempt_id,
      'issuerCui','12345674','archiveKey','fixture/archive','xmlSha256',xml_sha256) FROM prepared))::text;`);
    return row.attempt;
  }};
}
const consumeLateRetry=id=>consumeFiscalRetry(retryStore(id),{decisionId:id+"-decision",operatorId:"fixture-approver",readArchive:async()=>lateBytes});
await test("late response: reconciliation and retry consumption contend on the original attempt",async()=>{
  const id="late-race";
  await seedLate(id);
  const [late,retry]=await Promise.allSettled([reconcileFiscalLateResponse(latePorts(id)),consumeLateRetry(id)]);
  assert.equal(late.status,"fulfilled");
  const row=await latePorts(id).store.readAttempt(id);
  if(row.state==="reconciled") {
    assert.equal(retry.status,"rejected");
    assert.equal(late.value.kind,"reconciled");
  } else {
    assert.equal(row.state,"retry_authorized_with_risk");
    assert.equal(retry.status,"fulfilled");
    assert.notEqual(late.value.kind,"reconciled");
  }
  const counts=await json(`SELECT json_build_object('reconciled',count(*) FILTER(WHERE event_type='reconciled')::int,
    'retried',count(*) FILTER(WHERE event_type='retry_consumed')::int)::text FROM sdk_test_late_events WHERE attempt_id=${q(id)};`);
  assert.equal(counts.reconciled+counts.retried,1);
  await assert.rejects(consumeLateRetry(id),/unavailable or already consumed/);
});
await test("late response: original receipt after retry records incident without overwriting retry",async()=>{
  const id="late-after-retry";
  await seedLate(id);
  assert.equal((await consumeLateRetry(id)).newAttemptId,id+"-retry");
  assert.equal((await reconcileFiscalLateResponse(latePorts(id))).kind,"duplicate_risk_incident");
  assert.equal((await latePorts(id).store.readAttempt(id)).state,"retry_authorized_with_risk");
  assert.equal((await json(`SELECT json_build_object('count',count(*)::int)::text FROM sdk_test_late_retries WHERE original_attempt_id=${q(id)};`)).count,1);
});


function storedFiscalZip(name,content) {
  const n=Buffer.from(name),bytes=Buffer.from(content);
  let crc=0xffffffff;
  for(const byte of bytes){crc^=byte;for(let bit=0;bit<8;bit++)crc=(crc>>>1)^(0xedb88320&-(crc&1));}
  crc=(crc^0xffffffff)>>>0;
  const local=Buffer.alloc(30+n.length),central=Buffer.alloc(46+n.length),end=Buffer.alloc(22);
  local.writeUInt32LE(0x04034b50);local.writeUInt16LE(20,4);local.writeUInt32LE(crc,14);
  local.writeUInt32LE(bytes.length,18);local.writeUInt32LE(bytes.length,22);local.writeUInt16LE(n.length,26);n.copy(local,30);
  central.writeUInt32LE(0x02014b50);central.writeUInt16LE(20,4);central.writeUInt16LE(20,6);
  central.writeUInt32LE(crc,16);central.writeUInt32LE(bytes.length,20);central.writeUInt32LE(bytes.length,24);
  central.writeUInt16LE(n.length,28);n.copy(central,46);
  end.writeUInt32LE(0x06054b50);end.writeUInt16LE(1,8);end.writeUInt16LE(1,10);
  end.writeUInt32LE(central.length,12);end.writeUInt32LE(local.length+bytes.length,16);
  return Buffer.concat([local,bytes,central,end]);
}
await test("end-to-end: actual SDK checkout, authenticated payment evidence, UBL, ANAF upload and exact SPV archive",async()=>{
  const order="E2E-ORDER",external="e2e-bank-order",amount=1210,currency="RON";
  const url="https://securepay-uat.ing.ro/mpi_uat/merchants/synthetic/payment_ro.html?mdOrder="+external;
  let registrations=0,statusReads=0,deposited=amount-1,uploads=0;
  const bank=IngWebPay.createIngWebPayClient({userName:"synthetic",password:"synthetic",production:false,merchantSuppliesOrderNumber:true},async (address,opts)=>{
    assert.equal(new URL(address).origin,"https://securepay-uat.ing.ro");
    assert.equal(opts.redirect,"error");assert.equal(opts.body.get("amount"),String(amount));
    assert.equal(opts.body.get("orderNumber"),order);
    registrations++;
    return Response.json({errorCode:"0",orderId:external,formUrl:url});
  });
  const session=await initiatePaymentSession({store:paymentStore,control:{},newAttemptRef:()=>randomUUID(),isSafeUrl:x=>x===url},{
    orderId:order,liveKey:order,provider:"ing_webpay",amountMinor:amount,currency,
    createSession:async()=>{const result=await bank.initiate({orderNumber:order,amountMinor:amount,currency,description:"Synthetic service",returnUrl:"https://merchant.example.test/return"});return{id:result.orderId,url:result.formUrl};},
  });
  assert.equal(session.kind,"session");assert.equal(registrations,1);
  const binding={bindingId:"e2e-binding",intentId:order,provider:"ing_webpay",environment:"uat",accountScope:"fixture-merchant",externalOrderId:external,providerOrderNumber:order,amountMinor:amount,currency};
  const verify=PaymentSafety.PaymentVerifier.createProviderPaymentVerifier({
    binding:{read:async()=>({status:"found",binding})},
    transport:PaymentSafety.BasicTransport.createIngWebPayStatusTransport({environment:"uat",accountScope:binding.accountScope,credentials:async()=>({userName:"synthetic",password:"synthetic"}),fetcher:async(address,opts)=>{
      assert.ok(address.endsWith("/getOrderStatus.do"));assert.equal(opts.body.get("orderId"),external);statusReads++;
      return Response.json({ErrorCode:"0",OrderStatus:2,OrderNumber:order,Amount:amount,depositAmount:deposited,currency:"946"});
    }}),
    matcher:PaymentSafety.BasicStatus.createIngWebPayStatusMatcher(),
    evidence:{record:async evidence=>{
      if(evidence.provider!==binding.provider||evidence.environment!==binding.environment||evidence.accountScope!==binding.accountScope)return {status:"outcome_unknown"};
      const row=await json(`WITH inserted AS (
        INSERT INTO sdk_test_e2e_paid(order_id,evidence) SELECT order_id,${q(JSON.stringify(evidence))}::jsonb FROM sdk_test_payment_sessions
        WHERE order_id=${q(order)} AND provider_order_id=${q(external)} AND amount_minor=${amount} AND currency='RON'
        ON CONFLICT DO NOTHING RETURNING 1
      ) SELECT json_build_object('ok',EXISTS(SELECT 1 FROM inserted))::text;`);
      return {status:row.ok?"recorded":"outcome_unknown"};
    }},
  });
  const paid=()=>json(`SELECT json_build_object('evidence',(SELECT evidence FROM sdk_test_e2e_paid WHERE order_id=${q(order)}))::text;`);
  assert.deepEqual(await verify.verify(binding.bindingId),{status:"review_required"});
  assert.equal((await paid()).evidence,null);
  deposited=amount;
  assert.deepEqual(await verify.verify(binding.bindingId),{status:"verified"});
  assert.equal((await paid()).evidence.depositedAmountMinor,amount);
  assert.equal((await paid()).evidence.provider,binding.provider);
  assert.equal((await paid()).evidence.environment,binding.environment);
  assert.equal((await paid()).evidence.accountScope,binding.accountScope);
  assert.equal(statusReads,2);
  const party={partyType:"company",name:"Synthetic issuer",taxId:"12345674",address:{street:"Example",number:"1",city:"Cluj",countrySubentity:"RO-CJ",countryCode:"RO"}};
  const invoice={invoiceNumber:"INV-E2E",issueDate:"2026-11-24",currency,issuer:party,customer:{...party,name:"Synthetic buyer"},lines:[{id:"1",description:"Synthetic service",quantity:1,unitCode:"C62",unitNetAmountMinor:1000,vatRateBasisPoints:2100}]};
  assert.equal(ANAFVatUBL.calculateFiscalTotals(invoice).grossAmountMinor,(await paid()).evidence.depositedAmountMinor);
  const xml=ANAFVatUBL.createInvoiceUbl(invoice),zip=storedFiscalZip("invoice.xml",xml),uploadIndex="99001",downloadId="99002";
  const anaf=ANAFEfactura.createAnafClient({token:"synthetic-token",cui:party.taxId,production:false},async(address,opts)=>{
    const u=new URL(address);assert.equal(u.origin,"https://webserviceapl.anaf.ro");assert.equal(opts.headers.authorization,"Bearer synthetic-token");
    if(u.pathname.endsWith("/upload")){uploads++;assert.equal(opts.body,xml);assert.equal((await attemptState(invoice.invoiceNumber)).state,"call_started");return new Response('<header ExecutionStatus="0" index_incarcare="'+uploadIndex+'"/>');}
    if(u.pathname.endsWith("/stareMesaj")){assert.equal(u.searchParams.get("id_incarcare"),uploadIndex);return new Response('<header stare="ok" id_descarcare="'+downloadId+'"/>');}
    if(u.pathname.endsWith("/listaMesajeFactura"))return Response.json({mesaje:[{id:downloadId,id_solicitare:uploadIndex,tip:"FACTURA TRIMISA"}]});
    if(u.pathname.endsWith("/descarcare")){assert.equal(u.searchParams.get("id"),downloadId);return new Response(zip);}
    throw Error("Unexpected fixture endpoint");
  });
  const input={submissionId:invoice.invoiceNumber,issuerCui:party.taxId,xml,standard:"UBL",b2c:false};
  const ports=options({upload:async v=>({kind:"accepted",...await anaf.upload(v.xml,v.standard,v.b2c)})});
  let validations=0,valid=false;
  const validate=xml=>ANAFValidation.validateAnafXml(xml,async(address,opts)=>{
    assert.equal(address,"https://webservicesp.anaf.ro/prod/FCTEL/rest/validare/FACT1");
    assert.equal(opts.body,input.xml);validations++;
    return Response.json({stare:valid?"ok":"nok",Messages:[]});
  });
  assert.deepEqual(await ANAFSubmission.validateAndSubmitFiscalDocument(input,{...ports,validate}),{kind:"validation_rejected"});
  assert.equal(uploads,0);
  valid=true;
  assert.deepEqual(await ANAFSubmission.validateAndSubmitFiscalDocument(input,{...ports,validate}),{kind:"accepted",uploadIndex});
  assert.deepEqual(await submitFiscalDocument(input,ports),{kind:"already_recorded",state:"accepted"});assert.equal(uploads,1);assert.equal(validations,2);
  const target={issuerCui:party.taxId,uploadIndex,documentId:invoice.invoiceNumber,kind:"Invoice"};
  const audit={record:async evidence=>{
    await psql(`INSERT INTO sdk_test_e2e_fiscal(document_id,evidence) VALUES(${q(invoice.invoiceNumber)},${q(JSON.stringify(evidence))}::jsonb);`);
    return "recorded";
  },read:async target=>(await json(`SELECT json_build_object('evidence',(SELECT evidence FROM sdk_test_e2e_fiscal WHERE document_id=${q(target.documentId)}))::text;`)).evidence};
  assert.deepEqual(await ANAFOfficialEvidence.verifyOfficialFiscalEvidence({target,client:anaf,storage:archive,audit}),{kind:"hold",reason:"trusted_verifier_not_configured"});
  // Synthetic trusted port only: verifies exact fixture bytes, not a real Ministry signature.
  const verified=await ANAFOfficialEvidence.verifyOfficialFiscalEvidence({target,client:anaf,storage:archive,audit,
    signatureVerifier:{verify:async bytes=>Buffer.from(bytes).equals(zip)},
    claimsReader:{readClaims:async bytes=>Buffer.from(bytes).equals(zip)?{documentId:invoice.invoiceNumber,issuerCui:party.taxId,kind:"Invoice"}:null}});
  assert.equal(verified.kind,"verified");
  assert.equal(verified.sha256,createHash("sha256").update(zip).digest("hex"));
  assert.equal((await json("SELECT json_build_object('count',count(*)::int)::text FROM sdk_test_e2e_fiscal;")).count,1);
});


await test("payment: SDK rejects an economic mismatch even if the persistence adapter returns it",async()=>{
  let calls=0;
  const url="https://securepay-uat.ing.ro/fixture";
  const deps={store:paymentStore,control:{ing_webpay:{replayableCreate:false,readState:async()=>"payable"}},isSafeUrl:x=>x===url};
  const input={orderId:"ORDER-BINDING",liveKey:"order-binding",provider:"ing_webpay",amountMinor:1000,currency:"RON",createSession:async()=>{calls++;return{id:"bank-binding",url};}};
  assert.equal((await initiatePaymentSession(deps,input)).kind,"session");
  const store={...paymentStore,reserve:async()=>({kind:"existing",session:projection((await json(`SELECT row_to_json(s)::text FROM sdk_test_payment_sessions s WHERE live_key=${q(input.liveKey)};`)))})};
  assert.deepEqual(await initiatePaymentSession({...deps,store},{...input,amountMinor:1001}),{kind:"manual_review"});
  assert.deepEqual(await initiatePaymentSession({...deps,store},{...input,currency:"EUR"}),{kind:"manual_review"});
  assert.equal(calls,1);
});
await test("refund settlement: acceptance is not settlement; concurrent evidence commits once",async()=>{
  const {dispatchRefund,reconcileRefundSettlement}=IngRefundSettlement;
  const req={refundId:"rs-1",providerOrderId:"rs-bank",accountScope:"rs-merchant",environment:"uat",amountMinor:1000,currency:"RON",reason:"synthetic"};
  const data=x=>q(JSON.stringify(x))+"::jsonb";
  const result=async statement=>(await json(statement)).ok;
  const store={
    async reserve(v){
      const r=await json(`WITH ins AS (INSERT INTO sdk_test_refund_settlement(id,identity) VALUES(${q(v.refundId)},${data(v)}) ON CONFLICT DO NOTHING RETURNING 1)
      SELECT json_build_object('ok',EXISTS(SELECT 1 FROM ins))::text;`);
      return r.ok?"reserved":"existing";
    },
    markExecuting:v=>result(`WITH m AS (UPDATE sdk_test_refund_settlement SET state='executing' WHERE id=${q(v.refundId)} AND identity=${data(v)} AND state='reserved' RETURNING 1) SELECT json_build_object('ok',EXISTS(SELECT 1 FROM m))::text;`),
    recordAccepted:(v,ref)=>result(`WITH m AS (UPDATE sdk_test_refund_settlement SET state='accepted',provider_ref=${q(ref)} WHERE id=${q(v.refundId)} AND identity=${data(v)} AND state='executing' RETURNING 1) SELECT json_build_object('ok',EXISTS(SELECT 1 FROM m))::text;`),
    markUnknown:async v=>{await psql(`UPDATE sdk_test_refund_settlement SET state='unknown' WHERE id=${q(v.refundId)} AND state='executing';`);},
    readAccepted:async (id,account)=>{const row=await json(`SELECT json_build_object('row',(SELECT row_to_json(s) FROM sdk_test_refund_settlement s WHERE id=${q(id)} AND identity->>'accountScope'=${q(account)} AND state IN ('accepted','settled')))::text;`);return row.row?{...row.row.identity,providerReference:row.row.provider_ref,revision:1}:null;},
    recordSettlement:(v,e,digest)=>result(`WITH m AS (UPDATE sdk_test_refund_settlement SET state='settled',settlement_ref=${q(e.settlementReference)},digest=${q(digest)} WHERE id=${q(v.refundId)} AND state='accepted' AND provider_ref=${q(v.providerReference)} AND identity=${data(req)} RETURNING id), audit AS (INSERT INTO sdk_test_refund_settlement_audit(id,digest) SELECT id,${q(digest)} FROM m RETURNING 1) SELECT json_build_object('ok',EXISTS(SELECT 1 FROM audit))::text;`),
  };
  let sends=0;
  const ports={store,authorize:async()=>true,transport:{submit:async()=>{sends++;return{status:"accepted",providerReference:"rs-provider"};}}};
  const outcomes=await Promise.all(Array.from({length:4},()=>dispatchRefund(req,ports)));
  assert.equal(outcomes.filter(x=>x==="accepted").length,1);assert.equal(sends,1);
  const scope={refundId:req.refundId,accountScope:req.accountScope};
  const observe={...scope,providerOrderId:req.providerOrderId,environment:req.environment,amountMinor:req.amountMinor,currency:req.currency,status:"settled",providerReference:"rs-provider",settlementReference:"rs-final",settledAt:"2026-11-24T10:00:00.000Z"};
  assert.equal(await reconcileRefundSettlement(scope,{...ports,source:{lookup:async()=>({status:"pending"})}}),"pending");
  assert.equal(await reconcileRefundSettlement(scope,{...ports,source:{lookup:async()=>({...observe,amountMinor:999})}}),"manual_review");
  const rs=await Promise.all(Array.from({length:4},()=>reconcileRefundSettlement(scope,{...ports,source:{lookup:async()=>observe}})));
  assert.equal(rs.filter(x=>x==="settled").length,1);
  const row=await json("SELECT json_build_object('state',state,'audit',(SELECT count(*)::int FROM sdk_test_refund_settlement_audit))::text FROM sdk_test_refund_settlement WHERE id='rs-1';");
  assert.deepEqual(row,{state:"settled",audit:1});
});

await test("unknown refund: lost response reconciled exactly once without redispatch",async()=>{
  const {dispatchRefund,reconcileUnknownRefundSettlement}=IngRefundSettlement;
  const req={refundId:"rs-lost",providerOrderId:"rs-bank-lost",accountScope:"rs-merchant",environment:"uat",amountMinor:1000,currency:"RON",reason:"synthetic"};
  const data=x=>q(JSON.stringify(x))+"::jsonb", attempt="rs-attempt-lost";
  const ok=async s=>(await json(s)).ok;
  const store={
    reserve:async v=>await ok(`WITH m AS (INSERT INTO sdk_test_refund_settlement(id,identity) VALUES(${q(v.refundId)},${data(v)}) ON CONFLICT DO NOTHING RETURNING 1) SELECT json_build_object('ok',EXISTS(SELECT 1 FROM m))::text;`)?"reserved":"existing",
    markExecuting:v=>ok(`WITH m AS (UPDATE sdk_test_refund_settlement SET state='executing',dispatch_attempt_id=${q(attempt)} WHERE id=${q(v.refundId)} AND identity=${data(v)} AND state='reserved' RETURNING 1) SELECT json_build_object('ok',EXISTS(SELECT 1 FROM m))::text;`),
    recordAccepted:async()=>{throw Error("must not record acceptance");},
    markUnknown:async v=>{await psql(`UPDATE sdk_test_refund_settlement SET state='unknown',revision=revision+1 WHERE id=${q(v.refundId)} AND state='executing';`);},
    readUnknownDispatch:async(id,account)=>{const r=await json(`SELECT json_build_object('row',(SELECT row_to_json(s) FROM sdk_test_refund_settlement s WHERE id=${q(id)} AND identity->>'accountScope'=${q(account)} AND state='unknown' AND dispatch_attempt_id IS NOT NULL))::text;`);return r.row?{...r.row.identity,state:"outcome_unknown",dispatchAttemptId:r.row.dispatch_attempt_id,providerReference:r.row.provider_ref,revision:r.row.revision}:null;},
    recordUnknownSettlement:(v,e,digest)=>ok(`WITH m AS (UPDATE sdk_test_refund_settlement SET state='settled',provider_ref=${q(e.providerReference)},settlement_ref=${q(e.settlementReference)},digest=${q(digest)},revision=revision+1 WHERE id=${q(v.refundId)} AND identity=${data(req)} AND state='unknown' AND dispatch_attempt_id=${q(v.dispatchAttemptId)} AND revision=${v.revision} AND (provider_ref IS NULL OR provider_ref=${q(e.providerReference)}) RETURNING id), audit AS (INSERT INTO sdk_test_refund_settlement_audit(id,digest) SELECT id,${q(digest)} FROM m RETURNING 1) SELECT json_build_object('ok',EXISTS(SELECT 1 FROM audit))::text;`),
  };
  let sends=0;
  const dispatch={store,authorize:async()=>true,transport:{submit:async()=>{sends++;throw Error("synthetic lost response");}}};
  assert.equal(await dispatchRefund(req,dispatch),"manual_review");
  assert.equal(await dispatchRefund(req,dispatch),"existing");
  const scope={refundId:req.refundId,accountScope:req.accountScope};
  const proof={...scope,status:"settled",providerOrderId:req.providerOrderId,environment:req.environment,amountMinor:req.amountMinor,currency:req.currency,dispatchAttemptId:attempt,providerReference:"rs-recovered",settlementReference:"rs-lost-final",sourceVersion:"fixture-v1",settledAt:"2026-11-24T10:00:00.000Z"};
  const recover={store,authorize:async()=>true,source:{lookup:async()=>proof}};
  assert.equal(await reconcileUnknownRefundSettlement(scope,{...recover,source:{lookup:async()=>({...proof,dispatchAttemptId:"wrong"})}}),"manual_review");
  const outcomes=await Promise.all(Array.from({length:4},()=>reconcileUnknownRefundSettlement(scope,recover)));
  assert.equal(outcomes.filter(v=>v==="settled").length,1);
  assert.equal(await dispatchRefund(req,dispatch),"existing");assert.equal(sends,1);
  const row=await json("SELECT json_build_object('state',state,'ref',provider_ref,'audit',(SELECT count(*)::int FROM sdk_test_refund_settlement_audit WHERE id='rs-lost'))::text FROM sdk_test_refund_settlement WHERE id='rs-lost';");
  assert.deepEqual(row,{state:"settled",ref:"rs-recovered",audit:1});
});
await test("manual fiscal reconciliation: distinct operator CAS updates attempt, invoice and audit exactly once",async()=>{
  const {requestManualReconciliation,approveManualReconciliation}=ANAFManualReconciliation;
  const attemptId="manual-1",facts={documentId:"INV-MANUAL",issuerCui:"12345674",buyerTaxId:"12345674",issueDate:"2026-11-24",grossMinor:1210,currency:"RON"};
  const hash="a".repeat(64),evidence="b".repeat(64),now=new Date("2026-11-24T10:00:00.000Z");
  await psql(`INSERT INTO sdk_test_manual_reconciliation(id,xml_hash,evidence_hash) VALUES(${q(attemptId)},${q(hash)},${q(evidence)});`);
  function decode(row){if(!row)return null;return {...row,requestedAt:new Date(row.requestedAt),expiresAt:new Date(row.expiresAt)};}
  const store={
    async readSource(id){const row=await json(`SELECT json_build_object('row',(SELECT row_to_json(s) FROM sdk_test_manual_reconciliation s WHERE id=${q(id)}))::text;`);return row.row?{attemptId:id,xmlSha256:row.row.xml_hash,state:row.row.state,facts}:null;},
    async currentEvidenceDigest(id){return (await json(`SELECT json_build_object('digest',evidence_hash)::text FROM sdk_test_manual_reconciliation WHERE id=${q(id)};`)).digest;},
    async request(v){
      const {justification,...bound}=v;
      const decision={...bound,id:"manual-decision",revision:1,state:"pending",requestedAt:now,expiresAt:new Date(now.getTime()+60000)};
      await psql(`UPDATE sdk_test_manual_reconciliation SET decision=${q(JSON.stringify(decision))}::jsonb WHERE id=${q(v.attemptId)} AND decision IS NULL AND state='uncertain' AND xml_hash=${q(v.xmlSha256)} AND evidence_hash=${q(v.evidenceSha256)};`);
      return this.readDecision(decision.id);
    },
    async readDecision(id){return decode((await json(`SELECT json_build_object('decision',(SELECT decision FROM sdk_test_manual_reconciliation WHERE decision->>'id'=${q(id)}))::text;`)).decision);},
    async approveAndReconcile(v){
      const row=await json(`WITH m AS (
        UPDATE sdk_test_manual_reconciliation SET state='reconciled',invoice_state='in_progress',upload_index=${q(v.uploadIndex)},decision=jsonb_set(decision,'{state}','"approved"'::jsonb)
        WHERE id=${q(v.attemptId)} AND state='uncertain' AND invoice_state='uncertain' AND xml_hash=${q(v.xmlSha256)} AND evidence_hash=${q(v.evidenceSha256)}
        AND decision->>'id'=${q(v.id)} AND decision->>'state'='pending' AND (decision->>'revision')::int=${v.expectedRevision}
        AND decision->>'requestedBy'<>${q(v.approverId)} AND decision->>'factsSha256'=${q(v.factsSha256)}
        AND decision->>'uploadIndex'=${q(v.uploadIndex)} AND (decision->>'expiresAt')::timestamptz>${q(v.now.toISOString())}::timestamptz
        RETURNING id), audit AS (INSERT INTO sdk_test_manual_audit(id,approver) SELECT id,${q(v.approverId)} FROM m RETURNING 1)
        SELECT json_build_object('ok',EXISTS(SELECT 1 FROM audit))::text;`);
      return row.ok;
    },
  };
  const d=await requestManualReconciliation(store,{attemptId,operatorId:"actor-1",uploadIndex:"12345",observedFacts:facts,justification:"Synthetic evidence reviewed"});
  await assert.rejects(approveManualReconciliation(store,{id:d.id,approverId:"actor-1",now}),/Independent/);
  const outcomes=await Promise.allSettled(Array.from({length:4},(_,i)=>approveManualReconciliation(store,{id:d.id,approverId:"actor-"+(i+2),now})));
  assert.equal(outcomes.filter(x=>x.status==="fulfilled"&&x.value===true).length,1);
  const row=await json("SELECT json_build_object('state',state,'invoice',invoice_state,'index',upload_index,'audit',(SELECT count(*)::int FROM sdk_test_manual_audit))::text FROM sdk_test_manual_reconciliation WHERE id='manual-1';");
  assert.deepEqual(row,{state:"reconciled",invoice:"in_progress",index:"12345",audit:1});
});

await test("fiscal: durable route identity rejects conflicting B2B/B2C replay",async()=>{
  const input=fiscalInput("INV-ROUTE-IDENTITY");let calls=0;
  const ports={store:fiscalStore,archive,transport:{upload:async()=>{calls++;return{kind:"accepted",uploadIndex:"9933"};}}};
  assert.equal((await submitFiscalDocument(input,ports)).kind,"accepted");
  assert.deepEqual(await submitFiscalDocument({...input,b2c:true},ports),{kind:"manual_review"});
  assert.deepEqual(await submitFiscalDocument({...input,standard:"CN"},ports),{kind:"manual_review"});
  assert.equal(calls,1);
});
await test("capture: concurrent write-ahead dispatch and unknown-response recovery",async()=>{
  const {IngCombinedEvidence}=require("../../dist/index.js");
  const {ensureAuthorizedCapture}=IngCombinedEvidence;
  const input={accountScope:"capture-merchant",externalOrderId:"capture-order",orderNumber:"CAPTURE-1",amountMinor:1500,currency:"RON"};
  const identity=JSON.stringify(input);
  await psql(`INSERT INTO sdk_test_capture_orders(id,identity) VALUES(${q(input.externalOrderId)},${q(identity)}::jsonb);`);
  const store={
    async begin(v){
      const row=await json(`WITH m AS (UPDATE sdk_test_capture_orders SET state='started' WHERE id=${q(v.externalOrderId)} AND identity=${q(JSON.stringify(v))}::jsonb AND state='authorized' RETURNING 1) SELECT json_build_object('ok',EXISTS(SELECT 1 FROM m))::text;`);
      return row.ok?"started":"existing";
    },
    async recordVerified(v,e){
      const row=await json(`WITH m AS (UPDATE sdk_test_capture_orders SET state='verified',evidence=${q(JSON.stringify(e))}::jsonb WHERE id=${q(v.externalOrderId)} AND identity=${q(JSON.stringify(v))}::jsonb AND state IN ('started','unknown') RETURNING id), audit AS (INSERT INTO sdk_test_capture_audit(id) SELECT id FROM m RETURNING 1) SELECT json_build_object('ok',EXISTS(SELECT 1 FROM audit))::text;`);
      return row.ok;
    },
    async markUnknown(v){await psql(`UPDATE sdk_test_capture_orders SET state='unknown' WHERE id=${q(v.externalOrderId)} AND identity=${q(JSON.stringify(v))}::jsonb AND state='started';`);},
  };
  let calls=0,paid=false;
  const transport={
    status:async()=>({orderStatus:paid?2:1,orderNumber:input.orderNumber,amountMinor:1500,depositAmountMinor:paid?1500:0,currency:"RON"}),
    capture:async()=>{calls++;throw Error("simulated lost receipt");},
  };
  const ports={store,authorize:async()=>true,transport};
  const results=await Promise.all(Array.from({length:4},()=>ensureAuthorizedCapture(input,ports)));
  assert.equal(results.every(x=>x.kind==="manual_review"),true);assert.equal(calls,1);
  paid=true;
  assert.equal((await ensureAuthorizedCapture(input,ports)).kind,"verified");assert.equal(calls,1);
  const row=await json("SELECT json_build_object('state',state,'audit',(SELECT count(*)::int FROM sdk_test_capture_audit))::text FROM sdk_test_capture_orders WHERE id='capture-order';");
  assert.deepEqual(row,{state:"verified",audit:1});
});

await test("fiscal credit: concurrent cumulative reservations and lost acknowledgement",async()=>{
  const {ANAFReversal}=require("../../dist/index.js");
  const party={partyType:"company",name:"Synthetic issuer",taxId:"12345674",address:{street:"Example",number:"1",city:"Cluj",countrySubentity:"RO-CJ",countryCode:"RO"}};
  const originalInvoice={invoiceNumber:"INV-CREDIT",issueDate:"2026-11-23",currency:"RON",issuer:party,customer:{...party,name:"Synthetic buyer"},lines:[{id:"1",description:"Service",quantity:1,unitCode:"C62",unitNetAmountMinor:1000,vatRateBasisPoints:0}]};
  const input={accountScope:"tenant-credit",originalDocumentId:"doc-credit",originalInvoice,creditNoteNumber:"CN-A",reversalIssueDate:"2026-11-24",reason:"billing_error",partialAmountMinor:600};
  const hash=ANAFVatUBL.sha256FiscalArtifact(ANAFVatUBL.createInvoiceUbl(originalInvoice));
  await psql(`INSERT INTO sdk_test_original_credits VALUES ('tenant-credit','12345674','doc-credit',${q(hash)},1000,'RON','INV-CREDIT','2026-11-23');`);
  const store={async reserve(v){
    const identity=q(JSON.stringify(v))+"::jsonb";
    const scope=q(v.accountScope),issuer=q(v.issuerCui),doc=q(v.originalDocumentId),note=q(v.creditNoteNumber);
    const row=await json(`BEGIN;
      SELECT pg_advisory_xact_lock(hashtextextended(${scope}||':'||${issuer},0));
      WITH original AS (SELECT * FROM sdk_test_original_credits WHERE scope=${scope} AND issuer=${issuer} AND document_id=${doc}
        AND xml_hash=${q(v.originalXmlSha256)} AND gross_minor=${v.originalGrossMinor} AND currency=${q(v.currency)}
        AND invoice_number=${q(v.originalInvoiceNumber)} AND invoice_date=${q(v.originalInvoiceDate)}::date),
      prior AS (SELECT * FROM sdk_test_credit_reservations WHERE scope=${scope} AND issuer=${issuer} AND note_number=${note}),
      inserted AS (INSERT INTO sdk_test_credit_reservations SELECT ${scope},${issuer},${doc},${note},${v.creditGrossMinor},${identity}
        FROM original WHERE NOT EXISTS(SELECT 1 FROM prior) AND gross_minor >= ${v.creditGrossMinor}+
        COALESCE((SELECT sum(gross_minor) FROM sdk_test_credit_reservations WHERE scope=${scope} AND issuer=${issuer} AND document_id=${doc}),0)
        RETURNING identity)
      SELECT CASE WHEN EXISTS(SELECT 1 FROM inserted) THEN json_build_object('kind','reserved','identity',(SELECT identity FROM inserted))
        WHEN NOT EXISTS(SELECT 1 FROM original) THEN json_build_object('kind','conflict')
        WHEN EXISTS(SELECT 1 FROM prior WHERE identity=${identity}) THEN json_build_object('kind','existing','identity',(SELECT identity FROM prior))
        WHEN EXISTS(SELECT 1 FROM prior) THEN json_build_object('kind','conflict')
        ELSE json_build_object('kind','limit_exceeded') END::text;
      COMMIT;`);
    return row;
  }};
  const ports={store,authorize:async()=>true};
  const results=await Promise.all(["CN-A","CN-B"].map(creditNoteNumber=>ANAFReversal.reserveFiscalCreditNote({...input,creditNoteNumber},ports)));
  assert.equal(results.filter(x=>x.kind==="reserved").length,1);
  assert.equal(results.filter(x=>x.kind==="limit_exceeded").length,1);
  const winner=results.find(x=>x.kind==="reserved").identity.creditNoteNumber;
  assert.equal((await ANAFReversal.reserveFiscalCreditNote({...input,creditNoteNumber:winner},ports)).kind,"existing");
  const final={...input,creditNoteNumber:"CN-C",partialAmountMinor:400};
  const lost={...ports,store:{async reserve(v){await store.reserve(v);throw Error("simulated lost receipt");}}};
  assert.equal((await ANAFReversal.reserveFiscalCreditNote(final,lost)).kind,"manual_review");
  assert.equal((await ANAFReversal.reserveFiscalCreditNote(final,ports)).kind,"existing");
  assert.equal((await ANAFReversal.reserveFiscalCreditNote({...input,creditNoteNumber:"CN-D",partialAmountMinor:1},ports)).kind,"limit_exceeded");
  const total=await json("SELECT json_build_object('total',sum(gross_minor)::int,'count',count(*)::int)::text FROM sdk_test_credit_reservations;");
  assert.deepEqual(total,{total:1000,count:2});
});

await test("bank admission: concurrent manifest replay, duplicate digest and uncertain acknowledgement",async()=>{
  const {IngBankEvidenceArchive}=require("../../dist/index.js");
  const {createBankEvidenceArchive,admitBankEvidence}=IngBankEvidenceArchive;
  const objects=new Map();
  const archive=createBankEvidenceArchive({keyId:"fixture",encryptionKey:Buffer.alloc(32,12),indexKey:Buffer.alloc(32,34),
    store:{async putIfAbsent(id,value){if(objects.has(id))return "existing";objects.set(id,value);return "created";},
      async get(id){return objects.get(id)??null;}}});
  const bytes=Buffer.from("synthetic unverified bank export");
  const candidate={commandId:"bank-fixture-1",accountScope:"bank-fixture-account",actorSubject:"fixture-actor",
    source:{kind:"bank_statement",format:"csv"},sha256:createHash("sha256").update(bytes).digest("hex"),byteLength:bytes.length};
  const manifest={async register(v){
    const scope=q(v.accountScope),command=q(v.commandId),kind=q(v.source.kind),digest=q(v.sha256),data=q(JSON.stringify(v))+"::jsonb";
    return await json(`BEGIN ISOLATION LEVEL READ COMMITTED;
      SELECT pg_advisory_xact_lock(hashtextextended('fixture-bank:'||${scope},0));
      WITH prior AS (SELECT * FROM sdk_test_bank_manifests WHERE scope=${scope} AND command_id=${command}),
      inserted AS (INSERT INTO sdk_test_bank_manifests VALUES(${scope},${command},${kind},${digest},${data})
        ON CONFLICT DO NOTHING RETURNING candidate)
      SELECT CASE WHEN EXISTS(SELECT 1 FROM inserted) THEN json_build_object('kind','recorded','candidate',(SELECT candidate FROM inserted))
        WHEN EXISTS(SELECT 1 FROM prior WHERE candidate=${data}) THEN json_build_object('kind','replayed','candidate',(SELECT candidate FROM prior))
        ELSE json_build_object('kind','conflict') END::text;
      COMMIT;`);
  }};
  const ports={archive,manifest,authorize:async()=>true};
  const first=await Promise.all([admitBankEvidence(candidate,bytes,ports),admitBankEvidence(candidate,bytes,ports)]);
  assert.equal(first.every(x=>x.kind==="quarantined_unverified"),true);
  assert.deepEqual(first[0],first[1]);
  assert.equal((await admitBankEvidence({...candidate,commandId:"bank-duplicate"},bytes,ports)).kind,"conflict");
  const other={...candidate,accountScope:"bank-other-account"};
  const lost={...ports,manifest:{async register(v){await manifest.register(v);throw Error("simulated lost acknowledgement");}}};
  assert.equal((await admitBankEvidence(other,bytes,lost)).kind,"outcome_unknown");
  assert.equal((await admitBankEvidence(other,bytes,ports)).kind,"quarantined_unverified");
  const row=await json("SELECT json_build_object('count',count(*)::int)::text FROM sdk_test_bank_manifests;");
  assert.equal(row.count,2);
  assert.equal(objects.size,3); // Preserve even unlinked encrypted originals; never auto-delete.
});

console.log("PostgreSQL integration PASS: "+acceptance.length+" scenarios (synthetic records only)");
