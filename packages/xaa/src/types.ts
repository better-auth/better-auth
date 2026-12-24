import type { GenericEndpointContext } from "@better-auth/core";
import type {
	Confirmation,
	SchemaClient,
	Scope,
} from "@better-auth/oauth-provider";
import type { JWSAlgorithms } from "better-auth/plugins";
import type { User } from "better-auth/types";
import type { JSONWebKeySet } from "jose";

type Awaitable<T> = T | Promise<T>;

/**
 * Runtime-agnostic Fetch function signature accepted by XAA network helpers.
 */
export type XaaFetch = (
	input: RequestInfo | URL,
	init?: RequestInit,
) => Promise<Response>;

/**
 * SAML NameID Subject Identifier for the `sub_id` claim
 * (draft-ietf-oauth-identity-assertion-authz-grant §3.2.1).
 */
export interface XaaSamlNameIdSubjectIdentifier {
	format: "saml-nameid";
	issuer: string;
	nameid: string;
	nameid_format?: string | undefined;
	name_qualifier?: string | undefined;
	sp_name_qualifier?: string | undefined;
	sp_provided_id?: string | undefined;
}

/**
 * RFC 9493 Subject Identifier conveyed in an ID-JAG `sub_id` claim.
 */
export type XaaSubjectIdentifier =
	| XaaSamlNameIdSubjectIdentifier
	| {
			format: string;
			[key: string]: unknown;
	  };

/**
 * RFC 9396 Rich Authorization Request (RAR) authorization detail object.
 */
export interface XaaAuthorizationDetail {
	type: string;
	locations?: string[] | undefined;
	actions?: string[] | undefined;
	datatypes?: string[] | undefined;
	identifier?: string | undefined;
	privileges?: string[] | undefined;
	[key: string]: unknown;
}

/**
 * Claims of an Identity Assertion JWT Authorization Grant (ID-JAG)
 * as defined in draft-ietf-oauth-identity-assertion-authz-grant §3.1.
 */
export interface XaaIdJagClaims {
	iss: string;
	sub: string;
	aud: string | [string];
	client_id: string;
	jti: string;
	exp: number;
	iat: number;
	resource?: string | string[] | undefined;
	scope?: string | undefined;
	authorization_details?: XaaAuthorizationDetail[] | undefined;
	sub_id?: XaaSubjectIdentifier | undefined;
	act?: Record<string, unknown> | undefined;
	tenant?: string | undefined;
	aud_tenant?: string | undefined;
	aud_sub?: string | undefined;
	email?: string | undefined;
	auth_time?: number | undefined;
	acr?: string | undefined;
	amr?: string[] | undefined;
	cnf?: Confirmation | Record<string, unknown> | undefined;
	[key: string]: unknown;
}

/**
 * Target Resource Authorization Server configured on an IdP for ID-JAG issuance.
 */
export interface XaaIdpAudienceConfig {
	/**
	 * The `audience` value accepted in the Token Exchange request. Typically the
	 * Resource Authorization Server's RFC 8414 issuer identifier, or an
	 * IdP-specific identifier (such as a URN) resolved via {@link issuer}.
	 */
	audience: string;
	/**
	 * The Resource Authorization Server's RFC 8414 issuer identifier written into
	 * the issued ID-JAG's `aud` claim. Defaults to {@link audience}.
	 */
	issuer?: string | undefined;
	/**
	 * Protected resource identifiers governed by this Resource Authorization Server.
	 * When set, any requested `resource` outside this list is rejected with
	 * `invalid_target`.
	 */
	resources?: string[] | undefined;
	/**
	 * Default resource identifier(s) included in the ID-JAG when the client omits
	 * `resource` and {@link requireResource} is false.
	 */
	defaultResources?: string[] | undefined;
	/**
	 * Require the client to supply at least one `resource` parameter for this
	 * audience. Overrides {@link XaaIdpOptions.requireResource}.
	 */
	requireResource?: boolean | undefined;
	/**
	 * Allowed Resource Server scopes for this audience. When set, scopes granted
	 * by default are intersected with this allowlist.
	 */
	allowedScopes?: string[] | undefined;
	/**
	 * Optional mapping from IdP `client_id` to the client's `client_id` registered
	 * at the target Resource Authorization Server (§5.1). Omit when clients share
	 * a global identifier namespace (for example CIMD URLs).
	 */
	clientIdMap?: Record<string, string> | undefined;
	/**
	 * Optional target Resource Authorization Server tenant identifier written to
	 * the ID-JAG `aud_tenant` claim (§6.4).
	 */
	audTenant?: string | undefined;
}

