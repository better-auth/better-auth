import type { AuthContext, BetterAuthPlugin } from "@better-auth/core";
import { createAuthMiddleware } from "@better-auth/core/api";
import { APIError } from "@better-auth/core/error";
import type {
	OAuth2Tokens,
	OAuthIdTokenConfig,
	OAuthProvider,
	OAuthRefreshContext,
} from "@better-auth/core/oauth2";
import {
	applyDefaultAccessTokenExpiry,
	createAuthorizationURL,
	parseStringBoolean,
	refreshAccessToken,
	validateAuthorizationCode,
	verifyProviderIdToken,
} from "@better-auth/core/oauth2";
import { betterFetch } from "@better-fetch/fetch";
import type { JWTPayload, JWTVerifyGetKey } from "jose";
import { createRemoteJWKSet, decodeJwt, errors } from "jose";
import { PACKAGE_VERSION } from "../../version";
import { GENERIC_OAUTH_ERROR_CODES } from "./error-codes";
import type {
	GenericOAuthConfig,
	GenericOAuthOptions,
	GenericOAuthUserInfo,
} from "./types";

export * from "./providers";
export type {
	GenericOAuthConfig,
	GenericOAuthOptions,
	GenericOAuthUserInfo,
} from "./types";

declare module "@better-auth/core" {
	interface BetterAuthPluginRegistry<AuthOptions, Options> {
		"generic-oauth": {
			creator: typeof genericOAuth;
		};
	}
}

/**
 * Base type for OAuth provider options.
 * Extracts common fields from GenericOAuthConfig for provider helpers.
 */
export type BaseOAuthProviderOptions = Pick<
	GenericOAuthConfig,
	| "clientId"
	| "clientSecret"
	| "tokenEndpointAuth"
	| "scopes"
	| "redirectURI"
	| "endSessionEndpoint"
	| "postLogoutRedirectURI"
	| "disableProviderLogout"
	| "pkce"
	| "disableImplicitSignUp"
	| "disableSignUp"
	| "overrideUserInfo"
>;

interface DiscoveryDocument {
	authorization_endpoint?: string;
	token_endpoint?: string;
	userinfo_endpoint?: string;
	issuer?: string;
	jwks_uri?: string;
	end_session_endpoint?: string;
	id_token_signing_alg_values_supported?: string[];
}

function isSecretlessTokenEndpointAuth(
	tokenEndpointAuth: GenericOAuthConfig["tokenEndpointAuth"],
) {
	return (
		tokenEndpointAuth?.method === "private_key_jwt" ||
		tokenEndpointAuth?.method === "none"
	);
}

function isClientSecretTokenEndpointAuth(
	tokenEndpointAuth: GenericOAuthConfig["tokenEndpointAuth"],
) {
	return (
		tokenEndpointAuth?.method === "client_secret_basic" ||
		tokenEndpointAuth?.method === "client_secret_post"
	);
}

/** A request waits on a discovery retry, so bound it (the SSO plugin uses 10s too). */
const DISCOVERY_RETRY_TIMEOUT_MS = 10_000;
const MAX_DISCOVERY_REDIRECTS = 5;

/** How often an ID token with an unlisted `alg` may re-read discovery (jose's JWKS cooldown is 30s too). */
const ID_TOKEN_ALGORITHMS_REFRESH_COOLDOWN_MS = 30_000;

/** Minimum key size for each HMAC algorithm: its hash output size (RFC 7518 §3.2). */
const HMAC_MIN_KEY_BYTES = new Map([
	["HS256", 32],
	["HS384", 48],
	["HS512", 64],
]);

type PendingDiscovery = Map<string, GenericOAuthConfig>;

/**
 * Providers skipped because startup discovery failed. Init stores them on each auth
 * instance's context, so one plugin object can serve several instances. It is a context
 * field rather than a WeakMap because requests see copies of the context, and a later
 * plugin may replace `socialProviders`.
 */
const getPendingDiscovery = (ctx: AuthContext) =>
	(ctx as AuthContext & { genericOAuthPendingDiscovery?: PendingDiscovery })
		.genericOAuthPendingDiscovery;

