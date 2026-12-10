import type { GenericEndpointContext } from "@better-auth/core";
import { encodeDeterministicId } from "@better-auth/core/db/internal";
import {
	CLIENT_ASSERTION_TYPE,
	PRIVATE_KEY_JWT_SIGNING_ALGORITHMS,
} from "@better-auth/core/oauth2";
import type { JwksCache } from "@better-auth/core/oauth2/internal";
import {
	createJwksCache,
	DEFAULT_JWKS_TIMEOUT_MS,
	DEFAULT_JWKS_TTL_MS,
	getJwksErrorMetadata,
	remoteJwks,
} from "@better-auth/core/oauth2/internal";
import { isPublicRoutableHost } from "@better-auth/core/utils/host";
import { isAPIError } from "@better-auth/core/utils/is-api-error";
import { createHash } from "@better-auth/utils/hash";
import { APIError } from "better-call";
import type { JSONWebKeySet, JWTVerifyGetKey } from "jose";
import {
	createLocalJWKSet,
	decodeJwt,
	decodeProtectedHeader,
	errors as joseErrors,
	jwtVerify,
} from "jose";
import { validatePublicClientJwks } from "../client-jwks";
import { getClientDiscoveries } from "../extensions";
import { getIssuer } from "../issuer";
import { PUSHED_AUTHORIZATION_REQUEST_PATH } from "../par";
import type {
	ClientDiscovery,
	OAuthOptions,
	SchemaClient,
	Scope,
} from "../types";
import {
	BASIC_CHALLENGE,
	challengeHeaders,
	getAuthEndpointUrl,
	getClient,
} from "./index";
import {
	hasTransientAbortCode,
	isLocalCapacityRefusal,
	isTransientHttpStatus,
	isTransientNetworkError,
} from "./transient-fetch-failure";

type ClientJwksStore = {
	cache: JwksCache;
	/**
	 * Last transient failure timestamp per cached key set, used solely to bound
	 * stale-if-error fallback on local capacity refusals. Independently capped at
	 * `JWKS_CACHE_MAX_ENTRIES`, skipped when a late fetch fails after eviction,
	 * and cleaned up on eviction and expiry.
	 */
	lastTransientFailures: Map<string, number>;
};

// Provider-scoped JWKS URI caches with 5-minute TTL and bounded size.
const jwksStores = new WeakMap<OAuthOptions<Scope[]>, ClientJwksStore>();
const JWKS_CACHE_TTL_MS = DEFAULT_JWKS_TTL_MS;
const JWKS_REFETCH_COOLDOWN_MS = 60_000;
const JWKS_CACHE_MAX_ENTRIES = 500;
const JWKS_FETCH_TIMEOUT_MS = DEFAULT_JWKS_TIMEOUT_MS;
const MAX_JWKS_STALE_IF_ERROR_SECONDS = 24 * 60 * 60;
const JWKS_STALE_REFUSAL_WINDOW_MS = 5 * 60_000;

const invalidClientJwksErrors = new WeakSet<Error>();

function createInvalidClientJwksError(): Error {
	const error = new Error("Client JWKS failed public key validation");
	invalidClientJwksErrors.add(error);
	return error;
}

function getErrorCode(error: unknown): string | undefined {
	if (typeof error !== "object" || error === null) return undefined;
	const code = (error as { code?: unknown }).code;
	return typeof code === "string" ? code : undefined;
}

function isInvalidClientJwksOrJson(error: unknown): boolean {
	if (error instanceof Error && invalidClientJwksErrors.has(error)) {
		return true;
	}
	return (
		getErrorCode(error) === joseErrors.JWKSInvalid.code &&
		error instanceof Error &&
		error.message === "JWKS response is not valid JSON"
	);
}

type JwksErrorClassification =
	| { kind: "transient"; reason: string }
	| { kind: "terminal" }
	| { kind: "capacity-refusal" }
	| { kind: "transport-error" };

