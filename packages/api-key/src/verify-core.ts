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
	/**
	 * Full endpoint context forwarded to `customAPIKeyValidator`.
	 * The server endpoint supplies its own context. Standalone callers can pass
	 * one through `verifyApiKey({ ctx })` when a validator reads request fields.
	 */
	validatorContext?: GenericEndpointContext | undefined;
	/**
	 * True when verification runs through the standalone helper.
	 */
	standalone?: boolean | undefined;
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
	/**
	 * Optional Better Auth endpoint context forwarded to `customAPIKeyValidator`.
	 *
	 * Standalone verification only has the adapter, logger, secondary storage and
	 * background runner. Pass the real endpoint context when a validator reads
	 * fields such as `ctx.context.internalAdapter` or `ctx.context.options`.
	 */
	ctx?: GenericEndpointContext | undefined;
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

function lookupNeedsAdapter(opts: PredefinedApiKeyOptions): boolean {
	return (
		opts.storage === "database" ||
		(opts.storage === "secondary-storage" && opts.fallbackToDatabase)
	);
}

async function lookupApiKeyWithConfig(
	ctx: VerifyApiKeyEndpointContext,
	key: string,
	opts: PredefinedApiKeyOptions,
): Promise<ApiKey | null> {
	if (lookupNeedsAdapter(opts) && !ctx.context.adapter) {
		return null;
	}
	const hashedKey = opts.disableKeyHashing ? key : await defaultKeyHasher(key);
	return getApiKey(ctx, hashedKey, opts);
}

/**
 * Look up a key for verification.
 *
 * Scoped calls use the requested configuration. Unscoped calls try the default
 * configuration first, then the other configurations, so a key stored with a
 * different hash or storage backend can still be found and then validated
 * against its own configuration.
 */
async function findApiKeyForVerification({
	key,
	ctx,
	lookupOpts,
	configurations,
	expectedConfigId,
}: {
	key: string;
	ctx: VerifyApiKeyEndpointContext;
	lookupOpts: PredefinedApiKeyOptions;
	configurations: PredefinedApiKeyOptions[];
	expectedConfigId?: string | undefined;
}): Promise<ApiKey | null> {
	if (expectedConfigId !== undefined || configurations.length <= 1) {
		return lookupApiKeyWithConfig(ctx, key, lookupOpts);
	}

	const ordered = [
		lookupOpts,
		...configurations.filter((candidate) => candidate !== lookupOpts),
	];
	const seen = new Set<string>();
	for (const candidate of ordered) {
		const id = candidate.configId || "default";
		if (seen.has(id)) continue;
		seen.add(id);
		const found = await lookupApiKeyWithConfig(ctx, key, candidate);
		if (found) return found;
	}
	return null;
}

class StandaloneValidatorError extends Error {
	readonly causeError: unknown;
	constructor(causeError: unknown) {
		super("customAPIKeyValidator failed during standalone verification");
		this.name = "StandaloneValidatorError";
		this.causeError = causeError;
	}
}

async function runCustomAPIKeyValidator(
	validator: NonNullable<PredefinedApiKeyOptions["customAPIKeyValidator"]>,
	ctx: VerifyApiKeyEndpointContext,
	key: string,
): Promise<boolean> {
	const validatorCtx = ctx.validatorContext ?? (ctx as GenericEndpointContext);
	try {
		return await validator({ ctx: validatorCtx, key });
	} catch (error) {
		if (
			ctx.standalone &&
			!ctx.validatorContext &&
			!isAPIError(error) &&
			!(error instanceof BetterAuthError)
		) {
			throw new StandaloneValidatorError(error);
		}
		throw error;
	}
}

function isExpired(apiKey: ApiKey, now = Date.now()): boolean {
	if (!apiKey.expiresAt) return false;
	return now > new Date(apiKey.expiresAt).getTime();
}

async function deleteExpiredApiKey(
	ctx: VerifyApiKeyEndpointContext,
	apiKey: ApiKey,
	opts: PredefinedApiKeyOptions,
): Promise<void> {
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
}

