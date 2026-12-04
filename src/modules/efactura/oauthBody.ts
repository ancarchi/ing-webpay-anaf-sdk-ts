/** Bounded UTF-8 OAuth response reader. Never includes provider data in errors. */
export async function readOAuthBody(response: Response): Promise<string> {
  const limit = 64 * 1024;
  const header = response.headers?.get?.("content-length");
  if (header != null && (!/^[0-9]+$/.test(header) || Number(header) > limit)) {
    throw new Error("OAuth response too large");
  }
  if (!response.body || typeof response.body.getReader !== "function") {
    const text = await response.text();
    if (Buffer.byteLength(text, "utf8") > limit) throw new Error("OAuth response too large");
    return text;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      total += part.value.byteLength;
      if (total > limit) { await reader.cancel(); throw new Error("OAuth response too large"); }
      chunks.push(part.value);
    }
    return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
  } finally { reader.releaseLock(); }
}

export function validOAuthToken(value: unknown): value is string {
  return typeof value === "string" && /^[!-~]{1,32768}$/.test(value);
}
