import { betterFetch } from "@better-fetch/fetch";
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
import { fetchRefusingRedirects } from "../oauth2/reject-redirects";
import { appendQueryParams } from "../utils/url";
export interface FacebookGraphProfile {
	id: string;
	name: string;
	email?: string;
	email_verified?: boolean;
	picture: {
		data: {
			height: number;
			is_silhouette: boolean;
			url: string;
			width: number;
		};
	};
}

export interface FacebookLimitedLoginProfile {
	sub: string;
	email?: string;
	name?: string;
	picture?: string;
}

export type FacebookProfile =
	| FacebookGraphProfile
	| FacebookLimitedLoginProfile;

interface FacebookDebugTokenData {
	app_id?: string;
	is_valid?: boolean;
	user_id?: string;
}

/**
 * `debug_token` sits next to the Graph `/me` endpoint, so a `userInfoEndpoint`
 * override moves it too.
 */
function debugTokenEndpoint(options: FacebookOptions) {
	if (!options.userInfoEndpoint) {
		return "https://graph.facebook.com/debug_token";
	}
	const base = new URL(options.userInfoEndpoint);
	// A trailing slash would otherwise resolve `debug_token` as a child of `/me/`.
	base.pathname = base.pathname.replace(/\/+$/, "");
	return new URL("debug_token", base).href;
}

/**
 * Validate an opaque Facebook access token against the configured app.
 *
 * Facebook access tokens are not audience-bound at the Graph `/me` endpoint: a
 * token minted for any Facebook app returns that app's profile. Without this
 * check, a token issued to an unrelated app could be presented to this
 * app's direct sign-in path and accepted as proof of identity. We call the
 * `debug_token` endpoint and require the token to be valid, bound to one of the
 * configured client ids, and tied to a user.
 *
 * @see https://developers.facebook.com/docs/facebook-login/guides/access-tokens/debugging
 *
 * @returns the inspected token's `user_id` when the token is valid and bound to
 * the configured app, otherwise `null`.
 */
async function verifyFacebookAccessToken(
	accessToken: string,
	options: FacebookOptions,
): Promise<string | null> {
	const primaryClientId = getPrimaryClientId(options.clientId);
	if (!primaryClientId || !options.clientSecret) {
		return null;
	}
	const clientIds = Array.isArray(options.clientId)
		? options.clientId
		: [options.clientId];
	const appAccessToken = `${primaryClientId}|${options.clientSecret}`;
	const { data, error } = await fetchRefusingRedirects<{
		data?: FacebookDebugTokenData;
	}>(debugTokenEndpoint(options), {
		query: {
			input_token: accessToken,
			access_token: appAccessToken,
		},
	});
	if (error || !data?.data) {
		return null;
	}
	const { is_valid, app_id, user_id } = data.data;
	if (is_valid !== true || !app_id || !clientIds.includes(app_id) || !user_id) {
		return null;
	}
	return user_id;
}

export interface FacebookOptions extends ProviderOptions<FacebookProfile> {
	clientId: string | string[];
	/**
	 * Extend list of fields to retrieve from the Facebook user profile.
	 *
	 * @default ["id", "name", "email", "picture"]
	 */
	fields?: string[] | undefined;

	/**
	 * The config id to use when undergoing oauth
	 */
	configId?: string | undefined;
}

