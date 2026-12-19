import { BetterAuthError } from "@better-auth/core/error";
import type { OAuthProviderExtension } from "@better-auth/oauth-provider";
import { extendOAuthProvider } from "@better-auth/oauth-provider";
import type { BetterAuthPlugin } from "better-auth";
import {
	XAA_ID_JAG_GRANT_PROFILE,
	XAA_ID_JAG_TOKEN_TYPE,
	XAA_JWT_BEARER_GRANT_TYPE,
	XAA_JWT_DPOP_GRANT_TYPE,
	XAA_TOKEN_EXCHANGE_GRANT_TYPE,
} from "./constants";
import { createIdpTokenExchangeHandler } from "./idp";
import { createResourceServerGrantHandler } from "./resource-server";
import type { XaaOptions } from "./types";
import { PACKAGE_VERSION } from "./version";

declare module "@better-auth/core" {
	interface BetterAuthPluginRegistry<AuthOptions, Options> {
		xaa: {
			creator: typeof xaa;
		};
	}
}

/**
 * Builds an {@link OAuthProviderExtension} implementing Cross-App Access
 * (XAA / Identity Assertion JWT Authorization Grant, ID-JAG).
 *
 * Users who prefer explicit composition can pass the returned extension to
 * `oauthProvider({ extensions: [createXaaOAuthExtension(options)] })`; most
 * users should install the {@link xaa} plugin instead.
 *
 * @see https://datatracker.ietf.org/doc/html/draft-ietf-oauth-identity-assertion-authz-grant-06
 */
export function createXaaOAuthExtension(
	options: XaaOptions,
): OAuthProviderExtension {
	if (!options.idp && !options.resourceServer) {
		throw new BetterAuthError(
			"xaa plugin requires at least one of `idp` or `resourceServer` options.",
		);
	}

	if (
		options.idp?.signingAlgorithmsSupported &&
		!options.idp.signingAlgorithmsSupported.includes("RS256")
	) {
		throw new BetterAuthError(
			'xaa `idp.signingAlgorithmsSupported` must include "RS256" (draft-ietf-oauth-identity-assertion-authz-grant §7.1).',
		);
	}

	if (
		options.idp?.signingAlgorithm &&
		options.idp?.signingAlgorithmsSupported &&
		!options.idp.signingAlgorithmsSupported.includes(
			options.idp.signingAlgorithm,
		)
	) {
		throw new BetterAuthError(
			`xaa \`idp.signingAlgorithm\` ("${options.idp.signingAlgorithm}") must be included in \`idp.signingAlgorithmsSupported\`.`,
		);
	}

	const grants: NonNullable<OAuthProviderExtension["grants"]> = {};

	if (options.idp) {
		grants[XAA_TOKEN_EXCHANGE_GRANT_TYPE] = createIdpTokenExchangeHandler(
			options.idp,
		);
	}

	if (options.resourceServer) {
		const rsHandler = createResourceServerGrantHandler(options.resourceServer);
		grants[XAA_JWT_BEARER_GRANT_TYPE] = rsHandler;
		if (options.resourceServer.enableDpopGrant !== false) {
			grants[XAA_JWT_DPOP_GRANT_TYPE] = rsHandler;
		}
	}

	return {
		grants,
		metadata: () => {
			const fields: Record<string, unknown> = {};
			// §7.1: IdP Authorization Server metadata.
			if (options.idp) {
				fields.identity_chaining_requested_token_types_supported = [
					XAA_ID_JAG_TOKEN_TYPE,
				];
				if (options.idp.signingAlgorithmsSupported) {
					fields.id_jag_signing_alg_values_supported = [
						...options.idp.signingAlgorithmsSupported,
					];
				}
			}
			// §7.2 & §9.7: Resource Authorization Server metadata (never discloses
			// trusted issuer allowlists).
			if (options.resourceServer) {
				fields.authorization_grant_profiles_supported = [
					XAA_ID_JAG_GRANT_PROFILE,
				];
			}
			return fields;
		},
	} satisfies OAuthProviderExtension;
}

/**
 * Cross-App Access (XAA / ID-JAG) plugin for Better Auth.
 *
 * Extends `@better-auth/oauth-provider` with the Identity Assertion JWT
 * Authorization Grant (ID-JAG) profile:
 *
 * - **`idp` mode**: Issues signed `oauth-id-jag+jwt` grants via RFC 8693 Token
 *   Exchange (`urn:ietf:params:oauth:grant-type:token-exchange`), supporting
 *   OIDC ID Tokens, optional Refresh Tokens, DPoP / mTLS sender-constraining,
 *   RFC 8707 resources, RFC 9396 RAR `authorization_details`, and step-up auth.
 * - **`resourceServer` mode**: Consumes ID-JAG assertions via RFC 7523 JWT
 *   Bearer (`urn:ietf:params:oauth:grant-type:jwt-bearer`) and JWT-DPoP
 *   (`urn:ietf:params:oauth:grant-type:jwt-dpop`) grants, enforcing strict
 *   issuer trust, single-audience binding, client continuity, proof of
 *   possession, replay protection, SAML NameID `sub_id`, and local policy.
 *
 * @see https://datatracker.ietf.org/doc/html/draft-ietf-oauth-identity-assertion-authz-grant-06
 */
export const xaa = (options: XaaOptions) => {
	const extension = createXaaOAuthExtension(options);

	return {
		id: "xaa",
		version: PACKAGE_VERSION,
		init(ctx) {
			extendOAuthProvider(ctx, extension);
		},
	} satisfies BetterAuthPlugin;
};

export {
	DEFAULT_CLOCK_TOLERANCE,
	DEFAULT_ID_JAG_ALGORITHMS,
	DEFAULT_ID_JAG_EXPIRES_IN,
	DEFAULT_ID_JAG_MAX_LIFETIME,
	SAML_TRANSIENT_NAMEID_FORMAT,
	XAA_ID_JAG_GRANT_PROFILE,
	XAA_ID_JAG_JWT_TYP,
	XAA_ID_JAG_TOKEN_TYPE,
	XAA_ID_TOKEN_TYPE,
	XAA_JWT_BEARER_GRANT_TYPE,
	XAA_JWT_DPOP_GRANT_TYPE,
	XAA_REFRESH_TOKEN_TYPE,
	XAA_SAML_NAMEID_FORMAT,
	XAA_SAML2_TOKEN_TYPE,
	XAA_TOKEN_EXCHANGE_GRANT_TYPE,
} from "./constants";
export type {
	XaaAccessTokenIssuedEvent,
	XaaAuthorizationDetail,
	XaaFetch,
	XaaIdJagClaims,
	XaaIdJagIssuedEvent,
	XaaIdpAudienceConfig,
	XaaIdpAuthorizeInput,
	XaaIdpAuthorizeResult,
	XaaIdpOptions,
	XaaOptions,
	XaaResourceServerAuthorizeInput,
	XaaResourceServerAuthorizeResult,
	XaaResourceServerOptions,
	XaaSamlNameIdSubjectIdentifier,
	XaaSubjectIdentifier,
	XaaTrustedIssuerConfig,
	XaaVerifiedSubjectToken,
} from "./types";
