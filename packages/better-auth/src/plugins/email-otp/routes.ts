import type { GenericEndpointContext } from "@better-auth/core";
import { createAuthEndpoint } from "@better-auth/core/api";
import { runWithTransaction } from "@better-auth/core/context";
import type { Verification } from "@better-auth/core/db";
import { BASE_ERROR_CODES } from "@better-auth/core/error";
import { deprecate } from "@better-auth/core/utils/deprecate";
import * as z from "zod";
import {
	APIError,
	formCsrfMiddleware,
	getSessionFromCtx,
	sensitiveSessionMiddleware,
} from "../../api";
import { setCookieCache, setSessionCookie } from "../../cookies";
import { symmetricDecrypt } from "../../crypto";
import { revokeUnprovenAccountAccess } from "../../db/revoke-unproven-account-access";
import { parseUserInput, parseUserOutput } from "../../db/schema";
import { restoreVerification } from "../../db/verification";
import {
	assertPasswordNotTooLong,
	assertPasswordNotTooShort,
	resetCredentialPassword,
} from "../../utils/password";
import { EMAIL_OTP_ERROR_CODES as ERROR_CODES } from "./error-codes";
import { issueOTP, tryReuseOTP, verifyStoredOTP } from "./otp-token";
import type { RequiredEmailOTPOptions } from "./types";
import { splitAtLastColon, toOTPIdentifier } from "./utils";

const types = [
	"email-verification",
	"sign-in",
	"forget-password",
	"change-email",
] as const;

/**
 * Resolves the OTP to send: reuses an existing one if possible,
 * otherwise generates and stores a new one.
 *
 * @internal
 */
async function resolveOTP(
	ctx: GenericEndpointContext,
	opts: RequiredEmailOTPOptions,
	email: string,
	type: (typeof types)[number],
): Promise<string | null> {
	const identifier = toOTPIdentifier(type, email);

	if (opts.resendStrategy === "reuse") {
		const reused = await tryReuseOTP(ctx, opts, identifier);
		if (reused) return reused;
	}

	return issueOTP(ctx, opts, identifier, {
		email,
		type,
	});
}

const sendVerificationOTPBodySchema = z.object({
	email: z.string({}).meta({
		description: "Email address to send the OTP",
	}),
	type: z.enum(types).meta({
		description: "Type of the OTP",
	}),
});

/**
 * ### Endpoint
 *
 * POST `/email-otp/send-verification-otp`
 *
 * ### API Methods
 *
 * **server:**
 * `auth.api.sendVerificationOTP`
 *
 * **client:**
 * `authClient.emailOtp.sendVerificationOtp`
 *
 * @see [Read our docs to learn more.](https://better-auth.com/docs/plugins/email-otp#api-method-email-otp-send-verification-otp)
 */
