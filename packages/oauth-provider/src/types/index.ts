import type {
	BetterAuthOptions,
	GenericEndpointContext,
	LiteralString,
} from "@better-auth/core";
import type { VerifiedDpopProof } from "better-auth/oauth2";
import type { JWSAlgorithms } from "better-auth/plugins";
import type { InferOptionSchema, Session, User } from "better-auth/types";
import type { JWTPayload } from "jose";
import type { OAuthClientRegistrationMetadata } from "../register";
import type { schema } from "../schema";
import type { Awaitable } from "./helpers";
import type {
	AuthServerMetadata,
	Confirmation,
	GrantType,
	OAuthActorClaim,
	OAuthClient,
	OIDCMetadata,
	TokenEndpointAuthMethod,
	TokenType,
} from "./oauth";
import type { ClientRegistrationRequest } from "./zod";

export type {
	AuthMethod,
	AuthServerMetadata,
	BearerMethodsSupported,
	Confirmation,
	GrantType,
	OAuthActorClaim,
	OAuthClient,
	OIDCMetadata,
	ResourceServerMetadata,
	TokenEndpointAuthMethod,
	TokenType,
} from "./oauth";
export type { ClientRegistrationRequest } from "./zod";
export type { OAuthClientRegistrationMetadata };

export type StoreTokenType =
	| "access_token"
	| "refresh_token"
	| "authorization_code"
	| (string & {});

/**
 * The authentication context the provider asserts in ID tokens
 * (OIDC Core 1.0 §2).
 */
export interface OAuthAuthenticationContext {
	/**
	 * Authentication Context Class Reference the session satisfies. Must be one
	 * of `acrValuesSupported`. Defaults to `"0"`.
	 */
	acr?: string;
	/**
	 * Authentication Methods References used for the session, such as
	 * `["pwd", "otp"]` (RFC 8176).
	 */
	amr?: string[];
}

export interface OAuthAuthenticationContextOptions<
	Scopes extends readonly Scope[] = InternallySupportedScopes[],
> {
	/**
	 * ACR values this provider can assert, advertised as
	 * `acr_values_supported` in discovery. Include `"0"` when `resolve` can
	 * return no `acr`.
	 */
	acrValuesSupported: string[];
	/**
	 * Returns the `acr` and `amr` the current session establishes. Called when
	 * the user approves an authorization request or an interaction request, such
	 * as a device code or a CIBA request, on the provider's pages. Return only
	 * what the session actually proved; do not raise `acr` to match
	 * `requestedAcrValues`.
	 *
	 * An essential `acr` request (`claims.id_token.acr.essential`) that the
	 * returned `acr` does not satisfy fails with `access_denied`. A voluntary
	 * request (`acr_values` or a non-essential `acr` claim) never fails.
	 *
	 * Not called for requests without the `openid` scope, which issue no ID
	 * token.
	 */
	resolve: (info: {
		user: User & Record<string, unknown>;
		session: Session & Record<string, unknown>;
		client: SchemaClient<Scopes>;
		/** Scopes being approved */
		scopes: string[];
		/** Headers of the request approving the authorization */
		headers: Headers;
		/**
		 * ACR values the client requested, from `claims.id_token.acr` and
		 * `acr_values`, in order of preference.
		 */
		requestedAcrValues: string[];
		/**
		 * The Authentication Methods References a plugin endpoint reported to
		 * `issueAuthorizationCode` as `amr`. Absent for approvals on the
		 * provider's own pages. Treat it as input: return the `amr` the code
		 * should carry, which may differ from this value.
		 */
		amr?: string[] | undefined;
	}) => Awaitable<OAuthAuthenticationContext | undefined>;
}

type InternallySupportedScopes =
	| "openid"
	| "profile"
	| "email"
	| "offline_access";
export type Scope = LiteralString | InternallySupportedScopes;

/**
 * OAuth client metadata returned by Dynamic Client Registration and
 * user-managed client endpoints.
 */
export interface OAuthClientRegistrationResponse extends OAuthClient {
	/** Server-owned resources linked to the registered client, when present. */
	resources?: string[];
}

/**
 * OAuth client metadata returned by administrative create and update
 * endpoints.
 */
export interface OAuthClientAdministrativeResponse
	extends OAuthClientRegistrationResponse {
	/** Server-authorized scope ceiling for `client_credentials` tokens. */
	client_credentials_scopes: Scope[];
}

export type Prompt = "none" | "consent" | "login" | "create" | "select_account";
export type AuthorizePrompt =
	| Prompt
	| "login consent"
	| "select_account consent";

/**
 * Runtime-owned HTTP transport for resources referenced by externally
 * discovered client metadata.
 *
 * A discovery that accepts URL-owned metadata must document and enforce its
 * network trust boundary. CIMD requires resolve-once DNS handling, rejection of
 * RFC 6890 special-use addresses, connection pinning, and redirect refusal.
 */
export type ClientMetadataResourceFetch = (
	input: RequestInfo | URL,
	init?: RequestInit,
) => Awaitable<Response>;

/**
 * Describes how to resolve a `client_id` from an external source (a URL-based
 * metadata document, a federated registry, an attestation header, etc.) and
 * what fields that source contributes to discovery metadata.
 *
 * Plugins contribute one of these through
 * {@link OAuthProviderExtension.clientDiscovery}. The host walks every
 * configured entry in order and returns the first non-null `resolve()` result.
 */
export interface ClientDiscovery {
	/**
	 * Stable, globally unique identifier persisted as client provenance.
	 * Convention is to match the plugin id (for example `"cimd"`). Changing it
	 * requires migrating every client owned by this discovery.
	 */
	readonly id: string;
	/**
	 * Return `true` if this discovery handles the given `client_id`. Called
	 * on every `getClient()` lookup for every configured discovery, so keep
	 * it cheap and synchronous.
	 */
	matches: (clientId: string) => boolean;
	/**
	 * Resolve a client when this discovery matches. Receives the existing DB
	 * record (or `null`) so an implementation can decide between creating,
	 * refreshing, or passing through to the database result.
	 *
	 * Return:
	 * - a client record: `getClient()` returns it after creation or refresh.
	 * - `null` for a new client: `getClient()` tries the next matching discovery.
	 * - `null` for a client owned by this discovery: resolution fails closed;
	 *   the stored record is not treated as a managed client.
	 */
	resolve: (
		ctx: GenericEndpointContext,
		clientId: string,
		existing: SchemaClient<Scope[]> | null,
	) => Awaitable<SchemaClient<Scope[]> | null>;
	/**
	 * Fetch transport for resources owned by this discovery, such as a CIMD
	 * client's `jwks_uri`. The discovery defines the transport's network-safety
	 * contract.
	 */
	fetchClientMetadataResource?: ClientMetadataResourceFetch;
	/**
	 * Allows a client owned by this discovery to use a `jwks_uri` whose origin
	 * is neither a trusted origin nor the `client_id` URL's origin, which the
	 * provider rejects by default.
	 *
	 * Consulted only for such a `jwks_uri`, when the client is registered or
	 * refreshed and before each of its client assertions is verified. Only a
	 * resolved `true` allows it; `false`, a throw, or a rejection keeps the
	 * rejection. Every other `jwks_uri` check still applies first, and the keys
	 * are still fetched through {@link fetchClientMetadataResource}.
	 */
	isCrossOriginJwksUriAllowed?: (
		input: { clientId: string; jwksUri: string },
		context: GenericEndpointContext,
	) => Awaitable<boolean>;
	/**
	 * Seconds after the last successful fetch that cached `jwks_uri` keys of
	 * this discovery's clients keep verifying assertions while refetching them
	 * fails transiently: a timeout after DNS resolution, a connection failure
	 * with a known error code, or HTTP 500, 502, 503, or 504. Capped at 24
	 * hours. Values under the default 10-minute fallback do not shorten it.
	 *
	 * @see https://www.better-auth.com/docs/plugins/oauth-provider/clients#private-key-jwt
	 */
	jwksStaleIfError?: number;
	/**
	 * Fields merged into `/.well-known/oauth-authorization-server` and
	 * `/.well-known/openid-configuration` responses. Useful for advertising
	 * RFC-registered discovery flags like
	 * `client_id_metadata_document_supported`. When two client discoveries set
	 * the same key, the later one wins. Extension `metadata()` cannot override
	 * these fields, and the provider's own fields take precedence over them.
	 */
	discoveryMetadata?: Record<string, unknown>;
}

export interface OAuthAuthenticatedClient {
	clientId: string;
	client: SchemaClient<Scope[]>;
	method?: TokenEndpointAuthMethod;
	/**
	 * A sender-constraint the authentication step already proved (for example a
	 * wallet-instance key thumbprint). Pass it to `issueTokens` as
	 * {@link OAuthTokenIssueParams.confirmation} to bind the issued token to it.
	 * The authorization server writes this as token material and does not verify
	 * it again, so a strategy must set it only after proving possession. Return
	 * the same value whenever the client proves the same key: token exchange
	 * compares it with the `cnf` of the client's own subject token.
	 */
	confirmation?: Confirmation;
}

export interface OAuthClientAuthenticationRequest {
	/**
	 * Scopes to validate against the registered client.
	 */
	scopes?: string[];
	/**
	 * Set to `false` for public extension grants that only require client_id.
	 *
	 * @default true
	 */
	requireCredentials?: boolean;
	/**
	 * The client the request belongs to, for an endpoint whose follow-up
	 * requests may omit `client_id` because state the endpoint stored, such as
	 * a session handle it issued, already names the client. A request that
	 * names no client is authenticated as this one, under the rules of its
	 * registered authentication method. A `client_id`, Basic credentials, or
	 * client assertion for another client fails with `invalid_client`.
	 *
	 * Without it, a request that names no client fails with `invalid_request`.
	 * When it is `undefined`, the request is authenticated as whichever client
	 * it names, so reject an unknown or expired handle before calling
	 * `authenticateClient()`.
	 */
	clientId?: string;
}

export interface OAuthTokenIssueParams {
	client: SchemaClient<Scope[]>;
	scopes: string[];
	user?: User;
	referenceId?: string;
	sessionId?: string;
	nonce?: string;
	refreshToken?: OAuthRefreshToken<Scope[]> & { id: string };
	authTime?: Date;
	/** The `acr` ID token claim. Defaults to `"0"`. */
	acr?: string;
	/** The `amr` ID token claim. */
	amr?: string[];
	verificationValue?: VerificationValue;
	resources?: string[];
	/** Full original authorized resources for the grant, used to seed refresh tokens. */
	originalResources?: string[];
	/**
	 * OIDC UserInfo claim names requested by the authorization request's
	 * `claims.userinfo` object. The authorization server persists these names so
	 * refresh-token rotation and opaque access tokens continue honoring the same
	 * UserInfo request contract.
	 */
	requestedUserInfoClaims?: string[];
	/**
	 * Additional access-token claims for this single issuance.
	 *
	 * A JWT access token carries them in its signed payload. An opaque access
	 * token stores them as JSON on its `oauthAccessToken` row, and introspection
	 * returns them to the callers allowed to introspect that token. Values must
	 * be JSON-serializable and read back as their JSON form, the same as in a
	 * JWT. Stored claims stay in the database until the token row is deleted, so
	 * avoid personal data the resource server can look up instead.
	 *
	 * Reserved RFC 9068 claim names stay owned by the authorization server and
	 * are removed. The plugin's `customAccessTokenClaims` and a resource's
	 * `customClaims` override a claim of the same name. Pass RFC 9396 details
	 * as {@link OAuthTokenIssueParams.authorizationDetails} instead.
	 */
	accessTokenClaims?: Record<string, unknown>;
	/**
	 * Whether to issue an ID token when `scopes` include `openid` and a `user`
	 * is set. Pass `false` for a grant that keeps `openid` for UserInfo but has
	 * no sign-in to describe, such as one without a session. The response then
	 * has no `id_token`, and no ID-token claim callback runs. It also has no
	 * refresh token, even with `offline_access`, because a refresh issues an ID
	 * token for `openid`. Passing `idTokenClaims` or `refreshToken` with `false`
	 * throws.
	 *
	 * @default true
	 */
	idToken?: boolean;
	/**
	 * Additional ID-token claims for this single issuance. Additive: they cannot
	 * replace identity, authentication-context, or AS-owned claims.
	 */
	idTokenClaims?: Record<string, unknown>;
	/**
	 * Additional fields for the token response envelope. The grant owns them,
	 * so a grant may set `issued_token_type` (RFC 8693 §2.2.1). The standard
	 * token response fields stay owned by the authorization server and replace a
	 * value given here, and so do the `authorization_details` of an issuance
	 * that has details.
	 *
	 * @see https://www.better-auth.com/docs/plugins/oauth-provider/reference#token-response-fields
	 */
	tokenResponse?: Record<string, unknown>;
	/**
	 * Sender-constraint to bind this issuance to (RFC 7800 `cnf`). When set, the
	 * issuer stamps it as the access token's `cnf` and derives `token_type` from
	 * it, instead of leaving the token a bearer token. Use it to carry a
	 * confirmation a client-auth strategy or an out-of-band flow already proved
	 * (see {@link OAuthAuthenticatedClient.confirmation}). `cnf` is AS-owned: it
	 * is stamped after, and cannot be overridden by, contributed claims.
	 */
	confirmation?: Confirmation;
	/**
	 * Actor chain to stamp as the RFC 8693 `act` claim of a delegated access
	 * token. The authorization server writes it into a JWT access token after
	 * contributed claims, persists it on an opaque access token, and returns it
	 * as `act` at introspection. Like `sub`, it is the caller's assertion: pass
	 * only an actor the grant has validated. Set `sub_profile: "service"` on
	 * each client actor: a pairwise client sees every other entry's `sub` as a
	 * user's pairwise subject, and a `"service"` entry's `sub` unchanged. An
	 * issuance with `act` never includes a refresh token, even with
	 * `offline_access`, because refreshed tokens do not carry `act`. Passing it
	 * with `refreshToken` throws.
	 */
	act?: OAuthActorClaim;
	/**
	 * RFC 9396 authorization details the user approved for this grant. The
	 * authorization server returns them as `authorization_details` in the token
	 * response and in a JWT access token, or at introspection of an opaque one,
	 * and no claim hook can replace them or add any. A detail with `locations`
	 * is issued only to a token for one of those resources (RFC 9396 §9.1). An
	 * issuance with details never includes a refresh token, because refreshed
	 * tokens do not carry them. Passing details with `refreshToken` throws.
	 */
	authorizationDetails?: OAuthAuthorizationDetail[];
	/**
	 * Latest time the access token may expire. The authorization server issues
	 * the earlier of this and its configured lifetime, so a grant derived from
	 * another token (for example RFC 8693 token exchange) cannot outlive it.
	 * If it is not in the future, issuance fails with `invalid_request`. Refresh
	 * and ID tokens are not capped, so such a grant should not issue them.
	 */
	maxExpiresAt?: Date;
	/**
	 * The stored request this grant redeems, such as an approved device code.
	 * Each `beforeTokenIssuance` receives a copy as `grantRequest`, so a policy
	 * can read the request the grant is about to consume. It must be cloneable
	 * with `structuredClone`, and it is not stored or issued.
	 */
	grantRequest?: object;
	/**
	 * Consumes the one-time credential this grant redeems, such as a device
	 * code. The provider calls it once, after `beforeTokenIssuance` accepts and
	 * before it resolves `customTokenResponseFields`, extension ID token claims,
	 * and access token claims or stores a token. A `beforeTokenIssuance` refusal
	 * therefore leaves the credential for another attempt, while an error thrown
	 * from those later callbacks spends it. Throw to stop the issuance, for
	 * example when a concurrent request consumed the credential first.
	 *
	 * Without it, the grant must consume the credential before it calls
	 * `issueTokens`, and a refusal then spends it. Resolve the DPoP binding
	 * before the claim with `resolveConfirmation`, as for any one-time
	 * credential.
	 */
	consumeCredential?: () => Awaitable<void>;
}

/**
 * An RFC 9396 authorization detail: a `type`, the common fields, and any
 * fields the type defines.
 *
 * @see https://www.rfc-editor.org/rfc/rfc9396.html#section-2
 */
export interface OAuthAuthorizationDetail {
	type: string;
	locations?: string[];
	actions?: string[];
	datatypes?: string[];
	identifier?: string;
	privileges?: string[];
	[field: string]: unknown;
}

export interface OAuthTokenResponse {
	access_token: string;
	expires_in: number;
	expires_at: number;
	token_type: TokenType;
	refresh_token: string | undefined;
	scope: string;
	id_token: string | undefined;
	[key: string]: unknown;
}

export type ActiveAccessTokenPayload = JWTPayload & { active: true };

/** Options for `OAuthProviderApi.verifyResourceRequest`. */
export interface VerifyResourceRequestParams {
	/**
	 * Scopes the token must all carry. A token missing any of them fails with
	 * a 403 `insufficient_scope` challenge that names every missing scope.
	 */
	scopes?: readonly string[];
	/**
	 * Resource identifier the token's `aud` claim must contain (RFC 9068
	 * §4). It also sets the challenge's `resource_metadata` when it is a URL.
	 * Without it, a token for any resource is accepted. An empty string throws
	 * a `TypeError`.
	 */
	audience?: string;
}

/**
 * Parameters of {@link OAuthProviderApi.issueAuthorizationCode}.
 */
