import type {
	BetterAuthPlugin,
	GenericEndpointContext,
} from "@better-auth/core";
import {
	createAuthEndpoint,
	createAuthMiddleware,
} from "@better-auth/core/api";
import * as z from "zod";
import { APIError, findSessionForRequest, sessionMiddleware } from "../../api";
import { checkSessionForRequest } from "../../api/session-for-request";
import {
	deleteSessionCookie,
	expireCookie,
	parseCookies,
	parseSetCookieHeader,
	SECURE_COOKIE_PREFIX,
	setSessionCookie,
} from "../../cookies";
import { parseSessionOutput, parseUserOutput } from "../../db/schema";
import { isAPIError } from "../../utils/is-api-error";
import { PACKAGE_VERSION } from "../../version";

declare module "@better-auth/core" {
	interface BetterAuthPluginRegistry<AuthOptions, Options> {
		"multi-session": {
			creator: typeof multiSession;
		};
	}
}

export interface MultiSessionConfig {
	/**
	 * The maximum number of sessions a user can have
	 * at a time
	 * @default 5
	 */
	maximumSessions?: number | undefined;
}

import { MULTI_SESSION_ERROR_CODES as ERROR_CODES } from "./error-codes";

export { MULTI_SESSION_ERROR_CODES as ERROR_CODES } from "./error-codes";

const setActiveSessionBodySchema = z.object({
	sessionToken: z.string().meta({
		description: "The session token to set as active",
	}),
});

const revokeDeviceSessionBodySchema = z.object({
	sessionToken: z.string().meta({
		description: "The session token to revoke",
	}),
});

/**
 * The live sessions for `tokens` that every plugin accepts for this request,
 * in the order of `tokens`.
 */
async function findAcceptedSessions(
	ctx: GenericEndpointContext,
	tokens: string[],
	options?: { onlyActiveSessions?: boolean },
) {
	const stored = await ctx.context.internalAdapter.findSessions(
		tokens,
		options,
	);
	const results = await Promise.all(
		stored.map((session) => checkSessionForRequest(ctx, session)),
	);
	return results.flatMap((result) =>
		result.status === "accepted"
			? [{ session: result.session, user: result.user }]
			: [],
	);
}

