import type { SecondaryStorage } from "@better-auth/core/db";
import type { Where } from "@better-auth/core/db/adapter";
import { BetterAuthError } from "@better-auth/core/error";
import { getTestInstance } from "better-auth/test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { apiKey } from ".";
import type { ApiKey } from "./types";
import type { VerifyApiKeyAdapter } from "./verify";
import { API_KEY_ERROR_CODES, defaultKeyHasher, verifyApiKey } from "./verify";

function createInMemoryVerifyAdapter(initialRows: ApiKey[] = []): {
	adapter: VerifyApiKeyAdapter;
	rows: Map<string, ApiKey>;
} {
	const rows = new Map<string, ApiKey>(
		initialRows.map((row) => [row.id, { ...row }]),
	);

	const matchesClause = (row: Record<string, any>, clause: Where) => {
		const val = row[clause.field];
		const target = clause.value;
		const op = clause.operator ?? "eq";
		const toComparable = (v: unknown) => (v instanceof Date ? v.getTime() : v);

		switch (op) {
			case "eq":
				return toComparable(val) === toComparable(target);
			case "ne":
				return toComparable(val) !== toComparable(target);
			case "gt":
				return (
					val != null &&
					target != null &&
					(toComparable(val) as number) > (toComparable(target) as number)
				);
			case "gte":
				return (
					val != null &&
					target != null &&
					(toComparable(val) as number) >= (toComparable(target) as number)
				);
			case "lt":
				return (
					val != null &&
					target != null &&
					(toComparable(val) as number) < (toComparable(target) as number)
				);
			case "lte":
				return (
					val != null &&
					target != null &&
					(toComparable(val) as number) <= (toComparable(target) as number)
				);
			default:
				return false;
		}
	};

	const matchesWhere = (row: Record<string, any>, where: Where[]) => {
		const ands = where.filter(
			(clause) => (clause.connector ?? "AND") === "AND",
		);
		const ors = where.filter((clause) => clause.connector === "OR");
		return (
			ands.every((clause) => matchesClause(row, clause)) &&
			(ors.length === 0 || ors.some((clause) => matchesClause(row, clause)))
		);
	};

	const adapter: VerifyApiKeyAdapter = {
		async findOne({ where }) {
			for (const row of rows.values()) {
				if (matchesWhere(row, where)) {
					return { ...row } as any;
				}
			}
			return null;
		},
		async update({ where, update }) {
			for (const [id, row] of rows.entries()) {
				if (matchesWhere(row, where)) {
					const updated = { ...row, ...(update as Partial<ApiKey>) };
					rows.set(id, updated);
					return { ...updated } as any;
				}
			}
			return null;
		},
		async delete({ where }) {
			for (const [id, row] of rows.entries()) {
				if (matchesWhere(row, where)) {
					rows.delete(id);
					return;
				}
			}
		},
		async deleteMany({ where }) {
			let deleted = 0;
			for (const [id, row] of rows.entries()) {
				if (matchesWhere(row, where)) {
					rows.delete(id);
					deleted++;
				}
			}
			return deleted;
		},
		async incrementOne({ where, increment, set }) {
			for (const [id, row] of rows.entries()) {
				if (matchesWhere(row, where)) {
					const updated: Record<string, any> = {
						...row,
						...(set as Partial<ApiKey>),
					};
					for (const [field, delta] of Object.entries(increment)) {
						updated[field] = ((row as Record<string, any>)[field] ?? 0) + delta;
					}
					rows.set(id, updated as ApiKey);
					return { ...updated } as any;
				}
			}
			return null;
		},
	};

	return { adapter, rows };
}

function createInMemorySecondaryStorage(): {
	storage: SecondaryStorage;
	store: Map<string, string>;
} {
	const store = new Map<string, string>();
	const storage: SecondaryStorage = {
		async get(key) {
			return store.get(key) ?? null;
		},
		async set(key, value) {
			store.set(key, value);
		},
		async delete(key) {
			store.delete(key);
		},
		async getAndDelete(key) {
			const val = store.get(key) ?? null;
			store.delete(key);
			return val;
		},
		async increment(key) {
			const next = Number(store.get(key) ?? "0") + 1;
			store.set(key, String(next));
			return next;
		},
	};
	return { storage, store };
}

