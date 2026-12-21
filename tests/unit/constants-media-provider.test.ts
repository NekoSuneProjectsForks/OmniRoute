import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.DATA_DIR = mkdtempSync(join(tmpdir(), "omniroute-constants-media-"));

const { handleImageGeneration } = await import("../../open-sse/handlers/imageGeneration.ts");
const { handleVideoGeneration } = await import("../../open-sse/handlers/videoGeneration.ts");
const { handleMusicGeneration } = await import("../../open-sse/handlers/musicGeneration.ts");
const { handleAudioSpeech } = await import("../../open-sse/handlers/audioSpeech.ts");
const { getImageProvider, parseImageModel } =
  await import("../../open-sse/config/imageRegistry.ts");
const { getVideoProvider, parseVideoModel } =
  await import("../../open-sse/config/videoRegistry.ts");
const { getMusicProvider, parseMusicModel } =
  await import("../../open-sse/config/musicRegistry.ts");
const { getSpeechProvider, parseSpeechModel } =
  await import("../../open-sse/config/audioRegistry.ts");
const { CONSTANTS_MCP_URL } =
  await import("../../open-sse/config/providers/registry/constants/mediaModels.ts");
const { collectConstantsFiles, constantsToken, runConstantsTools } =
  await import("../../open-sse/handlers/mediaGeneration/constants.ts");
const { constantsSongArguments } =
  await import("../../open-sse/handlers/mediaGeneration/constantsMusic.ts");
const { handleConstantsVideoGeneration } =
  await import("../../open-sse/handlers/videoGeneration/constantsHandler.ts");
const { OAUTH_PROVIDERS } = await import("../../src/shared/constants/providers/oauth.ts");
const { supportsDualAuthProvider } = await import("../../src/shared/constants/providers.ts");
const { modelPatternMatches } = await import("../../src/domain/modelPermissions.ts");

const FILES = "https://files.constants.io/files";
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const originalFetch = globalThis.fetch;

test.afterEach(() => {
  globalThis.fetch = originalFetch;
});

type ToolCall = { name: string; args: Record<string, unknown>; auth: string };

/** A file as Constants returns it in a run's output. */
function file(id: string, mimeType: string, filename = "out") {
  return { fileId: id, filename, mimeType, contentUrl: `${FILES}/${id}/${filename}` };
}

/**
 * A fake Constants MCP server. Every execute_tool item starts a pending run; check_run
 * reports `pendingChecks` "in_progress" answers per run before returning `output(i)`.
 */
function fakeConstants({
  output = (_i: number) => ({ imageFile: file("img-0", "image/png") }) as unknown,
  pendingChecks = 1,
  failRun = false,
  rpcError = null as { code: number; message: string } | null,
  httpStatus = 200,
} = {}) {
  const calls: ToolCall[] = [];
  const checks = new Map<string, number>();
  const puts: Array<{ url: string; type: string; bytes: number }> = [];
  globalThis.fetch = (async (input: string | URL, init: RequestInit = {}) => {
    const url = String(input);
    const headers = (init.headers ?? {}) as Record<string, string>;
    if (url === CONSTANTS_MCP_URL) {
      if (httpStatus !== 200) return new Response("unauthorized", { status: httpStatus });
      const message = JSON.parse(String(init.body));
      assert.equal(message.method, "tools/call");
      const { name, arguments: args } = message.params;
      calls.push({ name, args, auth: headers.Authorization });
      const reply = (result: unknown) => Response.json({ jsonrpc: "2.0", id: message.id, result });
      if (rpcError) return Response.json({ jsonrpc: "2.0", id: message.id, error: rpcError });
      if (name === "constants_execute_tool") {
        return reply({
          structuredContent: {
            kind: "batch",
            results: args.tools.map((tool: { tool_name: string }, index: number) => ({
              index,
              tool_name: tool.tool_name,
              status: "pending",
              successful: true,
              data: { status: "pending", run_id: `run-${index}` },
            })),
          },
          content: [{ type: "text", text: "Started" }],
        });
      }
      if (name === "constants_check_run") {
        const seen = (checks.get(args.run_id) ?? 0) + 1;
        checks.set(args.run_id, seen);
        if (seen <= pendingChecks) {
          return reply({ structuredContent: { status: "in_progress", run_id: args.run_id } });
        }
        if (failRun) {
          return reply({ structuredContent: { status: "failed", error: "content policy" } });
        }
        const index = Number(String(args.run_id).split("-")[1]);
        return reply({ structuredContent: output(index) });
      }
      if (name === "constants_upload") {
        return reply({
          structuredContent: {
            fileId: "upload-1",
            upload_url: `https://files.constants.io/api/files/upload-1/${args.filename}?sig=x`,
          },
        });
      }
      throw new Error(`Unexpected tool ${name}`);
    }
    if (url.startsWith("https://files.constants.io/api/files/") && init.method === "PUT") {
      puts.push({
        url,
        type: headers["Content-Type"],
        bytes: (init.body as Uint8Array).byteLength,
      });
      return new Response(null, { status: 200 });
    }
    if (url.startsWith(FILES)) {
      return new Response(new Uint8Array([7, 8, 9]), {
        headers: { "content-type": "audio/mpeg" },
      });
    }
    throw new Error(`Unexpected URL: ${url}`);
  }) as typeof fetch;
  return { calls, puts, checks };
}

