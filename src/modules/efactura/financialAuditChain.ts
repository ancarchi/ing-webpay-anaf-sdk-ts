/**
 * @file Deterministic HMAC audit-chain primitives for financial/fiscal actions.
 * @remarks The key must never enter the event database. This module creates
 * and checks audit digests; transactionality, cross-process locking, append-only
 * constraints and admin authorization MUST be enforced by the caller's store.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import { types } from "node:util";

/** Persistable audit values; never include bearer tokens, CNPs or raw invoices. */
export type AuditField = string | number | boolean | null;

/** Immutable semantic facts included in one audit-chain event. */
export interface AuditEvent {
  readonly sequence: number;
  readonly operationId: string;
  readonly actorId: string;
  readonly kind: string;
  readonly ledgerKinds: readonly string[];
  readonly details: Readonly<Record<string, AuditField>>;
}

/** Authenticated digest chain, committed with the operation it describes. */
export interface SignedAuditEvent {
  readonly event: AuditEvent;
  readonly previousDigest: string;
  readonly digest: string;
}

/** Independently trusted audit head. Its custody and authenticity are host responsibilities. */
export interface AuditCheckpoint {
  readonly sequence: number;
  readonly digest: string;
}

const safeId = /^[A-Za-z0-9._:@-]{1,128}$/;
const hex = /^[a-f0-9]{64}$/;
const genesis = "0".repeat(64);

/** Genesis digest for an independent tenant/issuer audit sequence. */
export const AUDIT_GENESIS_DIGEST = genesis;

function data(value: unknown, keys?: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== "object" || types.isProxy(value) || Array.isArray(value))
    throw new Error("Invalid financial audit record");
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) throw new Error("Invalid financial audit record");
  const descriptors = Object.getOwnPropertyDescriptors(value);
  const names = Reflect.ownKeys(descriptors);
  if (names.some(k => typeof k !== "string") || (keys && (names.length !== keys.length || keys.some(k => !Object.hasOwn(descriptors, k)))))
    throw new Error("Invalid financial audit record fields");
  return Object.fromEntries(names.map(k => {
    const d = descriptors[k as string];
    if (!d.enumerable || !Object.hasOwn(d, "value")) throw new Error("Invalid financial audit record field");
    return [k, d.value];
  }));
}
function arraySnapshot(value: unknown, limit = Number.MAX_SAFE_INTEGER): unknown[] {
  if (!Array.isArray(value) || types.isProxy(value) || value.length > limit)
    throw new Error("Invalid financial audit array");
  const result: unknown[] = [];
  for (let i = 0; i < value.length; i++) {
    const d = Object.getOwnPropertyDescriptor(value, String(i));
    if (!d || !Object.hasOwn(d, "value")) throw new Error("Invalid financial audit array entry");
    result.push(d.value);
  }
  return result;
}
function snapshot(event: AuditEvent, previousDigest: string): AuditEvent {
  const e = data(event, ["sequence","operationId","actorId","kind","ledgerKinds","details"]);
  if (typeof e.sequence !== "number" || !Number.isSafeInteger(e.sequence) || e.sequence < 1 ||
      typeof e.operationId !== "string" || !safeId.test(e.operationId) ||
      typeof e.actorId !== "string" || !safeId.test(e.actorId) ||
      typeof e.kind !== "string" || !safeId.test(e.kind) ||
      typeof previousDigest !== "string" || !hex.test(previousDigest))
    throw new Error("Invalid financial audit event identity");
  const kinds = arraySnapshot(e.ledgerKinds, 1000);
  if (kinds.some(k => typeof k !== "string" || !safeId.test(k)))
    throw new Error("Invalid financial audit ledger kind");
  let details: Record<string, unknown>;
  try { details = data(e.details); }
  catch { throw new Error("Invalid financial audit event identity"); }
  const entries = Object.entries(details);
  if (entries.length > 64) throw new Error("Audit event details too large");
  for (const [k,v] of entries) {
    if (!safeId.test(k) || (typeof v !== "string" && typeof v !== "number" &&
        typeof v !== "boolean" && v !== null) ||
        (typeof v === "string" && v.length > 1024) ||
        (typeof v === "number" && !Number.isFinite(v)))
      throw new Error("Invalid financial audit field");
  }
  return Object.freeze({sequence:e.sequence,operationId:e.operationId,actorId:e.actorId,kind:e.kind,
    ledgerKinds:Object.freeze(kinds as string[]),details:Object.freeze(details as Record<string,AuditField>)});
}
function canonical(event: AuditEvent, previousDigest: string): string {
  return JSON.stringify(["financial-audit-chain:v1",previousDigest,
    event.sequence,event.operationId,event.actorId,event.kind,
    event.ledgerKinds,Object.entries(event.details).sort(([a],[b])=>a < b ? -1 : a > b ? 1 : 0)]);
}

