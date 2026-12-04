import { ANAFIdentity, IngStates, IngWebPay } from "ing-webpay-anaf-sdk-ts";

const taxId: string | null = ANAFIdentity.normalizeCui("RO12345674");
const paymentOutcome: IngStates.PaymentOutcome = IngStates.classifyPaymentOutcome(42);
const client = IngWebPay.createIngWebPayClient({
  userName: "synthetic", password: "synthetic", production: false,
  merchantSuppliesOrderNumber: false, reverseEnabled: false,
});
void [taxId, paymentOutcome, client.allowedHosts];
