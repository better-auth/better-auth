import type { AuthContext } from "@better-auth/core";
import { createAuthEndpoint } from "@better-auth/core/api";
import { APIError, BASE_ERROR_CODES } from "@better-auth/core/error";
import { generateId } from "@better-auth/core/utils/id";
import * as z from "zod";
import { hashVerificationSecret } from "../../db/verification-token-storage";
import { getDate } from "../../utils/date";
import {
	assertPasswordNotTooLong,
	assertPasswordNotTooShort,
	resetCredentialPassword,
	validatePassword,
} from "../../utils/password";
import { originCheck } from "../middlewares";
import { sensitiveSessionMiddleware } from "./session";

const RESET_PASSWORD_PREFIX = "reset-password:";
const RESET_PASSWORD_TOKEN_LENGTH = 24;
/**
 * Every reset token is `generateId(RESET_PASSWORD_TOKEN_LENGTH)`. A value of
 * any other shape cannot be one this server issued, so it is rejected before
 * it reaches the verification lookup.
 */
const RESET_PASSWORD_TOKEN_PATTERN = new RegExp(
	`^[a-zA-Z0-9]{${RESET_PASSWORD_TOKEN_LENGTH}}$`,
);

/**
 * Reset tokens are stored as a hash, so the verification table never holds
 * the value that was emailed.
 */
async function getResetPasswordIdentifier(token: string): Promise<string> {
	return `${RESET_PASSWORD_PREFIX}${await hashVerificationSecret(token)}`;
}

async function findResetPasswordVerification(ctx: AuthContext, token: string) {
	if (!RESET_PASSWORD_TOKEN_PATTERN.test(token)) return null;
	const identifier = await getResetPasswordIdentifier(token);
	const verification =
		await ctx.internalAdapter.findVerificationValue(identifier);
	if (verification) {
		return { identifier, verification };
	}
	// Tokens issued before reset tokens were hashed are stored as sent. Keep
	// accepting them so links emailed before an upgrade work until they
	// expire. A stored hash cannot reach this lookup: it fails the pattern.
	const legacyIdentifier = `${RESET_PASSWORD_PREFIX}${token}`;
	const legacyVerification =
		await ctx.internalAdapter.findVerificationValue(legacyIdentifier);
	if (legacyVerification) {
		return { identifier: legacyIdentifier, verification: legacyVerification };
	}
	return null;
}

function redirectError(
	ctx: AuthContext,
	callbackURL: string | undefined,
	query?: Record<string, string> | undefined,
): string {
	const url = callbackURL
		? new URL(callbackURL, ctx.baseURL)
		: new URL(`${ctx.baseURL}/error`);
	if (query)
		Object.entries(query).forEach(([k, v]) => url.searchParams.set(k, v));
	return url.href;
}

function redirectCallback(
	ctx: AuthContext,
	callbackURL: string,
	query?: Record<string, string> | undefined,
): string {
	const url = new URL(callbackURL, ctx.baseURL);
	if (query)
		Object.entries(query).forEach(([k, v]) => url.searchParams.set(k, v));
	return url.href;
}