/**
 * Constructs a tamper-evident sequential audit codec.
 *
 * @param key - Private 32+ byte HMAC-SHA256 key from external key management.
 * @returns Deterministic append and constant-time digest verification.
 */
export function createFinancialAuditChain(key: Uint8Array) {
  if (!(key instanceof Uint8Array) || key.byteLength < 32) {
    throw new Error("Private 256-bit audit key required");
  }
  const secret = Buffer.from(key);
  const calculate = (event: AuditEvent, previousDigest: string) =>
    createHmac("sha256",secret).update(canonical(event,previousDigest)).digest("hex");
  const equalDigest = (a: string,b: string) => timingSafeEqual(Buffer.from(a,"hex"),Buffer.from(b,"hex"));
  function verifiedLink(value: unknown, prior: string): {sequence:number;digest:string}|null {
    const row = data(value, ["event","previousDigest","digest"]);
    if (typeof prior !== "string" || !hex.test(prior) || typeof row.digest !== "string" ||
        !hex.test(row.digest) || row.previousDigest !== prior) return null;
    const event = snapshot(row.event as AuditEvent,prior);
    return equalDigest(calculate(event,prior),row.digest) ? {sequence:event.sequence,digest:row.digest} : null;
  }
  function verifiedHead(items: readonly SignedAuditEvent[], prior: string) {
    if (typeof prior !== "string" || !hex.test(prior)) return null;
    let previous = prior;
    let sequence: number|null = prior === genesis ? 0 : null;
    for (const item of arraySnapshot(items)) {
      const link = verifiedLink(item,previous);
      if (!link || (sequence !== null && link.sequence !== sequence + 1)) return null;
      sequence = link.sequence;
      previous = link.digest;
    }
    return {sequence,digest:previous};
  }
  return {
    /** Signs detached event data after the prior digest is locked transactionally. */
    sign(event: AuditEvent, previousDigest: string): SignedAuditEvent {
      const bound = snapshot(event,previousDigest);
      return {event:bound,previousDigest,digest:calculate(bound,previousDigest)};
    },
    verify(value: SignedAuditEvent, expectedPreviousDigest: string): boolean {
      try { return verifiedLink(value,expectedPreviousDigest) !== null; }
      catch { return false; }
    },
    /** A non-genesis prior proves only internal segment continuity. */
    verifyChain(items: readonly SignedAuditEvent[], prior = genesis): boolean {
      try { return verifiedHead(items,prior) !== null; }
      catch { return false; }
    },
    /** Completeness requires a separately trusted checkpoint. */
    verifyCompleteChain(items: readonly SignedAuditEvent[], checkpoint: AuditCheckpoint): boolean {
      try {
        const c = data(checkpoint,["sequence","digest"]);
        if (typeof c.sequence !== "number" || !Number.isSafeInteger(c.sequence) || c.sequence < 0 ||
            typeof c.digest !== "string" || !hex.test(c.digest) || !Array.isArray(items) ||
            types.isProxy(items) || items.length !== c.sequence) return false;
        const head = verifiedHead(items,genesis);
        return head !== null && head.sequence === c.sequence && equalDigest(head.digest,c.digest);
      } catch { return false; }
    },
  };
}
