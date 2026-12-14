import type { GenericEndpointContext } from "@better-auth/core";
import type {
	ClientAssertionSigningAlgorithm,
	PrivateKeyJwtSigningAlgorithm,
} from "@better-auth/core/oauth2";
import { DPOP_SIGNING_ALGORITHMS } from "@better-auth/core/oauth2";
import type { JWSAlgorithms, JwtOptions } from "better-auth/plugins";
import { LEVEL_0_ACR } from "./authentication-context";
import { validateIssuerUrl } from "./authorize";
import { getAssertionSigningAlgorithms } from "./client-jwks";
import {
	applyOAuthProviderMetadataExtensions,
	assertAdvertisedAuthMethodsSupported,
	BUILT_IN_CONFIDENTIAL_AUTH_METHODS,
	getClientDiscoveries,
	getSupportedAuthMethods,
	getSupportedGrantTypes,
} from "./extensions";
import { getSupportedClaims } from "./standard-claims";
import type { OAuthOptions, Scope } from "./types";
import type {
	AuthServerMetadata,
	GrantType,
	OIDCMetadata,
	TokenEndpointAuthMethod,
} from "./types/oauth";
import {
	getAuthEndpointUrl,
	getJwtPlugin,
	mergeDiscoveryMetadata,
} from "./utils";

type AssertionAlgorithm<O extends OAuthOptions<Scope[]>> =
	| NonNullable<O[keyof O & "assertionSigningAlgorithms"]>[number]
	| (undefined extends O["assertionSigningAlgorithms"]
			? PrivateKeyJwtSigningAlgorithm
			: never);

export function authServerMetadata<
	Algorithm extends
		ClientAssertionSigningAlgorithm = PrivateKeyJwtSigningAlgorithm,
>(
	ctx: GenericEndpointContext,
	opts?: JwtOptions,
	overrides?: {
		scopes_supported?: AuthServerMetadata["scopes_supported"];
		dynamic_client_registration_supported?: boolean;
		public_client_supported?: boolean;
		grant_types_supported?: GrantType[];
		token_endpoint_auth_methods_supported?: TokenEndpointAuthMethod[];
		endpoint_auth_methods_supported?: TokenEndpointAuthMethod[];
		jwt_disabled?: boolean;
		dpop_signing_alg_values_supported?: JWSAlgorithms[];
		endpoint_auth_signing_alg_values_supported?: Algorithm[];
	},
) {
	const baseURL = ctx.context.baseURL;
	// Back-channel logout requires a verifiable Logout Token, which depends on
	// the JWT plugin's JWKS. Advertise support only when the plugin is enabled.
	const backchannelSupported = !overrides?.jwt_disabled;
	const tokenEndpointAuthMethods: TokenEndpointAuthMethod[] =
		overrides?.token_endpoint_auth_methods_supported ?? [
			...(overrides?.public_client_supported
				? (["none"] satisfies TokenEndpointAuthMethod[])
				: []),
			...BUILT_IN_CONFIDENTIAL_AUTH_METHODS,
		];
	const endpointAuthMethods: TokenEndpointAuthMethod[] =
		overrides?.endpoint_auth_methods_supported ?? [
			...BUILT_IN_CONFIDENTIAL_AUTH_METHODS,
		];
	const endpointAuthSigningAlgorithms = getAssertionSigningAlgorithms({
		assertionSigningAlgorithms:
			overrides?.endpoint_auth_signing_alg_values_supported,
	});
	const metadata: AuthServerMetadata<
		PrivateKeyJwtSigningAlgorithm | Algorithm
	> = {
		scopes_supported: overrides?.scopes_supported,
		issuer: validateIssuerUrl(opts?.jwt?.issuer ?? baseURL),
		authorization_endpoint: getAuthEndpointUrl(ctx, "/oauth2/authorize"),
		token_endpoint: getAuthEndpointUrl(ctx, "/oauth2/token"),
		jwks_uri: overrides?.jwt_disabled
			? undefined
			: (opts?.jwks?.remoteUrl ??
				getAuthEndpointUrl(ctx, opts?.jwks?.jwksPath ?? "/jwks")),
		registration_endpoint: overrides?.dynamic_client_registration_supported
			? getAuthEndpointUrl(ctx, "/oauth2/register")
			: undefined,
		introspection_endpoint: getAuthEndpointUrl(ctx, "/oauth2/introspect"),
		revocation_endpoint: getAuthEndpointUrl(ctx, "/oauth2/revoke"),
		response_types_supported:
			overrides?.grant_types_supported &&
			!overrides.grant_types_supported.includes("authorization_code")
				? []
				: ["code"],
		response_modes_supported: ["query"],
		grant_types_supported: overrides?.grant_types_supported ?? [
			"authorization_code",
			"client_credentials",
			"refresh_token",
		],
		token_endpoint_auth_methods_supported: tokenEndpointAuthMethods,
		token_endpoint_auth_signing_alg_values_supported: [
			...endpointAuthSigningAlgorithms,
		],
		introspection_endpoint_auth_methods_supported: endpointAuthMethods,
		introspection_endpoint_auth_signing_alg_values_supported: [
			...endpointAuthSigningAlgorithms,
		],
		revocation_endpoint_auth_methods_supported: [
			...(tokenEndpointAuthMethods.includes("none")
				? (["none"] satisfies TokenEndpointAuthMethod[])
				: []),
			...endpointAuthMethods,
		],
		revocation_endpoint_auth_signing_alg_values_supported: [
			...endpointAuthSigningAlgorithms,
		],
		code_challenge_methods_supported: ["S256"],
		authorization_response_iss_parameter_supported: true,
		dpop_signing_alg_values_supported:
			overrides?.dpop_signing_alg_values_supported ?? [
				...DPOP_SIGNING_ALGORITHMS,
			],
		backchannel_logout_supported: backchannelSupported,
		backchannel_logout_session_supported: backchannelSupported,
	};
	return metadata;
}