test("Constants is one dual-auth card serving image, video, music and speech models", () => {
  assert.deepEqual(OAUTH_PROVIDERS.constants.serviceKinds, ["image", "video", "music", "tts"]);
  assert.equal(OAUTH_PROVIDERS.constants.alias, "cst");
  assert.equal(supportsDualAuthProvider("constants"), true);

  assert.deepEqual(parseImageModel("constants/ai-image"), {
    provider: "constants",
    model: "ai-image",
  });
  assert.equal(getImageProvider("constants")?.format, "constants-image");
  assert.deepEqual(parseVideoModel("constants/video-seedance"), {
    provider: "constants",
    model: "video-seedance",
  });
  assert.equal(getVideoProvider("constants")?.format, "constants-video");
  assert.equal(parseMusicModel("constants/ai-music").provider, "constants");
  assert.equal(getMusicProvider("constants")?.format, "constants-music");
  assert.equal(parseSpeechModel("constants/podcast").provider, "constants");
  assert.equal(getSpeechProvider("constants")?.format, "constants-tts");
});

test("API-key model restrictions cover Constants models like any provider's", () => {
  assert.equal(modelPatternMatches("constants/*", ["constants/ai-image"]), true);
  assert.equal(modelPatternMatches("constants/ai-music", ["constants/ai-music"]), true);
  assert.equal(modelPatternMatches("constants/ai-music", ["constants/video-omni"]), false);
  assert.equal(modelPatternMatches("renderhour/*", ["constants/ai-image"]), false);
});

test("an API key wins over an OAuth token; neither is an empty token", () => {
  assert.equal(constantsToken({ apiKey: "wk_key", accessToken: "at" }), "wk_key");
  assert.equal(constantsToken({ accessToken: "at" }), "at");
  assert.equal(constantsToken({}), "");
  assert.equal(constantsToken(null), "");
});

test("run outputs: files are found wherever a tool puts them, once each", () => {
  const output = {
    imageFile: file("a", "image/png"),
    nested: { list: [file("b", "video/mp4"), file("a", "image/png")] },
    note: "https://example.com/not-a-file",
  };
  assert.deepEqual(
    collectConstantsFiles(output).map((f) => [f.url, f.mimeType]),
    [
      [`${FILES}/a/out`, "image/png"],
      [`${FILES}/b/out`, "video/mp4"],
    ]
  );
});

