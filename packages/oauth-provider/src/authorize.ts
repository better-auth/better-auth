import type { GenericEndpointContext } from "@better-auth/core";
import { isBrowserFetchRequest } from "@better-auth/core/utils/fetch-metadata";
import { isLoopbackIP } from "@better-auth/core/utils/host";
import { INSECURE_REDIRECT_URI_MESSAGE } from "@better-auth/core/utils/redirect-uri";
import { appendQueryParams } from "@better-auth/core/utils/url";
import { getSessionFromCtx, isAPIError } from "better-auth/api";
import { generateRandomString, makeSignature } from "better-auth/crypto";
import type { Verification } from "better-auth/db";
import { APIError } from "better-call";
import { LEVEL_0_ACR } from "./authentication-context";
import {
	canSatisfyEssentialAcrRequest,
	getRequestedUserInfoClaims,
	isValidOidcClaimsRequest,
} from "./claims-request";
import { oAuthState } from "./oauth";
import type { OAuthErrorCode, OAuthRedirectOnError } from "./oauth-endpoint";
import { mapIssuesToOAuthError } from "./oauth-endpoint";
import { resolveResourcePolicy } from "./resources";
import {
	canonicalizeOAuthQueryParams,
	postLoginClearedParam,
	setSignedOAuthQueryParameterNames,
	signedQueryIssuedAtParam,
} from "./signed-query";
import { getSupportedClaims } from "./standard-claims";
import type {
	OAuthAuthorizationQuery,
	OAuthOptions,
	Scope,
	VerificationValue,
} from "./types";
import { authorizationQuerySchema, RedirectUriSyntaxSchema } from "./types/zod";

import {
	canSignIdTokens,
	clientAllowsGrant,
	findConsent,
	getClient,
	getConsentReferenceId,
	getJwtPlugin,
	isPKCERequired,
	isRedirectUriTransportAllowed,
	isSessionFreshForSignedQuery,
	parsePrompt,
	removeMaxAgeFromQuery,
	removePromptFromQuery,
	storeToken,
	toResourceList,
} from "./utils";

/**
 * Whether a past authentication is still fresh enough for an OIDC `max_age`
 * request: true when no more than `maxAge` seconds have elapsed since the user
 * last authenticated. The caller supplies `now`, keeping this pure.
 */
function isWithinMaxAge(
	sessionCreatedAt: Date,
	maxAgeSeconds: number,
	now: Date,
): boolean {
	if (maxAgeSeconds === 0) return false;
	return now.getTime() - sessionCreatedAt.getTime() <= maxAgeSeconds * 1000;
}

export function getPostLoginQuery(
	query: URLSearchParams,
	newAuthentication: boolean,
	sessionCreatedAt: Date,
	now: Date,
	signedQueryIssuedAt: Date | undefined,
) {
	if (
		newAuthentication &&
		isSessionFreshForSignedQuery(sessionCreatedAt, signedQueryIssuedAt)
	) {
		return removeMaxAgeFromQuery(removePromptFromQuery(query, "login"));
	}
	// Older signed queries lack an issue time. An explicit sign-in can satisfy
	// their login prompt, while the original max_age constraint still applies.
	if (newAuthentication && !signedQueryIssuedAt) {
		query = removePromptFromQuery(query, "login");
	}
	if (parsePrompt(query.get("prompt") ?? "").has("login")) return null;
	const maxAge = query.get("max_age");
	if (
		maxAge !== null &&
		!isWithinMaxAge(sessionCreatedAt, Number(maxAge), now)
	) {
		return null;
	}
	return query;
}

export type OAuthRedirectResult = {
	redirect: true;
	url: string;
};

function removeMaxAgeFromAuthorizationQuery(
	query: OAuthAuthorizationQuery,
): OAuthAuthorizationQuery {
	const { max_age: _maxAge, ...queryWithoutMaxAge } = query;
	return queryWithoutMaxAge;
}

/**
 * Formats an error url. Per OIDC Core 1.0 §5 / RFC 6749 §4.2.2.1, errors on
 * implicit and hybrid flows are delivered in the URL fragment, not the query.
 * Callers on the code flow (default) omit `mode` and get query delivery.
 */
export function formatErrorURL(
	url: string,
	error: OAuthErrorCode,
	description: string,
	state?: string,
	iss?: string,
	mode: "query" | "fragment" = "query",
) {
	const searchParams = new URLSearchParams({
		error,
		error_description: description,
	});
	state && searchParams.append("state", state);
	iss && searchParams.append("iss", iss);
	if (mode === "fragment") {
		return `${url}#${searchParams.toString()}`;
	}
	return appendQueryParams(url, searchParams);
}