export const requestPasswordReset = createAuthEndpoint(
	"/request-password-reset",
	{
		method: "POST",
		body: z.object({
			/**
			 * The email address of the user to send a password reset email to.
			 */
			email: z.email().meta({
				description:
					"The email address of the user to send a password reset email to",
			}),
			/**
			 * The URL to redirect the user to reset their password.
			 * If the token isn't valid or expired, it'll be redirected with a query parameter `?
			 * error=INVALID_TOKEN`. If the token is valid, it'll be redirected with a query parameter `?
			 * token=VALID_TOKEN
			 */
			redirectTo: z
				.string()
				.meta({
					description:
						"The URL to redirect the user to reset their password. If the token isn't valid or expired, it'll be redirected with a query parameter `?error=INVALID_TOKEN`. If the token is valid, it'll be redirected with a query parameter `?token=VALID_TOKEN",
				})
				.optional(),
		}),
		metadata: {
			openapi: {
				operationId: "requestPasswordReset",
				description: "Send a password reset email to the user",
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
										},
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
		use: [originCheck((ctx) => ctx.body.redirectTo)],
	},
	async (ctx) => {
		if (!ctx.context.options.emailAndPassword?.sendResetPassword) {
			ctx.context.logger.error(
				"Reset password isn't enabled.Please pass an emailAndPassword.sendResetPassword function in your auth config!",
			);
			throw APIError.from("BAD_REQUEST", {
				message: "Reset password isn't enabled",
				code: "RESET_PASSWORD_DISABLED",
			});
		}
		const { email, redirectTo } = ctx.body;

		const user = await ctx.context.internalAdapter.findUserByEmail(email, {
			includeAccounts: true,
		});
		if (!user) {
			/**
			 * We simulate the verification token generation and the database lookup
			 * to mitigate timing attacks.
			 */
			generateId(RESET_PASSWORD_TOKEN_LENGTH);
			await ctx.context.internalAdapter.findVerificationValue(
				"dummy-verification-token",
			);
			ctx.context.logger.warn("Reset Password: User not found");
			return ctx.json({
				status: true,
				message:
					"If this email exists in our system, check your email for the reset link",
			});
		}
		const defaultExpiresIn = 60 * 60 * 1;
		const expiresAt = getDate(
			ctx.context.options.emailAndPassword.resetPasswordTokenExpiresIn ||
				defaultExpiresIn,
			"sec",
		);
		const verificationToken = generateId(RESET_PASSWORD_TOKEN_LENGTH);
		const verification =
			await ctx.context.internalAdapter.createVerificationValue({
				value: user.user.id,
				identifier: await getResetPasswordIdentifier(verificationToken),
				expiresAt,
			});
		// A vetoed token is not sent, and the response matches the one for an
		// unknown email so it does not reveal that the account exists.
		if (!verification) {
			ctx.context.logger.warn(
				"Reset Password: a verification hook vetoed the reset token",
			);
			return ctx.json({
				status: true,
				message:
					"If this email exists in our system, check your email for the reset link",
			});
		}
		const callbackURL = redirectTo ? encodeURIComponent(redirectTo) : "";
		const url = `${ctx.context.baseURL}/reset-password/${verificationToken}?callbackURL=${callbackURL}`;
		await ctx.context.runInBackgroundOrAwait(
			ctx.context.options.emailAndPassword.sendResetPassword(
				{
					user: user.user,
					url,
					token: verificationToken,
				},
				ctx.request,
			),
		);
		return ctx.json({
			status: true,
			message:
				"If this email exists in our system, check your email for the reset link",
		});
	},
);

export const requestPasswordResetCallback = createAuthEndpoint(
	"/reset-password/:token",
	{
		method: "GET",
		operationId: "resetPasswordCallback",
		query: z.object({
			callbackURL: z.string().meta({
				description: "The URL to redirect the user to reset their password",
			}),
		}),
		use: [originCheck((ctx) => ctx.query.callbackURL)],
		metadata: {
			openapi: {
				operationId: "resetPasswordCallback",
				description: "Redirects the user to the callback URL with the token",
				parameters: [
					{
						name: "token",
						in: "path",
						required: true,
						description: "The token to reset the password",
						schema: {
							type: "string",
						},
					},
					{
						name: "callbackURL",
						in: "query",
						required: true,
						description: "The URL to redirect the user to reset their password",
						schema: {
							type: "string",
						},
					},
				],
				responses: {
					"200": {
						description: "Success",
						content: {
							"application/json": {
								schema: {
									type: "object",
									properties: {
										token: {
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
		const { token } = ctx.params;
		const { callbackURL } = ctx.query;
		if (!token || !callbackURL) {
			throw ctx.redirect(
				redirectError(ctx.context, callbackURL, { error: "INVALID_TOKEN" }),
			);
		}
		const found = await findResetPasswordVerification(ctx.context, token);
		if (!found || found.verification.expiresAt < new Date()) {
			throw ctx.redirect(
				redirectError(ctx.context, callbackURL, { error: "INVALID_TOKEN" }),
			);
		}

		throw ctx.redirect(redirectCallback(ctx.context, callbackURL, { token }));
	},
);

export const resetPassword = createAuthEndpoint(
	"/reset-password",
	{
		method: "POST",
		operationId: "resetPassword",
		query: z
			.object({
				token: z.string().optional(),
			})
			.optional(),
		body: z.object({
			newPassword: z.string().meta({
				description: "The new password to set",
			}),
			token: z
				.string()
				.meta({
					description: "The token to reset the password",
				})
				.optional(),
		}),
		metadata: {
			openapi: {
				operationId: "resetPassword",
				description: "Reset the password for a user",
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
		const token = ctx.body.token || ctx.query?.token;
		if (!token) {
			throw APIError.from("BAD_REQUEST", BASE_ERROR_CODES.INVALID_TOKEN);
		}

		const { newPassword } = ctx.body;

		assertPasswordNotTooShort(ctx, newPassword);
		assertPasswordNotTooLong(ctx, newPassword);

		// Look the token up without spending it, so a rejected password (including
		// a haveIBeenPwned rejection inside `password.hash`) leaves the link usable.
		// It is consumed inside the reset transaction below.
		const found = await findResetPasswordVerification(ctx.context, token);
		if (!found || found.verification.expiresAt < new Date()) {
			throw APIError.from("BAD_REQUEST", BASE_ERROR_CODES.INVALID_TOKEN);
		}
		const { identifier: id, verification } = found;
		const userId = verification.value;
		const user = await ctx.context.internalAdapter.findUserById(userId);
		if (!user) {
			throw APIError.from("BAD_REQUEST", BASE_ERROR_CODES.USER_NOT_FOUND);
		}
		const hashedPassword = await ctx.context.password.hash(newPassword);
		await resetCredentialPassword(ctx, userId, hashedPassword, async () => {
			// Consuming is the single-winner gate: of two concurrent requests with
			// the same token, only the first gets the row back.
			const consumed =
				await ctx.context.internalAdapter.consumeVerificationValue(id);
			if (!consumed) {
				throw APIError.from("BAD_REQUEST", BASE_ERROR_CODES.INVALID_TOKEN);
			}
		});

		if (ctx.context.options.emailAndPassword?.onPasswordReset) {
			await ctx.context.options.emailAndPassword.onPasswordReset(
				{
					user,
				},
				ctx.request,
			);
		}
		return ctx.json({
			status: true,
		});
	},
);

export const verifyPassword = createAuthEndpoint(
	"/verify-password",
	{
		method: "POST",
		body: z.object({
			/**
			 * The password to verify
			 */
			password: z.string().meta({
				description: "The password to verify",
			}),
		}),
		metadata: {
			scope: "server",
			openapi: {
				operationId: "verifyPassword",
				description: "Verify the current user's password",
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
										},
									},
								},
							},
						},
					},
				},
			},
		},
		use: [sensitiveSessionMiddleware],
	},
	async (ctx) => {
		const { password } = ctx.body;
		const session = ctx.context.session;

		const isValid = await validatePassword(ctx, {
			password,
			userId: session.user.id,
		});

		if (!isValid) {
			throw APIError.from("BAD_REQUEST", BASE_ERROR_CODES.INVALID_PASSWORD);
		}

		return ctx.json({
			status: true,
		});
	},
);
