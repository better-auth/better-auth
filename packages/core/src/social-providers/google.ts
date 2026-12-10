import type { JWTPayload } from "jose";
import { decodeJwt } from "jose";
import { logger } from "../env";
import { BetterAuthError } from "../error";
import type { OAuthProvider, ProviderOptions } from "../oauth2";
import {
	createAuthorizationURL,
	getPrimaryClientId,
	refreshAccessToken,
	validateAuthorizationCode,
} from "../oauth2";
import { createJwksCache, remoteJwks } from "../oauth2/jwks";
import {
	GOOGLE_ID_TOKEN_ALGORITHM,
	GOOGLE_ID_TOKEN_ALGORITHMS,
	GOOGLE_ID_TOKEN_MAX_AGE,
	GOOGLE_JWKS_URL,
	verifyGoogleIdTokenWithCache,
} from "./google-verify";

/**
 * Claims from a Google ID token.
 */
export interface GoogleProfile {
	aud: string;
	azp?: string | undefined;
	email?: string | undefined;
	email_verified?: boolean | undefined;
	exp: number;
	/**
	 * The family name of the user, or last name in most
	 * Western languages.
	 */
	family_name?: string | undefined;
	/**
	 * The given name of the user, or first name in most
	 * Western languages.
	 */
	given_name?: string | undefined;
	hd?: string | undefined;
	iat: number;
	iss: string;
	jti?: string | undefined;
	locale?: string | undefined;
	name?: string | undefined;
	nbf?: number | undefined;
	picture?: string | undefined;
	sub: string;
}

export interface GoogleOptions extends ProviderOptions<GoogleProfile> {
	clientId: string | string[];
	/**
	 * The access type to use for the authorization code request
	 */
	accessType?: ("offline" | "online") | undefined;
	/**
	 * The display mode to use for the authorization code request
	 */
	display?: ("page" | "popup" | "touch" | "wap") | undefined;
	/**
	 * The hosted domain (Google Workspace) the user must belong to.
	 *
	 * This is sent to Google as the `hd` authorization hint and, when set, is
	 * also enforced against the `hd` claim of the returned id token/profile.
	 * Set `hd: "*"` to require any Workspace hosted-domain claim. Sign-in is
	 * rejected when the claim is missing or does not satisfy this restriction.
	 */
	hd?: string | undefined;
	/**
	 * Whether to send `include_granted_scopes=true` to Google's authorization
	 * endpoint, which lets new access tokens cover scopes from prior grants
	 * in addition to the ones requested for this flow. Set to `false` when
	 * each OAuth flow should request only its own scopes.
	 *
	 * Defaults to `true`.
	 *
	 * @see https://developers.google.com/identity/protocols/oauth2/web-server#incrementalAuth
	 */
	includeGrantedScopes?: boolean | undefined;
}

export interface VerifyGoogleIdTokenOptions {
	token: string;
	audience: string | string[];
	nonce?: string | undefined;
	/** Overrides the URL of the key set that verifies the token. */
	jwksEndpoint?: string | undefined;
}

/**
 * Verifies a Google ID token against Google's issuer, audience, signature,
 * expiry, and maximum token age.
 */
export const verifyGoogleIdToken = async (
	options: VerifyGoogleIdTokenOptions,
): Promise<JWTPayload | null> => verifyGoogleIdTokenWithCache(options);

/**
 * Checks whether Google's verified `hd` claim satisfies the configured hosted
 * domain restriction. `hd: "*"` accepts any Google Workspace hosted domain.
 */
export const isGoogleHostedDomainAllowed = (
	configuredHostedDomain: string | undefined,
	tokenHostedDomain: unknown,
) => {
	if (!configuredHostedDomain) return true;
	if (typeof tokenHostedDomain !== "string" || !tokenHostedDomain) {
		return false;
	}
	if (configuredHostedDomain === "*") return true;
	return tokenHostedDomain === configuredHostedDomain;
};

