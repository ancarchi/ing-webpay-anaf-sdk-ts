/**
 * @file Read-only ANAF archive inspection, custody and signature attestation ports.
 * @remarks A ZIP filename or an XML signature filename does NOT prove the official
 * signing certificate, chain, canonicalization or document authenticity.
 */
import { createHash } from "node:crypto";
import { inflateRawSync } from "node:zlib";
import type { AnafClient } from "./anafClient";
import { interpretAnafStatus, messagesForUpload } from "./statusEvidence";

const MAX_ARCHIVE_BYTES = 10 * 1024 * 1024;
const MAX_MEMBERS = 64;
const MAX_UNCOMPRESSED_BYTES = 32 * 1024 * 1024;

/** Bounded, untrusted ZIP central-directory metadata. */
export interface ArchiveInspection {
  readonly sha256: string;
  readonly memberNames: readonly string[];
  readonly compressedBytes: number;
  readonly declaredExpandedBytes: number;
}

/** Permanent, private, integrity-checked fiscal response-object storage. */
export interface FiscalPackageStore {
  put(key: string, contents: Uint8Array): Promise<void>;
  get(key: string): Promise<Uint8Array>;
}

/**
 * External, official trust-chain verification. Never treat filenames as proof.
 * @remarks Must verify the signature and exact payload according to the current
 * official specification. The SDK does not supply a default signing authority.
 */
export interface OfficialPackageVerifier {
  verify(bytes: Uint8Array, context: { issuerCui: string; uploadIndex: string; downloadId: string }): Promise<boolean>;
}

/** Downloaded evidence; signatureVerified is never true without an injected verifier. */
export type ArchivedFiscalEvidence =
  | { readonly kind: "processing" }
  | { readonly kind: "hold"; readonly reason: string }
  | { readonly kind: "archived"; readonly archiveKey: string; readonly sha256: string;
      readonly signature: "verified" | "unverified" | "rejected"; readonly memberNames: readonly string[];
      readonly documentStatus: "ok" | "nok" };

/**
 * Inspects a bounded classic ZIP and verifies member content in memory without executing or extracting to disk
 * any member. Rejects ZIP64, data descriptors, encrypted entries, dangerous paths and compression bombs.
 *
 * @param value - Exact byte sequence downloaded from an authenticated endpoint.
 * @returns A digest and validated archive metadata, not a signature assertion.
 * @throws Error - When the archive is invalid or exceeds configured safety limits.
 */
function inspectExtraFields(bytes: Buffer, offset: number, length: number): void {
  const end = offset + length;
  if (end > bytes.length) throw new Error("Invalid ZIP extra fields");
  while (offset < end) {
    if (offset + 4 > end) throw new Error("Truncated ZIP extra field");
    const id = bytes.readUInt16LE(offset);
    const size = bytes.readUInt16LE(offset + 2);
    offset += 4;
    if (offset + size > end || id === 0x0001 || id === 0x7075 || id === 0x6375) {
      throw new Error("Unsupported ZIP extra field");
    }
    offset += size;
  }
}

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return (crc ^ 0xffffffff) >>> 0;
}

