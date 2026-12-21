/**
 * Constants key check. Constants has no REST account route: its MCP server is the API, and
 * `tools/list` is a free authenticated read (401 for a bad or revoked `wk_…` key). The same
 * JSON-RPC body is the OAuth connection test (oauthTestConfig.ts).
 */
import { CONSTANTS_MCP_URL } from "@omniroute/open-sse/config/providers/registry/constants/mediaModels.ts";
import { buildBearerHeaders } from "./headers";
import { toValidationErrorResult, validationRead } from "./transport";

export const CONSTANTS_TOOLS_LIST_BODY = JSON.stringify({
  jsonrpc: "2.0",
  id: 1,
  method: "tools/list",
  params: {},
});

export const CONSTANTS_MCP_ACCEPT = "application/json, text/event-stream";

export async function validateConstantsProvider({ apiKey, providerSpecificData = {} }: any) {
  try {
    const res = await validationRead(CONSTANTS_MCP_URL, {
      method: "POST",
      headers: { ...buildBearerHeaders(apiKey, providerSpecificData), Accept: CONSTANTS_MCP_ACCEPT },
      body: CONSTANTS_TOOLS_LIST_BODY,
    });
    if (res.status === 200) return { valid: true, error: null };
    if (res.status === 401 || res.status === 403) {
      return { valid: false, error: "Invalid API key" };
    }
    return { valid: false, error: `Validation failed: ${res.status}` };
  } catch (error: unknown) {
    return toValidationErrorResult(error);
  }
}

/**
 * Constants People Search key check (`cps_…`): listing the workspace's saved-people lists
 * is a free authenticated read (reading and saving cost no credits; 401 for a bad key).
 */
export const CONSTANTS_PEOPLE_LISTS_URL = "https://www.constants.io/people-search/v1/lists";

export async function validateConstantsPeopleProvider({ apiKey, providerSpecificData = {} }: any) {
  try {
    const res = await validationRead(CONSTANTS_PEOPLE_LISTS_URL, {
      method: "GET",
      headers: { ...buildBearerHeaders(apiKey, providerSpecificData), Accept: "application/json" },
    });
    if (res.status === 200) return { valid: true, error: null };
    if (res.status === 401 || res.status === 403) {
      return { valid: false, error: "Invalid API key" };
    }
    return { valid: false, error: `Validation failed: ${res.status}` };
  } catch (error: unknown) {
    return toValidationErrorResult(error);
  }
}
