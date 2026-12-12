import type { PrivateKeyJwtSigningAlgorithm } from "@better-auth/core/oauth2";
import type { JWSAlgorithms } from "better-auth/plugins";
import type { Prompt } from ".";

/**
 * Supported grant types of the token endpoint
 */
export type BuiltInGrantType =
	| "authorization_code"
	// | "implicit" // NEVER SUPPORT - deprecated in oAuth2.1
	// | "password" // NEVER SUPPORT - deprecated in oAuth2.1
	| "client_credentials"
	| "refresh_token";
// | "urn:ietf:params:oauth:grant-type:device_code"  // specified in oAuth2.1 but not yet implemented
// | "urn:ietf:params:oauth:grant-type:jwt-bearer"   // unspecified in oAuth2.1
// | "urn:ietf:params:oauth:grant-type:saml2-bearer" // unspecified in oAuth2.1

export type GrantType = BuiltInGrantType | (string & {});

export type BuiltInAuthMethod =
	| "client_secret_basic" // Basic header
	| "client_secret_post" // POST
	| "private_key_jwt"; // JWT signed with client's private key (RFC 7523)
// | "client_secret_jwt" // must also add alg_values_supported for that endpoint
export type AuthMethod = BuiltInAuthMethod | (string & {});
export type TokenEndpointAuthMethod = AuthMethod | "none"; // Public client support for the token auth endpoint
export type BearerMethodsSupported = "header" | "body";

/**
 * RFC 7800 `cnf` (confirmation) members that sender-constrain an access token to
 * a key the client must prove possession of. Each binding mechanism populates
 * one member of the same object: DPoP sets `jkt` (RFC 9449 §6), mTLS sets
 * `x5t#S256` (RFC 8705 §3.1). The authorization server is the sole authority
 * over this value; it is token material, never a contributed claim.
 */
export type Confirmation = { jkt: string } | { "x5t#S256": string };

/**
 * RFC 8693 §4.1 actor claim (`act`) of a delegated access token. `sub` names
 * the current actor; a nested `act` names the actor before it. The
 * authorization server is the sole authority over this value: it is token
 * material, never a contributed claim.
 */
export interface OAuthActorClaim {
	sub: string;
	/**
	 * The actor's kind. `"service"` marks `sub` as a client ID, which a pairwise
	 * client sees unchanged. Any other value, or none, marks `sub` as a user ID,
	 * which a pairwise client sees as its pairwise subject for that user.
	 */
	sub_profile?: "service" | "user" | (string & {});
	act?: OAuthActorClaim;
	[claim: string]: unknown;
}

/**
 * Token presentation scheme returned in `token_type`. A DPoP-bound token uses
 * `"DPoP"` (RFC 9449 §5); everything else (including mTLS-bound) uses
 * `"Bearer"`, since the mTLS constraint lives at the TLS layer.
 */
export type TokenType = "Bearer" | "DPoP";

/**
 * Metadata for authentication servers.
 *
 * @see https://datatracker.ietf.org/doc/html/rfc8414#section-2
 */
