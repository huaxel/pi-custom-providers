/**
 * Cline OAuth: WorkOS device-code authorization, Cline token registration and
 * refresh. Verified against @maxpaulus/pi-cline (the Cline/ClinePass provider).
 */
import type { OAuthCredentials, OAuthLoginCallbacks } from "@earendil-works/pi-ai";

export const CLINE_API_BASE_URL = "https://api.cline.bot";
export const CLINE_WORKOS_API_BASE_URL = "https://api.workos.com";
export const CLINE_WORKOS_CLIENT_ID = "client_01K3A541FN8TA3EPPHTD2325AR";
export const CLINE_WORKOS_TOKEN_PREFIX = "workos:";
export const CLINE_REFRESH_BUFFER_MS = 5 * 60 * 1000;

export interface ClineAuthDeps {
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
}

interface ClineAuthResponse {
  success?: boolean;
  data?: { accessToken?: string; refreshToken?: string; expiresAt?: string };
}

interface WorkOSDeviceAuthorizationResponse {
  device_code?: string;
  user_code?: string;
  verification_uri?: string;
  verification_uri_complete?: string;
  expires_in?: number;
  interval?: number;
  error?: string;
  error_description?: string;
}

interface WorkOSTokenResponse {
  access_token?: string;
  refresh_token?: string;
  error?: string;
  error_description?: string;
}

export function clineHeaders(contentType = "application/json"): Record<string, string> {
  return {
    Accept: "application/json",
    "Content-Type": contentType,
    "User-Agent": "pi-cline-oauth-extension",
    "X-CLIENT-TYPE": "pi",
  };
}

function clineUrl(path: string): string {
  return new URL(path, CLINE_API_BASE_URL).toString();
}

async function readError(response: Response): Promise<string> {
  const text = await response.text().catch(() => "");
  if (!text) return `${response.status} ${response.statusText}`;
  try {
    const json = JSON.parse(text) as {
      error?: string;
      error_description?: string;
      message?: string;
    };
    return json.error_description ?? json.message ?? json.error ?? text;
  } catch {
    return text;
  }
}

function toCredentials(payload: ClineAuthResponse, fallback?: OAuthCredentials): OAuthCredentials {
  const data = payload.data;
  if (!payload.success || !data?.accessToken || !data.expiresAt) {
    throw new Error("Invalid token response from Cline");
  }
  const refreshToken = data.refreshToken ?? fallback?.refresh;
  if (!refreshToken) throw new Error("Token response did not include a refresh token");
  const expires = Date.parse(data.expiresAt);
  if (Number.isNaN(expires)) throw new Error(`Invalid token expiration from Cline: ${data.expiresAt}`);
  return { access: data.accessToken, refresh: refreshToken, expires: expires - CLINE_REFRESH_BUFFER_MS };
}

export async function startDeviceAuthorization(deps: ClineAuthDeps = {}): Promise<{
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  verificationUriComplete?: string;
  expiresInSeconds: number;
  intervalSeconds: number;
}> {
  const fetchImpl = deps.fetch ?? fetch;
  const response = await fetchImpl(`${CLINE_WORKOS_API_BASE_URL}/user_management/authorize/device`, {
    method: "POST",
    headers: clineHeaders("application/x-www-form-urlencoded"),
    body: new URLSearchParams({ client_id: CLINE_WORKOS_CLIENT_ID }),
  });
  const data = (await response.json().catch(() => ({}))) as WorkOSDeviceAuthorizationResponse;
  if (!response.ok || !data.device_code || !data.user_code || !data.verification_uri) {
    throw new Error(
      `Cline device authorization failed: ${data.error_description ?? data.error ?? response.statusText}`,
    );
  }
  return {
    deviceCode: data.device_code,
    userCode: data.user_code,
    verificationUri: data.verification_uri,
    verificationUriComplete: data.verification_uri_complete,
    expiresInSeconds: data.expires_in ?? 300,
    intervalSeconds: data.interval ?? 5,
  };
}