export interface IssueAuthorizationCodeParams {
	/**
	 * The authorization request parameters, as `/oauth2/authorize` accepts
	 * them, usually the request body. `redirect_uri` is optional: without it
	 * the code is only returned, and the token request must omit
	 * `redirect_uri` too (RFC 6749 §4.1.3). The client authenticates with the
	 * HTTP request itself, its body or `Authorization` header, not with this
	 * query. `client_id` names the expected client: a request that leaves it
	 * out is authenticated as that client, and one that names another client
	 * fails with `invalid_client`. On a later request of a flow your endpoint
	 * started, set it from the state you stored, and set `dpop_jkt` to the key
	 * the flow started with. Without a proof on the request, the code is still
	 * bound to that key, so the token request must prove it. Client
	 * credentials in the query, such as the `client_secret` of a forwarded
	 * body, are not stored. A `request_uri` or
	 * `request` object is not accepted; pass the parameters themselves.
	 */
	query: Omit<
		StoredAuthorizationQuery,
		"request_uri" | "request" | "client_id"
	> & {
		client_id?: string;
	};
	/** The signed-in user's session the code is issued for. */
	session: {
		session: Session & Record<string, unknown>;
		user: User & Record<string, unknown>;
	};
	/**
	 * The Authentication Methods References your server verified itself in
	 * this flow, such as `["pwd", "otp"]` (RFC 8176). Never copy values from
	 * the client's request: the ID token asserts them to the relying party.
	 *
	 * With `authenticationContext.resolve` configured, the resolver receives
	 * them as `amr` and its result decides the code's `acr` and `amr`.
	 * Without a resolver, the code carries this `amr` as given, as
	 * `issueTokens` and `completeCibaRequest` record theirs. Either way,
	 * `amr` reaches only the ID token, so it is ignored without the `openid`
	 * scope.
	 *
	 * `auth_time` always comes from the session's creation time, so a caller
	 * cannot report an earlier sign-in than the session proves.
	 */
	amr?: string[];
	/**
	 * Values your endpoint stores with the code and reads back on the token
	 * request that redeems it, such as the ID of a record your endpoint keeps
	 * for the flow. Callbacks that receive `verificationValue` read them as
	 * `verificationValue.serverContext`. Refresh requests do not receive them.
	 *
	 * Only your server sets them, as with `serverContext` on the OAuth state:
	 * `/oauth2/authorize` never stores any, and the provider never copies the
	 * client's request parameters into them. Set them only from values your
	 * server determined. They are kept apart from the
	 * fields the provider stores, so a key such as `userId` or `query` changes
	 * nothing about the code or its tokens.
	 *
	 * The token request sees them whichever endpoint issued the code. When
	 * more than one endpoint sets them, nest each endpoint's values under its
	 * own key, such as its plugin ID.
	 *
	 * The value must be a JSON object, and it is read back in its JSON form. It
	 * is stored as plain JSON with the code, so store a reference rather than a
	 * secret or personal data.
	 */
	serverContext?: Record<string, unknown>;
}

/**
 * Parameters of {@link OAuthProviderApi.validateAuthorizationRequest}.
 */
export interface ValidateAuthorizationRequestParams {
	/**
	 * The authorization request parameters, as `/oauth2/authorize` accepts
	 * them, usually your endpoint's request body. `client_id` is required.
	 * `redirect_uri` is optional, as for `issueAuthorizationCode`. A
	 * `request_uri` or `request` object is not accepted.
	 */
	query: Record<string, unknown>;
}

/**
 * The client of a validated authorization request: the fields a sign-in page
 * may show, plus how the client authenticates. Call `getClient` for the full
 * registration.
 */
export type OAuthAuthorizationRequestClient = Pick<
	SchemaClient<Scope[]>,
	| "clientId"
	| "name"
	| "uri"
	| "icon"
	| "contacts"
	| "tos"
	| "policy"
	| "tokenEndpointAuthMethod"
	| "applicationType"
>;

/**
 * An authorization request checked by
 * {@link OAuthProviderApi.validateAuthorizationRequest}.
 */
export interface ValidatedAuthorizationRequest {
	/**
	 * The request after validation, without client credentials, with the
	 * client's default scopes filled in when it named none. Pass it to
	 * `issueAuthorizationCode` unchanged.
	 */
	query: StoredAuthorizationQuery & { client_id: string };
	client: OAuthAuthorizationRequestClient;
}

/**
 * An authorization code from {@link OAuthProviderApi.issueAuthorizationCode}.
 */
export interface IssuedAuthorizationCode {
	/** The single-use code the client redeems at the token endpoint. */
	code: string;
	/** When the code expires, set by `codeExpiresIn`. */
	expiresAt: Date;
	/**
	 * The client's `redirect_uri` with `code`, `state`, and `iss` added, when
	 * the request carried a `redirect_uri`.
	 */
	redirectURL?: string;
}

/**
 * The OAuth Provider's server-side capability surface, bound to a request `ctx`.
 * A grant handler receives one as `provider`; a companion plugin's own endpoint
 * obtains one with `getOAuthProviderApi(ctx, opts, grantType?)`. The same object
 * serves both, so issuance, client resolution, and token verification behave the
 * same inside and outside a grant.
 */
export interface OAuthProviderApi {
	/**
	 * Resolves a registered client by id, consulting extension client-discovery
	 * sources. Returns `null` when no client matches.
	 */
	getClient: (clientId: string) => Awaitable<SchemaClient<Scope[]> | null>;
	/**
	 * Authenticates the calling client from the request (client secret, assertion,
	 * or none). For assertion-based methods, the RFC 7523 audience is bound to the
	 * endpoint serving the request, so an assertion cannot be replayed across
	 * endpoints. Returns the authenticated client, plus any `confirmation` an
	 * assertion strategy proved. A companion endpoint that accepts
	 * `application/x-www-form-urlencoded` must set `cloneRequest: true` in its
	 * endpoint options because client authentication re-reads the raw form body
	 * to enforce credential cardinality and reject mixed authentication methods.
	 */
	authenticateClient: (
		request?: OAuthClientAuthenticationRequest,
	) => Awaitable<OAuthAuthenticatedClient>;
	/**
	 * Issues the token set for this grant (access token, optional refresh token,
	 * optional ID token, resource policy, response envelope, and any
	 * sender-constraint). The grant type is fixed by the `getOAuthProviderApi`
	 * binding (the dispatcher's grant for an in-grant handler, the caller's grant
	 * for an out-of-grant endpoint), so it cannot be mislabeled per issuance.
	 *
	 * Authorization is the caller's responsibility. The authorization server does
	 * NOT re-check that `params.scopes`, `params.user`, or `params.resources` are
	 * a subset of what `authenticateClient` validated: this is a raw minting
	 * primitive, and the built-in grants each validate scopes themselves before
	 * calling it.
	 */
	issueTokens: (params: OAuthTokenIssueParams) => Awaitable<OAuthTokenResponse>;
	/**
	 * Issues an authorization code for a signed-in user and returns it instead
	 * of redirecting, for an endpoint that completes authorization outside
	 * `/oauth2/authorize`. The token endpoint redeems it like any other code.
	 *
	 * The request is checked as `/oauth2/authorize` checks it: the client, the
	 * `redirect_uri` when present, scopes, claims, resources, and PKCE. The code
	 * is issued only when the client skips consent or the user's stored consent
	 * covers the request. A step that would show a page fails instead:
	 * - `consent_required` without consent.
	 * - `login_required` for an expired session, or for `prompt=login` or an
	 *   elapsed `max_age` when the session was not created in this request.
	 * - `interaction_required` for a `prompt` other than `none` or `login`, or
	 *   a `signup` or `postLogin` redirect.
	 * - The error `beforeAuthorization` throws, or `login_required` when it
	 *   asks for a sign-in, even if the endpoint created the session in this request.
	 * - `access_denied` when the session cannot meet an essential `acr`.
	 *
	 * Errors are HTTP 400 `APIError`s with these OAuth error codes, with
	 * `invalid_client` when client authentication fails, or with the codes
	 * `/oauth2/authorize` returns for an invalid client or request.
	 *
	 * The client sends this request directly, so it is handled as
	 * `/oauth2/par` handles a push: a confidential client must authenticate on
	 * the HTTP request with the credentials it uses at the token endpoint,
	 * read from the request body or `Authorization` header, a public client is
	 * identified by `client_id`, and a DPoP proof on the request binds the code
	 * to its key (RFC 9449 §10). When `query` has a `dpop_jkt`, a proof from
	 * another key fails with `invalid_dpop_proof` before its `jti` is used up,
	 * and a request without a proof still binds the code to that key.
	 * With `dpop.nonce.required`, the nonce challenge runs before client
	 * authentication, so a retry can resend a one-time client assertion. It is
	 * skipped when `authenticateClient` already ran on the request, so call
	 * `challengeDpopNonce` before it. An
	 * endpoint that accepts form-encoded bodies must set `cloneRequest: true`,
	 * as for `authenticateClient`.
	 *
	 * When your endpoint already called `authenticateClient` or
	 * `verifyDpopProof` on this request, for example to check the client and
	 * key before the user's credentials, the method reuses those results
	 * instead of checking again, which would reject a one-time assertion or
	 * proof `jti` as replayed. A `client_id` in `query` must then name the
	 * client `authenticateClient` returned. The verified proof's key binds the
	 * code, and a `dpop_jkt` must match it; otherwise the call fails with `invalid_client` or
	 * `invalid_dpop_proof`. Only results the provider produced on this
	 * request are reused, so a caller cannot supply its own.
	 *
	 * A required PAR policy, from `pushedAuthorizationRequests.required` or the
	 * client's `require_pushed_authorization_requests`, does not apply. It keeps
	 * parameters out of the browser URL at `/oauth2/authorize`, and this method
	 * receives them from the client directly. A `request_uri`, including one
	 * from `/oauth2/par`, is rejected.
	 *
	 * Authenticating the user is the caller's responsibility: pass only a
	 * session the user proved in this request or already holds. The code is
	 * issued for that session's user; account selection does not run. A
	 * session created in this request counts as the new sign-in that
	 * `prompt=login` and `max_age` require (OIDC Core §3.1.2.1), so create one
	 * only after checking the user's credentials. A session created inside a
	 * database transaction counts only after the transaction commits.
	 */
	issueAuthorizationCode: (
		params: IssueAuthorizationCodeParams,
	) => Promise<IssuedAuthorizationCode>;
	/**
	 * Checks an authorization request as `/oauth2/authorize` checks it, without
	 * a session and without issuing anything, for an endpoint that signs the
	 * user in over several requests before it calls `issueAuthorizationCode`.
	 * Call it on the first request, so the client learns about an invalid
	 * request before the user enters credentials.
	 *
	 * It checks the client, the `redirect_uri` when present, `response_type`,
	 * scopes, claims, resources, and PKCE. It fails with an HTTP 400
	 * `APIError` carrying the OAuth error `/oauth2/authorize` reports for the
	 * same request, and it never redirects. It issues no code, stores no pushed
	 * request, and records no DPoP `jti`. The client lookup can still save a
	 * client discovered from a client ID metadata document.
	 *
	 * It does not run `beforeAuthorization`. The policy runs inside
	 * `issueAuthorizationCode`, after your endpoint has checked the user's
	 * credentials, so a refusal can arrive later than it does at
	 * `/oauth2/authorize`.
	 *
	 * The result is advisory. It does not authenticate the client, so your
	 * endpoint must still authenticate a confidential client, and
	 * `issueAuthorizationCode` checks the request again, along with the
	 * session, consent, `prompt`, `max_age`, and `beforeAuthorization`.
	 */
	validateAuthorizationRequest: (
		params: ValidateAuthorizationRequestParams,
	) => Promise<ValidatedAuthorizationRequest>;
	/**
	 * Resolves the sender-constraint the tokens for this request will carry: the
	 * `confirmation` the client proved at authentication, or else the DPoP proof
	 * on this request, verified and required by the same rules `issueTokens`
	 * applies. A grant that consumes a one-time credential (a device code, a CIBA
	 * request) calls this before the claim and passes the result to
	 * `issueTokens` as `confirmation`, so a rejected proof leaves the credential
	 * for a retry with a valid one.
	 *
	 * A DPoP failure is an HTTP 400 `invalid_dpop_proof` error. With
	 * `dpop.nonce.required`, a proof without a current nonce instead gets
	 * `use_dpop_nonce` and a nonce to retry.
	 * Without a `confirmation`, the resource policy check runs first and can
	 * fail with `invalid_target` or `invalid_scope`.
	 */
	resolveConfirmation: (params: {
		client: SchemaClient<Scope[]>;
		scopes: string[];
		resources?: string[];
		/** The `confirmation` that `authenticateClient` returned, if any. */
		confirmation?: Confirmation;
		/**
		 * The DPoP key thumbprint (RFC 7638) the tokens must stay bound to, such
		 * as the `cnf.jkt` of a token the client is exchanging or refreshing. Get
		 * it with `getConfirmationJkt` from `better-auth/oauth2`.
		 *
		 * A `confirmation` replaces the proof and must carry the same `jkt`. One
		 * with another key, or with another binding such as mTLS `x5t#S256`, is
		 * rejected even if the proof uses this key. Without a `confirmation`, the
		 * request must carry a DPoP proof signed with this key, even if neither
		 * the client nor the resource requires DPoP.
		 */
		expectedJkt?: string;
	}) => Promise<Confirmation | undefined>;
	/**
	 * Verifies the request's DPoP proof (RFC 9449 §4.3) with this server's DPoP
	 * settings, for an endpoint on the authorization server other than the token
	 * endpoint: signing algorithms, proof age, `jti` replay protection, and the
	 * `htm` and `htu` of this request. Returns the verified proof, whose `jkt`
	 * is the key thumbprint to bind, or `undefined` when the request has no
	 * `DPoP` header and neither `required: true` nor `expectedJkt` is set.
	 *
	 * When `dpop.nonce.required` is on, a proof without a current nonce fails
	 * with `use_dpop_nonce` and a fresh `DPoP-Nonce` header (RFC 9449 §8), and a
	 * verified proof sets the client's next nonce on the response (§8.2).
	 * Failures throw a 400 with `invalid_dpop_proof` or `use_dpop_nonce`. A
	 * proof on a call without an HTTP request, such as `auth.api`, fails,
	 * because its `htm` cannot be checked.
	 *
	 * Call it before consuming a one-time credential, so the client's retry
	 * with the nonce can still redeem it. When you call `issueTokens` or
	 * `resolveConfirmation` without a `confirmation`, let that method verify
	 * the proof. Verifying it twice rejects its `jti` as replayed. A supplied
	 * `confirmation` replaces the proof for those methods.
	 * `issueAuthorizationCode` reuses a proof this method verified on the same
	 * request instead of verifying it again.
	 */
	verifyDpopProof: {
		(params: {
			required: true;
			expectedJkt?: string;
		}): Promise<VerifiedDpopProof>;
		(params: {
			required?: boolean;
			expectedJkt: string;
		}): Promise<VerifiedDpopProof>;
		(params?: {
			/**
			 * Reject a request without a `DPoP` header with `invalid_dpop_proof`.
			 *
			 * @default false
			 */
			required?: boolean;
			/**
			 * The DPoP key thumbprint (RFC 7638) an earlier request proved, such
			 * as the `jkt` stored when the client started a multi-step flow. The
			 * request must then carry a proof signed with this key, even without
			 * `required`. A missing proof, or one signed with another key, fails
			 * with `invalid_dpop_proof`.
			 */
			expectedJkt?: string;
		}): Promise<VerifiedDpopProof | undefined>;
	};
	/**
	 * Sets a fresh `DPoP-Nonce` on the response (RFC 9449 §8.2), with
	 * `Cache-Control: no-store` and the header exposed to cross-origin
	 * browsers, for an endpoint that hands out nonces without verifying a
	 * proof. Returns the nonce, or `undefined` when `dpop.nonce.required` is
	 * off.
	 */
	issueDpopNonce: () => Promise<string | undefined>;
	/**
	 * Throws the token endpoint's 400 `use_dpop_nonce` error with a fresh
	 * `DPoP-Nonce` (RFC 9449 §8) when `dpop.nonce.required` is on and the
	 * request's proof lacks a current nonce. Call it in a plugin endpoint or
	 * before hook before consuming a one-time credential or staging state.
	 * Resolves when nonces are off or the request has no `DPoP` header.
	 *
	 * It checks only the `nonce` claim and does not reserve the `jti`. Verify
	 * the proof afterwards before trusting it: `verifyDpopProof` always does,
	 * while `resolveConfirmation` and `issueTokens` do only without a
	 * `confirmation`, which replaces the proof.
	 */
	challengeDpopNonce: () => Promise<void>;
	/**
	 * Computes the stored lookup key for a token value (the same hash the
	 * provider persists), so a caller can find or revoke a previously issued
	 * opaque token by its value.
	 */
	hashToken: (token: string, type: StoreTokenType) => Awaitable<string>;
	/**
	 * Validates an access token for introspection-style callers. The returned
	 * payload can be inactive; protected-resource endpoints should use
	 * `verifyResourceRequest`.
	 */
	validateAccessToken: (
		token: string,
		clientId?: string,
	) => Awaitable<JWTPayload>;
	/**
	 * Requires an active bearer access token and throws the OAuth challenge when
	 * the token is inactive or unknown. A DPoP-bound token fails with
	 * `invalid_token`, because a token string alone cannot prove the client
	 * holds its key. A protected endpoint should use `verifyResourceRequest`,
	 * which accepts both. To read a token's claims whatever its binding, such
	 * as a token-exchange subject token, use `validateAccessToken`.
	 */
	requireActiveAccessToken: (
		token: string,
		clientId?: string,
	) => Awaitable<ActiveAccessTokenPayload>;
	/**
	 * Returns the subject identifier the given client sees for a user in its ID
	 * tokens and UserInfo: the pairwise subject for a client with
	 * `subject_type: "pairwise"` when `pairwiseSecret` is set, otherwise the
	 * user ID. Access token payloads returned by `validateAccessToken`,
	 * `requireActiveAccessToken`, and `verifyResourceRequest` carry the user
	 * ID in `sub`; use this to present it to a client.
	 */
	resolveSubject: (params: {
		userId: string;
		client: SchemaClient<Scope[]>;
	}) => Promise<string>;
	/**
	 * Verifies the access token on this request for an endpoint served by this
	 * instance, such as a companion plugin's protected endpoint. Opaque and JWT
	 * access tokens are both validated against this server's own records: a
	 * revoked opaque token, a token whose session ended, and a token whose
	 * client is disabled or whose resource is deleted all fail immediately.
	 *
	 * It reads the token from the `Authorization` header (`Bearer` or `DPoP`),
	 * requires it to be active, enforces a DPoP binding (RFC 9449 §7) with this
	 * server's DPoP settings, including `dpop.nonce.required`, and then checks
	 * `audience` and `scopes`. It returns the token's claims in RFC 7662
	 * introspection form, with the user ID in `sub` even when the token's
	 * `sub` is pairwise.
	 *
	 * A rejected token or request throws an `APIError` that is ready to send:
	 * a 401 or 403 with the RFC 6750 or RFC 9449 `WWW-Authenticate` challenge.
	 * Other errors, such as a storage failure, are rethrown unchanged. A
	 * DPoP-bound token fails on a call without an HTTP request, such as
	 * `auth.api`, because the proof's method and URL cannot be checked.
	 */
	verifyResourceRequest: (
		params?: VerifyResourceRequestParams,
	) => Promise<ActiveAccessTokenPayload>;
}

