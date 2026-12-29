import { safeJSONParse } from "@better-auth/core/utils/json";
import type { ApiKeyPermissions } from "./types";

export { isAPIError } from "@better-auth/core/utils/is-api-error";

export const getDate = (span: number, unit: "sec" | "ms") => {
	return new Date(Date.now() + (unit === "sec" ? span * 1000 : span));
};

/**
 * Parses a stored API key permissions value (JSON-encoded fixed scopes,
 * the `"owner"` sentinel, or an already-parsed value).
 */
export function parseApiKeyPermissions(
	permissions: string | ApiKeyPermissions | null | undefined,
): ApiKeyPermissions | null {
	if (!permissions) {
		return null;
	}
	if (permissions === "owner") {
		return "owner";
	}
	if (typeof permissions === "string") {
		const parsed = safeJSONParse<ApiKeyPermissions>(permissions);
		return parsed ?? null;
	}
	return permissions;
}
