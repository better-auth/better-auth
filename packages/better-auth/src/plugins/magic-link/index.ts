import type {
	Awaitable,
	BetterAuthPlugin,
	GenericEndpointContext,
} from "@better-auth/core";
import { createAuthEndpoint } from "@better-auth/core/api";
import { APIError, BASE_ERROR_CODES } from "@better-auth/core/error";
import * as z from "zod";
import type { ReauthenticationOptions } from "../../api";
import {
	formCsrfMiddleware,
	originCheck,
	REAUTHENTICATION_ERROR_CODES,
	reauthenticationRecordSchema,
	requireReauthenticationSession,
	startReauthentication,
} from "../../api";
import { setSessionCookie } from "../../cookies";
import { generateRandomString } from "../../crypto";
import {
	parseSessionOutput,
	parseUserOutput,
	revokeUnprovenAccountAccess,
} from "../../db";
import { isAPIError } from "../../utils/is-api-error";
import { PACKAGE_VERSION } from "../../version";
import { defaultKeyHasher } from "./utils";

declare module "@better-auth/core" {
	interface BetterAuthPluginRegistry<AuthOptions, Options> {
		"magic-link": {
			creator: typeof magicLink;
		};
	}
}

export interface MagicLinkOptions {
	/**
	 * Time in seconds until the magic link expires.
	 * @default (60 * 5) // 5 minutes
	 */
	expiresIn?: number | undefined;
	/**
	 * Allowed attempts for verifying the magic link token.
	 *
	 * @deprecated Multi-attempt verification is no longer supported. Each
	 * magic link token is consumed atomically on the first verification call,
	 * so a given token mints at most one session regardless of this value
	 * The option is kept for source compatibility and may be removed in a future
	 * major; any value other than `1` is ignored and emits a `console.warn` at
	 * plugin construction.
	 *
	 * @default 1
	 */
	allowedAttempts?: number;
	/**
	 * Send magic link implementation.
	 */
	sendMagicLink: (
		data: {
			email: string;
			url: string;
			token: string;
			metadata?: Record<string, any>;
		},
		ctx?: GenericEndpointContext | undefined,
	) => Awaitable<void>;
	/**
	 * Disable sign up if user is not found.
	 *
	 * @default false
	 */
	disableSignUp?: boolean | undefined;
	/**
	 * Rate limit configuration.
	 *
	 * @default {
	 *  window: 60,
	 *  max: 5,
	 * }
	 */
	rateLimit?:
		| {
				window: number;
				max: number;
		  }
		| undefined;
	/**
	 * Custom function to generate a token
	 */
	generateToken?: ((email: string) => Awaitable<string>) | undefined;

	/**
	 * This option allows you to configure how the token is stored in your database.
	 * Note: This will not affect the token that's sent, it will only affect the token stored in your database.
	 *
	 * @default "plain"
	 */
	storeToken?:
		| (
				| "plain"
				| "hashed"
				| { type: "custom-hasher"; hash: (token: string) => Promise<string> }
		  )
		| undefined;
	/**
	 * Lets a magic link confirm the identity of a signed-in user instead of
	 * starting a new session. The link must be opened in the browser that
	 * requested it.
	 */
	reauthentication?: ReauthenticationOptions | undefined;
}

