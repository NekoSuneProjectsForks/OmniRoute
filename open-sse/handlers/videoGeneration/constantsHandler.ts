/**
 * Constants (constants.io) video: text/image-to-video (`create_video`, four upstream
 * models), UGC try-on/review ads (`create_ugc_video`) and burned-in captions
 * (`add_video_captions`). MCP client shared with images, music and speech
 * (../mediaGeneration/constants.ts). The call is recorded through the dispatcher's injected
 * recorder, as the other job-based video providers are.
 */

import {
  CONSTANTS_VIDEO_RATIOS,
  CONSTANTS_VIDEO_RESOLUTIONS,
  CONSTANTS_VIDEO_TOOLS,
} from "../../config/providers/registry/constants/mediaModels.ts";
import {
  CONSTANTS_NO_TOKEN,
  constantsFailure,
  constantsToken,
  filesOfType,
  runConstantsTools,
  toConstantsFileInput,
  type ConstantsSourceReader,
} from "../mediaGeneration/constants.ts";
import { renderhourAspectRatio, renderhourSeconds } from "../mediaGeneration/renderhour.ts";
import { resolveImageSource } from "../imageGeneration.ts";
import type { RecordVideoJobCall, VideoJobResult } from "./job.ts";
import { clampPollTimeoutMs, clampVideoPollIntervalMs } from "../../utils/pollBounds.ts";

type Body = Record<string, unknown>;
type FileInput = string | { fileId: string };

