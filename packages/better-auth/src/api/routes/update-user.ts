import type {
	BetterAuthOptions,
	GenericEndpointContext,
} from "@better-auth/core";
import {
	createAuthEndpoint,
	createAuthMiddleware,
} from "@better-auth/core/api";
import { runWithTransaction } from "@better-auth/core/context";
import type { User } from "@better-auth/core/db";
import { APIError, BASE_ERROR_CODES } from "@better-auth/core/error";
import * as z from "zod";
import { deleteSessionCookie, setSessionCookie } from "../../cookies";
import { generateRandomString } from "../../crypto";
import { parseUserInput, parseUserOutput } from "../../db/schema";
import type { AdditionalUserFieldsInput } from "../../types";
import { assertCredentialLinkAuthority } from "../../utils/credential-link";
import {
	assertPasswordNotTooLong,
	assertPasswordNotTooShort,
} from "../../utils/password";
import { isPlaceholderEmail } from "../../utils/placeholder-email";
import { originCheck } from "../middlewares";
import { createEmailVerificationToken } from "./email-verification";
import {
	getAuthoritativeSessionFromCtx,
	getSessionFromCtx,
	isStateful,
	sensitiveSessionMiddleware,
} from "./session";

const updateUserBodySchema = z.record(
	z.string().meta({
		description: "Field name must be a string",
	}),
	z.any(),
);

/**
 * Updating the user re-signs the session cookie, so a revoked session must not
 * pass on its cookie cache alone. API-key sessions are verified on every
 * request instead.
 */
