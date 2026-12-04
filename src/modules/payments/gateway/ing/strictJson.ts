/**
 * Parses bounded provider JSON without silently accepting duplicate decoded keys.
 * The caller enforces the byte limit; depth is independently bounded here.
 */
export function parseStrictProviderJson(text: string): unknown {
  let pos = 0;
  const fail = (): never => { throw new Error("Invalid or ambiguous provider JSON"); };
  const ws = (): void => { while (pos < text.length && /[ \t\r\n]/.test(text[pos])) pos++; };
  const stringToken = (): string => {
    if (text[pos++] !== '"') return fail();
    const start = pos - 1;
    while (pos < text.length) {
      const ch = text[pos++];
      if (ch === '"') return JSON.parse(text.slice(start, pos)) as string;
      if (ch === "\\") pos++;
    }
    return fail();
  };
  const value = (depth: number): void => {
    if (depth > 64) return fail();
    ws();
    if (text[pos] === "{") {
      pos++;
      ws();
      const keys = new Set<string>();
      if (text[pos] === "}") { pos++; return; }
      for (;;) {
        ws();
        const key = stringToken();
        if (keys.has(key)) return fail();
        keys.add(key);
        ws();
        if (text[pos++] !== ":") return fail();
        value(depth + 1);
        ws();
        const delimiter = text[pos++];
        if (delimiter === "}") return;
        if (delimiter !== ",") return fail();
      }
    }
    if (text[pos] === "[") {
      pos++;
      ws();
      if (text[pos] === "]") { pos++; return; }
      for (;;) {
        value(depth + 1);
        ws();
        const delimiter = text[pos++];
        if (delimiter === "]") return;
        if (delimiter !== ",") return fail();
      }
    }
    if (text[pos] === '"') { stringToken(); return; }
    const start = pos;
    // Independently bound scanning by the remaining input length.
    let remaining = text.length - pos;
    while (pos < text.length && !/[ \t\r\n,\]}]/.test(text[pos])) {
      if (!remaining--) return fail();
      pos++;
    }
    if (start === pos) return fail();
    JSON.parse(text.slice(start, pos));
  };
  value(0);
  ws();
  if (pos !== text.length) return fail();
  return JSON.parse(text) as unknown;
}
