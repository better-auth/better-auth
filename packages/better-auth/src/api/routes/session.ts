import type {
	BetterAuthOptions,
	GenericEndpointContext,
} from "@better-auth/core";
import {
	createAuthEndpoint,
	createAuthMiddleware,
} from "@better-auth/core/api";
import { APIError, BASE_ERROR_CODES } from "@better-auth/core/error";
import { mapConcurrent } from "@better-auth/core/utils/async";

import * as z from "zod";
import { hasServerSessionStore } from "../../context/store-capabilities";
import {
	createSessionStore,
	decodeCookieCache,
	deleteSessionCookie,
	expireCookie,
	getChunkedCookie,
	readSignedCookie,
	renewRotatedSessionCookies,
	setCookieCache,
	setSessionCookie,
} from "../../cookies";
import { getSessionQuerySchema } from "../../cookies/session-store";
import { parseSessionOutput, parseUserOutput } from "../../db";
import type { Prettify, Session, User } from "../../types";
import { getDate } from "../../utils/date";
import { isAPIError } from "../../utils/is-api-error";
import { getSessionSource, recordSessionSource } from "../state/session-source";
import { getShouldSkipSessionRefresh } from "../state/should-session-refresh";

export const getSession = <Option extends BetterAuthOptions>() =>
	createAuthEndpoint(
		"/get-session",
		{
			method: ["GET", "POST"],
			operationId: "getSession",
			query: getSessionQuerySchema,
			requireHeaders: true,
			// POST only triggers a refresh, so a bodyless one must not hit the media type check.
			disableBody: true,
			metadata: {
				noStore: true,
				openapi: {
					operationId: "getSession",
					description: "Get the current session",
					responses: {
						"200": {
							description: "Success",
							content: {
								"application/json": {
									schema: {
										// better-call's OpenAPI schema type doesn't yet model OAS 3.1 union `type`.
										type: ["object", "null"] as unknown as "object",
										properties: {
											session: {
												$ref: "#/components/schemas/Session",
											},
											user: {
												$ref: "#/components/schemas/User",
											},
										},
										required: ["session", "user"],
									},
								},
							},
						},
					},
				},
			},
		},
		async (
			ctx,
		): Promise<{
			session: Session<Option["session"], Option["plugins"]>;
			user: User<Option["user"], Option["plugins"]>;
		} | null> => {
			// Hooks may read the session only when this request returns one.
			ctx.context.session = null;

			const deferSessionRefresh =
				ctx.context.options.session?.deferSessionRefresh;
			const isPostRequest = ctx.method === "POST";

			if (isPostRequest && !deferSessionRefresh) {
				throw APIError.from(
					"METHOD_NOT_ALLOWED",
					BASE_ERROR_CODES.METHOD_NOT_ALLOWED_DEFER_SESSION_REQUIRED,
				);
			}

			try {
				const cookieCacheEnabled =
					ctx.context.options.session?.cookieCache?.enabled === true;
				const sessionTokenCookie = await readSignedCookie(
					ctx,
					ctx.context.authCookies.sessionToken.name,
				);
				const sessionCookieToken =
					sessionTokenCookie && sessionTokenCookie.value;

				if (!sessionCookieToken && cookieCacheEnabled) {
					return null;
				}

				const sessionDataCookie = getChunkedCookie(
					ctx,
					ctx.context.authCookies.sessionData.name,
				);
				if (sessionDataCookie && !cookieCacheEnabled) {
					const sessionStore = createSessionStore(
						ctx.context.authCookies.sessionData.name,
						ctx.context.authCookies.sessionData.attributes,
						ctx,
					);
					sessionStore.setCookies(sessionStore.clean());
				}
				if (!sessionTokenCookie || !sessionCookieToken) {
					return null;
				}

				const shouldUseCookieCache =
					cookieCacheEnabled && !ctx.query?.disableCookieCache;
				const sessionDataPayload =
					shouldUseCookieCache && sessionDataCookie
						? await decodeCookieCache(ctx, sessionDataCookie)
						: null;
				if (shouldUseCookieCache && sessionDataCookie && !sessionDataPayload) {
					expireCookie(ctx, ctx.context.authCookies.sessionData);
				}

				const dontRememberMeCookie = await readSignedCookie(
					ctx,
					ctx.context.authCookies.dontRememberToken.name,
				);
				const dontRememberMe =
					dontRememberMeCookie && dontRememberMeCookie.value;
				const renewRotatedCookies = (expiresAt: Date | string | number) =>
					renewRotatedSessionCookies(ctx, {
						sessionToken: sessionTokenCookie,
						dontRememberMe: dontRememberMeCookie,
						cookieCache: sessionDataPayload,
						expiresAt,
					});

				/**
				 * If session data is present in the cookie, check if it should be used or refreshed
				 */
				if (sessionDataPayload?.session) {
					const session = sessionDataPayload.session;
					// Without a server-side store the signed cookie is the session record.
					const cookieSource = hasServerSessionStore(ctx.context.options)
						? "cookie-cache"
						: "stateless-cookie";

					let shouldExpireCookieCache =
						session.session.token !== sessionCookieToken;

					if (!shouldExpireCookieCache) {
						const versionConfig =
							ctx.context.options.session?.cookieCache?.version;
						let expectedVersion = "1";
						if (versionConfig) {
							if (typeof versionConfig === "string") {
								expectedVersion = versionConfig;
							} else if (typeof versionConfig === "function") {
								const result = versionConfig(session.session, session.user);
								expectedVersion =
									result instanceof Promise ? await result : result;
							}
						}

						const cookieVersion = session.version || "1";
						shouldExpireCookieCache = cookieVersion !== expectedVersion;
					}

					if (!shouldExpireCookieCache) {
						const now = Date.now();
						const cachedSessionExpiresAt = new Date(
							session.session.expiresAt as unknown as string | number | Date,
						).getTime();
						shouldExpireCookieCache =
							sessionDataPayload.expiresAt < now ||
							!Number.isFinite(cachedSessionExpiresAt) ||
							cachedSessionExpiresAt < now;
					}

					if (shouldExpireCookieCache) {
						expireCookie(ctx, ctx.context.authCookies.sessionData);
					} else {
						// Check if the cookie cache needs to be refreshed based on refreshCache
						const cookieRefreshCache =
							ctx.context.sessionConfig.cookieRefreshCache;

						if (cookieRefreshCache === false) {
							// If refreshCache is disabled, return the session from cookie as-is
							ctx.context.session = session;
							await recordSessionSource(session.session.token, cookieSource);
							// Parse session and user to ensure additionalFields are included
							// Rehydrate date fields from JSON strings before parsing
							const parsedSession = parseSessionOutput(ctx.context.options, {
								...session.session,
								expiresAt: new Date(session.session.expiresAt),
								createdAt: new Date(session.session.createdAt),
								updatedAt: new Date(session.session.updatedAt),
							});
							const parsedUser = parseUserOutput(ctx.context.options, {
								...session.user,
								createdAt: new Date(session.user.createdAt),
								updatedAt: new Date(session.user.updatedAt),
							});
							await renewRotatedCookies(session.session.expiresAt);
							return ctx.json({
								session: parsedSession,
								user: parsedUser,
							} as {
								session: Session<Option["session"], Option["plugins"]>;
								user: User<Option["user"], Option["plugins"]>;
							});
						}

						const timeUntilExpiry = sessionDataPayload.expiresAt - Date.now();
						const updateAge = cookieRefreshCache.updateAge * 1000; // Convert to milliseconds
						const shouldSkipSessionRefresh =
							await getShouldSkipSessionRefresh();

						if (timeUntilExpiry < updateAge && !shouldSkipSessionRefresh) {
							const refreshedSession = {
								session: {
									...session.session,
								},
								user: session.user,
								updatedAt: Date.now(),
							};

							// Set the refreshed cookie cache
							await setCookieCache(ctx, refreshedSession, !!dontRememberMe);

							// Also refresh the session_token cookie expiry
							const sessionTokenOptions =
								ctx.context.authCookies.sessionToken.attributes;
							const sessionTokenMaxAge = dontRememberMe
								? undefined
								: ctx.context.sessionConfig.expiresIn;
							await ctx.setSignedCookie(
								ctx.context.authCookies.sessionToken.name,
								session.session.token,
								ctx.context.secret,
								{
									...sessionTokenOptions,
									maxAge: sessionTokenMaxAge,
								},
							);

							// Parse session and user to ensure additionalFields are included
							// Rehydrate date fields from JSON strings before parsing
							const parsedRefreshedSession = parseSessionOutput(
								ctx.context.options,
								{
									...refreshedSession.session,
									expiresAt: new Date(refreshedSession.session.expiresAt),
									createdAt: new Date(refreshedSession.session.createdAt),
									updatedAt: new Date(refreshedSession.session.updatedAt),
								},
							);
							const parsedRefreshedUser = parseUserOutput(ctx.context.options, {
								...refreshedSession.user,
								createdAt: new Date(refreshedSession.user.createdAt),
								updatedAt: new Date(refreshedSession.user.updatedAt),
							});
							ctx.context.session = {
								session: parsedRefreshedSession,
								user: parsedRefreshedUser,
							};
							await recordSessionSource(session.session.token, cookieSource);
							await renewRotatedCookies(session.session.expiresAt);
							return ctx.json({
								session: parsedRefreshedSession,
								user: parsedRefreshedUser,
							} as {
								session: Session<Option["session"], Option["plugins"]>;
								user: User<Option["user"], Option["plugins"]>;
							});
						}

						// Parse session and user to ensure additionalFields are included
						const parsedSession = parseSessionOutput(ctx.context.options, {
							...session.session,
							expiresAt: new Date(session.session.expiresAt),
							createdAt: new Date(session.session.createdAt),
							updatedAt: new Date(session.session.updatedAt),
						});
						const parsedUser = parseUserOutput(ctx.context.options, {
							...session.user,
							createdAt: new Date(session.user.createdAt),
							updatedAt: new Date(session.user.updatedAt),
						});
						ctx.context.session = {
							session: parsedSession,
							user: parsedUser,
						};
						await recordSessionSource(session.session.token, cookieSource);
						await renewRotatedCookies(session.session.expiresAt);
						return ctx.json({
							session: parsedSession,
							user: parsedUser,
						} as {
							session: Session<Option["session"], Option["plugins"]>;
							user: User<Option["user"], Option["plugins"]>;
						});
					}
				}

				const session =
					await ctx.context.internalAdapter.findSession(sessionCookieToken);
				if (!session || session.session.expiresAt < new Date()) {
					deleteSessionCookie(ctx);
					if (session) {
						/**
						 * if session expired clean up the session
						 * Only delete on POST when deferSessionRefresh is enabled
						 */
						if (!deferSessionRefresh || isPostRequest) {
							await ctx.context.internalAdapter.deleteSession(
								session.session.token,
							);
						}
					}
					return ctx.json(null);
				}
				ctx.context.session = session;
				await recordSessionSource(session.session.token, "store");
				/**
				 * We don't need to update the session if the user doesn't want to be remembered
				 * or if the session refresh is disabled
				 */
				if (dontRememberMe || ctx.query?.disableRefresh) {
					// Parse session and user to ensure additionalFields are included
					const parsedSession = parseSessionOutput(
						ctx.context.options,
						session.session,
					);
					const parsedUser = parseUserOutput(ctx.context.options, session.user);
					await renewRotatedCookies(session.session.expiresAt);
					return ctx.json({
						session: parsedSession,
						user: parsedUser,
					} as {
						session: Session<Option["session"], Option["plugins"]>;
						user: User<Option["user"], Option["plugins"]>;
					});
				}
				const expiresIn = ctx.context.sessionConfig.expiresIn;
				const updateAge = ctx.context.sessionConfig.updateAge;
				/**
				 * Calculate last updated date to throttle write updates to database
				 * Formula: ({expiry date} - sessionMaxAge) + sessionUpdateAge
				 *
				 * e.g. ({expiry date} - 30 days) + 1 hour
				 *
				 * inspired by: https://github.com/nextauthjs/next-auth/blob/main/packages/core/src/lib/actions/session.ts
				 */
				const sessionIsDueToBeUpdatedDate =
					session.session.expiresAt.valueOf() -
					expiresIn * 1000 +
					updateAge * 1000;
				const shouldBeUpdated = sessionIsDueToBeUpdatedDate <= Date.now();
				const disableRefresh =
					ctx.query?.disableRefresh ||
					ctx.context.options.session?.disableSessionRefresh;
				const shouldSkipSessionRefresh = await getShouldSkipSessionRefresh();
				const needsRefresh =
					shouldBeUpdated && !disableRefresh && !shouldSkipSessionRefresh;

				/**
				 * When deferSessionRefresh is enabled and this is a GET request,
				 * return the session without performing writes, but include needsRefresh flag
				 */
				if (deferSessionRefresh && !isPostRequest) {
					await setCookieCache(ctx, session, !!dontRememberMe);
					const parsedSession = parseSessionOutput(
						ctx.context.options,
						session.session,
					);
					const parsedUser = parseUserOutput(ctx.context.options, session.user);
					await renewRotatedCookies(session.session.expiresAt);
					return ctx.json({
						session: parsedSession,
						user: parsedUser,
						needsRefresh,
					} as unknown as {
						session: Session<Option["session"], Option["plugins"]>;
						user: User<Option["user"], Option["plugins"]>;
					});
				}

				if (needsRefresh) {
					const updatedSession =
						await ctx.context.internalAdapter.updateSession(
							session.session.token,
							{
								expiresAt: getDate(ctx.context.sessionConfig.expiresIn, "sec"),
								updatedAt: new Date(),
							},
						);
					if (!updatedSession) {
						/**
						 * Handle case where session update fails (e.g., concurrent deletion)
						 */
						deleteSessionCookie(ctx);
						throw APIError.from(
							"UNAUTHORIZED",
							BASE_ERROR_CODES.FAILED_TO_GET_SESSION,
						);
					}
					const maxAge = ctx.context.sessionConfig.expiresIn;
					await setSessionCookie(
						ctx,
						{
							session: updatedSession,
							user: session.user,
						},
						false,
						{
							maxAge,
						},
					);

					// Parse session and user to ensure additionalFields are included
					const parsedUpdatedSession = parseSessionOutput(
						ctx.context.options,
						updatedSession,
					);
					const parsedUser = parseUserOutput(ctx.context.options, session.user);
					await renewRotatedCookies(updatedSession.expiresAt);
					return ctx.json({
						session: parsedUpdatedSession,
						user: parsedUser,
					} as unknown as {
						session: Session<Option["session"], Option["plugins"]>;
						user: User<Option["user"], Option["plugins"]>;
					});
				}
				await setCookieCache(ctx, session, !!dontRememberMe);
				// Parse session and user to ensure additionalFields are included
				const parsedSession = parseSessionOutput(
					ctx.context.options,
					session.session,
				);
				const parsedUser = parseUserOutput(ctx.context.options, session.user);
				await renewRotatedCookies(session.session.expiresAt);
				return ctx.json({
					session: parsedSession,
					user: parsedUser,
				} as {
					session: Session<Option["session"], Option["plugins"]>;
					user: User<Option["user"], Option["plugins"]>;
				});
			} catch (error) {
				ctx.context.session = null;
				if (isAPIError(error)) {
					throw error;
				}
				ctx.context.logger.error("INTERNAL_SERVER_ERROR", error);
				throw APIError.from(
					"INTERNAL_SERVER_ERROR",
					BASE_ERROR_CODES.FAILED_TO_GET_SESSION,
					{ cause: error },
				);
			}
		},
	);

