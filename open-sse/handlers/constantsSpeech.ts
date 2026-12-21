/**
 * Constants (constants.io) speech: the `podcast` model runs the `create_podcast` tool, a
 * two-host conversation about the OpenAI `input` (pasted text or a URL to read). The
 * finished MP3 is streamed back. Optional `topic` steers the conversation and `length` is
 * short | default | long. MCP client shared with images, video and music
 * (./mediaGeneration/constants.ts).
 */

import { CONSTANTS_SPEECH_TOOLS } from "../config/providers/registry/constants/mediaModels.ts";
import { audioStreamResponse } from "../utils/audioResponse.ts";
import { errorResponse } from "../utils/error.ts";
import { clampPollIntervalMs, clampPollTimeoutMs } from "../utils/pollBounds.ts";
import {
  CONSTANTS_NO_TOKEN,
  constantsFailure,
  constantsToken,
  filesOfType,
  runConstantsTools,
} from "./mediaGeneration/constants.ts";

const LENGTHS = new Set(["short", "default", "long"]);

/** `create_podcast` arguments for a speech request. */
export function constantsPodcastArguments(body: Record<string, unknown>): Record<string, unknown> {
  const args: Record<string, unknown> = {
    content: typeof body.input === "string" ? body.input.trim() : "",
  };
  if (typeof body.topic === "string" && body.topic.trim()) args.topic = body.topic.trim();
  if (typeof body.length === "string" && LENGTHS.has(body.length)) args.length = body.length;
  return args;
}

export async function handleConstantsSpeech({
  providerConfig,
  body,
  modelId,
  credentials,
  signal = null,
}: {
  providerConfig: { baseUrl: string };
  body: Record<string, unknown>;
  modelId: string;
  credentials: unknown;
  signal?: AbortSignal | null;
}): Promise<Response> {
  const binding = CONSTANTS_SPEECH_TOOLS[modelId];
  if (!binding) return errorResponse(400, `Unknown Constants speech model: ${modelId}`);
  const token = constantsToken(credentials);
  if (!token) return errorResponse(401, CONSTANTS_NO_TOKEN);
  const args = constantsPodcastArguments(body);
  if (!args.content) return errorResponse(400, "input is required");

  try {
    const result = await runConstantsTools({
      baseUrl: providerConfig.baseUrl,
      token,
      calls: [{ tool: binding.tool, arguments: args }],
      // Podcasts take minutes to write and voice.
      timeoutMs: clampPollTimeoutMs(body.timeout_ms, 600_000),
      pollIntervalMs: clampPollIntervalMs(body.poll_interval_ms, 3000),
      signal,
    });
    if (result.ok === false) return errorResponse(result.status, result.error);
    const [audio] = filesOfType(result.runs, "audio/");
    if (!audio) return errorResponse(502, "Constants finished without audio");
    return audioStreamResponse(await fetch(audio.url, { signal: signal ?? undefined }));
  } catch (err) {
    const failure = constantsFailure(err);
    return errorResponse(failure.status, failure.error);
  }
}
