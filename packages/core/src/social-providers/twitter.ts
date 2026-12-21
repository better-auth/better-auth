import type { OAuthProvider, ProviderOptions } from "../oauth2";
import {
	createAuthorizationURL,
	refreshAccessToken,
	validateAuthorizationCode,
} from "../oauth2";
import { fetchRefusingRedirects } from "../oauth2/reject-redirects";
import { createPlaceholderEmail } from "../utils/email";
import { appendQueryParams } from "../utils/url";

interface TwitterUrlEntity {
	start: number;
	end: number;
	url: string;
	expanded_url?: string | null;
	display_url?: string | null;
	unwound_url?: string | null;
	title?: string | null;
	description?: string | null;
	status?: number | null;
	media_key?: string | null;
	images?:
		| { url?: string | null; width?: number | null; height?: number | null }[]
		| null;
}

export interface TwitterProfile {
	data: {
		/**
		 * Unique identifier of this user. This is returned as a string in order to avoid complications with languages and tools
		 * that cannot handle large integers.
		 */
		id: string;
		/** The friendly name of this user, as shown on their profile. */
		name: string;
		/** The email address of this user. */
		email?: string | undefined;
		/** The Twitter handle (screen name) of this user. */
		username: string;
		/**
		 * The location specified in the user's profile, if the user provided one.
		 * As this is a freeform value, it may not indicate a valid location, but it may be fuzzily evaluated when performing searches with location queries.
		 *
		 * To return this field, add `user.fields=location` in the `/2/users/me` query parameters of a custom `getUserInfo` request.
		 */
		location?: string | undefined;
		/**
		 * This object and its children fields contain details about text that has a special meaning in the user's description.
		 *
		 * To return this field, add `user.fields=entities` in the `/2/users/me` query parameters of a custom `getUserInfo` request.
		 */
		entities?:
			| {
					/** Contains details about the user's profile website. */
					url?: {
						/** Contains details about the user's profile website. */
						urls?: TwitterUrlEntity[] | null;
					} | null;
					/** Contains details about URLs, Hashtags, Cashtags, or mentions located within a user's description. */
					description?: {
						cashtags?: { start: number; end: number; tag: string }[] | null;
						mentions?:
							| {
									start: number;
									end: number;
									username: string;
									id?: string | null;
							  }[]
							| null;
						urls?: TwitterUrlEntity[] | null;
						hashtags?: Array<{
							start: number;
							end: number;
							tag: string;
						}> | null;
					} | null;
			  }
			| undefined;
		/**
		 * Indicate if this user is a verified Twitter user.
		 *
		 * To return this field, add `user.fields=verified` in the `/2/users/me` query parameters of a custom `getUserInfo` request.
		 */
		verified?: boolean | undefined;
		/**
		 * The text of this user's profile description (also known as bio), if the user provided one.
		 *
		 * To return this field, add `user.fields=description` in the `/2/users/me` query parameters of a custom `getUserInfo` request.
		 */
		description?: string | undefined;
		/**
		 * The URL specified in the user's profile, if present.
		 *
		 * To return this field, add `user.fields=url` in the `/2/users/me` query parameters of a custom `getUserInfo` request.
		 */
		url?: string | undefined;
		/** The URL to the profile image for this user, as shown on the user's profile. */
		profile_image_url?: string | undefined;
		protected?: boolean | undefined;
		/**
		 * The identifier of the user's pinned post.
		 */
		pinned_tweet_id?: string | undefined;
		created_at?: string | undefined;
	};
	includes?:
		| {
				tweets?: Array<{
					id: string;
					text: string;
				}>;
		  }
		| undefined;
	[claims: string]: unknown;
}

export interface TwitterOption extends ProviderOptions<TwitterProfile> {
	clientId: string;
}

export const twitter = (options: TwitterOption) => {
	const tokenEndpoint = "https://api.x.com/2/oauth2/token";
	const userInfoEndpoint =
		options.userInfoEndpoint ?? "https://api.x.com/2/users/me";
	return {
		id: "twitter",
		name: "Twitter",
		accountSubject: ({ profile }) => profile.data.id,
		createAuthorizationURL(data) {
			const _scopes = options.disableDefaultScope
				? []
				: ["users.read", "tweet.read", "offline.access", "users.email"];
			if (options.scope) _scopes.push(...options.scope);
			if (data.scopes) _scopes.push(...data.scopes);
			return createAuthorizationURL({
				id: "twitter",
				options,
				authorizationEndpoint: "https://x.com/i/oauth2/authorize",
				scopes: _scopes,
				state: data.state,
				codeVerifier: data.codeVerifier,
				redirectURI: data.redirectURI,
				additionalParams: data.additionalParams,
			});
		},
		validateAuthorizationCode: async ({ code, codeVerifier, redirectURI }) => {
			return validateAuthorizationCode({
				code,
				codeVerifier,
				authentication: "basic",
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
						authentication: "basic",
						tokenEndpoint: options.tokenEndpoint ?? tokenEndpoint,
					});
				},
		async getUserInfo(token) {
			if (options.getUserInfo) {
				return options.getUserInfo(token);
			}
			const { data: profile, error: profileError } =
				await fetchRefusingRedirects<TwitterProfile>(
					appendQueryParams(
						userInfoEndpoint,
						new URLSearchParams({ "user.fields": "profile_image_url" }),
					),
					{
						method: "GET",
						headers: {
							Authorization: `Bearer ${token.accessToken}`,
						},
					},
				);

			if (profileError) {
				return null;
			}

			const { data: emailData, error: emailError } =
				await fetchRefusingRedirects<{
					data: { confirmed_email: string };
				}>(
					appendQueryParams(
						userInfoEndpoint,
						new URLSearchParams({ "user.fields": "confirmed_email" }),
					),
					{
						method: "GET",
						headers: {
							Authorization: `Bearer ${token.accessToken}`,
						},
					},
				);
			let emailVerified = false;
			if (!emailError && emailData?.data?.confirmed_email) {
				profile.data.email = emailData.data.confirmed_email;
				emailVerified = true;
			}
			const userMap = await options.mapProfileToUser?.(profile);
			return {
				user: {
					name: profile.data.name,
					email:
						profile.data.email ||
						createPlaceholderEmail({
							identifier: profile.data.id,
							namespace: "twitter",
						}),
					image: profile.data.profile_image_url,
					emailVerified,
					...userMap,
				},
				data: profile,
			};
		},
		options,
	} satisfies OAuthProvider<TwitterProfile>;
};
