/**
 * Constants People Search (/v1/people/{search,research,contact}): deny-by-default access,
 * the required credit cap, the REST proxy, and rotation across `cps_…` connections.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { useDecollidedMigrationsDir } from "./helpers/decollidedMigrationsDir.ts";

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-constants-people-"));
process.env.DATA_DIR = TEST_DATA_DIR;
process.env.API_KEY_SECRET = process.env.API_KEY_SECRET || "constants-people-test-secret";
useDecollidedMigrationsDir();

const core = await import("../../src/lib/db/core.ts");
const providersDb = await import("../../src/lib/db/providers.ts");
const apiKeysDb = await import("../../src/lib/db/apiKeys.ts");
const searchRoute = await import("../../src/app/api/v1/people/search/route.ts");
const researchRoute = await import("../../src/app/api/v1/people/research/route.ts");
const contactRoute = await import("../../src/app/api/v1/people/contact/route.ts");
const { keyExplicitlyAllowsPeople } = await import(
  "../../src/app/api/v1/_shared/peopleSearchRoute.ts"
);
const { handlePeopleSearchProxy, CONSTANTS_PEOPLE_BASE_URL } = await import(
  "../../open-sse/handlers/peopleSearch.ts"
);
const { v1PeopleSearchSchema, v1PeopleContactSchema } = await import(
  "../../src/shared/validation/schemas.ts"
);
const { APIKEY_PROVIDERS } = await import("../../src/shared/constants/providers.ts");

const originalFetch = globalThis.fetch;

test.afterEach(() => {
  globalThis.fetch = originalFetch;
});

test.after(async () => {
  core.resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const SECRET_A = "cps_connection_A_secret";
const SECRET_B = "cps_connection_B_secret";
let seeded = false;

async function seedConnections() {
  if (seeded) return;
  seeded = true;
  for (const [name, apiKey] of [
    ["people-A", SECRET_A],
    ["people-B", SECRET_B],
  ]) {
    await providersDb.createProviderConnection({
      provider: "constants-people",
      authType: "apikey",
      name,
      apiKey,
      isActive: true,
      testStatus: "active",
      providerSpecificData: {},
    });
  }
}

let keyCounter = 0;
async function makeKey(allowedModels: string[] | null): Promise<string> {
  keyCounter += 1;
  const key = await apiKeysDb.createApiKey(
    `people-key-${keyCounter}`,
    "machine-people",
    [],
    allowedModels ? { modelAccessMode: "restricted", allowedModels } : {}
  );
  return key.key as string;
}

type Call = { url: string; auth: string; body: unknown };

/** Stubs Constants; `reply(auth)` decides each answer from the bearer secret used. */
function stubPeople(reply: (auth: string) => Response = () => Response.json({ people: [] })) {
  const calls: Call[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const auth = new Headers(init.headers).get("authorization") ?? "";
    calls.push({ url, auth, body: init.body ? JSON.parse(String(init.body)) : null });
    return reply(auth);
  }) as typeof fetch;
  return calls;
}

function post(route: string, bearer: string | null, body: unknown) {
  return new Request(`http://localhost/api/v1/people/${route}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}),
    },
    body: JSON.stringify(body),
  });
}

const SEARCH = { query: "staff ML engineers in Toronto", max_credits: 50, max_results: 5 };

test("People Search is its own API-key provider card", () => {
  const provider = APIKEY_PROVIDERS["constants-people"];
  assert.equal(provider?.id, "constants-people");
  assert.equal(provider?.alias, "cpeople");
});

test("schemas: search needs a credit cap; contact takes 1–10 https profile addresses", () => {
  assert.equal(v1PeopleSearchSchema.safeParse(SEARCH).success, true);
  assert.equal(v1PeopleSearchSchema.safeParse({ query: "x" }).success, false);
  assert.equal(v1PeopleSearchSchema.safeParse({ ...SEARCH, max_credits: 0 }).success, false);
  assert.equal(v1PeopleSearchSchema.safeParse({ ...SEARCH, extra: 1 }).success, false);
  assert.equal(
    v1PeopleContactSchema.safeParse({ profile_urls: ["https://www.linkedin.com/in/someone"] })
      .success,
    true
  );
  assert.equal(v1PeopleContactSchema.safeParse({ profile_urls: [] }).success, false);
  assert.equal(
    v1PeopleContactSchema.safeParse({ profile_urls: ["http://www.linkedin.com/in/x"] }).success,
    false
  );
  assert.equal(
    v1PeopleContactSchema.safeParse({
      profile_urls: Array.from({ length: 11 }, (_, i) => `https://linkedin.com/in/p${i}`),
    }).success,
    false
  );
});

