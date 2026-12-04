/**
 * @file Public payment safety SDK module.
 * @remarks Keep provider credentials and customer records out of source control.
 * Bank or fiscal transport timeouts are indeterminate outcomes that require reconciliation.
 */

/**
 * Public ProviderId contract for payment safety.
 */
export type ProviderId = string;

/**
 * Public LiveSessionStatus contract for payment safety.
 */
export type LiveSessionStatus = "awaiting_payment" | "processing" | "manual_review";

/**
 * Provider-neutral representation of a persisted payment session.
 */
export type SessionRecord = Readonly<{
  attemptId: string;
  orderId: string;
  status: LiveSessionStatus;
  provider: ProviderId;
  attemptRef: string;
  providerOrderId: string | null;
  checkoutUrl: string | null;
  createdAt: Date;
}>;

/**
 * Public ProviderSessionState contract for payment safety.
 */
export type ProviderSessionState = "payable" | "in_progress" | "closed" | "unknown";

/**
 * Trusted session-status and cancellation capabilities.
 */
export type ProviderSessionControl = Readonly<{
  replayableCreate: boolean;
  readState: (session: SessionRecord) => Promise<ProviderSessionState>;

  cancel?: (session: SessionRecord) => Promise<"cancelled" | "already_closed" | "in_progress">;
}>;
