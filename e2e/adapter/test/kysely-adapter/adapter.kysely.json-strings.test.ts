import { kyselyAdapter } from "@better-auth/kysely-adapter";
import { Kysely, MysqlDialect, PostgresDialect } from "kysely";
import { createPool } from "mysql2";
import { Pool } from "pg";
import { afterAll, beforeAll, describe } from "vitest";
import {
	jsonStringFilters,
	options,
	seed,
} from "../adapter-factory/json-string-filters";

describe.each(["json", "jsonb"])("Kysely PostgreSQL %s", (type) => {
	const pool = new Pool({
		connectionString:
			process.env.BETTER_AUTH_ADAPTER_TEST_DATABASE_URL ??
			"postgres://user:password@localhost:5433/better_auth",
		max: 1,
	});
	const db = new Kysely({ dialect: new PostgresDialect({ pool }) });
	beforeAll(async () => {
		await pool.query(
			`CREATE TEMP TABLE json_sample (id text PRIMARY KEY, payload ${type})`,
		);
		await pool.query(seed);
	});
	afterAll(() => db.destroy());
	jsonStringFilters(kyselyAdapter(db, { type: "postgres" })(options), "kysely");
});

describe("Kysely MySQL JSON", () => {
	const pool = createPool({
		uri:
			process.env.BETTER_AUTH_ADAPTER_TEST_MYSQL_URL ??
			"mysql://user:password@localhost:3307/better_auth",
		connectionLimit: 1,
	});
	const db = new Kysely({ dialect: new MysqlDialect({ pool }) });
	beforeAll(async () => {
		await pool
			.promise()
			.query(
				"CREATE TEMPORARY TABLE json_sample (id varchar(16) PRIMARY KEY, payload json)",
			);
		await pool.promise().query(seed);
	});
	afterAll(() => db.destroy());
	jsonStringFilters(
		kyselyAdapter(db, { type: "mysql" })(options),
		"kysely",
		"serialized",
	);
});