export interface OAuthExtensionGrantHandlerInput {
	ctx: GenericEndpointContext;
	opts: OAuthOptions<Scope[]>;
	grantType: GrantType;
	/** The provider capability surface, pre-bound to this grant's `grantType`. */
	provider: OAuthProviderApi;
}

export type OAuthExtensionGrantHandler = (
	input: OAuthExtensionGrantHandlerInput,
) => Awaitable<OAuthTokenResponse>;

export interface OAuthClientAuthenticationInput {
	ctx: GenericEndpointContext;
	opts: OAuthOptions<Scope[]>;
	assertion: string;
	assertionType: string;
	clientId?: string;
	/**
	 * The `aud` values this server accepts for the assertion, set by the
	 * `assertionAudience` option. A strategy MUST bind the assertion to them,
	 * for example by passing them to `consumeClientAssertion` (see
	 * {@link OAuthClientAuthenticationStrategy.authenticate}).
	 *
	 * - `"issuer"` (default): only the issuer identifier, which must be the
	 *   assertion's sole audience (RFC 10070 §4).
	 * - `"issuer-or-endpoint"`: the URL of the endpoint called, the issuer, and
	 *   at the PAR endpoint also the token endpoint URL. Any one of them may
	 *   match.
	 */
	acceptedAudiences: string[];
	/**
	 * The URL of the endpoint the assertion was presented to.
	 *
	 * @deprecated Bind the assertion to `acceptedAudiences` instead. A strategy
	 * that checks `aud` against this URL accepts and rejects different
	 * audiences than the built-in `private_key_jwt` method does.
	 */
	expectedAudience?: string;
}

export interface OAuthClientAuthenticationResult {
	/** The client id the assertion proved the caller controls. */
	clientId: string;
	/**
	 * A sender-constraint the strategy proved (for example a wallet-instance key
	 * thumbprint). The provider stamps it as the issued token's RFC 7800 `cnf`.
	 * Set it only after proving possession; the authorization server writes it as
	 * token material and does not verify it again.
	 */
	confirmation?: Confirmation;
}

export interface OAuthClientAuthenticationStrategy {
	/**
	 * Assertion type URIs this strategy consumes from `client_assertion_type`.
	 * Values must be absolute URIs per RFC 7521. When omitted, the strategy key
	 * in `OAuthProviderExtension.clientAuthentication` is used and must also be
	 * an absolute URI.
	 */
	assertionTypes?: string[];
	/**
	 * Verifies the presented assertion and returns the proven client id (plus any
	 * sender-constraint it established). The strategy proves the caller controls
	 * `clientId`; it does not supply the authorization record. The provider
	 * resolves and authorizes the client itself, so a strategy cannot influence
	 * the client's grants, scopes, or enabled state.
	 *
	 * The strategy owns the full RFC 7521/7523 verification. After verifying the
	 * signature against its own key source, it MUST enforce the assertion-hygiene
	 * checks the built-in `private_key_jwt` path enforces, or the provider will
	 * accept a forged or replayed assertion:
	 * - bind the assertion to `input.acceptedAudiences` (RFC 7523 §3 rule 3,
	 *   as updated by RFC 10070 §4),
	 * - require a bounded `exp` (RFC 7523 §3 rule 4),
	 * - reject replays via a single-use `jti`.
	 *
	 * The exported `consumeClientAssertion` helper performs the audience,
	 * lifetime, and `jti` single-use checks for a decoded payload; call it after
	 * signature verification so an extension method inherits the same guarantees
	 * as `private_key_jwt`.
	 */
	authenticate: (
		input: OAuthClientAuthenticationInput,
	) => Awaitable<OAuthClientAuthenticationResult>;
}

export interface OAuthMetadataExtensionInput {
	ctx: GenericEndpointContext;
	opts: OAuthOptions<Scope[]>;
	type: "oauth-authorization-server" | "openid-configuration";
	/**
	 * The discovery document the provider assembled (core authorization-server
	 * fields plus any client-discovery metadata). Contributions from other
	 * extensions are merged afterwards and are not reflected here, so a
	 * contributor decides what to add from provider state alone, independent of
	 * extension registration order. The contributor returns the fields to add.
	 */
	document: AuthServerMetadata | OIDCMetadata;
}

/**
 * The issuance `beforeTokenIssuance` decides on: the grant is validated, and no
 * token has been stored yet. Each call gets its own copy of every value except
 * `ctx`, `client`, and `user`, which are the provider's live objects: read
 * them, and do not change them.
 */
export interface OAuthBeforeTokenIssuanceInput {
	/**
	 * The token request's endpoint context. `ctx.request` is undefined when the
	 * token endpoint is called through `auth.api`.
	 */
	ctx: GenericEndpointContext;
	grantType: GrantType;
	client: SchemaClient<Scope[]>;
	/** Undefined for client credentials. */
	user?: User;
	/** The scopes the tokens will carry, after resource narrowing. */
	scopes: string[];
	/** The resources the access token will be issued for. */
	resources?: string[];
	referenceId?: string;
	sessionId?: string;
	/** When the user authenticated for this grant. */
	authTime?: Date;
	/** The `acr` the grant recorded. */
	acr?: string;
	/** The `amr` the grant recorded. */
	amr?: string[];
	/** The RFC 8693 actor of a delegated issuance. */
	act?: OAuthActorClaim;
	/** The RFC 9396 authorization details this issuance carries. */
	authorizationDetails?: OAuthAuthorizationDetail[];
	/**
	 * The sender constraint the tokens will be bound to, such as a DPoP key
	 * thumbprint (`jkt`). Undefined for bearer tokens.
	 */
	confirmation?: Confirmation;
	/** See {@link OAuthClaimExtensionInput.grantId}. */
	grantId?: string;
	/**
	 * The redeemed authorization code's stored authorization request. Only
	 * for the `authorization_code` grant.
	 */
	verificationValue?: VerificationValue;
	/**
	 * The stored request an extension grant passed to `issueTokens` as
	 * `grantRequest`, such as the approved device code for the device
	 * authorization grant. Its shape belongs to the grant.
	 */
	grantRequest?: object;
}

export interface OAuthClaimExtensionInput {
	ctx: GenericEndpointContext;
	opts: OAuthOptions<Scope[]>;
	user?: (User & Record<string, unknown>) | null;
	client: SchemaClient<Scope[]>;
	scopes: string[];
	grantType?: GrantType;
	referenceId?: string;
	/**
	 * Session the tokens are issued for, when one is available. Best-effort:
	 * set on the session-backed grants (authorization_code, refresh_token),
	 * undefined otherwise (client_credentials, introspection, or a session that
	 * has expired, was deleted, or was unlinked). Treat as possibly undefined.
	 */
	sessionId?: string;
	resources?: string[];
	/** Parsed client metadata, as returned by `parseClientMetadata`. */
	metadata?: Record<string, unknown>;
	/**
	 * Identifies one authorization: the redemption of one authorization code,
	 * or a grant that issues a refresh token. It stays the same across refresh
	 * token rotation, so it can key per-authorization state that two sign-ins
	 * under the same consent (and `referenceId`) must not share. Undefined for
	 * an issuance with neither, such as client credentials.
	 */
	grantId?: string;
}

export interface OAuthUserInfoExtensionInput {
	ctx: GenericEndpointContext;
	opts: OAuthOptions<Scope[]>;
	user: User & Record<string, unknown>;
	scopes: string[];
	jwt: JWTPayload;
	client?: SchemaClient<Scope[]>;
	/**
	 * Claim names explicitly requested through the OIDC `claims.userinfo`
	 * authorization request parameter.
	 */
	requestedClaims: string[];
	/**
	 * The grant ID of the access token presented to UserInfo, as in
	 * {@link OAuthClaimExtensionInput.grantId}. Undefined for a JWT access
	 * token unless `revocableJwtAccessTokens` is on, because only then does the
	 * token carry its grant.
	 */
	grantId?: string;
}

/**
 * Input of `beforeAuthorization`.
 */
export interface OAuthBeforeAuthorizationInput {
	/**
	 * A copy of the validated authorization request, after a `request_uri`
	 * is resolved, including parameters the client added. It never holds
	 * client credentials or the `request_uri` itself. The client's default
	 * scopes fill `scope` when the request named none.
	 */
	query: Omit<StoredAuthorizationQuery, "request" | "request_uri">;
	/**
	 * Whether this server's own `/oauth2/par` stored the request. A request
	 * that `requestUriResolver` returns reports `false` on every visit, even
	 * when your resolver reads pushed requests from your own store, because
	 * the provider keeps no record of how that request arrived. Every
	 * `issueAuthorizationCode` call reports `false` too.
	 */
	pushed: boolean;
	/** The requesting client's registration. */
	client: SchemaClient<Scope[]>;
	/** The user's session on this visit, or `null` before sign-in. */
	session: {
		session: Session & Record<string, unknown>;
		user: User & Record<string, unknown>;
	} | null;
	/**
	 * Headers of the request being handled: the visit to
	 * `/oauth2/authorize`, or the plugin endpoint that calls
	 * `issueAuthorizationCode`.
	 */
	headers: Headers;
	/** Context of the same request as `headers`. */
	ctx: GenericEndpointContext;
}

/**
 * What `beforeAuthorization` can ask for besides continuing or refusing.
 */
export type OAuthBeforeAuthorizationResult = {
	/** Send the user to sign in, as if the client had sent `prompt=login`. */
	prompt: "login";
};

/**
 * What a companion plugin contributes to the OAuth Provider, registered through
 * `extendOAuthProvider(ctx, extension)` (or the `oauthProvider({ extensions })`
 * option).
 *
 * Every kind lives on one object so a single protocol plugin (for example
 * RFC 8693 token exchange, which adds a grant, advertises metadata, and emits
 * claims) registers atomically and the host validates the combined surface in
 * one place. Every field is independently optional, so a single-concern plugin
 * (such as `@better-auth/cimd`, which contributes only `clientDiscovery`) sets
 * just the one it needs. This is the shape every future OAuth RFC plugin copies.
 *
 * Two contribution disciplines:
 * - Dispatched kinds (`grants`, `clientAuthentication`, `interactionRequests`)
 *   must be disjoint across extensions: registering a grant type, auth method,
 *   assertion type, or interaction parameter that another extension already
 *   registered is rejected at setup, since the second would otherwise be
 *   silently unreachable.
 * - Additive kinds (`metadata`, `claims`, `tokenResponseFields`) never
 *   override authorization-server core; a metadata key the provider or a client discovery sets is kept, with
 *   a logged warning. When two extensions contribute the same metadata key as
 *   lists, the lists combine in registration order without duplicates; any
 *   other collision resolves to the first-registered extension, with a logged
 *   warning. Each metadata warning is logged once per provider.
 */
export interface OAuthProviderExtension {
	/**
	 * Name shown in setup errors and warnings when this extension conflicts
	 * with another one. Plugins usually pass their own id, such as `"ciba"`.
	 * Without it, messages describe the extension by its position in
	 * registration order and, when it registers one, a grant type or similar.
	 * It is not stored and does not have to be unique.
	 */
	name?: string;
	/**
	 * Policy on authorization requests, as the provider's
	 * `beforeAuthorization` option. Extension hooks run in registration
	 * order, before the provider's own.
	 */
	beforeAuthorization?: OAuthOptions<Scope[]>["beforeAuthorization"];
	/**
	 * Token grants keyed by absolute-URI `grant_type`. The token endpoint
	 * dispatches a matching `grant_type` to the handler, which authenticates the
	 * client and issues tokens through the shared `provider`.
	 */
	grants?: Record<string, OAuthExtensionGrantHandler>;
	/**
	 * Assertion-based client authentication, keyed by the advertised
	 * `token_endpoint_auth_method`. Consumes the matching `client_assertion_type`
	 * at the token, introspection, and revocation endpoints. Built-in method
	 * names (`client_secret_basic`/`_post`, `private_key_jwt`, `none`) are
	 * reserved.
	 */
	clientAuthentication?: Record<string, OAuthClientAuthenticationStrategy>;
	/**
	 * Additional discovery metadata fields. Core fields (`issuer`,
	 * `token_endpoint`, advertised grants and auth methods, ...) stay owned by
	 * the provider, and so do keys a client discovery sets; only absent keys
	 * are added. A contribution to a taken key logs a warning, except that two
	 * extensions' lists under one key combine. To advertise the claim names a
	 * claims contributor emits, set `advertisedMetadata.claims_supported`: the
	 * provider owns `claims_supported` and does not infer it from contributors.
	 */
	metadata?: (input: OAuthMetadataExtensionInput) => Record<string, unknown>;
	/**
	 * Refuses an issuance by throwing, like the `beforeTokenIssuance` option.
	 * Every extension's hook runs in registration order, before the option's.
	 */
	beforeTokenIssuance?: (
		input: OAuthBeforeTokenIssuanceInput,
	) => Awaitable<void>;
	/**
	 * Additional fields for the token endpoint's JSON response, such as a
	 * session handle the extension's protocol returns with the tokens. Like
	 * `claims`, strictly additive: the nine fields the provider owns are left
	 * out with a warning. The first extension to contribute a field keeps it,
	 * and the `customTokenResponseFields` option overrides both. It runs after
	 * every `beforeTokenIssuance` and before any token is stored, for every
	 * grant, so check `grantType` or `verificationValue` to answer only your
	 * own.
	 *
	 * @see https://www.better-auth.com/docs/plugins/oauth-provider/reference#token-response-fields
	 */
	tokenResponseFields?: (
		input: OAuthBeforeTokenIssuanceInput,
	) => Awaitable<Record<string, unknown>>;
	/**
	 * Additional claims for access tokens, ID tokens, and the UserInfo response.
	 * Strictly additive: a contributor can add new claims but never replace an
	 * identity, authentication-context, reserved RFC 9068, or other AS-owned
	 * claim. Access-token claims are re-derived at opaque-token introspection, so
	 * they must be grant-type-stable (a contributor receives `grantType:
	 * undefined` there). See the claim-authority overview in the docs for the
	 * full per-token precedence ladder.
	 */
	claims?: {
		accessToken?: (
			input: OAuthClaimExtensionInput,
		) => Awaitable<Record<string, unknown>>;
		idToken?: (
			input: OAuthClaimExtensionInput,
		) => Awaitable<Record<string, unknown>>;
		userInfo?: (
			input: OAuthUserInfoExtensionInput,
		) => Awaitable<Record<string, unknown>>;
	};
	/**
	 * Client-id resolution sources consulted by `getClient()`, plus the
	 * discovery-metadata fields they advertise. Entries across all extensions
	 * run in order; the first to return a client wins. A plugin that resolves
	 * clients from an external source (a metadata-document URL, a federated
	 * registry, an attestation header) contributes it here.
	 */
	clientDiscovery?: ClientDiscovery | ClientDiscovery[];
	/**
	 * Client registration metadata the extension defines, such as CIBA's
	 * `backchannel_token_delivery_mode`. Extension fields live in the client's
	 * `metadata`.
	 */
	clientMetadata?: {
		/**
		 * Top-level registration fields the extension defines. Dynamic client
		 * registration (RFC 7591 §2) and client metadata documents (CIMD) both
		 * ignore unrecognized fields; they keep these and store them in the
		 * client's `metadata`, where admin-created clients put them too. Core
		 * and server-owned client fields cannot be claimed.
		 */
		fields?: string[];
		/**
		 * Validates the extension's fields when a client is registered through
		 * dynamic registration or a client metadata document, or created or
		 * updated by an admin. Throw an `APIError` with `invalid_client_metadata`
		 * to reject the client.
		 */
		validate?: (input: OAuthClientMetadataExtensionInput) => Awaitable<void>;
	};
	/**
	 * Requests other than an authorization request that users approve through
	 * the `/oauth2/authorize` sign-in, account selection, post-login, and
	 * consent pages, keyed by the query parameter that identifies one, such as
	 * `user_code`. Every interaction page resumes them through
	 * `/oauth2/authorize`.
	 */
	interactionRequests?: Record<string, OAuthInteractionRequestHandler>;
}

/**
 * Parameters signed into each interaction page. An authorization request
 * carries its `redirect_uri`; other interaction requests have none and add
 * their own identifying parameter, such as `user_code`.
 */
export type OAuthInteractionQuery = Omit<
	OAuthAuthorizationQuery,
	"redirect_uri"
> & {
	redirect_uri?: string | undefined;
};

/**
 * A request the user reviews through the `/oauth2/authorize` sign-in,
 * account selection, signup, post-login, and consent pages.
 */
export interface OAuthInteractionRequest {
	/** Signed into each interaction page; carries `prompt` and `max_age`. */
	query: OAuthInteractionQuery;
	/** The provider sends the user to the error page when this client is disabled. */
	client: SchemaClient<Scope[]>;
	/**
	 * Show the consent page even when consent is stored or the client skips
	 * it, and approve only in the request where the user accepts on that page.
	 */
	requireConsent?: boolean | undefined;
	/**
	 * Records the approval once every interaction is complete and returns the
	 * URL to send the user to. The provider has already verified that
	 * `sessionId` is still active in the session store, so a cached session
	 * that was revoked never reaches this call.
	 */
	approve: (approval: {
		query: OAuthInteractionQuery;
		userId: string;
		sessionId: string;
		authTime: number;
		acr?: string;
		amr?: string[];
		referenceId?: string;
	}) => Promise<string>;
}

/** Loads and denies one kind of {@link OAuthInteractionRequest}. */
export interface OAuthInteractionRequestHandler {
	/**
	 * Loads the request identified by `value`. On a direct `/oauth2/authorize`
	 * request only `value` comes from the caller; when resuming after an
	 * interaction page, `signedQuery` is the query this server signed into it.
	 * Throw an `APIError` when the request can no longer be approved.
	 */
	load: (input: {
		ctx: GenericEndpointContext;
		opts: OAuthOptions<Scope[]>;
		value: string;
		signedQuery?: OAuthInteractionQuery | undefined;
	}) => Promise<OAuthInteractionRequest>;
	/**
	 * Records a denial from the consent page and returns the URL to send the
	 * user to. The provider has already verified that `userId` belongs to a
	 * session that is still active in the session store.
	 */
	deny: (input: {
		ctx: GenericEndpointContext;
		value: string;
		userId: string;
	}) => Promise<string>;
	/**
	 * Where to send the user when the request cannot be loaded, approved, or
	 * denied, such as a page where they can correct it. The provider appends
	 * `error` and `error_description`. Defaults to the provider error page.
	 */
	errorPage?: (input: { ctx: GenericEndpointContext; value: string }) => string;
}

