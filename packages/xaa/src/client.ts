import { decodeJwt, decodeProtectedHeader } from "jose";
import {
	XAA_ID_JAG_GRANT_PROFILE,
	XAA_ID_JAG_JWT_TYP,
	XAA_ID_JAG_TOKEN_TYPE,
	XAA_ID_TOKEN_TYPE,
	XAA_JWT_BEARER_GRANT_TYPE,
	XAA_JWT_DPOP_GRANT_TYPE,
	XAA_TOKEN_EXCHANGE_GRANT_TYPE,
} from "./constants";
import { buildIssuerMetadataUrls } from "./jwks";
import type { XaaAuthorizationDetail, XaaFetch, XaaIdJagClaims } from "./types";

/**
 * Client authentication configuration for XAA token endpoint calls.
 */
export type XaaClientAuth =
	| {
			method: "client_secret_basic";
			clientId: string;
			clientSecret: string;
	  }
	| {
			method: "client_secret_post";
			clientId: string;
			clientSecret: string;
	  }
	| {
			method: "private_key_jwt";
			clientId?: string | undefined;
			clientAssertion: string;
			clientAssertionType?: string | undefined;
	  }
	| {
			method: "none";
			clientId?: string | undefined;
	  };

export interface XaaTokenEndpointError {
	error: string;
	error_description?: string | undefined;
	error_uri?: string | undefined;
	max_age?: number | undefined;
	acr_values?: string | undefined;
	[key: string]: unknown;
}

export interface ExchangeForIdJagOptions {
	/** IdP token endpoint URL. */
	tokenEndpoint: string;
	/** Resource Authorization Server identifier (`audience` parameter, §4.3). */
	audience: string;
	/** Subject token (OIDC ID Token, Refresh Token, or SAML 2.0 assertion). */
	subjectToken: string;
	/**
	 * RFC 8693 `subject_token_type` URI.
	 *
	 * @default "urn:ietf:params:oauth:token-type:id_token"
	 */
	subjectTokenType?: string | undefined;
	/** Client authentication credentials for the IdP token endpoint. */
	clientAuth: Exclude<XaaClientAuth, { method: "none" }>;
	/** Protected resource identifier(s) governed by the Resource AS (RFC 8707). */
	resource?: string | string[] | undefined;
	/** Requested Resource Server scopes (space-separated string or array). */
	scope?: string | string[] | undefined;
	/** Optional RFC 9396 Rich Authorization Request details. */
	authorizationDetails?: XaaAuthorizationDetail[] | undefined;
	/** Optional RFC 8693 actor token. */
	actorToken?: string | undefined;
	/** Required when {@link actorToken} is set. */
	actorTokenType?: string | undefined;
	/** Optional DPoP proof JWT for binding the issued ID-JAG (§9.11.1.1). */
	dpopProof?: string | undefined;
	/**
	 * Expected JWK SHA-256 thumbprint when {@link dpopProof} is supplied. If set,
	 * verifies that the returned ID-JAG carries a matching `cnf.jkt` claim to
	 * detect silent downgrade (§9.11.1.1).
	 */
	expectedDpopJkt?: string | undefined;
	fetch?: XaaFetch | undefined;
}

export interface ExchangeForIdJagResult {
	/** The signed Identity Assertion JWT Authorization Grant (compact JWS). */
	idJag: string;
	issuedTokenType: string;
	tokenType: string;
	expiresIn?: number | undefined;
	scope?: string | undefined;
	authorizationDetails?: XaaAuthorizationDetail[] | undefined;
	/** Decoded (unverified) ID-JAG claims for client inspection (§9.11.1.1). */
	claims: XaaIdJagClaims;
}

export interface ExchangeIdJagForAccessTokenOptions {
	/** Resource Authorization Server token endpoint URL. */
	tokenEndpoint: string;
	/** ID-JAG obtained from the IdP Authorization Server. */
	idJag: string;
	/**
	 * Client authentication at the Resource AS. Use `{ method: "none" }` only
	 * with a sender-constrained ID-JAG when the Resource AS permits it (§4.4).
	 */
	clientAuth?: XaaClientAuth | undefined;
	/** Optional subset of scopes to request from the Resource AS. */
	scope?: string | string[] | undefined;
	/** Optional subset of resources to request from the Resource AS. */
	resource?: string | string[] | undefined;
	/** Optional DPoP proof JWT bound to the Resource AS token endpoint (§9.11.1.2). */
	dpopProof?: string | undefined;
	/**
	 * Override the RFC 7523 grant type. Defaults to
	 * `urn:ietf:params:oauth:grant-type:jwt-dpop` when {@link dpopProof} is set
	 * and the ID-JAG contains `cnf.jkt`, otherwise
	 * `urn:ietf:params:oauth:grant-type:jwt-bearer`.
	 */
	grantType?: string | undefined;
	fetch?: XaaFetch | undefined;
}

