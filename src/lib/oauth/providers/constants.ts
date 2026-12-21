import { z } from "zod";

import { CONSTANTS_CONFIG } from "../constants/oauth";

/**
 * Constants (constants.io) sign-in, per the MCP authorization spec: authorization code with
 * PKCE (S256) for a public client that OmniRoute registers itself (RFC 7591). The client is
 * registered for one redirect URI, so registrations are kept per redirect URI for the life
 * of the process; the authorize route registers before the auth URL is built, and the token
 * exchange reuses that client (or registers again after a restart).
 *
 * The client id is stored on the connection (providerSpecificData.clientId): Constants'
 * refresh grant needs the client that obtained the token. Access tokens last 15 minutes,
 * refresh tokens 30 days of inactivity, and each refresh rotates the refresh token.
 */

const registrationSchema = z.object({ client_id: z.string().min(1) });

const clientIds = new Map<string, string>();
const pending = new Map<string, Promise<string>>();

/** Drops cached registrations (tests). */
export function resetConstantsClientCache(): void {
  clientIds.clear();
  pending.clear();
}

/** The client id registered for this redirect URI in this process, if any. */
export function getCachedConstantsClientId(redirectUri: string): string | null {
  return clientIds.get(redirectUri) ?? null;
}

async function registerClient(redirectUri: string): Promise<string> {
  const response = await fetch(CONSTANTS_CONFIG.registrationUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({
      client_name: CONSTANTS_CONFIG.clientName,
      redirect_uris: [redirectUri],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
      scope: CONSTANTS_CONFIG.scope,
    }),
  });
  if (!response.ok) {
    const detail = (await response.text().catch(() => "")).slice(0, 300);
    throw new Error(`Constants client registration failed (${response.status}): ${detail}`);
  }
  const parsed = registrationSchema.safeParse(await response.json());
  if (!parsed.success) throw new Error("Constants client registration answered without a client_id");
  return parsed.data.client_id;
}

/** The client id for this redirect URI, registering a client once if needed. */
export async function ensureConstantsClient(redirectUri: string): Promise<string> {
  const cached = clientIds.get(redirectUri);
  if (cached) return cached;
  let inflight = pending.get(redirectUri);
  if (!inflight) {
    inflight = registerClient(redirectUri).then(
      (clientId) => {
        clientIds.set(redirectUri, clientId);
        pending.delete(redirectUri);
        return clientId;
      },
      (error) => {
        pending.delete(redirectUri);
        throw error;
      }
    );
    pending.set(redirectUri, inflight);
  }
  return inflight;
}

function readString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

/** Claims of a JWT access token, or {} for an opaque token. Display use only: unverified. */
export function readConstantsTokenClaims(token: unknown): Record<string, unknown> {
  if (typeof token !== "string") return {};
  const parts = token.split(".");
  if (parts.length !== 3) return {};
  try {
    const claims = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
    return claims && typeof claims === "object" && !Array.isArray(claims) ? claims : {};
  } catch {
    return {};
  }
}

export const constants = {
  config: CONSTANTS_CONFIG,
  flowType: "authorization_code_pkce" as const,

  // Sync by contract: the authorize route calls ensureConstantsClient() first.
  buildAuthUrl: (config, redirectUri, state, codeChallenge) => {
    const clientId = getCachedConstantsClientId(redirectUri);
    if (!clientId) return null;
    const params = new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: redirectUri,
      scope: config.scope,
      resource: config.resource,
      code_challenge: codeChallenge,
      code_challenge_method: config.codeChallengeMethod,
    });
    if (state) params.set("state", state);
    return `${config.authorizeUrl}?${params.toString()}`;
  },

  exchangeToken: async (config, code, redirectUri, codeVerifier) => {
    const clientId = await ensureConstantsClient(redirectUri);
    const response = await fetch(config.tokenUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        client_id: clientId,
        code,
        redirect_uri: redirectUri,
        code_verifier: codeVerifier,
        resource: config.resource,
      }),
    });
    if (!response.ok) {
      const error = await response.text();
      throw new Error(`Constants token exchange failed: ${error}`);
    }
    const tokens = await response.json();
    return { ...tokens, _clientId: clientId };
  },

  mapTokens: (tokens) => {
    const claims = readConstantsTokenClaims(tokens?.access_token);
    const ext = (claims.ext && typeof claims.ext === "object" ? claims.ext : {}) as Record<
      string,
      unknown
    >;
    const email = readString(ext.email) || readString(claims.email);
    const orgName =
      readString(ext.org_name) || readString(ext.organization_name) || readString(claims.org_name);
    const accountId = readString(claims.sub);
    return {
      accessToken: tokens?.access_token,
      refreshToken: tokens?.refresh_token,
      expiresIn: tokens?.expires_in,
      email,
      name: orgName || email,
      providerSpecificData: {
        tokenType: tokens?.token_type || "Bearer",
        clientId: tokens?._clientId,
        ...(accountId ? { accountId } : {}),
      },
    };
  },
};
