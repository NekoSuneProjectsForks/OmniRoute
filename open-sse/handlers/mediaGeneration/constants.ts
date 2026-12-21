/**
 * Constants (https://www.constants.io): AI tools behind one MCP server, used here for
 * images, video, music and speech. The image, video, music and speech handlers share this
 * client and read `apiKey || accessToken`: the server takes an API key (`wk_…`) or the
 * OAuth access token of a signed-in account the same way, as `Authorization: Bearer`.
 *
 * The server speaks stateless JSON-RPC over HTTP POST (no `initialize` handshake needed):
 *
 *   tools/call constants_execute_tool { tools: [{ tool_name, arguments }] }
 *        → structuredContent.results[i] = { status: "pending", data: { run_id } }
 *   tools/call constants_check_run { run_id }
 *        → waits server-side up to 30 s; the run's output, or { status: "pending" | … }
 *   tools/call constants_upload { filename, mime_type }
 *        → { fileId, upload_url }, then PUT the bytes to upload_url
 *
 * A finished run's output carries its files as objects with `contentUrl` and `mimeType`
 * (public links that redirect to a signed download), or, for create_song, as bare URL
 * strings (`audioFile`, `audioFileFinal`). Output shapes differ per tool, so the files are
 * collected from wherever they appear in the output. A run reports progress in `status`,
 * or in `state` for create_song.
 */

import { z } from "zod";

import { CONSTANTS_MCP_URL } from "../../config/providers/registry/constants/mediaModels.ts";
import { sanitizeErrorMessage } from "../../utils/error.ts";
import { sleep } from "../../utils/sleep.ts";

interface ConstantsCredentials {
  apiKey?: unknown;
  accessToken?: unknown;
}

export interface ConstantsLog {
  info?: (tag: string, msg: string) => void;
  error?: (tag: string, msg: string) => void;
}

export interface ConstantsFile {
  url: string;
  mimeType: string;
  filename?: string;
}

export interface ConstantsRun {
  runId: string | null;
  output: unknown;
  files: ConstantsFile[];
}

/**
 * A failed call. `creditsResetAt` (ISO time) is set when the workspace ran short of
 * credits: when Constants refills them, the account can be used again.
 */
export interface ConstantsFailure {
  status: number;
  error: string;
  creditsResetAt?: string;
}

export type ConstantsResult =
  { ok: true; runs: ConstantsRun[] } | ({ ok: false } & ConstantsFailure);

export class ConstantsRequestError extends Error {
  readonly status: number;
  readonly creditsResetAt?: string;
  constructor(status: number, message: string, creditsResetAt?: string) {
    super(message);
    this.status = status;
    if (creditsResetAt) this.creditsResetAt = creditsResetAt;
  }
}

const PENDING_STATUSES = new Set(["pending", "queued", "in_progress", "running", "started"]);
const FAILED_STATUSES = new Set(["failed", "error", "cancelled", "canceled", "timeout", "expired"]);

const jsonRpcResponseSchema = z.object({
  jsonrpc: z.literal("2.0").optional(),
  id: z.union([z.string(), z.number(), z.null()]).optional(),
  result: z
    .object({
      structuredContent: z.unknown().optional(),
      content: z.array(z.object({ type: z.string(), text: z.string().optional() })).optional(),
      isError: z.boolean().optional(),
    })
    .passthrough()
    .optional(),
  error: z.object({ code: z.number().optional(), message: z.string().optional() }).optional(),
});

const batchResultSchema = z.object({
  results: z
    .array(
      z.object({
        index: z.number().optional(),
        tool_name: z.string().optional(),
        status: z.string().optional(),
        successful: z.boolean().optional(),
        data: z.unknown().optional(),
        error: z.unknown().optional(),
      })
    )
    .min(1),
});

const uploadResultSchema = z.object({
  fileId: z.string().min(1),
  upload_url: z.string().url(),
});