/**
 * Reads ID token claims, or null for a token that is not a JWS, so a
 * malformed token fails the sign-in instead of throwing.
 */
const readIdTokenClaims = (idToken: string) => {
	try {
		return decodeJwt(idToken);
	} catch {
		return null;
	}
};

async function fetchDiscovery(
	url: string,
	headers?: Record<string, string>,
	timeout?: number,
): Promise<DiscoveryDocument | null> {
	// betterFetch's `timeout` stops at the response headers; a signal also bounds the body.
	const signal = timeout ? AbortSignal.timeout(timeout) : undefined;
	let target = url;
	for (let hop = 0; ; hop++) {
		const redirect: { location?: string | null } = {};
		const result = await betterFetch<DiscoveryDocument>(target, {
			method: "GET",
			headers,
			// Fetch forwards custom headers across cross-origin redirects, so
			// redirects are followed here, and only within the configured origin.
			redirect: headers ? "manual" : undefined,
			signal,
			onError: ({ response }) => {
				if (response.status >= 300 && response.status < 400) {
					redirect.location = response.headers.get("location");
				}
			},
		});
		if (headers && redirect.location) {
			const next = new URL(redirect.location, target);
			if (next.origin !== new URL(url).origin) {
				throw new Error(
					`discovery redirected to ${next.origin}; with discoveryHeaders set, only same-origin redirects are followed. Set discoveryUrl to the final URL.`,
				);
			}
			if (hop >= MAX_DISCOVERY_REDIRECTS) {
				throw new Error(
					`discovery redirected more than ${MAX_DISCOVERY_REDIRECTS} times. Set discoveryUrl to the final URL.`,
				);
			}
			target = next.href;
			continue;
		}
		// A browser runtime hides the redirect target behind an opaque status 0.
		if (headers && result.error?.status === 0) {
			throw new Error(
				"discovery redirected; with discoveryHeaders set, set discoveryUrl to the final URL.",
			);
		}
		if (result.error || !result.data) {
			return null;
		}
		// Validate the issuer is a syntactically valid URL
		if (result.data.issuer) {
			try {
				new URL(result.data.issuer);
			} catch {
				return null;
			}
		}
		return result.data;
	}
}

/**
 * Resolves ID token keys from the provider's JWKS for the algorithms its discovery
 * document lists. Symmetric (HMAC) tokens are rejected before any JWKS request or
 * discovery refresh because HMAC verification requires an explicit
 * `idTokenSignedResponseAlg` opt-in.
 *
 * jose checks its `algorithms` option before it resolves a key, so a list fixed at
 * init would refuse an algorithm the provider lists later until restart. This
 * resolver checks the list itself and re-reads discovery for an unlisted `alg`, at
 * most once per cooldown. Requests never wait on each other's refresh: on Workers,
 * a fetch started by a request that has ended never settles.
 */
function createIdTokenKeyResolver(options: {
	jwks: JWTVerifyGetKey;
	/** The discovery list, or `undefined` when discovery lists none. */
	algorithms: string[] | undefined;
	issuer: string;
	discoveryUrl: string;
	discoveryHeaders?: Record<string, string> | undefined;
}): JWTVerifyGetKey {
	let algorithms = options.algorithms;
	let refreshedAt: number | undefined;
	const refreshAlgorithms = async () => {
		const discovered = await fetchDiscovery(
			options.discoveryUrl,
			options.discoveryHeaders,
			DISCOVERY_RETRY_TIMEOUT_MS,
		).catch(() => null);
		const listed = discovered?.id_token_signing_alg_values_supported;
		if (
			discovered?.issuer === options.issuer &&
			Array.isArray(listed) &&
			listed.length > 0
		) {
			algorithms = listed;
		}
	};
	const isListed = (alg: string) => !algorithms || algorithms.includes(alg);
	return async (header, token) => {
		const alg = header.alg ?? "";
		if (!alg || HMAC_MIN_KEY_BYTES.has(alg)) {
			throw new errors.JOSEAlgNotAllowed(
				'"alg" (Algorithm) Header Parameter value not allowed',
			);
		}
		if (
			!isListed(alg) &&
			(refreshedAt === undefined ||
				Date.now() - refreshedAt >= ID_TOKEN_ALGORITHMS_REFRESH_COOLDOWN_MS)
		) {
			refreshedAt = Date.now();
			await refreshAlgorithms();
		}
		if (!isListed(alg)) {
			throw new errors.JOSEAlgNotAllowed(
				'"alg" (Algorithm) Header Parameter value not allowed',
			);
		}
		return options.jwks(header, token);
	};
}

