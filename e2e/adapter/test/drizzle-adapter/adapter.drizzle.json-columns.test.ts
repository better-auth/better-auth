import type { BetterAuthOptions } from "@better-auth/core";
import { drizzleAdapter } from "@better-auth/drizzle-adapter";
import Database from "better-sqlite3";
import { eq } from "drizzle-orm";
import { drizzle as drizzleSqlite } from "drizzle-orm/better-sqlite3";
import {
	json,
	mysqlTable,
	text as mysqlText,
	varchar,
} from "drizzle-orm/mysql-core";
import { drizzle as drizzleMysql } from "drizzle-orm/mysql2";
import { sqliteTable, text } from "drizzle-orm/sqlite-core";
import { createPool } from "mysql2/promise";
import { afterAll, describe, expect, it } from "vitest";

const meta = { a: 1, nested: { b: [1, 2] } };
const tags = ["x", "y"];

const options = {
	plugins: [
		{
			id: "json-columns-test",
			schema: {
				probe: {
					fields: {
						meta: { type: "json", required: false },
						tags: { type: "string[]", required: false },
						legacyMeta: { type: "json", required: false },
					},
				},
			},
		},
	],
} satisfies BetterAuthOptions;

type Raw = {
	meta: string | null;
	tags: string | null;
	legacy_meta: string | null;
};

function jsonColumnSuite(
	name: string,
	setup: () => Promise<{
		adapter: ReturnType<ReturnType<typeof drizzleAdapter>>;
		directMeta: (id: string) => Promise<unknown>;
		raw: (id: string) => Promise<Raw>;
		insertRaw: (id: string, meta: string) => Promise<void>;
		close: () => Promise<void>;
	}>,
) {
	/**
	 * @see https://github.com/better-auth/better-auth/issues/8655
	 */
	describe(name, async () => {
		const { adapter, directMeta, raw, insertRaw, close } = await setup();
		afterAll(close);

		it("stores JSON and array values once in JSON-mode columns", async () => {
			await adapter.create({
				model: "probe",
				data: { id: "once", meta, tags, legacyMeta: meta },
				forceAllowId: true,
			});

			const stored = await raw("once");
			expect(JSON.parse(stored.meta!)).toEqual(meta);
			expect(await directMeta("once")).toEqual(meta);
		});

		it("stringifies JSON and arrays for plain text columns", async () => {
			const stored = await raw("once");
			expect(JSON.parse(stored.legacy_meta!)).toEqual(meta);
			expect(
				await adapter.findOne({
					model: "probe",
					where: [{ field: "id", value: "once" }],
				}),
			).toEqual({ id: "once", meta, tags, legacyMeta: meta });
		});

		it("reads values that earlier versions stored twice encoded", async () => {
			await insertRaw("twice", JSON.stringify(JSON.stringify(meta)));

			const row = await adapter.findOne<{ meta: unknown }>({
				model: "probe",
				where: [{ field: "id", value: "twice" }],
			});
			expect(row?.meta).toEqual(meta);
		});
	});
}

jsonColumnSuite("sqlite", async () => {
	const connection = new Database(":memory:");
	connection.exec(
		"CREATE TABLE probe (id text PRIMARY KEY, meta text, tags text, legacy_meta text)",
	);
	const probe = sqliteTable("probe", {
		id: text("id").primaryKey(),
		meta: text("meta", { mode: "json" }),
		tags: text("tags", { mode: "json" }),
		legacyMeta: text("legacy_meta"),
	});
	const db = drizzleSqlite(connection, { schema: { probe } });
	return {
		adapter: drizzleAdapter(db, { provider: "sqlite", schema: { probe } })(
			options,
		),
		directMeta: async (id) => {
			const [row] = await db.select().from(probe).where(eq(probe.id, id));
			return row?.meta;
		},
		raw: async (id) =>
			connection
				.prepare("SELECT meta, tags, legacy_meta FROM probe WHERE id = ?")
				.get(id) as Raw,
		insertRaw: async (id, value) => {
			connection
				.prepare("INSERT INTO probe (id, meta) VALUES (?, ?)")
				.run(id, value);
		},
		close: async () => {
			connection.close();
		},
	};
});

jsonColumnSuite("mysql", async () => {
	const pool = createPool({
		uri: "mysql://user:password@127.0.0.1:3306/better_auth",
	});
	await pool.query("DROP TABLE IF EXISTS json_columns_probe");
	await pool.query(
		"CREATE TABLE json_columns_probe (id varchar(36) PRIMARY KEY, meta json, tags text, legacy_meta text)",
	);
	// The default generator's MySQL `text({ mode: "json" })` is a plain text column.
	const probe = mysqlTable("json_columns_probe", {
		id: varchar("id", { length: 36 }).primaryKey(),
		meta: json("meta"),
		tags: mysqlText("tags"),
		legacyMeta: mysqlText("legacy_meta"),
	});
	const db = drizzleMysql(pool, { schema: { probe }, mode: "default" });
	return {
		adapter: drizzleAdapter(db, { provider: "mysql", schema: { probe } })(
			options,
		),
		directMeta: async (id) => {
			const [row] = await db.select().from(probe).where(eq(probe.id, id));
			return row?.meta;
		},
		raw: async (id) => {
			const [rows] = await pool.query(
				"SELECT CAST(meta AS CHAR) AS meta, tags, legacy_meta FROM json_columns_probe WHERE id = ?",
				[id],
			);
			return (rows as Raw[])[0]!;
		},
		insertRaw: async (id, value) => {
			await pool.query(
				"INSERT INTO json_columns_probe (id, meta) VALUES (?, ?)",
				[id, value],
			);
		},
		close: async () => {
			await pool.query("DROP TABLE IF EXISTS json_columns_probe");
			await pool.end();
		},
	};
});
