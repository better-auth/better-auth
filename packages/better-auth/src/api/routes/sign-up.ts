import type { BetterAuthOptions } from "@better-auth/core";
import { createAuthEndpoint } from "@better-auth/core/api";
import {
	queueAfterTransactionHook,
	runWithTransaction,
} from "@better-auth/core/context";
import { isUniqueViolation } from "@better-auth/core/db/internal";
import { isDevelopment } from "@better-auth/core/env";
import { APIError, BASE_ERROR_CODES } from "@better-auth/core/error";
import { generateId } from "@better-auth/core/utils/id";
import * as z from "zod";
import { setSessionCookie } from "../../cookies";
import { parseUserInput } from "../../db";
import { buildSyntheticUserOutput, parseUserOutput } from "../../db/schema";
import type { AdditionalUserFieldsInput, User } from "../../types";
import { isAPIError } from "../../utils/is-api-error";
import {
	assertPasswordNotTooLong,
	assertPasswordNotTooShort,
} from "../../utils/password";
import { safeCloneRequest } from "../../utils/request";
import { formCsrfMiddleware } from "../middlewares/origin-check";
import { createEmailVerificationToken } from "./email-verification";

const signUpEmailBodySchema = z
	.object({
		name: z.string(),
		email: z.email(),
		password: z.string().nonempty(),
		image: z.string().optional(),
		callbackURL: z.string().optional(),
		rememberMe: z.boolean().optional(),
	})
	.and(z.record(z.string(), z.any()));

