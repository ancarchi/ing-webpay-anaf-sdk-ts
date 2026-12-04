import { boundedCredential } from "./credentialAdmission";
/**
 * @file Public ING WebPay SDK module.
 * @remarks Keep provider credentials and customer records out of source control.
 * Bank or fiscal transport timeouts are indeterminate outcomes that require reconciliation.
 */

import { parseStrictProviderJson } from "./strictJson";

type Environment = Record<string, string | undefined>;

const RETRYABLE_CODES: Record<string, boolean> = {
  "1": false, 
  "3": false, 
  "4": false, 
  "5": false, 
  "7": true, 
};

/**
 * Definitive rejection returned by the ING WebPay API.
 */
export class IngExplicitError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "IngExplicitError";
  }

  get retryable(): boolean {
    return RETRYABLE_CODES[this.code] ?? false;
  }
}

/**
 * A bank operation with unknown final outcome that must be reconciled.
 */
export class IngAmbiguousError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "IngAmbiguousError";
  }
}

const TEST_BASE_URL = "https://securepay-uat.ing.ro/mpi_uat/rest";
const PRODUCTION_BASE_URL = "https://securepay.ing.ro/mpi/rest";

const SALE_JSON_OPTIONS = {
  OrderType: "msfunding",
  ProcessingCode: "000000",
  "3DSecureUsage": "YES",
} as const;

const EMPTY_ORDER_BUNDLE = "{}";

const BASIC_JSON_OPTIONS = { FORCE_3DS2: "true" } as const;

/**
 * Public RECURRING_TYPE contract for ING WebPay.
 */
export const RECURRING_TYPE = "MANUAL";

/**
 * Public CURRENCY_CODES contract for ING WebPay.
 */
export const CURRENCY_CODES = { RON: "946", EUR: "978" } as const;

/**
 * Maps a numeric ISO 4217 currency representation to the SDK currency.
 * @returns A verified or normalized value, or a typed outcome to be handled by the caller.
 */
export function currencyFromCode(code: string | undefined): string | undefined {
  if (code === undefined) return undefined;
  for (const [name, iso] of Object.entries(CURRENCY_CODES)) if (iso === code) return name;
  return code;
}

/**
 * Public DEFAULT_ING_TIMEOUT_MS contract for ING WebPay.
 */
export const DEFAULT_ING_TIMEOUT_MS = 20_000;

/**
 * Server-only configuration for the ING WebPay payment client.
 */
export interface IngConfig {

  userName: string;

  password: string;

  production: boolean;

  timeoutMs?: number;
  /** Explicit merchant confirmation that ING accepts caller-supplied order numbers. */
  merchantSuppliesOrderNumber?: boolean;
  /** Merchant permission to request bank reverse.do operations; disabled by default. */
  reverseEnabled?: boolean;
}

/**
 * Reads API credentials and defaults to non-production mode.
 * @returns A verified or normalized value, or a typed outcome to be handled by the caller.
 */
export function configFromEnvironment(environment: Environment = process.env): IngConfig {

  const userName = environment.ING_API_USER?.trim() ?? "";
  const password = environment.ING_API_PASSWORD?.trim() ?? "";
  if (!userName || !password) {
    throw new Error("ING WebPay merchant credentials are missing");
  }

  const raw = Number(environment.ING_TIMEOUT_MS);
  const timeoutMs = Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_ING_TIMEOUT_MS;
  return {
    userName, password, production: environment.ING_ENV?.trim() === "live", timeoutMs,
    merchantSuppliesOrderNumber: environment.ING_MERCHANT_ORDER_NUMBER_ENABLED === "true",
    reverseEnabled: environment.ING_REVERSE_ENABLED === "true",
  };
}

const baseUrl = (c: IngConfig): string => (c.production ? PRODUCTION_BASE_URL : TEST_BASE_URL);

/**
 * Sends a bounded, form-encoded request to a fixed bank endpoint.
 * @throws IngAmbiguousError when the outcome cannot be established.
 */
async function request(
  c: IngConfig,
  endpoint: string,
  fields: Record<string, string>,
  fetchImpl: typeof fetch,
): Promise<Record<string, unknown>> {

  if (!boundedCredential(c.userName) || !boundedCredential(c.password) || !Number.isSafeInteger(c.timeoutMs ?? DEFAULT_ING_TIMEOUT_MS) ||
      (c.timeoutMs ?? DEFAULT_ING_TIMEOUT_MS) < 1 || (c.timeoutMs ?? DEFAULT_ING_TIMEOUT_MS) > 60_000) {
    throw new IngExplicitError("local", "Invalid ING credentials or timeout configuration");
  }
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_,reject)=>{
    timer=setTimeout(()=>{controller.abort();reject(new IngAmbiguousError("ING request deadline exceeded"));},c.timeoutMs ?? DEFAULT_ING_TIMEOUT_MS);
  });
  try {
    return await Promise.race([requestBody(c,endpoint,fields,fetchImpl,controller.signal),deadline]);
  } finally {clearTimeout(timer);}
}

