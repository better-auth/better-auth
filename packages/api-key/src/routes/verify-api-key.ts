import type { AuthContext, GenericEndpointContext } from "@better-auth/core";
import { createAuthEndpoint } from "@better-auth/core/api";
import type { Where } from "@better-auth/core/db/adapter";
import { APIError } from "@better-auth/core/error";
import { role } from "better-auth/plugins/access";
import * as z from "zod";
import { API_KEY_TABLE_NAME, API_KEY_ERROR_CODES as ERROR_CODES } from "..";
import { defaultKeyHasher } from "../";
import {
	deleteApiKey,
	getApiKey,
	migrateDoubleStringifiedMetadata,
	setApiKey,
} from "../adapter";
import {
	assertOwnerApiKeyActive,
	checkOwnerApiKeyPermissions,
} from "../owner-authorization";
import { evaluateRateLimit } from "../rate-limit";
import type { apiKeySchema } from "../schema";
import type { ApiKey } from "../types";
import { isAPIError, parseApiKeyPermissions } from "../utils";
import type { PredefinedApiKeyOptions } from ".";
import { configIdMatches, resolveConfiguration } from ".";

export async function validateApiKey({
	key,
	ctx,
	lookupOpts,
	configurations,
	schema,
	permissions,
	expectedConfigId,
	runCustomValidator,
}: {
	key: string;
	lookupOpts: PredefinedApiKeyOptions;
	configurations: PredefinedApiKeyOptions[];
	schema: ReturnType<typeof apiKeySchema>;
	permissions?: Record<string, string[]> | undefined;
	ctx: GenericEndpointContext;
	expectedConfigId?: string | undefined;
	/**
	 * Run the key's own `customAPIKeyValidator`. Callers that already ran it
	 * against the correct config leave this off to avoid running it twice.
	 */
	runCustomValidator?: boolean | undefined;
}) {
	const hashedKey = lookupOpts.disableKeyHashing
		? key
		: await defaultKeyHasher(key);
	const apiKey = await getApiKey(ctx, hashedKey, lookupOpts);

	if (!apiKey) {
		throw APIError.from("UNAUTHORIZED", ERROR_CODES.INVALID_API_KEY);
	}

	if (
		expectedConfigId !== undefined &&
		!configIdMatches(apiKey.configId, expectedConfigId)
	) {
		throw APIError.from("UNAUTHORIZED", ERROR_CODES.INVALID_API_KEY);
	}

	// Switch from the caller's lookup config to the key's own config for
	// validation and updates. An unscoped verify cannot find keys that use a
	// different storage or hashing than the lookup config.
	const opts = resolveConfiguration(
		ctx.context,
		configurations,
		apiKey.configId,
	);

	if (runCustomValidator && opts.customAPIKeyValidator) {
		const isValid = await opts.customAPIKeyValidator({ ctx, key });
		if (!isValid) {
			throw APIError.from("UNAUTHORIZED", ERROR_CODES.KEY_NOT_FOUND);
		}
	}

	if (apiKey.enabled === false) {
		throw APIError.from("UNAUTHORIZED", ERROR_CODES.KEY_DISABLED);
	}

	if (apiKey.expiresAt) {
		const now = Date.now();
		const expiresAt = new Date(apiKey.expiresAt).getTime();
		if (now > expiresAt) {
			const deleteExpiredKey = async () => {
				if (opts.storage === "secondary-storage" && opts.fallbackToDatabase) {
					await deleteApiKey(ctx, apiKey, opts);
					await ctx.context.adapter.delete({
						model: API_KEY_TABLE_NAME,
						where: [{ field: "id", value: apiKey.id }],
					});
				} else if (opts.storage === "secondary-storage") {
					await deleteApiKey(ctx, apiKey, opts);
				} else {
					await ctx.context.adapter.delete({
						model: API_KEY_TABLE_NAME,
						where: [{ field: "id", value: apiKey.id }],
					});
				}
			};

			if (opts.deferUpdates) {
				ctx.context.runInBackground(
					deleteExpiredKey().catch((error) => {
						ctx.context.logger.error("Deferred update failed:", error);
					}),
				);
			} else {
				await deleteExpiredKey();
			}

			throw APIError.from("UNAUTHORIZED", ERROR_CODES.KEY_EXPIRED);
		}
	}

	const apiKeyPermissions = parseApiKeyPermissions(apiKey.permissions);

	let owner: Awaited<ReturnType<typeof assertOwnerApiKeyActive>> | undefined;
	// Owner-following keys must reject a missing or banned owner even when the
	// caller omits `permissions`. The session hook validates keys this way
	// before mocking a session, and a rejected check must not spend quota.
	if (apiKeyPermissions === "owner") {
		if ((opts.references ?? "user") !== "user") {
			throw APIError.from(
				"UNAUTHORIZED",
				ERROR_CODES.OWNER_PERMISSIONS_USER_ONLY,
			);
		}
		owner = await assertOwnerApiKeyActive(ctx, apiKey.referenceId);
	}

	if (permissions) {
		if (!apiKeyPermissions) {
			throw APIError.from("UNAUTHORIZED", ERROR_CODES.KEY_NOT_FOUND);
		}

		if (apiKeyPermissions === "owner") {
			const allowed = await checkOwnerApiKeyPermissions(
				ctx,
				apiKey.referenceId,
				permissions,
				opts,
				owner,
			);
			if (!allowed) {
				throw APIError.from("UNAUTHORIZED", ERROR_CODES.KEY_NOT_FOUND);
			}
		} else {
			if (
				typeof apiKeyPermissions !== "object" ||
				Array.isArray(apiKeyPermissions)
			) {
				throw APIError.from("UNAUTHORIZED", ERROR_CODES.KEY_NOT_FOUND);
			}
			const r = role(apiKeyPermissions as any);
			const result = r.authorize(permissions);
			if (!result.success) {
				throw APIError.from("UNAUTHORIZED", ERROR_CODES.KEY_NOT_FOUND);
			}
		}
	}

	// A non-refillable key that is already exhausted is removed and rejected.
	if (apiKey.remaining === 0 && apiKey.refillAmount === null) {
		const deleteExhaustedKey = async () => {
			if (opts.storage === "secondary-storage" && opts.fallbackToDatabase) {
				await deleteApiKey(ctx, apiKey, opts);
				await ctx.context.adapter.delete({
					model: API_KEY_TABLE_NAME,
					where: [{ field: "id", value: apiKey.id }],
				});
			} else if (opts.storage === "secondary-storage") {
				await deleteApiKey(ctx, apiKey, opts);
			} else {
				await ctx.context.adapter.delete({
					model: API_KEY_TABLE_NAME,
					where: [{ field: "id", value: apiKey.id }],
				});
			}
		};

		if (opts.deferUpdates) {
			ctx.context.runInBackground(
				deleteExhaustedKey().catch((error) => {
					ctx.context.logger.error("Deferred update failed:", error);
				}),
			);
		} else {
			await deleteExhaustedKey();
		}

		throw APIError.from("TOO_MANY_REQUESTS", ERROR_CODES.USAGE_EXCEEDED);
	}

	const usesDatabase =
		opts.storage === "database" ||
		(opts.storage === "secondary-storage" && opts.fallbackToDatabase);

	const newApiKey = usesDatabase
		? await claimUsageInDatabase(ctx, apiKey, opts)
		: await claimUsageInSecondaryStorage(ctx, apiKey, opts);

	return { apiKey: newApiKey, opts };
}

