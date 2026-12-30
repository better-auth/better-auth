/// <reference types="electron" />

import type {
	GenericEndpointContext,
	HookEndpointContext,
} from "@better-auth/core";
import { createAuthMiddleware } from "@better-auth/core/api";
import { APIError, BASE_ERROR_CODES } from "@better-auth/core/error";
import { safeJSONParse } from "@better-auth/core/utils/json";
import { base64Url } from "@better-auth/utils/base64";
import type { BetterAuthPlugin } from "better-auth";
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
	const { cookiePrefix: _, ...opts } = {
		codeExpiresIn: 300, // 5 minutes
		redirectCookieExpiresIn: 120, // 2 minutes
		clientID: "electron",
		...(options || {}),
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

	const handleTransfer = async (
		ctx: GenericEndpointContext,
		payload: {
			client_id: string;
			state: string;
			code_challenge: string;
		},
	) => {
		const { client_id, state, code_challenge } = payload;
		const source = ctx.context.session || ctx.context.newSession;
		if (!source || client_id !== opts.clientID) {
			return null;
		}
		if (!state) {
			throw APIError.from("BAD_REQUEST", ELECTRON_ERROR_CODES.MISSING_STATE);
		}
		if (!code_challenge) {
			throw APIError.from("BAD_REQUEST", ELECTRON_ERROR_CODES.MISSING_PKCE);
		}

		const redirectCookieName = `${ctx.context.options.advanced?.cookiePrefix || "better-auth"}.${opts.clientID}`;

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
						const transferCookie = await ctx.getSignedCookie(
							`${ctx.context.options.advanced?.cookiePrefix || "better-auth"}.transfer_token`,
							ctx.context.secret,
						);
						if (!ctx.context.newSession?.session || !transferCookie) {
							return;
						}

						const cookie = ctx.context.createAuthCookie("transfer_token", {
							maxAge: opts.codeExpiresIn,
						});
						// Refresh the transfer cookie to extend its validity
						// Avoids expiration during multi-step auth flows on active usage
						// Can still expire when no endpoint is hit within the valid period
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
						const querySchema = z.object({
							client_id: z.string(),
							code_challenge: z.string().nonempty(),
							state: z.string().nonempty(),
						});
						const cookie = ctx.context.createAuthCookie("transfer_token", {
							maxAge: opts.codeExpiresIn,
						});
						if (
							ctx.query?.client_id === opts.clientID &&
							(ctx.path.startsWith("/sign-in") ||
								ctx.path.startsWith("/sign-up"))
						) {
							const query = querySchema.safeParse(ctx.query);
							if (query.success) {
								await ctx.setSignedCookie(
									cookie.name,
									JSON.stringify(query.data),
									ctx.context.secret,
									cookie.attributes,
								);
							}
						}

						if (!ctx.context.newSession?.session) {
							return;
						}

						const transferCookie = await ctx.getSignedCookie(
							cookie.name,
							ctx.context.secret,
						);
						ctx.setCookie(cookie.name, "", {
							...cookie.attributes,
							maxAge: 0,
						});
						let transferPayload: z.infer<typeof querySchema> | null = null;
						if (!!transferCookie) {
							const stored = querySchema.safeParse(
								safeJSONParse(transferCookie),
							);
							if (stored.success) {
								transferPayload = stored.data;
							}
						} else {
							const query = querySchema.safeParse(ctx.query);
							if (query.success && query.data.client_id === opts.clientID) {
								transferPayload = query.data;
							}
						}
						if (!transferPayload) {
							return;
						}

						const identifier = await handleTransfer(ctx, transferPayload);
						if (identifier === null) {
							return;
						}

						return ctx.json({
							...(ctx.context.returned ?? {}),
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
		options: opts,
		$ERROR_CODES: ELECTRON_ERROR_CODES,
	} satisfies BetterAuthPlugin;
};

export type * from "./types";
