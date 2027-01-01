import type { GenericEndpointContext } from "@better-auth/core";
import { defineRequestState } from "@better-auth/core/context";
import {
	APIError,
	createAuthMiddleware,
	getSessionFromCtx,
	isSessionOutsideStore,
	isStateful,
} from "better-auth/api";
import type { OAuthOptions, Scope } from "../types";
import { verifyOAuthQueryParams } from "../utils";

const { get: getAuthoritativeRequestSessions } = defineRequestState<
	Set<object>
>(() => new Set());

/**
 * Resolves the authoritative session for OAuth provider routes.
 *
 * Sessions explicitly marked outside the session store (such as API-key
 * sessions created by `apiKey({ enableSessionForAPIKeys: true })`) were
 * already verified on this request and have no session-store row to re-read.
 * Sessions already resolved authoritatively earlier in the same request (for
 * example by `authoritativeOAuthSessionMiddleware`) are reused via
 * request-scoped state without a second store lookup. All other sessions are
 * re-read from the authoritative session source with `disableRefresh: true` so
 * revoked cookie-cached sessions are rejected immediately without emitting a
 * session-refresh `Set-Cookie` header that the post-login `after` hook would
 * treat as a fresh sign-in.
 */
export async function getAuthoritativeOAuthSession(
	ctx: GenericEndpointContext,
) {
	const authoritativeSessions = await getAuthoritativeRequestSessions().catch(
		() => null,
	);
	const requestSession = ctx.context.session;
	if (requestSession) {
		if (authoritativeSessions?.has(requestSession)) {
			return requestSession;
		}
		if (
			requestSession.session?.token &&
			(await isSessionOutsideStore(requestSession.session.token))
		) {
			return requestSession;
		}
	}
	let session: Awaited<ReturnType<typeof getSessionFromCtx>>;
	if (isStateful(ctx)) {
		ctx.context.session = null;
		session = await getSessionFromCtx(ctx, {
			disableCookieCache: true,
			disableRefresh: true,
		});
	} else {
		session = await getSessionFromCtx(ctx, { disableRefresh: true });
	}
	if (session) {
		authoritativeSessions?.add(session);
	}
	return session;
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