interface UsageClaim {
	where: Where[];
	increment?: Record<string, number>;
	set?: Partial<ApiKey>;
}

/**
 * Consume quota and a rate-limit slot in one guarded write against the database
 * row, the source of truth for `database` and `secondary-storage` +
 * `fallbackToDatabase` modes. A rejected request writes nothing, so neither
 * limit can use up the other. When a concurrent write breaks a guard, the claim
 * is re-evaluated against the current row.
 */
async function claimUsageInDatabase(
	ctx: GenericEndpointContext,
	apiKey: ApiKey,
	opts: PredefinedApiKeyOptions,
): Promise<ApiKey> {
	const row = await ctx.context.adapter.findOne<ApiKey>({
		model: API_KEY_TABLE_NAME,
		where: [{ field: "id", value: apiKey.id }],
	});
	if (!row) {
		throw APIError.from("UNAUTHORIZED", ERROR_CODES.INVALID_API_KEY);
	}

	const quota = claimRemaining(row);
	const rateLimit = claimRateLimit(row, opts);

	const claimed = await ctx.context.adapter.incrementOne<ApiKey>({
		model: API_KEY_TABLE_NAME,
		where: [
			{ field: "id", value: apiKey.id },
			...quota.where,
			...rateLimit.where,
		],
		increment: { ...quota.increment, ...rateLimit.increment },
		set: { ...quota.set, ...rateLimit.set, updatedAt: new Date() },
	});
	// A null result means a guard failed or the row was deleted concurrently (for
	// example the key was revoked). Do not fall back to the in-memory row and
	// re-cache a key whose authoritative record is gone.
	if (!claimed) {
		return claimUsageInDatabase(ctx, apiKey, opts);
	}

	if (opts.storage === "secondary-storage" && opts.fallbackToDatabase) {
		await setApiKey(ctx, claimed, opts);
	}

	return claimed;
}