/** API key or OAuth access token, whichever the connection holds. */
export function constantsToken(credentials: unknown): string {
  const creds = (credentials ?? {}) as ConstantsCredentials;
  if (typeof creds.apiKey === "string" && creds.apiKey) return creds.apiKey;
  if (typeof creds.accessToken === "string" && creds.accessToken) return creds.accessToken;
  return "";
}

export const CONSTANTS_NO_TOKEN = "Constants needs an API key or a signed-in Constants account";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function textOf(result: { content?: Array<{ text?: string }> } | undefined): string {
  return (result?.content ?? [])
    .map((part) => part.text ?? "")
    .filter(Boolean)
    .join("\n");
}

/** Reads a JSON body, or the last JSON-RPC message of an SSE body. */
async function readJsonRpcBody(response: Response): Promise<unknown> {
  const text = await response.text();
  const type = response.headers.get("content-type") ?? "";
  if (!type.includes("text/event-stream")) return JSON.parse(text);
  let last: unknown = null;
  for (const line of text.split(/\r?\n/)) {
    if (!line.startsWith("data:")) continue;
    const data = line.slice(5).trim();
    if (!data) continue;
    try {
      last = JSON.parse(data);
    } catch {
      // A partial or non-JSON data line: skip it.
    }
  }
  if (last === null) throw new ConstantsRequestError(502, "Constants answered an empty stream");
  return last;
}

let requestCounter = 0;

/** One MCP `tools/call`; returns the tool's `structuredContent`. */
export async function callConstantsTool({
  baseUrl = CONSTANTS_MCP_URL,
  token,
  name,
  args,
  signal,
}: {
  baseUrl?: string;
  token: string;
  name: string;
  args: Record<string, unknown>;
  signal?: AbortSignal | null;
}): Promise<unknown> {
  requestCounter = (requestCounter + 1) % Number.MAX_SAFE_INTEGER;
  const response = await fetch(baseUrl, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: requestCounter,
      method: "tools/call",
      params: { name, arguments: args },
    }),
    signal: signal ?? undefined,
  });
  if (!response.ok) {
    const detail = (await response.text().catch(() => "")).slice(0, 300);
    const status = response.status === 401 || response.status === 403 ? response.status : 502;
    throw new ConstantsRequestError(
      status,
      sanitizeErrorMessage(`Constants ${response.status}: ${detail || response.statusText}`)
    );
  }
  const parsed = jsonRpcResponseSchema.safeParse(await readJsonRpcBody(response));
  if (!parsed.success) {
    throw new ConstantsRequestError(502, "Constants answered with an unexpected message");
  }
  const { result, error } = parsed.data;
  if (error) {
    // -32602: the arguments did not match the tool's schema.
    const status = error.code === -32602 ? 400 : 502;
    throw new ConstantsRequestError(
      status,
      sanitizeErrorMessage(`Constants ${name}: ${error.message ?? "request failed"}`)
    );
  }
  if (!result) throw new ConstantsRequestError(502, `Constants ${name} answered without a result`);
  if (result.isError) {
    throw new ConstantsRequestError(
      422,
      sanitizeErrorMessage(`Constants ${name}: ${textOf(result).slice(0, 500) || "tool error"}`)
    );
  }
  return result.structuredContent ?? {};
}

const MIME_BY_EXTENSION: Record<string, string> = {
  mp3: "audio/mpeg",
  wav: "audio/wav",
  m4a: "audio/mp4",
  ogg: "audio/ogg",
  flac: "audio/flac",
  mp4: "video/mp4",
  mov: "video/quicktime",
  webm: "video/webm",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
  srt: "text/srt",
  vtt: "text/vtt",
  pdf: "application/pdf",
};

/**
 * MIME type for a file given only as a URL string (create_song's `audioFile` /
 * `audioFileFinal`): from the URL's extension, else from the field name.
 */
