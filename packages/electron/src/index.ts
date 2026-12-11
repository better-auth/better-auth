/// <reference types="electron" />

import type {
	GenericEndpointContext,
	HookEndpointContext,
} from "@better-auth/core";
import { createAuthMiddleware } from "@better-auth/core/api";
import { APIError, BASE_ERROR_CODES } from "@better-auth/core/error";
import { isAPIError } from "@better-auth/core/utils/is-api-error";
import { safeJSONParse } from "@better-auth/core/utils/json";
import { base64Url } from "@better-auth/utils/base64";
import type { BetterAuthPlugin } from "better-auth";
import { getSignedCookie } from "better-auth/cookies";
import { generateRandomString } from "better-auth/crypto";
import * as z from "zod";
import { ELECTRON_ERROR_CODES } from "./error-codes";
import {
	electronInitOAuthProxy,
	electronToken,
	electronTransferUser,
	hashSessionToken,
} from "./routes";
import type { ElectronOptions } from "./types";
import { PACKAGE_VERSION } from "./version";

declare module "@better-auth/core" {
	interface BetterAuthPluginRegistry<AuthOptions, Options> {
		electron: {
			creator: typeof electron;
		};
	}
}

export const electron = (options?: ElectronOptions | undefined) => {
	const opts = {
		codeExpiresIn: 300, // 5 minutes
		redirectCookieExpiresIn: 120, // 2 minutes
		cookiePrefix: "better-auth",
		...(options || {}),
		clientID: options?.clientID || "electron",
	};

	const hookMatcher = (ctx: HookEndpointContext) => {
		return !!(
			ctx.path?.startsWith("/sign-in") ||
			ctx.path?.startsWith("/sign-up") ||
			ctx.path?.startsWith("/callback") ||
			ctx.path?.startsWith("/magic-link/verify") ||
			ctx.path?.startsWith("/email-otp/verify-email") ||
			ctx.path?.startsWith("/verify-email") ||
			ctx.path?.startsWith("/one-tap/callback") ||
			ctx.path?.startsWith("/passkey/verify-authentication") ||
			ctx.path?.startsWith("/phone-number/verify")
		);
	};

	const querySchema = z.object({
		client_id: z.string(),
		code_challenge: z.string().nonempty(),
		state: z.string().nonempty(),
	});
	const transferSchema = querySchema.extend({
		userId: z.string().optional(),
		expiresAt: z.number(),
	});

	const handleTransfer = async (
		ctx: GenericEndpointContext,
		payload: {
			client_id: string;
			state: string;
			code_challenge: string;
		},
		sourceSession: NonNullable<GenericEndpointContext["context"]["session"]>,
	) => {
		const { client_id, state, code_challenge } = payload;
		if (client_id !== opts.clientID) {
			return null;
		}
		if (!state) {
			throw APIError.from("BAD_REQUEST", ELECTRON_ERROR_CODES.MISSING_STATE);
		}
		if (!code_challenge) {
			throw APIError.from("BAD_REQUEST", ELECTRON_ERROR_CODES.MISSING_PKCE);
		}
		const source = await ctx.context.internalAdapter.findSession(
			sourceSession.session.token,
		);
		if (
			!source ||
			source.user.id !== sourceSession.user.id ||
			new Date(source.session.expiresAt).getTime() <= Date.now()
		) {
			return null;
		}

		const redirectCookieName = `${opts.cookiePrefix}.${opts.clientID}`;

		const identifier = generateRandomString(32, "a-z", "A-Z", "0-9");
		const codeExpiresInMs = opts.codeExpiresIn * 1000;
		const expiresAt = new Date(Date.now() + codeExpiresInMs);
		const verification =
			await ctx.context.internalAdapter.createVerificationValue({
				identifier: `electron:${identifier}`,
				value: JSON.stringify({
					userId: source.user.id,
					// A later hook can still revoke this session (e.g. a pending second factor).
					sourceSessionTokenHash: await hashSessionToken(source.session.token),
					codeChallenge: code_challenge,
					state,
				}),
				expiresAt,
			});
		if (!verification) {
			throw APIError.from(
				"INTERNAL_SERVER_ERROR",
				BASE_ERROR_CODES.FAILED_TO_CREATE_VERIFICATION,
			);
		}

		const redirectToken = base64Url.encode(
			new TextEncoder().encode(JSON.stringify({ identifier, state })),
		);

		ctx.setCookie(redirectCookieName, redirectToken, {
			...ctx.context.authCookies.sessionToken.attributes,
			maxAge: opts.redirectCookieExpiresIn,
			httpOnly: false,
		});

		return identifier;
	};

	return {
		id: "electron",
		version: PACKAGE_VERSION,
		hooks: {
			after: [
				{
					matcher: (ctx) => !hookMatcher(ctx),
					handler: createAuthMiddleware(async (ctx) => {
						const baseCookie = ctx.context.createAuthCookie("transfer_token");
						const transferCookie = await getSignedCookie(ctx, baseCookie.name);
						if (!ctx.context.newSession?.session || !transferCookie) {
							return;
						}

						const parsed = transferSchema.safeParse(
							safeJSONParse(transferCookie),
						);
						if (!parsed.success || parsed.data.expiresAt <= Date.now()) {
							ctx.setCookie(baseCookie.name, "", {
								...baseCookie.attributes,
								maxAge: 0,
							});
							return;
						}
						const remainingSeconds = Math.ceil(
							(parsed.data.expiresAt - Date.now()) / 1000,
						);
						if (remainingSeconds <= 0) {
							ctx.setCookie(baseCookie.name, "", {
								...baseCookie.attributes,
								maxAge: 0,
							});
							return;
						}
						const cookie = ctx.context.createAuthCookie("transfer_token", {
							maxAge: remainingSeconds,
						});
						// Preserve the signed deadline across intermediate session responses
						// without extending it (also re-signing under the current secret).
						await ctx.setSignedCookie(
							cookie.name,
							transferCookie,
							ctx.context.secret,
							cookie.attributes,
						);
					}),
				},
				{
					matcher: hookMatcher,
					handler: createAuthMiddleware(async (ctx) => {
						const returned = ctx.context.returned;
						if (returned instanceof Response) {
							return;
						}
						// Better Call represents endpoint redirects as APIError. Only
						// a 302 with a completed session can continue the transfer.
						if (
							isAPIError(returned) &&
							(returned.statusCode !== 302 || !ctx.context.newSession?.session)
						) {
							return;
						}

						const cookie = ctx.context.createAuthCookie("transfer_token", {
							maxAge: opts.codeExpiresIn,
						});
						const query = querySchema.safeParse(ctx.query);
						const directQuery =
							query.success && query.data.client_id === opts.clientID
								? query.data
								: null;
						const isAuthEntryPath =
							ctx.path.startsWith("/sign-in") ||
							ctx.path.startsWith("/sign-up");

						const sourceSession = ctx.context.newSession;
						if (!sourceSession?.session) {
							if (directQuery && isAuthEntryPath) {
								await ctx.setSignedCookie(
									cookie.name,
									JSON.stringify({
										...directQuery,
										expiresAt: Date.now() + opts.codeExpiresIn * 1000,
									}),
									ctx.context.secret,
									cookie.attributes,
								);
							}
							return;
						}

						const transferCookie =
							directQuery && isAuthEntryPath
								? null
								: await getSignedCookie(ctx, cookie.name);
						const parsedCookie = transferSchema.safeParse(
							transferCookie ? safeJSONParse(transferCookie) : null,
						);
						const transferPayload =
							parsedCookie.success && parsedCookie.data.expiresAt > Date.now()
								? parsedCookie.data
								: directQuery;
						if (
							!transferPayload ||
							transferPayload.client_id !== opts.clientID
						) {
							if (transferCookie !== null) {
								ctx.setCookie(cookie.name, "", {
									...cookie.attributes,
									maxAge: 0,
								});
							}
							return;
						}
						if (
							"userId" in transferPayload &&
							transferPayload.userId &&
							transferPayload.userId !== sourceSession.user.id
						) {
							ctx.setCookie(cookie.name, "", {
								...cookie.attributes,
								maxAge: 0,
							});
							return;
						}

						const identifier = await handleTransfer(
							ctx,
							transferPayload,
							sourceSession,
						);
						if (identifier === null) {
							return;
						}
						ctx.setCookie(cookie.name, "", {
							...cookie.attributes,
							maxAge: 0,
						});
						if (isAPIError(returned)) {
							return;
						}

						return ctx.json({
							...(returned && typeof returned === "object" ? returned : {}),
							electron_authorization_code: identifier,
						});
					}),
				},
			],
		},
		endpoints: {
			electronToken: electronToken(opts),
			electronInitOAuthProxy: electronInitOAuthProxy(opts),
			electronTransferUser: electronTransferUser(opts, {
				handleTransfer,
			}),
		},
		rateLimit: [
			{
				pathMatcher(path) {
					return path === "/electron/init-oauth-proxy";
				},
				window: 10,
				max: 3,
			},
		],
		options: opts,
		$ERROR_CODES: ELECTRON_ERROR_CODES,
	} satisfies BetterAuthPlugin;
};

export type * from "./types";
