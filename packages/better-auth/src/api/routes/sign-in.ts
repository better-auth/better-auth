import type { BetterAuthOptions } from "@better-auth/core";
import { createAuthEndpoint } from "@better-auth/core/api";
import type { User } from "@better-auth/core/db";
import { APIError, BASE_ERROR_CODES } from "@better-auth/core/error";
import {
	additionalAuthorizationParamsSchema,
	supportsIdTokenSignIn,
	verifyProviderIdToken,
} from "@better-auth/core/oauth2";
import { SocialProviderListEnum } from "@better-auth/core/social-providers";
import * as z from "zod";
import { getAwaitableValue } from "../../context/helpers";
import { setSessionCookie } from "../../cookies";
import { parseUserOutput } from "../../db/schema";
import { resolveOAuthAccountFields } from "../../oauth2/account-fields";
import {
	resolveOAuthAccountKeyForAPI,
	toOAuthProfileRecord,
} from "../../oauth2/account-key";
import {
	missingEmailLogMessage,
	OAUTH_CALLBACK_ERROR_CODES,
} from "../../oauth2/errors";
import { hasMismatchedIdTokenSubject } from "../../oauth2/id-token-subject";
import { handleOAuthUserInfo } from "../../oauth2/link-account";
import { getOAuthCallbackPath } from "../../oauth2/utils";
import { generateIdTokenNonce, generateState } from "../../utils";
import { assertCredentialLinkAuthority } from "../../utils/credential-link";
import { assertPasswordNotTooLong } from "../../utils/password";
import { safeCloneRequest } from "../../utils/request";
import { formCsrfMiddleware } from "../middlewares/origin-check";
import { createEmailVerificationToken } from "./email-verification";

const socialSignInBodySchema = z.object({
	/**
	 * Callback URL to redirect to after the user
	 * has signed in.
	 */
	callbackURL: z
		.string()
		.meta({
			description: "Callback URL to redirect to after the user has signed in",
		})
		.optional(),
	/**
	 * callback url to redirect if the user is newly registered.
	 *
	 * useful if you have different routes for existing users and new users
	 */
	newUserCallbackURL: z.string().optional(),
	/**
	 * Callback url to redirect to if an error happens
	 *
	 * If it's initiated from the client sdk this defaults to
	 * the current url.
	 */
	errorCallbackURL: z
		.string()
		.meta({
			description: "Callback URL to redirect to if an error happens",
		})
		.optional(),
	/**
	 * OAuth2 provider to use`
	 */
	provider: SocialProviderListEnum,
	/**
	 * Disable automatic redirection to the provider
	 *
	 * This is useful if you want to handle the redirection
	 * yourself like in a popup or a different tab.
	 */
	disableRedirect: z
		.boolean()
		.meta({
			description:
				"Disable automatic redirection to the provider. Useful for handling the redirection yourself",
		})
		.optional(),
	/**
	 * ID token from the provider
	 *
	 * This is used to sign in the user
	 * if the user is already signed in with the
	 * provider in the frontend.
	 *
	 * Only applicable if the provider supports
	 * it. Currently only `apple` and `google` is
	 * supported out of the box.
	 */
	idToken: z.optional(
		z.object({
			/**
			 * ID token from the provider
			 */
			token: z.string().meta({
				description: "ID token from the provider",
			}),
			/**
			 * The nonce used to generate the token
			 */
			nonce: z
				.string()
				.meta({
					description: "Nonce used to generate the token",
				})
				.optional(),
			/**
			 * Access token from the provider
			 */
			accessToken: z
				.string()
				.meta({
					description: "Access token from the provider",
				})
				.optional(),
			/**
			 * Refresh token from the provider
			 */
			refreshToken: z
				.string()
				.meta({
					description: "Refresh token from the provider",
				})
				.optional(),
			/**
			 * Expiry date of the token
			 */
			expiresAt: z
				.number()
				.meta({
					description: "Expiry date of the token",
				})
				.optional(),
			/**
			 * The user object from the provider.
			 * This is only available for some providers like Apple.
			 */
			user: z
				.object({
					name: z
						.object({
							firstName: z.string().optional(),
							lastName: z.string().optional(),
						})
						.optional(),
					email: z.string().optional(),
				})
				.meta({
					description:
						"The user object from the provider. Only available for some providers like Apple.",
				})
				.optional(),
		}),
	),
	scopes: z
		.array(z.string())
		.meta({
			description:
				"Array of scopes to request from the provider. This will override the default scopes passed.",
		})
		.optional(),
	/**
	 * Explicitly request sign-up
	 *
	 * Should be used to allow sign up when
	 * disableImplicitSignUp for this provider is
	 * true
	 */
	requestSignUp: z
		.boolean()
		.meta({
			description:
				"Explicitly request sign-up. Useful when disableImplicitSignUp is true for this provider",
		})
		.optional(),
	/**
	 * The login hint to use for the authorization code request
	 */
	loginHint: z
		.string()
		.meta({
			description: "The login hint to use for the authorization code request",
		})
		.optional(),
	/**
	 * Extra query parameters to append to the provider authorization URL.
	 * Reserved OAuth keys (state, client_id, redirect_uri, response_type,
	 * code_challenge, code_challenge_method, nonce, scope) are rejected.
	 */
	additionalParams: additionalAuthorizationParamsSchema,
	/**
	 * Additional data to be passed through the OAuth flow
	 */
	additionalData: z.record(z.string(), z.any()).optional().meta({
		description: "Additional data to be passed through the OAuth flow",
	}),
});