async function requestBody(c: IngConfig, endpoint: string, fields: Record<string,string>, fetchImpl: typeof fetch, signal: AbortSignal): Promise<Record<string,unknown>> {
  const body = new URLSearchParams({ userName: c.userName, password: c.password, ...fields });

  let response: Response;
  try {
    response = await fetchImpl(`${baseUrl(c)}/${endpoint}`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", "accept": "application/json" },
      redirect: "error",
      credentials: "omit",
      cache: "no-store",
      referrerPolicy: "no-referrer",
      body: body,

      signal,
    });
  } catch (e) {
    const timedOut = e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError");
    throw new IngAmbiguousError(
      timedOut
        ? `ING WebPay: request ${endpoint} timed out (${c.timeoutMs ?? DEFAULT_ING_TIMEOUT_MS} ms) ; the outcome is unknown`
        : `ING WebPay: request ${endpoint} received no response`,
    );
  }

  if (response.redirected === true) {
    throw new IngAmbiguousError("Unexpected bank redirect");
  }
  // The bank response must be bounded even for chunked HTTP/2 responses.
  const maxResponseBytes = 256 * 1024;
  const declaredLength = response.headers?.get?.("content-length");
  if (declaredLength && (!/^[0-9]+$/.test(declaredLength) || Number(declaredLength) > maxResponseBytes)) {
    throw new IngAmbiguousError("ING WebPay response exceeds size limit");
  }
  let text: string;
  try {
    if (response.body && typeof response.body.getReader === "function") {
      const reader = response.body.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      try {
        for (;;) {
          const part = await reader.read();
          if (part.done) break;
          total += part.value.byteLength;
          if (total > maxResponseBytes) { await reader.cancel(); throw new IngAmbiguousError("ING WebPay response too large"); }
          chunks.push(part.value);
        }
      } finally { reader.releaseLock(); }
      const collected = new Uint8Array(total);
      let cursor = 0;
      for (const part of chunks) { collected.set(part, cursor); cursor += part.byteLength; }
      text = new TextDecoder("utf-8", { fatal: true }).decode(collected);
    } else {
      text = await response.text();
      if (Buffer.byteLength(text, "utf8") > maxResponseBytes) throw new IngAmbiguousError("ING WebPay response too large");
    }
  } catch {
    throw new IngAmbiguousError("ING WebPay response could not be read safely");
  }

  let date: Record<string, unknown>;
  try {
    const parsed: unknown = text ? parseStrictProviderJson(text) : null;
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Invalid envelope");
    date = parsed as Record<string, unknown>;
  } catch {
    throw new IngAmbiguousError(`ING WebPay: invalid JSON response from ${endpoint}`);
  }

  const codes = ["errorCode", "ErrorCode"].filter(key => Object.hasOwn(date, key)).map(key => date[key]);
  if (codes.some(value => !((typeof value === "string" && /^[0-9]{1,8}$/.test(value)) ||
      (typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= 99_999_999)))) {
    throw new IngAmbiguousError("Invalid bank error code");
  }
  const normalized = codes.map(value => String(value));
  if (new Set(normalized).size > 1) throw new IngAmbiguousError("Conflicting bank error codes");
  const code = normalized[0];
  if (!response.ok) throw new IngAmbiguousError(`ING WebPay: HTTP ${response.status} at ${endpoint}`);
  if (code && code !== "0") {
    throw new IngExplicitError(code, `ING rejected ${endpoint}`);
  }

  if (endpoint !== "getOrderStatusExtended.do" && code !== "0") {
    throw new IngAmbiguousError("Missing explicit bank operation acknowledgement");
  }
  return date;
}

function readString(date: Record<string, unknown>, ...fields: string[]): string | undefined {
  const values = fields.filter(c=>Object.hasOwn(date,c)).map(c=>date[c]);
  const normalized=values.map(v=>typeof v==="string"&&v.trim()?v.trim():typeof v==="number"&&Number.isSafeInteger(v)?String(v):undefined);
  if(new Set(normalized).size>1) throw new IngAmbiguousError("Conflicting bank response aliases");
  return normalized[0];
}

