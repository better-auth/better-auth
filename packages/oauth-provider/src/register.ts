import type { GenericEndpointContext } from "@better-auth/core";
import {
	getCurrentAdapter,
	runWithTransaction,
} from "@better-auth/core/context";
import { isUniqueViolation } from "@better-auth/core/db/internal";
import { isLoopbackHost, isLoopbackIP } from "@better-auth/core/utils/host";
import {
	INSECURE_REDIRECT_URI_MESSAGE,
	isNativePrivateUseRedirectUri,
} from "@better-auth/core/utils/redirect-uri";
import {
	APIError,
	getSessionFromCtx,
	isAPIError,
	NO_STORE_HEADERS,
} from "better-auth/api";
import { generateRandomString } from "better-auth/crypto";
import { toExpJWT } from "better-auth/plugins";
import {
	DETAILS_TYPES_FIELD,
	validateRegisteredDetailsTypes,
} from "./authorization-details";
import { assertValidClientJwks } from "./client-jwks";
import { stripReservedOAuthClientMetadataExtensions } from "./client-metadata";
import {
	getClientDiscoveries,
	getExtensionClientMetadataFields,
	getSupportedAuthMethods,
	getSupportedGrantTypes,
	hasExtensionClientMetadata,
	isExtensionTokenEndpointAuthMethod,
	validateExtensionClientMetadata,
} from "./extensions";
import {
	getIdTokenSigningAlgorithms,
	oauthAuthorizationServerMetadata,
} from "./metadata";
import {
	normalizeClientCredentialsScopes,
	validateClientCredentialsScopes,
} from "./oauthClient/client-credentials";
import { assertClientPrivileges } from "./oauthClient/privileges";
import { assertResourcePrivileges } from "./oauthResource/privileges";
import { isPushedAuthorizationRequestEnabled } from "./par";
import { getResource } from "./resources";
import { schema as oauthProviderSchema } from "./schema";
import type {
	ClientRegistrationRequest,
	OAuthClientAdministrativeResponse,
	OAuthClientRegistrationResponse,
	OAuthClientResource,
	OAuthOptions,
	SchemaClient,
	Scope,
} from "./types";
import type { GrantType, OAuthClient } from "./types/oauth";
import { clientRegistrationRequestSchema } from "./types/zod";
import {
	challengeHeaders,
	deriveSectorIdentifier,
	getJwtPlugin,
	isInsecureRedirectUriAllowed,
	isRedirectUriTransportAllowed,
	parseClientMetadata,
	storeClientSecret,
} from "./utils";
import {
	isCrossOriginJwksUriAllowedByDiscovery,
	isPrivateHostname,
} from "./utils/client-assertion";
import { authorizeInitialAccessToken } from "./utils/initial-access-token";

const DEFAULT_REGISTRATION_GRANT_TYPES = [
	"authorization_code",
] as const satisfies GrantType[];

export type OAuthClientRegistrationMetadata = Omit<
	OAuthClient,
	"client_id" | "redirect_uris" | "client_secret_expires_at"
> & {
	client_id?: string;
	redirect_uris?: string[];
	client_secret_expires_at?: number | string;
	metadata?: Record<string, unknown>;
	resources?: string[];
};

function resolveClientRegistrationScopes(opts: OAuthOptions<Scope[]>): Scope[] {
	return [
		...new Set([
			...(opts.clientRegistrationDefaultScopes ?? opts.scopes ?? []),
			...(opts.clientRegistrationAllowedScopes ?? []),
		]),
	];
}

function resolveRegistrationGrantTypes(
	client: OAuthClientRegistrationMetadata,
): GrantType[] {
	const grantTypes = client.grant_types ?? [
		...DEFAULT_REGISTRATION_GRANT_TYPES,
	];
	if (grantTypes.length > 0) return grantTypes;
	throw new APIError("BAD_REQUEST", {
		error: "invalid_client_metadata",
		error_description: "grant_types must contain at least one grant type",
	});
}

function resolveRegistrationResponseTypes(
	client: OAuthClientRegistrationMetadata,
	grantTypes: GrantType[],
): OAuthClient["response_types"] {
	if (client.response_types) return client.response_types;
	return grantTypes.includes("authorization_code") ? ["code"] : undefined;
}

/**
 * The requested grants this server supports. Clients such as MCP connectors
 * send one grant union to every server, so a metadata document or a dynamic
 * registration may list grants this server does not issue. Throws when the
 * request shares no grant with the server.
 */
function resolveMutuallySupportedGrantTypes(
	opts: OAuthOptions<Scope[]>,
	grantTypes: GrantType[],
): GrantType[] {
	const supportedGrantTypes = new Set(getSupportedGrantTypes(opts));
	const mutualGrantTypes = grantTypes.filter((grantType) =>
		supportedGrantTypes.has(grantType),
	);
	if (mutualGrantTypes.length === 0) {
		throw new APIError("BAD_REQUEST", {
			error: "invalid_client_metadata",
			error_description: `no mutually supported grant_type among ${grantTypes.join(", ")}`,
		});
	}
	return mutualGrantTypes;
}

function applyOAuthClientRegistrationDefaults(
	client: OAuthClientRegistrationMetadata,
	defaultApplicationType: "web" | "native" | null = "web",
): OAuthClientRegistrationMetadata {
	const grantTypes = resolveRegistrationGrantTypes(client);
	return {
		...client,
		token_endpoint_auth_method:
			client.token_endpoint_auth_method ?? "client_secret_basic",
		application_type:
			client.application_type ??
			(defaultApplicationType === null ? undefined : defaultApplicationType),
		grant_types: grantTypes,
		response_types: resolveRegistrationResponseTypes(client, grantTypes),
	};
}

/**
 * Client fields that a metadata document sets and a refresh clears when it
 * omits them. `subjectType` is not listed: changing it changes every user's
 * `sub` for the client (OIDC Core §8), so an omitted value keeps the stored
 * one. A document that states another value still changes it.
 */
const METADATA_DOCUMENT_CLIENT_FIELDS = [
	"name",
	"uri",
	"icon",
	"tos",
	"policy",
	"contacts",
	"jwks",
	"jwksUri",
	"softwareId",
	"softwareVersion",
	"softwareStatement",
	"postLogoutRedirectUris",
	"frontchannelLogoutUri",
	"frontchannelLogoutSessionRequired",
	"requirePushedAuthorizationRequests",
	"responseTypes",
	"dpopBoundAccessTokens",
	"idTokenSignedResponseAlg",
] as const satisfies readonly (keyof SchemaClient<Scope[]>)[];

/**
 * The value a refresh stores for a document field the document omits. Some
 * adapters store a list field in a non-nullable array column, so a list is
 * cleared to an empty list instead of `null`.
 */
function clearedDocumentFieldValue(
	field: (typeof METADATA_DOCUMENT_CLIENT_FIELDS)[number],
): [] | null {
	return oauthProviderSchema.oauthClient.fields[field].type === "string[]"
		? []
		: null;
}

/**
 * The grant types, response types, and scopes a client saved from a Client ID
 * Metadata Document carries. A list the document omits takes the registration
 * default, and the scopes are the ones this server registers every discovered
 * client with, whatever the document says.
 *
 * @internal
 */
export function resolveMetadataDocumentClientLists(
	opts: OAuthOptions<Scope[]>,
	metadata: Pick<
		OAuthClientRegistrationMetadata,
		"grant_types" | "response_types"
	>,
): {
	grantTypes: GrantType[];
	responseTypes: OAuthClient["response_types"];
	scopes: Scope[];
} {
	const { grant_types, response_types } = applyOAuthClientRegistrationDefaults(
		metadata,
		null,
	);
	return {
		grantTypes: grant_types ?? [],
		responseTypes: response_types,
		scopes: resolveClientRegistrationScopes(opts),
	};
}

function isCustomSchemeWithHost(redirectUri: string): boolean {
	const url = new URL(redirectUri);
	return (
		url.protocol !== "http:" && url.protocol !== "https:" && url.host !== ""
	);
}

function isNonHttpRedirectUri(redirectUri: string): boolean {
	try {
		const protocol = new URL(redirectUri).protocol;
		return protocol !== "http:" && protocol !== "https:";
	} catch {
		return false;
	}
}

/**
 * Server-owned default for dynamic registrations that omit `application_type`.
 * `"infer"` classifies as native when any redirect URI uses a non-http(s)
 * scheme or http on an exact loopback host, because a web client can never
 * register either. Every URI is then validated against the native rules. A
 * sent `application_type` is never overridden because
 * `applyOAuthClientRegistrationDefaults` only fills the absent field.
 */
