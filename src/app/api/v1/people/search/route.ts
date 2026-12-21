import { v1PeopleSearchSchema } from "@/shared/validation/schemas";
import { createPeopleRoute, peopleRouteOptions } from "@/app/api/v1/_shared/peopleSearchRoute";

/**
 * POST /v1/people/search — Constants People Search: people matching a description, across
 * LinkedIn, Reddit, X, Instagram, TikTok and Facebook. `max_credits` is required.
 * Deny-by-default: see peopleSearchRoute.ts.
 */
export const OPTIONS = peopleRouteOptions;
export const POST = createPeopleRoute("search", v1PeopleSearchSchema);
