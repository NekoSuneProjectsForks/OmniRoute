// Constants (constants.io) image generation and editing.
// Family: constants | Provider: constants
//
// Runs the `create_image` tool through the shared MCP client (../../mediaGeneration/
// constants.ts). One image per run; `n` (up to 4) becomes one batch of runs. A source image
// turns the prompt into edit instructions.

import {
  CONSTANTS_IMAGE_RATIOS,
  CONSTANTS_IMAGE_TOOLS,
} from "../../../config/providers/registry/constants/mediaModels.ts";
import {
  CONSTANTS_NO_TOKEN,
  constantsFailure,
  constantsToken,
  filesOfType,
  runConstantsTools,
  toConstantsFileInput,
} from "../../mediaGeneration/constants.ts";
import { renderhourAspectRatio } from "../../mediaGeneration/renderhour.ts";
import {
  extractImageInputs,
  normalizeProviderImagePayload,
  resolveImageSource,
  saveImageErrorResult,
  saveImageSuccessResult,
} from "../../imageGeneration.ts";
import { clampPollIntervalMs, clampPollTimeoutMs } from "../../../utils/pollBounds.ts";

const MAX_IMAGES_PER_REQUEST = 4;

function imageCount(n: unknown): number {
  const count = typeof n === "number" && Number.isFinite(n) ? Math.round(n) : 1;
  return Math.min(Math.max(count, 1), MAX_IMAGES_PER_REQUEST);
}

/** `create_image` arguments for an OpenAI-style image request (no file fields yet). */
export function constantsImageArguments(body: Record<string, unknown>): Record<string, unknown> {
  const args: Record<string, unknown> = {
    prompt: typeof body.prompt === "string" ? body.prompt : "",
  };
  const ratio = renderhourAspectRatio(body, CONSTANTS_IMAGE_RATIOS);
  if (ratio && CONSTANTS_IMAGE_RATIOS.includes(ratio)) args.aspectRatio = ratio;
  return args;
}

export async function handleConstantsImageGeneration({
  model,
  provider,
  providerConfig,
  body,
  credentials,
  log,
  signal = null,
}) {
  const startTime = Date.now();
  const binding = CONSTANTS_IMAGE_TOOLS[model];
  const args = constantsImageArguments(body);
  const count = imageCount(body.n);
  const requestBody = { tool: binding?.tool, count, arguments: args };
  const fail = (status: number, error: string) =>
    saveImageErrorResult({ provider, model, status, startTime, error, requestBody });
  if (!binding) return fail(400, `Unknown Constants image model: ${model}`);
  const token = constantsToken(credentials);
  if (!token) return fail(401, CONSTANTS_NO_TOKEN);
  if (!args.prompt) return fail(400, "prompt is required");

  try {
    const [source] = extractImageInputs(body).imageUrls;
    if (source) {
      args.image = await toConstantsFileInput({
        baseUrl: providerConfig.baseUrl,
        token,
        source,
        readSource: resolveImageSource,
        signal,
      });
    }
    log?.info?.("IMAGE", `${provider}/${model} (constants) | submitting ${count}`);
    const result = await runConstantsTools({
      baseUrl: providerConfig.baseUrl,
      token,
      calls: Array.from({ length: count }, () => ({
        tool: binding.tool,
        arguments: { ...binding.fixedArguments, ...args },
      })),
      timeoutMs: clampPollTimeoutMs(body.timeout_ms, 300_000),
      pollIntervalMs: clampPollIntervalMs(body.poll_interval_ms, 2000),
      log,
      signal,
    });
    if (result.ok === false) return fail(result.status, result.error);
    const files = filesOfType(result.runs, "image/");
    if (files.length === 0) return fail(502, "Constants finished without an image");

    const images = await normalizeProviderImagePayload(
      { images: files.map((file) => ({ url: file.url })) },
      body,
      log,
      "url"
    );
    return saveImageSuccessResult({
      provider,
      model,
      startTime,
      requestBody,
      responseBody: {
        run_ids: result.runs.map((run) => run.runId),
        images_count: images.length,
      },
      images,
    });
  } catch (err) {
    const failure = constantsFailure(err);
    log?.error?.("IMAGE", `${provider} error: ${failure.error}`);
    return fail(failure.status, failure.error);
  }
}
