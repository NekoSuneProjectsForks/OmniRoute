/**
 * Speaches (self-hosted Piper / Kokoro TTS + Whisper): registry entries, the per-connection
 * server address for /v1/audio/speech and /v1/audio/transcriptions, and the dashboard
 * model manager (/api/speaches/models) with its custom-model mirror.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { useDecollidedMigrationsDir } from "./helpers/decollidedMigrationsDir.ts";

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-speaches-"));
process.env.DATA_DIR = TEST_DATA_DIR;
process.env.API_KEY_SECRET = process.env.API_KEY_SECRET || "speaches-test-secret";
useDecollidedMigrationsDir();

const core = await import("../../src/lib/db/core.ts");
const providersDb = await import("../../src/lib/db/providers.ts");
const modelsDb = await import("../../src/lib/db/models.ts");
const registry = await import("../../open-sse/config/audioRegistry.ts");
const { handleAudioSpeech } = await import("../../open-sse/handlers/audioSpeech.ts");
const { handleAudioTranscription } = await import("../../open-sse/handlers/audioTranscription.ts");
const speechRoute = await import("../../src/app/api/v1/audio/speech/route.ts");
const translationRoute = await import("../../src/app/api/v1/audio/translations/route.ts");
const modelsRoute = await import("../../src/app/api/speaches/models/route.ts");
const { LOCAL_PROVIDERS } = await import("../../src/shared/constants/providers/local.ts");
const { speachesModelIdSchema, speachesModelTranslates } =
  await import("../../src/lib/speaches/client.ts");

const originalFetch = globalThis.fetch;

test.afterEach(() => {
  globalThis.fetch = originalFetch;
});

test.after(async () => {
  core.resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const PIPER = "speaches-ai/piper-en_US-amy-medium";
const WHISPER = "Systran/faster-whisper-small";
const SERVER = "http://speaches:8000";

type Call = { url: string; method: string; body: unknown };

function urlOf(input: RequestInfo | URL): string {
  return typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
}

test("Speaches is a local TTS + transcription provider with a configurable address", () => {
  const card = (LOCAL_PROVIDERS as Record<string, { serviceKinds: string[]; localDefault: string }>)
    .speaches;
  assert.deepEqual(card.serviceKinds, ["tts", "stt"]);
  assert.equal(card.localDefault, "http://localhost:8000");

  // Any model id after the prefix routes to Speaches, slashes included.
  assert.deepEqual(registry.parseSpeechModel(`speaches/${PIPER}`), {
    provider: "speaches",
    model: PIPER,
  });
  assert.deepEqual(registry.parseTranscriptionModel(`speaches/${WHISPER}`), {
    provider: "speaches",
    model: WHISPER,
  });
});

test("the connection's base URL replaces the localhost default; /v1 is tolerated", () => {
  const speech = registry.getSpeechProvider("speaches")!;
  const stt = registry.getTranscriptionProvider("speaches")!;
  const creds = (baseUrl: unknown) => ({ providerSpecificData: { baseUrl } });

  assert.equal(
    registry.withConnectionBaseUrl(speech, null).baseUrl,
    "http://localhost:8000/v1/audio/speech"
  );
  assert.equal(
    registry.withConnectionBaseUrl(speech, creds(`${SERVER}/`)).baseUrl,
    `${SERVER}/v1/audio/speech`
  );
  assert.equal(
    registry.withConnectionBaseUrl(stt, creds(`${SERVER}/v1`)).baseUrl,
    `${SERVER}/v1/audio/transcriptions`
  );
  // Not a URL: the default stays.
  assert.equal(registry.withConnectionBaseUrl(speech, creds("speaches")).baseUrl, speech.baseUrl);
  // Other local providers keep their fixed address.
  const qwen = registry.getSpeechProvider("qwen")!;
  assert.equal(registry.withConnectionBaseUrl(qwen, creds(SERVER)), qwen);
});

test("speech: posts to the connection's server with the model id and Kokoro's default voice", async () => {
  const calls: Call[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    calls.push({
      url: urlOf(input),
      method: init.method ?? "GET",
      body: JSON.parse(String(init.body)),
    });
    return new Response(new Uint8Array([1, 2, 3]), { headers: { "content-type": "audio/mpeg" } });
  }) as typeof fetch;

  const response = await handleAudioSpeech({
    body: { model: `speaches/${PIPER}`, input: "hello there" },
    credentials: { providerSpecificData: { baseUrl: SERVER } },
  });
  assert.equal(response.status, 200);
  assert.equal(calls[0].url, `${SERVER}/v1/audio/speech`);
  const sent = calls[0].body as Record<string, unknown>;
  assert.equal(sent.model, PIPER);
  assert.equal(sent.input, "hello there");
  assert.equal(sent.voice, "af_heart");
});

test("transcription: posts the audio file to the connection's server", async () => {
  const urls: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    urls.push(urlOf(input));
    return Response.json({ text: "hello there" });
  }) as typeof fetch;

  const formData = new FormData();
  formData.append("model", `speaches/${WHISPER}`);
  formData.append(
    "file",
    new File([new Uint8Array([1, 2, 3, 4])], "clip.wav", { type: "audio/wav" })
  );
  const response = await handleAudioTranscription({
    formData,
    credentials: { providerSpecificData: { baseUrl: SERVER } },
  });
  assert.equal(response.status, 200);
  assert.deepEqual(urls, [`${SERVER}/v1/audio/transcriptions`]);
  assert.equal(((await response.json()) as { text: string }).text, "hello there");
});

let connectionSeeded = false;
async function seedConnection() {
  if (connectionSeeded) return;
  connectionSeeded = true;
  await providersDb.createProviderConnection({
    provider: "speaches",
    authType: "apikey",
    name: "speaches-docker",
    apiKey: "",
    isActive: true,
    testStatus: "active",
    providerSpecificData: { baseUrl: SERVER },
  });
}

test("route: /v1/audio/speech sends a Speaches model to the address on its connection", async () => {
  await seedConnection();
  const urls: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    urls.push(urlOf(input));
    return new Response(new Uint8Array([1, 2, 3]), { headers: { "content-type": "audio/mpeg" } });
  }) as typeof fetch;

  const response = await speechRoute.POST(
    new Request("http://localhost/api/v1/audio/speech", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: `speaches/${PIPER}`, input: "hi", voice: "amy" }),
    })
  );
  assert.equal(response.status, 200, await response.clone().text());
  assert.ok(urls.includes(`${SERVER}/v1/audio/speech`), JSON.stringify(urls));
});

test("route: /v1/audio/translations sends a Speaches model to the address on its connection", async () => {
  await seedConnection();
  const urls: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    urls.push(urlOf(input));
    return Response.json({ text: "hello there" });
  }) as typeof fetch;

  const formData = new FormData();
  formData.append("model", `speaches/${WHISPER}`);
  formData.append(
    "file",
    new File([new Uint8Array([1, 2, 3, 4])], "clip.wav", { type: "audio/wav" })
  );
  const response = await translationRoute.POST(
    new Request("http://localhost/api/v1/audio/translations", { method: "POST", body: formData })
  );
  assert.equal(response.status, 200, await response.clone().text());
  assert.deepEqual(urls, [`${SERVER}/v1/audio/translations`]);
});

test("only multilingual Whisper models are offered for translation", () => {
  assert.equal(speachesModelTranslates("Systran/faster-whisper-small"), true);
  assert.equal(speachesModelTranslates("Systran/faster-whisper-medium"), true);
  assert.equal(speachesModelTranslates("Systran/faster-whisper-base.en"), false);
  assert.equal(speachesModelTranslates("Systran/faster-distil-whisper-small.en"), false);
  assert.equal(speachesModelTranslates("deepdml/faster-whisper-large-v3-turbo-ct2"), false);
  assert.equal(speachesModelTranslates("speaches-ai/Kokoro-82M-v1.0-ONNX"), false);
  assert.ok(registry.getTranslationProvider("speaches")?.connectionBaseUrlPath);
});

/** A fake Speaches model API: `installed` is mutable state. */
function stubModelApi(installed: Set<string>) {
  const calls: Call[] = [];
  const VAD = "speaches-ai/silero-vad";
  const model = (id: string) =>
    id === VAD
      ? { id, object: "model", owned_by: "speaches-ai", task: "voice-activity-detection" }
      : id.includes("piper")
        ? {
            id,
            object: "model",
            owned_by: "speaches-ai",
            task: "text-to-speech",
            language: ["en"],
            voices: [{ name: "amy", language: "en" }],
          }
        : {
            id,
            object: "model",
            owned_by: "Systran",
            task: "automatic-speech-recognition",
            language: ["en"],
          };
  // Speaches also keeps non-speech models (voice-activity detection) installed.
  installed.add(VAD);
  globalThis.fetch = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = new URL(urlOf(input));
    const method = init.method ?? "GET";
    calls.push({ url: url.href, method, body: null });
    assert.equal(url.origin, SERVER);
    if (url.pathname === "/v1/models" && method === "GET") {
      return Response.json({ object: "list", data: [...installed].map(model) });
    }
    if (url.pathname === "/v1/registry") {
      const task = url.searchParams.get("task");
      const all = [PIPER, WHISPER, VAD].map(model).filter((m) => m.task === task);
      return Response.json({ object: "list", data: all });
    }
    const id = decodeURIComponent(url.pathname.replace("/v1/models/", ""));
    if (method === "POST") {
      if (installed.has(id)) return new Response(`Model '${id}' already exists`, { status: 201 });
      if (id !== PIPER && id !== WHISPER) {
        return Response.json({ detail: `Model '${id}' not found` }, { status: 404 });
      }
      installed.add(id);
      return new Response(`Model '${id}' downloaded`, { status: 200 });
    }
    if (method === "DELETE") {
      installed.delete(id);
      return Response.json({ detail: `Model '${id}' deleted` });
    }
    throw new Error(`Unexpected ${method} ${url.href}`);
  }) as typeof fetch;
  return calls;
}

