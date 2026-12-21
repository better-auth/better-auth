import { DatabaseSync } from "node:sqlite";
import {
	DummyDriver,
	Kysely,
	PostgresAdapter,
	PostgresIntrospector,
	PostgresQueryCompiler,
	SqliteDialect,
} from "kysely";
import { describe, expect, it, vi } from "vitest";
import { kyselyAdapter } from "./kysely-adapter";
import { NodeSqliteDialect } from "./node-sqlite-dialect";

describe("kysely-adapter", () => {
	it("should create kysely adapter", () => {
		const db = new Kysely({
			dialect: new SqliteDialect({
				database: {
					close: () => {},
					prepare: () =>
						({
							all: () => [],
							run: () => {},
							get: () => {},
							iterate: () => [],
						}) as any,
				} as any,
			}),
		});
		const adapter = kyselyAdapter(db);
		expect(adapter).toBeDefined();
	});

	it("keeps model identity when a custom name matches another schema key", async ({
		onTestFinished,
	}) => {
		const sqlite = new DatabaseSync(":memory:");
		sqlite.exec(`
			CREATE TABLE account (
				id TEXT PRIMARY KEY,
				name TEXT NOT NULL,
				email TEXT NOT NULL,
				emailVerified INTEGER NOT NULL,
				image TEXT,
				createdAt TEXT NOT NULL,
				updatedAt TEXT NOT NULL
			);
			CREATE TABLE session (
				id TEXT PRIMARY KEY,
				token TEXT NOT NULL,
				userId TEXT NOT NULL,
				expiresAt TEXT NOT NULL,
				ipAddress TEXT,
				userAgent TEXT,
				createdAt TEXT NOT NULL,
				updatedAt TEXT NOT NULL
			);
		`);
		const db = new Kysely<unknown>({
			dialect: new NodeSqliteDialect({ database: sqlite }),
		});
		onTestFinished(() => db.destroy());
		const adapter = kyselyAdapter(db, { type: "sqlite" })({
			user: { modelName: "account" },
			account: { modelName: "identity" },
			advanced: { database: { joins: true } },
		});
		const now = new Date();

		await adapter.create({
			model: "user",
			data: {
				id: "user-id",
				name: "Ada",
				email: "ada@example.com",
				emailVerified: false,
				createdAt: now,
				updatedAt: now,
			},
			forceAllowId: true,
		});
		await adapter.create({
			model: "session",
			data: {
				id: "session-id",
				token: "session-token",
				userId: "user-id",
				expiresAt: new Date(now.getTime() + 60_000),
				createdAt: now,
				updatedAt: now,
			},
			forceAllowId: true,
		});

		const session = await adapter.findOne<{ user: { email: string } }>({
			model: "session",
			where: [{ field: "id", value: "session-id" }],
			join: { user: true },
		});
		expect(session?.user.email).toBe("ada@example.com");
	});

	it("consumeOne deletes only the selected row for non-unique predicates", async () => {
		const selectQuery = {
			select: vi.fn(() => selectQuery),
			where: vi.fn(() => selectQuery),
			limit: vi.fn(() => selectQuery),
		};
		const deleted = {
			id: "verification-1",
			identifier: "same-identifier",
			value: "first",
		};
		const deleteQuery = {
			where: vi.fn(() => deleteQuery),
			returningAll: vi.fn(() => deleteQuery),
			executeTakeFirst: vi.fn().mockResolvedValue(deleted),
		};
		const db = {
			selectFrom: vi.fn(() => selectQuery),
			deleteFrom: vi.fn(() => deleteQuery),
		} as any;
		const adapter = kyselyAdapter(db)({});

		const result = await adapter.consumeOne({
			model: "verification",
			where: [{ field: "identifier", value: "same-identifier" }],
		});

		expect(result).toEqual(deleted);
		expect(selectQuery.select).toHaveBeenCalledWith("verification.id");
		expect(selectQuery.where).toHaveBeenCalledTimes(1);
		expect(deleteQuery.where).toHaveBeenCalledTimes(2);
		expect(deleteQuery.where).toHaveBeenCalledWith(
			"verification.id",
			"in",
			selectQuery,
		);
		expect(deleteQuery.where).toHaveBeenNthCalledWith(2, expect.any(Function));
		expect(deleteQuery.returningAll).toHaveBeenCalledTimes(1);
	});

	it("consumeOne uses a top(1) subquery and OUTPUT on mssql", async () => {
		// SQL Server rejects `LIMIT`; the single-row subquery must compile to
		// `select top(1) ...` and the delete must return the row via `OUTPUT`.
		const selectQuery = {
			select: vi.fn(() => selectQuery),
			where: vi.fn(() => selectQuery),
			top: vi.fn(() => selectQuery),
			limit: vi.fn(() => selectQuery),
		};
		const deleted = {
			id: "verification-1",
			identifier: "same-identifier",
			value: "first",
		};
		const deleteQuery = {
			where: vi.fn(() => deleteQuery),
			outputAll: vi.fn(() => deleteQuery),
			executeTakeFirst: vi.fn().mockResolvedValue(deleted),
		};
		const db = {
			selectFrom: vi.fn(() => selectQuery),
			deleteFrom: vi.fn(() => deleteQuery),
		} as any;
		const adapter = kyselyAdapter(db, { type: "mssql" })({});

		const result = await adapter.consumeOne({
			model: "verification",
			where: [{ field: "identifier", value: "same-identifier" }],
		});

		expect(result).toEqual(deleted);
		expect(selectQuery.top).toHaveBeenCalledTimes(1);
		expect(selectQuery.top).toHaveBeenCalledWith(1);
		expect(selectQuery.limit).not.toHaveBeenCalled();
		expect(deleteQuery.where).toHaveBeenCalledWith(
			"verification.id",
			"in",
			selectQuery,
		);
		expect(deleteQuery.where).toHaveBeenNthCalledWith(2, expect.any(Function));
		expect(deleteQuery.outputAll).toHaveBeenCalledWith("deleted");
	});

	/**
	 * @see https://node-postgres.com/features/types
	 */
	describe("JSON arrays on PostgreSQL", () => {
		const compiledParameters = () => {
			const parameters: unknown[][] = [];
			const db = new Kysely<unknown>({
				dialect: {
					createAdapter: () => new PostgresAdapter(),
					createDriver: () => new DummyDriver(),
					createIntrospector: (db) => new PostgresIntrospector(db),
					createQueryCompiler: () => new PostgresQueryCompiler(),
				},
				log: (event) => {
					parameters.push([...event.query.parameters]);
				},
			});
			const adapter = kyselyAdapter(db, { type: "postgres" })({
				plugins: [
					{
						id: "json-array-test",
						schema: {
							testModel: {
								fields: { json: { type: "json", required: false } },
							},
						},
					},
				],
			});
			return { adapter, parameters };
		};

		it("writes a top-level JSON array as JSON text", async () => {
			const { adapter, parameters } = compiledParameters();
			await adapter.updateMany({
				model: "testModel",
				where: [{ field: "id", value: "row-1" }],
				update: { json: [{ type: "payment" }] },
			});
			expect(parameters).toEqual([['[{"type":"payment"}]', "row-1"]]);
		});

		it("keeps each value of an in or not_in filter on a JSON field", async () => {
			const { adapter, parameters } = compiledParameters();
			await adapter.updateMany({
				model: "testModel",
				where: [
					{ field: "json", operator: "in", value: [1, 2] },
					{ field: "json", operator: "not_in", value: [3, 4] },
				],
				update: { json: { done: true } },
			});
			expect(parameters).toEqual([[{ done: true }, 1, 2, 3, 4]]);
		});
	});

	describe("findOne, update, and delete with a non-unique where", () => {
		interface WidgetsTable {
			id: string;
			name: string;
			status: string;
		}

		async function setup() {
			const sqlite = new DatabaseSync(":memory:");
			sqlite
				.prepare(
					"CREATE TABLE widgets (id TEXT PRIMARY KEY, name TEXT, status TEXT)",
				)
				.run();
			const executedSql: string[] = [];
			const db = new Kysely<{ widgets: WidgetsTable }>({
				dialect: new NodeSqliteDialect({ database: sqlite }),
				log(event) {
					if (event.level === "query") {
						executedSql.push(event.query.sql);
					}
				},
			});
			const adapter = kyselyAdapter(db, { type: "sqlite" })({
				plugins: [
					{
						id: "widgets-test",
						schema: {
							widgets: {
								fields: {
									name: { type: "string" },
									status: { type: "string" },
								},
							},
						},
					},
				],
			});
			await db
				.insertInto("widgets")
				.values([
					{ id: "a", name: "shared", status: "open" },
					{ id: "b", name: "shared", status: "open" },
				])
				.execute();
			return { db, adapter, executedSql };
		}

		it("findOne limits the primary subquery to one row", async () => {
			const { db, adapter, executedSql } = await setup();
			try {
				const result = await adapter.findOne<WidgetsTable>({
					model: "widgets",
					where: [{ field: "name", value: "shared" }],
				});
				expect(result).not.toBeNull();
				expect(["a", "b"]).toContain(result!.id);
				expect(
					executedSql.some(
						(sql) =>
							sql.toLowerCase().includes("limit") ||
							sql.toLowerCase().includes("top"),
					),
				).toBe(true);
			} finally {
				await db.destroy();
			}
		});

		it("update mutates exactly one matching row", async () => {
			const { db, adapter } = await setup();
			try {
				const result = await adapter.update<WidgetsTable>({
					model: "widgets",
					where: [{ field: "name", value: "shared" }],
					update: { status: "claimed" },
				});
				expect(result?.status).toBe("claimed");
				const rows = await db
					.selectFrom("widgets")
					.selectAll()
					.where("name", "=", "shared")
					.execute();
				expect(rows.filter((row) => row.status === "claimed")).toHaveLength(1);
				expect(rows.filter((row) => row.status === "open")).toHaveLength(1);
			} finally {
				await db.destroy();
			}
		});

		it("delete removes exactly one matching row", async () => {
			const { db, adapter } = await setup();
			try {
				await adapter.delete({
					model: "widgets",
					where: [{ field: "name", value: "shared" }],
				});
				const remaining = await db
					.selectFrom("widgets")
					.selectAll()
					.where("name", "=", "shared")
					.execute();
				expect(remaining).toHaveLength(1);
			} finally {
				await db.destroy();
			}
		});
	});

	describe("mysql update query shape", () => {
		function setupMysqlUpdate(options?: {
			lockedRow?: { id: string } | null;
			numUpdatedRows?: number;
			returnedRow?: { id: string; value: string } | null;
		}) {
			const lockQuery = {
				select: vi.fn(() => lockQuery),
				forUpdate: vi.fn(() => lockQuery),
				where: vi.fn(() => lockQuery),
				limit: vi.fn(() => lockQuery),
				executeTakeFirst: vi
					.fn()
					.mockResolvedValue(
						options && "lockedRow" in options
							? options.lockedRow
							: { id: "verification-1" },
					),
			};
			const updateQuery = {
				set: vi.fn(() => updateQuery),
				where: vi.fn(() => updateQuery),
				executeTakeFirst: vi.fn().mockResolvedValue({
					numUpdatedRows: BigInt(options?.numUpdatedRows ?? 1),
				}),
			};
			const reselectQuery = {
				selectAll: vi.fn(() => reselectQuery),
				where: vi.fn(() => reselectQuery),
				limit: vi.fn(() => reselectQuery),
				executeTakeFirst: vi
					.fn()
					.mockResolvedValue(
						options && "returnedRow" in options
							? options.returnedRow
							: { id: "verification-1", value: "updated" },
					),
			};
			let selectCount = 0;
			const trx = {
				selectFrom: vi.fn(() => {
					selectCount += 1;
					return selectCount === 1 ? lockQuery : reselectQuery;
				}),
				updateTable: vi.fn(() => updateQuery),
			};
			const db = {
				transaction: vi.fn(() => ({
					execute: (cb: (transaction: typeof trx) => unknown) => cb(trx),
				})),
			};
			const adapter = kyselyAdapter(db as never, { type: "mysql" })({});
			return { adapter, trx, lockQuery, updateQuery, reselectQuery };
		}

		it("locks one row with forUpdate and pins the write to that id", async () => {
			const { adapter, trx, lockQuery, updateQuery, reselectQuery } =
				setupMysqlUpdate();

			const result = await adapter.update({
				model: "verification",
				where: [{ field: "identifier", value: "same-identifier" }],
				update: { value: "updated" },
			});

			expect(result).toEqual({ id: "verification-1", value: "updated" });
			expect(lockQuery.forUpdate).toHaveBeenCalledTimes(1);
			expect(lockQuery.limit).toHaveBeenCalledWith(1);
			expect(trx.updateTable).toHaveBeenCalledTimes(1);
			expect(updateQuery.where).toHaveBeenCalledWith(
				"verification.id",
				"=",
				"verification-1",
			);
			expect(reselectQuery.where).toHaveBeenCalledWith(
				"verification.id",
				"=",
				"verification-1",
			);
			expect(reselectQuery.limit).toHaveBeenCalledWith(1);
		});

		it("returns null when the lock select matches no row", async () => {
			const { adapter, trx } = setupMysqlUpdate({ lockedRow: null });

			const result = await adapter.update({
				model: "verification",
				where: [{ field: "identifier", value: "missing" }],
				update: { value: "updated" },
			});

			expect(result).toBeNull();
			expect(trx.updateTable).not.toHaveBeenCalled();
		});

		it("returns null when the guarded update matches zero rows", async () => {
			const { adapter, reselectQuery } = setupMysqlUpdate({
				numUpdatedRows: 0,
			});

			const result = await adapter.update({
				model: "verification",
				where: [
					{ field: "id", value: "verification-1" },
					{ field: "value", operator: "eq", value: null },
				],
				update: { value: "updated" },
			});

			expect(result).toBeNull();
			expect(reselectQuery.executeTakeFirst).not.toHaveBeenCalled();
		});
	});
});
