/**
 * Constants People Search (https://www.constants.io/people-search) REST client:
 *
 *   POST /v1/people/search    { query, max_credits, max_results?, list_id? }
 *   POST /v1/people/research  { profile_url, … }      30–60 s per call
 *   POST /v1/people/contact   { profile_urls: [1–10] }
 *
 * Auth is a workspace API key (`cps_…`) as `Authorization: Bearer`. A successful answer
 * is passed through as JSON, with Constants' `x-credits-remaining`. An error answer keeps
 * its status (402 out of credits, 429 rate limited, …) with a sanitized message, never the
 * upstream body. Who may call these is decided by the route (peopleSearchRoute.ts).
 */

import { errorResponse, sanitizeErrorMessage } from "../utils/error.ts";

export const CONSTANTS_PEOPLE_BASE_URL = "https://www.constants.io/people-search";
export const CONSTANTS_PEOPLE_PROVIDER_ID = "constants-people";

export type PeopleOperation = "search" | "research" | "contact";

/** Path and the longest a call may take (search runs up to 5 minutes upstream). */
export const PEOPLE_OPERATIONS: Record<PeopleOperation, { path: string; timeoutMs: number }> = {
  search: { path: "/v1/people/search", timeoutMs: 330_000 },
  research: { path: "/v1/people/research", timeoutMs: 180_000 },
  contact: { path: "/v1/people/contact", timeoutMs: 120_000 },
};

export interface PeopleProxyResult {
  response: Response;
  /** The upstream status, for the caller's account cooldown decision. */
  upstreamStatus: number;
  /** Sanitized upstream reason on failure. */
  error: string | null;
}

function readUpstreamMessage(text: string): string {
  try {
    const parsed = JSON.parse(text) as { error?: unknown; message?: unknown };
    const error = parsed?.error;
    if (typeof error === "string" && error) return error;
    if (error && typeof error === "object" && typeof (error as { message?: unknown }).message === "string") {
      return (error as { message: string }).message;
    }
    if (typeof parsed?.message === "string" && parsed.message) return parsed.message;
  } catch {
    // not JSON
  }
  return text.slice(0, 300);
}

export async function handlePeopleSearchProxy({
  operation,
  body,
  credentials,
  signal = null,
  baseUrl = CONSTANTS_PEOPLE_BASE_URL,
}: {
  operation: PeopleOperation;
  body: Record<string, unknown>;
  credentials: { apiKey?: unknown } | null;
  signal?: AbortSignal | null;
  baseUrl?: string;
}): Promise<PeopleProxyResult> {
  const fail = (status: number, error: string): PeopleProxyResult => ({
    response: errorResponse(status, error),
    upstreamStatus: status,
    error,
  });
  const apiKey = typeof credentials?.apiKey === "string" ? credentials.apiKey : "";
  if (!apiKey) return fail(401, "Constants People Search needs a cps_… API key");

  const { path, timeoutMs } = PEOPLE_OPERATIONS[operation];
  const timeout = AbortSignal.timeout(timeoutMs);
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
  let upstream: Response;
  try {
    upstream = await fetch(`${baseUrl}${path}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify(body),
      signal: combined,
    });
  } catch (err) {
    if (signal?.aborted) return fail(499, "Request aborted");
    if (timeout.aborted) return fail(504, `Constants People Search ${operation} timed out`);
    return fail(
      502,
      `Constants People Search request failed: ${sanitizeErrorMessage(err instanceof Error ? err.message : String(err))}`
    );
  }

  const text = await upstream.text().catch(() => "");
  if (!upstream.ok) {
    return fail(
      upstream.status,
      sanitizeErrorMessage(
        `Constants People Search ${upstream.status}: ${readUpstreamMessage(text) || upstream.statusText}`
      )
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return fail(502, "Constants People Search answered with invalid JSON");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return fail(502, "Constants People Search answered with an unexpected shape");
  }
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  const remaining = upstream.headers.get("x-credits-remaining");
  if (remaining && /^\d+$/.test(remaining)) headers["x-credits-remaining"] = remaining;
  return {
    response: new Response(JSON.stringify(parsed), { status: upstream.status, headers }),
    upstreamStatus: upstream.status,
    error: null,
  };
}