function classifyJwksFetchError(error: unknown): JwksErrorClassification {
	if (isLocalCapacityRefusal(error)) {
		return { kind: "capacity-refusal" };
	}
	const metadata = getJwksErrorMetadata(error);
	if (metadata?.kind === "http-status") {
		return isTransientHttpStatus(metadata.status)
			? { kind: "transient", reason: `JWKS fetch returned ${metadata.status}` }
			: { kind: "terminal" };
	}
	if (metadata?.kind === "redirect") {
		return { kind: "terminal" };
	}
	if (
		(error instanceof Error && invalidClientJwksErrors.has(error)) ||
		getErrorCode(error) === joseErrors.JWKSInvalid.code
	) {
		return { kind: "terminal" };
	}
	if (metadata?.kind === "body-timeout") {
		return { kind: "transient", reason: "JWKS fetch timed out" };
	}
	if (getErrorCode(error) === joseErrors.JWKSTimeout.code) {
		return hasTransientAbortCode(error)
			? { kind: "transient", reason: "JWKS fetch failed: request aborted" }
			: { kind: "transport-error" };
	}
	if (isTransientNetworkError(error)) {
		const message = error instanceof Error ? error.message : String(error);
		return { kind: "transient", reason: `JWKS fetch failed: ${message}` };
	}
	return { kind: "transport-error" };
}

function recordTransientFailure(
	failures: Map<string, number>,
	cacheKey: string,
	now: number,
): void {
	failures.delete(cacheKey);
	failures.set(cacheKey, now);
	while (failures.size > JWKS_CACHE_MAX_ENTRIES) {
		const oldestKey = failures.keys().next().value;
		if (oldestKey === undefined) break;
		failures.delete(oldestKey);
	}
}

function getJwksStore(opts: OAuthOptions<Scope[]>): ClientJwksStore {
	let store = jwksStores.get(opts);
	if (!store) {
		const lastTransientFailures = new Map<string, number>();
		const cache = createJwksCache({
			maxEntries: JWKS_CACHE_MAX_ENTRIES,
			onEvict(cacheKey) {
				lastTransientFailures.delete(cacheKey);
			},
		});
		store = { cache, lastTransientFailures };
		jwksStores.set(opts, store);
	}
	return store;
}

function getJwksStaleIfErrorMs(discovery: ClientDiscovery | undefined): number {
	const seconds = discovery?.jwksStaleIfError;
	if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds < 0) {
		return 0;
	}
	return Math.min(seconds, MAX_JWKS_STALE_IF_ERROR_SECONDS) * 1000;
}

const ALGORITHMS_LIST: string[] = [...PRIVATE_KEY_JWT_SIGNING_ALGORITHMS];

// RFC 7519 §4.1.4 allows leeway "usually no more than a few minutes". Raising
// this cap later is compatible; lowering it would not be.
const MAX_ASSERTION_CLOCK_TOLERANCE_SECONDS = 60;

function getAssertionClockTolerance(opts: OAuthOptions<Scope[]>): number {
	const value = opts.assertionClockTolerance;
	if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
		return 0;
	}
	return Math.min(value, MAX_ASSERTION_CLOCK_TOLERANCE_SECONDS);
}

/**
 * SSRF gate for user-supplied server-side fetch targets (`jwks_uri`,
 * `backchannel_logout_uri`): returns true when the host is NOT publicly
 * routable. That covers loopback, RFC 1918 private, link-local (including AWS
 * IMDS `169.254.169.254`), shared-address-space (carrier-grade NAT),
 * IPv4-mapped IPv6, 6to4/NAT64/Teredo tunnels, every other RFC 6890
 * special-purpose range, and cloud-metadata FQDNs.
 *
 * Delegates to the audited single source of truth so this check cannot drift
 * into the kind of encoding bypass that bespoke regexes invite. This is a
 * syntactic check only: it does not resolve DNS, so a public name that
 * resolves to a private address at fetch time is not caught here.
 */
export function isPrivateHostname(hostname: string): boolean {
	return !isPublicRoutableHost(hostname);
}

/**
 * Asks the discovery that owns a client whether its `jwks_uri` may use an
 * origin the default rule rejects. Only a resolved `true` allows it; a throw
 * or rejection is logged and denies.
 */