export interface ExchangeIdJagForAccessTokenResult {
	accessToken: string;
	tokenType: string;
	expiresIn?: number | undefined;
	scope?: string | undefined;
	authorizationDetails?: XaaAuthorizationDetail[] | undefined;
	raw: Record<string, unknown>;
}

export interface DiscoverXaaMetadataOptions {
	/** Authorization Server RFC 8414 issuer identifier. */
	issuer: string;
	fetch?: XaaFetch | undefined;
}

export interface XaaDiscoveredMetadata {
	issuer: string;
	tokenEndpoint: string;
	jwksUri?: string | undefined;
	supportsIdJagIssuance: boolean;
	supportsIdJagConsumption: boolean;
	supportsDpopGrant: boolean;
	idJagSigningAlgorithms?: string[] | undefined;
	raw: Record<string, unknown>;
}

export interface RequestCrossAppAccessOptions {
	idpTokenEndpoint: string;
	resourceAsTokenEndpoint: string;
	audience: string;
	subjectToken: string;
	subjectTokenType?: string | undefined;
	idpClientAuth: Exclude<XaaClientAuth, { method: "none" }>;
	resourceAsClientAuth?: XaaClientAuth | undefined;
	resource?: string | string[] | undefined;
	scope?: string | string[] | undefined;
	authorizationDetails?: XaaAuthorizationDetail[] | undefined;
	idpDpopProof?: string | undefined;
	resourceAsDpopProof?: string | undefined;
	expectedDpopJkt?: string | undefined;
	fetch?: XaaFetch | undefined;
}

function encodeBasicAuth(clientId: string, clientSecret: string): string {
	const raw = `${encodeURIComponent(clientId)}:${encodeURIComponent(clientSecret)}`;
	const bytes = new TextEncoder().encode(raw);
	let binary = "";
	for (const byte of bytes) {
		binary += String.fromCharCode(byte);
	}
	return `Basic ${btoa(binary)}`;
}

function applyClientAuth(
	params: URLSearchParams,
	headers: Record<string, string>,
	clientAuth?: XaaClientAuth,
) {
	if (!clientAuth) return;
	switch (clientAuth.method) {
		case "client_secret_basic":
			headers.Authorization = encodeBasicAuth(
				clientAuth.clientId,
				clientAuth.clientSecret,
			);
			break;
		case "client_secret_post":
			params.set("client_id", clientAuth.clientId);
			params.set("client_secret", clientAuth.clientSecret);
			break;
		case "private_key_jwt":
			if (clientAuth.clientId) {
				params.set("client_id", clientAuth.clientId);
			}
			params.set(
				"client_assertion_type",
				clientAuth.clientAssertionType ??
					"urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
			);
			params.set("client_assertion", clientAuth.clientAssertion);
			break;
		case "none":
			if (clientAuth.clientId) {
				params.set("client_id", clientAuth.clientId);
			}
			break;
	}
}

function formatOAuthError(
	status: number,
	body: Record<string, unknown> | null,
): Error {
	const error = typeof body?.error === "string" ? body.error : `http_${status}`;
	const description =
		typeof body?.error_description === "string"
			? `: ${body.error_description}`
			: "";
	const err = new Error(
		`XAA token request failed (${error}${description})`,
	) as Error & {
		status?: number;
		oauthError?: XaaTokenEndpointError;
	};
	err.status = status;
	if (body && typeof body.error === "string") {
		err.oauthError = body as XaaTokenEndpointError;
	}
	return err;
}

/**
 * Discovers an Authorization Server's OAuth/OIDC metadata and checks for XAA
 * (ID-JAG) issuance and consumption support (§7.1, §7.2). Strictly verifies
 * that `metadata.issuer === expectedIssuer` per RFC 8414 §3.3 and §9.5.
 */