export function inspectFiscalZip(value: Uint8Array): ArchiveInspection {
  if (value.byteLength < 22 || value.byteLength > MAX_ARCHIVE_BYTES) throw new Error("Invalid fiscal ZIP size");
  const bytes = Buffer.from(value);
  // EOCD is within 65,557 bytes from EOF in classic ZIP; comments are bounded by 16-bit length.
  let eocd = -1;
  for (let at = bytes.length - 22; at >= Math.max(0, bytes.length - 65557); at--) {
    if (bytes.readUInt32LE(at) === 0x06054b50 && at + 22 + bytes.readUInt16LE(at + 20) === bytes.length) {
      eocd = at; break;
    }
  }
  if (eocd < 0) throw new Error("Missing ZIP end-of-directory");
  const entries = bytes.readUInt16LE(eocd + 10);
  const disk = bytes.readUInt16LE(eocd + 4);
  const directoryDisk = bytes.readUInt16LE(eocd + 6);
  if (disk !== 0 || directoryDisk !== 0 || entries > MAX_MEMBERS ||
      entries !== bytes.readUInt16LE(eocd + 8) || entries === 0 || entries === 0xffff) {
    throw new Error("Unsupported ZIP layout");
  }
  const dirSize = bytes.readUInt32LE(eocd + 12);
  const dirOffset = bytes.readUInt32LE(eocd + 16);
  if (dirOffset === 0xffffffff || dirSize === 0xffffffff ||
      dirOffset + dirSize !== eocd) throw new Error("Invalid ZIP directory range");
  let cursor = dirOffset;
  let expanded = 0;
  const names: string[] = [];
  const ranges: Array<{ start: number; end: number }> = [];
  const observed = new Set<string>();
  for (let i = 0; i < entries; i++) {
    if (cursor + 46 > eocd || bytes.readUInt32LE(cursor) !== 0x02014b50) {
      throw new Error("Invalid ZIP member directory");
    }
    const flags = bytes.readUInt16LE(cursor + 8);
    const crc = bytes.readUInt32LE(cursor + 16);
    const method = bytes.readUInt16LE(cursor + 10);
    const packed = bytes.readUInt32LE(cursor + 20);
    const unpacked = bytes.readUInt32LE(cursor + 24);
    const nameLength = bytes.readUInt16LE(cursor + 28);
    const extraLength = bytes.readUInt16LE(cursor + 30);
    const commentLength = bytes.readUInt16LE(cursor + 32);
    const start = bytes.readUInt32LE(cursor + 42);
    const diskStart = bytes.readUInt16LE(cursor + 34);
    const host = bytes[cursor + 5];
    const attributes = bytes.readUInt32LE(cursor + 38);
    const fileType = (attributes >>> 16) & 0xf000;
    const end = cursor + 46 + nameLength + extraLength + commentLength;
    if (end > dirOffset + dirSize || diskStart !== 0 || (attributes & 0x10) !== 0 ||
        (host === 3 && fileType !== 0 && fileType !== 0x8000) || nameLength === 0 || packed === 0xffffffff ||
        unpacked === 0xffffffff || start >= dirOffset || (flags & ~0x0806) !== 0 ||
        (method !== 0 && method !== 8) || (packed === 0 && unpacked !== 0) ||
        (packed > 0 && unpacked > packed * 200)) {
      throw new Error("Unsupported or unsafe ZIP member");
    }
    const rawName = bytes.subarray(cursor + 46, cursor + 46 + nameLength);
    const name = new TextDecoder("utf-8", { fatal: true }).decode(rawName);
    if (name.startsWith("/") || name.startsWith("\\") || name.includes("\\") ||
        name.includes(":") || name.includes("\0") || /[\u0000-\u001f]/.test(name) ||
        name.split("/").some(segment => !segment || segment === "." || segment === "..") ||
        !/^[\x20-\x7e]+$/.test(name) || observed.has(name)) {
      throw new Error("Unsafe or duplicate ZIP member name");
    }
    observed.add(name);
    inspectExtraFields(bytes, cursor + 46 + nameLength, extraLength);
    if (method === 0 && packed !== unpacked) throw new Error("Invalid stored ZIP entry");
    expanded += unpacked;
    if (expanded > MAX_UNCOMPRESSED_BYTES) throw new Error("ZIP expanded content exceeds limit");
    // The local header must be present before the central directory.
    if (start + 30 > dirOffset || bytes.readUInt32LE(start) !== 0x04034b50) {
      throw new Error("Invalid ZIP local header reference");
    }
    const localFlags = bytes.readUInt16LE(start + 6);
    const localMethod = bytes.readUInt16LE(start + 8);
    const localNameLength = bytes.readUInt16LE(start + 26);
    const localExtraLength = bytes.readUInt16LE(start + 28);
    const dataStart = start + 30 + localNameLength + localExtraLength;
    const dataEnd = dataStart + packed;
    if (localFlags !== flags || localMethod !== method ||
        bytes.readUInt32LE(start + 14) !== crc ||
        bytes.readUInt32LE(start + 18) !== packed ||
        bytes.readUInt32LE(start + 22) !== unpacked ||
        localNameLength !== nameLength || dataEnd > dirOffset ||
        !bytes.subarray(start + 30, start + 30 + localNameLength).equals(rawName)) {
      throw new Error("ZIP local and central headers disagree");
    }
    inspectExtraFields(bytes, start + 30 + localNameLength, localExtraLength);
    if (ranges.some(range => start < range.end && dataEnd > range.start)) {
      throw new Error("Overlapping ZIP member ranges");
    }
    ranges.push({ start, end: dataEnd });
    const payload = bytes.subarray(dataStart, dataEnd);
    let decoded = payload;
    if (method === 8) {
      const inflated = inflateRawSync(payload,{maxOutputLength:Math.max(1,unpacked),info:true}) as unknown as {buffer:Buffer;engine:{bytesWritten:number}};
      if (inflated.engine.bytesWritten !== payload.length) throw new Error("Unexpected suffix in ZIP deflate stream");
      decoded = Buffer.from(inflated.buffer);
    }
    if (decoded.length !== unpacked || crc32(decoded) !== crc) {
      throw new Error("ZIP member content integrity mismatch");
    }
    names.push(name);
    cursor = end;
  }
  if (cursor !== dirOffset + dirSize) throw new Error("Unexpected ZIP directory suffix");
  ranges.sort((a, b) => a.start - b.start);
  let expectedStart = 0;
  for (const range of ranges) {
    if (range.start !== expectedStart) throw new Error("Unexpected bytes between ZIP members");
    expectedStart = range.end;
  }
  if (expectedStart !== dirOffset) throw new Error("Unexpected bytes before ZIP directory");
  return { sha256: createHash("sha256").update(bytes).digest("hex"),
    memberNames: names, compressedBytes: bytes.length, declaredExpandedBytes: expanded };
}

