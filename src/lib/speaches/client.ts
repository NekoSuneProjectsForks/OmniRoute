/**
 * Speaches (https://speaches.ai): a self-hosted, OpenAI-compatible speech server, used
 * here for Piper / Kokoro text-to-speech and faster-whisper transcription.
 *
 * Model management goes through its own API, at the base URL of the operator's
 * `speaches` connection (never one taken from a request):
 *
 *   GET    /v1/registry[?task=…]   models it can install (Hugging Face, read live)
 *   GET    /v1/models              installed models
 *   POST   /v1/models/{id}         download; blocks until done (200 new, 201 present)
 *   DELETE /v1/models/{id}         remove
 *
 * Installed models are mirrored into OmniRoute's custom models for provider `speaches`
 * (speech / transcription endpoints), so they appear in /v1/models and the pickers.
 */
import { z } from "zod";

import { getProviderConnections } from "@/lib/db/providers";
import { replaceCustomModels } from "@/lib/db/models";

export const SPEACHES_PROVIDER_ID = "speaches";
export const SPEACHES_DEFAULT_BASE_URL = "http://localhost:8000";

export type SpeachesTask = "text-to-speech" | "automatic-speech-recognition";
const MANAGED_TASKS: ReadonlySet<string> = new Set([
  "text-to-speech",
  "automatic-speech-recognition",
]);

/** A Hugging Face style id: `owner/name`, no traversal, no query characters. */
export const speachesModelIdSchema = z
  .string()
  .trim()
  .min(3)
  .max(200)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9][A-Za-z0-9._-]*$/, "Invalid model id")
  .refine((id) => !id.split("/").some((part) => part === "." || part === ".."), {
    message: "Invalid model id",
  });

const voiceSchema = z
  .object({
    name: z.string().optional(),
    id: z.string().optional(),
    language: z.string().optional(),
  })
  .passthrough();

const modelSchema = z
  .object({
    id: z.string(),
    task: z.string().optional(),
    language: z.array(z.string()).nullable().optional(),
    voices: z.array(voiceSchema).optional(),
  })
  .passthrough();

const listSchema = z.object({ data: z.array(modelSchema) });

export interface SpeachesModel {
  id: string;
  task: SpeachesTask;
  languages: string[];
  voices: string[];
}

export class SpeachesError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function normalizeBaseUrl(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim().replace(/\/+$/, "").replace(/\/v1$/i, "");
  return /^https?:\/\/[^\s/]+/i.test(trimmed) ? trimmed : null;
}

/**
 * The Speaches server to manage: the base URL of the given connection (or of the first
 * active `speaches` connection), else the local default.
 */
export async function resolveSpeachesBaseUrl(connectionId?: string | null): Promise<string> {
  const connections = (await getProviderConnections({ provider: SPEACHES_PROVIDER_ID })) as Array<{
    id?: string;
    isActive?: boolean;
    providerSpecificData?: { baseUrl?: unknown } | null;
  }>;
  const chosen = connectionId
    ? connections.find((c) => c.id === connectionId)
    : (connections.find((c) => c.isActive !== false) ?? connections[0]);
  return normalizeBaseUrl(chosen?.providerSpecificData?.baseUrl) ?? SPEACHES_DEFAULT_BASE_URL;
}

function modelPath(baseUrl: string, modelId: string): string {
  const id = speachesModelIdSchema.parse(modelId);
  return `${baseUrl}/v1/models/${id.split("/").map(encodeURIComponent).join("/")}`;
}

async function call(url: string, init: RequestInit & { timeoutMs: number }): Promise<Response> {
  const { timeoutMs, ...rest } = init;
  try {
    return await fetch(url, { ...rest, signal: AbortSignal.timeout(timeoutMs) });
  } catch (err) {
    const timedOut =
      err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError");
    throw new SpeachesError(
      timedOut ? 504 : 502,
      timedOut ? "Speaches did not answer in time" : "Speaches is not reachable at its base URL"
    );
  }
}

