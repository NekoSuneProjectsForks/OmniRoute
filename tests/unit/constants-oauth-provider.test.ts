import test from "node:test";
import assert from "node:assert/strict";

import { generateAuthData } from "../../src/lib/oauth/providers.ts";
import {
  constants,
  ensureConstantsClient,
  readConstantsTokenClaims,
  resetConstantsClientCache,
} from "../../src/lib/oauth/providers/constants.ts";
import { CONSTANTS_CONFIG } from "../../src/lib/oauth/constants/oauth.ts";
import { OAUTH_ENDPOINTS } from "../../open-sse/config/constants.ts";
import { refreshConstantsToken } from "../../open-sse/services/tokenRefresh/providers/constants.ts";
import { rotationGroupFor } from "../../open-sse/services/refreshSerializer.ts";
import { supportsTokenRefresh } from "../../open-sse/services/tokenRefresh.ts";
import { OAUTH_TEST_CONFIG } from "../../src/app/api/providers/[id]/test/oauthTestConfig.ts";
import { validateConstantsProvider } from "../../src/lib/providers/validation/constants.ts";
import PROVIDERS from "../../src/lib/oauth/providers/index.ts";

const originalFetch = globalThis.fetch;
const REDIRECT = "http://localhost:20128/callback";

test.afterEach(() => {
  globalThis.fetch = originalFetch;
  resetConstantsClientCache();
});

/** A fake registration endpoint that hands out client-1, client-2, … */
function fakeRegistration() {
  const registrations: Array<Record<string, unknown>> = [];
  globalThis.fetch = (async (input: string | URL, init: RequestInit = {}) => {
    assert.equal(String(input), CONSTANTS_CONFIG.registrationUrl);
    const body = JSON.parse(String(init.body));
    registrations.push(body);
    return Response.json({ client_id: `client-${registrations.length}` }, { status: 201 });
  }) as typeof fetch;
  return registrations;
}

test("Constants registers one public client per redirect URI, even under concurrent sign-ins", async () => {
  const registrations = fakeRegistration();
  const [a, b] = await Promise.all([
    ensureConstantsClient(REDIRECT),
    ensureConstantsClient(REDIRECT),
  ]);
  assert.equal(a, "client-1");
  assert.equal(b, "client-1");
  assert.equal(await ensureConstantsClient(REDIRECT), "client-1");
  assert.equal(await ensureConstantsClient("https://omniroute.example.com/callback"), "client-2");
  assert.equal(registrations.length, 2);
  assert.deepEqual(registrations[0], {
    client_name: "OmniRoute",
    redirect_uris: [REDIRECT],
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
    scope: "mcp:read mcp:execute offline_access",
  });
});

test("a failed registration is not cached", async () => {
  let attempts = 0;
  globalThis.fetch = (async () => {
    attempts += 1;
    if (attempts === 1) return new Response("down", { status: 503 });
    return Response.json({ client_id: "client-ok" });
  }) as typeof fetch;
  await assert.rejects(ensureConstantsClient(REDIRECT), /registration failed \(503\)/);
  assert.equal(await ensureConstantsClient(REDIRECT), "client-ok");
});

test("Constants OAuth builds a PKCE request for the registered client, with scope and resource", async () => {
  assert.equal(PROVIDERS.constants, constants);
  // Before registration there is no client to name: no auth URL.
  assert.equal(generateAuthData("constants", REDIRECT).authUrl ?? null, null);

  fakeRegistration();
  await ensureConstantsClient(REDIRECT);
  const authData = generateAuthData("constants", REDIRECT);
  const url = new URL(authData.authUrl);
  assert.equal(url.origin + url.pathname, CONSTANTS_CONFIG.authorizeUrl);
  assert.equal(url.searchParams.get("client_id"), "client-1");
  assert.equal(url.searchParams.get("response_type"), "code");
  assert.equal(url.searchParams.get("redirect_uri"), REDIRECT);
  assert.equal(url.searchParams.get("scope"), "mcp:read mcp:execute offline_access");
  assert.equal(url.searchParams.get("resource"), "https://www.constants.io/api/mcp");
  assert.equal(url.searchParams.get("code_challenge_method"), "S256");
  assert.equal(url.searchParams.get("code_challenge"), authData.codeChallenge);
  assert.equal(url.searchParams.get("state"), authData.state);
});

