/**
 * Shared caller-owned remote JWKS fetcher and cache for Better Auth.
 *
 * `remoteJwks` refreshes on TTL expiry and unknown `kid` (subject to a pre-I/O
 * cooldown) without sharing in-flight promises across requests. Refetching on a
 * failed signature for a known `kid` is per caller: callers that want a single
 * signature-failure reload use {@link verifyJwtWithRefresh} (for example ID
 * tokens and access tokens), while callers that intentionally reject a bad
 * signature for a known `kid` without refetching (such as OAuth client
 * assertions) pass `remoteJwks` directly to `jwtVerify`.
 */
import type {
	FlattenedJWSInput,
	JSONWebKeySet,
	JWSHeaderParameters,
	JWTPayload,
	JWTVerifyGetKey,
	JWTVerifyOptions,
	JWTVerifyResult,
} from "jose";
import { createLocalJWKSet, errors as joseErrors, jwtVerify } from "jose";
import { BetterAuthError } from "../error";
import { readBoundedResponseBody } from "./read-bounded-body";

/** Default cache lifetime for a fetched JWKS (5 minutes). */
export const DEFAULT_JWKS_TTL_MS = 5 * 60 * 1000;

/** Default minimum spacing between refetches of a cached JWKS (30 seconds). */
export const DEFAULT_JWKS_COOLDOWN_MS = 30 * 1000;

/** Default deadline covering the HTTP request and response body read (5 seconds). */
export const DEFAULT_JWKS_TIMEOUT_MS = 5 * 1000;

/** Default maximum number of cached JWKS entries per cache instance. */
export const DEFAULT_JWKS_CACHE_MAX_ENTRIES = 100;

/** Maximum allowed response body size for a remote JWKS fetch (64 KiB). */
export const MAX_JWKS_RESPONSE_BYTES = 64 * 1024;

const JSON_CONTENT_TYPE = /^application\/(?:[-\w.]+\+)?json\s*(?:;|$)/i;

interface JwksCacheEntry {
	jwks: JSONWebKeySet;
	getKey: ReturnType<typeof createLocalJWKSet>;
	fetchedAt: number;
	attemptedAt: number;
	sequence: number;
	lastError?: unknown;
	terminalSequence?: number;
}

interface JwksCacheState {
	entries: Map<string, JwksCacheEntry>;
	maxEntries: number;
	nextSequence: number;
	/**
	 * Highest sequence or terminal-failure sequence among entries evicted or
	 * cleared from `entries`. Any fetch with `sequence <= evictedThroughSequence`
	 * cannot populate an empty slot; under heavy LRU churn this may skip caching
	 * an unrelated fetch that started before an eviction, and the next request
	 * refetches under normal cooldowns.
	 */
	evictedThroughSequence: number;
	onEvict?: (cacheKey: string) => void;
}

export interface CreateJwksCacheOptions {
	/** Maximum number of distinct key-set entries retained in LRU order. Defaults to 100. */
	maxEntries?: number;
	/** Optional callback invoked when an entry is evicted due to capacity. */
	onEvict?: (cacheKey: string) => void;
}

export interface JwksCache {
	readonly size: number;
	clear(): void;
}

export interface RemoteJwksStaleIfError {
	/**
	 * Maximum age of a cached key set (ms, measured from the start of the fetch
	 * that produced it) that may still be used when refreshing fails.
	 */
	maxAgeMs: number;
	/**
	 * Optional caller classifier marking a fetch error as terminal so the entry
	 * latches `hasTerminalFailure` until a strictly newer fetch succeeds.
	 */
	isTerminalError?: (error: unknown) => boolean;
	/**
	 * Optional caller predicate deciding whether a refresh error allows
	 * falling back to the expired cached key set. Defaults to `true`.
	 */
	canFallback?: (context: {
		cacheKey: string;
		error: unknown;
		ageMs: number;
		fromCooldown: boolean;
		hasTerminalFailure: boolean;
	}) => boolean;
	/** Optional hook called when a stale cached key set is served. */
	onStale?: (context: { error: unknown; ageMs: number }) => void;
	/**
	 * When true (default), serving a stale key set for a token whose `kid` is
	 * absent from the stale set throws the refresh failure instead of reporting
	 * a missing key, because the failed refresh could not confirm whether the
	 * key exists.
	 */
	requireKidMatch?: boolean;
}

