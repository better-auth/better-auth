import type { AsyncLocalStorage } from "node:async_hooks";
import { getBuiltinAsyncLocalStorage } from "./builtin";

let cachedAsyncLocalStorageConstructor: typeof AsyncLocalStorage | undefined;

/**
 * Resolves the runtime storage constructor on first use.
 * @throws If the runtime cannot isolate concurrent requests.
 */
export async function getAsyncLocalStorage(): Promise<
	typeof AsyncLocalStorage
> {
	if (cachedAsyncLocalStorageConstructor) {
		return cachedAsyncLocalStorageConstructor;
	}
	if ("AsyncLocalStorage" in globalThis) {
		const constructor = (
			globalThis as typeof globalThis & {
				AsyncLocalStorage?: typeof AsyncLocalStorage | null;
			}
		).AsyncLocalStorage;
		if (typeof constructor !== "function") {
			throw new Error(
				`Invalid globalThis.AsyncLocalStorage: expected a function, received ${typeof constructor}.`,
			);
		}
		cachedAsyncLocalStorageConstructor ??= constructor;
		return cachedAsyncLocalStorageConstructor;
	}
	// No import(): on some runtimes a missing builtin fails past any catch.
	const builtinConstructor = getBuiltinAsyncLocalStorage();
	if (builtinConstructor) {
		cachedAsyncLocalStorageConstructor ??= builtinConstructor;
		return cachedAsyncLocalStorageConstructor;
	}
	throw new Error(
		"[better-auth] AsyncLocalStorage is required to keep concurrent requests separate. See https://better-auth.com/docs/installation#mount-handler",
	);
}