export const facebook = (options: FacebookOptions) => {
	const userInfoEndpoint =
		options.userInfoEndpoint ?? "https://graph.facebook.com/me";
	const jwksCache = createJwksCache({ maxEntries: 1 });
	const jwks = remoteJwks(jwksCache, {
		url:
			options.jwksEndpoint ??
			"https://limited.facebook.com/.well-known/oauth/openid/jwks/",
	});
	return {
		id: "facebook",
		name: "Facebook",
		accountSubject: ({ profile }) =>
			"sub" in profile ? profile.sub : profile.id,
		async createAuthorizationURL({
			state,
			scopes,
			redirectURI,
			loginHint,
			additionalParams,
		}) {
			if (!getPrimaryClientId(options.clientId) || !options.clientSecret) {
				logger.error(
					"Client ID and client secret are required for Facebook. Make sure to provide them in the options.",
				);
				throw new BetterAuthError("CLIENT_ID_AND_SECRET_REQUIRED");
			}
			const _scopes = options.disableDefaultScope
				? []
				: ["email", "public_profile"];
			if (options.scope) _scopes.push(...options.scope);
			if (scopes) _scopes.push(...scopes);
			return await createAuthorizationURL({
				id: "facebook",
				options,
				authorizationEndpoint: "https://www.facebook.com/v24.0/dialog/oauth",
				scopes: _scopes,
				state,
				redirectURI,
				loginHint,
				additionalParams: {
					...(options.configId ? { config_id: options.configId } : {}),
					...(additionalParams ?? {}),
				},
			});
		},
		validateAuthorizationCode: async ({ code, redirectURI }) => {
			return validateAuthorizationCode({
				code,
				redirectURI,
				options,
				tokenEndpoint:
					options.tokenEndpoint ??
					"https://graph.facebook.com/v24.0/oauth/access_token",
			});
		},
		idToken: {
			// https://developers.facebook.com/docs/facebook-login/limited-login/token/#jwks
			jwks,
			issuer: "https://www.facebook.com",
			audience: options.clientId,
			algorithms: ["RS256"],
			// Facebook also accepts an opaque Graph access token on the client sign-in path;
			// identity is then resolved by getUserInfo via the Graph API, which validates it.
			allowOpaqueToken: true,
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
							options.tokenEndpoint ??
							"https://graph.facebook.com/v24.0/oauth/access_token",
					});
				},
		async getUserInfo(token) {
			if (options.getUserInfo) {
				// On the client sign-in path the access token, or an opaque `idToken`, reaches
				// here unverified, so bind it to this app before a custom getUserInfo resolves
				// identity from it.
				const isOpaqueIdToken =
					!!token.idToken && token.idToken.split(".").length !== 3;
				const clientToken =
					token.accessToken || (isOpaqueIdToken ? token.idToken : undefined);
				if (
					clientToken &&
					!(await verifyFacebookAccessToken(clientToken, options))
				) {
					return null;
				}
				return options.getUserInfo(token);
			}

			if (token.idToken && token.idToken.split(".").length === 3) {
				const profile = decodeJwt(token.idToken) as FacebookLimitedLoginProfile;

				// https://developers.facebook.com/docs/facebook-login/limited-login/permissions
				// Facebook ID token does not include email_verified claim.
				// We default to false for security consistency.
				const userMap = await options.mapProfileToUser?.(profile);

				return {
					user: {
						name: profile.name,
						email: profile.email,
						image: profile.picture,
						emailVerified: false,
						...userMap,
					},
					data: profile,
				};
			}

			// The profile is fetched with `accessToken`, which is the credential
			// that actually proves identity here. It is a separate request field
			// from the `idToken` checked by the shared id_token verifier via the
			// declarative `idToken` config. Since an opaque token is not app-bound
			// at `/me`, validate this exact token against the configured app
			// before trusting the profile it returns.
			const accessToken = token.accessToken;
			if (!accessToken) {
				return null;
			}
			const tokenUserId = await verifyFacebookAccessToken(accessToken, options);
			if (!tokenUserId) {
				return null;
			}

			const fields = [
				"id",
				"name",
				"email",
				"picture",
				...(options?.fields || []),
			];
			const { data: profile, error } = await betterFetch<FacebookGraphProfile>(
				appendQueryParams(
					userInfoEndpoint,
					new URLSearchParams({ fields: fields.join(",") }),
				),
				{
					auth: {
						type: "Bearer",
						token: accessToken,
					},
				},
			);
			if (error) {
				return null;
			}
			// Bind the validated token to the profile it returned.
			if (profile.id !== tokenUserId) {
				return null;
			}
			const userMap = await options.mapProfileToUser?.(profile);
			return {
				user: {
					name: profile.name,
					email: profile.email,
					image: profile.picture.data.url,
					emailVerified: profile.email_verified ?? false,
					...userMap,
				},
				data: profile,
			};
		},
		options,
	} satisfies OAuthProvider<FacebookProfile>;
};
