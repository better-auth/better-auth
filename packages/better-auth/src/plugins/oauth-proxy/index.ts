import type {
	BetterAuthPlugin,
	GenericEndpointContext,
	SecretConfig,
} from "@better-auth/core";
import {
	createAuthEndpoint,
	createAuthMiddleware,
} from "@better-auth/core/api";
import { accountSchema, userSchema } from "@better-auth/core/db";
import { defu } from "defu";
import * as z from "zod";
import { originCheck } from "../../api";
import { setOAuthState } from "../../api/state/oauth";
import { parseJSON } from "../../client/parser";
import { setSessionCookie } from "../../cookies";
import { parseSetCookieHeader } from "../../cookies/cookie-utils";
import { symmetricDecrypt, symmetricEncrypt } from "../../crypto";
import { deriveEncryptionKey } from "../../crypto/purpose";
import { parseOAuthAccountFields } from "../../oauth2/account-fields";
import { exchangeOAuthCallback } from "../../oauth2/callback";
import { redirectOnError } from "../../oauth2/errors";
import {
	handleOAuthUserInfo,
	linkOAuthAccount,
} from "../../oauth2/link-account";
import type { StateData } from "../../state";
import {
	getAuthStateVerificationIdentifier,
	parseGenericState,
} from "../../state";
import { isAPIError } from "../../utils/is-api-error";
import { getOrigin } from "../../utils/url";
import { PACKAGE_VERSION } from "../../version";
import { checkSkipProxy, resolveCurrentURL, stripTrailingSlash } from "./utils";

declare module "@better-auth/core" {
	interface BetterAuthPluginRegistry<AuthOptions, Options> {
		"oauth-proxy": {
			creator: typeof oAuthProxy;
		};
	}
}

export interface OAuthProxyOptions {
	/**
	 * The current URL of the application.
	 * The plugin will attempt to infer the current URL from your environment
	 * by checking the base URL from popular hosting providers,
	 * from the request URL if invoked by a client,
	 * or as a fallback, from the `baseURL` in your auth config.
	 * If the URL is not inferred correctly, you can provide a value here."
	 */
	currentURL?: string | undefined;
	/**
	 * If a request in a production url it won't be proxied.
	 *
	 * default to `BETTER_AUTH_URL`
	 */
	productionURL?: string | undefined;
	/**
	 * Maximum age in seconds for the encrypted payload.
	 * Payloads older than this will be rejected to prevent replay attacks.
	 *
	 * Keep this value short (e.g., 30-60 seconds) to minimize the window
	 * for potential replay attacks while still allowing normal OAuth flows.
	 *
	 * @default 60 (1 minute)
	 */
	maxAge?: number | undefined;
	/**
	 * A dedicated secret used to encrypt and decrypt data passed between
	 * servers during the OAuth proxy flow.
	 *
	 * When set, keys derived from this secret are used **instead of** keys
	 * derived from `BETTER_AUTH_SECRET` for OAuth proxy encryption.
	 * This limits exposure of data protected only by the main secret if
	 * the proxy secret is shared across environments (production, preview,
	 * development). A compromised proxy secret can still affect OAuth flows.
	 *
	 * All environments participating in the OAuth proxy flow must share
	 * the same `secret` value.
	 */
	secret?: string | SecretConfig | undefined;
}

/**
 * Encrypted state package for cross-origin OAuth proxy flow
 * @internal
 */
type OAuthProxyStatePackage = {
	state: string;
	/**
	 * The OAuth state, encrypted under the proxy-state purpose key, not the
	 * per-environment `oauth_state` cookie key. Production decrypts it with
	 * the same purpose key for either state strategy.
	 */
	stateCookie: string;
	isOAuthProxy: boolean;
};

/**
 * Passthrough payload containing OAuth profile data.
 * Used to transfer OAuth credentials from production to preview
 * without creating user/session on production.
 * @internal
 */