export interface OAuthClientMetadataExtensionInput {
	/**
	 * The client's core registration metadata after provider defaults. Read
	 * extension fields from `metadata`, not from here.
	 */
	client: Omit<OAuthClientRegistrationMetadata, "metadata">;
	/**
	 * The client's `metadata` as it will be stored, with reserved client field
	 * names removed. Extension fields are read from here.
	 */
	metadata: Record<string, unknown>;
}

/**
 * Input to the {@link OAuthOptions.clientRegistrationEnableEndSession}
 * function.
 */
export interface ClientRegistrationEndSessionInput {
	/**
	 * The client's validated registration metadata and its assigned
	 * `client_id`. Registrants assert this metadata themselves, and it holds
	 * none of the server-owned fields a registration cannot set.
	 */
	client: Omit<
		OAuthClientRegistrationMetadata,
		| "metadata"
		| "client_secret"
		| "client_secret_expires_at"
		| "client_id_issued_at"
		| "user_id"
		| "reference_id"
		| "disabled"
		| "skip_consent"
		| "enable_end_session"
		| "require_pkce"
	> & {
		client_id: string;
	};
	/**
	 * `"dynamic"` for `POST /oauth2/register`, `"clientMetadataDocument"` for a
	 * client created from its Client ID Metadata Document, and
	 * `"createOAuthClient"` for a signed-in user's `POST /oauth2/create-client`.
	 */
	registrationSource:
		| "dynamic"
		| "clientMetadataDocument"
		| "createOAuthClient";
}

/**
 * Result of authorizing an RFC 7591 initial access token, returned by
 * {@link OAuthOptions.validateInitialAccessToken}.
 */
export interface InitialAccessTokenAuthorization {
	/**
	 * Ownership reference to attach to the created OAuth client.
	 *
	 * Associates machine-provisioned clients with an organization, team, tenant,
	 * or other application-level owner. Omit to create an unowned client (the
	 * client is stored with neither a `user_id` nor a `reference_id`).
	 */
	referenceId?: string;
	/**
	 * Scope ceiling for the `client_credentials` grant, such as the machine
	 * scopes an administrator approved when the token was issued. Return only
	 * scopes that approval covered: the token is the only proof of it.
	 *
	 * The client must register the `client_credentials` grant with a
	 * confidential authentication method, and every scope must be one the
	 * provider offers and not a user-delegated scope such as `openid`.
	 * Otherwise registration fails.
	 *
	 * @default []
	 */
	clientCredentialsScopes?: string[];
}

/**
 * What an {@link OAuthOptions.accessTokenExpiresIn} resolver receives when a user
 * grant is issued. The provider has already validated every field, and it
 * hands over copies, so changing them affects nothing else. Nothing from the
 * request is included, so a client cannot ask for a longer lifetime.
 */
export interface AccessTokenExpiresInContext<
	Scopes extends readonly Scope[] = InternallySupportedScopes[],
> {
	/** The authenticated user the grant is issued for. */
	user: User;
	/** The authenticated client the grant is issued to. */
	client: SchemaClient<Scopes>;
	/** The scopes of the grant. */
	scopes: Scopes[number][];
	/** The grant type in play, when the flow provides one. */
	grantType: GrantType | undefined;
}

/**
 * Resolves the user access-token lifetime, in seconds, for a single grant.
 */
export type AccessTokenExpiresInResolver<
	Scopes extends readonly Scope[] = InternallySupportedScopes[],
> = (params: AccessTokenExpiresInContext<Scopes>) => Awaitable<number>;

/**
 * A revocation reported to {@link OAuthOptions.onTokenRevoked}. A refresh
 * token and an authorization code each stand for their grant, so the event
 * names the grant that was revoked. An access token is revoked on its own,
 * so the event names the token. `type` names the token the request
 * presented, and `reason` says why the provider revoked it.
 */
export type OAuthTokenRevokedEvent = {
	/** The client the revoked tokens were issued to. */
	clientId: string;
	/**
	 * Keep the revocation record until this time. When an access-token lifetime
	 * or its per-grant ceiling was lowered, earlier tokens can last longer.
	 */
	expiresAt: Date;
	/**
	 * The endpoint context of the request. Its body and headers hold the
	 * presented token and the client's credentials, so don't log it.
	 */
	ctx: GenericEndpointContext;
} & (
	| {
			/** One access token, revoked by its client at `/oauth2/revoke`. */
			type: "access_token";
			reason: "revocation_request";
			/** The token's `jti`. Absent for an opaque access token. */
			jti?: string;
	  }
	| {
			/**
			 * A refresh token. Its grant's access tokens are revoked with it:
			 * opaque ones always, JWT ones with `revocableJwtAccessTokens`.
			 *
			 * `"revocation_request"`: the client revoked the refresh token at
			 * `/oauth2/revoke`. `"reuse_detected"`: a client refreshed with the
			 * token after it was rotated or revoked, or asked to revoke it after
			 * it was rotated. Reuse can indicate token theft. A legitimate client
			 * retrying after a lost refresh response can produce the same event,
			 * so confirming theft requires other evidence. Refreshing a
			 * session-bound token after its session ends returns `invalid_grant`
			 * without an event.
			 *
			 * An identified grant is revoked independently. For a legacy token with
			 * no grant ID, reuse also revokes the client's other refresh tokens for
			 * the user, and the event has no grant ID.
			 */
			type: "refresh_token";
			reason: "revocation_request" | "reuse_detected";
			/** The user the refresh token was issued to. */
			userId: string;
			/**
			 * The grant whose access tokens were revoked. With
			 * `revocableJwtAccessTokens`, its JWT access tokens carry it as
			 * `grant_id`. Absent for a refresh token stored before 1.8 and not
			 * rotated since.
			 */
			grantId?: string;
	  }
	| {
			/**
			 * An authorization code redeemed again by the client it was issued to.
			 * The tokens issued for the code are revoked: refresh and opaque access
			 * tokens always, JWT access tokens with `revocableJwtAccessTokens`.
			 */
			type: "authorization_code";
			reason: "reuse_detected";
			/**
			 * The code's grant. With `revocableJwtAccessTokens`, its JWT access
			 * tokens carry it as `grant_id`.
			 */
			grantId: string;
	  }
);

/**
 * Infers the user shape passed to OAuth provider claim callbacks.
 *
 * Keeps `User & Record<string, unknown>` when `AuthOptions` is omitted so
 * existing callers are unaffected, and resolves `User<...>` (including
 * `additionalFields` and plugin-defined user fields) when `AuthOptions` is
 * narrowed.
 */
export type InferOAuthUser<
	AuthOptions extends BetterAuthOptions = BetterAuthOptions,
> = BetterAuthOptions extends AuthOptions
	? User & Record<string, unknown>
	: User<AuthOptions["user"], AuthOptions["plugins"]>;

type ExtractClaimUser<Callback> =
	NonNullable<Callback> extends (info: infer Info) => unknown
		? Info extends { user?: infer U }
			? Exclude<U, null | undefined> extends User
				? Exclude<U, null | undefined>
				: User & Record<string, unknown>
			: User & Record<string, unknown>
		: User & Record<string, unknown>;

/**
 * Accepts an `OAuthOptions` object whose claim callbacks take any `User`
 * subtype (for example a pre-typed `OAuthOptions<Scope[], typeof authOptions>`
 * passed to `oauthProvider(opts)` without the second argument).
 */
export type OAuthOptionsWithCustomUser<
	O,
	Scopes extends readonly Scope[] = Scope[],
> = Omit<
	OAuthOptions<Scopes>,
	"customUserInfoClaims" | "customIdTokenClaims" | "customAccessTokenClaims"
> & {
	customUserInfoClaims?: (info: {
		user: ExtractClaimUser<
			O extends { customUserInfoClaims?: infer C } ? C : undefined
		>;
		scopes: Scopes;
		jwt: JWTPayload;
		requestedClaims: string[];
		grantId?: string;
	}) => Awaitable<Record<string, any>>;
	customIdTokenClaims?: (info: {
		user: ExtractClaimUser<
			O extends { customIdTokenClaims?: infer C } ? C : undefined
		>;
		scopes: Scopes;
		metadata?: Record<string, any>;
		grantId?: string;
	}) => Awaitable<Record<string, any>>;
	customAccessTokenClaims?: (info: {
		user?: ExtractClaimUser<
			O extends { customAccessTokenClaims?: infer C } ? C : undefined
		> | null;
		referenceId?: string;
		scopes: Scopes;
		resources?: string[];
		metadata?: Record<string, any>;
		grantId?: string;
	}) => Awaitable<Record<string, any>>;
};

export interface OAuthOptions<
	Scopes extends readonly Scope[] = InternallySupportedScopes[],
	AuthOptions extends BetterAuthOptions = BetterAuthOptions,