const signInMagicLinkBodySchema = z.object({
	email: z.email().meta({
		description: "Email address to send the magic link",
	}),
	name: z
		.string()
		.meta({
			description:
				'User display name. Only used if the user is registering for the first time. Eg: "my-name"',
		})
		.optional(),
	callbackURL: z
		.string()
		.meta({
			description: "URL to redirect after magic link verification",
		})
		.optional(),
	newUserCallbackURL: z
		.string()
		.meta({
			description:
				"URL to redirect after new user signup. Only used if the user is registering for the first time.",
		})
		.optional(),
	errorCallbackURL: z
		.string()
		.meta({
			description: "URL to redirect after error.",
		})
		.optional(),
	metadata: z
		.record(z.string(), z.any())
		.meta({
			description: "Additional metadata to pass to sendMagicLink.",
		})
		.optional(),
});
const magicLinkVerifyQuerySchema = z.object({
	token: z.string().meta({
		description: "Verification token",
	}),
	callbackURL: z
		.string()
		.meta({
			description:
				'URL to redirect after magic link verification, if not provided the user will be redirected to the root URL. Eg: "/dashboard"',
		})
		.optional(),
	errorCallbackURL: z
		.string()
		.meta({
			description: "URL to redirect after error.",
		})
		.optional(),
	newUserCallbackURL: z
		.string()
		.meta({
			description:
				"URL to redirect after new user signup. Only used if the user is registering for the first time.",
		})
		.optional(),
});
// Require the exact record shape even if a custom identifier hasher maps
// different verification purposes to the same storage key.
const magicLinkRecordSchema = z
	.object({
		type: z.literal("magic-link"),
		email: z.email(),
		name: z.string().optional(),
		reauthentication: reauthenticationRecordSchema.optional(),
	})
	.strict();
function parseMagicLinkRecord(value: string) {
	try {
		const parsed: unknown = JSON.parse(value);
		return magicLinkRecordSchema.safeParse(parsed);
	} catch {
		return null;
	}
}

const magicLinkIdentifier = (storedToken: string) =>
	`magic-link:${storedToken}`;
