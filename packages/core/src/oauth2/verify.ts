import { APIError } from "better-call";
import type {
	JSONWebKeySet,
	JWTPayload,
	JWTVerifyOptions,
	ProtectedHeaderParameters,
} from "jose";
import {
	decodeProtectedHeader,
	errors as joseErrors,
	UnsecuredJWT,
} from "jose";
import { logger } from "../env";
import { isAPIError } from "../utils/is-api-error";
import type { DpopNonceOptions, DpopReplayStore } from "./dpop";
import {
	createDpopNonce,
	createInMemoryDpopReplayStore,
	DPOP_NONCE_HEADER,
	enforceDpopBinding,
	getDpopJktFromPayload,
	isDpopBindingError,
	parseAccessTokenAuthorization,
} from "./dpop";
import type { JwksCache, RemoteJwks } from "./jwks";
import {
	buildRemoteJwksCacheKey,
	cachedJwks,
	createJwksCache,
	DEFAULT_JWKS_TTL_MS,
	fetchRemoteJwks,
	resolveJwksSet,
	verifyJwtWithRefresh,
} from "./jwks";
import { fetchRefusingRedirects } from "./reject-redirects";

const joseInfrastructureErrorCodes = new Set([
	joseErrors.JWKSTimeout.code,
	joseErrors.JWKSInvalid.code,
	joseErrors.JWKSMultipleMatchingKeys.code,
]);

function isJoseInfrastructureError(error: joseErrors.JOSEError) {
	return joseInfrastructureErrorCodes.has(error.code);
}

/**
 * A presented access token that failed validation. RFC 6750 §3.1 reserves the
 * `invalid_token` code for this case, and resource-server challenges read it
 * to tell a failed token apart from a request that sent none.
 */
function invalidTokenError(message: string) {
	return new APIError("UNAUTHORIZED", {
		message,
		error: "invalid_token",
		error_description: message,
	});
}

type JwksFetchOptions = {
	/** Jwks url or promise of a Jwks */
	jwksFetch: string | (() => Promise<JSONWebKeySet | undefined>);
	/**
	 * Stable object to cache the result of a function `jwksFetch` under,
	 * with the same TTL and kid-miss refetch rules as string sources.
	 * Without it, a function source is fetched on every verification.
	 */
	jwksCacheKey?: object;
};

/**
 * Bounded default cache used only by bare verification calls that have no
 * caller-owned cache instance (such as direct `verifyBearerToken` calls).
 *
 * @internal
 */
export const defaultJwksCache = createJwksCache();

/**
 * Cache for function jwks sources, keyed by a caller-provided stable object.
 * Entries are released with their key, so per-request keys cannot accumulate.
 */
const functionJwksCache = new WeakMap<object, JwksCache>();

/**
 * Maximum age an expired cached JWKS is trusted for verification when a refetch
 * fails or times out, measured from the fetch that produced it. It is two cache
 * lifetimes, the bound the client `jwks_uri` fallback in the OAuth provider
 * uses. The window is a local choice and ignores the key set's `Cache-Control`.
 * A key the issuer has already rotated out is accepted until the window ends.
 */
const JWKS_MAX_STALE_MS = 2 * DEFAULT_JWKS_TTL_MS;

function sanitizeJwksTypeError(error: unknown): never {
	if (error instanceof TypeError) {
		// A TypeError from a JWKS source is an infrastructure failure, not an
		// opaque token. Do not expose runtime-specific details to callers.
		try {
			logger.error("JWKS fetch failed:", error);
		} catch {
			// A throwing custom logger must not turn this back into a TypeError.
		}
		throw new Error("JWKS fetch failed");
	}
	throw error;
}

function getFunctionJwksCache(cacheKey: object | undefined): JwksCache {
	if (!cacheKey) {
		return createJwksCache({ maxEntries: 1 });
	}
	let cache = functionJwksCache.get(cacheKey);
	if (!cache) {
		cache = createJwksCache({ maxEntries: 1 });
		functionJwksCache.set(cacheKey, cache);
	}
	return cache;
}

