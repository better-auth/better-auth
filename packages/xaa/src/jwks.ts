import {
	classifyHost,
	isPublicRoutableHost,
} from "@better-auth/core/utils/host";
import type { JSONWebKeySet } from "jose";
import type { XaaFetch } from "./types";

const CACHE_TTL_MS = 5 * 60 * 1000;
const CACHE_MAX_ENTRIES = 256;
const FORCE_REFRESH_COOLDOWN_MS = 30_000;
const FETCH_TIMEOUT_MS = 5_000;
const MAX_RESPONSE_BYTES = 64 * 1024;
const JSON_CONTENT_TYPE = /^application\/(?:[-\w.]+\+)?json\s*(?:;|$)/i;

interface CacheEntry<T> {
	value: T;
	expiresAt: number;
}

export interface RemoteJwksResolver {
	getJwks: (
		issuer: string,
		jwksUri?: string,
		options?: { forceRefresh?: boolean },
	) => Promise<JSONWebKeySet | null>;
}

/**
 * Builds the RFC 8414 §3 OAuth Authorization Server Metadata URL and OIDC
 * Discovery §4 fallback URL for a given issuer identifier.
 */
export function buildIssuerMetadataUrls(issuer: string): string[] {
	const parsed = new URL(issuer);
	const normalizedPath = parsed.pathname.replace(/\/+$/, "");
	const origin = parsed.origin;
	if (!normalizedPath || normalizedPath === "/") {
		return [
			`${origin}/.well-known/oauth-authorization-server`,
			`${origin}/.well-known/openid-configuration`,
		];
	}
	return [
		`${origin}/.well-known/oauth-authorization-server${normalizedPath}`,
		`${origin}${normalizedPath}/.well-known/openid-configuration`,
		`${origin}/.well-known/openid-configuration${normalizedPath}`,
	];
}

function assertSafeFetchUrl(rawUrl: string, allowPrivateNetwork: boolean): URL {
	let parsed: URL;
	try {
		parsed = new URL(rawUrl);
	} catch {
		throw new Error(`Invalid URL: ${rawUrl}`);
	}
	if (
		parsed.protocol !== "https:" &&
		!(allowPrivateNetwork && parsed.protocol === "http:")
	) {
		throw new Error(`Disallowed URL scheme for XAA fetch: ${parsed.protocol}`);
	}
	if (!allowPrivateNetwork && !isPublicRoutableHost(parsed.hostname)) {
		throw new Error(`Refusing to fetch non-public host: ${parsed.hostname}`);
	}
	return parsed;
}

async function assertHostResolvesPublic(
	hostname: string,
	allowPrivateNetwork: boolean,
): Promise<void> {
	if (allowPrivateNetwork) return;
	if (classifyHost(hostname).literal !== "fqdn") return;

	let dns: typeof import("node:dns/promises");
	try {
		dns = await import("node:dns/promises");
	} catch {
		// Runtime without node:dns — rely on the synchronous host check.
		return;
	}

	let resolved: Array<{ address: string }>;
	try {
		resolved = await dns.lookup(hostname, { all: true });
	} catch {
		// Resolution failure: let the actual fetch surface the network error (or
		// allow custom mock fetch implementations in tests).
		return;
	}

	for (const { address } of resolved) {
		if (!isPublicRoutableHost(address)) {
			throw new Error(
				`Refusing to fetch host resolving to non-public address: ${hostname} -> ${address}`,
			);
		}
	}
}

async function readBoundedText(
	response: Response,
	maxBytes: number,
): Promise<string | null> {
	const contentLength = response.headers.get("content-length");
	if (contentLength !== null) {
		const declaredBytes = Number(contentLength);
		if (Number.isFinite(declaredBytes) && declaredBytes > maxBytes) {
			await response.body?.cancel().catch(() => {});
			return null;
		}
	}
	if (!response.body) {
		const buffer = await response.arrayBuffer();
		if (buffer.byteLength > maxBytes) {
			return null;
		}
		return new TextDecoder().decode(buffer);
	}
	const reader = response.body.getReader();
	const chunks: Uint8Array[] = [];
	let totalBytes = 0;
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			totalBytes += value.byteLength;
			if (totalBytes > maxBytes) {
				await reader.cancel().catch(() => {});
				return null;
			}
			chunks.push(value);
		}
	} finally {
		reader.releaseLock();
	}
	const combined = new Uint8Array(totalBytes);
	let offset = 0;
	for (const chunk of chunks) {
		combined.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return new TextDecoder().decode(combined);
}

async function fetchBoundedJson(
	url: string,
	fetchImpl: XaaFetch,
	allowPrivateNetwork: boolean,
): Promise<unknown> {
	const parsed = assertSafeFetchUrl(url, allowPrivateNetwork);
	await assertHostResolvesPublic(parsed.hostname, allowPrivateNetwork);
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
	try {
		const response = await fetchImpl(url, {
			method: "GET",
			headers: { Accept: "application/json" },
			redirect: "error",
			signal: controller.signal,
		});
		if (!response.ok) {
			return null;
		}
		const contentType = response.headers.get("content-type") ?? "";
		if (contentType && !JSON_CONTENT_TYPE.test(contentType)) {
			return null;
		}
		const text = await readBoundedText(response, MAX_RESPONSE_BYTES);
		if (text === null) {
			return null;
		}
		return JSON.parse(text) as unknown;
	} catch {
		return null;
	} finally {
		clearTimeout(timer);
	}
}

