/**
 * Constants accounts that run out of credits: the music and video routes park the account
 * until Constants refills it (its `reset_at`) and move the request to the next account.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { useDecollidedMigrationsDir } from "./helpers/decollidedMigrationsDir.ts";

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-constants-credits-"));
process.env.DATA_DIR = TEST_DATA_DIR;
process.env.API_KEY_SECRET = process.env.API_KEY_SECRET || "constants-credits-test-secret";
useDecollidedMigrationsDir();

const core = await import("../../src/lib/db/core.ts");
const providersDb = await import("../../src/lib/db/providers.ts");
const apiKeysDb = await import("../../src/lib/db/apiKeys.ts");
const musicRoute = await import("../../src/app/api/v1/music/generations/route.ts");
const videoRoute = await import("../../src/app/api/v1/videos/generations/route.ts");
const { constantsCreditsParkUntil } =
  await import("../../src/app/api/v1/_shared/constantsCredits.ts");
const { CONSTANTS_MCP_URL } =
  await import("../../open-sse/config/providers/registry/constants/mediaModels.ts");

const originalFetch = globalThis.fetch;

test.afterEach(() => {
  globalThis.fetch = originalFetch;
});

test.after(async () => {
  core.resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const HOUR = 60 * 60 * 1000;
const RESET_AT = new Date(Date.now() + 10 * 24 * HOUR).toISOString();
const FILES = "https://files.constants.io/files";
const KEY_A = "wk_account_A";
const KEY_B = "wk_account_B";

test("park time: Constants' reset time, capped at a month; a day when it gives none", () => {
  const now = Date.UTC(2026, 11, 21);
  const refusal = (creditsResetAt?: string) => ({
    success: false,
    status: 402,
    error: "out of credits",
    ...(creditsResetAt ? { creditsResetAt } : {}),
  });
  assert.equal(
    constantsCreditsParkUntil(refusal("2027-01-01T10:51:23.275Z"), now),
    "2027-01-01T10:51:23.275Z"
  );
  assert.equal(
    constantsCreditsParkUntil(refusal("2028-01-01T00:00:00.000Z"), now),
    new Date(now + 35 * 24 * HOUR).toISOString()
  );
  assert.equal(constantsCreditsParkUntil(refusal(), now), new Date(now + 24 * HOUR).toISOString());
  assert.equal(
    constantsCreditsParkUntil(refusal("2020-01-01T00:00:00Z"), now),
    new Date(now + 24 * HOUR).toISOString()
  );
  // Only an out-of-credits refusal parks an account.
  assert.equal(constantsCreditsParkUntil({ success: false, status: 502 }, now), null);
  assert.equal(constantsCreditsParkUntil({ success: true, status: 402 }, now), null);
  assert.equal(constantsCreditsParkUntil(null, now), null);
});

const connectionIds: Record<string, string> = {};
let seeded = false;
async function seedAccounts() {
  if (seeded) return;
  seeded = true;
  for (const [name, apiKey] of [
    ["constants-A", KEY_A],
    ["constants-B", KEY_B],
  ]) {
    const connection = await providersDb.createProviderConnection({
      provider: "constants",
      authType: "apikey",
      name,
      apiKey,
      isActive: true,
      testStatus: "active",
      providerSpecificData: {},
    });
    connectionIds[apiKey] = (connection as { id: string }).id;
  }
}

async function makeKey(): Promise<string> {
  const key = await apiKeysDb.createApiKey("constants-credits-key", "machine-credits", [], {});
  return key.key as string;
}

/**
 * A fake Constants server. Accounts in `broke` get the real out-of-credits answer; the
 * others run the tool and finish on the first check with `output`.
 */