function normalizeOAuthSubject(value: unknown): string | undefined {
	if (typeof value === "string") {
		return value.trim().length > 0 ? value : undefined;
	}
	if (typeof value === "number" && Number.isSafeInteger(value)) {
		return String(value);
	}
	return undefined;
}

function buildProfileFromIdTokenClaims(
	claims: JWTPayload | null,
): GenericOAuthUserInfo | null {
	const subject = normalizeOAuthSubject(claims?.sub);
	if (
		!claims ||
		!subject ||
		typeof claims.email !== "string" ||
		!claims.email
	) {
		return null;
	}
	return {
		...claims,
		id: subject,
		email: claims.email,
		emailVerified: parseStringBoolean(claims.email_verified) ?? false,
		image: typeof claims.picture === "string" ? claims.picture : undefined,
		name: typeof claims.name === "string" ? claims.name : undefined,
	};
}

async function fetchUserInfo(
	tokens: OAuth2Tokens,
	userInfoUrl: string | undefined,
	idTokenClaims?: JWTPayload,
): Promise<GenericOAuthUserInfo | null> {
	// When the provider declares an `idToken` config (OIDC discovery published
	// a jwks_uri), the caller has already verified this token through
	// `verifyProviderIdToken`. Without one, decoding without signature
	// verification is the OIDC Core 1.0 §3.1.3.7 posture for tokens received
	// over the TLS-protected token-endpoint channel.
	if (tokens.idToken) {
		// Malformed ID token or missing email — fall through to userinfo endpoint
		const idTokenProfile = buildProfileFromIdTokenClaims(
			idTokenClaims ?? readIdTokenClaims(tokens.idToken),
		);
		if (idTokenProfile) {
			return idTokenProfile;
		}
	}

	if (!userInfoUrl || !tokens.accessToken) {
		return null;
	}

	const userInfo = await betterFetch<{
		id?: string | number | null | undefined;
		email: string;
		sub?: string | number | null | undefined;
		name: string;
		email_verified: boolean;
		picture: string;
	}>(userInfoUrl, {
		method: "GET",
		headers: {
			Authorization: `Bearer ${tokens.accessToken}`,
		},
	});
	if (userInfo.error || !userInfo.data) {
		return null;
	}
	return {
		...userInfo.data,
		email: userInfo.data.email,
		emailVerified: parseStringBoolean(userInfo.data.email_verified) ?? false,
		image: userInfo.data.picture,
		name: userInfo.data.name,
	};
}

/**
 * A generic OAuth plugin that registers any OAuth/OIDC provider
 * as a first-class social provider.
 *
 * Providers are used through the standard `signIn.social` and
 * `callback/:id` core endpoints — no plugin-specific endpoints needed.
 */
