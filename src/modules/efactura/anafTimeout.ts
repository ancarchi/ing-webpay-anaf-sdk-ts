/**
 * @file Public ANAF e-Factura SDK module.
 * @remarks Keep provider credentials and customer records out of source control.
 * Bank or fiscal transport timeouts are indeterminate outcomes that require reconciliation.
 */

const DEFAULT_TIMEOUT_MS = 30_000;

/**
 * Creates a bounded timeout signal for a server-side ANAF operation.
 * @returns A verified or normalized value, or a typed outcome to be handled by the caller.
 */
export function anafTimeoutSignal(): AbortSignal {
  const raw = Number(process.env.ANAF_TIMEOUT_MS);
  return AbortSignal.timeout(Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_TIMEOUT_MS);
}