const passthroughPayloadSchema = z.looseObject({
	userInfo: z.looseObject(
		userSchema.omit({ createdAt: true, updatedAt: true }).shape,
	),
	account: z.looseObject({
		...accountSchema.omit({
			id: true,
			userId: true,
			createdAt: true,
			updatedAt: true,
		}).shape,
		accessTokenExpiresAt: z.coerce.date().nullish(),
		refreshTokenExpiresAt: z.coerce.date().nullish(),
	}),
	accountFields: z.record(z.string(), z.unknown()).nullish(),
	dateKeys: z
		.object({
			userInfo: z.array(z.string()).optional(),
			accountFields: z.array(z.string()).optional(),
		})
		.optional(),
	profile: z.record(z.string(), z.unknown()).optional(),
	scopes: z.array(z.string()).optional(),
	state: z.string().min(1),
	callbackURL: z.string().min(1),
	newUserURL: z.string().optional(),
	errorURL: z.string().optional(),
	disableSignUp: z.boolean().optional(),
	timestamp: z.number(),
});

type PassthroughPayload = z.infer<typeof passthroughPayloadSchema>;

/**
 * JSON turns dates into strings, so production lists the keys that held a
 * `Date` and the preview revives exactly those. Strings stay strings.
 */
const dateKeysOf = (data: Record<string, unknown> | null | undefined) =>
	Object.entries(data ?? {})
		.filter(([, value]) => value instanceof Date)
		.map(([key]) => key);

const reviveDates = <T extends Record<string, unknown>>(
	data: T,
	keys: string[] = [],
): T => ({
	...data,
	...Object.fromEntries(
		keys.flatMap((key) => {
			const value = data[key];
			return typeof value === "string" ? [[key, new Date(value)]] : [];
		}),
	),
});

/**
 * Reports a `getAccountFields` failure the way the direct callback does.
 */
function redirectOnAccountFieldsError(
	ctx: GenericEndpointContext,
	errorURL: string,
	error: unknown,
): never {
	if (isAPIError(error) && error.body?.code) {
		throw redirectOnError(ctx, errorURL, error.body.code, error.body.message);
	}
	ctx.context.logger.error("getAccountFields failed", error);
	throw redirectOnError(ctx, errorURL, "unable_to_get_user_info");
}

const restoreOAuthProxyState = async (
	ctx: GenericEndpointContext,
	state: string,
) => {
	try {
		const stateData = await parseGenericState(ctx, state, {
			skipStateCookieCheck: true,
		});
		await setOAuthState(stateData);
		return stateData;
	} catch (e) {
		ctx.context.logger.warn("OAuth proxy state missing or invalid", e);
		return null;
	}
};

const oauthProxyQuerySchema = z.object({
	callbackURL: z.string().meta({
		description: "The URL to redirect to after the proxy",
	}),
	profile: z.string().optional().meta({
		description: "Encrypted OAuth profile data",
	}),
});

const oauthCallbackQuerySchema = z.object({
	code: z.string().optional(),
	error: z.string().optional(),
	user: z.string().optional(),
	iss: z.string().optional(),
	device_id: z.string().optional(),
});