function readInteger(date: Record<string, unknown>, ...fields: string[]): number | undefined {
  const normalized=fields.filter(c=>Object.hasOwn(date,c)).map(c=>{
    const v=date[c];
    if(typeof v==="number"&&Number.isSafeInteger(v))return v;
    if(typeof v==="string"&&/^-?\d+$/.test(v)&&Number.isSafeInteger(Number(v)))return Number(v);
    return undefined;
  });
  if(new Set(normalized).size>1)throw new IngAmbiguousError("Conflicting bank numeric aliases");
  return normalized[0];
}

function asObject(v: unknown): Record<string, unknown> {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

function normalizeReconciliationId(v: string): string {
  return v.length <= 20 ? v : v.slice(v.length - 20);
}

const ORDER_NUMBER_VALID = /^[A-Za-z0-9._:-]{1,128}$/;

/**
 * Validates economic facts before a money-moving bank call is constructed.
 * @throws IngExplicitError - For unsupported amounts or order identifiers.
 */
function validateBankPaymentInput(orderNumber: string, amountMinor: number): void {
  if (typeof orderNumber !== "string" || !ORDER_NUMBER_VALID.test(orderNumber) ||
      !Number.isSafeInteger(amountMinor) || amountMinor <= 0) {
    throw new IngExplicitError("local", "Invalid payment order or amount");
  }
}

/**
 * Fail closed on unsupported currencies even when JavaScript callers bypass TypeScript types.
 */
function requireSupportedCurrency(currency: unknown): void {
  if (currency !== "RON" && currency !== "EUR") {
    throw new IngExplicitError("local", "Unsupported ING payment currency");
  }
}

/**
 * Checks that merchant callbacks use authenticated HTTPS with no user info.
 */
function requireSecureReturnUrl(value: string): void {
  let url: URL;
  try { url = new URL(value); }
  catch { throw new IngExplicitError("local", "Invalid payment return URL"); }
  if (url.protocol !== "https:" || !url.hostname || url.username || url.password ||
      url.hash) {
    throw new IngExplicitError("local", "Invalid payment return URL");
  }
}

/**
 * Allows bank-hosted pages only from the configured fixed ING environment.
 * No untrusted formUrl is handed to a browser.
 */
function validateHostedCheckout(value: string, config: IngConfig, orderId: string): void {
  if (!value || value.length > 2048 || value !== value.trim() ||
      !/^[A-Za-z0-9._-]{1,64}$/.test(orderId)) {
    throw new IngAmbiguousError("Invalid hosted checkout reference");
  }
  let url: URL;
  try { url = new URL(value); }
  catch { throw new IngAmbiguousError("Invalid hosted checkout URL"); }
  const allowedOrigin = config.production
    ? "https://securepay.ing.ro" : "https://securepay-uat.ing.ro";
  const prefix = config.production ? "/mpi/merchants/" : "/mpi_uat/merchants/";
  if (url.origin !== allowedOrigin || url.username || url.password || url.hash ||
      !url.pathname.startsWith(prefix) ||
      !/\/payment_(ro|en)\.html$/.test(url.pathname) ||
      url.searchParams.size !== 1 ||
      url.searchParams.get("mdOrder") !== orderId) {
    throw new IngAmbiguousError("Untrusted or mismatched hosted checkout URL");
  }
}

const ORDER_ID_VALID = /^[A-Za-z0-9._-]{1,64}$/;

function requireOrderId(orderId: string): string {
  if (typeof orderId !== "string" || !ORDER_ID_VALID.test(orderId)) {
    throw new IngExplicitError("local", "Invalid bank order ID");
  }
  return orderId;
}

/**
 * Bank registration result containing an order identifier and hosted checkout URL.
 */
export interface PaymentRegistration {

  orderId: string;

  formUrl: string;
}

/**
 * Untrusted normalized order-status values from the extended bank status API.
 */
export interface OrderStatus {

  orderStatus: number | undefined;

  orderNumber: string | undefined;

  amountMinor: number | undefined;
  /** Sum actually deposited, when included in the authenticated response. */
  depositAmountMinor?: number;

  currency: string | undefined;

  maskedCard: string | undefined;

  bindingId: string | undefined;

  recurrenceId: string | undefined;

  clientId: string | undefined;
}

/**
 * Input for a simple payment registration or recurring-card mandate.
 */
export interface RegistrationParams {

  orderNumber: string;

  amountMinor: number;

  currency: keyof typeof CURRENCY_CODES;

  description: string;

  returnUrl: string;

  clientId?: string;

  recurrence?: { start: Date; end: Date };

  reconciliationId?: string;
}

function registrationFields(p: RegistrationParams): Record<string, string> {

  const fields: Record<string, string> = {
    orderNumber: p.orderNumber,
    amount: String(p.amountMinor),
    currency: CURRENCY_CODES[p.currency],
    description: p.description,
    returnUrl: p.returnUrl,
    language: "ro",
  };

  if (p.recurrence) {

    fields.clientId = p.clientId ?? "0";
    fields.recurrenceType = RECURRING_TYPE;
    fields.recurrenceStartDate = formatIngDate(p.recurrence.start);
    fields.recurrenceEndDate = formatIngDate(p.recurrence.end);
    fields.jsonParams = JSON.stringify({
      ...SALE_JSON_OPTIONS,
      InternalTransactionID: p.reconciliationId ?? p.orderNumber,
    });
  } else {

    fields.orderBundle = EMPTY_ORDER_BUNDLE;
    fields.jsonParams = JSON.stringify(BASIC_JSON_OPTIONS);
  }

  if (p.reconciliationId) fields.reconciliationId = normalizeReconciliationId(p.reconciliationId);
  return fields;
}

async function registerPayment(
  config: IngConfig,
  fetchImpl: typeof fetch,
  endpoint: string,
  p: RegistrationParams,
): Promise<PaymentRegistration> {
  if (config.merchantSuppliesOrderNumber !== true) {
    throw new IngExplicitError("local", "Merchant order-number capability is not enabled");
  }
  validateBankPaymentInput(p.orderNumber, p.amountMinor);
  requireSupportedCurrency(p.currency);
  requireSecureReturnUrl(p.returnUrl);
  if (typeof p.description !== "string" || p.description.length === 0 ||
      p.description.length > 255 || /[\x00-\x1f\x7f]/.test(p.description)) {
    throw new IngExplicitError("local", "Invalid payment description");
  }
  if (p.recurrence && (Number.isNaN(p.recurrence.start.getTime()) ||
      Number.isNaN(p.recurrence.end.getTime()) ||
      p.recurrence.start >= p.recurrence.end)) {
    throw new IngExplicitError("local", "Invalid recurring mandate dates");
  }

  const date = await request(config, endpoint, registrationFields(p), fetchImpl);
  const orderId = readString(date, "orderId", "OrderId");
  const formUrl = readString(date, "formUrl", "FormUrl");

  if (!orderId || !formUrl) throw new IngAmbiguousError("ING WebPay: incomplete registration response");
  validateHostedCheckout(formUrl, config, orderId);
  return { orderId, formUrl };
}

/**
 * Creates a server-side multi-operation ING WebPay client. It does not issue payment entitlements.
 * @returns A verified or normalized value, or a typed outcome to be handled by the caller.
 */
export function createIngWebPayClient(
  config: IngConfig,
  fetchImpl: typeof fetch = (...a: Parameters<typeof fetch>) => globalThis.fetch(...a),
) {
  if (!config || typeof config.production !== "boolean") throw new IngExplicitError("local","Invalid ING environment");
  config=Object.freeze({...config});
  return {

    get production() {
      return config.production;
    },

    get allowedHosts(): string[] {
      return [new URL(baseUrl(config)).hostname];
    },

    async initiate(p: RegistrationParams): Promise<PaymentRegistration> {
      return registerPayment(config, fetchImpl, "register.do", p);
    },

    async preauthorize(p: RegistrationParams): Promise<PaymentRegistration> {

      if (p.recurrence) {
        throw new IngExplicitError("local", "preauthorization cannot be combined with a recurring-card mandate");
      }
      return registerPayment(config, fetchImpl, "registerPreAuth.do", p);
    },

    async capture(p: { orderId: string; amountMinor?: number }): Promise<void> {
      if (p.amountMinor !== undefined &&
          (!Number.isSafeInteger(p.amountMinor) || p.amountMinor < 0)) {
        throw new IngExplicitError("local", "Invalid capture amount");
      }

      await request(
        config,
        "deposit.do",
        {
          orderId: requireOrderId(p.orderId),

          amount: String(p.amountMinor ?? 0),
          language: "ro",
        },
        fetchImpl,
      );
    },

    async reverse(orderId: string): Promise<void> {
      if (config.reverseEnabled !== true) {
        throw new IngExplicitError("local", "ING reversal is disabled for this merchant");
      }
      await request(config, "reverse.do", { orderId: requireOrderId(orderId) }, fetchImpl);
    },

    async status(orderId: string): Promise<OrderStatus> {

      const date = await request(
        config,
        "getOrderStatusExtended.do",
        { orderId: requireOrderId(orderId), language: "ro" },
        fetchImpl,
      );

      const nested = (lower:string,upper:string) => [lower,upper].filter(k=>Object.hasOwn(date,k)).map(k=>{
        const value=date[k];
        if(!value || typeof value!=="object" || Array.isArray(value))throw new IngAmbiguousError("Invalid bank nested evidence");
        return asObject(value);
      });
      const cards=nested("cardAuthInfo","CardAuthInfo");
      const bindings=nested("bindingInfo","BindingInfo");
      const consistent=(objects:Record<string,unknown>[],...names:string[])=>{
        const values=objects.filter(o=>names.some(k=>Object.hasOwn(o,k))).map(o=>readString(o,...names));
        if(new Set(values).size>1)throw new IngAmbiguousError("Contradictory nested bank evidence");
        return values[0];
      };
      return {
        orderStatus: readInteger(date, "orderStatus", "OrderStatus"),
        orderNumber: readString(date, "orderNumber", "OrderNumber"),
        amountMinor: readInteger(date, "amount", "Amount"),
        depositAmountMinor: readInteger(date, "depositAmount", "DepositAmount"),
        currency: currencyFromCode(readString(date, "currency", "Currency")),

        maskedCard: consistent([...cards,date],"pan","Pan"),
        bindingId: consistent([...bindings,date],"bindingId","BindingId"),
        recurrenceId: readString(date, "recurrenceId", "RecurrenceId"),
        clientId: consistent([...bindings,date],"clientId","ClientId"),
      };
    },

    async chargeWithBinding(p: {
      orderNumber: string;
      amountMinor: number;
      currency: keyof typeof CURRENCY_CODES;
      bindingId: string;
      recurrenceId: string;
      reconciliationId?: string;
    }): Promise<{ orderId: string }> {
      if (config.merchantSuppliesOrderNumber !== true) {
        throw new IngExplicitError("local", "Merchant order-number capability is not enabled");
      }
      validateBankPaymentInput(p.orderNumber, p.amountMinor);
      requireSupportedCurrency(p.currency);
      if (typeof p.bindingId !== "string" || typeof p.recurrenceId !== "string" || !/^[A-Za-z0-9._:-]{1,128}$/.test(p.bindingId) ||
          !/^[A-Za-z0-9._:-]{1,128}$/.test(p.recurrenceId)) {
        throw new IngExplicitError("local", "Invalid recurring binding identifier");
      }
      const date = await request(
        config,
        "oneStepPaymentWithBinding.do",
        {
          orderNumber: p.orderNumber,
          amount: String(p.amountMinor),
          currency: CURRENCY_CODES[p.currency],
          bindId: p.bindingId,
          recurrenceType: RECURRING_TYPE,
          recurrenceId: p.recurrenceId,

          createSubsequentRecurrentPayment: "true",
          jsonParams: JSON.stringify({
            ...SALE_JSON_OPTIONS,
            InternalTransactionID: p.reconciliationId ?? p.orderNumber,
          }),
          ...(p.reconciliationId ? { reconciliationId: p.reconciliationId } : {}),
        },
        fetchImpl,
      );
      const orderId = readString(date, "orderId", "OrderId");
      if (!orderId || !ORDER_ID_VALID.test(orderId)) throw new IngAmbiguousError("ING WebPay: invalid recurring charge order ID");
      return { orderId };
    },

    async unbindCard(bindingId: string): Promise<void> {
      if (typeof bindingId !== "string" || !/^[A-Za-z0-9._:-]{1,128}$/.test(bindingId)) {
        throw new IngExplicitError("local", "Invalid card binding identifier");
      }

      await request(config, "unBindCard.do", { bindingId }, fetchImpl);
    },
  };
}

/**
 * Formats a date according to the bank mandate format in UTC.
 * @returns A verified or normalized value, or a typed outcome to be handled by the caller.
 */
export function formatIngDate(d: Date): string {

  const an = d.getUTCFullYear();
  const month = String(d.getUTCMonth() + 1).padStart(2, "0");
  const day = String(d.getUTCDate()).padStart(2, "0");
  return `${an}${month}${day}`;
}

/**
 * Computes a finite expiry date for a card-on-file mandate.
 * @returns A verified or normalized value, or a typed outcome to be handled by the caller.
 */
export function mandateEndDate(start: Date, ani = 3): Date {

  const d = new Date(start.getTime());
  d.setUTCFullYear(d.getUTCFullYear() + ani);
  return d;
}