async function makeStoredKey(
	rawKey: string,
	overrides: Partial<ApiKey> = {},
	{ hashed = true }: { hashed?: boolean } = {},
): Promise<ApiKey> {
	const now = new Date();
	return {
		id: overrides.id ?? "key-1",
		configId: overrides.configId ?? "default",
		name: overrides.name ?? "Test Key",
		start: overrides.start ?? rawKey.slice(0, 6),
		prefix: overrides.prefix ?? null,
		key: hashed ? await defaultKeyHasher(rawKey) : rawKey,
		referenceId: overrides.referenceId ?? "user-1",
		refillInterval: overrides.refillInterval ?? null,
		refillAmount: overrides.refillAmount ?? null,
		lastRefillAt: overrides.lastRefillAt ?? null,
		enabled: overrides.enabled ?? true,
		rateLimitEnabled: overrides.rateLimitEnabled ?? true,
		rateLimitTimeWindow: overrides.rateLimitTimeWindow ?? 60_000,
		rateLimitMax: overrides.rateLimitMax ?? 5,
		requestCount: overrides.requestCount ?? 0,
		remaining: overrides.remaining ?? null,
		lastRequest: overrides.lastRequest ?? null,
		expiresAt: overrides.expiresAt ?? null,
		createdAt: overrides.createdAt ?? now,
		updatedAt: overrides.updatedAt ?? now,
		metadata: overrides.metadata ?? null,
		permissions: overrides.permissions ?? null,
	};
}

