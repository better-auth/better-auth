import type { AsyncLocalStorage } from "@better-auth/core/async_hooks";
import { getAsyncLocalStorage } from "@better-auth/core/async_hooks";
import type { BaseModelNames } from "@better-auth/core/db";

interface WriteFenceScope {
	readonly model: BaseModelNames;
	readonly verify: () => Promise<void>;
	readonly observeUserId?: string | undefined;
	observedUserUpdate?: Record<string, unknown> | undefined;
}

let writeFenceStoragePromise: Promise<
	AsyncLocalStorage<WriteFenceScope | undefined>
> | null = null;

function getWriteFenceStorage() {
	if (!writeFenceStoragePromise) {
		writeFenceStoragePromise = getAsyncLocalStorage().then(
			(ALS) => new ALS<WriteFenceScope | undefined>(),
		);
	}
	return writeFenceStoragePromise;
}

/**
 * Runs `fn` with an active write fence for `model`. When `createWithHooks` or
 * `updateWithHooks` awaits any `before` hook for `model`, `verify` is invoked
 * immediately after the `before` hooks finish and before the adapter write.
 *
 * When `observeUserId` is set, any in-flow `updateWithHooks` write to `"user"`
 * for that user (such as an `after` hook calling `updateUser`) is recorded so
 * callers can distinguish their own hook's write from concurrent external edits.
 *
 * @internal
 */
export async function runWithWriteFence<T>(
	opts: {
		model: BaseModelNames;
		verify: () => Promise<void>;
		observeUserId?: string | undefined;
	},
	fn: () => Promise<T>,
): Promise<{
	result: T;
	observedUserUpdate: Record<string, unknown> | undefined;
}> {
	const storage = await getWriteFenceStorage();
	const scope: WriteFenceScope = {
		model: opts.model,
		verify: opts.verify,
		observeUserId: opts.observeUserId,
	};
	const result = await storage.run(scope, fn);
	return { result, observedUserUpdate: scope.observedUserUpdate };
}

/**
 * Invoked by `createWithHooks` / `updateWithHooks` immediately after awaited
 * `before` hooks complete and before the adapter write.
 *
 * @internal
 */
export async function runActiveWriteFence(model: BaseModelNames) {
	if (!writeFenceStoragePromise) return;
	const storage = await writeFenceStoragePromise;
	const scope = storage.getStore();
	if (!scope || scope.model !== model) return;
	await storage.run(undefined, scope.verify);
}

/**
 * Invoked by `updateWithHooks` when an in-flow `"user"` update succeeds.
 *
 * @internal
 */
export async function recordObservedUserUpdate(
	updated: Record<string, unknown> | null | undefined,
) {
	if (!updated || !writeFenceStoragePromise) return;
	const storage = await writeFenceStoragePromise;
	const scope = storage.getStore();
	if (!scope?.observeUserId) return;
	if (String(updated.id) === String(scope.observeUserId)) {
		scope.observedUserUpdate = updated;
	}
}