/**
 * The write that spends one unit of `remaining`, refilling first when due. A
 * refill is guarded on the settings it was evaluated against. Throws when the
 * quota is exhausted.
 */
function claimRemaining(apiKey: ApiKey): UsageClaim {
	const { remaining, refillInterval, refillAmount, lastRefillAt } = apiKey;
	if (remaining === null) {
		return { where: [{ field: "remaining", value: null }] };
	}

	const now = new Date();
	const refillBefore = new Date(now.getTime() - (refillInterval ?? 0));
	const isRefillDue =
		refillInterval && new Date(lastRefillAt ?? apiKey.createdAt) < refillBefore;
	const refillGuard: Where = lastRefillAt
		? { field: "lastRefillAt", operator: "lt", value: refillBefore }
		: { field: "lastRefillAt", value: null };

	if (refillAmount && isRefillDue) {
		return {
			where: [
				refillGuard,
				{ field: "refillAmount", value: refillAmount },
				{ field: "refillInterval", value: refillInterval },
			],
			set: { remaining: refillAmount - 1, lastRefillAt: now },
		};
	}

	if (!remaining || remaining < 0) {
		throw APIError.from("TOO_MANY_REQUESTS", ERROR_CODES.USAGE_EXCEEDED);
	}

	return {
		where: [{ field: "remaining", operator: "gt", value: 0 }],
		increment: { remaining: -1 },
	};
}

/**
 * The write that takes one rate-limit slot, guarded on the window and on the
 * limits it was evaluated against. Throws when the window is full.
 */