export type RemoteJwksFetchReason = "cold" | "expired" | "miss" | "refresh";

export interface RemoteJwksFetchSuccessContext {
	cacheKey: string;
}

export interface RemoteJwksFetchErrorContext {
	cacheKey: string;
	error: unknown;
	reason: RemoteJwksFetchReason;
	/** True when a newer fetch has already published to the cache entry. */
	stale: boolean;
	/** True when a cache entry for this key is still retained in the LRU. */
	cached: boolean;
}

export type RemoteJwksFetch = (
	input: string,
	init?: RequestInit,
) => Promise<Response>;

export interface RemoteJwksOptions {
	url: string;
	fetch?: RemoteJwksFetch;
	authorize?: (url: string) => void | Promise<void>;
	headers?: HeadersInit;
	staleIfError?: RemoteJwksStaleIfError;
	cooldownMs?: number;
	ttlMs?: number;
	timeoutMs?: number;
	/** Optional caller scope partitioning the cache key for the same URL. */
	scope?: string;
	/** Optional validator applied to the parsed JSON body before caching. */
	validate?: (body: unknown) => JSONWebKeySet;
	onFetchSuccess?: (context: RemoteJwksFetchSuccessContext) => void;
	onFetchError?: (context: RemoteJwksFetchErrorContext) => void;
}

export type RemoteJwks = JWTVerifyGetKey & {
	/**
	 * Reloads the key set when the cache entry is outside its cooldown.
	 * Returns `true` when a fresh key set was fetched and `false` when skipped
	 * due to cooldown.
	 */
	refresh: () => Promise<boolean>;
};

export type JwksErrorMetadata =
	| { kind: "http-status"; status: number }
	| { kind: "redirect"; status: number; location: string | null }
	| { kind: "body-timeout" };

interface FetchDeadline {
	signal: AbortSignal;
	markHeadersReceived: () => void;
}

export interface CachedJwksOptions {
	cacheKey: string;
	load: (deadline: FetchDeadline) => Promise<JSONWebKeySet>;
	authorize?: () => void | Promise<void>;
	staleIfError?: RemoteJwksStaleIfError;
	cooldownMs?: number;
	ttlMs?: number;
	timeoutMs?: number;
	onFetchSuccess?: (context: RemoteJwksFetchSuccessContext) => void;
	onFetchError?: (context: RemoteJwksFetchErrorContext) => void;
}

interface JwksResolverInternal {
	createAttempt: () => JwksVerificationAttempt;
	resolveSet: (kid: string | undefined) => Promise<JSONWebKeySet>;
}

interface JwksVerificationAttempt {
	getKey: JWTVerifyGetKey;
	refresh: () => Promise<boolean>;
	hasNewerCachedSet: () => boolean;
	wasFetchedInAttempt: () => boolean;
	usedStale: () => boolean;
}

const cacheStates = new WeakMap<JwksCache, JwksCacheState>();
const resolverInternals = new WeakMap<RemoteJwks, JwksResolverInternal>();
const jwksErrorMetadata = new WeakMap<Error, JwksErrorMetadata>();

/** Returns transport metadata recorded on a remote JWKS error, if any. */
export function getJwksErrorMetadata(
	error: unknown,
): JwksErrorMetadata | undefined {
	return error instanceof Error ? jwksErrorMetadata.get(error) : undefined;
}

function getErrorCode(error: unknown): string | undefined {
	if (typeof error !== "object" || error === null) return undefined;
	const code = (error as { code?: unknown }).code;
	return typeof code === "string" ? code : undefined;
}

/**
 * Creates a bounded LRU cache for remote JWKS key sets owned by the caller
 * (an auth context, plugin `init` context, or resource client).
 */
export function createJwksCache(options?: CreateJwksCacheOptions): JwksCache {
	const maxEntries = options?.maxEntries ?? DEFAULT_JWKS_CACHE_MAX_ENTRIES;
	if (!Number.isSafeInteger(maxEntries) || maxEntries < 1) {
		throw new RangeError("maxEntries must be a positive integer");
	}
	const state: JwksCacheState = {
		entries: new Map(),
		maxEntries,
		nextSequence: 0,
		evictedThroughSequence: 0,
		onEvict: options?.onEvict,
	};
	const cache: JwksCache = {
		get size() {
			return state.entries.size;
		},
		clear() {
			state.entries.clear();
			state.evictedThroughSequence = state.nextSequence;
		},
	};
	cacheStates.set(cache, state);
	return cache;
}

