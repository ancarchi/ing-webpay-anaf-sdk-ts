/**
 * Human-authorized, read-only UAT smoke tests. Never performs charges or XML uploads.
 * No live operation credentials or identifiers are logged.
 */
import assert from "node:assert/strict";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { IngWebPay, ANAFEfactura } = require("../../dist/index.js");

if (process.env.SDK_PROVIDER_READONLY_APPROVED !== "I_HAVE_AUTHORIZED_READ_ONLY_UAT_TESTS") {
  throw new Error("Read-only provider authorization phrase is required");
}
if (process.env.SDK_PROVIDER_ENVIRONMENT !== "uat") {
  throw new Error("Only UAT/test endpoints are supported by this smoke test");
}
const provider = process.argv[2];
if (provider !== "ing" && provider !== "anaf") {
  throw new Error("Choose exactly one provider: ing or anaf");
}
function required(name) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error("Missing protected environment variable: " + name);
  return value;
}
if (provider === "ing") {
  const userName = required("SDK_ING_UAT_USER");
  const password = required("SDK_ING_UAT_PASSWORD");
  const orderId = required("SDK_ING_UAT_ORDER_ID");
  assert.match(orderId,/^[A-Za-z0-9._-]{1,64}$/);
  const bank = IngWebPay.createIngWebPayClient({
    userName,password,production:false,
    merchantSuppliesOrderNumber:false,reverseEnabled:false,
  });
  const status = await bank.status(orderId);
  assert.ok(status && Number.isInteger(status.orderStatus) && status.orderStatus >= 0);
  console.log("ING UAT read-only status schema PASS; no payment operation executed");
} else {
  const token = required("SDK_ANAF_TEST_ACCESS_TOKEN");
  const cui = required("SDK_ANAF_TEST_ISSUER_CUI");
  assert.match(cui,/^[0-9]{2,12}$/);
  const client = ANAFEfactura.createAnafClient({token,cui,production:false});
  const messages = await client.listMessages(1);
  assert.ok(Array.isArray(messages));
  for (const item of messages) {
    assert.ok(typeof item.id === "string" && typeof item.messageType === "string");
  }
  const uploadIndex = process.env.SDK_ANAF_TEST_UPLOAD_INDEX?.trim();
  if (uploadIndex) {
    assert.match(uploadIndex,/^[0-9]{1,32}$/);
    const status = await client.status(uploadIndex);
    assert.ok(status && typeof status.status === "string" && status.status.length > 0);
  }
  console.log("ANAF test read-only status/message schema PASS; no fiscal submission executed");
}
