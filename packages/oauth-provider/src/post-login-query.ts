import type { SessionAuthentication } from "@better-auth/core/db/internal";
import {
	isSessionFreshForSignedQuery,
	normalizeTimestampValue,
	parsePrompt,
	removeMaxAgeFromQuery,
	removePromptFromQuery,
} from "./utils";

export function getPostLoginQuery(
	query: URLSearchParams,
	authentication: SessionAuthentication | undefined,
	sessionCreatedAt: Date,
	signedQueryIssuedAt: Date | undefined,
) {
	if (parsePrompt(query.get("prompt") ?? "").has("login")) {
		if (!authentication) return null;
		query = removePromptFromQuery(query, "login");
	}
	if (!authentication || !query.has("max_age")) return query;

	const exact = authentication.unroundedCreatedAt;
	const stored = normalizeTimestampValue(sessionCreatedAt);
	const roundedToSeconds =
		exact && stored?.getTime() === Math.floor(exact.getTime() / 1000) * 1000;
	return isSessionFreshForSignedQuery(
		roundedToSeconds ? exact : stored,
		signedQueryIssuedAt,
	)
		? removeMaxAgeFromQuery(query)
		: query;
}