/**
 * Selects the response mode for an error redirect to the RP. OIDC Core 1.0 §5
 * defines defaults based on response_type: `code` → query, types containing
 * `token` / `id_token` → fragment. An explicit `response_mode` overrides.
 *
 * When `response_type` is duplicated (array) or absent, we can't trust the
 * caller's intent, so we default to query — the safer channel for
 * unrecognized shapes.
 */
function deriveResponseMode(
	raw: Record<string, unknown>,
): "query" | "fragment" {
	const responseMode =
		typeof raw.response_mode === "string" ? raw.response_mode : undefined;
	if (responseMode === "fragment") return "fragment";
	if (responseMode === "query") return "query";
	const responseType =
		typeof raw.response_type === "string" ? raw.response_type : undefined;
	if (responseType && /\b(token|id_token)\b/.test(responseType)) {
		return "fragment";
	}
	return "query";
}

const authorizationQueryErrorCodesByField = {
	response_type: { invalid: "unsupported_response_type" },
	resource: { invalid: "invalid_target" },
} as const;

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function getStringParameter(value: unknown): string | undefined {
	return typeof value === "string" ? value : undefined;
}

function getAuthorizationRequestParameters(
	ctx: GenericEndpointContext,
	settings: AuthorizeEndpointSettings | undefined,
): OAuthAuthorizationQuery {
	const source =
		ctx.method === "POST" && settings?.isAuthorize === true
			? ctx.body
			: ctx.query;
	const parameters = isRecord(source) ? source : {};
	return { ...parameters } as unknown as OAuthAuthorizationQuery;
}

export const handleRedirect = (
	ctx: GenericEndpointContext,
	uri: string,
): OAuthRedirectResult => {
	const fromFetch = isBrowserFetchRequest(ctx.request?.headers);
	const acceptJson = ctx.headers?.get("accept")?.includes("application/json");
	if (fromFetch || acceptJson) {
		return {
			redirect: true,
			url: uri.toString(),
		};
	} else {
		throw ctx.redirect(uri);
	}
};

function redirectWithPromptNoneError(
	ctx: GenericEndpointContext,
	opts: OAuthOptions<Scope[]>,
	query: OAuthAuthorizationQuery,
	error: OAuthErrorCode,
	description: string,
) {
	return handleRedirect(
		ctx,
		formatErrorURL(
			query.redirect_uri,
			error,
			description,
			query.state,
			getIssuer(ctx, opts),
		),
	);
}

/**
 * Normalizes the issuer URL by removing query and fragment components, which
 * RFC 8414 §2 forbids. The scheme is kept as configured: the issuer must match
 * the `iss` claim of issued tokens exactly (RFC 9207 §2.4).
 *
 * @returns The issuer URL without query, fragment, or trailing slash
 */
export function validateIssuerUrl(issuer: string): string {
	try {
		const url = new URL(issuer);
		url.search = "";
		url.hash = "";

		return url.toString().replace(/\/$/, "");
	} catch {
		// If URL parsing fails, return as-is
		return issuer;
	}
}

function getConfiguredIssuer(
	ctx: GenericEndpointContext,
	opts: OAuthOptions<Scope[]>,
): string {
	if (opts.disableJwtPlugin) return ctx.context.baseURL;
	try {
		const jwtPluginOptions = getJwtPlugin(ctx.context).options;
		return jwtPluginOptions?.jwt?.issuer ?? ctx.context.baseURL;
	} catch {
		return ctx.context.baseURL;
	}
}

/**
 * Gets the issuer identifier
 */
export function getIssuer(
	ctx: GenericEndpointContext,
	opts: OAuthOptions<Scope[]>,
): string {
	return validateIssuerUrl(getConfiguredIssuer(ctx, opts));
}

/**
 * Gets every `iss` value this server's own tokens can carry: the published
 * issuer and, when it differs, the configured value that issued tokens
 * carry, such as a base URL with a trailing slash.
 */
export function getAcceptedIssuers(
	ctx: GenericEndpointContext,
	opts: OAuthOptions<Scope[]>,
): string[] {
	const configured = getConfiguredIssuer(ctx, opts);
	const issuer = validateIssuerUrl(configured);
	return configured === issuer ? [issuer] : [issuer, configured];
}

/**
 * Error page url if redirect_uri has not been verified yet
 * Generates Url for custom error page
 */
export function getErrorURL(
	ctx: GenericEndpointContext,
	error: OAuthErrorCode,
	description: string,
) {
	const baseURL =
		ctx.context.options.onAPIError?.errorURL || `${ctx.context.baseURL}/error`;
	const formattedURL = formatErrorURL(baseURL, error, description);
	return formattedURL;
}

/**
 * Based on the loopback port matching approach in node-oidc-provider.
 *
 * @see https://github.com/panva/node-oidc-provider/blob/ea1456f987de7750b6af8a89a1881e70c70827fe/lib/models/client.js#L36-L76
 */
