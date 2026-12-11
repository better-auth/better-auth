import type { AsyncLocalStorage } from "@better-auth/core/async_hooks";
import { getAsyncLocalStorage } from "@better-auth/core/async_hooks";
import { APIError } from "@better-auth/core/error";

// Capture timer and monotonic clock references at module load (without invoking
// them in global scope, which Cloudflare Workers disallows) so test suites that
// enable fake timers for token-expiry assertions do not deadlock the floor.
const realSetTimeout = globalThis.setTimeout;
const realPerformance = globalThis.performance;
const realDateNow = Date.now;

export const GENERIC_RESPONSE_FLOOR_MS = 500;

export type GenericResponseFloorClock = {
	now: () => number;
	sleep: (ms: number) => Promise<void>;
};

const defaultClock: GenericResponseFloorClock = {
	now: () => (realPerformance ? realPerformance.now() : realDateNow()),
	sleep: (ms: number) =>
		new Promise<void>((resolve) => {
			realSetTimeout.call(globalThis, resolve, ms);
		}),
};

let floorStoragePromise:
	| Promise<AsyncLocalStorage<boolean> | undefined>
	| undefined;

function getFloorStorage(): Promise<AsyncLocalStorage<boolean> | undefined> {
	if (!floorStoragePromise) {
		floorStoragePromise = getAsyncLocalStorage()
			.then((ALS) => new ALS<boolean>())
			.catch(() => {
				floorStoragePromise = undefined;
				return undefined;
			});
	}
	return floorStoragePromise;
}

/**
 * Enforces a minimum response duration across both normal returns and thrown
 * errors so callers cannot distinguish fast and slow branches by wall time.
 * Nested calls within the same async context inherit the outer floor instead
 * of sleeping twice.
 */
export async function applyGenericResponseFloor<T>(
	fn: () => Promise<T>,
	options?: {
		minimumMs?: number | undefined;
		clock?: GenericResponseFloorClock | undefined;
	},
): Promise<T> {
	const storage = await getFloorStorage();
	if (storage?.getStore() === true) {
		return fn();
	}
	const minimumMs = options?.minimumMs ?? GENERIC_RESPONSE_FLOOR_MS;
	const clock = options?.clock ?? defaultClock;
	const start = clock.now();
	let result!: T;
	let caught: { error: unknown } | undefined;
	try {
		result = storage ? await storage.run(true, fn) : await fn();
	} catch (error) {
		caught = { error };
	}
	const remaining = Math.ceil(minimumMs - (clock.now() - start));
	if (remaining > 0) {
		await clock.sleep(remaining);
	}
	if (caught) {
		throw caught.error;
	}
	return result;
}

/**
 * Returns `false` for strings containing unpaired UTF-16 surrogates, which
 * WHATWG `new URL()` silently replaces with U+FFFD while `encodeURIComponent`
 * throws a `URIError`.
 */
export function isWellFormedURIString(value: string): boolean {
	try {
		encodeURIComponent(value);
		return true;
	} catch {
		return false;
	}
}

/**
 * Encodes a redirect or callback URL before branching on account state so
 * malformed UTF-16 surrogate inputs fail identically across every branch.
 */
export function encodeCallbackURL(
	value: string | undefined,
	fallback: string,
	errorCode: { readonly code: string; readonly message: string },
): string {
	if (!value) {
		return fallback ? encodeURIComponent(fallback) : "";
	}
	try {
		return encodeURIComponent(value);
	} catch {
		throw APIError.from("BAD_REQUEST", errorCode);
	}
}
