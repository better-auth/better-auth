import { is, Param, SQL, StringChunk, sql } from "drizzle-orm";
import {
	MySqlDialect,
	json as mysqlJson,
	mysqlTable,
	text as mysqlText,
} from "drizzle-orm/mysql-core";
import {
	boolean,
	integer,
	PgDialect,
	jsonb as pgJsonb,
	pgTable,
	text,
	timestamp,
} from "drizzle-orm/pg-core";
import {
	SQLiteSyncDialect,
	sqliteTable,
	text as sqliteText,
} from "drizzle-orm/sqlite-core";
import { describe, expect, it, vi } from "vitest";
import type { DB } from "./drizzle-adapter";
import { drizzleAdapter } from "./drizzle-adapter";
import { drizzleAdapter as drizzleRelationsV2Adapter } from "./relations-v2";

describe("drizzle-adapter", () => {
	it("should create drizzle adapter", () => {
		const db = {
			_: {
				fullSchema: {},
			},
		} as any;
		const config = {
			provider: "sqlite" as const,
		};
		const adapter = drizzleAdapter(db, config);
		expect(adapter).toBeDefined();
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/11258
	 */
	describe("lazy database initialization", () => {
		const adapterFactories = [
			{
				relations: "Relations v1",
				createAdapter: drizzleAdapter,
				relationMetadata: { schema: {} },
			},
			{
				relations: "Relations v2",
				createAdapter: drizzleRelationsV2Adapter,
				relationMetadata: { relations: {} },
			},
		] as const;

		it.for(adapterFactories)(
			"should not initialize a lazy database during $relations adapter construction",
			({ createAdapter }) => {
				const db = new Proxy({} as DB, {
					get() {
						throw new Error("DATABASE_URL is not set");
					},
				});

				expect(() =>
					createAdapter(db, { provider: "pg" })({
						secret: "test-secret-that-is-at-least-32-chars-long!!",
					}),
				).not.toThrow();
			},
		);

		it.for(adapterFactories)(
			"should support a first $relations joined read inside a transaction",
			async ({ createAdapter, relationMetadata }) => {
				const findFirst = vi.fn().mockResolvedValue(null);
				const transactionDatabase = new Proxy(
					{
						query: { user: { findFirst } },
					} as DB,
					{
						get(target, property, receiver) {
							if (property === "_") {
								throw new Error("Transaction metadata should not be read");
							}
							return Reflect.get(target, property, receiver);
						},
					},
				);
				const database = {
					_: relationMetadata,
					transaction: (callback: (transactionDatabase: DB) => unknown) =>
						callback(transactionDatabase),
				} as DB;
				const user = pgTable("user", { id: text("id") });
				const adapter = createAdapter(database, {
					provider: "pg",
					schema: { user },
					transaction: true,
				})({
					advanced: {
						database: { joins: true, validateSchema: false },
					},
				});

				if (!adapter.transaction) {
					throw new Error("Transaction support should be enabled");
				}

				await expect(
					adapter.transaction((transactionAdapter) =>
						transactionAdapter.findOne({
							model: "user",
							where: [],
							join: { session: true },
						}),
					),
				).resolves.toBeNull();
				expect(findFirst).toHaveBeenCalledOnce();
			},
		);
	});

	it("should use unique column fallback for MySQL creates without an id", async () => {
		const userRow = {
			id: 42,
			name: "Test",
			email: "test@example.com",
			emailVerified: false,
			image: null,
			createdAt: new Date(),
			updatedAt: new Date(),
		};
		const userTable = {
			id: { name: "id" },
			name: { name: "name" },
			email: { name: "email" },
			emailVerified: { name: "emailVerified" },
			image: { name: "image" },
			createdAt: { name: "createdAt" },
			updatedAt: { name: "updatedAt" },
		};

		const selectFromWhere = vi.fn().mockReturnValue({
			limit: vi.fn().mockReturnValue({
				execute: vi.fn().mockResolvedValue([userRow]),
			}),
		});
		const selectFrom = vi.fn().mockReturnValue({
			from: vi.fn().mockReturnValue({
				where: selectFromWhere,
			}),
		});

		const txProxy = new Proxy(
			{},
			{
				get(_target, prop) {
					if (prop === "select") return selectFrom;
					return undefined;
				},
			},
		);

		const db = {
			_: { fullSchema: { user: userTable } },
			insert: vi.fn().mockReturnValue({
				values: vi.fn().mockReturnValue({
					config: { values: [{ name: { value: "Test" } }] },
					execute: vi.fn().mockResolvedValue(undefined),
				}),
			}),
			transaction: vi.fn().mockImplementation((fn: any) => fn(txProxy)),
		} as any;
		const factory = drizzleAdapter(db, { provider: "mysql" });
		const adapter = factory({
			secret: "test-secret-that-is-at-least-32-chars-long!!",
			advanced: {
				database: {
					generateId: false,
				},
			},
		});

		const result = await adapter.create({
			model: "user",
			data: {
				name: "Test",
				email: "test@example.com",
			},
		});

		expect(result).toBeDefined();
		expect(db.transaction).toHaveBeenCalled();
	});

	describe("checkMissingFields", () => {
		function createMockDb(schema: Record<string, Record<string, any>>) {
			return {
				_: { fullSchema: schema },
				insert: vi.fn().mockReturnValue({
					values: vi.fn().mockReturnValue({
						returning: vi.fn().mockResolvedValue([{ id: "1", name: "test" }]),
					}),
				}),
			} as any;
		}

		const defaultSecret = "test-secret-that-is-at-least-32-chars-long!!";

		it("should pass when drizzle schema has all required fields with default camelCase names", async () => {
			const userTable = {
				id: { name: "id" },
				name: { name: "name" },
				email: { name: "email" },
				emailVerified: { name: "emailVerified" },
				image: { name: "image" },
				createdAt: { name: "createdAt" },
				updatedAt: { name: "updatedAt" },
			};
			const db = createMockDb({ user: userTable });
			const factory = drizzleAdapter(db, { provider: "sqlite" });
			const adapter = factory({ secret: defaultSecret });

			await expect(
				adapter.create({
					model: "user",
					data: {
						name: "Test",
						email: "test@example.com",
					},
				}),
			).resolves.toBeDefined();
		});

		it("should pass when drizzle schema uses snake_case and fieldName is customized to match", async () => {
			const userTable = {
				id: { name: "id" },
				name: { name: "name" },
				email: { name: "email" },
				email_verified: { name: "email_verified" },
				image: { name: "image" },
				created_at: { name: "created_at" },
				updated_at: { name: "updated_at" },
			};
			const db = createMockDb({ user: userTable });
			const factory = drizzleAdapter(db, { provider: "sqlite" });
			const adapter = factory({
				secret: defaultSecret,
				user: {
					fields: {
						emailVerified: "email_verified",
						createdAt: "created_at",
						updatedAt: "updated_at",
					},
				},
			});

			await expect(
				adapter.create({
					model: "user",
					data: {
						name: "Test",
						email: "test@example.com",
					},
				}),
			).resolves.toBeDefined();
		});

		it("should throw a Drizzle-specific error when a field is missing from the drizzle schema", async () => {
			const userTable = {
				id: { name: "id" },
				name: { name: "name" },
				email: { name: "email" },
				// missing emailVerified, image, createdAt, updatedAt
			};
			const db = createMockDb({ user: userTable });
			const factory = drizzleAdapter(db, { provider: "sqlite" });
			const adapter = factory({ secret: defaultSecret });

			await expect(
				adapter.create({
					model: "user",
					data: {
						name: "Test",
						email: "test@example.com",
					},
				}),
			).rejects.toThrow(
				/does not exist in the "user" Drizzle schema.*update your drizzle schema/,
			);
		});

		it("should throw when schema is not provided", async () => {
			const db = {
				_: {},
				insert: vi.fn(),
			} as any;
			const factory = drizzleAdapter(db, {
				provider: "sqlite",
				schema: undefined,
			});
			const adapter = factory({ secret: defaultSecret });

			await expect(
				adapter.create({
					model: "user",
					data: { name: "Test", email: "test@example.com" },
				}),
			).rejects.toThrow(/Schema not found/);
		});
	});

	describe("where field validation", () => {
		it("rejects a missing field in multiple AND conditions before querying", async () => {
			const account = pgTable("account", {
				accountId: text("account_id").notNull(),
			});
			const select = vi.fn();
			const adapter = drizzleAdapter(
				{ _: { fullSchema: { account } }, select },
				{ provider: "pg", schema: { account } },
			)({ secret: "test-secret-that-is-at-least-32-chars-long!!" });

			await expect(
				adapter.findOne({
					model: "account",
					where: [
						{ field: "providerId", value: "google" },
						{ field: "accountId", value: "subject" },
					],
				}),
			).rejects.toThrow(
				'The field "providerId" does not exist in the schema for the model "account"',
			);
			expect(select).not.toHaveBeenCalled();
		});

		it("rejects inherited field names before querying", async () => {
			const account = pgTable("account", {
				accountId: text("account_id").notNull(),
			});
			const select = vi.fn();
			const adapter = drizzleAdapter(
				{ _: { fullSchema: { account } }, select },
				{ provider: "pg", schema: { account } },
			)({
				secret: "test-secret-that-is-at-least-32-chars-long!!",
				account: { fields: { providerId: "constructor" } },
			});

			await expect(
				adapter.findOne({
					model: "account",
					where: [
						{ field: "providerId", value: "google" },
						{ field: "accountId", value: "subject" },
					],
				}),
			).rejects.toThrow(
				'The field "constructor" does not exist in the schema for the model "account"',
			);
			expect(select).not.toHaveBeenCalled();
		});
	});

	describe.each([
		{ relations: "Relations v1", adapterFactory: drizzleAdapter },
		{ relations: "Relations v2", adapterFactory: drizzleRelationsV2Adapter },
	])("MySQL update re-read ($relations)", ({ adapterFactory }) => {
		const sessionTable = pgTable("session", {
			id: text("id"),
			token: text("token"),
			userId: text("userId"),
			ipAddress: text("ipAddress"),
			userAgent: text("userAgent"),
			expiresAt: timestamp("expiresAt"),
			createdAt: timestamp("createdAt"),
			updatedAt: timestamp("updatedAt"),
		});

		function createMysqlHarness(
			row: Record<string, unknown>,
			executeResult: unknown = [{ affectedRows: 1 }, undefined],
			unchangedRows: Record<string, unknown>[] = [],
		) {
			const selectLimit = vi.fn().mockResolvedValue(unchangedRows);
			const selectFor = vi.fn().mockReturnValue({ limit: selectLimit });
			const rereadWhere = vi.fn((..._args: unknown[]) =>
				Object.assign(Promise.resolve([row]), { for: selectFor }),
			);
			const db = {
				_: { fullSchema: { session: sessionTable } },
				update: vi.fn().mockReturnValue({
					set: vi.fn().mockReturnValue({
						where: vi.fn().mockReturnValue({
							execute: vi.fn().mockResolvedValue(executeResult),
						}),
					}),
				}),
				select: vi.fn().mockReturnValue({
					from: vi.fn().mockReturnValue({ where: rereadWhere }),
				}),
			} satisfies DB;
			const adapter = adapterFactory(db, { provider: "mysql" })({
				secret: "test-secret-that-is-at-least-32-chars-long!!",
			});
			return { adapter, db, rereadWhere, selectFor };
		}

		it("drops updated gt guard from follow-up SELECT so second-precision timestamps still match", async () => {
			const now = new Date("2026-01-01T00:00:00.123Z");
			const newExpiresAt = new Date("2026-01-08T00:00:00.456Z");
			const row = {
				id: "session-1",
				token: "t",
				expiresAt: new Date("2026-01-08T00:00:00.000Z"),
			};
			const { adapter, rereadWhere } = createMysqlHarness(row);

			const result = await adapter.update({
				model: "session",
				where: [
					{ field: "token", value: "t" },
					{ field: "expiresAt", value: now, operator: "gt" },
				],
				update: { expiresAt: newExpiresAt },
			});

			expect(result).toEqual(row);
			const clauses = rereadWhere.mock.calls[0]! as SQL[];
			const params = clauses.flatMap(flattenParams);
			const sqlText = clauses.map(flattenSqlText).join(" ");
			expect(params).toEqual(["t"]);
			expect(params).not.toContainEqual(now);
			expect(params).not.toContainEqual(newExpiresAt);
			expect(sqlText).not.toContain(">");
			expect(sqlText).toContain("=");
		});

		it("drops updated lte guard and queries by remaining equality predicate", async () => {
			const now = new Date("2026-01-01T00:00:00.123Z");
			const future = new Date("2026-01-08T00:00:00.456Z");
			const row = { id: "1", token: "tok", expiresAt: future };
			const { adapter, rereadWhere } = createMysqlHarness(row);

			const result = await adapter.update({
				model: "session",
				where: [
					{ field: "id", value: "1" },
					{ field: "expiresAt", value: now, operator: "lte" },
				],
				update: { expiresAt: future },
			});

			expect(result).toEqual(row);
			const clauses = rereadWhere.mock.calls[0]! as SQL[];
			const params = clauses.flatMap(flattenParams);
			const sqlText = clauses.map(flattenSqlText).join(" ");
			expect(params).toEqual(["1"]);
			expect(params).not.toContainEqual(now);
			expect(params).not.toContainEqual(future);
			expect(sqlText).not.toContain("<=");
			expect(sqlText).toContain("=");
		});

		it.each([
			{
				label: "mysql2 tuple",
				executeResult: [{ affectedRows: 0 }, undefined],
			},
			{
				label: "serverless rowsAffected object",
				executeResult: { rowsAffected: 0 },
			},
		])(
			"checks for an unchanged row under FOR UPDATE and returns null on guard miss when MySQL reports 0 affected rows ($label)",
			async ({ executeResult }) => {
				const now = new Date("2026-01-01T00:00:00.123Z");
				const newExpiresAt = new Date("2026-01-08T00:00:00.456Z");
				const row = { id: "session-1", token: "t", expiresAt: newExpiresAt };
				const { adapter, rereadWhere, selectFor } = createMysqlHarness(
					row,
					executeResult,
				);

				const result = await adapter.update({
					model: "session",
					where: [
						{ field: "token", value: "t" },
						{ field: "expiresAt", value: now, operator: "gt" },
					],
					update: { expiresAt: newExpiresAt },
				});

				expect(result).toBeNull();
				expect(selectFor).toHaveBeenCalledWith("update");
				const clauses = rereadWhere.mock.calls[0]! as SQL[];
				const params = clauses.flatMap(flattenParams);
				expect(params).toContain("t");
				expect(params).toContainEqual(now);
				expect(params).toContainEqual(newExpiresAt);
			},
		);

		it("falls back to eq with the new value when omitting a non-equality guard leaves no predicates", async () => {
			const row = { id: "session-1", token: "new" };
			const { adapter, rereadWhere } = createMysqlHarness(row);

			const result = await adapter.update({
				model: "session",
				where: [{ field: "token", value: "old", operator: "contains" }],
				update: { token: "new" },
			});

			expect(result).toEqual(row);
			const clauses = rereadWhere.mock.calls[0]! as SQL[];
			const params = clauses.flatMap(flattenParams);
			const sqlText = clauses.map(flattenSqlText).join(" ");
			expect(params).toEqual(["new"]);
			expect(params).not.toContain("%old%");
			expect(sqlText.toLowerCase()).not.toContain("like");
			expect(sqlText).toContain("=");
		});

		function flattenParams(expr: SQL): unknown[] {
			return expr.queryChunks.flatMap((chunk) => {
				if (is(chunk, SQL)) return flattenParams(chunk);
				return is(chunk, Param) ? [chunk.value] : [];
			});
		}

		function flattenSqlText(expr: SQL): string {
			return expr.queryChunks
				.map((chunk) => {
					if (is(chunk, SQL)) return flattenSqlText(chunk);
					if (is(chunk, StringChunk)) return chunk.value.join("");
					return "";
				})
				.join("");
		}
	});

	describe("updateMany affected-row count", () => {
		const defaultSecret = "test-secret-that-is-at-least-32-chars-long!!";
		const userTable = pgTable("user", {
			id: text("id"),
			name: text("name"),
			email: text("email"),
			emailVerified: boolean("emailVerified"),
			image: text("image"),
			createdAt: timestamp("createdAt"),
			updatedAt: timestamp("updatedAt"),
		});

		/**
		 * Builds a mock db whose `update().set().where()` chain resolves to the
		 * raw driver result a given dialect produces for an UPDATE.
		 */
		function createUpdateDb(driverResult: unknown) {
			return {
				_: { fullSchema: { user: userTable } },
				update: vi.fn().mockReturnValue({
					set: vi.fn().mockReturnValue({
						where: vi.fn().mockResolvedValue(driverResult),
					}),
				}),
			} as any;
		}

		// updateMany must satisfy the DBAdapter contract: it returns the number
		// of affected rows, not the raw (dialect-specific) driver result.
		it.each([
			{ provider: "sqlite" as const, result: { changes: 2 }, expected: 2 },
			{ provider: "sqlite" as const, result: { changes: 0 }, expected: 0 },
			{ provider: "pg" as const, result: { rowCount: 2 }, expected: 2 },
			{ provider: "pg" as const, result: { rowCount: 0 }, expected: 0 },
			{
				provider: "mysql" as const,
				result: { rowsAffected: 2 },
				expected: 2,
			},
			{
				provider: "mysql" as const,
				result: [{ affectedRows: 2 }],
				expected: 2,
			},
			// postgres-js / bun-sql return an Array subclass carrying `count`;
			// a non-RETURNING write has length 0, so the count must be read off
			// the array itself, not from `result.length`.
			{
				provider: "pg" as const,
				result: Object.assign([], { count: 2 }),
				expected: 2,
			},
			// Cloudflare D1 nests the affected-row count under `meta.changes`.
			{
				provider: "sqlite" as const,
				result: { meta: { changes: 2 } },
				expected: 2,
			},
		])(
			"returns the affected-row count for $provider ($expected)",
			async ({ provider, result, expected }) => {
				const db = createUpdateDb(result);
				const adapter = drizzleAdapter(db, { provider })({
					secret: defaultSecret,
				});

				const count = await adapter.updateMany({
					model: "user",
					where: [{ field: "emailVerified", value: false }],
					update: { emailVerified: true },
				});

				expect(count).toBe(expected);
			},
		);

		it.each([
			{ provider: "sqlite" as const, result: { changes: Number.NaN } },
			{ provider: "pg" as const, result: { rowCount: "2" } },
			{ provider: "mysql" as const, result: [{ affectedRows: Infinity }] },
		])(
			"throws for invalid affected-row counts from $provider",
			async ({ provider, result }) => {
				const db = createUpdateDb(result);
				const adapter = drizzleAdapter(db, { provider })({
					secret: defaultSecret,
				});

				await expect(
					adapter.updateMany({
						model: "user",
						where: [{ field: "emailVerified", value: false }],
						update: { emailVerified: true },
					}),
				).rejects.toThrow(
					"Drizzle adapter updateMany returned an invalid affected row count",
				);
			},
		);
	});

	describe("consumeOne affected-row count", () => {
		const defaultSecret = "test-secret-that-is-at-least-32-chars-long!!";
		const verificationTable = pgTable("verification", {
			id: text("id"),
			identifier: text("identifier"),
			value: text("value"),
			expiresAt: timestamp("expiresAt"),
			createdAt: timestamp("createdAt"),
			updatedAt: timestamp("updatedAt"),
		});
		const verificationRow = {
			id: "verification-1",
			identifier: "reset-password:token",
			value: "user-1",
			expiresAt: new Date(Date.now() + 60_000),
			createdAt: new Date(),
			updatedAt: new Date(),
		};

		function createMysqlConsumeDb(driverResult: unknown) {
			const selectLimit = vi.fn().mockResolvedValue([verificationRow]);
			const selectFor = vi.fn().mockReturnValue({ limit: selectLimit });
			const selectWhere = vi.fn().mockReturnValue({ for: selectFor });
			const selectFrom = vi.fn().mockReturnValue({ where: selectWhere });
			const execute = vi.fn().mockResolvedValue(driverResult);
			const deleteWhere = vi.fn().mockReturnValue({ execute });
			const tx = {
				select: vi.fn().mockReturnValue({ from: selectFrom }),
				delete: vi.fn().mockReturnValue({ where: deleteWhere }),
			};
			const db = {
				_: { fullSchema: { verification: verificationTable } },
				transaction: vi
					.fn()
					.mockImplementation((fn: (transaction: typeof tx) => unknown) =>
						fn(tx),
					),
			} as Parameters<typeof drizzleAdapter>[0];
			return { db };
		}

		it("returns the consumed row for MySQL result-header arrays", async () => {
			const { db } = createMysqlConsumeDb([{ affectedRows: 1 }]);
			const adapter = drizzleAdapter(db, { provider: "mysql" })({
				secret: defaultSecret,
			});

			const result = await adapter.consumeOne({
				model: "verification",
				where: [{ field: "id", value: verificationRow.id }],
			});

			expect(result).toEqual(verificationRow);
			expect(db.transaction).toHaveBeenCalledOnce();
		});

		it("returns null when the MySQL delete does not affect a row", async () => {
			const { db } = createMysqlConsumeDb([{ affectedRows: 0 }]);
			const adapter = drizzleAdapter(db, { provider: "mysql" })({
				secret: defaultSecret,
			});

			const result = await adapter.consumeOne({
				model: "verification",
				where: [{ field: "id", value: verificationRow.id }],
			});

			expect(result).toBeNull();
		});
	});

	// Both entry points carry their own copy of incrementOne, so every case
	// below runs against each; a fix landing in one copy but not the other is
	// caught here, without a database.
	describe.each([
		{ relations: "Relations v1", adapterFactory: drizzleAdapter },
		{ relations: "Relations v2", adapterFactory: drizzleRelationsV2Adapter },
	])("incrementOne ($relations)", ({ adapterFactory }) => {
		const defaultSecret = "test-secret-that-is-at-least-32-chars-long!!";
		const userTable = pgTable("user", {
			id: text("id"),
			name: text("name"),
			email: text("email"),
			emailVerified: boolean("emailVerified"),
			image: text("image"),
			attempts: integer("attempts"),
			createdAt: timestamp("createdAt"),
			updatedAt: timestamp("updatedAt"),
		});

		/**
		 * Builds a mock db that mirrors the adapter's single-row update: a
		 * `select().from().where().limit()` subquery picks one id, then
		 * `update().set().where().returning()` mutates under the guard AND that
		 * id. Captures the `set` payload, the update's `where` args, and the
		 * select guard so a test can assert the `field = field + delta`
		 * expression and that the update repeats the guard alongside the pinned
		 * id, rather than trusting the subquery alone.
		 */
		function createIncrementDb(returned: unknown[]) {
			const calls: {
				set?: Record<string, unknown>;
				whereArgs?: unknown[];
				selectGuard?: unknown[];
			} = {};
			const returning = vi.fn().mockResolvedValue(returned);
			const updateWhere = vi.fn((...args: unknown[]) => {
				calls.whereArgs = args;
				return { returning };
			});
			const set = vi.fn((payload: Record<string, unknown>) => {
				calls.set = payload;
				return { where: updateWhere };
			});
			const targetIds = sql`select id from user`;
			const selectLimit = vi.fn().mockReturnValue(targetIds);
			const selectWhere = vi.fn((...args: unknown[]) => {
				calls.selectGuard = args;
				return { limit: selectLimit };
			});
			const selectFrom = vi.fn().mockReturnValue({ where: selectWhere });
			const db = {
				_: { fullSchema: { user: userTable } },
				select: vi.fn().mockReturnValue({ from: selectFrom }),
				update: vi.fn().mockReturnValue({ set }),
			} as any;
			return { db, calls, targetIds };
		}

		/** Every chunk of an SQL expression, descending into nested SQL. */
		function flattenSqlChunks(expr: SQL): unknown[] {
			return expr.queryChunks.flatMap((chunk) =>
				is(chunk, SQL) ? [chunk, ...flattenSqlChunks(chunk)] : [chunk],
			);
		}

		function createAdapter(db: any) {
			return adapterFactory(db, { provider: "sqlite" })({
				secret: defaultSecret,
				user: {
					additionalFields: {
						attempts: { type: "number", required: false },
					},
				},
			});
		}

		it("compiles each increment to a `COALESCE(column, 0) + delta` expression", async () => {
			const { db, calls } = createIncrementDb([{ id: "user-1", attempts: 4 }]);
			const adapter = createAdapter(db);

			const result = await adapter.incrementOne<{
				id: string;
				attempts: number;
			}>({
				model: "user",
				where: [{ field: "id", value: "user-1" }],
				increment: { attempts: 3 },
			});

			expect(result).toEqual({ id: "user-1", attempts: 4 });
			const expr = calls.set?.attempts;
			expect(is(expr, SQL)).toBe(true);
			const chunks = (expr as SQL).queryChunks;
			// The compiled expression embeds the target column inside COALESCE and
			// a parameterized delta operand, proving the update is
			// `COALESCE(attempts, 0) + 3` without relying on raw primitive SQL chunks.
			expect(chunks).toContainEqual({ value: ["COALESCE("] });
			expect(chunks).toContainEqual(userTable.attempts);
			expect(chunks).toContainEqual({ value: [", 0) + "] });
			expect(
				chunks.some((chunk) => is(chunk, Param) && chunk.value === 3),
			).toBe(true);
			// The guard runs on the SELECT that picks one id (one predicate here),
			// and again on the UPDATE together with that id (one combined predicate).
			expect(calls.selectGuard).toHaveLength(1);
			expect(calls.whereArgs).toHaveLength(1);
		});

		it("applies absolute `set` assignments alongside increments", async () => {
			const { db, calls } = createIncrementDb([
				{ id: "user-1", attempts: 1, name: "Renamed" },
			]);
			const adapter = createAdapter(db);

			await adapter.incrementOne({
				model: "user",
				where: [{ field: "id", value: "user-1" }],
				increment: { attempts: 1 },
				set: { name: "Renamed" },
			});

			expect(is(calls.set?.attempts, SQL)).toBe(true);
			// Absolute assignments are written verbatim, not wrapped in arithmetic.
			expect(calls.set?.name).toBe("Renamed");
		});

		it("mutates at most one row when the guard matches many", async () => {
			// A guard that holds for many rows (`attempts > 0`) must still touch a
			// single row. The adapter selects one id under `.limit(1)` and pins the
			// UPDATE to that id, so a non-unique guard cannot fan out.
			const { db, calls, targetIds } = createIncrementDb([
				{ id: "user-1", attempts: 5 },
			]);
			const adapter = createAdapter(db);

			const result = await adapter.incrementOne({
				model: "user",
				where: [{ field: "attempts", value: 0, operator: "gt" }],
				increment: { attempts: 1 },
			});

			expect(result).toEqual({ id: "user-1", attempts: 5 });

			// The non-unique guard is applied to the SELECT, which is capped to one
			// row, so the UPDATE can touch at most that row.
			expect(db.select).toHaveBeenCalledTimes(1);
			expect(calls.selectGuard).toHaveLength(1);

			// The UPDATE carries one combined predicate: the pinned single-id
			// subquery AND the original guard. Both are required. The subquery keeps
			// the mutation to one row. Repeating the guard is what makes the call a
			// compare-and-swap under concurrency: on PostgreSQL, an UPDATE that
			// waited for a concurrent writer re-checks its own WHERE against the new
			// row version, but not an uncorrelated subquery's — so a guard that lives
			// only in the subquery is never re-evaluated, and every waiting increment
			// succeeds after the first one commits (#10557).
			expect(calls.whereArgs).toHaveLength(1);
			const updateGuard = calls.whereArgs?.[0];
			expect(is(updateGuard, SQL)).toBe(true);
			const predicate = flattenSqlChunks(updateGuard as SQL);
			expect(predicate).toContain(targetIds);
			expect(predicate).toContain(calls.selectGuard?.[0]);
			// ...and they are conjoined: `guard OR id IN (...)` would match by id
			// alone and reopen the race.
			expect(predicate).toContainEqual({ value: [" and "] });
			expect(predicate).not.toContainEqual({ value: [" or "] });
		});

		it("uses the column names the factory already mapped", async () => {
			const table = pgTable("user", {
				id: text("id"),
				name: text("name"),
				email: text("email"),
				emailVerified: boolean("emailVerified"),
				image: text("image"),
				b: integer("b"),
				c: integer("c"),
				createdAt: timestamp("createdAt"),
				updatedAt: timestamp("updatedAt"),
			});
			const { db, calls } = createIncrementDb([{ id: "user-1", b: 1 }]);
			db._.fullSchema.user = table;
			// Field `a` is stored in column `b`, which is also the name of field
			// `b` (stored in column `c`). Mapping `b` a second time would move the
			// increment to column `c`.
			const adapter = adapterFactory(db, { provider: "sqlite" })({
				secret: defaultSecret,
				user: {
					additionalFields: {
						a: { type: "number", required: false, fieldName: "b" },
						b: { type: "number", required: false, fieldName: "c" },
					},
				},
			});

			await adapter.incrementOne({
				model: "user",
				where: [{ field: "id", value: "user-1" }],
				increment: { a: 1 },
			});

			expect(Object.keys(calls.set ?? {})).toEqual(["b"]);
		});

		it("resolves guarded chained aliases to the same column in WHERE and SET", async () => {
			const table = pgTable("user", {
				id: text("id"),
				name: text("name"),
				email: text("email"),
				emailVerified: boolean("emailVerified"),
				image: text("image"),
				occupancy: integer("occupancy"),
				legacyOccupancy: integer("legacyOccupancy"),
				createdAt: timestamp("createdAt"),
				updatedAt: timestamp("updatedAt"),
			});
			const { db, calls } = createIncrementDb([
				{ id: "user-1", occupancy: 4, legacyOccupancy: 0 },
			]);
			db._.fullSchema.user = table;
			// Logical `memberCount` maps to column `occupancy`, and logical
			// `occupancy` maps to column `legacyOccupancy`. The factory already
			// maps `where.field` from `memberCount` to `occupancy`; mapping it
			// again in `convertWhereClause` would check `legacyOccupancy` while
			// `SET` updates `occupancy`.
			const adapter = adapterFactory(db, { provider: "sqlite" })({
				secret: defaultSecret,
				user: {
					additionalFields: {
						memberCount: {
							type: "number",
							required: false,
							fieldName: "occupancy",
						},
						occupancy: {
							type: "number",
							required: false,
							fieldName: "legacyOccupancy",
						},
					},
				},
			});

			const result = await adapter.incrementOne<{
				id: string;
				memberCount: number;
				occupancy: number;
			}>({
				model: "user",
				where: [
					{ field: "id", value: "user-1" },
					{ field: "memberCount", value: 10, operator: "lt" },
				],
				increment: { memberCount: 1 },
			});

			expect(result).toEqual({
				id: "user-1",
				memberCount: 4,
				occupancy: 0,
			});
			expect(Object.keys(calls.set ?? {})).toEqual(["occupancy"]);
			const setExpr = calls.set?.occupancy;
			expect(is(setExpr, SQL)).toBe(true);
			const setChunks = flattenSqlChunks(setExpr as SQL);
			expect(setChunks).toContain(table.occupancy);
			expect(setChunks).not.toContain(table.legacyOccupancy);

			const selectGuard = calls.selectGuard?.[0];
			expect(is(selectGuard, SQL)).toBe(true);
			const selectChunks = flattenSqlChunks(selectGuard as SQL);
			expect(selectChunks).toContain(table.occupancy);
			expect(selectChunks).not.toContain(table.legacyOccupancy);

			const updateGuard = calls.whereArgs?.[0];
			expect(is(updateGuard, SQL)).toBe(true);
			const updateChunks = flattenSqlChunks(updateGuard as SQL);
			expect(updateChunks).toContain(table.occupancy);
			expect(updateChunks).not.toContain(table.legacyOccupancy);
		});

		it("returns null when the guard matches no row", async () => {
			const { db } = createIncrementDb([]);
			const adapter = createAdapter(db);

			const result = await adapter.incrementOne({
				model: "user",
				// A `gt` guard that no row satisfies must yield null, never a row.
				where: [{ field: "attempts", value: 100, operator: "gt" }],
				increment: { attempts: -1 },
			});

			expect(result).toBeNull();
		});
	});

	describe.each([
		{ relations: "Relations v1", adapterFactory: drizzleAdapter },
		{ relations: "Relations v2", adapterFactory: drizzleRelationsV2Adapter },
	])("guarded single-row writes ($relations)", ({ adapterFactory }) => {
		const defaultSecret = "test-secret-that-is-at-least-32-chars-long!!";
		const verificationTable = pgTable("verification", {
			id: text("id"),
			identifier: text("identifier"),
			value: text("value"),
			expiresAt: timestamp("expiresAt"),
			createdAt: timestamp("createdAt"),
			updatedAt: timestamp("updatedAt"),
		});

		function flattenSqlChunks(expr: SQL): unknown[] {
			return expr.queryChunks.flatMap((chunk) =>
				is(chunk, SQL) ? [chunk, ...flattenSqlChunks(chunk)] : [chunk],
			);
		}

		/**
		 * PostgreSQL re-checks a waiting DELETE's own WHERE after a concurrent
		 * write, but not an uncorrelated subquery's, so the guard has to be on
		 * the DELETE itself and not only on the subquery that picks the id.
		 */
		it("repeats the guard on the DELETE that consumes the row", async () => {
			const calls: { selectGuard?: unknown[]; deleteWhere?: unknown[] } = {};
			const targetIds = sql`select id from verification`;
			const returning = vi.fn().mockResolvedValue([{ id: "v-1" }]);
			const db = {
				_: { fullSchema: { verification: verificationTable } },
				select: vi.fn().mockReturnValue({
					from: vi.fn().mockReturnValue({
						where: vi.fn((...args: unknown[]) => {
							calls.selectGuard = args;
							return { limit: vi.fn().mockReturnValue(targetIds) };
						}),
					}),
				}),
				delete: vi.fn().mockReturnValue({
					where: vi.fn((...args: unknown[]) => {
						calls.deleteWhere = args;
						return { returning };
					}),
				}),
			} as never;
			const adapter = adapterFactory(db, { provider: "pg" })({
				secret: defaultSecret,
			});

			const result = await adapter.consumeOne({
				model: "verification",
				where: [{ field: "value", value: "user-1" }],
			});

			expect(result).toEqual({ id: "v-1" });
			expect(calls.deleteWhere).toHaveLength(1);
			const predicate = flattenSqlChunks(calls.deleteWhere?.[0] as SQL);
			expect(predicate).toContain(targetIds);
			expect(predicate).toContain(calls.selectGuard?.[0]);
			expect(predicate).toContainEqual({ value: [" and "] });
			expect(predicate).not.toContainEqual({ value: [" or "] });
		});

		function createMysqlUpdateDb(
			driverResult: unknown,
			rows: { reselected: unknown[]; unchanged: unknown[] },
		) {
			const calls: { selectWhere?: unknown[]; selectLock?: unknown } = {};
			const execute = vi.fn().mockResolvedValue(driverResult);
			const db = {
				_: { fullSchema: { verification: verificationTable } },
				update: vi.fn().mockReturnValue({
					set: vi.fn().mockReturnValue({
						where: vi.fn().mockReturnValue({ execute, config: {} }),
					}),
				}),
				select: vi.fn().mockReturnValue({
					from: vi.fn().mockReturnValue({
						where: vi.fn((...args: unknown[]) => {
							calls.selectWhere = args;
							return Object.assign(Promise.resolve(rows.reselected), {
								for: vi.fn((strength: unknown) => {
									calls.selectLock = strength;
									return {
										limit: vi.fn().mockResolvedValue(rows.unchanged),
									};
								}),
							});
						}),
					}),
				}),
			} as never;
			const adapter = adapterFactory(db, { provider: "mysql" })({
				secret: defaultSecret,
			});
			return { adapter, calls };
		}

		const guardedUpdate = {
			model: "verification",
			where: [
				{ field: "id", value: "v-1" },
				{ field: "value", value: "old" },
			],
			update: { value: "new" },
		};

		it("returns null when a guarded MySQL update matches no row", async () => {
			// Another writer already stored "new" and the row still exists, but the
			// guard `value = old` no longer holds, so the update matched nothing.
			const concurrentRow = { id: "v-1", value: "new" };
			const { adapter, calls } = createMysqlUpdateDb([{ affectedRows: 0 }], {
				reselected: [concurrentRow],
				unchanged: [],
			});

			const result = await adapter.update(guardedUpdate);

			expect(result).toBeNull();
			// The confirmation read requires the original guard and the assigned
			// value together, which no row can satisfy for a real transition.
			const predicate = flattenSqlChunks(calls.selectWhere?.[0] as SQL);
			expect(
				predicate.some((chunk) => is(chunk, Param) && chunk.value === "old"),
			).toBe(true);
			expect(
				predicate.some((chunk) => is(chunk, Param) && chunk.value === "new"),
			).toBe(true);
		});

		it("returns the row for an idempotent MySQL update reported as 0 changed rows", async () => {
			const stored = { id: "v-1", value: "same" };
			const { adapter, calls } = createMysqlUpdateDb([{ affectedRows: 0 }], {
				reselected: [],
				unchanged: [stored],
			});

			const result = await adapter.update({
				model: "verification",
				where: [{ field: "id", value: "v-1" }],
				update: { value: "same" },
			});

			expect(result).toEqual(stored);
			// A plain SELECT inside a REPEATABLE READ transaction reads the
			// snapshot, which can still match a guard the UPDATE found broken.
			expect(calls.selectLock).toBe("update");
		});

		it("re-selects the updated row when the MySQL update matched", async () => {
			const updated = { id: "v-1", value: "new" };
			const { adapter } = createMysqlUpdateDb([{ affectedRows: 1 }], {
				reselected: [updated],
				unchanged: [],
			});

			await expect(adapter.update(guardedUpdate)).resolves.toEqual(updated);
		});

		it("keeps the MySQL read-back when the driver reports no row count", async () => {
			const updated = { id: "v-1", value: "new" };
			const { adapter } = createMysqlUpdateDb(
				{},
				{ reselected: [updated], unchanged: [] },
			);

			await expect(adapter.update(guardedUpdate)).resolves.toEqual(updated);
		});
	});

	describe.each([
		{ relations: "Relations v1", adapterFactory: drizzleAdapter },
		{ relations: "Relations v2", adapterFactory: drizzleRelationsV2Adapter },
	])("LIKE wildcard escaping ($relations)", ({ adapterFactory }) => {
		const defaultSecret = "test-secret-that-is-at-least-32-chars-long!!";
		const userTable = pgTable("user", {
			id: text("id"),
			name: text("name"),
			email: text("email"),
			emailVerified: boolean("emailVerified"),
			image: text("image"),
			createdAt: timestamp("createdAt"),
			updatedAt: timestamp("updatedAt"),
		});

		const dialectByProvider = {
			sqlite: new SQLiteSyncDialect(),
			pg: new PgDialect(),
			mysql: new MySqlDialect(),
		};

		function compileWhere(provider: "sqlite" | "pg" | "mysql", expr: SQL) {
			return dialectByProvider[provider].sqlToQuery(expr);
		}

		function createSelectDb(provider: "sqlite" | "pg" | "mysql") {
			const capturedWhere: SQL[] = [];
			const builder: Record<string, unknown> = {};
			builder.limit = vi.fn(() => builder);
			builder.offset = vi.fn(() => builder);
			builder.orderBy = vi.fn(() => builder);
			builder.where = vi.fn((...clauses: SQL[]) => {
				capturedWhere.push(...clauses);
				return Promise.resolve([]);
			});
			const db: DB = {
				_: { fullSchema: { user: userTable } },
				select: vi.fn().mockReturnValue({
					from: vi.fn().mockReturnValue(builder),
				}),
			};
			const adapter = adapterFactory(db, { provider })({
				secret: defaultSecret,
			});
			return { adapter, capturedWhere };
		}

		it.each([
			{ provider: "sqlite" as const, insensitiveUsesIlike: false },
			{ provider: "pg" as const, insensitiveUsesIlike: true },
			{ provider: "mysql" as const, insensitiveUsesIlike: false },
		])(
			"emits ESCAPE '!' and escapes !, %, _ in single, AND, and OR filters on $provider",
			async ({ provider, insensitiveUsesIlike }) => {
				const { adapter, capturedWhere } = createSelectDb(provider);
				const raw = "a!%_\\b";
				const escaped = "a!!!%!_\\b";

				// Single condition — sensitive and insensitive
				for (const operator of [
					"contains",
					"starts_with",
					"ends_with",
				] as const) {
					const expectedPattern =
						operator === "contains"
							? `%${escaped}%`
							: operator === "starts_with"
								? `${escaped}%`
								: `%${escaped}`;

					capturedWhere.length = 0;
					await adapter.findMany({
						model: "user",
						where: [{ field: "name", operator, value: raw }],
					});
					expect(capturedWhere).toHaveLength(1);
					const sensitive = compileWhere(provider, capturedWhere[0]!);
					expect(sensitive.sql).toContain("LIKE");
					expect(sensitive.sql).toContain("ESCAPE '!'");
					expect(sensitive.params).toEqual([expectedPattern]);

					capturedWhere.length = 0;
					await adapter.findMany({
						model: "user",
						where: [
							{ field: "name", operator, value: raw, mode: "insensitive" },
						],
					});
					expect(capturedWhere).toHaveLength(1);
					const insensitive = compileWhere(provider, capturedWhere[0]!);
					expect(insensitive.sql).toContain("ESCAPE '!'");
					if (insensitiveUsesIlike) {
						expect(insensitive.sql).toContain("ILIKE");
					} else {
						expect(insensitive.sql).toContain("LOWER(");
						expect(insensitive.sql).toContain("LIKE LOWER(");
					}
					expect(insensitive.params).toEqual([expectedPattern]);
				}

				// Compound AND + OR filters
				capturedWhere.length = 0;
				await adapter.findMany({
					model: "user",
					where: [
						{ field: "name", operator: "contains", value: "a_b" },
						{
							field: "email",
							operator: "starts_with",
							value: "100%",
							connector: "AND",
						},
						{
							field: "name",
							operator: "ends_with",
							value: "c!d",
							connector: "OR",
							mode: "insensitive",
						},
					],
				});
				expect(capturedWhere).toHaveLength(1);
				const compound = compileWhere(provider, capturedWhere[0]!);
				expect(compound.sql.match(/ESCAPE '!'/g)).toHaveLength(3);
				expect(compound.params).toEqual(["%a!_b%", "100!%%", "%c!!d"]);
			},
		);

		it("coerces numbers and booleans and rejects nullish or object LIKE operands", async () => {
			const { adapter, capturedWhere } = createSelectDb("sqlite");

			await adapter.findMany({
				model: "user",
				where: [{ field: "name", operator: "contains", value: 42 }],
			});
			await adapter.findMany({
				model: "user",
				where: [{ field: "name", operator: "starts_with", value: true }],
			});
			expect(
				capturedWhere.map((clause) => compileWhere("sqlite", clause).params),
			).toEqual([["%42%"], ["true%"]]);

			for (const invalid of [null, undefined, { nested: 1 }, ["a"]]) {
				await expect(
					adapter.findMany({
						model: "user",
						where: [
							{ field: "name", operator: "contains", value: invalid as never },
						],
					}),
				).rejects.toThrow(
					'The value for the field "name" must be a string, number, or boolean when using the "contains" operator.',
				);
			}
		});
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/8655
	 * @see https://github.com/better-auth/better-auth/issues/7440
	 */
	describe("JSON and array serialization configuration", () => {
		const adapterFactories = [
			{
				relations: "Relations v1",
				createAdapter: drizzleAdapter,
			},
			{
				relations: "Relations v2",
				createAdapter: drizzleRelationsV2Adapter,
			},
		] as const;

		function createAdapterOptions(
			typeMap: Record<string, "json" | "string[]" | "number[]"> = {
				metadata: "json",
				tags: "string[]",
			},
		) {
			const fields: Record<string, { type: "json" | "string[]" | "number[]" }> =
				{};
			for (const [k, t] of Object.entries(typeMap)) {
				fields[k] = { type: t };
			}
			return {
				plugins: [
					{
						id: "test-plugin",
						schema: {
							testModel: {
								fields,
							},
						},
					},
				],
			};
		}

		function createMockDb(
			provider: "sqlite" | "mysql" | "pg",
			table: Record<string, any>,
			storedRow?: Record<string, any>,
		) {
			let capturedValues: any = null;
			const makeRowsPromise = () => {
				const rows = [storedRow ?? capturedValues ?? { id: "1" }];
				return Object.assign(Promise.resolve(rows), {
					limit: vi.fn().mockImplementation(() => makeRowsPromise()),
					execute: vi.fn().mockResolvedValue(rows),
				});
			};
			const selectChain = {
				from: vi.fn().mockImplementation(() => ({
					where: vi.fn().mockImplementation(() => makeRowsPromise()),
				})),
			};
			const db = {
				_: {
					fullSchema: { testModel: table },
					relations: { testModel: { table } },
				},
				insert: vi.fn().mockReturnValue({
					values: vi.fn().mockImplementation((val) => {
						capturedValues = val;
						if (provider === "mysql") {
							return {
								execute: vi.fn().mockResolvedValue([{ affectedRows: 1 }]),
							};
						}
						return {
							returning: vi.fn().mockResolvedValue([val]),
						};
					}),
				}),
				select: vi.fn().mockImplementation(() => selectChain),
				transaction: vi
					.fn()
					.mockImplementation((fn: any) => fn({ select: () => selectChain })),
			} as any;

			return { db, getCapturedValues: () => capturedValues };
		}

		it.for(adapterFactories)(
			"leaves values unstringified for JSON-mode SQLite, MySQL json(), and PG native columns ($relations)",
			async ({ createAdapter }) => {
				const sqliteTableDef = sqliteTable("testModel", {
					id: sqliteText("id").primaryKey(),
					metadata: sqliteText("metadata", { mode: "json" }),
					tags: sqliteText("tags", { mode: "json" }),
				});
				const mysqlTableDef = mysqlTable("testModel", {
					id: mysqlText("id").primaryKey(),
					metadata: mysqlJson("metadata"),
					tags: mysqlJson("tags"),
				});
				const pgTableDef = pgTable("testModel", {
					id: text("id").primaryKey(),
					metadata: pgJsonb("metadata"),
					tags: text("tags").array(),
				});

				const metadata = { theme: "dark", count: 42 };
				const tags = ["auth", "drizzle"];

				for (const [provider, table] of [
					["sqlite", sqliteTableDef],
					["mysql", mysqlTableDef],
					["pg", pgTableDef],
				] as const) {
					const { db, getCapturedValues } = createMockDb(provider, table);
					const adapter = createAdapter(db, {
						provider,
						schema: { testModel: table },
					})(createAdapterOptions());

					await adapter.create({
						model: "testModel",
						data: { metadata, tags },
					});

					expect(getCapturedValues().metadata).toEqual(metadata);
					expect(typeof getCapturedValues().metadata).toBe("object");
					expect(getCapturedValues().tags).toEqual(tags);
					expect(Array.isArray(getCapturedValues().tags)).toBe(true);
				}
			},
		);

		it.for(adapterFactories)(
			"serializes and deserializes MySQL text() array columns and pre-#6601 plain SQLite text() columns ($relations)",
			async ({ createAdapter }) => {
				const legacySqliteTable = sqliteTable("testModel", {
					id: sqliteText("id").primaryKey(),
					metadata: sqliteText("metadata"),
					tags: sqliteText("tags"),
				});
				const mysqlTextArrayTable = mysqlTable("testModel", {
					id: mysqlText("id").primaryKey(),
					metadata: mysqlJson("metadata"),
					tags: mysqlText("tags"),
					scores: mysqlText("scores"),
				});

				const metadata = { theme: "dark" };
				const tags = ["auth", "drizzle"];
				const scores = [10, 20];

				// SQLite pre-#6601 plain text() schema
				{
					const { db, getCapturedValues } = createMockDb(
						"sqlite",
						legacySqliteTable,
					);
					const adapter = createAdapter(db, {
						provider: "sqlite",
						schema: { testModel: legacySqliteTable },
					})(createAdapterOptions());

					const created = await adapter.create<{
						metadata: typeof metadata;
						tags: string[];
					}>({
						model: "testModel",
						data: { metadata, tags },
					});

					expect(getCapturedValues().metadata).toBe(JSON.stringify(metadata));
					expect(getCapturedValues().tags).toBe(JSON.stringify(tags));
					expect(created.metadata).toEqual(metadata);
					expect(created.tags).toEqual(tags);
				}

				// MySQL CLI-emitted text() columns for string[] and number[] alongside json()
				{
					const { db, getCapturedValues } = createMockDb(
						"mysql",
						mysqlTextArrayTable,
					);
					const adapter = createAdapter(db, {
						provider: "mysql",
						schema: { testModel: mysqlTextArrayTable },
					})(
						createAdapterOptions({
							metadata: "json",
							tags: "string[]",
							scores: "number[]",
						}),
					);

					const created = await adapter.create<{
						metadata: typeof metadata;
						tags: string[];
						scores: number[];
					}>({
						model: "testModel",
						data: { metadata, tags, scores },
					});

					expect(getCapturedValues().metadata).toEqual(metadata);
					expect(getCapturedValues().tags).toBe(JSON.stringify(tags));
					expect(getCapturedValues().scores).toBe(JSON.stringify(scores));
					expect(created.metadata).toEqual(metadata);
					expect(created.tags).toEqual(tags);
					expect(created.scores).toEqual(scores);
				}
			},
		);

		it.for(adapterFactories)(
			"decodes legacy double-encoded SQLite rows read back through JSON-mode columns ($relations)",
			async ({ createAdapter }) => {
				const sqliteTableDef = sqliteTable("testModel", {
					id: sqliteText("id").primaryKey(),
					metadata: sqliteText("metadata", { mode: "json" }),
					tags: sqliteText("tags", { mode: "json" }),
				});
				// Simulate Drizzle's mapFromDriverValue having decoded one layer of
				// a pre-fix double-encoded row, leaving JSON strings in the row.
				const rowAfterSingleDrizzleParse = {
					id: "1",
					metadata: '{"theme":"dark"}',
					tags: '["https://app.example/callback"]',
				};
				const { db } = createMockDb(
					"sqlite",
					sqliteTableDef,
					rowAfterSingleDrizzleParse,
				);
				const adapter = createAdapter(db, {
					provider: "sqlite",
					schema: { testModel: sqliteTableDef },
				})(createAdapterOptions());

				const found = await adapter.findOne<{
					id: string;
					metadata: Record<string, unknown>;
					tags: string[];
				}>({
					model: "testModel",
					where: [{ field: "id", value: "1" }],
				});

				expect(found?.metadata).toEqual({ theme: "dark" });
				expect(found?.tags).toEqual(["https://app.example/callback"]);
			},
		);

		it.for(adapterFactories)(
			"should allow user override of supportsJSON and supportsArrays via config without double-stringifying ($relations)",
			async ({ createAdapter }) => {
				const sqliteTableDef = sqliteTable("testModel", {
					id: sqliteText("id").primaryKey(),
					metadata: sqliteText("metadata"),
					tags: sqliteText("tags"),
				});
				const { db, getCapturedValues } = createMockDb(
					"sqlite",
					sqliteTableDef,
				);

				const adapter = createAdapter(db, {
					provider: "sqlite",
					schema: { testModel: sqliteTableDef },
					supportsJSON: false,
					supportsArrays: false,
				})(createAdapterOptions());

				const metadata = { theme: "dark" };
				const tags = ["auth"];

				await adapter.create({
					model: "testModel",
					data: { metadata, tags },
				});

				// Pre-stringified once by factory; toDriverJsonOrArray must not double-stringify strings.
				expect(getCapturedValues().metadata).toBe(JSON.stringify(metadata));
				expect(getCapturedValues().tags).toBe(JSON.stringify(tags));
			},
		);
	});
});