/**
 * Whether the deployment keeps sessions in a durable server-side store
 * (a database or secondary storage) rather than only in the signed cookie.
 *
 * Sensitive operations use this to decide whether the cookie cache is merely an
 * optimization that must be bypassed for an authoritative read (`true`), or the
 * only place the session lives and therefore the authority itself (`false`, for
 * stateless / DB-less deployments). Pass the result as `disableCookieCache` so a
 * revoked-but-cached session cannot authorize a sensitive action.
 */
export const isStateful = (ctx: GenericEndpointContext): boolean =>
	hasServerSessionStore(ctx.context.options);

export const getSessionFromCtx = async <
	U extends Record<string, any> = Record<string, any>,
	S extends Record<string, any> = Record<string, any>,
>(
	ctx: GenericEndpointContext,
	config?:
		| {
				disableCookieCache?: boolean;
				disableRefresh?: boolean;
				/**
				 * Accept a session a plugin built without a session-store row, such
				 * as an API-key session, when `disableCookieCache` is `true`.
				 * Without it, such a read returns `null` for these sessions.
				 */
				allowOutsideStore?: boolean;
		  }
		| undefined,
) => {
	if (ctx.context.session) {
		const memoized = ctx.context.session as {
			session: S & Session;
			user: U & User;
		};
		const isStrict =
			config?.disableCookieCache || ctx.query?.disableCookieCache;
		if (!isStrict) {
			return memoized;
		}
		// A strict read reuses the request session only when it came from the
		// store, or from the signed cookie when no store exists. A hook or plugin
		// may have memoized a cookie-cache snapshot that outlived a revocation.
		const source = await getSessionSource(memoized.session?.token);
		if (source === "plugin-synthetic") {
			return config?.disableCookieCache && !config.allowOutsideStore
				? null
				: memoized;
		}
		if (source === "store" || !isStateful(ctx)) {
			return memoized;
		}
		// Revalidate once against the store. The earlier read already handled
		// refresh, so this one must not refresh or rewrite cookies again.
		ctx.context.session = null;
		config = { ...config, disableRefresh: true };
	}

	const session = await getSession()({
		...ctx,
		method: "GET",
		asResponse: false,
		headers: ctx.headers!,
		returnHeaders: true,
		returnStatus: false,
		query: {
			...config,
			...ctx.query,
			// `disableCookieCache`/`disableRefresh` only ever make validation
			// stricter, so OR the caller's intent with the request. A caller that
			// forces strict validation must not be weakened by a request query
			// param (e.g. `?disableCookieCache=`), which the plain merge would let
			// override the forced value back to false.
			disableCookieCache:
				config?.disableCookieCache || ctx.query?.disableCookieCache,
			disableRefresh: config?.disableRefresh || ctx.query?.disableRefresh,
		},
	}).catch((error) => {
		// Adapter/DB failures are APIError INTERNAL_SERVER_ERROR. Swallowing them
		// turned outages into 401 from sessionMiddleware. Keep only unexpected
		// non-API failures as "no session".
		if (isAPIError(error)) {
			throw error;
		}
		return null;
	});
	if (!session) {
		ctx.context.session = null;
		return null;
	}
	if (session.headers) {
		session.headers.forEach((value, key) => {
			const lowerKey = key.toLowerCase();
			// /get-session response cache headers must not leak onto endpoints
			// that resolve the session via getSessionFromCtx.
			if (lowerKey === "cache-control" || lowerKey === "pragma") {
				return;
			}
			if (lowerKey === "set-cookie") {
				ctx.responseHeaders.append(key, value);
			} else {
				ctx.responseHeaders.set(key, value);
			}
		});
	}
	ctx.context.session = session.response;
	return session.response as {
		session: S & Session;
		user: U & User;
	} | null;
};

