import { getWebcryptoSubtle } from "@better-auth/utils";

const MAX_CACHED_KEYS = 64;

type HmacHash = "SHA-256";

/**
 * Resolved keys per SubtleCrypto instance, in least-recently-used order.
 * Holds promises so concurrent imports share one key.
 */
const keyCaches = new WeakMap<SubtleCrypto, Map<string, Promise<CryptoKey>>>();

const USAGES: KeyUsage[] = ["sign", "verify"];

function importKey(
	subtle: SubtleCrypto,
	secret: string | BufferSource,
	hash: HmacHash,
): Promise<CryptoKey> {
	return subtle.importKey(
		"raw",
		typeof secret === "string" ? new TextEncoder().encode(secret) : secret,
		{ name: "HMAC", hash },
		false,
		USAGES,
	);
}

/**
 * Import an HMAC key for signing and verifying.
 *
 * String secrets are cached, so repeated calls reuse one imported key. A
 * buffer secret can change after the call, so it is imported every time.
 *
 * @internal
 */
export async function getHmacKey(
	secret: string | BufferSource,
	hash: HmacHash = "SHA-256",
): Promise<CryptoKey> {
	const subtle = getWebcryptoSubtle();
	if (typeof secret !== "string") {
		return importKey(subtle, secret, hash);
	}
	let cache = keyCaches.get(subtle);
	if (!cache) {
		cache = new Map();
		keyCaches.set(subtle, cache);
	}
	const cacheKey = `${hash}:${USAGES.join(",")}:${secret}`;
	const cached = cache.get(cacheKey);
	if (cached) {
		cache.delete(cacheKey);
		cache.set(cacheKey, cached);
		return cached;
	}
	const pending = importKey(subtle, secret, hash);
	cache.set(cacheKey, pending);
	if (cache.size > MAX_CACHED_KEYS) {
		cache.delete(cache.keys().next().value!);
	}
	pending.catch(() => {
		if (cache.get(cacheKey) === pending) {
			cache.delete(cacheKey);
		}
	});
	return pending;
}
