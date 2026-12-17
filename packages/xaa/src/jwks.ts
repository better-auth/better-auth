import { isPublicRoutableHost } from "@better-auth/core/utils/host";
import type { JSONWebKeySet } from "jose";
import type { XaaFetch } from "./types";

const CACHE_TTL_MS = 5 * 60 * 1000;
const CACHE_MAX_ENTRIES = 256;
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

async function fetchBoundedJson(
	url: string,
	fetchImpl: XaaFetch,
	allowPrivateNetwork: boolean,
): Promise<unknown> {
	assertSafeFetchUrl(url, allowPrivateNetwork);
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
		const text = await response.text();
		if (new TextEncoder().encode(text).byteLength > MAX_RESPONSE_BYTES) {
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

/**
 * Creates a bounded, SSRF-guarded remote JWKS resolver for trusted XAA IdP
 * issuers. Discovers `jwks_uri` via RFC 8414 with OIDC Discovery fallback
 * (§7.1) and strictly validates `metadata.issuer === expectedIssuer` (§9.5).
 */
export function createRemoteJwksResolver(options?: {
	fetch?: XaaFetch | undefined;
	allowPrivateNetwork?: boolean | undefined;
}): RemoteJwksResolver {
	const fetchImpl = options?.fetch ?? globalThis.fetch;
	const allowPrivateNetwork = options?.allowPrivateNetwork ?? false;
	const jwksUriCache = new Map<string, CacheEntry<string>>();
	const jwksCache = new Map<string, CacheEntry<JSONWebKeySet>>();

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
	}

	return {
		async getJwks(issuer, explicitJwksUri, opts) {
			const forceRefresh = opts?.forceRefresh ?? false;
			const resolvedJwksUri =
				explicitJwksUri ?? (await discoverJwksUri(issuer, forceRefresh));
			if (!resolvedJwksUri) {
				return null;
			}
			if (!forceRefresh) {
				const cached = jwksCache.get(resolvedJwksUri);
				if (cached && cached.expiresAt > Date.now()) {
					return cached.value;
				}
			}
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
		},
	};
}
