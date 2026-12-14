import { isWithinMaxAge } from "./authorize";
import {
	isSessionFreshForSignedQuery,
	parsePrompt,
	removeMaxAgeFromQuery,
	removePromptFromQuery,
} from "./utils";

export function getPostLoginQuery(
	query: URLSearchParams,
	newAuthentication: boolean,
	sessionCreatedAt: Date,
	now: Date,
	signedQueryIssuedAt: Date | undefined,
) {
	if (
		newAuthentication &&
		isSessionFreshForSignedQuery(sessionCreatedAt, signedQueryIssuedAt)
	) {
		return removeMaxAgeFromQuery(removePromptFromQuery(query, "login"));
	}
	// Older signed queries lack an issue time. An explicit sign-in can satisfy
	// their login prompt, while the original max_age constraint still applies.
	if (newAuthentication && !signedQueryIssuedAt) {
		query = removePromptFromQuery(query, "login");
	}
	if (parsePrompt(query.get("prompt") ?? "").has("login")) return null;
	const maxAge = query.get("max_age");
	if (
		maxAge !== null &&
		!isWithinMaxAge(sessionCreatedAt, Number(maxAge), now)
	) {
		return null;
	}
	return query;
}