export interface AuthServerMetadata {
	/**
	 * The issuer identifier, this is the URL of the provider and can be used to verify
	 * the `iss` claim in the ID token.
	 *
	 * default: the value set for the issuer in the jwt plugin,
	 * otherwise the base URL of the auth server (e.g. `https://example.com`)
	 */
	issuer: string;
	/**
	 * The URL of the authorization endpoint.
	 *
	 * @default `/oauth2/authorize`
	 */
	authorization_endpoint: string;
	/**
	 * The URL of the token endpoint.
	 *
	 * @default `/oauth2/token`
	 */
	token_endpoint: string;
	/**
	 * The URL of the jwks_uri endpoint.
	 *
	 * For JWKS to work, you must install the `jwt` plugin.
	 *
	 * This value is automatically set to `/jwks` if the `jwt` plugin is installed.
	 *
	 * @default `/jwks`
	 */
	jwks_uri?: string;
	/**
	 * The URL of the dynamic client registration endpoint.
	 *
	 * This field is only present when `allowDynamicClientRegistration` is enabled.
	 *
	 * @default `/oauth2/register`
	 */
	registration_endpoint?: string;
	/**
	 * Supported scopes.
	 */
	scopes_supported?: string[];
	/**
	 * Supported response types. (for /authorize endpoint)
	 */
	response_types_supported: "code"[];
	/**
	 * Supported response modes.
	 *
	 * `query`: the authorization code is returned in the query string
	 */
	response_modes_supported: "query"[];
	/**
	 * Supported grant types.
	 */
	grant_types_supported: GrantType[];
	/**
	 * Supported token endpoint authentication methods.
	 *
	 * @default
	 * ["client_secret_basic", "client_secret_post"]
	 */
	token_endpoint_auth_methods_supported?: TokenEndpointAuthMethod[];
	/**
	 * Array containing a list of the JWS signing
	 * algorithms ("alg" values) supported by the token endpoint for
	 * the signature on the JWT used to authenticate the client at the
	 * token endpoint for the "private_key_jwt" and "client_secret_jwt"
	 * authentication methods (see field token_endpoint_auth_methods_supported).
	 */
	token_endpoint_auth_signing_alg_values_supported?: PrivateKeyJwtSigningAlgorithm[];
	/**
	 * URL of a page containing human-readable information
	 * that developers might want or need to know when using the
	 * authorization server
	 */
	service_documentation?: string;
	/**
	 * Languages and scripts supported for the user interface,
	 * represented as an array of language tag values from BCP 47
	 * [RFC5646](https://datatracker.ietf.org/doc/html/rfc5646)
	 */
	ui_locales_supported?: string[];
	/**
	 * URL that the authorization server provides to the
	 * person registering the client to read about the authorization
	 * server's requirements on how the client can use the data provided
	 * by the authorization server.
	 */
	op_policy_uri?: string;
	/**
	 * URL that the authorization server provides to the
	 * person registering the client to read about the authorization
	 * server's terms of service.
	 */
	op_tos_uri?: string;
	/**
	 * URL of the authorization server's OAuth 2.0 revocation
	 * endpoint [RFC7009](https://datatracker.ietf.org/doc/html/rfc7009)
	 */
	revocation_endpoint?: string;
	/**
	 * Array containing a list of client authentication
	 * methods supported by this revocation endpoint
	 *
	 * @default
	 * ["client_secret_basic", "client_secret_post"]
	 */
	revocation_endpoint_auth_methods_supported?: TokenEndpointAuthMethod[];
	/**
	 * Array containing a list of the JWS signing
	 * algorithms ("alg" values) supported by the revocation endpoint for
	 * the signature on the JWT used to authenticate the client at the
	 * token endpoint for the "private_key_jwt" and "client_secret_jwt"
	 * authentication methods (see field revocation_endpoint_auth_methods_supported).
	 */
	revocation_endpoint_auth_signing_alg_values_supported?: PrivateKeyJwtSigningAlgorithm[];
	/**
	 * URL of the authorization server's OAuth 2.0
	 * introspection endpoint [RFC7662](https://datatracker.ietf.org/doc/html/rfc7662)
	 */
	introspection_endpoint?: string;
	/**
	 * Array containing a list of client authentication
	 * methods supported by this introspection endpoint
	 *
	 * @default
	 * ["client_secret_basic", "client_secret_post"]
	 */
	introspection_endpoint_auth_methods_supported?: TokenEndpointAuthMethod[];
	/**
	 * Array containing a list of the JWS signing
	 * algorithms ("alg" values) supported by the introspection endpoint
	 * used to authenticate the client at the token endpoint for
	 * the "private_key_jwt" and "client_secret_jwt" authentication methods
	 * (see field introspection_endpoint_auth_methods_supported).
	 */
	introspection_endpoint_auth_signing_alg_values_supported?: PrivateKeyJwtSigningAlgorithm[];
	/**
	 * Supported code challenge methods.
	 *
	 * @default ["S256"]
	 */
	code_challenge_methods_supported: "S256"[];
	/**
	 * Boolean value specifying whether the authorization server provides
	 * the iss parameter in the authorization response (RFC 9207)
	 *
	 * @see https://datatracker.ietf.org/doc/html/rfc9207
	 * @default true
	 */
	authorization_response_iss_parameter_supported?: boolean;
	/**
	 * Whether the authorization server supports discovering clients via
	 * [Client ID Metadata Document](https://datatracker.ietf.org/doc/html/draft-ietf-oauth-client-id-metadata-document)
	 * (an HTTPS URL as `client_id`).
	 *
	 * Set at runtime by the `@better-auth/cimd` plugin (or any other
	 * `ClientDiscovery` that contributes this field via
	 * {@link ClientDiscovery.discoveryMetadata}). oauth-provider never sets
	 * it on its own.
	 */
	client_id_metadata_document_supported?: boolean;
	/**
	 * Boolean value specifying whether the OP supports back-channel logout,
	 * with true indicating support.
	 *
	 * Registered in the "OAuth Authorization Server Metadata" IANA registry
	 * under OpenID Connect Back-Channel Logout 1.0, so this may appear at both
	 * `.well-known/oauth-authorization-server` and `.well-known/openid-configuration`.
	 *
	 * @default false
	 * @see https://openid.net/specs/openid-connect-backchannel-1_0.html#OPMetadata
	 */
	backchannel_logout_supported?: boolean;
	/**
	 * Boolean value specifying whether the OP can pass a `sid` (session ID)
	 * Claim in the Logout Token to identify the RP session with the OP.
	 *
	 * When true, the OP also includes `sid` in ID Tokens it issues.
	 *
	 * @default false
	 * @see https://openid.net/specs/openid-connect-backchannel-1_0.html#OPMetadata
	 */
	backchannel_logout_session_supported?: boolean;
	/**
	 * JWS algorithms supported for RFC 9449 DPoP proof JWTs.
	 *
	 * @see https://datatracker.ietf.org/doc/html/rfc9449
	 */
	dpop_signing_alg_values_supported?: JWSAlgorithms[];
	/**
	 * URL of the pushed authorization request endpoint. Present only when
	 * pushed authorization requests are enabled.
	 *
	 * @see https://datatracker.ietf.org/doc/html/rfc9126#section-5
	 */
	pushed_authorization_request_endpoint?: string;
	/**
	 * Whether the authorization server accepts authorization requests only
	 * through pushed authorization requests.
	 *
	 * @see https://datatracker.ietf.org/doc/html/rfc9126#section-5
	 */
	require_pushed_authorization_requests?: boolean;
	/**
	 * Authorization details types this server accepts, contributed by an
	 * extension such as CIBA.
	 *
	 * @see https://datatracker.ietf.org/doc/html/rfc9396#section-10
	 */
	authorization_details_types_supported?: string[];
	/**
	 * Boolean value specifying whether the OP supports HTTP-based (front-channel)
	 * logout, with true indicating support.
	 *
	 * Registered in the "OAuth Authorization Server Metadata" IANA registry
	 * under OpenID Connect Front-Channel Logout 1.0, so this may appear at both
	 * `.well-known/oauth-authorization-server` and `.well-known/openid-configuration`.
	 *
	 * @default false
	 * @see https://openid.net/specs/openid-connect-frontchannel-1_0.html#OPLogout
	 */
	frontchannel_logout_supported?: boolean;
	/**
	 * Boolean value specifying whether the OP can pass `iss` (issuer) and `sid`
	 * (session ID) query parameters to identify the RP session with the OP when
	 * the `frontchannel_logout_uri` is used.
	 *
	 * @default false
	 * @see https://openid.net/specs/openid-connect-frontchannel-1_0.html#OPLogout
	 */
	frontchannel_logout_session_supported?: boolean;
}