function createCoreJwksResolver(
	opts: JwksFetchOptions,
	allowStale: boolean,
	jwksCache?: JwksCache,
): RemoteJwks {
	const staleIfError = allowStale ? { maxAgeMs: JWKS_MAX_STALE_MS } : undefined;

	if (typeof opts.jwksFetch === "string") {
		const url = opts.jwksFetch;
		return cachedJwks(jwksCache ?? defaultJwksCache, {
			cacheKey: buildRemoteJwksCacheKey(url, undefined, []),
			load: async (deadline) => {
				try {
					return await fetchRemoteJwks(url, {}, deadline);
				} catch (error) {
					sanitizeJwksTypeError(error);
				}
			},
			staleIfError,
		});
	}

	const fetchFn = opts.jwksFetch;
	return cachedJwks(getFunctionJwksCache(opts.jwksCacheKey), {
		cacheKey: "function",
		load: async () => {
			try {
				const jwks = await fetchFn();
				if (!jwks) throw new Error("No jwks found");
				return jwks;
			} catch (error) {
				sanitizeJwksTypeError(error);
			}
		},
		staleIfError,
	});
}

export interface VerifyAccessTokenRemote {
	/** Full url of the introspect endpoint. Should end with `/oauth2/introspect` */
	introspectUrl: string;
	/** Client Secret */
	clientId: string;
	/** Client Secret */
	clientSecret: string;
	/**
	 * Forces remote verification of a token.
	 * This ensures attached session (if applicable)
	 * is also still active. The local JWT check is skipped, so
	 * `verifyOptions.typ` is not enforced.
	 */
	force?: boolean;
	/**
	 * Accept introspection responses that omit the `aud` claim even when a
	 * required `audience` is configured in `verifyOptions`.
	 *
	 * By default verification fails closed: if you configure an `audience` and
	 * the introspection response has no `aud` (or a mismatching one), the token
	 * is rejected. Some authorization servers legitimately omit `aud` from
	 * introspection responses (it is OPTIONAL per RFC 7662 §2.2); only enable
	 * this if you trust the issuer to bind the token to this resource through
	 * another mechanism, as it skips the audience check in that case.
	 *
	 * @default false
	 */
	allowMissingAudience?: boolean;
}

export interface VerifyAccessTokenOptions {
	/**
	 * Verify options. Introspection results are checked against these too,
	 * except `typ`, which only the local JWT check can enforce.
	 */
	verifyOptions: JWTVerifyOptions &
		Required<Pick<JWTVerifyOptions, "audience" | "issuer">>;
	/** Scopes the token must satisfy. */
	requiredScopes?: readonly string[];
	/**
	 * Determines whether a required scope is satisfied by the granted scope
	 * set. Defaults to exact set membership.
	 */
	isScopeSatisfied?: (
		requiredScope: string,
		grantedScopes: ReadonlySet<string>,
	) => boolean;
	/** Verifies the access token locally against this JWKS, unless `jwksFetch` is set */
	jwksUrl?: string;
	/**
	 * In-process key source used instead of `jwksUrl`, for a verifier running
	 * in the same process as the authorization server.
	 *
	 * @internal
	 */
	jwksFetch?: () => Promise<JSONWebKeySet | undefined>;
	/**
	 * Stable object to cache the `jwksFetch` result under.
	 *
	 * @internal
	 */
	jwksCacheKey?: object;
	/** If provided, can verify a token remotely */
	remoteVerify?: VerifyAccessTokenRemote;
	/**
	 * In-process introspection used instead of `jwksUrl` and `remoteVerify`,
	 * for a verifier running in the same process as the authorization server.
	 * Resolves to the token's RFC 7662 introspection response.
	 *
	 * @internal
	 */
	introspect?: (
		token: string,
	) => Promise<JWTPayload & { active?: boolean | undefined }>;
}