function manage(method: string, body?: unknown, query = "") {
  return new Request(`http://localhost/api/speaches/models${query}`, {
    method,
    headers: { "Content-Type": "application/json" },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
}

async function speachesCustomModels() {
  const all = (await modelsDb.getAllCustomModels()) as Record<
    string,
    Array<{ id: string; supportedEndpoints?: string[] }>
  >;
  return (all.speaches ?? []).map((m) => [m.id, m.supportedEndpoints?.[0]]).sort();
}

test("model manager: lists, downloads and deletes on the connection's server, mirroring models", async () => {
  await seedConnection();
  const installed = new Set<string>();
  const calls = stubModelApi(installed);

  const listing = await modelsRoute.GET(manage("GET", undefined, "?available=1"));
  assert.equal(listing.status, 200, await listing.clone().text());
  const data = (await listing.json()) as {
    baseUrl: string;
    installed: unknown[];
    available: Array<{ id: string; task: string; voices: string[] }>;
  };
  assert.equal(data.baseUrl, SERVER);
  assert.deepEqual(data.installed, []);
  // Only speech and transcription models are offered or listed (not voice activity).
  assert.deepEqual(data.available.map((m) => m.id).sort(), [WHISPER, PIPER].sort());
  assert.deepEqual(data.available.find((m) => m.id === PIPER)?.voices, ["amy"]);

  const download = await modelsRoute.POST(manage("POST", { modelId: PIPER }));
  assert.equal(download.status, 200, await download.clone().text());
  assert.ok(
    calls.some(
      (c) =>
        c.method === "POST" && c.url === `${SERVER}/v1/models/speaches-ai/piper-en_US-amy-medium`
    )
  );
  const second = await modelsRoute.POST(manage("POST", { modelId: WHISPER }));
  assert.equal(second.status, 200);
  assert.deepEqual(
    await speachesCustomModels(),
    [
      [WHISPER, "audio-transcriptions"],
      [PIPER, "audio-speech"],
    ].sort()
  );

  const again = await modelsRoute.POST(manage("POST", { modelId: PIPER }));
  assert.equal(((await again.json()) as { alreadyInstalled: boolean }).alreadyInstalled, true);

  const missing = await modelsRoute.POST(manage("POST", { modelId: "nobody/no-such-model" }));
  assert.equal(missing.status, 404);
  assert.match(
    ((await missing.json()) as { error: { message: string } }).error.message,
    /not found/
  );

  const removed = await modelsRoute.DELETE(manage("DELETE", { modelId: PIPER }));
  assert.equal(removed.status, 200);
  assert.deepEqual(await speachesCustomModels(), [[WHISPER, "audio-transcriptions"]]);
});

test("model manager: model ids are validated before anything reaches Speaches", async () => {
  for (const bad of ["../etc", "a/../b", "no-owner", "a/b?x=1", "a/b/c", "http://x/y"]) {
    assert.equal(speachesModelIdSchema.safeParse(bad).success, false, bad);
  }
  assert.equal(speachesModelIdSchema.safeParse(PIPER).success, true);

  let called = false;
  globalThis.fetch = (async () => {
    called = true;
    return new Response("");
  }) as typeof fetch;
  const response = await modelsRoute.POST(manage("POST", { modelId: "../../admin" }));
  assert.equal(response.status, 400);
  const extra = await modelsRoute.POST(manage("POST", { modelId: PIPER, baseUrl: "http://evil" }));
  assert.equal(extra.status, 400);
  assert.equal(called, false);
});