/**
 * Metadata returned by the openid-configuration endpoint:
 * /.well-known/openid-configuration
 *
 * NOTE: Url structure is different by appending to the end
 * of the url instead of the base.
 *
 * @see https://datatracker.ietf.org/doc/html/rfc8414#section-5
 */
export interface OIDCMetadata extends AuthServerMetadata {
	/**
	 * The URL of the userinfo endpoint.
	 *
	 * @default `/oauth2/userinfo`
	 */
	userinfo_endpoint: string;
	/**
	 * Authentication Context Class Reference values supported.
	 *
	 * Better Auth does not advertise this field by default because it does not
	 * currently evaluate requested Authentication Context Class References.
	 *
	 * @default
	 * undefined
	 * @see https://openid.net/specs/openid-connect-discovery-1_0.html#ProviderMetadata
	 */
	acr_values_supported?: string[];
	/**
	 * Supported subject types.
	 *
	 * pairwise: the subject identifier is unique to the client
	 * public: the subject identifier is unique to the server
	 *
	 * @see https://openid.net/specs/openid-connect-core-1_0.html#SubjectIDTypes
	 */
	subject_types_supported: ("public" | "pairwise")[];
	/**
	 * Supported ID token signing algorithms.
	 *
	 * Automatically uses the same algorithm used in the JWK Plugin.
	 * Support for symmetric algorithms is strictly prohibited
	 * to sharing key vulnerabilities!
	 *
	 * @default
	 * ["EdDSA"]
	 */
	id_token_signing_alg_values_supported: JWSAlgorithms[];
	/**
	 * Supported claims.
	 *
	 * @default
	 * ["sub", "iss", "aud", "exp", "nbf", "iat", "jti", "email", "email_verified", "name", "family_name", "given_name", "sid", "scope", "azp"]
	 */
	claims_supported: string[];
	/**
	 * Whether the OP supports the OIDC `claims` request parameter.
	 *
	 * @default true
	 * @see https://openid.net/specs/openid-connect-discovery-1_0.html#ProviderMetadata
	 */
	claims_parameter_supported?: boolean;
	/**
	 * RP-Initiated Logout Endpoint
	 *
	 * @see https://openid.net/specs/openid-connect-rpinitiated-1_0.html
	 */
	end_session_endpoint: string;
	/**
	 * Whether the OP supports OpenID Connect Request Objects by value.
	 *
	 * @default false
	 * @see https://openid.net/specs/openid-connect-discovery-1_0.html#ProviderMetadata
	 */
	request_parameter_supported?: boolean;
	/**
	 * Whether the OP supports OpenID Connect Request Objects by reference.
	 *
	 * Discovery defaults this field to true when omitted, so providers that do
	 * not support it should advertise false explicitly.
	 *
	 * @default false
	 * @see https://openid.net/specs/openid-connect-discovery-1_0.html#ProviderMetadata
	 */
	request_uri_parameter_supported?: boolean;
	/**
	 * Prompt values supported by this OIDC server
	 *
	 * @see https://openid.net/specs/openid-connect-prompt-create-1_0.html#OpenID.Discovery
	 */
	prompt_values_supported: Prompt[];
}