export async function discoverXaaMetadata(
	options: DiscoverXaaMetadataOptions,
): Promise<XaaDiscoveredMetadata> {
	const fetchImpl = options.fetch ?? globalThis.fetch;
	const urls = buildIssuerMetadataUrls(options.issuer);

	for (const url of urls) {
		let response: Response;
		try {
			response = await fetchImpl(url, {
				method: "GET",
				headers: { Accept: "application/json" },
			});
		} catch {
			continue;
		}
		if (!response.ok) continue;
		const doc = (await response.json()) as Record<string, unknown>;
		// §9.5 / RFC 8414 §3.3: MUST reject metadata whose `issuer` does not match.
		if (doc.issuer !== options.issuer) {
			throw new Error(
				`Authorization server metadata issuer mismatch: expected "${options.issuer}", got "${String(doc.issuer)}"`,
			);
		}
		if (typeof doc.token_endpoint !== "string" || !doc.token_endpoint) {
			throw new Error(
				`Authorization server metadata at "${url}" is missing token_endpoint`,
			);
		}
		const grantTypes = Array.isArray(doc.grant_types_supported)
			? doc.grant_types_supported.filter(
					(g): g is string => typeof g === "string",
				)
			: [];
		const chainingTypes = Array.isArray(
			doc.identity_chaining_requested_token_types_supported,
		)
			? doc.identity_chaining_requested_token_types_supported.filter(
					(t): t is string => typeof t === "string",
				)
			: [];
		const grantProfiles = Array.isArray(
			doc.authorization_grant_profiles_supported,
		)
			? doc.authorization_grant_profiles_supported.filter(
					(p): p is string => typeof p === "string",
				)
			: [];
		const signingAlgs = Array.isArray(doc.id_jag_signing_alg_values_supported)
			? doc.id_jag_signing_alg_values_supported.filter(
					(a): a is string => typeof a === "string",
				)
			: undefined;

		return {
			issuer: options.issuer,
			tokenEndpoint: doc.token_endpoint,
			jwksUri: typeof doc.jwks_uri === "string" ? doc.jwks_uri : undefined,
			supportsIdJagIssuance:
				grantTypes.includes(XAA_TOKEN_EXCHANGE_GRANT_TYPE) &&
				chainingTypes.includes(XAA_ID_JAG_TOKEN_TYPE),
			supportsIdJagConsumption:
				grantTypes.includes(XAA_JWT_BEARER_GRANT_TYPE) &&
				grantProfiles.includes(XAA_ID_JAG_GRANT_PROFILE),
			supportsDpopGrant: grantTypes.includes(XAA_JWT_DPOP_GRANT_TYPE),
			idJagSigningAlgorithms: signingAlgs,
			raw: doc,
		};
	}

	throw new Error(
		`Unable to discover XAA authorization server metadata for "${options.issuer}"`,
	);
}

/**
 * Exchanges an Identity Assertion (e.g., OIDC ID Token) or Refresh Token at
 * an IdP Authorization Server's token endpoint for an ID-JAG (§4.3).
 */
export async function exchangeForIdJag(
	options: ExchangeForIdJagOptions,
): Promise<ExchangeForIdJagResult> {
	const fetchImpl = options.fetch ?? globalThis.fetch;
	const params = new URLSearchParams();
	params.set("grant_type", XAA_TOKEN_EXCHANGE_GRANT_TYPE);
	params.set("requested_token_type", XAA_ID_JAG_TOKEN_TYPE);
	params.set("audience", options.audience);
	params.set("subject_token", options.subjectToken);
	params.set(
		"subject_token_type",
		options.subjectTokenType ?? XAA_ID_TOKEN_TYPE,
	);

	if (options.resource !== undefined) {
		const resources = Array.isArray(options.resource)
			? options.resource
			: [options.resource];
		for (const res of resources) {
			params.append("resource", res);
		}
	}
	if (options.scope !== undefined) {
		const scopeStr = Array.isArray(options.scope)
			? options.scope.join(" ")
			: options.scope;
		if (scopeStr.trim().length > 0) {
			params.set("scope", scopeStr.trim());
		}
	}
	if (options.authorizationDetails && options.authorizationDetails.length > 0) {
		params.set(
			"authorization_details",
			JSON.stringify(options.authorizationDetails),
		);
	}
	if (options.actorToken) {
		params.set("actor_token", options.actorToken);
		if (options.actorTokenType) {
			params.set("actor_token_type", options.actorTokenType);
		}
	}

	const headers: Record<string, string> = {
		"Content-Type": "application/x-www-form-urlencoded",
		Accept: "application/json",
	};
	if (options.dpopProof) {
		headers.DPoP = options.dpopProof;
	}
	applyClientAuth(params, headers, options.clientAuth);

	const response = await fetchImpl(options.tokenEndpoint, {
		method: "POST",
		headers,
		body: params.toString(),
	});
	const body = (await response.json().catch(() => null)) as Record<
		string,
		unknown
	> | null;
	if (!response.ok || !body || typeof body.access_token !== "string") {
		throw formatOAuthError(response.status, body);
	}

	const idJag = body.access_token;
	const header = decodeProtectedHeader(idJag);
	if (header.typ !== XAA_ID_JAG_JWT_TYP) {
		throw new Error(
			`IdP returned an unexpected JWT typ "${String(header.typ)}" (expected "${XAA_ID_JAG_JWT_TYP}")`,
		);
	}
	const claims = decodeJwt(idJag) as XaaIdJagClaims;

	// §9.11.1.1: Detect silent DPoP downgrade if the client requested key binding.
	if (options.expectedDpopJkt) {
		const cnf = claims.cnf as Record<string, unknown> | undefined;
		if (!cnf || cnf.jkt !== options.expectedDpopJkt) {
			throw new Error(
				"IdP did not bind the issued ID-JAG to the expected DPoP key thumbprint",
			);
		}
	}

	return {
		idJag,
		issuedTokenType:
			typeof body.issued_token_type === "string"
				? body.issued_token_type
				: XAA_ID_JAG_TOKEN_TYPE,
		tokenType: typeof body.token_type === "string" ? body.token_type : "N_A",
		expiresIn:
			typeof body.expires_in === "number" ? body.expires_in : undefined,
		scope: typeof body.scope === "string" ? body.scope : undefined,
		authorizationDetails: Array.isArray(body.authorization_details)
			? (body.authorization_details as XaaAuthorizationDetail[])
			: undefined,
		claims,
	};
}

