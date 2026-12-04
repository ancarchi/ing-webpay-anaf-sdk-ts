/**
 * @file Provider-neutral, transactional fiscal invoice number allocation.
 * @remarks The sequence store must be atomic and must not recycle numbers
 * across failures or concurrent processes.
 */

/** Acquires the NEXT unused invoice sequence from a durable atomic counter. */
export interface FiscalSequenceStore {
  next(input: { series: string; year: number }): Promise<number>;
}

/**
 * Allocates a human-readable number within a series and tax year.
 *
 * @param store - A persistent transactional sequence allocator.
 * @param series - Company-configured series prefix.
 * @param year - Invoice tax year.
 * @returns A unique candidate number that the store has committed.
 */
export async function allocateFiscalNumber(
  store: FiscalSequenceStore,
  series: string,
  year: number,
): Promise<string> {
  const normalized = series.trim().toUpperCase();
  if (!/^[A-Z0-9_-]{1,16}$/.test(normalized) ||
      !Number.isInteger(year) || year < 2000 || year > 9999) {
    throw new Error("Invalid fiscal invoice numbering parameters");
  }
  const value = await store.next({ series: normalized, year });
  if (!Number.isSafeInteger(value) || value < 1 || value > 999_999_999) {
    throw new Error("Invalid persistent sequence value");
  }
  return normalized + "-" + String(year) + "-" + String(value).padStart(6, "0");
}