export const signInSocial = <O extends BetterAuthOptions>() =>
	createAuthEndpoint(
		"/sign-in/social",
		{
			method: "POST",
			operationId: "socialSignIn",
			body: socialSignInBodySchema,
			metadata: {
				$Infer: {
					body: {} as z.infer<typeof socialSignInBodySchema>,
					returned: {} as {
						redirect: boolean;
						token?: string | undefined;
						url?: string | undefined;
						user?: User<O["user"], O["plugins"]> | undefined;
					},
				},
				openapi: {
					description: "Sign in with a social provider",
					operationId: "socialSignIn",
					responses: {
						"200": {
							description:
								"Success - Returns session details (idToken branch) or an authorize URL (redirect branch)",
							content: {
								"application/json": {
									schema: {
										type: "object",
										description:
											"Returns session details when idToken is provided, or an authorize URL otherwise",
										properties: {
											token: {
												type: "string",
											},
											user: {
												type: "object",
												$ref: "#/components/schemas/User",
											},
											url: {
												type: "string",
											},
											redirect: {
												type: "boolean",
											},
										},
										required: ["redirect"],
									},
								},
							},
						},
					},
				},
			},
		},
		async (
			c,
		): Promise<
			| { redirect: boolean; url: string }
			| {
					redirect: boolean;
					token: string;
					url: undefined;
					user: User<O["user"], O["plugins"]>;
			  }
		> => {
			const provider = await getAwaitableValue(c.context.socialProviders, {
				value: c.body.provider,
			});
			if (!provider) {
				c.context.logger.error(
					"Provider not found. Make sure to add the provider in your auth config",
					{
						provider: c.body.provider,
					},
				);
				throw APIError.from("NOT_FOUND", BASE_ERROR_CODES.PROVIDER_NOT_FOUND);
			}

			if (c.body.idToken) {
				if (!supportsIdTokenSignIn(provider)) {
					c.context.logger.error(
						"Provider does not support id token verification",
						{
							provider: c.body.provider,
						},
					);
					throw APIError.from(
						"NOT_FOUND",
						BASE_ERROR_CODES.ID_TOKEN_NOT_SUPPORTED,
					);
				}
				const { token, nonce } = c.body.idToken;
				const valid = await verifyProviderIdToken(provider, token, nonce, c);
				if (!valid) {
					c.context.logger.warn("Invalid id token", {
						provider: c.body.provider,
					});
					throw APIError.from("UNAUTHORIZED", BASE_ERROR_CODES.INVALID_TOKEN);
				}
				const oauthTokens = {
					idToken: token,
					accessToken: c.body.idToken.accessToken,
					refreshToken: c.body.idToken.refreshToken,
					user: c.body.idToken.user,
				};
				if (c.body.idToken.refreshToken) {
					c.context.logger.warn(
						"Ignoring client-submitted refreshToken during ID-token sign-in because its subject cannot be verified; use the OAuth redirect flow to store refresh tokens.",
						{ provider: provider.id },
					);
				}
				const persistedAccessToken = provider.getUserInfoFromIdToken
					? undefined
					: c.body.idToken.accessToken;
				const persistedTokens = {
					idToken: token,
					accessToken: persistedAccessToken,
				};
				const userInfo = provider.getUserInfoFromIdToken
					? await provider.getUserInfoFromIdToken(token)
					: await provider.getUserInfo(oauthTokens);
				if (!userInfo || !userInfo?.user) {
					c.context.logger.error("Failed to get user info", {
						provider: c.body.provider,
					});
					throw APIError.from(
						"UNAUTHORIZED",
						BASE_ERROR_CODES.FAILED_TO_GET_USER_INFO,
					);
				}
				if (
					!provider.getUserInfoFromIdToken &&
					hasMismatchedIdTokenSubject(token, userInfo.data)
				) {
					throw APIError.from("UNAUTHORIZED", BASE_ERROR_CODES.INVALID_TOKEN);
				}
				if (!userInfo.user.email) {
					c.context.logger.error(
						missingEmailLogMessage(c.body.provider, { source: "id_token" }),
						{ provider: c.body.provider },
					);
					throw APIError.from(
						"UNAUTHORIZED",
						BASE_ERROR_CODES.USER_EMAIL_NOT_FOUND,
					);
				}
				const accountKey = await resolveOAuthAccountKeyForAPI(
					provider,
					oauthTokens,
					userInfo.data,
				);
				const providerProfile = toOAuthProfileRecord(userInfo.data);
				const accountFields = await resolveOAuthAccountFields(
					c,
					provider,
					persistedTokens,
					userInfo.user,
				);
				const data = await handleOAuthUserInfo(c, {
					userInfo: {
						...userInfo.user,
						email: userInfo.user.email,
						id: accountKey.accountId,
						name: userInfo.user.name || "",
						image: userInfo.user.image,
						emailVerified: userInfo.user.emailVerified || false,
					},
					account: {
						...accountKey,
						accessToken: persistedAccessToken,
						idToken: token,
					},
					accountFields,
					callbackURL: c.body.callbackURL,
					disableSignUp:
						(provider.disableImplicitSignUp && !c.body.requestSignUp) ||
						provider.options?.disableSignUp ||
						provider.disableSignUp,
					source: {
						method: "oauth",
						oauth: { providerId: provider.id, profile: providerProfile },
					},
				});
				if (data.error) {
					if (data.error === OAUTH_CALLBACK_ERROR_CODES.EMAIL_NOT_VERIFIED) {
						throw APIError.from(
							"FORBIDDEN",
							BASE_ERROR_CODES.EMAIL_NOT_VERIFIED,
						);
					}
					throw APIError.from("UNAUTHORIZED", {
						message: data.error,
						code: "OAUTH_LINK_ERROR",
					});
				}
				await setSessionCookie(c, data.data!);
				return c.json({
					redirect: false,
					token: data.data!.session.token,
					url: undefined,
					user: parseUserOutput(c.context.options, data.data!.user) as User<
						O["user"],
						O["plugins"]
					>,
				});
			}

			const idTokenNonce = generateIdTokenNonce(provider);
			const { codeVerifier, state } = await generateState(c, {
				additionalData: c.body.additionalData,
				idTokenNonce,
			});
			const url = await provider.createAuthorizationURL({
				state,
				codeVerifier,
				idTokenNonce,
				redirectURI: `${c.context.baseURL}${getOAuthCallbackPath(provider)}`,
				scopes: c.body.scopes,
				loginHint: c.body.loginHint,
				additionalParams: c.body.additionalParams,
			});

			if (!c.body.disableRedirect) {
				c.setHeader("Location", url.toString());
			}

			return c.json({
				url: url.toString(),
				redirect: !c.body.disableRedirect,
			});
		},
	);

