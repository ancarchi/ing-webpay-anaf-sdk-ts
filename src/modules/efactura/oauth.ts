/**
 * @file Public ANAF e-Factura SDK module.
 * @remarks Keep provider credentials and customer records out of source control.
 * Bank or fiscal transport timeouts are indeterminate outcomes that require reconciliation.
 */

import { parseStrictProviderJson } from "../payments/gateway/ing/strictJson";
import { readOAuthBody, validOAuthToken } from "./oauthBody";
import { AnafAmbiguousError, AnafAuthorizationError } from "./anafClient";

import { anafTimeoutSignal } from "./anafTimeout";

const ENDPOINT_TOKEN = "https://logincert.anaf.ro/anaf-oauth2/v1/token";

/**
 * Credentials required for the ANAF OAuth2 refresh-token flow.
 */
export interface OAuthConfig {

  clientId: string;

  clientSecret: string;
}

/**
 * ANAF OAuth2 access and refresh token output, including access-token expiry.
 */
export interface RefreshedToken {

  accessToken: string;

  refresh: string;

  expiresAt: Date;
}

function expirationFromJwt(token: string): number {
  try {

    const payload = parseStrictProviderJson(Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8")) as {
      exp?: number;
    };

    return typeof payload.exp === "number" ? payload.exp * 1000 : 0;
  } catch {

    return 0;
  }
}

/**
 * Requests refreshed ANAF credentials with separate authorization and ambiguous-error outcomes.
 * @returns A verified or normalized value, or a typed outcome to be handled by the caller.
 */
export async function refreshAccessToken(
  config: OAuthConfig,
  refresh: string,
  fetchImpl: typeof fetch = globalThis.fetch,
  now: () => Date = () => new Date(),
): Promise<RefreshedToken> {

  if (!config.clientId.trim() || !config.clientSecret.trim()) {
    throw new AnafAuthorizationError("ANAF OAuth client credentials are missing.");
  }

  if (!refresh.trim()) throw new AnafAuthorizationError("ANAF refresh token is missing.");

  const body = new URLSearchParams({ grant_type: "refresh_token", refresh_token: refresh });

  let response: Response;
  try {
    response = await fetchImpl(ENDPOINT_TOKEN, {
      method: "POST",
      headers: {
        authorization: `Basic ${Buffer.from(`${config.clientId}:${config.clientSecret}`).toString("base64")}`,
        "content-type": "application/x-www-form-urlencoded",
      },
      redirect: "error", credentials: "omit", cache: "no-store", referrerPolicy: "no-referrer",
      body: body,
      signal: anafTimeoutSignal(), 
    });
  } catch {
    throw new AnafAmbiguousError("ANAF OAuth refresh did not complete");
  }

  if (response.redirected === true) throw new AnafAmbiguousError("Unexpected ANAF OAuth redirect");
  if (response.status === 400 || response.status === 401 || response.status === 403) {
    throw new AnafAuthorizationError(
      `ANAF rejected the refresh token (HTTP ${response.status}). Explicit certificate reauthorization is required.`,
    );
  }

  if (!response.ok) throw new AnafAmbiguousError(`ANAF OAuth indisponibil (HTTP ${response.status}).`);

  let payload: Record<string, unknown>;
  try {
    const parsed = parseStrictProviderJson(await readOAuthBody(response));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Invalid envelope");
    payload = parsed as Record<string, unknown>;
  } catch {
    throw new AnafAmbiguousError("Invalid ANAF OAuth response.");
  }
  if (!validOAuthToken(payload.access_token) || Object.hasOwn(payload, "error") ||
      (Object.hasOwn(payload, "refresh_token") && !validOAuthToken(payload.refresh_token))) {
    throw new AnafAmbiguousError("Invalid ANAF OAuth token response.");
  }
  const accessToken = payload.access_token;
  const seconds = typeof payload.expires_in === "number" ? payload.expires_in :
    typeof payload.expires_in === "string" && /^[0-9]{1,10}$/.test(payload.expires_in)
      ? Number(payload.expires_in) : NaN;
  if (Object.hasOwn(payload, "expires_in") && (!Number.isSafeInteger(seconds) || seconds < 1 || seconds > 366 * 24 * 3600)) {
    throw new AnafAmbiguousError("Invalid ANAF OAuth expiration.");
  }

  const start = now();

  const expiresAt = Number.isSafeInteger(seconds) && seconds > 0 && seconds <= 366 * 24 * 3600
    ? new Date(start.getTime() + seconds * 1000)
    : new Date(expirationFromJwt(accessToken));
  if (!(expiresAt.getTime() > start.getTime()) || expiresAt.getTime() - start.getTime() > 366 * 24 * 3600 * 1000) {
    throw new AnafAmbiguousError("OAuth response has no valid expiration time.");
  }

  const newRefreshToken = typeof payload.refresh_token === "string" && payload.refresh_token.trim()
    ? payload.refresh_token.trim()
    : refresh;

  return { accessToken, refresh: newRefreshToken, expiresAt };
}