function resolveDynamicRegistrationDefaultApplicationType(
	opts: OAuthOptions<Scope[]>,
	client: OAuthClientRegistrationMetadata,
): "web" | "native" {
	const configured = opts.clientRegistrationDefaultApplicationType ?? "web";
	if (configured !== "infer") return configured;
	return (client.redirect_uris ?? []).some(
		(uri) => isNonHttpRedirectUri(uri) || isExactLoopbackHttpRedirectUri(uri),
	)
		? "native"
		: "web";
}

function invalidRedirectUri(description: string): never {
	throw new APIError("BAD_REQUEST", {
		error: "invalid_redirect_uri",
		error_description: description,
	});
}

function getRawHttpHostname(redirectUri: string): string | null {
	const authority = /^http:\/\/([^/?#]*)/i.exec(redirectUri)?.[1];
	if (!authority) return null;
	const hostAndPort = authority.slice(authority.lastIndexOf("@") + 1);
	if (hostAndPort.startsWith("[")) {
		const bracketEnd = hostAndPort.indexOf("]");
		return bracketEnd < 0
			? null
			: hostAndPort.slice(0, bracketEnd + 1).toLowerCase();
	}
	return (hostAndPort.split(":")[0] ?? "").toLowerCase();
}

function isExactLoopbackHttpRedirectUri(redirectUri: string): boolean {
	const hostname = getRawHttpHostname(redirectUri);
	return (
		hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]"
	);
}

function assertDynamicRegistrationResourcesAllowed(
	opts: OAuthOptions<Scope[]>,
	requestedResources: readonly string[],
) {
	const allowedResources = new Set([
		...(opts.clientRegistrationDefaultResources ?? []),
		...(opts.clientRegistrationAllowedResources ?? []),
	]);
	for (const identifier of requestedResources) {
		if (!allowedResources.has(identifier)) {
			throw new APIError("BAD_REQUEST", {
				error: "invalid_target",
				error_description: `requested resource ${identifier} is not allowed for client registration`,
			});
		}
	}
}

async function resolveClientRegistrationResources(
	ctx: GenericEndpointContext,
	opts: OAuthOptions<Scope[]>,
	requestedResources: readonly string[],
): Promise<string[]> {
	const defaultResources = opts.clientRegistrationDefaultResources ?? [];
	const resources = [...new Set([...defaultResources, ...requestedResources])];
	for (const identifier of resources) {
		const row = await getResource(ctx, opts, identifier);
		if (!row) {
			throw new APIError("BAD_REQUEST", {
				error: "invalid_target",
				error_description: `requested resource ${identifier} does not exist`,
			});
		}
		if (row.disabled) {
			throw new APIError("BAD_REQUEST", {
				error: "invalid_target",
				error_description: `requested resource ${identifier} is disabled`,
			});
		}
	}
	return resources;
}

function validateClientRedirectUri(
	redirectUri: string,
	applicationType: "web" | "native",
	opts: OAuthOptions<Scope[]>,
) {
	let url: URL;
	try {
		url = new URL(redirectUri);
	} catch {
		invalidRedirectUri(`redirect URI must be an absolute URI: ${redirectUri}`);
	}
	if (
		redirectUri.includes("#") ||
		url.username.length > 0 ||
		url.password.length > 0
	) {
		invalidRedirectUri(
			`redirect URI must not include credentials or a fragment: ${redirectUri}`,
		);
	}

	const isHttp = url.protocol === "http:";
	const isHttps = url.protocol === "https:";
	if (/^localhost\.+$/i.test(url.hostname)) {
		invalidRedirectUri(
			`redirect URI localhost must not include trailing dots: ${redirectUri}`,
		);
	}
	const isRedirectLoopback =
		isLoopbackIP(url.hostname) || url.hostname === "localhost";

	if (applicationType === "web") {
		if (isHttp && isInsecureRedirectUriAllowed(opts, url)) return;
		if (!isHttps || isRedirectLoopback) {
			invalidRedirectUri(
				`web clients require https redirect URIs on non-loopback hosts: ${redirectUri}`,
			);
		}
		return;
	}

	if (isHttps) {
		if (isRedirectLoopback) {
			invalidRedirectUri(
				`native clients must not use https loopback redirect URIs: ${redirectUri}`,
			);
		}
		return;
	}
	if (isHttp) {
		if (isExactLoopbackHttpRedirectUri(redirectUri)) return;
		// Loopback hosts keep the exact-host rule; the callback covers other hosts.
		if (!isLoopbackHost(url.host) && isInsecureRedirectUriAllowed(opts, url)) {
			return;
		}
		invalidRedirectUri(
			`native clients may use http only on the exact loopback hosts localhost, 127.0.0.1, or [::1]: ${redirectUri}`,
		);
	}

	if (!isNativePrivateUseRedirectUri(url)) {
		invalidRedirectUri(
			`native private-use redirect URI schemes must not use a reserved scheme; they must be an authority-free reverse-domain URI or a custom-scheme URI with a host and a path: ${redirectUri}`,
		);
	}
}

/**
 * Rejects a URI the server will POST to unless it is an absolute https URL
 * with no fragment or credentials on a publicly routable host. Back-channel
 * endpoints use it as an SSRF guard, since the server, not the browser, calls
 * them.
 */
export function assertPublicRoutableHttpsUri(field: string, uri: string): void {
	const reject = (description: string): never => {
		throw new APIError("BAD_REQUEST", {
			error: "invalid_client_metadata",
			error_description: `${field} ${description}`,
		});
	};
	let url: URL;
	try {
		url = new URL(uri);
	} catch {
		return reject("must be an absolute URL");
	}
	// Check the raw value rather than `url.hash`, which is empty for a bare
	// trailing `#` and would let that fragment delimiter through.
	if (uri.includes("#")) reject("must not include a fragment component");
	if (url.protocol !== "https:") reject("must use https");
	if (url.username || url.password) reject("must not contain credentials");
	if (isPrivateHostname(url.hostname)) {
		reject("must not point to a private or reserved address");
	}
}

const REGISTRATION_REQUEST_FIELDS = new Set(
	Object.keys(clientRegistrationRequestSchema.shape),
);

/**
 * Splits a dynamic registration request into its core fields and the fields
 * extensions define, which are stored in the client's `metadata`. Any other
 * unrecognized field is ignored (RFC 7591 §2), so a registrant cannot set
 * server-only fields or arbitrary `metadata`.
 */
function splitRegistrationRequest(
	input: Record<string, unknown>,
	opts: OAuthOptions<Scope[]>,
): {
	body: ClientRegistrationRequest;
	metadata: Record<string, unknown> | undefined;
} {
	const body = Object.fromEntries(
		Object.entries(input).filter(([field]) =>
			REGISTRATION_REQUEST_FIELDS.has(field),
		),
	);
	return {
		body: body as ClientRegistrationRequest,
		metadata: pickExtensionClientMetadata(input, opts),
	};
}

/**
 * The top-level fields of a registration that extensions declare, which are
 * stored in the client's `metadata`.
 */
function getRegisteredClientMetadataFields(
	opts: OAuthOptions<Scope[]>,
): Set<string> {
	const fields = getExtensionClientMetadataFields(opts);
	if (Object.keys(opts.authorizationDetailsTypes ?? {}).length > 0) {
		fields.add(DETAILS_TYPES_FIELD);
	}
	return fields;
}

function pickExtensionClientMetadata(
	input: object,
	opts: OAuthOptions<Scope[]>,
): Record<string, unknown> | undefined {
	const extensionFields = getRegisteredClientMetadataFields(opts);
	const metadata = Object.fromEntries(
		Object.entries(input).filter(([field]) => extensionFields.has(field)),
	);
	return Object.keys(metadata).length ? metadata : undefined;
}

export async function registerEndpoint(
	ctx: GenericEndpointContext,
	opts: OAuthOptions<Scope[]>,
): Promise<OAuthClientRegistrationResponse> {
	const { body, metadata } = splitRegistrationRequest(
		ctx.body as Record<string, unknown>,
		opts,
	);

	if (!opts.allowDynamicClientRegistration) {
		throw new APIError("FORBIDDEN", {
			error: "access_denied",
			error_description: "Client registration is disabled",
		});
	}

	// Resolve a session first. With the bearer plugin enabled it consumes the
	// Authorization header (a valid bearer becomes the session); only when no
	// session is resolved do we treat an Authorization: Bearer value as an
	// RFC 7591 initial access token.
	const session = await getSessionFromCtx(ctx);
	const tokenAuthorization = session
		? undefined
		: await authorizeInitialAccessToken(
				ctx,
				opts,
				body as ClientRegistrationRequest,
			);
	const isTokenAuthorized = Boolean(tokenAuthorization);

	if (
		!(
			session ||
			isTokenAuthorized ||
			opts.allowUnauthenticatedClientRegistration
		)
	) {
		// No session, no token, and open registration disabled. A presented but
		// invalid token already threw above, so this is the no-credentials case:
		// answer with a bare RFC 6750 §3.1 Bearer challenge and no error code.
		throw new APIError(
			"UNAUTHORIZED",
			{
				error_description: "Authentication required for client registration",
			},
			{
				...challengeHeaders("Bearer"),
				...NO_STORE_HEADERS,
			},
		);
	}

	// RFC 7591 §3.2.1 lets the server replace requested metadata: register the
	// supported grants and return them, instead of rejecting the whole request.
	const grantTypes = body.grant_types?.length
		? resolveMutuallySupportedGrantTypes(opts, body.grant_types)
		: body.grant_types;
	const droppedAuthorizationCode =
		body.grant_types?.includes("authorization_code") &&
		!grantTypes?.includes("authorization_code");
	const registrationMetadata = {
		...body,
		grant_types: grantTypes,
		// `code`, the only response type, goes with `authorization_code`; the
		// defaults derive response_types from the registered grants instead.
		response_types: droppedAuthorizationCode ? undefined : body.response_types,
	};

	if (!session && !isTokenAuthorized) {
		if (registrationMetadata.grant_types?.includes("client_credentials")) {
			throw new APIError("BAD_REQUEST", {
				error: "invalid_client_metadata",
				error_description:
					"client_credentials grant requires authenticated registration",
			});
		}
	}

	const requestedResources = Array.isArray(body.resources)
		? body.resources.filter(
				(resource): resource is string =>
					typeof resource === "string" && resource.length > 0,
			)
		: [];

	if (session) {
		await assertClientPrivileges(ctx, session, opts, "create");
	}
	const referenceId =
		tokenAuthorization?.referenceId ??
		(session && opts.clientReference
			? await opts.clientReference({
					user: session.user,
					session: session.session,
				})
			: undefined);
	// Only the server's own token check can grant machine scopes; the request
	// body never sets them.
	const clientCredentialsScopes = normalizeClientCredentialsScopes(
		tokenAuthorization?.clientCredentialsScopes ?? [],
	);
	validateClientCredentialsScopes(
		clientCredentialsScopes,
		resolveRegistrationGrantTypes(registrationMetadata),
		registrationMetadata.token_endpoint_auth_method,
		opts,
	);
	const response = await createOAuthClientRegistration(ctx, opts, {
		metadata: { ...registrationMetadata, metadata },
		registrationSource: "dynamic",
		userId: referenceId ? undefined : session?.session.userId,
		referenceId,
		requestedResources,
		clientCredentialsScopes,
	});
	ctx.setStatus(201);
	return ctx.json(response);
}

export async function assertClientRegistrationJwksUri(
	jwksUri: string,
	opts: OAuthOptions<Scope[]>,
	settings: {
		ctx?: GenericEndpointContext;
		clientId?: string;
		isClientMetadataDocument: boolean;
		clientDiscoveryId?: string;
	},
) {
	try {
		const uri = new URL(jwksUri);
		if (uri.protocol !== "https:") {
			throw new APIError("BAD_REQUEST", {
				error: "invalid_client_metadata",
				error_description: "jwks_uri must use HTTPS",
			});
		}
		if (uri.username || uri.password) {
			throw new APIError("BAD_REQUEST", {
				error: "invalid_client_metadata",
				error_description: "jwks_uri must not contain credentials",
			});
		}
		// URL.hash is empty for a bare trailing `#`, so inspect the source value.
		if (jwksUri.includes("#")) {
			throw new APIError("BAD_REQUEST", {
				error: "invalid_client_metadata",
				error_description: "jwks_uri must not include a fragment component",
			});
		}
		if (isPrivateHostname(uri.hostname)) {
			throw new APIError("BAD_REQUEST", {
				error: "invalid_client_metadata",
				error_description:
					"jwks_uri must not point to a private or reserved address",
			});
		}
		if (settings.ctx && !settings.ctx.context.isTrustedOrigin(uri.href)) {
			const { clientId, isClientMetadataDocument } = settings;
			const isSameOriginClientMetadataDocumentKey =
				isClientMetadataDocument &&
				clientId !== undefined &&
				URL.canParse(clientId) &&
				new URL(clientId).origin === uri.origin;
			const isAllowedCrossOriginClientMetadataDocumentKey =
				!isSameOriginClientMetadataDocumentKey &&
				isClientMetadataDocument &&
				clientId !== undefined &&
				(await isCrossOriginJwksUriAllowedByDiscovery(
					settings.ctx,
					getClientDiscoveries(opts).find(
						(discovery) => discovery.id === settings.clientDiscoveryId,
					),
					{ clientId, jwksUri },
				));
			if (
				!isSameOriginClientMetadataDocumentKey &&
				!isAllowedCrossOriginClientMetadataDocumentKey
			) {
				throw new APIError("BAD_REQUEST", {
					error: "invalid_client_metadata",
					error_description:
						"jwks_uri must belong to a trusted origin or the Client ID Metadata Document origin",
				});
			}
		}
	} catch (e) {
		if (isAPIError(e)) throw e;
		throw new APIError("BAD_REQUEST", {
			error: "invalid_client_metadata",
			error_description: "jwks_uri must be a valid URL",
		});
	}
}

export async function checkOAuthClient(
	client: OAuthClientRegistrationMetadata,
	opts: OAuthOptions<Scope[]>,
	settings?: {
		registrationSource?: "dynamic" | "managed" | "clientMetadataDocument";
		/** Discovery that owns a `clientMetadataDocument` registration. */
		clientDiscoveryId?: string;
		ctx?: GenericEndpointContext;
		/**
		 * Skip extension validators because the caller runs them on the
		 * metadata it saves, as a metadata document refresh does.
		 */
		skipExtensionValidation?: boolean;
	},
) {
	const isClientMetadataDocument =
		settings?.registrationSource === "clientMetadataDocument";
	const clientWithDefaults = applyOAuthClientRegistrationDefaults(
		client,
		isClientMetadataDocument
			? null
			: settings?.registrationSource === "dynamic"
				? resolveDynamicRegistrationDefaultApplicationType(opts, client)
				: "web",
	);
	const tokenEndpointAuthMethod =
		clientWithDefaults.token_endpoint_auth_method ?? "client_secret_basic";
	const supportedTokenEndpointAuthMethods = new Set(
		getSupportedAuthMethods(opts, { includeNone: true }),
	);
	if (!supportedTokenEndpointAuthMethods.has(tokenEndpointAuthMethod)) {
		throw new APIError("BAD_REQUEST", {
			error: "invalid_client_metadata",
			error_description: `unsupported token_endpoint_auth_method ${tokenEndpointAuthMethod}`,
		});
	}
	if (
		clientWithDefaults.dpop_bound_access_tokens !== undefined &&
		typeof clientWithDefaults.dpop_bound_access_tokens !== "boolean"
	) {
		throw new APIError("BAD_REQUEST", {
			error: "invalid_client_metadata",
			error_description: "dpop_bound_access_tokens must be a boolean",
		});
	}
	if (
		clientWithDefaults.require_pushed_authorization_requests !== undefined &&
		typeof clientWithDefaults.require_pushed_authorization_requests !==
			"boolean"
	) {
		throw new APIError("BAD_REQUEST", {
			error: "invalid_client_metadata",
			error_description:
				"require_pushed_authorization_requests must be a boolean",
		});
	}
	if (
		clientWithDefaults.require_pushed_authorization_requests === true &&
		!isPushedAuthorizationRequestEnabled(opts) &&
		!opts.requestUriResolver
	) {
		throw new APIError("BAD_REQUEST", {
			error: "invalid_client_metadata",
			error_description:
				"require_pushed_authorization_requests needs pushed authorization requests to be enabled",
		});
	}

	const grantTypes = clientWithDefaults.grant_types ?? [];
	const responseTypes = clientWithDefaults.response_types;
	const applicationType = clientWithDefaults.application_type as unknown;
	if (
		applicationType !== undefined &&
		applicationType !== "web" &&
		applicationType !== "native"
	) {
		throw new APIError("BAD_REQUEST", {
			error: "invalid_client_metadata",
			error_description: "application_type must be web or native",
		});
	}

	// Validate redirect URIs for redirect-based flows
	if (
		grantTypes.includes("authorization_code") &&
		(!clientWithDefaults.redirect_uris ||
			clientWithDefaults.redirect_uris.length === 0)
	) {
		throw new APIError("BAD_REQUEST", {
			error: "invalid_redirect_uri",
			error_description:
				"Redirect URIs are required for authorization_code and implicit grant types",
		});
	}

	for (const uri of clientWithDefaults.redirect_uris ?? []) {
		// A CIMD document may omit application_type. Preserve that absence in
		// storage while validating against the safe union of web and native
		// redirect forms. The native validator is that union: non-loopback HTTPS,
		// exact loopback HTTP, an authority-free reverse-domain private-use
		// scheme, or a host-bearing non-reserved custom scheme.
		validateClientRedirectUri(
			uri,
			(applicationType as "web" | "native" | undefined) ??
				(isClientMetadataDocument ? "native" : "web"),
			opts,
		);
	}
	for (const uri of clientWithDefaults.post_logout_redirect_uris ?? []) {
		let url: URL | undefined;
		try {
			url = new URL(uri);
		} catch {}
		if (!url || url.username || url.password) {
			invalidRedirectUri(
				`post-logout redirect URI must be an absolute URI without credentials: ${uri}`,
			);
		}
		if (!isRedirectUriTransportAllowed(opts, uri)) {
			invalidRedirectUri(`${INSECURE_REDIRECT_URI_MESSAGE}: ${uri}`);
		}
	}

	// Validate correlation between grant_types and response_types
	if (isClientMetadataDocument) {
		// One metadata document serves every authorization server the client talks
		// to, so it declares a grant union; require one mutual grant and let the
		// token endpoint refuse the rest.
		resolveMutuallySupportedGrantTypes(opts, grantTypes);
	} else {
		// Dynamic registration drops unsupported requested grants before this
		// check, so this rejects managed clients, client updates, and a defaulted
		// grant the server does not support.
		const supportedGrantTypes = new Set(getSupportedGrantTypes(opts));
		for (const grantType of grantTypes) {
			if (!supportedGrantTypes.has(grantType)) {
				throw new APIError("BAD_REQUEST", {
					error: "invalid_client_metadata",
					error_description: `unsupported grant_type ${grantType}`,
				});
			}
		}
	}
	if (
		grantTypes.includes("authorization_code") &&
		!responseTypes?.includes("code")
	) {
		throw new APIError("BAD_REQUEST", {
			error: "invalid_client_metadata",
			error_description:
				"When 'authorization_code' grant type is used, 'code' response type must be included",
		});
	}
	if (
		!grantTypes.includes("authorization_code") &&
		responseTypes?.includes("code")
	) {
		throw new APIError("BAD_REQUEST", {
			error: "invalid_client_metadata",
			error_description:
				"When 'code' response type is used, 'authorization_code' grant type must be included",
		});
	}

	// Validate subject_type
	if (clientWithDefaults.subject_type !== undefined) {
		if (
			clientWithDefaults.subject_type !== "public" &&
			clientWithDefaults.subject_type !== "pairwise"
		) {
			throw new APIError("BAD_REQUEST", {
				error: "invalid_client_metadata",
				error_description: `subject_type must be "public" or "pairwise"`,
			});
		}
		if (
			clientWithDefaults.subject_type === "pairwise" &&
			!opts.pairwiseSecret
		) {
			throw new APIError("BAD_REQUEST", {
				error: "invalid_client_metadata",
				error_description:
					"pairwise subject_type requires server pairwiseSecret configuration",
			});
		}
		// A client stored without a sector still uses its redirect URI host as
		// the pairwise sector, and this check cannot tell those clients apart.
		// Any app can register a custom scheme, so the host in
		// `app://rp.example.com/callback` does not identify the client.
		if (
			clientWithDefaults.subject_type === "pairwise" &&
			clientWithDefaults.redirect_uris?.some(isCustomSchemeWithHost)
		) {
			throw new APIError("BAD_REQUEST", {
				error: "invalid_client_metadata",
				error_description:
					"pairwise clients cannot use custom-scheme redirect URIs that include a host",
			});
		}
		// Per OIDC Core §8.1, when multiple redirect_uris have different hosts,
		// a sector_identifier_uri is required (not yet supported). Reject registration
		// until sector_identifier_uri support is added.
		if (
			clientWithDefaults.subject_type === "pairwise" &&
			clientWithDefaults.redirect_uris &&
			clientWithDefaults.redirect_uris.length > 1
		) {
			const hosts = new Set(
				clientWithDefaults.redirect_uris.map(
					(uri: string) => new URL(uri).host,
				),
			);
			if (hosts.size > 1) {
				throw new APIError("BAD_REQUEST", {
					error: "invalid_client_metadata",
					error_description:
						"pairwise clients with redirect_uris on different hosts require a sector_identifier_uri, which is not yet supported. All redirect_uris must share the same host.",
				});
			}
		}
	}

	const idTokenSigningAlg = clientWithDefaults.id_token_signed_response_alg;
	if (idTokenSigningAlg !== undefined) {
		const supported: string[] = getIdTokenSigningAlgorithms(
			opts,
			opts.disableJwtPlugin || !settings?.ctx
				? undefined
				: getJwtPlugin(settings.ctx.context).options,
		);
		if (!supported.includes(idTokenSigningAlg)) {
			throw new APIError("BAD_REQUEST", {
				error: "invalid_client_metadata",
				error_description: `id_token_signed_response_alg must be one of ${supported.join(", ")}`,
			});
		}
	}

	// Check requested application scopes
	const requestedScopes = (clientWithDefaults?.scope as string | undefined)
		?.split(" ")
		.filter((v) => v.length);
	const validatesRegistrationMetadata =
		settings?.registrationSource === "dynamic" ||
		settings?.registrationSource === "clientMetadataDocument";
	const allowedScopes = validatesRegistrationMetadata
		? resolveClientRegistrationScopes(opts)
		: opts.scopes;
	if (allowedScopes) {
		const validScopes = new Set(allowedScopes);
		for (const requestedScope of requestedScopes ?? []) {
			if (!validScopes?.has(requestedScope)) {
				throw new APIError("BAD_REQUEST", {
					error: "invalid_scope",
					error_description: `cannot request scope ${requestedScope}`,
				});
			}
		}
	}

	if (
		validatesRegistrationMetadata &&
		clientWithDefaults.require_pkce === false
	) {
		throw new APIError("BAD_REQUEST", {
			error: "invalid_client_metadata",
			error_description: `pkce is required for registered clients.`,
		});
	}

	// Validate client key metadata (jwks / jwks_uri). OIDC Dynamic Client
	// Registration treats these as general client metadata, not only
	// private_key_jwt key material. private_key_jwt still requires one below.
	if (clientWithDefaults.jwks || clientWithDefaults.jwks_uri) {
		// OIDC Registration: jwks and jwks_uri must not both be present.
		if (clientWithDefaults.jwks && clientWithDefaults.jwks_uri) {
			throw new APIError("BAD_REQUEST", {
				error: "invalid_client_metadata",
				error_description: "jwks and jwks_uri are mutually exclusive",
			});
		}
		if (clientWithDefaults.jwks_uri) {
			await assertClientRegistrationJwksUri(clientWithDefaults.jwks_uri, opts, {
				ctx: settings?.ctx,
				clientId: clientWithDefaults.client_id,
				isClientMetadataDocument,
				clientDiscoveryId: settings?.clientDiscoveryId,
			});
		}
		if (clientWithDefaults.jwks) {
			assertValidClientJwks(clientWithDefaults.jwks);
		}
	}
	// private_key_jwt requires key material; other methods may still register
	// client keys for OIDC features such as request objects or encrypted responses.
	if (
		tokenEndpointAuthMethod === "private_key_jwt" &&
		!clientWithDefaults.jwks &&
		!clientWithDefaults.jwks_uri
	) {
		throw new APIError("BAD_REQUEST", {
			error: "invalid_client_metadata",
			error_description: "private_key_jwt requires either jwks or jwks_uri",
		});
	}

	if (clientWithDefaults.backchannel_logout_uri !== undefined) {
		if (opts.disableJwtPlugin) {
			throw new APIError("BAD_REQUEST", {
				error: "invalid_client_metadata",
				error_description:
					"backchannel_logout_uri requires the jwt plugin (disableJwtPlugin must be false)",
			});
		}
		assertPublicRoutableHttpsUri(
			"backchannel_logout_uri",
			clientWithDefaults.backchannel_logout_uri,
		);
	}

	// The browser, not the OP, requests this URI, so the back-channel SSRF
	// guard does not apply and private or loopback hosts are allowed. Its trust
	// comes from Front-Channel Logout 1.0 §2 instead: the URI must share the
	// scheme, host, and port of a registered redirect URI, so it inherits that
	// URI's scheme policy. Nothing is signed, so the JWT plugin is not required.
	if (clientWithDefaults.frontchannel_logout_uri !== undefined) {
		let url: URL;
		try {
			url = new URL(clientWithDefaults.frontchannel_logout_uri);
		} catch {
			throw new APIError("BAD_REQUEST", {
				error: "invalid_client_metadata",
				error_description: "frontchannel_logout_uri must be an absolute URL",
			});
		}
		// Spec §2: the URI MUST NOT include a fragment. Check the raw value
		// rather than `url.hash`, which is empty for a bare trailing `#`.
		if (clientWithDefaults.frontchannel_logout_uri.includes("#")) {
			throw new APIError("BAD_REQUEST", {
				error: "invalid_client_metadata",
				error_description:
					"frontchannel_logout_uri must not include a fragment component",
			});
		}
		if (url.username || url.password) {
			throw new APIError("BAD_REQUEST", {
				error: "invalid_client_metadata",
				error_description:
					"frontchannel_logout_uri must not contain credentials",
			});
		}
		const isHttpOrHttps = url.protocol === "https:" || url.protocol === "http:";
		const sharesRedirectOrigin = (clientWithDefaults.redirect_uris ?? []).some(
			(redirectUri) => {
				try {
					return new URL(redirectUri).origin === url.origin;
				} catch {
					return false;
				}
			},
		);
		if (!isHttpOrHttps || !sharesRedirectOrigin) {
			throw new APIError("BAD_REQUEST", {
				error: "invalid_client_metadata",
				error_description:
					"frontchannel_logout_uri must use the scheme, host, and port of a registered redirect_uri",
			});
		}
	}

	if (opts.authorizationDetailsTypes !== undefined) {
		const supportedTypes = new Set(Object.keys(opts.authorizationDetailsTypes));
		if (settings?.ctx) {
			for (const type of oauthAuthorizationServerMetadata(settings.ctx, opts)
				.authorization_details_types_supported ?? []) {
				supportedTypes.add(type);
			}
		}
		validateRegisteredDetailsTypes(client.metadata, supportedTypes);
	}

	if (!settings?.skipExtensionValidation) {
		await validateExtensionClientMetadata(
			opts,
			clientWithDefaults,
			client.metadata,
		);
	}
}

/**
 * Origin of a redirect URI for comparing a post-logout redirect with the
 * client's redirect URIs. Loopback redirects match on any port, as authorization
 * does (RFC 8252 §7.3), and a private-use URI matches on its scheme and
 * authority.
 */
function redirectOriginKey(uri: string): string | undefined {
	let url: URL;
	try {
		url = new URL(uri);
	} catch {
		return undefined;
	}
	const isHttp = url.protocol === "http:" || url.protocol === "https:";
	const isLoopback = isLoopbackIP(url.hostname) || url.hostname === "localhost";
	return isHttp && isLoopback
		? `${url.protocol}//${url.hostname}`
		: `${url.protocol}//${url.host}`;
}

export function assertPostLogoutRedirectOrigins(
	postLogoutRedirectUris: string[] | undefined,
	allowedOriginUris: string[],
	allowedDescription: string,
) {
	if (!postLogoutRedirectUris?.length) return;
	const allowedOrigins = new Set(
		allowedOriginUris.map(redirectOriginKey).filter((key) => key),
	);
	for (const uri of postLogoutRedirectUris) {
		const key = redirectOriginKey(uri);
		if (!key || !allowedOrigins.has(key)) {
			throw new APIError("BAD_REQUEST", {
				error: "invalid_client_metadata",
				error_description: `post_logout_redirect_uri ${uri} must share an origin with ${allowedDescription}`,
			});
		}
	}
}

/**
 * Holds the post-logout URIs of a client allowed to log out to the origins of
 * its redirect URIs. A metadata document's own URL is also an origin its
 * owner controls.
 */
export function assertEndSessionClientOrigins(client: {
	clientId: string;
	redirectUris: string[] | undefined;
	postLogoutRedirectUris: string[] | undefined;
	isMetadataDocument: boolean;
}) {
	const redirectUris = client.redirectUris ?? [];
	assertPostLogoutRedirectOrigins(
		client.postLogoutRedirectUris,
		client.isMetadataDocument
			? [...redirectUris, client.clientId]
			: redirectUris,
		client.isMetadataDocument
			? "its redirect_uris or client_id"
			: "its redirect_uris",
	);
}

interface CreateOAuthClientRegistrationBaseInput {
	/** Validated endpoint metadata or trusted internal metadata. */
	metadata: OAuthClientRegistrationMetadata;
	/** Already-authorized owner inputs resolved by the endpoint adapter. */
	userId?: string;
	referenceId?: string;
	/** Internal fixed identifier seam for verified client discovery. */
	clientId?: string;
}

export type CreateOAuthClientRegistrationInput =
	| (CreateOAuthClientRegistrationBaseInput & {
			registrationSource: "dynamic";
			/** Client-requested DCR resources resolved and linked by the operation. */
			requestedResources?: string[];
			/** Scope ceiling granted by the initial access token check. */
			clientCredentialsScopes?: Scope[];
	  })
	| (CreateOAuthClientRegistrationBaseInput & {
			registrationSource: "managed";
			/**
			 * Created through `createOAuthClient` rather than an admin method, so
			 * `clientRegistrationEnableEndSession` decides whether it may log out.
			 */
			selfService?: boolean;
			/**
			 * Resources to link to the new client. The caller must authorize the
			 * `link` resource privilege for each one before persisting.
			 */
			requestedResources?: string[];
			/** Server-owned scope ceiling configured by an administrator. */
			clientCredentialsScopes?: Scope[];
	  });

export interface OAuthClientRegistrationResult {
	client: SchemaClient<Scope[]>;
	clientSecret?: string;
	resources: string[];
	created: boolean;
}

export interface RegisterClientMetadataDocumentInput {
	metadata: OAuthClient;
	clientId: string;
	clientDiscoveryId: string;
	existingClient?: SchemaClient<Scope[]>;
}

const CLIENT_REGISTRATION_COLLISION = Symbol("client-registration-collision");

type ClientRegistrationCollision =
	| {
			[CLIENT_REGISTRATION_COLLISION]: true;
			kind: "oauth-client-row-unique";
			clientId: string;
			cause: unknown;
	  }
	| {
			[CLIENT_REGISTRATION_COLLISION]: true;
			kind: "oauth-client-resource-link-unique";
			clientId: string;
			resourceId: string;
			cause: unknown;
	  };

function isClientRegistrationCollision(
	error: unknown,
): error is ClientRegistrationCollision {
	if (!error || typeof error !== "object") return false;
	const candidate = error as {
		[CLIENT_REGISTRATION_COLLISION]?: unknown;
		kind?: unknown;
		cause?: unknown;
	};
	return (
		candidate[CLIENT_REGISTRATION_COLLISION] === true &&
		(candidate.kind === "oauth-client-row-unique" ||
			candidate.kind === "oauth-client-resource-link-unique") &&
		"cause" in candidate
	);
}

/**
 * Creates and persists one canonical OAuth client registration.
 *
 * Authorization and ownership resolution belong to endpoint adapters. This
 * operation owns metadata normalization, validation, credentials, persistence,
 * and resource links so canonical creation paths share one transactional
 * boundary.
 */
async function persistOAuthClientRegistration(
	ctx: GenericEndpointContext,
	opts: OAuthOptions<Scope[]>,
	input:
		| CreateOAuthClientRegistrationInput
		| (RegisterClientMetadataDocumentInput & {
				registrationSource: "clientMetadataDocument";
		  }),
): Promise<OAuthClientRegistrationResult> {
	const registrationMetadata =
		input.registrationSource === "dynamic" && !input.metadata.scope
			? {
					...input.metadata,
					scope: (opts.clientRegistrationDefaultScopes ?? opts.scopes)?.join(
						" ",
					),
				}
			: input.metadata;
	const body = applyOAuthClientRegistrationDefaults(
		registrationMetadata,
		input.registrationSource === "clientMetadataDocument"
			? null
			: input.registrationSource === "dynamic"
				? resolveDynamicRegistrationDefaultApplicationType(
						opts,
						registrationMetadata,
					)
				: "web",
	);

	// Determine whether registration request for public client
	// https://datatracker.ietf.org/doc/html/rfc7591#section-2
	const isPublic = body.token_endpoint_auth_method === "none";
	const isPrivateKeyJwt = body.token_endpoint_auth_method === "private_key_jwt";
	const isExtensionAuthMethod = isExtensionTokenEndpointAuthMethod(
		opts,
		body.token_endpoint_auth_method,
	);

	// Check if client parameters are valid combination
	await checkOAuthClient(body, opts, {
		registrationSource: input.registrationSource,
		clientDiscoveryId:
			input.registrationSource === "clientMetadataDocument"
				? input.clientDiscoveryId
				: undefined,
		ctx,
		// A refresh validates the merge with the current row before saving.
		skipExtensionValidation:
			input.registrationSource === "clientMetadataDocument" &&
			Boolean(input.existingClient),
	});

	// Generate clientId and clientSecret based on its type
	const clientId =
		input.clientId ??
		opts.generateClientId?.() ??
		generateRandomString(32, "a-z", "A-Z");
	const clientSecret =
		isPublic || isPrivateKeyJwt || isExtensionAuthMethod
			? undefined
			: opts.generateClientSecret?.() || generateRandomString(32, "a-z", "A-Z");
	const storedClientSecret = clientSecret
		? await storeClientSecret(ctx, opts, clientSecret)
		: undefined;
	const isPKCEOptionalForRegisteredClient =
		input.registrationSource === "dynamic" &&
		!isPublic &&
		opts.clientRegistrationRequirePKCE === false;
	const requirePKCE =
		body.require_pkce ??
		(isPKCEOptionalForRegisteredClient ? false : undefined);

	// Create the client with the existing schema
	const iat = Math.floor(Date.now() / 1000);
	const effectiveBody =
		input.registrationSource === "dynamic" ||
		input.registrationSource === "clientMetadataDocument"
			? {
					...body,
					scope: resolveClientRegistrationScopes(opts).join(" "),
				}
			: body;
	const { resources: _requestedResources, ...persistableBody } = effectiveBody;
	const owner =
		input.registrationSource === "clientMetadataDocument"
			? undefined
			: {
					userId: input.userId,
					referenceId: input.referenceId,
				};
	const schema = oauthToSchema({
		...persistableBody,
		redirect_uris: body.redirect_uris ?? [],
		// Dynamic registration should not have disabled defined
		disabled: undefined,
		// Required if client secret is issued
		client_secret_expires_at: storedClientSecret
			? input.registrationSource === "dynamic"
				? opts.clientRegistrationClientSecretExpiration
					? toExpJWT(opts.clientRegistrationClientSecretExpiration, iat)
					: 0
				: (body.client_secret_expires_at ?? 0)
			: undefined,
		// Override
		client_id: clientId,
		client_secret: storedClientSecret,
		client_id_issued_at: iat,
		require_pkce: requirePKCE,
		user_id: owner?.referenceId ? undefined : owner?.userId,
		reference_id: owner?.referenceId,
	});
	// A discovery refresh leaves the stored ceiling alone (see the update below).
	schema.clientCredentialsScopes =
		input.registrationSource === "clientMetadataDocument"
			? []
			: (input.clientCredentialsScopes ?? []);
	schema.clientDiscoveryId =
		input.registrationSource === "clientMetadataDocument"
			? input.clientDiscoveryId
			: null;
	schema.sectorIdentifier = deriveSectorIdentifier(
		clientId,
		body.redirect_uris,
	);
	const existingClient =
		input.registrationSource === "clientMetadataDocument"
			? input.existingClient
			: undefined;
	const endSessionPolicySource =
		input.registrationSource !== "managed"
			? input.registrationSource
			: input.selfService
				? "createOAuthClient"
				: undefined;
	const assertEndSessionOrigins = () =>
		assertEndSessionClientOrigins({
			clientId,
			redirectUris: body.redirect_uris,
			postLogoutRedirectUris: body.post_logout_redirect_uris,
			isMetadataDocument: endSessionPolicySource === "clientMetadataDocument",
		});
	// A refresh checks the stored decision inside its transaction below.
	if (endSessionPolicySource && !existingClient) {
		const policy = opts.clientRegistrationEnableEndSession;
		let enableEndSession = policy === true;
		if (typeof policy === "function") {
			const {
				metadata: _metadata,
				client_secret: _clientSecret,
				client_secret_expires_at: _clientSecretExpiresAt,
				client_id_issued_at: _clientIdIssuedAt,
				user_id: _userId,
				reference_id: _referenceId,
				disabled: _disabled,
				skip_consent: _skipConsent,
				enable_end_session: _enableEndSession,
				require_pkce: _requirePKCE,
				...clientMetadata
			} = body;
			enableEndSession =
				(await policy({
					client: { ...clientMetadata, client_id: clientId },
					registrationSource: endSessionPolicySource,
				})) === true;
		}
		if (enableEndSession) assertEndSessionOrigins();
		schema.enableEndSession = enableEndSession || undefined;
	}
	if (
		input.registrationSource === "clientMetadataDocument" &&
		body.application_type === undefined
	) {
		schema.applicationType = null;
	}
	const requestedResources =
		input.registrationSource === "clientMetadataDocument"
			? []
			: (input.requestedResources ?? []);
	if (input.registrationSource === "dynamic") {
		assertDynamicRegistrationResourcesAllowed(opts, requestedResources);
	}
	const resources = await resolveClientRegistrationResources(
		ctx,
		opts,
		requestedResources,
	);
	const clientModel = opts.schema?.oauthClient?.modelName ?? "oauthClient";
	const clientResourceModel =
		opts.schema?.oauthClientResource?.modelName ?? "oauthClientResource";
	const clientDiscoveryId =
		input.registrationSource === "clientMetadataDocument"
			? input.clientDiscoveryId
			: null;
	const persistenceResult = await runWithTransaction(
		ctx.context.adapter,
		async () => {
			const adapter = await getCurrentAdapter(ctx.context.adapter);
			let storedClient: SchemaClient<Scope[]>;
			let created = false;
			if (existingClient) {
				// Read the row as it is now, inside the transaction, rather than
				// as read before the document fetch, so a logout grant or admin
				// metadata change made meanwhile is honored, and validate the
				// result before saving it. Without extensions, a refresh leaves
				// metadata alone.
				const currentClient = await adapter.findOne<SchemaClient<Scope[]>>({
					model: clientModel,
					where: [{ field: "clientId", value: clientId }],
				});
				if (currentClient?.enableEndSession) assertEndSessionOrigins();
				let metadata: Record<string, unknown> | null | undefined;
				const registeredFields = getRegisteredClientMetadataFields(opts);
				if (hasExtensionClientMetadata(opts) || registeredFields.size > 0) {
					const merged = stripReservedOAuthClientMetadataExtensions(
						mergeDocumentExtensionMetadata(
							registeredFields,
							currentClient?.metadata,
							body.metadata,
						),
					);
					await validateExtensionClientMetadata(opts, body, merged);
					// A validate-only extension has no fields to persist. Leave the
					// stored metadata alone unless this refresh owns registered fields.
					if (registeredFields.size > 0) {
						metadata = merged && Object.keys(merged).length > 0 ? merged : null;
					}
				}
				// Server-owned fields (disabled, consent and logout settings, the
				// ceiling) can change while this refresh fetches metadata, so the
				// refresh never writes them.
				const {
					clientCredentialsScopes: _ceiling,
					disabled: _disabled,
					skipConsent: _skipConsent,
					enableEndSession: _enableEndSession,
					...refreshed
				} = schema;
				// An update skips undefined values, so a field the document no longer
				// lists is cleared explicitly.
				const omittedDocumentFields = Object.fromEntries(
					METADATA_DOCUMENT_CLIENT_FIELDS.map((field) => [
						field,
						refreshed[field] ?? clearedDocumentFieldValue(field),
					]),
				);
				const updatedClient = await adapter.update<SchemaClient<Scope[]>>({
					model: clientModel,
					where: [
						{ field: "clientId", value: clientId },
						{
							field: "clientDiscoveryId",
							value: clientDiscoveryId,
						},
					],
					update: {
						...refreshed,
						...omittedDocumentFields,
						metadata,
						// A client stored without a sector keeps the host-derived one.
						sectorIdentifier: existingClient.sectorIdentifier
							? schema.sectorIdentifier
							: null,
						createdAt: existingClient.createdAt,
						updatedAt: new Date(iat * 1000),
					},
				});
				if (!updatedClient) {
					throw new APIError("BAD_REQUEST", {
						error: "invalid_client",
						error_description: "client no longer exists",
					});
				}
				storedClient = updatedClient;
			} else {
				try {
					storedClient = await adapter.create<SchemaClient<Scope[]>>({
						model: clientModel,
						data: {
							...schema,
							createdAt: new Date(iat * 1000),
							updatedAt: new Date(iat * 1000),
						},
					});
				} catch (error) {
					if (
						input.registrationSource === "clientMetadataDocument" &&
						isUniqueViolation(error)
					) {
						throw {
							[CLIENT_REGISTRATION_COLLISION]: true,
							kind: "oauth-client-row-unique",
							clientId,
							cause: error,
						} satisfies ClientRegistrationCollision;
					}
					throw error;
				}
				created = true;
			}

			const linkedResources =
				resources.length === 0
					? []
					: await adapter.findMany<OAuthClientResource>({
							model: clientResourceModel,
							where: [{ field: "clientId", value: clientId }],
						});
			const linkedResourceIds = new Set(
				linkedResources.map((link) => link.resourceId),
			);
			const now = new Date();
			for (const resourceId of resources) {
				if (linkedResourceIds.has(resourceId)) continue;
				try {
					await adapter.create<OAuthClientResource>({
						model: clientResourceModel,
						data: {
							clientId,
							resourceId,
							createdAt: now,
						},
					});
				} catch (error) {
					if (
						input.registrationSource === "clientMetadataDocument" &&
						isUniqueViolation(error)
					) {
						throw {
							[CLIENT_REGISTRATION_COLLISION]: true,
							kind: "oauth-client-resource-link-unique",
							clientId,
							resourceId,
							cause: error,
						} satisfies ClientRegistrationCollision;
					}
					throw error;
				}
			}
			return { client: storedClient, created };
		},
	);

	return {
		client: persistenceResult.client,
		clientSecret,
		resources,
		created: persistenceResult.created,
	};
}

function createOAuthClientRegistrationResponse(
	result: OAuthClientRegistrationResult,
	opts: OAuthOptions<Scope[]>,
): OAuthClientRegistrationResponse {
	const responseBody: OAuthClientRegistrationResponse = schemaToOAuth({
		...result.client,
		clientSecret: result.clientSecret
			? (opts.prefix?.clientSecret ?? "") + result.clientSecret
			: undefined,
	});
	if (result.resources.length > 0) responseBody.resources = result.resources;
	return responseBody;
}

function createOAuthClientAdministrativeResponse(
	result: OAuthClientRegistrationResult,
	opts: OAuthOptions<Scope[]>,
): OAuthClientAdministrativeResponse {
	return {
		...createOAuthClientRegistrationResponse(result, opts),
		client_credentials_scopes: [
			...(result.client.clientCredentialsScopes ?? []),
		],
	};
}

/**
 * Creates and persists one canonical OAuth client registration.
 */
async function createOAuthClientRegistration(
	ctx: GenericEndpointContext,
	opts: OAuthOptions<Scope[]>,
	input: CreateOAuthClientRegistrationInput,
): Promise<OAuthClientRegistrationResponse> {
	const result = await persistOAuthClientRegistration(ctx, opts, input);
	return createOAuthClientRegistrationResponse(result, opts);
}

async function createOAuthClientAdministrativeRegistration(
	ctx: GenericEndpointContext,
	opts: OAuthOptions<Scope[]>,
	input: CreateOAuthClientRegistrationInput,
): Promise<OAuthClientAdministrativeResponse> {
	const result = await persistOAuthClientRegistration(ctx, opts, input);
	return createOAuthClientAdministrativeResponse(result, opts);
}

function assertClientDiscoveryOwnership(
	client: SchemaClient<Scope[]> | undefined,
	clientDiscoveryId: string,
): void {
	if (!client || client.clientDiscoveryId === clientDiscoveryId) return;
	throw new APIError("BAD_REQUEST", {
		error: "invalid_client",
		error_description:
			"client_id is already owned by a different registration source",
	});
}

/**
 * The `metadata` a metadata document registration stores. The document owns the
 * fields extensions declare, so a refresh replaces them, including removing
 * ones it no longer declares. Other stored keys, such as ones an admin set, are
 * kept.
 */
function mergeDocumentExtensionMetadata(
	extensionFields: ReadonlySet<string>,
	storedMetadata: SchemaClient<Scope[]>["metadata"] | undefined,
	documentMetadata: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
	const owned = ([field]: [string, unknown]) => extensionFields.has(field);
	const metadata = {
		...Object.fromEntries(
			Object.entries(parseClientMetadata(storedMetadata) ?? {}).filter(
				(entry) => !owned(entry),
			),
		),
		...Object.fromEntries(Object.entries(documentMetadata ?? {}).filter(owned)),
	};
	return Object.keys(metadata).length ? metadata : undefined;
}

/**
 * First-party persistence seam for a validated Client ID Metadata Document.
 *
 * This operation owns both initial creation and atomic replacement. It never
 * generates a client secret, preserves operator-controlled flags on
 * replacement, and ensures server-default resource links in the same
 * transaction.
 *
 * @internal
 */
export async function registerClientMetadataDocument(
	ctx: GenericEndpointContext,
	opts: OAuthOptions<Scope[]>,
	input: RegisterClientMetadataDocumentInput,
): Promise<OAuthClientRegistrationResult> {
	assertClientDiscoveryOwnership(input.existingClient, input.clientDiscoveryId);
	if (
		input.metadata.backchannel_logout_uri !== undefined ||
		input.metadata.backchannel_logout_session_required !== undefined
	) {
		throw new APIError("BAD_REQUEST", {
			error: "invalid_client_metadata",
			error_description:
				"Client ID Metadata Documents cannot register a back-channel logout target",
		});
	}
	if (
		(input.metadata.token_endpoint_auth_method ?? "none") !== "none" &&
		input.metadata.token_endpoint_auth_method !== "private_key_jwt"
	) {
		throw new APIError("BAD_REQUEST", {
			error: "invalid_client_metadata",
			error_description:
				"Client ID Metadata Document clients cannot use a shared secret",
		});
	}
	const toRegistrationInput = (
		existingClient: SchemaClient<Scope[]> | undefined,
	) => ({
		...input,
		existingClient,
		metadata: {
			...input.metadata,
			// Only the declared fields; a refresh merges them with the current
			// row when it saves.
			metadata: pickExtensionClientMetadata(input.metadata, opts),
			token_endpoint_auth_method:
				input.metadata.token_endpoint_auth_method ?? "none",
			client_secret: undefined,
			client_secret_expires_at: undefined,
		},
		registrationSource: "clientMetadataDocument" as const,
	});
	try {
		return await persistOAuthClientRegistration(
			ctx,
			opts,
			toRegistrationInput(input.existingClient),
		);
	} catch (error) {
		if (!isClientRegistrationCollision(error)) throw error;
		const clientModel = opts.schema?.oauthClient?.modelName ?? "oauthClient";
		const clientResourceModel =
			opts.schema?.oauthClientResource?.modelName ?? "oauthClientResource";
		const currentClient = await ctx.context.adapter.findOne<
			SchemaClient<Scope[]>
		>({
			model: clientModel,
			where: [{ field: "clientId", value: input.clientId }],
		});
		if (
			error.clientId !== input.clientId ||
			!currentClient ||
			currentClient.clientDiscoveryId !== input.clientDiscoveryId
		) {
			throw error.cause;
		}
		if (error.kind === "oauth-client-resource-link-unique") {
			const exactLink = await ctx.context.adapter.findOne<OAuthClientResource>({
				model: clientResourceModel,
				where: [
					{ field: "clientId", value: error.clientId },
					{ field: "resourceId", value: error.resourceId },
				],
			});
			if (!exactLink) throw error.cause;
		}
		try {
			return await persistOAuthClientRegistration(
				ctx,
				opts,
				toRegistrationInput(currentClient),
			);
		} catch (retryError) {
			if (isClientRegistrationCollision(retryError)) {
				throw retryError.cause;
			}
			throw retryError;
		}
	}
}

export function createOAuthClientEndpoint(
	ctx: GenericEndpointContext,
	opts: OAuthOptions<Scope[]>,
	settings: { admin: true },
): Promise<OAuthClientAdministrativeResponse>;
export function createOAuthClientEndpoint(
	ctx: GenericEndpointContext,
	opts: OAuthOptions<Scope[]>,
	settings?: { admin?: false },
): Promise<OAuthClientRegistrationResponse>;
export async function createOAuthClientEndpoint(
	ctx: GenericEndpointContext,
	opts: OAuthOptions<Scope[]>,
	settings?: { admin?: boolean },
): Promise<
	OAuthClientAdministrativeResponse | OAuthClientRegistrationResponse
> {
	const session = await getSessionFromCtx(ctx);
	await assertClientPrivileges(ctx, session, opts, "create");
	if (!session) throw new APIError("UNAUTHORIZED");
	const referenceId = opts.clientReference
		? await opts.clientReference({
				user: session.user,
				session: session.session,
			})
		: undefined;
	const { client_credentials_scopes: rawClientCredentialsScopes, ...metadata } =
		ctx.body as OAuthClientRegistrationMetadata & {
			client_credentials_scopes?: string[];
		};
	const clientCredentialsScopes = settings?.admin
		? normalizeClientCredentialsScopes(rawClientCredentialsScopes ?? [])
		: [];
	const grantTypes = resolveRegistrationGrantTypes(metadata);
	validateClientCredentialsScopes(
		clientCredentialsScopes,
		grantTypes,
		metadata.token_endpoint_auth_method,
		opts,
	);
	if (clientCredentialsScopes.length > 0) {
		await assertClientPrivileges(
			ctx,
			session,
			opts,
			"configure-client-credentials-scopes",
		);
	}
	const requestedResources = settings?.admin ? metadata.resources : undefined;
	for (const identifier of new Set(requestedResources ?? [])) {
		await assertResourcePrivileges(ctx, session, opts, "link", identifier);
	}
	const registrationInput: CreateOAuthClientRegistrationInput = {
		metadata,
		registrationSource: "managed",
		selfService: !settings?.admin,
		userId: referenceId ? undefined : session.session.userId,
		referenceId,
		clientCredentialsScopes,
		...(requestedResources ? { requestedResources } : {}),
	};
	const responseBody = settings?.admin
		? await createOAuthClientAdministrativeRegistration(
				ctx,
				opts,
				registrationInput,
			)
		: await createOAuthClientRegistration(ctx, opts, registrationInput);
	ctx.setStatus(201);
	return ctx.json(responseBody);
}

/**
 * Converts an OAuth 2.0 Dynamic Client Schema to a Database Schema
 *
 * @param input
 * @returns
 */
export function oauthToSchema(
	input: OAuthClientRegistrationMetadata & {
		client_id: string;
	},
): SchemaClient<Scope[]>;
export function oauthToSchema(
	input: OAuthClientRegistrationMetadata,
): Partial<SchemaClient<Scope[]>>;
export function oauthToSchema(
	input: OAuthClientRegistrationMetadata,
): Partial<SchemaClient<Scope[]>> {
	const {
		// Important Fields
		client_id: clientId,
		client_secret: clientSecret,
		client_secret_expires_at: _expiresAt,
		scope: _scope,
		// Recommended client data
		user_id: userId,
		client_id_issued_at: _createdAt,
		// UI Metadata
		client_name: name,
		client_uri: uri,
		logo_uri: icon,
		contacts,
		tos_uri: tos,
		policy_uri: policy,
		// Client key metadata (only one can be used)
		jwks: inputJwks,
		jwks_uri: jwksUri,
		// User Software Identifiers
		software_id: softwareId,
		software_version: softwareVersion,
		software_statement: softwareStatement,
		// Authentication Metadata
		redirect_uris: redirectUris,
		post_logout_redirect_uris: postLogoutRedirectUris,
		backchannel_logout_uri: backchannelLogoutUri,
		backchannel_logout_session_required: backchannelLogoutSessionRequired,
		frontchannel_logout_uri: frontchannelLogoutUri,
		frontchannel_logout_session_required: frontchannelLogoutSessionRequired,
		token_endpoint_auth_method: tokenEndpointAuthMethod,
		grant_types: grantTypes,
		response_types: responseTypes,
		application_type: applicationType,
		// Not Part of RFC7591 Spec
		disabled,
		skip_consent: skipConsent,
		enable_end_session: enableEndSession,
		require_pkce: requirePKCE,
		dpop_bound_access_tokens: dpopBoundAccessTokens,
		require_pushed_authorization_requests: requirePushedAuthorizationRequests,
		subject_type: subjectType,
		id_token_signed_response_alg: idTokenSignedResponseAlg,
		reference_id: referenceId,
		metadata: inputMetadata,
	} = input;

	// Type conversions
	let expiresAt: Date | undefined;
	if (_expiresAt !== undefined && _expiresAt !== 0) {
		try {
			// A number is seconds since the epoch; a string is a span from now ("30d").
			expiresAt = new Date(
				toExpJWT(_expiresAt, Math.floor(Date.now() / 1000)) * 1000,
			);
			// A number too large for a Date yields an invalid date instead of throwing
			if (Number.isNaN(expiresAt.getTime())) throw new RangeError();
		} catch {
			throw new APIError("BAD_REQUEST", {
				error: "invalid_client_metadata",
				error_description:
					'client_secret_expires_at must be seconds since the epoch or a time span such as "30d"',
			});
		}
	}
	const createdAt = _createdAt ? new Date(_createdAt * 1000) : undefined;
	const scopes = _scope?.split(" ");
	const metadataObj = stripReservedOAuthClientMetadataExtensions(
		inputMetadata ?? {},
	);
	const metadata =
		metadataObj && Object.keys(metadataObj).length ? metadataObj : undefined;

	return {
		// Important Fields
		clientId,
		clientSecret,
		disabled,
		scopes,
		// Recommended client data
		userId,
		createdAt,
		expiresAt,
		// UI Metadata
		name,
		uri,
		icon,
		contacts,
		tos,
		policy,
		// User Software Identifiers
		softwareId,
		softwareVersion,
		softwareStatement,
		// Authentication Metadata
		redirectUris,
		postLogoutRedirectUris,
		backchannelLogoutUri,
		backchannelLogoutSessionRequired,
		frontchannelLogoutUri,
		frontchannelLogoutSessionRequired,
		tokenEndpointAuthMethod,
		grantTypes,
		responseTypes,
		// Client key metadata
		jwks: inputJwks ? JSON.stringify(inputJwks) : undefined,
		jwksUri: jwksUri,
		applicationType,
		// All other metadata
		skipConsent,
		enableEndSession,
		requirePKCE,
		dpopBoundAccessTokens,
		requirePushedAuthorizationRequests,
		subjectType,
		idTokenSignedResponseAlg: idTokenSignedResponseAlg as
			| SchemaClient<Scope[]>["idTokenSignedResponseAlg"]
			| undefined,
		referenceId,
		metadata,
	};
}

/**
 * Converts a Database Schema to an OAuth 2.0 Dynamic Client Schema
 * @param input
 * @param cleaned - default true, determines if the output has only Oauth 2.0 compatible data
 * @returns
 */
export function schemaToOAuth(input: SchemaClient<Scope[]>): OAuthClient {
	const {
		// Important Fields
		clientId,
		clientSecret,
		disabled,
		scopes,
		// Recommended client data
		userId,
		createdAt,
		updatedAt: _updatedAt,
		expiresAt,
		// UI Metadata
		name,
		uri,
		icon,
		contacts,
		tos,
		policy,
		// User Software Identifiers
		softwareId,
		softwareVersion,
		softwareStatement,
		// Authentication Metadata
		redirectUris,
		postLogoutRedirectUris,
		backchannelLogoutUri,
		backchannelLogoutSessionRequired,
		frontchannelLogoutUri,
		frontchannelLogoutSessionRequired,
		tokenEndpointAuthMethod,
		grantTypes,
		responseTypes,
		applicationType,
		// Jwks
		jwks,
		jwksUri,
		// All other metadata
		skipConsent,
		enableEndSession,
		requirePKCE,
		dpopBoundAccessTokens,
		requirePushedAuthorizationRequests,
		subjectType,
		idTokenSignedResponseAlg,
		referenceId,
		metadata, // in JSON format
	} = input;

	// Type conversions
	const _expiresAt = expiresAt
		? Math.round(new Date(expiresAt).getTime() / 1000)
		: undefined;
	const _createdAt = createdAt
		? Math.round(new Date(createdAt).getTime() / 1000)
		: undefined;
	const _scopes = scopes?.join(" ");
	const _metadata = stripReservedOAuthClientMetadataExtensions(
		parseClientMetadata(metadata),
	);

	return {
		// All other metadata
		..._metadata,
		// Important Fields
		client_id: clientId,
		client_secret: clientSecret ?? undefined,
		client_secret_expires_at: clientSecret ? (_expiresAt ?? 0) : undefined,
		scope: _scopes ?? undefined,
		// Recommended client data
		user_id: userId ?? undefined,
		client_id_issued_at: _createdAt ?? undefined,
		// UI Metadata
		client_name: name ?? undefined,
		client_uri: uri ?? undefined,
		logo_uri: icon ?? undefined,
		contacts: contacts ?? undefined,
		tos_uri: tos ?? undefined,
		policy_uri: policy ?? undefined,
		// Client key metadata (only one can be used)
		jwks: jwks
			? (JSON.parse(jwks) as { keys: Record<string, unknown>[] })
			: undefined,
		jwks_uri: jwksUri ?? undefined,
		// User Software Identifiers
		software_id: softwareId ?? undefined,
		software_version: softwareVersion ?? undefined,
		software_statement: softwareStatement ?? undefined,
		// Authentication Metadata
		redirect_uris: redirectUris ?? [],
		post_logout_redirect_uris: postLogoutRedirectUris ?? undefined,
		backchannel_logout_uri: backchannelLogoutUri ?? undefined,
		backchannel_logout_session_required:
			backchannelLogoutSessionRequired ?? undefined,
		frontchannel_logout_uri: frontchannelLogoutUri ?? undefined,
		frontchannel_logout_session_required:
			frontchannelLogoutSessionRequired ?? undefined,
		token_endpoint_auth_method: tokenEndpointAuthMethod ?? undefined,
		grant_types: grantTypes ?? undefined,
		response_types: responseTypes ?? undefined,
		application_type: applicationType ?? undefined,
		// Not Part of RFC7591 Spec
		disabled: disabled ?? undefined,
		skip_consent: skipConsent ?? undefined,
		enable_end_session: enableEndSession ?? undefined,
		require_pkce: requirePKCE ?? undefined,
		dpop_bound_access_tokens: dpopBoundAccessTokens ?? undefined,
		require_pushed_authorization_requests:
			requirePushedAuthorizationRequests ?? undefined,
		subject_type: subjectType ?? undefined,
		id_token_signed_response_alg: idTokenSignedResponseAlg ?? undefined,
		reference_id: referenceId ?? undefined,
	};
}