test("the code exchange uses the registered client and stores its id on the connection", async () => {
  const claims = Buffer.from(
    JSON.stringify({ sub: "user-1", ext: { email: "me@example.com", org_name: "Studio" } })
  ).toString("base64url");
  globalThis.fetch = (async (input: string | URL, init: RequestInit = {}) => {
    const url = String(input);
    if (url === CONSTANTS_CONFIG.registrationUrl) return Response.json({ client_id: "client-x" });
    assert.equal(url, CONSTANTS_CONFIG.tokenUrl);
    const body = init.body as URLSearchParams;
    assert.equal(body.get("grant_type"), "authorization_code");
    assert.equal(body.get("client_id"), "client-x");
    assert.equal(body.get("code"), "the-code");
    assert.equal(body.get("code_verifier"), "verifier");
    assert.equal(body.get("redirect_uri"), REDIRECT);
    assert.equal(body.get("resource"), "https://www.constants.io/api/mcp");
    return Response.json({
      access_token: `h.${claims}.s`,
      refresh_token: "ory_rt_1",
      expires_in: 900,
      token_type: "bearer",
    });
  }) as typeof fetch;

  const tokens = await constants.exchangeToken(CONSTANTS_CONFIG, "the-code", REDIRECT, "verifier");
  const mapped = constants.mapTokens(tokens);
  assert.equal(mapped.accessToken, `h.${claims}.s`);
  assert.equal(mapped.refreshToken, "ory_rt_1");
  assert.equal(mapped.expiresIn, 900);
  assert.equal(mapped.email, "me@example.com");
  assert.equal(mapped.name, "Studio");
  assert.deepEqual(mapped.providerSpecificData, {
    tokenType: "bearer",
    clientId: "client-x",
    accountId: "user-1",
  });
});

test("opaque access tokens carry no claims", () => {
  assert.deepEqual(readConstantsTokenClaims("ory_at_opaque"), {});
  assert.deepEqual(readConstantsTokenClaims("a.!!!.c"), {});
  assert.deepEqual(readConstantsTokenClaims(undefined), {});
});

test("refresh uses the connection's client id and rotates the refresh token", async () => {
  assert.equal(OAUTH_ENDPOINTS.constants.token, CONSTANTS_CONFIG.tokenUrl);
  assert.equal(supportsTokenRefresh("constants"), true);
  assert.equal(rotationGroupFor("constants"), "constants");

  globalThis.fetch = (async (input: string | URL, init: RequestInit = {}) => {
    assert.equal(String(input), CONSTANTS_CONFIG.tokenUrl);
    const body = new URLSearchParams(String(init.body));
    assert.equal(body.get("grant_type"), "refresh_token");
    assert.equal(body.get("refresh_token"), "ory_rt_old");
    assert.equal(body.get("client_id"), "client-x");
    return Response.json({ access_token: "new-at", refresh_token: "ory_rt_new", expires_in: 900 });
  }) as typeof fetch;
  const refreshed = await refreshConstantsToken(
    { refreshToken: "ory_rt_old", providerSpecificData: { clientId: "client-x" } },
    null
  );
  assert.deepEqual(refreshed, {
    accessToken: "new-at",
    refreshToken: "ory_rt_new",
    expiresIn: 900,
  });
});

test("refresh: a refused token or a missing client id needs a new sign-in; a 5xx is retried", async () => {
  assert.deepEqual(
    await refreshConstantsToken({ refreshToken: "rt", providerSpecificData: {} }, null),
    { error: "unrecoverable_refresh_error", code: "no_client_id" }
  );

  globalThis.fetch = (async () =>
    Response.json({ error: "invalid_grant" }, { status: 400 })) as typeof fetch;
  assert.deepEqual(
    await refreshConstantsToken(
      { refreshToken: "rt", providerSpecificData: { clientId: "c" } },
      null
    ),
    { error: "unrecoverable_refresh_error", code: "invalid_grant" }
  );

  globalThis.fetch = (async () => new Response("busy", { status: 503 })) as typeof fetch;
  assert.equal(
    await refreshConstantsToken({ refreshToken: "rt", providerSpecificData: { clientId: "c" } }, null),
    null
  );
});

test("the connection test and API-key check both POST tools/list to the MCP server", async () => {
  const probe = OAUTH_TEST_CONFIG.constants;
  assert.equal(probe.url, "https://www.constants.io/api/mcp");
  assert.equal(probe.method, "POST");
  assert.equal(JSON.parse(String(probe.body)).method, "tools/list");
  assert.equal(probe.refreshable, true);

  const seen: Array<{ url: string; auth: string; method: string }> = [];
  globalThis.fetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const request = input instanceof Request ? input : new Request(String(input), init);
    seen.push({
      url: request.url,
      auth: request.headers.get("authorization") ?? "",
      method: request.method,
    });
    const ok = request.headers.get("authorization") === "Bearer wk_good";
    return ok
      ? Response.json({ jsonrpc: "2.0", id: 1, result: { tools: [] } })
      : new Response("unauthorized", { status: 401 });
  }) as typeof fetch;

  assert.deepEqual(await validateConstantsProvider({ apiKey: "wk_good" }), {
    valid: true,
    error: null,
  });
  assert.deepEqual(await validateConstantsProvider({ apiKey: "wk_bad" }), {
    valid: false,
    error: "Invalid API key",
  });
  assert.equal(seen[0].method, "POST");
  assert.equal(seen[0].url, "https://www.constants.io/api/mcp");
});
