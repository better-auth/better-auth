import type { OAuthTokenTypeHint, ProviderOptions } from "./oauth-provider";
import { fetchRefusingRedirects } from "./reject-redirects";
import type {
	TokenEndpointAuth,
	TokenEndpointSecretAuthentication,
} from "./token-endpoint-auth";
import {
	applyTokenEndpointAuth,
	setCallerTokenRequestHeaders,
} from "./token-endpoint-auth";

interface RevokeTokenInput {
	token: string;
	revocationEndpoint: string;
	tokenTypeHint?: OAuthTokenTypeHint | undefined;
	/**
	 * Client credentials, applied the same way as on the token endpoint. Omit
	 * for providers whose revocation endpoint takes only the token.
	 */
	clientAuth?:
		| {
				options: Partial<ProviderOptions>;
				authentication?: TokenEndpointSecretAuthentication | undefined;
				tokenEndpointAuth?: TokenEndpointAuth | undefined;
				/**
				 * Token endpoint passed to `tokenEndpointAuth`, such as for the
				 * audience of a client assertion. Defaults to `revocationEndpoint`.
				 */
				tokenEndpoint?: string | undefined;
				/** The authorization server's issuer identifier, when known. */
				issuer?: string | undefined;
		  }
		| undefined;
	/** Extra headers to send. `Authorization` is rejected in any letter case. */
	headers?: Record<string, string> | undefined;
	signal?: AbortSignal | undefined;
}

/**
 * Revokes a token at an OAuth 2.0 revocation endpoint. Throws the error
 * response when the provider rejects the request.
 *
 * @see https://datatracker.ietf.org/doc/html/rfc7009
 */
export async function revokeToken({
	token,
	revocationEndpoint,
	tokenTypeHint,
	clientAuth,
	headers: extraHeaders,
	signal,
}: RevokeTokenInput): Promise<void> {
	const body = new URLSearchParams({ token });
	if (tokenTypeHint) {
		body.set("token_type_hint", tokenTypeHint);
	}
	const headers: Record<string, string> = {
		"content-type": "application/x-www-form-urlencoded",
		accept: "application/json",
	};
	setCallerTokenRequestHeaders(headers, extraHeaders);
	if (clientAuth) {
		await applyTokenEndpointAuth({
			body,
			headers,
			options: clientAuth.options,
			tokenEndpoint: clientAuth.tokenEndpoint ?? revocationEndpoint,
			// Revocation has no grant. Client authentication matches a refresh request.
			grantType: "refresh_token",
			endpointType: "revocation",
			issuer: clientAuth.issuer,
			tokenEndpointAuth: clientAuth.tokenEndpointAuth,
			authentication: clientAuth.authentication,
		});
	}

	const { error } = await fetchRefusingRedirects<unknown>(revocationEndpoint, {
		method: "POST",
		body,
		headers,
		signal,
	});
	// RFC 7009 section 2.2: a token that is already invalid needs no revocation. Some
	// providers, such as Google, report it as an error instead of a success.
	if (error && (error as { error?: unknown }).error !== "invalid_token") {
		throw error;
	}
}