/**
 * Normalized subject identity extracted from a verified `subject_token`.
 */
export interface XaaVerifiedSubjectToken {
	/** Subject identifier from the verified identity assertion or refresh token. */
	sub: string;
	/** Local Better Auth user record, when resolved. */
	user?: (User & Record<string, unknown>) | undefined;
	/** End-User email address, when available. */
	email?: string | undefined;
	/** Unix timestamp (seconds) when the End-User authenticated. */
	authTime?: number | undefined;
	/** Authentication Context Class Reference satisfied during authentication. */
	acr?: string | undefined;
	/** Authentication Methods References used during authentication. */
	amr?: string[] | undefined;
	/** Issuer tenant identifier, for multi-tenant issuers. */
	tenant?: string | undefined;
	/** Raw verified claims from the subject token, when applicable. */
	claims?: Record<string, unknown> | undefined;
}

export interface XaaIdpAuthorizeInput {
	ctx: GenericEndpointContext;
	client: SchemaClient<Scope[]>;
	audience: XaaIdpAudienceConfig;
	targetIssuer: string;
	targetClientId: string;
	subject: XaaVerifiedSubjectToken;
	subjectTokenType: string;
	requestedScopes: string[];
	requestedResources: string[];
	resolvedResources: string[];
	requestedAuthorizationDetails?: XaaAuthorizationDetail[] | undefined;
	actorToken?: string | undefined;
	actorTokenType?: string | undefined;
	confirmation?: Confirmation | undefined;
}

export type XaaIdpAuthorizeResult =
	| {
			allow: true;
			/** Override the `client_id` claim written into the ID-JAG (§5.1). */
			clientId?: string | undefined;
			/** Override the `sub` claim written into the ID-JAG (§5.2). */
			sub?: string | undefined;
			/** Optional `sub_id` claim (for example SAML NameID, §3.2). */
			subId?: XaaSubjectIdentifier | undefined;
			/** Granted scopes written to the ID-JAG and response. */
			scopes?: string[] | undefined;
			/** Granted resources written to the ID-JAG. */
			resources?: string[] | undefined;
			/** Granted RAR authorization_details written to the ID-JAG and response. */
			authorizationDetails?: XaaAuthorizationDetail[] | undefined;
			/** Multi-tenant IdP tenant claim (§6.1). */
			tenant?: string | undefined;
			/** Target Resource AS tenant claim (§6.4). */
			audTenant?: string | undefined;
			/** Target Resource AS subject identifier claim (§3.1). */
			audSub?: string | undefined;
			/** End-User email claim (§3.1). Pass `null` to omit. */
			email?: string | null | undefined;
			/** Optional `act` claim for actor delegation extensions (§9.10). */
			act?: Record<string, unknown> | undefined;
			/** Additional identity or entitlement claims for the target Resource AS. */
			extraClaims?: Record<string, unknown> | undefined;
			/** Override ID-JAG lifetime in seconds for this issuance. */
			expiresIn?: number | undefined;
	  }
	| {
			allow: false;
			error?:
				| "access_denied"
				| "invalid_target"
				| "invalid_scope"
				| "insufficient_user_authentication"
				| undefined;
			errorDescription?: string | undefined;
			/** Optional RFC 9470 `max_age` hint for step-up authentication (§9.3). */
			maxAge?: number | undefined;
			/** Optional RFC 9470 `acr_values` hint for step-up authentication (§9.3). */
			acrValues?: string | undefined;
	  };

export interface XaaIdJagIssuedEvent {
	ctx: GenericEndpointContext;
	client: SchemaClient<Scope[]>;
	claims: XaaIdJagClaims;
	subjectTokenType: string;
	requestedAudience: string;
}

/**
 * Configuration for the XAA Identity Provider (IdP) Authorization Server role
 * (draft-ietf-oauth-identity-assertion-authz-grant §4.3, §7.1).
 */