function claimRateLimit(
	apiKey: ApiKey,
	opts: PredefinedApiKeyOptions,
): UsageClaim {
	const decision = evaluateRateLimit(apiKey, opts);

	if (decision.type === "deny") {
		throw new APIError("TOO_MANY_REQUESTS", {
			message: decision.message,
			code: "RATE_LIMITED" as const,
			details: { tryAgainIn: decision.tryAgainIn },
		});
	}

	const policyGuard: Where[] = [
		{ field: "rateLimitEnabled", value: apiKey.rateLimitEnabled },
		{ field: "rateLimitMax", value: apiKey.rateLimitMax },
		{ field: "rateLimitTimeWindow", value: apiKey.rateLimitTimeWindow },
	];

	if (decision.type === "skip") {
		if (decision.lastRequest === null) {
			return { where: policyGuard };
		}
		return { where: policyGuard, set: { lastRequest: decision.lastRequest } };
	}

	if (decision.type === "increment") {
		return {
			where: [
				{ field: "lastRequest", operator: "gte", value: decision.windowStart },
				{ field: "requestCount", operator: "lt", value: decision.max },
				...policyGuard,
			],
			increment: { requestCount: 1 },
			set: { lastRequest: decision.now },
		};
	}

	// "start" and "reset" open a fresh window, guarded so a concurrent increment
	// in the same window cannot be silently overwritten.
	const windowGuard: Where =
		decision.type === "reset"
			? { field: "lastRequest", operator: "lt", value: decision.windowStart }
			: { field: "lastRequest", value: null };

	return {
		where: [windowGuard, ...policyGuard],
		set: { requestCount: 1, lastRequest: decision.now },
	};
}

/**
 * Secondary-storage-only mode has no database row to guard, so quota and
 * rate-limit consumption stays a read-modify-write merge over the serialized
 * key. This is the residual non-atomic path; strict enforcement requires the
 * database (use `fallbackToDatabase`) or an atomic secondary-storage primitive.
 * FIXME(api-key-secondary-atomic): back this with SecondaryStorage.increment on
 * `next` so secondary-storage-only mode enforces quota and rate limits atomically.
 */
async function claimUsageInSecondaryStorage(
	ctx: GenericEndpointContext,
	apiKey: ApiKey,
	opts: PredefinedApiKeyOptions,
): Promise<ApiKey> {
	let remaining = apiKey.remaining;
	let lastRefillAt = apiKey.lastRefillAt;

	if (remaining !== null) {
		const now = Date.now();
		const { refillInterval, refillAmount } = apiKey;
		const lastTime = new Date(lastRefillAt ?? apiKey.createdAt).getTime();
		if (refillInterval && refillAmount && now - lastTime > refillInterval) {
			remaining = refillAmount;
			lastRefillAt = new Date();
		}
		if (remaining === 0) {
			throw APIError.from("TOO_MANY_REQUESTS", ERROR_CODES.USAGE_EXCEEDED);
		}
		remaining--;
	}

	const rateLimitUpdate = applyRateLimitToSnapshot(apiKey, opts);

	const mutations: Partial<ApiKey> = {
		...rateLimitUpdate,
		remaining,
		lastRefillAt,
		updatedAt: new Date(),
	};

	const performUpdate = async (): Promise<ApiKey | null> => {
		const fresh = await getApiKey(ctx, apiKey.key, opts);
		if (!fresh) {
			return null;
		}
		const merged: ApiKey = { ...fresh, ...mutations };
		await setApiKey(ctx, merged, opts);
		return merged;
	};

	if (opts.deferUpdates) {
		ctx.context.runInBackground(
			performUpdate().catch((error) => {
				ctx.context.logger.error("Failed to update API key:", error);
			}),
		);
		return { ...apiKey, ...mutations };
	}

	const updated = await performUpdate();
	if (!updated) {
		throw APIError.from(
			"INTERNAL_SERVER_ERROR",
			ERROR_CODES.FAILED_TO_UPDATE_API_KEY,
		);
	}
	return updated;
}

/**
 * Translate a rate-limit decision into a counter snapshot for the
 * secondary-storage merge write. Denials throw before any write.
 */
function applyRateLimitToSnapshot(
	apiKey: ApiKey,
	opts: PredefinedApiKeyOptions,
): Partial<ApiKey> {
	const decision = evaluateRateLimit(apiKey, opts);
	switch (decision.type) {
		case "deny":
			throw new APIError("TOO_MANY_REQUESTS", {
				message: decision.message,
				code: "RATE_LIMITED" as const,
				details: { tryAgainIn: decision.tryAgainIn },
			});
		case "skip":
			return decision.lastRequest === null
				? {}
				: { lastRequest: decision.lastRequest };
		case "start":
		case "reset":
			return { lastRequest: decision.now, requestCount: 1 };
		case "increment":
			return {
				lastRequest: decision.now,
				requestCount: apiKey.requestCount + 1,
			};
	}
}