> {
	/**
	 * Custom schema definitions
	 */
	schema?: InferOptionSchema<typeof schema>;
	/**
	 * The scopes that the client is allowed to request.
	 * Must contain "openid" to be considered an OIDC server,
	 * otherwise it is just an OAuth server.
	 *
	 * @see https://openid.net/specs/openid-connect-core-1_0.html#ScopeClaims
	 * @default
	 * ```ts
	 * ["openid", "profile", "email", "offline_access"]
	 * ```
	 */
	scopes?: Scopes;
	/**
	 * Require every request to `/oauth2/authorize` to include the `openid`
	 * scope, so the provider only serves OpenID Connect requests there.
	 *
	 * Once the client and `redirect_uri` are validated, a request without
	 * `openid`, including one with no `scope` parameter at all, is redirected to
	 * the `redirect_uri` with `invalid_scope`. Without this option, a request
	 * without `openid` is served as plain OAuth, unless it carries the OpenID
	 * Connect `claims` parameter, which is rejected without `openid`. A request
	 * with no `scope` falls back to the client's registered `scopes`, then to the provider's
	 * `scopes`.
	 *
	 * The option does not apply to a device authorization request at
	 * `/device/code`.
	 *
	 * Requires `openid` to be in `scopes`.
	 *
	 * @see https://openid.net/specs/openid-connect-core-1_0.html#AuthRequest
	 * @default false
	 */
	requireOpenId?: boolean;
	/**
	 * Validates an OAuth authorization request's redirect URI. Without this
	 * option, the URI must match one registered for the client, except that
	 * a registered native HTTP loopback URI may use a different port.
	 *
	 * The callback runs for every client and also controls whether early
	 * authorization errors may be sent to the requested URI. Returning `true`
	 * accepts the URI even when `defaultResult` is `false`; returning `false`
	 * or throwing rejects it. Client registration is unchanged.
	 *
	 * The preview example assumes only trusted clients can register its
	 * production callback URI.
	 *
	 * @example
	 * ```ts
	 * oauthProvider({
	 *   validateRedirectUri: (uri, registeredUris, defaultResult) => {
	 *     if (defaultResult) return true;
	 *     if (!registeredUris.includes("https://app.example.com/api/auth/callback")) {
	 *       return false;
	 *     }
	 *     if (uri.includes("#")) return false;
	 *     try {
	 *       const url = new URL(uri);
	 *       return (
	 *         url.protocol === "https:" &&
	 *         url.username === "" &&
	 *         url.password === "" &&
	 *         url.hostname.endsWith(".preview.example.com") &&
	 *         url.port === "" &&
	 *         url.pathname === "/api/auth/callback" &&
	 *         url.search === ""
	 *       );
	 *     } catch {
	 *       return false;
	 *     }
	 *   },
	 * })
	 * ```
	 *
	 * Custom acceptance relaxes the exact matching required by RFC 9700 §2.1.
	 * Accept only callback hosts you control. For pairwise subject identifiers,
	 * custom-validated URIs use the sector derived from the client's registered
	 * redirect URIs, not their own host.
	 *
	 * @see https://www.better-auth.com/docs/plugins/oauth-provider/clients#custom-redirect-uri-validation
	 *
	 * @param redirectUri - The redirect_uri from the authorization request
	 * @param registeredUris - Registered redirect URIs for the client
	 * @param defaultResult - Result of built-in redirect URI matching
	 * @returns `true` to accept the URI, or `false` to reject it
	 */
	validateRedirectUri?: (
		redirectUri: string,
		registeredUris: readonly string[],
		defaultResult: boolean,
	) => Awaitable<boolean>;
	/**
	 * Allows `http:` redirect URIs that the default policy rejects.
	 *
	 * By default, `http:` redirect and post-logout redirect URIs are accepted
	 * only on loopback hosts, and web clients cannot use loopback hosts at all.
	 * When the default policy rejects an `http:` URI, this callback decides:
	 * return `true` to accept it. It applies to client registration and
	 * updates, the authorize endpoint, and the end-session endpoint. A callback
	 * that throws rejects the URI, and URIs with credentials are always
	 * rejected. Web clients on loopback hosts must match the registered port.
	 *
	 * Use it for deployments served over plain HTTP on a private network, or
	 * for web clients on `localhost` during development. Plain HTTP exposes
	 * authorization codes to anyone on the network path, so accept only origins
	 * you control.
	 *
	 * @example
	 * ```ts
	 * oauthProvider({
	 *   allowInsecureRedirectUri: (url) => url.origin === "http://192.168.1.50:8000",
	 * })
	 * ```
	 *
	 * @param url - The parsed `http:` redirect URI
	 * @returns `true` to accept the URI
	 */
	allowInsecureRedirectUri?: (url: URL) => boolean;
	/**
	 * Protected resources the AS issues access tokens for. Promotes the
	 * resource model into a first-class persisted entity with per-resource
	 * token policy.
	 *
	 * - String form: each string becomes an `oauthResource` row using plugin-level
	 *   defaults.
	 * - Object form: explicit per-resource policy (TTL, signing alg, scope
	 *   allowlist, custom claims, sender-constraint requirements).
	 *   `allowedScopes` may be omitted for no scope restriction, or set to a
	 *   non-empty string array as an allowlist. An empty array (`[]`) is rejected
	 *   (use `disabled: true` to stop issuing tokens).
	 *
	 * Seeding is keyed by `identifier`. Behavior on re-seed is controlled by
	 * {@link OAuthOptions.resourceSeedMode}.
	 *
	 * @see RFC 8707 — `identifier` is the `resource` parameter value
	 * @example
	 * ```ts
	 * resources: [
	 *   { identifier: "https://api.example.com/admin", accessTokenTtl: 300,
	 *     allowedScopes: ["admin:read", "admin:write"] },
	 *   "https://api.example.com/public",
	 * ]
	 * ```
	 */
	resources?: Array<string | OAuthResourceInput>;
	/**
	 * Controls whether boot-time `resources` config overwrites DB-edited rows.
	 *
	 * - `"insertOnly"` (default, safe): only inserts rows whose `identifier` is
	 *   not already present. Existing rows are untouched — admin edits via CRUD
	 *   are never reverted on restart.
	 * - `"merge"`: inserts missing rows; updates only fields present in the
	 *   config object for existing rows.
	 * - `"overwrite"`: inserts missing rows; replaces existing rows with the
	 *   config values. Use only when the config is the source of truth.
	 *
	 * Defaults to the safe option to prevent accidental policy reverts in
	 * production deployments.
	 *
	 * @default "insertOnly"
	 */
	resourceSeedMode?: "insertOnly" | "merge" | "overwrite";
	/**
	 * How long a finished `resources` seed is remembered, so later requests
	 * skip its database read.
	 *
	 * - `"adapter"` (default): per database adapter object. An instance built
	 *   once and reused seeds once.
	 * - `"process"`: for the life of the process, per seeded entry. Use it
	 *   when Better Auth is built per request with a new database client each
	 *   time (for example on Cloudflare Workers), where `"adapter"` reads the
	 *   table on every request. Only safe when every instance in the process
	 *   uses the same database: an instance on another database with the same
	 *   `resources` skips its seed.
	 *
	 * This option is a stopgap. It is superseded by the planned change that
	 * stops `init` from accessing the database to seed configured resources,
	 * and can be removed when that ships. The `next` branch (1.8) carries the
	 * same option with the same name, type, and default.
	 *
	 * @see https://github.com/better-auth/better-auth/issues/11725
	 * @default "adapter"
	 */
	resourceSeedScope?: "adapter" | "process";
	/**
	 * Access-token format for resources that do not set their own. A resource's
	 * `accessTokenFormat` replaces the default. A JWT needs a request that names
	 * a `resource` and the JWT plugin; other requests receive opaque tokens.
	 *
	 * @example
	 * ```ts
	 * resourceDefaults: { accessTokenFormat: "opaque" },
	 * resources: [
	 *   "https://internal.example.com",
	 *   { identifier: "https://api.example.com", accessTokenFormat: "jwt" },
	 * ]
	 * ```
	 */
	resourceDefaults?: OAuthResourceDefaults;
	/**
	 * Opt-in cache membership for resources by `identifier`. Mirrors the
	 * {@link OAuthOptions.cachedTrustedClients} pattern.
	 *
	 * Cached resources are invalidated on every CRUD write. Resources not in
	 * this set are looked up from the DB on every request — the safe default
	 * when admins edit rows through external tooling.
	 */
	cachedResources?: Set<string>;
	/**
	 * When true, `/oauth2/token` and `/oauth2/authorize` require the client to be
	 * linked to every requested resource via `oauthClientResource`. When false,
	 * clients implicitly have access to all enabled resources.
	 *
	 * Defaults to `true`, enabling per-client validation per RFC 8707 §3. An
	 * explicit `false` keeps all enabled resources requestable by any client.
	 *
	 * The resolved value is logged at plugin init so admins see which default
	 * applied.
	 */
	enforcePerClientResources?: boolean;
	/**
	 * Resource identifiers linked to every newly registered OAuth client.
	 *
	 * Each value must also be present in {@link OAuthOptions.resources}.
	 */
	clientRegistrationDefaultResources?: readonly string[];
	/**
	 * Resource identifiers an explicit DCR `resources` extension may request.
	 *
	 * The effective allowlist is the union of this list and
	 * {@link OAuthOptions.clientRegistrationDefaultResources}. Each value must
	 * also be present in {@link OAuthOptions.resources}. When both registration
	 * resource options are omitted, explicit resource requests are rejected.
	 */
	clientRegistrationAllowedResources?: readonly string[];
	/**
	 * Customize how a resource `identifier` is validated when resources are
	 * created via CRUD or DCR. The default rejects non-URI identifiers per
	 * RFC 8707 §2 (absolute URI, no fragment). Override only for trusted
	 * internal use cases.
	 *
	 * @default RFC 8707 strict URI validator
	 */
	identifierValidator?: (identifier: string) => Awaitable<boolean>;
	/**
	 * RBAC on OAuth resources. Mirrors {@link OAuthOptions.clientPrivileges}.
	 *
	 * Gates the admin resource CRUD endpoints. Return `false` (or `undefined`)
	 * to deny the action.
	 */
	resourcePrivileges?: (context: {
		headers: Headers;
		action:
			| "create"
			| "read"
			| "update"
			| "delete"
			| "list"
			| "link"
			| "unlink";
		user?: User & Record<string, unknown>;
		session?: Session & Record<string, unknown>;
		resourceId?: string;
	}) => Awaitable<boolean | undefined>;
	/**
	 * Automatically cache trusted clients by client_id.
	 * Clients are cached at request.
	 *
	 * Additionally, cached trusted clients are immutable
	 * through the CRUD endpoints.
	 */
	cachedTrustedClients?: Set<string>;
	/**
	 * The amount of time in seconds that the access token is valid for.
	 *
	 * May also be a function, evaluated each time a user grant is issued or
	 * refreshed, so the lifetime can be decided per grant rather than once per
	 * process. It receives the user, the client, the scopes, and the grant type,
	 * never anything read from the token request, so a client cannot obtain a
	 * longer token by asking for one.
	 *
	 * The resolver returns a number of seconds. A result that is not a finite
	 * number of at least one second falls back to 1 hour, or to
	 * {@link OAuthOptions.accessTokenMaxExpiresIn} when that is lower. A result
	 * above {@link OAuthOptions.accessTokenMaxExpiresIn} is lowered to it.
	 * Throwing fails the token request.
	 *
	 * Client-credentials (machine-to-machine) grants are unaffected and continue to
	 * use {@link OAuthOptions.m2mAccessTokenExpiresIn}.
	 *
	 * @default 3600 (1 hour) - Industry standard
	 *
	 * @example
	 * ```ts
	 * accessTokenExpiresIn: ({ scopes }) =>
	 * 	scopes.includes("write:payments") ? 300 : 3600,
	 * ```
	 */
	accessTokenExpiresIn?: number | AccessTokenExpiresInResolver<Scopes>;
	/**
	 * The longest access token lifetime in seconds that an
	 * {@link OAuthOptions.accessTokenExpiresIn} function may return.
	 *
	 * The grant revocation entry and the record of a redeemed authorization code
	 * must outlast every access token, so they last this long when
	 * `accessTokenExpiresIn` is a function. Raise it to let the function return
	 * more than 1 hour. A larger value also keeps those entries longer.
	 *
	 * Ignored when `accessTokenExpiresIn` is a number, which is its own bound.
	 *
	 * @default 3600 (1 hour)
	 */
	accessTokenMaxExpiresIn?: number;
	/**
	 * The amount of time in seconds that a client
	 * credentials grant access token is valid for.
	 *
	 * @default 3600 (1 hour)
	 */
	m2mAccessTokenExpiresIn?: number;
	/**
	 * The amount of time in seconds that id token is valid for.
	 *
	 * @default 36000 (10 hours) - Recommended by the OIDC spec
	 */
	idTokenExpiresIn?: number;
	/**
	 * The amount of time in seconds that the refresh token is valid for.
	 * Typical industry standard is 30 days
	 *
	 * @default 2592000 (30 days)
	 */
	refreshTokenExpiresIn?: number;
	/**
	 * Seconds that a rotated refresh token can be reused to receive the same
	 * token response for the same effective scopes, requested resources, and
	 * sender constraint.
	 *
	 * Matching reuse inside this interval is treated as refresh-response replay,
	 * not refresh-token replay. Overlapping in-flight refresh requests with the
	 * same token are included: the CAS loser waits for the winner's stored
	 * replay, for at most 5 seconds, instead of returning `invalid_grant`.
	 * Set to `0` to treat any rotated refresh token reuse as replay.
	 *
	 * @default 0
	 */
	refreshTokenReuseInterval?: number;
	/**
	 * The amount of time in seconds that the authorization code is valid for.
	 *
	 * @default 600 (10 minutes) - Recommended by the OIDC spec
	 */
	codeExpiresIn?: number;
	/**
	 * Create access token expirations based on scope.
	 *
	 * This is useful for higher-privilege scopes that
	 * require shorter expiration times. The earliest
	 * expiration will take precedence. If not specified,
	 * the default will take place.
	 *
	 * Note: values should be lower than the defaults
	 * `accessTokenExpiresIn` and `m2mAccessTokenExpiresIn`
	 *
	 * @example
	 * { "write:payments": "5m", "read:payments": "30m" }
	 */
	scopeExpirations?: {
		[K in Scopes[number]]?: number | string | Date;
	};
	/**
	 * Maximum lifetime in seconds for client assertion JWTs
	 * used with `private_key_jwt` authentication.
	 *
	 * @default 300 (5 minutes)
	 */
	assertionMaxLifetime?: number;
	/**
	 * The `aud` values accepted in client assertion JWTs, such as
	 * `private_key_jwt` assertions, at every endpoint that authenticates a
	 * client.
	 *
	 * - `"issuer"`: the assertion's `aud` must be this server's issuer
	 *   identifier and nothing else, as RFC 10070 §4 and §5 require.
	 * - `"issuer-or-endpoint"`: the behavior before 1.8, kept for clients that
	 *   still sign for an endpoint. It accepts the URL of the endpoint called,
	 *   the issuer, and at the PAR endpoint also the token endpoint URL. Any one
	 *   of them may match. This is a transitional setting. It is weaker, because
	 *   it leaves clients open to audience injection. Move your
	 *   clients to the issuer and then remove it.
	 *
	 * `POST /oauth2/client/rotate-keys` accepts only its own URL in either mode.
	 *
	 * @default "issuer"
	 */
	assertionAudience?: "issuer" | "issuer-or-endpoint";
	/**
	 * Seconds of clock skew accepted on a `private_key_jwt` assertion's `nbf`,
	 * `exp`, and `iat`, and added to how long its `jti` is remembered.
	 *
	 * Set this when a client's clock runs a few seconds ahead of or behind this
	 * server and its assertions fail with `client assertion signature
	 * verification failed`. The default of `0` accepts no skew.
	 *
	 * Values above `60` are treated as `60`. Negative and non-finite values are
	 * treated as `0`.
	 *
	 * @default 0
	 */
	assertionClockTolerance?: number;
	/**
	 * Lets a confidential `private_key_jwt` client replace its own inline `jwks`
	 * at `POST /oauth2/client/rotate-keys`, authenticated by a client assertion
	 * signed with one of its current keys. No user session is involved.
	 *
	 * Clients that publish their keys at a `jwks_uri` rotate them there, so they
	 * cannot use this endpoint.
	 *
	 * Each rotation assertion must be single-use, so the provider refuses to
	 * start with this enabled on the memory adapter or with
	 * `advanced.database.generateId: "serial"`, neither of which enforces it.
	 *
	 * @default false
	 */
	allowClientKeyRotation?: boolean;
	/**
	 * Allows /oauth2/public-client-prelogin endpoint to be
	 * requestable prior to login via a valid oauth_query.
	 * The requested `client_id` must match the signed query's.
	 */
	allowPublicClientPrelogin?: boolean;
	/**
	 * Allow unauthenticated dynamic client registration.
	 *
	 * When enabled, the `/oauth2/register` endpoint accepts requests
	 * without a session. Public clients use
	 * `token_endpoint_auth_method: "none"`; confidential clients receive a
	 * one-time `client_secret` in the registration response.
	 *
	 * For verified client discovery (MCP), consider installing the
	 * `@better-auth/cimd` plugin, which verifies client identity through
	 * domain ownership via Client ID Metadata Documents.
	 *
	 * @default false
	 */
	allowUnauthenticatedClientRegistration?: boolean;
	/**
	 * Allow dynamic client registration (RFC 7591) at `POST /oauth2/register`.
	 *
	 * Once enabled, a registration request is authorized through one of three
	 * modes:
	 * - session-backed: a logged-in user with client-create privileges.
	 * - token-backed: a valid initial access token, when
	 *   {@link OAuthOptions.validateInitialAccessToken} is defined.
	 * - open: unauthenticated registration, when
	 *   {@link OAuthOptions.allowUnauthenticatedClientRegistration}
	 *   is enabled.
	 *
	 * @default false
	 */
	allowDynamicClientRegistration?: boolean;
	/**
	 * Validates an RFC 7591 initial access token for protected dynamic client
	 * registration, read from the `Authorization: Bearer <token>` header on
	 * `POST /oauth2/register`.
	 *
	 * Return an {@link InitialAccessTokenAuthorization} (optionally carrying a
	 * `referenceId` owner) to authorize the registration, or `false` to reject
	 * the token. Defining this callback enables the token-backed registration
	 * mode; while it is undefined, a Bearer token presented to the endpoint is
	 * rejected rather than downgraded to open registration.
	 *
	 * `clientMetadata` is the schema-validated request body. It is self-asserted
	 * (RFC 7591 §5) and not yet semantically validated, so a request authorized
	 * here may still be rejected by a later metadata check. Compare the token in
	 * constant time; issuance, storage, expiration, and revocation are
	 * deployment-specific in RFC 7591 and belong in your application.
	 *
	 * `headers` is the raw request `Headers`, available to correlate the token
	 * with other request context (a tenant header, a forwarded client identity).
	 *
	 * With the `bearer` plugin enabled, a Bearer value that resolves to a valid
	 * user session is handled as that session, not as an initial access token.
	 *
	 * @see InitialAccessTokenAuthorization
	 */
	validateInitialAccessToken?: (context: {
		initialAccessToken: string;
		headers: Headers;
		clientMetadata: ClientRegistrationRequest;
	}) => Awaitable<InitialAccessTokenAuthorization | false>;
	/**
	 * OAuth/OIDC extension points used by companion plugins to add protocol
	 * grants, client authentication methods, metadata, claims, and client-id
	 * discovery without modifying oauth-provider core for each RFC.
	 *
	 * Extension plugins should prefer `extendOAuthProvider(ctx, extension)` in
	 * their `init()` hook so users can compose plugins declaratively. Plugins
	 * such as `@better-auth/cimd` contribute their client discovery this way.
	 */
	extensions?: OAuthProviderExtension[];
	/**
	 * Baseline scope capabilities persisted for dynamically discovered and
	 * dynamically registered clients.
	 *
	 * A client's registration request may ask for a subset, but that request is
	 * not an authorization grant. Better Auth validates the requested subset,
	 * then persists the deduplicated union of this list and
	 * {@link OAuthOptions.clientRegistrationAllowedScopes} so a later user
	 * authorization can step up within the operator-approved capability set.
	 *
	 * When set, an authorization request that omits `scope` receives only the
	 * client's scopes that are also in this list (RFC 6749 §3.3). When unset,
	 * such a request receives every scope the client may request. With
	 * {@link OAuthOptions.requireOpenId} enabled, omitting `scope` fails with
	 * `invalid_scope` before these defaults apply.
	 *
	 * @default scopes
	 */
	clientRegistrationDefaultScopes?: Scopes;
	/**
	 * Additional scope capabilities for dynamically discovered and dynamically
	 * registered clients. The effective client capability set is the
	 * deterministic, deduplicated union with
	 * {@link OAuthOptions.clientRegistrationDefaultScopes}.
	 *
	 * Any registration metadata `scope` must be a subset of that effective set.
	 * It does not narrow the persisted capability set or grant those scopes to a
	 * user. If both registration scope options are omitted, {@link OAuthOptions.scopes}
	 * is the effective set.
	 *
	 * @default []
	 */
	clientRegistrationAllowedScopes?: Scopes;
	/**
	 * Whether dynamically registered confidential clients require PKCE by default.
	 *
	 * This is server-owned registration policy. Dynamic client registration does
	 * not accept `require_pkce` from the client request, and public clients or
	 * authorization requests with `offline_access` still require PKCE unless the
	 * confidential OIDC request includes both `openid` and `nonce`.
	 *
	 * @default true
	 */
	clientRegistrationRequirePKCE?: boolean;
	/**
	 * Whether clients created through dynamic client registration, a Client
	 * ID Metadata Document, or `createOAuthClient` may use RP-Initiated Logout
	 * at `/oauth2/end-session`, the same permission `enable_end_session` gives
	 * an admin-created client.
	 *
	 * Pass `true` to allow it for every such client, or a function that decides
	 * per client. The decision is made once, when the client is created, and a
	 * metadata document refresh never changes it.
	 *
	 * Each `post_logout_redirect_uris` entry of an allowed client must share a
	 * scheme, host, and port with one of its `redirect_uris` (or, for a metadata
	 * document client, its `client_id`), so logout never redirects users
	 * anywhere authorization could not. Loopback hosts (`localhost`,
	 * `127.0.0.1`, `[::1]`) match on any port, and private-use URIs match on
	 * scheme and authority. Otherwise registration fails with
	 * `invalid_client_metadata`. The same rule applies to entries an owner adds
	 * through `updateOAuthClient` to any client allowed to log out.
	 *
	 * @see https://better-auth.com/docs/plugins/oauth-provider/openid-connect#registered-clients
	 *
	 * @default false
	 */
	clientRegistrationEnableEndSession?:
		| boolean
		| ((input: ClientRegistrationEndSessionInput) => Awaitable<boolean>);
	/**
	 * Default `application_type` for dynamic client registrations that omit the
	 * field.
	 *
	 * - `"web"`: the OIDC Registration §2 default. Omitted `application_type` is
	 *   treated as `web`, so custom-scheme and loopback redirect URIs are
	 *   rejected.
	 * - `"native"`: omitted `application_type` is treated as `native`.
	 * - `"infer"`: omitted `application_type` is treated as `native` when any
	 *   `redirect_uris` entry uses a non-http(s) scheme or is `http` on
	 *   `localhost`, `127.0.0.1`, or `[::1]`; otherwise `web`. Every redirect URI
	 *   of an inferred native client is then validated against the native rules.
	 *   Lets native MCP clients that omit `application_type` (for example Cursor,
	 *   or older Claude Code releases with an `http://127.0.0.1` callback)
	 *   register without loosening web-client redirect policy.
	 *
	 * An `application_type` the client actually sends is never overridden.
	 * Applies only to dynamic client registration; managed clients and Client ID
	 * Metadata Documents are unaffected.
	 *
	 * @default "web"
	 */
	clientRegistrationDefaultApplicationType?: "web" | "native" | "infer";
	/**
	 * How long a dynamically created confidential client
	 * should last for.
	 *
	 * - If a `number` is passed as an argument it is used as the claim directly.
	 * - If a `Date` instance is passed as an argument it is converted to unix timestamp and used as the
	 *   claim.
	 * - If a `string` is passed as an argument it is resolved to a time span, and then added to the
	 *   current unix timestamp and used as the claim.
	 *
	 * Format used for time span should be a number followed by a unit, such as "5 minutes" or "1
	 * day".
	 *
	 * Valid units are: "sec", "secs", "second", "seconds", "s", "minute", "minutes", "min", "mins",
	 * "m", "hour", "hours", "hr", "hrs", "h", "day", "days", "d", "week", "weeks", "w", "year",
	 * "years", "yr", "yrs", and "y". It is not possible to specify months. 365.25 days is used as an
	 * alias for a year.
	 *
	 * If the string is suffixed with "ago", or prefixed with a "-", the resulting time span gets
	 * subtracted from the current unix timestamp. A "from now" suffix can also be used for
	 * readability when adding to the current unix timestamp.
	 *
	 * @default - undefined (does not expire)
	 */
	clientRegistrationClientSecretExpiration?: number | string | Date;
	/**
	 * Returns the reference id which owns the oauth clients.
	 *
	 * For example, it can be an organization, team, etc.
	 * When provided, user_id of the client will be undefined
	 * and the owner is defined under the field `reference_id`.
	 *
	 * With the organization plugin: @example ({ session }) => {
	 * 	return session?.activeOrganizationId;
	 * }
	 */
	clientReference?: (context: {
		user?: User & Record<string, unknown>;
		session?: Session & Record<string, unknown>;
	}) => Awaitable<string | undefined>;
	/**
	 * RBAC on OAuth Clients.
	 *
	 * Provides context to help determine if a user can perform
	 * a specific action.
	 */
	clientPrivileges?: (context: {
		headers: Headers;
		action:
			| "create"
			| "read"
			| "update"
			| "delete"
			| "list"
			| "rotate"
			| "configure-client-credentials-scopes";
		user?: User & Record<string, unknown>;
		session?: Session & Record<string, unknown>;
		/**
		 * The `client_id` from the request, for actions on an existing client.
		 * Absent for `create`, `list`, and scope configuration during creation.
		 * The client may not exist, and this value does not establish ownership.
		 * Client CRUD enforces ownership except when `adminUpdateOAuthClient`
		 * changes only `client_credentials_scopes`: the `update` and
		 * `configure-client-credentials-scopes` decisions can authorize access
		 * to another owner's client.
		 */
		clientId?: string;
	}) => Awaitable<boolean | undefined>;
	/**
	 * Grant types supported by the token endpoint
	 *
	 * @default
	 * ["authorization_code", "client_credentials", "refresh_token"]
	 */
	grantTypes?: GrantType[];
	/**
	 * The URL to the login page. This is used if the client requests the `login`
	 * prompt.
	 */
	loginPage: string;
	/**
	 * A URL to the consent page where the user will be redirected if the client
	 * requests consent.
	 *
	 * After the user consents, they should be redirected by the client to the
	 * `redirect_uri` with the authorization code.
	 *
	 * When the server redirects the user to the consent page, it will include the
	 * following query parameters:
	 *
	 * - `client_id` - The ID of the client.
	 * - `scope` - The requested scopes.
	 * - `claims` - The OIDC claims request, when the client requested specific
	 *   claims. Consent pages should surface `claims.userinfo` names alongside
	 *   scopes because accepted UserInfo claims can affect the UserInfo response.
	 * - `code` - The authorization code.
	 *
	 * once the user consents, you need to call the `/oauth2/consent` endpoint
	 * with the code and `accept: true` to complete the authorization. Include a
	 * `claims` object if the user accepted only some requested UserInfo claims.
	 * The endpoint will then return the client to the `redirect_uri` with the
	 * authorization code.
	 *
	 * @example
	 * ```ts
	 * consentPage: "/consent"
	 * ```
	 */
	consentPage: string;
	/**
	 * Sign Up page settings associated with `prompt: "create"`
	 * @see https://openid.net/specs/openid-connect-prompt-create-1_0.html
	 */
	signup?: {
		/**
		 * A URL to the Sign Up page where the user will be redirected
		 * to continue a signup flow.
		 *
		 * Upon completion of signup, you need to call the `/oauth2/continue`
		 * with `created: true` to continue the login flow.
		 *
		 * @default loginPage
		 * @example `/sign-up`
		 */
		page?: string;
		/**
		 * To add registration steps, specify the page(s) to redirect to.
		 *
		 * Note: the account would need to be logged in (or selected)
		 * to specify steps.
		 *
		 * If true, user with redirect to `page`.
		 * If string, user with redirect to the page specified by string.
		 * If false, user has completed registration and will continue auth flow.
		 *
		 * @param context
		 */
		shouldRedirect?: (context: {
			headers: Headers;
			user: User & Record<string, unknown>;
			session: Session & Record<string, unknown>;
			scopes: Scopes;
			/** A copy of the validated authorization request, including client-added parameters. */
			query: URLSearchParams;
		}) => Awaitable<boolean | string>;
	};
	/**
	 * Select Account page settings associated with `prompt: "select_account"`
	 */
	selectAccount?: {
		/**
		 * A URL to the account selection page where the user will be redirected if
		 * the user must select an account (eg. multi-session).
		 *
		 * Once the user selects an account, you need to call the `/oauth2/continue`
		 * with `selected: true` to continue the login flow.
		 *
		 * @default loginPage
		 */
		page?: string;
		/**
		 * Checks to see if an account needs selection
		 * for the `/oauth2/authorize` endpoint.
		 *
		 * @returns
		 * - `true`: account is not selected and needs selection
		 * - `false`: intended user or account already selected
		 */
		shouldRedirect: (context: {
			headers: Headers;
			user: User & Record<string, unknown>;
			session: Session & Record<string, unknown>;
			scopes: Scopes;
			/** A copy of the validated authorization request, including client-added parameters. */
			query: URLSearchParams;
		}) => Awaitable<boolean>;
	};
	/**
	 * Post login page settings
	 */
	postLogin?: {
		/**
		 * The page `shouldRedirect` should redirect to.
		 */
		page: string;
		/**
		 * A value to tie to the consent reference_id. Consent is stored
		 * per reference; `undefined` or `""` uses consent given without one.
		 *
		 * Note that YOU must fail in this function if the requested
		 * scope doesn't have a reference id and it should.
		 */
		consentReferenceId: (context: {
			user: User & Record<string, unknown>;
			session: Session & Record<string, unknown>;
			scopes: Scopes;
			/** A copy of the validated authorization request, including client-added parameters. */
			query: URLSearchParams;
			/**
			 * Set only when the user accepts. `referenceId` is the `reference_id`
			 * they chose: check they may consent for it before returning it.
			 */
			consent?: { referenceId?: string };
		}) => Awaitable<string | undefined>;
		/**
		 * After login and before consent, request the user to
		 * select an additional choice for `/oauth2/authorize`.
		 * For example, allow selection of an organization or team.
		 *
		 * Upon selection of a specific account, use `/oauth2/continue`
		 * with `postLogin: true` to continue the login flow. The continue
		 * request runs `shouldRedirect` again with `isContinuation: true`.
		 *
		 * @returns
		 * - `true`: account is not selected and needs selection
		 * - `false`: intended user or account selected
		 */
		shouldRedirect: (context: {
			headers: Headers;
			user: User & Record<string, unknown>;
			session: Session & Record<string, unknown>;
			scopes: Scopes;
			/** A copy of the validated authorization request, including client-added parameters. */
			query: URLSearchParams;
			/**
			 * `true` when the user returns from `page` through `/oauth2/continue`.
			 * The client chooses to send that request, so it does not prove a
			 * selection was made: validate the session before returning `false`.
			 */
			isContinuation: boolean;
		}) => Awaitable<boolean>;
	};
	/**
	 * Format your refresh tokens the returned to oauth clients.
	 * For example with JWE encryption/decryption logic.
	 *
	 * If you changed the format after production deployment,
	 * ensure that the prior version can still be decoded.
	 *
	 * NOTE: `prefix.refreshToken` is internally handled,
	 * so `token` only contains the stored database token.
	 */
	formatRefreshToken?: {
		/**
		 * Custom session token format sent to client.
		 */
		encrypt: (token: string, sessionId?: string) => Awaitable<string>;
		/**
		 * Decodes the custom session token.
		 *
		 * Introspection and revocation also pass values that are not refresh
		 * tokens, such as an access token or an unknown string. For a value the
		 * format cannot decode, throw an `APIError` with status 400 or a JOSE
		 * error, as `compactDecrypt` does. The endpoint then treats it as an
		 * unknown token. A key set failure (`JWKSTimeout`, `JWKSInvalid`, or
		 * `JWKSMultipleMatchingKeys`) and any other error are treated as a
		 * failure of the decoder and return a server error.
		 *
		 * @returns {string | undefined} sessionId - if returned,
		 * should be same as the one received in `encode`.
		 * There is an added benefit that updates to the session occur
		 * via id instead of token.
		 * @returns {string} token - should be same as the one
		 * received in `encode`
		 */
		decrypt: (
			token: string,
		) => Awaitable<{ sessionId?: string; token: string }>;
	};
	/**
	 * Store the client secret in your database in a secure way
	 * Note: This will not affect the client secret sent to the user,
	 * it will only affect the client secret stored in your database
	 *
	 * When disableJwtPlugin = false (recommended):
	 * - "hashed" - The client secret is hashed using the `hash` function.
	 * - {
	 * 	hash: (clientSecret: string) => Awaitable<string>,
	 * 	verify?: (clientSecret: string, storedHash: string) => Awaitable<boolean>
	 * } - A function that hashes the client secret.
	 *
	 * When disableJwtPlugin = true:
	 * - "encrypted" - The client secret is encrypted using the `encrypt` function.
	 * - {
	 * 	encrypt: (clientSecret: string) => Awaitable<string>,
	 * 	decrypt: (storedSecret: string) => Awaitable<string>
	 * } - A function that encrypts and decrypts the client secret.
	 *
	 * @default
	 * options.disableJwtPlugin ? "encrypted" : "hashed"
	 */
	storeClientSecret?:
		| "hashed"
		| "encrypted"
		| {
				hash: (clientSecret: string) => Awaitable<string>;
				verify?: (
					clientSecret: string,
					storedHash: string,
				) => Awaitable<boolean>;
		  }
		| {
				encrypt: (clientSecret: string) => Awaitable<string>;
				decrypt: (storedSecret: string) => Awaitable<string>;
		  };
	/**
	 * Storage method of opaque access tokens and refresh tokens on your database.
	 *
	 * - "hashed" - The client secret is hashed using the `hash` function.
	 * - {
	 * 	hash: (token: string, type: StoreTokenType) => Awaitable<string>
	 * } - A function that hashes the token
	 *
	 * @default "hashed"
	 */
	storeTokens?:
		| "hashed"
		| { hash: (token: string, type: StoreTokenType) => Awaitable<string> };
	/**
	 * Custom claims provided at the OIDC `userinfo` endpoint.
	 *
	 * @param info - context that may be useful when creating custom claims
	 * @returns Additional claims for userinfo request
	 */
	customUserInfoClaims?: (info: {
		/** The user object */
		user: InferOAuthUser<AuthOptions>;
		/** The scopes from the access token used
		 * in the /userinfo request (matches jwt.scopes) */
		scopes: Scopes;
		/** The access token payload used in the /userinfo request */
		jwt: JWTPayload;
		/**
		 * Claim names explicitly requested through the OIDC `claims.userinfo`
		 * authorization request parameter.
		 */
		requestedClaims: string[];
		/**
		 * The grant ID of the presented access token. Undefined for a JWT
		 * access token unless `revocableJwtAccessTokens` is on.
		 */
		grantId?: string;
	}) => Awaitable<Record<string, any>>;
	/**
	 * Asserts the `acr` and `amr` ID token claims for each authorization
	 * request or interaction request, such as a device code or a CIBA
	 * request, that the user approves on the provider's pages.
	 *
	 * Without this option, ID tokens issued after an approval on the
	 * provider's pages carry `acr: "0"` (OIDC level 0) and no `amr`.
	 */
	authenticationContext?: OAuthAuthenticationContextOptions<Scopes>;
	/**
	 * Custom claims attached to OIDC id tokens.
	 *
	 * To remain OIDC-compliant, claims should be
	 * namespaced with a URI. For example, a site
	 * example.com should namespace an organization at
	 * https://example.com/organization.
	 *
	 * Reserved ID token claim names (`iss`, `sub`, `aud`, `exp`, `nbf`, `iat`,
	 * `jti`, `nonce`, `sid`, `at_hash`, `c_hash`, `s_hash`, `auth_time`, `acr`,
	 * `amr`, `azp`) are stripped at issuance with a warning log. The
	 * authorization server owns these values.
	 *
	 * @param info - context that may be useful when creating custom claims
	 */
	customIdTokenClaims?: (info: {
		/** The user object if token is associated to a user. */
		user: InferOAuthUser<AuthOptions>;
		/** Scopes granted for this token */
		scopes: Scopes;
		/** oAuthClient metadata */
		metadata?: Record<string, any>;
		/**
		 * Identifies this authorization, and stays the same across refresh
		 * token rotation. Undefined for an issuance with no authorization code
		 * and no refresh token, such as client credentials.
		 */
		grantId?: string;
	}) => Awaitable<Record<string, any>>;
	/**
	 * Custom claims attached to access tokens.
	 *
	 * Claims are added for both the token and introspect endpoints.
	 *
	 * Use the user and referenceId fields to fetch
	 * for membership roles/permissions to attach for the token.
	 * Note that scopes are those that requested,
	 * permissions are what the the user can actually do which
	 * must be done in this function.
	 *
	 * @param info - context that may be useful when creating custom claims
	 */
	customAccessTokenClaims?: (info: {
		/** The user object if token is associated to a user. Null if user doesn't exist. Undefined if user not applicable. */
		user?: InferOAuthUser<AuthOptions> | null;
		/** reference of the consent/authorization */
		referenceId?: string;
		/** Scopes granted for this token */
		scopes: Scopes;
		/** The resources requested. */
		resources?: string[];
		/** oAuthClient metadata */
		metadata?: Record<string, any>;
		/**
		 * Identifies this authorization, and stays the same across refresh
		 * token rotation. Undefined for an issuance with no authorization code
		 * and no refresh token, such as client credentials.
		 */
		grantId?: string;
	}) => Awaitable<Record<string, any>>;
	/**
	 * Decides whether tokens may be issued, for every grant: the built-in
	 * grants and every extension grant that calls `issueTokens`. A refresh
	 * replayed within `refreshTokenReuseInterval` returns the earlier response
	 * without calling it. It runs after the grant is validated and the DPoP
	 * binding is resolved, and before any claim callback,
	 * `customTokenResponseFields`, or token write. See
	 * {@link OAuthBeforeTokenIssuanceInput} for which input values are live.
	 *
	 * Return to continue. Throw an `APIError` carrying an OAuth error to
	 * refuse; the token endpoint returns it unchanged and stores no token. Use
	 * `invalid_grant` (RFC 6749 §5.2) unless the grant defines a better code.
	 *
	 * An authorization code is already consumed when it runs, so a refusal is
	 * final for that code. A device code or CIBA request is consumed only after
	 * it, so a refusal leaves the request approved for another poll. A refused
	 * refresh leaves the presented refresh token usable. A DPoP proof on the
	 * request has already been used, so a retry needs a new proof.
	 */
	beforeTokenIssuance?: (
		input: OAuthBeforeTokenIssuanceInput,
	) => Awaitable<void>;
	/**
	 * Custom fields to include in the token response body.
	 *
	 * Unlike `customAccessTokenClaims` (which adds claims inside the JWT payload),
	 * this adds fields to the JSON response envelope alongside `access_token`,
	 * `token_type`, etc. The provider overwrites the standard fields
	 * (`access_token`, `token_type`, `expires_in`, `expires_at`,
	 * `refresh_token`, `scope`, `id_token`) with its own values.
	 * `issued_token_type` and `authorization_details` are reserved too, but this
	 * option does not remove them, so do not return them. It runs after
	 * `beforeTokenIssuance`, and before any token is stored.
	 *
	 * @see https://www.better-auth.com/docs/plugins/oauth-provider/reference#token-response-fields
	 *
	 * @param info - context that may be useful when creating custom fields
	 */
	customTokenResponseFields?: (info: {
		/** The grant type being processed */
		grantType: GrantType;
		/**
		 * The user, if applicable.
		 * Undefined for `client_credentials` (M2M, no user).
		 * Always present for `authorization_code` and `refresh_token`.
		 */
		user?: (User & Record<string, unknown>) | null;
		/** Scopes granted for this token */
		scopes: Scopes;
		/** oAuthClient metadata */
		metadata?: Record<string, any>;
		/**
		 * The authorization code verification value.
		 * Only present for `authorization_code` grant. Contains the original
		 * authorization request parameters (`query`), `referenceId`, `sessionId`,
		 * and the `serverContext` a plugin endpoint passed to
		 * `issueAuthorizationCode`.
		 */
		verificationValue?: VerificationValue;
		/**
		 * Identifies this authorization, and stays the same across refresh
		 * token rotation. Undefined for an issuance with no authorization code
		 * and no refresh token, such as client credentials.
		 */
		grantId?: string;
	}) => Awaitable<Record<string, unknown>>;
	/**
	 * Overrides values in the /.well-known/openid-configuration and
	 * /.well-known/oauth-authorization-server discovery documents. It can hide
	 * values, such as scopes not every client needs, and add values the
	 * provider would not derive on its own. It does not change what the server
	 * accepts.
	 */
	advertisedMetadata?: {
		/**
		 * Advertised scopes_supported located at /.well-known/openid-configuration
		 *
		 * All values must be found in the scope field
		 */
		scopes_supported?: Scopes;
		/**
		 * Advertised claims_supported located at /.well-known/openid-configuration
		 *
		 * Internally supported claims:
		 * ["sub", "iss", "aud", "exp", "iat", "sid", "scope", "azp"]
		 */
		claims_supported?: string[];
		/**
		 * Advertised token_endpoint_auth_methods_supported located at
		 * /.well-known/oauth-authorization-server and
		 * /.well-known/openid-configuration
		 *
		 * Lists exactly these methods, in this order, and advertises public-client
		 * support when the list includes `"none"`. Every method must be one the
		 * server supports: the built-in confidential methods, `"none"`, or a
		 * method contributed through `clientAuthentication` by an entry in
		 * `extensions` or by a companion plugin via `extendOAuthProvider`. The
		 * list cannot be empty or repeat a method, and the plugin throws at
		 * startup when it does. An unsupported method throws when discovery
		 * metadata is built, because companion plugins register their methods
		 * after this plugin is created.
		 *
		 * Use it when the server accepts public clients at the token endpoint but
		 * registers them itself, so `allowUnauthenticatedClientRegistration` is
		 * `false` and discovery would otherwise leave `"none"` out. Clients that
		 * follow RFC 8414 read that omission as "public clients are unsupported".
		 *
		 * Changes only what discovery advertises. It does not change which
		 * clients the token endpoint accepts, and it does not open
		 * `POST /oauth2/register`. The revocation list includes `"none"` exactly
		 * when this list does. The introspection list is not affected.
		 *
		 * @default derived: `"none"` is listed when
		 * `allowUnauthenticatedClientRegistration` is `true` or an extension
		 * contributes a `clientDiscovery`
		 */
		token_endpoint_auth_methods_supported?: TokenEndpointAuthMethod[];
	};
	/**
	 * Attach prefixes to returned token types.
	 * NOTE: The prefix is not stored in the database.
	 *
	 * Useful when also using the [API Key Plugin](../api-key/index.ts)
	 * or Secret Scanners (ie Github Secret Scanning, GitGuardian, Trufflehog).
	 *
	 * We recommend to append an underscore to make it more identifiable.
	 */
	prefix?: {
		/**
		 * Prefix on returned opaque access tokens.
		 *
		 * Additionally, we recommend you add the prefix prior to the first deployment
		 * otherwise you must utilize this with `generateOpaqueAccessToken` (storing the full
		 * encoded value on the database).
		 *
		 * @example "domain_at_"
		 * @default undefined
		 */
		opaqueAccessToken?: string;
		/**
		 * Prefix on returned refresh tokens.
		 *
		 * Additionally, we recommend you add the prefix prior to the first deployment
		 * otherwise you must utilize this with `generateRefreshToken` (storing the full
		 * encoded value on the database).
		 *
		 * @example "domain_rt_"
		 * @default undefined
		 */
		refreshToken?: string;
		/**
		 * Prefix on returned client secrets.
		 *
		 * Additionally, we recommend you add the prefix prior to the first deployment
		 * otherwise you must utilize this with `generateClientSecret` (storing the full
		 * encoded value on the database).
		 *
		 * @example "domain_cs_"
		 * @default undefined
		 */
		clientSecret?: string;
	};
	/**
	 * Custom function to generate a client ID.
	 *
	 * @default
	 * generateRandomString(32, "A-Z", "a-z")
	 */
	generateClientId?: () => string;
	/**
	 * Custom function to generate a client secret.
	 *
	 * @default
	 * generateRandomString(32, "A-Z", "a-z")
	 */
	generateClientSecret?: () => string;
	/**
	 * Generate a unique access token to save on the database.
	 *
	 * @default
	 * generateRandomString(32, "A-Z", "a-z")
	 */
	generateOpaqueAccessToken?: () => Awaitable<string>;
	/**
	 * Generate a unique refresh token to save on the database.
	 *
	 * @default
	 * generateRandomString(32, "A-Z", "a-z")
	 */
	generateRefreshToken?: () => Awaitable<string>;
	/**
	 * By default, access and id tokens can be issued and verified
	 * through the JWT plugin.
	 *
	 * You can disable the JWT requirement in which access tokens
	 * will always be opaque and id tokens are always signed
	 * with HS256 using the client secret.
	 *
	 * @default false
	 */
	disableJwtPlugin?: boolean;
	/**
	 * Lets `/oauth2/revoke` revoke JWT access tokens by their `jti`.
	 *
	 * A revoked token reads as inactive at `/oauth2/introspect`, is rejected at
	 * `/oauth2/userinfo`, and fails `validateAccessToken`. The revocation is
	 * kept in the verification store until the token's `exp`. Each of those
	 * checks looks the token up in that store, so this is off by default. With
	 * secondary storage alone, a lost or evicted entry makes the token valid
	 * again; set `verification.storeInDatabase` to keep entries durable.
	 *
	 * Revoking a refresh token also revokes the JWT access tokens of its grant
	 * (RFC 7009 §2.1). So does replaying a rotated refresh token or an
	 * authorization code. The tokens carry the grant in a `grant_id` claim.
	 *
	 * Resource servers that verify JWT access tokens locally against the JWKS
	 * never see the revocation. They must introspect to honor it.
	 *
	 * When off, `/oauth2/revoke` answers `unsupported_token_type` for a JWT
	 * access token.
	 *
	 * @default false
	 */
	revocableJwtAccessTokens?: boolean;
	/**
	 * Revokes the access and refresh tokens stored for a user when their
	 * password is reset, including `offline_access` grants that no session
	 * holds.
	 *
	 * It applies when `emailAndPassword.revokeSessionsOnPasswordReset` is on,
	 * to `/reset-password` and the reset endpoints of the email OTP and phone
	 * number plugins, and also for a user with no live session. Ending sessions
	 * or signing out keeps `offline_access` grants. With
	 * `revocableJwtAccessTokens`, the JWT access tokens of grants that have a
	 * stored refresh token or opaque access token are revoked too. A JWT issued
	 * without a refresh token has no stored record and stays valid until it
	 * expires.
	 *
	 * Set it to `false` to keep a user's tokens across a password reset. The
	 * reset still ends the user's sessions, and a JWT access token that carries
	 * the `sid` of an ended session becomes inactive.
	 *
	 * @default true
	 */
	revokeGrantsOnPasswordReset?: boolean;
	/**
	 * Called after the provider revokes a grant or a single access token: when
	 * a client revokes a token at `/oauth2/revoke`, and when a client presents
	 * an authorization code or refresh token again after the provider used it.
	 * Use it to tell resource servers that verify JWT access tokens locally,
	 * or to keep an audit log.
	 *
	 * A refresh token and an authorization code each stand for their grant, so
	 * revoking one revokes the grant's opaque access tokens, and its JWT access
	 * tokens too with `revocableJwtAccessTokens`. The event carries the
	 * `grantId`, which a refresh token stored before 1.8 lacks; revoking such a
	 * token directly reaches its linked access tokens. Reuse of a legacy token
	 * without a grant ID also revokes the client's other refresh tokens for the
	 * user. An access token is
	 * revoked on its own, and the event carries its `jti`.
	 *
	 * It is not called when nothing is revoked, such as for an unknown,
	 * expired, or already revoked access token, a token issued to another
	 * client, an authorization code reused by another client or without its
	 * `code_verifier`, or a refresh that rotates the refresh token.
	 *
	 * Tokens also stop working for these causes, and none of them is
	 * reported:
	 * - An ended session. `databaseHooks.session.delete.after` sees it.
	 * - A disabled client. Introspection reports its tokens as inactive.
	 * - A deleted client or user. Introspection reports a deleted client's
	 *   tokens as inactive, and a database that enforces the schema's foreign
	 *   keys deletes the tokens of a deleted client or user.
	 * - A deleted resource. Introspection reports its tokens as inactive.
	 * - A deleted consent or a password reset that revokes stored grants.
	 * - Other grants affected by reuse of a legacy refresh token without a
	 *   grant ID. Such an event has no grant ID to identify those grants.
	 *
	 * Delivery is best effort. The response waits for the callback. The
	 * tokens are already revoked when it runs, so an error it throws is logged
	 * and the response stays the same. A request that fails partway can leave
	 * tokens revoked without calling it. A reused authorization code is
	 * reported even if deleting its tokens failed. Concurrent requests that
	 * revoke the same token can each report it.
	 */
	onTokenRevoked?: (event: OAuthTokenRevokedEvent) => Awaitable<void>;
	/**
	 * Rate limit configuration for OAuth endpoints.
	 *
	 * Each endpoint can be configured with a `window` (in seconds) and `max` requests.
	 * Set to `false` to disable rate limiting for a specific endpoint.
	 *
	 * @default
	 * ```ts
	 * {
	 *   token: { window: 60, max: 20 },
	 *   authorize: { window: 60, max: 30 },
	 *   introspect: { window: 60, max: 100 },
	 *   revoke: { window: 60, max: 30 },
	 *   register: { window: 60, max: 5 },
	 *   rotateClientKeys: { window: 60, max: 5 },
	 *   userinfo: { window: 60, max: 60 },
	 * }
	 * ```
	 */
	rateLimit?: {
		/**
		 * Rate limit for /oauth2/token endpoint
		 * @default { window: 60, max: 20 }
		 */
		token?: { window: number; max: number } | false;
		/**
		 * Rate limit for /oauth2/authorize endpoint
		 * @default { window: 60, max: 30 }
		 */
		authorize?: { window: number; max: number } | false;
		/**
		 * Rate limit for /oauth2/introspect endpoint
		 * @default { window: 60, max: 100 }
		 */
		introspect?: { window: number; max: number } | false;
		/**
		 * Rate limit for /oauth2/revoke endpoint
		 * @default { window: 60, max: 30 }
		 */
		revoke?: { window: number; max: number } | false;
		/**
		 * Rate limit for /oauth2/register endpoint
		 * @default { window: 60, max: 5 }
		 */
		register?: { window: number; max: number } | false;
		/**
		 * Rate limit for /oauth2/client/rotate-keys endpoint
		 * @default { window: 60, max: 5 }
		 */
		rotateClientKeys?: { window: number; max: number } | false;
		/**
		 * Rate limit for /oauth2/userinfo endpoint
		 * @default { window: 60, max: 60 }
		 */
		userinfo?: { window: number; max: number } | false;
		/**
		 * Rate limit for /oauth2/par endpoint, applied when
		 * `pushedAuthorizationRequests.enabled` is true.
		 * @default { window: 60, max: 20 }
		 */
		par?: { window: number; max: number } | false;
	};
	/**
	 * Secret used to compute pairwise subject identifiers (HMAC-SHA256).
	 * When set, clients with `subject_type: "pairwise"` receive unique,
	 * unlinkable `sub` values per sector identifier.
	 *
	 * @see https://openid.net/specs/openid-connect-core-1_0.html#PairwiseAlg
	 */
	pairwiseSecret?: string;
	/**
	 * The `sub` of JWT access tokens issued to a user. `"pairwise"` gives
	 * clients with `subject_type: "pairwise"` the same `sub` as their ID tokens,
	 * and adds the user ID encrypted in a `ba_sub` claim so the provider can
	 * still find the user. Requires `pairwiseSecret`.
	 *
	 * @default "user"
	 * @see https://openid.net/specs/openid-connect-core-1_0.html#PairwiseAlg
	 */
	accessTokenSubject?: "user" | "pairwise";
	/**
	 * Pushed authorization requests (RFC 9126).
	 *
	 * When enabled, clients authenticate to `POST /oauth2/par` with the
	 * authorization request parameters and receive a `request_uri` for
	 * `/oauth2/authorize` that issues one authorization code. A DPoP proof on the pushed request binds the
	 * authorization code to its key (RFC 9449 §10.1).
	 *
	 * @see https://datatracker.ietf.org/doc/html/rfc9126
	 */
	pushedAuthorizationRequests?: {
		/**
		 * Serve `POST /oauth2/par` and advertise it in discovery as
		 * `pushed_authorization_request_endpoint`.
		 */
		enabled: boolean;
		/**
		 * Reject authorization requests from every client unless they use a
		 * `request_uri` from a pushed request. Clients can also require this for
		 * themselves with the `require_pushed_authorization_requests` metadata.
		 *
		 * Needs `enabled`.
		 *
		 * @default false
		 */
		required?: boolean;
		/**
		 * Seconds the client has to send the user to `/oauth2/authorize` with a
		 * `request_uri`: a positive whole number below 600. After the first visit,
		 * the `request_uri` stays valid for `codeExpiresIn`, the lifetime of the
		 * signed query that carries the request through login and consent. Later
		 * redirects do not extend this deadline.
		 *
		 * @default 60
		 */
		expiresIn?: number;
	};
	/**
	 * Resolves a `request_uri` at the authorize endpoint (PAR support).
	 *
	 * When the authorize endpoint receives a `request_uri` parameter, this callback
	 * resolves it to the original authorization parameters. Return null if the URI
	 * is invalid or expired.
	 *
	 * With `pushedAuthorizationRequests.enabled`, the authorize endpoint first
	 * looks up `request_uri` values issued by `/oauth2/par`. It calls this
	 * resolver for any value it does not hold, including one that expired or
	 * already issued its code, so return null for values you did not issue.
	 * For those values, the resolver runs on each visit to the authorize
	 * endpoint, including a reload.
	 */
	requestUriResolver?: (input: {
		requestUri: string;
		clientId: string;
		ctx: GenericEndpointContext;
	}) => Promise<Record<string, string> | null>;
	/**
	 * Runs your policy on each authorization request at `/oauth2/authorize`,
	 * after the request is validated and before the provider sends the user
	 * to sign in, select an account, sign up, finish post-login steps, or
	 * consent. It also runs on each later visit of the same request, such as
	 * the one after sign-in, with the session of that visit. Extension hooks
	 * run first, in registration order.
	 *
	 * - Return nothing to continue.
	 * - Return `{ prompt: "login" }` to send the user to sign in, even with a
	 *   live session. With `prompt=none`, the client gets `login_required`
	 *   instead. The hook runs again after sign-in, so return it only while
	 *   the session fails your requirement.
	 * - Throw an `APIError` whose body has an OAuth `error`, such as
	 *   `login_required`, `interaction_required`, `consent_required`,
	 *   `access_denied`, or `unmet_authentication_requirements`, to refuse
	 *   the request. The client gets it at its `redirect_uri` with
	 *   `error_description`, `iss`, and any `state` the client sent.
	 *   A refusal issues no code and does not consume a request loaded from
	 *   `/oauth2/par`. Any other error, including a redirect from `ctx.redirect`,
	 *   passes through unchanged.
	 *
	 * `issueAuthorizationCode` runs it too, with `pushed: false`. There, a
	 * thrown OAuth error fails the call with that error, and
	 * `{ prompt: "login" }` always fails with `login_required`, even for a
	 * session created in that request, because the hook cannot run again on
	 * the new session.
	 *
	 * Interaction requests from extensions, such as device codes and CIBA
	 * requests, do not run it.
	 */
	beforeAuthorization?: (
		input: OAuthBeforeAuthorizationInput,
	) => Awaitable<OAuthBeforeAuthorizationResult | undefined | void>;
	/**
	 * DPoP proof validation settings.
	 *
	 * DPoP is enabled by default when a client or resource asks for DPoP-bound
	 * access tokens. These values tune proof validation without changing that
	 * contract.
	 */
	dpop?: {
		/**
		 * Accepted age of a DPoP proof JWT in seconds.
		 *
		 * @default 300
		 */
		proofMaxAgeSeconds?: number;
		/**
		 * Supported JWS algorithms for DPoP proof JWTs.
		 *
		 * @default ["EdDSA", "ES256", "ES512", "PS256", "RS256"]
		 */
		signingAlgorithms?: JWSAlgorithms[];
		/**
		 * Server-provided DPoP nonces (RFC 9449 §8, §9), which stop a client from
		 * using a proof it created ahead of time (§11.2).
		 *
		 * With `required: true`, every DPoP proof sent to the token and UserInfo
		 * endpoints must carry a nonce this server issued. A proof without one,
		 * or with an expired one, is answered with `use_dpop_nonce` and a fresh
		 * nonce in the `DPoP-Nonce` header, and the client retries with it. The
		 * token endpoint checks the nonce before it consumes an authorization
		 * code, device code, or refresh token, so the retry still succeeds.
		 * Successful DPoP responses carry the next nonce. Every response that
		 * carries a nonce is marked `Cache-Control: no-store`. Requests without
		 * a DPoP proof are unaffected.
		 *
		 * Nonces are derived from the auth `secret` and stored nowhere, so they
		 * work across instances that share the secret. Rotating the secret
		 * invalidates outstanding nonces; clients recover with one retry.
		 */
		nonce?: {
			/**
			 * Whether DPoP proofs must carry a server-provided nonce. `false`, like
			 * omitting `nonce`, turns nonces off: the endpoints neither check nor
			 * issue them. There is no mode that issues nonces without requiring
			 * them, because a server that has handed out a nonce must not accept
			 * proofs without one (RFC 9449 §11.3).
			 */
			required: boolean;
			/**
			 * Seconds a nonce is accepted after it is issued.
			 *
			 * @default 300
			 */
			expiresIn?: number;
		};
	};
}

