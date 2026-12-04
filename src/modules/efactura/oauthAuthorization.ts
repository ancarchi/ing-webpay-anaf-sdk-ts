/**
 * @file ANAF OAuth2 Authorization Code flow for qualified-certificate login.
 * @remarks The redirect and callback must be server-side. OAuth browser state
 * is bound to a separate HTTP-only, Secure, SameSite cookie nonce provided
 * by the calling application. No browser-side storage of client secrets.
 */
import { parseStrictProviderJson } from "../payments/gateway/ing/strictJson";
import { readOAuthBody, validOAuthToken } from "./oauthBody";
import { createHash, randomBytes } from "node:crypto";
import {ownData} from "./decisionSnapshot";

/** Fixed official OAuth2 authorization and token endpoints. */
export const ANAF_AUTHORIZATION_URL = "https://logincert.anaf.ro/anaf-oauth2/v1/authorize";
export const ANAF_AUTHORIZATION_TOKEN_URL = "https://logincert.anaf.ro/anaf-oauth2/v1/token";

/** Auth request state, consumed with the browser's separate nonce. */
export interface AuthorizationStateStore {
  /**
   * Persist a one-time, short-lived state atomically.
   * @param item - Only SHA-256 fingerprints and expiration time, never raw nonces.
   */
  save(item: { readonly stateHash: string; readonly browserHash: string; readonly expiresAt: Date }): Promise<void>;
  /**
   * Atomically delete the state if both digests match and TTL is valid.
   * @returns true only once, even across concurrent callback handlers.
   */
  consume(item: { readonly stateHash: string; readonly browserHash: string }): Promise<boolean>;
}

/** Server-only registered OAuth2 application configuration. */
export interface AnafOAuthApplication {
  readonly clientId: string;
  readonly redirectUri: string;
}

/** Initial redirect payload. Browser nonce is to be set as an HTTP-only cookie. */
export interface AnafAuthorizationRequest {
  readonly authorizationUrl: string;
  readonly state: string;
  readonly browserNonce: string;
}

/** Credentials returned after an authorized code exchange; never log values. */
export interface AnafAuthorizationTokens {
  readonly accessToken: string;
  readonly refreshToken: string;
  readonly expiresAt: Date;
}

/** HTTP or state failure; never contains credentials, user data or provider bodies. */
export class AnafAuthorizationFlowError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AnafAuthorizationFlowError";
  }
}

