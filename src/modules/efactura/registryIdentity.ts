/**
 * @file Pure ONRC trade-register / EUID structural parsing.
 * @remarks These helpers validate character structure only. They do not
 * authenticate an ONRC record, validate its control digit or convert legacy
 * registration numbers into modern numbers.
 *
 * References:
 * - ANAF public v9 registry API: nrRegCom, not a guaranteed EUID field
 * - ONRC EUID identification uses the Romanian registry namespace ROONRC.
 */
export type TradeRegisterFormat = "legacy" | "modern" | null;

export interface RegistryIdentifiers {
  /** The registration number in the observed input, if its structure matches. */
  readonly tradeRegisterNumber: string | null;
  readonly tradeRegisterFormat: TradeRegisterFormat;
  /** Only populated if the input explicitly contains a full EUID. */
  readonly euid: string | null;
}

const LEGACY_NUMBER = /^[JFC][0-9]{1,2}\/[0-9]{1,6}\/[0-9]{4}$/;
const MODERN_NUMBER = /^[JFC][0-9]{13}$/;
const EUID_PREFIX = "ROONRC.";

/**
 * Parses an explicitly supplied ONRC identifier, without inventing another one.
 *
 * A matching format is NOT proof of registration or a correct control digit.
 * Consumers must obtain a verified ONRC record before relying on legal identity.
 */
export function parseRegistryIdentifiers(raw: unknown): RegistryIdentifiers {
  const empty: RegistryIdentifiers = {
    tradeRegisterNumber: null, tradeRegisterFormat: null, euid: null,
  };
  if (typeof raw !== "string") return empty;
  const value = raw.trim().toUpperCase();
  if (!value || value.length > 64) return empty;
  const hasEuid = value.startsWith(EUID_PREFIX);
  const number = hasEuid ? value.slice(EUID_PREFIX.length) : value;
  if (!LEGACY_NUMBER.test(number) && !MODERN_NUMBER.test(number)) return empty;
  return {
    tradeRegisterNumber: number,
    tradeRegisterFormat: LEGACY_NUMBER.test(number) ? "legacy" : "modern",
    euid: hasEuid ? value : null,
  };
}