export async function isCrossOriginJwksUriAllowedByDiscovery(
	ctx: GenericEndpointContext,
	discovery: ClientDiscovery | undefined,
	input: { clientId: string; jwksUri: string },
): Promise<boolean> {
	if (!discovery?.isCrossOriginJwksUriAllowed) return false;
	try {
		return (await discovery.isCrossOriginJwksUriAllowed(input, ctx)) === true;
	} catch (error) {
		ctx.context.logger.error(
			`oauth-provider: client discovery "${discovery.id}" isCrossOriginJwksUriAllowed failed`,
			error,
		);
		return false;
	}
}

async function validateJwksUri(
	ctx: GenericEndpointContext,
	jwksUri: string,
	client: SchemaClient<Scope[]>,
	discovery: ClientDiscovery | undefined,
): Promise<void> {
	const parsed = new URL(jwksUri);
	if (parsed.protocol !== "https:") {
		throw new APIError("BAD_REQUEST", {
			error_description: "jwks_uri must use HTTPS",
			error: "invalid_client",
		});
	}
	if (parsed.username || parsed.password) {
		throw new APIError("BAD_REQUEST", {
			error_description: "jwks_uri must not contain credentials",
			error: "invalid_client",
		});
	}
	// URL.hash is empty for a bare trailing `#`, so inspect the source value.
	if (jwksUri.includes("#")) {
		throw new APIError("BAD_REQUEST", {
			error_description: "jwks_uri must not include a fragment component",
			error: "invalid_client",
		});
	}
	if (isPrivateHostname(parsed.hostname)) {
		throw new APIError("BAD_REQUEST", {
			error_description:
				"jwks_uri must not point to a private or reserved address",
			error: "invalid_client",
		});
	}
	// Trust a jwks_uri that shares origin with a URL-format client_id: the
	// discovery that installed the client has already verified the
	// client_id URL, and same-origin jwks_uri is part of that verification.
	const clientIdUrlOrigin = client.clientDiscoveryId
		? urlClientIdOrigin(client.clientId)
		: undefined;
	if (clientIdUrlOrigin && parsed.origin === clientIdUrlOrigin) {
		return;
	}
	if (ctx.context.isTrustedOrigin(parsed.href)) {
		return;
	}
	if (
		client.clientDiscoveryId &&
		(await isCrossOriginJwksUriAllowedByDiscovery(ctx, discovery, {
			clientId: client.clientId,
			jwksUri,
		}))
	) {
		return;
	}
	throw new APIError("BAD_REQUEST", {
		error_description: "client jwks_uri is not trusted",
		error: "invalid_client",
	});
}

function urlClientIdOrigin(clientId: string): string | undefined {
	try {
		const parsed = new URL(clientId);
		if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
			return undefined;
		}
		return parsed.origin;
	} catch {
		return undefined;
	}
}

function createClientJwksFetchError(): APIError {
	return new APIError("BAD_REQUEST", {
		error_description: "failed to fetch client JWKS",
		error: "invalid_client",
	});
}

