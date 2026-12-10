import { betterFetch } from "@better-fetch/fetch";
import { decodeJwt } from "jose";
import { logger } from "../env";
import { BetterAuthError } from "../error";
import type { OAuthProvider, ProviderOptions } from "../oauth2";
import {
	createAuthorizationURL,
	getPrimaryClientId,
	parseStringBoolean,
	refreshAccessToken,
	validateAuthorizationCode,
} from "../oauth2";
import { createJwksCache, remoteJwks } from "../oauth2/jwks";
import { verifyIdToken } from "../oauth2/verify-id-token";

/**
 * Profile data from a Cognito ID token or userinfo response.
 */
export interface CognitoProfile {
	sub: string;
	email?: string | undefined;
	email_verified?: boolean | "true" | "false" | undefined;
	name?: string | undefined;
	given_name?: string | undefined;
	family_name?: string | undefined;
	picture?: string | undefined;
	username?: string | undefined;
	"cognito:username"?: string;
	locale?: string | undefined;
	phone_number?: string | undefined;
	phone_number_verified?: boolean | "true" | "false" | undefined;
	aud?: string | undefined;
	iss?: string | undefined;
	exp?: number | undefined;
	iat?: number | undefined;
	// Custom attributes from Cognito can be added here
	[key: string]: unknown;
}

export interface CognitoOptions extends ProviderOptions<CognitoProfile> {
	clientId: string | string[];
	/**
	 * The Cognito domain (e.g., "your-app.auth.us-east-1.amazoncognito.com")
	 */
	domain: string;
	/**
	 * AWS region where User Pool is hosted (e.g., "us-east-1")
	 */
	region: string;
	userPoolId: string;
	requireClientSecret?: boolean | undefined;
	/**
	 * Skip the Cognito hosted-UI identity-provider picker by preselecting an
	 * IdP (maps to the `identity_provider` query parameter on the authorize
	 * request). Accepts `"COGNITO"`, a SAML/OIDC provider name configured on
	 * the User Pool, or one of the social providers (`"Google"`, `"Facebook"`,
	 * `"LoginWithAmazon"`, `"SignInWithApple"`).
	 *
	 * Per-request overrides via `signIn.social({ additionalParams: { identity_provider } })`
	 * take precedence over this value.
	 *
	 * @see https://docs.aws.amazon.com/cognito/latest/developerguide/authorization-endpoint.html
	 */
	identityProvider?: string | undefined;
}

