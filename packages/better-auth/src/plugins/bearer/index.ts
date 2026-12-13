import type { BetterAuthPlugin } from "@better-auth/core";
import { createAuthMiddleware } from "@better-auth/core/api";
import { APIError } from "@better-auth/core/error";
import { serializeSignedCookie, verifySignedCookieValue } from "better-call";
import { asCredentialNormalizer } from "../../api/dispatch";
import { hasServerSessionStore } from "../../context/store-capabilities";
import { parseSetCookieHeader } from "../../cookies";
import {
	cookieNameRegex,
	HOST_COOKIE_PREFIX,
	parseCookies,
	SECURE_COOKIE_PREFIX,
	stripSecureCookiePrefix,
} from "../../cookies/cookie-utils";
import { getVerificationSecrets } from "../../crypto/secrets";
import { isRequestLike } from "../../utils/url";
import { PACKAGE_VERSION } from "../../version";

declare module "@better-auth/core" {
	interface BetterAuthPluginRegistry<AuthOptions, Options> {
		bearer: {
			creator: typeof bearer;
		};
	}
}

export interface BearerOptions {
	/**
	 * If true, only signed tokens
	 * will be converted to session
	 * cookies
	 *
	 * @default false
	 */
	requireSignature?: boolean | undefined;
}

// RFC 7235: auth-scheme is case-insensitive
const BEARER_SCHEME = "bearer ";

function tryDecode(str: string): string {
	try {
		return decodeURIComponent(str);
	} catch {
		return str;
	}
}

function getEffectiveHeaders(ctx: {
	headers?: Headers | undefined;
	request?: Request | undefined;
}): Headers | undefined {
	if (ctx.headers) {
		return ctx.headers;
	}
	if (isRequestLike(ctx.request)) {
		return ctx.request.headers;
	}
	return undefined;
}

/**
 * Converts bearer token to session cookie
 */
export const bearer = (options?: BearerOptions | undefined) => {
	return {
		id: "bearer",
		version: PACKAGE_VERSION,
		hooks: {
			before: [
				asCredentialNormalizer({
					matcher(context) {
						return Boolean(getEffectiveHeaders(context)?.get("authorization"));
					},
					handler: createAuthMiddleware(async (c) => {
						// Preserve an already-established session on resumed dispatches.
						if (c.context.session) {
							return;
						}
						const requestHeaders = getEffectiveHeaders(c);
						const authHeader = requestHeaders?.get("authorization");
						if (!authHeader || !requestHeaders) {
							return;
						}
						if (
							authHeader.slice(0, BEARER_SCHEME.length).toLowerCase() !==
							BEARER_SCHEME
						) {
							return;
						}
						const token = authHeader.slice(BEARER_SCHEME.length).trim();
						if (!token) {
							return;
						}

						const secrets = getVerificationSecrets(c.context.secretConfig);
						let decodedToken: string;
						let bearerSessionToken: string;

						if (token.includes(".")) {
							decodedToken = token.includes("%") ? tryDecode(token) : token;
							const verifiedBearer = await verifySignedCookieValue(
								decodedToken,
								secrets,
							);
							if (!verifiedBearer) {
								return;
							}
							bearerSessionToken = verifiedBearer.value;
						} else {
							if (options?.requireSignature) {
								return;
							}
							const signed = (
								await serializeSignedCookie("", token, c.context.secret)
							).slice(1);
							decodedToken = tryDecode(signed);
							bearerSessionToken = token;
						}

						const sessionCookieName = c.context.authCookies.sessionToken.name;
						const cookieMap = parseCookies(requestHeaders.get("cookie") || "");
						const rawCookieValue = cookieMap.get(sessionCookieName);
						let verifiedCookieToken: string | undefined;

						if (rawCookieValue) {
							const verifiedCookie = await verifySignedCookieValue(
								rawCookieValue,
								secrets,
							);
							if (verifiedCookie) {
								verifiedCookieToken = verifiedCookie.value;
							}
						}

						if (verifiedCookieToken === bearerSessionToken) {
							if (!c.headers) {
								return {
									context: {
										headers: new Headers(requestHeaders),
									},
								};
							}
							return;
						}

						if (
							verifiedCookieToken &&
							hasServerSessionStore(c.context.options)
						) {
							const activeSessions =
								await c.context.internalAdapter.findSessions(
									[verifiedCookieToken, bearerSessionToken],
									{ onlyActiveSessions: true },
								);
							const activeTokens = new Set(
								activeSessions.map((entry) => entry.session.token),
							);
							const cookieLive = activeTokens.has(verifiedCookieToken);
							const bearerLive = activeTokens.has(bearerSessionToken);

							if (cookieLive && bearerLive) {
								throw new APIError("BAD_REQUEST", {
									code: "CONFLICTING_SESSION_CREDENTIALS",
									message:
										"Conflicting session credentials in Cookie and Authorization headers",
								});
							}
							if (cookieLive && !bearerLive) {
								return;
							}
						}

						const headers = new Headers(requestHeaders);
						const sessionDataName = c.context.authCookies.sessionData.name;
						const sessionDataChunkPrefix = `${sessionDataName}.`;
						const dontRememberName =
							c.context.authCookies.dontRememberToken.name;
						const strippedSessionTokenName =
							stripSecureCookiePrefix(sessionCookieName);

						cookieMap.delete(sessionDataName);
						cookieMap.delete(dontRememberName);
						for (const alternateName of [
							strippedSessionTokenName,
							`${SECURE_COOKIE_PREFIX}${strippedSessionTokenName}`,
							`${HOST_COOKIE_PREFIX}${strippedSessionTokenName}`,
						]) {
							if (alternateName !== sessionCookieName) {
								cookieMap.delete(alternateName);
							}
						}
						for (const key of Array.from(cookieMap.keys())) {
							if (
								key.startsWith(sessionDataChunkPrefix) &&
								/^\d+$/.test(key.slice(sessionDataChunkPrefix.length))
							) {
								cookieMap.delete(key);
							}
						}
						if (cookieNameRegex.test(sessionCookieName)) {
							cookieMap.set(sessionCookieName, decodedToken);
						}
						headers.set(
							"cookie",
							Array.from(
								cookieMap,
								([k, v]) => `${k}=${encodeURIComponent(v)}`,
							).join("; "),
						);
						return {
							context: {
								headers,
							},
						};
					}),
				}),
			],
			after: [
				{
					matcher(context) {
						return true;
					},
					handler: createAuthMiddleware(async (ctx) => {
						const setCookie = ctx.context.responseHeaders?.get("set-cookie");
						if (!setCookie) {
							return;
						}
						const parsedCookies = parseSetCookieHeader(setCookie);
						const cookieName = ctx.context.authCookies.sessionToken.name;
						const sessionCookie = parsedCookies.get(cookieName);
						if (
							!sessionCookie ||
							!sessionCookie.value ||
							sessionCookie["max-age"] === 0
						) {
							return;
						}
						const token = sessionCookie.value;
						const exposedHeaders =
							ctx.context.responseHeaders?.get(
								"access-control-expose-headers",
							) || "";
						const headersSet = new Set(
							exposedHeaders
								.split(",")
								.map((header) => header.trim())
								.filter(Boolean),
						);
						headersSet.add("set-auth-token");
						ctx.setHeader("set-auth-token", token);
						ctx.setHeader(
							"Access-Control-Expose-Headers",
							Array.from(headersSet).join(", "),
						);
					}),
				},
			],
		},
		options,
	} satisfies BetterAuthPlugin;
};
