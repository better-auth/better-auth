import { drizzleAdapter as defaultAdapter } from "@better-auth/drizzle-adapter";
import { drizzleAdapter } from "@better-auth/drizzle-adapter/relations-v2";
import Database from "better-sqlite3";
import { drizzle as sqlite } from "drizzle-orm/better-sqlite3";
import * as mysql from "drizzle-orm/mysql-core";
import { drizzle as mysqlDrizzle } from "drizzle-orm/mysql2";
import { drizzle as postgres } from "drizzle-orm/node-postgres";
import * as pg from "drizzle-orm/pg-core";
import { sqliteTable, text } from "drizzle-orm/sqlite-core";
import { createPool } from "mysql2/promise";
import { Client } from "pg";
import { afterAll, beforeAll, describe } from "vitest";
import {
	jsonStringFilters,
	options,
	seed,
} from "../adapter-factory/json-string-filters";

describe.each(["json", "jsonb"] as const)("Drizzle PostgreSQL %s", (type) => {
	const client = new Client({
		connectionString:
			process.env.BETTER_AUTH_ADAPTER_TEST_DATABASE_URL ??
			"postgres://user:password@localhost:5432/better_auth",
	});
	const schema = {
		json_sample: pg.pgTable("json_sample", {
			id: pg.text("id").primaryKey(),
			payload: pg[type](),
		}),
	};
	beforeAll(async () => {
		await client.connect();
		await client.query(
			`CREATE TEMP TABLE json_sample (id text PRIMARY KEY, payload ${type})`,
		);
		await client.query(seed);
	});
	afterAll(() => client.end());
	jsonStringFilters(
		drizzleAdapter(postgres({ client }), { provider: "pg", schema })(options),
		"drizzle",
	);
});

describe("Drizzle MySQL JSON", () => {
	const pool = createPool({
		uri:
			process.env.BETTER_AUTH_ADAPTER_TEST_MYSQL_URL ??
			"mysql://user:password@localhost:3306/better_auth",
		connectionLimit: 1,
	});
	const schema = {
		json_sample: mysql.mysqlTable("json_sample", {
			id: mysql.varchar("id", { length: 16 }).primaryKey(),
			payload: mysql.json("payload"),
		}),
	};
	beforeAll(async () => {
		await pool.query(
			"CREATE TEMPORARY TABLE json_sample (id varchar(16) PRIMARY KEY, payload json)",
		);
		await pool.query(seed);
	});
	afterAll(() => pool.end());
	jsonStringFilters(
		drizzleAdapter(mysqlDrizzle({ client: pool }), {
			provider: "mysql",
			schema,
		})(options),
		"drizzle",
		"mysql",
	);
});

describe("Drizzle SQLite JSON mode", () => {
	const db = new Database(":memory:");
	const schema = {
		json_sample: sqliteTable("json_sample", {
			id: text("id").primaryKey(),
			payload: text("payload", { mode: "json" }),
		}),
	};
	beforeAll(() => {
		db.exec("CREATE TABLE json_sample (id text PRIMARY KEY, payload text)");
		db.exec(seed);
	});
	afterAll(() => {
		db.close();
	});
	/** @see https://orm.drizzle.team/docs/column-types/sqlite#text */
	describe("default adapter with Drizzle 1 JSON columns", () => {
		jsonStringFilters(
			defaultAdapter(sqlite({ client: db }), { provider: "sqlite", schema })(
				options,
			),
			"drizzle",
			"serialized",
		);
	});
	jsonStringFilters(
		drizzleAdapter(sqlite({ client: db }), { provider: "sqlite", schema })(
			options,
		),
		"drizzle",
	);
});
