import type { AuthContext, BetterAuthPlugin } from "@better-auth/core";
import { createAuthEndpoint } from "@better-auth/core/api";
import { BASE_ERROR_CODES } from "@better-auth/core/error";
import { parseStringBoolean } from "@better-auth/core/oauth2";
import type { JwksCache } from "@better-auth/core/oauth2/internal";
import {
	createJwksCache,
	verifyGoogleIdTokenWithCache,
} from "@better-auth/core/oauth2/internal";
import type { GoogleProfile } from "@better-auth/core/social-providers";
import { isGoogleHostedDomainAllowed } from "@better-auth/core/social-providers";
import * as z from "zod";
import { APIError } from "../../api";
import {
	consumeNonce,
	issuedNonceResponses,
	issueNonce,
} from "../../api/routes/id-token-nonce";
import { getAwaitableValue } from "../../context/helpers";
import { setSessionCookie } from "../../cookies";
import { parseUserOutput } from "../../db/schema";
import { toOAuthProfileRecord } from "../../oauth2/account-key";
import { OAUTH_CALLBACK_ERROR_CODES } from "../../oauth2/errors";
import { handleOAuthUserInfo } from "../../oauth2/link-account";
import { PACKAGE_VERSION } from "../../version";

declare module "@better-auth/core" {
	interface BetterAuthPluginRegistry<AuthOptions, Options> {
		"one-tap": {
			creator: typeof oneTap;
		};
	}
}

export interface OneTapOptions {
	/**
	 * Disable the signup flow
	 *
	 * @default false
	 */
	disableSignUp?: boolean | undefined;
	/**
	 * Disable the signup flow
	 *
	 * @deprecated Use `disableSignUp` instead.
	 *
	 * @default false
	 */
	disableSignup?: boolean | undefined;
	/**
	 * Google Client ID
	 *
	 * If a client ID is provided in the social provider configuration,
	 * it will be used.
	 */
	clientId?: string | undefined;
}

const oneTapCallbackBodySchema = z.object({
	idToken: z.string().meta({
		description:
			"Google ID token, which the client obtains from the One Tap API",
	}),
	nonce: z.string().meta({
		description:
			"Nonce issued by /one-tap/nonce and passed to Google when the ID token was requested",
	}),
	/**
	 * Sent so the global origin-check middleware validates the post-login
	 * redirect target against `trustedOrigins`. Without it the client performs
	 * an unvalidated `window.location` redirect, which is an open redirect.
	 */
	callbackURL: z
		.string()
		.meta({
			description: "URL to redirect to after a successful sign-in",
		})
		.optional(),
});

const ONE_TAP_NONCE_SCOPE = "one-tap-nonce";