function createClientJwksResolver(
	ctx: GenericEndpointContext,
	opts: OAuthOptions<Scope[]>,
	client: SchemaClient<Scope[]>,
): {
	getKey: JWTVerifyGetKey;
	isColdOrExpiredFetchError: (error: unknown) => boolean;
} {
	if (client.jwks) {
		return {
			getKey: createLocalJWKSet(JSON.parse(client.jwks) as JSONWebKeySet),
			isColdOrExpiredFetchError: () => false,
		};
	}

	if (!client.jwksUri) {
		throw new APIError("BAD_REQUEST", {
			error_description: "client has no JWKS configured",
			error: "invalid_client",
		});
	}

	const discovery = client.clientDiscoveryId
		? getClientDiscoveries(opts).find(
				(candidate) => candidate.id === client.clientDiscoveryId,
			)
		: undefined;
	if (client.clientDiscoveryId && !discovery?.fetchClientMetadataResource) {
		throw new APIError("BAD_REQUEST", {
			error_description:
				"client discovery does not provide a metadata resource transport",
			error: "invalid_client",
		});
	}

	const jwksUri = client.jwksUri;
	const store = getJwksStore(opts);
	const staleLimitMs = JWKS_CACHE_TTL_MS * 2;
	const staleIfErrorMs = getJwksStaleIfErrorMs(discovery);
	const recordsFailures = staleIfErrorMs > 0;
	let coldOrExpiredFetchError: unknown;

	const fetchClientMetadataResource = discovery?.fetchClientMetadataResource;
	const getKey = remoteJwks(store.cache, {
		url: jwksUri,
		scope: client.clientDiscoveryId ?? "managed",
		fetch: fetchClientMetadataResource
			? async (input, init) => fetchClientMetadataResource(input, init)
			: undefined,
		authorize: (url) => validateJwksUri(ctx, url, client, discovery),
		cooldownMs: JWKS_REFETCH_COOLDOWN_MS,
		ttlMs: JWKS_CACHE_TTL_MS,
		timeoutMs: JWKS_FETCH_TIMEOUT_MS,
		validate(body) {
			const result = validatePublicClientJwks(body);
			if (!result.valid) {
				throw createInvalidClientJwksError();
			}
			return result.jwks;
		},
		staleIfError: {
			maxAgeMs: Math.max(staleLimitMs, staleIfErrorMs),
			requireKidMatch: false,
			isTerminalError: recordsFailures
				? (error) => classifyJwksFetchError(error).kind === "terminal"
				: undefined,
			canFallback({ cacheKey, error, ageMs, hasTerminalFailure }) {
				if (ageMs < staleLimitMs) {
					return !isInvalidClientJwksOrJson(error);
				}
				if (!recordsFailures || ageMs > staleIfErrorMs || hasTerminalFailure) {
					return false;
				}
				const classification = classifyJwksFetchError(error);
				if (classification.kind === "transient") {
					return true;
				}
				if (classification.kind !== "capacity-refusal") {
					return false;
				}
				const failedAt = store.lastTransientFailures.get(cacheKey);
				if (failedAt === undefined) return false;
				if (Date.now() - failedAt > JWKS_STALE_REFUSAL_WINDOW_MS) {
					store.lastTransientFailures.delete(cacheKey);
					return false;
				}
				return true;
			},
			onStale({ error, ageMs }) {
				if (ageMs < staleLimitMs) return;
				const classification = classifyJwksFetchError(error);
				const reason =
					classification.kind === "transient"
						? classification.reason
						: error instanceof Error
							? error.message
							: String(error ?? "refresh failed");
				ctx.context.logger.warn(
					`oauth-provider is verifying client ${client.clientId} with cached keys from ${jwksUri} because refreshing them failed: ${reason}`,
				);
			},
		},
		onFetchSuccess({ cacheKey }) {
			store.lastTransientFailures.delete(cacheKey);
		},
		onFetchError({ cacheKey, error, reason, stale, cached }) {
			if (reason === "cold" || reason === "expired") {
				coldOrExpiredFetchError = error;
			}
			if (!recordsFailures || stale || reason === "cold") return;
			if (!cached) {
				store.lastTransientFailures.delete(cacheKey);
				return;
			}
			const kind = classifyJwksFetchError(error).kind;
			if (kind === "transient") {
				recordTransientFailure(
					store.lastTransientFailures,
					cacheKey,
					Date.now(),
				);
			} else if (kind !== "capacity-refusal") {
				store.lastTransientFailures.delete(cacheKey);
			}
		},
	});

	return {
		getKey,
		isColdOrExpiredFetchError: (error) =>
			coldOrExpiredFetchError !== undefined &&
			error === coldOrExpiredFetchError,
	};
}

/**
 * Returns the `aud` values a client assertion presented at `endpoint` may
 * carry, as set by `assertionAudience`:
 * - `"issuer"` (default): only the issuer identifier (RFC 10070 §4, §5).
 * - `"issuer-or-endpoint"`: `endpoint`, the issuer, and at the PAR endpoint
 *   also the token endpoint URL.
 *
 * `endpoint` defaults to the token endpoint URL. With `endpointAudienceOnly`,
 * it returns only `endpoint` in either mode. Endpoints that change client
 * credentials use it, so an assertion minted for the token endpoint or the
 * issuer cannot be redirected to them.
 */
