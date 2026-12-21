/**
 * Constants (constants.io) music generation (format: "constants-music"): the `create_song`
 * tool through the shared MCP client (./constants.ts).
 *
 * `lyrics` selects lyrics mode (the prompt, or `style`, becomes the style tags); otherwise
 * the prompt describes the song and Constants writes the lyrics. `instrumental: true` or
 * `voice_type` (Auto | Male | Female | Instrumental) sets the vocals.
 */

import { saveCallLog } from "@/lib/usageDb";
import { CONSTANTS_MUSIC_TOOLS } from "../../config/providers/registry/constants/mediaModels.ts";
import { clampPollIntervalMs, clampPollTimeoutMs } from "../../utils/pollBounds.ts";
import {
  CONSTANTS_NO_TOKEN,
  constantsToken,
  filesOfType,
  runConstantsTools,
  type ConstantsLog,
} from "./constants.ts";

type Body = Record<string, unknown>;

const VOICE_TYPES = new Set(["Auto", "Male", "Female", "Instrumental"]);

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function voiceType(body: Body): string | undefined {
  if (body.instrumental === true) return "Instrumental";
  const given = text(body.voice_type) ?? text(body.voiceType);
  if (!given) return undefined;
  const normalized = given.charAt(0).toUpperCase() + given.slice(1).toLowerCase();
  return VOICE_TYPES.has(normalized) ? normalized : undefined;
}

/** `create_song` arguments for a music request, or null when it has nothing to make. */
export function constantsSongArguments(body: Body): Body | null {
  const lyrics = text(body.lyrics);
  const prompt = text(body.prompt);
  const voice = voiceType(body);
  if (lyrics) {
    const args: Body = { mode: "lyrics", lyrics };
    const style = text(body.style) ?? prompt;
    if (style) args.style = style;
    const title = text(body.title) ?? text(body.song_title);
    if (title) args.song_title = title;
    if (voice) args.voice_type = voice;
    return args;
  }
  if (!prompt) return null;
  return { mode: "simple", prompt, ...(voice ? { voice_type: voice } : {}) };
}

function formatOf(mimeType: string): string {
  if (mimeType.includes("wav")) return "wav";
  if (mimeType.includes("ogg")) return "ogg";
  if (mimeType.includes("aac") || mimeType.includes("mp4")) return "aac";
  return "mp3";
}

export async function handleConstantsMusicGeneration({
  model,
  provider,
  providerConfig,
  body,
  credentials,
  log,
  signal = null,
}: {
  model: string;
  provider: string;
  providerConfig: { baseUrl: string };
  body: Body;
  credentials: unknown;
  log?: ConstantsLog | null;
  signal?: AbortSignal | null;
}) {
  const startTime = Date.now();
  const logCall = (status: number, extra: Record<string, unknown> = {}) =>
    saveCallLog({
      method: "POST",
      path: "/v1/music/generations",
      status,
      model,
      provider,
      duration: Date.now() - startTime,
      ...extra,
    }).catch(() => {});
  const fail = (status: number, error: string, creditsResetAt?: string) => {
    logCall(status, { error });
    return {
      success: false as const,
      status,
      error,
      ...(creditsResetAt ? { creditsResetAt } : {}),
    };
  };

  const binding = CONSTANTS_MUSIC_TOOLS[model];
  if (!binding) return fail(400, `Unknown Constants music model: ${model}`);
  const token = constantsToken(credentials);
  if (!token) return fail(401, CONSTANTS_NO_TOKEN);
  const args = constantsSongArguments(body);
  if (!args) return fail(400, "prompt or lyrics is required");

  log?.info?.("MUSIC", `${provider}/${model} (constants) | submitting`);
  const result = await runConstantsTools({
    baseUrl: providerConfig.baseUrl,
    token,
    calls: [{ tool: binding.tool, arguments: args }],
    timeoutMs: clampPollTimeoutMs(body.timeout_ms, 600_000),
    pollIntervalMs: clampPollIntervalMs(body.poll_interval_ms, 3000),
    log,
    signal,
  });
  if (result.ok === false) {
    log?.error?.("MUSIC", `${provider} constants error: ${result.error}`);
    return fail(result.status, result.error, result.creditsResetAt);
  }
  const tracks = filesOfType(result.runs, "audio/").map((file) => ({
    url: file.url,
    format: formatOf(file.mimeType),
  }));
  if (tracks.length === 0) return fail(502, "Constants finished without audio");

  logCall(200, { requestBody: { tool: binding.tool, arguments: args } });
  return {
    success: true as const,
    data: { created: Math.floor(Date.now() / 1000), data: tracks },
  };
}