export async function pollDeviceAuthorization(
  params: { deviceCode: string; expiresInSeconds: number; intervalSeconds: number },
  deps: ClineAuthDeps = {},
): Promise<{ accessToken: string; refreshToken: string }> {
  const fetchImpl = deps.fetch ?? fetch;
  const sleep = deps.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
  const deadline = Date.now() + params.expiresInSeconds * 1000;
  let intervalSeconds = Math.max(1, params.intervalSeconds);

  while (Date.now() <= deadline) {
    const response = await fetchImpl(`${CLINE_WORKOS_API_BASE_URL}/user_management/authenticate`, {
      method: "POST",
      headers: clineHeaders("application/x-www-form-urlencoded"),
      body: new URLSearchParams({
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
        device_code: params.deviceCode,
        client_id: CLINE_WORKOS_CLIENT_ID,
      }),
    });
    const data = (await response.json().catch(() => ({}))) as WorkOSTokenResponse;
    if (response.ok && data.access_token && data.refresh_token) {
      return { accessToken: data.access_token, refreshToken: data.refresh_token };
    }
    if (data.error === "authorization_pending") {
      await sleep(intervalSeconds * 1000);
      continue;
    }
    if (data.error === "slow_down") {
      intervalSeconds += 1;
      await sleep(intervalSeconds * 1000);
      continue;
    }
    throw new Error(
      `Cline device authorization failed: ${data.error_description ?? data.error ?? response.statusText}`,
    );
  }
  throw new Error("Cline device authorization timed out");
}

export async function registerWorkOSTokens(
  tokens: { accessToken: string; refreshToken: string },
  deps: ClineAuthDeps = {},
): Promise<OAuthCredentials> {
  const fetchImpl = deps.fetch ?? fetch;
  const response = await fetchImpl(clineUrl("/api/v1/auth/register"), {
    method: "POST",
    headers: clineHeaders(),
    body: JSON.stringify(tokens),
  });
  if (!response.ok) throw new Error(`Cline token registration failed: ${await readError(response)}`);
  return toCredentials((await response.json()) as ClineAuthResponse);
}

export function createClineLogin(deps: ClineAuthDeps = {}) {
  return async function login(callbacks: OAuthLoginCallbacks): Promise<OAuthCredentials> {
    const device = await startDeviceAuthorization(deps);
    const authUrl = device.verificationUriComplete ?? device.verificationUri;
    // Some hosts implement onAuth but not onDeviceCode.
    callbacks.onDeviceCode?.({
      userCode: device.userCode,
      verificationUri: device.verificationUri,
      intervalSeconds: device.intervalSeconds,
      expiresInSeconds: device.expiresInSeconds,
    });
    if (typeof callbacks.onAuth === "function") {
      callbacks.onAuth({
        url: authUrl,
        instructions: `Continue with Google. If asked for a device code, enter ${device.userCode}`,
      });
    } else {
      callbacks.onProgress?.(`Open ${authUrl} and continue with Google (code ${device.userCode})`);
    }
    const tokens = await pollDeviceAuthorization(
      {
        deviceCode: device.deviceCode,
        expiresInSeconds: device.expiresInSeconds,
        intervalSeconds: device.intervalSeconds,
      },
      deps,
    );
    return registerWorkOSTokens(tokens, deps);
  };
}

export function createClineRefresh(deps: ClineAuthDeps = {}) {
  return async function refreshToken(credentials: OAuthCredentials): Promise<OAuthCredentials> {
    const fetchImpl = deps.fetch ?? fetch;
    const response = await fetchImpl(clineUrl("/api/v1/auth/refresh"), {
      method: "POST",
      headers: clineHeaders(),
      body: JSON.stringify({
        refreshToken: credentials.refresh,
        grantType: "refresh_token",
      }),
    });
    if (!response.ok) throw new Error(`Cline token refresh failed: ${await readError(response)}`);
    return toCredentials((await response.json()) as ClineAuthResponse, credentials);
  };
}

/** Cline expects the WorkOS access token with a `workos:` prefix. */
export function getClineApiKey(credentials: OAuthCredentials): string {
  return credentials.access.toLowerCase().startsWith(CLINE_WORKOS_TOKEN_PREFIX)
    ? credentials.access
    : `${CLINE_WORKOS_TOKEN_PREFIX}${credentials.access}`;
}
