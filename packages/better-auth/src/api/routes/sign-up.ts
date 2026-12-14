import type { BetterAuthOptions } from "@better-auth/core";
import { createAuthEndpoint } from "@better-auth/core/api";
import {
	getCurrentAdapter,
	queueAfterTransactionHook,
	runWithTransaction,
} from "@better-auth/core/context";
import {
	hasActiveTransaction,
	isUniqueViolation,
	runWithDeferredAfterTransactionHooks,
} from "@better-auth/core/db/internal";
import { isDevelopment } from "@better-auth/core/env";
import { APIError, BASE_ERROR_CODES } from "@better-auth/core/error";
import { generateId } from "@better-auth/core/utils/id";
import * as z from "zod";
import { setSessionCookie } from "../../cookies";
import { parseUserInput } from "../../db";
import { buildSyntheticUserOutput, parseUserOutput } from "../../db/schema";
import type { AdditionalUserFieldsInput, User } from "../../types";
import { assertCredentialLinkAuthority } from "../../utils/credential-link";
import {
	applyGenericResponseFloor,
	encodeCallbackURL,
} from "../../utils/generic-response";
import { isAPIError } from "../../utils/is-api-error";
import {
	assertPasswordNotTooLong,
	assertPasswordNotTooShort,
} from "../../utils/password";
import { isPlaceholderEmail } from "../../utils/placeholder-email";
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