export const cognito = (options: CognitoOptions) => {
	if (!options.domain || !options.region || !options.userPoolId) {
		logger.error(
			"Domain, region and userPoolId are required for Amazon Cognito. Make sure to provide them in the options.",
		);
		throw new BetterAuthError("DOMAIN_AND_REGION_REQUIRED");
	}

	const originalIssuer = `https://cognito-idp.${options.region}.amazonaws.com/${options.userPoolId}`;
	const updatedIssuer = `https://issuer-cognito-idp.${options.region}.amazonaws.com/${options.userPoolId}`;
	const cleanDomain = options.domain.replace(/^https?:\/\//, "");
	const authorizationEndpoint = `https://${cleanDomain}/oauth2/authorize`;
	const tokenEndpoint = `https://${cleanDomain}/oauth2/token`;
	const userInfoEndpoint =
		options.userInfoEndpoint ?? `https://${cleanDomain}/oauth2/userinfo`;

	const jwksCache = createJwksCache({ maxEntries: 2 });
	const originalJwks = remoteJwks(jwksCache, {
		url: options.jwksEndpoint ?? `${originalIssuer}/.well-known/jwks.json`,
	});
	const updatedJwks = options.jwksEndpoint
		? originalJwks
		: remoteJwks(jwksCache, {
				url: `${updatedIssuer}/.well-known/jwks.json`,
			});
	const selectJwks = (token: string) =>
		decodeJwt(token).iss === updatedIssuer ? updatedJwks : originalJwks;
	const idTokenBase = {
		jwks: originalJwks,
		issuer: [originalIssuer, updatedIssuer],
		audience: options.clientId,
		algorithms: ["RS256"],
		maxTokenAge: "1h",
	};

	return {
		id: "cognito",
		name: "Cognito",
		accountSubject: ({ profile }) => profile.sub,
		async createAuthorizationURL({
			state,
			scopes,
			codeVerifier,
			redirectURI,
			additionalParams,
		}) {
			if (!getPrimaryClientId(options.clientId)) {
				logger.error(
					"ClientId is required for Amazon Cognito. Make sure to provide them in the options.",
				);
				throw new BetterAuthError("CLIENT_ID_AND_SECRET_REQUIRED");
			}

			if (options.requireClientSecret && !options.clientSecret) {
				logger.error(
					"Client Secret is required when requireClientSecret is true. Make sure to provide it in the options.",
				);
				throw new BetterAuthError("CLIENT_SECRET_REQUIRED");
			}
			const _scopes = options.disableDefaultScope
				? []
				: ["openid", "profile", "email"];
			if (options.scope) _scopes.push(...options.scope);
			if (scopes) _scopes.push(...scopes);

			const url = await createAuthorizationURL({
				id: "cognito",
				options: {
					...options,
				},
				authorizationEndpoint,
				scopes: _scopes,
				state,
				codeVerifier,
				redirectURI,
				prompt: options.prompt,
				additionalParams: {
					...(options.identityProvider
						? { identity_provider: options.identityProvider }
						: {}),
					...(additionalParams ?? {}),
				},
			});
			// AWS Cognito requires scopes to be encoded with %20 instead of +
			// URLSearchParams encodes spaces as + by default, so we need to fix this
			const scopeValue = url.searchParams.get("scope");
			if (scopeValue) {
				url.searchParams.delete("scope");
				const encodedScope = encodeURIComponent(scopeValue);
				// Manually append the scope with proper encoding to the URL
				const urlString = url.toString();
				const separator = urlString.includes("?") ? "&" : "?";
				return new URL(`${urlString}${separator}scope=${encodedScope}`);
			}
			return url;
		},

		validateAuthorizationCode: async ({ code, codeVerifier, redirectURI }) => {
			return validateAuthorizationCode({
				code,
				codeVerifier,
				redirectURI,
				options,
				tokenEndpoint: options.tokenEndpoint ?? tokenEndpoint,
			});
		},

		refreshAccessToken: options.refreshAccessToken
			? options.refreshAccessToken
			: async (refreshToken) => {
					return refreshAccessToken({
						refreshToken,
						options: {
							clientId: options.clientId,
							clientKey: options.clientKey,
							clientSecret: options.clientSecret,
						},
						tokenEndpoint: options.tokenEndpoint ?? tokenEndpoint,
					});
				},

		idToken: options.jwksEndpoint
			? idTokenBase
			: {
					...idTokenBase,
					async verify(token: string, nonce?: string) {
						await verifyIdToken(
							token,
							{ ...idTokenBase, jwks: selectJwks(token) },
							nonce,
						);
						return true;
					},
				},

		async getUserInfo(token) {
			if (options.getUserInfo) {
				return options.getUserInfo(token);
			}

			if (token.idToken) {
				try {
					const profile = decodeJwt<CognitoProfile>(token.idToken);
					if (!profile) {
						return null;
					}
					const name =
						profile.name ||
						profile.given_name ||
						profile.username ||
						profile["cognito:username"] ||
						"";
					const enrichedProfile = {
						...profile,
						name,
					};
					const userMap = await options.mapProfileToUser?.(enrichedProfile);

					return {
						user: {
							name: enrichedProfile.name,
							email: profile.email,
							image: profile.picture,
							emailVerified:
								profile.email_verified === true ||
								profile.email_verified === "true",
							...userMap,
						},
						data: enrichedProfile,
					};
				} catch (error) {
					logger.error("Failed to decode ID token:", error);
				}
			}

			if (token.accessToken) {
				try {
					const { data: userInfo } = await betterFetch<CognitoProfile>(
						userInfoEndpoint,
						{
							headers: {
								Authorization: `Bearer ${token.accessToken}`,
							},
						},
					);

					if (userInfo) {
						const userMap = await options.mapProfileToUser?.(userInfo);
						return {
							user: {
								name:
									userInfo.name ||
									userInfo.given_name ||
									userInfo.username ||
									"",
								email: userInfo.email,
								image: userInfo.picture,
								// The user info endpoint returns `email_verified` as a string.
								emailVerified:
									parseStringBoolean(userInfo.email_verified) ?? false,
								...userMap,
							},
							data: userInfo,
						};
					}
				} catch (error) {
					logger.error("Failed to fetch user info from Cognito:", error);
				}
			}

			return null;
		},

		options,
	} satisfies OAuthProvider<CognitoProfile>;
};

export const getCognitoPublicKey = async (
	kid: string,
	region: string,
	userPoolId: string,
	issuer = `https://cognito-idp.${region}.amazonaws.com/${userPoolId}`,
	jwksEndpoint?: string,
) => {
	const COGNITO_JWKS_URI = jwksEndpoint ?? `${issuer}/.well-known/jwks.json`;
	const getKey = remoteJwks(createJwksCache({ maxEntries: 1 }), {
		url: COGNITO_JWKS_URI,
	});
	try {
		return await getKey({ alg: "RS256", kid }, { payload: "", signature: "" });
	} catch (error) {
		logger.error("Failed to fetch Cognito public key:", error);
		throw error;
	}
};
