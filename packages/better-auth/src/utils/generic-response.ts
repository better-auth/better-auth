import { APIError } from "@better-auth/core/error";

// Capture timer and monotonic clock references at module load (without invoking
// them in global scope, which Cloudflare Workers disallows) so test suites that
// enable fake timers for token-expiry assertions do not deadlock the floor.
const realSetTimeout = globalThis.setTimeout;
const realPerformance = globalThis.performance;
const realDateNow = Date.now;

const GENERIC_RESPONSE_FLOOR_MS = 500;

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

/**
 * Enforces a minimum response duration across both normal returns and thrown
 * errors so callers cannot distinguish fast and slow branches by wall time.
 */
export async function applyGenericResponseFloor<T>(
	fn: () => Promise<T>,
	options?: {
		clock?: GenericResponseFloorClock | undefined;
	},
): Promise<T> {
	const clock = options?.clock ?? defaultClock;
	const start = clock.now();
	let result!: T;
	let caught: { error: unknown } | undefined;
	try {
		result = await fn();
	} catch (error) {
		caught = { error };
	}
	const remaining = Math.ceil(
		GENERIC_RESPONSE_FLOOR_MS - (clock.now() - start),
	);
	if (remaining > 0) {
		await clock.sleep(remaining);
	}
	if (caught) {
		throw caught.error;
	}
	return result;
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
