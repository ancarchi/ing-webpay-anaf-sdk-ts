/**
 * @file Deterministic synthetic fiscal identifiers for public regression tests.
 * @remarks Prefixes are invented test data, not obtained from real identities.
 */
const CHECKSUM_WEIGHTS = "279146358279";

/**
 * Computes a syntactically valid Romanian identification checksum for a test input.
 *
 * @param prefix - Exactly twelve digits of invented test data.
 * @returns A synthesized thirteen-digit identifier.
 * @throws {Error} If the prefix is not twelve decimal digits.
 */
export function syntheticCnp(prefix: string): string {
  if (!/^\d{12}$/.test(prefix)) throw new Error("Expected twelve synthetic digits");
  const sum = Array.from(prefix).reduce(
    (total, digit, index) => total + Number(digit) * Number(CHECKSUM_WEIGHTS[index]),
    0,
  );
  const remainder = sum % 11;
  return prefix + String(remainder === 10 ? 1 : remainder);
}

/**
 * Synthesizes a checksum-invalid value for negative tests.
 *
 * @param prefix - Exactly twelve digits of invented test data.
 * @returns A value containing a deliberately incorrect checksum digit.
 */
export function invalidSyntheticCnp(prefix: string): string {
  const valid = syntheticCnp(prefix);
  return valid.slice(0, -1) + String((Number(valid.at(-1)) + 1) % 10);
}