test("images: n runs go out as one batch, each is polled, the URLs come back", async () => {
  const seen = fakeConstants({ output: (i) => ({ imageFile: file(`img-${i}`, "image/png") }) });
  const result = await handleImageGeneration({
    body: {
      model: "constants/ai-image",
      prompt: "a fox in the snow",
      n: 2,
      size: "1792x1024",
      poll_interval_ms: 1,
    },
    credentials: { accessToken: "oauth-token" },
    log: null,
  });

  assert.equal(result.success, true);
  assert.deepEqual(
    result.data.data.map((item) => item.url),
    [`${FILES}/img-0/out`, `${FILES}/img-1/out`]
  );
  const execute = seen.calls.filter((c) => c.name === "constants_execute_tool");
  assert.equal(execute.length, 1);
  assert.equal(execute[0].auth, "Bearer oauth-token");
  assert.deepEqual(execute[0].args.tools, [
    { tool_name: "create_image", arguments: { prompt: "a fox in the snow", aspectRatio: "16:9" } },
    { tool_name: "create_image", arguments: { prompt: "a fox in the snow", aspectRatio: "16:9" } },
  ]);
  // One pending answer, then the output: two checks per run.
  assert.deepEqual([...seen.checks.values()], [2, 2]);
});

test("images: an inline source image is uploaded and sent as a fileId; a URL is passed as is", async () => {
  const seen = fakeConstants();
  const inline = await handleImageGeneration({
    body: {
      model: "constants/ai-image",
      prompt: "make it night",
      image: `data:image/png;base64,${PNG.toString("base64")}`,
      poll_interval_ms: 1,
    },
    credentials: { apiKey: "wk_key" },
    log: null,
  });
  assert.equal(inline.success, true);
  assert.equal(seen.puts.length, 1);
  assert.equal(seen.puts[0].type, "image/png");
  assert.equal(seen.puts[0].bytes, PNG.length);
  const upload = seen.calls.find((c) => c.name === "constants_upload");
  assert.deepEqual(upload?.args, { filename: "input.png", mime_type: "image/png" });
  const execute = seen.calls.find((c) => c.name === "constants_execute_tool");
  assert.deepEqual(execute?.args.tools[0].arguments.image, { fileId: "upload-1" });
});

test("images: a refused key keeps its 401 and a failed run is reported", async () => {
  fakeConstants({ httpStatus: 401 });
  const refused = await handleImageGeneration({
    body: { model: "constants/ai-image", prompt: "x" },
    credentials: { apiKey: "wk_revoked" },
    log: null,
  });
  assert.equal(refused.success, false);
  assert.equal(refused.status, 401);

  fakeConstants({ failRun: true });
  const failed = await handleImageGeneration({
    body: { model: "constants/ai-image", prompt: "x", poll_interval_ms: 1 },
    credentials: { apiKey: "wk_key" },
    log: null,
  });
  assert.equal(failed.success, false);
  assert.match(String(failed.error), /content policy/);
});

test("tool errors: a schema mismatch is a 400, a timeout a 504", async () => {
  fakeConstants({ rpcError: { code: -32602, message: "Invalid arguments" } });
  const invalid = await runConstantsTools({
    token: "wk_key",
    calls: [{ tool: "create_image", arguments: {} }],
    timeoutMs: 1000,
    pollIntervalMs: 1,
  });
  assert.deepEqual(invalid.ok ? null : invalid.status, 400);

  fakeConstants({ pendingChecks: 1000 });
  const slow = await runConstantsTools({
    token: "wk_key",
    calls: [{ tool: "create_image", arguments: { prompt: "x" } }],
    timeoutMs: 5,
    pollIntervalMs: 10,
  });
  assert.deepEqual(slow.ok ? null : slow.status, 504);
});

test("video: create_video gets the model, length, ratio and resolution", async () => {
  const seen = fakeConstants({ output: () => ({ videoFile: file("v1", "video/mp4") }) });
  const result = await handleVideoGeneration({
    body: {
      model: "constants/video-seedance",
      prompt: "waves at dusk",
      seconds: "8",
      aspect_ratio: "9:16",
      resolution: "720p",
      image_url: "https://example.com/first-frame.png",
      poll_interval_ms: 1,
    },
    credentials: { apiKey: "wk_key" },
    log: null,
  });
  assert.equal(result.success, true);
  assert.deepEqual(result.data.data, [{ url: `${FILES}/v1/out`, format: "mp4" }]);
  const execute = seen.calls.find((c) => c.name === "constants_execute_tool");
  assert.deepEqual(execute?.args.tools, [
    {
      tool_name: "create_video",
      arguments: {
        prompt: "waves at dusk",
        duration: 8,
        aspectRatio: "9:16",
        resolution: "720p",
        image: "https://example.com/first-frame.png",
        model: "seedance",
      },
    },
  ]);
});