/**
 * Queries ANAF via authenticated transport, matches the exact message and
 * writes the response archive with read-after-write SHA-256 verification.
 *
 * @returns A bounded archive record, or an explicit hold when evidence is absent.
 */
export async function archiveOfficialFiscalResponse(input: {
  readonly issuerCui: string;
  readonly uploadIndex: string;
  readonly client: Pick<AnafClient, "status" | "listMessages" | "download">;
  readonly storage: FiscalPackageStore;
  readonly verifier?: OfficialPackageVerifier;
  readonly listDays?: number;
}): Promise<ArchivedFiscalEvidence> {
  const {issuerCui,uploadIndex,client,storage,verifier} = input;
  const days = input.listDays ?? 30;
  if (typeof issuerCui !== "string" || issuerCui.length < 2 || issuerCui.length > 12 || /[^0-9]/.test(issuerCui) ||
      typeof uploadIndex !== "string" || uploadIndex.length < 1 || uploadIndex.length > 32 || /[^0-9]/.test(uploadIndex)) {
    throw new Error("Invalid ANAF evidence correlation key");
  }
  if (!Number.isInteger(days) || days < 1 || days > 60) throw new Error("Invalid message lookup period");
  let status: ReturnType<typeof interpretAnafStatus>;
  try { status = interpretAnafStatus(await client.status(uploadIndex)); }
  catch { return {kind:"hold",reason:"provider_status_unavailable"}; }
  if (status.kind === "processing") return { kind: "processing" };
  if (status.kind === "unknown") return { kind: "hold", reason: "unverified_upload_status" };
  let matches: ReturnType<typeof messagesForUpload>;
  try { matches = messagesForUpload(await client.listMessages(days),uploadIndex); }
  catch { return {kind:"hold",reason:"message_inventory_unavailable"}; }
  const downloadId = status.downloadId;
  if (matches.length !== 1 || matches[0].id !== downloadId) {
    return { kind: "hold", reason: "message_download_index_mismatch" };
  }
  let content: Uint8Array;
  let inspected: ArchiveInspection;
  try {
    const received = await client.download(downloadId);
    if (!(received instanceof ArrayBuffer) || received.byteLength < 1 || received.byteLength > MAX_ARCHIVE_BYTES)
      throw Error("Invalid archive bytes");
    content = Uint8Array.from(new Uint8Array(received));
    inspected = inspectFiscalZip(content);
  } catch { return { kind: "hold", reason: "unsafe_archive" }; }
  const issuerHash = createHash("sha256").update(issuerCui).digest("hex").slice(0, 24);
  const archiveKey = "fiscal/" + issuerHash + "/responses/" + uploadIndex + "/" + inspected.sha256 + ".zip";
  try { await storage.put(archiveKey,Uint8Array.from(content)); }
  catch { return {kind:"hold",reason:"archive_write_unconfirmed"}; }
  let readBack: Uint8Array;
  try {
    const received=await storage.get(archiveKey);
    if (!(received instanceof Uint8Array) || received.byteLength !== content.byteLength || received.byteLength > MAX_ARCHIVE_BYTES)
      throw Error("Invalid archive readback");
    readBack=Uint8Array.from(received);
    if (!Buffer.from(readBack).equals(content) || createHash("sha256").update(readBack).digest("hex") !== inspected.sha256)
      throw Error("Archive readback mismatch");
  } catch { return {kind:"hold",reason:"archive_integrity_failed"}; }
  let signature: "verified" | "unverified" | "rejected" = "unverified";
  if (verifier) {
    try {
      signature = await verifier.verify(Uint8Array.from(readBack), {
        issuerCui, uploadIndex, downloadId,
      }) === true ? "verified" : "rejected";
    } catch { signature = "unverified"; }
  }
  return {
    kind: "archived", archiveKey, sha256: inspected.sha256, signature,
    documentStatus: status.kind === "ready" ? "ok" : "nok", memberNames: inspected.memberNames,
  };
}