export const multiSession = (options?: MultiSessionConfig | undefined) => {
	const opts = {
		maximumSessions: 5,
		...options,
	};

	const isMultiSessionCookie = (key: string) => key.includes("_multi-");

	return {
		id: "multi-session",
		version: PACKAGE_VERSION,
		endpoints: {
			/**
			 * ### Endpoint
			 *
			 * GET `/multi-session/list-device-sessions`
			 *
			 * ### API Methods
			 *
			 * **server:**
			 * `auth.api.listDeviceSessions`
			 *
			 * **client:**
			 * `authClient.multiSession.listDeviceSessions`
			 *
			 * @see [Read our docs to learn more.](https://better-auth.com/docs/plugins/multi-session#api-method-multi-session-list-device-sessions)
			 */
			listDeviceSessions: createAuthEndpoint(
				"/multi-session/list-device-sessions",
				{
					method: "GET",
					requireHeaders: true,
				},
				async (ctx) => {
					const cookieHeader = ctx.headers?.get("cookie");
					if (!cookieHeader) return ctx.json([]);

					const cookies = Object.fromEntries(parseCookies(cookieHeader));
					const sessionTokens = (
						await Promise.all(
							Object.entries(cookies)
								.filter(([key]) => isMultiSessionCookie(key))
								.map(
									async ([key]) =>
										await ctx.getSignedCookie(key, ctx.context.secret),
								),
						)
					).filter((v) => typeof v === "string");

					if (!sessionTokens.length) return ctx.json([]);
					const validSessions = await findAcceptedSessions(ctx, sessionTokens, {
						onlyActiveSessions: true,
					});
					const uniqueUserSessions = validSessions.reduce(
						(acc, session) => {
							if (!acc.find((s) => s.user.id === session.user.id)) {
								acc.push(session);
							}
							return acc;
						},
						[] as typeof validSessions,
					);
					return ctx.json(
						uniqueUserSessions.map((item) => ({
							session: parseSessionOutput(ctx.context.options, item.session),
							user: parseUserOutput(ctx.context.options, item.user),
						})),
					);
				},
			),
			/**
			 * ### Endpoint
			 *
			 * POST `/multi-session/set-active`
			 *
			 * ### API Methods
			 *
			 * **server:**
			 * `auth.api.setActiveSession`
			 *
			 * **client:**
			 * `authClient.multiSession.setActive`
			 *
			 * @see [Read our docs to learn more.](https://better-auth.com/docs/plugins/multi-session#api-method-multi-session-set-active)
			 */
			setActiveSession: createAuthEndpoint(
				"/multi-session/set-active",
				{
					method: "POST",
					body: setActiveSessionBodySchema,
					requireHeaders: true,
					metadata: {
						openapi: {
							description: "Set the active session",
							responses: {
								200: {
									description: "Success",
									content: {
										"application/json": {
											schema: {
												type: "object",
												properties: {
													session: {
														$ref: "#/components/schemas/Session",
													},
												},
											},
										},
									},
								},
							},
						},
					},
				},
				async (ctx) => {
					const sessionToken = ctx.body.sessionToken;
					const multiSessionCookieName = `${
						ctx.context.authCookies.sessionToken.name
					}_multi-${sessionToken.toLowerCase()}`;
					const sessionCookie = await ctx.getSignedCookie(
						multiSessionCookieName,
						ctx.context.secret,
					);
					if (!sessionCookie) {
						throw APIError.from(
							"UNAUTHORIZED",
							ERROR_CODES.INVALID_SESSION_TOKEN,
						);
					}
					// The signed cookie value is the authoritative token; act on it, not
					// on the request body. The signature covers the cookie value, not its
					// name, so a request must not be able to pair a validly-signed cookie
					// with a different token to activate a session it does not hold a
					// cookie for.
					const result = await findSessionForRequest(ctx, sessionCookie);
					if (result.status !== "accepted") {
						// A rejected session keeps its cookie, so the account stays
						// listed in this browser.
						if (result.status !== "rejected") {
							expireCookie(ctx, {
								name: multiSessionCookieName,
								attributes: ctx.context.authCookies.sessionToken.attributes,
							});
						}
						throw APIError.from(
							"UNAUTHORIZED",
							ERROR_CODES.INVALID_SESSION_TOKEN,
						);
					}
					const { session, user } = result;
					await setSessionCookie(ctx, { session, user });
					return ctx.json({
						session: parseSessionOutput(ctx.context.options, session),
						user: parseUserOutput(ctx.context.options, user),
					});
				},
			),
			/**
			 * ### Endpoint
			 *
			 * POST `/multi-session/revoke`
			 *
			 * ### API Methods
			 *
			 * **server:**
			 * `auth.api.revokeDeviceSession`
			 *
			 * **client:**
			 * `authClient.multiSession.revoke`
			 *
			 * @see [Read our docs to learn more.](https://better-auth.com/docs/plugins/multi-session#api-method-multi-session-revoke)
			 */
			revokeDeviceSession: createAuthEndpoint(
				"/multi-session/revoke",
				{
					method: "POST",
					body: revokeDeviceSessionBodySchema,
					requireHeaders: true,
					use: [sessionMiddleware],
					metadata: {
						openapi: {
							description: "Revoke a device session",
							responses: {
								200: {
									description: "Success",
									content: {
										"application/json": {
											schema: {
												type: "object",
												properties: {
													status: {
														type: "boolean",
													},
												},
											},
										},
									},
								},
							},
						},
					},
				},
				async (ctx) => {
					const sessionToken = ctx.body.sessionToken;
					const multiSessionCookieName = `${
						ctx.context.authCookies.sessionToken.name
					}_multi-${sessionToken.toLowerCase()}`;
					const sessionCookie = await ctx.getSignedCookie(
						multiSessionCookieName,
						ctx.context.secret,
					);
					if (!sessionCookie) {
						throw APIError.from(
							"UNAUTHORIZED",
							ERROR_CODES.INVALID_SESSION_TOKEN,
						);
					}

					// Revoke the session proven by the signed cookie value, not the
					// request-named token, so possession of one valid multi-session
					// cookie cannot revoke a different session.
					// A session that is not accepted for this request, such as one sent
					// with a copied cookie, is not revoked.
					const { status } = await findSessionForRequest(ctx, sessionCookie);
					if (status === "rejected") {
						throw APIError.from(
							"UNAUTHORIZED",
							ERROR_CODES.INVALID_SESSION_TOKEN,
						);
					}
					await ctx.context.internalAdapter.deleteSession(sessionCookie);
					expireCookie(ctx, {
						name: multiSessionCookieName,
						attributes: ctx.context.authCookies.sessionToken.attributes,
					});
					const isActive = ctx.context.session?.session.token === sessionCookie;
					if (!isActive) return ctx.json({ status: true });

					const cookieHeader = ctx.headers?.get("cookie");
					if (cookieHeader) {
						const cookies = Object.fromEntries(parseCookies(cookieHeader));

						const sessionTokens = (
							await Promise.all(
								Object.entries(cookies)
									.filter(([key]) => isMultiSessionCookie(key))
									.map(
										async ([key]) =>
											await ctx.getSignedCookie(key, ctx.context.secret),
									),
							)
						).filter((v) => typeof v === "string");

						if (sessionTokens.length > 0) {
							const validSessions = await findAcceptedSessions(
								ctx,
								sessionTokens,
							);

							if (validSessions.length > 0) {
								const nextSession = validSessions[0]!;
								await setSessionCookie(ctx, nextSession);
							} else {
								deleteSessionCookie(ctx);
							}
						} else {
							deleteSessionCookie(ctx);
						}
					} else {
						deleteSessionCookie(ctx);
					}
					return ctx.json({
						status: true,
					});
				},
			),
		},
		hooks: {
			after: [
				{
					matcher: () => true,
					handler: createAuthMiddleware(async (ctx) => {
						const cookieString = ctx.context.responseHeaders?.get("set-cookie");
						if (!cookieString) return;
						const newSession = ctx.context.newSession;
						if (!newSession) return;

						const sessionCookieConfig = ctx.context.authCookies.sessionToken;
						const sessionToken = newSession.session.token;
						const cookieName = `${sessionCookieConfig.name}_multi-${sessionToken.toLowerCase()}`;

						const setCookies = parseSetCookieHeader(cookieString);
						const cookies = parseCookies(ctx.headers?.get("cookie") || "");
						if (setCookies.get(cookieName) || cookies.get(cookieName)) return;

						const multiSessionKeys = Object.keys(
							Object.fromEntries(cookies),
						).filter(isMultiSessionCookie);

						const tokensToDelete: string[] = [];
						for (const key of multiSessionKeys) {
							const token = await ctx.getSignedCookie(key, ctx.context.secret);
							if (!token) continue;
							// A session that a plugin rejects for this request, or fails to
							// check, is left alone so it cannot fail this sign-in.
							const result = await findSessionForRequest(ctx, token).catch(
								(e) => {
									ctx.context.logger.error(
										"Failed to check a previous session during sign-in",
										e,
									);
									return null;
								},
							);
							if (
								(result?.status === "accepted" ||
									result?.status === "expired") &&
								result.user.id === newSession.user.id
							) {
								tokensToDelete.push(token);
								ctx.setCookie(key, "", {
									...sessionCookieConfig.attributes,
									maxAge: 0,
								});
							}
						}
						if (tokensToDelete.length > 0) {
							await ctx.context.internalAdapter.deleteSessions(tokensToDelete);
						}

						const currentCount =
							multiSessionKeys.length -
							tokensToDelete.length +
							(cookieString.includes(sessionCookieConfig.name) ? 1 : 0);

						if (currentCount > opts.maximumSessions) return;

						await ctx.setSignedCookie(
							cookieName,
							sessionToken,
							ctx.context.secret,
							sessionCookieConfig.attributes,
						);
					}),
				},
				{
					matcher: (context) => context.path === "/sign-out",
					handler: createAuthMiddleware(async (ctx) => {
						// A sign-out that failed changed nothing, so neither does this.
						if (isAPIError(ctx.context.returned)) return;
						const cookieHeader = ctx.headers?.get("cookie");
						if (!cookieHeader) return;
						const cookies = Object.fromEntries(parseCookies(cookieHeader));
						const multiSessionKeys = Object.keys(cookies).filter((key) =>
							isMultiSessionCookie(key),
						);
						const verified = (
							await Promise.all(
								multiSessionKeys.map(async (key) => {
									const token = await ctx.getSignedCookie(
										key,
										ctx.context.secret,
									);
									return token ? { key, token } : null;
								}),
							)
						).filter((v) => v !== null);
						if (verified.length === 0) return;
						// This browser is signed out of every session it holds.
						for (const { key } of verified) {
							expireCookie(ctx, {
								name: key
									.toLowerCase()
									.replace(
										SECURE_COOKIE_PREFIX.toLowerCase(),
										SECURE_COOKIE_PREFIX,
									),
								attributes: ctx.context.authCookies.sessionToken.attributes,
							});
						}
						// With a plugin that checks sessions per request, only sessions
						// that were read and accepted are deleted. A session that a plugin
						// rejects, or that could not be read or checked, might belong to
						// another device. Without such a plugin, every signed session is
						// deleted, even when the read fails.
						const checksSessions = (ctx.context.options.plugins ?? []).some(
							(plugin) => plugin.validateSession,
						);
						const tokens = verified.map((v) => v.token);
						const stored = await ctx.context.internalAdapter
							.findSessions(tokens)
							.catch((e) => {
								ctx.context.logger.error(
									"Failed to read sessions during sign-out",
									e,
								);
								return null;
							});
						if (!stored && checksSessions) return;
						const deletable = new Set<string>();
						await Promise.all(
							(stored ?? []).map(async (session) => {
								const status = await checkSessionForRequest(ctx, session).then(
									(result) => result.status,
									(e) => {
										ctx.context.logger.error(
											"Failed to check sessions during sign-out",
											e,
										);
										return "failed" as const;
									},
								);
								if (status !== "rejected" && status !== "failed") {
									deletable.add(session.session.token);
								}
							}),
						);
						const tokensToDelete = checksSessions
							? tokens.filter((token) => deletable.has(token))
							: tokens;
						if (tokensToDelete.length > 0) {
							await ctx.context.internalAdapter.deleteSessions(tokensToDelete);
						}
					}),
				},
			],
		},
		options,
		$ERROR_CODES: ERROR_CODES,
	} satisfies BetterAuthPlugin;
};