/**
 * OAuth 2.0 Dynamic Client Registration Schema
 *
 * Current spec is based on OAuth 2.0, but shall use
 * OAuth 2.1 restrictions.
 *
 * https://datatracker.ietf.org/doc/html/rfc7591#section-2
 */
export interface OAuthClient {
	client_id: string;
	client_secret?: string;
	client_secret_expires_at?: number;
	scope?: string;
	//---- Recommended client data ----//
	user_id?: string | null;
	client_id_issued_at?: number;
	//---- UI Metadata ----//
	client_name?: string;
	client_uri?: string;
	logo_uri?: string;
	contacts?: string[];
	tos_uri?: string;
	policy_uri?: string;
	//---- Client key metadata (only one can be used) ----//
	/** RFC 7517 JWK Set. The `keys` array must be non-empty. */
	jwks?: { keys: Record<string, unknown>[] };
	jwks_uri?: string;
	//---- User Software Identifiers ----//
	software_id?: string;
	software_version?: string;
	software_statement?: string;
	//---- Authentication Metadata ----//
	redirect_uris: string[];
	post_logout_redirect_uris?: string[];
	/**
	 * RP URL that the OP POSTs a signed Logout Token to when a session at the OP
	 * ends. The RP uses the token to terminate its own session state for that
	 * user (including any access tokens it has bound to the session).
	 *
	 * @see https://openid.net/specs/openid-connect-backchannel-1_0.html#RPMetadata
	 */
	backchannel_logout_uri?: string;
	/**
	 * When true, the RP requires the `sid` Claim in every Logout Token it
	 * receives; the OP will not dispatch user-scoped (sid-less) logouts to it.
	 *
	 * @default false
	 * @see https://openid.net/specs/openid-connect-backchannel-1_0.html#RPMetadata
	 */
	backchannel_logout_session_required?: boolean;
	/**
	 * RP URL that the OP renders in a hidden iframe on its logout page so the
	 * RP can log itself out when the end-user's OP session ends at
	 * `/oauth2/end-session`. Must share the scheme, host, and port of one of
	 * the client's `redirect_uris`.
	 *
	 * @see https://openid.net/specs/openid-connect-frontchannel-1_0.html#RPLogout
	 */
	frontchannel_logout_uri?: string;
	/**
	 * When true, the RP requires `iss` and `sid` query parameters on its
	 * `frontchannel_logout_uri`. The OP includes both whenever it notifies a
	 * front-channel client, so this flag is stored but does not change
	 * delivery.
	 *
	 * @default false
	 * @see https://openid.net/specs/openid-connect-frontchannel-1_0.html#RPLogout
	 */
	frontchannel_logout_session_required?: boolean;
	token_endpoint_auth_method?: TokenEndpointAuthMethod;
	grant_types?: GrantType[];
	response_types?: "code"[];
	// | "token" // NEVER SUPPORT - deprecated in OAuth 2.1
	/**
	 * OIDC Registration application type. This classifies redirect URI policy
	 * only; client authentication is determined by
	 * `token_endpoint_auth_method`.
	 *
	 * @default "web"
	 * @see https://openid.net/specs/openid-connect-registration-1_0.html#ClientMetadata
	 */
	application_type?: "web" | "native" | null;
	//---- Not Part of RFC7591 Spec ----//
	disabled?: boolean;
	skip_consent?: boolean;
	enable_end_session?: boolean;
	/**
	 * Whether this client requires PKCE for authorization code flow.
	 *
	 * @default true
	 *
	 * Note: PKCE is always required for public clients. When requesting
	 * offline_access without PKCE, confidential OIDC clients must send both
	 * `openid` and `nonce`.
	 */
	require_pkce?: boolean;
	/**
	 * RFC 9449 dynamic client metadata. When true, token requests from this
	 * client must include a valid DPoP proof and receive DPoP-bound access
	 * tokens.
	 */
	dpop_bound_access_tokens?: boolean;
	/**
	 * RFC 9126 §6 client metadata. When true, the authorization server accepts
	 * authorization requests from this client only through a pushed
	 * authorization request.
	 */
	require_pushed_authorization_requests?: boolean;
	/**
	 * Subject identifier type for this client.
	 *
	 * @see https://openid.net/specs/openid-connect-core-1_0.html#SubjectIDTypes
	 */
	subject_type?: "public" | "pairwise";
	/**
	 * Algorithm for signing this client's ID tokens and back-channel logout
	 * tokens. Must be one of `id_token_signing_alg_values_supported`. Omitted
	 * clients use the provider's primary signing key.
	 *
	 * @see https://openid.net/specs/openid-connect-registration-1_0.html#ClientMetadata
	 */
	id_token_signed_response_alg?: string;
	//---- Server Metadata ----//
	reference_id?: string;
}