/**
 * Reads the session from the source that can authorize sensitive work.
 *
 * Stateful deployments reuse the request session only when it was read from
 * the server-side session store, and otherwise re-read the store, because an
 * earlier hook may have populated `ctx.context.session` from cookie cache.
 * Stateless deployments keep the signed cookie as the session record.
 *
 * Sessions a plugin built without a session-store row, such as API-key
 * sessions, are rejected unless `allowOutsideStore` is `true`.
 */
export const getAuthoritativeSessionFromCtx = async <
	U extends Record<string, any> = Record<string, any>,
	S extends Record<string, any> = Record<string, any>,
>(
	ctx: GenericEndpointContext,
	options?: { allowOutsideStore?: boolean } | undefined,
) => {
	const allowOutsideStore = options?.allowOutsideStore === true;
	if (!isStateful(ctx)) {
		const session = await getSessionFromCtx<U, S>(ctx);
		if (
			session &&
			!allowOutsideStore &&
			(await getSessionSource(session.session.token)) === "plugin-synthetic"
		) {
			return null;
		}
		return session;
	}

	return getSessionFromCtx<U, S>(ctx, {
		disableCookieCache: true,
		allowOutsideStore,
	});
};

/**
 * The middleware forces the endpoint to require a valid session.
 */
export const sessionMiddleware = createAuthMiddleware(async (ctx) => {
	const session = await getSessionFromCtx(ctx);
	if (!session?.session) {
		throw APIError.from("UNAUTHORIZED", {
			message: "Unauthorized",
			code: "UNAUTHORIZED",
		});
	}
	return {
		session,
	};
});