export interface VerifyAccessTokenRequestOptions
	extends VerifyAccessTokenOptions {
	dpop?: {
		proofMaxAgeSeconds?: number;
		/**
		 * Store used to reject replayed DPoP proof `jti` values.
		 *
		 * Defaults to a process-local in-memory store, which is only safe for a
		 * single-instance deployment: it shares no state across instances and
		 * resets on cold start, so a captured proof can be replayed against
		 * another instance within the proof's lifetime. Supply a shared,
		 * persistent store (for example one backed by your database) for any
		 * multi-instance or serverless resource server.
		 */
		replayStore?: DpopReplayStore;
		signingAlgorithms?: readonly string[];
		/**
		 * Require server-provided nonces in DPoP proofs (RFC 9449 §9).
		 *
		 * A DPoP request whose proof has no nonce, or an expired one, or one
		 * minted under another secret, fails with a `401` `use_dpop_nonce` error.
		 * The error carries a fresh nonce in its `DPoP-Nonce` header, with
		 * `Cache-Control: no-store`. Pass the error to
		 * `createResourceServerChallenge` to answer with the matching
		 * `WWW-Authenticate: DPoP` challenge. Bearer requests are unaffected.
		 *
		 * Send the next nonce on successful DPoP responses with
		 * `createDpopNonce({ secret })`. An API that should accept the
		 * authorization server's nonces, such as one on the same origin, uses the
		 * authorization server's secret.
		 */
		nonce?: DpopNonceOptions & {
			/**
			 * Whether DPoP proofs must carry a nonce. `false`, like omitting
			 * `nonce`, turns nonces off: the API neither checks nor issues them.
			 * There is no mode that issues nonces without requiring them, because
			 * a server that has handed out a nonce must not accept proofs without
			 * one (RFC 9449 §11.3).
			 */
			required: boolean;
		};
	};
}

export interface ResourceRequestInput {
	authorizationHeader: string | null | undefined;
	dpopProofJwt?: string | null | undefined;
	method: string;
	url: string;
}

/**
 * Builds a {@link ResourceRequestInput} from a standard `Request`, reading the
 * `Authorization` and `DPoP` headers and the request method and URL. Resource
 * servers share this so every entry point maps the wire request the same way.
 */
export function requestToResourceInput(request: Request): ResourceRequestInput {
	return {
		authorizationHeader: request.headers.get("authorization"),
		dpopProofJwt: request.headers.get("dpop"),
		method: request.method,
		url: request.url,
	};
}

/**
 * Process-local, single-instance replay store. See the warning on
 * {@link VerifyAccessTokenRequestOptions.dpop.replayStore}; multi-instance
 * resource servers must pass their own shared store.
 */
const defaultDpopReplayStore = createInMemoryDpopReplayStore();

/**
 * @internal
 */
export async function verifyJwsToken<PayloadType = JWTPayload>(
	token: string,
	opts: JwksFetchOptions & {
		verifyOptions: JWTVerifyOptions;
		/**
		 * Verify against an expired cached key set when its refetch fails. Only
		 * access-token verification sets it.
		 */
		allowStaleJwks?: boolean;
	},
	jwksCache?: JwksCache,
) {
	if (token.split(".").length !== 3) {
		throw new joseErrors.JWSInvalid("Invalid Compact JWS");
	}
	const resolver = createCoreJwksResolver(
		opts,
		opts.allowStaleJwks === true,
		jwksCache,
	);
	return verifyJwtWithRefresh<PayloadType>(token, resolver, opts.verifyOptions);
}

/**
 * Internal variant of {@link verifyJwsAccessToken} accepting a caller-owned
 * {@link JwksCache}.
 *
 * @internal
 */
export async function verifyJwsAccessTokenWithCache(
	token: string,
	opts: JwksFetchOptions & {
		/** Verify options */
		verifyOptions: JWTVerifyOptions &
			Required<Pick<JWTVerifyOptions, "audience" | "issuer">>;
	},
	jwksCache?: JwksCache,
) {
	try {
		const jwt = await verifyJwsToken(
			token,
			{ ...opts, allowStaleJwks: true },
			jwksCache,
		);
		// Return the JWT payload in introspection format
		// https://datatracker.ietf.org/doc/html/rfc7662#section-2.2
		if (jwt.payload.azp) {
			jwt.payload.client_id = jwt.payload.azp;
		}
		return jwt.payload;
	} catch (error) {
		if (error instanceof Error) throw error;
		throw new Error(error as unknown as string);
	}
}

/**
 * Performs local verification of an access token for your APIs.
 *
 * Can also be configured for remote verification.
 */
export async function verifyJwsAccessToken(
	token: string,
	opts: JwksFetchOptions & {
		/** Verify options */
		verifyOptions: JWTVerifyOptions &
			Required<Pick<JWTVerifyOptions, "audience" | "issuer">>;
	},
) {
	return verifyJwsAccessTokenWithCache(token, opts);
}

/**
 * Internal variant of {@link getJwks} accepting a caller-owned
 * {@link JwksCache}.
 *
 * @internal
 */
