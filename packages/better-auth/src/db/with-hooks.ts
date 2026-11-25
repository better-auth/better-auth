import type { BetterAuthOptions, UserWriteOptions } from "@better-auth/core";
import {
	getCurrentAdapter,
	queueAfterTransactionHook,
	tryGetCurrentAuthEndpointContext,
} from "@better-auth/core/context";
import type { BaseModelNames } from "@better-auth/core/db";
import type { DBAdapter, Where } from "@better-auth/core/db/adapter";
import { findAllPages } from "@better-auth/core/db/internal";
import {
	ATTR_CONTEXT,
	ATTR_DB_COLLECTION_NAME,
	ATTR_HOOK_TYPE,
	createWithSpan,
} from "@better-auth/core/instrumentation";

export type DatabaseHooksEntry = {
	source: string;
	hooks: Exclude<BetterAuthOptions["databaseHooks"], undefined>;
};

function extractBeforeHookData(
	result: unknown,
): Record<string, unknown> | null {
	if (
		result !== null &&
		typeof result === "object" &&
		"data" in result &&
		result.data !== null &&
		typeof result.data === "object"
	) {
		return result.data as Record<string, unknown>;
	}
	return null;
}

function mergeBeforeHookData<T extends Record<string, unknown>>(
	actualData: T,
	patch: Record<string, unknown>,
): T {
	const next: Record<string, unknown> = { ...actualData };
	for (const [key, value] of Object.entries(patch)) {
		if (value === undefined) {
			delete next[key];
		} else {
			next[key] = value;
		}
	}
	return next as T;
}

function hasDefinedField(data: unknown): boolean {
	if (data === null || typeof data !== "object") {
		return false;
	}
	return Object.values(data).some((value) => value !== undefined);
}

