import { DatabaseSync } from "node:sqlite";
import type { SQL } from "drizzle-orm";
import {
	MySqlDialect,
	json as mysqlJson,
	mysqlTable,
	text as mysqlText,
} from "drizzle-orm/mysql-core";
import { jsonb, PgDialect, pgTable, text as pgText } from "drizzle-orm/pg-core";
import {
	SQLiteSyncDialect,
	sqliteTable,
	text as sqliteText,
} from "drizzle-orm/sqlite-core";
import { describe, expect, it } from "vitest";
import { drizzleAdapter } from "./drizzle-adapter";

const compatPlugin = {
	id: "json-legacy-compat",
	schema: {
		record: {
			fields: {
				grp: { type: "string" as const, required: true },
				tag: { type: "string" as const, required: false },
				note: { type: "string" as const, required: false },
				metadata: { type: "json" as const, required: false },
			},
		},
	},
};

function createCapturingDrizzleAdapter(
	provider: "sqlite" | "mysql" | "pg",
	table: unknown,
) {
	const captured: SQL[] = [];
	const insertedValues: Record<string, unknown>[] = [];
	const updatedValues: Record<string, unknown>[] = [];
	const fakeDb = {
		_: { fullSchema: { record: table } },
		insert: () => ({
			values: (vals: Record<string, unknown>) => {
				insertedValues.push(vals);
				return {
					returning: () => Promise.resolve([vals]),
				};
			},
		}),
		update: () => ({
			set: (vals: Record<string, unknown>) => {
				updatedValues.push(vals);
				return {
					where: (w: SQL) => {
						captured.push(w);
						return {
							returning: () => Promise.resolve([vals]),
						};
					},
				};
			},
		}),
		select: () => ({
			from: () => {
				const chain: Record<string, any> = {
					where: (w: SQL) => {
						captured.push(w);
						return chain;
					},
					limit: () => chain,
					offset: () => chain,
					orderBy: () => chain,
					then: (resolve: (value: unknown[]) => void) => resolve([]),
				};
				return chain;
			},
		}),
	};
	const adapter = drizzleAdapter(fakeDb, {
		provider,
		schema: { record: table },
	})({
		plugins: [compatPlugin],
	});
	return { adapter, captured, insertedValues, updatedValues };
}