export async function getJwksWithCache(
	token: string,
	opts: JwksFetchOptions,
	jwksCache?: JwksCache,
) {
	let jwtHeaders: ProtectedHeaderParameters;
	try {
		jwtHeaders = decodeProtectedHeader(token);
	} catch (error) {
		if (error instanceof Error) throw error;
		throw new Error(error as unknown as string);
	}
	const resolver = createCoreJwksResolver(opts, false, jwksCache);
	return resolveJwksSet(resolver, jwtHeaders.kid);
}

export async function getJwks(token: string, opts: JwksFetchOptions) {
	return getJwksWithCache(token, opts);
}

/**
 * Checks an RFC 7662 introspection response against the verifier's claim
 * options. A response is a claim set with no JOSE header, so `typ` (RFC 9068
 * §4) can only be enforced by local verification.
 */
function verifyIntrospectionResponse(
	introspect: JWTPayload & { active?: boolean | undefined },
	verifyOptions: VerifyAccessTokenOptions["verifyOptions"],
	allowMissingAudience: boolean,
): JWTPayload {
	if (!introspect.active) throw invalidTokenError("token inactive");
	// Audience is enforced by default: when `verifyOptions.audience` is set but
	// the response omits `aud` (or it mismatches), `UnsecuredJWT.decode` throws
	// and the token is rejected. Otherwise a token issued for a different
	// resource or client on the same issuer would also pass. Only a caller that
	// opted in with `remoteVerify.allowMissingAudience` skips that check.
	try {
		const unsecuredJwt = new UnsecuredJWT(introspect).encode();
		const { typ: _typ, audience, ...claimOptions } = verifyOptions;
		const skipAudience = !introspect.aud && allowMissingAudience;
		return UnsecuredJWT.decode(
			unsecuredJwt,
			skipAudience ? claimOptions : { ...claimOptions, audience },
		).payload;
	} catch (error) {
		if (error instanceof joseErrors.JWTExpired) {
			throw invalidTokenError("token expired");
		}
		if (
			error instanceof joseErrors.JOSEError &&
			!isJoseInfrastructureError(error)
		) {
			throw invalidTokenError("invalid access token");
		}
		throw new Error(error as unknown as string);
	}
}

async function verifyAccessTokenPayload(
	token: string,
	opts: VerifyAccessTokenOptions,
	jwksCache?: JwksCache,
) {
	let payload: JWTPayload | undefined;
	// Locally verify
	const jwksFetch = opts.jwksFetch ?? opts.jwksUrl;
	if (opts.introspect) {
		payload = verifyIntrospectionResponse(
			await opts.introspect(token),
			opts.verifyOptions,
			false,
		);
	} else if (jwksFetch && !opts?.remoteVerify?.force) {
		try {
			payload = await verifyJwsAccessTokenWithCache(
				token,
				{
					jwksFetch,
					jwksCacheKey: opts.jwksCacheKey,
					verifyOptions: opts.verifyOptions,
				},
				jwksCache,
			);
		} catch (error) {
			if (error instanceof Error) {
				if (error.name === "TypeError" || error.name === "JWSInvalid") {
					// likely an opaque token (continue)
				} else if (error instanceof joseErrors.JWTExpired) {
					throw invalidTokenError("token expired");
				} else if (error instanceof joseErrors.JOSEError) {
					if (isJoseInfrastructureError(error)) {
						throw error;
					}
					throw invalidTokenError("invalid access token");
				} else {
					throw error;
				}
			} else {
				throw new Error(error as unknown as string);
			}
		}
	}

	// Remote verify
	if (opts?.remoteVerify && !opts.introspect) {
		const { data: introspect, error: introspectError } =
			await fetchRefusingRedirects<
				JWTPayload & {
					active: boolean;
				}
			>(opts.remoteVerify.introspectUrl, {
				method: "POST",
				headers: {
					Accept: "application/json",
					"Content-Type": "application/x-www-form-urlencoded",
				},
				body: new URLSearchParams({
					client_id: opts.remoteVerify.clientId,
					client_secret: opts.remoteVerify.clientSecret,
					token,
					token_type_hint: "access_token",
				}).toString(),
			});
		if (introspectError)
			logger.error(
				`Introspection failed: ${introspectError.message ?? introspectError.statusText}`,
			);
		if (!introspect)
			throw new APIError("INTERNAL_SERVER_ERROR", {
				message: "introspection failed",
			});
		payload = verifyIntrospectionResponse(
			introspect,
			opts.verifyOptions,
			opts.remoteVerify.allowMissingAudience === true,
		);
	}

	if (!payload) throw invalidTokenError("no token payload");

	const grantedScopes = parseGrantedScopes(payload.scope);

	// Check scopes if provided.
	if (opts.requiredScopes) {
		const isScopeSatisfied =
			opts.isScopeSatisfied ??
			((requiredScope: string, scopes: ReadonlySet<string>) =>
				scopes.has(requiredScope));
		// RFC 6750 §3.1: report every missing scope at once. Challenging with one
		// scope at a time costs the user a browser round-trip per scope.
		const missingScopes = opts.requiredScopes.filter(
			(scope) => !isScopeSatisfied(scope, grantedScopes),
		);
		if (missingScopes.length > 0) {
			throw createInsufficientScopeError(missingScopes);
		}
	}

	return payload;
}