/**
 * Builds the authorization-server metadata shared by the
 * `/.well-known/oauth-authorization-server` and `/.well-known/openid-configuration`
 * responses, plus the inputs both need to finish their own document.
 */
function buildAuthServerMetadata(
	ctx: GenericEndpointContext,
	opts: OAuthOptions<Scope[]>,
) {
	const jwtPluginOptions = opts.disableJwtPlugin
		? undefined
		: getJwtPlugin(ctx.context).options;
	const clientDiscoveries = getClientDiscoveries(opts);
	// Any contributed `clientDiscovery` implicitly produces public clients
	// (CIMD, wallet attestation, etc.), so it enables the advertised `"none"`
	// auth method alongside unauthenticated DCR.
	// `advertisedMetadata.token_endpoint_auth_methods_supported` overrides the
	// derivation, so a provider with protected DCR can still advertise that its
	// token endpoint accepts public clients.
	assertAdvertisedAuthMethodsSupported(opts);
	const authMetadata = authServerMetadata(ctx, jwtPluginOptions, {
		scopes_supported: opts.advertisedMetadata?.scopes_supported ?? opts.scopes,
		dynamic_client_registration_supported: opts.allowDynamicClientRegistration,
		grant_types_supported: getSupportedGrantTypes(opts),
		token_endpoint_auth_methods_supported:
			opts.advertisedMetadata?.token_endpoint_auth_methods_supported ??
			getSupportedAuthMethods(opts, {
				includeNone:
					opts.allowUnauthenticatedClientRegistration ||
					clientDiscoveries.length > 0,
			}),
		endpoint_auth_methods_supported: getSupportedAuthMethods(opts),
		jwt_disabled: opts.disableJwtPlugin,
		dpop_signing_alg_values_supported: opts.dpop?.signingAlgorithms,
		endpoint_auth_signing_alg_values_supported: opts.assertionSigningAlgorithms,
	});
	return { jwtPluginOptions, clientDiscoveries, authMetadata };
}

export function oauthAuthorizationServerMetadata<
	O extends OAuthOptions<Scope[]>,
>(
	ctx: GenericEndpointContext,
	opts: O,
): AuthServerMetadata<AssertionAlgorithm<O>>;
export function oauthAuthorizationServerMetadata(
	ctx: GenericEndpointContext,
	opts: OAuthOptions<Scope[]>,
): AuthServerMetadata<ClientAssertionSigningAlgorithm> {
	const { clientDiscoveries, authMetadata } = buildAuthServerMetadata(
		ctx,
		opts,
	);
	return applyOAuthProviderMetadataExtensions(
		ctx,
		opts,
		"oauth-authorization-server",
		{
			...mergeDiscoveryMetadata(clientDiscoveries),
			...authMetadata,
		},
	);
}

