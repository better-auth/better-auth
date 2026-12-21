import { BetterAuthError } from "../error";
import type {
	OAuthProvider,
	ProviderOptions,
	TokenEndpointAuth,
} from "../oauth2";
import { createAuthorizationURL, validateAuthorizationCode } from "../oauth2";
import { fetchRefusingRedirects } from "../oauth2/reject-redirects";

export interface VercelProfile {
	sub: string;
	name?: string;
	preferred_username?: string;
	email?: string;
	email_verified?: boolean;
	picture?: string;
}

export interface VercelOptions extends ProviderOptions<VercelProfile> {
	clientId: string;
	/**
	 * Authentication strategy for authorization code exchanges.
	 * Use a custom strategy for Vercel OIDC tokens or `private_key_jwt` for
	 * signed client assertions. When omitted, `clientSecret` is sent in the
	 * request body if configured.
	 */
	tokenEndpointAuth?: TokenEndpointAuth | undefined;
}

export const vercel = (options: VercelOptions) => {
	const authMethod = options.tokenEndpointAuth?.method;
	if (
		options.clientSecret &&
		(authMethod === "private_key_jwt" || authMethod === "none")
	) {
		throw new BetterAuthError(
			`Vercel ${authMethod} token endpoint authentication cannot be combined with clientSecret`,
		);
	}
	if (
		!options.clientSecret &&
		(authMethod === "client_secret_basic" ||
			authMethod === "client_secret_post")
	) {
		throw new BetterAuthError(
			`Vercel ${authMethod} token endpoint authentication requires clientSecret`,
		);
	}

	return {
		id: "vercel",
		name: "Vercel",
		accountSubject: ({ profile }) => profile.sub,
		createAuthorizationURL({
			state,
			scopes,
			codeVerifier,
			redirectURI,
			additionalParams,
		}) {
			if (!codeVerifier) {
				throw new BetterAuthError("codeVerifier is required for Vercel");
			}

			let _scopes: string[] | undefined = undefined;
			if (options.scope !== undefined || scopes !== undefined) {
				_scopes = [];
				if (options.scope) _scopes.push(...options.scope);
				if (scopes) _scopes.push(...scopes);
			}

			return createAuthorizationURL({
				id: "vercel",
				options,
				authorizationEndpoint: "https://vercel.com/oauth/authorize",
				scopes: _scopes,
				state,
				codeVerifier,
				redirectURI,
				additionalParams,
			});
		},
		validateAuthorizationCode: async ({ code, codeVerifier, redirectURI }) => {
			return validateAuthorizationCode({
				code,
				codeVerifier,
				redirectURI,
				options,
				tokenEndpoint:
					options.tokenEndpoint ?? "https://api.vercel.com/login/oauth/token",
				tokenEndpointAuth: options.tokenEndpointAuth,
			});
		},
		async getUserInfo(token) {
			if (options.getUserInfo) {
				return options.getUserInfo(token);
			}

			const { data: profile, error } =
				await fetchRefusingRedirects<VercelProfile>(
					options.userInfoEndpoint ??
						"https://api.vercel.com/login/oauth/userinfo",
					{
						headers: {
							Authorization: `Bearer ${token.accessToken}`,
						},
					},
				);

			if (error || !profile) {
				return null;
			}

			const userMap = await options.mapProfileToUser?.(profile);
			return {
				user: {
					name: profile.name ?? profile.preferred_username ?? "",
					email: profile.email,
					image: profile.picture,
					emailVerified: profile.email_verified ?? false,
					...userMap,
				},
				data: profile,
			};
		},
		options,
	} satisfies OAuthProvider<VercelProfile>;
};