describe("standalone verifyApiKey (@better-auth/api-key/verify)", () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	it("verifies a key created by a Better Auth instance using only the adapter and options", async () => {
		const pluginOptions = {
			enableMetadata: true,
			permissions: {
				defaultPermissions: {
					files: ["read", "write"],
				},
			},
		};
		const { auth, signInWithTestUser } = await getTestInstance({
			plugins: [apiKey(pluginOptions)],
		});
		const { headers, user } = await signInWithTestUser();
		const created = await auth.api.createApiKey({
			body: {
				name: "standalone-test",
				metadata: { env: "edge" },
			},
			headers,
		});

		const ctx = await auth.$context;
		const result = await verifyApiKey({
			key: created.key,
			adapter: ctx.adapter,
			options: pluginOptions,
			permissions: { files: ["read"] },
		});

		expect(result.valid).toBe(true);
		expect(result.error).toBeNull();
		expect(result.key).not.toBeNull();
		expect(result.key?.id).toBe(created.id);
		expect(result.key?.referenceId).toBe(user.id);
		expect(result.key?.metadata).toEqual({ env: "edge" });
		expect(result.key?.permissions).toEqual({ files: ["read", "write"] });
		expect(result.key?.requestCount).toBe(1);
		expect("key" in (result.key ?? {})).toBe(false);
	});

	it("works with a minimal custom VerifyApiKeyAdapter without any Better Auth instance", async () => {
		const rawKey = "sk_standalone_valid_key_1234567890";
		const stored = await makeStoredKey(rawKey, {
			permissions: JSON.stringify({ posts: ["read"] }) as any,
			metadata: { tier: "pro" },
		});
		const { adapter } = createInMemoryVerifyAdapter([stored]);

		const result = await verifyApiKey({
			key: rawKey,
			adapter,
			permissions: { posts: ["read"] },
		});

		expect(result.valid).toBe(true);
		expect(result.error).toBeNull();
		expect(result.key?.id).toBe("key-1");
		expect(result.key?.requestCount).toBe(1);
		expect(result.key?.lastRequest).toBeInstanceOf(Date);
		expect(result.key?.permissions).toEqual({ posts: ["read"] });
		expect(result.key?.metadata).toEqual({ tier: "pro" });
	});

	it("rejects an unknown key with INVALID_API_KEY and logs to the provided logger", async () => {
		const { adapter } = createInMemoryVerifyAdapter();
		const logger = { error: vi.fn(), warn: vi.fn() };

		const result = await verifyApiKey({
			key: "sk_nonexistent",
			adapter,
			logger,
		});

		expect(result.valid).toBe(false);
		expect(result.key).toBeNull();
		expect(result.error?.code).toBe(API_KEY_ERROR_CODES.INVALID_API_KEY.code);
		expect(logger.error).toHaveBeenCalled();
	});

	it("rejects a disabled key with KEY_DISABLED", async () => {
		const rawKey = "sk_disabled_key";
		const stored = await makeStoredKey(rawKey, { enabled: false });
		const { adapter } = createInMemoryVerifyAdapter([stored]);

		const result = await verifyApiKey({
			key: rawKey,
			adapter,
			logger: { error: vi.fn(), warn: vi.fn() },
		});

		expect(result.valid).toBe(false);
		expect(result.key).toBeNull();
		expect(result.error?.code).toBe(API_KEY_ERROR_CODES.KEY_DISABLED.code);
	});

	it("rejects and deletes an expired key with KEY_EXPIRED", async () => {
		const rawKey = "sk_expired_key";
		const stored = await makeStoredKey(rawKey, {
			expiresAt: new Date(Date.now() - 10_000),
		});
		const { adapter, rows } = createInMemoryVerifyAdapter([stored]);

		const result = await verifyApiKey({
			key: rawKey,
			adapter,
			logger: { error: vi.fn(), warn: vi.fn() },
		});

		expect(result.valid).toBe(false);
		expect(result.key).toBeNull();
		expect(result.error?.code).toBe(API_KEY_ERROR_CODES.KEY_EXPIRED.code);
		expect(rows.has(stored.id)).toBe(false);
	});

	it("defers expired key deletion via runInBackground when deferUpdates is true", async () => {
		const rawKey = "sk_expired_deferred_key";
		const stored = await makeStoredKey(rawKey, {
			expiresAt: new Date(Date.now() - 10_000),
		});
		const { adapter, rows } = createInMemoryVerifyAdapter([stored]);
		const backgroundTasks: Promise<unknown>[] = [];

		const result = await verifyApiKey({
			key: rawKey,
			adapter,
			options: { deferUpdates: true },
			logger: { error: vi.fn(), warn: vi.fn() },
			runInBackground: (promise) => {
				backgroundTasks.push(promise);
			},
		});

		expect(result.valid).toBe(false);
		expect(result.error?.code).toBe(API_KEY_ERROR_CODES.KEY_EXPIRED.code);
		expect(backgroundTasks.length).toBe(1);
		await Promise.all(backgroundTasks);
		expect(rows.has(stored.id)).toBe(false);
	});

	it("rejects keys lacking required permissions with KEY_NOT_FOUND", async () => {
		const rawKey = "sk_limited_perms";
		const stored = await makeStoredKey(rawKey, {
			permissions: JSON.stringify({ files: ["read"] }) as any,
		});
		const { adapter } = createInMemoryVerifyAdapter([stored]);

		const result = await verifyApiKey({
			key: rawKey,
			adapter,
			permissions: { files: ["write"] },
			logger: { error: vi.fn(), warn: vi.fn() },
		});

		expect(result.valid).toBe(false);
		expect(result.key).toBeNull();
		expect(result.error?.code).toBe(API_KEY_ERROR_CODES.KEY_NOT_FOUND.code);
	});

	it("enforces rate limits and resets after the time window passes", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));

		const rawKey = "sk_rate_limited";
		const stored = await makeStoredKey(rawKey, {
			rateLimitEnabled: true,
			rateLimitMax: 2,
			rateLimitTimeWindow: 1000,
		});
		const { adapter } = createInMemoryVerifyAdapter([stored]);
		const logger = { error: vi.fn(), warn: vi.fn() };

		const r1 = await verifyApiKey({ key: rawKey, adapter, logger });
		const r2 = await verifyApiKey({ key: rawKey, adapter, logger });
		const r3 = await verifyApiKey({ key: rawKey, adapter, logger });

		expect(r1.valid).toBe(true);
		expect(r1.key?.requestCount).toBe(1);
		expect(r2.valid).toBe(true);
		expect(r2.key?.requestCount).toBe(2);
		expect(r3.valid).toBe(false);
		expect(r3.error?.code).toBe("RATE_LIMITED");
		expect(
			(r3.error?.details as { tryAgainIn?: number })?.tryAgainIn,
		).toBeGreaterThan(0);

		vi.advanceTimersByTime(1500);
		const r4 = await verifyApiKey({ key: rawKey, adapter, logger });
		expect(r4.valid).toBe(true);
		expect(r4.key?.requestCount).toBe(1);
	});

	it("tracks remaining quota, deletes exhausted keys, and refills when due", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));

		const nonRefillKey = "sk_quota_no_refill";
		const stored1 = await makeStoredKey(nonRefillKey, {
			id: "quota-1",
			remaining: 1,
			refillAmount: null,
			refillInterval: null,
			rateLimitEnabled: false,
		});

		const refillKey = "sk_quota_refill";
		const stored2 = await makeStoredKey(refillKey, {
			id: "quota-2",
			remaining: 0,
			refillAmount: 3,
			refillInterval: 1000,
			lastRefillAt: new Date("2025-12-31T23:59:58.000Z"),
			rateLimitEnabled: false,
		});

		const { adapter, rows } = createInMemoryVerifyAdapter([stored1, stored2]);
		const logger = { error: vi.fn(), warn: vi.fn() };

		const ok = await verifyApiKey({ key: nonRefillKey, adapter, logger });
		expect(ok.valid).toBe(true);
		expect(ok.key?.remaining).toBe(0);

		const exhausted = await verifyApiKey({
			key: nonRefillKey,
			adapter,
			logger,
		});
		expect(exhausted.valid).toBe(false);
		expect(exhausted.error?.code).toBe(API_KEY_ERROR_CODES.USAGE_EXCEEDED.code);
		expect(rows.has("quota-1")).toBe(false);

		const refilled = await verifyApiKey({ key: refillKey, adapter, logger });
		expect(refilled.valid).toBe(true);
		expect(refilled.key?.remaining).toBe(2);
	});

	it("supports disableKeyHashing option", async () => {
		const rawKey = "sk_plaintext_key";
		const stored = await makeStoredKey(rawKey, {}, { hashed: false });
		const { adapter } = createInMemoryVerifyAdapter([stored]);

		const result = await verifyApiKey({
			key: rawKey,
			adapter,
			options: { disableKeyHashing: true },
		});

		expect(result.valid).toBe(true);
		expect(result.key?.id).toBe(stored.id);
	});

	it("supports multiple configurations with configId scoping and customAPIKeyValidator", async () => {
		const rawKey = "sk_billing_12345";
		const stored = await makeStoredKey(rawKey, {
			id: "billing-key",
			configId: "billing",
		});
		const { adapter } = createInMemoryVerifyAdapter([stored]);
		const validator = vi.fn(({ key }: { key: string }) =>
			key.startsWith("sk_billing_"),
		);
		const logger = { error: vi.fn(), warn: vi.fn() };

		const configs = [
			{ configId: "default" },
			{
				configId: "billing",
				customAPIKeyValidator: validator,
			},
		];

		// Wrong configId is rejected
		const wrongScope = await verifyApiKey({
			key: rawKey,
			adapter,
			options: configs,
			configId: "default",
			logger,
		});
		expect(wrongScope.valid).toBe(false);
		expect(wrongScope.error?.code).toBe(
			API_KEY_ERROR_CODES.INVALID_API_KEY.code,
		);

		// Matching configId runs validator and succeeds
		const rightScope = await verifyApiKey({
			key: rawKey,
			adapter,
			options: configs,
			configId: "billing",
			logger,
		});
		expect(rightScope.valid).toBe(true);
		expect(validator).toHaveBeenCalledTimes(1);

		// Unscoped also resolves key's config and runs validator
		const unscoped = await verifyApiKey({
			key: rawKey,
			adapter,
			options: configs,
			logger,
		});
		expect(unscoped.valid).toBe(true);
		expect(validator).toHaveBeenCalledTimes(2);
	});

	it("verifies keys in secondary-storage-only mode without an adapter", async () => {
		const rawKey = "sk_secondary_only";
		const stored = await makeStoredKey(rawKey, {
			id: "sec-1",
			rateLimitMax: 2,
		});
		const { storage, store } = createInMemorySecondaryStorage();
		store.set(
			`api-key:${stored.key}`,
			JSON.stringify({
				...stored,
				createdAt: stored.createdAt.toISOString(),
				updatedAt: stored.updatedAt.toISOString(),
				expiresAt: null,
				lastRefillAt: null,
				lastRequest: null,
			}),
		);

		const result = await verifyApiKey({
			key: rawKey,
			secondaryStorage: storage,
			options: { storage: "secondary-storage" },
		});

		expect(result.valid).toBe(true);
		expect(result.key?.id).toBe("sec-1");
		expect(result.key?.requestCount).toBe(1);

		// Also works with options.customStorage
		const resultCustom = await verifyApiKey({
			key: rawKey,
			options: {
				storage: "secondary-storage",
				customStorage: storage,
			},
		});
		expect(resultCustom.valid).toBe(true);
		expect(resultCustom.key?.requestCount).toBe(2);
	});

	it("falls back to database in secondary-storage mode with fallbackToDatabase", async () => {
		const rawKey = "sk_fallback_db";
		const stored = await makeStoredKey(rawKey, { id: "fb-1" });
		const { adapter } = createInMemoryVerifyAdapter([stored]);
		const { storage, store } = createInMemorySecondaryStorage();

		const result = await verifyApiKey({
			key: rawKey,
			adapter,
			secondaryStorage: storage,
			options: {
				storage: "secondary-storage",
				fallbackToDatabase: true,
			},
		});

		expect(result.valid).toBe(true);
		expect(result.key?.id).toBe("fb-1");
		expect(store.has(`api-key:${stored.key}`)).toBe(true);
	});

	it("throws BetterAuthError when database storage is used without an adapter", async () => {
		await expect(
			verifyApiKey({
				key: "sk_missing_adapter",
			}),
		).rejects.toThrow(BetterAuthError);

		await expect(
			verifyApiKey({
				key: "sk_missing_adapter_fallback",
				options: {
					storage: "secondary-storage",
					fallbackToDatabase: true,
				},
			}),
		).rejects.toThrow(BetterAuthError);
	});

	it("migrates legacy double-stringified metadata during verification", async () => {
		const rawKey = "sk_legacy_meta";
		const stored = await makeStoredKey(rawKey, {
			id: "meta-1",
			metadata: JSON.stringify({ plan: "legacy" }) as any,
		});
		const { adapter, rows } = createInMemoryVerifyAdapter([stored]);

		const result = await verifyApiKey({
			key: rawKey,
			adapter,
		});

		expect(result.valid).toBe(true);
		expect(result.key?.metadata).toEqual({ plan: "legacy" });
		expect(rows.get("meta-1")?.metadata).toEqual({ plan: "legacy" });
	});
	it("rejects a key that expires between the initial check and the atomic claim", async () => {
		const rawKey = "sk_expires_during_claim";
		const stored = await makeStoredKey(rawKey, {
			expiresAt: new Date(Date.now() + 60_000),
			rateLimitEnabled: false,
		});
		const { adapter, rows } = createInMemoryVerifyAdapter([stored]);
		let reads = 0;
		const originalFindOne = adapter.findOne.bind(adapter);
		adapter.findOne = async <T>(
			args: Parameters<typeof originalFindOne>[0],
		) => {
			const row = await originalFindOne<T>(args);
			reads++;
			// The lookup sees a valid key. Expire the stored row before the claim write.
			if (reads === 2 && row) {
				const current = rows.get(stored.id);
				if (current) {
					rows.set(stored.id, {
						...current,
						expiresAt: new Date(Date.now() - 1_000),
					});
				}
			}
			return row;
		};

		const result = await verifyApiKey({
			key: rawKey,
			adapter,
			logger: { error: vi.fn(), warn: vi.fn() },
		});

		expect(result.valid).toBe(false);
		expect(result.error?.code).toBe(API_KEY_ERROR_CODES.KEY_EXPIRED.code);
		expect(rows.has(stored.id)).toBe(false);
	});

	it("finds an unscoped key whose configuration uses different hashing", async () => {
		const rawKey = "sk_plaintext_billing";
		const stored = await makeStoredKey(
			rawKey,
			{ id: "billing-plain", configId: "billing" },
			{ hashed: false },
		);
		const { adapter } = createInMemoryVerifyAdapter([stored]);

		const result = await verifyApiKey({
			key: rawKey,
			adapter,
			options: [
				{ configId: "default" },
				{ configId: "billing", disableKeyHashing: true },
			],
		});

		expect(result.valid).toBe(true);
		expect(result.key?.id).toBe("billing-plain");
		expect(result.key?.configId).toBe("billing");
	});

	it("finds an unscoped key stored only in another configuration's secondary storage", async () => {
		const rawKey = "sk_secondary_billing";
		const stored = await makeStoredKey(rawKey, {
			id: "billing-secondary",
			configId: "billing",
		});
		const { storage, store } = createInMemorySecondaryStorage();
		store.set(
			`api-key:${stored.key}`,
			JSON.stringify({
				...stored,
				createdAt: stored.createdAt.toISOString(),
				updatedAt: stored.updatedAt.toISOString(),
				expiresAt: null,
				lastRefillAt: null,
				lastRequest: null,
			}),
		);
		const { adapter } = createInMemoryVerifyAdapter();

		const result = await verifyApiKey({
			key: rawKey,
			adapter,
			secondaryStorage: storage,
			options: [
				{ configId: "default" },
				{ configId: "billing", storage: "secondary-storage" },
			],
		});

		expect(result.valid).toBe(true);
		expect(result.key?.id).toBe("billing-secondary");
	});

	it("forwards a caller-supplied context to customAPIKeyValidator", async () => {
		const rawKey = "sk_validator_ctx";
		const stored = await makeStoredKey(rawKey);
		const { adapter } = createInMemoryVerifyAdapter([stored]);
		const marker = { source: "caller" };
		const validator = vi.fn(
			({ ctx }: { ctx: { context: { internalAdapter?: unknown } } }) => {
				if (!ctx.context.internalAdapter) {
					throw new TypeError("missing internalAdapter");
				}
				return ctx.context.internalAdapter === marker;
			},
		);

		const withoutCtx = await verifyApiKey({
			key: rawKey,
			adapter,
			options: { customAPIKeyValidator: validator as any },
		}).catch((error) => error);
		expect(withoutCtx).toBeInstanceOf(TypeError);

		const withCtx = await verifyApiKey({
			key: rawKey,
			adapter,
			options: { customAPIKeyValidator: validator as any },
			ctx: { context: { internalAdapter: marker } } as any,
		});
		expect(withCtx.valid).toBe(true);
		expect(validator).toHaveBeenCalled();
	});

	it("does not let one adapter's expired-key cleanup throttle another adapter", async () => {
		const rawA = "sk_cleanup_a";
		const rawB = "sk_cleanup_b";
		const liveA = await makeStoredKey(rawA, { id: "live-a" });
		const liveB = await makeStoredKey(rawB, { id: "live-b" });
		const expiredA = await makeStoredKey("sk_old_a", {
			id: "expired-a",
			expiresAt: new Date(Date.now() - 5_000),
		});
		const expiredB = await makeStoredKey("sk_old_b", {
			id: "expired-b",
			expiresAt: new Date(Date.now() - 5_000),
		});
		const a = createInMemoryVerifyAdapter([liveA, expiredA]);
		const b = createInMemoryVerifyAdapter([liveB, expiredB]);
		const background: Promise<unknown>[] = [];
		const runInBackground = (promise: Promise<unknown>) => {
			background.push(promise);
		};

		const first = await verifyApiKey({
			key: rawA,
			adapter: a.adapter,
			options: { deferUpdates: true },
			runInBackground,
		});
		const second = await verifyApiKey({
			key: rawB,
			adapter: b.adapter,
			options: { deferUpdates: true },
			runInBackground,
		});
		await Promise.all(background);

		expect(first.valid).toBe(true);
		expect(second.valid).toBe(true);
		expect(a.rows.has("expired-a")).toBe(false);
		expect(b.rows.has("expired-b")).toBe(false);
	});

	it("rethrows the original customAPIKeyValidator error on scoped standalone calls", async () => {
		const rawKey = "sk_scoped_validator_error";
		const stored = await makeStoredKey(rawKey, {
			id: "scoped-validator",
			configId: "billing",
		});
		const { adapter } = createInMemoryVerifyAdapter([stored]);
		const original = new TypeError("missing internalAdapter");

		const error = await verifyApiKey({
			key: rawKey,
			adapter,
			configId: "billing",
			options: [
				{ configId: "default" },
				{
					configId: "billing",
					customAPIKeyValidator: () => {
						throw original;
					},
				},
			],
		}).catch((caught) => caught);

		expect(error).toBe(original);
		expect(error).toBeInstanceOf(TypeError);
		expect(error.message).toBe("missing internalAdapter");
	});

	it("rejects a secondary-storage key that expires before the usage write is accepted", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));

		const rawKey = "sk_secondary_expires_during_claim";
		const stored = await makeStoredKey(rawKey, {
			id: "sec-expire",
			expiresAt: new Date("2026-01-01T00:00:10.000Z"),
			rateLimitEnabled: false,
		});
		const { storage, store } = createInMemorySecondaryStorage();
		store.set(
			`api-key:${stored.key}`,
			JSON.stringify({
				...stored,
				createdAt: stored.createdAt.toISOString(),
				updatedAt: stored.updatedAt.toISOString(),
				expiresAt: stored.expiresAt?.toISOString() ?? null,
				lastRefillAt: null,
				lastRequest: null,
			}),
		);

		const originalSet = storage.set.bind(storage);
		storage.set = async (key, value, ttl) => {
			await originalSet(key, value, ttl);
			vi.setSystemTime(new Date("2026-01-01T00:00:11.000Z"));
		};

		const result = await verifyApiKey({
			key: rawKey,
			secondaryStorage: storage,
			options: { storage: "secondary-storage" },
			logger: { error: vi.fn(), warn: vi.fn() },
		});

		expect(result.valid).toBe(false);
		expect(result.error?.code).toBe(API_KEY_ERROR_CODES.KEY_EXPIRED.code);
	});

	it("does not accept a deferred secondary-storage key that expired before acceptance", async () => {
		const rawKey = "sk_secondary_deferred_expired";
		const stored = await makeStoredKey(rawKey, {
			id: "sec-deferred",
			expiresAt: new Date(Date.now() + 60_000),
			rateLimitEnabled: false,
		});
		const { storage, store } = createInMemorySecondaryStorage();
		store.set(
			`api-key:${stored.key}`,
			JSON.stringify({
				...stored,
				createdAt: stored.createdAt.toISOString(),
				updatedAt: stored.updatedAt.toISOString(),
				expiresAt: stored.expiresAt?.toISOString() ?? null,
				lastRefillAt: null,
				lastRequest: null,
			}),
		);

		let reads = 0;
		const originalGet = storage.get.bind(storage);
		storage.get = async (key) => {
			const value = await originalGet(key);
			reads++;
			if (reads === 1 && typeof value === "string") {
				const parsed = JSON.parse(value) as Record<string, unknown>;
				store.set(
					key,
					JSON.stringify({
						...parsed,
						expiresAt: new Date(Date.now() - 1_000).toISOString(),
					}),
				);
			}
			return value;
		};

		const background: Promise<unknown>[] = [];
		const result = await verifyApiKey({
			key: rawKey,
			secondaryStorage: storage,
			options: { storage: "secondary-storage", deferUpdates: true },
			logger: { error: vi.fn(), warn: vi.fn() },
			runInBackground: (promise) => {
				background.push(promise);
			},
		});
		await Promise.all(background);

		expect(result.valid).toBe(false);
		expect(result.error?.code).toBe(API_KEY_ERROR_CODES.KEY_EXPIRED.code);
	});
});
