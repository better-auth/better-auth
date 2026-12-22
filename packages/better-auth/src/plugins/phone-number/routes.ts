import type { GenericEndpointContext } from "@better-auth/core";
import { createAuthEndpoint } from "@better-auth/core/api";
import {
	getCurrentAdapter,
	runWithTransaction,
} from "@better-auth/core/context";
import { APIError, BASE_ERROR_CODES } from "@better-auth/core/error";
import * as z from "zod";
import { getAuthoritativeSessionFromCtx } from "../../api";
import { expireCookie, setSessionCookie } from "../../cookies";
import { generateRandomString } from "../../crypto/random";
import { parseUserInput } from "../../db";
import { parseUserOutput } from "../../db/schema";
import {
	createOrFindVerification,
	restoreVerification,
} from "../../db/verification";
import { HIDE_METADATA } from "../../utils";
import { getDate } from "../../utils/date";
import { assertOTPSendAllowed } from "../../utils/otp-send-rate-limit";
import {
	assertPasswordNotTooLong,
	assertPasswordNotTooShort,
	resetCredentialPassword,
} from "../../utils/password";
import { PHONE_NUMBER_ERROR_CODES } from "./error-codes";
import type { PhoneNumberOptions, UserWithPhoneNumber } from "./types";

export type RequiredPhoneNumberOptions = PhoneNumberOptions & {
	expiresIn: number;
	otpLength: number;
	phoneNumber: string;
	phoneNumberVerified: string;
	code: string;
	createdAt: string;
};

const PHONE_CREDENTIAL_PROOF_COOKIE = "phone_credential_proof";
const PHONE_CREDENTIAL_PROOF_PREFIX = "phone-credential-proof:";
const PHONE_CREDENTIAL_PROOF_MAX_AGE = 300;

function phoneCredentialProofCookie(
	ctx: GenericEndpointContext,
	maxAge = PHONE_CREDENTIAL_PROOF_MAX_AGE,
) {
	return ctx.context.createAuthCookie(PHONE_CREDENTIAL_PROOF_COOKIE, {
		maxAge,
	});
}

function phoneCredentialProofValue(userId: string, phoneNumber: string) {
	return JSON.stringify({
		userId,
		phoneNumber,
	});
}

async function issuePhoneCredentialProof(
	ctx: GenericEndpointContext,
	opts: RequiredPhoneNumberOptions,
	userId: string,
	phoneNumber: string,
) {
	const identifier = `${PHONE_CREDENTIAL_PROOF_PREFIX}${generateRandomString(32)}`;
	const maxAge = Math.min(opts.expiresIn, PHONE_CREDENTIAL_PROOF_MAX_AGE);
	const proof = await ctx.context.internalAdapter.createVerificationValue({
		identifier,
		value: phoneCredentialProofValue(userId, phoneNumber),
		expiresAt: getDate(maxAge, "sec"),
	});
	if (!proof) return false;
	const cookie = phoneCredentialProofCookie(ctx, maxAge);
	await ctx.setSignedCookie(
		cookie.name,
		identifier,
		ctx.context.secret,
		cookie.attributes,
	);
	return true;
}

/**
 * A phone OTP proves control of the number, not ownership of an account that
 * stores it unverified. The caller must hold that account's session or a
 * credential proof issued for it by phone sign-in.
 */
async function hasPendingPhoneOwnership(
	ctx: GenericEndpointContext,
	userId: string,
	phoneNumber: string,
) {
	const session = await getAuthoritativeSessionFromCtx(ctx);
	if (session) return session.user.id === userId;
	const cookie = phoneCredentialProofCookie(ctx);
	const identifier = await ctx.getSignedCookie(cookie.name, ctx.context.secret);
	if (
		typeof identifier !== "string" ||
		!identifier.startsWith(PHONE_CREDENTIAL_PROOF_PREFIX)
	) {
		return false;
	}
	const proof =
		await ctx.context.internalAdapter.consumeVerificationValue(identifier);
	expireCookie(ctx, cookie);
	return proof?.value === phoneCredentialProofValue(userId, phoneNumber);
}