function expirationGuard(now: Date): Where[] {
	// A key is expired only when now > expiresAt, so expiresAt === now is valid.
	// OR clauses combine as: (all AND clauses) AND (expiresAt is null OR expiresAt >= now).
	return [
		{ field: "expiresAt", value: null, connector: "OR" },
		{ field: "expiresAt", operator: "gte", value: now, connector: "OR" },
	];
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
	const apiKey = await findApiKeyForVerification({
		key,
		ctx,
		lookupOpts,
		configurations,
		expectedConfigId,
	});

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
		const isValid = await runCustomAPIKeyValidator(
			opts.customAPIKeyValidator,
			ctx,
			key,
		);
		if (!isValid) {
			throw APIError.from("UNAUTHORIZED", ERROR_CODES.KEY_NOT_FOUND);
		}
	}

	if (apiKey.enabled === false) {
		throw APIError.from("UNAUTHORIZED", ERROR_CODES.KEY_DISABLED);
	}

	if (isExpired(apiKey)) {
		await deleteExpiredApiKey(ctx, apiKey, opts);
		throw APIError.from("UNAUTHORIZED", ERROR_CODES.KEY_EXPIRED);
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

	if (isExpired(row)) {
		await deleteExpiredApiKey(ctx, row, opts);
		throw APIError.from("UNAUTHORIZED", ERROR_CODES.KEY_EXPIRED);
	}

	const quota = claimRemaining(row);
	const rateLimit = claimRateLimit(row, opts);

	const claimed = await adapter.incrementOne<ApiKey>({
		model: API_KEY_TABLE_NAME,
		where: [
			{ field: "id", value: apiKey.id },
			...quota.where,
			...rateLimit.where,
			...expirationGuard(new Date()),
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
	if (isExpired(apiKey)) {
		await deleteExpiredApiKey(ctx, apiKey, opts);
		throw APIError.from("UNAUTHORIZED", ERROR_CODES.KEY_EXPIRED);
	}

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

	const readAcceptableSecondaryKey = async (): Promise<ApiKey> => {
		const fresh = await getApiKey(ctx, apiKey.key, opts);
		if (!fresh) {
			throw APIError.from("UNAUTHORIZED", ERROR_CODES.INVALID_API_KEY);
		}
		if (isExpired(fresh)) {
			await deleteExpiredApiKey(ctx, fresh, opts);
			throw APIError.from("UNAUTHORIZED", ERROR_CODES.KEY_EXPIRED);
		}
		return fresh;
	};

	const performUpdate = async (): Promise<ApiKey> => {
		const fresh = await readAcceptableSecondaryKey();
		const merged: ApiKey = { ...fresh, ...mutations };
		await setApiKey(ctx, merged, opts);
		// setApiKey is not an expiry-guarded compare-and-set. SecondaryStorage
		// has no conditional write, so re-read at the acceptance boundary and
		// reject if the key expired or disappeared while the usage write ran.
		const accepted = await getApiKey(ctx, apiKey.key, opts);
		if (!accepted) {
			throw APIError.from("UNAUTHORIZED", ERROR_CODES.INVALID_API_KEY);
		}
		if (isExpired(accepted)) {
			await deleteExpiredApiKey(ctx, accepted, opts);
			throw APIError.from("UNAUTHORIZED", ERROR_CODES.KEY_EXPIRED);
		}
		return accepted;
	};

	if (opts.deferUpdates) {
		// Deferred writes return before the background update finishes, so the
		// expiry check has to happen synchronously before accepting the key.
		const fresh = await readAcceptableSecondaryKey();
		ctx.context.runInBackground(
			performUpdate().catch((error) => {
				ctx.context.logger.error("Failed to update API key:", error);
			}),
		);
		return { ...fresh, ...mutations };
	}

	return performUpdate();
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

	const lookupUsesDatabase = lookupNeedsAdapter(lookupOpts);
	const unscopedCanSearchWithoutAdapter =
		configId === undefined &&
		configurations.some((candidate) => !lookupNeedsAdapter(candidate));
	if (lookupUsesDatabase && !unscopedCanSearchWithoutAdapter) {
		requireAdapter(ctx.context);
	}

	// Scoped: lookup config is the key's config, so run the validator now.
	// Unscoped runs it inside validateApiKey once the key's config is known.
	if (configId !== undefined && lookupOpts.customAPIKeyValidator) {
		let isValid: boolean;
		try {
			isValid = await runCustomAPIKeyValidator(
				lookupOpts.customAPIKeyValidator,
				ctx,
				key,
			);
		} catch (error) {
			// This scoped call runs before the verification try/catch, so restore
			// the validator's original error here instead of leaking the wrapper.
			if (error instanceof StandaloneValidatorError) {
				throw error.causeError;
			}
			throw error;
		}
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
		if (
			error instanceof BetterAuthError ||
			error instanceof StandaloneValidatorError
		) {
			throw error instanceof StandaloneValidatorError
				? error.causeError
				: error;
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
		validatorContext: params.ctx,
		standalone: true,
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