export interface OAuthAuthorizationQuery {
	/**
	 * The response type.
	 * - "code": authorization code flow.
	 * Optional in the query when using request_uri (PAR) — resolved from stored params.
	 */
	// NEVER SUPPORT "token" or "id_token" - deprecated in OAuth 2.1
	response_type?: "code";
	/**
	 * OpenID Connect Request Object by value.
	 *
	 * The parameter is parsed so unsupported use can be rejected with
	 * `request_not_supported`; Better Auth does not process Request Objects yet.
	 */
	request?: string;
	/**
	 * PAR request_uri. When present, other params are resolved from the stored request.
	 */
	request_uri?: string;
	/**
	 * The redirect URI for the client. Must be one of the registered redirect URLs for the client.
	 */
	redirect_uri: string;
	/**
	 * The scope of the request. Must be a space-separated list of case sensitive strings.
	 *
	 * - "openid" is required for most requests to obtain user id (ie sub)
	 * - "profile" is required for requests that require user profile information.
	 * - "email" is required for requests that require user email information.
	 * - "offline_access" is required for requests that require a refresh token.
	 */
	scope?: string;
	/**
	 * Opaque value used to maintain state between the request and the callback. Typically,
	 * Cross-Site Request Forgery (CSRF, XSRF) mitigation is done by cryptographically binding the
	 * value of this parameter with a browser cookie.
	 *
	 * Recommended for clients, but optional for the authorization server.
	 *
	 * Note: Better Auth stores the state in a database instead of a cookie. - This is to minimize
	 * the complication with native apps and other clients that may not have access to cookies.
	 */
	state?: string;
	/**
	 * The client ID. Must be the ID of a registered client.
	 */
	client_id: string;
	/**
	 * The prompt parameter is used to specify the type of user interaction that is required.
	 */
	prompt?: AuthorizePrompt;
	/**
	 * The display parameter is used to specify how the authorization server displays the
	 * authentication and consent user interface pages to the end user.
	 */
	display?: "page" | "popup" | "touch" | "wap";
	/**
	 * End-User's preferred languages and scripts for the user interface, represented as a
	 * space-separated list of BCP47 [RFC5646] language tag values, ordered by preference. For
	 * instance, the value "fr-CA fr en" represents a preference for French as spoken in Canada,
	 * then French (without a region designation), followed by English (without a region
	 * designation).
	 *
	 * Better Auth does not support this parameter yet. It'll not throw an error if it's provided,
	 *
	 * 🏗️ currently not implemented
	 */
	ui_locales?: string;
	/**
	 * The maximum authentication age.
	 *
	 * Specifies the allowable elapsed time in seconds since the last time the End-User was
	 * actively authenticated by the provider. If the elapsed time is greater than this value, the
	 * provider MUST attempt to actively re-authenticate the End-User.
	 *
	 * Note that max_age=0 is equivalent to prompt=login.
	 */
	max_age?: number;
	/**
	 * Requested Authentication Context Class Reference values.
	 *
	 * Space-separated string that
	 * specifies the acr values that the Authorization Server is being requested to use for
	 * processing this Authentication Request, with the values appearing in order of preference.
	 * The Authentication Context Class satisfied by the authentication performed is returned as
	 * the acr Claim Value, as specified in Section 2. The acr Claim is requested as a Voluntary
	 * Claim by this parameter.
	 */
	acr_values?: string;
	/**
	 * Hint to the Authorization Server about the login identifier the End-User might use to log in
	 * (if necessary). This hint can be used by an RP if it first asks the End-User for their
	 * e-mail address (or other identifier) and then wants to pass that value as a hint to the
	 * discovered authorization service. It is RECOMMENDED that the hint value match the value used
	 * for discovery. This value MAY also be a phone number in the format specified for the
	 * phone_number Claim. The use of this parameter is left to the OP's discretion.
	 */
	login_hint?: string;
	/**
	 * ID Token previously issued by the Authorization Server being passed as a hint about the
	 * End-User's current or past authenticated session with the Client.
	 *
	 * 🏗️ currently not implemented
	 */
	id_token_hint?: string;
	/**
	 * Code challenge
	 */
	code_challenge?: string;
	/**
	 * Code challenge method used
	 */
	code_challenge_method?: "S256";
	/**
	 * String value used to associate a Client session with an ID Token, and to mitigate replay
	 * attacks. The value is passed through unmodified from the Authentication Request to the ID Token.
	 * If present in the ID Token, Clients MUST verify that the nonce Claim Value is equal to the
	 * value of the nonce parameter sent in the Authentication Request. If present in the
	 * Authentication Request, Authorization Servers MUST include a nonce Claim in the ID Token
	 * with the Claim Value being the nonce value sent in the Authentication Request.
	 */
	nonce?: string;
	/**
	 * OIDC Claims request parameter. In an authorization request it is a
	 * form-encoded JSON string; Request Object resolvers may provide the parsed
	 * object form.
	 *
	 * @see https://openid.net/specs/openid-connect-core-1_0.html#ClaimsParameter
	 */
	claims?: string | Record<string, unknown>;
	/**
	 * RFC 9449 authorization request parameter. When present, the authorization
	 * code is bound to this JWK thumbprint and the token request must present a
	 * matching DPoP proof.
	 */
	dpop_jkt?: string;
	/**
	 * Resource parameter as specified by [RFC 8707](https://www.rfc-editor.org/rfc/rfc8707.html)
	 */
	resource?: string | string[];
}