const signInPhoneNumberBodySchema = z.object({
	phoneNumber: z.string().meta({
		description: 'Phone number to sign in. Eg: "+1234567890"',
	}),
	password: z.string().meta({
		description: "Password to use for sign in.",
	}),
	rememberMe: z
		.boolean()
		.meta({
			description: "Remember the session. Eg: true",
		})
		.optional(),
});

/**
 * ### Endpoint
 *
 * POST `/sign-in/phone-number`
 *
 * ### API Methods
 *
 * **server:**
 * `auth.api.signInPhoneNumber`
 *
 * **client:**
 * `authClient.signIn.phoneNumber`
 *
 * @see [Read our docs to learn more.](https://better-auth.com/docs/plugins/phone-number#api-method-sign-in-phone-number)
 */
export const signInPhoneNumber = (opts: RequiredPhoneNumberOptions) =>
	createAuthEndpoint(
		"/sign-in/phone-number",
		{
			method: "POST",
			body: signInPhoneNumberBodySchema,
			metadata: {
				openapi: {
					summary: "Sign in with phone number",
					description: "Use this endpoint to sign in with phone number",
					responses: {
						200: {
							description: "Success",
							content: {
								"application/json": {
									schema: {
										type: "object",
										properties: {
											user: {
												$ref: "#/components/schemas/User",
											},
											session: {
												$ref: "#/components/schemas/Session",
											},
										},
									},
								},
							},
						},
						400: {
							description: "Invalid phone number or password",
						},
					},
				},
			},
		},
		async (ctx) => {
			const { password, phoneNumber } = ctx.body;

			if (opts.phoneNumberValidator) {
				const isValidNumber = await opts.phoneNumberValidator(
					ctx.body.phoneNumber,
				);
				if (!isValidNumber) {
					throw APIError.from(
						"BAD_REQUEST",
						PHONE_NUMBER_ERROR_CODES.INVALID_PHONE_NUMBER,
					);
				}
			}

			assertPasswordNotTooLong(ctx, password);

			const user = await ctx.context.adapter.findOne<UserWithPhoneNumber>({
				model: "user",
				where: [
					{
						field: "phoneNumber",
						value: phoneNumber,
					},
				],
			});
			if (!user) {
				throw APIError.from(
					"UNAUTHORIZED",
					PHONE_NUMBER_ERROR_CODES.INVALID_PHONE_NUMBER_OR_PASSWORD,
				);
			}
			const credentialAccount =
				await ctx.context.internalAdapter.findCredentialAccount(user.id);
			if (!credentialAccount) {
				ctx.context.logger.warn("Credential account not found");
				throw APIError.from(
					"UNAUTHORIZED",
					PHONE_NUMBER_ERROR_CODES.INVALID_PHONE_NUMBER_OR_PASSWORD,
				);
			}
			const currentPassword = credentialAccount?.password;
			if (!currentPassword) {
				ctx.context.logger.warn("Password not found");
				throw APIError.from(
					"UNAUTHORIZED",
					PHONE_NUMBER_ERROR_CODES.UNEXPECTED_ERROR,
				);
			}
			const validPassword = await ctx.context.password.verify({
				hash: currentPassword,
				password,
			});
			if (!validPassword) {
				ctx.context.logger.warn("Invalid password");
				throw APIError.from(
					"UNAUTHORIZED",
					PHONE_NUMBER_ERROR_CODES.INVALID_PHONE_NUMBER_OR_PASSWORD,
				);
			}
			if (opts.requireVerification && !user.phoneNumberVerified) {
				if (!opts.sendOTP) {
					ctx.context.logger.warn("sendOTP not implemented");
					throw APIError.from(
						"NOT_IMPLEMENTED",
						PHONE_NUMBER_ERROR_CODES.SEND_OTP_NOT_IMPLEMENTED,
					);
				}
				await assertOTPSendAllowed(ctx, {
					limit: opts.sendRateLimit,
					plugin: "phone-number",
					recipient: phoneNumber,
					error: PHONE_NUMBER_ERROR_CODES.TOO_MANY_OTP_REQUESTS,
				});
				const otp = await issuePhoneNumberOTP(
					ctx,
					opts,
					phoneNumberOTPIdentifier(phoneNumber),
				);
				if (!otp) {
					throw APIError.from(
						"INTERNAL_SERVER_ERROR",
						BASE_ERROR_CODES.FAILED_TO_CREATE_VERIFICATION,
					);
				}
				// Without the proof, the code could not verify this unverified
				// number, so it is not sent.
				if (
					!(await issuePhoneCredentialProof(ctx, opts, user.id, phoneNumber))
				) {
					throw APIError.from(
						"INTERNAL_SERVER_ERROR",
						BASE_ERROR_CODES.FAILED_TO_CREATE_VERIFICATION,
					);
				}
				await ctx.context.runInBackgroundOrAwait(
					opts.sendOTP(
						{
							phoneNumber,
							code: otp,
						},
						ctx,
					),
				);
				throw APIError.from(
					"UNAUTHORIZED",
					PHONE_NUMBER_ERROR_CODES.PHONE_NUMBER_NOT_VERIFIED,
				);
			}
			const session = await ctx.context.internalAdapter.createSession(
				user.id,
				ctx.body.rememberMe === false,
			);
			if (!session) {
				ctx.context.logger.error("Failed to create session");
				throw APIError.from(
					"UNAUTHORIZED",
					BASE_ERROR_CODES.FAILED_TO_CREATE_SESSION,
				);
			}

			await setSessionCookie(
				ctx,
				{
					session,
					user: user,
				},
				ctx.body.rememberMe === false,
			);
			return ctx.json({
				token: session.token,
				user: parseUserOutput(ctx.context.options, user),
			});
		},
	);