export interface XaaIdpOptions {
	/**
	 * Static list of trusted target Resource Authorization Servers that this IdP
	 * may issue ID-JAGs for.
	 */
	audiences?: XaaIdpAudienceConfig[] | undefined;
	/**
	 * Dynamic resolver for target Resource Authorization Servers, consulted when
	 * no static entry in {@link audiences} matches `audience`.
	 */
	resolveAudience?:
		| ((input: {
				audience: string;
				client: SchemaClient<Scope[]>;
				ctx: GenericEndpointContext;
		  }) => Awaitable<XaaIdpAudienceConfig | null | undefined>)
		| undefined;
	/**
	 * Policy evaluation callback invoked after the client, subject token, and
	 * target audience are verified. Return `{ allow: true, ... }` to issue the
	 * ID-JAG (optionally mapping `clientId`, `sub`, `scopes`, `resources`,
	 * `authorizationDetails`, or claims), or `{ allow: false, ... }` to reject.
	 */
	authorize?:
		| ((input: XaaIdpAuthorizeInput) => Awaitable<XaaIdpAuthorizeResult>)
		| undefined;
	/**
	 * Custom subject token verifier for additional `subject_token_type` values
	 * (for example `urn:ietf:params:oauth:token-type:saml2`) or custom ID Token
	 * verification. Return `null` to reject the subject token with
	 * `invalid_request`.
	 */
	verifySubjectToken?:
		| ((input: {
				subjectToken: string;
				subjectTokenType: string;
				client: SchemaClient<Scope[]>;
				ctx: GenericEndpointContext;
		  }) => Awaitable<XaaVerifiedSubjectToken | null>)
		| undefined;
	/**
	 * Accept OAuth 2.0 Refresh Tokens issued by this IdP as `subject_token`
	 * (`urn:ietf:params:oauth:token-type:refresh_token`, §4.3.2).
	 *
	 * @default false
	 */
	allowRefreshTokenSubject?: boolean | undefined;
	/**
	 * Default ID-JAG lifetime in seconds.
	 *
	 * @default 300
	 */
	expiresIn?: number | undefined;
	/**
	 * JWS signing algorithm used to sign ID-JAGs via the Better Auth `jwt` plugin.
	 * Defaults to the `jwt` plugin's primary key algorithm (RS256 is mandatory to
	 * implement per §3).
	 */
	signingAlgorithm?: JWSAlgorithms | undefined;
	/**
	 * Specific JWKS key ID (`kid`) used to sign ID-JAGs.
	 */
	signingKeyId?: string | undefined;
	/**
	 * Algorithms advertised in `id_jag_signing_alg_values_supported` metadata (§7.1).
	 * When specified, MUST include `"RS256"`.
	 */
	signingAlgorithmsSupported?: JWSAlgorithms[] | undefined;
	/**
	 * Multi-tenant issuer identifier written to the ID-JAG `tenant` claim (§6.1).
	 */
	tenant?:
		| string
		| ((input: {
				subject: XaaVerifiedSubjectToken;
				client: SchemaClient<Scope[]>;
				ctx: GenericEndpointContext;
		  }) => Awaitable<string | undefined>)
		| undefined;
	/**
	 * Require `resource` parameter on all Token Exchange requests unless
	 * overridden on a specific audience config (§4.3.3).
	 *
	 * @default false
	 */
	requireResource?: boolean | undefined;
	/**
	 * Clock skew tolerance in seconds when validating `subject_token` JWTs.
	 *
	 * @default 60
	 */
	clockTolerance?: number | undefined;
	/**
	 * Extract the SHA-256 X.509 client certificate thumbprint (`x5t#S256`) from
	 * a mutually authenticated TLS session for mTLS ID-JAG binding (§9.11.2.1).
	 */
	getClientCertificateThumbprint?:
		| ((ctx: GenericEndpointContext) => Awaitable<string | null | undefined>)
		| undefined;
	/**
	 * Audit hook invoked after an ID-JAG is signed (§9.2).
	 */
	onIdJagIssued?: ((event: XaaIdJagIssuedEvent) => Awaitable<void>) | undefined;
}

/**
 * Trusted IdP Authorization Server configured on a Resource Authorization Server.
 */
