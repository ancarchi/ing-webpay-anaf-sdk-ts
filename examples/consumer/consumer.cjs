"use strict";
const assert = require("node:assert/strict");
const { ANAFIdentity, IngStates, IngWebPay } = require("ing-webpay-anaf-sdk-ts");

assert.equal(ANAFIdentity.normalizeCui("RO12345674"), "12345674");
assert.equal(IngStates.classifyPaymentOutcome(42), "pending");
const client = IngWebPay.createIngWebPayClient({
  userName: "synthetic", password: "synthetic", production: false,
  merchantSuppliesOrderNumber: false, reverseEnabled: false,
});
assert.ok(client.allowedHosts.includes("securepay-uat.ing.ro"));
console.log("CJS consumer PASS (no provider requests)");
