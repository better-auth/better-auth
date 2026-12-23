import type { AsyncLocalStorage } from "@better-auth/core/async_hooks";
import { getAsyncLocalStorage } from "@better-auth/core/async_hooks";
import type { DBAdapter, DBTransactionAdapter } from "../db/adapter";
import { runtimeSchemaCheckFor } from "../db/schema-check";
import { logger } from "../env";
import type { BetterAuthOptions } from "../types";
import { __getBetterAuthGlobal } from "./global";

type StoredAdapter = DBTransactionAdapter<BetterAuthOptions>;

type PendingHookFlags = {
	/**
	 * Queued with its own `onError`, so it runs even after another hook failed.
	 */
	handled?: boolean;
};

type PendingHook =
	| ((() => Promise<void>) & PendingHookFlags)
	| ({ run: () => Promise<void> } & PendingHookFlags);

const runPendingHook = (hook: PendingHook) =>
	typeof hook === "function" ? hook() : hook.run();

type HookContext = {
	adapter: StoredAdapter;
	/**
	 * Other copies of core share this store. Releases up to 1.7.27 queue and run
	 * plain functions, and 1.7.28 queues and runs `{ run, handled }` objects.
	 */
	pendingHooks: Array<PendingHook>;
	isTransactionActive: boolean;
	/**
	 * The auth instance `adapter` belongs to. Absent when that is unknown, such as
	 * for a custom adapter or an entry written by an older copy of core. While such
	 * an entry is the current one, it applies to every instance.
	 */
	owner?: object | undefined;
	/**
	 * The entry this one is nested in, so a call back into an outer instance
	 * finds that instance's own entry.
	 */
	parent?: HookContext | undefined;
};

const ownerOf = (adapter: object) =>
	__getBetterAuthGlobal().adapterOwners?.get(adapter);

/**
 * Records which auth instance an adapter belongs to, so a nested call to another
 * instance does not use it. `owner` is the adapter the instance started with,
 * for a plugin that replaces the adapter during `init`.
 *
 * The first registration wins: instances given the same adapter object share it.
 *
 * @internal
 */
export const registerInstanceAdapter = (
	adapter: object,
	owner: object = adapter,
): void => {
	const betterAuthGlobal = __getBetterAuthGlobal();
	betterAuthGlobal.adapterOwners ??= new WeakMap();
	const owners = betterAuthGlobal.adapterOwners;
	if (!owners.has(adapter)) {
		owners.set(adapter, owners.get(owner) ?? owner);
	}
};

/**
 * The entry that applies to `adapter`: the current one, unless it belongs to
 * another auth instance. Then it is the closest outer entry of the same
 * instance, if there is one.
 */
const findEntry = (
	store: HookContext | undefined,
	adapter: object | undefined,
): HookContext | undefined => {
	const owner = adapter && ownerOf(adapter);
	if (!owner || !store?.owner) return store;
	let entry: HookContext | undefined = store;
	while (entry && entry.owner !== owner) {
		entry = entry.parent;
	}
	return entry;
};

const ensureAsyncStorage = async () => {
	const betterAuthGlobal = __getBetterAuthGlobal();
	const existing = betterAuthGlobal.context.adapterAsyncStorage;
	if (existing) {
		return existing as AsyncLocalStorage<HookContext>;
	}
	const AsyncLocalStorage = await getAsyncLocalStorage();
	betterAuthGlobal.context.adapterAsyncStorage ??= new AsyncLocalStorage();
	return betterAuthGlobal.context
		.adapterAsyncStorage as AsyncLocalStorage<HookContext>;
};

/**
 * This is for internal use only. Most users should use `getCurrentAdapter` instead.
 *
 * It is exposed for advanced use cases where you need direct access to the AsyncLocalStorage instance.
 */
export const getCurrentDBAdapterAsyncLocalStorage = async () => {
	return ensureAsyncStorage();
};

/**
 * Returns the adapter of the current transaction or request, or `fallback` when
 * there is none for the auth instance `fallback` belongs to.
 */
export const getCurrentAdapter = async <
	Options extends BetterAuthOptions = BetterAuthOptions,
>(
	fallback: DBTransactionAdapter<Options>,
): Promise<DBTransactionAdapter<Options>> => {
	return ensureAsyncStorage()
		.then((als) => {
			const entry = findEntry(als.getStore(), fallback);
			return (
				(entry?.adapter as DBTransactionAdapter<Options> | undefined) ||
				fallback
			);
		})
		.catch(() => {
			return fallback;
		});
};

export const runWithAdapter = async <
	R,
	Options extends BetterAuthOptions = BetterAuthOptions,
>(
	adapter: DBAdapter<Options>,
	fn: () => R,
): Promise<R> => {
	let called = false;
	return ensureAsyncStorage()
		.then(async (als) => {
			called = true;
			const pendingHooks: HookContext["pendingHooks"] = [];
			let result: Awaited<R>;
			let error: unknown;
			let hasError = false;
			try {
				result = await als.run(
					{
						adapter: adapter as unknown as StoredAdapter,
						pendingHooks,
						isTransactionActive: false,
						owner: ownerOf(adapter),
						parent: als.getStore(),
					},
					fn,
				);
			} catch (err) {
				error = err;
				hasError = true;
			}
			// Execute pending hooks after the function completes (even if it threw)
			for (const hook of pendingHooks) {
				await runPendingHook(hook);
			}
			if (hasError) {
				throw error;
			}
			return result!;
		})
		.catch((err) => {
			if (!called) {
				return fn();
			}
			throw err;
		});
};