function stubConstants(isBroke: (account: string) => boolean, output: unknown) {
  const executions: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url !== CONSTANTS_MCP_URL) return new Response("x", { status: 200 });
    const auth = (new Headers(init.headers).get("authorization") ?? "").replace("Bearer ", "");
    const message = JSON.parse(String(init.body));
    const reply = (structuredContent: unknown) =>
      Response.json({ jsonrpc: "2.0", id: message.id, result: { structuredContent } });
    if (message.params.name === "constants_execute_tool") {
      executions.push(auth);
      const tool = message.params.arguments.tools[0].tool_name;
      const data = isBroke(auth)
        ? {
            kind: "upgrade_plan",
            message: "This tool needs about 26 credits and your workspace has 17 left.",
            balance: 17,
            required: 26,
            reset_at: RESET_AT,
            upgrade_url: "https://www.constants.io/api/billing/checkout?t=secret-token",
          }
        : { status: "pending", run_id: "run-1" };
      return reply({
        kind: "batch",
        results: [
          {
            index: 0,
            tool_name: tool,
            status: data.kind ? "success" : "pending",
            successful: true,
            data,
          },
        ],
      });
    }
    if (message.params.name === "constants_check_run") return reply(output);
    throw new Error(`Unexpected tool ${message.params.name}`);
  }) as typeof fetch;
  return executions;
}

function post(route: string, bearer: string, body: unknown) {
  return new Request(`http://localhost/api/v1/${route}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${bearer}` },
    body: JSON.stringify(body),
  });
}

async function connection(apiKey: string) {
  return (await providersDb.getProviderConnectionById(connectionIds[apiKey])) as {
    rateLimitedUntil?: string | number | null;
    testStatus?: string;
    lastError?: string;
  };
}

// Order matters from here on: the music test parks account A, the video test then
// runs out on account B.
test("music: an account out of credits is parked until its reset and the next one sings", async () => {
  await seedAccounts();
  const key = await makeKey();
  const song = {
    status: "complete",
    audioFile: { contentUrl: `${FILES}/s1/song.mp3`, mimeType: "audio/mpeg" },
  };
  // Whichever account the picker tries first is the broke one.
  let first: string | null = null;
  const brokeExecutions = stubConstants((account) => (first ??= account) === account, song);

  const response = await musicRoute.POST(
    post("music/generations", key, {
      model: "constants/ai-music",
      prompt: "synthwave",
      poll_interval_ms: 1,
    })
  );
  assert.equal(response.status, 200, await response.clone().text());
  const body = (await response.json()) as { data: Array<{ url: string }> };
  assert.equal(body.data[0].url, `${FILES}/s1/song.mp3`);
  assert.equal(brokeExecutions.length, 2);
  assert.notEqual(brokeExecutions[0], brokeExecutions[1]);

  const parked = await connection(first!);
  assert.equal(new Date(parked.rateLimitedUntil as string).toISOString(), RESET_AT);
  assert.equal(parked.testStatus, "unavailable");
  assert.match(parked.lastError ?? "", /needs about 26 credits/);
  assert.doesNotMatch(parked.lastError ?? "", /secret-token/);

  // The parked account is skipped from now on: the next song goes straight to the other.
  const again = stubConstants(() => false, song);
  const second = await musicRoute.POST(
    post("music/generations", key, {
      model: "constants/ai-music",
      prompt: "lofi",
      poll_interval_ms: 1,
    })
  );
  assert.equal(second.status, 200);
  assert.deepEqual(again, [first === KEY_A ? KEY_B : KEY_A]);
});

test("video: when every account is out of credits, the answer is Constants' 402 reason", async () => {
  await seedAccounts();
  const key = await makeKey();
  const executions = stubConstants(() => true, {});
  const response = await videoRoute.POST(
    post("videos/generations", key, {
      model: "constants/video-grok-imagine",
      prompt: "neon city",
      poll_interval_ms: 1,
    })
  );
  assert.equal(response.status, 402);
  const text = await response.text();
  assert.match(text, /needs about 26 credits and your workspace has 17 left/);
  assert.doesNotMatch(text, /secret-token/);
  // Account A was parked by the music test; only B was tried, and is parked now too.
  assert.equal(executions.length, 1);
  for (const apiKey of [KEY_A, KEY_B]) {
    const parked = await connection(apiKey);
    assert.equal(new Date(parked.rateLimitedUntil as string).toISOString(), RESET_AT);
  }
});