function getCacheState(cache: JwksCache): JwksCacheState {
	const state = cacheStates.get(cache);
	if (!state) {
		throw new TypeError("Invalid JwksCache instance");
	}
	return state;
}

function readLruEntry(
	state: JwksCacheState,
	cacheKey: string,
): JwksCacheEntry | undefined {
	const entry = state.entries.get(cacheKey);
	if (!entry) return undefined;
	state.entries.delete(cacheKey);
	state.entries.set(cacheKey, entry);
	return entry;
}

function publishLruEntry(
	state: JwksCacheState,
	cacheKey: string,
	jwks: JSONWebKeySet,
	getKey: ReturnType<typeof createLocalJWKSet>,
	startedAt: number,
	sequence: number,
): { entry: JwksCacheEntry; published: boolean; evictedStale: boolean } {
	const current = state.entries.get(cacheKey);
	if (current && current.sequence > sequence) {
		return { entry: current, published: false, evictedStale: false };
	}
	if (!current && sequence <= state.evictedThroughSequence) {
		return {
			entry: {
				jwks,
				getKey,
				fetchedAt: startedAt,
				attemptedAt: startedAt,
				sequence,
			},
			published: false,
			evictedStale: true,
		};
	}
	const terminalSequence =
		current?.terminalSequence !== undefined &&
		current.terminalSequence > sequence
			? current.terminalSequence
			: undefined;
	state.entries.delete(cacheKey);
	const entry: JwksCacheEntry = {
		jwks,
		getKey,
		fetchedAt: startedAt,
		attemptedAt: Math.max(current?.attemptedAt ?? 0, startedAt),
		sequence,
		terminalSequence,
	};
	state.entries.set(cacheKey, entry);
	if (state.entries.size > state.maxEntries) {
		const oldestKey = state.entries.keys().next().value;
		if (oldestKey !== undefined) {
			const evicted = state.entries.get(oldestKey);
			if (evicted) {
				state.evictedThroughSequence = Math.max(
					state.evictedThroughSequence,
					evicted.sequence,
					evicted.terminalSequence ?? 0,
				);
			}
			state.entries.delete(oldestKey);
			state.onEvict?.(oldestKey);
		}
	}
	return { entry, published: true, evictedStale: false };
}

function isCoolingDown(
	entry: JwksCacheEntry,
	now: number,
	cooldownMs: number,
): boolean {
	return now - Math.max(entry.fetchedAt, entry.attemptedAt) < cooldownMs;
}

function hasKid(jwks: JSONWebKeySet, kid: string): boolean {
	return (
		Array.isArray(jwks.keys) &&
		jwks.keys.some(
			(jwk) => jwk !== null && typeof jwk === "object" && jwk.kid === kid,
		)
	);
}

/** @internal */
export function buildRemoteJwksCacheKey(
	url: string,
	scope: string | undefined,
	canonicalHeaders: [string, string][],
): string {
	let normalizedUrl = url;
	try {
		normalizedUrl = new URL(url).href;
	} catch {
		// Let authorize/fetch report malformed URLs with their own error.
	}
	if (scope === undefined && canonicalHeaders.length === 0) {
		return normalizedUrl;
	}
	return JSON.stringify([normalizedUrl, scope ?? "", canonicalHeaders]);
}

function isRedirectResponse(response: Response): boolean {
	return (
		response.type === "opaqueredirect" ||
		response.redirected ||
		(response.status >= 300 && response.status < 400)
	);
}

