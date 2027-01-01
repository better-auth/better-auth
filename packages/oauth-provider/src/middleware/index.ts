import type { GenericEndpointContext } from "@better-auth/core";
import {
	APIError,
	createAuthMiddleware,
	getAuthoritativeSessionFromCtx,
	isSessionOutsideStore,
} from "better-auth/api";
import type { OAuthOptions, Scope } from "../types";
import { verifyOAuthQueryParams } from "../utils";

/**
 * Resolves the authoritative session for OAuth provider routes.
 *
 * Sessions explicitly marked outside the session store (such as API-key
 * sessions created by `apiKey({ enableSessionForAPIKeys: true })`) were
 * already verified on this request and have no session-store row to re-read.
 * All other sessions are re-read from the authoritative session source so
 * revoked cookie-cached sessions are rejected immediately.
 */
export async function getAuthoritativeOAuthSession(
	ctx: GenericEndpointContext,
) {
	const requestSession = ctx.context.session;
	if (
		requestSession?.session?.token &&
		(await isSessionOutsideStore(requestSession.session.token))
	) {
		return requestSession;
	}
	return getAuthoritativeSessionFromCtx(ctx);
}

/**
 * Middleware requiring a valid authoritative session (or a request session
 * explicitly marked outside the session store).
 */
export const authoritativeOAuthSessionMiddleware = createAuthMiddleware(
	async (ctx) => {
		const session = await getAuthoritativeOAuthSession(ctx);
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

export const publicSessionMiddleware = (opts: OAuthOptions<Scope[]>) =>
	createAuthMiddleware(async (ctx) => {
		if (!opts.allowPublicClientPrelogin) {
			throw new APIError("BAD_REQUEST");
		}
		const query = ctx.body.oauth_query;
		const isValid = await verifyOAuthQueryParams(query, ctx.context.secret);
		if (!isValid) {
			throw new APIError("UNAUTHORIZED", {
				error: "invalid_signature",
			});
		}
		// The signed query authorizes a lookup of its own client only.
		if (new URLSearchParams(query).get("client_id") !== ctx.body.client_id) {
			throw new APIError("UNAUTHORIZED", {
				error: "invalid_client",
				error_description: "client_id does not match the signed oauth_query",
			});
		}
	});