export const signInEmail = <O extends BetterAuthOptions>() =>
	createAuthEndpoint(
		"/sign-in/email",
		{
			method: "POST",
			operationId: "signInEmail",
			use: [formCsrfMiddleware],
			cloneRequest: true,
			body: z.object({
				/**
				 * Email of the user
				 */
				email: z.string().meta({
					description: "Email of the user",
				}),
				/**
				 * Password of the user
				 */
				password: z.string().meta({
					description: "Password of the user",
				}),
				/**
				 * Callback URL to use as a redirect for email
				 * verification and for possible redirects
				 */
				callbackURL: z
					.string()
					.meta({
						description:
							"Callback URL to use as a redirect for email verification",
					})
					.optional(),
				/**
				 * If this is false, the session will not be remembered
				 * @default true
				 */
				rememberMe: z
					.boolean()
					.meta({
						description:
							"If this is false, the session will not be remembered. Default is `true`.",
					})
					.default(true)
					.optional(),
			}),
			metadata: {
				allowedMediaTypes: [
					"application/x-www-form-urlencoded",
					"application/json",
				],
				$Infer: {
					body: {} as {
						email: string;
						password: string;
						callbackURL?: string | undefined;
						rememberMe?: boolean | undefined;
					},
					returned: {} as {
						redirect: boolean;
						token: string;
						url?: string | undefined;
						user: User<O["user"], O["plugins"]>;
					},
				},
				openapi: {
					operationId: "signInEmail",
					description: "Sign in with email and password",
					responses: {
						"200": {
							description:
								"Success - Returns either session details or redirect URL",
							content: {
								"application/json": {
									schema: {
										// todo: we need support for multiple schema
										type: "object",
										description: "Session response when idToken is provided",
										properties: {
											redirect: {
												type: "boolean",
												enum: [false],
											},
											token: {
												type: "string",
												description: "Session token",
											},
											url: {
												type: "string",
												nullable: true,
											},
											user: {
												type: "object",
												$ref: "#/components/schemas/User",
											},
										},
										required: ["redirect", "token", "user"],
									},
								},
							},
						},
					},
				},
			},
		},
		async (
			ctx,
		): Promise<{
			redirect: boolean;
			token: string;
			url?: string | undefined;
			user: User<O["user"], O["plugins"]>;
		}> => {
			if (!ctx.context.options?.emailAndPassword?.enabled) {
				ctx.context.logger.error(
					"Email and password is not enabled. Make sure to enable it in the options on you `auth.ts` file. Check `https://better-auth.com/docs/authentication/email-password` for more!",
				);
				throw APIError.from("BAD_REQUEST", {
					code: "EMAIL_PASSWORD_DISABLED",
					message: "Email and password is not enabled",
				});
			}
			const { email, password } = ctx.body;
			const isValidEmail = z.email().safeParse(email);
			if (!isValidEmail.success) {
				throw APIError.from("BAD_REQUEST", BASE_ERROR_CODES.INVALID_EMAIL);
			}
			assertPasswordNotTooLong(ctx, password);
			const userRecord = await ctx.context.internalAdapter.findUserByEmail(
				email.toLowerCase(),
				{ includeAccounts: true },
			);
			const credentialAccount = userRecord?.accounts.find(
				(account) =>
					account.providerId === "credential" &&
					account.accountId === userRecord.user.id,
			);

			if (!userRecord || !credentialAccount) {
				// Hash password to prevent timing attacks from revealing valid email addresses
				// By hashing passwords for invalid emails, we ensure consistent response times
				await ctx.context.password.hash(password);
				ctx.context.logger.warn("User not found");
				throw APIError.from(
					"UNAUTHORIZED",
					BASE_ERROR_CODES.INVALID_EMAIL_OR_PASSWORD,
				);
			}

			const user = userRecord.user;
			const currentPassword = credentialAccount.password;
			if (!currentPassword) {
				await ctx.context.password.hash(password);
				ctx.context.logger.warn("Password not found");
				throw APIError.from(
					"UNAUTHORIZED",
					BASE_ERROR_CODES.INVALID_EMAIL_OR_PASSWORD,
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
					BASE_ERROR_CODES.INVALID_EMAIL_OR_PASSWORD,
				);
			}

			if (
				ctx.context.options?.emailAndPassword?.requireEmailVerification &&
				!user.emailVerified
			) {
				if (!ctx.context.options?.emailVerification?.sendVerificationEmail) {
					throw APIError.from("FORBIDDEN", BASE_ERROR_CODES.EMAIL_NOT_VERIFIED);
				}

				if (ctx.context.options?.emailVerification?.sendOnSignIn) {
					assertCredentialLinkAuthority(ctx.context);
					const token = await createEmailVerificationToken(
						ctx.context.secret,
						user.email,
						undefined,
						ctx.context.options.emailVerification?.expiresIn,
						{ userId: user.id },
					);
					const callbackURL = ctx.body.callbackURL
						? encodeURIComponent(ctx.body.callbackURL)
						: encodeURIComponent("/");
					const url = `${ctx.context.baseURL}/verify-email?token=${token}&callbackURL=${callbackURL}`;
					await ctx.context.runInBackgroundOrAwait(
						ctx.context.options.emailVerification.sendVerificationEmail(
							{
								user,
								url,
								token,
							},
							safeCloneRequest(ctx.request),
						),
					);
				}

				throw APIError.from("FORBIDDEN", BASE_ERROR_CODES.EMAIL_NOT_VERIFIED);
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
					user,
				},
				ctx.body.rememberMe === false,
			);

			if (ctx.body.callbackURL) {
				ctx.setHeader("Location", ctx.body.callbackURL);
			}

			return ctx.json({
				redirect: !!ctx.body.callbackURL,
				token: session.token,
				url: ctx.body.callbackURL,
				user: parseUserOutput(ctx.context.options, user) as User<
					O["user"],
					O["plugins"]
				>,
			});
		},
	);