async function runWithDeadline<T>(
	timeoutMs: number,
	run: (context: {
		signal: AbortSignal;
		markHeadersReceived: () => void;
	}) => Promise<T>,
): Promise<T> {
	const controller = new AbortController();
	let headersReceived = false;
	let timedOut = false;
	let rejectTimeout!: (error: Error) => void;
	const timeoutPromise = new Promise<never>((_resolve, reject) => {
		rejectTimeout = reject;
	});
	const makeTimeoutError = (cause?: unknown) => {
		const error =
			cause !== undefined
				? new joseErrors.JWKSTimeout("JWKS fetch timed out", { cause })
				: new joseErrors.JWKSTimeout("JWKS fetch timed out");
		if (headersReceived) {
			jwksErrorMetadata.set(error, { kind: "body-timeout" });
		}
		return error;
	};
	// Schedule the abort and the fallback rejection as two consecutive macrotasks
	// at the same deadline: the microtask/nextTick checkpoint between them lets
	// transports that settle asynchronously on abort (including Node http/https)
	// win the race with their abort cause, while still bounding transports that
	// ignore `signal` at `timeoutMs`.
	const abortTimer = setTimeout(() => {
		timedOut = true;
		controller.abort();
	}, timeoutMs);
	const fallbackTimer = setTimeout(() => {
		rejectTimeout(makeTimeoutError());
	}, timeoutMs);

	const workPromise = run({
		signal: controller.signal,
		markHeadersReceived: () => {
			headersReceived = true;
		},
	}).catch((error) => {
		if (timedOut) {
			throw makeTimeoutError(error);
		}
		throw error;
	});
	workPromise.catch(() => {});

	try {
		return await Promise.race([workPromise, timeoutPromise]);
	} finally {
		clearTimeout(abortTimer);
		clearTimeout(fallbackTimer);
		controller.abort();
	}
}

/** @internal */
export async function fetchRemoteJwks(
	url: string,
	options: {
		fetch?: RemoteJwksFetch;
		headers?: Record<string, string>;
		validate?: (body: unknown) => JSONWebKeySet;
	},
	{ signal, markHeadersReceived }: FetchDeadline,
): Promise<JSONWebKeySet> {
	const fetchImpl = options.fetch ?? globalThis.fetch;
	const response = await fetchImpl(url, {
		headers: options.headers ?? { accept: "application/json" },
		// Not "error": Workers rejects it. Refusal is enforced below.
		redirect: "manual",
		signal,
	});

	if (isRedirectResponse(response)) {
		await response.body?.cancel().catch(() => {});
		const error = new BetterAuthError(
			`The JWKS endpoint "${url}" returned an HTTP redirect. Server-side OAuth fetches refuse redirects to prevent SSRF; configure the final endpoint URL.`,
		);
		jwksErrorMetadata.set(error, {
			kind: "redirect",
			status: response.status,
			location: response.headers.get("location"),
		});
		throw error;
	}

	if (response.status !== 200) {
		await response.body?.cancel().catch(() => {});
		const error = new Error(`JWKS fetch returned ${response.status}`);
		jwksErrorMetadata.set(error, {
			kind: "http-status",
			status: response.status,
		});
		throw error;
	}

	const contentType = response.headers.get("content-type");
	if (!contentType || !JSON_CONTENT_TYPE.test(contentType)) {
		await response.body?.cancel().catch(() => {});
		throw new joseErrors.JWKSInvalid(
			"JWKS response must use a JSON media type",
		);
	}

	markHeadersReceived();
	const body = await readBoundedResponseBody(response, {
		maxBytes: MAX_JWKS_RESPONSE_BYTES,
		signal,
		createLimitError: () =>
			new joseErrors.JWKSInvalid("JWKS response exceeds 64 KiB"),
		abortMessage: "JWKS response body read aborted",
	});

	let parsed: unknown;
	try {
		parsed = JSON.parse(body);
	} catch (cause) {
		throw new joseErrors.JWKSInvalid("JWKS response is not valid JSON", {
			cause,
		});
	}

	return options.validate
		? options.validate(parsed)
		: (parsed as JSONWebKeySet);
}

/**
 * Shared cache-backed JWKS resolver engine used by both {@link remoteJwks} and
 * in-process key sources in core token verification.
 *
 * @internal
 */