/**
 * This middleware forces the endpoint to require a valid authoritative session.
 * This should be used for sensitive operations like password changes, account deletion, etc.
 */
export const sensitiveSessionMiddleware = createAuthMiddleware(async (ctx) => {
	const session = await getAuthoritativeSessionFromCtx(ctx);
	if (!session?.session) {
		throw APIError.from("UNAUTHORIZED", {
			message: "Unauthorized",
			code: "UNAUTHORIZED",
		});
	}
	return {
		session,
	};
});

/**
 * This middleware allows you to call the endpoint on the client if session is valid.
 * However, if called on the server, no session is required.
 */
export const requestOnlySessionMiddleware = createAuthMiddleware(
	async (ctx) => {
		const session = await getSessionFromCtx(ctx);
		if (!session?.session && (ctx.request || ctx.headers)) {
			throw APIError.from("UNAUTHORIZED", {
				message: "Unauthorized",
				code: "UNAUTHORIZED",
			});
		}
		return { session };
	},
);

/**
 * This middleware forces the endpoint to require a valid session,
 * as well as making sure the session is fresh before proceeding.
 *
 * Session freshness check will be skipped if the session config's freshAge
 * is set to 0
 */
export const freshSessionMiddleware = createAuthMiddleware(async (ctx) => {
	// Fresh routes expose or remove credentials, so a revoked cached session or
	// an API-key session, whose `createdAt` is always now, must not pass.
	const session = await getAuthoritativeSessionFromCtx(ctx);
	if (!session?.session) {
		throw APIError.from("UNAUTHORIZED", {
			message: "Unauthorized",
			code: "UNAUTHORIZED",
		});
	}
	if (ctx.context.sessionConfig.freshAge !== 0) {
		const createdAt = new Date(session.session.createdAt).getTime();
		const freshAge = ctx.context.sessionConfig.freshAge * 1000;
		if (Date.now() - createdAt >= freshAge) {
			throw APIError.from("FORBIDDEN", BASE_ERROR_CODES.SESSION_NOT_FRESH);
		}
	}
	return {
		session,
	};
});
/**
 * user active sessions list
 */
