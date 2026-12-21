/**
 * Constants accounts that run short of credits are parked until the credits refill.
 *
 * Constants has no balance endpoint: a workspace learns it is short only when a tool
 * refuses to run. That refusal (a 402 from the Constants handlers) carries
 * `creditsResetAt`, the time Constants refills the workspace (the start of the next
 * billing month). The account is taken out of rotation until then through the
 * connection's persisted `rate_limited_until`: every account picker already skips it,
 * the dashboard shows it as unavailable with the reason, it survives a restart (future
 * cooldowns are never cleared at boot) and it comes back by itself once the time passes.
 * The caller then retries the request on the next account.
 */
import { updateProviderConnection } from "@/lib/db/providers";
import * as log from "@/sse/utils/logger";

export const CONSTANTS_PROVIDER_ID = "constants";

/** Accounts one request may try before it gives up and returns the last refusal. */
export const MAX_CONSTANTS_CREDIT_ATTEMPTS = 5;

const HOUR_MS = 60 * 60 * 1000;
/** No usable reset time: park for a day, then try the account again. */
const FALLBACK_PARK_MS = 24 * HOUR_MS;
/** A billing month at most, so a bad reset time cannot strand an account. */
const MAX_PARK_MS = 35 * 24 * HOUR_MS;

interface CreditFailureLike {
  success?: unknown;
  status?: unknown;
  error?: unknown;
  creditsResetAt?: unknown;
}

/**
 * When `result` is a Constants out-of-credits failure, the time its account may be used
 * again (ISO); otherwise null.
 */
export function constantsCreditsParkUntil(
  result: unknown,
  now: number = Date.now()
): string | null {
  const failure = (result ?? {}) as CreditFailureLike;
  if (failure.success !== false || failure.status !== 402) return null;
  const resetMs =
    typeof failure.creditsResetAt === "string" ? Date.parse(failure.creditsResetAt) : NaN;
  const untilMs =
    Number.isFinite(resetMs) && resetMs > now
      ? Math.min(resetMs, now + MAX_PARK_MS)
      : now + FALLBACK_PARK_MS;
  return new Date(untilMs).toISOString();
}

/**
 * Parks the account behind `credentials` when `result` says it ran out of Constants
 * credits. Returns the parked connection id, or null when nothing was parked (another
 * provider, another failure, no connection id).
 */
export async function parkConstantsAccountIfOutOfCredits(
  provider: string,
  credentials: unknown,
  result: unknown
): Promise<string | null> {
  if (provider !== CONSTANTS_PROVIDER_ID) return null;
  const until = constantsCreditsParkUntil(result);
  if (!until) return null;
  const connectionId = (credentials as { connectionId?: unknown } | null)?.connectionId;
  if (typeof connectionId !== "string" || !connectionId) return null;
  const reason = (result as CreditFailureLike).error;
  try {
    await updateProviderConnection(connectionId, {
      rateLimitedUntil: until,
      testStatus: "unavailable",
      lastError:
        typeof reason === "string" && reason ? reason : "Constants workspace is out of credits",
      lastErrorAt: new Date().toISOString(),
      lastErrorType: "quota_exhausted",
      errorCode: 402,
    });
  } catch {
    // Best-effort: the request still moves on to the next account.
    log.warn("CONSTANTS", `Could not park ${connectionId.slice(0, 8)} after a credits refusal`);
    return connectionId;
  }
  log.info(
    "CONSTANTS",
    `Account ${connectionId.slice(0, 8)} is out of credits; parked until ${until}`
  );
  return connectionId;
}