export interface XaaTrustedIssuerConfig {
	/** Exact RFC 8414 issuer identifier matching the ID-JAG `iss` claim. */
	issuer: string;
	/**
	 * Explicit JWKS URI for verifying ID-JAG signatures. When omitted and
	 * {@link jwks} is not provided, keys are discovered from the issuer's
	 * `/.well-known/oauth-authorization-server` (with OIDC Discovery fallback)
	 * per §7.1 and validated per §9.5.
	 */
	jwksUri?: string | undefined;
	/** Static JWK Set used to verify ID-JAG signatures without network fetches. */
	jwks?: JSONWebKeySet | undefined;
	/**
	 * Allowed JWS signing algorithms for this issuer.
	 *
	 * @default ["RS256", "ES256", "EdDSA"]
	 */
	algorithms?: string[] | undefined;
	/**
	 * Whether this issuer is multi-tenant (§6.1). When `true`, the ID-JAG MUST
	 * carry a `tenant` claim and, if {@link tenants} is set, match one of them.
	 *
	 * @default false
	 */
	multiTenant?: boolean | undefined;
	/**
	 * Allowed `tenant` claim values for a multi-tenant issuer (§4.4.1).
	 */
	tenants?: string[] | undefined;
	/**
	 * Expected recipient `aud_tenant` claim value, when scoped to a tenant.
	 */
	audTenant?: string | undefined;
	/**
	 * Optional Better Auth `account.providerId` used by the default subject
	 * resolver to map `(providerId, accountId = claims.sub)` to a local user.
	 */
	providerId?: string | undefined;
	/**
	 * Allow the default subject resolver to fall back to matching a local user by
	 * `claims.email`. Disabled by default; enable only when this issuer tenant is
	 * authoritative for verified email addresses (§9.8).
	 *
	 * @default false
	 */
	matchUserByEmail?: boolean | undefined;
	/**
	 * Protected resources this issuer is permitted to target. When set, every
	 * resource in the ID-JAG MUST appear in this list.
	 */
	allowedResources?: string[] | undefined;
	/**
	 * Scopes this issuer is permitted to delegate.
	 */
	allowedScopes?: string[] | undefined;
	/**
	 * Client IDs permitted to redeem ID-JAGs from this issuer.
	 */
	allowedClientIds?: string[] | undefined;
	/**
	 * Require the ID-JAG to include a valid SAML NameID `sub_id` claim (§3.2.2).
	 *
	 * @default false
	 */
	requireSamlNameId?: boolean | undefined;
	/**
	 * SAML issuer entity IDs explicitly associated with this ID-JAG issuer for
	 * `sub_id` validation (§9.8).
	 */
	samlIssuers?: string[] | undefined;
	/**
	 * Maximum accepted ID-JAG lifetime (`exp - iat`) in seconds for this issuer.
	 */
	maxLifetimeSeconds?: number | undefined;
}

export interface XaaResourceServerAuthorizeInput {
	ctx: GenericEndpointContext;
	claims: XaaIdJagClaims;
	trustedIssuer: XaaTrustedIssuerConfig;
	client: SchemaClient<Scope[]>;
	user: User & Record<string, unknown>;
	requestedScopes: string[];
	requestedResources: string[];
	requestedAuthorizationDetails?: XaaAuthorizationDetail[] | undefined;
	confirmation?: Confirmation | undefined;
}

export type XaaResourceServerAuthorizeResult =
	| {
			allow: true;
			/** Granted scopes (MUST NOT widen beyond ID-JAG scopes when present). */
			scopes?: string[] | undefined;
			/** Granted resources (MUST be a subset of ID-JAG resources when present). */
			resources?: string[] | undefined;
			/** Granted RAR authorization_details. */
			authorizationDetails?: XaaAuthorizationDetail[] | undefined;
			/** Additional JWT access-token claims for this issuance. */
			accessTokenClaims?: Record<string, unknown> | undefined;
	  }
	| {
			allow: false;
			error?: "access_denied" | "invalid_grant" | "invalid_scope" | undefined;
			errorDescription?: string | undefined;
	  };

export interface XaaAccessTokenIssuedEvent {
	ctx: GenericEndpointContext;
	claims: XaaIdJagClaims;
	trustedIssuer: XaaTrustedIssuerConfig;
	client: SchemaClient<Scope[]>;
	user: User & Record<string, unknown>;
	scopes: string[];
	resources: string[];
	confirmation?: Confirmation | undefined;
}

/**
 * Configuration for the XAA Resource Authorization Server role
 * (draft-ietf-oauth-identity-assertion-authz-grant §4.4, §7.2).
 */
