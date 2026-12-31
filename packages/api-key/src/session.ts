import type { GenericEndpointContext } from "@better-auth/core";
import { createAuthMiddleware } from "@better-auth/core/api";
import { defineRequestState } from "@better-auth/core/context";
import { APIError } from "@better-auth/core/error";
import { getAuthoritativeSessionFromCtx } from "better-auth/api";

const { get: getSyntheticApiKeyTokens } = defineRequestState<Set<string>>(
	() => new Set(),
);

/**
 * Records a session token synthesized for the current request by the API key
 * plugin's `enableSessionForAPIKeys` hook after validating the key against
 * authoritative storage.
 */
export async function markSyntheticApiKeySession(token: string) {
	const tokens = await getSyntheticApiKeyTokens();
	tokens.add(token);
}

async function isSyntheticApiKeySession(token: string) {
	const tokens = await getSyntheticApiKeyTokens().catch(() => null);
	return tokens?.has(token) ?? false;
}

/**
 * Returns the authoritative session for an API key management route.
 *
 * Freshly validated synthetic sessions created by `enableSessionForAPIKeys`
 * have no session-store row and are preserved for the request; all other
 * sessions are re-read authoritatively so revoked cookie-cached sessions are
 * rejected.
 */
export async function getAuthoritativeApiKeySession(
	ctx: GenericEndpointContext,
) {
	const existing = ctx.context.session;
	if (
		existing?.session?.token &&
		(await isSyntheticApiKeySession(existing.session.token))
	) {
		return existing;
	}
	return getAuthoritativeSessionFromCtx(ctx);
}

export const authoritativeApiKeySessionMiddleware = createAuthMiddleware(
	async (ctx) => {
		const session = await getAuthoritativeApiKeySession(ctx);
		if (!session?.session) {
			throw APIError.from("UNAUTHORIZED", {
				message: "Unauthorized",
				code: "UNAUTHORIZED",
			});
		}
		return {
			session,
		};
	},
);
