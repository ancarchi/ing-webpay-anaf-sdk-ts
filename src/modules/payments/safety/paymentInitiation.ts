/**
 * @file Write-ahead, provider-neutral payment-session initiation.
 * @remarks The consuming application MUST enforce atomic uniqueness for liveKey
 * across all currently payable sessions in its persistent store.
 */
import { randomBytes } from "node:crypto";
import { types } from "node:util";
import type { ProviderId, ProviderSessionControl, SessionRecord } from "./session-types";

/** A checkout reservation persisted BEFORE any request to the payment provider. */
export interface PaymentReserveInput {
  readonly orderId: string;
  readonly liveKey: string;
  readonly provider: ProviderId;
  readonly attemptRef: string;
  readonly amountMinor: number;
  readonly currency: string;
}

/**
 * Persistent store with atomic conditional updates.
 * @remarks Implement a unique constraint over liveKey for nonterminal sessions.
 * close() must compare the expected attempt ID and status at the database level.
 */
export type BoundPaymentSession = SessionRecord & Readonly<{ liveKey: string; amountMinor: number; currency: string }>;

export interface PaymentInitiationStore {
  reserve(input: PaymentReserveInput): Promise<
    | { readonly kind: "reserved"; readonly session: BoundPaymentSession }
    | { readonly kind: "existing"; readonly session: BoundPaymentSession }
  >;
  complete(input: { readonly attemptId: string; readonly providerOrderId: string; readonly checkoutUrl: string }): Promise<boolean>;
  close(input: { readonly attemptId: string; readonly reason: "failed" | "expired"; readonly unpersistedOnly?: boolean }): Promise<boolean>;
  markManualReview(input: { readonly attemptId: string; readonly reason: string }): Promise<void>;
}

/** An external session creation result; only persisted sessions may be exposed to browsers. */
export interface CreatedPaymentSession {
  readonly id: string;
  readonly url: string | null;
}

/** Provider transport plus durable-store dependencies. */
export interface PaymentInitiationDependencies {
  readonly store: PaymentInitiationStore;
  readonly control: Readonly<Partial<Record<ProviderId, ProviderSessionControl>>>;
  readonly now?: () => Date;
  readonly newAttemptRef?: () => string;
  /** Validates that a bank-hosted checkout URL belongs to a trusted origin. */
  readonly isSafeUrl: (value: string) => boolean;
  /**
   * Return true ONLY for an authenticated and documented definitive rejection.
   * A timeout, malformed JSON or lost response is not a definitive rejection.
   */
  readonly isDefinitiveFailure?: (error: unknown) => boolean;
}

/** Request to create or reuse exactly one payable checkout for an order key. */
export type PaymentInitiationInput = Omit<PaymentReserveInput, "attemptRef"> & {
  readonly createSession: (input: { readonly attemptRef: string }) => Promise<CreatedPaymentSession>;
};

/** Explicit caller-facing result, never an unconditional claim that money was received. */
export type PaymentInitiationResult =
  | { readonly kind: "session"; readonly reused: boolean; readonly provider: ProviderId; readonly sessionId: string; readonly checkoutUrl: string }
  | { readonly kind: "initiation_in_progress" }
  | { readonly kind: "payment_in_progress" }
  | { readonly kind: "provider_switch_blocked"; readonly currentProvider: ProviderId }
  | { readonly kind: "manual_review" }
  | { readonly kind: "definitive_failure" };

const validId = (v: unknown): v is string => typeof v === "string" && v.length>=1&&v.length<=128&&!/[^A-Za-z0-9._:@-]/.test(v);
function ownRecord(value:unknown):Record<string,unknown>|null{
  if(!value||typeof value!=="object"||Array.isArray(value)||types.isProxy(value))return null;
  const proto=Object.getPrototypeOf(value);
  if(proto!==Object.prototype&&proto!==null)return null;
  const fields=Object.getOwnPropertyDescriptors(value),keys=Reflect.ownKeys(fields);
  if(keys.some(k=>typeof k!=="string"||!fields[k].enumerable||!Object.hasOwn(fields[k],"value")))return null;
  return Object.fromEntries(keys.map(k=>[k,fields[k as string].value]));
}
function epoch(value:unknown):number|null{
  try{const t=Date.prototype.getTime.call(value);return Number.isFinite(t)?t:null;}catch{return null;}
}
const MAX_ROUNDS = 4;
const UNPERSISTED_REVIEW_MS = 60_000;

/**
 * Initiates a payment only after an atomic write-ahead reservation.
 *
 * @param deps - Injected persistence, provider controls and URL policy.
 * @param input - Order binding and provider creation transport.
 * @returns A persisted reusable checkout, a blocked state, or manual review.
 * @remarks A stale reservation is NEVER automatically released merely because
 * time elapsed: a bank may have created a payable session before a crash.
 */
