import { boundedCredential } from "../gateway/ing/credentialAdmission";
/**
 * @file Public payment safety SDK module.
 * @remarks Keep provider credentials and customer records out of source control.
 * Bank or fiscal transport timeouts are indeterminate outcomes that require reconciliation.
 */

import { parseStrictProviderJson } from "../gateway/ing/strictJson";
import type { PaymentVerificationDependencies } from "./verify-provider-payment";

type Environment = "uat" | "live";
type Credentials = Readonly<{ userName: string; password: string }>;
type Fetcher = (url: string, options: RequestInit) => Promise<Response>;

type TransportOptions = Readonly<{
  environment: Environment;
  accountScope: string;
  credentials: () => Promise<Credentials>;
  fetcher?: Fetcher;
  timeoutMs?: number;
}>;

const endpoint: Record<Environment, string> = {
  uat: "https://securepay-uat.ing.ro/mpi_uat/rest/getOrderStatus.do",
  live: "https://securepay.ing.ro/mpi/rest/getOrderStatus.do",
};
const maxResponseBytes = 16_384;
const boundedId = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value);

async function readBoundedBody(body: ReadableStream<Uint8Array> | null): Promise<string | null> {
  if (!body) return null;
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxResponseBytes) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } finally {
    reader.releaseLock();
  }
}

/**
 * Reads status from fixed ING endpoints with bounded timeouts and payload size.
 * @returns A verified or normalized value, or a typed outcome to be handled by the caller.
 */
export function createIngWebPayStatusTransport(
  options: TransportOptions,
): PaymentVerificationDependencies["transport"] {
  const config = Object.freeze({ ...options });
  const fetcher = config.fetcher ?? globalThis.fetch.bind(globalThis);
  const timeoutMs = config.timeoutMs ?? 5000;
  return {
    async read(input) {
      let orderId: string;
      try {
        const requested = Object.freeze({ ...input });
        orderId = requested.externalOrderId;
        if (
          (config.environment !== "uat" && config.environment !== "live") ||
          !boundedId(config.accountScope) ||
          requested.environment !== config.environment ||
          requested.accountScope !== config.accountScope ||
          !boundedId(orderId) ||
          !Number.isInteger(timeoutMs) ||
          timeoutMs < 1 ||
          timeoutMs > 20_000
        ) {
          return { status: "outcome_unknown" };
        }
      } catch {
        return { status: "outcome_unknown" };
      }

      const controller = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const deadline = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(new Error("ING status request timed out"));
        }, timeoutMs);
      });
      try {
        const credentials = await Promise.race([config.credentials(), deadline]);
        if (
          !credentials ||
          !boundedCredential(credentials.userName) ||
          !boundedCredential(credentials.password)
        ) {
          return { status: "outcome_unknown" };
        }
        const response = await Promise.race([
          fetcher(endpoint[config.environment], {
            method: "POST",
            headers: {
              "content-type": "application/x-www-form-urlencoded",
              accept: "application/json",
            },
            body: new URLSearchParams({
              orderId: orderId,
              userName: credentials.userName,
              password: credentials.password,
            }),
            redirect: "error",
            credentials: "omit",
            cache: "no-store",
            referrerPolicy: "no-referrer",
            signal: controller.signal,
          }),
          deadline,
        ]);
        if (response.status !== 200 || response.redirected) {
          return { status: "outcome_unknown" };
        }
        const body = await Promise.race([readBoundedBody(response.body), deadline]);
        if (!body) return { status: "outcome_unknown" };
        const parsed: unknown = parseStrictProviderJson(body);
        if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
          return { status: "outcome_unknown" };
        }
        const fields = parsed as Record<string, unknown>;
        // Never silently discard contradictory aliases of economic evidence.
        for (const [canonical, alias] of [
          ["ErrorCode", "errorCode"], ["OrderStatus", "orderStatus"],
          ["OrderNumber", "orderNumber"], ["Amount", "amount"],
          ["depositAmount", "DepositAmount"], ["currency", "Currency"],
        ]) {
          if (Object.hasOwn(fields, alias) &&
              (!Object.hasOwn(fields, canonical) || fields[canonical] !== fields[alias])) {
            return { status: "outcome_unknown" };
          }
        }
        return {
          status: "received",
          requestedExternalOrderId: orderId,
          response: {
            ErrorCode: fields.ErrorCode,
            OrderStatus: fields.OrderStatus,
            OrderNumber: fields.OrderNumber,
            Amount: fields.Amount,
            depositAmount: fields.depositAmount,
            currency: fields.currency,
          },
        };
      } catch {
        return { status: "outcome_unknown" };
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