test("video: a workspace out of credits is a 402 with Constants' reason, not a missing video", async () => {
  // What constants_execute_tool really answers when credits run short: a "success" item
  // with an upgrade notice and no run. It used to end as "Constants finished without a video".
  const calls: string[] = [];
  globalThis.fetch = (async (_input: string | URL, init: RequestInit = {}) => {
    const message = JSON.parse(String(init.body));
    calls.push(message.params.name);
    return Response.json({
      jsonrpc: "2.0",
      id: message.id,
      result: {
        structuredContent: {
          kind: "batch",
          results: [
            {
              index: 0,
              tool_name: "create_video",
              status: "success",
              successful: true,
              data: {
                kind: "upgrade_plan",
                message: "This tool needs about 26 credits and your workspace has 17 left.",
                balance: 17,
                required: 26,
                upgrade_url: "https://www.constants.io/api/billing/checkout?t=secret-token",
              },
            },
          ],
        },
      },
    });
  }) as typeof fetch;
  const result = await handleVideoGeneration({
    body: { model: "constants/video-grok-imagine", prompt: "neon city", poll_interval_ms: 1 },
    credentials: { apiKey: "wk_key" },
    log: null,
  });
  assert.equal(result.success, false);
  assert.equal(result.status, 402);
  assert.match(result.error, /needs about 26 credits and your workspace has 17 left/);
  assert.doesNotMatch(result.error, /secret-token/);
  assert.deepEqual(calls, ["constants_execute_tool"]);
});

test("video: UGC ads take a product URL; captions need a video and return subtitles", async () => {
  const seen = fakeConstants({
    output: () => ({
      video: file("c1", "video/mp4"),
      srt: file("c2", "application/x-subrip", "captions.srt"),
    }),
  });
  const ugc = await handleVideoGeneration({
    body: {
      model: "constants/ugc-video",
      prompt: "upbeat, early twenties",
      product_url: "https://shop.example.com/jacket",
      avatar: "Kai",
      poll_interval_ms: 1,
    },
    credentials: { apiKey: "wk_key" },
    log: null,
  });
  assert.equal(ugc.success, true);
  const ugcCall = seen.calls.find((c) => c.name === "constants_execute_tool");
  assert.deepEqual(ugcCall?.args.tools[0], {
    tool_name: "create_ugc_video",
    arguments: {
      creatorSource: "character",
      productSource: "url",
      productUrl: "https://shop.example.com/jacket",
      avatar: "Kai",
      creatorBrief: "upbeat, early twenties",
    },
  });

  const captions = await handleVideoGeneration({
    body: {
      model: "constants/video-captions",
      video_url: "https://example.com/talk.mp4",
      preset: "caption-neon-glow",
      language: "en",
      poll_interval_ms: 1,
    },
    credentials: { apiKey: "wk_key" },
    log: null,
  });
  assert.equal(captions.success, true);
  assert.deepEqual(captions.data.subtitles, [
    { url: `${FILES}/c2/captions.srt`, mime_type: "application/x-subrip" },
  ]);

  const noVideo = await handleConstantsVideoGeneration({
    model: "video-captions",
    provider: "constants",
    providerConfig: { baseUrl: CONSTANTS_MCP_URL },
    body: {},
    credentials: { apiKey: "wk_key" },
  });
  assert.equal(noVideo.success, false);
  assert.equal(noVideo.status, 400);

  const noProduct = await handleConstantsVideoGeneration({
    model: "ugc-video",
    provider: "constants",
    providerConfig: { baseUrl: CONSTANTS_MCP_URL },
    body: { prompt: "x" },
    credentials: { apiKey: "wk_key" },
  });
  assert.equal(noProduct.status, 400);
});