export async function initiatePaymentSession(
  deps: PaymentInitiationDependencies,
  input: PaymentInitiationInput,
): Promise<PaymentInitiationResult> {
  if (!input || typeof input !== "object" || Array.isArray(input) || types.isProxy(input))
    throw new Error("Invalid bound payment request");
  const proto = Object.getPrototypeOf(input);
  const descriptors = Object.getOwnPropertyDescriptors(input);
  const fields = ["orderId","liveKey","provider","amountMinor","currency","createSession"] as const;
  if ((proto !== Object.prototype && proto !== null) ||
      fields.some(key => !descriptors[key]?.enumerable || !Object.hasOwn(descriptors[key],"value")))
    throw new Error("Invalid bound payment request");
  input = Object.freeze(Object.fromEntries(fields.map(key => [key,descriptors[key].value]))) as unknown as PaymentInitiationInput;
  if (typeof input.createSession !== "function") throw new Error("Invalid bound payment request");
  const now = deps.now ?? (() => new Date());
  const newAttemptRef = deps.newAttemptRef ?? (() => randomBytes(16).toString("hex"));
  if (!validId(input.orderId) || !validId(input.liveKey) || !validId(input.provider) ||
    !Number.isSafeInteger(input.amountMinor) || input.amountMinor <= 0 ||
    (typeof input.currency !== "string" || (input.currency.length!==3||/[^A-Z]/.test(input.currency)))) {
    throw new Error("Invalid bound payment request");
  }
  const { createSession, ...reservation } = input;
  const sourceControls=ownRecord(deps.control);
  if(!sourceControls)throw Error("Invalid payment provider controls");
  const controls=new Map<ProviderId,ProviderSessionControl>();
  for(const [provider,raw] of Object.entries(sourceControls)){
    if(raw===undefined)continue;
    const c=ownRecord(raw);
    if(!c||typeof c.readState!=="function")throw Error("Invalid payment provider control");
    controls.set(provider,Object.freeze(c) as unknown as ProviderSessionControl);
  }
  const {store,isSafeUrl,isDefinitiveFailure}=deps;
  const controlFor=(provider:ProviderId)=>controls.get(provider);
  const safeUrl=(url:string)=>{try{return isSafeUrl(url)===true;}catch{return false;}};
  const definitive=(error:unknown)=>{try{return isDefinitiveFailure?.(error)===true;}catch{return false;}};
  const providerCopy=(session:SessionRecord)=>Object.freeze({...session,createdAt:new Date(session.createdAt.getTime())});
  async function closeExpired(session:SessionRecord):Promise<PaymentInitiationResult|"retry">{
    try{return await store.close({attemptId:session.attemptId,reason:"expired"})===true?"retry":{kind:"initiation_in_progress"};}
    catch{return {kind:"initiation_in_progress"};}
  }

  async function providerState(session: SessionRecord) {
    const control = controlFor(session.provider);
    if (!control) return "unknown" as const;
    try { return await control.readState(providerCopy(session)); }
    catch { return "unknown" as const; }
  }

  async function review(attemptId: string, reason: string): Promise<PaymentInitiationResult> {
    // A failed review write leaves the original reservation LIVE and unexposed.
    try { await store.markManualReview({ attemptId, reason }); }
    catch { /* The durable reservation must remain a hard payment gate. */ }
    return { kind: "manual_review" };
  }

  async function create(session: SessionRecord): Promise<PaymentInitiationResult> {
    let created: CreatedPaymentSession;
    try { created = await createSession({ attemptRef: session.attemptRef }); }
    catch (error) {
      if (definitive(error)) {
        try {
          const closed=await store.close({attemptId:session.attemptId,reason:"failed",unpersistedOnly:true});
          return closed===true?{kind:"definitive_failure"}:review(session.attemptId,"definitive_close_raced");
        } catch {return review(session.attemptId,"definitive_close_unavailable");}
      }
      return review(session.attemptId, "provider_creation_unknown");
    }
    // Only expose the exact provider ID and URL that were validated and committed.
    if (!created || typeof created !== "object" || Array.isArray(created) || types.isProxy(created))
      return review(session.attemptId, "untrusted_checkout_return");
    const receipt = Object.getOwnPropertyDescriptors(created);
    const id = receipt.id && Object.hasOwn(receipt.id,"value") ? receipt.id.value : undefined;
    const url = receipt.url && Object.hasOwn(receipt.url,"value") ? receipt.url.value : undefined;
    if (!validId(id) || typeof url !== "string" || !url || !safeUrl(url)) {
      return review(session.attemptId, "untrusted_checkout_return");
    }
    try {
      const committed = await store.complete({
        attemptId: session.attemptId,
        providerOrderId: id,
        checkoutUrl: url,
      });
      if (committed !== true) return review(session.attemptId, "checkout_completion_raced");
    } catch {
      return review(session.attemptId, "checkout_completion_unavailable");
    }
    return { kind: "session", reused: false, provider: session.provider, sessionId: id, checkoutUrl: url };
  }

  async function existing(session: SessionRecord): Promise<PaymentInitiationResult | "retry"> {
    if (session.status !== "awaiting_payment") return { kind: "payment_in_progress" };
    const sameOrder = session.orderId === reservation.orderId;
    const sameProvider = session.provider === reservation.provider;
    if (session.providerOrderId === null || session.checkoutUrl === null) {
      const currentTime=epoch(now());
      if(currentTime===null)return {kind:"initiation_in_progress"};
      const elapsed = currentTime - session.createdAt.getTime();
      if (sameOrder && sameProvider && controlFor(session.provider)?.replayableCreate === true) {
        return create(session);
      }
      if (elapsed >= UNPERSISTED_REVIEW_MS) return review(session.attemptId, "unresolved_creation_lease");
      return { kind: "initiation_in_progress" };
    }

    if (sameOrder && sameProvider) {
      const status = await providerState(session);
      if (status === "in_progress") return { kind: "payment_in_progress" };
      if (status !== "payable" && status !== "closed") return review(session.attemptId, "provider_state_unknown");
      if (status === "closed") {
        return closeExpired(session);
      }
      if (!safeUrl(session.checkoutUrl)) return review(session.attemptId, "stored_url_untrusted");
      return { kind: "session", reused: true, provider: session.provider, sessionId: session.providerOrderId, checkoutUrl: session.checkoutUrl };
    }

    // Provider switching and cross-order live-key collisions are blocked by default.
    const control = controlFor(session.provider);
    const current = await providerState(session);
    if (current === "in_progress") return { kind: "payment_in_progress" };
    if (current === "closed") {
      return closeExpired(session);
    }
    if (current !== "payable" || !control?.cancel) {
      return { kind: "provider_switch_blocked", currentProvider: session.provider };
    }
    try {
      const outcome = await control.cancel(providerCopy(session));
      if (outcome === "in_progress") return { kind: "payment_in_progress" };
      if (outcome !== "cancelled" && outcome !== "already_closed") return { kind: "provider_switch_blocked", currentProvider: session.provider };
      // Do not trust a POST cancellation response without a provider status re-read.
      if (await providerState(session) !== "closed") return { kind: "provider_switch_blocked", currentProvider: session.provider };
      return closeExpired(session);
    } catch {
      return { kind: "provider_switch_blocked", currentProvider: session.provider };
    }
  }

  for (let round = 0; round < MAX_ROUNDS; round++) {
    const attemptRef = newAttemptRef();
    if (!validId(attemptRef)) throw new Error("Invalid payment attempt reference");
    const response = ownRecord(await store.reserve({ ...reservation, attemptRef }));
    if (!response || (response.kind !== "reserved" && response.kind !== "existing")) return { kind: "manual_review" };
    const raw=ownRecord(response.session);
    if(!raw)return {kind:"manual_review"};
    const row=raw as unknown as BoundPaymentSession;
    const createdAt=epoch(row.createdAt);
    if (!row || !validId(row.attemptId) || !validId(row.orderId) || !validId(row.provider) ||
        !validId(row.attemptRef) || row.liveKey !== reservation.liveKey ||
        !Number.isSafeInteger(row.amountMinor) || row.amountMinor <= 0 ||
        typeof row.currency !== "string" || (row.currency.length!==3||/[^A-Z]/.test(row.currency)) ||
        createdAt===null ||
        !["awaiting_payment","processing","manual_review"].includes(row.status) ||
        (row.providerOrderId !== null && !validId(row.providerOrderId)) ||
        (row.checkoutUrl !== null && (typeof row.checkoutUrl !== "string" || !row.checkoutUrl)) ||
        ((row.providerOrderId === null) !== (row.checkoutUrl === null))) return { kind: "manual_review" };
    if (row.orderId === reservation.orderId && (row.amountMinor !== reservation.amountMinor || row.currency !== reservation.currency)) return { kind: "manual_review" };
    if (response.kind === "reserved" && (row.orderId !== reservation.orderId || row.provider !== reservation.provider ||
        row.attemptRef !== attemptRef || row.status !== "awaiting_payment" || row.providerOrderId !== null)) return { kind: "manual_review" };
    const session = Object.freeze({...row,createdAt:new Date(createdAt)});
    const outcome = response.kind === "reserved" ? await create(session) : await existing(session);
    if (outcome !== "retry") return outcome;
  }
  return { kind: "initiation_in_progress" };
}

/**
 * Creates a conservative ING provider-session control.
 * @remarks Bank status 0 means payable, 2 means payment initiated/authorized;
 * all other status codes are unknown for session-cancellation purposes.
 * No cancellation capability is exposed without a separate documented contract.
 */
export function createIngProviderSessionControl(
  status: (orderId: string) => Promise<{ orderStatus: number | undefined }>,
): ProviderSessionControl {
  return {
    replayableCreate: false,
    async readState(session) {
      if (!session.providerOrderId) return "unknown";
      const result = ownRecord(await status(session.providerOrderId));
      if (result?.orderStatus === 0) return "payable";
      if (result?.orderStatus === 2) return "in_progress";
      return "unknown";
    },
  };
}