export const google = (options: GoogleOptions) => {
	const jwksCache = createJwksCache({ maxEntries: 1 });
	const jwks = remoteJwks(jwksCache, {
		url: options.jwksEndpoint ?? GOOGLE_JWKS_URL,
	});
	const verifyClaims = options.hd
		? (claims: Record<string, unknown>) =>
				isGoogleHostedDomainAllowed(options.hd, claims.hd)
		: undefined;
	return {
		id: "google",
		name: "Google",
		accountSubject: ({ profile }) => profile.sub,
		async createAuthorizationURL({
			state,
			scopes,
			codeVerifier,
			redirectURI,
			loginHint,
			display,
			additionalParams,
		}) {
			if (!getPrimaryClientId(options.clientId) || !options.clientSecret) {
				logger.error(
					"Client Id and Client Secret is required for Google. Make sure to provide them in the options.",
				);
				throw new BetterAuthError("CLIENT_ID_AND_SECRET_REQUIRED");
			}
			if (!codeVerifier) {
				throw new BetterAuthError("codeVerifier is required for Google");
			}
			const _scopes = options.disableDefaultScope
				? []
				: ["email", "profile", "openid"];
			if (options.scope) _scopes.push(...options.scope);
			if (scopes) _scopes.push(...scopes);
			const url = await createAuthorizationURL({
				id: "google",
				options,
				authorizationEndpoint: "https://accounts.google.com/o/oauth2/v2/auth",
				scopes: _scopes,
				state,
				codeVerifier,
				redirectURI,
				prompt: options.prompt,
				accessType: options.accessType,
				display: display || options.display,
				loginHint,
				hd: options.hd,
				additionalParams: {
					...(options.includeGrantedScopes === false
						? {}
						: { include_granted_scopes: "true" }),
					...(additionalParams ?? {}),
				},
			});
			return url;
		},
		validateAuthorizationCode: async ({ code, codeVerifier, redirectURI }) => {
			return validateAuthorizationCode({
				code,
				codeVerifier,
				redirectURI,
				options,
				tokenEndpoint:
					options.tokenEndpoint ?? "https://oauth2.googleapis.com/token",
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
						tokenEndpoint:
							options.tokenEndpoint ?? "https://oauth2.googleapis.com/token",
					});
				},
		idToken: {
			// https://developers.google.com/identity/sign-in/web/backend-auth#verify-the-integrity-of-the-id-token
			jwks,
			issuer: ["https://accounts.google.com", "accounts.google.com"],
			audience: options.clientId,
			algorithms: GOOGLE_ID_TOKEN_ALGORITHMS,
			maxTokenAge: GOOGLE_ID_TOKEN_MAX_AGE,
			// Google's `hd` authorization parameter is only a UI hint and can be
			// removed or changed by the user. When a hosted domain is configured,
			// the `hd` claim in the verified id token is the authoritative value
			// and must satisfy the configured restriction.
			verifyClaims,
		},
		async getUserInfo(token) {
			if (options.getUserInfo) {
				return options.getUserInfo(token);
			}
			if (!token.idToken) {
				return null;
			}
			const user = decodeJwt(token.idToken) as GoogleProfile;
			// Enforce the configured hosted domain on the callback profile path.
			// The authorization-time `hd` value is only a UI hint; the verified
			// token/profile claim is the authoritative Workspace signal.
			if (!isGoogleHostedDomainAllowed(options.hd, user.hd)) {
				logger.error(
					`Google sign-in rejected: id token hosted domain (hd) "${
						user.hd ?? "<missing>"
					}" does not satisfy the configured "hd" option "${options.hd}".`,
				);
				return null;
			}
			const userMap = await options.mapProfileToUser?.(user);
			return {
				user: {
					name: user.name,
					email: user.email,
					image: user.picture,
					emailVerified: user.email_verified ?? false,
					...userMap,
				},
				data: user,
			};
		},
		options,
	} satisfies OAuthProvider<GoogleProfile>;
};

export const getGooglePublicKey = async (
	kid: string,
	jwksEndpoint?: string,
) => {
	const getKey = remoteJwks(createJwksCache({ maxEntries: 1 }), {
		url: jwksEndpoint ?? GOOGLE_JWKS_URL,
	});
	return getKey(
		{ alg: GOOGLE_ID_TOKEN_ALGORITHM, kid },
		{ payload: "", signature: "" },
	);
};