export function getClientAssertionAudiences(
	ctx: GenericEndpointContext,
	opts: OAuthOptions<Scope[]>,
	endpoint?: string,
	options?: { endpointAudienceOnly?: boolean },
): string[] {
	const tokenEndpoint = getAuthEndpointUrl(ctx, "/oauth2/token");
	const servedEndpoint = endpoint ?? tokenEndpoint;
	if (options?.endpointAudienceOnly) return [servedEndpoint];
	const issuer = getIssuer(ctx, opts);
	if (requiresSoleAudience(opts)) return [issuer];
	// RFC 9126 §2: the PAR endpoint also accepts the token endpoint URL.
	const parTokenEndpoint =
		servedEndpoint ===
		getAuthEndpointUrl(ctx, PUSHED_AUTHORIZATION_REQUEST_PATH)
			? [tokenEndpoint]
			: [];
	return [...new Set([servedEndpoint, issuer, ...parTokenEndpoint])];
}

function requiresSoleAudience(opts: OAuthOptions<Scope[]>): boolean {
	return (opts.assertionAudience ?? "issuer") === "issuer";
}

type ClientAssertionAudienceParams =
	| {
			/**
			 * The accepted `aud` values, such as the `acceptedAudiences` a
			 * client authentication strategy receives.
			 */
			acceptedAudiences: string[];
			expectedAudience?: never;
	  }
	| {
			/** @deprecated Pass `acceptedAudiences` instead. */
			expectedAudience: string;
			acceptedAudiences?: never;
	  };

/**
 * Enforces the assertion-hygiene claims every client-assertion authentication
 * method must check, independent of how the signature is verified or where the
 * verification keys come from:
 * - `aud` MUST match `acceptedAudiences` (RFC 7523 §3 rule 3). With the
 *   default `assertionAudience: "issuer"`, every `aud` value must be accepted,
 *   so the issuer is the sole audience (RFC 10070 §4). With
 *   `"issuer-or-endpoint"`, one accepted value is enough.
 * - `exp` MUST be present, unexpired (within `assertionClockTolerance`), and
 *   at most `assertionMaxLifetime` plus `assertionClockTolerance` seconds away
 *   (RFC 7523 §3 rule 4),
 * - `iat`, when present, MUST be within `assertionMaxLifetime` (plus
 *   `assertionClockTolerance`),
 * - `jti` MUST be present and single-use; this consumes a replay tombstone keyed
 *   by `` `${namespace}:${jti}` ``, inserted under the adapter's primary key so a
 *   replay across workers fails atomically.
 *
 * A custom {@link OAuthClientAuthenticationStrategy} should call this after
 * verifying the assertion signature, passing the `acceptedAudiences` it
 * received, so an extension method inherits the same replay, lifetime, and
 * audience guarantees as the built-in `private_key_jwt` path, which calls it
 * too.
 *
 * @param params.namespace Scopes the replay tombstone to the method and client,
 *   e.g. `` `${method}:${clientId}` ``, so the same `jti` can recur across
 *   distinct methods or clients but never within one.
 * @param params.expectedAudience Deprecated. The endpoint URL it names is
 *   mapped to the audiences `assertionAudience` accepts at that endpoint: the
 *   issuer alone by default, or, with `"issuer-or-endpoint"`, that URL, the
 *   issuer, and at `/oauth2/par` the token endpoint URL.
 */