export const oAuthProxy = <O extends OAuthProxyOptions>(opts?: O) => {
	const maxAge = opts?.maxAge ?? 60; // Default 60 seconds
	const getEncryptionKey = (
		ctx: GenericEndpointContext,
		purpose:
			| "oauth-proxy-state"
			| "oauth-proxy-package"
			| "oauth-proxy-profile",
	): string | SecretConfig =>
		deriveEncryptionKey(opts?.secret ?? ctx.context.secretConfig, purpose);

	const oauthProxyCompletion = createAuthEndpoint(
		"/callback/:id/oauth-proxy",
		{
			method: "GET",
			operationId: "oauthProxyCompletion",
			query: oauthProxyQuerySchema,
			use: [originCheck((ctx) => ctx.query.callbackURL)],
			metadata: {
				scope: "http",
			},
		},
		async (ctx) => {
			const baseURLStr =
				typeof ctx.context.options.baseURL === "string"
					? ctx.context.options.baseURL
					: getOrigin(ctx.context.baseURL) || "";
			const defaultErrorURL =
				ctx.context.options.onAPIError?.errorURL ||
				`${stripTrailingSlash(baseURLStr)}/api/auth/error`;

			const encryptedProfile = ctx.query.profile;
			if (!encryptedProfile) {
				ctx.context.logger.error("OAuth proxy callback missing profile data");
				throw redirectOnError(ctx, defaultErrorURL, "missing_profile");
			}

			// Decrypt profile payload
			let decryptedPayload: string;
			try {
				decryptedPayload = await symmetricDecrypt({
					key: getEncryptionKey(ctx, "oauth-proxy-profile"),
					data: encryptedProfile,
				});
			} catch (e) {
				ctx.context.logger.error("Failed to decrypt OAuth proxy profile", e);
				throw redirectOnError(ctx, defaultErrorURL, "invalid_profile");
			}

			let payload: PassthroughPayload;
			try {
				payload = passthroughPayloadSchema.parse(
					parseJSON(decryptedPayload, { strict: true, parseDates: false }),
				);
			} catch (e) {
				ctx.context.logger.error("Failed to parse OAuth proxy payload", e);
				throw redirectOnError(ctx, defaultErrorURL, "invalid_payload");
			}

			const errorURL = payload.errorURL || defaultErrorURL;
			if (
				ctx.path?.startsWith("/callback/") &&
				ctx.params.id !== payload.account.providerId
			) {
				ctx.context.logger.warn("OAuth proxy callback provider mismatch");
				throw redirectOnError(ctx, errorURL, "provider_mismatch");
			}

			// Allow up to 10 seconds of future skew for clock skew
			const now = Date.now();
			const age = (now - payload.timestamp) / 1000;
			if (age > maxAge || age < -10) {
				ctx.context.logger.error(
					`OAuth proxy payload expired or invalid (age: ${age}s, maxAge: ${maxAge}s)`,
				);
				throw redirectOnError(ctx, errorURL, "payload_expired");
			}

			const stateData = await restoreOAuthProxyState(ctx, payload.state);
			if (!stateData) {
				throw redirectOnError(ctx, errorURL, "state_mismatch");
			}
			const userInfo = reviveDates(
				payload.userInfo,
				payload.dateKeys?.userInfo,
			);
			let accountFields: Record<string, unknown> | undefined;
			try {
				accountFields = parseOAuthAccountFields(
					ctx,
					payload.accountFields &&
						reviveDates(payload.accountFields, payload.dateKeys?.accountFields),
				);
			} catch (e) {
				redirectOnAccountFieldsError(ctx, errorURL, e);
			}
			if (stateData.link) {
				const linkResult = await linkOAuthAccount(ctx, {
					link: stateData.link,
					userInfo,
					account: payload.account,
					accountFields,
					profile: payload.profile ?? {},
					scopes: payload.scopes ?? payload.account.scope?.split(","),
				});
				if (!linkResult.linked) {
					throw redirectOnError(
						ctx,
						errorURL,
						linkResult.error.code,
						linkResult.error.message,
					);
				}
				throw ctx.redirect(payload.callbackURL);
			}
			// Sign-in writes here, so this server's provider options decide the override.
			const provider = ctx.context.socialProviders.find(
				(p) => p.id === payload.account.providerId,
			);
			let result: Awaited<ReturnType<typeof handleOAuthUserInfo>>;
			try {
				result = await handleOAuthUserInfo(ctx, {
					userInfo,
					account: payload.account,
					accountFields,
					callbackURL: payload.callbackURL,
					disableSignUp: payload.disableSignUp,
					overrideUserInfo: provider?.options?.overrideUserInfoOnSignIn,
					source: {
						method: "oauth",
						oauth: {
							providerId: payload.account.providerId,
							profile: payload.profile,
						},
					},
				});
			} catch (e) {
				if (isAPIError(e) && e.body?.code) {
					throw redirectOnError(ctx, errorURL, e.body.code, e.body.message);
				}
				throw e;
			}
			if (result.error) {
				ctx.context.logger.error("OAuth proxy callback error", result.error);
				throw redirectOnError(ctx, errorURL, result.error.split(" ").join("_"));
			}
			if (!result.data) {
				ctx.context.logger.error("OAuth proxy callback missing session data");
				throw redirectOnError(ctx, errorURL, "user_creation_failed");
			}

			await setSessionCookie(ctx, result.data);

			// Redirect to final callback URL
			const finalURL = result.isRegister
				? payload.newUserURL || payload.callbackURL
				: payload.callbackURL;

			throw ctx.redirect(finalURL);
		},
	);

	return {
		id: "oauth-proxy",
		version: PACKAGE_VERSION,
		options: opts as NoInfer<O>,
		endpoints: {
			/**
			 * @deprecated OAuth proxy callbacks now use `/callback/:id/oauth-proxy`.
			 * This endpoint will be removed in the next minor release.
			 */
			oAuthProxy: createAuthEndpoint(
				"/oauth-proxy-callback",
				{
					method: "GET",
					operationId: "oauthProxyCallback",
					query: oauthProxyQuerySchema,
					use: [originCheck((ctx) => ctx.query.callbackURL)],
					metadata: {
						openapi: {
							operationId: "oauthProxyCallback",
							deprecated: true,
							description: "OAuth Proxy Callback",
							parameters: [
								{
									in: "query",
									name: "callbackURL",
									required: true,
									description: "The URL to redirect to after the proxy",
								},
								{
									in: "query",
									name: "profile",
									required: false,
									description: "Encrypted OAuth profile data",
								},
							],
							responses: {
								302: {
									description: "Redirect",
									headers: {
										Location: {
											description: "The URL to redirect to",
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
				async (ctx) =>
					oauthProxyCompletion({
						...ctx,
						params: { id: "oauth-proxy" },
					}),
			),
			oAuthProxyCompletion: oauthProxyCompletion,
		},
		hooks: {
			before: [
				{
					matcher(context) {
						return (
							!!context.path?.startsWith("/sign-in/social") ||
							context.path === "/link-social"
						);
					},
					handler: createAuthMiddleware(async (ctx) => {
						const skipProxy = checkSkipProxy(ctx, opts);
						if (skipProxy) {
							return;
						}

						const providerId = ctx.body?.provider;
						if (!providerId) {
							return;
						}

						const currentURL = resolveCurrentURL(ctx, opts);
						const productionURL = opts?.productionURL;
						const originalCallbackURL =
							ctx.body?.callbackURL || ctx.context.baseURL;

						// Override baseURL to production so redirect_uri points to production
						// This ensures OAuth provider callbacks go to the production server
						if (productionURL) {
							const productionBaseURL = `${stripTrailingSlash(productionURL)}${ctx.context.options.basePath || "/api/auth"}`;
							ctx.context.baseURL = productionBaseURL;
						}

						// Construct proxy callback URL
						const newCallbackURL = `${stripTrailingSlash(currentURL.origin)}${
							ctx.context.options.basePath || "/api/auth"
						}/callback/${providerId}/oauth-proxy?callbackURL=${encodeURIComponent(
							originalCallbackURL,
						)}`;

						ctx.body.callbackURL = newCallbackURL;
					}),
				},
				{
					// Intercept OAuth callback on production to handle passthrough
					matcher(context) {
						return context.path === "/callback/:id";
					},
					handler: createAuthMiddleware(async (ctx) => {
						// Query takes precedence over body (matches callbackOAuth behavior)
						const callbackParams = defu(ctx.query, ctx.body);

						const state = callbackParams.state;
						if (!state || typeof state !== "string") {
							return;
						}

						// Try to decrypt and parse OAuth proxy state package
						let statePackage: OAuthProxyStatePackage | undefined;
						try {
							const decryptedPackage = await symmetricDecrypt({
								key: getEncryptionKey(ctx, "oauth-proxy-package"),
								data: state,
							});
							statePackage =
								parseJSON<OAuthProxyStatePackage>(decryptedPackage);
						} catch {
							// State is either a regular (non-proxy) state, or an encrypted proxy
							// package that can't be decrypted (e.g. different secrets on preview vs production).
							// If you're using oauth-proxy and seeing state_mismatch errors, ensure all
							// environments share the same `secret` in the oAuthProxy plugin options.
							ctx.context.logger.debug(
								"OAuth proxy: could not decrypt state package, falling back to regular callback",
							);
							return;
						}

						if (
							!statePackage.isOAuthProxy ||
							!statePackage.state ||
							!statePackage.stateCookie
						) {
							ctx.context.logger.warn("Invalid OAuth proxy state package");
							return;
						}

						const query = oauthCallbackQuerySchema.safeParse(callbackParams);
						if (!query.success) {
							ctx.context.logger.warn(
								"Invalid OAuth callback query",
								query.error,
							);
							return;
						}
						const {
							code,
							error,
							user: userData,
							iss,
							device_id: deviceId,
						} = query.data;

						// Decrypt state to get codeVerifier and callbackURL
						let stateData: StateData;
						try {
							const decryptedState = await symmetricDecrypt({
								key: getEncryptionKey(ctx, "oauth-proxy-state"),
								data: statePackage.stateCookie,
							});
							stateData = parseJSON<StateData>(decryptedState);
						} catch (e) {
							ctx.context.logger.error(
								"Failed to decrypt OAuth proxy state cookie:",
								e,
							);
							return;
						}

						const errorURL =
							stateData.errorURL ||
							ctx.context.options.onAPIError?.errorURL ||
							`${ctx.context.baseURL}/error`;

						if (
							stateData.oauthState !== undefined &&
							stateData.oauthState !== statePackage.state
						) {
							ctx.context.logger.error("OAuth proxy state binding mismatch");
							throw redirectOnError(ctx, errorURL, "state_mismatch");
						}

						if (error) {
							throw redirectOnError(ctx, errorURL, error);
						}

						if (!code) {
							ctx.context.logger.warn(
								"OAuth callback missing authorization code",
							);
							throw redirectOnError(ctx, errorURL, "no_code");
						}

						// Find the OAuth provider
						const providerId = ctx.params?.id;
						const provider = ctx.context.socialProviders.find(
							(p) => p.id === providerId,
						);
						if (!provider) {
							ctx.context.logger.warn("OAuth provider not found", {
								providerId,
							});
							throw redirectOnError(ctx, errorURL, "oauth_provider_not_found");
						}

						const exchanged = await exchangeOAuthCallback(ctx, provider, {
							code,
							codeVerifier: stateData.codeVerifier,
							iss,
							deviceId,
							user: userData,
							idTokenNonce: stateData.idTokenNonce,
						});
						if (exchanged.error) {
							throw redirectOnError(ctx, errorURL, exchanged.error);
						}
						const { tokens, userInfo, providerProfile, accountKey } = exchanged;

						if (!userInfo.email) {
							ctx.context.logger.error("Provider did not return email");
							throw redirectOnError(ctx, errorURL, "email_not_found");
						}
						let accountFields: Record<string, unknown> | null | undefined;
						try {
							accountFields = await provider.options?.getAccountFields?.(
								tokens,
								userInfo,
							);
						} catch (e) {
							redirectOnAccountFieldsError(ctx, errorURL, e);
						}

						const proxyCallbackURL = new URL(stateData.callbackURL);
						const finalCallbackURL =
							proxyCallbackURL.searchParams.get("callbackURL") ||
							stateData.callbackURL;

						const payload: PassthroughPayload = {
							userInfo: {
								...userInfo,
								id: accountKey.accountId,
								email: userInfo.email,
								name: userInfo.name || "",
							},
							accountFields,
							dateKeys: {
								userInfo: dateKeysOf(userInfo),
								accountFields: dateKeysOf(accountFields),
							},
							profile: providerProfile,
							scopes: tokens.scopes,
							account: {
								...accountKey,
								accessToken: tokens.accessToken,
								refreshToken: tokens.refreshToken,
								idToken: tokens.idToken,
								accessTokenExpiresAt: tokens.accessTokenExpiresAt,
								refreshTokenExpiresAt: tokens.refreshTokenExpiresAt,
								scope: tokens.scopes?.join(","),
							},
							state: statePackage.state,
							callbackURL: finalCallbackURL,
							newUserURL: stateData.newUserURL,
							errorURL: stateData.errorURL,
							disableSignUp:
								(provider.disableImplicitSignUp && !stateData.requestSignUp) ||
								provider.options?.disableSignUp,
							timestamp: Date.now(),
						};

						const encryptedPayload = await symmetricEncrypt({
							key: getEncryptionKey(ctx, "oauth-proxy-profile"),
							data: JSON.stringify(payload),
						});

						// Add the profile parameter to proxy callback URL
						proxyCallbackURL.searchParams.set("profile", encryptedPayload);

						// Redirect to the preview's OAuth proxy callback with profile data
						throw ctx.redirect(proxyCallbackURL.toString());
					}),
				},
			],
			after: [
				{
					matcher(context) {
						return (
							!!context.path?.startsWith("/sign-in/social") ||
							context.path === "/link-social"
						);
					},
					handler: createAuthMiddleware(async (ctx) => {
						const skipProxy = checkSkipProxy(ctx, opts);
						if (skipProxy) {
							return;
						}

						// Extract OAuth provider URL from sign-in response
						const signInResponse = ctx.context.returned;
						if (
							!signInResponse ||
							typeof signInResponse !== "object" ||
							!("url" in signInResponse)
						) {
							return;
						}

						const { url: providerURL } = signInResponse;
						if (typeof providerURL !== "string" || providerURL.length === 0) {
							return;
						}

						// Parse provider URL and extract state parameter
						const oauthURL = new URL(providerURL);
						const originalState = oauthURL.searchParams.get("state");
						if (!originalState) {
							return;
						}

						// Recover the plaintext OAuth state for the configured strategy,
						// then re-encrypt it under the proxy-state purpose key so production
						// can read it back; production does not have
						// this environment's `BETTER_AUTH_SECRET`. Any failure (malformed
						// cookie, decrypt, or encrypt) falls back to a non-proxied flow.
						try {
							let plaintextState: string | undefined;
							if (ctx.context.oauthConfig.storeStateStrategy === "cookie") {
								// Cookie mode: the `oauth_state` cookie is encrypted with this
								// environment's secret, so decrypt it locally to recover the state.
								const setCookieHeader =
									ctx.context.responseHeaders?.get("set-cookie");
								if (setCookieHeader) {
									const oauthStateCookie =
										ctx.context.createAuthCookie("oauth_state");
									const encryptedCookieValue = parseSetCookieHeader(
										setCookieHeader,
									).get(oauthStateCookie.name)?.value;
									if (encryptedCookieValue) {
										plaintextState = await symmetricDecrypt({
											key: deriveEncryptionKey(
												ctx.context.secretConfig,
												"oauth-state-cookie",
											),
											data: encryptedCookieValue,
										});
									}
								}
							} else {
								// Database mode: the verification value is already plaintext JSON.
								const verification =
									await ctx.context.internalAdapter.findVerificationValue(
										getAuthStateVerificationIdentifier(originalState),
									);
								plaintextState = verification?.value;
							}
							if (!plaintextState) {
								ctx.context.logger.warn("No OAuth state found for proxy");
								return;
							}

							// Encrypt the state under the proxy-state key, then wrap it in a
							// package encrypted under the separate proxy-package key.
							const stateCookie = await symmetricEncrypt({
								key: getEncryptionKey(ctx, "oauth-proxy-state"),
								data: plaintextState,
							});
							const statePackage: OAuthProxyStatePackage = {
								state: originalState,
								stateCookie,
								isOAuthProxy: true,
							};
							const encryptedPackage = await symmetricEncrypt({
								key: getEncryptionKey(ctx, "oauth-proxy-package"),
								data: JSON.stringify(statePackage),
							});

							// Replace state parameter with encrypted package
							oauthURL.searchParams.set("state", encryptedPackage);

							// Update response with modified URL
							ctx.context.returned = {
								...signInResponse,
								url: oauthURL.toString(),
							};
						} catch (e) {
							ctx.context.logger.error(
								"Failed to prepare OAuth proxy state:",
								e,
							);
							// Continue without proxy
						}
					}),
				},
				{
					matcher(context) {
						return context.path === "/callback/:id";
					},
					handler: createAuthMiddleware(async (ctx) => {
						const headers = ctx.context.responseHeaders;
						const location = headers?.get("location");

						if (
							(!location?.includes("/oauth-proxy?callbackURL") &&
								!location?.includes("/oauth-proxy-callback?callbackURL")) ||
							!location.startsWith("http")
						) {
							return;
						}

						const productionURL =
							opts?.productionURL ||
							(typeof ctx.context.options.baseURL === "string"
								? ctx.context.options.baseURL
								: undefined) ||
							ctx.context.baseURL;
						const productionOrigin = getOrigin(productionURL);

						const locationURL = new URL(location);
						const locationOrigin = locationURL.origin;

						// Same origin: unwrap proxy redirect to original destination
						if (locationOrigin === productionOrigin) {
							const newLocation = locationURL.searchParams.get("callbackURL");
							if (!newLocation) {
								return;
							}
							ctx.setHeader("location", newLocation);
							return;
						}

						// Cross-origin should have been handled by before hook
						ctx.context.logger.warn(
							"OAuth proxy: cross-origin callback reached after hook unexpectedly",
						);
					}),
				},
			],
		},
	} satisfies BetterAuthPlugin;
};
