/** Internal shared admission policy for direct and basic ING transports.
 * This is a conservative SDK boundary, not a claim of merchant activation.
 */
export function boundedCredential(value: unknown): value is string {
  return typeof value === "string" && value.length >= 1 && value.length <= 30 &&
    !/[^\x20-\x7e]/.test(value);
}