export function getWithHooks(
	adapter: DBAdapter<BetterAuthOptions>,
	ctx: {
		options: BetterAuthOptions;
		hooks: DatabaseHooksEntry[];
	},
) {
	const withSpan = createWithSpan(ctx.options);
	const hooksEntries = ctx.hooks;
	async function createWithHooks<T extends Record<string, any>>(
		data: T,
		model: BaseModelNames,
		customCreateFn?:
			| {
					fn: (data: Record<string, any>) => void | Promise<any>;
					executeMainFn?: boolean;
			  }
			| undefined,
		validateWrite?: UserWriteOptions["validateWrite"],
	) {
		const context = tryGetCurrentAuthEndpointContext();
		let actualData = data;
		for (const { source, hooks } of hooksEntries) {
			const toRun = hooks[model]?.create?.before;
			if (toRun) {
				const result = await withSpan(
					`db create.before ${model}`,
					{
						[ATTR_HOOK_TYPE]: "create.before",
						[ATTR_DB_COLLECTION_NAME]: model,
						[ATTR_CONTEXT]: source,
					},
					() =>
						// @ts-expect-error context type mismatch
						toRun(actualData as any, context),
				);
				if (result === false) {
					return null;
				}
				const patch = extractBeforeHookData(result);
				if (patch) {
					actualData = mergeBeforeHookData(actualData, patch);
				}
			}
		}

		const validated = await validateWrite?.(actualData);
		if (validated) {
			actualData = validated as T;
		}

		let created: any = null;
		if (!customCreateFn || customCreateFn.executeMainFn) {
			created = await (await getCurrentAdapter(adapter)).create<T>({
				model,
				data: actualData as any,
				forceAllowId: true,
			});
		}
		if (customCreateFn?.fn) {
			created = await customCreateFn.fn(created ?? actualData);
		}

		for (const { source, hooks } of hooksEntries) {
			const toRun = hooks[model]?.create?.after;
			if (toRun) {
				await queueAfterTransactionHook(async () => {
					await withSpan(
						`db create.after ${model}`,
						{
							[ATTR_HOOK_TYPE]: "create.after",
							[ATTR_DB_COLLECTION_NAME]: model,
							[ATTR_CONTEXT]: source,
						},
						() =>
							// @ts-expect-error context type mismatch
							toRun(created as any, context),
					);
				});
			}
		}

		return created;
	}

	async function updateWithHooks<T extends Record<string, any>>(
		data: any,
		where: Where[],
		model: BaseModelNames,
		customUpdateFn?:
			| {
					fn?: (data: Record<string, any>) => void | Promise<any>;
					executeMainFn?: boolean;
					/** Runs after a successful update and before the `update.after` hooks. */
					onUpdated?: (updated: T) => Promise<void>;
			  }
			| undefined,
		validateWrite?: UserWriteOptions["validateWrite"],
	) {
		const context = tryGetCurrentAuthEndpointContext();
		let actualData = data;
		let hookPatched = false;

		for (const { source, hooks } of hooksEntries) {
			const toRun = hooks[model]?.update?.before;
			if (toRun) {
				const result = await withSpan(
					`db update.before ${model}`,
					{
						[ATTR_HOOK_TYPE]: "update.before",
						[ATTR_DB_COLLECTION_NAME]: model,
						[ATTR_CONTEXT]: source,
					},
					() =>
						// @ts-expect-error context type mismatch
						toRun({ ...actualData } as any, context),
				);
				if (result === false) {
					return null;
				}
				const patch = extractBeforeHookData(result);
				if (patch) {
					hookPatched = true;
					actualData = mergeBeforeHookData(actualData, patch);
				}
			}
		}

		const validated = await validateWrite?.(actualData);
		if (validated) {
			actualData = validated;
		}

		if (
			hookPatched &&
			(!customUpdateFn || customUpdateFn.executeMainFn) &&
			!hasDefinedField(actualData)
		) {
			return (await getCurrentAdapter(adapter)).findOne<T>({
				model,
				where,
			});
		}

		const customUpdated = customUpdateFn?.fn
			? await customUpdateFn.fn(actualData)
			: null;

		const updated =
			!customUpdateFn || customUpdateFn.executeMainFn
				? await (await getCurrentAdapter(adapter)).update<T>({
						model,
						update: actualData,
						where,
					})
				: customUpdated;
		// Nothing matched, so there is no record to hand to the after hooks.
		if (!updated) return updated;

		// The update already happened, so the after hooks run even when this
		// fails; the failure is rethrown once they are queued.
		let onUpdatedError: { error: unknown } | undefined;
		if (customUpdateFn?.onUpdated) {
			try {
				await customUpdateFn.onUpdated(updated);
			} catch (error) {
				onUpdatedError = { error };
			}
		}

		for (const { source, hooks } of hooksEntries) {
			const toRun = hooks[model]?.update?.after;
			if (toRun) {
				await queueAfterTransactionHook(async () => {
					await withSpan(
						`db update.after ${model}`,
						{
							[ATTR_HOOK_TYPE]: "update.after",
							[ATTR_DB_COLLECTION_NAME]: model,
							[ATTR_CONTEXT]: source,
						},
						() =>
							// @ts-expect-error context type mismatch
							toRun(updated as any, context),
					);
				});
			}
		}
		if (onUpdatedError) throw onUpdatedError.error;
		return updated;
	}

	async function updateManyWithHooks<_T extends Record<string, any>>(
		data: any,
		where: Where[],
		model: BaseModelNames,
		customUpdateFn?:
			| {
					fn: (data: Record<string, any>) => void | Promise<any>;
					executeMainFn?: boolean;
			  }
			| undefined,
	) {
		const context = tryGetCurrentAuthEndpointContext();
		let actualData = data;
		let hookPatched = false;

		for (const { source, hooks } of hooksEntries) {
			const toRun = hooks[model]?.update?.before;
			if (toRun) {
				const result = await withSpan(
					`db updateMany.before ${model}`,
					{
						[ATTR_HOOK_TYPE]: "updateMany.before",
						[ATTR_DB_COLLECTION_NAME]: model,
						[ATTR_CONTEXT]: source,
					},
					() =>
						// @ts-expect-error context type mismatch
						toRun({ ...actualData } as any, context),
				);
				if (result === false) {
					return null;
				}
				const patch = extractBeforeHookData(result);
				if (patch) {
					hookPatched = true;
					actualData = mergeBeforeHookData(actualData, patch);
				}
			}
		}

		if (
			hookPatched &&
			(!customUpdateFn || customUpdateFn.executeMainFn) &&
			!hasDefinedField(actualData)
		) {
			return 0;
		}

		const customUpdated = customUpdateFn
			? await customUpdateFn.fn(actualData)
			: null;

		const updated =
			!customUpdateFn || customUpdateFn.executeMainFn
				? await (await getCurrentAdapter(adapter)).updateMany({
						model,
						update: actualData,
						where,
					})
				: customUpdated;

		for (const { source, hooks } of hooksEntries) {
			const toRun = hooks[model]?.update?.after;
			if (toRun) {
				await queueAfterTransactionHook(async () => {
					await withSpan(
						`db updateMany.after ${model}`,
						{
							[ATTR_HOOK_TYPE]: "updateMany.after",
							[ATTR_DB_COLLECTION_NAME]: model,
							[ATTR_CONTEXT]: source,
						},
						() =>
							// @ts-expect-error context type mismatch
							toRun(updated as any, context),
					);
				});
			}
		}

		return updated;
	}

	async function deleteWithHooks<T extends Record<string, any>>(
		where: Where[],
		model: BaseModelNames,
		customDeleteFn?:
			| {
					fn?: (where: Where[]) => void | Promise<unknown>;
					executeMainFn?: boolean;
					onDeleted?: () => Promise<void>;
			  }
			| undefined,
	) {
		const context = tryGetCurrentAuthEndpointContext();
		const currentAdapter = await getCurrentAdapter(adapter);
		const entities = await currentAdapter.findMany<T>({
			model,
			where,
			limit: 1,
		});
		const entityToDelete = entities[0] || null;

		if (entityToDelete) {
			for (const { source, hooks } of hooksEntries) {
				const toRun = hooks[model]?.delete?.before;
				if (toRun) {
					const result = await withSpan(
						`db delete.before ${model}`,
						{
							[ATTR_HOOK_TYPE]: "delete.before",
							[ATTR_DB_COLLECTION_NAME]: model,
							[ATTR_CONTEXT]: source,
						},
						() =>
							// @ts-expect-error context type mismatch
							toRun(entityToDelete as any, context),
					);
					if (result === false) {
						return null;
					}
				}
			}
		}

		const customDeleted = (await customDeleteFn?.fn?.(where)) ?? null;

		const shouldRunAdapterDelete =
			!customDeleteFn || customDeleteFn.executeMainFn;
		const deleted =
			shouldRunAdapterDelete && entityToDelete
				? await (await getCurrentAdapter(adapter)).delete({
						model,
						where,
					})
				: customDeleted;
		const onDeletedError = await customDeleteFn?.onDeleted?.().then(
			() => undefined,
			(error: unknown) => ({ error }),
		);

		if (entityToDelete) {
			for (const { source, hooks } of hooksEntries) {
				const toRun = hooks[model]?.delete?.after;
				if (toRun) {
					await queueAfterTransactionHook(async () => {
						await withSpan(
							`db delete.after ${model}`,
							{
								[ATTR_HOOK_TYPE]: "delete.after",
								[ATTR_DB_COLLECTION_NAME]: model,
								[ATTR_CONTEXT]: source,
							},
							() =>
								// @ts-expect-error context type mismatch
								toRun(entityToDelete as any, context),
						);
					});
				}
			}
		}

		if (onDeletedError) throw onDeletedError.error;
		return deleted;
	}

	async function deleteManyWithHooks<T extends Record<string, any>>(
		where: Where[],
		model: BaseModelNames,
		customDeleteFn?:
			| {
					fn?: (where: Where[]) => void | Promise<unknown>;
					executeMainFn?: boolean;
					onDeleted?: () => Promise<void>;
			  }
			| undefined,
	) {
		const context = tryGetCurrentAuthEndpointContext();
		const hasDeleteHooks = hooksEntries.some(
			({ hooks }) =>
				Boolean(hooks[model]?.delete?.before) ||
				Boolean(hooks[model]?.delete?.after),
		);
		const entitiesToDelete = hasDeleteHooks
			? await findAllPages<T>(
					await getCurrentAdapter(adapter),
					{
						model,
						where,
					},
					{
						defaultPageSize:
							ctx.options.advanced?.database?.defaultFindManyLimit,
					},
				)
			: [];

		for (const entity of entitiesToDelete) {
			for (const { source, hooks } of hooksEntries) {
				const toRun = hooks[model]?.delete?.before;
				if (toRun) {
					const result = await withSpan(
						`db delete.before ${model}`,
						{
							[ATTR_HOOK_TYPE]: "delete.before",
							[ATTR_DB_COLLECTION_NAME]: model,
							[ATTR_CONTEXT]: source,
						},
						() =>
							// @ts-expect-error context type mismatch
							toRun(entity as any, context),
					);
					if (result === false) {
						return null;
					}
				}
			}
		}

		const customDeleted = (await customDeleteFn?.fn?.(where)) ?? null;

		const deleted =
			!customDeleteFn || customDeleteFn.executeMainFn
				? await (await getCurrentAdapter(adapter)).deleteMany({
						model,
						where,
					})
				: customDeleted;
		const onDeletedError = await customDeleteFn?.onDeleted?.().then(
			() => undefined,
			(error: unknown) => ({ error }),
		);

		for (const entity of entitiesToDelete) {
			for (const { source, hooks } of hooksEntries) {
				const toRun = hooks[model]?.delete?.after;
				if (toRun) {
					// Queue after hooks to run post-transaction
					await queueAfterTransactionHook(async () => {
						await withSpan(
							`db delete.after ${model}`,
							{
								[ATTR_HOOK_TYPE]: "delete.after",
								[ATTR_DB_COLLECTION_NAME]: model,
								[ATTR_CONTEXT]: source,
							},
							() =>
								// @ts-expect-error context type mismatch
								toRun(entity as any, context),
						);
					});
				}
			}
		}

		if (onDeletedError) throw onDeletedError.error;
		return deleted;
	}

	/**
	 * Wraps an atomic consume operation in the plugin `delete.before` and
	 * `delete.after` hook lifecycle. The caller supplies a `consumeFn` that
	 * performs the actual single-row delete-and-return (typically the
	 * adapter's `consumeOne`). The first concurrent caller wins, subsequent
	 * racers resolve to `null` without firing `delete.after` hooks.
	 *
	 * `preSnapshot` lets the caller hand in a row it already fetched so
	 * `delete.before` hooks don't trigger a second read. Without it, the
	 * helper falls back to a best-effort `findMany` against `hookWhere`.
	 * The snapshot only feeds `delete.before`; the `consumeFn` return value
	 * is the race gate.
	 *
	 * Returning `false` from a `delete.before` hook aborts the consume and
	 * the helper resolves to `null` (no `consumeFn` call, no after hooks).
	 */
	async function consumeOneWithHooks<T extends Record<string, any>>(
		model: BaseModelNames,
		hookWhere: Where[],
		consumeFn: () => Promise<T | null>,
		preSnapshot?: T | null,
	): Promise<T | null> {
		const context = tryGetCurrentAuthEndpointContext();
		const beforeHooks = hooksEntries.flatMap(({ source, hooks }) => {
			const fn = hooks[model]?.delete?.before;
			return fn ? [{ source, fn }] : [];
		});

		let snapshot: T | null = preSnapshot ?? null;
		if (beforeHooks.length) {
			if (!snapshot) {
				try {
					const rows = await (await getCurrentAdapter(adapter)).findMany<T>({
						model,
						where: hookWhere,
						limit: 1,
					});
					snapshot = rows[0] || null;
				} catch {}
			}

			if (snapshot) {
				for (const { source, fn } of beforeHooks) {
					const result = await withSpan(
						`db delete.before ${model}`,
						{
							[ATTR_HOOK_TYPE]: "delete.before",
							[ATTR_DB_COLLECTION_NAME]: model,
							[ATTR_CONTEXT]: source,
						},
						() =>
							// @ts-expect-error context type mismatch
							fn(snapshot as any, context),
					);
					if (result === false) {
						return null;
					}
				}
			}
		}

		const consumed = await consumeFn();
		if (!consumed) return null;

		for (const { source, hooks } of hooksEntries) {
			const toRun = hooks[model]?.delete?.after;
			if (toRun) {
				await queueAfterTransactionHook(async () => {
					await withSpan(
						`db delete.after ${model}`,
						{
							[ATTR_HOOK_TYPE]: "delete.after",
							[ATTR_DB_COLLECTION_NAME]: model,
							[ATTR_CONTEXT]: source,
						},
						() =>
							// @ts-expect-error context type mismatch
							toRun(consumed as any, context),
					);
				});
			}
		}

		return consumed;
	}

	/**
	 * Runs the `update` hooks around a guarded single-row update such as
	 * `adapter.incrementOne`. `update.before` hooks receive `data` and may change
	 * it; `incrementFn` receives the result. Resolves to `false` when a hook
	 * vetoes the update, and to `null` when the guard matched no row, in which
	 * case `update.after` hooks do not run.
	 */
	async function incrementOneWithHooks<T extends Record<string, any>>(
		model: BaseModelNames,
		data: Record<string, unknown>,
		incrementFn: (data: Record<string, unknown>) => Promise<T | null>,
	): Promise<T | null | false> {
		const context = tryGetCurrentAuthEndpointContext();
		let actualData = data;
		for (const { source, hooks } of hooksEntries) {
			const toRun = hooks[model]?.update?.before;
			if (toRun) {
				const result = await withSpan(
					`db update.before ${model}`,
					{
						[ATTR_HOOK_TYPE]: "update.before",
						[ATTR_DB_COLLECTION_NAME]: model,
						[ATTR_CONTEXT]: source,
					},
					() =>
						// @ts-expect-error context type mismatch
						toRun(actualData as any, context),
				);
				if (result === false) return false;
				if (result && typeof result === "object" && "data" in result) {
					actualData = { ...actualData, ...result.data };
				}
			}
		}

		const updated = await incrementFn(actualData);
		if (!updated) return null;

		for (const { source, hooks } of hooksEntries) {
			const toRun = hooks[model]?.update?.after;
			if (toRun) {
				await queueAfterTransactionHook(async () => {
					await withSpan(
						`db update.after ${model}`,
						{
							[ATTR_HOOK_TYPE]: "update.after",
							[ATTR_DB_COLLECTION_NAME]: model,
							[ATTR_CONTEXT]: source,
						},
						() =>
							// @ts-expect-error context type mismatch
							toRun(updated as any, context),
					);
				});
			}
		}
		return updated;
	}

	return {
		createWithHooks,
		updateWithHooks,
		updateManyWithHooks,
		deleteWithHooks,
		deleteManyWithHooks,
		consumeOneWithHooks,
		incrementOneWithHooks,
	};
}