/**
 * Exchanges an ID-JAG at a Resource Authorization Server's token endpoint for
 * an OAuth 2.0 access token (§4.4).
 */
export async function exchangeIdJagForAccessToken(
	options: ExchangeIdJagForAccessTokenOptions,
): Promise<ExchangeIdJagForAccessTokenResult> {
	const fetchImpl = options.fetch ?? globalThis.fetch;
	let defaultGrantType = XAA_JWT_BEARER_GRANT_TYPE;
	if (options.dpopProof) {
		try {
			const decoded = decodeJwt(options.idJag);
			const cnf = decoded.cnf as Record<string, unknown> | undefined;
			if (cnf && typeof cnf.jkt === "string") {
				defaultGrantType = XAA_JWT_DPOP_GRANT_TYPE;
			}
		} catch {
			// Fall back to jwt-bearer; server will validate the assertion.
		}
	}

	const params = new URLSearchParams();
	params.set("grant_type", options.grantType ?? defaultGrantType);
	params.set("assertion", options.idJag);

	if (options.resource !== undefined) {
		const resources = Array.isArray(options.resource)
			? options.resource
			: [options.resource];
		for (const res of resources) {
			params.append("resource", res);
		}
	}
	if (options.scope !== undefined) {
		const scopeStr = Array.isArray(options.scope)
			? options.scope.join(" ")
			: options.scope;
		if (scopeStr.trim().length > 0) {
			params.set("scope", scopeStr.trim());
		}
	}

	const headers: Record<string, string> = {
		"Content-Type": "application/x-www-form-urlencoded",
		Accept: "application/json",
	};
	if (options.dpopProof) {
		headers.DPoP = options.dpopProof;
	}
	applyClientAuth(params, headers, options.clientAuth);

	const response = await fetchImpl(options.tokenEndpoint, {
		method: "POST",
		headers,
		body: params.toString(),
	});
	const body = (await response.json().catch(() => null)) as Record<
		string,
		unknown
	> | null;
	if (!response.ok || !body || typeof body.access_token !== "string") {
		throw formatOAuthError(response.status, body);
	}

	return {
		accessToken: body.access_token,
		tokenType: typeof body.token_type === "string" ? body.token_type : "Bearer",
		expiresIn:
			typeof body.expires_in === "number" ? body.expires_in : undefined,
		scope: typeof body.scope === "string" ? body.scope : undefined,
		authorizationDetails: Array.isArray(body.authorization_details)
			? (body.authorization_details as XaaAuthorizationDetail[])
			: undefined,
		raw: body,
	};
}

/**
 * Convenience helper that executes the full two-hop Cross-App Access flow:
 * 1. Exchange `subjectToken` at the IdP for an ID-JAG (§4.3).
 * 2. Exchange the ID-JAG at the Resource AS for an Access Token (§4.4).
 */
export async function requestCrossAppAccess(
	options: RequestCrossAppAccessOptions,
): Promise<{
	idJagResult: ExchangeForIdJagResult;
	accessTokenResult: ExchangeIdJagForAccessTokenResult;
}> {
	const idJagResult = await exchangeForIdJag({
		tokenEndpoint: options.idpTokenEndpoint,
		audience: options.audience,
		subjectToken: options.subjectToken,
		subjectTokenType: options.subjectTokenType,
		clientAuth: options.idpClientAuth,
		resource: options.resource,
		scope: options.scope,
		authorizationDetails: options.authorizationDetails,
		dpopProof: options.idpDpopProof,
		expectedDpopJkt: options.expectedDpopJkt,
		fetch: options.fetch,
	});

	const accessTokenResult = await exchangeIdJagForAccessToken({
		tokenEndpoint: options.resourceAsTokenEndpoint,
		idJag: idJagResult.idJag,
		clientAuth: options.resourceAsClientAuth,
		dpopProof: options.resourceAsDpopProof,
		fetch: options.fetch,
	});

	return { idJagResult, accessTokenResult };
}