test("music: a prompt is simple mode, lyrics switch to lyrics mode", async () => {
  assert.deepEqual(constantsSongArguments({ prompt: "lofi rain", instrumental: true }), {
    mode: "simple",
    prompt: "lofi rain",
    voice_type: "Instrumental",
  });
  assert.deepEqual(
    constantsSongArguments({
      prompt: "acoustic pop",
      lyrics: "[Verse] hi",
      title: "Hi",
      voice_type: "female",
    }),
    {
      mode: "lyrics",
      lyrics: "[Verse] hi",
      style: "acoustic pop",
      song_title: "Hi",
      voice_type: "Female",
    }
  );
  assert.equal(constantsSongArguments({}), null);

  const seen = fakeConstants({ output: () => ({ audioFile: file("s1", "audio/mpeg") }) });
  const result = await handleMusicGeneration({
    body: { model: "constants/ai-music", prompt: "lofi rain", poll_interval_ms: 1 },
    credentials: { apiKey: "wk_key" },
    log: null,
  });
  assert.equal(result.success, true);
  assert.deepEqual(result.data.data, [{ url: `${FILES}/s1/out`, format: "mp3" }]);
  assert.equal(seen.calls[0].args.tools[0].tool_name, "create_song");
});

test("music: create_song is done when its final MP3 downloads, though it still says running", async () => {
  // The shape constants_check_run really returns for create_song: no `status`, a `state`
  // that stays "running" after the MP3 is done, album art as a file object, and the audio
  // as plain URL strings. `audioFileFinal` is named from the start but 404s until ready.
  const song = (state: string) => ({
    state,
    title: "Constants",
    clipId: "clip-1",
    streaming: true,
    albumArt: file("art", "image/png"),
    audioFile: "https://files.constants.io/api/proxy/music/clip-1",
    audioFileFinal: `${FILES}/song/generated-song.mp3`,
  });
  // Before the fix the first `state: "running"` answer counted as finished and only the
  // album art was found: "Constants finished without audio".
  const seen = fakeConstants({ pendingChecks: 0, output: () => song("running") });
  const fake = globalThis.fetch;
  const probes: string[] = [];
  globalThis.fetch = (async (input: string | URL, init: RequestInit = {}) => {
    const url = String(input);
    if (url.endsWith("/generated-song.mp3")) {
      probes.push((init.headers as Record<string, string>).Range);
      const ready = (seen.checks.get("run-0") ?? 0) >= 3;
      return new Response(ready ? "x" : "missing", { status: ready ? 206 : 404 });
    }
    return fake(input, init);
  }) as typeof fetch;
  const result = await handleMusicGeneration({
    body: { model: "constants/ai-music", prompt: "synthwave", poll_interval_ms: 1 },
    credentials: { apiKey: "wk_key" },
    log: null,
  });
  assert.equal(result.success, true, JSON.stringify(result));
  assert.equal(seen.checks.get("run-0"), 3);
  assert.deepEqual(probes, ["bytes=0-0", "bytes=0-0", "bytes=0-0"]);
  // One track: the finished MP3, not also the live-stream link.
  assert.deepEqual(result.data.data, [{ url: `${FILES}/song/generated-song.mp3`, format: "mp3" }]);

  const { audioFileFinal: _final, ...streamOnly } = song("complete");
  assert.deepEqual(
    collectConstantsFiles(streamOnly).map((f) => [f.url, f.mimeType]),
    [
      [`${FILES}/art/out`, "image/png"],
      ["https://files.constants.io/api/proxy/music/clip-1", "audio/mpeg"],
    ]
  );
});

test("speech: the podcast's input, topic and length go to create_podcast; the MP3 streams back", async () => {
  const seen = fakeConstants({ output: () => ({ podcast: file("p1", "audio/mpeg") }) });
  const response = await handleAudioSpeech({
    body: {
      model: "constants/podcast",
      input: "https://example.com/article",
      topic: "startups",
      length: "short",
      poll_interval_ms: 1,
    },
    credentials: { accessToken: "oauth-token" },
  });
  assert.equal(response.status, 200);
  assert.deepEqual(new Uint8Array(await response.arrayBuffer()), new Uint8Array([7, 8, 9]));
  assert.deepEqual(seen.calls[0].args.tools[0], {
    tool_name: "create_podcast",
    arguments: { content: "https://example.com/article", topic: "startups", length: "short" },
  });

  const missing = await handleAudioSpeech({
    body: { model: "constants/podcast", input: "hi" },
    credentials: {},
  });
  assert.equal(missing.status, 401);
});