const updateUserSessionMiddleware = createAuthMiddleware(async (ctx) => {
	const session = await getAuthoritativeSessionFromCtx(ctx, {
		allowOutsideStore: true,
	});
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

const SUPPRESSED_USER_UPDATE = Symbol("SUPPRESSED_USER_UPDATE");

type UpdatePersistedUserResult =
	| { status: "vetoed" }
	| { status: "updated"; user: User };

/**
 * Persists a user update and resolves the committed user row for session-cookie
 * refresh. Distinguishes hook vetoes (and caller-suppressed post-hook patches)
 * from genuine persistence failures, re-reads the row on an idempotent 0-row
 * update, and falls back to the post-hook patch only in DB-less stateless mode.
 */
async function tryUpdatePersistedUser(
	ctx: GenericEndpointContext,
	sessionUser: User,
	updateData: Record<string, unknown>,
	options?: {
		shouldSuppressWrite?: (data: Record<string, unknown>) => boolean;
	},
): Promise<UpdatePersistedUserResult> {
	let hookPassed = false;
	let transformedPatch: Record<string, unknown> = updateData;
	let user: User | null;
	try {
		// `updateWithHooks` runs `validateWrite` only after all `update.before` hooks
		// pass without returning `false`, letting us distinguish a veto from a null
		// adapter return without altering the `internalAdapter` contract.
		user = await ctx.context.internalAdapter.updateUser(
			sessionUser.id,
			updateData,
			{
				validateWrite(data) {
					if (options?.shouldSuppressWrite?.(data)) {
						throw SUPPRESSED_USER_UPDATE;
					}
					hookPassed = true;
					transformedPatch = data;
				},
			},
		);
	} catch (error) {
		if (error === SUPPRESSED_USER_UPDATE) {
			return { status: "vetoed" };
		}
		throw error;
	}
	if (!hookPassed) {
		return { status: "vetoed" };
	}
	if (user) {
		return { status: "updated", user };
	}
	if (ctx.context.options.database) {
		const persistedUser = await ctx.context.internalAdapter.findUserById(
			sessionUser.id,
		);
		if (!persistedUser) {
			throw APIError.from(
				"BAD_REQUEST",
				BASE_ERROR_CODES.FAILED_TO_UPDATE_USER,
			);
		}
		return { status: "updated", user: persistedUser };
	}
	const sanitizedPatch = Object.fromEntries(
		Object.entries(transformedPatch).filter(
			([_, value]) => value !== undefined,
		),
	);
	return {
		status: "updated",
		user: {
			...sessionUser,
			...sanitizedPatch,
		},
	};
}

/**
 * Persists a user update and rejects hook vetoes with `FAILED_TO_UPDATE_USER`
 * so unpersisted input is never signed into the cookie cache.
 */
async function updatePersistedUser(
	ctx: GenericEndpointContext,
	sessionUser: User,
	updateData: Record<string, unknown>,
): Promise<User> {
	const result = await tryUpdatePersistedUser(ctx, sessionUser, updateData);
	if (result.status === "vetoed") {
		throw APIError.from("BAD_REQUEST", BASE_ERROR_CODES.FAILED_TO_UPDATE_USER);
	}
	return result.user;
}

export const updateUser = <O extends BetterAuthOptions>() =>
	createAuthEndpoint(
		"/update-user",
		{
			method: "POST",
			operationId: "updateUser",
			body: updateUserBodySchema,
			use: [updateUserSessionMiddleware],
			metadata: {
				$Infer: {
					body: {} as Partial<AdditionalUserFieldsInput<O>> & {
						name?: string | undefined;
						image?: string | undefined | null;
					},
				},
				openapi: {
					operationId: "updateUser",
					description: "Update the current user",
					requestBody: {
						content: {
							"application/json": {
								schema: {
									type: "object",
									properties: {
										name: {
											type: "string",
											description: "The name of the user",
										},
										image: {
											type: "string",
											description: "The image of the user",
											nullable: true,
										},
									},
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
											user: {
												type: "object",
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
			const body = ctx.body as {
				name?: string | undefined;
				image?: string | undefined;
				[key: string]: any;
			};

			if (typeof body !== "object" || Array.isArray(body)) {
				throw APIError.from(
					"BAD_REQUEST",
					BASE_ERROR_CODES.BODY_MUST_BE_AN_OBJECT,
				);
			}

			if (body.email) {
				throw APIError.from(
					"BAD_REQUEST",
					BASE_ERROR_CODES.EMAIL_CAN_NOT_BE_UPDATED,
				);
			}
			const { name, image, ...rest } = body;
			const session = ctx.context.session;
			const additionalFields = parseUserInput(
				ctx.context.options,
				rest,
				"update",
			);
			if (
				image === undefined &&
				name === undefined &&
				Object.keys(additionalFields).length === 0
			) {
				throw APIError.fromStatus("BAD_REQUEST", {
					message: "No fields to update",
				});
			}
			const updateData = {
				...(name !== undefined ? { name } : {}),
				...(image !== undefined ? { image } : {}),
				...additionalFields,
			};
			const updatedUser = await updatePersistedUser(
				ctx,
				session.user,
				updateData,
			);
			/**
			 * Update the session cookie with the persisted user data
			 */
			await setSessionCookie(ctx, {
				session: session.session,
				user: updatedUser,
			});
			return ctx.json({
				status: true,
			});
		},
	);

export const changePassword = createAuthEndpoint(
	"/change-password",
	{
		method: "POST",
		operationId: "changePassword",
		body: z.object({
			/**
			 * The new password to set
			 */
			newPassword: z.string().meta({
				description: "The new password to set",
			}),
			/**
			 * The current password of the user
			 */
			currentPassword: z.string().meta({
				description: "The current password is required",
			}),
			/**
			 * revoke all sessions that are not the
			 * current one logged in by the user
			 */
			revokeOtherSessions: z
				.boolean()
				.meta({
					description: "Must be a boolean value",
				})
				.optional(),
		}),
		use: [sensitiveSessionMiddleware],
		metadata: {
			openapi: {
				operationId: "changePassword",
				description: "Change the password of the user",
				responses: {
					"200": {
						description: "Password successfully changed",
						content: {
							"application/json": {
								schema: {
									type: "object",
									properties: {
										token: {
											type: "string",
											nullable: true, // Only present if revokeOtherSessions is true
											description:
												"New session token if other sessions were revoked",
										},
										user: {
											type: "object",
											properties: {
												id: {
													type: "string",
													description: "The unique identifier of the user",
												},
												email: {
													type: "string",
													format: "email",
													description: "The email address of the user",
												},
												name: {
													type: "string",
													description: "The name of the user",
												},
												image: {
													type: "string",
													format: "uri",
													nullable: true,
													description: "The profile image URL of the user",
												},
												emailVerified: {
													type: "boolean",
													description: "Whether the email has been verified",
												},
												createdAt: {
													type: "string",
													format: "date-time",
													description: "When the user was created",
												},
												updatedAt: {
													type: "string",
													format: "date-time",
													description: "When the user was last updated",
												},
											},
											required: [
												"id",
												"email",
												"name",
												"emailVerified",
												"createdAt",
												"updatedAt",
											],
										},
									},
									required: ["user"],
								},
							},
						},
					},
				},
			},
		},
	},
	async (ctx) => {
		const { newPassword, currentPassword, revokeOtherSessions } = ctx.body;
		const session = ctx.context.session;
		assertPasswordNotTooShort(ctx, newPassword);
		assertPasswordNotTooLong(ctx, newPassword);
		assertPasswordNotTooLong(ctx, currentPassword);

		const account = await ctx.context.internalAdapter.findCredentialAccount(
			session.user.id,
		);
		if (!account || !account.password) {
			throw APIError.from(
				"BAD_REQUEST",
				BASE_ERROR_CODES.CREDENTIAL_ACCOUNT_NOT_FOUND,
			);
		}
		const passwordHash = await ctx.context.password.hash(newPassword);
		const verify = await ctx.context.password.verify({
			hash: account.password,
			password: currentPassword,
		});
		if (!verify) {
			throw APIError.from("BAD_REQUEST", BASE_ERROR_CODES.INVALID_PASSWORD);
		}
		// Revoke before writing, in one transaction, so a failure never commits
		// the new password while the other sessions stay valid.
		const newSession = await runWithTransaction(
			ctx.context.adapter,
			async () => {
				if (revokeOtherSessions) {
					await ctx.context.internalAdapter.deleteUserSessions(session.user.id);
				}
				await ctx.context.internalAdapter.updateAccount(account.id, {
					password: passwordHash,
				});
				if (!revokeOtherSessions) return null;
				const created = await ctx.context.internalAdapter.createSession(
					session.user.id,
					undefined,
					undefined,
					undefined,
					{ deferSecondaryStorageWrites: true },
				);
				if (!created) {
					throw APIError.from(
						"INTERNAL_SERVER_ERROR",
						BASE_ERROR_CODES.FAILED_TO_GET_SESSION,
					);
				}
				return created;
			},
		);
		let token = null;
		if (newSession) {
			// set the new session cookie
			await setSessionCookie(ctx, {
				session: newSession,
				user: session.user,
			});
			token = newSession.token;
		}

		return ctx.json({
			token,
			user: parseUserOutput(ctx.context.options, session.user),
		});
	},
);

export const setPassword = createAuthEndpoint.serverOnly(
	{
		method: "POST",
		body: z.object({
			/**
			 * The new password to set
			 */
			newPassword: z.string().meta({
				description: "The new password to set is required",
			}),
		}),
		use: [sensitiveSessionMiddleware],
	},
	async (ctx) => {
		const { newPassword } = ctx.body;
		const session = ctx.context.session;
		assertPasswordNotTooShort(ctx, newPassword);
		assertPasswordNotTooLong(ctx, newPassword);

		const account = await ctx.context.internalAdapter.findCredentialAccount(
			session.user.id,
		);
		const passwordHash = await ctx.context.password.hash(newPassword);
		if (!account) {
			const linkedAccount = await ctx.context.internalAdapter.linkAccount({
				userId: session.user.id,
				providerId: "credential",
				accountId: session.user.id,
				password: passwordHash,
			});
			if (!linkedAccount) {
				throw APIError.from(
					"BAD_REQUEST",
					BASE_ERROR_CODES.FAILED_TO_UPDATE_USER,
				);
			}
			return ctx.json({
				status: true,
			});
		}
		if (!account.password) {
			await ctx.context.internalAdapter.updateAccount(account.id, {
				password: passwordHash,
			});
			return ctx.json({
				status: true,
			});
		}
		throw APIError.from("BAD_REQUEST", BASE_ERROR_CODES.PASSWORD_ALREADY_SET);
	},
);

/**
 * Deletes the signed-in user and expires the session cookies on the
 * caller's response.
 */
async function deleteCurrentUser(ctx: GenericEndpointContext, user: User) {
	const beforeDelete = ctx.context.options.user?.deleteUser?.beforeDelete;
	if (beforeDelete) {
		await beforeDelete(user, ctx.request);
	}
	// Also deletes the user's accounts and stored sessions.
	await ctx.context.internalAdapter.deleteUser(user.id);
	const remaining = await ctx.context.internalAdapter.findUserById(user.id);
	if (remaining) {
		throw APIError.from("BAD_REQUEST", BASE_ERROR_CODES.FAILED_TO_DELETE_USER);
	}
	await ctx.context.internalAdapter.deleteUserSessions(user.id);
	deleteSessionCookie(ctx);
	const afterDelete = ctx.context.options.user?.deleteUser?.afterDelete;
	if (afterDelete) {
		await afterDelete(user, ctx.request);
	}
}

/**
 * Consumes a delete-account token issued to `user` and deletes the user.
 * Runs on the caller's context so the expired cookies reach its response.
 */
async function deleteUserWithToken(
	ctx: GenericEndpointContext,
	user: User,
	token: string,
) {
	// Consume the single-use delete token atomically before any
	// destructive work so concurrent callbacks with the same token can
	// only delete the account once: the first caller wins, later racers
	// get null. A wrong-owner token is still burned by this consume.
	const verification =
		await ctx.context.internalAdapter.consumeVerificationValue(
			`delete-account-${token}`,
		);
	if (!verification || verification.value !== user.id) {
		throw APIError.from("NOT_FOUND", BASE_ERROR_CODES.INVALID_TOKEN);
	}
	await deleteCurrentUser(ctx, user);
}

export const deleteUser = createAuthEndpoint(
	"/delete-user",
	{
		method: "POST",
		use: [sensitiveSessionMiddleware],
		body: z.object({
			/**
			 * The callback URL to redirect to after the user is deleted
			 * this is only used on delete user callback
			 */
			callbackURL: z
				.string()
				.meta({
					description:
						"The callback URL to redirect to after the user is deleted",
				})
				.optional(),
			/**
			 * The password of the user. If the password isn't provided, session freshness
			 * will be checked.
			 */
			password: z
				.string()
				.meta({
					description:
						"The password of the user is required to delete the user",
				})
				.optional(),
			/**
			 * The token to delete the user. If the token is provided, the user will be deleted
			 */
			token: z
				.string()
				.meta({
					description: "The token to delete the user is required",
				})
				.optional(),
		}),
		metadata: {
			openapi: {
				operationId: "deleteUser",
				description: "Delete the user",
				requestBody: {
					content: {
						"application/json": {
							schema: {
								type: "object",
								properties: {
									callbackURL: {
										type: "string",
										description:
											"The callback URL to redirect to after the user is deleted",
									},
									password: {
										type: "string",
										description:
											"The user's password. Required if session is not fresh",
									},
									token: {
										type: "string",
										description: "The deletion verification token",
									},
								},
							},
						},
					},
				},
				responses: {
					"200": {
						description: "User deletion processed successfully",
						content: {
							"application/json": {
								schema: {
									type: "object",
									properties: {
										success: {
											type: "boolean",
											description: "Indicates if the operation was successful",
										},
										message: {
											type: "string",
											enum: ["User deleted", "Verification email sent"],
											description: "Status message of the deletion process",
										},
									},
									required: ["success", "message"],
								},
							},
						},
					},
				},
			},
		},
	},
	async (ctx) => {
		if (!ctx.context.options.user?.deleteUser?.enabled) {
			ctx.context.logger.error(
				"Delete user is disabled. Enable it in the options",
			);
			throw APIError.fromStatus("NOT_FOUND");
		}
		const session = ctx.context.session;

		if (ctx.body.password) {
			assertPasswordNotTooLong(ctx, ctx.body.password);
			const account = await ctx.context.internalAdapter.findCredentialAccount(
				session.user.id,
			);
			if (!account || !account.password) {
				throw APIError.from(
					"BAD_REQUEST",
					BASE_ERROR_CODES.CREDENTIAL_ACCOUNT_NOT_FOUND,
				);
			}
			const verify = await ctx.context.password.verify({
				hash: account.password,
				password: ctx.body.password,
			});
			if (!verify) {
				throw APIError.from("BAD_REQUEST", BASE_ERROR_CODES.INVALID_PASSWORD);
			}
		}

		if (ctx.body.token) {
			await deleteUserWithToken(ctx, session.user, ctx.body.token);
			return ctx.json({
				success: true,
				message: "User deleted",
			});
		}

		if (ctx.context.options.user.deleteUser?.sendDeleteAccountVerification) {
			assertCredentialLinkAuthority(ctx.context);
			const token = generateRandomString(32, "0-9", "a-z");
			const verification =
				await ctx.context.internalAdapter.createVerificationValue({
					value: session.user.id,
					identifier: `delete-account-${token}`,
					expiresAt: new Date(
						Date.now() +
							(ctx.context.options.user.deleteUser?.deleteTokenExpiresIn ||
								60 * 60 * 24) *
								1000,
					),
				});
			if (!verification) {
				throw APIError.from(
					"INTERNAL_SERVER_ERROR",
					BASE_ERROR_CODES.FAILED_TO_CREATE_VERIFICATION,
				);
			}
			const url = `${
				ctx.context.baseURL
			}/delete-user/callback?token=${token}&callbackURL=${encodeURIComponent(
				ctx.body.callbackURL || "/",
			)}`;
			await ctx.context.runInBackgroundOrAwait(
				ctx.context.options.user.deleteUser.sendDeleteAccountVerification(
					{
						user: session.user,
						url,
						token,
					},
					ctx.request,
				),
			);
			return ctx.json({
				success: true,
				message: "Verification email sent",
			});
		}

		if (!ctx.body.password && ctx.context.sessionConfig.freshAge !== 0) {
			const createdAt = new Date(session.session.createdAt).getTime();
			const freshAge = ctx.context.sessionConfig.freshAge * 1000;
			if (Date.now() - createdAt >= freshAge) {
				throw APIError.from("BAD_REQUEST", BASE_ERROR_CODES.SESSION_EXPIRED);
			}
		}

		await deleteCurrentUser(ctx, session.user);
		return ctx.json({
			success: true,
			message: "User deleted",
		});
	},
);

export const deleteUserCallback = createAuthEndpoint(
	"/delete-user/callback",
	{
		method: "GET",
		query: z.object({
			token: z.string().meta({
				description: "The token to verify the deletion request",
			}),
			callbackURL: z
				.string()
				.meta({
					description: "The URL to redirect to after deletion",
				})
				.optional(),
		}),
		use: [originCheck((ctx) => ctx.query.callbackURL)],
		metadata: {
			openapi: {
				description:
					"Callback to complete user deletion with verification token",
				responses: {
					"200": {
						description: "User successfully deleted",
						content: {
							"application/json": {
								schema: {
									type: "object",
									properties: {
										success: {
											type: "boolean",
											description: "Indicates if the deletion was successful",
										},
										message: {
											type: "string",
											enum: ["User deleted"],
											description: "Confirmation message",
										},
									},
									required: ["success", "message"],
								},
							},
						},
					},
				},
			},
		},
	},
	async (ctx) => {
		if (!ctx.context.options.user?.deleteUser?.enabled) {
			ctx.context.logger.error(
				"Delete user is disabled. Enable it in the options",
			);
			throw APIError.from("NOT_FOUND", {
				message: "Not found",
				code: "NOT_FOUND",
			});
		}
		// Account deletion is sensitive: bypass the cookie cache on stateful
		// deployments so a revoked-but-cached session cannot complete the deletion
		// even when paired with a valid delete-account token.
		const session = await getSessionFromCtx(ctx, {
			disableCookieCache: isStateful(ctx),
		});
		if (!session) {
			throw APIError.from(
				"NOT_FOUND",
				BASE_ERROR_CODES.FAILED_TO_GET_USER_INFO,
			);
		}
		await deleteUserWithToken(ctx, session.user, ctx.query.token);
		if (ctx.query.callbackURL) {
			throw ctx.redirect(ctx.query.callbackURL || "/");
		}
		return ctx.json({
			success: true,
			message: "User deleted",
		});
	},
);

export const changeEmail = createAuthEndpoint(
	"/change-email",
	{
		method: "POST",
		body: z.object({
			newEmail: z.email().meta({
				description:
					"The new email address to set must be a valid email address",
			}),
			callbackURL: z
				.string()
				.meta({
					description: "The URL to redirect to after email verification",
				})
				.optional(),
		}),
		use: [sensitiveSessionMiddleware],
		metadata: {
			openapi: {
				operationId: "changeEmail",
				responses: {
					"200": {
						description: "Email change request processed successfully",
						content: {
							"application/json": {
								schema: {
									type: "object",
									properties: {
										user: {
											type: "object",
											$ref: "#/components/schemas/User",
										},
										status: {
											type: "boolean",
											description: "Indicates if the request was successful",
										},
										message: {
											type: "string",
											enum: ["Email updated", "Verification email sent"],
											description: "Status message of the email change process",
											nullable: true,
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
		if (!ctx.context.options.user?.changeEmail?.enabled) {
			ctx.context.logger.error("Change email is disabled.");
			throw APIError.from(
				"BAD_REQUEST",
				BASE_ERROR_CODES.CHANGE_EMAIL_DISABLED,
			);
		}

		const newEmail = ctx.body.newEmail.toLowerCase();

		if (isPlaceholderEmail(newEmail)) {
			throw APIError.from("BAD_REQUEST", BASE_ERROR_CODES.INVALID_EMAIL);
		}

		if (newEmail === ctx.context.session.user.email) {
			ctx.context.logger.warn("Email is the same");
			throw APIError.fromStatus("BAD_REQUEST", {
				message: "Email is the same",
			});
		}

		/**
		 * Early config check: ensure at least one email-change flow is
		 * available for the current session state. Without this, an
		 * existing-email lookup would return 200 while a non-existing
		 * email would later throw 400, leaking email existence.
		 */
		const canUpdateWithoutVerification =
			ctx.context.session.user.emailVerified !== true &&
			ctx.context.options.user.changeEmail.updateEmailWithoutVerification;
		const canSendVerification =
			ctx.context.options.emailVerification?.sendVerificationEmail;
		const canSendConfirmation =
			canSendVerification &&
			ctx.context.session.user.emailVerified &&
			ctx.context.options.user.changeEmail.sendChangeEmailConfirmation;

		if (
			!canUpdateWithoutVerification &&
			!canSendConfirmation &&
			!canSendVerification
		) {
			ctx.context.logger.error("Verification email isn't enabled.");
			throw APIError.fromStatus("BAD_REQUEST", {
				message: "Verification email isn't enabled",
			});
		}

		if (canSendVerification) {
			assertCredentialLinkAuthority(ctx.context);
		}

		const existingUser =
			await ctx.context.internalAdapter.findUserByEmail(newEmail);
		if (existingUser) {
			// Simulate token generation to prevent timing attacks
			await createEmailVerificationToken(
				ctx.context.secret,
				ctx.context.session.user.email,
				newEmail,
				ctx.context.options.emailVerification?.expiresIn,
				{ userId: ctx.context.session.user.id },
			);

			ctx.context.logger.info("Change email attempt for existing email");

			return ctx.json({ status: true });
		}

		/**
		 * If the email is not verified, we can update the email if the option is enabled
		 */
		if (canUpdateWithoutVerification) {
			const currentEmail = ctx.context.session.user.email.toLowerCase();
			const updateResult = await tryUpdatePersistedUser(
				ctx,
				ctx.context.session.user,
				{ email: newEmail },
				{
					shouldSuppressWrite(data) {
						return (
							typeof data.email !== "string" ||
							data.email.toLowerCase() === currentEmail
						);
					},
				},
			);
			if (updateResult.status === "vetoed") {
				// Simulate token generation to match the existing-email branch
				await createEmailVerificationToken(
					ctx.context.secret,
					ctx.context.session.user.email,
					newEmail,
					ctx.context.options.emailVerification?.expiresIn,
					{ userId: ctx.context.session.user.id },
				);
				ctx.context.logger.info("Change email suppressed by database hook");
				return ctx.json({
					status: true,
				});
			}
			const updatedUser = updateResult.user;
			if (updatedUser.email.toLowerCase() === currentEmail) {
				throw APIError.from(
					"BAD_REQUEST",
					BASE_ERROR_CODES.FAILED_TO_UPDATE_USER,
				);
			}
			await setSessionCookie(ctx, {
				session: ctx.context.session.session,
				user: updatedUser,
			});
			if (canSendVerification) {
				const token = await createEmailVerificationToken(
					ctx.context.secret,
					updatedUser.email,
					undefined,
					ctx.context.options.emailVerification?.expiresIn,
					{ userId: ctx.context.session.user.id },
				);
				const url = `${
					ctx.context.baseURL
				}/verify-email?token=${token}&callbackURL=${encodeURIComponent(
					ctx.body.callbackURL || "/",
				)}`;
				await ctx.context.runInBackgroundOrAwait(
					canSendVerification(
						{
							user: updatedUser,
							url,
							token,
						},
						ctx.request,
					),
				);
			}

			return ctx.json({
				status: true,
			});
		}

		/**
		 * If the email is verified, we need to send a verification email
		 */
		if (canSendConfirmation) {
			const token = await createEmailVerificationToken(
				ctx.context.secret,
				ctx.context.session.user.email,
				newEmail,
				ctx.context.options.emailVerification?.expiresIn,
				{
					requestType: "change-email-confirmation",
					userId: ctx.context.session.user.id,
				},
			);
			const url = `${
				ctx.context.baseURL
			}/verify-email?token=${token}&callbackURL=${encodeURIComponent(
				ctx.body.callbackURL || "/",
			)}`;
			await ctx.context.runInBackgroundOrAwait(
				canSendConfirmation(
					{
						user: ctx.context.session.user,
						newEmail: newEmail,
						url,
						token,
					},
					ctx.request,
				),
			);
			return ctx.json({
				status: true,
			});
		}

		if (!canSendVerification) {
			ctx.context.logger.error("Verification email isn't enabled.");
			throw APIError.fromStatus("BAD_REQUEST", {
				message: "Verification email isn't enabled",
			});
		}

		const token = await createEmailVerificationToken(
			ctx.context.secret,
			ctx.context.session.user.email,
			newEmail,
			ctx.context.options.emailVerification?.expiresIn,
			{
				requestType: "change-email-verification",
				userId: ctx.context.session.user.id,
			},
		);
		const url = `${
			ctx.context.baseURL
		}/verify-email?token=${token}&callbackURL=${encodeURIComponent(
			ctx.body.callbackURL || "/",
		)}`;
		await ctx.context.runInBackgroundOrAwait(
			canSendVerification(
				{
					user: {
						...ctx.context.session.user,
						email: newEmail,
					},
					url,
					token,
				},
				ctx.request,
			),
		);
		return ctx.json({
			status: true,
		});
	},
);
