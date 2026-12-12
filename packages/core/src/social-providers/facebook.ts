import { betterFetch } from "@better-fetch/fetch";
import { createRemoteJWKSet, decodeJwt } from "jose";
import { logger } from "../env";
import { BetterAuthError } from "../error";
import type { OAuthProvider, ProviderOptions } from "../oauth2";
import {
	createAuthorizationURL,
	getPrimaryClientId,
	refreshAccessToken,
	validateAuthorizationCode,
} from "../oauth2";
import {
	fetchRefusingRedirects,
	withOAuthTimeout,
} from "../oauth2/reject-redirects";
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
	email: string;
	name: string;
	picture: string;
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
	}>("https://graph.facebook.com/debug_token", {
		query: {
			input_token: accessToken,
			access_token: appAccessToken,
		},
		...(options.timeout !== undefined ? { timeout: options.timeout } : {}),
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
				tokenEndpoint: "https://graph.facebook.com/v24.0/oauth/access_token",
			});
		},
		idToken: {
			// https://developers.facebook.com/docs/facebook-login/limited-login/token/#jwks
			jwks: createRemoteJWKSet(
				new URL("https://limited.facebook.com/.well-known/oauth/openid/jwks/"),
			),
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
							timeout: options.timeout,
						},
						tokenEndpoint:
							"https://graph.facebook.com/v24.0/oauth/access_token",
					});
				},
		async getUserInfo(token) {
			const { accessToken, idToken } = token;
			const isJwt = idToken && idToken.split(".").length === 3;
			const graphCredentials = new Set([
				accessToken,
				isJwt ? undefined : idToken,
			]);
			let subject: string | undefined;
			for (const credential of graphCredentials) {
				if (!credential) continue;
				const userId = await verifyFacebookAccessToken(credential, options);
				if (!userId || (subject !== undefined && subject !== userId)) {
					return null;
				}
				subject = userId;
			}

			// Limited Login JWTs use the ID-token verifier. Graph only inspects access tokens.
			const jwtProfile = isJwt
				? (decodeJwt(idToken) as FacebookLimitedLoginProfile)
				: undefined;
			if (jwtProfile) {
				if (
					typeof jwtProfile.sub !== "string" ||
					!jwtProfile.sub ||
					(subject !== undefined && jwtProfile.sub !== subject)
				) {
					return null;
				}
				subject = jwtProfile.sub;
			}

			if (options.getUserInfo) {
				const result = await options.getUserInfo(token);
				if (result && subject !== undefined) {
					const profile = result.data;
					if (
						!profile ||
						("sub" in profile
							? profile.sub !== subject
							: profile.id !== subject) ||
						("id" in profile && profile.id !== subject)
					) {
						return null;
					}
				}
				return result;
			}

			if (jwtProfile) {
				const profile = jwtProfile;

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

			if (!accessToken) {
				return null;
			}

			const fields = [
				"id",
				"name",
				"email",
				"picture",
				...(options?.fields || []),
			];
			let profile: FacebookGraphProfile | null = null;
			try {
				const { data, error } = await withOAuthTimeout(
					options?.timeout,
					undefined,
					(signal) =>
						betterFetch<FacebookGraphProfile>(
							"https://graph.facebook.com/me?fields=" + fields.join(","),
							{
								auth: {
									type: "Bearer",
									token: accessToken,
								},
								signal,
							},
						),
				);
				if (error || !data) {
					return null;
				}
				profile = data;
			} catch {
				return null;
			}
			// Bind the validated token to the profile it returned.
			if (profile.id !== subject) {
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