const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const boundStateHash=(state:string,app:AnafOAuthApplication)=>hash(JSON.stringify(["anaf-oauth-state:v2",state,app.clientId,app.redirectUri]));
function validateApplication(value: AnafOAuthApplication): void {
  if (!value || typeof value.clientId !== "string" || typeof value.redirectUri !== "string" || value.clientId.length<1||value.clientId.length>256||/[^A-Za-z0-9._-]/.test(value.clientId)) {
    throw new AnafAuthorizationFlowError("Invalid ANAF OAuth client ID");
  }
  let uri: URL;
  try {
    if(value.redirectUri.length<1||value.redirectUri.length>2048||!value.redirectUri.startsWith("https://")||/[\x00-\x20\x7f\\?#\ud800-\udfff]/u.test(value.redirectUri))throw Error("Invalid URL");
    uri = new URL(value.redirectUri);
  }
  catch { throw new AnafAuthorizationFlowError("Invalid registered callback URL"); }
  if (uri.protocol !== "https:" || !uri.hostname || uri.username || uri.password ||
      uri.hash || uri.search || !uri.pathname) {
    throw new AnafAuthorizationFlowError("Registered callback URL must use HTTPS");
  }
}

/**
 * Creates a certificate-login redirect with two independent CSRF secrets.
 *
 * @param app - Registered ANAF OAuth application.
 * @param states - Durable state storage with atomic one-use consumption.
 * @returns URL, opaque OAuth state and browser-bound cookie nonce.
 */
export async function createAnafAuthorizationRequest(
  app: AnafOAuthApplication,
  states: AuthorizationStateStore,
): Promise<AnafAuthorizationRequest> {
  app=ownData(app) as unknown as AnafOAuthApplication;
  validateApplication(app);
  app=Object.freeze({clientId:app.clientId,redirectUri:app.redirectUri});
  const state = randomBytes(32).toString("base64url");
  const browserNonce = randomBytes(32).toString("base64url");
  await states.save({
    stateHash: boundStateHash(state,app), browserHash: hash(browserNonce),
    expiresAt: new Date(Date.now() + 5 * 60_000),
  });
  const url = new URL(ANAF_AUTHORIZATION_URL);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", app.clientId);
  url.searchParams.set("redirect_uri", app.redirectUri);
  url.searchParams.set("state", state);
  return { authorizationUrl: url.toString(), state, browserNonce };
}

/**
 * Consumes the browser-bound state and exchanges the authorization code exactly once.
 *
 * @param input - Callback code, state, browser nonce, registered app and client secret.
 * @param fetchImpl - Injectable trusted server HTTP transport.
 * @returns An authenticated access/refresh-token pair for secure storage.
 * @throws AnafAuthorizationFlowError - If callback, state, token or network is untrusted.
 */
export async function exchangeAnafAuthorizationCode(
  input: {
    readonly code: string;
    readonly state: string;
    readonly browserNonce: string;
    readonly app: AnafOAuthApplication;
    readonly clientSecret: string;
    readonly states: AuthorizationStateStore;
  },
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<AnafAuthorizationTokens> {
  const row=ownData(input);
  if(!row)throw new AnafAuthorizationFlowError("Invalid OAuth callback or client credentials");
  const app=ownData(row.app) as unknown as AnafOAuthApplication;
  validateApplication(app);
  input=Object.freeze({...row,app:Object.freeze({clientId:app.clientId,redirectUri:app.redirectUri})}) as unknown as typeof input;
  if (typeof input.state !== "string" || typeof input.browserNonce !== "string" || typeof input.code !== "string" || typeof input.clientSecret !== "string" ||
      (input.state.length<32||input.state.length>128||/[^A-Za-z0-9_-]/.test(input.state)) ||
      (input.browserNonce.length<32||input.browserNonce.length>128||/[^A-Za-z0-9_-]/.test(input.browserNonce)) ||
      (input.code.length<1||input.code.length>4096||/[^!-~]/.test(input.code)) || (input.clientSecret.length<1||input.clientSecret.length>4096||/[^!-~]/.test(input.clientSecret))) {
    throw new AnafAuthorizationFlowError("Invalid OAuth callback or client credentials");
  }
  if (await input.states.consume({
    stateHash: boundStateHash(input.state,input.app), browserHash: hash(input.browserNonce),
  }) !== true) throw new AnafAuthorizationFlowError("Expired or mismatched OAuth browser state");

  let response: Response;
  try {
    response = await fetchImpl(ANAF_AUTHORIZATION_TOKEN_URL, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        authorization: "Basic " + Buffer.from(input.app.clientId + ":" + input.clientSecret).toString("base64"),
      },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: input.code,
        redirect_uri: input.app.redirectUri,
      }),
      redirect: "error", credentials: "omit", cache: "no-store", referrerPolicy: "no-referrer",
      signal: AbortSignal.timeout(20_000),
    });
  } catch { throw new AnafAuthorizationFlowError("ANAF OAuth code exchange unavailable"); }
  if (response.redirected === true || !response.ok) throw new AnafAuthorizationFlowError("ANAF authorization code rejected");
  let raw: string;
  try { raw = await readOAuthBody(response); }
  catch { throw new AnafAuthorizationFlowError("Unable to read ANAF OAuth response safely"); }
  let payload: unknown;
  try { payload = parseStrictProviderJson(raw); }
  catch { throw new AnafAuthorizationFlowError("Malformed ANAF OAuth response"); }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new AnafAuthorizationFlowError("Invalid ANAF OAuth token object");
  }
  const result = payload as Record<string, unknown>;
  const seconds = typeof result.expires_in === "number"
    ? result.expires_in : typeof result.expires_in === "string" && result.expires_in.length>=1&&result.expires_in.length<=10&&!/[^0-9]/.test(result.expires_in)
      ? Number(result.expires_in) : NaN;
  if (!validOAuthToken(result.access_token) || !validOAuthToken(result.refresh_token) ||
      Object.hasOwn(result, "error") ||
      !Number.isSafeInteger(seconds) || seconds < 1 || seconds > 60 * 60 * 24 * 365) {
    throw new AnafAuthorizationFlowError("Incomplete ANAF OAuth token response");
  }
  return {
    accessToken: result.access_token,
    refreshToken: result.refresh_token,
    expiresAt: new Date(Date.now() + seconds * 1000),
  };
}