export function cachedJwks(
	cache: JwksCache,
	options: CachedJwksOptions,
): RemoteJwks {
	const state = getCacheState(cache);
	const ttlMs = options.ttlMs ?? DEFAULT_JWKS_TTL_MS;
	const cooldownMs = options.cooldownMs ?? DEFAULT_JWKS_COOLDOWN_MS;
	const timeoutMs = options.timeoutMs ?? DEFAULT_JWKS_TIMEOUT_MS;
	const staleIfError = options.staleIfError;
	const requireKidMatch = staleIfError?.requireKidMatch ?? true;

	const fetchAndPublish = async (
		entryForCooldown: JwksCacheEntry | undefined,
		reason: RemoteJwksFetchReason,
		allowEvictedRetry = true,
	): Promise<JwksCacheEntry> => {
		const startedAt = Date.now();
		const sequence = ++state.nextSequence;
		// Reserve cooldown before any I/O so concurrent requests and failed
		// fetches cannot multiply upstream calls.
		if (entryForCooldown) {
			entryForCooldown.attemptedAt = Math.max(
				entryForCooldown.attemptedAt,
				startedAt,
			);
		}
		let result: {
			entry: JwksCacheEntry;
			published: boolean;
			evictedStale: boolean;
		};
		try {
			const jwks = await runWithDeadline(timeoutMs, (deadline) =>
				options.load(deadline),
			);
			const getKey = createLocalJWKSet(jwks);
			result = publishLruEntry(
				state,
				options.cacheKey,
				jwks,
				getKey,
				startedAt,
				sequence,
			);
		} catch (error) {
			const current = state.entries.get(options.cacheKey);
			const stale = current
				? current.sequence > sequence
				: sequence <= state.evictedThroughSequence;
			if (current && !stale) {
				current.lastError = error;
				if (staleIfError?.isTerminalError?.(error)) {
					current.terminalSequence = Math.max(
						current.terminalSequence ?? 0,
						sequence,
					);
				}
			}
			options.onFetchError?.({
				cacheKey: options.cacheKey,
				error,
				reason,
				stale,
				cached: current !== undefined,
			});
			throw error;
		}
		if (result.evictedStale && allowEvictedRetry) {
			// Retry once with a fresh sequence outside this call's catch block so
			// pending verifications do not trust evicted pre-rotation keys and any
			// retry error is reported only by the retry itself.
			return fetchAndPublish(undefined, reason, false);
		}
		if (result.published) {
			options.onFetchSuccess?.({ cacheKey: options.cacheKey });
		}
		return result.entry;
	};

	const canServeStale = (
		entry: JwksCacheEntry,
		now: number,
		error: unknown,
		fromCooldown: boolean,
	): boolean => {
		if (!staleIfError) return false;
		const ageMs = now - entry.fetchedAt;
		if (ageMs > staleIfError.maxAgeMs) return false;
		if (staleIfError.canFallback) {
			return staleIfError.canFallback({
				cacheKey: options.cacheKey,
				error,
				ageMs,
				fromCooldown,
				hasTerminalFailure: entry.terminalSequence !== undefined,
			});
		}
		return true;
	};

	const createAttempt = (): JwksVerificationAttempt => {
		let fetchedInAttempt = false;
		let loadedEntry: JwksCacheEntry | undefined;
		let usedSequence: number | undefined;
		let usedStaleFlag = false;

		const selectKey = async (
			entry: JwksCacheEntry,
			protectedHeader: JWSHeaderParameters,
			token: FlattenedJWSInput,
			isStale: boolean,
		) => {
			usedSequence = entry.sequence;
			usedStaleFlag = isStale;
			return entry.getKey(protectedHeader, token);
		};

		const tryStaleFallback = (
			entry: JwksCacheEntry,
			now: number,
			error: unknown,
			fromCooldown: boolean,
			protectedHeader: JWSHeaderParameters,
			token: FlattenedJWSInput,
		) => {
			if (!canServeStale(entry, now, error, fromCooldown)) return undefined;
			if (
				requireKidMatch &&
				protectedHeader.kid &&
				!hasKid(entry.jwks, protectedHeader.kid)
			) {
				throw error;
			}
			staleIfError?.onStale?.({ error, ageMs: now - entry.fetchedAt });
			return selectKey(entry, protectedHeader, token, true);
		};

		const getKey: JWTVerifyGetKey = async (protectedHeader, token) => {
			await options.authorize?.();

			const now = Date.now();
			const existing = readLruEntry(state, options.cacheKey);

			// At most one fetch per verification attempt: a retry reuses a newer
			// cached entry or the entry this attempt already loaded, even if it was
			// evicted from the LRU before the retry ran.
			if (fetchedInAttempt) {
				const candidate =
					existing && (!loadedEntry || existing.sequence > loadedEntry.sequence)
						? existing
						: loadedEntry;
				if (!candidate) {
					throw new joseErrors.JWKSNoMatchingKey();
				}
				return selectKey(candidate, protectedHeader, token, false);
			}

			// 1. Cold cache: no usable keys -> fetch per request (no negative cache).
			if (!existing) {
				fetchedInAttempt = true;
				loadedEntry = await fetchAndPublish(undefined, "cold");
				return selectKey(loadedEntry, protectedHeader, token, false);
			}

			// 2. Fresh cache hit.
			if (now - existing.fetchedAt < ttlMs) {
				try {
					return await selectKey(existing, protectedHeader, token, false);
				} catch (error) {
					if (getErrorCode(error) !== joseErrors.JWKSNoMatchingKey.code) {
						throw error;
					}
					const latest = readLruEntry(state, options.cacheKey);
					if (latest && latest.sequence > existing.sequence) {
						return selectKey(latest, protectedHeader, token, false);
					}
					if (isCoolingDown(existing, Date.now(), cooldownMs)) {
						throw error;
					}
					fetchedInAttempt = true;
					loadedEntry = await fetchAndPublish(existing, "miss");
					return selectKey(loadedEntry, protectedHeader, token, false);
				}
			}

			// 3. Expired cache entry.
			// Never serve expired keys before a refresh has actually failed: an
			// in-flight refresh reserves `attemptedAt` before I/O, and may be
			// fetching a key set that revoked the cached key.
			if (
				existing.lastError !== undefined &&
				isCoolingDown(existing, now, cooldownMs)
			) {
				const stale = tryStaleFallback(
					existing,
					now,
					existing.lastError,
					true,
					protectedHeader,
					token,
				);
				if (stale !== undefined) return stale;
			}

			// Expired and either staleIfError is off, cooldown passed, or stale not allowed.
			fetchedInAttempt = true;
			try {
				loadedEntry = await fetchAndPublish(existing, "expired");
				return selectKey(loadedEntry, protectedHeader, token, false);
			} catch (error) {
				const failedAt = Date.now();
				const current = readLruEntry(state, options.cacheKey);
				if (current && failedAt - current.fetchedAt < ttlMs) {
					// A concurrent newer fetch landed a fresh key set while ours failed.
					return selectKey(current, protectedHeader, token, false);
				}
				if (current) {
					const stale = tryStaleFallback(
						current,
						failedAt,
						error,
						false,
						protectedHeader,
						token,
					);
					if (stale !== undefined) return stale;
				}
				throw error;
			}
		};

		const refresh = async (): Promise<boolean> => {
			await options.authorize?.();
			const existing = readLruEntry(state, options.cacheKey);
			if (existing && isCoolingDown(existing, Date.now(), cooldownMs)) {
				return false;
			}
			fetchedInAttempt = true;
			loadedEntry = await fetchAndPublish(existing, "refresh");
			return true;
		};

		return {
			getKey,
			refresh,
			hasNewerCachedSet: () => {
				if (usedSequence === undefined) return false;
				const current = state.entries.get(options.cacheKey);
				return current !== undefined && current.sequence > usedSequence;
			},
			wasFetchedInAttempt: () => fetchedInAttempt,
			usedStale: () => usedStaleFlag,
		};
	};

	const resolveSet = async (
		kid: string | undefined,
	): Promise<JSONWebKeySet> => {
		await options.authorize?.();
		const now = Date.now();
		const existing = readLruEntry(state, options.cacheKey);
		if (existing && now - existing.fetchedAt < ttlMs) {
			if (!kid || hasKid(existing.jwks, kid)) {
				return existing.jwks;
			}
			if (isCoolingDown(existing, now, cooldownMs)) {
				return existing.jwks;
			}
			const refreshed = await fetchAndPublish(existing, "miss");
			return refreshed.jwks;
		}
		const loaded = await fetchAndPublish(
			existing,
			existing ? "expired" : "cold",
		);
		return loaded.jwks;
	};

	const resolver = ((protectedHeader, token) =>
		createAttempt().getKey(protectedHeader, token)) as RemoteJwks;

	resolver.refresh = () => createAttempt().refresh();

	resolverInternals.set(resolver, { createAttempt, resolveSet });
	return resolver;
}

