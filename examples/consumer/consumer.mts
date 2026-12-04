import { ANAFIdentity, IngStates } from "ing-webpay-anaf-sdk-ts";

const normalized: string | null = ANAFIdentity.normalizeCui("RO12345674");
const verdict: IngStates.PaymentOutcome = IngStates.classifyPaymentOutcome(42);
void [normalized, verdict];
