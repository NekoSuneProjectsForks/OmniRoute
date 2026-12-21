import { v1PeopleContactSchema } from "@/shared/validation/schemas";
import { createPeopleRoute, peopleRouteOptions } from "@/app/api/v1/_shared/peopleSearchRoute";

/**
 * POST /v1/people/contact — Constants People Search: work emails and phones for 1–10
 * LinkedIn profile addresses (charged only when something is found).
 * Deny-by-default: see peopleSearchRoute.ts.
 */
export const OPTIONS = peopleRouteOptions;
export const POST = createPeopleRoute("contact", v1PeopleContactSchema);