export async function consumeClientAssertion(
	ctx: GenericEndpointContext,
	opts: OAuthOptions<Scope[]>,
	params: {
		namespace: string;
		payload: { aud?: unknown; exp?: unknown; iat?: unknown; jti?: unknown };
	} & ClientAssertionAudienceParams,
): Promise<void> {
	const { namespace, payload } = params;
	const hasAccepted = params.acceptedAudiences !== undefined;
	const hasExpected = params.expectedAudience !== undefined;
	if (hasAccepted === hasExpected) {
		throw new Error(
			"consumeClientAssertion requires exactly one of acceptedAudiences or expectedAudience",
		);
	}
	await consumeAssertion(ctx, opts, {
		namespace,
		payload,
		// The deprecated endpoint URL maps to what that endpoint accepts, so a
		// strategy written against it follows `assertionAudience` too.
		acceptedAudiences:
			params.acceptedAudiences ??
			getClientAssertionAudiences(ctx, opts, params.expectedAudience),
		soleAudience: requiresSoleAudience(opts),
	});
}

/**
 * The `invalid_client` description for an assertion whose `aud` is not
 * accepted. When only the issuer is accepted, it names the issuer, so the
 * client knows what to sign for (RFC 10070 §4).
 */
function audienceErrorDescription(
	ctx: GenericEndpointContext,
	opts: OAuthOptions<Scope[]>,
	acceptedAudiences: string[],
): string {
	const issuer = getIssuer(ctx, opts);
	return acceptedAudiences.length === 1 && acceptedAudiences[0] === issuer
		? `client assertion aud must be the issuer ${issuer}`
		: "client assertion aud is not an accepted audience";
}

/**
 * Whether an assertion's `aud` is accepted. With `soleAudience`, every value
 * must be accepted (RFC 10070 §4); otherwise one accepted value is enough.
 */
function isAudienceAccepted(
	aud: unknown,
	acceptedAudiences: string[],
	soleAudience: boolean,
): boolean {
	const audiences: unknown[] = Array.isArray(aud)
		? aud
		: aud != null
			? [aud]
			: [];
	const isAccepted = (value: unknown) =>
		typeof value === "string" && acceptedAudiences.includes(value);
	return soleAudience
		? audiences.length > 0 && audiences.every(isAccepted)
		: audiences.some(isAccepted);
}

async function consumeAssertion(
	ctx: GenericEndpointContext,
	opts: OAuthOptions<Scope[]>,
	params: {
		namespace: string;
		payload: { aud?: unknown; exp?: unknown; iat?: unknown; jti?: unknown };
		acceptedAudiences: string[];
		soleAudience: boolean;
	},
): Promise<void> {
	const { namespace, payload, acceptedAudiences } = params;
	if (
		!isAudienceAccepted(payload.aud, acceptedAudiences, params.soleAudience)
	) {
		throw new APIError("BAD_REQUEST", {
			error_description: audienceErrorDescription(ctx, opts, acceptedAudiences),
			error: "invalid_client",
		});
	}

	const maxLifetime = opts.assertionMaxLifetime ?? 300;
	const clockTolerance = getAssertionClockTolerance(opts);
	const now = Math.floor(Date.now() / 1000);
	if (typeof payload.exp !== "number") {
		throw new APIError("BAD_REQUEST", {
			error_description: "client assertion must include exp claim",
			error: "invalid_client",
		});
	}
	// An extension strategy relies on this; the built-in path has jose reject
	// expiry before this runs.
	if (payload.exp <= now - clockTolerance) {
		throw new APIError("BAD_REQUEST", {
			error_description: "client assertion has expired",
			error: "invalid_client",
		});
	}
	// Cap the window so exp cannot outlive the jti tombstone.
	if (payload.exp - now > maxLifetime + clockTolerance) {
		throw new APIError("BAD_REQUEST", {
			error_description: `client assertion exp is too far in the future (max ${maxLifetime}s)`,
			error: "invalid_client",
		});
	}
	if (
		typeof payload.iat === "number" &&
		now - payload.iat > maxLifetime + clockTolerance
	) {
		throw new APIError("BAD_REQUEST", {
			error_description: `client assertion iat is too far in the past (max ${maxLifetime}s)`,
			error: "invalid_client",
		});
	}

	if (typeof payload.jti !== "string" || payload.jti.length === 0) {
		throw new APIError("BAD_REQUEST", {
			error_description: "client assertion must include jti claim",
			error: "invalid_client",
		});
	}

	// Consume the jti with a single insert keyed by a digest of the namespaced
	// identifier, encoded so the configured id strategy keeps it. The primary key is the atomic gate on every adapter (SQL
	// primary key, MongoDB `_id`), so concurrent requests across workers cannot
	// both pass. A duplicate-key failure means the jti was already used (replay);
	// any other failure is surfaced unchanged.
	const jtiDigest = await createHash("SHA-256").digest(
		new TextEncoder().encode(`${namespace}:${payload.jti}`),
	);
	const jtiId = encodeDeterministicId(
		new Uint8Array(jtiDigest).slice(0, 24),
		ctx.context.options,
		{ adapter: ctx.context.adapter, model: "oauthClientAssertion" },
	);
	try {
		await ctx.context.adapter.create({
			model: "oauthClientAssertion",
			data: {
				id: jtiId,
				expiresAt: new Date((payload.exp + clockTolerance) * 1000),
			},
			forceAllowId: true,
		});
	} catch (createErr) {
		let alreadyUsed = false;
		try {
			alreadyUsed = Boolean(
				await ctx.context.adapter.findOne({
					model: "oauthClientAssertion",
					where: [{ field: "id", value: jtiId }],
				}),
			);
		} catch {
			// Lookup failed, so a replay cannot be confirmed; surface the insert error.
		}
		if (alreadyUsed) {
			throw new APIError("BAD_REQUEST", {
				error_description: "client assertion jti has already been used",
				error: "invalid_client",
			});
		}
		throw createErr;
	}
}

