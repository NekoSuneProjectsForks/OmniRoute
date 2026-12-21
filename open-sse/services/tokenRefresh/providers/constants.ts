import { OAUTH_ENDPOINTS } from "../../../config/constants.ts";
import { runCommittedWithProxyContext } from "../../../utils/proxyFetch.ts";
import { buildFormParams, type RefreshLogger } from "../shared.ts";

const UNRECOVERABLE_CODES = new Set(["invalid_grant", "invalid_token", "invalid_client"]);

function readErrorCode(errorText: string): string | null {
  try {
    const parsed = JSON.parse(errorText);
    return typeof parsed?.error === "string" ? parsed.error : parsed?.error?.code || null;
  } catch {
    return null;
  }
}

interface ConstantsRefreshCredentials {
  refreshToken?: string | null;
  providerSpecificData?: { clientId?: unknown } | null;
}

/**
 * Refresh for Constants (constants.io) OAuth tokens. The client is one OmniRoute registered
 * itself (RFC 7591), so its id comes from the connection, not a constant. Constants rotates
 * refresh tokens; access tokens last 15 minutes. A used / revoked refresh token or an unknown
 * client needs a new sign-in; anything else is transient and retried with backoff.
 */
export async function refreshConstantsToken(
  credentials: ConstantsRefreshCredentials,
  log: RefreshLogger,
  proxyConfig: unknown = null
) {
  const refreshToken = credentials?.refreshToken;
  const clientId = credentials?.providerSpecificData?.clientId;
  if (!refreshToken) return { error: "unrecoverable_refresh_error", code: "no_refresh_token" };
  if (typeof clientId !== "string" || !clientId) {
    log?.error?.("TOKEN_REFRESH", "Constants connection has no client id. Sign in again.");
    return { error: "unrecoverable_refresh_error", code: "no_client_id" };
  }
  try {
    const response = await runCommittedWithProxyContext(proxyConfig, () =>
      fetch(OAUTH_ENDPOINTS.constants.token, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Accept: "application/json",
        },
        body: buildFormParams({
          grant_type: "refresh_token",
          refresh_token: refreshToken,
          client_id: clientId,
          resource: OAUTH_ENDPOINTS.constants.resource,
        }),
      })
    );
    if (!response.ok) {
      const errorText = await response.text();
      const code = readErrorCode(errorText);
      if ((code && UNRECOVERABLE_CODES.has(code)) || response.status === 401) {
        log?.error?.("TOKEN_REFRESH", "Constants refresh token was refused. Sign in again.", {
          status: response.status,
          errorCode: code || "unauthorized",
        });
        return { error: "unrecoverable_refresh_error", code: code || "unauthorized" };
      }
      log?.error?.("TOKEN_REFRESH", "Failed to refresh Constants token", {
        status: response.status,
        error: errorText.slice(0, 300),
      });
      return null;
    }
    const tokens = (await response.json()) as {
      access_token?: string;
      refresh_token?: string;
      expires_in?: number;
    };
    log?.info?.("TOKEN_REFRESH", "Successfully refreshed Constants token", {
      hasNewAccessToken: !!tokens.access_token,
      hasNewRefreshToken: !!tokens.refresh_token,
      expiresIn: tokens.expires_in,
    });
    return {
      accessToken: tokens.access_token,
      refreshToken: tokens.refresh_token || refreshToken,
      expiresIn: tokens.expires_in,
    };
  } catch (error) {
    log?.error?.(
      "TOKEN_REFRESH",
      `Network error refreshing Constants token: ${error instanceof Error ? error.message : String(error)}`
    );
    return null;
  }
}