test("only a key that names the operation (or constants-people/*) qualifies", () => {
  assert.equal(keyExplicitlyAllowsPeople({ allowedModels: ["constants-people/search"] }, "search"), true);
  assert.equal(keyExplicitlyAllowsPeople({ allowedModels: ["constants-people/*"] }, "contact"), true);
  assert.equal(keyExplicitlyAllowsPeople({ allowedModels: ["cpeople/research"] }, "research"), true);
  assert.equal(keyExplicitlyAllowsPeople({ allowedModels: ["constants-people/search"] }, "contact"), false);
  assert.equal(keyExplicitlyAllowsPeople({ allowedModels: ["*"] }, "search"), false);
  assert.equal(keyExplicitlyAllowsPeople({ allowedModels: ["constants/*"] }, "search"), false);
  assert.equal(keyExplicitlyAllowsPeople({ allowedModels: [] }, "search"), false);
  assert.equal(keyExplicitlyAllowsPeople(null, "search"), false);
});

test("proxy: forwards the key, passes results and credits through, sanitizes errors", async () => {
  const calls = stubPeople(() =>
    Response.json(
      { people: [{ id: "p1", name: "A. Person" }], usage: { credits: 12, credits_remaining: 88 } },
      { headers: { "x-credits-remaining": "88" } }
    )
  );
  const ok = await handlePeopleSearchProxy({
    operation: "search",
    body: SEARCH,
    credentials: { apiKey: SECRET_A },
  });
  assert.equal(ok.response.status, 200);
  assert.equal(ok.response.headers.get("x-credits-remaining"), "88");
  assert.deepEqual((await ok.response.json()).people, [{ id: "p1", name: "A. Person" }]);
  assert.equal(calls[0].url, `${CONSTANTS_PEOPLE_BASE_URL}/v1/people/search`);
  assert.equal(calls[0].auth, `Bearer ${SECRET_A}`);
  assert.deepEqual(calls[0].body, SEARCH);

  stubPeople(() =>
    Response.json({ error: { message: "has fewer than the 7 credits a search starts with" } }, {
      status: 402,
    })
  );
  const broke = await handlePeopleSearchProxy({
    operation: "search",
    body: SEARCH,
    credentials: { apiKey: SECRET_A },
  });
  assert.equal(broke.response.status, 402);
  assert.equal(broke.upstreamStatus, 402);
  const errorBody = JSON.stringify(await broke.response.json());
  assert.match(errorBody, /7 credits/);
  assert.doesNotMatch(errorBody, /cps_/);

  const noKey = await handlePeopleSearchProxy({ operation: "contact", body: {}, credentials: {} });
  assert.equal(noKey.response.status, 401);
});

test("routes: a key without an explicit grant never reaches Constants", async () => {
  await seedConnections();
  const allModels = await makeKey(null);
  const searchOnly = await makeKey(["constants-people/search"]);
  const calls = stubPeople();

  const unrestricted = await searchRoute.POST(post("search", allModels, SEARCH));
  assert.equal(unrestricted.status, 403);
  const noKey = await searchRoute.POST(post("search", null, SEARCH));
  assert.ok(noKey.status === 401 || noKey.status === 403, `no key gave ${noKey.status}`);
  const wrongOperation = await contactRoute.POST(
    post("contact", searchOnly, { profile_urls: ["https://www.linkedin.com/in/someone"] })
  );
  assert.ok(wrongOperation.status >= 400 && wrongOperation.status < 500);
  const uncapped = await searchRoute.POST(post("search", searchOnly, { query: "x" }));
  assert.equal(uncapped.status, 400);

  assert.deepEqual(calls, []);
});

test("routes: an explicitly allowed key runs the operation on a cps_ connection", async () => {
  await seedConnections();
  const wildcard = await makeKey(["constants-people/*"]);
  const calls = stubPeople(() => Response.json({ person: { name: "A. Person" } }));
  const response = await researchRoute.POST(
    post("research", wildcard, { profile_url: "https://www.linkedin.com/in/someone" })
  );
  assert.equal(response.status, 200);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, `${CONSTANTS_PEOPLE_BASE_URL}/v1/people/research`);
  assert.ok([`Bearer ${SECRET_A}`, `Bearer ${SECRET_B}`].includes(calls[0].auth));
});

// Last: it cools one connection down.
test("routes: an account out of credits hands the request to the next account", async () => {
  await seedConnections();
  const key = await makeKey(["constants-people/search"]);
  let first: string | null = null;
  const calls = stubPeople((auth) => {
    first ??= auth;
    return auth === first
      ? Response.json({ error: { message: "out of credits" } }, { status: 402 })
      : Response.json({ people: [], usage: { credits: 9 } });
  });
  const response = await searchRoute.POST(post("search", key, SEARCH));
  assert.equal(response.status, 200);
  assert.equal(calls.length, 2);
  assert.notEqual(calls[0].auth, calls[1].auth);
});
