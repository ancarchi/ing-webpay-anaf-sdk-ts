/**
 * @file Durable ANAF OAuth refresh-token rotation with explicit lease and CAS ports.
 * @remarks The application must encrypt refresh tokens before storage; never return
 * a fresh access token until the new refresh token is durably committed.
 */

import { validOAuthToken } from "./oauthBody";
import {types} from "node:util";
import {ownData,instant} from "./decisionSnapshot";
const validCiphertext=(value:unknown):value is Uint8Array=>!types.isProxy(value)&&value instanceof Uint8Array&&!(value.buffer instanceof SharedArrayBuffer)&&value.byteLength>=1&&value.byteLength<=131072;
import { refreshAccessToken, type OAuthConfig } from "./oauth";

/** Ciphertext and monotonically increasing version of the stored refresh token. */
export interface EncryptedRefreshTokenRecord {
  readonly version: number;
  readonly ciphertext: Uint8Array;
  readonly state: "current" | "reauthorization_required";
}

/** Durable credential ledger with atomic lease and rotation semantics. */
export interface RefreshTokenRotationStore {
  current(): Promise<EncryptedRefreshTokenRecord>;
  /** An expired unresolved lease MUST yield reauthorization_required, not acquired. */
  acquire(expectedVersion: number, holder: string, leaseSeconds: number): Promise<"acquired" | "busy" | "reauthorization_required">;
  persist(input: { readonly expectedVersion: number; readonly holder: string; readonly ciphertext: Uint8Array }): Promise<boolean>;
  /** Only call after a verified refusal where the provider could not rotate credentials. */
  releaseVerifiedFailure(expectedVersion: number, holder: string): Promise<void>;
}

/** Exception signaling a proved non-rotation; general network errors do not qualify. */
export class VerifiedRefreshRejection extends Error {
  constructor() { super("Provider confirmed OAuth refresh rejection"); this.name = "VerifiedRefreshRejection"; }
}

/** Opaque credential encryption boundary. */
export interface TokenSealer {
  seal(plaintext: string, version: number): Uint8Array;
  open(ciphertext: Uint8Array, version: number): string;
}

/** Explicit refresh outcomes, never containing the persisted refresh-token plaintext. */
export type RefreshRotationOutcome =
  | { readonly kind: "rotated"; readonly accessToken: string; readonly expiresAt: Date }
  | { readonly kind: "busy" }
  | { readonly kind: "reauthorization_required" }
  | { readonly kind: "verified_rejection" };

/**
 * Rotates a token only while holding a durable versioned lease. A lost response
 * never clears the lease and a failed CAS never returns an access token.
 *
 * @param ports - ACID credential store, encryption and transport.
 * @param holder - Unique, short-lived worker identifier.
 * @returns A safely committed access token or an explicit blocked state.
 */
export async function rotateRefreshToken(
  ports: {
    readonly store: RefreshTokenRotationStore;
    readonly sealer: TokenSealer;
    readonly exchange: (refreshToken: string) => Promise<{ accessToken: string; refreshToken: string; expiresAt: Date }>;
  },
  holder: string,
): Promise<RefreshRotationOutcome> {
  if (typeof holder!=="string"||holder.length<1||holder.length>128||/[^A-Za-z0-9_.:-]/.test(holder)) throw new Error("Invalid worker identity");
  const {store,sealer,exchange}=ports;
  const current = ownData(await store.current());
  if (!current || typeof current.version!=="number" || !Number.isSafeInteger(current.version) || current.version < 1 ||
      current.version >= Number.MAX_SAFE_INTEGER || !validCiphertext(current.ciphertext) || current.state !== "current") return { kind: "reauthorization_required" };
  const version=current.version,original=Uint8Array.from(current.ciphertext);
  const lease = await store.acquire(version, holder, 60);
  if (lease === "busy") return { kind: "busy" };
  if (lease !== "acquired") return { kind: "reauthorization_required" };
  let result: Record<string,unknown>|null;
  let refresh: string;
  try { refresh = sealer.open(original, version); }
  catch { return { kind: "reauthorization_required" }; }
  if (!validOAuthToken(refresh)) return { kind: "reauthorization_required" };
  try {
    result = ownData(await exchange(refresh));
  } catch (error) {
    if (error instanceof VerifiedRefreshRejection) {
      try { await store.releaseVerifiedFailure(version, holder); }
      catch { return { kind: "reauthorization_required" }; }
      return { kind: "verified_rejection" };
    }
    // A lost response MAY mean the token was rotated. Leave the lease unresolved.
    return { kind: "reauthorization_required" };
  }
  if (!result || !validOAuthToken(result.accessToken) || !validOAuthToken(result.refreshToken)) return {kind:"reauthorization_required"};
  const accessToken=result.accessToken,refreshToken=result.refreshToken,expiry=instant(result.expiresAt);
  if (expiry===null || expiry<=Date.now()) return {kind:"reauthorization_required"};
  try {
    const ciphertext = sealer.seal(refreshToken, version + 1);
    if (!validCiphertext(ciphertext)) return {kind:"reauthorization_required"};
    if (await store.persist({ expectedVersion: version, holder, ciphertext:Uint8Array.from(ciphertext) }) === true) {
      return { kind: "rotated", accessToken, expiresAt: new Date(expiry) };
    }
  } catch { /* Return no usable access token after unconfirmed storage. */ }
  return { kind: "reauthorization_required" };
}

/** Compose the official refresh exchange with the durable token rotation barrier.
 * A transport/authorization failure does not prove non-rotation, so the lease
 * is not released automatically. Caller scopes the store and sealer to one issuer.
 */
export function rotateAnafCredentials(input:{
  readonly config:OAuthConfig;
  readonly store:RefreshTokenRotationStore;
  readonly sealer:TokenSealer;
  readonly holder:string;
  readonly fetcher?:typeof fetch;
}):Promise<RefreshRotationOutcome>{
  const config=Object.freeze({...input.config}),fetcher=input.fetcher;
  return rotateRefreshToken({
    store:input.store,sealer:input.sealer,
    exchange:async refresh=>{
      const next=await refreshAccessToken(config,refresh,fetcher);
      return {accessToken:next.accessToken,refreshToken:next.refresh,expiresAt:next.expiresAt};
    },
  },input.holder);
}