describe("drizzle-adapter legacy serialized json 'null' query compatibility", () => {
	it("emits parenthesized null + legacy 'null' predicates on SQLite plain text columns and executes accurately", async ({
		onTestFinished,
	}) => {
		const record = sqliteTable("record", {
			id: sqliteText("id").primaryKey(),
			grp: sqliteText("grp").notNull(),
			tag: sqliteText("tag"),
			note: sqliteText("note"),
			metadata: sqliteText("metadata"),
		});
		const dialect = new SQLiteSyncDialect();
		const { adapter, captured, insertedValues, updatedValues } =
			createCapturingDrizzleAdapter("sqlite", record);

		await adapter.create({
			model: "record",
			data: { id: "r1", grp: "a", metadata: null },
			forceAllowId: true,
		});
		expect(insertedValues[0]).toMatchObject({ id: "r1", metadata: null });

		await adapter.update({
			model: "record",
			where: [{ field: "metadata", operator: "eq", value: null }],
			update: { metadata: null },
		});
		expect(updatedValues[0]).toMatchObject({ metadata: null });
		expect(dialect.sqlToQuery(captured.shift()!)).toMatchObject({
			sql: '("record"."metadata" is null or "record"."metadata" = ?)',
			params: ["null"],
		});

		await adapter.findMany({
			model: "record",
			where: [{ field: "metadata", operator: "eq", value: null }],
		});
		await adapter.findMany({
			model: "record",
			where: [{ field: "metadata", operator: "ne", value: null }],
		});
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
			where: [
				{ field: "grp", value: "a", connector: "AND" },
				{ field: "metadata", operator: "ne", value: null, connector: "OR" },
				{ field: "tag", value: "vip", connector: "OR" },
			],
		});
		await adapter.findMany({
			model: "record",
			where: [{ field: "note", operator: "eq", value: null }],
		});

		const queries = captured.map((w) => dialect.sqlToQuery(w));
		expect(queries[0]).toMatchObject({
			sql: '("record"."metadata" is null or "record"."metadata" = ?)',
			params: ["null"],
		});
		expect(queries[1]).toMatchObject({
			sql: '("record"."metadata" is not null and "record"."metadata" <> ?)',
			params: ["null"],
		});
		expect(queries[2]).toMatchObject({
			sql: '("record"."grp" = ? and (("record"."metadata" is null or "record"."metadata" = ?) or "record"."tag" = ?))',
			params: ["a", "null", "vip"],
		});
		expect(queries[3]).toMatchObject({
			sql: '("record"."grp" = ? and (("record"."metadata" is not null and "record"."metadata" <> ?) or "record"."tag" = ?))',
			params: ["a", "null", "vip"],
		});
		expect(queries[4]).toMatchObject({
			sql: '"record"."note" is null',
			params: [],
		});

		// Execute the compiled SQLite WHERE clauses against a real in-memory SQLite table
		const sqlite = new DatabaseSync(":memory:");
		onTestFinished(() => sqlite.close());
		sqlite.exec(`
			CREATE TABLE record (
				id TEXT PRIMARY KEY,
				grp TEXT NOT NULL,
				tag TEXT,
				note TEXT,
				metadata TEXT
			);
		`);
		const insert = sqlite.prepare(
			"INSERT INTO record (id, grp, tag, note, metadata) VALUES (?, ?, ?, ?, ?)",
		);
		insert.run("a-sql-null", "a", "x", "null", null);
		insert.run("a-legacy-null", "a", "x", "ok", "null");
		insert.run("a-obj", "a", "x", "ok", '{"role":"admin"}');
		insert.run("a-json-str-null", "a", "x", "ok", '"null"');
		insert.run("a-vip-obj", "a", "vip", "ok", '{"vip":true}');
		insert.run("b-legacy-null", "b", "x", "ok", "null");

		const runQuery = (q: { sql: string; params: unknown[] }) =>
			(
				sqlite
					.prepare(`SELECT id FROM record WHERE ${q.sql} ORDER BY id`)
					.all(...(q.params as any[])) as Array<{ id: string }>
			).map((r) => r.id);

		expect(runQuery(queries[2]!)).toEqual([
			"a-legacy-null",
			"a-sql-null",
			"a-vip-obj",
		]);
		expect(runQuery(queries[3]!)).toEqual([
			"a-json-str-null",
			"a-obj",
			"a-vip-obj",
		]);
		expect(runQuery(queries[4]!)).toEqual([]);
	});

	it("matches Drizzle SQLite json-mode double-encoded legacy 'null' symmetrically", async () => {
		const record = sqliteTable("record", {
			id: sqliteText("id").primaryKey(),
			grp: sqliteText("grp").notNull(),
			tag: sqliteText("tag"),
			note: sqliteText("note"),
			metadata: sqliteText("metadata", { mode: "json" }),
		});
		const dialect = new SQLiteSyncDialect();
		const { adapter, captured, insertedValues, updatedValues } =
			createCapturingDrizzleAdapter("sqlite", record);

		await adapter.create({
			model: "record",
			data: { id: "r1", grp: "a", metadata: null },
			forceAllowId: true,
		});
		expect(insertedValues[0]).toMatchObject({ id: "r1", metadata: null });

		await adapter.update({
			model: "record",
			where: [{ field: "metadata", operator: "eq", value: null }],
			update: { metadata: null },
		});
		expect(updatedValues[0]).toMatchObject({ metadata: null });
		expect(dialect.sqlToQuery(captured.shift()!)).toMatchObject({
			sql: '("record"."metadata" is null or "record"."metadata" = ?)',
			params: ['"null"'],
		});

		await adapter.findMany({
			model: "record",
			where: [{ field: "metadata", operator: "eq", value: null }],
		});
		await adapter.findMany({
			model: "record",
			where: [{ field: "metadata", operator: "ne", value: null }],
		});

		const queries = captured.map((w) => dialect.sqlToQuery(w));
		expect(queries[0]).toMatchObject({
			sql: '("record"."metadata" is null or "record"."metadata" = ?)',
			params: ['"null"'],
		});
		expect(queries[1]).toMatchObject({
			sql: '("record"."metadata" is not null and "record"."metadata" <> ?)',
			params: ['"null"'],
		});
	});

	it("handles MySQL native json() columns with explicit JSON CAST and plain text() columns with 'null'", async () => {
		const mysqlJsonRecord = mysqlTable("record", {
			id: mysqlText("id").primaryKey(),
			grp: mysqlText("grp").notNull(),
			tag: mysqlText("tag"),
			note: mysqlText("note"),
			metadata: mysqlJson("metadata"),
		});
		const dialect = new MySqlDialect();
		const jsonCtx = createCapturingDrizzleAdapter("mysql", mysqlJsonRecord);

		await jsonCtx.adapter.findMany({
			model: "record",
			where: [
				{ field: "grp", value: "a", connector: "AND" },
				{ field: "metadata", operator: "eq", value: null, connector: "OR" },
				{ field: "tag", value: "vip", connector: "OR" },
			],
		});
		await jsonCtx.adapter.findMany({
			model: "record",
			where: [{ field: "metadata", operator: "ne", value: null }],
		});
		await jsonCtx.adapter.findMany({
			model: "record",
			where: [{ field: "note", operator: "eq", value: null }],
		});

		const jsonQueries = jsonCtx.captured.map((w) => dialect.sqlToQuery(w));
		expect(jsonQueries[0]).toMatchObject({
			sql: "(`record`.`grp` = ? and ((`record`.`metadata` is null or `record`.`metadata` = CAST('null' AS JSON) or `record`.`metadata` = CAST('\"null\"' AS JSON)) or `record`.`tag` = ?))",
			params: ["a", "vip"],
		});
		expect(jsonQueries[1]).toMatchObject({
			sql: "(`record`.`metadata` is not null and `record`.`metadata` <> CAST('null' AS JSON) and `record`.`metadata` <> CAST('\"null\"' AS JSON))",
			params: [],
		});
		expect(jsonQueries[2]).toMatchObject({
			sql: "`record`.`note` is null",
			params: [],
		});

		const mysqlTextRecord = mysqlTable("record", {
			id: mysqlText("id").primaryKey(),
			grp: mysqlText("grp").notNull(),
			tag: mysqlText("tag"),
			note: mysqlText("note"),
			metadata: mysqlText("metadata"),
		});
		const textCtx = createCapturingDrizzleAdapter("mysql", mysqlTextRecord);
		await textCtx.adapter.findMany({
			model: "record",
			where: [{ field: "metadata", operator: "eq", value: null }],
		});
		expect(dialect.sqlToQuery(textCtx.captured[0]!)).toMatchObject({
			sql: "(`record`.`metadata` is null or `record`.`metadata` = ?)",
			params: ["null"],
		});
	});

	it("does not add legacy 'null' predicates on PostgreSQL where supportsJSON is true", async () => {
		const record = pgTable("record", {
			id: pgText("id").primaryKey(),
			grp: pgText("grp").notNull(),
			tag: pgText("tag"),
			note: pgText("note"),
			metadata: jsonb("metadata"),
		});
		const dialect = new PgDialect();
		const { adapter, captured } = createCapturingDrizzleAdapter("pg", record);

		await adapter.findMany({
			model: "record",
			where: [{ field: "metadata", operator: "eq", value: null }],
		});
		await adapter.findMany({
			model: "record",
			where: [{ field: "metadata", operator: "ne", value: null }],
		});

		expect(dialect.sqlToQuery(captured[0]!)).toMatchObject({
			sql: '"record"."metadata" is null',
			params: [],
		});
		expect(dialect.sqlToQuery(captured[1]!)).toMatchObject({
			sql: '"record"."metadata" is not null',
			params: [],
		});
	});
});
