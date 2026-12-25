import { DatabaseSync } from "node:sqlite";
import {
	DummyDriver,
	Kysely,
	MssqlAdapter,
	MssqlIntrospector,
	MssqlQueryCompiler,
	MysqlAdapter,
	MysqlIntrospector,
	MysqlQueryCompiler,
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

	it("stores SQL NULL and queries IS NULL / IS NOT NULL for optional json fields on SQLite", async ({
		onTestFinished,
	}) => {
		const sqlite = new DatabaseSync(":memory:");
		sqlite.exec(`
			CREATE TABLE testModel (
				id TEXT PRIMARY KEY,
				name TEXT NOT NULL,
				metadata TEXT
			);
		`);
		const db = new Kysely<unknown>({
			dialect: new NodeSqliteDialect({ database: sqlite }),
		});
		onTestFinished(() => db.destroy());
		const adapter = kyselyAdapter(db, { type: "sqlite" })({
			plugins: [
				{
					id: "json-null-test",
					schema: {
						testModel: {
							fields: {
								name: { type: "string", required: true },
								metadata: { type: "json", required: false },
							},
						},
					},
				},
			],
		});

		await adapter.create({
			model: "testModel",
			data: { id: "omitted", name: "Omitted" },
			forceAllowId: true,
		});
		await adapter.create({
			model: "testModel",
			data: { id: "explicit-null", name: "Explicit Null", metadata: null },
			forceAllowId: true,
		});
		await adapter.create({
			model: "testModel",
			data: { id: "populated", name: "Populated", metadata: { role: "admin" } },
			forceAllowId: true,
		});
		await adapter.create({
			model: "testModel",
			data: { id: "cleared", name: "Cleared", metadata: { temp: true } },
			forceAllowId: true,
		});
		await adapter.update({
			model: "testModel",
			where: [{ field: "id", value: "cleared" }],
			update: { metadata: null },
		});

		const rawRows = sqlite
			.prepare("SELECT id, metadata FROM testModel ORDER BY id")
			.all() as Array<{ id: string; metadata: string | null }>;
		expect(rawRows).toEqual([
			{ id: "cleared", metadata: null },
			{ id: "explicit-null", metadata: null },
			{ id: "omitted", metadata: null },
			{ id: "populated", metadata: '{"role":"admin"}' },
		]);

		const nullRows = await adapter.findMany<{ id: string; metadata: unknown }>({
			model: "testModel",
			where: [{ field: "metadata", operator: "eq", value: null }],
			sortBy: { field: "id", direction: "asc" },
		});
		expect(nullRows.map((row) => row.id)).toEqual([
			"cleared",
			"explicit-null",
			"omitted",
		]);

		const nonNullRows = await adapter.findMany<{
			id: string;
			metadata: unknown;
		}>({
			model: "testModel",
			where: [{ field: "metadata", operator: "ne", value: null }],
		});
		expect(nonNullRows).toEqual([
			{ id: "populated", name: "Populated", metadata: { role: "admin" } },
		]);
	});

	describe("legacy serialized json 'null' query compatibility", () => {
		const compatPlugin = {
			id: "json-legacy-compat",
			schema: {
				record: {
					fields: {
						grp: { type: "string" as const, required: true },
						tag: { type: "string" as const, required: false },
						note: { type: "string" as const, required: false },
						metadata: { type: "json" as const, required: false },
						mappedMeta: {
							type: "json" as const,
							required: false,
							fieldName: "meta_json",
						},
					},
				},
			},
		};

		it("treats SQL NULL and legacy 'null' text equivalently on SQLite across eq/ne null, compound AND/OR, updateMany, and count", async ({
			onTestFinished,
		}) => {
			const sqlite = new DatabaseSync(":memory:");
			sqlite.exec(`
				CREATE TABLE record (
					id TEXT PRIMARY KEY,
					grp TEXT NOT NULL,
					tag TEXT,
					note TEXT,
					metadata TEXT,
					meta_json TEXT
				);
			`);
			const db = new Kysely<unknown>({
				dialect: new NodeSqliteDialect({ database: sqlite }),
			});
			onTestFinished(() => db.destroy());
			const adapter = kyselyAdapter(db, { type: "sqlite" })({
				plugins: [compatPlugin],
			});

			await adapter.create({
				model: "record",
				data: { id: "a-omitted", grp: "a", tag: "x", note: "null" },
				forceAllowId: true,
			});
			await adapter.create({
				model: "record",
				data: {
					id: "a-sql-null",
					grp: "a",
					tag: "x",
					note: "ok",
					metadata: null,
				},
				forceAllowId: true,
			});
			sqlite
				.prepare(
					"INSERT INTO record (id, grp, tag, note, metadata, meta_json) VALUES (?, ?, ?, ?, ?, ?)",
				)
				.run("a-legacy-null", "a", "x", "ok", "null", "null");
			await adapter.create({
				model: "record",
				data: {
					id: "a-obj",
					grp: "a",
					tag: "x",
					note: "ok",
					metadata: { role: "admin" },
				},
				forceAllowId: true,
			});
			await adapter.create({
				model: "record",
				data: {
					id: "a-arr",
					grp: "a",
					tag: "x",
					note: "ok",
					metadata: [1, "two"],
				},
				forceAllowId: true,
			});
			sqlite
				.prepare(
					"INSERT INTO record (id, grp, tag, note, metadata) VALUES (?, ?, ?, ?, ?)",
				)
				.run("a-json-hello", "a", "x", "ok", '"hello"');
			sqlite
				.prepare(
					"INSERT INTO record (id, grp, tag, note, metadata) VALUES (?, ?, ?, ?, ?)",
				)
				.run("a-json-str-null", "a", "x", "ok", '"null"');
			await adapter.create({
				model: "record",
				data: {
					id: "a-vip-obj",
					grp: "a",
					tag: "vip",
					note: "ok",
					metadata: { vip: true },
				},
				forceAllowId: true,
			});
			sqlite
				.prepare(
					"INSERT INTO record (id, grp, tag, note, metadata) VALUES (?, ?, ?, ?, ?)",
				)
				.run("b-legacy-null", "b", "x", "ok", "null");

			const eqNull = await adapter.findMany<{ id: string; metadata: unknown }>({
				model: "record",
				where: [
					{ field: "grp", value: "a" },
					{ field: "metadata", operator: "eq", value: null },
				],
				sortBy: { field: "id", direction: "asc" },
			});
			expect(eqNull.map((r) => [r.id, r.metadata])).toEqual([
				["a-legacy-null", null],
				["a-omitted", null],
				["a-sql-null", null],
			]);

			const neNull = await adapter.findMany<{ id: string; metadata: unknown }>({
				model: "record",
				where: [
					{ field: "grp", value: "a" },
					{ field: "metadata", operator: "ne", value: null },
				],
				sortBy: { field: "id", direction: "asc" },
			});
			expect(neNull.map((r) => [r.id, r.metadata])).toEqual([
				["a-arr", [1, "two"]],
				["a-json-hello", "hello"],
				["a-json-str-null", "null"],
				["a-obj", { role: "admin" }],
				["a-vip-obj", { vip: true }],
			]);

			// Compound AND + OR: grp = 'a' AND (metadata eq null OR tag = 'vip')
			const eqCompound = await adapter.findMany<{ id: string }>({
				model: "record",
				where: [
					{ field: "grp", value: "a", connector: "AND" },
					{ field: "metadata", operator: "eq", value: null, connector: "OR" },
					{ field: "tag", value: "vip", connector: "OR" },
				],
				sortBy: { field: "id", direction: "asc" },
			});
			expect(eqCompound.map((r) => r.id)).toEqual([
				"a-legacy-null",
				"a-omitted",
				"a-sql-null",
				"a-vip-obj",
			]);

			// Compound AND + OR: grp = 'a' AND (metadata ne null OR tag = 'vip')
			const neCompound = await adapter.findMany<{ id: string }>({
				model: "record",
				where: [
					{ field: "grp", value: "a", connector: "AND" },
					{ field: "metadata", operator: "ne", value: null, connector: "OR" },
					{ field: "tag", value: "vip", connector: "OR" },
				],
				sortBy: { field: "id", direction: "asc" },
			});
			expect(neCompound.map((r) => r.id)).toEqual([
				"a-arr",
				"a-json-hello",
				"a-json-str-null",
				"a-obj",
				"a-vip-obj",
			]);

			// Non-json string column containing literal 'null' must not match eq null
			expect(
				await adapter.findMany({
					model: "record",
					where: [{ field: "note", operator: "eq", value: null }],
				}),
			).toEqual([]);
			expect(
				await adapter.count({
					model: "record",
					where: [
						{ field: "grp", value: "a" },
						{ field: "metadata", operator: "eq", value: null },
					],
				}),
			).toBe(3);

			// Custom fieldName mapping + findOne + deleteMany
			const foundLegacy = await adapter.findOne<{ id: string }>({
				model: "record",
				where: [
					{ field: "id", value: "a-legacy-null" },
					{ field: "mappedMeta", operator: "eq", value: null },
				],
			});
			expect(foundLegacy?.id).toBe("a-legacy-null");

			// updateMany matching eq null normalizes legacy 'null' rows as well
			const updated = await adapter.updateMany({
				model: "record",
				where: [
					{ field: "grp", value: "b" },
					{ field: "metadata", operator: "eq", value: null },
				],
				update: { metadata: null },
			});
			expect(updated).toBe(1);
			expect(
				sqlite
					.prepare("SELECT metadata FROM record WHERE id = ?")
					.get("b-legacy-null"),
			).toEqual({ metadata: null });

			const deleted = await adapter.deleteMany({
				model: "record",
				where: [
					{ field: "grp", value: "b" },
					{ field: "metadata", operator: "eq", value: null },
				],
			});
			expect(deleted).toBe(1);
		});

		const compileQueries = (type: "mysql" | "mssql" | "postgres") => {
			const queries: Array<{ sql: string; parameters: readonly unknown[] }> =
				[];
			const dialect =
				type === "mysql"
					? {
							createAdapter: () => new MysqlAdapter(),
							createDriver: () => new DummyDriver(),
							createIntrospector: (db: Kysely<any>) =>
								new MysqlIntrospector(db),
							createQueryCompiler: () => new MysqlQueryCompiler(),
						}
					: type === "mssql"
						? {
								createAdapter: () => new MssqlAdapter(),
								createDriver: () => new DummyDriver(),
								createIntrospector: (db: Kysely<any>) =>
									new MssqlIntrospector(db),
								createQueryCompiler: () => new MssqlQueryCompiler(),
							}
						: {
								createAdapter: () => new PostgresAdapter(),
								createDriver: () => new DummyDriver(),
								createIntrospector: (db: Kysely<any>) =>
									new PostgresIntrospector(db),
								createQueryCompiler: () => new PostgresQueryCompiler(),
							};
			const db = new Kysely<unknown>({
				dialect,
				log: (event) => {
					queries.push({
						sql: event.query.sql,
						parameters: [...event.query.parameters],
					});
				},
			});
			const adapter = kyselyAdapter(db, { type })({
				plugins: [compatPlugin],
			});
			return { adapter, queries };
		};

		it("compiles MySQL native JSON null comparisons with CAST('null' AS JSON) and leaves non-json columns untouched", async () => {
			const { adapter, queries } = compileQueries("mysql");

			await adapter.findMany({
				model: "record",
				where: [
					{ field: "grp", value: "a", connector: "AND" },
					{ field: "metadata", operator: "eq", value: null, connector: "OR" },
					{ field: "tag", value: "vip", connector: "OR" },
				],
			});
			await adapter.findMany({
				model: "record",
				where: [{ field: "metadata", operator: "ne", value: null }],
			});
			await adapter.findMany({
				model: "record",
				where: [{ field: "note", operator: "eq", value: null }],
			});

			expect(queries[0]!.sql).toContain(
				"(`record`.`metadata` is null or `record`.`metadata` = CAST('null' AS JSON))",
			);
			expect(queries[0]!.parameters).toEqual(["a", "vip", 100]);
			expect(queries[1]!.sql).toContain(
				"(`record`.`metadata` is not null and `record`.`metadata` <> CAST('null' AS JSON))",
			);
			expect(queries[1]!.parameters).toEqual([100]);
			expect(queries[2]!.sql).not.toContain("CAST('null' AS JSON)");
		});

		it("compiles MSSQL text-backed json null comparisons with parenthesized 'null' checks", async () => {
			const { adapter, queries } = compileQueries("mssql");

			await adapter.findMany({
				model: "record",
				where: [{ field: "metadata", operator: "eq", value: null }],
			});
			await adapter.findMany({
				model: "record",
				where: [{ field: "metadata", operator: "ne", value: null }],
			});

			expect(queries[0]!.sql).toContain(
				'("record"."metadata" is null or "record"."metadata" = @1)',
			);
			expect(queries[0]!.parameters).toEqual(["null"]);
			expect(queries[1]!.sql).toContain(
				'("record"."metadata" is not null and "record"."metadata" <> @1)',
			);
			expect(queries[1]!.parameters).toEqual(["null"]);
		});

		it("does not add legacy 'null' predicates on PostgreSQL where supportsJSON is true", async () => {
			const { adapter, queries } = compileQueries("postgres");

			await adapter.findMany({
				model: "record",
				where: [{ field: "metadata", operator: "eq", value: null }],
			});
			await adapter.findMany({
				model: "record",
				where: [{ field: "metadata", operator: "ne", value: null }],
			});

			expect(queries[0]!.sql).toContain('"record"."metadata" is null');
			expect(queries[0]!.parameters).toEqual([100]);
			expect(queries[1]!.sql).toContain('"record"."metadata" is not null');
			expect(queries[1]!.parameters).toEqual([100]);
		});
	});
});