export const oneTap = (options?: OneTapOptions | undefined) =>
	({
		id: "one-tap",
		version: PACKAGE_VERSION,
		init(): ReturnType<NonNullable<BetterAuthPlugin["init"]>> {
			return {
				context: {
					oneTapJwksCache: createJwksCache({ maxEntries: 4 }),
				} as Partial<AuthContext>,
			};
		},
		endpoints: {
			/**
			 * ### Endpoint
			 *
			 * POST `/one-tap/nonce`
			 *
			 * Issues a single-use nonce to pass to Google before requesting the
			 * One Tap ID token. `/one-tap/callback` consumes it and requires the
			 * token's `nonce` claim to match.
			 */
			oneTapNonce: createAuthEndpoint(
				"/one-tap/nonce",
				{
					method: "POST",
					metadata: {
						noStore: true,
						openapi: {
							summary: "Issue a One Tap nonce",
							description:
								"Issue a single-use nonce to bind a Google One Tap ID token to one sign-in",
							responses: issuedNonceResponses,
						},
					},
				},
				async (ctx) =>
					ctx.json({ nonce: await issueNonce(ctx, ONE_TAP_NONCE_SCOPE) }),
			),
			oneTapCallback: createAuthEndpoint(
				"/one-tap/callback",
				{
					method: "POST",
					body: oneTapCallbackBodySchema,
					metadata: {
						openapi: {
							summary: "One tap callback",
							description:
								"Use this endpoint to authenticate with Google One Tap",
							responses: {
								200: {
									description: "Successful response",
									content: {
										"application/json": {
											schema: {
												type: "object",
												properties: {
													session: {
														$ref: "#/components/schemas/Session",
													},
													user: {
														$ref: "#/components/schemas/User",
													},
												},
											},
										},
									},
								},
								400: {
									description: "Invalid token",
								},
							},
						},
					},
				},
				async (ctx) => {
					const { idToken, nonce } = ctx.body;
					await consumeNonce(ctx, ONE_TAP_NONCE_SCOPE, nonce);
					const googleOAuthProvider = await getAwaitableValue(
						ctx.context.socialProviders,
						{ value: "google" },
					);
					const googleProvider =
						typeof ctx.context.options.socialProviders?.google === "function"
							? await ctx.context.options.socialProviders?.google()
							: ctx.context.options.socialProviders?.google;
					// Fail closed on a missing audience: without an expected client ID,
					// jose verifies Google's signature and issuer but not that the token
					// was minted for this relying party, so a token issued to a different
					// Google client would be accepted. Resolve and require it before
					// verification.
					const audience = options?.clientId || googleProvider?.clientId;
					if (!audience || (Array.isArray(audience) && audience.length === 0)) {
						throw new APIError("BAD_REQUEST", {
							message:
								"Google client ID is required for One Tap. Set it on the oneTap plugin (clientId) or on socialProviders.google.",
						});
					}
					const jwksCache = (ctx.context as { oneTapJwksCache?: JwksCache })
						.oneTapJwksCache;
					const payload = (await verifyGoogleIdTokenWithCache({
						token: idToken,
						audience,
						nonce,
						jwksEndpoint: googleProvider?.jwksEndpoint,
						jwksCache,
					})) as Partial<GoogleProfile> | null;
					if (!payload) {
						throw new APIError("BAD_REQUEST", {
							message: "invalid id token",
						});
					}
					if (!payload.sub) {
						throw new APIError("BAD_REQUEST", {
							message: "invalid id token",
						});
					}
					// Apply the configured Google hosted domain (`hd`) so One Tap
					// matches the redirect sign-in flow, which rejects tokens whose
					// `hd` claim is missing or outside the configured restriction.
					const configuredHostedDomain = googleProvider?.hd;
					if (
						!isGoogleHostedDomainAllowed(configuredHostedDomain, payload.hd)
					) {
						ctx.context.logger.error(
							`Google One Tap sign-in rejected: id token hosted domain (hd) "${
								payload.hd ?? "<missing>"
							}" does not satisfy the configured "hd" option "${configuredHostedDomain}".`,
						);
						throw new APIError("BAD_REQUEST", {
							message: "invalid id token",
						});
					}
					// Map the verified token the way the redirect and `signIn.social`
					// flows do, so a configured `mapProfileToUser` or `getUserInfo`
					// applies to One Tap too.
					const providerResult = googleOAuthProvider
						? await googleOAuthProvider.getUserInfo({ idToken })
						: {
								user: {
									name: payload.name,
									email: payload.email,
									image: payload.picture,
									emailVerified:
										parseStringBoolean(payload.email_verified) ?? false,
								},
								data: payload,
							};
					if (!providerResult?.user) {
						throw new APIError("BAD_REQUEST", {
							message: "invalid id token",
						});
					}
					const providerUser = providerResult.user;
					const { sub } = payload;
					const { email: rawEmail, name, image } = providerUser;
					if (typeof rawEmail !== "string" || !rawEmail) {
						throw new APIError("BAD_REQUEST", {
							message: "Email not available in token",
						});
					}
					if (typeof sub !== "string" || !sub) {
						throw new APIError("BAD_REQUEST", {
							message: "invalid id token",
						});
					}
					const email = rawEmail.toLowerCase();

					const emailVerified =
						parseStringBoolean(providerUser.emailVerified) ?? false;

					// Resolve identity through the shared OAuth path so One Tap matches
					// the redirect and `signIn.social` flows: the account that owns the
					// Google `sub` wins, never whichever local user happens to share the
					// token's email.
					const result = await handleOAuthUserInfo(ctx, {
						userInfo: {
							...providerUser,
							id: sub,
							email,
							emailVerified,
							name: typeof name === "string" ? name : "",
							image: typeof image === "string" ? image : undefined,
						},
						account: {
							providerId: "google",
							accountId: sub,
							idToken,
							scope: "openid,profile,email",
						},
						disableSignUp:
							options?.disableSignUp ||
							options?.disableSignup ||
							googleProvider?.disableSignUp,
						overrideUserInfo: googleProvider?.overrideUserInfoOnSignIn,
						source: {
							method: "oauth",
							oauth: {
								providerId: "google",
								profile: toOAuthProfileRecord(providerResult.data),
							},
						},
					});
					if (result.error) {
						if (
							result.error === OAUTH_CALLBACK_ERROR_CODES.EMAIL_NOT_VERIFIED
						) {
							throw APIError.from(
								"FORBIDDEN",
								BASE_ERROR_CODES.EMAIL_NOT_VERIFIED,
							);
						}
						throw new APIError("UNAUTHORIZED", {
							message: result.error,
						});
					}

					await setSessionCookie(ctx, result.data!);
					return ctx.json({
						token: result.data!.session.token,
						user: parseUserOutput(ctx.context.options, result.data!.user),
					});
				},
			),
		},
		options,
	}) satisfies BetterAuthPlugin;