/**
 * Format of an access token issued for a resource. A `"jwt"` token is
 * self-contained and verifiable with the provider's JWKS; an `"opaque"` token
 * is a reference that resource servers check through introspection.
 */
export type AccessTokenFormat = "jwt" | "opaque";

/**
 * Token policy applied to every resource that does not set its own value.
 * Field names match {@link OAuthResourceInput}.
 */
export interface OAuthResourceDefaults {
	/**
	 * Format of access tokens issued for a resource.
	 *
	 * @default "jwt"
	 */
	accessTokenFormat?: AccessTokenFormat;
}

/**
 * A persisted protected-resource row as stored in `oauthResource`.
 *
 * `null` on any policy column means "inherit the plugin-level default at
 * token issuance time" — admins can later override without re-seeding.
 */
export interface OAuthResource {
	/** Auto-generated primary key */
	id: string;
	/**
	 * Business key used in the `aud` claim and as the RFC 8707 `resource` value.
	 */
	identifier: string;
	/** Human-friendly label for admin UIs */
	name: string;
	/** Access token TTL in seconds; null inherits {@link OAuthOptions.accessTokenExpiresIn} */
	accessTokenTtl?: number | null;
	/** Refresh token TTL in seconds; null inherits {@link OAuthOptions.refreshTokenExpiresIn} */
	refreshTokenTtl?: number | null;
	/**
	 * Format of access tokens issued for this resource; null inherits
	 * {@link OAuthOptions.resourceDefaults}, then `"jwt"`.
	 */
	accessTokenFormat?: AccessTokenFormat | null;
	/** When set, overrides the JWT plugin's getLatestKey() default at signing time. */
	signingAlgorithm?: JWSAlgorithms | null;
	signingKeyId?: string | null;
	/**
	 * When set to a non-empty array, requested scopes must intersect this set or
	 * the request is rejected with `invalid_scope`. `null`, `undefined`, or `[]`
	 * in the persisted row are all treated as no scope restriction. An empty
	 * array cannot be written on purpose via public inputs.
	 */
	allowedScopes?: string[] | null;
	/**
	 * Per-resource claims merged into the access token JWT payload. Reserved
	 * RFC 9068 claim names (`iss`, `sub`, `aud`, `exp`, `iat`, `jti`,
	 * `client_id`, `scope`, `auth_time`, `acr`, `amr`) are stripped at issuance
	 * with a warning log — never silently dropped.
	 */
	customClaims?: Record<string, unknown> | null;
	/**
	 * Require newly issued access tokens for this resource to be DPoP-bound.
	 */
	dpopBoundAccessTokensRequired?: boolean;
	/**
	 * Disabled → no new issuance for this resource; existing tokens still verify
	 * until natural expiry. Compare to delete, which hard-rejects existing tokens.
	 */
	disabled: boolean;
	createdAt: Date;
	updatedAt: Date;
	/**
	 * Forward-migration anchor. Lets the runtime branch behavior when claim
	 * emission or validation semantics change in a future PR without forcing
	 * every row to migrate. PR 1 ships with `policyVersion = 1`.
	 */
	policyVersion: number;
	/** Open-ended extension data — not yet promoted to columns. */
	metadata?: Record<string, unknown> | null;
}

