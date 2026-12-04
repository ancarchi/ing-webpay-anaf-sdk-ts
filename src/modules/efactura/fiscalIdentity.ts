/**
 * @file Public ANAF e-Factura SDK module.
 * @remarks Keep provider credentials and customer records out of source control.
 * Bank or fiscal transport timeouts are indeterminate outcomes that require reconciliation.
 */

const CHECKSUM_WEIGHTS = [7, 5, 3, 2, 1, 7, 5, 3, 2];

/**
 * Documented placeholder for an individual without a supplied fiscal identifier.
 */
export const INDIVIDUAL_PLACEHOLDER_ID = "0000000000000";

const COUNTY_NAMES: Record<string, string> = {
  ALBA: "AB", ARAD: "AR", ARGES: "AG", BACAU: "BC", BIHOR: "BH",
  "BISTRITA-NASAUD": "BN", BOTOSANI: "BT", BRASOV: "BV", BRAILA: "BR",
  BUCURESTI: "B", BUZAU: "BZ", "CARAS-SEVERIN": "CS", CALARASI: "CL",
  CLUJ: "CJ", CONSTANTA: "CT", COVASNA: "CV", DAMBOVITA: "DB", DOLJ: "DJ",
  GALATI: "GL", GIURGIU: "GR", GORJ: "GJ", HARGHITA: "HR", HUNEDOARA: "HD",
  IALOMITA: "IL", IASI: "IS", ILFOV: "IF", MARAMURES: "MM", MEHEDINTI: "MH",
  MURES: "MS", NEAMT: "NT", OLT: "OT", PRAHOVA: "PH", "SATU MARE": "SM",
  SALAJ: "SJ", SIBIU: "SB", SUCEAVA: "SV", TELEORMAN: "TR", TIMIS: "TM",
  TULCEA: "TL", VASLUI: "VS", VALCEA: "VL", VRANCEA: "VN",
};

const COUNTY_CODES = new Set(Object.values(COUNTY_NAMES));

function normalizeText(text: string): string {
  return text
    .normalize("NFD")

    .replace(/[̀-ͯ]/g, "")
    .toUpperCase()

    .replace(/\b(MUNICIPIUL|MUN\.?|JUDETUL|JUD\.?)\b/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Checks the Romanian business-tax-identifier control digit.
 * @returns The normalized value when valid, otherwise null (or false for checksum checks).
 */
export function hasValidCuiChecksum(cui: string): boolean {

  if (!/^\d{2,10}$/.test(cui)) return false;

  const body = cui.slice(0, -1).padStart(9, "0");

  let sum = 0;
  for (let i = 0; i < 9; i += 1) sum += Number(body[i]) * (CHECKSUM_WEIGHTS[i] ?? 0);

  const rest = (sum * 10) % 11;

  const expected = rest === 10 ? 0 : rest;

  return expected === Number(cui.slice(-1));
}

/**
 * Validates and normalizes a Romanian CUI value.
 * @returns The normalized value when valid, otherwise null (or false for checksum checks).
 */
export function normalizeCui(raw: string): string | null {

  const normalized = raw.replace(/\s+/g, "").toUpperCase().replace(/^RO/, "");

  if (!/^\d{2,10}$/.test(normalized)) return null;

  return hasValidCuiChecksum(normalized) ? normalized : null;
}

/**
 * Normalizes a county or municipality code to the corresponding ISO subdivision.
 * @returns The normalized value when valid, otherwise null (or false for checksum checks).
 */
export function isoCountyCode(raw: string): string | null {

  const text = normalizeText(raw);

  if (!text) return null;

  const shortCode = text.startsWith("RO-") ? text.slice(3) : text;
  if (COUNTY_CODES.has(shortCode)) return `RO-${shortCode}`;

  const codeFromCountyName = COUNTY_NAMES[text];

  return codeFromCountyName ? `RO-${codeFromCountyName}` : null;
}

/**
 * Formats a locality name for a Romanian CIUS-RO address.
 * @returns The normalized value when valid, otherwise null (or false for checksum checks).
 */
export function ciusCityName(raw: string, countyIso: string): string | null {

  const normalized = raw.trim();

  if (!normalized) return null;

  if (countyIso !== "RO-B") return normalized;

  const match = /SECTOR\s*([1-6])\b/.exec(normalizeText(normalized));

  return match ? `SECTOR${match[1]}` : null;
}

const PERSONAL_ID_CHECKSUM_WEIGHTS = [2, 7, 9, 1, 4, 6, 3, 5, 8, 2, 7, 9];

const CENTURY_BY_FIRST_DIGIT: Record<string, number | null> = {
  "1": 1900, "2": 1900,
  "3": 1800, "4": 1800,
  "5": 2000, "6": 2000,
  "7": null, "8": null,
  "9": null,
};

function isRealCalendarDate(year: number, month: number, day: number): boolean {

  const d = new Date(Date.UTC(year, month - 1, day));

  return d.getUTCFullYear() === year && d.getUTCMonth() === month - 1 && d.getUTCDate() === day;
}

/**
 * Checks a Romanian personal identifier. Treat the result as personal data.
 * @returns The normalized value when valid, otherwise null (or false for checksum checks).
 */
export function normalizeCnp(raw: string): string | null {

  const normalized = raw.replace(/\s+/g, "");

  if (!/^\d{13}$/.test(normalized)) return null;

  const century = CENTURY_BY_FIRST_DIGIT[normalized[0]!];
  if (century === undefined) return null;

  const year2 = Number(normalized.slice(1, 3));
  const month = Number(normalized.slice(3, 5));
  const day = Number(normalized.slice(5, 7));

  const centuries = century === null ? [1900, 2000] : [century];
  if (!centuries.some((s) => isRealCalendarDate(s + year2, month, day))) return null;

  let sum = 0;
  for (let i = 0; i < 12; i += 1) sum += Number(normalized[i]) * (PERSONAL_ID_CHECKSUM_WEIGHTS[i] ?? 0);

  const rest = sum % 11;

  const expected = rest === 10 ? 1 : rest;

  return expected === Number(normalized[12]) ? normalized : null;
}

/**
 * Validates the form of a Romanian identity-card identifier.
 * @returns The normalized value when valid, otherwise null (or false for checksum checks).
 */
export function normalizeNationalIdCard(serie: string, number: string): string | null {

  const s = serie.replace(/\s+/g, "").toUpperCase();

  const n = number.replace(/\s+/g, "");

  if (!/^[A-Z]{2}$/.test(s) || !/^\d{6}$/.test(n)) return null;

  return `${s}${n}`;
}
