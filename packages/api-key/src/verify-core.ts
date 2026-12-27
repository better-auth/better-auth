import type { GenericEndpointContext } from "@better-auth/core";
import type { SecondaryStorage } from "@better-auth/core/db";
import type { DBAdapter, Where } from "@better-auth/core/db/adapter";
import type { InternalLogger } from "@better-auth/core/env";
import { logger as defaultLogger } from "@better-auth/core/env";
import { APIError, BetterAuthError } from "@better-auth/core/error";
import { isAPIError } from "@better-auth/core/utils/is-api-error";
import { safeJSONParse } from "@better-auth/core/utils/json";
import { role } from "better-auth/plugins/access";
import {
	deleteApiKey,
	getApiKey,
	migrateDoubleStringifiedMetadata,
	setApiKey,
} from "./adapter";
import type { PredefinedApiKeyOptions } from "./config";
import {
	configIdMatches,
	normalizeApiKeyConfigurations,
	resolveConfiguration,
} from "./config";
import { API_KEY_TABLE_NAME } from "./constants";
import { API_KEY_ERROR_CODES as ERROR_CODES } from "./error-codes";
import type { ExpiredApiKeyCleanupContext } from "./expired";
import { deleteAllExpiredApiKeys } from "./expired";
import { defaultKeyHasher } from "./hash";
import { evaluateRateLimit } from "./rate-limit";
import type {
	ApiKey,
	ApiKeyConfigurationOptions,
	ApiKeyOptions,
} from "./types";

export { API_KEY_TABLE_NAME } from "./constants";
export { API_KEY_ERROR_CODES } from "./error-codes";
export { defaultKeyHasher } from "./hash";

/**
 * The subset of Better Auth's `DBAdapter` required to verify an API key.
 * Any full `DBAdapter` satisfies this interface.
 */
export type VerifyApiKeyAdapter = Pick<
	DBAdapter,
	"findOne" | "update" | "delete" | "deleteMany" | "incrementOne"
>;

/**
 * The subset of Better Auth's logger used during API key verification.
 */
export type VerifyApiKeyLogger = Pick<InternalLogger, "error" | "warn">;

/**
 * Minimal runtime context required by `validateApiKey`.
 * Better Auth's full `AuthContext` satisfies this interface.
 */
export interface VerifyApiKeyContext {
	adapter?: VerifyApiKeyAdapter | undefined;
	secondaryStorage?: SecondaryStorage | undefined;
	logger: VerifyApiKeyLogger;
	runInBackground: (promise: Promise<unknown>) => void;
}

export interface VerifyApiKeyEndpointContext {
	context: VerifyApiKeyContext;
}

/**
 * Parameters for standalone API key verification via `verifyApiKey()`.
 */
export interface VerifyApiKeyParams {
	/**
	 * The raw API key to verify.
	 */
	key: string;
	/**
	 * The database adapter used by Better Auth.
	 * Required when `storage` is `"database"` (the default) or when `fallbackToDatabase` is `true`.
	 */
	adapter?: VerifyApiKeyAdapter | undefined;
	/**
	 * The same configuration object or array of configurations passed to `apiKey()`.
	 */
	options?:
		| (ApiKeyConfigurationOptions & ApiKeyOptions)
		| ApiKeyConfigurationOptions[]
		| undefined;
	/**
	 * Configuration ID to scope verification to.
	 * When omitted, the key is validated against its own configuration.
	 */
	configId?: string | undefined;
	/**
	 * Optional permissions to check against the key's permissions.
	 */
	permissions?: Record<string, string[]> | undefined;
	/**
	 * Secondary storage backend (e.g. Redis) when using `storage: "secondary-storage"`.
	 * Ignored if `options.customStorage` is configured on the matching configuration.
	 */
	secondaryStorage?: SecondaryStorage | undefined;
	/**
	 * Logger used for warning and error messages.
	 * Defaults to Better Auth's built-in logger.
	 */
	logger?: VerifyApiKeyLogger | undefined;
	/**
	 * Background task runner (for example `ctx.waitUntil.bind(ctx)` on Cloudflare Workers)
	 * used when `deferUpdates` is enabled.
	 */
	runInBackground?: ((promise: Promise<unknown>) => void) | undefined;
}