/**
 * Returns a jose `JWTVerifyGetKey` backed by a caller-owned bounded LRU cache
 * and a hardened remote JWKS transport (redirect refusal, 200 + JSON media
 * type enforcement, 64 KiB streaming body cap, 5 s deadline covering the body
 * read, pre-I/O cooldown reservation, and fetch-start sequence ordering).
 *
 * By itself, `remoteJwks` refreshes on unknown `kid` and TTL expiry; callers
 * that also want a single reload on signature verification failure should
 * verify through {@link verifyJwtWithRefresh}.
 */
export function remoteJwks(
	cache: JwksCache,
	options: RemoteJwksOptions,
): RemoteJwks {
	const timeoutMs = options.timeoutMs ?? DEFAULT_JWKS_TIMEOUT_MS;
	const headers = new Headers(options.headers);
	// Fetch `Headers` iteration yields lowercased, sorted `[name, value]` pairs.
	const canonicalHeaders = options.headers ? [...headers] : [];
	if (!headers.has("accept")) {
		headers.set("accept", "application/json");
	}
	const requestHeaders = Object.fromEntries(headers);
	const cacheKey = buildRemoteJwksCacheKey(
		options.url,
		options.scope,
		canonicalHeaders,
	);

	return cachedJwks(cache, {
		cacheKey,
		authorize: options.authorize
			? () => options.authorize!(options.url)
			: undefined,
		load: (deadline) =>
			fetchRemoteJwks(
				options.url,
				{
					fetch: options.fetch,
					headers: requestHeaders,
					validate: options.validate,
				},
				deadline,
			),
		staleIfError: options.staleIfError,
		cooldownMs: options.cooldownMs,
		ttlMs: options.ttlMs,
		timeoutMs,
		onFetchSuccess: options.onFetchSuccess,
		onFetchError: options.onFetchError,
	});
}