function mimeForUrlField(key: string, url: string): string {
  let pathname = "";
  try {
    pathname = new URL(url).pathname;
  } catch {
    return "";
  }
  const ext = /\.([a-z0-9]{2,5})$/i.exec(pathname)?.[1]?.toLowerCase();
  if (ext && MIME_BY_EXTENSION[ext]) return MIME_BY_EXTENSION[ext];
  const name = key.toLowerCase();
  if (/audio|song|music|podcast/.test(name)) return "audio/mpeg";
  if (/video/.test(name)) return "video/mp4";
  if (/image|art|thumbnail/.test(name)) return "image/png";
  return "";
}

/** A field that holds a file link as a bare string: `audioFile`, `videoUrl`, … */
const URL_FIELD = /(file|url)(final)?$/i;

/**
 * Every file in a run's output, wherever the tool puts it: objects that carry a
 * `contentUrl` (Constants' own file links) and string fields named like `audioFile` /
 * `audioFileFinal` that hold an https link. create_song gives a streaming link in
 * `audioFile` and the finished MP3 in `audioFileFinal`: when both are there only the
 * final one counts. Depth-limited, duplicates dropped.
 */
export function collectConstantsFiles(output: unknown): ConstantsFile[] {
  const files: ConstantsFile[] = [];
  const seen = new Set<string>();
  const visit = (value: unknown, depth: number) => {
    if (depth > 6 || value === null || typeof value !== "object") return;
    if (Array.isArray(value)) {
      for (const item of value) visit(item, depth + 1);
      return;
    }
    const record = value as Record<string, unknown>;
    const url = record.contentUrl;
    if (typeof url === "string" && /^https:\/\//i.test(url) && !seen.has(url)) {
      seen.add(url);
      files.push({
        url,
        mimeType: typeof record.mimeType === "string" ? record.mimeType.toLowerCase() : "",
        ...(typeof record.filename === "string" ? { filename: record.filename } : {}),
      });
      return;
    }
    for (const [key, child] of Object.entries(record)) {
      if (typeof child === "string") {
        // `audioFile` next to a usable `audioFileFinal` is only the live stream of it.
        const final = record[`${key}Final`];
        if (typeof final === "string" && /^https:\/\//i.test(final)) continue;
        if (key !== "contentUrl" && URL_FIELD.test(key) && /^https:\/\//i.test(child)) {
          if (seen.has(child)) continue;
          const mimeType = mimeForUrlField(key, child);
          if (!mimeType) continue;
          seen.add(child);
          files.push({ url: child, mimeType });
        }
        continue;
      }
      visit(child, depth + 1);
    }
  };
  visit(output, 0);
  return files;
}

/** Files whose MIME type starts with `prefix` (e.g. "image/"), in output order. */
export function filesOfType(runs: ConstantsRun[], prefix: string): ConstantsFile[] {
  return runs.flatMap((run) => run.files.filter((file) => file.mimeType.startsWith(prefix)));
}

/** A run's status: `status`, or `state` (create_song reports `state: "running"`). */
function statusOf(value: unknown): string {
  if (!isRecord(value)) return "";
  for (const key of ["status", "state"]) {
    const field = value[key];
    if (typeof field === "string" && field) return field.toLowerCase();
  }
  return "";
}

function failureMessage(value: unknown): string {
  if (!isRecord(value)) return "unknown reason";
  for (const key of ["error", "message", "failure_reason", "reason"]) {
    const field = value[key];
    if (typeof field === "string" && field) return field;
    if (isRecord(field) && typeof field.message === "string") return field.message;
  }
  return "unknown reason";
}

/**
 * A workspace without enough credits gets no run: the batch item is `status: "success"`
 * with `data: { kind: "upgrade_plan", message, balance, required, upgrade_url }`. That
 * is a 402, not an empty result; `reset_at` (when the credits refill) rides along. The
 * checkout link carries a token and is not passed on.
 */
function throwIfOutOfCredits(label: string, data: Record<string, unknown>): void {
  if (data.kind !== "upgrade_plan") return;
  const message =
    typeof data.message === "string" && data.message
      ? data.message
      : "this workspace does not have enough credits";
  const resetMs = typeof data.reset_at === "string" ? Date.parse(data.reset_at) : NaN;
  throw new ConstantsRequestError(
    402,
    sanitizeErrorMessage(`Constants ${label}: ${message}`),
    Number.isFinite(resetMs) ? new Date(resetMs).toISOString() : undefined
  );
}

/** The top-level `…Final` file links of a run's output (create_song's `audioFileFinal`). */
function finalFileUrls(output: unknown): string[] {
  if (!isRecord(output)) return [];
  return Object.entries(output)
    .filter(([key, value]) => /final$/i.test(key) && typeof value === "string")
    .map(([, value]) => value as string)
    .filter((url) => /^https:\/\//i.test(url));
}

/**
 * create_song keeps reporting `state: "running"` long after its MP3 is done, and names
 * `audioFileFinal` before the file exists (404 until then). So a run that is still
 * "running" counts as finished once every `…Final` link downloads.
 */
async function finalFilesReady(output: unknown, signal?: AbortSignal | null): Promise<boolean> {
  const urls = finalFileUrls(output);
  if (urls.length === 0) return false;
  for (const url of urls) {
    try {
      const response = await fetch(url, {
        headers: { Range: "bytes=0-0" },
        signal: signal ?? undefined,
      });
      await response.body?.cancel().catch(() => {});
      if (!response.ok) return false;
    } catch (err) {
      if (err instanceof Error && err.name === "AbortError") throw err;
      return false;
    }
  }
  return true;
}

/** Waits for one run through constants_check_run, which itself blocks up to 30 s. */
async function waitForRun({
  baseUrl,
  token,
  runId,
  deadline,
  pollIntervalMs,
  log,
  signal,
}: {
  baseUrl?: string;
  token: string;
  runId: string;
  deadline: number;
  pollIntervalMs: number;
  log?: ConstantsLog | null;
  signal?: AbortSignal | null;
}): Promise<ConstantsRun> {
  for (;;) {
    if (signal?.aborted) throw new ConstantsRequestError(499, "Request aborted");
    const output = await callConstantsTool({
      baseUrl,
      token,
      name: "constants_check_run",
      args: { run_id: runId },
      signal,
    });
    const status = statusOf(output);
    if (FAILED_STATUSES.has(status)) {
      throw new ConstantsRequestError(
        502,
        sanitizeErrorMessage(`Constants run ${runId} failed: ${failureMessage(output)}`)
      );
    }
    if (!PENDING_STATUSES.has(status) || (await finalFilesReady(output, signal))) {
      return { runId, output, files: collectConstantsFiles(output) };
    }
    log?.info?.("CONSTANTS", `run ${runId} ${status}`);
    if (Date.now() + pollIntervalMs > deadline) {
      throw new ConstantsRequestError(504, `Constants run ${runId} did not finish in time`);
    }
    // A client disconnect ends the wait (the run keeps going on Constants' side).
    await sleep(pollIntervalMs, signal);
  }
}

/**
 * Runs one or more independent tool calls (constants_execute_tool takes up to 20) and
 * waits for every run's output. A failed item fails the whole request.
 */
export async function runConstantsTools({
  baseUrl,
  token,
  calls,
  timeoutMs,
  pollIntervalMs,
  log,
  signal,
}: {
  baseUrl?: string;
  token: string;
  calls: Array<{ tool: string; arguments: Record<string, unknown> }>;
  timeoutMs: number;
  pollIntervalMs: number;
  log?: ConstantsLog | null;
  signal?: AbortSignal | null;
}): Promise<ConstantsResult> {
  try {
    const deadline = Date.now() + timeoutMs;
    const started = await callConstantsTool({
      baseUrl,
      token,
      name: "constants_execute_tool",
      args: {
        tools: calls.map((call) => ({ tool_name: call.tool, arguments: call.arguments })),
      },
      signal,
    });
    const batch = batchResultSchema.safeParse(started);
    if (!batch.success) {
      return { ok: false, status: 502, error: "Constants answered without run results" };
    }
    const runs = await Promise.all(
      batch.data.results.map(async (item) => {
        const label = item.tool_name ?? "tool";
        if (item.successful === false || FAILED_STATUSES.has(String(item.status ?? ""))) {
          throw new ConstantsRequestError(
            422,
            sanitizeErrorMessage(`Constants ${label}: ${failureMessage(item.data ?? item)}`)
          );
        }
        const data = isRecord(item.data) ? item.data : {};
        throwIfOutOfCredits(label, data);
        const runId = typeof data.run_id === "string" ? data.run_id : null;
        const pending = PENDING_STATUSES.has(String(item.status ?? statusOf(data)));
        if (runId && pending) {
          log?.info?.("CONSTANTS", `${label} started run ${runId}`);
          return waitForRun({ baseUrl, token, runId, deadline, pollIntervalMs, log, signal });
        }
        return { runId, output: item.data, files: collectConstantsFiles(item.data) };
      })
    );
    return { ok: true, runs };
  } catch (err) {
    return { ok: false, ...constantsFailure(err) };
  }
}

/** Reads a caller-supplied file (data URI, URL or bare base64) into bytes. */
export type ConstantsSourceReader = (
  source: string
) => Promise<{ buffer: Buffer; contentType: string }>;

const EXTENSIONS: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
  "video/mp4": "mp4",
  "video/quicktime": "mov",
  "video/webm": "webm",
  "audio/mpeg": "mp3",
  "audio/wav": "wav",
  "application/pdf": "pdf",
};

/**
 * A value for a Constants file field: an http(s) URL as given (Constants fetches and
 * validates it itself), anything else uploaded first and sent as `{ fileId }`.
 */
export async function toConstantsFileInput({
  baseUrl,
  token,
  source,
  readSource,
  signal,
}: {
  baseUrl?: string;
  token: string;
  source: string;
  readSource: ConstantsSourceReader;
  signal?: AbortSignal | null;
}): Promise<string | { fileId: string }> {
  if (/^https?:\/\//i.test(source)) return source;
  const { buffer, contentType } = await readSource(source);
  const mimeType =
    String(contentType ?? "")
      .split(";")[0]
      .trim()
      .toLowerCase() || "application/octet-stream";
  const reserved = uploadResultSchema.safeParse(
    await callConstantsTool({
      baseUrl,
      token,
      name: "constants_upload",
      args: { filename: `input.${EXTENSIONS[mimeType] ?? "bin"}`, mime_type: mimeType },
      signal,
    })
  );
  if (!reserved.success) {
    throw new ConstantsRequestError(502, "Constants upload answered without an upload URL");
  }
  const put = await fetch(reserved.data.upload_url, {
    method: "PUT",
    headers: { "Content-Type": mimeType },
    body: new Uint8Array(buffer),
    signal: signal ?? undefined,
  });
  if (!put.ok) {
    throw new ConstantsRequestError(502, `Constants file upload failed (${put.status})`);
  }
  return { fileId: reserved.data.fileId };
}

/** Turns a thrown upload / network error into the handlers' failure shape. */
export function constantsFailure(err: unknown): ConstantsFailure {
  if (err instanceof ConstantsRequestError) {
    return {
      status: err.status,
      error: sanitizeErrorMessage(err.message),
      ...(err.creditsResetAt ? { creditsResetAt: err.creditsResetAt } : {}),
    };
  }
  if (err instanceof Error && err.name === "AbortError") {
    return { status: 499, error: "Request aborted" };
  }
  const message = err instanceof Error ? err.message : String(err);
  return { status: 502, error: `Constants request failed: ${sanitizeErrorMessage(message)}` };
}