export interface VerifyApiKeyError {
	message?: unknown;
	code: string;
	[key: string]: unknown;
}

export type VerifyApiKeyResult =
	| {
			valid: true;
			error: null;
			key: Omit<ApiKey, "key">;
	  }
	| {
			valid: false;
			error: VerifyApiKeyError;
			key: null;
	  };

const defaultRunInBackground = (promise: Promise<unknown>) => {
	promise.catch(() => {});
};

function requireAdapter(ctx: VerifyApiKeyContext): VerifyApiKeyAdapter {
	if (!ctx.adapter) {
		throw new BetterAuthError(
			"An adapter is required when using database storage for API keys.",
		);
	}
	return ctx.adapter;
}

export async function validateApiKey({
	key,
	ctx,
	lookupOpts,
	configurations,
	permissions,
	expectedConfigId,
	runCustomValidator,
}: {
	key: string;
	lookupOpts: PredefinedApiKeyOptions;
	configurations: PredefinedApiKeyOptions[];
	permissions?: Record<string, string[]> | undefined;
	ctx: VerifyApiKeyEndpointContext;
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
		const isValid = await opts.customAPIKeyValidator({
			ctx: ctx as GenericEndpointContext,
			key,
		});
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
					await requireAdapter(ctx.context).delete({
						model: API_KEY_TABLE_NAME,
						where: [{ field: "id", value: apiKey.id }],
					});
				} else if (opts.storage === "secondary-storage") {
					await deleteApiKey(ctx, apiKey, opts);
				} else {
					await requireAdapter(ctx.context).delete({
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

	if (permissions) {
		const apiKeyPermissions = apiKey.permissions
			? safeJSONParse<{
					[key: string]: string[];
				}>(apiKey.permissions)
			: null;

		if (!apiKeyPermissions) {
			throw APIError.from("UNAUTHORIZED", ERROR_CODES.KEY_NOT_FOUND);
		}
		const r = role(apiKeyPermissions as any);
		const result = r.authorize(permissions);
		if (!result.success) {
			throw APIError.from("UNAUTHORIZED", ERROR_CODES.KEY_NOT_FOUND);
		}
	}

	// A non-refillable key that is already exhausted is removed and rejected.
	if (apiKey.remaining === 0 && apiKey.refillAmount === null) {
		const deleteExhaustedKey = async () => {
			if (opts.storage === "secondary-storage" && opts.fallbackToDatabase) {
				await deleteApiKey(ctx, apiKey, opts);
				await requireAdapter(ctx.context).delete({
					model: API_KEY_TABLE_NAME,
					where: [{ field: "id", value: apiKey.id }],
				});
			} else if (opts.storage === "secondary-storage") {
				await deleteApiKey(ctx, apiKey, opts);
			} else {
				await requireAdapter(ctx.context).delete({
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
	ctx: VerifyApiKeyEndpointContext,
	apiKey: ApiKey,
	opts: PredefinedApiKeyOptions,
): Promise<ApiKey> {
	const adapter = requireAdapter(ctx.context);
	const row = await adapter.findOne<ApiKey>({
		model: API_KEY_TABLE_NAME,
		where: [{ field: "id", value: apiKey.id }],
	});
	if (!row) {
		throw APIError.from("UNAUTHORIZED", ERROR_CODES.INVALID_API_KEY);
	}

	const quota = claimRemaining(row);
	const rateLimit = claimRateLimit(row, opts);

	const claimed = await adapter.incrementOne<ApiKey>({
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
	ctx: VerifyApiKeyEndpointContext,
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

/**
 * Shared verification core used by both the standalone `verifyApiKey()` helper
 * and the `auth.api.verifyApiKey` server endpoint.
 */
export async function verifyApiKeyCore({
	key,
	configId,
	permissions,
	configurations,
	ctx,
	deleteExpiredKeys,
}: {
	key: string;
	configId?: string | undefined;
	permissions?: Record<string, string[]> | undefined;
	configurations: PredefinedApiKeyOptions[];
	ctx: VerifyApiKeyEndpointContext;
	deleteExpiredKeys: (
		ctx: ExpiredApiKeyCleanupContext,
		byPassLastCheckTime?: boolean | undefined,
	) => Promise<void>;
}): Promise<VerifyApiKeyResult> {
	// Use provided configId or fall back to default config
	const lookupOpts = resolveConfiguration(
		ctx.context,
		configurations,
		configId,
	);

	const lookupUsesDatabase =
		lookupOpts.storage === "database" ||
		(lookupOpts.storage === "secondary-storage" &&
			lookupOpts.fallbackToDatabase);
	if (lookupUsesDatabase) {
		requireAdapter(ctx.context);
	}

	// Scoped: lookup config is the key's config, so run the validator now.
	// Unscoped runs it inside validateApiKey once the key's config is known.
	if (configId !== undefined && lookupOpts.customAPIKeyValidator) {
		const isValid = await lookupOpts.customAPIKeyValidator({
			ctx: ctx as GenericEndpointContext,
			key,
		});
		if (!isValid) {
			return {
				valid: false,
				error: {
					message: ERROR_CODES.INVALID_API_KEY,
					code: "KEY_NOT_FOUND" as const,
				},
				key: null,
			};
		}
	}

	let apiKey: ApiKey | null = null;
	let opts: PredefinedApiKeyOptions;

	try {
		const result = await validateApiKey({
			key,
			permissions,
			ctx,
			lookupOpts,
			configurations,
			expectedConfigId: configId,
			// Scoped calls already ran the validator above with the right config.
			runCustomValidator: configId === undefined,
		});
		apiKey = result.apiKey;
		opts = result.opts;

		if (opts.deferUpdates && ctx.context.adapter) {
			ctx.context.runInBackground(
				deleteExpiredKeys({
					adapter: ctx.context.adapter,
					logger: ctx.context.logger,
				}).catch((err) => {
					ctx.context.logger.error("Failed to delete expired API keys:", err);
				}),
			);
		}
	} catch (error) {
		if (error instanceof BetterAuthError) {
			throw error;
		}
		ctx.context.logger.error("Failed to validate API key:", error);
		if (isAPIError(error)) {
			return {
				valid: false,
				error: {
					...error.body,
					message: error.body?.message,
					code: error.body?.code as string,
				},
				key: null,
			};
		}

		return {
			valid: false,
			error: {
				message: ERROR_CODES.INVALID_API_KEY,
				code: "INVALID_API_KEY" as const,
			},
			key: null,
		};
	}

	const { key: _, ...returningApiKey } = apiKey;

	// Migrate legacy double-stringified metadata if needed
	const migratedMetadata = await migrateDoubleStringifiedMetadata(
		ctx,
		apiKey,
		opts,
	);

	returningApiKey.permissions = returningApiKey.permissions
		? safeJSONParse<{
				[key: string]: string[];
			}>(returningApiKey.permissions)
		: null;

	return {
		valid: true,
		error: null,
		key: {
			...returningApiKey,
			metadata: migratedMetadata,
		} as Omit<ApiKey, "key">,
	};
}

/**
 * Verify an API key without constructing a full Better Auth instance.
 *
 * Designed for serverless and edge hot paths that only need to authenticate an
 * API key against the same database adapter (or secondary storage) and plugin
 * options used by `apiKey()`.
 */
export async function verifyApiKey(
	params: VerifyApiKeyParams,
): Promise<VerifyApiKeyResult> {
	const configurations = normalizeApiKeyConfigurations(params.options);
	const ctx: VerifyApiKeyEndpointContext = {
		context: {
			adapter: params.adapter,
			secondaryStorage: params.secondaryStorage,
			logger: params.logger ?? defaultLogger,
			runInBackground: params.runInBackground ?? defaultRunInBackground,
		},
	};

	return verifyApiKeyCore({
		key: params.key,
		configId: params.configId,
		permissions: params.permissions,
		configurations,
		ctx,
		deleteExpiredKeys: deleteAllExpiredApiKeys,
	});
}