type OpenIdConfiguration<Algorithm extends ClientAssertionSigningAlgorithm> =
	Omit<OIDCMetadata<Algorithm>, "id_token_signing_alg_values_supported"> & {
		id_token_signing_alg_values_supported: JWSAlgorithms[] | ["HS256"];
	};

export function oidcServerMetadata<
	O extends OAuthOptions<Scope[]> & { claims?: string[] },
>(
	ctx: GenericEndpointContext,
	opts: O,
): OpenIdConfiguration<AssertionAlgorithm<O>>;
export function oidcServerMetadata(
	ctx: GenericEndpointContext,
	opts: OAuthOptions<Scope[]> & { claims?: string[] },
) {
	const { jwtPluginOptions, clientDiscoveries, authMetadata } =
		buildAuthServerMetadata(ctx, opts);
	const metadata: OpenIdConfiguration<ClientAssertionSigningAlgorithm> = {
		...authMetadata,
		claims_supported: getSupportedClaims(opts),
		claims_parameter_supported: true,
		userinfo_endpoint: getAuthEndpointUrl(ctx, "/oauth2/userinfo"),
		subject_types_supported: opts.pairwiseSecret
			? ["public", "pairwise"]
			: ["public"],
		acr_values_supported: [LEVEL_0_ACR],
		id_token_signing_alg_values_supported: (() => {
			if (opts.disableJwtPlugin) return ["HS256" as const];
			// Advertise every algorithm the plugin can sign with: the primary
			// keyPairConfig.alg plus every alg declared in keyPairConfigs[]
			// (lazy-minted on demand for per-resource signing pins).
			// Deduplicated so overlapping declarations don't produce repeats.
			const primary = jwtPluginOptions?.jwks?.keyPairConfig?.alg ?? "EdDSA";
			const extras =
				jwtPluginOptions?.jwks?.keyPairConfigs?.map((c) => c.alg) ?? [];
			return Array.from(new Set<JWSAlgorithms>([primary, ...extras]));
		})(),
		end_session_endpoint: getAuthEndpointUrl(ctx, "/oauth2/end-session"),
		request_parameter_supported: false,
		request_uri_parameter_supported: false,
		prompt_values_supported: [
			"login",
			"consent",
			"create",
			"select_account",
			"none",
		],
	};
	return applyOAuthProviderMetadataExtensions(
		ctx,
		opts,
		"openid-configuration",
		{
			...mergeDiscoveryMetadata(clientDiscoveries),
			...metadata,
		},
	);
}

// Cache for 15s with a short stale window; metadata rarely changes.
const METADATA_CACHE_CONTROL =
	"public, max-age=15, stale-while-revalidate=15, stale-if-error=86400";

export function metadataResponse(
	body: unknown,
	extraHeaders?: HeadersInit,
): Response {
	const headers = new Headers(extraHeaders);
	if (!headers.has("Cache-Control")) {
		headers.set("Cache-Control", METADATA_CACHE_CONTROL);
	}
	headers.set("Content-Type", "application/json");
	return new Response(JSON.stringify(body), { status: 200, headers });
}

/**
 * Provides an exportable `/.well-known/oauth-authorization-server`.
 *
 * Useful when basePath prevents the endpoint from being located at the root
 * and must be provided manually.
 *
 * @external
 */
export const oauthProviderAuthServerMetadata = <
	Auth extends {
		api: {
			getOAuthServerConfig: (...args: any) => any;
		};
	},
>(
	auth: Auth,
	opts?: { headers?: HeadersInit },
) => {
	return async (request: Request) => {
		const res = await auth.api.getOAuthServerConfig({
			request,
			asResponse: false,
		});
		return metadataResponse(res, opts?.headers);
	};
};

/**
 * Provides an exportable `/.well-known/openid-configuration`.
 *
 * Useful when basePath prevents the endpoint from being located at the root
 * and must be provided manually.
 *
 * @external
 */
export const oauthProviderOpenIdConfigMetadata = <
	Auth extends {
		api: {
			getOpenIdConfig: (...args: any) => any;
		};
	},
>(
	auth: Auth,
	opts?: { headers?: HeadersInit },
) => {
	return async (request: Request) => {
		const res = await auth.api.getOpenIdConfig({
			request,
			asResponse: false,
		});
		return metadataResponse(res, opts?.headers);
	};
};