export const signUpEmail = <O extends BetterAuthOptions>() =>
	createAuthEndpoint(
		"/sign-up/email",
		{
			method: "POST",
			operationId: "signUpWithEmailAndPassword",
			use: [formCsrfMiddleware],
			body: signUpEmailBodySchema,
			cloneRequest: true,
			metadata: {
				allowedMediaTypes: [
					"application/x-www-form-urlencoded",
					"application/json",
				],
				$Infer: {
					body: {} as {
						name: string;
						email: string;
						password: string;
						image?: string | undefined;
						callbackURL?: string | undefined;
						rememberMe?: boolean | undefined;
					} & AdditionalUserFieldsInput<O>,
					returned: {} as {
						token: string | null;
						user: User<O["user"], O["plugins"]>;
					},
				},
				openapi: {
					operationId: "signUpWithEmailAndPassword",
					description: "Sign up a user using email and password",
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
										email: {
											type: "string",
											description: "The email of the user",
										},
										password: {
											type: "string",
											description: "The password of the user",
										},
										image: {
											type: "string",
											description: "The profile image URL of the user",
										},
										callbackURL: {
											type: "string",
											description:
												"The URL to use for email verification callback",
										},
										rememberMe: {
											type: "boolean",
											description:
												"If this is false, the session will not be remembered. Default is `true`.",
										},
									},
									required: ["name", "email", "password"],
								},
							},
						},
					},
					responses: {
						"200": {
							description: "Successfully created user",
							content: {
								"application/json": {
									schema: {
										type: "object",
										properties: {
											token: {
												type: "string",
												nullable: true,
												description: "Authentication token for the session",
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
										required: ["user"], // token is optional
									},
								},
							},
						},
						"422": {
							description:
								"Unprocessable Entity. User already exists or failed to create user.",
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
			if (
				!ctx.context.options.emailAndPassword?.enabled ||
				ctx.context.options.emailAndPassword?.disableSignUp
			) {
				throw APIError.from("BAD_REQUEST", {
					message: "Email and password sign up is not enabled",
					code: "EMAIL_PASSWORD_SIGN_UP_DISABLED",
				});
			}
			const body = ctx.body as any as User & {
				password: string;
				callbackURL?: string | undefined;
				rememberMe?: boolean | undefined;
			} & {
				[key: string]: any;
			};
			const {
				name,
				email,
				password,
				image,
				callbackURL: _callbackURL,
				rememberMe,
				...rest
			} = body;
			const isValidEmail = z.email().safeParse(email);

			if (!isValidEmail.success) {
				throw APIError.from("BAD_REQUEST", BASE_ERROR_CODES.INVALID_EMAIL);
			}

			if (!password || typeof password !== "string") {
				throw APIError.from("BAD_REQUEST", BASE_ERROR_CODES.INVALID_PASSWORD);
			}

			assertPasswordNotTooShort(ctx, password);
			assertPasswordNotTooLong(ctx, password);
			const shouldReturnGenericDuplicateResponse =
				ctx.context.options.emailAndPassword.requireEmailVerification ||
				ctx.context.options.emailAndPassword.autoSignIn === false;
			const shouldSkipAutoSignIn =
				ctx.context.options.emailAndPassword.autoSignIn === false ||
				shouldReturnGenericDuplicateResponse;
			const additionalUserFields = parseUserInput(
				ctx.context.options,
				rest,
				"create",
			);
			const normalizedEmail = email.toLowerCase();

			// The opaque success returned when an email already exists. Reused
			// for gate rejections under the same mode so that an existing email
			// and a policy-rejected one are indistinguishable from a fresh
			// sign-up, closing an account-enumeration channel.
			const buildGenericDuplicateResponse = () => {
				const now = new Date();
				const generatedId =
					ctx.context.generateId({ model: "user" }) || generateId();
				const coreFields = {
					name,
					email: normalizedEmail,
					emailVerified: false,
					image: image ?? null,
					createdAt: now,
					updatedAt: now,
				};

				const customSyntheticUser =
					ctx.context.options.emailAndPassword?.customSyntheticUser;

				let syntheticUser: Record<string, unknown>;
				if (customSyntheticUser) {
					// Extract only user-defined additionalFields (not plugin fields)
					const additionalFieldKeys = Object.keys(
						ctx.context.options.user?.additionalFields ?? {},
					);
					const additionalFields: Record<string, unknown> = {};
					for (const key of additionalFieldKeys) {
						if (key in additionalUserFields) {
							additionalFields[key] = additionalUserFields[key];
						}
					}
					const customResult = customSyntheticUser({
						coreFields,
						additionalFields,
						id: generatedId,
					});
					syntheticUser = buildSyntheticUserOutput(
						ctx.context.options,
						customResult,
					);
				} else {
					syntheticUser = buildSyntheticUserOutput(ctx.context.options, {
						...coreFields,
						...additionalUserFields,
						id: generatedId,
					});
				}

				return ctx.json({
					token: null,
					user: parseUserOutput(
						ctx.context.options,
						syntheticUser as User,
					) as User<O["user"], O["plugins"]>,
				});
			};

			const handleExistingUser = async (existingUser: User) => {
				ctx.context.logger.info(`Sign-up attempt for existing email: ${email}`);
				if (shouldReturnGenericDuplicateResponse) {
					const onExistingUserSignUp =
						ctx.context.options.emailAndPassword?.onExistingUserSignUp;
					if (onExistingUserSignUp) {
						const request = safeCloneRequest(ctx.request);
						await queueAfterTransactionHook(
							async () => {
								await ctx.context.runInBackgroundOrAwait(
									onExistingUserSignUp({ user: existingUser }, request),
								);
							},
							{
								onError: (error) =>
									ctx.context.logger.error(
										"Failed to run onExistingUserSignUp after sign-up",
										error,
									),
							},
						);
					}
					return buildGenericDuplicateResponse();
				}
				throw APIError.from(
					"UNPROCESSABLE_ENTITY",
					BASE_ERROR_CODES.USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL,
				);
			};

			const dbUser =
				await ctx.context.internalAdapter.findUserByEmail(normalizedEmail);
			if (dbUser?.user) {
				if (shouldReturnGenericDuplicateResponse) {
					// Equalize timing without holding a database transaction open.
					await ctx.context.password.hash(password);
				}
				return handleExistingUser(dbUser.user);
			}

			/**
			 * Hash the password
			 *
			 * This is done prior to opening the database transaction so that
			 * expensive hashing (scrypt) on the libuv threadpool does not keep
			 * database transactions open across event-loop yields.
			 */
			const hash = await ctx.context.password.hash(password);

			let duplicateCreateError: unknown;
			const result = await runWithTransaction(ctx.context.adapter, async () => {
				// The initial lookup was before hashing; recheck now that another
				// request may have created this email in the meantime.
				const existing =
					await ctx.context.internalAdapter.findUserByEmail(normalizedEmail);
				if (existing?.user) {
					return { kind: "existing" as const, existingUser: existing.user };
				}
				let createdUser: User;
				try {
					createdUser = await ctx.context.internalAdapter.createUser(
						{
							email: normalizedEmail,
							name,
							image,
							...additionalUserFields,
							emailVerified: false,
						},
						{ method: "email-password" },
					);
					if (!createdUser) {
						throw APIError.from(
							"BAD_REQUEST",
							BASE_ERROR_CODES.FAILED_TO_CREATE_USER,
						);
					}
				} catch (e) {
					if (isAPIError(e)) {
						// Under generic-duplicate mode, a gate rejection (403) returns the
						// same opaque success as an existing email to prevent account
						// enumeration.
						if (e.statusCode === 403 && shouldReturnGenericDuplicateResponse) {
							return { kind: "generic" as const };
						}
						throw e;
					}
					// On adapters with concurrent transactions, a unique-key conflict
					// can still occur after the second lookup. Let the transaction
					// roll back before looking up the winning user.
					if (isUniqueViolation(e)) {
						duplicateCreateError = e;
						throw e;
					}
					if (isDevelopment()) {
						ctx.context.logger.error("Failed to create user", e);
					}
					ctx.context.logger?.error("Failed to create user", e);
					throw APIError.from(
						"UNPROCESSABLE_ENTITY",
						BASE_ERROR_CODES.FAILED_TO_CREATE_USER,
					);
				}
				if (!createdUser) {
					throw APIError.from(
						"UNPROCESSABLE_ENTITY",
						BASE_ERROR_CODES.FAILED_TO_CREATE_USER,
					);
				}
				await ctx.context.internalAdapter.linkAccount({
					userId: createdUser.id,
					providerId: "credential",
					accountId: createdUser.id,
					password: hash,
				});
				const shouldSendVerificationEmail =
					ctx.context.options.emailVerification?.sendOnSignUp ??
					ctx.context.options.emailAndPassword?.requireEmailVerification;
				const sendVerificationEmail =
					ctx.context.options.emailVerification?.sendVerificationEmail;
				if (shouldSendVerificationEmail && sendVerificationEmail) {
					const callbackURL = body.callbackURL
						? encodeURIComponent(body.callbackURL)
						: encodeURIComponent("/");
					const request = safeCloneRequest(ctx.request);
					await queueAfterTransactionHook(
						async () => {
							const token = await createEmailVerificationToken(
								ctx.context.secret,
								createdUser.email,
								undefined,
								ctx.context.options.emailVerification?.expiresIn,
								{ userId: createdUser.id },
							);
							const url = `${ctx.context.baseURL}/verify-email?token=${token}&callbackURL=${callbackURL}`;
							await ctx.context.runInBackgroundOrAwait(
								sendVerificationEmail(
									{ user: createdUser, url, token },
									request,
								),
							);
						},
						{
							onError: (error) =>
								ctx.context.logger.error(
									"Failed to send the sign-up verification email",
									error,
								),
						},
					);
				}

				if (shouldSkipAutoSignIn) {
					return { kind: "created" as const, createdUser, session: null };
				}

				const session = await ctx.context.internalAdapter.createSession(
					createdUser.id,
					rememberMe === false,
					undefined,
					undefined,
					{ deferSecondaryStorageWrites: true },
				);
				if (!session) {
					throw APIError.from(
						"BAD_REQUEST",
						BASE_ERROR_CODES.FAILED_TO_CREATE_SESSION,
					);
				}

				return { kind: "created" as const, createdUser, session };
			}).catch(async (error: unknown) => {
				if (
					duplicateCreateError === undefined ||
					error !== duplicateCreateError
				) {
					throw error;
				}
				const existing =
					await ctx.context.internalAdapter.findUserByEmail(normalizedEmail);
				if (existing?.user) {
					return { kind: "existing" as const, existingUser: existing.user };
				}
				ctx.context.logger?.error("Failed to create user", error);
				throw APIError.from(
					"UNPROCESSABLE_ENTITY",
					BASE_ERROR_CODES.FAILED_TO_CREATE_USER,
				);
			});

			if (result.kind === "existing") {
				return handleExistingUser(result.existingUser);
			}

			if (result.kind === "generic") {
				return buildGenericDuplicateResponse();
			}

			const { createdUser, session } = result;

			if (session) {
				await setSessionCookie(
					ctx,
					{
						session,
						user: createdUser,
					},
					rememberMe === false,
				);
				return ctx.json({
					token: session.token,
					user: parseUserOutput(ctx.context.options, createdUser) as User<
						O["user"],
						O["plugins"]
					>,
				});
			}

			return ctx.json({
				token: null,
				user: parseUserOutput(ctx.context.options, createdUser) as User<
					O["user"],
					O["plugins"]
				>,
			});
		},
	);