/**
 * Plugin-config input for {@link OAuthOptions.resources}. A subset of the
 * persisted {@link OAuthResource} — only `identifier` is required; the rest
 * fall back to plugin defaults when omitted.
 */
export interface OAuthResourceInput {
	identifier: string;
	name?: string;
	accessTokenTtl?: number;
	refreshTokenTtl?: number;
	/**
	 * Issue self-contained JWT access tokens (`"jwt"`) or opaque reference
	 * tokens that resource servers check through introspection (`"opaque"`).
	 * Both keep the resource as the token audience. A JWT needs a request that
	 * names a `resource` and the JWT plugin; other requests receive opaque
	 * tokens.
	 *
	 * @default resourceDefaults.accessTokenFormat, then "jwt"
	 */
	accessTokenFormat?: AccessTokenFormat;
	signingAlgorithm?: JWSAlgorithms;
	signingKeyId?: string;
	/**
	 * Omit for no scope restriction; non-empty array is an allowlist.
	 * In admin endpoints, `null` removes scope restrictions. An empty
	 * array (`[]`) is rejected — omit the field or pass `null` to allow
	 * every requested scope, or set `disabled: true` to stop issuing
	 * tokens for this resource.
	 */
	allowedScopes?: string[] | null;
	customClaims?: Record<string, unknown>;
	dpopBoundAccessTokensRequired?: boolean;
	disabled?: boolean;
	metadata?: Record<string, unknown>;
}

/**
 * A row of `oauthClientResource` linking a client to a resource.
 *
 * Authoritative only when {@link OAuthOptions.enforcePerClientResources} is true.
 */
export interface OAuthClientResource {
	clientId: string;
	resourceId: string;
	metadata?: Record<string, unknown> | null;
	createdAt: Date;
}

/**
 * The authorization request as persisted alongside a minted code. Identical to
 * {@link OAuthAuthorizationQuery} except `redirect_uri` is optional: a headless
 * authorization request (first-party-apps / device-style) carries none, and
 * RFC 6749 §4.1.3 only binds `redirect_uri` at the token endpoint when the
 * authorization request included one. Mirrors the runtime
 * `storedAuthorizationQuerySchema`.
 */
export interface StoredAuthorizationQuery
	extends Omit<OAuthAuthorizationQuery, "redirect_uri"> {
	redirect_uri?: string;
}

/**
 * Stored within the verification.value field
 * in JSON format.
 *
 * It is stored in JSON to prevent
 * direct searches by field on the db
 */
export interface VerificationValue {
	type: "authorization_code";
	query: StoredAuthorizationQuery;
	sessionId: string;
	userId: string;
	resource?: string[];
	referenceId?: string;
	authTime?: number;
	acr?: string;
	amr?: string[];
	/**
	 * The values a plugin endpoint passed to `issueAuthorizationCode` as
	 * `serverContext`. Absent for codes from `/oauth2/authorize`.
	 */
	serverContext?: Record<string, unknown>;
}

/**
 * Client registered values as used within the plugin
 */
export interface SchemaClient<
	Scopes extends readonly Scope[] = InternallySupportedScopes[],
> {
	//---- Required ----//
	/**
	 * Client ID
	 *
	 * size 32
	 *
	 * as described on https://www.rfc-editor.org/rfc/rfc6749.html#section-2.2
	 */
	clientId: string;
	/**
	 * Client Secret
	 *
	 * A secret for the client, if required by the authorization server.
	 *
	 * size 32
	 */
	clientSecret?: string;
	/**
	 * Stable identifier of the discovery that owns this client record.
	 *
	 * Null or absent records are managed or dynamically registered clients and
	 * must never be refreshed by a discovery solely because of their ID shape.
	 */
	clientDiscoveryId?: string | null;
	/** Whether the client is disabled or not. */
	disabled?: boolean;
	/**
	 * Restricts scopes allowed for the client.
	 *
	 * If not defined, any scope can be requested.
	 */
	scopes?: Scopes;
	/**
	 * Server-owned scope ceiling for the `client_credentials` grant.
	 *
	 * Missing, null, and empty values deny machine-to-machine token issuance.
	 * This authority is independent from user-delegated {@link scopes}.
	 */
	clientCredentialsScopes?: Scopes | null;
	//---- Recommended client data ----//
	/** User who owns this client */
	userId?: string | null;
	/** Created time */
	createdAt?: Date;
	/** Last updated time */
	updatedAt?: Date;
	/**
	 * When the client secret expires (`client_secret_expires_at`).
	 *
	 * Unset or null means the secret never expires.
	 */
	expiresAt?: Date | null;
	//---- UI Metadata ----//
	/** The name of the client. */
	name?: string;
	/** Linkable uri of the client. */
	uri?: string;
	/** The icon of the client. */
	icon?: string;
	/** List of contacts for the client. */
	contacts?: string[];
	/** Client Terms of Service Uri */
	tos?: string;
	/** Client Privacy Policy Uri */
	policy?: string;
	//---- User Software Identifiers ----//
	softwareId?: string;
	softwareVersion?: string;
	softwareStatement?: string;
	//---- Authentication Metadata ----//
	/**
	 * List of registered redirect URLs. Must include the whole URL, including the protocol, port,
	 * and path.
	 *
	 * For example, `https://example.com/auth/callback`
	 */
	redirectUris?: string[];
	/**
	 * List of registered post-logout redirect URIs. Used for RP-Initiated Logout.
	 * Must include the whole URL, including the protocol, port, and path.
	 *
	 * For example, `https://example.com/logout/callback`
	 */
	postLogoutRedirectUris?: string[];
	/**
	 * RP URL that will receive a signed Logout Token when the end-user's OP
	 * session ends. Registering it is the per-client opt-in for back-channel
	 * logout. Must be absolute, without a fragment, and HTTPS for confidential
	 * clients.
	 *
	 * @see https://openid.net/specs/openid-connect-backchannel-1_0.html#RPMetadata
	 */
	backchannelLogoutUri?: string;
	/**
	 * When true, the RP requires the `sid` claim in every Logout Token.
	 * User-scoped (sid-less) logouts are not dispatched to such a client.
	 *
	 * @default false
	 */
	backchannelLogoutSessionRequired?: boolean;
	/**
	 * RP URL rendered in a hidden iframe on the OP's logout page when the
	 * end-user's session ends at `/oauth2/end-session`. Registering it is the
	 * per-client opt-in for front-channel logout. Must be absolute, without a
	 * fragment, and share the scheme, host, and port of a registered redirect
	 * URI.
	 *
	 * @see https://openid.net/specs/openid-connect-frontchannel-1_0.html#RPLogout
	 */
	frontchannelLogoutUri?: string;
	/**
	 * When true, the RP requires `iss` and `sid` query parameters on its
	 * front-channel logout URI. The OP includes both whenever it notifies a
	 * front-channel client, so this flag is stored but does not change
	 * delivery.
	 *
	 * @default false
	 */
	frontchannelLogoutSessionRequired?: boolean;
	tokenEndpointAuthMethod?: TokenEndpointAuthMethod;
	grantTypes?: GrantType[];
	responseTypes?: "code"[];
	/**
	 * OIDC application type used only to classify redirect URI policy.
	 * Authentication capability is determined by `tokenEndpointAuthMethod`.
	 */
	applicationType?: "web" | "native" | null;
	/** Client's JSON Web Key Set metadata. Mutually exclusive with `jwksUri`. */
	jwks?: string;
	/** URI for the client's JSON Web Key Set. Mutually exclusive with `jwks`. Must be HTTPS. */
	jwksUri?: string;
	/**
	 * Whether this client requires PKCE for authorization code flow.
	 *
	 * @default true
	 *
	 * Note: PKCE is always required for public clients and when
	 * requesting offline_access scope, regardless of this setting.
	 */
	requirePKCE?: boolean;
	/**
	 * RFC 9449 dynamic client metadata. When true, every token request from this
	 * client must include a valid DPoP proof and receive DPoP-bound tokens.
	 */
	dpopBoundAccessTokens?: boolean;
	/**
	 * RFC 9126 §6 client metadata. When true, the authorize endpoint accepts
	 * requests from this client only through a pushed authorization request.
	 */
	requirePushedAuthorizationRequests?: boolean;
	//---- All other metadata ----//
	/** Used to indicate if consent screen can be skipped */
	skipConsent?: boolean;
	/** Used to enable client to logout via the `/oauth2/end-session` endpoint */
	enableEndSession?: boolean;
	/** Subject identifier type: "public" (default) or "pairwise" */
	subjectType?: "public" | "pairwise";
	/** Algorithm for this client's ID tokens and logout tokens */
	idTokenSignedResponseAlg?: JWSAlgorithms | "HS256";
	/**
	 * Pairwise sector, set by the server when the client is created. `null`
	 * for clients created before sectors were stored; those keep the sector
	 * derived from their first redirect URI host.
	 */
	sectorIdentifier?: string | null;
	/** Reference to the owner of this client. Eg. Organization, Team, Profile */
	referenceId?: string;
	/**
	 * Additional metadata about the client.
	 *
	 * Written as an object. Rows stored by earlier versions may hold a JSON
	 * string, which is still read.
	 */
	metadata?: Record<string, unknown> | string;
}

export interface OAuthOpaqueAccessToken<
	Scopes extends readonly Scope[] = InternallySupportedScopes[],
> {
	/**
	 * The opaque access token.
	 */
	token: string;
	/**
	 * The client ID of the client that requested the access token.
	 */
	clientId: string;
	/**
	 * The session ID the access token is associated with.
	 *
	 * Not available in client credentials grant
	 * where no user session is involved.
	 */
	sessionId?: string;
	/**
	 * The user ID the access token is associated with.
	 *
	 * Not available in client credentials grant
	 * where no user is involved.
	 */
	userId?: string;
	/**
	 * Reference Id of the consent/authorization.
	 *
	 * Not available in client credentials grant
	 * where no user is involved.
	 */
	referenceId?: string;
	/**
	 * Stored authorization-code identifier that produced this token family.
	 * Used to revoke tokens after authorization-code replay is detected.
	 */
	authorizationCodeId?: string;
	/**
	 * The refresh token the access token is associated with.
	 *
	 * Not available without the "offline_access" scope
	 */
	refreshId?: string;
	/**
	 * The grant of the refresh token issued with this access token. Revoking
	 * any refresh token of the grant deletes every access token with it.
	 *
	 * Not available without the "offline_access" scope
	 */
	grantId?: string;
	/** The expiration date of the access token. */
	expiresAt: Date;
	/** The creation date of the access token. */
	createdAt: Date;
	/**
	 * When the access token was revoked. Set by session-end dispatch, the
	 * revoke endpoint, and back-channel logout. Introspection and protected
	 * endpoints MUST treat a revoked token as inactive.
	 */
	revoked?: Date | null;
	/**
	 * Scope granted for the access token.
	 *
	 * Shall match the refreshId.scopes if refreshId is provided.
	 */
	scopes: Scopes;
	/**
	 * Resources allowed for this access token.
	 */
	resources?: string[];
	/**
	 * OIDC UserInfo claim names requested by the authorization request's
	 * `claims.userinfo` object.
	 */
	requestedUserInfoClaims?: string[];
	/**
	 * RFC 7800 `cnf` confirmation that sender-constrains this access token (for
	 * example DPoP `{ jkt }`). Surfaced as the `cnf` claim at introspection.
	 */
	confirmation?: Confirmation;
	/**
	 * RFC 8693 actor chain of a delegated access token. Surfaced as the `act`
	 * claim at introspection.
	 */
	act?: OAuthActorClaim;
	/**
	 * Per-issuance `accessTokenClaims` from `issueTokens`, with reserved names
	 * removed. Returned at introspection.
	 */
	accessTokenClaims?: Record<string, unknown>;
}

/**
 * Refresh Token Database Schema
 */
export interface OAuthRefreshToken<
	Scopes extends readonly Scope[] = InternallySupportedScopes[],
> {
	token: string;
	sessionId?: string;
	userId: string;
	referenceId?: string;
	authorizationCodeId?: string;
	/**
	 * Identifies the grant this refresh token belongs to. Every rotation keeps
	 * it, and the grant's opaque access tokens store it. With
	 * `revocableJwtAccessTokens`, its JWT access tokens carry it as `grant_id`.
	 *
	 * Absent on refresh tokens stored before 1.8; the next rotation adds one.
	 */
	grantId?: string;
	clientId?: string;
	expiresAt: Date;
	createdAt: Date;
	/**
	 * When this token stopped being active.
	 *
	 * A token can be revoked by /oauth2/revoke or consumed by rotation. Use
	 * `rotatedAt` to distinguish rotation from explicit revocation.
	 */
	revoked?: Date;
	/**
	 * When this refresh token was consumed by rotation.
	 */
	rotatedAt?: Date;
	/**
	 * Encrypted token endpoint response and request fingerprint to replay during
	 * the configured refresh-token reuse interval.
	 */
	rotationReplayResponse?: string;
	/**
	 * When the cached rotation response stops being replayable.
	 */
	rotationReplayExpiresAt?: Date;
	/**
	 * The time the user originally authenticated.
	 * Persisted so refreshed ID tokens can include a correct `auth_time` claim.
	 */
	authTime?: Date;
	/** The `acr` asserted at authorization, carried forward on rotation. */
	acr?: string;
	/** The `amr` asserted at authorization, carried forward on rotation. */
	amr?: string[];
	/**
	 * Scopes granted for this refresh token.
	 *
	 * Considered Immutable once granted.
	 */
	scopes: Scopes;
	/**
	 * Resources allowed for this refresh token
	 */
	resources?: string[];
	/**
	 * OIDC UserInfo claim names requested by the authorization request's
	 * `claims.userinfo` object. Carried forward on rotation.
	 */
	requestedUserInfoClaims?: string[];
	/**
	 * RFC 7800 `cnf` confirmation that sender-constrains this refresh-token
	 * family (for example DPoP `{ jkt }`). Carried forward on rotation.
	 */
	confirmation?: Confirmation;
}

/**
 * Consent Database Schema
 */
export type OAuthConsent<
	Scopes extends readonly Scope[] = InternallySupportedScopes[],
> = {
	id: string;
	clientId: string;
	userId: string;
	resources?: string[];
	referenceId?: string;
	/**
	 * OIDC UserInfo claim names consented from the authorization request's
	 * `claims.userinfo` object.
	 */
	requestedUserInfoClaims?: string[];
	scopes: Scopes;
	createdAt: Date;
	updatedAt: Date;
};
