import type { OAuth2Tokens } from "@better-auth/core/oauth2";
import { betterFetch } from "@better-fetch/fetch";
import type {
	BaseOAuthProviderOptions,
	GenericOAuthConfig,
	GenericOAuthUserInfo,
} from "../index";

export interface HubSpotOptions extends BaseOAuthProviderOptions {
	/**
	 * OAuth scopes to request.
	 * @default ["oauth"]
	 */
	scopes?: string[];
}

/**
 * HubSpot access token introspection response.
 * Based on: https://developers.hubspot.com/docs/api-reference/latest/authentication/manage-oauth-tokens#retrieve-access-token-metadata
 *
 * An unknown or expired token is answered with HTTP 200 and `{ active: false }`.
 * The API may return additional fields, but we only use the fields needed for user identification.
 */
interface HubSpotProfile extends Record<string, any> {
	active: boolean;
	user: string;
	user_id: number;
	hub_domain: string;
	hub_id: number;
	signed_access_token?: {
		userId?: number;
		[key: string]: unknown;
	};
}

/**
 * HubSpot OAuth provider helper
 *
 * @example
 * ```ts
 * import { genericOAuth, hubspot } from "better-auth/plugins/generic-oauth";
 *
 * export const auth = betterAuth({
 *   plugins: [
 *     genericOAuth({
 *       config: [
 *         hubspot({
 *           clientId: process.env.HUBSPOT_CLIENT_ID,
 *           clientSecret: process.env.HUBSPOT_CLIENT_SECRET,
 *           scopes: ["oauth", "contacts"],
 *         }),
 *       ],
 *     }),
 *   ],
 * });
 * ```
 */
export function hubspot(
	options: HubSpotOptions,
): GenericOAuthConfig<"hubspot"> {
	const defaultScopes = ["oauth"];

	const getUserInfo = async (
		tokens: OAuth2Tokens,
	): Promise<GenericOAuthUserInfo | null> => {
		if (!tokens.accessToken) {
			return null;
		}

		const { data: profile, error } = await betterFetch<HubSpotProfile>(
			"https://api.hubapi.com/oauth/2026-09/token/introspect",
			{
				method: "POST",
				headers: {
					"Content-Type": "application/x-www-form-urlencoded",
				},
				body: new URLSearchParams({
					client_id: options.clientId,
					client_secret: options.clientSecret ?? "",
					token: tokens.accessToken,
					token_type_hint: "access_token",
				}).toString(),
				// The body carries the client secret, so never replay it to a redirect target.
				redirect: "manual",
			},
		);

		if (error || !profile?.active) {
			return null;
		}

		// Note: HubSpot's OAuth API only returns the email address in the 'user' field.
		// It does NOT provide a display name or profile picture. This is a known limitation.
		// See: https://community.hubspot.com/t5/APIs-Integrations/Profile-photo-is-not-retrieved-with-User-API/m-p/325521
		const id = profile.user_id ?? profile.signed_access_token?.userId;

		if (!id) {
			return null;
		}

		return {
			id,
			name: profile.user,
			email: profile.user,
			image: undefined,
			emailVerified: false,
		};
	};

	return {
		providerId: "hubspot",
		accountSubject: ({ profile }) => profile.id ?? "",
		authorizationUrl: "https://app.hubspot.com/oauth/authorize",
		tokenUrl: "https://api.hubapi.com/oauth/2026-09/token",
		clientId: options.clientId,
		clientSecret: options.clientSecret,
		tokenEndpointAuth: options.tokenEndpointAuth,
		scopes: options.scopes ?? defaultScopes,
		redirectURI: options.redirectURI,
		endSessionEndpoint: options.endSessionEndpoint,
		postLogoutRedirectURI: options.postLogoutRedirectURI,
		disableProviderLogout: options.disableProviderLogout,
		authentication: "post",
		pkce: options.pkce,
		disableImplicitSignUp: options.disableImplicitSignUp,
		disableSignUp: options.disableSignUp,
		overrideUserInfo: options.overrideUserInfo,
		getUserInfo,
	};
}