/**
 * Runs `fn` in a transaction on `adapter`, joining the current one when
 * already inside it, then runs the hooks queued with
 * `queueAfterTransactionHook` once the work commits. A transaction of another
 * auth instance is not joined.
 *
 * When the adapter has no real transaction (`transaction: false`), writes are
 * applied as they happen and cannot roll back, so queued hooks also run when
 * `fn` throws. The original error is still rethrown; a hook failure on that
 * path goes to `onAfterCommitHookError`, or is logged when none is given.
 *
 * Otherwise, without `onAfterCommitHookError`, the first hook failure is
 * rethrown once the queue ends and later failures are logged. A failed hook
 * without `onError` skips the later hooks that have none.
 */
export const runWithTransaction = async <
	R,
	Options extends BetterAuthOptions = BetterAuthOptions,
>(
	adapter: DBAdapter<Options>,
	fn: () => R,
	options?: {
		onAfterCommitHookError?: (error: unknown) => void | Promise<void>;
	},
): Promise<R> => {
	let called = false;
	return ensureAsyncStorage()
		.then(async (als) => {
			called = true;
			const store = als.getStore();
			const entry = findEntry(store, adapter);
			if (entry?.isTransactionActive) {
				if (entry === store) return fn();
				// Called back from another instance: rejoin this instance's transaction.
				return als.run({ ...entry, parent: store }, fn);
			}
			// Settle the schema verdict before this transaction holds the
			// connection a single-connection store would need for the lookup.
			const pendingSchemaCheck = runtimeSchemaCheckFor(adapter)?.();
			if (pendingSchemaCheck) await pendingSchemaCheck;
			let pendingHooks: HookContext["pendingHooks"] = [];
			let result: Awaited<R>;
			let error: unknown;
			let hasError = false;
			try {
				result = await adapter.transaction(async (trx) => {
					// An adapter may run this callback again after a transient abort.
					// Only the hooks of the attempt that commits may run.
					pendingHooks = [];
					return als.run(
						{
							adapter: trx as unknown as StoredAdapter,
							pendingHooks,
							isTransactionActive: true,
							owner: ownerOf(adapter),
							parent: store,
						},
						fn,
					);
				});
			} catch (e) {
				hasError = true;
				error = e;
			}
			const runPendingHooks = async (unhandledErrors: "throw" | "log") => {
				const failures: unknown[] = [];
				let skipUnhandled = false;
				for (const hook of pendingHooks) {
					const handled = hook.handled === true;
					if (skipUnhandled && !handled) continue;
					try {
						await runPendingHook(hook);
					} catch (hookError) {
						if (!options?.onAfterCommitHookError) {
							if (unhandledErrors === "throw") {
								failures.push(hookError);
								skipUnhandled ||= !handled;
								continue;
							}
							try {
								logger.error(
									"Failed to run an after-commit hook for work that could not roll back",
									hookError,
								);
							} catch {
								// A failing logger must not skip later hooks or replace the original error.
							}
							continue;
						}
						try {
							await options.onAfterCommitHookError(hookError);
						} catch {
							// Reporting cannot roll back committed work or suppress later hooks.
						}
					}
				}
				if (!failures.length) return;
				for (const failure of failures.slice(1)) {
					try {
						logger.error("Failed to run an after-commit hook", failure);
					} catch {
						// A failing logger must not replace the first hook failure.
					}
				}
				throw failures[0];
			};
			if (hasError) {
				// Without a real transaction (`transaction: false`), each write was
				// applied directly and nothing rolled back, so the hooks queued for
				// those writes still have to run. The original error wins over theirs.
				if (adapter.options?.adapterConfig.transaction === false) {
					await runPendingHooks("log");
				}
				throw error;
			}
			await runPendingHooks("throw");
			return result!;
		})
		.catch((err) => {
			if (!called) {
				return fn();
			}
			throw err;
		});
};

/**
 * Queue a hook to be executed after the current transaction commits.
 * If not in a transaction, the hook will execute immediately.
 *
 * When the adapter has no real transaction (`transaction: false`), the hook
 * also runs if the surrounding work fails, since its writes were kept.
 *
 * A hook queued with `onError` also runs when an earlier queued hook failed.
 */
export const queueAfterTransactionHook = async (
	hook: () => Promise<void>,
	options?: {
		/** Handles a queued hook failure after the surrounding work has committed. */
		onError?: (error: unknown) => void | Promise<void>;
		/**
		 * The adapter the hook's work was written with. When the current transaction
		 * belongs to another auth instance, the hook does not wait for it.
		 */
		adapter?: object;
	},
): Promise<void> => {
	const executeHook = async () => {
		try {
			await hook();
		} catch (error) {
			if (!options?.onError) throw error;
			await options.onError(error);
		}
	};
	let storage: Awaited<ReturnType<typeof ensureAsyncStorage>>;
	try {
		storage = await ensureAsyncStorage();
	} catch {
		return executeHook();
	}

	const entry = findEntry(storage.getStore(), options?.adapter);
	if (!entry?.isTransactionActive) return executeHook();
	// Callable for older copies, with `run` and `handled` for 1.7.28.
	entry.pendingHooks.push(
		Object.assign(executeHook, {
			run: executeHook,
			handled: !!options?.onError,
		}),
	);
};