async function detailOf(response: Response): Promise<string> {
  const text = (await response.text().catch(() => "")).slice(0, 300);
  try {
    const parsed = JSON.parse(text) as { detail?: unknown };
    if (typeof parsed.detail === "string") return parsed.detail;
  } catch {
    // plain-text body
  }
  return text || response.statusText || `HTTP ${response.status}`;
}

function toModels(body: unknown): SpeachesModel[] {
  const parsed = listSchema.safeParse(body);
  if (!parsed.success)
    throw new SpeachesError(502, "Speaches answered with an unexpected model list");
  return parsed.data.data
    .filter((model) => MANAGED_TASKS.has(model.task ?? ""))
    .map((model) => ({
      id: model.id,
      task: model.task as SpeachesTask,
      languages: model.language ?? [],
      voices: (model.voices ?? [])
        .map((voice) => voice.name ?? voice.id ?? "")
        .filter((voice): voice is string => voice.length > 0),
    }));
}

async function listFrom(url: string, timeoutMs: number): Promise<SpeachesModel[]> {
  const response = await call(url, { headers: { Accept: "application/json" }, timeoutMs });
  if (!response.ok) {
    throw new SpeachesError(502, `Speaches ${response.status}: ${await detailOf(response)}`);
  }
  return toModels(await response.json().catch(() => null));
}

/** Installed speech and transcription models. */
export function listInstalledSpeachesModels(baseUrl: string): Promise<SpeachesModel[]> {
  return listFrom(`${baseUrl}/v1/models`, 15_000);
}

/** Models Speaches can install (it asks Hugging Face, so allow it some time). */
export async function listAvailableSpeachesModels(baseUrl: string): Promise<SpeachesModel[]> {
  const [speech, transcription] = await Promise.all([
    listFrom(`${baseUrl}/v1/registry?task=text-to-speech`, 60_000),
    listFrom(`${baseUrl}/v1/registry?task=automatic-speech-recognition`, 60_000),
  ]);
  return [...speech, ...transcription];
}

/** Downloads a model; Speaches answers once the files are on disk. */
export async function downloadSpeachesModel(
  baseUrl: string,
  modelId: string
): Promise<{ alreadyInstalled: boolean }> {
  // Large Whisper models are a few GB.
  const response = await call(modelPath(baseUrl, modelId), {
    method: "POST",
    timeoutMs: 30 * 60_000,
  });
  if (response.status === 200 || response.status === 201) {
    await response.body?.cancel().catch(() => {});
    return { alreadyInstalled: response.status === 201 };
  }
  const status = response.status === 404 || response.status === 401 ? response.status : 502;
  throw new SpeachesError(status, `Speaches: ${await detailOf(response)}`);
}

export async function deleteSpeachesModel(baseUrl: string, modelId: string): Promise<void> {
  const response = await call(modelPath(baseUrl, modelId), { method: "DELETE", timeoutMs: 60_000 });
  if (response.ok) {
    await response.body?.cancel().catch(() => {});
    return;
  }
  const status = response.status === 404 ? 404 : 502;
  throw new SpeachesError(status, `Speaches: ${await detailOf(response)}`);
}

/**
 * Whisper translates to English only with a multilingual model: `.en` models know one
 * language, distil models were trained to transcribe, and large-v3-turbo was trained
 * without translation data.
 */
export function speachesModelTranslates(modelId: string): boolean {
  return /whisper/i.test(modelId) && !/\.en$|distil|turbo/i.test(modelId);
}

/** Mirrors the installed models into the `speaches` custom models. */
export async function syncSpeachesCustomModels(installed: SpeachesModel[]): Promise<void> {
  await replaceCustomModels(
    SPEACHES_PROVIDER_ID,
    installed.map((model) => {
      const speech = model.task === "text-to-speech";
      const endpoint = speech ? "audio-speech" : "audio-transcriptions";
      const endpoints =
        !speech && speachesModelTranslates(model.id)
          ? [endpoint, "audio-translations"]
          : [endpoint];
      return {
        id: model.id,
        name: model.id.split("/")[1] ?? model.id,
        source: "speaches",
        apiFormat: endpoint,
        supportedEndpoints: endpoints,
      };
    }),
    { allowEmpty: true }
  );
}