/**
 * Resource metadata server as defined by RFC 9728
 *
 * @see https://datatracker.ietf.org/doc/html/rfc9728#Terminology
 */
export interface ResourceServerMetadata {
	/**
	 * The protected resource's resource identifier,
	 * which is a URL that uses the https scheme and
	 * has no fragment component. It also SHOULD NOT
	 * include a query component, but it may if
	 * necessary.
	 *
	 * This SHOULD match the aud field of your JWT.
	 */
	resource: string;
	/**
	 * Each server should pertain to one issuer.
	 *
	 * MCP requires at least one server.
	 *
	 * @default [`${baseUrl}/.well-known/oauth-authorization-server`]
	 */
	authorization_servers?: string[];
	jwks_uri?: string;
	scopes_supported?: string[];
	bearer_methods_supported?: BearerMethodsSupported[];
	resource_signing_alg_values_supported?: JWSAlgorithms[];
	resource_name?: string;
	resource_documentation?: string;
	resource_policy_uri?: string;
	resource_tos_uri?: string;
	tls_client_certificate_bound_access_tokens?: boolean;
	authorization_details_types_supported?: string[];
	/* cspell:disable-next-line */
	dpop_signing_alg_values_supported?: JWSAlgorithms[];
	/* cspell:disable-next-line */
	dpop_bound_access_tokens_required?: boolean;
}