function isValidJwks(value: unknown): value is JSONWebKeySet {
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		return false;
	}
	const keys = (value as { keys?: unknown }).keys;
	return Array.isArray(keys) && keys.length > 0;
}

function setBoundedCache<T>(
	map: Map<string, CacheEntry<T>>,
	key: string,
	value: T,
) {
	if (map.size >= CACHE_MAX_ENTRIES && !map.has(key)) {
		const oldestKey = map.keys().next().value;
		if (oldestKey !== undefined) {
			map.delete(oldestKey);
		}
	}
	map.set(key, { value, expiresAt: Date.now() + CACHE_TTL_MS });
}

function setBoundedMapValue<T>(map: Map<string, T>, key: string, value: T) {
	if (map.size >= CACHE_MAX_ENTRIES && !map.has(key)) {
		const oldestKey = map.keys().next().value;
		if (oldestKey !== undefined) {
			map.delete(oldestKey);
		}
	}
	map.set(key, value);
}

/**
 * Creates a bounded, SSRF-guarded remote JWKS resolver for trusted XAA IdP
 * issuers. Discovers `jwks_uri` via RFC 8414 with OIDC Discovery fallback
 * (§7.1) and strictly validates `metadata.issuer === expectedIssuer` (§9.5).
 */
export function createRemoteJwksResolver(options?: {
	fetch?: XaaFetch | undefined;
	allowPrivateNetwork?: boolean | undefined;
	forceRefreshCooldownMs?: number | undefined;
}): RemoteJwksResolver {
	const fetchImpl = options?.fetch ?? globalThis.fetch;
	const allowPrivateNetwork = options?.allowPrivateNetwork ?? false;
	const forceRefreshCooldownMs =
		options?.forceRefreshCooldownMs ?? FORCE_REFRESH_COOLDOWN_MS;
	const jwksUriCache = new Map<string, CacheEntry<string>>();
	const jwksCache = new Map<string, CacheEntry<JSONWebKeySet>>();
	const lastForceRefreshAt = new Map<string, number>();
	const pendingDiscover = new Map<string, Promise<string | null>>();
	const pendingJwks = new Map<string, Promise<JSONWebKeySet | null>>();

	async function discoverJwksUri(
		issuer: string,
		forceRefresh: boolean,
	): Promise<string | null> {
		if (!forceRefresh) {
			const cached = jwksUriCache.get(issuer);
			if (cached && cached.expiresAt > Date.now()) {
				return cached.value;
			}
		}
		const existing = pendingDiscover.get(issuer);
		if (existing !== undefined) {
			return existing;
		}
		const task = (async (): Promise<string | null> => {
			let urls: string[];
			try {
				urls = buildIssuerMetadataUrls(issuer);
			} catch {
				return null;
			}
			for (const url of urls) {
				const doc = await fetchBoundedJson(url, fetchImpl, allowPrivateNetwork);
				if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
					continue;
				}
				const record = doc as Record<string, unknown>;
				// §9.5 / RFC 8414 §3.3: metadata `issuer` MUST match the expected issuer exactly.
				if (record.issuer !== issuer) {
					continue;
				}
				if (typeof record.jwks_uri === "string" && record.jwks_uri.length > 0) {
					setBoundedCache(jwksUriCache, issuer, record.jwks_uri);
					return record.jwks_uri;
				}
			}
			return null;
		})().finally(() => {
			pendingDiscover.delete(issuer);
		});
		pendingDiscover.set(issuer, task);
		return task;
	}

	async function fetchJwksForUri(
		resolvedJwksUri: string,
		forceRefresh: boolean,
	): Promise<JSONWebKeySet | null> {
		if (!forceRefresh) {
			const cached = jwksCache.get(resolvedJwksUri);
			if (cached && cached.expiresAt > Date.now()) {
				return cached.value;
			}
		}
		const existing = pendingJwks.get(resolvedJwksUri);
		if (existing !== undefined) {
			return existing;
		}
		const task = (async (): Promise<JSONWebKeySet | null> => {
			const doc = await fetchBoundedJson(
				resolvedJwksUri,
				fetchImpl,
				allowPrivateNetwork,
			);
			if (!isValidJwks(doc)) {
				return null;
			}
			setBoundedCache(jwksCache, resolvedJwksUri, doc);
			return doc;
		})().finally(() => {
			pendingJwks.delete(resolvedJwksUri);
		});
		pendingJwks.set(resolvedJwksUri, task);
		return task;
	}

	return {
		async getJwks(issuer, explicitJwksUri, opts) {
			let forceRefresh = opts?.forceRefresh ?? false;
			if (forceRefresh) {
				const now = Date.now();
				const last = lastForceRefreshAt.get(issuer);
				if (last !== undefined && now - last < forceRefreshCooldownMs) {
					forceRefresh = false;
				} else {
					setBoundedMapValue(lastForceRefreshAt, issuer, now);
				}
			}
			const resolvedJwksUri =
				explicitJwksUri ?? (await discoverJwksUri(issuer, forceRefresh));
			if (!resolvedJwksUri) {
				return null;
			}
			return fetchJwksForUri(resolvedJwksUri, forceRefresh);
		},
	};
}
