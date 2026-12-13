import { betterFetch } from "@better-fetch/fetch";
import { logger } from "../env";
import type { OAuthProvider, ProviderOptions } from "../oauth2";
import {
	createAuthorizationURL,
	getOAuth2Tokens,
	refreshAccessToken,
} from "../oauth2";
import {
	fetchRefusingRedirects,
	withOAuthTimeout,
} from "../oauth2/reject-redirects";
import { authorizationCodeRequest } from "../oauth2/validate-authorization-code";

export interface GithubProfile {
	login: string;
	id: string;
	node_id: string;
	avatar_url: string;
	gravatar_id: string;
	url: string;
	html_url: string;
	followers_url: string;
	following_url: string;
	gists_url: string;
	starred_url: string;
	subscriptions_url: string;
	organizations_url: string;
	repos_url: string;
	events_url: string;
	received_events_url: string;
	type: string;
	site_admin: boolean;
	name: string;
	company: string;
	blog: string;
	location: string;
	email: string | null;
	hireable: boolean;
	bio: string;
	twitter_username: string;
	public_repos: string;
	public_gists: string;
	followers: string;
	following: string;
	created_at: string;
	updated_at: string;
	private_gists: string;
	total_private_repos: string;
	owned_private_repos: string;
	disk_usage: string;
	collaborators: string;
	two_factor_authentication: boolean;
	plan: {
		name: string;
		space: string;
		private_repos: string;
		collaborators: string;
	};
}

export interface GithubOptions extends ProviderOptions<GithubProfile> {
	clientId: string;
}
export const github = (options: GithubOptions) => {
	const tokenEndpoint = "https://github.com/login/oauth/access_token";
	return {
		id: "github",
		name: "GitHub",
		accountSubject: ({ profile }) => profile.id,
		createAuthorizationURL({
			state,
			scopes,
			loginHint,
			codeVerifier,
			redirectURI,
			additionalParams,
		}) {
			const _scopes = options.disableDefaultScope
				? []
				: ["read:user", "user:email"];
			if (options.scope) _scopes.push(...options.scope);
			if (scopes) _scopes.push(...scopes);
			return createAuthorizationURL({
				id: "github",
				options,
				authorizationEndpoint: "https://github.com/login/oauth/authorize",
				scopes: _scopes,
				state,
				codeVerifier,
				redirectURI,
				loginHint,
				prompt: options.prompt,
				additionalParams,
			});
		},
		validateAuthorizationCode: async ({ code, codeVerifier, redirectURI }) => {
			const { body, headers: requestHeaders } = await authorizationCodeRequest({
				code,
				codeVerifier,
				redirectURI,
				options,
			});

			const { data, error } = await fetchRefusingRedirects<
				| { access_token: string; token_type: string; scope: string }
				| { error: string; error_description?: string; error_uri?: string }
			>(tokenEndpoint, {
				method: "POST",
				body: body,
				headers: requestHeaders,
				...(options.timeout !== undefined ? { timeout: options.timeout } : {}),
			});

			if (error) {
				logger.error("GitHub OAuth token exchange failed:", error);
				return null;
			}

			if ("error" in data) {
				logger.error("GitHub OAuth token exchange failed:", data);
				return null;
			}

			return getOAuth2Tokens(data);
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
						tokenEndpoint,
					});
				},
		async getUserInfo(token) {
			if (options.getUserInfo) {
				return options.getUserInfo(token);
			}
			let profile: GithubProfile | null = null;
			try {
				const { data, error } = await withOAuthTimeout(
					options.timeout,
					undefined,
					(signal) =>
						betterFetch<GithubProfile>("https://api.github.com/user", {
							headers: {
								"User-Agent": "better-auth",
								authorization: `Bearer ${token.accessToken}`,
							},
							signal,
						}),
				);
				if (error || !data) {
					if (error) {
						logger.warn("Failed to fetch GitHub user profile:", error);
					}
					return null;
				}
				profile = data;
			} catch (err) {
				logger.warn("Failed to fetch GitHub user profile:", err);
				return null;
			}
			let emails:
				| {
						email: string;
						primary: boolean;
						verified: boolean;
						visibility: "public" | "private";
				  }[]
				| null = null;
			try {
				const emailsRes = await withOAuthTimeout(
					options.timeout,
					undefined,
					(signal) =>
						betterFetch<
							{
								email: string;
								primary: boolean;
								verified: boolean;
								visibility: "public" | "private";
							}[]
						>("https://api.github.com/user/emails", {
							headers: {
								Authorization: `Bearer ${token.accessToken}`,
								"User-Agent": "better-auth",
							},
							signal,
						}),
				);
				emails = emailsRes.data;
			} catch (err) {
				// /user/emails is optional enrichment; keep profile sign-in working if it times out.
				logger.warn("Failed to fetch GitHub user emails:", err);
			}

			if (!profile.email && emails) {
				profile.email = (emails.find((e) => e.primary) ?? emails[0])
					?.email as string;
			}
			const emailVerified =
				emails?.find((e) => e.email === profile.email)?.verified ?? false;

			const userMap = await options.mapProfileToUser?.(profile);
			return {
				user: {
					name: profile.name || profile.login || "",
					email: profile.email,
					image: profile.avatar_url,
					emailVerified,
					...userMap,
				},
				data: profile,
			};
		},
		options,
	} satisfies OAuthProvider<GithubProfile>;
};