/**
 * Resolves the `JSONWebKeySet` for a token `kid` using the resolver's cache
 * and cooldown rules (without stale-if-error fallback).
 *
 * @internal
 */
export async function resolveJwksSet(
	resolver: RemoteJwks,
	kid: string | undefined,
): Promise<JSONWebKeySet> {
	const internal = resolverInternals.get(resolver);
	if (!internal) {
		throw new TypeError("Invalid RemoteJwks resolver");
	}
	return internal.resolveSet(kid);
}

async function verifyJwtOnce<PayloadType = JWTPayload>(
	token: string,
	getKey: JWTVerifyGetKey,
	options?: JWTVerifyOptions,
): Promise<JWTVerifyResult<PayloadType>> {
	try {
		return await jwtVerify<PayloadType>(token, getKey, options);
	} catch (error) {
		if (
			getErrorCode(error) !== joseErrors.JWKSMultipleMatchingKeys.code ||
			!(Symbol.asyncIterator in (error as object))
		) {
			throw error;
		}
		let lastSignatureError: unknown;
		for await (const key of error as AsyncIterable<
			Parameters<typeof jwtVerify>[1]
		>) {
			try {
				return await jwtVerify<PayloadType>(token, key, options);
			} catch (candidateError) {
				if (
					getErrorCode(candidateError) ===
					joseErrors.JWSSignatureVerificationFailed.code
				) {
					lastSignatureError = candidateError;
					continue;
				}
				throw candidateError;
			}
		}
		throw lastSignatureError ?? error;
	}
}

/**
 * Verifies a JWT against `jwks`, falling back to candidate iteration when
 * multiple keys match (e.g. a token without `kid`), and retries once through
 * `refresh()` when signature verification fails
 * (`ERR_JWS_SIGNATURE_VERIFICATION_FAILED`, matched by `.code` rather than
 * `instanceof`).
 *
 * @internal
 */
export async function verifyJwtWithRefresh<PayloadType = JWTPayload>(
	token: string,
	jwks: JWTVerifyGetKey,
	options?: JWTVerifyOptions,
): Promise<JWTVerifyResult<PayloadType>> {
	const internal = resolverInternals.get(jwks as RemoteJwks);
	if (!internal) {
		return verifyJwtOnce<PayloadType>(token, jwks, options);
	}

	const attempt = internal.createAttempt();
	try {
		return await verifyJwtOnce<PayloadType>(token, attempt.getKey, options);
	} catch (error) {
		if (
			getErrorCode(error) !== joseErrors.JWSSignatureVerificationFailed.code
		) {
			throw error;
		}
		// If another request landed a newer key set while this verification
		// ran against an older one, retry once without an extra fetch.
		if (attempt.hasNewerCachedSet()) {
			return await verifyJwtOnce<PayloadType>(token, attempt.getKey, options);
		}
		if (attempt.wasFetchedInAttempt()) {
			throw error;
		}
		let refreshed: boolean;
		try {
			refreshed = await attempt.refresh();
		} catch (refreshError) {
			if (attempt.usedStale()) {
				throw error;
			}
			throw refreshError;
		}
		if (!refreshed) {
			throw error;
		}
		return await verifyJwtOnce<PayloadType>(token, attempt.getKey, options);
	}
}
