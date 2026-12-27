import type { GenericEndpointContext } from "@better-auth/core";
import {
	DPOP_SIGNING_ALGORITHMS,
	PRIVATE_KEY_JWT_SIGNING_ALGORITHMS,
} from "@better-auth/core/oauth2";
import type { JWSAlgorithms, JwtOptions } from "better-auth/plugins";
import { getAcrValuesSupported } from "./authentication-context";
import {
	applyOAuthProviderMetadataExtensions,
	assertAdvertisedAuthMethodsSupported,
	getClientDiscoveries,
	getSupportedAuthMethods,
	getSupportedGrantTypes,
} from "./extensions";
import { validateIssuerUrl } from "./issuer";
import {
	isPushedAuthorizationRequestEnabled,
	PUSHED_AUTHORIZATION_REQUEST_PATH,
} from "./par";
import { getSupportedClaims } from "./standard-claims";
import type { OAuthOptions, Scope } from "./types";
import type {
	AuthServerMetadata,
	GrantType,
	OIDCMetadata,
	TokenEndpointAuthMethod,
} from "./types/oauth";
import { getAuthEndpointUrl, getJwtPlugin } from "./utils";

/**
 * Algorithms the provider can sign ID tokens with: the JWT plugin's primary
 * `keyPairConfig.alg` plus every algorithm in `keyPairConfigs`, whose keys are
 * created on first use. Without the JWT plugin, ID tokens use HS256 with the
 * client secret.
 */
export function getIdTokenSigningAlgorithms(
	opts: OAuthOptions<Scope[]>,
	jwtPluginOptions: JwtOptions | undefined,
): JWSAlgorithms[] | ["HS256"] {
	if (opts.disableJwtPlugin) return ["HS256"];
	const primary = jwtPluginOptions?.jwks?.keyPairConfig?.alg ?? "EdDSA";
	const extras =
		jwtPluginOptions?.jwks?.keyPairConfigs?.map((c) => c.alg) ?? [];
	return Array.from(new Set<JWSAlgorithms>([primary, ...extras]));
}

export function authServerMetadata(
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
			"client_secret_basic",
			"client_secret_post",
			"private_key_jwt",
		];
	const metadata: AuthServerMetadata = {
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
			...PRIVATE_KEY_JWT_SIGNING_ALGORITHMS,
		],
		introspection_endpoint_auth_methods_supported:
			overrides?.endpoint_auth_methods_supported ?? [
				"client_secret_basic",
				"client_secret_post",
				"private_key_jwt",
			],
		introspection_endpoint_auth_signing_alg_values_supported: [
			...PRIVATE_KEY_JWT_SIGNING_ALGORITHMS,
		],
		revocation_endpoint_auth_methods_supported: [
			...(tokenEndpointAuthMethods.includes("none")
				? (["none"] satisfies TokenEndpointAuthMethod[])
				: []),
			...(overrides?.endpoint_auth_methods_supported ?? [
				"client_secret_basic",
				"client_secret_post",
				"private_key_jwt",
			]),
		],
		revocation_endpoint_auth_signing_alg_values_supported: [
			...PRIVATE_KEY_JWT_SIGNING_ALGORITHMS,
		],
		code_challenge_methods_supported: ["S256"],
		authorization_response_iss_parameter_supported: true,
		dpop_signing_alg_values_supported:
			overrides?.dpop_signing_alg_values_supported ??
			([...DPOP_SIGNING_ALGORITHMS] as JWSAlgorithms[]),
		backchannel_logout_supported: backchannelSupported,
		backchannel_logout_session_supported: backchannelSupported,
		// Front-channel logout renders iframes carrying plain `iss`/`sid` query
		// parameters — no signed artifact — so support is independent of the
		// JWT plugin.
		frontchannel_logout_supported: true,
		frontchannel_logout_session_supported: true,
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
	// (CIMD, wallet attestation, etc.), so it flips `public_client_supported`
	// and the advertised `"none"` auth method alongside unauthenticated DCR.
	// `advertisedMetadata.token_endpoint_auth_methods_supported` overrides the
	// derivation, so a provider with protected DCR can still advertise that its
	// token endpoint accepts public clients.
	assertAdvertisedAuthMethodsSupported(opts);
	const advertisedAuthMethods =
		opts.advertisedMetadata?.token_endpoint_auth_methods_supported;
	const publicClientSupported = advertisedAuthMethods
		? advertisedAuthMethods.includes("none")
		: opts.allowUnauthenticatedClientRegistration ||
			clientDiscoveries.length > 0;
	const authMetadata = authServerMetadata(ctx, jwtPluginOptions, {
		scopes_supported: opts.advertisedMetadata?.scopes_supported ?? opts.scopes,
		dynamic_client_registration_supported: opts.allowDynamicClientRegistration,
		public_client_supported: publicClientSupported,
		grant_types_supported: getSupportedGrantTypes(opts),
		token_endpoint_auth_methods_supported:
			advertisedAuthMethods ??
			getSupportedAuthMethods(opts, { includeNone: publicClientSupported }),
		endpoint_auth_methods_supported: getSupportedAuthMethods(opts),
		jwt_disabled: opts.disableJwtPlugin,
		dpop_signing_alg_values_supported: opts.dpop?.signingAlgorithms,
	});
	// RFC 9126 §5: the endpoint advertises PAR; `request_uri_parameter_supported`
	// stays false because it covers request objects hosted by the client.
	if (isPushedAuthorizationRequestEnabled(opts)) {
		authMetadata.pushed_authorization_request_endpoint = getAuthEndpointUrl(
			ctx,
			PUSHED_AUTHORIZATION_REQUEST_PATH,
		);
		authMetadata.require_pushed_authorization_requests =
			opts.pushedAuthorizationRequests?.required === true;
	}
	const authorizationDetailsTypes = Object.keys(
		opts.authorizationDetailsTypes ?? {},
	);
	if (authorizationDetailsTypes.length > 0) {
		authMetadata.authorization_details_types_supported =
			authorizationDetailsTypes;
	}
	return { jwtPluginOptions, authMetadata };
}

export function oauthAuthorizationServerMetadata(
	ctx: GenericEndpointContext,
	opts: OAuthOptions<Scope[]>,
): AuthServerMetadata {
	const { authMetadata } = buildAuthServerMetadata(ctx, opts);
	return applyOAuthProviderMetadataExtensions(
		ctx,
		opts,
		"oauth-authorization-server",
		authMetadata,
	);
}

export function oidcServerMetadata(
	ctx: GenericEndpointContext,
	opts: OAuthOptions<Scope[]> & { claims?: string[] },
) {
	const { jwtPluginOptions, authMetadata } = buildAuthServerMetadata(ctx, opts);
	const metadata: Omit<
		OIDCMetadata,
		"id_token_signing_alg_values_supported"
	> & {
		id_token_signing_alg_values_supported: JWSAlgorithms[] | ["HS256"];
	} = {
		...authMetadata,
		claims_supported: getSupportedClaims(opts),
		claims_parameter_supported: true,
		userinfo_endpoint: getAuthEndpointUrl(ctx, "/oauth2/userinfo"),
		subject_types_supported: opts.pairwiseSecret
			? ["public", "pairwise"]
			: ["public"],
		acr_values_supported: getAcrValuesSupported(opts),
		id_token_signing_alg_values_supported: getIdTokenSigningAlgorithms(
			opts,
			jwtPluginOptions,
		),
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
		metadata,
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