function firstString(body: Body, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = body[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return undefined;
}

function stringList(body: Body, keys: readonly string[]): string[] {
  const list: string[] = [];
  for (const key of keys) {
    const value = body[key];
    if (!Array.isArray(value)) continue;
    for (const item of value) if (typeof item === "string" && item.trim()) list.push(item.trim());
  }
  return [...new Set(list)];
}

const START_FRAME_KEYS = ["image", "image_url", "imageUrl", "start_image", "first_frame"];
const REFERENCE_KEYS = ["reference_images", "referenceImages", "image_urls", "imageUrls"];
const PRODUCT_PHOTO_KEYS = ["product_photos", "productPhoto", "product_photo"];
const VIDEO_KEYS = ["video", "video_url", "videoUrl", "input_video"];

interface Uploader {
  one: (source: string) => Promise<FileInput>;
  many: (sources: string[]) => Promise<FileInput[]>;
}

function makeUploader(
  token: string,
  baseUrl: string,
  readSource: ConstantsSourceReader,
  signal?: AbortSignal | null
): Uploader {
  const one = (source: string) =>
    toConstantsFileInput({ baseUrl, token, source, readSource, signal });
  return {
    one,
    many: async (sources) => {
      const out: FileInput[] = [];
      for (const source of sources) out.push(await one(source));
      return out;
    },
  };
}

/** `create_video` arguments: prompt, length, ratio, resolution, start frame, references. */
async function createVideoArguments(body: Body, upload: Uploader): Promise<Body> {
  const args: Body = { prompt: typeof body.prompt === "string" ? body.prompt : "" };
  const seconds = renderhourSeconds(body);
  if (seconds) args.duration = seconds;
  const explicitRatio = firstString(body, ["aspect_ratio", "aspectRatio"]);
  const ratio =
    explicitRatio === "auto" || explicitRatio === "adaptive"
      ? explicitRatio
      : renderhourAspectRatio(body, CONSTANTS_VIDEO_RATIOS);
  if (ratio) args.aspectRatio = ratio;
  const resolution = firstString(body, ["resolution"]);
  if (resolution && CONSTANTS_VIDEO_RESOLUTIONS.includes(resolution)) args.resolution = resolution;
  const start = firstString(body, START_FRAME_KEYS);
  if (start) args.image = await upload.one(start);
  const references = stringList(body, REFERENCE_KEYS);
  if (references.length > 0) args.referenceImages = await upload.many(references);
  return args;
}

/**
 * `create_ugc_video` arguments. The product comes from `product_url`, else from product
 * photos (`product_photos`, or the start-frame / reference image fields). `prompt` is the
 * creator brief; `user_photo` locks the creator's face, otherwise a curated `avatar` is used.
 */
async function ugcVideoArguments(body: Body, upload: Uploader): Promise<Body> {
  const productUrl = firstString(body, ["product_url", "productUrl"]);
  const photos = [
    ...stringList(body, PRODUCT_PHOTO_KEYS),
    ...(productUrl ? [] : stringList(body, REFERENCE_KEYS)),
  ];
  const start = productUrl ? undefined : firstString(body, START_FRAME_KEYS);
  if (start) photos.unshift(start);
  const productPhotos = [...new Set(photos)].slice(0, 5);
  if (!productUrl && productPhotos.length === 0) {
    throw Object.assign(new Error("ugc-video needs product_url or product photos"), {
      status: 400,
    });
  }
  const userPhoto = firstString(body, ["user_photo", "userPhoto"]);
  const args: Body = {
    creatorSource: userPhoto ? "user_photo" : "character",
    productSource: productUrl ? "url" : "photos",
  };
  if (productUrl) args.productUrl = productUrl;
  else {
    args.productPhoto = await upload.many(productPhotos);
    const notes = firstString(body, ["product_notes", "productNotes"]);
    if (notes) args.productNotes = notes;
  }
  if (userPhoto) args.userPhoto = await upload.one(userPhoto);
  else {
    const avatar = firstString(body, ["avatar"]);
    if (avatar) args.avatar = avatar;
  }
  const brief = firstString(body, ["creator_brief", "creatorBrief", "prompt"]);
  if (brief) args.creatorBrief = brief;
  const captions = body.add_captions ?? body.addCaptions;
  if (typeof captions === "boolean") args.addCaptions = captions;
  return args;
}

/** `add_video_captions` arguments: the source video plus optional style and language. */
async function videoCaptionArguments(body: Body, upload: Uploader): Promise<Body> {
  const video = firstString(body, VIDEO_KEYS);
  if (!video) {
    throw Object.assign(new Error("video-captions needs a video (video or video_url)"), {
      status: 400,
    });
  }
  const args: Body = { video: await upload.one(video) };
  const preset = firstString(body, ["preset", "caption_style", "style"]);
  if (preset) args.preset = preset;
  const language = firstString(body, ["language", "language_code", "languageCode"]);
  if (language) args.languageCode = language;
  const cues = body.include_sound_cues ?? body.includeSoundCues;
  if (typeof cues === "boolean") args.includeSoundCues = cues;
  return args;
}

const ARGUMENT_BUILDERS: Record<string, (body: Body, upload: Uploader) => Promise<Body>> = {
  create_video: createVideoArguments,
  create_ugc_video: ugcVideoArguments,
  add_video_captions: videoCaptionArguments,
};

async function toVideoItems(urls: string[], wantsBase64: boolean) {
  if (!wantsBase64) return urls.map((url) => ({ url, format: "mp4" }));
  const items = [];
  for (const url of urls) {
    const response = await fetch(url);
    if (!response.ok) throw new Error(`Constants file download failed (${response.status})`);
    const b64 = Buffer.from(await response.arrayBuffer()).toString("base64");
    items.push({ b64_json: b64, format: "mp4" });
  }
  return items;
}

function errorStatus(err: unknown): number | null {
  const status = (err as { status?: unknown })?.status;
  return typeof status === "number" ? status : null;
}

async function runVideoJob({
  model,
  providerConfig,
  body,
  credentials,
  log,
  signal,
}): Promise<VideoJobResult> {
  const binding = CONSTANTS_VIDEO_TOOLS[model];
  if (!binding) {
    return { success: false, status: 400, error: `Unknown Constants video model: ${model}` };
  }
  const token = constantsToken(credentials);
  if (!token) return { success: false, status: 401, error: CONSTANTS_NO_TOKEN };
  const baseUrl = providerConfig.baseUrl;
  try {
    const upload = makeUploader(token, baseUrl, resolveImageSource, signal);
    const args = {
      ...(await ARGUMENT_BUILDERS[binding.tool](body, upload)),
      ...binding.fixedArguments,
    };
    if (binding.tool === "create_video" && !args.prompt) {
      return { success: false, status: 400, error: "prompt is required" };
    }
    log?.info?.("VIDEO", `constants/${model} | submitting ${binding.tool}`);
    const result = await runConstantsTools({
      baseUrl,
      token,
      calls: [{ tool: binding.tool, arguments: args }],
      timeoutMs: clampPollTimeoutMs(body.timeout_ms, 900_000),
      pollIntervalMs: clampVideoPollIntervalMs(body.poll_interval_ms, 5000),
      log,
      signal,
    });
    if (result.ok === false) {
      return {
        success: false,
        status: result.status,
        error: result.error,
        ...(result.creditsResetAt ? { creditsResetAt: result.creditsResetAt } : {}),
      };
    }
    const videos = filesOfType(result.runs, "video/");
    if (videos.length === 0) {
      return { success: false, status: 502, error: "Constants finished without a video" };
    }
    const data = await toVideoItems(
      videos.map((file) => file.url),
      body.response_format === "b64_json"
    );
    // Subtitle files (SRT / VTT) that a captions run also produced ride along as links.
    const subtitles = result.runs
      .flatMap((run) => run.files)
      .filter((file) => /^(text\/|application\/x-subrip)/.test(file.mimeType))
      .map((file) => ({ url: file.url, mime_type: file.mimeType }));
    return {
      success: true,
      data: {
        created: Math.floor(Date.now() / 1000),
        data,
        ...(subtitles.length > 0 ? { subtitles } : {}),
      },
    };
  } catch (err) {
    const status = errorStatus(err);
    if (status === 400) {
      return { success: false, status, error: (err as Error).message };
    }
    const failure = constantsFailure(err);
    log?.error?.("VIDEO", `constants error: ${failure.error}`);
    return { success: false, status: failure.status, error: failure.error };
  }
}

export async function handleConstantsVideoGeneration({
  model,
  provider,
  providerConfig,
  body,
  credentials,
  log,
  signal = null,
  recordCall,
}: {
  model: string;
  provider: string;
  providerConfig: { baseUrl: string };
  body: Body;
  credentials: unknown;
  log?: {
    info?: (tag: string, msg: string) => void;
    error?: (tag: string, msg: string) => void;
  } | null;
  signal?: AbortSignal | null;
  /** Usage/call-log recorder injected by the dispatcher; the job is not recorded without it. */
  recordCall?: RecordVideoJobCall;
}): Promise<VideoJobResult> {
  const startTime = Date.now();
  const result = await runVideoJob({ model, providerConfig, body, credentials, log, signal });
  // A recording failure must never turn a finished generation into an error.
  try {
    await recordCall?.({ provider, model, result, durationMs: Date.now() - startTime });
  } catch {
    // ignored: the generation's own result is what the caller needs
  }
  return result;
}
