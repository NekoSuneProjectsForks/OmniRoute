/**
 * Shared POST handler for /v1/people/{search,research,contact} (Constants People Search).
 *
 * People search returns personal data (work emails and phones, social profiles) and spends
 * workspace credits, so it is deny-by-default:
 *   - the caller must present an OmniRoute API key, and
 *   - that key's model list must name this operation explicitly — `constants-people/<op>`
 *     or `constants-people/*` (alias `cpeople/…`). A key allowed "all models", or listing
 *     only a bare `*`, does not qualify.
 * The normal API-key policy (endpoint access, budgets, quotas, connection scope) still runs.
 *
 * Accounts rotate like other providers: a connection refused with 401, out of credits
 * (402) or rate limited (429) is cooled down and the request moves to the next connection.
 * Constants charges nothing on those answers, so a retry never spends twice.
 */

import type { z } from "zod";

import {
  CONSTANTS_PEOPLE_PROVIDER_ID,
  handlePeopleSearchProxy,
  type PeopleOperation,
} from "@omniroute/open-sse/handlers/peopleSearch.ts";
import { errorResponse } from "@omniroute/open-sse/utils/error.ts";
import { HTTP_STATUS } from "@omniroute/open-sse/config/constants.ts";
import { modelPatternMatches } from "@/domain/modelPermissions";
import {
  clearRecoveredProviderState,
  getProviderCredentialsWithQuotaPreflight,
  markAccountUnavailable,
} from "@/sse/services/auth";
import { enforceApiKeyPolicy } from "@/shared/utils/apiKeyPolicy";
import {
  isKeyScopeBlockedCredentials,
  keyScopeBlockedResponse,
  resolveKeyConnectionScope,
} from "@/sse/services/keyConnectionScope";
import { isAllRateLimitedCredentials, rateLimitedProviderResponse } from "./rateLimit";
import {
  runWithCallLogApiKeyContext,
  toCallLogApiKeyContext,
} from "@/lib/usage/callLogApiKeyContext";
import { recordSpecialtyRequestUsage } from "@/lib/usage/specialtyRequestAccounting";
import { isValidationFailure, validateBody } from "@/shared/validation/helpers";
import { withInjectionGuard } from "@/middleware/promptInjectionGuard";

const PROVIDER_PREFIXES = ["constants-people/", "cpeople/"];
/** Upstream answers that mean "this account, not this request": try the next one. */
const ROTATE_STATUSES = new Set([401, 402, 429]);
const MAX_ACCOUNT_ATTEMPTS = 3;

export function peopleModelId(operation: PeopleOperation): string {
  return `${CONSTANTS_PEOPLE_PROVIDER_ID}/${operation}`;
}

/**
 * True only when the key's own model list names this people operation, directly or with
 * `constants-people/*` (or the `cpeople` alias). Generic grants never count.
 */
export function keyExplicitlyAllowsPeople(
  apiKeyInfo: { allowedModels?: unknown } | null | undefined,
  operation: PeopleOperation
): boolean {
  const patterns = Array.isArray(apiKeyInfo?.allowedModels) ? apiKeyInfo.allowedModels : [];
  const candidates = [peopleModelId(operation), `cpeople/${operation}`];
  return patterns.some(
    (pattern) =>
      typeof pattern === "string" &&
      PROVIDER_PREFIXES.some((prefix) => pattern.toLowerCase().startsWith(prefix)) &&
      modelPatternMatches(pattern, candidates)
  );
}

function notAllowed(operation: PeopleOperation): Response {
  return errorResponse(
    HTTP_STATUS.FORBIDDEN,
    `People ${operation} is off for this key. Use an API key whose model list names ${peopleModelId(operation)} or constants-people/*.`
  );
}

export function createPeopleRoute(operation: PeopleOperation, schema: z.ZodTypeAny) {
  async function postHandler(request: Request) {
    const startTime = Date.now();
    let rawBody: unknown;
    try {
      rawBody = await request.json();
    } catch {
      return errorResponse(HTTP_STATUS.BAD_REQUEST, "Invalid JSON body");
    }
    const validation = validateBody(schema, rawBody);
    if (isValidationFailure(validation)) {
      return errorResponse(HTTP_STATUS.BAD_REQUEST, validation.error.message);
    }
    const body = validation.data as Record<string, unknown>;
    const model = peopleModelId(operation);

    const policy = await enforceApiKeyPolicy(request, model);
    if (policy.rejection) return policy.rejection;
    if (!policy.apiKeyInfo || !keyExplicitlyAllowsPeople(policy.apiKeyInfo, operation)) {
      return notAllowed(operation);
    }
    const scope = await resolveKeyConnectionScope(policy.apiKeyInfo);
    if (scope.rejection) return scope.rejection;

    let lastResponse: Response | null = null;
    let excluded: string | null = null;
    for (let attempt = 0; attempt < MAX_ACCOUNT_ATTEMPTS; attempt += 1) {
      const credentials = await getProviderCredentialsWithQuotaPreflight(
        CONSTANTS_PEOPLE_PROVIDER_ID,
        excluded,
        scope.allowedConnections
      );
      if (!credentials) {
        return (
          lastResponse ??
          errorResponse(
            HTTP_STATUS.BAD_REQUEST,
            `No credentials for provider: ${CONSTANTS_PEOPLE_PROVIDER_ID}`
          )
        );
      }
      if (isKeyScopeBlockedCredentials(credentials)) {
        return keyScopeBlockedResponse(CONSTANTS_PEOPLE_PROVIDER_ID, credentials);
      }
      if (isAllRateLimitedCredentials(credentials)) {
        return lastResponse ?? rateLimitedProviderResponse(CONSTANTS_PEOPLE_PROVIDER_ID, credentials);
      }

      const identity = toCallLogApiKeyContext(policy.apiKeyInfo, credentials);
      const result = await runWithCallLogApiKeyContext(identity, () =>
        handlePeopleSearchProxy({ operation, body, credentials, signal: request.signal })
      );
      if (result.response.ok) {
        await clearRecoveredProviderState(credentials);
        await recordSpecialtyRequestUsage({
          ...identity,
          endpoint: `/v1/people/${operation}`,
          provider: CONSTANTS_PEOPLE_PROVIDER_ID,
          model,
          startTime,
        });
        return result.response;
      }
      lastResponse = result.response;
      const connectionId = (credentials as { connectionId?: unknown }).connectionId;
      if (!ROTATE_STATUSES.has(result.upstreamStatus) || typeof connectionId !== "string") {
        return result.response;
      }
      await markAccountUnavailable(
        connectionId,
        result.upstreamStatus,
        result.error || "Constants People Search error",
        CONSTANTS_PEOPLE_PROVIDER_ID,
        model
      ).catch(() => undefined);
      excluded = connectionId;
    }
    return lastResponse ?? errorResponse(HTTP_STATUS.BAD_GATEWAY, "Constants People Search failed");
  }

  return withInjectionGuard(postHandler);
}

export function peopleRouteOptions() {
  return new Response(null, {
    headers: {
      "Access-Control-Allow-Methods": "POST, OPTIONS",
      "Access-Control-Allow-Headers": "*",
    },
  });
}
