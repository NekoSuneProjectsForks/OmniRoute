import { v1PeopleResearchSchema } from "@/shared/validation/schemas";
import { createPeopleRoute, peopleRouteOptions } from "@/app/api/v1/_shared/peopleSearchRoute";

/**
 * POST /v1/people/research — Constants People Search: one person's public profile, linked
 * accounts and recent posts from a profile address. Takes 30–60 s.
 * Deny-by-default: see peopleSearchRoute.ts.
 */
export const OPTIONS = peopleRouteOptions;
export const POST = createPeopleRoute("research", v1PeopleResearchSchema);