export const sendVerificationOTP = (opts: RequiredEmailOTPOptions) =>
	createAuthEndpoint(
		"/email-otp/send-verification-otp",
		{
			method: "POST",
			use: [formCsrfMiddleware],
			body: sendVerificationOTPBodySchema,
			metadata: {
				openapi: {
					operationId: "sendEmailVerificationOTP",
					description: "Send a verification OTP to an email",
					responses: {
						200: {
							description: "Success",
							content: {
								"application/json": {
									schema: {
										type: "object",
										properties: {
											success: {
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
			if (!opts?.sendVerificationOTP) {
				ctx.context.logger.error("send email verification is not implemented");
				throw APIError.fromStatus("BAD_REQUEST", {
					message: "send email verification is not implemented",
				});
			}
			const email = ctx.body.email.toLowerCase();
			const isValidEmail = z.email().safeParse(email);
			if (!isValidEmail.success) {
				throw APIError.from("BAD_REQUEST", BASE_ERROR_CODES.INVALID_EMAIL);
			}

			// Enforce using the correct endpoint for change email OTP
			if (ctx.body.type === "change-email") {
				ctx.context.logger.error(
					"Use the /email-otp/request-email-change endpoint to send OTP for changing email",
				);
				throw APIError.fromStatus("BAD_REQUEST", {
					message: "Invalid OTP type",
				});
			}
			const identifier = toOTPIdentifier(ctx.body.type, email);
			const otp = await resolveOTP(ctx, opts, email, ctx.body.type);

			const shouldSendOTP = ctx.body.type === "sign-in" && !opts.disableSignUp;
			const user = await ctx.context.internalAdapter.findUserByEmail(email);
			if (!user && !shouldSendOTP) {
				await ctx.context.internalAdapter.deleteVerificationByIdentifier(
					identifier,
				);
				return ctx.json({ success: true });
			}
			// A vetoed code is not sent. Where the reply hides whether the account
			// exists, it stays the same.
			if (!otp) {
				if (!shouldSendOTP) return ctx.json({ success: true });
				throw APIError.from(
					"INTERNAL_SERVER_ERROR",
					BASE_ERROR_CODES.FAILED_TO_CREATE_VERIFICATION,
				);
			}

			await ctx.context.runInBackgroundOrAwait(
				opts.sendVerificationOTP(
					{
						// Deliver to the address on the account, not the request string.
						email: user?.user.email ?? email,
						otp,
						type: ctx.body.type,
					},
					ctx,
				),
			);
			return ctx.json({ success: true });
		},
	);

const createVerificationOTPBodySchema = z.object({
	email: z.string({}).meta({
		description: "Email address to send the OTP",
	}),
	type: z.enum(types).meta({
		required: true,
		description: "Type of the OTP",
	}),
});

export const createVerificationOTP = (opts: RequiredEmailOTPOptions) =>
	createAuthEndpoint.serverOnly(
		{
			method: "POST",
			body: createVerificationOTPBodySchema,
			metadata: {
				openapi: {
					operationId: "createEmailVerificationOTP",
					description: "Create a verification OTP for an email",
					responses: {
						200: {
							description: "Success",
							content: {
								"application/json": {
									schema: {
										type: "string",
									},
								},
							},
						},
					},
				},
			},
		},
		async (ctx) => {
			const email = ctx.body.email.toLowerCase();
			const otp = await issueOTP(
				ctx,
				opts,
				toOTPIdentifier(ctx.body.type, email),
				{
					email,
					type: ctx.body.type,
				},
			);
			if (!otp) {
				throw APIError.from(
					"INTERNAL_SERVER_ERROR",
					BASE_ERROR_CODES.FAILED_TO_CREATE_VERIFICATION,
				);
			}
			return otp;
		},
	);

const getVerificationOTPBodySchema = z.object({
	email: z.string({}).meta({
		description: "Email address the OTP was sent to",
	}),
	type: z.enum(types).meta({
		required: true,
		description: "Type of the OTP",
	}),
});

/**
 * ### Endpoint
 *
 * GET `/email-otp/get-verification-otp`
 *
 * ### API Methods
 *
 * **server:**
 * `auth.api.getVerificationOTP`
 *
 * @see [Read our docs to learn more.](https://better-auth.com/docs/plugins/email-otp#api-method-email-otp-get-verification-otp)
 */
export const getVerificationOTP = (opts: RequiredEmailOTPOptions) =>
	createAuthEndpoint.serverOnly(
		{
			method: "GET",
			query: getVerificationOTPBodySchema,
			metadata: {
				openapi: {
					operationId: "getEmailVerificationOTP",
					description: "Get a verification OTP for an email",
					responses: {
						"200": {
							description: "OTP retrieved successfully or not found/expired",
							content: {
								"application/json": {
									schema: {
										type: "object",
										properties: {
											otp: {
												type: "string",
												nullable: true,
												description:
													"The stored OTP, or null if not found or expired",
											},
										},
										required: ["otp"],
									},
								},
							},
						},
					},
				},
			},
		},
		async (ctx) => {
			const email = ctx.query.email.toLowerCase();
			const verificationValue =
				await ctx.context.internalAdapter.findVerificationValue(
					toOTPIdentifier(ctx.query.type, email),
				);
			if (!verificationValue || verificationValue.expiresAt < new Date()) {
				return ctx.json({
					otp: null,
				});
			}
			if (
				opts.storeOTP === "hashed" ||
				(typeof opts.storeOTP === "object" && "hash" in opts.storeOTP)
			) {
				throw APIError.fromStatus("BAD_REQUEST", {
					message: "OTP is hashed, cannot return the plain text OTP",
				});
			}

			const [storedOtp, _attempts] = splitAtLastColon(verificationValue.value);
			let otp = storedOtp;
			if (opts.storeOTP === "encrypted") {
				otp = await symmetricDecrypt({
					key: ctx.context.secretConfig,
					data: storedOtp,
				});
			}

			if (typeof opts.storeOTP === "object" && "decrypt" in opts.storeOTP) {
				otp = await opts.storeOTP.decrypt(storedOtp);
			}

			return ctx.json({
				otp,
			});
		},
	);

const checkVerificationOTPBodySchema = z.object({
	email: z.string().meta({
		description: "Email address the OTP was sent to",
	}),
	type: z.enum(types).meta({
		required: true,
		description: "Type of the OTP",
	}),
	otp: z.string().meta({
		required: true,
		description: "OTP to verify",
	}),
});

/**
 * ### Endpoint
 *
 * GET `/email-otp/check-verification-otp`
 *
 * ### API Methods
 *
 * **server:**
 * `auth.api.checkVerificationOTP`
 *
 * @see [Read our docs to learn more.](https://better-auth.com/docs/plugins/email-otp#api-method-email-otp-check-verification-otp)
 */
export const checkVerificationOTP = (opts: RequiredEmailOTPOptions) =>
	createAuthEndpoint(
		"/email-otp/check-verification-otp",
		{
			method: "POST",
			body: checkVerificationOTPBodySchema,
			metadata: {
				openapi: {
					operationId: "verifyEmailWithOTP",
					description: "Verify an email with an OTP",
					responses: {
						200: {
							description: "Success",
							content: {
								"application/json": {
									schema: {
										type: "object",
										properties: {
											success: {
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
			const email = ctx.body.email.toLowerCase();
			const isValidEmail = z.email().safeParse(email);
			if (!isValidEmail.success) {
				throw APIError.from("BAD_REQUEST", BASE_ERROR_CODES.INVALID_EMAIL);
			}
			const identifier = toOTPIdentifier(ctx.body.type, email);
			await atomicVerifyOTP(ctx, opts, identifier, ctx.body.otp, "restore");
			const user = await ctx.context.internalAdapter.findUserByEmail(email);
			if (!user) {
				/**
				 * safe to leak the existence of a user, given the user has already the OTP from the
				 * email
				 */
				throw APIError.from("BAD_REQUEST", BASE_ERROR_CODES.USER_NOT_FOUND);
			}
			return ctx.json({
				success: true,
			});
		},
	);

const verifyEmailOTPBodySchema = z.object({
	email: z.string({}).meta({
		description: "Email address to verify",
	}),
	otp: z.string().meta({
		required: true,
		description: "OTP to verify",
	}),
});

/**
 * ### Endpoint
 *
 * POST `/email-otp/verify-email`
 *
 * ### API Methods
 *
 * **server:**
 * `auth.api.verifyEmailOTP`
 *
 * **client:**
 * `authClient.emailOtp.verifyEmail`
 *
 * @see [Read our docs to learn more.](https://better-auth.com/docs/plugins/email-otp#api-method-email-otp-verify-email)
 */
export const verifyEmailOTP = (opts: RequiredEmailOTPOptions) =>
	createAuthEndpoint(
		"/email-otp/verify-email",
		{
			method: "POST",
			body: verifyEmailOTPBodySchema,
			metadata: {
				openapi: {
					description: "Verify email with OTP",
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
												description:
													"Indicates if the verification was successful",
												enum: [true],
											},
											token: {
												type: "string",
												nullable: true,
												description:
													"Session token if autoSignInAfterVerification is enabled and the email was not already verified, otherwise null",
											},
											user: {
												$ref: "#/components/schemas/User",
											},
										},
										required: ["status", "token", "user"],
									},
								},
							},
						},
					},
				},
			},
		},
		async (ctx) => {
			const email = ctx.body.email.toLowerCase();
			const isValidEmail = z.email().safeParse(email);
			if (!isValidEmail.success) {
				throw APIError.from("BAD_REQUEST", BASE_ERROR_CODES.INVALID_EMAIL);
			}

			// Use atomic verification to prevent race conditions
			const identifier = toOTPIdentifier("email-verification", email);
			const consumed = await atomicVerifyOTP(
				ctx,
				opts,
				identifier,
				ctx.body.otp,
			);
			let verificationCompleted = false;
			let verificationUserId: string | undefined;
			try {
				const user = await ctx.context.internalAdapter.findUserByEmail(email);
				if (!user) {
					/**
					 * safe to leak the existence of a user, given the user has already the OTP from the
					 * email
					 */
					throw APIError.from("BAD_REQUEST", BASE_ERROR_CODES.USER_NOT_FOUND);
				}
				verificationUserId = user.user.id;
				if (user.user.emailVerified) {
					// A leftover code must not sign in an account that is already verified.
					verificationCompleted = true;
					return ctx.json({
						status: true,
						token: null,
						user: parseUserOutput(ctx.context.options, user.user),
					});
				}
				if (ctx.context.options.emailVerification?.beforeEmailVerification) {
					await ctx.context.options.emailVerification.beforeEmailVerification(
						user.user,
						ctx.request,
					);
				}
				const updatedUser = await ctx.context.internalAdapter.updateUser(
					user.user.id,
					{
						email,
						emailVerified: true,
					},
				);
				if (!updatedUser?.emailVerified) {
					throw APIError.from(
						"INTERNAL_SERVER_ERROR",
						BASE_ERROR_CODES.FAILED_TO_UPDATE_USER,
					);
				}
				verificationCompleted = true;

				await ctx.context.options.emailVerification?.afterEmailVerification?.(
					updatedUser,
					ctx.request,
				);

				if (
					ctx.context.options.emailVerification?.autoSignInAfterVerification
				) {
					const session = await ctx.context.internalAdapter.createSession(
						updatedUser.id,
					);
					await setSessionCookie(ctx, {
						session,
						user: updatedUser,
					});
					return ctx.json({
						status: true,
						token: session.token,
						user: parseUserOutput(ctx.context.options, updatedUser),
					});
				}
				const currentSession = await getSessionFromCtx(ctx);
				if (
					currentSession &&
					updatedUser.emailVerified &&
					currentSession.user.id === updatedUser.id
				) {
					const dontRememberMeCookie = await ctx.getSignedCookie(
						ctx.context.authCookies.dontRememberToken.name,
						ctx.context.secret,
					);
					await setCookieCache(
						ctx,
						{
							session: currentSession.session,
							user: {
								...currentSession.user,
								emailVerified: true,
							},
						},
						!!dontRememberMeCookie,
					);
				}
				return ctx.json({
					status: true,
					token: null,
					user: parseUserOutput(ctx.context.options, updatedUser),
				});
			} catch (error) {
				if (!verificationCompleted) {
					const current = verificationUserId
						? await ctx.context.internalAdapter.findUserById(verificationUserId)
						: (await ctx.context.internalAdapter.findUserByEmail(email))?.user;
					// An update.after hook can throw after the write has committed.
					// A before hook can also persist the user without emailVerified.
					if (!current?.emailVerified) {
						await restoreConsumedOTP(ctx, identifier, consumed);
					}
				}
				throw error;
			}
		},
	);

const signInEmailOTPBodySchema = z
	.object({
		email: z.string({}).meta({
			description: "Email address to sign in",
		}),
		otp: z.string().meta({
			required: true,
			description: "OTP sent to the email",
		}),
		name: z
			.string()
			.meta({
				description:
					'User display name. Only used if the user is registering for the first time. Eg: "my-name"',
			})
			.optional(),
		image: z
			.string()
			.meta({
				description:
					"User profile image URL. Only used if the user is registering for the first time.",
			})
			.optional(),
	})
	.and(z.record(z.string(), z.any()));

/**
 * ### Endpoint
 *
 * POST `/sign-in/email-otp`
 *
 * ### API Methods
 *
 * **server:**
 * `auth.api.signInEmailOTP`
 *
 * **client:**
 * `authClient.signIn.emailOtp`
 *
 * @see [Read our docs to learn more.](https://better-auth.com/docs/plugins/email-otp#api-method-sign-in-email-otp)
 */
export const signInEmailOTP = (opts: RequiredEmailOTPOptions) =>
	createAuthEndpoint(
		"/sign-in/email-otp",
		{
			method: "POST",
			body: signInEmailOTPBodySchema,
			metadata: {
				openapi: {
					operationId: "signInWithEmailOTP",
					description: "Sign in with email and OTP",
					responses: {
						200: {
							description: "Success",
							content: {
								"application/json": {
									schema: {
										type: "object",
										properties: {
											token: {
												type: "string",
												description:
													"Session token for the authenticated session",
											},
											user: {
												$ref: "#/components/schemas/User",
											},
										},
										required: ["token", "user"],
									},
								},
							},
						},
					},
				},
			},
		},
		async (ctx) => {
			const { email: rawEmail, otp, name, image, ...rest } = ctx.body;
			const email = rawEmail.toLowerCase();

			// Use atomic verification to prevent race conditions
			await atomicVerifyOTP(ctx, opts, toOTPIdentifier("sign-in", email), otp);

			const user = await ctx.context.internalAdapter.findUserByEmail(email);
			if (!user) {
				if (opts.disableSignUp) {
					throw APIError.from("BAD_REQUEST", ERROR_CODES.INVALID_OTP);
				}
				const additionalFields = parseUserInput(
					ctx.context.options,
					rest,
					"create",
				);
				const newUser = await ctx.context.internalAdapter.createUser(
					{
						...additionalFields,
						email,
						emailVerified: true,
						name: name || "",
						image,
					},
					{ method: "email-otp" },
				);
				const session = await ctx.context.internalAdapter.createSession(
					newUser.id,
				);
				await setSessionCookie(ctx, {
					session,
					user: newUser,
				});
				return ctx.json({
					token: session.token,
					user: parseUserOutput(ctx.context.options, newUser),
				});
			}

			let verifiedUser = user.user;
			if (!verifiedUser.emailVerified) {
				const promotedUser = await revokeUnprovenAccountAccess(
					ctx,
					verifiedUser.id,
				);
				if (!promotedUser) {
					throw APIError.from("BAD_REQUEST", ERROR_CODES.INVALID_OTP);
				}
				verifiedUser = promotedUser;
			}

			const session = await ctx.context.internalAdapter.createSession(
				verifiedUser.id,
			);
			await setSessionCookie(ctx, {
				session,
				user: verifiedUser,
			});
			return ctx.json({
				token: session.token,
				user: parseUserOutput(ctx.context.options, verifiedUser),
			});
		},
	);

const requestPasswordResetEmailOTPBodySchema = z.object({
	email: z.string().meta({
		description: "Email address to send the OTP",
	}),
});

/**
 * ### Endpoint
 *
 * POST `/email-otp/request-password-reset`
 *
 * ### API Methods
 *
 * **server:**
 * `auth.api.requestPasswordResetEmailOTP`
 *
 * **client:**
 * `authClient.emailOtp.requestPasswordReset`
 *
 * @see [Read our docs to learn more.](https://www.better-auth.com/docs/plugins/email-otp#reset-password-with-otp)
 */
export const requestPasswordResetEmailOTP = (opts: RequiredEmailOTPOptions) =>
	createAuthEndpoint(
		"/email-otp/request-password-reset",
		{
			method: "POST",
			body: requestPasswordResetEmailOTPBodySchema,
			metadata: {
				openapi: {
					operationId: "requestPasswordResetWithEmailOTP",
					description: "Request password reset with email and OTP",
					responses: {
						200: {
							description: "Success",
							content: {
								"application/json": {
									schema: {
										type: "object",
										properties: {
											success: {
												type: "boolean",
												description:
													"Indicates if the OTP was sent successfully",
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
			const email = ctx.body.email.toLowerCase();
			const isValidEmail = z.email().safeParse(email);
			if (!isValidEmail.success) {
				throw APIError.from("BAD_REQUEST", BASE_ERROR_CODES.INVALID_EMAIL);
			}
			const identifier = toOTPIdentifier("forget-password", email);
			const otp = await resolveOTP(ctx, opts, email, "forget-password");
			const user = await ctx.context.internalAdapter.findUserByEmail(email);
			if (!user) {
				await ctx.context.internalAdapter.deleteVerificationByIdentifier(
					identifier,
				);
				return ctx.json({
					success: true,
				});
			}
			// A vetoed code is not sent, and the reply does not reveal the account.
			if (!otp) {
				return ctx.json({
					success: true,
				});
			}
			await ctx.context.runInBackgroundOrAwait(
				opts.sendVerificationOTP(
					{
						// Deliver to the address on the account, not the request string.
						email: user.user.email,
						otp,
						type: "forget-password",
					},
					ctx,
				),
			);
			return ctx.json({
				success: true,
			});
		},
	);

const forgetPasswordEmailOTPBodySchema = z.object({
	email: z.string().meta({
		description: "Email address to send the OTP",
	}),
});

/**
 * ### Endpoint
 *
 * POST `/forget-password/email-otp`
 *
 * ### API Methods
 *
 * **server:**
 * `auth.api.forgetPasswordEmailOTP`
 *
 * **client:**
 * `authClient.forgetPassword.emailOtp`
 *
 * @deprecated Use `/email-otp/request-password-reset` instead.
 * @see [Read our docs to learn more.](https://www.better-auth.com/docs/plugins/email-otp#reset-password-with-otp)
 */
export const forgetPasswordEmailOTP = (opts: RequiredEmailOTPOptions) => {
	const warnDeprecation = deprecate(
		() => {},
		'The "/forget-password/email-otp" endpoint is deprecated. ' +
			'Please use "/email-otp/request-password-reset" instead. ' +
			"This endpoint will be removed in the next major version.",
	);

	return createAuthEndpoint(
		"/forget-password/email-otp",
		{
			method: "POST",
			body: forgetPasswordEmailOTPBodySchema,
			metadata: {
				openapi: {
					operationId: "forgetPasswordWithEmailOTP",
					description:
						"Deprecated: Use /email-otp/request-password-reset instead.",
					responses: {
						200: {
							description: "Success",
							content: {
								"application/json": {
									schema: {
										type: "object",
										properties: {
											success: {
												type: "boolean",
												description:
													"Indicates if the OTP was sent successfully",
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
			warnDeprecation();
			const email = ctx.body.email.toLowerCase();
			const isValidEmail = z.email().safeParse(email);
			if (!isValidEmail.success) {
				throw APIError.from("BAD_REQUEST", BASE_ERROR_CODES.INVALID_EMAIL);
			}
			const identifier = toOTPIdentifier("forget-password", email);
			const otp = await resolveOTP(ctx, opts, email, "forget-password");
			const user = await ctx.context.internalAdapter.findUserByEmail(email);
			if (!user) {
				await ctx.context.internalAdapter.deleteVerificationByIdentifier(
					identifier,
				);
				return ctx.json({
					success: true,
				});
			}
			// A vetoed code is not sent, and the reply does not reveal the account.
			if (!otp) {
				return ctx.json({
					success: true,
				});
			}
			await ctx.context.runInBackgroundOrAwait(
				opts.sendVerificationOTP(
					{
						// Deliver to the address on the account, not the request string.
						email: user.user.email,
						otp,
						type: "forget-password",
					},
					ctx,
				),
			);
			return ctx.json({
				success: true,
			});
		},
	);
};

const resetPasswordEmailOTPBodySchema = z.object({
	email: z.string().meta({
		description: "Email address to reset the password",
	}),
	otp: z.string().meta({
		description: "OTP sent to the email",
	}),
	password: z.string().meta({
		description: "New password",
	}),
});

/**
 * ### Endpoint
 *
 * POST `/email-otp/reset-password`
 *
 * ### API Methods
 *
 * **server:**
 * `auth.api.resetPasswordEmailOTP`
 *
 * **client:**
 * `authClient.emailOtp.resetPassword`
 *
 * @see [Read our docs to learn more.](https://better-auth.com/docs/plugins/email-otp#api-method-email-otp-reset-password)
 */
export const resetPasswordEmailOTP = (opts: RequiredEmailOTPOptions) =>
	createAuthEndpoint(
		"/email-otp/reset-password",
		{
			method: "POST",
			body: resetPasswordEmailOTPBodySchema,
			metadata: {
				openapi: {
					operationId: "resetPasswordWithEmailOTP",
					description: "Reset password with email and OTP",
					responses: {
						200: {
							description: "Success",
							content: {
								"application/json": {
									schema: {
										type: "object",
										properties: {
											success: {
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
			const email = ctx.body.email.toLowerCase();
			const isValidEmail = z.email().safeParse(email);
			if (!isValidEmail.success) {
				throw APIError.from("BAD_REQUEST", BASE_ERROR_CODES.INVALID_EMAIL);
			}
			assertPasswordNotTooShort(ctx, ctx.body.password);
			assertPasswordNotTooLong(ctx, ctx.body.password);

			// Check the code without spending it, so a rejected password leaves it
			// usable. The check runs through the atomic gate, so a wrong code counts
			// as an attempt. A correct one is consumed inside the reset transaction.
			const identifier = toOTPIdentifier("forget-password", email);
			await atomicVerifyOTP(ctx, opts, identifier, ctx.body.otp, "restore");

			const user = await ctx.context.internalAdapter.findUserByEmail(email);
			if (!user) {
				throw APIError.from("BAD_REQUEST", BASE_ERROR_CODES.USER_NOT_FOUND);
			}
			const passwordHash = await ctx.context.password.hash(ctx.body.password);
			const resetUser = await runWithTransaction(
				ctx.context.adapter,
				async () => {
					await resetCredentialPassword(
						ctx,
						user.user.id,
						passwordHash,
						async () => {
							await atomicVerifyOTP(ctx, opts, identifier, ctx.body.otp);
						},
					);
					if (user.user.emailVerified) {
						return user.user;
					}
					const updatedUser = await ctx.context.internalAdapter.updateUser(
						user.user.id,
						{
							emailVerified: true,
						},
					);
					return updatedUser ?? user.user;
				},
			);

			if (ctx.context.options.emailAndPassword?.onPasswordReset) {
				await ctx.context.options.emailAndPassword.onPasswordReset(
					{
						user: resetUser,
					},
					ctx.request,
				);
			}

			return ctx.json({
				success: true,
			});
		},
	);

const requestEmailChangeEmailOTPBodySchema = z.object({
	newEmail: z.string().meta({
		description: "New email address to send the OTP",
	}),
	otp: z.string().optional().meta({
		description:
			"OTP sent to the current email. This is required if changeEmail.verifyCurrentEmail option is set to true",
	}),
});

/**
 * ### Endpoint
 *
 * POST `/email-otp/request-email-change`
 *
 * ### API Methods
 *
 * **server:**
 * `auth.api.requestEmailChangeEmailOTP`
 *
 * **client:**
 * `authClient.emailOtp.requestEmailChange`
 *
 * @see [Read our docs to learn more.](https://better-auth.com/docs/plugins/email-otp#change-email-with-otp)
 */
export const requestEmailChangeEmailOTP = (opts: RequiredEmailOTPOptions) =>
	createAuthEndpoint(
		"/email-otp/request-email-change",
		{
			method: "POST",
			body: requestEmailChangeEmailOTPBodySchema,
			use: [sensitiveSessionMiddleware],
			metadata: {
				openapi: {
					operationId: "requestEmailChangeWithEmailOTP",
					description:
						"Request email change with verification OTP sent to the new email",
					responses: {
						200: {
							description: "Success",
							content: {
								"application/json": {
									schema: {
										type: "object",
										properties: {
											success: {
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
			if (!opts.changeEmail?.enabled) {
				ctx.context.logger.error("Change email with OTP is disabled.");
				throw APIError.fromStatus("BAD_REQUEST", {
					message: "Change email with OTP is disabled",
				});
			}

			const email = ctx.context.session.user.email.toLowerCase();
			const newEmail = ctx.body.newEmail.toLowerCase();
			const isValidEmail = z.email().safeParse(newEmail);
			if (!isValidEmail.success) {
				throw APIError.from("BAD_REQUEST", BASE_ERROR_CODES.INVALID_EMAIL);
			}
			if (newEmail === email) {
				ctx.context.logger.error("Email is the same");
				throw APIError.fromStatus("BAD_REQUEST", {
					message: "Email is the same",
				});
			}

			if (opts.changeEmail?.verifyCurrentEmail) {
				if (!ctx.body.otp) {
					throw APIError.fromStatus("BAD_REQUEST", {
						message: "OTP is required to verify current email",
					});
				}

				await atomicVerifyOTP(
					ctx,
					opts,
					toOTPIdentifier("email-verification", email),
					ctx.body.otp,
				);
			} else {
				if (ctx.body.otp) {
					ctx.context.logger.warn(
						"OTP provided but not required for verifying current email. " +
							"If you want to require OTP verification for current email, " +
							"please set the changeEmail.verifyCurrentEmail option to true in the configuration",
					);
				}
			}

			const identifier = toOTPIdentifier(
				"change-email",
				`${ctx.context.session.user.id}:${newEmail}`,
			);
			const otp = await issueOTP(ctx, opts, identifier, {
				email: newEmail,
				type: "change-email",
			});

			const user = await ctx.context.internalAdapter.findUserByEmail(newEmail);
			if (user) {
				await ctx.context.internalAdapter.deleteVerificationByIdentifier(
					identifier,
				);
				return ctx.json({
					success: true,
				});
			}
			// A vetoed code is not sent, and the reply does not reveal the account.
			if (!otp) {
				return ctx.json({
					success: true,
				});
			}

			await ctx.context.runInBackgroundOrAwait(
				opts.sendVerificationOTP(
					{
						email: newEmail,
						otp,
						type: "change-email",
					},
					ctx,
				),
			);
			return ctx.json({
				success: true,
			});
		},
	);

const changeEmailEmailOTPBodySchema = z.object({
	newEmail: z.string().meta({
		description: "New email address to verify and change to",
	}),
	otp: z.string().meta({
		description: "OTP sent to the new email",
	}),
});

/**
 * ### Endpoint
 *
 * POST `/email-otp/change-email`
 *
 * ### API Methods
 *
 * **server:**
 * `auth.api.changeEmailEmailOTP`
 *
 * **client:**
 * `authClient.emailOtp.changeEmail`
 *
 * @see [Read our docs to learn more.](https://better-auth.com/docs/plugins/email-otp#change-email-with-otp)
 */
export const changeEmailEmailOTP = (opts: RequiredEmailOTPOptions) =>
	createAuthEndpoint(
		"/email-otp/change-email",
		{
			method: "POST",
			body: changeEmailEmailOTPBodySchema,
			use: [sensitiveSessionMiddleware],
			metadata: {
				openapi: {
					operationId: "changeEmailWithEmailOTP",
					description:
						"Verify new email with OTP and change the email if verification is successful",
					responses: {
						200: {
							description: "Success",
							content: {
								"application/json": {
									schema: {
										type: "object",
										properties: {
											success: {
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
			if (!opts.changeEmail?.enabled) {
				ctx.context.logger.error("Change email with OTP is disabled.");
				throw APIError.fromStatus("BAD_REQUEST", {
					message: "Change email with OTP is disabled",
				});
			}

			const session = ctx.context.session;

			const email = session.user.email.toLowerCase();
			const newEmail = ctx.body.newEmail.toLowerCase();
			const isValidNewEmail = z.email().safeParse(newEmail);
			if (!isValidNewEmail.success) {
				throw APIError.from("BAD_REQUEST", BASE_ERROR_CODES.INVALID_EMAIL);
			}
			if (newEmail === email) {
				ctx.context.logger.error("Email is the same");
				throw APIError.fromStatus("BAD_REQUEST", {
					message: "Email is the same",
				});
			}

			const identifier = toOTPIdentifier(
				"change-email",
				`${session.user.id}:${newEmail}`,
			);
			const consumed = await atomicVerifyOTP(
				ctx,
				opts,
				identifier,
				ctx.body.otp,
			);
			let changeCompleted = false;
			let changeStartedAt: Date | undefined;
			try {
				const currentUser =
					await ctx.context.internalAdapter.findUserByEmail(email);
				if (!currentUser) {
					/**
					 * safe to leak the existence of a user as a valid OTP has been provided
					 */
					throw APIError.from("BAD_REQUEST", BASE_ERROR_CODES.USER_NOT_FOUND);
				}
				changeStartedAt = currentUser.user.updatedAt;

				const existingUserWithNewEmail =
					await ctx.context.internalAdapter.findUserByEmail(newEmail);
				if (existingUserWithNewEmail) {
					/**
					 * safe to leak the existence of a user as a valid OTP has been provided
					 */
					throw APIError.fromStatus("BAD_REQUEST", {
						message: "Email already in use",
					});
				}

				if (ctx.context.options.emailVerification?.beforeEmailVerification) {
					await ctx.context.options.emailVerification.beforeEmailVerification(
						currentUser.user,
						ctx.request,
					);
				}
				const updatedUser = await ctx.context.internalAdapter.updateUser(
					currentUser.user.id,
					{
						email: newEmail,
						emailVerified: true,
					},
				);
				if (
					!updatedUser ||
					updatedUser.email !== newEmail ||
					!updatedUser.emailVerified
				) {
					throw APIError.from(
						"INTERNAL_SERVER_ERROR",
						BASE_ERROR_CODES.FAILED_TO_UPDATE_USER,
					);
				}
				changeCompleted = true;
				if (ctx.context.options.emailVerification?.afterEmailVerification) {
					await ctx.context.options.emailVerification.afterEmailVerification(
						updatedUser,
						ctx.request,
					);
				}
				await setSessionCookie(ctx, {
					session: session.session,
					user: {
						...session.user,
						email: newEmail,
						emailVerified: true,
					},
				});

				return ctx.json({
					success: true,
				});
			} catch (error) {
				if (!changeCompleted) {
					const current = await ctx.context.internalAdapter.findUserById(
						session.user.id,
					);
					const changePersisted =
						current?.email === newEmail && current.emailVerified;
					// A later change can move the user off `newEmail` after this
					// write committed. That later email is neither the old nor the
					// requested address, and `updatedAt` has advanced.
					const laterWriteLanded =
						!!current &&
						!!changeStartedAt &&
						new Date(current.updatedAt).getTime() >
							new Date(changeStartedAt).getTime() &&
						current.email !== email &&
						current.email !== newEmail;
					if (!changePersisted && !laterWriteLanded) {
						await restoreConsumedOTP(ctx, identifier, consumed);
					}
				}
				throw error;
			}
		},
	);

async function restoreConsumedOTP(
	ctx: GenericEndpointContext,
	identifier: string,
	consumed: Verification,
) {
	const restored = await restoreVerification(ctx, {
		value: consumed.value,
		identifier,
		expiresAt: consumed.expiresAt,
		createdAt: consumed.createdAt,
	});
	if (!restored) {
		throw APIError.fromStatus("INTERNAL_SERVER_ERROR", {
			message: "Unable to restore OTP verification",
		});
	}
}

/**
 * Verifies an OTP with race-condition protection.
 *
 * The atomic consume is the single gate: only the first concurrent caller
 * receives the record, every later racer receives `null` and is rejected, so
 * only one caller at a time can compare a guess. Credential routes leave a
 * successful OTP consumed. The optional preflight restores it unchanged so
 * the documented follow-up call can use it. A wrong guess restores it with
 * one additional attempt. Both restores keep the original expiry and creation
 * time, so a code issued meanwhile stays the latest. An exhausted record stays
 * consumed, locking the identifier out.
 */
async function atomicVerifyOTP(
	ctx: GenericEndpointContext,
	opts: RequiredEmailOTPOptions,
	identifier: string,
	providedOTP: string,
	successDisposition: "consume" | "restore" = "consume",
): Promise<Verification> {
	// Surface the OTP_EXPIRED error shape before consuming. The consume itself
	// drops expired rows and returns null, which would otherwise be
	// indistinguishable from a missing record; this read only reports expiry
	// and never decides the success path, so it does not weaken the race gate.
	// It must not delete either: a code issued after this read would go with it.
	const existing =
		await ctx.context.internalAdapter.findVerificationValue(identifier);
	if (existing && existing.expiresAt < new Date()) {
		throw APIError.from("BAD_REQUEST", ERROR_CODES.OTP_EXPIRED);
	}

	const consumed =
		await ctx.context.internalAdapter.consumeVerificationValue(identifier);

	// A null result means the record was missing, already consumed by a racing
	// request, or expired: there is nothing valid left to verify against.
	if (!consumed) {
		throw APIError.from("BAD_REQUEST", ERROR_CODES.INVALID_OTP);
	}

	const [otpValue, attempts] = splitAtLastColon(consumed.value);
	const allowedAttempts = opts?.allowedAttempts || 3;
	const usedAttempts = parseInt(attempts || "0");

	// Budget exhausted: the record stays consumed, so no further attempt can
	// replay it.
	if (usedAttempts >= allowedAttempts) {
		throw APIError.from("FORBIDDEN", ERROR_CODES.TOO_MANY_ATTEMPTS);
	}

	const verified = await verifyStoredOTP(ctx, opts, otpValue, providedOTP);
	// A code issued while this one was being checked replaces it, so the
	// write-back yields to it instead of reviving the old code.
	const writeBack = (value: string) =>
		restoreVerification(ctx, {
			value,
			identifier,
			expiresAt: consumed.expiresAt,
			createdAt: consumed.createdAt,
		});

	if (!verified) {
		await writeBack(`${otpValue}:${usedAttempts + 1}`);
		throw APIError.from("BAD_REQUEST", ERROR_CODES.INVALID_OTP);
	}

	if (successDisposition === "consume") return consumed;

	const restored = await writeBack(consumed.value);
	// A verification.create.before hook can veto the restore by returning false.
	if (!restored) {
		throw APIError.fromStatus("INTERNAL_SERVER_ERROR", {
			message: "Unable to complete OTP verification",
		});
	}
	if (restored.value !== consumed.value) {
		throw APIError.from("BAD_REQUEST", ERROR_CODES.INVALID_OTP);
	}
	return consumed;
}
