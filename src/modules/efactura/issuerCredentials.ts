/**
 * @file Multi-issuer ANAF OAuth credential custody with authenticated encryption.
 * @remarks Each tenant and issuer has a separate durable record. Atomic database
 * CAS and tenancy authorization remain the responsibility of the host application.
 * OAuth refresh rotation leases are provided by the separate rotation module.
 */
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { validOAuthToken } from "./oauthBody";
import { normalizeCui } from "./fiscalIdentity";
import {types} from "node:util";
import {ownData} from "./decisionSnapshot";
import {parseStrictProviderJson} from "../payments/gateway/ing/strictJson";
function tokenPair(raw:unknown):IssuerOAuthTokens{
  const row=ownData(raw);
  if(!row||Object.keys(row).length!==2||!validOAuthToken(row.accessToken)||!validOAuthToken(row.refreshToken)||row.accessToken.length>16000||row.refreshToken.length>16000)throw Error("Invalid OAuth token pair");
  return {accessToken:row.accessToken,refreshToken:row.refreshToken};
}

/** Distinct scope of ANAF OAuth authority for a single corporate issuer. */
export interface IssuerCredentialScope {
  readonly tenantId: string;
  readonly issuerCui: string;
}

/** Confidential OAuth token pair obtained from an authorized provider exchange. */
export interface IssuerOAuthTokens {
  readonly accessToken: string;
  readonly refreshToken: string;
}

/** Encrypted durable value. No plaintext tokens may appear in this record. */
export interface EncryptedIssuerCredentialRecord extends IssuerCredentialScope {
  readonly keyId: string;
  readonly version: number;
  readonly encryptedTokens: string;
  readonly state: "active" | "revoked";
}

/**
 * Storage must authorize tenant access and implement atomic compare-and-set.
 * A null version means the record must not exist; 1 or higher means the exact
 * current version must match. No unconditional last-write-wins updates.
 */
export interface IssuerCredentialStore {
  read(scope: IssuerCredentialScope): Promise<EncryptedIssuerCredentialRecord | null>;
  compareAndSwap(input: {
    readonly scope: IssuerCredentialScope;
    readonly expectedVersion: number | null;
    readonly next: EncryptedIssuerCredentialRecord;
  }): Promise<boolean>;
  revoke(scope: IssuerCredentialScope, expectedVersion: number): Promise<boolean>;
}

/** Key version and encryption material from a trusted external key manager. */
export interface IssuerCredentialCipherConfig {
  readonly activeKeyId: string;
  readonly keys: Readonly<Record<string, Uint8Array>>;
}