const OPAQUE_SIGN_UP_VETOED = Symbol("OPAQUE_SIGN_UP_VETOED");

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
				callbackURL: rawCallbackURL,
				rememberMe,
				...rest
			} = body;
			const isValidEmail = z.email().safeParse(email);

			if (!isValidEmail.success || isPlaceholderEmail(email)) {
				throw APIError.from("BAD_REQUEST", BASE_ERROR_CODES.INVALID_EMAIL);
			}

			if (!password || typeof password !== "string") {
				throw APIError.from("BAD_REQUEST", BASE_ERROR_CODES.INVALID_PASSWORD);
			}

			assertPasswordNotTooShort(ctx, password);
			assertPasswordNotTooLong(ctx, password);
			const shouldSendVerificationEmail =
				ctx.context.options.emailVerification?.sendOnSignUp ??
				ctx.context.options.emailAndPassword.requireEmailVerification;
			const sendVerificationEmail =
				ctx.context.options.emailVerification?.sendVerificationEmail;
			if (shouldSendVerificationEmail && sendVerificationEmail) {
				assertCredentialLinkAuthority(ctx.context);
			}
			const encodedCallbackURL = encodeCallbackURL(
				rawCallbackURL,
				"/",
				BASE_ERROR_CODES.INVALID_CALLBACK_URL,
			);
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

			const createUserUniqueViolation = Symbol("createUserUniqueViolation");
			const isCreateUserUniqueViolation = (
				error: unknown,
			): error is Error & { cause: unknown } =>
				error instanceof Error && createUserUniqueViolation in error;
			const runOnExistingUserSignUp = async (
				existingUser: User,
				deferToAfterTransaction: boolean,
			) => {
				const onExistingUserSignUp =
					ctx.context.options.emailAndPassword?.onExistingUserSignUp;
				if (!onExistingUserSignUp) {
					return;
				}
				const request = safeCloneRequest(ctx.request);
				const dispatch = async () => {
					await ctx.context.runInBackgroundOrAwait(
						onExistingUserSignUp({ user: existingUser }, request),
					);
				};
				const onError = (error: unknown) =>
					ctx.context.logger.error(
						"Failed to run onExistingUserSignUp after sign-up",
						error,
					);
				if (deferToAfterTransaction) {
					await queueAfterTransactionHook(dispatch, { onError });
					return;
				}
				try {
					await dispatch();
				} catch (error) {
					onError(error);
				}
			};
			const executeSignUp = async () => {
				const inOuterTransaction = await hasActiveTransaction();
				try {
					return await runWithTransaction(ctx.context.adapter, async () => {
						const dbUser =
							await ctx.context.internalAdapter.findUserByEmail(
								normalizedEmail,
							);
						if (dbUser?.user) {
							ctx.context.logger.info(
								`Sign-up attempt for existing email: ${email}`,
							);
							if (shouldReturnGenericDuplicateResponse) {
								/**
								 * Hash the password to reduce timing differences
								 * between existing and non-existing emails.
								 */
								await ctx.context.password.hash(password);
								await runOnExistingUserSignUp(dbUser.user, true);
								return buildGenericDuplicateResponse();
							}
							throw APIError.from(
								"UNPROCESSABLE_ENTITY",
								BASE_ERROR_CODES.USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL,
							);
						}
						/**
						 * Hash the password
						 *
						 * This is done prior to creating the user
						 * to ensure that any plugin that
						 * may break the hashing should break
						 * before the user is created.
						 */
						const hash = await ctx.context.password.hash(password);
						let userHookPassed = false;
						let provisionalUser: User | undefined;
						const canReturnOpaqueVeto = () =>
							shouldReturnGenericDuplicateResponse &&
							(!provisionalUser || !inOuterTransaction);
						const createRecords = async () => {
							const user = await ctx.context.internalAdapter.createUser(
								{
									email: normalizedEmail,
									name,
									image,
									...additionalUserFields,
									emailVerified: false,
								},
								{ method: "email-password" },
								{
									validateWrite() {
										userHookPassed = true;
									},
								},
							);
							if (!user) {
								if (!userHookPassed && canReturnOpaqueVeto()) {
									throw OPAQUE_SIGN_UP_VETOED;
								}
								throw APIError.from(
									"BAD_REQUEST",
									BASE_ERROR_CODES.FAILED_TO_CREATE_USER,
								);
							}
							provisionalUser = user;
							const createdAccount =
								await ctx.context.internalAdapter.linkAccount({
									userId: user.id,
									providerId: "credential",
									accountId: user.id,
									password: hash,
								});
							if (!createdAccount) {
								if (canReturnOpaqueVeto()) {
									throw OPAQUE_SIGN_UP_VETOED;
								}
								throw APIError.from(
									"BAD_REQUEST",
									BASE_ERROR_CODES.FAILED_TO_CREATE_USER,
								);
							}
						};
						try {
							await (inOuterTransaction
								? runWithDeferredAfterTransactionHooks(createRecords)
								: createRecords());
						} catch (e) {
							if (provisionalUser) {
								await (await getCurrentAdapter(ctx.context.adapter))
									.delete({
										model: "user",
										where: [{ field: "id", value: provisionalUser.id }],
									})
									.catch((deleteError) => {
										ctx.context.logger.error(
											"Failed to clean up provisional user after sign-up failure",
											deleteError,
										);
									});
							}
							if (e === OPAQUE_SIGN_UP_VETOED) {
								throw e;
							}
							if (isAPIError(e)) {
								// Under generic-duplicate mode, a gate rejection (403) returns the
								// same opaque success as an existing email to prevent account
								// enumeration.
								if (e.statusCode === 403 && canReturnOpaqueVeto()) {
									throw OPAQUE_SIGN_UP_VETOED;
								}
								throw e;
							}
							if (provisionalUser) {
								throw e;
							}
							if (isUniqueViolation(e)) {
								throw Object.assign(new Error("unique violation"), {
									[createUserUniqueViolation]: true as const,
									cause: e,
								});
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
						if (!provisionalUser) {
							throw APIError.from(
								"BAD_REQUEST",
								BASE_ERROR_CODES.FAILED_TO_CREATE_USER,
							);
						}
						const createdUser = provisionalUser;
						if (shouldSendVerificationEmail && sendVerificationEmail) {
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
									const url = `${ctx.context.baseURL}/verify-email?token=${token}&callbackURL=${encodedCallbackURL}`;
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
							const normalizedUser = buildSyntheticUserOutput(
								ctx.context.options,
								createdUser as unknown as Record<string, unknown>,
							) as User;
							return ctx.json({
								token: null,
								user: parseUserOutput(
									ctx.context.options,
									normalizedUser,
								) as User<O["user"], O["plugins"]>,
							});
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
					});
				} catch (e) {
					if (e === OPAQUE_SIGN_UP_VETOED) {
						return buildGenericDuplicateResponse();
					}
					if (isCreateUserUniqueViolation(e)) {
						const racedUser =
							await ctx.context.internalAdapter.findUserByEmail(
								normalizedEmail,
							);
						if (racedUser?.user) {
							if (shouldReturnGenericDuplicateResponse) {
								await runOnExistingUserSignUp(racedUser.user, false);
								return buildGenericDuplicateResponse();
							}
							throw APIError.from(
								"UNPROCESSABLE_ENTITY",
								BASE_ERROR_CODES.USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL,
							);
						}
						if (isDevelopment()) {
							ctx.context.logger.error("Failed to create user", e.cause);
						}
						ctx.context.logger?.error("Failed to create user", e.cause);
						throw APIError.from(
							"UNPROCESSABLE_ENTITY",
							BASE_ERROR_CODES.FAILED_TO_CREATE_USER,
						);
					}
					throw e;
				}
			};

			// Wrap outside the transaction so the timing floor covers persistence
			// and queued post-commit delivery without holding a DB transaction open.
			return shouldReturnGenericDuplicateResponse
				? applyGenericResponseFloor(executeSignUp)
				: executeSignUp();
		},
	);
