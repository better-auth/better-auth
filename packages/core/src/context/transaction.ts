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
	rollback?: () => Promise<void>;
};

type PendingHook =
	| ((() => Promise<void>) & PendingHookFlags)
	| ({ run: () => Promise<void> } & PendingHookFlags);

const runPendingHook = (hook: PendingHook) =>
	typeof hook === "function" ? hook() : hook.run();

const rollBackPendingHooks = async (
	pendingHooks: HookContext["pendingHooks"],
) => {
	for (const { rollback } of pendingHooks) {
		try {
			await rollback?.();
		} catch (error) {
			try {
				logger.error("Failed to clean up rolled-back transaction work", error);
			} catch {
				// Cleanup must not replace the transaction error.
			}
		}
	}
};

type HookContext = {
	adapter: StoredAdapter;
	/**
	 * Other copies of core share this store. Releases up to 1.7.27 queue and run
	 * plain functions, and 1.7.28 queues and runs `{ run, handled }` objects.
	 */
	pendingHooks: Array<PendingHook>;
	isTransactionActive: boolean;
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
 * @internal
 * Returns whether the current async context is inside an active transaction.
 */
export const hasActiveTransaction = async (): Promise<boolean> => {
	try {
		const als = await ensureAsyncStorage();
		return Boolean(als.getStore()?.isTransactionActive);
	} catch {
		return false;
	}
};

/**
 * @internal
 * Runs `fn` while staging any `queueAfterTransactionHook` callbacks it queues
 * in an isolated list. When an active transaction is present, staged hooks are
 * appended to the outer transaction's queue only if `fn` resolves; if `fn`
 * throws, staged hooks are discarded (running any `onRollback` handlers)
 * without affecting hooks queued concurrently in the same transaction. Callers
 * that throw after making writes are responsible for rolling back or deleting
 * those writes.
 */
export const runWithDeferredAfterTransactionHooks = async <R>(
	fn: () => Promise<R> | R,
): Promise<R> => {
	let als: Awaited<ReturnType<typeof ensureAsyncStorage>>;
	try {
		als = await ensureAsyncStorage();
	} catch {
		return fn();
	}
	const store = als.getStore();
	if (!store?.isTransactionActive) {
		return fn();
	}
	const stagedHooks: HookContext["pendingHooks"] = [];
	try {
		const result = await als.run(
			{
				...store,
				pendingHooks: stagedHooks,
			},
			fn,
		);
		if (stagedHooks.length) {
			store.pendingHooks.push(...stagedHooks);
		}
		return result;
	} catch (error) {
		await rollBackPendingHooks(stagedHooks);
		throw error;
	}
};

export const getCurrentAdapter = async <
	Options extends BetterAuthOptions = BetterAuthOptions,
>(
	fallback: DBTransactionAdapter<Options>,
): Promise<DBTransactionAdapter<Options>> => {
	return ensureAsyncStorage()
		.then((als) => {
			const store = als.getStore();
			return (
				(store?.adapter as DBTransactionAdapter<Options> | undefined) ||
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
 * `queueAfterTransactionHook` once the work commits.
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
			if (store?.isTransactionActive) {
				return fn();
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
					await rollBackPendingHooks(pendingHooks);
					pendingHooks = [];
					return als.run(
						{
							adapter: trx as unknown as StoredAdapter,
							pendingHooks,
							isTransactionActive: true,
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
				} else {
					await rollBackPendingHooks(pendingHooks);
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
		/** Cleans up staged work if the transaction attempt aborts. */
		onRollback?: () => Promise<void>;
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

	const store = storage.getStore();
	if (!store?.isTransactionActive) return executeHook();
	// Callable for older copies, with `run` and `handled` for 1.7.28.
	store.pendingHooks.push(
		Object.assign(executeHook, {
			run: executeHook,
			handled: !!options?.onError,
			rollback: options?.onRollback,
		}),
	);
};