/**
 * Verifies a client assertion JWT for `private_key_jwt` authentication.
 *
 * Validates: signature, iss=client_id, sub=client_id, aud against
 * {@link getClientAssertionAudiences} for `endpoint`, exp, assertion max
 * lifetime, jti uniqueness (replay prevention).
 *
 * Returns the client record the signature was checked against, so a caller that
 * mutates the client can guard its write on exactly that snapshot.
 *
 * `endpoint` is the URL of the endpoint serving the assertion, and defaults to
 * the token endpoint. `endpointAudienceOnly` is passed to
 * {@link getClientAssertionAudiences}, and an `aud` list then only has to
 * include `endpoint`.
 *
 * `assertClient` runs on the looked-up client before any key is fetched or the
 * jti is consumed, so a caller can refuse a client it does not serve without
 * spending the assertion or reaching out to a `jwks_uri`.
 */
export async function verifyClientAssertion(
	ctx: GenericEndpointContext,
	opts: OAuthOptions<Scope[]>,
	clientAssertion: string,
	clientAssertionType: string,
	clientIdHint?: string,
	endpoint?: string,
	options?: {
		endpointAudienceOnly?: boolean;
		assertClient?: (client: SchemaClient<Scope[]>) => void;
	},
): Promise<{ clientId: string; client: SchemaClient<Scope[]> }> {
	if (clientAssertionType !== CLIENT_ASSERTION_TYPE) {
		throw new APIError("BAD_REQUEST", {
			error_description: "unsupported client_assertion_type",
			error: "invalid_client",
		});
	}

	// Check algorithm from header before full verification
	let header: Awaited<ReturnType<typeof decodeProtectedHeader>>;
	try {
		header = decodeProtectedHeader(clientAssertion);
	} catch {
		throw new APIError("BAD_REQUEST", {
			error_description: "malformed client assertion: invalid JWT header",
			error: "invalid_client",
		});
	}
	if (!header.alg || !ALGORITHMS_LIST.includes(header.alg)) {
		throw new APIError("BAD_REQUEST", {
			error_description: `unsupported assertion signing algorithm: ${header.alg}`,
			error: "invalid_client",
		});
	}

	// Extract client_id from unverified payload (needed to look up JWKS)
	let unverified: ReturnType<typeof decodeJwt>;
	try {
		unverified = decodeJwt(clientAssertion);
	} catch {
		throw new APIError("BAD_REQUEST", {
			error_description: "malformed client assertion: invalid JWT payload",
			error: "invalid_client",
		});
	}
	const clientId = (unverified.sub as string) ?? (unverified.iss as string);
	if (!clientId) {
		throw new APIError("BAD_REQUEST", {
			error_description:
				"client assertion must contain sub or iss claim identifying the client",
			error: "invalid_client",
		});
	}

	// The hint is the body client_id, or the client the caller expects.
	if (clientIdHint && clientIdHint !== clientId) {
		throw new APIError("BAD_REQUEST", {
			error_description: "client_id does not match assertion sub/iss",
			error: "invalid_client",
		});
	}

	// Look up client and enforce auth method
	const client = await getClient(ctx, opts, clientId);
	if (!client) {
		throw new APIError("BAD_REQUEST", {
			error_description: "client not found",
			error: "invalid_client",
		});
	}
	if (client.disabled) {
		throw new APIError("BAD_REQUEST", {
			error_description: "client is disabled",
			error: "invalid_client",
		});
	}
	if (client.tokenEndpointAuthMethod !== "private_key_jwt") {
		throw new APIError("BAD_REQUEST", {
			error_description:
				"client is not registered for private_key_jwt authentication",
			error: "invalid_client",
		});
	}
	options?.assertClient?.(client);

	// Fetch JWKS and verify signature + claims
	const { getKey, isColdOrExpiredFetchError } = createClientJwksResolver(
		ctx,
		opts,
		client,
	);
	const acceptedAudiences = getClientAssertionAudiences(ctx, opts, endpoint, {
		endpointAudienceOnly: options?.endpointAudienceOnly,
	});
	const verifyOpts = {
		issuer: clientId,
		subject: clientId,
		audience: acceptedAudiences,
		algorithms: ALGORITHMS_LIST,
		clockTolerance: getAssertionClockTolerance(opts),
	};

	// NOTE: We do NOT use jose's maxTokenAge option because it bounds (now - iat),
	// not (exp - now). Instead we explicitly check the assertion's remaining validity
	// window below; this correctly caps how far into the future exp can be set,
	// and ensures the JTI tombstone always outlives the assertion.
	let payload: Awaited<ReturnType<typeof jwtVerify>>["payload"];
	try {
		({ payload } = await jwtVerify(clientAssertion, getKey, verifyOpts));
	} catch (verifyErr) {
		if (isAPIError(verifyErr)) {
			throw verifyErr;
		}
		if (isColdOrExpiredFetchError(verifyErr)) {
			throw createClientJwksFetchError();
		}
		if (
			getErrorCode(verifyErr) === joseErrors.JWTClaimValidationFailed.code &&
			(verifyErr as { claim?: unknown }).claim === "aud"
		) {
			throw new APIError(
				"UNAUTHORIZED",
				{
					error_description: audienceErrorDescription(
						ctx,
						opts,
						acceptedAudiences,
					),
					error: "invalid_client",
				},
				challengeHeaders(BASIC_CHALLENGE),
			);
		}
		throw new APIError(
			"UNAUTHORIZED",
			{
				error_description: "client assertion signature verification failed",
				error: "invalid_client",
			},
			challengeHeaders(BASIC_CHALLENGE),
		);
	}

	// jose only requires one `aud` value to match. The sole-audience rule of
	// RFC 10070 §4 is checked here so its failure carries the same challenge.
	const soleAudience =
		!options?.endpointAudienceOnly && requiresSoleAudience(opts);
	if (!isAudienceAccepted(payload.aud, acceptedAudiences, soleAudience)) {
		throw new APIError(
			"UNAUTHORIZED",
			{
				error_description: audienceErrorDescription(
					ctx,
					opts,
					acceptedAudiences,
				),
				error: "invalid_client",
			},
			challengeHeaders(BASIC_CHALLENGE),
		);
	}

	// Lifetime and jti single-use replay protection, shared with extension
	// client-auth methods through `consumeClientAssertion` so both paths
	// enforce RFC 7523 §3 identically.
	await consumeAssertion(ctx, opts, {
		namespace: `private_key_jwt:${clientId}`,
		payload,
		acceptedAudiences,
		soleAudience,
	});

	return { clientId, client };
}