function stripLoopbackRedirectPort(uri: string): string | undefined {
	let parsed: URL;
	try {
		parsed = new URL(uri);
	} catch {
		return undefined;
	}

	const isLoopback =
		isLoopbackIP(parsed.hostname) || parsed.hostname === "localhost";

	if (parsed.protocol !== "http:" || !isLoopback) {
		return undefined;
	}

	const schemeSeparatorIndex = uri.indexOf("://");
	if (schemeSeparatorIndex < 0) return undefined;

	const authorityStart = schemeSeparatorIndex + 3;
	const authorityEndOffset = uri.slice(authorityStart).search(/[/?#]/u);
	let authorityEnd = uri.length;
	if (authorityEndOffset >= 0) {
		authorityEnd = authorityStart + authorityEndOffset;
	}
	const authority = uri.slice(authorityStart, authorityEnd);

	let portStart: number;
	if (authority.startsWith("[")) {
		const closingBracket = authority.indexOf("]");
		if (closingBracket < 0) return undefined;
		if (authority[closingBracket + 1] !== ":") return uri;

		portStart = closingBracket + 1;
	} else {
		portStart = authority.lastIndexOf(":");
		if (portStart < 0) return uri;
	}

	const port = authority.slice(portStart + 1);
	if (!/^\d*$/u.test(port)) {
		return undefined;
	}

	const portStartInUri = authorityStart + portStart;
	return `${uri.slice(0, portStartInUri)}${uri.slice(authorityEnd)}`;
}

/**
 * Finds the matching entry in a client's registered redirect URIs.
 *
 * For clients that are not `web`, registration limits loopback redirects to
 * native-compatible HTTP forms. Within that boundary, only the port may vary;
 * every other character must match the registered URI. Web clients, which
 * reach loopback only through `allowInsecureRedirectUri`, must match exactly.
 *
 * @see https://www.rfc-editor.org/rfc/rfc9700.html#section-4.1.3
 * @see https://www.rfc-editor.org/rfc/rfc8252.html#section-8.3
 */
function findRegisteredRedirectUri(
	registered: readonly string[] | undefined,
	requested: string | undefined,
	isWebClient: boolean,
): string | undefined {
	if (!registered || !requested) return undefined;

	let requestedUrl: URL;
	try {
		requestedUrl = new URL(requested);
	} catch {
		return undefined;
	}

	/**
	 * A trailing `#` yields an empty `URL.hash` but still defines a fragment.
	 */
	const hasFragment = requested.includes("#");
	const hasUserinfo =
		requestedUrl.username.length > 0 || requestedUrl.password.length > 0;

	if (hasFragment || hasUserinfo) {
		return undefined;
	}
	const requestedWithoutPort = isWebClient
		? undefined
		: stripLoopbackRedirectPort(requested);

	return registered.find((url) => {
		if (url === requested) return true;
		if (!requestedWithoutPort) return false;
		return stripLoopbackRedirectPort(url) === requestedWithoutPort;
	});
}

/**
 * Keep URI syntax and credential checks outside the custom trust decision.
 * Callers apply the HTTPS policy first.
 */
function isSafeCustomRedirectUri(uri: string): boolean {
	if (!RedirectUriSyntaxSchema.safeParse(uri).success) return false;
	const parsed = new URL(uri);
	return parsed.username.length === 0 && parsed.password.length === 0;
}

/**
 * Loads the client, verifies it's enabled, and returns the requested
 * redirect_uri when it matches a registered entry (or is accepted by the
 * custom `validateRedirectUri` option, mirroring the authorize endpoint's
 * validation). Returns null whenever the RP cannot be safely reached, so
 * callers can fall back to the server error page (avoiding open-redirect
 * risk on validation failures).
 */
export async function resolveTrustedRedirectUri(
	ctx: GenericEndpointContext,
	opts: OAuthOptions<Scope[]>,
	clientId: string | undefined,
	redirectUri: string | undefined,
): Promise<string | null> {
	if (!clientId || !redirectUri) return null;
	let client: Awaited<ReturnType<typeof getClient>> | undefined;
	try {
		client = await getClient(ctx, opts, clientId);
	} catch {
		return null;
	}
	if (!client || client.disabled) return null;
	const isWebClient = client.applicationType === "web";
	if (!isRedirectUriTransportAllowed(opts, redirectUri, isWebClient)) {
		return null;
	}
	const registeredUris = client.redirectUris ?? [];
	const matched = findRegisteredRedirectUri(
		registeredUris,
		redirectUri,
		isWebClient,
	);
	if (opts.validateRedirectUri) {
		if (!isSafeCustomRedirectUri(redirectUri)) return null;
		try {
			const isValid = await opts.validateRedirectUri(
				redirectUri,
				registeredUris,
				Boolean(matched),
			);
			return isValid ? redirectUri : null;
		} catch {
			return null;
		}
	}
	return matched ? redirectUri : null;
}

/**
 * `redirectOnError` callback for `/oauth2/authorize`. Per RFC 6749 §4.1.2.1,
 * authorize errors MUST be delivered to the client's `redirect_uri` with
 * `error`, `error_description`, `state`, and (RFC 9207) `iss`. The clause
 * carves out one case: a missing/invalid `redirect_uri` or `client_id` MUST
 * NOT redirect to the requested URI. We implement the carve-out via
 * `resolveTrustedRedirectUri`, falling back to the server error page.
 *
 * Channel (query vs fragment) follows OIDC Core §5 via `deriveResponseMode`.
 */
export function authorizeRedirectOnError(
	opts: OAuthOptions<Scope[]>,
): OAuthRedirectOnError<GenericEndpointContext, OAuthRedirectResult> {
	return async ({ error, error_description, ctx }) => {
		const raw = (ctx.query ?? {}) as Record<string, unknown>;
		const clientId =
			typeof raw.client_id === "string" ? raw.client_id : undefined;
		const redirectUriRaw =
			typeof raw.redirect_uri === "string" ? raw.redirect_uri : undefined;
		const trusted = await resolveTrustedRedirectUri(
			ctx,
			opts,
			clientId,
			redirectUriRaw,
		);
		if (trusted) {
			return handleRedirect(
				ctx,
				formatErrorURL(
					trusted,
					error,
					error_description,
					typeof raw.state === "string" ? raw.state : undefined,
					getIssuer(ctx, opts),
					deriveResponseMode(raw),
				),
			);
		}
		return handleRedirect(ctx, getErrorURL(ctx, error, error_description));
	};
}

export type AuthorizeEndpointSettings = {
	isAuthorize?: boolean;
	isPostLoginContinuation?: boolean;
	saveConsent?: (params: {
		user: NonNullable<Awaited<ReturnType<typeof getSessionFromCtx>>>["user"];
		session: NonNullable<
			Awaited<ReturnType<typeof getSessionFromCtx>>
		>["session"];
		scopes: string[];
	}) => Promise<{ referenceId: string | undefined }>;
};

export async function authorizeEndpoint(
	ctx: GenericEndpointContext,
	opts: OAuthOptions<Scope[]>,
	settings?: AuthorizeEndpointSettings,
): Promise<OAuthRedirectResult> {
	// Grant type must include authorization_code to use this endpoint
	if (opts.grantTypes && !opts.grantTypes.includes("authorization_code")) {
		throw new APIError("NOT_FOUND");
	}

	const headers = ctx.request?.headers ?? ctx.headers;
	if (!headers) {
		throw new APIError("UNAUTHORIZED", {
			error_description: "request not found",
			error: "invalid_request",
		});
	}

	// Normalize GET query serialization and POST form serialization through one
	// authorization-request path (OIDC Core §3.1.2.1).
	let query: OAuthAuthorizationQuery = getAuthorizationRequestParameters(
		ctx,
		settings,
	);
	ctx.query = query;
	const requestObject = getStringParameter(query.request);
	const requestUri = getStringParameter(query.request_uri);
	if (requestObject !== undefined && requestUri !== undefined) {
		return authorizeRedirectOnError(opts)({
			error: "invalid_request",
			error_description: "request and request_uri cannot be used together",
			ctx,
		});
	}
	if (requestObject !== undefined) {
		return authorizeRedirectOnError(opts)({
			error: "request_not_supported",
			error_description: "request object not supported",
			ctx,
		});
	}

	// Resolve request_uri (PAR) before processing
	if (requestUri !== undefined) {
		const clientId = getStringParameter(query.client_id);
		if (!clientId) {
			return authorizeRedirectOnError(opts)({
				error: "invalid_request",
				error_description: "client_id is required",
				ctx,
			});
		}
		if (!opts.requestUriResolver) {
			return authorizeRedirectOnError(opts)({
				error: "request_uri_not_supported",
				error_description: "request_uri not supported",
				ctx,
			});
		}
		const resolvedParams = await opts.requestUriResolver({
			requestUri,
			clientId,
			ctx,
		});
		if (!resolvedParams) {
			return authorizeRedirectOnError(opts)({
				error: "invalid_request_uri",
				error_description: "request_uri is invalid or expired",
				ctx,
			});
		}
		// RFC 9126 §4: all params come from the stored request, not the URL.
		// Only client_id is carried from the authorization URL.
		const urlClientId = query.client_id;
		query = resolvedParams as unknown as OAuthAuthorizationQuery;
		if (urlClientId) {
			query.client_id = urlClientId;
		}
	}
	ctx.query = query;
	const parsedQuery = authorizationQuerySchema.safeParse(query);
	if (!parsedQuery.success) {
		const mappedError = mapIssuesToOAuthError(
			parsedQuery.error.issues,
			authorizationQueryErrorCodesByField,
		);
		return authorizeRedirectOnError(opts)({
			...mappedError,
			ctx,
		});
	}
	query = parsedQuery.data as OAuthAuthorizationQuery;
	ctx.query = query;
	await oAuthState.set({
		query: serializeAuthorizationQuery(query).toString(),
	});

	if (!query.response_type) {
		return authorizeRedirectOnError(opts)({
			error: "invalid_request",
			error_description: "response_type is required",
			ctx,
		});
	}

	const promptSet = ctx.query?.prompt
		? parsePrompt(ctx.query?.prompt)
		: undefined;
	const promptNone = promptSet?.has("none") ?? false;
	if (promptSet?.has("select_account") && !opts.selectAccount?.page) {
		return handleRedirect(
			ctx,
			getErrorURL(
				ctx,
				`unsupported_prompt_select_account`,
				"unsupported prompt type",
			),
		);
	}

	if (!(query.response_type === "code")) {
		return handleRedirect(
			ctx,
			getErrorURL(
				ctx,
				"unsupported_response_type",
				"unsupported response type",
			),
		);
	}

	// Check client
	const client = await getClient(ctx, opts, query.client_id);
	if (!client) {
		return handleRedirect(
			ctx,
			getErrorURL(ctx, "invalid_client", "client not found"),
		);
	}
	if (client.disabled) {
		return handleRedirect(
			ctx,
			getErrorURL(ctx, "client_disabled", "client is disabled"),
		);
	}
	// The authorize endpoint only serves the authorization_code grant; reject
	// clients that are not registered for it.
	if (!clientAllowsGrant(client, "authorization_code")) {
		return handleRedirect(
			ctx,
			getErrorURL(
				ctx,
				"unauthorized_client",
				"client is not authorized to use the authorization_code grant",
			),
		);
	}

	const registeredUris = client.redirectUris ?? [];
	const isWebClient = client.applicationType === "web";
	let isValidRedirectUri = false;
	if (query.redirect_uri) {
		if (!isRedirectUriTransportAllowed(opts, query.redirect_uri, isWebClient)) {
			return handleRedirect(
				ctx,
				getErrorURL(ctx, "invalid_request", INSECURE_REDIRECT_URI_MESSAGE),
			);
		}
		// Default validation: exact match + native loopback port variance
		const defaultResult = Boolean(
			findRegisteredRedirectUri(
				registeredUris,
				query.redirect_uri,
				isWebClient,
			),
		);
		if (
			opts.validateRedirectUri &&
			isSafeCustomRedirectUri(query.redirect_uri)
		) {
			try {
				// Custom validator receives defaultResult for composition
				isValidRedirectUri = await opts.validateRedirectUri(
					query.redirect_uri,
					registeredUris,
					defaultResult,
				);
			} catch {
				// Fail closed: a throwing validator rejects the request
				isValidRedirectUri = false;
			}
		} else if (!opts.validateRedirectUri) {
			isValidRedirectUri = defaultResult;
		}
	}
	if (!isValidRedirectUri) {
		return handleRedirect(
			ctx,
			getErrorURL(ctx, "invalid_redirect", "invalid redirect uri"),
		);
	}
	const allowedScopes = (client.scopes ?? opts.scopes ?? []).filter(
		(scope) => canSignIdTokens(opts) || scope !== "openid",
	);
	// Check for invalid scopes if requested from query
	let requestedScopes = query.scope?.split(" ").filter(Boolean);
	if (requestedScopes) {
		requestedScopes = Array.from(new Set(requestedScopes));
		query.scope = requestedScopes.join(" ");
		const validScopes = new Set(allowedScopes);
		const invalidScopes = requestedScopes.filter((scope) => {
			return !validScopes.has(scope);
		});
		if (invalidScopes.length) {
			return handleRedirect(
				ctx,
				formatErrorURL(
					query.redirect_uri,
					"invalid_scope",
					`The following scopes are invalid: ${invalidScopes.join(", ")}`,
					query.state,
					getIssuer(ctx, opts),
				),
			);
		}
	}
	if (opts.requireOpenId && !requestedScopes?.includes("openid")) {
		return handleRedirect(
			ctx,
			formatErrorURL(
				query.redirect_uri,
				"invalid_scope",
				"the openid scope is required",
				query.state,
				getIssuer(ctx, opts),
			),
		);
	}
	// Always set default scopes if not originally sent
	if (!requestedScopes) {
		requestedScopes = Array.from(new Set(allowedScopes));
		query.scope = requestedScopes.join(" ");
	}
	const openidRequested = requestedScopes.includes("openid");
	if (query.claims !== undefined && !openidRequested) {
		return handleRedirect(
			ctx,
			formatErrorURL(
				query.redirect_uri,
				"invalid_request",
				"openid scope must be requested when using the claims parameter",
				query.state,
				getIssuer(ctx, opts),
			),
		);
	}
	if (openidRequested && !isValidOidcClaimsRequest(query.claims)) {
		return handleRedirect(
			ctx,
			formatErrorURL(
				query.redirect_uri,
				"invalid_request",
				"claims must be a valid Claims request object",
				query.state,
				getIssuer(ctx, opts),
			),
		);
	}
	if (
		openidRequested &&
		!canSatisfyEssentialAcrRequest(query.claims, LEVEL_0_ACR)
	) {
		return handleRedirect(
			ctx,
			formatErrorURL(
				query.redirect_uri,
				"access_denied",
				"essential acr requirement cannot be met",
				query.state,
				getIssuer(ctx, opts),
			),
		);
	}
	const requestedUserInfoClaims = getRequestedUserInfoClaims(
		query.claims,
		getSupportedClaims(opts),
	);

	// Validate `resource` (RFC 8707 §2) against the configured resource
	// entities — fail-fast at /authorize so clients see misconfigured
	// resources before consent UI. Re-validated at /oauth2/token because
	// clients typically re-supply the parameter there.
	if (query.resource !== undefined) {
		try {
			await resolveResourcePolicy(ctx, opts, {
				resource: query.resource,
				clientId: client.clientId,
				requestedScopes,
			});
		} catch (err) {
			if (isAPIError(err)) {
				const error =
					(err.body as { error?: string })?.error ?? "invalid_target";
				const description =
					(err.body as { error_description?: string })?.error_description ??
					"requested resource invalid";
				return handleRedirect(
					ctx,
					formatErrorURL(
						query.redirect_uri,
						error,
						description,
						query.state,
						getIssuer(ctx, opts),
					),
				);
			}
			throw err;
		}
	}

	// Check if PKCE is required for this client and authorization request
	const pkceRequired = isPKCERequired(client, {
		scopes: requestedScopes,
		nonce: query.nonce,
	});

	// Validate PKCE parameters if required
	if (pkceRequired) {
		if (!query.code_challenge || !query.code_challenge_method) {
			return handleRedirect(
				ctx,
				formatErrorURL(
					query.redirect_uri,
					"invalid_request",
					pkceRequired.valueOf(),
					query.state,
					getIssuer(ctx, opts),
				),
			);
		}
	}

	// If PKCE parameters are provided, validate them (even if not required)
	if (query.code_challenge || query.code_challenge_method) {
		// Both parameters must be provided together
		if (!query.code_challenge || !query.code_challenge_method) {
			return handleRedirect(
				ctx,
				formatErrorURL(
					query.redirect_uri,
					"invalid_request",
					"code_challenge and code_challenge_method must both be provided",
					query.state,
					getIssuer(ctx, opts),
				),
			);
		}

		// Check code challenge method is supported (only S256)
		const codeChallengesSupported = ["S256"];
		if (!codeChallengesSupported.includes(query.code_challenge_method)) {
			return handleRedirect(
				ctx,
				formatErrorURL(
					query.redirect_uri,
					"invalid_request",
					"invalid code_challenge method, only S256 is supported",
					query.state,
					getIssuer(ctx, opts),
				),
			);
		}
	}

	// `resource` was already validated above via resolveResourcePolicy (entity
	// + legacy fallback aware). Just normalize it for downstream consent/binding.
	const requestedResources = Array.from(
		new Set(toResourceList(query.resource) ?? []),
	);

	// Check for session
	const session = await getSessionFromCtx(ctx);
	// A stale session under `max_age` requires re-authentication, which the host
	// login page performs (minting a fresh session whose createdAt becomes the
	// new auth_time). Reuse the prompt=login redirect rather than deleting the
	// session, so other relying parties are not back-channel logged out.
	const maxAgeSeconds = query.max_age;
	const hasSatisfiedMaxAge =
		session != null &&
		maxAgeSeconds !== undefined &&
		isWithinMaxAge(
			new Date(session.session.createdAt),
			maxAgeSeconds,
			new Date(),
		);
	const staleForMaxAge =
		session != null && maxAgeSeconds !== undefined && !hasSatisfiedMaxAge;
	if (
		!session ||
		staleForMaxAge ||
		promptSet?.has("login") ||
		promptSet?.has("create")
	) {
		if (promptNone) {
			return redirectWithPromptNoneError(
				ctx,
				opts,
				query,
				"login_required",
				"authentication required",
			);
		}
		return redirectWithPromptCode(
			ctx,
			opts,
			promptSet?.has("create") ? "create" : "login",
		);
	}
	if (hasSatisfiedMaxAge) {
		query = removeMaxAgeFromAuthorizationQuery(query);
		ctx.query = query;
	}

	// Force account selection (eg. multi-session)
	if (settings?.isAuthorize && promptSet?.has("select_account")) {
		return redirectWithPromptCode(ctx, opts, "select_account");
	}

	if (
		// Check if account needs selection (only for authorize endpoint)
		settings?.isAuthorize &&
		opts.selectAccount
	) {
		const selectedAccountRedirect = await opts.selectAccount.shouldRedirect({
			headers,
			user: session.user,
			session: session.session,
			scopes: requestedScopes,
		});
		if (selectedAccountRedirect) {
			if (promptNone) {
				return redirectWithPromptNoneError(
					ctx,
					opts,
					query,
					"account_selection_required",
					"End-User account selection is required",
				);
			}
			return redirectWithPromptCode(ctx, opts, "select_account");
		}
	}

	// Redirect to complete registration steps
	if (opts.signup?.shouldRedirect) {
		const signupRedirect = await opts.signup.shouldRedirect({
			headers,
			user: session.user,
			session: session.session,
			scopes: requestedScopes,
		});
		if (signupRedirect) {
			if (promptNone) {
				return redirectWithPromptNoneError(
					ctx,
					opts,
					query,
					"interaction_required",
					"End-User interaction is required",
				);
			}
			return redirectWithPromptCode(ctx, opts, "create", {
				page: typeof signupRedirect === "string" ? signupRedirect : undefined,
			});
		}
	}

	if (opts.postLogin) {
		const postLoginRedirect = await opts.postLogin.shouldRedirect({
			headers,
			user: session.user,
			session: session.session,
			scopes: requestedScopes,
			isContinuation: settings?.isPostLoginContinuation ?? false,
		});
		if (postLoginRedirect) {
			if (promptNone) {
				return redirectWithPromptNoneError(
					ctx,
					opts,
					query,
					"interaction_required",
					"End-User interaction is required",
				);
			}
			return redirectWithPromptCode(ctx, opts, "post_login");
		}
	}

	if (settings?.saveConsent) {
		const { referenceId } = await settings.saveConsent({
			user: session.user,
			session: session.session,
			scopes: requestedScopes,
		});
		return redirectWithAuthorizationCode(ctx, opts, {
			query,
			clientId: client.clientId,
			userId: session.user.id,
			sessionId: session.session.id,
			authTime: new Date(session.session.createdAt).getTime(),
			referenceId,
			resource: requestedResources,
		});
	}

	// Force consent screen
	if (promptSet?.has("consent")) {
		return redirectWithPromptCode(ctx, opts, "consent", {
			sessionId: session.session.id,
		});
	}

	const referenceId = await getConsentReferenceId(opts, {
		user: session.user,
		session: session.session,
		scopes: requestedScopes,
	});

	// Can skip consent (unless forced by prompt above)
	if (client.skipConsent) {
		return redirectWithAuthorizationCode(ctx, opts, {
			query,
			clientId: client.clientId,
			userId: session.user.id,
			sessionId: session.session.id,
			authTime: new Date(session.session.createdAt).getTime(),
			referenceId,
			resource: requestedResources,
		});
	}
	const consent = await findConsent(
		ctx,
		client.clientId,
		session.user.id,
		referenceId,
	);

	const consentScopeSet = consent ? new Set(consent.scopes) : undefined;
	const consentUserInfoClaimSet = consent
		? new Set(consent.requestedUserInfoClaims ?? [])
		: undefined;
	if (
		!consent ||
		!requestedScopes.every((val) => consentScopeSet!.has(val)) ||
		!requestedUserInfoClaims.every((claim) =>
			consentUserInfoClaimSet!.has(claim),
		)
	) {
		if (promptNone) {
			return redirectWithPromptNoneError(
				ctx,
				opts,
				query,
				"consent_required",
				"End-User consent is required",
			);
		}
		return redirectWithPromptCode(ctx, opts, "consent", {
			sessionId: session.session.id,
		});
	}

	// Prompt again whenever a requested resource is not covered by stored consent.
	const consentedResourceSet = new Set(consent.resources ?? []);
	if (
		requestedResources.some(
			(requestedResource) => !consentedResourceSet.has(requestedResource),
		)
	) {
		if (promptNone) {
			return redirectWithPromptNoneError(
				ctx,
				opts,
				query,
				"consent_required",
				"End-User consent is required",
			);
		}
		return redirectWithPromptCode(ctx, opts, "consent", {
			sessionId: session.session.id,
		});
	}

	return redirectWithAuthorizationCode(ctx, opts, {
		query,
		clientId: client.clientId,
		userId: session.user.id,
		sessionId: session.session.id,
		authTime: new Date(session.session.createdAt).getTime(),
		referenceId,
		resource: requestedResources,
	});
}

function serializeAuthorizationQuery(query: OAuthAuthorizationQuery) {
	const params = new URLSearchParams();
	for (const [key, value] of Object.entries(query)) {
		if (value == null) continue;
		if (Array.isArray(value)) {
			for (const v of value) {
				params.append(key, String(v));
			}
		} else if (key === "claims" && typeof value === "object") {
			params.set(key, JSON.stringify(value));
		} else {
			params.set(key, String(value));
		}
	}
	return params;
}

async function redirectWithAuthorizationCode(
	ctx: GenericEndpointContext,
	opts: OAuthOptions<Scope[]>,
	verificationValue: {
		query: OAuthAuthorizationQuery;
		clientId: string;
		userId: string;
		sessionId: string;
		authTime: number;
		referenceId?: string;
		resource?: string[];
	},
) {
	const code = generateRandomString(32, "a-z", "A-Z", "0-9");
	const iat = Math.floor(Date.now() / 1000);
	const exp = iat + (opts.codeExpiresIn ?? 600);

	const data: Omit<Verification, "id" | "createdAt"> = {
		identifier: await storeToken(opts.storeTokens, code, "authorization_code"),
		updatedAt: new Date(iat * 1000),
		expiresAt: new Date(exp * 1000),
		value: JSON.stringify({
			type: "authorization_code",
			query: verificationValue.query,
			userId: verificationValue.userId,
			sessionId: verificationValue?.sessionId,
			referenceId: verificationValue.referenceId,
			authTime: verificationValue.authTime,
			resource: verificationValue.resource,
		} satisfies VerificationValue),
	};
	const stored = await ctx.context.internalAdapter.createVerificationValue({
		...data,
		createdAt: new Date(iat * 1000),
	});
	// A verification.create.before hook can veto the create by returning false.
	if (!stored) {
		return handleRedirect(
			ctx,
			formatErrorURL(
				verificationValue.query.redirect_uri,
				"server_error",
				"unable to issue an authorization code",
				verificationValue.query.state,
				getIssuer(ctx, opts),
			),
		);
	}

	const redirectUriWithCode = new URL(verificationValue.query.redirect_uri);
	redirectUriWithCode.searchParams.set("code", code);
	if (verificationValue.query.state) {
		redirectUriWithCode.searchParams.set(
			"state",
			verificationValue.query.state,
		);
	}
	redirectUriWithCode.searchParams.set("iss", getIssuer(ctx, opts));

	return handleRedirect(ctx, redirectUriWithCode.toString());
}

async function redirectWithPromptCode(
	ctx: GenericEndpointContext,
	opts: OAuthOptions<Scope[]>,
	type: "login" | "create" | "consent" | "select_account" | "post_login",
	options?: { page?: string; sessionId?: string },
) {
	// `consent` is the only type reachable past the postLogin gate in
	// authorize, so when `opts.postLogin` is configured its signed query
	// records the session id that passed the gate. On consent resume, a
	// matching session receives `isContinuation: true` while still
	// re-evaluating `postLogin.shouldRedirect`. Skip the marker otherwise:
	// there is no postLogin gate to signal, and an unused session id does not
	// belong in the URL.
	const queryParams = await signParams(ctx, opts, {
		postLoginClearedForSession:
			type === "consent" && opts.postLogin ? options?.sessionId : undefined,
	});
	let path = opts.loginPage;
	if (type === "select_account") {
		path = opts.selectAccount?.page ?? opts.loginPage;
	} else if (type === "post_login") {
		if (!opts.postLogin?.page)
			throw new APIError("INTERNAL_SERVER_ERROR", {
				error_description: "postLogin should have been defined",
			});
		path = opts.postLogin?.page;
	} else if (type === "consent") {
		path = opts.consentPage;
	} else if (type === "create") {
		path = opts.signup?.page ?? opts.loginPage;
	}
	return handleRedirect(ctx, `${options?.page ?? path}?${queryParams}`);
}

async function signParams(
	ctx: GenericEndpointContext,
	opts: OAuthOptions<Scope[]>,
	flags?: { postLoginClearedForSession?: string },
) {
	// Add expiration to query parameters
	const issuedAt = Date.now();
	const iat = Math.floor(issuedAt / 1000);
	const exp = iat + (opts.codeExpiresIn ?? 600);
	const params = serializeAuthorizationQuery(
		ctx.query as OAuthAuthorizationQuery,
	);
	params.set("exp", String(exp));
	params.set(signedQueryIssuedAtParam, String(issuedAt));
	params.delete("sig");
	// Reserved marker: only server-issued consent redirects may sign this.
	params.delete(postLoginClearedParam);
	if (flags?.postLoginClearedForSession) {
		params.set(postLoginClearedParam, flags.postLoginClearedForSession);
	}
	setSignedOAuthQueryParameterNames(params);

	const signature = await makeSignature(
		canonicalizeOAuthQueryParams(params).toString(),
		ctx.context.secret,
	);
	params.set("sig", signature);
	return params.toString();
}