export interface XaaResourceServerOptions {
	/**
	 * Static list of trusted IdP Authorization Servers whose ID-JAGs are accepted.
	 */
	trustedIssuers?: XaaTrustedIssuerConfig[] | undefined;
	/**
	 * Dynamic trusted issuer resolver, consulted when no static entry matches.
	 */
	resolveTrustedIssuer?:
		| ((input: {
				issuer: string;
				tenant?: string | undefined;
				audTenant?: string | undefined;
				ctx: GenericEndpointContext;
		  }) => Awaitable<XaaTrustedIssuerConfig | null | undefined>)
		| undefined;
	/**
	 * Resolve the local Better Auth user represented by a validated ID-JAG
	 * (including optional JIT provisioning when permitted by policy, §2.2).
	 * Returning `null` or `undefined` rejects the request with `access_denied`.
	 */
	resolveSubject?:
		| ((input: {
				claims: XaaIdJagClaims;
				trustedIssuer: XaaTrustedIssuerConfig;
				client: SchemaClient<Scope[]>;
				ctx: GenericEndpointContext;
		  }) => Awaitable<(User & Record<string, unknown>) | null | undefined>)
		| undefined;
	/**
	 * Local policy evaluation callback invoked after the ID-JAG signature, claims,
	 * client binding, proof of possession, and subject resolution succeed.
	 */
	authorize?:
		| ((
				input: XaaResourceServerAuthorizeInput,
		  ) => Awaitable<XaaResourceServerAuthorizeResult>)
		| undefined;
	/**
	 * Require client authentication at the token endpoint (§4.4, §9.1). When set
	 * to `false`, an unauthenticated client is accepted ONLY when the ID-JAG
	 * carries a `cnf` claim and proof of possession succeeds.
	 *
	 * @default true
	 */
	requireClientAuthentication?: boolean | undefined;
	/**
	 * Require sender-constrained tokens (DPoP or mTLS) for every ID-JAG exchange
	 * (§9.11.1.2.4, §9.11.2.2).
	 *
	 * @default false
	 */
	requireSenderConstrained?: boolean | undefined;
	/**
	 * Also register the `urn:ietf:params:oauth:grant-type:jwt-dpop` grant type
	 * for DPoP-bound ID-JAGs (§4.4, §9.11.1.2.1).
	 *
	 * @default true
	 */
	enableDpopGrant?: boolean | undefined;
	/**
	 * Enforce single-use `jti` replay protection for ID-JAG assertions (§4.4.4,
	 * RFC 7523 §3). Set to `false` to allow clients to re-submit an unexpired
	 * ID-JAG until it expires.
	 *
	 * @default true
	 */
	replayProtection?: boolean | undefined;
	/**
	 * Maximum allowed ID-JAG lifetime (`exp - iat`) in seconds (§4.4.4).
	 *
	 * @default 600
	 */
	maxLifetimeSeconds?: number | undefined;
	/**
	 * Clock skew tolerance in seconds when validating ID-JAG timestamps.
	 *
	 * @default 60
	 */
	clockTolerance?: number | undefined;
	/**
	 * Protected resources governed by this Resource Authorization Server.
	 * Falls back to `oauthProvider({ resources })` when omitted.
	 */
	allowedResources?: string[] | undefined;
	/**
	 * Default resource identifier(s) used when an ID-JAG omits `resource` and
	 * {@link requireResource} is false.
	 */
	defaultResources?: string[] | undefined;
	/**
	 * Require every ID-JAG to contain a `resource` claim (§4.4.1).
	 *
	 * @default false
	 */
	requireResource?: boolean | undefined;
	/**
	 * Allow consuming ID-JAGs whose `iss` equals this server's own issuer
	 * identifier. MUST remain `false` unless explicitly intended (§9.4).
	 *
	 * @default false
	 */
	allowSelfIssuedIdJag?: boolean | undefined;
	/**
	 * Custom `fetch` implementation for remote issuer metadata and JWKS fetches.
	 */
	fetch?: XaaFetch | undefined;
	/**
	 * Allow remote issuer metadata and JWKS fetches to non-public / loopback
	 * addresses. Keep `false` in production to prevent SSRF.
	 *
	 * @default false
	 */
	allowPrivateNetwork?: boolean | undefined;
	/**
	 * Extract the SHA-256 X.509 client certificate thumbprint (`x5t#S256`) from
	 * a mutually authenticated TLS session for mTLS verification (§9.11.2.2).
	 */
	getClientCertificateThumbprint?:
		| ((ctx: GenericEndpointContext) => Awaitable<string | null | undefined>)
		| undefined;
	/**
	 * Audit hook invoked after an access token is issued from an ID-JAG.
	 */
	onAccessTokenIssued?:
		| ((event: XaaAccessTokenIssuedEvent) => Awaitable<void>)
		| undefined;
}

/**
 * Options for the Cross-App Access (XAA / ID-JAG) plugin.
 *
 * Configure `idp` to issue ID-JAGs via RFC 8693 Token Exchange, `resourceServer`
 * to consume ID-JAGs via RFC 7523 JWT Bearer / JWT-DPoP grants, or both when
 * the same deployment participates in both roles across trust boundaries.
 *
 * @see https://datatracker.ietf.org/doc/html/draft-ietf-oauth-identity-assertion-authz-grant-06
 */
export interface XaaOptions {
	/** Identity Provider (IdP) Authorization Server configuration (§4.3, §7.1). */
	idp?: XaaIdpOptions | undefined;
	/** Resource Authorization Server configuration (§4.4, §7.2). */
	resourceServer?: XaaResourceServerOptions | undefined;
}