export const magicLink = (options: MagicLinkOptions) => {
	const opts = {
		storeToken: "plain",
		allowedAttempts: 1,
		...options,
	} satisfies MagicLinkOptions;

	if (options.allowedAttempts !== undefined && options.allowedAttempts !== 1) {
		console.warn(
			"[better-auth/magic-link] `allowedAttempts` is ignored: tokens are consumed atomically on the first verification call. Any value other than `1` has no effect; remove the option to silence this warning.",
		);
	}

	async function storeToken(ctx: GenericEndpointContext, token: string) {
		if (opts.storeToken === "hashed") {
			return await defaultKeyHasher(token);
		}
		if (
			typeof opts.storeToken === "object" &&
			"type" in opts.storeToken &&
			opts.storeToken.type === "custom-hasher"
		) {
			return await opts.storeToken.hash(token);
		}
		return token;
	}

	return {
		id: "magic-link",
		version: PACKAGE_VERSION,
		endpoints: {
			/**
			 * ### Endpoint
			 *
			 * POST `/sign-in/magic-link`
			 *
			 * ### API Methods
			 *
			 * **server:**
			 * `auth.api.signInMagicLink`
			 *
			 * **client:**
			 * `authClient.signIn.magicLink`
			 *
			 * @see [Read our docs to learn more.](https://better-auth.com/docs/plugins/sign-in#api-method-sign-in-magic-link)
			 */
			signInMagicLink: createAuthEndpoint(
				"/sign-in/magic-link",
				{
					method: "POST",
					requireHeaders: true,
					use: [formCsrfMiddleware],
					body: signInMagicLinkBodySchema,
					metadata: {
						openapi: {
							operationId: "signInWithMagicLink",
							description: "Sign in with magic link",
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
					const { email, metadata } = ctx.body;

					const reauthentication = await startReauthentication(
						ctx,
						opts.reauthentication,
					);
					if (
						reauthentication &&
						reauthentication.user.email.toLowerCase() !== email.toLowerCase()
					) {
						throw APIError.from(
							"BAD_REQUEST",
							REAUTHENTICATION_ERROR_CODES.REAUTHENTICATION_EMAIL_MISMATCH,
						);
					}

					const verificationToken = opts?.generateToken
						? await opts.generateToken(email)
						: generateRandomString(32, "a-z", "A-Z");
					const storedToken = await storeToken(ctx, verificationToken);
					const verification =
						await ctx.context.internalAdapter.createVerificationValue({
							identifier: magicLinkIdentifier(storedToken),
							value: JSON.stringify({
								type: "magic-link",
								email,
								name: ctx.body.name,
								reauthentication: reauthentication?.record,
							}),
							expiresAt: new Date(
								Math.min(
									Date.now() + (opts.expiresIn || 60 * 5) * 1000,
									reauthentication?.record.expiresAt ??
										Number.POSITIVE_INFINITY,
								),
							),
						});
					if (!verification) {
						throw APIError.from(
							"INTERNAL_SERVER_ERROR",
							BASE_ERROR_CODES.FAILED_TO_CREATE_VERIFICATION,
						);
					}
					const realBaseURL = new URL(ctx.context.baseURL);
					const pathname =
						realBaseURL.pathname === "/" ? "" : realBaseURL.pathname;
					const basePath = pathname ? "" : ctx.context.options.basePath || "";
					const url = new URL(
						`${pathname}${basePath}/magic-link/verify`,
						realBaseURL.origin,
					);
					url.searchParams.set("token", verificationToken);
					url.searchParams.set("callbackURL", ctx.body.callbackURL || "/");
					if (ctx.body.newUserCallbackURL) {
						url.searchParams.set(
							"newUserCallbackURL",
							ctx.body.newUserCallbackURL,
						);
					}
					if (ctx.body.errorCallbackURL) {
						url.searchParams.set("errorCallbackURL", ctx.body.errorCallbackURL);
					}
					await options.sendMagicLink(
						{
							email,
							url: url.toString(),
							token: verificationToken,
							metadata,
						},
						ctx,
					);
					return ctx.json({
						status: true,
					});
				},
			),
			/**
			 * ### Endpoint
			 *
			 * GET `/magic-link/verify`
			 *
			 * ### API Methods
			 *
			 * **server:**
			 * `auth.api.magicLinkVerify`
			 *
			 * **client:**
			 * `authClient.magicLink.verify`
			 *
			 * @see [Read our docs to learn more.](https://better-auth.com/docs/plugins/magic-link#api-method-magic-link-verify)
			 */
			magicLinkVerify: createAuthEndpoint(
				"/magic-link/verify",
				{
					method: "GET",
					query: magicLinkVerifyQuerySchema,
					use: [
						originCheck((ctx) => ctx.query.callbackURL || "/"),
						originCheck((ctx) => ctx.query.newUserCallbackURL || "/"),
						originCheck((ctx) => ctx.query.errorCallbackURL || "/"),
					],
					requireHeaders: true,
					metadata: {
						openapi: {
							operationId: "verifyMagicLink",
							description: "Verify magic link",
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
													user: {
														$ref: "#/components/schemas/User",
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
					const token = ctx.query.token;
					// If the first argument provides the origin, it will ignore the second argument of `new URL`.
					// new URL("http://localhost:3001/hello", "http://localhost:3000").toString()
					// Returns http://localhost:3001/hello
					const callbackURL = new URL(
						ctx.query.callbackURL || "/",
						ctx.context.baseURL,
					).toString();
					const errorCallbackURL = new URL(
						ctx.query.errorCallbackURL || callbackURL,
						ctx.context.baseURL,
					);

					function redirectWithError(
						error: string,
						description?: string | undefined,
					): never {
						errorCallbackURL.searchParams.set("error", error);
						if (description) {
							errorCallbackURL.searchParams.set(
								"error_description",
								description,
							);
						}
						throw ctx.redirect(errorCallbackURL.toString());
					}

					const newUserCallbackURL = new URL(
						ctx.query.newUserCallbackURL || callbackURL,
						ctx.context.baseURL,
					).toString();
					const storedToken = await storeToken(ctx, token);
					const identifier = magicLinkIdentifier(storedToken);
					const pendingValue =
						await ctx.context.internalAdapter.findVerificationValue(identifier);
					// Reject a known cross-purpose collision without consuming the
					// other flow's record. Session issuance still requires atomic
					// consumption and validation of the returned value below.
					const pendingRecord =
						pendingValue && parseMagicLinkRecord(pendingValue.value);
					if (!pendingRecord?.success) {
						redirectWithError("INVALID_TOKEN");
					}
					const redirectWithAPIError = (error: unknown): never => {
						if (isAPIError(error) && error.body?.code) {
							redirectWithError(error.body.code, error.body.message);
						}
						throw error;
					};
					// Check the session before the link is used up, so a link opened in
					// the wrong browser still works in the right one.
					const pendingReauthentication = pendingRecord.data.reauthentication;
					const reauthenticationSession = pendingReauthentication
						? await requireReauthenticationSession(
								ctx,
								pendingReauthentication,
							).catch(redirectWithAPIError)
						: null;
					const tokenValue =
						await ctx.context.internalAdapter.consumeVerificationValue(
							identifier,
						);
					if (!tokenValue) {
						redirectWithError("INVALID_TOKEN");
					}
					const record = parseMagicLinkRecord(tokenValue.value);
					if (!record?.success) {
						redirectWithError("INVALID_TOKEN");
					}
					const { email, name, reauthentication } = record.data;

					if (reauthentication || reauthenticationSession) {
						if (
							!opts.reauthentication ||
							!reauthentication ||
							!reauthenticationSession ||
							reauthentication.sessionId !== pendingReauthentication?.sessionId
						) {
							redirectWithError("INVALID_TOKEN");
						}
						const owner =
							await ctx.context.internalAdapter.findUserByEmail(email);
						if (owner?.user.id !== reauthenticationSession.user.id) {
							const { code, message } =
								REAUTHENTICATION_ERROR_CODES.REAUTHENTICATION_EMAIL_MISMATCH;
							redirectWithError(code, message);
						}
						try {
							await opts.reauthentication.onVerified(
								{
									method: "magic-link",
									session: reauthenticationSession.session,
									user: reauthenticationSession.user,
									authenticatedAt: new Date(),
									data: reauthentication.data,
								},
								ctx,
							);
						} catch (error) {
							redirectWithAPIError(error);
						}
						if (!ctx.query.callbackURL) {
							return ctx.json({
								token: reauthenticationSession.session.token,
								user: parseUserOutput(
									ctx.context.options,
									reauthenticationSession.user,
								),
								session: parseSessionOutput(
									ctx.context.options,
									reauthenticationSession.session,
								),
							});
						}
						throw ctx.redirect(callbackURL);
					}

					let isNewUser = false;
					let user = await ctx.context.internalAdapter
						.findUserByEmail(email)
						.then((res) => res?.user);

					if (!user) {
						if (!opts.disableSignUp) {
							let newUser: Awaited<
								ReturnType<typeof ctx.context.internalAdapter.createUser>
							> | null;
							try {
								newUser = await ctx.context.internalAdapter.createUser(
									{
										email: email,
										emailVerified: true,
										name: name || "",
									},
									{ method: "magic-link" },
								);
							} catch (e) {
								// Browser flow: forward a gate rejection's code to the error
								// URL instead of surfacing a raw API error.
								if (isAPIError(e) && e.body?.code) {
									redirectWithError(e.body.code, e.body.message);
								}
								throw e;
							}
							isNewUser = true;
							user = newUser;
							if (!user) {
								redirectWithError("failed_to_create_user");
							}
						} else {
							redirectWithError("new_user_signup_disabled");
						}
					}

					if (!user.emailVerified) {
						const promotedUser = await revokeUnprovenAccountAccess(
							ctx,
							user.id,
						);
						if (!promotedUser) {
							redirectWithError("user_not_found");
						}
						user = promotedUser;
					}

					const session = await ctx.context.internalAdapter.createSession(
						user.id,
					);

					if (!session) {
						redirectWithError("failed_to_create_session");
					}

					await setSessionCookie(ctx, {
						session,
						user,
					});
					if (!ctx.query.callbackURL) {
						return ctx.json({
							token: session.token,
							user: parseUserOutput(ctx.context.options, user),
							session: parseSessionOutput(ctx.context.options, session),
						});
					}
					if (isNewUser) {
						throw ctx.redirect(newUserCallbackURL);
					}
					throw ctx.redirect(callbackURL);
				},
			),
		},
		rateLimit: [
			{
				pathMatcher(path) {
					return (
						path.startsWith("/sign-in/magic-link") ||
						path.startsWith("/magic-link/verify")
					);
				},
				window: opts.rateLimit?.window || 60,
				max: opts.rateLimit?.max || 5,
			},
		],
		options,
	} satisfies BetterAuthPlugin;
};