export const genericOAuth = <const ID extends string>(
	options: GenericOAuthOptions<ID>,
) => {
	const seenIds = new Set<string>();
	const nonUniqueIds = new Set<string>();

	for (const config of options.config) {
		const id = config.providerId;
		if (seenIds.has(id)) {
			nonUniqueIds.add(id);
		}
		seenIds.add(id);
	}

	if (nonUniqueIds.size > 0) {
		console.warn(
			`Duplicate provider IDs found: ${Array.from(nonUniqueIds).join(", ")}`,
		);
	}

	const buildProviders = async (
		configs: GenericOAuthConfig[],
		ctx: AuthContext,
		discoveryTimeout?: number,
	): Promise<OAuthProvider[]> => {
		const genericProviders: OAuthProvider[] = [];
		for (const c of configs) {
			let authorizationUrl = c.authorizationUrl;
			let tokenUrl = c.tokenUrl;
			let userInfoUrl = c.userInfoUrl;
			let endSessionEndpoint = c.endSessionEndpoint;

			let issuer: string | undefined;
			let isOidc = false;
			let callbackIdTokenConfig: OAuthIdTokenConfig | undefined;

			const signedResponseAlg = c.idTokenSignedResponseAlg;
			let hmacKey: Uint8Array | undefined;
			if (signedResponseAlg !== undefined) {
				const hmacMinKeyBytes = HMAC_MIN_KEY_BYTES.get(signedResponseAlg);
				if (!hmacMinKeyBytes) {
					throw new Error(
						`Provider "${c.providerId}": idTokenSignedResponseAlg "${signedResponseAlg}" is not supported; expected HS256, HS384, or HS512.`,
					);
				}
				if (!c.discoveryUrl) {
					throw new Error(
						`Provider "${c.providerId}": idTokenSignedResponseAlg requires discoveryUrl.`,
					);
				}
				if (!c.clientSecret) {
					throw new Error(
						`Provider "${c.providerId}": idTokenSignedResponseAlg "${signedResponseAlg}" requires clientSecret.`,
					);
				}
				hmacKey = new TextEncoder().encode(c.clientSecret);
				if (hmacKey.length < hmacMinKeyBytes) {
					throw new Error(
						`Provider "${c.providerId}": idTokenSignedResponseAlg "${signedResponseAlg}" verifies ID tokens with clientSecret, which must be at least ${hmacMinKeyBytes} bytes long.`,
					);
				}
			}

			if (c.discoveryUrl) {
				const discovered = await fetchDiscovery(
					c.discoveryUrl,
					c.discoveryHeaders,
					discoveryTimeout,
				).catch((err) => {
					ctx.logger.error(
						`Discovery fetch failed for "${c.providerId}": ${err}`,
					);
					return null;
				});
				if (discovered) {
					authorizationUrl ??= discovered.authorization_endpoint;
					tokenUrl ??= discovered.token_endpoint;
					userInfoUrl ??= discovered.userinfo_endpoint;
					endSessionEndpoint ??= discovered.end_session_endpoint;
					issuer = discovered.issuer;
					const signingAlgs = discovered.id_token_signing_alg_values_supported;
					const hasSigningAlgs =
						Array.isArray(signingAlgs) && signingAlgs.length > 0;
					isOidc = hasSigningAlgs || Boolean(signedResponseAlg);
					if (
						signedResponseAlg &&
						hasSigningAlgs &&
						!signingAlgs.includes(signedResponseAlg)
					) {
						ctx.logger.warn(
							`Provider "${c.providerId}": idTokenSignedResponseAlg "${signedResponseAlg}" is not in the discovery document's id_token_signing_alg_values_supported (${signingAlgs.join(", ")}). Continuing with the configured algorithm.`,
						);
					}
					if (hmacKey) {
						const resolvedHmacKey = hmacKey;
						if (discovered.issuer && signedResponseAlg) {
							callbackIdTokenConfig = {
								jwks: () => resolvedHmacKey,
								issuer: discovered.issuer,
								audience: c.clientId,
								algorithms: [signedResponseAlg],
								// OIDC Core §3.1.3.7 step 8 ties the MAC key to the client in `aud`.
								verifyClaims: (claims) => {
									const audMatches =
										claims.aud === c.clientId ||
										(Array.isArray(claims.aud) &&
											claims.aud.length === 1 &&
											claims.aud[0] === c.clientId);
									if (!audMatches) {
										return false;
									}
									return claims.azp === undefined || claims.azp === c.clientId;
								},
							};
						}
					} else if (discovered.jwks_uri && discovered.issuer) {
						let jwksUrl: URL;
						try {
							jwksUrl = new URL(discovered.jwks_uri, c.discoveryUrl);
						} catch {
							ctx.logger.error(
								`Provider "${c.providerId}": invalid jwks_uri "${discovered.jwks_uri}" in discovery document. Provider skipped.`,
							);
							continue;
						}
						// The JWKS fetch refuses redirects, so these headers stay on the discovery origin.
						const jwksHeaders =
							jwksUrl.origin === new URL(c.discoveryUrl).origin
								? c.discoveryHeaders
								: undefined;
						const jwks = createRemoteJWKSet(
							jwksUrl,
							jwksHeaders && { headers: jwksHeaders },
						);
						callbackIdTokenConfig = {
							// The resolver enforces the discovery algorithms, so jose gets no
							// `algorithms` option that would refuse a newly listed one first.
							jwks: createIdTokenKeyResolver({
								jwks,
								algorithms: hasSigningAlgs ? signingAlgs : undefined,
								issuer: discovered.issuer,
								discoveryUrl: c.discoveryUrl,
								discoveryHeaders: c.discoveryHeaders,
							}),
							issuer: discovered.issuer,
							audience: c.clientId,
						};
					}
				}
				if (!authorizationUrl || (!tokenUrl && !c.getToken)) {
					ctx.logger.error(
						`Provider "${c.providerId}": discovery left no usable authorization endpoint or token exchange. Provider skipped.`,
					);
					continue;
				}
			}
			if (
				(c.requireIdTokenVerification || signedResponseAlg) &&
				!callbackIdTokenConfig
			) {
				if (c.discoveryUrl) {
					const missing = hmacKey
						? "a usable issuer"
						: "a usable issuer and jwks_uri";
					ctx.logger.error(
						`Provider "${c.providerId}": requires verified ID tokens, but discovery did not provide ${missing}. Provider skipped.`,
					);
					continue;
				}
				throw new Error(
					`Provider "${c.providerId}": requires verified ID tokens, but discovery did not provide a usable issuer and jwks_uri.`,
				);
			}

			const tokenEndpointAuth = c.tokenEndpointAuth;
			if (c.clientSecret && isSecretlessTokenEndpointAuth(tokenEndpointAuth)) {
				throw new Error(
					`Provider "${c.providerId}": tokenEndpointAuth.method "${tokenEndpointAuth?.method}" cannot be combined with clientSecret`,
				);
			}

			if (
				!c.clientSecret &&
				isClientSecretTokenEndpointAuth(tokenEndpointAuth)
			) {
				throw new Error(
					`Provider "${c.providerId}": tokenEndpointAuth.method "${tokenEndpointAuth?.method}" requires clientSecret`,
				);
			}

			if (
				!c.clientSecret &&
				!tokenEndpointAuth &&
				c.authentication === "basic"
			) {
				throw new Error(
					`Provider "${c.providerId}": authentication "basic" requires clientSecret`,
				);
			}

			const resolveUserInfo = async (
				tokens: OAuth2Tokens,
				verifiedIdTokenClaims?: JWTPayload,
				unverifiedIdTokenClaims?: JWTPayload,
			) => {
				const raw = c.getUserInfo
					? await c.getUserInfo(tokens)
					: await fetchUserInfo(tokens, userInfoUrl, verifiedIdTokenClaims);
				if (!raw) return null;

				const hasProfileSub = raw.sub !== undefined && raw.sub !== null;
				if (verifiedIdTokenClaims) {
					const verifiedSub = normalizeOAuthSubject(verifiedIdTokenClaims.sub);
					if (!verifiedSub) {
						return null;
					}
					if (hasProfileSub) {
						if (normalizeOAuthSubject(raw.sub) !== verifiedSub) {
							return null;
						}
					} else if (!c.getUserInfo) {
						// Default userinfo responses must carry a matching `sub` when a
						// verified ID token is present (OIDC Core 1.0 §5.3.2 & §5.3.4).
						return null;
					}
				} else if (
					unverifiedIdTokenClaims &&
					unverifiedIdTokenClaims.sub !== undefined &&
					unverifiedIdTokenClaims.sub !== null &&
					hasProfileSub
				) {
					const idTokenSub = normalizeOAuthSubject(unverifiedIdTokenClaims.sub);
					if (!idTokenSub || normalizeOAuthSubject(raw.sub) !== idTokenSub) {
						return null;
					}
				}

				const mapped = c.mapProfileToUser ? await c.mapProfileToUser(raw) : {};
				const user = {
					email: raw.email,
					emailVerified: parseStringBoolean(raw.emailVerified) ?? false,
					image: raw.image,
					name: raw.name,
					...mapped,
				};
				return {
					user: { ...user, image: user.image ?? undefined },
					data: raw,
				};
			};

			const accountSubject = c.accountSubject;
			const resolvedEndSessionEndpoint =
				!c.disableProviderLogout && endSessionEndpoint
					? endSessionEndpoint
					: undefined;
			const provider: OAuthProvider = {
				id: c.providerId,
				name: c.name ?? c.providerId,
				issuer,
				accountSubject: ({ tokens, profile }) => {
					// AuthContext erases heterogeneous provider profile types. This
					// provider always emits GenericOAuthUserInfo from getUserInfo below.
					const genericProfile = profile as GenericOAuthUserInfo;
					if (accountSubject) {
						return accountSubject({ tokens, profile: genericProfile });
					}
					if (!isOidc) {
						return genericProfile.id ?? "";
					}
					// getUserInfo or the id_token sign-in route verified this token,
					// so it names the subject; the profile only describes it.
					if (callbackIdTokenConfig && tokens.idToken) {
						return readIdTokenClaims(tokens.idToken)?.sub ?? "";
					}
					return genericProfile.sub ?? "";
				},
				// HMAC-pinned providers omit `provider.idToken` so client-submitted ID
				// token paths (`signIn.social` and `linkSocial`) refuse them; the
				// redirect callback still verifies against `callbackIdTokenConfig`.
				idToken: hmacKey ? undefined : callbackIdTokenConfig,
				requiresIdTokenNonce:
					callbackIdTokenConfig !== undefined &&
					c.disableIdTokenNonceBinding !== true,
				allowIdpInitiated: c.allowIdpInitiated,
				// Omit createEndSessionURL unless an end-session endpoint is known and
				// provider logout is enabled. signOut gates the account read on method
				// presence, and discovery already resolved endSessionEndpoint above.
				...(resolvedEndSessionEndpoint
					? {
							async createEndSessionURL(data: {
								idToken?: string | null | undefined;
								postLogoutRedirectURI?: string | undefined;
								state?: string | undefined;
							}) {
								let url: URL;
								try {
									url = new URL(resolvedEndSessionEndpoint);
								} catch {
									return null;
								}
								if (data.idToken) {
									url.searchParams.set("id_token_hint", data.idToken);
								}
								const configuredRedirectURI =
									data.postLogoutRedirectURI ?? c.postLogoutRedirectURI;
								const postLogoutRedirectURI = configuredRedirectURI
									? new URL(configuredRedirectURI, ctx.baseURL).toString()
									: undefined;
								if (postLogoutRedirectURI) {
									url.searchParams.set(
										"post_logout_redirect_uri",
										postLogoutRedirectURI,
									);
									url.searchParams.set("client_id", c.clientId);
									if (data.state) {
										url.searchParams.set("state", data.state);
									}
								} else if (!data.idToken) {
									url.searchParams.set("client_id", c.clientId);
								}
								return url;
							},
						}
					: {}),
				createAuthorizationURL(data) {
					if (!authorizationUrl) {
						throw APIError.from(
							"BAD_REQUEST",
							GENERIC_OAUTH_ERROR_CODES.INVALID_OAUTH_CONFIGURATION,
						);
					}
					return createAuthorizationURL({
						id: c.providerId,
						options: {
							clientId: c.clientId,
							clientSecret: c.clientSecret,
							redirectURI: c.redirectURI,
						},
						authorizationEndpoint: authorizationUrl,
						state: data.state,
						codeVerifier: (c.pkce ?? true) ? data.codeVerifier : undefined,
						scopes: (() => {
							const merged = [...(data.scopes ?? []), ...(c.scopes ?? [])];
							if (isOidc && !merged.includes("openid")) {
								merged.unshift("openid");
							}
							return merged;
						})(),
						redirectURI: data.redirectURI,
						prompt: c.prompt,
						accessType: c.accessType,
						responseType: c.responseType,
						responseMode: c.responseMode,
						nonce: data.idTokenNonce,
						additionalParams: {
							...(c.authorizationUrlParams ?? {}),
							...(data.additionalParams ?? {}),
						},
						loginHint: data.loginHint,
					});
				},
				async validateAuthorizationCode(data) {
					if (c.getToken) {
						return applyDefaultAccessTokenExpiry(
							await c.getToken(data),
							c.accessTokenExpiresIn,
						);
					}
					if (!tokenUrl) {
						throw APIError.from(
							"BAD_REQUEST",
							GENERIC_OAUTH_ERROR_CODES.TOKEN_URL_NOT_FOUND,
						);
					}
					const tokens = await validateAuthorizationCode({
						headers: c.authorizationHeaders,
						code: data.code,
						codeVerifier: (c.pkce ?? true) ? data.codeVerifier : undefined,
						redirectURI: data.redirectURI,
						options: {
							clientId: c.clientId,
							clientSecret: c.clientSecret,
							redirectURI: c.redirectURI,
						},
						tokenEndpoint: tokenUrl,
						authentication: c.authentication,
						tokenEndpointAuth,
						additionalParams: c.tokenUrlParams,
					});
					return applyDefaultAccessTokenExpiry(tokens, c.accessTokenExpiresIn);
				},
				async getUserInfoFromIdToken(idToken) {
					const claims = readIdTokenClaims(idToken);
					if (!claims || !normalizeOAuthSubject(claims.sub)) return null;
					return resolveUserInfo({ idToken }, claims);
				},
				async getUserInfo(tokens) {
					const { expectedIdTokenNonce, ...oauthTokens } = tokens;
					if (!oauthTokens.idToken) {
						if (signedResponseAlg) {
							ctx.logger.error(
								`Provider "${c.providerId}": idTokenSignedResponseAlg "${signedResponseAlg}" requires an id_token in the token response`,
							);
							return null;
						}
						return resolveUserInfo(oauthTokens);
					}
					if (!callbackIdTokenConfig) {
						const unverifiedClaims =
							readIdTokenClaims(oauthTokens.idToken) ?? undefined;
						return resolveUserInfo(oauthTokens, undefined, unverifiedClaims);
					}

					// Omit `options` so `disableIdTokenSignIn` only gates client-submitted tokens.
					const valid = await verifyProviderIdToken(
						{ id: provider.id, idToken: callbackIdTokenConfig },
						oauthTokens.idToken,
						expectedIdTokenNonce,
					);
					const claims = valid ? readIdTokenClaims(oauthTokens.idToken) : null;
					if (!claims || !normalizeOAuthSubject(claims.sub)) {
						ctx.logger.error(
							hmacKey
								? `Provider "${c.providerId}": id_token failed HMAC verification or expected nonce check`
								: `Provider "${c.providerId}": id_token failed verification against the discovery JWKS or expected nonce`,
						);
						return null;
					}
					return resolveUserInfo(oauthTokens, claims);
				},
				async refreshAccessToken(
					refreshToken: string,
					refreshCtx?: OAuthRefreshContext,
				): Promise<OAuth2Tokens> {
					if (!tokenUrl) {
						throw APIError.from(
							"BAD_REQUEST",
							GENERIC_OAUTH_ERROR_CODES.TOKEN_URL_NOT_FOUND,
						);
					}
					const resolvedRefreshParams =
						typeof c.refreshTokenParams === "function"
							? await c.refreshTokenParams(refreshCtx)
							: c.refreshTokenParams;
					const tokens = await refreshAccessToken({
						refreshToken,
						options: {
							clientId: c.clientId,
							clientSecret: c.clientSecret,
						},
						authentication: c.authentication,
						tokenEndpointAuth,
						tokenEndpoint: tokenUrl,
						extraParams: resolvedRefreshParams,
						headers: c.authorizationHeaders,
					});
					if (tokens.idToken && callbackIdTokenConfig) {
						const valid = await verifyProviderIdToken(
							{ id: provider.id, idToken: callbackIdTokenConfig },
							tokens.idToken,
						);
						const claims = valid ? readIdTokenClaims(tokens.idToken) : null;
						if (!claims || !normalizeOAuthSubject(claims.sub)) {
							ctx.logger.error(
								hmacKey
									? `Provider "${c.providerId}": refreshed id_token failed HMAC verification`
									: `Provider "${c.providerId}": refreshed id_token failed verification against the discovery JWKS`,
							);
							throw new Error("Refreshed id_token failed verification");
						}
					}
					return applyDefaultAccessTokenExpiry(tokens, c.accessTokenExpiresIn);
				},
				disableImplicitSignUp: c.disableImplicitSignUp,
				disableSignUp: c.disableSignUp,
				options: {
					disableSignUp: c.disableSignUp,
					disableIdTokenSignIn: c.disableIdTokenSignIn,
					overrideUserInfoOnSignIn: c.overrideUserInfo,
					requireEmailVerification: c.requireEmailVerification,
				},
			};
			genericProviders.push(provider);
		}
		return genericProviders;
	};

	// Each request runs its own retry: on Workers, a pending fetch started by a request
	// that has ended never settles. The first success installs the provider.
	const retryDiscovery = async (ctx: AuthContext, providerId: string) => {
		const pendingDiscovery = getPendingDiscovery(ctx);
		const pending = pendingDiscovery?.get(providerId);
		if (!pending) return;
		const [provider] = await buildProviders(
			[pending],
			ctx,
			DISCOVERY_RETRY_TIMEOUT_MS,
		);
		if (!provider || !pendingDiscovery?.delete(providerId)) return;
		ctx.socialProviders.unshift(provider);
	};
	// shortcut: account routes that look the provider up from a stored account recover
	// only after a request names it; resolve the account here if that becomes a need.
	const requestedProviderId = (context: {
		body?: { provider?: unknown; providerId?: unknown } | undefined;
		query?: { provider?: unknown } | undefined;
		params?: { id?: unknown } | undefined;
	}) => {
		const id =
			context.body?.provider ??
			context.body?.providerId ??
			context.query?.provider ??
			context.params?.id;
		return typeof id === "string" ? id : undefined;
	};

	return {
		id: "generic-oauth",
		version: PACKAGE_VERSION,
		init: async (ctx: AuthContext) => {
			const genericProviders = await buildProviders(options.config, ctx);
			const built = new Set(genericProviders.map((p) => p.id));
			const genericOAuthPendingDiscovery: PendingDiscovery = new Map(
				options.config
					.filter((c) => !built.has(c.providerId))
					.map((c) => [c.providerId, c]),
			);

			const existingIds = new Set(ctx.socialProviders.map((p) => p.id));
			for (const gp of genericProviders) {
				if (existingIds.has(gp.id)) {
					ctx.logger.warn(
						`Generic OAuth provider "${gp.id}" shadows a built-in social provider with the same ID`,
					);
				}
			}

			return {
				context: {
					socialProviders: genericProviders.concat(ctx.socialProviders),
					genericOAuthPendingDiscovery,
				},
			};
		},
		hooks: {
			before: [
				{
					matcher: (context) =>
						getPendingDiscovery(context.context)?.has(
							requestedProviderId(context) ?? "",
						) === true,
					handler: createAuthMiddleware(async (ctx) => {
						await retryDiscovery(ctx.context, requestedProviderId(ctx) ?? "");
					}),
				},
			],
		},
		options,
		$ERROR_CODES: GENERIC_OAUTH_ERROR_CODES,
	} satisfies BetterAuthPlugin;
};