/** Only returns ciphertext, never credentials in errors or audit messages. */
export function createIssuerCredentialCipher(config: IssuerCredentialCipherConfig) {
  const validId=(v:unknown):v is string=>typeof v==="string"&&v.length>=1&&v.length<=32&&!/[^a-zA-Z0-9_-]/.test(v);
  const c=ownData(config),source=ownData(c?.keys);
  if(!c||!source||Object.keys(source).length<1||Object.keys(source).length>64)throw Error("Invalid issuer encryption key");
  const activeKeyId=c.activeKeyId;
  const keys = new Map<string, Buffer>();
  for (const [id, value] of Object.entries(source)) {
    if (!validId(id) || types.isProxy(value)||!(value instanceof Uint8Array)||value.buffer instanceof SharedArrayBuffer||value.byteLength !== 32) throw new Error("Invalid issuer encryption key");
    keys.set(id, Buffer.from(value));
  }
  if (!validId(activeKeyId) || !keys.has(activeKeyId)) {
    throw new Error("No valid active issuer encryption key");
  }
  function normalizeScope(scope: IssuerCredentialScope): IssuerCredentialScope {
    scope=ownData(scope) as unknown as IssuerCredentialScope;
    if (!scope||typeof scope.tenantId!=="string"||scope.tenantId.length<1||scope.tenantId.length>128||/[^A-Za-z0-9._:@-]/.test(scope.tenantId)) throw new Error("Invalid tenant scope");
    const issuerCui = normalizeCui(scope.issuerCui);
    if (!issuerCui) throw new Error("Invalid issuer tax identifier");
    return { tenantId: scope.tenantId, issuerCui };
  }
  function associatedData(scope: IssuerCredentialScope, version: number): Buffer {
    if (!Number.isSafeInteger(version) || version <= 0) throw new Error("Invalid token version");
    const normalized = normalizeScope(scope);
    return Buffer.from(JSON.stringify(["anaf:issuer-credentials:v1",normalized.tenantId,normalized.issuerCui,version]));
  }
  return {
    readonlyActiveKeyId: activeKeyId,
    /** Encrypts both secrets using version and tenant+issuer authenticated scope. */
    seal(scope: IssuerCredentialScope, version: number, tokens: IssuerOAuthTokens) {
      tokens=tokenPair(tokens);
      const iv = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", keys.get(activeKeyId)!, iv);
      cipher.setAAD(associatedData(scope,version));
      const payload = Buffer.from(JSON.stringify({ accessToken: tokens.accessToken, refreshToken: tokens.refreshToken }), "utf8");
      if (payload.length > 32768) throw new Error("OAuth token pair exceeds encrypted payload limit");
      const encrypted = Buffer.concat([cipher.update(payload),cipher.final()]);
      return { keyId: activeKeyId,
        encryptedTokens: [iv,cipher.getAuthTag(),encrypted].map(b=>b.toString("base64url")).join(".") };
    },
    /** Rejects wrong tenant, issuer, version, tampered records and missing keys. */
    open(record: EncryptedIssuerCredentialRecord, scope: IssuerCredentialScope): IssuerOAuthTokens {
      try {
        record=ownData(record) as unknown as EncryptedIssuerCredentialRecord;
        if(!record||typeof record.keyId!=="string")throw Error("Invalid issuer record");
        const expected = normalizeScope(scope);
        const stored = normalizeScope(record);
        if (expected.tenantId !== stored.tenantId || expected.issuerCui !== stored.issuerCui ||
            record.state !== "active") throw new Error("Scope mismatch");
        const key = keys.get(record.keyId);
        if (!key) throw new Error("Missing key");
        if (typeof record.encryptedTokens !== "string" || record.encryptedTokens.length > 44000) throw new Error("Invalid envelope");
        const parts = record.encryptedTokens.split(".");
        if (parts.length !== 3 || parts.some(part => !/^[A-Za-z0-9_-]+$/.test(part))) throw new Error("Invalid envelope");
        const [iv,tag,ciphertext]=parts.map(part=>Buffer.from(part,"base64url"));
        if ([iv,tag,ciphertext].some((part, index) => part.toString("base64url") !== parts[index])) throw new Error("Invalid envelope");
        if (iv.length !== 12 || tag.length !== 16 || ciphertext.length > 32768) throw new Error("Invalid ciphertext");
        const decipher = createDecipheriv("aes-256-gcm",key,iv);
        decipher.setAAD(associatedData(scope,record.version));
        decipher.setAuthTag(tag);
        const payload=Buffer.concat([decipher.update(ciphertext),decipher.final()]);
        try {return tokenPair(parseStrictProviderJson(new TextDecoder("utf-8",{fatal:true}).decode(payload)));}
        finally {payload.fill(0);}
      } catch {
        throw new Error("Issuer credential authentication failed");
      }
    },
    normalizeScope,
  };
}

/**
 * Stores a new issuer token pair using a conditional database write. Clients
 * must check the boolean result and must not assume that a lost write succeeded.
 */
export async function saveIssuerCredentials(
  store: IssuerCredentialStore,
  cipher: ReturnType<typeof createIssuerCredentialCipher>,
  scope: IssuerCredentialScope,
  tokens: IssuerOAuthTokens,
): Promise<boolean> {
  const normalized = Object.freeze(cipher.normalizeScope(scope));
  tokens=tokenPair(tokens);
  const raw=await store.read({...normalized});
  const prior=ownData(raw) as unknown as EncryptedIssuerCredentialRecord|null;
  if(raw!==null&&!prior)throw Error("Invalid issuer credential state");
  const expectedVersion = prior?.version ?? null;
  if (prior && (!Number.isSafeInteger(prior.version) || prior.version < 1)) {
    throw new Error("Invalid issuer credential state");
  }
  if (prior) {
    const stored = cipher.normalizeScope(prior);
    if (stored.tenantId !== normalized.tenantId || stored.issuerCui !== normalized.issuerCui ||
        prior.state !== "active" || prior.version >= Number.MAX_SAFE_INTEGER) {
      throw new Error("Issuer credential update requires a valid active record");
    }
    cipher.open(prior, normalized);
  }
  const version = (expectedVersion ?? 0) + 1;
  const value = cipher.seal(normalized,version,tokens);
  return await store.compareAndSwap({
    scope: normalized,expectedVersion,
    next: {...normalized,version,state:"active",...value},
  }) === true;
}

/** Reads an issuer's tokens only from its own authenticated tenant scope. */
export async function readIssuerCredentials(
  store: IssuerCredentialStore,
  cipher: ReturnType<typeof createIssuerCredentialCipher>,
  scope: IssuerCredentialScope,
): Promise<IssuerOAuthTokens | null> {
  const normalized = Object.freeze(cipher.normalizeScope(scope));
  const record=ownData(await store.read({...normalized})) as unknown as EncryptedIssuerCredentialRecord|null;
  if (!record || record.state !== "active") return null;
  return cipher.open(record,normalized);
}