const sendPhoneNumberOTPBodySchema = z.object({
	phoneNumber: z.string().meta({
		description: 'Phone number to send OTP. Eg: "+1234567890"',
	}),
});

const consumePhoneNumberOTPBodySchema = z.object({
	phoneNumber: z.string().meta({
		description: 'Phone number to verify. Eg: "+1234567890"',
	}),
	code: z.string().meta({
		description: 'OTP code. Eg: "123456"',
	}),
});

/**
 * ### Endpoint
 *
 * POST `/phone-number/send-otp`
 *
 * ### API Methods
 *
 * **server:**
 * `auth.api.sendPhoneNumberOTP`
 *
 * **client:**
 * `authClient.phoneNumber.sendOtp`
 *
 * @see [Read our docs to learn more.](https://better-auth.com/docs/plugins/phone-number#api-method-phone-number-send-otp)
 */
export const sendPhoneNumberOTP = (opts: RequiredPhoneNumberOptions) =>
	createAuthEndpoint(
		"/phone-number/send-otp",
		{
			method: "POST",
			body: sendPhoneNumberOTPBodySchema,
			metadata: {
				openapi: {
					summary: "Send OTP to phone number",
					description: "Use this endpoint to send OTP to phone number",
					responses: {
						200: {
							description: "Success",
							content: {
								"application/json": {
									schema: {
										type: "object",
										properties: {
											message: {
												type: "string",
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
			if (!opts?.sendOTP) {
				ctx.context.logger.warn("sendOTP not implemented");
				throw APIError.from(
					"NOT_IMPLEMENTED",
					PHONE_NUMBER_ERROR_CODES.SEND_OTP_NOT_IMPLEMENTED,
				);
			}

			if (opts.phoneNumberValidator) {
				const isValidNumber = await opts.phoneNumberValidator(
					ctx.body.phoneNumber,
				);
				if (!isValidNumber) {
					throw APIError.from(
						"BAD_REQUEST",
						PHONE_NUMBER_ERROR_CODES.INVALID_PHONE_NUMBER,
					);
				}
			}

			await assertOTPSendAllowed(ctx, {
				limit: opts.sendRateLimit,
				plugin: "phone-number",
				recipient: ctx.body.phoneNumber,
				error: PHONE_NUMBER_ERROR_CODES.TOO_MANY_OTP_REQUESTS,
			});
			const code = await issuePhoneNumberOTP(
				ctx,
				opts,
				phoneNumberOTPIdentifier(ctx.body.phoneNumber),
			);
			if (!code) {
				throw APIError.from(
					"INTERNAL_SERVER_ERROR",
					BASE_ERROR_CODES.FAILED_TO_CREATE_VERIFICATION,
				);
			}
			const sendOTPResult = opts.sendOTP(
				{
					phoneNumber: ctx.body.phoneNumber,
					code,
				},
				ctx,
			);
			if (
				ctx.context.options.advanced?.backgroundTasks?.handler &&
				sendOTPResult instanceof Promise
			) {
				try {
					ctx.context.runInBackground(
						sendOTPResult.catch((e) => {
							ctx.context.logger.error("Failed to run background task:", e);
						}),
					);
				} catch (e) {
					ctx.context.logger.error("Failed to run background task:", e);
				}
			} else {
				await sendOTPResult;
			}
			return ctx.json({ message: "code sent" });
		},
	);

async function verifyAndConsumePhoneNumberOTP(
	ctx: GenericEndpointContext,
	opts: RequiredPhoneNumberOptions,
	body: {
		phoneNumber: string;
		code: string;
	},
) {
	const { phoneNumber, code } = body;
	const identifier = phoneNumberOTPIdentifier(phoneNumber);
	if (opts.verifyOTP) {
		await verifyWithCustomVerifier(
			ctx,
			opts.verifyOTP,
			phoneNumber,
			code,
			identifier,
		);
		return;
	}

	await verifyPhoneNumberOTP(ctx, opts, identifier, code);
}

/** Checks the code with `verifyOTP`, then drops the code stored under `identifier`. */
async function verifyWithCustomVerifier(
	ctx: GenericEndpointContext,
	verifyOTP: NonNullable<RequiredPhoneNumberOptions["verifyOTP"]>,
	phoneNumber: string,
	code: string,
	identifier: string,
) {
	const isValid = await verifyOTP({ phoneNumber, code }, ctx);
	if (!isValid) {
		throw APIError.from("BAD_REQUEST", PHONE_NUMBER_ERROR_CODES.INVALID_OTP);
	}
	await ctx.context.internalAdapter.deleteVerificationByIdentifier(identifier);
}

/**
 * ### API Methods
 *
 * **server:**
 * `auth.api.consumePhoneNumberOTP`
 *
 * Verifies and consumes an OTP without updating a user or creating a session.
 */
export const consumePhoneNumberOTP = (opts: RequiredPhoneNumberOptions) =>
	createAuthEndpoint(
		{
			method: "POST",
			body: consumePhoneNumberOTPBodySchema,
			metadata: HIDE_METADATA,
		},
		async (ctx) => {
			await verifyAndConsumePhoneNumberOTP(ctx, opts, ctx.body);
			return ctx.json({ status: true });
		},
	);

const verifyPhoneNumberBodySchema = z
	.object({
		/**
		 * Phone number
		 */
		phoneNumber: z.string().meta({
			description: 'Phone number to verify. Eg: "+1234567890"',
		}),
		/**
		 * OTP code
		 */
		code: z.string().meta({
			description: 'OTP code. Eg: "123456"',
		}),
		/**
		 * Disable session creation after verification
		 * @default false
		 */
		disableSession: z
			.boolean()
			.meta({
				description: "Disable session creation after verification. Eg: false",
			})
			.optional(),
		/**
		 * This checks if there is a session already
		 * and updates the phone number with the provided
		 * phone number
		 */
		updatePhoneNumber: z
			.boolean()
			.meta({
				description:
					"Check if there is a session and update the phone number. Eg: true",
			})
			.optional(),
	})
	.and(z.record(z.string(), z.any()));

/**
 * ### Endpoint
 *
 * POST `/phone-number/verify`
 *
 * ### API Methods
 *
 * **server:**
 * `auth.api.verifyPhoneNumber`
 *
 * **client:**
 * `authClient.phoneNumber.verify`
 *
 * @see [Read our docs to learn more.](https://better-auth.com/docs/plugins/phone-number#api-method-phone-number-verify)
 */
export const verifyPhoneNumber = (opts: RequiredPhoneNumberOptions) =>
	createAuthEndpoint(
		"/phone-number/verify",
		{
			method: "POST",
			body: verifyPhoneNumberBodySchema,
			metadata: {
				openapi: {
					summary: "Verify phone number",
					description: "Use this endpoint to verify phone number",
					responses: {
						"200": {
							description: "Phone number verified successfully",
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
													"Session token if session is created, null if disableSession is true or no session is created",
											},
											user: {
												type: "object",
												nullable: true,
												properties: {
													id: {
														type: "string",
														description: "Unique identifier of the user",
													},
													email: {
														type: "string",
														format: "email",
														nullable: true,
														description: "User's email address",
													},
													emailVerified: {
														type: "boolean",
														nullable: true,
														description: "Whether the email is verified",
													},
													name: {
														type: "string",
														nullable: true,
														description: "User's name",
													},
													image: {
														type: "string",
														format: "uri",
														nullable: true,
														description: "User's profile image URL",
													},
													phoneNumber: {
														type: "string",
														description: "User's phone number",
													},
													phoneNumberVerified: {
														type: "boolean",
														description: "Whether the phone number is verified",
													},
													createdAt: {
														type: "string",
														format: "date-time",
														description: "Timestamp when the user was created",
													},
													updatedAt: {
														type: "string",
														format: "date-time",
														description:
															"Timestamp when the user was last updated",
													},
												},
												required: [
													"id",
													"phoneNumber",
													"phoneNumberVerified",
													"createdAt",
													"updatedAt",
												],
												description:
													"User object with phone number details, null if no user is created or found",
											},
										},
										required: ["status"],
									},
								},
							},
						},
						400: {
							description: "Invalid OTP",
						},
					},
				},
			},
		},
		async (ctx) => {
			await verifyAndConsumePhoneNumberOTP(ctx, opts, ctx.body);

			if (ctx.body.updatePhoneNumber) {
				// Replacing the number changes a sign-in method, so a session revoked
				// in the store must not pass on its cookie cache alone.
				const session = await getAuthoritativeSessionFromCtx(ctx);
				if (!session) {
					throw APIError.from("UNAUTHORIZED", BASE_ERROR_CODES.USER_NOT_FOUND);
				}
				const user = await runWithTransaction(ctx.context.adapter, async () => {
					const adapter = await getCurrentAdapter(ctx.context.adapter);
					const existingUser = await adapter.findMany<UserWithPhoneNumber>({
						model: "user",
						where: [
							{
								field: "phoneNumber",
								value: ctx.body.phoneNumber,
							},
						],
					});
					if (existingUser.some((existing) => existing.phoneNumberVerified)) {
						throw APIError.from(
							"BAD_REQUEST",
							PHONE_NUMBER_ERROR_CODES.PHONE_NUMBER_EXIST,
						);
					}
					// An unverified number is only a claim, so it yields to the caller who
					// proved the number with an OTP. The guard on the number keeps a
					// claimant that has since moved to another number untouched.
					for (const claimant of existingUser) {
						if (claimant.id === session.user.id) continue;
						await adapter.updateMany({
							model: "user",
							where: [
								{
									field: "id",
									value: claimant.id,
								},
								{
									field: opts.phoneNumber,
									value: ctx.body.phoneNumber,
								},
							],
							update: {
								[opts.phoneNumber]: null,
								[opts.phoneNumberVerified]: false,
							},
						});
					}
					const updated =
						await ctx.context.internalAdapter.updateUser<UserWithPhoneNumber>(
							session.user.id,
							{
								[opts.phoneNumber]: ctx.body.phoneNumber,
								[opts.phoneNumberVerified]: true,
							},
						);
					// A vetoing update hook returns null; throw inside the transaction so
					// the claimant keeps the number.
					if (!updated) {
						throw APIError.from(
							"INTERNAL_SERVER_ERROR",
							BASE_ERROR_CODES.FAILED_TO_UPDATE_USER,
						);
					}
					return updated;
				});
				await opts?.callbackOnVerification?.(
					{
						phoneNumber: ctx.body.phoneNumber,
						user,
					},
					ctx,
				);
				return ctx.json({
					status: true,
					token: session.session.token,
					user: parseUserOutput(ctx.context.options, user),
				});
			}

			let user = await ctx.context.adapter.findOne<UserWithPhoneNumber>({
				model: "user",
				where: [
					{
						value: ctx.body.phoneNumber,
						field: opts.phoneNumber,
					},
				],
			});
			if (!user && !opts.signUpOnVerification) {
				throw APIError.from(
					"BAD_REQUEST",
					PHONE_NUMBER_ERROR_CODES.PHONE_NUMBER_NOT_EXIST,
				);
			}
			if (!user) {
				if (opts?.signUpOnVerification) {
					const {
						phoneNumber,
						code,
						disableSession,
						updatePhoneNumber,
						...rest
					} = ctx.body;
					const additionalFields = parseUserInput(
						ctx.context.options,
						rest,
						"create",
					);
					user =
						await ctx.context.internalAdapter.createUser<UserWithPhoneNumber>(
							{
								...additionalFields,
								email: opts.signUpOnVerification.getTempEmail(
									ctx.body.phoneNumber,
								),
								name: opts.signUpOnVerification.getTempName
									? opts.signUpOnVerification.getTempName(ctx.body.phoneNumber)
									: ctx.body.phoneNumber,
								[opts.phoneNumber]: ctx.body.phoneNumber,
								[opts.phoneNumberVerified]: true,
							},
							{ method: "phone-number" },
						);
					if (!user) {
						throw APIError.from(
							"INTERNAL_SERVER_ERROR",
							BASE_ERROR_CODES.FAILED_TO_CREATE_USER,
						);
					}
				}
			} else {
				if (!user.phoneNumberVerified) {
					const ownsPendingPhone = await hasPendingPhoneOwnership(
						ctx,
						user.id,
						ctx.body.phoneNumber,
					);
					if (!ownsPendingPhone) {
						throw APIError.from(
							"BAD_REQUEST",
							PHONE_NUMBER_ERROR_CODES.PHONE_NUMBER_PENDING_VERIFICATION,
						);
					}
				}
				user =
					await ctx.context.internalAdapter.updateUser<UserWithPhoneNumber>(
						user.id,
						{
							[opts.phoneNumberVerified]: true,
						},
					);
			}
			if (!user) {
				throw APIError.from(
					"INTERNAL_SERVER_ERROR",
					BASE_ERROR_CODES.FAILED_TO_UPDATE_USER,
				);
			}

			await opts?.callbackOnVerification?.(
				{
					phoneNumber: ctx.body.phoneNumber,
					user,
				},
				ctx,
			);

			if (!ctx.body.disableSession) {
				const session = await ctx.context.internalAdapter.createSession(
					user.id,
				);
				if (!session) {
					throw APIError.from(
						"INTERNAL_SERVER_ERROR",
						BASE_ERROR_CODES.FAILED_TO_CREATE_SESSION,
					);
				}
				await setSessionCookie(ctx, {
					session,
					user,
				});
				return ctx.json({
					status: true,
					token: session.token,
					user: parseUserOutput(ctx.context.options, user),
				});
			}

			return ctx.json({
				status: true,
				token: null,
				user: parseUserOutput(ctx.context.options, user),
			});
		},
	);

const requestPasswordResetPhoneNumberBodySchema = z.object({
	phoneNumber: z.string(),
});

export const requestPasswordResetPhoneNumber = (
	opts: RequiredPhoneNumberOptions,
) =>
	createAuthEndpoint(
		"/phone-number/request-password-reset",
		{
			method: "POST",
			body: requestPasswordResetPhoneNumberBodySchema,
			metadata: {
				openapi: {
					description: "Request OTP for password reset via phone number",
					responses: {
						"200": {
							description: "OTP sent successfully for password reset",
							content: {
								"application/json": {
									schema: {
										type: "object",
										properties: {
											status: {
												type: "boolean",
												description:
													"Indicates if the OTP was sent successfully",
												enum: [true],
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
			await assertOTPSendAllowed(ctx, {
				limit: opts.sendRateLimit,
				plugin: "phone-number",
				recipient: ctx.body.phoneNumber,
				error: PHONE_NUMBER_ERROR_CODES.TOO_MANY_OTP_REQUESTS,
			});
			const user = await ctx.context.adapter.findOne<UserWithPhoneNumber>({
				model: "user",
				where: [
					{
						value: ctx.body.phoneNumber,
						field: opts.phoneNumber,
					},
				],
			});
			const code = await issuePhoneNumberOTP(
				ctx,
				opts,
				phoneNumberResetIdentifier(ctx.body.phoneNumber),
			);
			// Answer the same for a missing or unverified number, so the response
			// does not reveal either.
			if (!user?.phoneNumberVerified) {
				return ctx.json({
					status: true,
				});
			}
			// A vetoed code is not sent, and the reply does not reveal the account.
			if (!code) {
				return ctx.json({
					status: true,
				});
			}
			if (opts.sendPasswordResetOTP) {
				await ctx.context.runInBackgroundOrAwait(
					opts.sendPasswordResetOTP(
						{
							phoneNumber: ctx.body.phoneNumber,
							code,
						},
						ctx,
					),
				);
			}
			return ctx.json({
				status: true,
			});
		},
	);

const resetPasswordPhoneNumberBodySchema = z.object({
	otp: z.string().meta({
		description: 'The one time password to reset the password. Eg: "123456"',
	}),
	phoneNumber: z.string().meta({
		description:
			'The phone number to the account which intends to reset the password for. Eg: "+1234567890"',
	}),
	newPassword: z.string().meta({
		description: `The new password. Eg: "new-and-secure-password"`,
	}),
});

export const resetPasswordPhoneNumber = (opts: RequiredPhoneNumberOptions) =>
	createAuthEndpoint(
		"/phone-number/reset-password",
		{
			method: "POST",
			body: resetPasswordPhoneNumberBodySchema,
			metadata: {
				openapi: {
					description: "Reset password using phone number OTP",
					responses: {
						"200": {
							description: "Password reset successfully",
							content: {
								"application/json": {
									schema: {
										type: "object",
										properties: {
											status: {
												type: "boolean",
												description:
													"Indicates if the password was reset successfully",
												enum: [true],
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
			const phoneResetIdentifier = phoneNumberResetIdentifier(
				ctx.body.phoneNumber,
			);
			assertPasswordNotTooShort(ctx, ctx.body.newPassword);
			assertPasswordNotTooLong(ctx, ctx.body.newPassword);
			// A custom verifier spends the code. The built-in check goes through the
			// consume gate so every guess counts, and restores a correct code for the
			// reset transaction to spend.
			if (opts.verifyOTP) {
				await verifyWithCustomVerifier(
					ctx,
					opts.verifyOTP,
					ctx.body.phoneNumber,
					ctx.body.otp,
					phoneResetIdentifier,
				);
			} else {
				await verifyPhoneNumberOTP(
					ctx,
					opts,
					phoneResetIdentifier,
					ctx.body.otp,
					"restore",
				);
			}
			const user = await ctx.context.adapter.findOne<UserWithPhoneNumber>({
				model: "user",
				where: [
					{
						field: "phoneNumber",
						value: ctx.body.phoneNumber,
					},
				],
			});
			if (!user) {
				throw APIError.from(
					"BAD_REQUEST",
					PHONE_NUMBER_ERROR_CODES.UNEXPECTED_ERROR,
				);
			}
			// An unverified number does not prove the account is the caller's.
			if (!user.phoneNumberVerified) {
				throw APIError.from(
					"BAD_REQUEST",
					PHONE_NUMBER_ERROR_CODES.PHONE_NUMBER_PENDING_VERIFICATION,
				);
			}
			const hashedPassword = await ctx.context.password.hash(
				ctx.body.newPassword,
			);
			await resetCredentialPassword(
				ctx,
				user.id,
				hashedPassword,
				opts.verifyOTP
					? undefined
					: () =>
							verifyPhoneNumberOTP(
								ctx,
								opts,
								phoneResetIdentifier,
								ctx.body.otp,
							),
			);

			if (ctx.context.options.emailAndPassword?.onPasswordReset) {
				await ctx.context.options.emailAndPassword.onPasswordReset(
					{ user },
					ctx.request,
				);
			}

			return ctx.json({
				status: true,
			});
		},
	);

/**
 * Atomically verifies a phone-number OTP against a stored verification value.
 *
 * Consuming the row is the race gate: the first concurrent caller wins the
 * row, every racer behind it gets `null` and is rejected, so the same code can
 * never satisfy two simultaneous verifications. On a wrong code that is still
 * within the attempt budget, the row is recreated with the same value, expiry
 * and creation time and an incremented attempt counter. Once the budget is
 * exhausted the row is not recreated. With `"restore"`, a correct code is
 * written back unchanged so a follow-up call can spend it.
 */
async function verifyPhoneNumberOTP(
	ctx: GenericEndpointContext,
	opts: RequiredPhoneNumberOptions,
	identifier: string,
	providedCode: string,
	successDisposition: "consume" | "restore" = "consume",
): Promise<void> {
	const existing =
		await ctx.context.internalAdapter.findVerificationValue(identifier);
	if (!existing) {
		throw APIError.from("BAD_REQUEST", PHONE_NUMBER_ERROR_CODES.OTP_NOT_FOUND);
	}
	// Do not delete here: a code issued after this read would go with it.
	if (existing.expiresAt < new Date()) {
		throw APIError.from("BAD_REQUEST", PHONE_NUMBER_ERROR_CODES.OTP_EXPIRED);
	}

	const allowedAttempts = opts?.allowedAttempts ?? 3;
	const consumed =
		await ctx.context.internalAdapter.consumeVerificationValue(identifier);
	if (!consumed) {
		throw APIError.from("BAD_REQUEST", PHONE_NUMBER_ERROR_CODES.INVALID_OTP);
	}

	const [otpValue, rawAttempts] = consumed.value.split(":");
	const attempts = parseVerificationAttempts(rawAttempts);
	if (attempts >= allowedAttempts) {
		throw APIError.from(
			"FORBIDDEN",
			PHONE_NUMBER_ERROR_CODES.TOO_MANY_ATTEMPTS,
		);
	}
	// A code issued while this one was being checked replaces it, so the
	// write-back yields to it instead of reviving the old code.
	const writeBack = (value: string) =>
		restoreVerification(ctx, {
			value,
			identifier,
			expiresAt: consumed.expiresAt,
			createdAt: consumed.createdAt,
		});
	if (otpValue !== providedCode) {
		await writeBack(`${otpValue}:${attempts + 1}`);
		throw APIError.from("BAD_REQUEST", PHONE_NUMBER_ERROR_CODES.INVALID_OTP);
	}
	if (successDisposition === "consume") return;

	const restored = await writeBack(consumed.value);
	// A verification.create.before hook can veto the restore by returning false.
	if (!restored) {
		throw APIError.fromStatus("INTERNAL_SERVER_ERROR", {
			message: "Unable to complete OTP verification",
		});
	}
	if (restored.value !== consumed.value) {
		throw APIError.from("BAD_REQUEST", PHONE_NUMBER_ERROR_CODES.INVALID_OTP);
	}
}

async function issuePhoneNumberOTP(
	ctx: GenericEndpointContext,
	opts: RequiredPhoneNumberOptions,
	identifier: string,
) {
	const code = generateOTP(opts.otpLength);
	const verification = {
		value: `${code}:0`,
		identifier,
		expiresAt: getDate(opts.expiresIn, "sec"),
	};
	await ctx.context.internalAdapter.deleteVerificationByIdentifier(identifier);
	const stored = await createOrFindVerification(ctx, verification);
	// A verification.create.before hook can veto the create by returning false.
	if (!stored) return null;
	if (stored.value === verification.value) return code;

	const [storedCode, attempts] = stored.value.split(":");
	const reusable =
		stored.expiresAt >= new Date() &&
		parseVerificationAttempts(attempts) < (opts.allowedAttempts ?? 3);
	if (reusable && storedCode) return storedCode;
	const replaced =
		await ctx.context.internalAdapter.updateVerificationByIdentifier(
			identifier,
			{
				value: verification.value,
				expiresAt: verification.expiresAt,
				createdAt: new Date(),
			},
		);
	// A verification.update.before hook can veto the replacement by returning false.
	return replaced ? code : null;
}

function parseVerificationAttempts(value: string | undefined) {
	const attempts = Number(value ?? 0);
	return Number.isSafeInteger(attempts) && attempts > 0 ? attempts : 0;
}

// The prefix keeps a phone number from addressing another flow's verification record.
function phoneNumberOTPIdentifier(phoneNumber: string) {
	return `phone-number-otp-${phoneNumber}`;
}

function phoneNumberResetIdentifier(phoneNumber: string) {
	return `phone-number-reset-${phoneNumber}`;
}

function generateOTP(size: number) {
	return generateRandomString(size, "0-9");
}
