/** Internal snapshot boundary for fiscal authorization decisions. */
import { types } from "node:util";

export function ownData(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value) || types.isProxy(value)) return null;
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return null;
  const descriptors = Object.getOwnPropertyDescriptors(value);
  const keys = Reflect.ownKeys(descriptors);
  if (keys.some(key => typeof key !== "string" || !descriptors[key].enumerable || !Object.hasOwn(descriptors[key], "value"))) return null;
  return Object.fromEntries(keys.map(key => [key, descriptors[key as string].value]));
}

export function instant(value: unknown): number | null {
  try {
    const ms = Date.prototype.getTime.call(value);
    return Number.isFinite(ms) ? ms : null;
  } catch { return null; }
}

export function decisionSnapshot<T extends {requestedAt: Date; expiresAt: Date}>(value: T | null): T | null {
  const d = ownData(value);
  if (!d) return null;
  const requested = instant(d.requestedAt), expires = instant(d.expiresAt);
  if (requested === null || expires === null || expires <= requested) return null;
  return {...d, requestedAt:new Date(requested), expiresAt:new Date(expires)} as unknown as T;
}
