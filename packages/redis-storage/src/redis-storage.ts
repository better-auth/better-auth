import type { SecondaryStorage } from "@better-auth/core/db";
import type Redis from "ioredis";

export interface RedisStorageConfig {
	/**
	 * Redis client instance from ioredis
	 */
	client: Redis;
	/**
	 * Optional key prefix for all keys stored in Redis
	 * @default "better-auth:"
	 */
	keyPrefix?: string | undefined;
}

/**
 * Creates a Redis secondary storage for Better Auth using ioredis.
 *
 * @example
 * ```ts
 * import { Redis } from "ioredis";
 * import { redisStorage } from "@better-auth/redis-storage";
 *
 * const redis = new Redis({
 *   host: "localhost",
 *   port: 6379,
 * });
 *
 * const auth = betterAuth({
 *   secondaryStorage: redisStorage({ client: redis }),
 * });
 * ```
 *
 * @param config - Configuration object containing the Redis client and optional key prefix
 * @returns SecondaryStorage implementation for Better Auth
 */
export function redisStorage(config: RedisStorageConfig) {
	const { client, keyPrefix = "better-auth:" } = config;
	let supportsGetDel = true;
	const getAndDeleteScript = `
local value = redis.call("GET", KEYS[1])
if value ~= false then
  redis.call("DEL", KEYS[1])
end
return value
`;
	// INCR then set EXPIRE only when the counter was just created (value == 1),
	// so the TTL window is fixed from first creation and never extended.
	const incrementScript = `
local value = redis.call("INCR", KEYS[1])
if value == 1 then
  redis.call("EXPIRE", KEYS[1], ARGV[1])
end
return value
`;
	// Compares and writes in one script so no other client can write between
	// the read and the write. ARGV: expects-value flag, expected, value, ttl.
	const compareAndSetScript = `
local current = redis.call("GET", KEYS[1])
if ARGV[1] == "1" then
  if current ~= ARGV[2] then return 0 end
elseif current then
  return 0
end
if ARGV[4] then
  redis.call("SET", KEYS[1], ARGV[3], "EX", ARGV[4])
else
  redis.call("SET", KEYS[1], ARGV[3])
end
return 1
`;

	const prefixKey = (key: string): string => {
		return `${keyPrefix}${key}`;
	};
	// A positive TTL rounds up to whole seconds so a value never expires early.
	// A missing or non-positive TTL stores the value without an expiry.
	const expirySeconds = (ttl: number | undefined) => {
		if (ttl === undefined) return undefined;
		if (!Number.isFinite(ttl)) {
			throw new TypeError("Redis storage ttl must be a finite number");
		}
		return ttl > 0 ? Math.ceil(ttl) : undefined;
	};
	const isUnknownCommandError = (error: unknown) =>
		error instanceof Error &&
		error.message.toLowerCase().includes("unknown command");

	// How many keys Redis samples per SCAN round-trip. A hint, not a limit.
	const SCAN_COUNT = 100;

	// The SCAN MATCH argument is a glob pattern, so any glob metacharacter in
	// the prefix (`* ? [ ] \`) would match unrelated keys and let `clear()`
	// delete data outside this store. Escape them so the prefix matches
	// literally. Stored keys still use the raw prefix (see `prefixKey`), so
	// `keyPrefix.length` remains the correct amount to strip in `listKeys`.
	const escapedPrefix = keyPrefix.replace(/[\\*?[\]]/g, "\\$&");

	// Iterate every prefixed key with SCAN instead of KEYS. KEYS walks the
	// entire keyspace in a single blocking call, which stalls the Redis
	// server on large datasets; SCAN pages through the keyspace cursor by
	// cursor without blocking. SCAN may return the same key in more than one
	// page, so consumers that need uniqueness must dedupe. Each yielded batch
	// is non-empty.
	async function* scanBatches(): AsyncGenerator<string[]> {
		let cursor = "0";
		do {
			const [nextCursor, batch] = await client.scan(
				cursor,
				"MATCH",
				`${escapedPrefix}*`,
				"COUNT",
				SCAN_COUNT,
			);
			cursor = nextCursor;
			if (batch.length > 0) {
				yield batch;
			}
		} while (cursor !== "0");
	}

	return {
		async get(key: string) {
			return client.get(prefixKey(key));
		},

		async getAndDelete(key: string) {
			const prefixedKey = prefixKey(key);
			if (supportsGetDel) {
				try {
					return await client.call("GETDEL", prefixedKey);
				} catch (error) {
					if (!isUnknownCommandError(error)) {
						throw error;
					}
					supportsGetDel = false;
				}
			}
			// TODO(redis-6.2-required): require Redis >= 6.2 in the next
			// breaking branch and remove this Lua compatibility fallback.
			return client.eval(getAndDeleteScript, 1, prefixedKey);
		},

		async increment(key: string, ttl: number) {
			if (!Number.isInteger(ttl) || ttl <= 0) {
				throw new TypeError(
					"Redis storage increment ttl must be a positive integer",
				);
			}
			const value = await client.eval(incrementScript, 1, prefixKey(key), ttl);
			return Number(value);
		},

		async compareAndSet(
			key: string,
			expected: string | null,
			value: string,
			ttl?: number | undefined,
		) {
			const seconds = expirySeconds(ttl);
			const result = await client.eval(
				compareAndSetScript,
				1,
				prefixKey(key),
				expected === null ? "0" : "1",
				expected ?? "",
				value,
				...(seconds === undefined ? [] : [seconds]),
			);
			// ioredis returns "1" instead of 1 when `stringNumbers` is enabled.
			return Number(result) === 1;
		},

		async set(key: string, value: string, ttl?: number | undefined) {
			const prefixedKey = prefixKey(key);
			const seconds = expirySeconds(ttl);
			if (seconds === undefined) {
				await client.set(prefixedKey, value);
			} else {
				await client.setex(prefixedKey, seconds, value);
			}
		},

		async delete(key: string) {
			await client.del(prefixKey(key));
		},

		/**
		 * Lists the keys under the configured prefix, with the prefix stripped.
		 *
		 * Keys are enumerated with `SCAN`, a best-effort walk: it may report the
		 * same key on more than one page, so the result is de-duplicated, and
		 * keys added or removed while the scan runs may or may not appear. Order
		 * is not guaranteed.
		 */
		async listKeys(): Promise<string[]> {
			const keys = new Set<string>();
			for await (const batch of scanBatches()) {
				for (const key of batch) {
					keys.add(key.slice(keyPrefix.length));
				}
			}
			return [...keys];
		},

		/**
		 * Deletes keys under the configured prefix.
		 *
		 * **Not atomic.** Keys are enumerated with `SCAN` and deleted page by
		 * page, so if Redis errors or the connection drops mid-iteration the
		 * returned promise rejects *after* earlier pages have already been
		 * deleted, leaving the store partially cleared. A rejection therefore
		 * means "an unknown subset of keys may already be gone", not "nothing
		 * changed", unlike a single blocking `DEL`, which either removes
		 * everything or nothing.
		 *
		 * **Best-effort while the keyspace changes.** `SCAN` is a best-effort
		 * enumeration: keys added or removed while the scan runs may or may not
		 * be returned, and a key may be returned more than once. A resolved call
		 * is therefore not proof the store is empty when other clients are
		 * writing concurrently.
		 *
		 * `clear()` is safe to call again: it is idempotent, so callers that need
		 * a fully empty store (e.g. revoking every session or rate-limit counter)
		 * should retry until it resolves. An already-empty store is a no-op.
		 */
		async clear(): Promise<void> {
			// `scanBatches` only yields non-empty pages, so DEL always receives at
			// least one key and an empty store never issues an invalid zero-arg DEL.
			for await (const batch of scanBatches()) {
				await client.del(...batch);
			}
		},
	} satisfies SecondaryStorage & {
		listKeys: () => Promise<string[]>;
		clear: () => Promise<void>;
	};
}
