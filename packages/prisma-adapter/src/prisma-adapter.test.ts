import type { BetterAuthOptions } from "@better-auth/core";
import { describe, expect, it, vi } from "vitest";
import { prismaAdapter } from "./prisma-adapter";

describe("prisma-adapter", () => {
	const createTestAdapter = (prisma: Record<string, unknown>) =>
		prismaAdapter(prisma as never, {
			provider: "sqlite",
		})({} as BetterAuthOptions);

	// incrementOne mutates numeric counters; declare the fields it touches on an
	// existing model so the factory's where/input transforms recognize them.
	const createCounterAdapter = (
		prisma: Record<string, unknown>,
		provider: "sqlite" | "mysql" = "sqlite",
	) =>
		prismaAdapter(prisma as never, {
			provider,
		})({
			verification: {
				additionalFields: {
					remaining: { type: "number" },
					lastRefill: { type: "number", required: false },
				},
			},
		} as BetterAuthOptions);

	it("should create prisma adapter", () => {
		const prisma = {
			$transaction: vi.fn(),
		};
		const adapter = prismaAdapter(prisma as never, {
			provider: "sqlite",
		});
		expect(adapter).toBeDefined();
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/12071
	 */
	it("reports which models key rows by ObjectId", () => {
		const idField = (nativeType: [string, unknown[]] | null) => ({
			name: "id",
			kind: "scalar",
			isId: true,
			nativeType,
		});
		const adapter = prismaAdapter(
			{
				$transaction: vi.fn(),
				_runtimeDataModel: {
					models: {
						Verification: { fields: [idField(["ObjectId", []])] },
						Identity: { fields: [idField(["ObjectId", []])] },
						User: { fields: [idField(null)] },
					},
				},
			} as never,
			{ provider: "mongodb" },
		)({ account: { modelName: "identity" } } as BetterAuthOptions);
		const usesObjectIdKey = adapter.options?.usesObjectIdKey;

		expect(usesObjectIdKey("verification")).toBe(true);
		expect(usesObjectIdKey("account")).toBe(true);
		expect(usesObjectIdKey("user")).toBe(false);
		expect(usesObjectIdKey("session")).toBe(false);
	});

	it("keeps field mapping tied to the schema model", async () => {
		const findFirst = vi.fn(async () => ({
			id: "user-id",
			email: "ada@example.com",
		}));
		const adapter = prismaAdapter(
			{
				$transaction: vi.fn(),
				account: { findFirst },
			} as never,
			{ provider: "sqlite" },
		)({
			user: { modelName: "account" },
			account: { modelName: "identity" },
		});

		await adapter.findOne({
			model: "user",
			where: [{ field: "email", value: "ada@example.com" }],
			select: ["email"],
		});

		expect(findFirst).toHaveBeenCalledWith(
			expect.objectContaining({
				where: { email: { equals: "ada@example.com" } },
				select: { email: true },
			}),
		);
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/10716
	 */
	it("joins the user relation when a user field references an app table", async () => {
		const findFirst = vi.fn(async () => null);
		const adapter = prismaAdapter(
			{
				$transaction: vi.fn(),
				session: { findFirst },
			} as never,
			{ provider: "sqlite" },
		)({
			user: {
				additionalFields: {
					roleId: {
						type: "string",
						required: false,
						references: {
							model: "roles",
							field: "id",
						},
					},
				},
			},
			advanced: { database: { joins: true } },
		});

		await adapter.findOne({
			model: "session",
			where: [{ field: "token", value: "session-token" }],
			join: { user: true },
		});

		expect(findFirst).toHaveBeenCalledWith(
			expect.objectContaining({
				select: expect.objectContaining({ user: true }),
			}),
		);
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/8365
	 */
	it("should fall back to updateMany for non-unique verification identifiers", async () => {
		const update = vi.fn();
		const updateMany = vi.fn().mockResolvedValue({ count: 1 });
		const findFirst = vi.fn().mockResolvedValue({
			id: "verification-id",
			identifier: "magic-link-token",
			value: "updated-value",
		});
		const adapter = createTestAdapter({
			$transaction: vi.fn(),
			verification: {
				findFirst,
				update,
				updateMany,
			},
		});

		const result = await adapter.update({
			model: "verification",
			where: [{ field: "identifier", value: "magic-link-token" }],
			update: { value: "updated-value" },
		});

		expect(update).not.toHaveBeenCalled();
		expect(updateMany).toHaveBeenCalledWith(
			expect.objectContaining({
				where: {
					AND: [
						{ identifier: { equals: "magic-link-token" } },
						{ id: "verification-id" },
					],
				},
				data: expect.objectContaining({
					value: "updated-value",
					updatedAt: expect.any(Date),
				}),
			}),
		);
		expect(findFirst).toHaveBeenCalledWith({
			where: {
				identifier: { equals: "magic-link-token" },
			},
		});
		expect(result).toEqual({
			id: "verification-id",
			identifier: "magic-link-token",
			value: "updated-value",
		});
	});

	it("should keep using update for unique non-id fields", async () => {
		const update = vi.fn().mockResolvedValue({
			id: "session-id",
			token: "session-token",
			userId: "user-id",
		});
		const updateMany = vi.fn();
		const findFirst = vi.fn();
		const adapter = createTestAdapter({
			$transaction: vi.fn(),
			session: {
				findFirst,
				update,
				updateMany,
			},
		});

		const result = await adapter.update({
			model: "session",
			where: [{ field: "token", value: "session-token" }],
			update: { userId: "user-id" },
		});

		expect(update).toHaveBeenCalledWith(
			expect.objectContaining({
				where: {
					token: "session-token",
				},
				data: expect.objectContaining({
					userId: "user-id",
					updatedAt: expect.any(Date),
				}),
			}),
		);
		expect(updateMany).not.toHaveBeenCalled();
		expect(findFirst).not.toHaveBeenCalled();
		expect(result).toEqual({
			id: "session-id",
			token: "session-token",
			userId: "user-id",
		});
	});

	// A guarded `adapter.update` (e.g. `WHERE id = ? AND revoked IS NULL`)
	// uses Prisma's `db.update` because `id` is unique, but the extra
	// predicates still gate the write. When the guard misses, Prisma raises
	// P2025; we must surface that as `null` so the contract matches every
	// other adapter (Kysely's RETURNING/OUTPUT paths, the memory adapter).
	// Without this, callers building CAS on top of `adapter.update` see an
	// exception on Prisma and `null` everywhere else.
	it("update returns null when a guarded predicate excludes the row (P2025)", async () => {
		const notFound = Object.assign(new Error("Record to update not found."), {
			code: "P2025",
		});
		const update = vi.fn().mockRejectedValue(notFound);
		const adapter = createTestAdapter({
			$transaction: vi.fn(),
			user: {
				update,
			},
		});

		const result = await adapter.update({
			model: "user",
			where: [
				{ field: "id", value: "user-id" },
				{ field: "emailVerified", value: false },
			],
			update: { emailVerified: true },
		});

		expect(result).toBeNull();
		expect(update).toHaveBeenCalledTimes(1);
	});

	it("update propagates non-P2025 errors from db.update", async () => {
		const failure = Object.assign(new Error("connection refused"), {
			code: "P1001",
		});
		const update = vi.fn().mockRejectedValue(failure);
		const adapter = createTestAdapter({
			$transaction: vi.fn(),
			user: {
				update,
			},
		});

		await expect(
			adapter.update({
				model: "user",
				where: [{ field: "id", value: "user-id" }],
				update: { name: "test" },
			}),
		).rejects.toThrow("connection refused");
		expect(update).toHaveBeenCalledTimes(1);
	});

	it("should fall back to updateMany when where has insensitive mode on a supporting provider", async () => {
		const update = vi.fn();
		const updateMany = vi.fn().mockResolvedValue({ count: 1 });
		const findFirst = vi.fn().mockResolvedValue({
			id: "user-id",
			email: "Test@Example.COM",
			name: "Updated",
		});
		const adapter = prismaAdapter(
			{
				$transaction: vi.fn(),
				user: {
					findFirst,
					update,
					updateMany,
				},
			},
			{ provider: "postgresql" },
		)({});

		const result = await adapter.update({
			model: "user",
			where: [
				{
					field: "email",
					value: "test@example.com",
					mode: "insensitive",
				},
			],
			update: { name: "Updated" },
		});

		expect(update).not.toHaveBeenCalled();
		expect(updateMany).toHaveBeenCalledWith(
			expect.objectContaining({
				where: {
					AND: [
						{ email: { equals: "test@example.com", mode: "insensitive" } },
						{ id: "user-id" },
					],
				},
				data: expect.objectContaining({
					name: "Updated",
					updatedAt: expect.any(Date),
				}),
			}),
		);
		expect(findFirst).toHaveBeenCalledWith({
			where: {
				email: { equals: "test@example.com", mode: "insensitive" },
			},
		});
		expect(result).toEqual({
			id: "user-id",
			email: "Test@Example.COM",
			name: "Updated",
		});
	});

	it("escapes regex characters in values the MongoDB connector matches as regex", async () => {
		const findMany = vi.fn().mockResolvedValue([]);
		const createAdapter = (provider: "mongodb" | "postgresql") =>
			prismaAdapter({ $transaction: vi.fn(), user: { findMany } } as never, {
				provider,
			})({} as BetterAuthOptions);
		const where = [
			{ field: "name", value: ".*", operator: "contains" as const },
			{ field: "name", value: "a.c", operator: "starts_with" as const },
			{ field: "name", value: "(x)", operator: "ends_with" as const },
			{ field: "email", value: "a.c@x.io", mode: "insensitive" as const },
			{
				field: "email",
				value: ["a+b@x.io"],
				operator: "in" as const,
				mode: "insensitive" as const,
			},
			{ field: "email", value: "a.c@x.io" },
			{
				field: "name",
				value: "a.c",
				operator: "gte" as const,
				mode: "insensitive" as const,
			},
		];

		await createAdapter("mongodb").findMany({ model: "user", where });
		expect(findMany.mock.calls[0]![0].where).toEqual({
			AND: [
				{ name: { contains: "\\.\\*" } },
				{ name: { startsWith: "a\\.c" } },
				{ name: { endsWith: "\\(x\\)" } },
				{ email: { equals: "a\\.c@x\\.io", mode: "insensitive" } },
				{ email: { in: ["a\\+b@x\\.io"], mode: "insensitive" } },
				{ email: { equals: "a.c@x.io" } },
				{ name: { gte: "a.c", mode: "insensitive" } },
			],
		});

		await createAdapter("postgresql").findMany({ model: "user", where });
		expect(findMany.mock.calls[1]![0].where).toEqual({
			AND: [
				{ name: { contains: ".*" } },
				{ name: { startsWith: "a.c" } },
				{ name: { endsWith: "(x)" } },
				{ email: { equals: "a.c@x.io", mode: "insensitive" } },
				{ email: { in: ["a+b@x.io"], mode: "insensitive" } },
				{ email: { equals: "a.c@x.io" } },
				{ name: { gte: "a.c", mode: "insensitive" } },
			],
		});
	});

	/**
	 * @see https://www.prisma.io/docs/orm/overview/databases/mongodb#filtering-for-null-and-missing-fields
	 */
	it("matches unset fields for `eq null` on MongoDB", async () => {
		const findMany = vi.fn().mockResolvedValue([]);
		const update = vi.fn().mockResolvedValue({ id: "user-id" });
		const adapter = prismaAdapter(
			{ $transaction: vi.fn(), user: { findMany, update } },
			{ provider: "mongodb" },
		)({});
		const isNull = {
			OR: [{ image: null }, { image: { isSet: false } }],
		};

		await adapter.findMany({
			model: "user",
			where: [{ field: "image", operator: "eq", value: null }],
		});
		expect(findMany).toHaveBeenCalledWith(
			expect.objectContaining({ where: isNull }),
		);

		await adapter.update({
			model: "user",
			where: [
				{ field: "id", value: "user-id" },
				{ field: "image", operator: "eq", value: null },
			],
			update: { name: "Updated" },
		});
		expect(update).toHaveBeenCalledWith(
			expect.objectContaining({ where: { id: "user-id", AND: [isNull] } }),
		);
	});

	/**
	 * A unique field compared with `null` can match many rows, so it does not
	 * select a single row for Prisma's `update`.
	 *
	 * @see https://www.prisma.io/docs/orm/reference/prisma-client-reference#update
	 */
	describe("a unique field compared with null", () => {
		const createAdapter = (
			provider: "sqlite" | "mongodb",
			user: Record<string, unknown>,
		) =>
			prismaAdapter(
				{ $transaction: vi.fn(), user },
				{ provider },
			)({
				user: {
					additionalFields: {
						username: { type: "string", unique: true, required: false },
					},
				},
			});
		const isNull = {
			sqlite: { username: { equals: null } },
			mongodb: { OR: [{ username: null }, { username: { isSet: false } }] },
		};

		it.each(["sqlite", "mongodb"] as const)(
			"falls back to updateMany on %s",
			async (provider) => {
				const update = vi.fn();
				const updateMany = vi.fn().mockResolvedValue({ count: 1 });
				const findFirst = vi
					.fn()
					.mockResolvedValueOnce({ id: "user-id" })
					.mockResolvedValueOnce({ id: "user-id", username: "alice" });
				const adapter = createAdapter(provider, {
					update,
					updateMany,
					findFirst,
				});

				const result = await adapter.update({
					model: "user",
					where: [{ field: "username", value: null }],
					update: { username: "alice" },
				});

				expect(update).not.toHaveBeenCalled();
				// Only the row read first is written, still guarded by the filter.
				expect(updateMany).toHaveBeenCalledWith({
					where: { AND: [isNull[provider], { id: "user-id" }] },
					data: expect.objectContaining({ username: "alice" }),
				});
				// The update changed the filtered field, so the row is read back by ID.
				expect(findFirst).toHaveBeenLastCalledWith({
					where: { id: "user-id" },
				});
				expect(result).toEqual({ id: "user-id", username: "alice" });
			},
		);

		it("reads the row back by its new ID when the update changes it", async () => {
			const updateMany = vi.fn().mockResolvedValue({ count: 1 });
			const findFirst = vi
				.fn()
				.mockResolvedValueOnce({ id: "old-id" })
				.mockResolvedValueOnce({ id: "new-id" });
			const adapter = createAdapter("sqlite", {
				update: vi.fn(),
				updateMany,
				findFirst,
			});

			const result = await adapter.update({
				model: "user",
				where: [{ field: "username", value: null }],
				update: { id: "new-id" },
			});

			expect(findFirst).toHaveBeenLastCalledWith({ where: { id: "new-id" } });
			expect(result).toEqual({ id: "new-id" });
		});

		it("returns null without writing when no row matches", async () => {
			const updateMany = vi.fn();
			const adapter = createAdapter("sqlite", {
				update: vi.fn(),
				updateMany,
				findFirst: vi.fn().mockResolvedValue(null),
			});

			await expect(
				adapter.update({
					model: "user",
					where: [{ field: "username", value: null }],
					update: { name: "Updated" },
				}),
			).resolves.toBeNull();
			expect(updateMany).not.toHaveBeenCalled();
		});

		it.each(["sqlite", "mongodb"] as const)(
			"keeps the null comparison out of the unique selector on %s",
			async (provider) => {
				const update = vi.fn().mockResolvedValue({ id: "user-id" });
				const adapter = createAdapter(provider, { update });

				await adapter.update({
					model: "user",
					where: [
						{ field: "id", value: "user-id" },
						{ field: "username", value: null },
					],
					update: { name: "Updated" },
				});

				expect(update).toHaveBeenCalledWith(
					expect.objectContaining({
						where: { id: "user-id", AND: [isNull[provider]] },
					}),
				);
			},
		);
	});

	it("should use update (not updateMany) for insensitive mode on unsupported providers", async () => {
		const update = vi.fn().mockResolvedValue({
			id: "user-id",
			email: "Test@Example.COM",
			name: "Updated",
		});
		const updateMany = vi.fn();
		const findFirst = vi.fn();
		const adapter = createTestAdapter({
			$transaction: vi.fn(),
			user: {
				findFirst,
				update,
				updateMany,
			},
		});

		const result = await adapter.update({
			model: "user",
			where: [
				{
					field: "email",
					value: "test@example.com",
					mode: "insensitive",
				},
			],
			update: { name: "Updated" },
		});

		expect(update).toHaveBeenCalledWith(
			expect.objectContaining({
				where: { email: "test@example.com" },
				data: expect.objectContaining({
					name: "Updated",
					updatedAt: expect.any(Date),
				}),
			}),
		);
		expect(updateMany).not.toHaveBeenCalled();
		expect(findFirst).not.toHaveBeenCalled();
		expect(result).toEqual({
			id: "user-id",
			email: "Test@Example.COM",
			name: "Updated",
		});
	});

	it("consumeOne rechecks non-unique predicates before deleting", async () => {
		const target = {
			id: "verification-id",
			identifier: "magic-link-token",
			value: "otp",
		};
		const txClient = {
			verification: {
				findFirst: vi.fn().mockResolvedValue(target),
				deleteMany: vi.fn().mockResolvedValue({ count: 1 }),
			},
		};
		const transaction = vi.fn(async (cb) => cb(txClient));
		const adapter = createTestAdapter({
			$transaction: transaction,
			verification: {
				delete: vi.fn(),
			},
		});

		const result = await adapter.consumeOne({
			model: "verification",
			where: [{ field: "identifier", value: "magic-link-token" }],
		});

		expect(result).toEqual(target);
		expect(transaction).toHaveBeenCalledTimes(1);
		expect(txClient.verification.deleteMany).toHaveBeenCalledWith({
			where: {
				AND: [
					{ identifier: { equals: "magic-link-token" } },
					{ id: { equals: "verification-id" } },
				],
			},
		});
	});

	// A delete that fails for any reason other than the record not existing
	// (constraint violation, connection loss, permission denial) must surface
	// the error. Reporting success would hide real data-integrity failures.
	it("delete propagates non-not-found errors instead of swallowing them", async () => {
		const failure = Object.assign(new Error("connection refused"), {
			code: "P1001",
		});
		const del = vi.fn().mockRejectedValue(failure);
		const adapter = createTestAdapter({
			$transaction: vi.fn(),
			user: {
				delete: del,
			},
		});

		await expect(
			adapter.delete({
				model: "user",
				where: [{ field: "id", value: "user-id" }],
			}),
		).rejects.toThrow("connection refused");
		expect(del).toHaveBeenCalledTimes(1);
	});

	// Prisma raises P2025 when the targeted row no longer exists. Deletes are
	// idempotent, so this specific case is a no-op rather than an error.
	it("delete treats a not-found (P2025) error as an idempotent no-op", async () => {
		const failure = Object.assign(
			new Error("Record to delete does not exist."),
			{ code: "P2025" },
		);
		const del = vi.fn().mockRejectedValue(failure);
		const adapter = createTestAdapter({
			$transaction: vi.fn(),
			user: {
				delete: del,
			},
		});

		await expect(
			adapter.delete({
				model: "user",
				where: [{ field: "id", value: "user-id" }],
			}),
		).resolves.toBeUndefined();
		expect(del).toHaveBeenCalledTimes(1);
	});

	it("incrementOne keyed on the primary key updates that one row in a single round trip", async () => {
		const update = vi
			.fn()
			.mockResolvedValue({ id: "counter-id", remaining: 4 });
		const findFirst = vi.fn();
		const adapter = createCounterAdapter({
			$transaction: vi.fn(),
			verification: { findFirst, update },
		});

		const result = await adapter.incrementOne({
			model: "verification",
			where: [{ field: "id", value: "counter-id" }],
			increment: { remaining: 1 },
		});

		expect(result).toEqual({ id: "counter-id", remaining: 4 });
		// No transaction or pre-read: the unique key resolves a single row directly.
		expect(findFirst).not.toHaveBeenCalled();
		expect(update).toHaveBeenCalledWith({
			where: { id: "counter-id" },
			data: { remaining: { increment: 1 } },
		});
	});

	it("incrementOne decrements with a negative delta and applies set values", async () => {
		const target = { id: "counter-id", remaining: 2 };
		const txClient = {
			verification: {
				findFirst: vi.fn().mockResolvedValue(target),
				update: vi.fn().mockResolvedValue({
					id: "counter-id",
					remaining: 1,
					lastRefill: 1700,
				}),
			},
		};
		const transaction = vi.fn(async (cb) => cb(txClient));
		const adapter = createCounterAdapter({
			$transaction: transaction,
			verification: {},
		});

		const result = await adapter.incrementOne({
			model: "verification",
			where: [{ field: "remaining", value: 0, operator: "gt" }],
			increment: { remaining: -1 },
			set: { lastRefill: 1700 },
		});

		expect(result).toEqual({
			id: "counter-id",
			remaining: 1,
			lastRefill: 1700,
		});
		expect(txClient.verification.update).toHaveBeenCalledWith({
			where: {
				id: "counter-id",
				AND: [{ remaining: { gt: 0 } }],
			},
			data: expect.objectContaining({
				lastRefill: 1700,
				remaining: { increment: -1 },
			}),
		});
	});

	// A non-unique guard (e.g. `remaining > 0`) can match many rows, but the
	// contract mutates at most one. The adapter resolves a single target id and
	// keys the write on it, so `update` (single-row) runs and `updateMany` never
	// does, leaving every other matching row untouched.
	it("incrementOne with a non-unique guard mutates exactly one matching row", async () => {
		const target = { id: "row-1", remaining: 5 };
		const update = vi.fn().mockResolvedValue({ id: "row-1", remaining: 4 });
		const updateMany = vi.fn();
		const txClient = {
			verification: {
				findFirst: vi.fn().mockResolvedValue(target),
				update,
				updateMany,
			},
		};
		const transaction = vi.fn(async (cb) => cb(txClient));
		const adapter = createCounterAdapter({
			$transaction: transaction,
			verification: {},
		});

		const result = await adapter.incrementOne({
			model: "verification",
			where: [{ field: "remaining", value: 0, operator: "gt" }],
			increment: { remaining: -1 },
		});

		expect(result).toEqual({ id: "row-1", remaining: 4 });
		expect(updateMany).not.toHaveBeenCalled();
		expect(update).toHaveBeenCalledTimes(1);
		expect(update).toHaveBeenCalledWith({
			where: {
				id: "row-1",
				AND: [{ remaining: { gt: 0 } }],
			},
			data: { remaining: { increment: -1 } },
		});
	});

	it("incrementOne returns null when the guard matches no row", async () => {
		const update = vi.fn();
		const txClient = {
			verification: {
				findFirst: vi.fn().mockResolvedValue(null),
				update,
			},
		};
		const transaction = vi.fn(async (cb) => cb(txClient));
		const adapter = createCounterAdapter({
			$transaction: transaction,
			verification: {},
		});

		const result = await adapter.incrementOne({
			model: "verification",
			where: [{ field: "remaining", value: 0, operator: "gt" }],
			increment: { remaining: -1 },
		});

		expect(result).toBeNull();
		expect(update).not.toHaveBeenCalled();
	});

	it("incrementOne returns null when a racer invalidated the guard between read and write", async () => {
		const target = { id: "counter-id", remaining: 1 };
		const notFound = Object.assign(new Error("Record to update not found."), {
			code: "P2025",
		});
		const txClient = {
			verification: {
				findFirst: vi.fn().mockResolvedValue(target),
				// The guarded update matches no row because a concurrent caller
				// already drove `remaining` to 0 after the read; Prisma raises P2025.
				update: vi.fn().mockRejectedValue(notFound),
			},
		};
		const transaction = vi.fn(async (cb) => cb(txClient));
		const adapter = createCounterAdapter({
			$transaction: transaction,
			verification: {},
		});

		const result = await adapter.incrementOne({
			model: "verification",
			where: [{ field: "remaining", value: 0, operator: "gt" }],
			increment: { remaining: -1 },
		});

		expect(result).toBeNull();
		expect(txClient.verification.update).toHaveBeenCalledTimes(1);
	});

	it.each(["postgresql", "mongodb"] as const)(
		"incrementOne keeps an insensitive guard case-insensitive on the keyed update (%s)",
		async (provider) => {
			const target = { id: "row-1", identifier: "Mixed@Example.com" };
			const update = vi.fn().mockResolvedValue({ id: "row-1", remaining: 4 });
			const txClient = {
				verification: {
					findFirst: vi.fn().mockResolvedValue(target),
					update,
				},
			};
			const adapter = prismaAdapter(
				{
					$transaction: vi.fn(async (cb) => cb(txClient)),
					verification: {},
				} as never,
				{ provider },
			)({
				verification: {
					additionalFields: { remaining: { type: "number" } },
				},
			} as BetterAuthOptions);

			// The MongoDB connector matches insensitive equality as a regex.
			const identifier =
				provider === "mongodb" ? "mixed@example\\.com" : "mixed@example.com";

			await adapter.incrementOne({
				model: "verification",
				where: [
					{
						field: "identifier",
						value: "mixed@example.com",
						mode: "insensitive",
					},
				],
				increment: { remaining: -1 },
			});

			expect(txClient.verification.findFirst).toHaveBeenCalledWith({
				where: {
					identifier: { equals: identifier, mode: "insensitive" },
				},
			});
			expect(update).toHaveBeenCalledWith({
				where: {
					id: "row-1",
					AND: [
						{
							identifier: { equals: identifier, mode: "insensitive" },
						},
					],
				},
				data: { remaining: { increment: -1 } },
			});
		},
	);

	it("incrementOne resolves an insensitive id before the keyed update", async () => {
		const update = vi.fn().mockResolvedValue({ id: "row-1", remaining: 4 });
		const txClient = {
			verification: {
				findFirst: vi.fn().mockResolvedValue({ id: "row-1" }),
				update,
			},
		};
		const adapter = prismaAdapter(
			{
				$transaction: vi.fn(async (cb) => cb(txClient)),
				verification: {},
			} as never,
			{ provider: "postgresql" },
		)({
			verification: {
				additionalFields: { remaining: { type: "number" } },
			},
		} as BetterAuthOptions);

		await adapter.incrementOne({
			model: "verification",
			where: [{ field: "id", value: "row-1", mode: "insensitive" }],
			increment: { remaining: -1 },
		});

		expect(update).toHaveBeenCalledWith({
			where: {
				id: "row-1",
				AND: [{ id: { equals: "row-1", mode: "insensitive" } }],
			},
			data: { remaining: { increment: -1 } },
		});
	});

	it("update keeps an insensitive predicate next to a unique key", async () => {
		const update = vi.fn().mockResolvedValue({ id: "user-id" });
		const adapter = prismaAdapter(
			{ $transaction: vi.fn(), user: { update } },
			{ provider: "postgresql" },
		)({});

		await adapter.update({
			model: "user",
			where: [
				{ field: "id", value: "user-id" },
				{ field: "email", value: "test@example.com", mode: "insensitive" },
			],
			update: { name: "Updated" },
		});

		expect(update).toHaveBeenCalledWith(
			expect.objectContaining({
				where: {
					id: "user-id",
					AND: [{ email: { equals: "test@example.com", mode: "insensitive" } }],
				},
			}),
		);
	});

	it("consumeOne does not open a nested transaction from a transaction adapter", async () => {
		const target = {
			id: "verification-id",
			identifier: "magic-link-token",
		};
		const txClient = {
			verification: {
				findFirst: vi.fn().mockResolvedValue(target),
				deleteMany: vi.fn().mockResolvedValue({ count: 1 }),
			},
		};
		const transaction = vi.fn(async (cb) => cb(txClient));
		const adapter = prismaAdapter(
			{
				$transaction: transaction,
			} as never,
			{
				provider: "sqlite",
				transaction: true,
			},
		)({} as BetterAuthOptions);

		await adapter.transaction(async (trx) => {
			await trx.consumeOne({
				model: "verification",
				where: [{ field: "identifier", value: "magic-link-token" }],
			});
		});

		expect(transaction).toHaveBeenCalledTimes(1);
	});

	describe("incrementOne on a nullable counter", () => {
		const notFound = () =>
			Object.assign(new Error("Record to update not found."), {
				code: "P2025",
			});
		const counterNames = Array.from({ length: 10 }, (_, i) => `c${i}`);
		const additionalFields = Object.fromEntries(
			counterNames.map((name) => [
				name,
				{ type: "number" as const, required: false },
			]),
		);

		type CounterRow = Record<string, number | null>;
		type CounterWrite = {
			where: { id: string; AND: Record<string, null | { not: null }>[] };
			data: Record<string, number | { increment: number }>;
		};
		// Applies a guarded write to the stored counters only when every NULL
		// guard holds. Like SQL, `{ increment }` leaves a NULL counter NULL.
		const applyCounterWrite = (
			live: CounterRow,
			{ where, data }: CounterWrite,
		) => {
			const guardsHold = where.AND.every((guard) =>
				Object.entries(guard).every(
					([column, condition]) =>
						(live[column] == null) === (condition === null),
				),
			);
			if (where.id !== "counter-id" || !guardsHold) return false;
			for (const [column, value] of Object.entries(data)) {
				const current = live[column] ?? null;
				live[column] =
					typeof value === "number"
						? value
						: current === null
							? null
							: current + value.increment;
			}
			return true;
		};

		it("increments a non-null counter in one guarded write", async () => {
			const update = vi
				.fn()
				.mockResolvedValue({ id: "counter-id", lastRefill: 3 });
			const adapter = createCounterAdapter({
				$transaction: vi.fn(),
				verification: { findFirst: vi.fn(), update },
			});

			const result = await adapter.incrementOne({
				model: "verification",
				where: [{ field: "id", value: "counter-id" }],
				increment: { lastRefill: 1 },
			});

			expect(result).toEqual({ id: "counter-id", lastRefill: 3 });
			expect(update).toHaveBeenCalledOnce();
			expect(update).toHaveBeenCalledWith({
				where: { id: "counter-id", AND: [{ lastRefill: { not: null } }] },
				data: { lastRefill: { increment: 1 } },
			});
		});

		it("starts a NULL counter at the delta", async () => {
			const update = vi
				.fn()
				.mockRejectedValueOnce(notFound())
				.mockResolvedValueOnce({ id: "counter-id", lastRefill: 1 });
			const findFirst = vi
				.fn()
				.mockResolvedValue({ id: "counter-id", lastRefill: null });
			const adapter = createCounterAdapter({
				$transaction: vi.fn(),
				verification: { findFirst, update },
			});

			const result = await adapter.incrementOne({
				model: "verification",
				where: [{ field: "id", value: "counter-id" }],
				increment: { lastRefill: 1 },
			});

			expect(result).toEqual({ id: "counter-id", lastRefill: 1 });
			// The first write only matches a non-null counter; after it misses,
			// the read determines the NULL mask and the second write initializes
			// the counter while it is still NULL.
			expect(findFirst).toHaveBeenCalledTimes(1);
			expect(update).toHaveBeenCalledTimes(2);
			expect(update).toHaveBeenNthCalledWith(1, {
				where: { id: "counter-id", AND: [{ lastRefill: { not: null } }] },
				data: { lastRefill: { increment: 1 } },
			});
			expect(update).toHaveBeenNthCalledWith(2, {
				where: { id: "counter-id", AND: [{ lastRefill: null }] },
				data: { lastRefill: 1 },
			});
		});

		it("finds a nullable counter by its column when it shares another field's name", async () => {
			const update = vi
				.fn()
				.mockRejectedValueOnce(notFound())
				.mockResolvedValueOnce({ id: "counter-id", remaining: 1 });
			const findFirst = vi
				.fn()
				.mockResolvedValue({ id: "counter-id", remaining: null });
			// The nullable `refill` is stored in the column `remaining`, which is
			// also the name of the required field stored in `remainingCount`.
			const adapter = prismaAdapter(
				{ $transaction: vi.fn(), verification: { findFirst, update } } as never,
				{ provider: "sqlite" },
			)({
				verification: {
					additionalFields: {
						refill: { type: "number", required: false, fieldName: "remaining" },
						remaining: { type: "number", fieldName: "remainingCount" },
					},
				},
			} as BetterAuthOptions);

			const result = await adapter.incrementOne({
				model: "verification",
				where: [{ field: "id", value: "counter-id" }],
				increment: { refill: 1 },
			});

			expect(result).toMatchObject({ id: "counter-id", refill: 1 });
			expect(update).toHaveBeenNthCalledWith(1, {
				where: { id: "counter-id", AND: [{ remaining: { not: null } }] },
				data: { remaining: { increment: 1 } },
			});
			expect(update).toHaveBeenNthCalledWith(2, {
				where: { id: "counter-id", AND: [{ remaining: null }] },
				data: { remaining: 1 },
			});
		});

		it("reads fresh rows on MySQL so a broken guard is a miss, not contention", async () => {
			const updateMany = vi.fn().mockResolvedValue({ count: 0 });
			const txClient = {
				verification: {
					findFirst: vi
						.fn()
						.mockResolvedValueOnce({ id: "counter-id", lastRefill: 1 })
						.mockResolvedValue(null),
					updateMany,
				},
			};
			const transaction = vi.fn(async (cb) => cb(txClient));
			const adapter = createCounterAdapter(
				{ $transaction: transaction, verification: {} },
				"mysql",
			);

			await expect(
				adapter.incrementOne({
					model: "verification",
					where: [{ field: "identifier", value: "token" }],
					increment: { lastRefill: 1 },
				}),
			).resolves.toBeNull();
			// REPEATABLE READ would keep returning the first snapshot's row, so
			// every retry would lose and the call would report contention.
			expect(transaction).toHaveBeenCalledWith(expect.any(Function), {
				isolationLevel: "ReadCommitted",
			});
		});

		it("returns null inside a MySQL transaction whose snapshot still shows a broken guard", async () => {
			const updateMany = vi.fn().mockResolvedValue({ count: 0 });
			const update = vi.fn();
			// REPEATABLE READ keeps serving the row as the transaction first saw
			// it, after a concurrent write broke the guard.
			const findFirst = vi
				.fn()
				.mockResolvedValue({ id: "counter-id", lastRefill: 1 });
			const transaction = vi.fn(async (cb) =>
				cb({ verification: { findFirst, update, updateMany } }),
			);
			const adapter = prismaAdapter({ $transaction: transaction } as never, {
				provider: "mysql",
				transaction: true,
			})({
				verification: {
					additionalFields: {
						lastRefill: { type: "number", required: false },
					},
				},
			} as BetterAuthOptions);

			const result = await adapter.transaction((trx) =>
				trx.incrementOne({
					model: "verification",
					where: [{ field: "identifier", value: "token" }],
					increment: { lastRefill: 1 },
				}),
			);

			expect(result).toBeNull();
			expect(transaction).toHaveBeenCalledOnce();
			// One write per NULL state of the counter decides the miss via
			// updateMany's affected row count; update() is never called.
			expect(update).not.toHaveBeenCalled();
			expect(updateMany).toHaveBeenCalledTimes(2);
			expect(updateMany).toHaveBeenNthCalledWith(1, {
				where: {
					id: "counter-id",
					identifier: "token",
					AND: [{ lastRefill: { not: null } }],
				},
				data: { lastRefill: { increment: 1 } },
			});
			expect(updateMany).toHaveBeenNthCalledWith(2, {
				where: {
					id: "counter-id",
					identifier: "token",
					AND: [{ lastRefill: null }],
				},
				data: { lastRefill: 1 },
			});
		});

		it("returns null when the guard stops matching after earlier attempts lost", async () => {
			const update = vi.fn().mockRejectedValue(notFound());
			// The row still matches after the first four attempts, then is gone.
			const findFirst = vi
				.fn()
				.mockResolvedValue(null)
				.mockResolvedValueOnce({ id: "counter-id", lastRefill: 1 })
				.mockResolvedValueOnce({ id: "counter-id", lastRefill: 1 })
				.mockResolvedValueOnce({ id: "counter-id", lastRefill: 1 })
				.mockResolvedValueOnce({ id: "counter-id", lastRefill: 1 });
			const adapter = createCounterAdapter({
				$transaction: vi.fn(),
				verification: { findFirst, update },
			});

			await expect(
				adapter.incrementOne({
					model: "verification",
					where: [{ field: "id", value: "counter-id" }],
					increment: { lastRefill: 1 },
				}),
			).resolves.toBeNull();
			expect(update).toHaveBeenCalledTimes(5);
			expect(findFirst).toHaveBeenCalledTimes(5);
		});

		it("increments many NULL nullable counters in bounded writes", async () => {
			const increment = Object.fromEntries(
				counterNames.map((name, i) => [name, i + 1]),
			);
			const nullRow = Object.fromEntries([
				["id", "counter-id"],
				...counterNames.map((name) => [name, null]),
			]);
			const updatedRow = Object.fromEntries([
				["id", "counter-id"],
				...counterNames.map((name, i) => [name, i + 1]),
			]);
			const update = vi
				.fn()
				.mockRejectedValueOnce(notFound())
				.mockResolvedValueOnce(updatedRow);
			const findFirst = vi.fn().mockResolvedValue(nullRow);
			const adapter = prismaAdapter(
				{ $transaction: vi.fn(), verification: { findFirst, update } } as never,
				{ provider: "sqlite" },
			)({
				verification: { additionalFields },
			} as BetterAuthOptions);

			const result = await adapter.incrementOne({
				model: "verification",
				where: [{ field: "id", value: "counter-id" }],
				increment,
			});

			expect(result).toEqual(updatedRow);
			// Fast-path all-non-null write misses once, then one findFirst-guided
			// write initializes all 10 NULL counters (2 writes, not 2^10 = 1024).
			expect(update).toHaveBeenCalledTimes(2);
			expect(findFirst).toHaveBeenCalledTimes(1);
			expect(update).toHaveBeenNthCalledWith(2, {
				where: {
					id: "counter-id",
					AND: counterNames.map((name) => ({ [name]: null })),
				},
				data: increment,
			});
		});

		it("bounds writes for many nullable counters inside a MySQL transaction", async () => {
			const increment = Object.fromEntries(
				counterNames.map((name) => [name, 1]),
			);
			const updatedRow = Object.fromEntries([
				["id", "counter-id"],
				...counterNames.map((name) => [name, 1]),
			]);
			const updateMany = vi
				.fn()
				.mockResolvedValueOnce({ count: 0 })
				.mockResolvedValueOnce({ count: 1 });
			const findFirst = vi.fn().mockResolvedValueOnce(updatedRow);
			const transaction = vi.fn(async (cb) =>
				cb({ verification: { findFirst, updateMany } }),
			);
			const adapter = prismaAdapter({ $transaction: transaction } as never, {
				provider: "mysql",
				transaction: true,
			})({
				verification: { additionalFields },
			} as BetterAuthOptions);

			const result = await adapter.transaction((trx) =>
				trx.incrementOne({
					model: "verification",
					where: [{ field: "id", value: "counter-id" }],
					increment,
				}),
			);

			expect(result).toEqual(updatedRow);
			// All-non-null misses, then all-null succeeds in 2 writes without 2^N
			// enumeration, and reads the mutated row by primary key.
			expect(updateMany).toHaveBeenCalledTimes(2);
			expect(findFirst).toHaveBeenCalledTimes(1);
			expect(findFirst).toHaveBeenCalledWith({
				where: { id: "counter-id" },
			});
		});

		it("falls back to a bounded snapshot mask for many mixed counters in a MySQL transaction", async () => {
			const increment = Object.fromEntries(
				counterNames.map((name) => [name, 1]),
			);
			const mixedRow = Object.fromEntries([
				["id", "counter-id"],
				...counterNames.map((name, i) => [name, i < 5 ? null : 2]),
			]);
			const updatedRow = Object.fromEntries([
				["id", "counter-id"],
				...counterNames.map((name, i) => [name, i < 5 ? 1 : 3]),
			]);
			const updateMany = vi
				.fn()
				.mockResolvedValueOnce({ count: 0 })
				.mockResolvedValueOnce({ count: 0 })
				.mockResolvedValueOnce({ count: 1 });
			const findFirst = vi
				.fn()
				.mockResolvedValueOnce(mixedRow)
				.mockResolvedValueOnce(updatedRow);
			const transaction = vi.fn(async (cb) =>
				cb({ verification: { findFirst, updateMany } }),
			);
			const adapter = prismaAdapter({ $transaction: transaction } as never, {
				provider: "mysql",
				transaction: true,
			})({
				verification: { additionalFields },
			} as BetterAuthOptions);

			const result = await adapter.transaction((trx) =>
				trx.incrementOne({
					model: "verification",
					where: [{ field: "id", value: "counter-id" }],
					increment,
				}),
			);

			expect(result).toEqual(updatedRow);
			// All-non-null, all-null, then exact snapshot-guided mask (3 writes),
			// followed by a primary-key read of the mutated row.
			expect(updateMany).toHaveBeenCalledTimes(3);
			expect(findFirst).toHaveBeenCalledTimes(2);
			expect(findFirst).toHaveBeenNthCalledWith(2, {
				where: { id: "counter-id" },
			});
			expect(updateMany).toHaveBeenNthCalledWith(3, {
				where: {
					id: "counter-id",
					AND: counterNames.map((name, i) =>
						i < 5 ? { [name]: null } : { [name]: { not: null } },
					),
				},
				data: Object.fromEntries(
					counterNames.map((name, i) => [name, i < 5 ? 1 : { increment: 1 }]),
				),
			});
		});

		it("uses updateMany on MySQL so a 0-row guarded update returns null even when a stale snapshot still sees the row", async () => {
			const staleRow = { id: "counter-id", identifier: "open", remaining: 5 };
			const updateMany = vi.fn().mockResolvedValue({ count: 0 });
			const update = vi.fn().mockResolvedValue(staleRow);
			const findFirst = vi.fn().mockResolvedValue(staleRow);
			const transaction = vi.fn(async (cb) =>
				cb({ verification: { findFirst, update, updateMany } }),
			);
			const adapter = prismaAdapter({ $transaction: transaction } as never, {
				provider: "mysql",
				transaction: true,
			})({
				verification: {
					additionalFields: {
						remaining: { type: "number", required: true },
					},
				},
			} as BetterAuthOptions);

			const result = await adapter.transaction((trx) =>
				trx.incrementOne({
					model: "verification",
					where: [
						{ field: "id", value: "counter-id" },
						{ field: "identifier", value: "open" },
					],
					increment: { remaining: 1 },
				}),
			);

			expect(result).toBeNull();
			expect(update).not.toHaveBeenCalled();
			expect(updateMany).toHaveBeenCalledOnce();
			expect(updateMany).toHaveBeenCalledWith({
				where: { id: "counter-id", identifier: "open" },
				data: { remaining: { increment: 1 } },
			});
			expect(findFirst).not.toHaveBeenCalled();
		});

		it("fetches the mutated row by primary key on MySQL when updateMany affects a row", async () => {
			const updatedRow = {
				id: "counter-id",
				identifier: "closed",
				remaining: 6,
			};
			const updateMany = vi.fn().mockResolvedValue({ count: 1 });
			const findFirst = vi.fn().mockResolvedValue(updatedRow);
			const adapter = createCounterAdapter(
				{
					$transaction: vi.fn(),
					verification: { findFirst, updateMany },
				},
				"mysql",
			);

			const result = await adapter.incrementOne({
				model: "verification",
				where: [
					{ field: "id", value: "counter-id" },
					{ field: "identifier", value: "open" },
				],
				increment: { remaining: 1 },
				set: { identifier: "closed" },
			});

			expect(result).toEqual(updatedRow);
			expect(updateMany).toHaveBeenCalledOnce();
			expect(updateMany).toHaveBeenCalledWith({
				where: { id: "counter-id", identifier: "open" },
				data: {
					identifier: "closed",
					updatedAt: expect.any(Date),
					remaining: { increment: 1 },
				},
			});
			// The written row no longer matches `identifier: "open"`.
			expect(findFirst).toHaveBeenCalledOnce();
			expect(findFirst).toHaveBeenCalledWith({
				where: { id: "counter-id" },
			});
		});

		describe("when a competitor sets the NULL counter to 5 after the first guarded write misses", () => {
			const byId = { where: { id: "counter-id" } };
			const fastWrite = {
				where: { id: "counter-id", AND: [{ lastRefill: { not: null } }] },
				data: { lastRefill: { increment: 1 } },
			};
			const initWrite = {
				where: { id: "counter-id", AND: [{ lastRefill: null }] },
				data: { lastRefill: 1 },
			};

			it.each([
				{ provider: "sqlite", race: "before", writes: [fastWrite, fastWrite] },
				{ provider: "mysql", race: "before", writes: [fastWrite, fastWrite] },
				{
					provider: "sqlite",
					race: "after",
					writes: [fastWrite, initWrite, fastWrite],
				},
				{
					provider: "mysql",
					race: "after",
					writes: [fastWrite, initWrite, fastWrite],
				},
			] as const)(
				"increments 5 to 6 when the write lands $race the counter read on $provider",
				async ({ provider, race, writes }) => {
					const live: CounterRow = { lastRefill: null };
					const findFirst = vi.fn(async () => ({ id: "counter-id", ...live }));
					findFirst.mockImplementationOnce(async () => {
						if (race === "before") live.lastRefill = 5;
						const read = { id: "counter-id", ...live };
						live.lastRefill = 5;
						return read;
					});
					const update = vi.fn(async (args: CounterWrite) => {
						if (!applyCounterWrite(live, args)) throw notFound();
						return { id: "counter-id", ...live };
					});
					const updateMany = vi.fn(async (args: CounterWrite) => ({
						count: applyCounterWrite(live, args) ? 1 : 0,
					}));
					const adapter = createCounterAdapter(
						{
							$transaction: vi.fn(),
							verification: { findFirst, update, updateMany },
						},
						provider,
					);

					const result = await adapter.incrementOne({
						model: "verification",
						where: [{ field: "id", value: "counter-id" }],
						increment: { lastRefill: 1 },
					});

					expect(result).toEqual({ id: "counter-id", lastRefill: 6 });
					expect(live).toEqual({ lastRefill: 6 });
					const [write, unused] =
						provider === "mysql" ? [updateMany, update] : [update, updateMany];
					expect(write.mock.calls).toEqual(writes.map((args) => [args]));
					expect(unused).not.toHaveBeenCalled();
					expect(findFirst.mock.calls).toEqual(
						provider === "mysql" ? [[byId], [byId]] : [[byId]],
					);
				},
			);
		});

		it.each<{ change: string; drift: CounterRow }>([
			{ change: "a NULL counter was set", drift: { c0: 5 } },
			{ change: "a set counter was cleared", drift: { c9: null } },
		])(
			"returns null in a MySQL transaction when $change after its snapshot",
			async ({ drift }) => {
				const snapshot: CounterRow = Object.fromEntries(
					counterNames.map((name, i) => [name, i < 5 ? null : 2]),
				);
				const live: CounterRow = { ...snapshot, ...drift };
				let wrote = false;
				const updateMany = vi.fn(async (args: CounterWrite) => {
					const applied = applyCounterWrite(live, args);
					wrote ||= applied;
					return { count: applied ? 1 : 0 };
				});
				// MySQL shows the transaction its own writes, so only reads before
				// a successful write come from the stale snapshot.
				const findFirst = vi.fn(async () => ({
					id: "counter-id",
					...(wrote ? live : snapshot),
				}));
				const transaction = vi.fn(async (cb) =>
					cb({ verification: { findFirst, updateMany } }),
				);
				const adapter = prismaAdapter({ $transaction: transaction } as never, {
					provider: "mysql",
					transaction: true,
				})({
					verification: { additionalFields },
				} as BetterAuthOptions);

				const result = await adapter.transaction((trx) =>
					trx.incrementOne({
						model: "verification",
						where: [{ field: "id", value: "counter-id" }],
						increment: Object.fromEntries(
							counterNames.map((name) => [name, 1]),
						),
					}),
				);

				const maskWrite = (isNull: (i: number) => boolean) => ({
					where: {
						id: "counter-id",
						AND: counterNames.map((name, i) =>
							isNull(i) ? { [name]: null } : { [name]: { not: null } },
						),
					},
					data: Object.fromEntries(
						counterNames.map((name, i) => [
							name,
							isNull(i) ? 1 : { increment: 1 },
						]),
					),
				});
				expect(result).toBeNull();
				expect(live).toEqual({ ...snapshot, ...drift });
				expect(updateMany.mock.calls).toEqual([
					[maskWrite(() => false)],
					[maskWrite(() => true)],
					[maskWrite((i) => i < 5)],
				]);
				expect(findFirst.mock.calls).toEqual([
					[{ where: { id: "counter-id" } }],
				]);
			},
		);

		it("throws when a matching row keeps losing every attempt", async () => {
			const update = vi.fn().mockRejectedValue(notFound());
			const findFirst = vi
				.fn()
				.mockResolvedValue({ id: "counter-id", lastRefill: 1 });
			const adapter = createCounterAdapter({
				$transaction: vi.fn(),
				verification: { findFirst, update },
			});

			await expect(
				adapter.incrementOne({
					model: "verification",
					where: [{ field: "id", value: "counter-id" }],
					increment: { lastRefill: 1 },
				}),
			).rejects.toThrow(/contention/);
		});
	});

	it("incrementOne keeps every equality on the same field", async () => {
		const update = vi.fn();
		const adapter = createCounterAdapter({
			$transaction: vi.fn(),
			verification: { update },
		});

		await adapter.incrementOne({
			model: "verification",
			where: [
				{ field: "id", value: "row-1" },
				{ field: "id", value: "row-2" },
			],
			increment: { remaining: 1 },
		});

		// Replacing `row-1` with `row-2` would update a row the caller excluded.
		expect(update).toHaveBeenCalledWith({
			where: { id: "row-1", AND: [{ id: { equals: "row-2" } }] },
			data: { remaining: { increment: 1 } },
		});
	});

	it("consumeOne does not delete by a non-equality id predicate", async () => {
		const target = { id: "verification-2", identifier: "token" };
		const txClient = {
			verification: {
				findFirst: vi.fn().mockResolvedValue(target),
				deleteMany: vi.fn().mockResolvedValue({ count: 1 }),
			},
		};
		const del = vi.fn();
		const adapter = createTestAdapter({
			$transaction: vi.fn(async (cb) => cb(txClient)),
			verification: { delete: del },
		});

		const result = await adapter.consumeOne({
			model: "verification",
			where: [
				{ field: "identifier", value: "token" },
				{ field: "id", value: "verification-1", operator: "ne" },
			],
		});

		expect(result).toEqual(target);
		expect(del).not.toHaveBeenCalled();
		expect(txClient.verification.deleteMany).toHaveBeenCalledWith({
			where: {
				AND: [
					{ identifier: { equals: "token" } },
					{ id: { not: { equals: "verification-1" } } },
					{ id: { equals: "verification-2" } },
				],
			},
		});
	});

	it("delete with a non-equality id predicate removes only one matching record", async () => {
		type Row = { id: string; identifier: string };
		type Filter = Record<string, unknown>;
		let rows: Row[] = [
			{ id: "verification-1", identifier: "token" },
			{ id: "verification-2", identifier: "token" },
			{ id: "verification-3", identifier: "token" },
		];
		// Evaluates the filter shapes the adapter builds for these predicates.
		const matches = (row: Row, filter: Filter): boolean =>
			Object.entries(filter).every(([key, condition]) => {
				if (key === "AND") {
					return (condition as Filter[]).every((f) => matches(row, f));
				}
				const value = row[key as keyof Row];
				const { equals, not } = condition as {
					equals?: string;
					not?: { equals: string };
				};
				if (not) return value !== not.equals;
				return equals === undefined ? value === condition : value === equals;
			});
		const verification = {
			findFirst: vi.fn(
				async ({ where }: { where: Filter }) =>
					rows.find((row) => matches(row, where)) ?? null,
			),
			deleteMany: vi.fn(async ({ where }: { where: Filter }) => {
				const remaining = rows.filter((row) => !matches(row, where));
				const count = rows.length - remaining.length;
				rows = remaining;
				return { count };
			}),
			delete: vi.fn(),
		};
		const adapter = createTestAdapter({
			$transaction: vi.fn(async (cb) => cb({ verification })),
			verification,
		});

		await adapter.delete({
			model: "verification",
			where: [
				{ field: "identifier", value: "token" },
				{ field: "id", value: "verification-1", operator: "ne" },
			],
		});

		// Deleting by `id = verification-1` would remove the excluded record;
		// a bulk delete would also remove `verification-3`.
		expect(rows).toEqual([
			{ id: "verification-1", identifier: "token" },
			{ id: "verification-3", identifier: "token" },
		]);
		expect(verification.delete).not.toHaveBeenCalled();
	});

	/**
	 * @see https://www.prisma.io/docs/orm/prisma-client/special-fields-and-types/working-with-scalar-lists-arrays
	 */
	describe("scalar list serialization", () => {
		const createListAdapter = (
			provider:
				| "postgresql"
				| "cockroachdb"
				| "mongodb"
				| "sqlite"
				| "mysql"
				| "sqlserver",
			user: Record<string, unknown>,
		) =>
			prismaAdapter({ $transaction: vi.fn(), user } as never, { provider })({
				user: {
					additionalFields: {
						tags: { type: "string[]", required: false },
						scores: { type: "number[]", required: false },
					},
				},
			} as BetterAuthOptions);

		it.each(["cockroachdb", "postgresql", "mongodb"] as const)(
			"passes native arrays on create and update for %s",
			async (provider) => {
				const create = vi.fn(
					async ({ data }: { data: Record<string, unknown> }) => ({
						id: "user-1",
						...data,
					}),
				);
				const update = vi.fn(
					async ({ data }: { data: Record<string, unknown> }) => ({
						id: "user-1",
						...data,
					}),
				);
				const adapter = createListAdapter(provider, { create, update });

				await adapter.create({
					model: "user",
					data: {
						email: "ada@example.com",
						name: "Ada",
						emailVerified: false,
						createdAt: new Date("2026-01-01T00:00:00.000Z"),
						updatedAt: new Date("2026-01-01T00:00:00.000Z"),
						tags: ["alpha", "beta"],
						scores: [1, 2],
					},
				});

				expect(create).toHaveBeenCalledWith(
					expect.objectContaining({
						data: expect.objectContaining({
							tags: ["alpha", "beta"],
							scores: [1, 2],
						}),
					}),
				);

				await adapter.update({
					model: "user",
					where: [{ field: "id", value: "user-1" }],
					update: {
						tags: ["gamma"],
						scores: [3, 4],
					},
				});

				expect(update).toHaveBeenCalledWith(
					expect.objectContaining({
						data: expect.objectContaining({
							tags: ["gamma"],
							scores: [3, 4],
						}),
					}),
				);
			},
		);
	});

	/**
	 * @see https://www.prisma.io/docs/orm/prisma-client/queries/case-sensitivity
	 */
	it("forwards mode: 'insensitive' where filters for cockroachdb", async () => {
		const findFirst = vi.fn().mockResolvedValue({
			id: "user-id",
			email: "Test@Example.COM",
			name: "Updated",
		});
		const adapter = prismaAdapter(
			{
				$transaction: vi.fn(),
				user: { findFirst },
			} as never,
			{ provider: "cockroachdb" },
		)({} as BetterAuthOptions);

		await adapter.findOne({
			model: "user",
			where: [
				{
					field: "email",
					value: "test@example.com",
					mode: "insensitive",
				},
			],
		});

		expect(findFirst).toHaveBeenCalledWith(
			expect.objectContaining({
				where: {
					email: { equals: "test@example.com", mode: "insensitive" },
				},
			}),
		);
	});
});