export const listSessions = <Option extends BetterAuthOptions>() =>
	createAuthEndpoint(
		"/list-sessions",
		{
			method: "GET",
			operationId: "listUserSessions",
			use: [freshSessionMiddleware],
			requireHeaders: true,
			metadata: {
				noStore: true,
				openapi: {
					operationId: "listUserSessions",
					description: "List all active sessions for the user",
					responses: {
						"200": {
							description: "Success",
							content: {
								"application/json": {
									schema: {
										type: "array",
										items: {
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
		async (ctx) => {
			try {
				const sessions = await ctx.context.internalAdapter.listSessions(
					ctx.context.session.user.id,
					{ onlyActiveSessions: true },
				);
				const activeSessions = sessions.filter((session) => {
					return session.expiresAt > new Date();
				});
				return ctx.json(
					activeSessions.map((session) =>
						parseSessionOutput(ctx.context.options, session),
					) as unknown as Prettify<
						Session<Option["session"], Option["plugins"]>
					>[],
				);
			} catch (error) {
				if (isAPIError(error)) {
					throw error;
				}
				ctx.context.logger.error("Failed to list sessions", error);
				throw APIError.from(
					"INTERNAL_SERVER_ERROR",
					{
						message: "Internal Server Error",
						code: "INTERNAL_SERVER_ERROR",
					},
					{ cause: error },
				);
			}
		},
	);

/**
 * revoke a single session
 */
export const revokeSession = createAuthEndpoint(
	"/revoke-session",
	{
		method: "POST",
		body: z.object({
			token: z.string().meta({
				description: "The token to revoke",
			}),
		}),
		use: [sensitiveSessionMiddleware],
		requireHeaders: true,
		metadata: {
			openapi: {
				description: "Revoke a single session",
				requestBody: {
					content: {
						"application/json": {
							schema: {
								type: "object",
								properties: {
									token: {
										type: "string",
										description: "The token to revoke",
									},
								},
								required: ["token"],
							},
						},
					},
				},
				responses: {
					"200": {
						description: "Success",
						content: {
							"application/json": {
								schema: {
									type: "object",
									properties: {
										status: {
											type: "boolean",
											description:
												"Indicates if the session was revoked successfully",
										},
									},
									required: ["status"],
								},
							},
						},
					},
				},
			},
		},
	},
	async (ctx) => {
		const token = ctx.body.token;
		try {
			const session = await ctx.context.internalAdapter.findSession(token);

			if (session?.session.userId === ctx.context.session.user.id) {
				await ctx.context.internalAdapter.deleteSession(token);
				const remaining = await ctx.context.internalAdapter.findSession(token);
				if (remaining) {
					return ctx.json({
						status: false,
					});
				}
			}
		} catch (error) {
			if (isAPIError(error)) {
				throw error;
			}
			ctx.context.logger.error(
				error && typeof error === "object" && "name" in error
					? (error.name as string)
					: "",
				error,
			);
			throw APIError.from(
				"INTERNAL_SERVER_ERROR",
				{
					message: "Internal Server Error",
					code: "INTERNAL_SERVER_ERROR",
				},
				{ cause: error },
			);
		}
		if (token === ctx.context.session.session.token) {
			deleteSessionCookie(ctx);
		}
		return ctx.json({
			status: true,
		});
	},
);
/**
 * revoke all user sessions
 */
export const revokeSessions = createAuthEndpoint(
	"/revoke-sessions",
	{
		method: "POST",
		use: [sensitiveSessionMiddleware],
		requireHeaders: true,
		metadata: {
			openapi: {
				description: "Revoke all sessions for the user",
				responses: {
					"200": {
						description: "Success",
						content: {
							"application/json": {
								schema: {
									type: "object",
									properties: {
										status: {
											type: "boolean",
											description:
												"Indicates if all sessions were revoked successfully",
										},
									},
									required: ["status"],
								},
							},
						},
					},
				},
			},
		},
	},
	async (ctx) => {
		try {
			await ctx.context.internalAdapter.deleteUserSessions(
				ctx.context.session.user.id,
			);
		} catch (error) {
			if (isAPIError(error)) {
				throw error;
			}
			ctx.context.logger.error(
				error && typeof error === "object" && "name" in error
					? (error.name as string)
					: "",
				error,
			);
			throw APIError.from(
				"INTERNAL_SERVER_ERROR",
				{
					message: "Internal Server Error",
					code: "INTERNAL_SERVER_ERROR",
				},
				{ cause: error },
			);
		}
		deleteSessionCookie(ctx);
		return ctx.json({
			status: true,
		});
	},
);

export const revokeOtherSessions = createAuthEndpoint(
	"/revoke-other-sessions",
	{
		method: "POST",
		requireHeaders: true,
		use: [sensitiveSessionMiddleware],
		metadata: {
			openapi: {
				description:
					"Revoke all other sessions for the user except the current one",
				responses: {
					"200": {
						description: "Success",
						content: {
							"application/json": {
								schema: {
									type: "object",
									properties: {
										status: {
											type: "boolean",
											description:
												"Indicates if all other sessions were revoked successfully",
										},
									},
									required: ["status"],
								},
							},
						},
					},
				},
			},
		},
	},
	async (ctx) => {
		const session = ctx.context.session;
		if (!session.user) {
			throw APIError.from("UNAUTHORIZED", {
				message: "Unauthorized",
				code: "UNAUTHORIZED",
			});
		}
		try {
			const sessions = await ctx.context.internalAdapter.listSessions(
				session.user.id,
				{ onlyActiveSessions: true },
			);
			const now = new Date();
			const activeSessions = sessions.filter((s) => {
				return s.expiresAt > now;
			});
			const otherSessions = activeSessions.filter(
				(s) => s.token !== ctx.context.session.session.token,
			);
			const deleteErrors: unknown[] = [];
			// Serialize when secondary storage is enabled so active-session index
			// updates do not race; otherwise bound concurrency for large session sets.
			const concurrency = ctx.context.options.secondaryStorage ? 1 : 8;
			await mapConcurrent(
				otherSessions,
				async (otherSession) => {
					try {
						await ctx.context.internalAdapter.deleteSession(otherSession.token);
					} catch (error) {
						deleteErrors.push(error);
					}
				},
				{ concurrency },
			);
			if (deleteErrors.length > 0) {
				if (deleteErrors.every((error) => isAPIError(error))) {
					throw deleteErrors[0];
				}
				if (deleteErrors.length === 1) {
					throw deleteErrors[0];
				}
				throw new AggregateError(
					deleteErrors,
					`Failed to revoke ${deleteErrors.length} sessions`,
				);
			}
			if (otherSessions.length > 0) {
				const remainingSessions =
					await ctx.context.internalAdapter.listSessions(session.user.id, {
						onlyActiveSessions: true,
					});
				const checkTime = new Date();
				const targetedTokens = new Set(otherSessions.map((s) => s.token));
				const stillActive = remainingSessions.some(
					(s) => s.expiresAt > checkTime && targetedTokens.has(s.token),
				);
				if (stillActive) {
					return ctx.json({
						status: false,
					});
				}
			}
			return ctx.json({
				status: true,
			});
		} catch (error) {
			if (isAPIError(error)) {
				throw error;
			}
			ctx.context.logger.error("Failed to revoke other sessions", error);
			throw APIError.from(
				"INTERNAL_SERVER_ERROR",
				{
					message: "Internal Server Error",
					code: "INTERNAL_SERVER_ERROR",
				},
				{ cause: error },
			);
		}
	},
);