/**
 * Build the RFC 6750 §3.1 insufficient-scope failure: the access token is valid
 * but lacks scopes the operation needs.
 *
 * Resource-server challenge builders turn this into a `403` carrying a
 * `WWW-Authenticate: Bearer error="insufficient_scope"` challenge that names
 * `scopes`, so the client knows what to request when it re-authorizes. Throw it
 * from a route handler to challenge for scopes only that operation needs; a
 * plain `FORBIDDEN` stays a plain `403`, since a permission denial the client
 * cannot fix by re-authorizing must not send the user through consent again.
 *
 * @param requiredScopes - Every scope the operation requires but the token lacks.
 * @param description - RFC 6750 `error_description` text. It must use the
 * printable ASCII character set allowed by the specification.
 */
const OAUTH_SCOPE_TOKEN_PATTERN = /^[\x21\x23-\x5b\x5d-\x7e]+$/;
const OAUTH_ERROR_DESCRIPTION_PATTERN = /^[\x20-\x21\x23-\x5b\x5d-\x7e]+$/;
const insufficientScopeErrors = new WeakSet<APIError>();

function isOAuthScopeToken(value: string): boolean {
	return OAUTH_SCOPE_TOKEN_PATTERN.test(value);
}

function validateScopeTokens(scopes: readonly string[], label: string): void {
	for (const scope of scopes) {
		if (!isOAuthScopeToken(scope)) {
			throw new TypeError(`invalid ${label}: ${JSON.stringify(scope)}`);
		}
	}
}

function validateRequiredScopes(opts: VerifyAccessTokenOptions): void {
	if (opts.requiredScopes) {
		validateScopeTokens(opts.requiredScopes, "required scope");
	}
}

function parseGrantedScopes(scope: unknown): ReadonlySet<string> {
	if (scope === undefined) return new Set();
	if (
		typeof scope !== "string" ||
		scope.length === 0 ||
		scope.split(" ").some((token) => !isOAuthScopeToken(token))
	) {
		throw invalidTokenError("access token scope claim is invalid");
	}
	return new Set(scope.split(" "));
}

export function createInsufficientScopeError(
	requiredScopes: readonly string[],
	description = `access token is missing required scope: ${requiredScopes.join(" ")}`,
): APIError {
	if (requiredScopes.length === 0) {
		throw new TypeError("requiredScopes must contain at least one scope");
	}
	validateScopeTokens(requiredScopes, "required scope");
	if (
		typeof description !== "string" ||
		!OAUTH_ERROR_DESCRIPTION_PATTERN.test(description)
	) {
		throw new TypeError("invalid error_description");
	}
	const error = new APIError("FORBIDDEN", {
		message: description,
		error: "insufficient_scope",
		error_description: description,
		scope: [...new Set(requiredScopes)].join(" "),
	});
	insufficientScopeErrors.add(error);
	return error;
}

/**
 * Returns whether an error is a typed RFC 6750 insufficient-scope failure.
 */
export function isInsufficientScopeError(error: unknown): error is APIError {
	if (
		!isAPIError(error) ||
		!insufficientScopeErrors.has(error) ||
		error.status !== "FORBIDDEN"
	)
		return false;
	const body = error.body as { error?: unknown; scope?: unknown } | undefined;
	if (body?.error !== "insufficient_scope" || typeof body.scope !== "string") {
		return false;
	}
	const scopes = body.scope.split(" ");
	return scopes.length > 0 && scopes.every(isOAuthScopeToken);
}