const verifyApiKeyBodySchema = z.object({
	configId: z
		.string()
		.meta({
			description:
				"Configuration ID to scope verification to. When omitted, the key is validated against its own configuration.",
		})
		.optional(),
	key: z.string().meta({
		description: "The key to verify",
	}),
	permissions: z
		.record(z.string(), z.array(z.string()))
		.meta({
			description: "The permissions to verify.",
		})
		.optional(),
});

export function verifyApiKey({
	configurations,
	schema,
	deleteAllExpiredApiKeys,
}: {
	configurations: PredefinedApiKeyOptions[];
	schema: ReturnType<typeof apiKeySchema>;
	deleteAllExpiredApiKeys(
		ctx: AuthContext,
		byPassLastCheckTime?: boolean | undefined,
	): Promise<void>;
}) {
	return createAuthEndpoint.serverOnly(
		{
			method: "POST",
			body: verifyApiKeyBodySchema,
		},
		async (ctx) => {
			const { configId, key } = ctx.body;

			// Use provided configId or fall back to default config
			const lookupOpts = resolveConfiguration(
				ctx.context,
				configurations,
				configId,
			);

			// Scoped: lookup config is the key's config, so run the validator now.
			// Unscoped runs it inside validateApiKey once the key's config is known.
			if (configId !== undefined && lookupOpts.customAPIKeyValidator) {
				const isValid = await lookupOpts.customAPIKeyValidator({ ctx, key });
				if (!isValid) {
					return ctx.json({
						valid: false,
						error: {
							message: ERROR_CODES.INVALID_API_KEY,
							code: "KEY_NOT_FOUND" as const,
						},
						key: null,
					});
				}
			}

			let apiKey: ApiKey | null = null;
			let opts: PredefinedApiKeyOptions;

			try {
				const result = await validateApiKey({
					key,
					permissions: ctx.body.permissions,
					ctx,
					lookupOpts,
					configurations,
					schema,
					expectedConfigId: configId,
					// Scoped calls already ran the validator above with the right config.
					runCustomValidator: configId === undefined,
				});
				apiKey = result.apiKey;
				opts = result.opts;

				if (opts.deferUpdates) {
					ctx.context.runInBackground(
						deleteAllExpiredApiKeys(ctx.context).catch((err) => {
							ctx.context.logger.error(
								"Failed to delete expired API keys:",
								err,
							);
						}),
					);
				}
			} catch (error) {
				ctx.context.logger.error("Failed to validate API key:", error);
				if (isAPIError(error)) {
					return ctx.json({
						valid: false,
						error: {
							...error.body,
							message: error.body?.message,
							code: error.body?.code as string,
						},
						key: null,
					});
				}

				return ctx.json({
					valid: false,
					error: {
						message: ERROR_CODES.INVALID_API_KEY,
						code: "INVALID_API_KEY" as const,
					},
					key: null,
				});
			}

			const { key: _, ...returningApiKey } = apiKey ?? {
				key: 1,
				permissions: undefined,
			};

			// Migrate legacy double-stringified metadata if needed
			let migratedMetadata: Record<string, any> | null = null;
			if (apiKey) {
				migratedMetadata = await migrateDoubleStringifiedMetadata(
					ctx,
					apiKey,
					opts,
				);
			}

			returningApiKey.permissions = parseApiKeyPermissions(
				returningApiKey.permissions,
			);

			return ctx.json({
				valid: true,
				error: null,
				key:
					apiKey === null
						? null
						: ({
								...returningApiKey,
								metadata: migratedMetadata,
							} as Omit<ApiKey, "key">),
			});
		},
	);
}
