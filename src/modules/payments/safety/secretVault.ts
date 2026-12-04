/**
 * @file Versioned AES-256-GCM vault for opaque payment binding references.
 * @remarks Callers own key lifecycle; never store plaintext binding references,
 * passwords, or AES keys in source code. Different accounts and purposes use
 * authenticated associated data to prevent record substitution.
 */
import { createCipheriv, createDecipheriv, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import {types} from "node:util";
function ownRecord(value:unknown):Record<string,unknown>|null{
  if(!value||typeof value!=="object"||Array.isArray(value)||types.isProxy(value))return null;
  const proto=Object.getPrototypeOf(value);
  if(proto!==Object.prototype&&proto!==null)return null;
  const descriptors=Object.getOwnPropertyDescriptors(value),keys=Reflect.ownKeys(descriptors);
  if(keys.some(k=>typeof k!=="string"||!descriptors[k].enumerable||!Object.hasOwn(descriptors[k],"value")))return null;
  return Object.fromEntries(keys.map(k=>[k,descriptors[k as string].value]));
}
const keyId=(v:unknown):v is string=>typeof v==="string"&&v.length>=1&&v.length<=32&&!/[^A-Za-z0-9_-]/.test(v);
const privateBytes=(v:unknown):v is Uint8Array=>!types.isProxy(v)&&v instanceof Uint8Array&&!(v.buffer instanceof SharedArrayBuffer);
function reference(value:unknown):string{
  if(typeof value!=="string"||value.length<1||value.length>4096||/[\ud800-\udfff]/u.test(value)||Buffer.byteLength(value,"utf8")>8192)throw Error("Invalid opaque reference");
  return value;
}

/** Key-ring configuration; keys must be 32 random bytes supplied by a secret manager. */
export interface SecretVaultConfig {
  readonly activeKeyId: string;
  readonly keys: Readonly<Record<string, Uint8Array>>;
  readonly fingerprintKey: Uint8Array;
  readonly purpose: string;
}

/** Serialized encrypted reference and active key metadata. */
export interface EncryptedReference {
  readonly keyId: string;
  readonly envelope: string;
}

/**
 * Returns an authenticated, key-versioned cipher for sensitive provider references.
 * @param config - Key material, purpose separation and key-version identifiers.
 * @throws Error - When encryption keys are weak, missing or malformed.
 */
export function createSecretVault(config: SecretVaultConfig) {
  const c=ownRecord(config),source=ownRecord(c?.keys);
  if(!c||!source||!keyId(c.activeKeyId)||!keyId(c.purpose))throw Error("Invalid key ID or encryption purpose");
  const {activeKeyId,purpose}=c;
  if(Object.keys(source).length<1||Object.keys(source).length>64)throw Error("Expected named 256-bit keys");
  const keys=new Map<string,Buffer>();
  for(const [id,bytes] of Object.entries(source)){
    if(!keyId(id)||!privateBytes(bytes)||bytes.byteLength!==32)throw Error("Expected named 256-bit keys");
    keys.set(id,Buffer.from(bytes));
  }
  if(!keys.has(activeKeyId)||!privateBytes(c.fingerprintKey)||c.fingerprintKey.byteLength<32)throw Error("Active key or fingerprint key is missing");
  const fingerprintKey=Buffer.from(c.fingerprintKey);
  if([...keys.values()].some(k=>k.length===fingerprintKey.length&&timingSafeEqual(k,fingerprintKey)))throw Error("Fingerprint and encryption keys must differ");
  const associatedData=(accountScope:string)=>{
    if(typeof accountScope!=="string"||accountScope.length<1||accountScope.length>128||/[^A-Za-z0-9._:@-]/.test(accountScope))throw Error("Invalid account scope");
    return Buffer.from("ing-webpay:"+purpose+":"+accountScope,"utf8");
  };
  return {
    activeKeyId: activeKeyId,
    /**
     * Authenticates ciphertext against the account scope to prevent token substitution.
     * @param plaintext - Opaque provider identifier.
     * @param accountScope - Stable external merchant/account scope.
     */
    encrypt(plaintext: string, accountScope: string): EncryptedReference {
      plaintext=reference(plaintext);
      const iv = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", keys.get(activeKeyId)!, iv);
      cipher.setAAD(associatedData(accountScope));
      const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
      return {
        keyId: activeKeyId,
        envelope: [iv, cipher.getAuthTag(), encrypted].map(x => x.toString("base64url")).join("."),
      };
    },
    /**
     * Decrypts only when key ID, authentication tag and associated account scope match.
     * @throws Error - On tampered, truncated or mismatched ciphertext.
     */
    decrypt(value: EncryptedReference, accountScope: string): string {
      const row=ownRecord(value);
      if(!row||Object.keys(row).length!==2||typeof row.keyId!=="string"||typeof row.envelope!=="string"||row.envelope.length>11000)throw Error("Invalid ciphertext envelope");
      const key = keys.get(row.keyId);
      if (!key) throw new Error("Unknown encryption key version");
      const parts = row.envelope.split(".");
      if (parts.length !== 3||parts.some(v=>!v||/[^A-Za-z0-9_-]/.test(v))) throw new Error("Invalid ciphertext envelope");
      const [iv, tag, payload] = parts.map(v => Buffer.from(v, "base64url"));
      if ([iv,tag,payload].some((v,i)=>v.toString("base64url")!==parts[i])||iv.length !== 12 || tag.length !== 16 || payload.length<1||payload.length > 8192) throw new Error("Invalid ciphertext parameters");
      try {
        const decipher = createDecipheriv("aes-256-gcm", key, iv);
        decipher.setAAD(associatedData(accountScope));
        decipher.setAuthTag(tag);
        const bytes=Buffer.concat([decipher.update(payload), decipher.final()]);
        try{return reference(new TextDecoder("utf-8",{fatal:true,ignoreBOM:true}).decode(bytes));}finally{bytes.fill(0);}
      } catch {
        throw new Error("Ciphertext authentication failed");
      }
    },
    /** Returns a keyed, non-reversible lookup fingerprint instead of plaintext. */
    fingerprint(value: string, accountScope: string): string {
      return createHmac("sha256", fingerprintKey)
        .update(associatedData(accountScope)).update(Buffer.from([0]))
        .update(reference(value)).digest("hex");
    },
  };
}