function throwDpopUnauthorized(
	message: string,
	error?: "invalid_dpop_proof" | "invalid_token" | "use_dpop_nonce",
	headers?: Record<string, string>,
): never {
	throw new APIError(
		"UNAUTHORIZED",
		error
			? {
					message,
					error,
					error_description: message,
				}
			: { message },
		headers,
	);
}

/**
 * Internal variant of {@link verifyBearerToken} accepting a caller-owned
 * {@link JwksCache}.
 *
 * @internal
 */
export async function verifyBearerTokenWithCache(
	token: string,
	opts: VerifyAccessTokenOptions,
	jwksCache?: JwksCache,
) {
	validateRequiredScopes(opts);
	const payload = await verifyAccessTokenPayload(token, opts, jwksCache);
	if (getDpopJktFromPayload(payload)) {
		throwDpopUnauthorized(
			"DPoP-bound access token requires verifyAccessTokenRequest",
			"invalid_token",
		);
	}
	return payload;
}

/**
 * Performs local verification of a bearer access token for your API.
 *
 * Can also be configured for remote verification. DPoP-bound access tokens
 * require {@link verifyAccessTokenRequest}, because sender-constraining cannot
 * be verified without the HTTP method, URL, Authorization scheme, DPoP proof,
 * and access-token hash. This function rejects DPoP-bound tokens; reach for it
 * only when you hold a raw token string and intentionally accept bearer tokens
 * alone.
 */
export async function verifyBearerToken(
	token: string,
	opts: VerifyAccessTokenOptions,
) {
	return verifyBearerTokenWithCache(token, opts);
}

/**
 * Internal variant of {@link verifyAccessTokenRequest} accepting a caller-owned
 * {@link JwksCache}.
 *
 * @internal
 */
export async function verifyAccessTokenRequestWithCache(
	request: ResourceRequestInput,
	opts: VerifyAccessTokenRequestOptions,
	jwksCache?: JwksCache,
) {
	validateRequiredScopes(opts);
	const authorization = parseAccessTokenAuthorization(
		request.authorizationHeader,
	);
	if (!authorization?.token) {
		throwDpopUnauthorized("missing authorization header");
	}
	// RFC 6750 §2.1 / RFC 9449 §7.1: an access token is presented with the
	// `Bearer` or `DPoP` scheme. Reject a scheme-less or unknown-scheme value
	// rather than accept a bare token. RFC 6750 §3.1 counts an unsupported
	// scheme as no credentials, so the error carries no error code.
	if (authorization.scheme === "Unknown") {
		throwDpopUnauthorized("authorization scheme must be Bearer or DPoP");
	}

	const payload = await verifyAccessTokenPayload(
		authorization.token,
		opts,
		jwksCache,
	);
	const nonce = opts.dpop?.nonce?.required ? opts.dpop.nonce : undefined;

	try {
		await enforceDpopBinding({
			payload,
			authorization,
			proofJwt: request.dpopProofJwt,
			method: request.method,
			url: request.url,
			replayStore: opts.dpop?.replayStore ?? defaultDpopReplayStore,
			proofMaxAgeSeconds: opts.dpop?.proofMaxAgeSeconds,
			signingAlgorithms: opts.dpop?.signingAlgorithms,
			nonce,
		});
	} catch (error) {
		if (isDpopBindingError(error)) {
			throwDpopUnauthorized(
				error.message,
				error.code,
				error.code === "use_dpop_nonce" && nonce
					? {
							// RFC 9449 §8.2: a response that carries a nonce must not be
							// cached, or a cache could hand out the nonce after it expires.
							"Cache-Control": "no-store",
							[DPOP_NONCE_HEADER]: await createDpopNonce({
								secret: nonce.secret,
							}),
							"Access-Control-Expose-Headers": DPOP_NONCE_HEADER,
						}
					: undefined,
			);
		}
		throw error;
	}

	return payload;
}

/**
 * Verifies an HTTP resource request carrying an OAuth access token. This is the
 * recommended resource-server entry point: it handles both bearer and
 * DPoP-bound tokens, the bearer case being the request with no DPoP proof.
 *
 * It performs the same token validation as {@link verifyBearerToken}, then adds
 * the RFC 9449 sender-constraint checks that need request context: authorization
 * scheme, method, URL, DPoP proof, `ath`, and `cnf.jkt` binding.
 */
export async function verifyAccessTokenRequest(
	request: ResourceRequestInput,
	opts: VerifyAccessTokenRequestOptions,
) {
	return verifyAccessTokenRequestWithCache(request, opts);
}
