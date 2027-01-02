import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import type { ExpectedSchema } from "@better-auth/core/db/internal";
import { diffSchema } from "@better-auth/core/db/internal";
import type { KyselyPlugin } from "kysely";
import {
	CamelCasePlugin,
	DummyDriver,
	Kysely,
	PostgresDialect,
	SqliteAdapter,
	SqliteIntrospector,
	SqliteQueryCompiler,
	sql,
} from "kysely";
import { Pool, types } from "pg";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { NodeSqliteDialect } from "./node-sqlite-dialect";
import {
	findSchemaProblems,
	getPostgresSchema,
	toPhysicalSchema,
} from "./schema-check";

/**
 * A connection that compiles queries and never sends them.
 */
function connection(plugins: KyselyPlugin[] = []) {
	return new Kysely<unknown>({
		dialect: {
			createAdapter: () => new SqliteAdapter(),
			createDriver: () => new DummyDriver(),
			createIntrospector: (db) => new SqliteIntrospector(db),
			createQueryCompiler: () => new SqliteQueryCompiler(),
		},
		plugins,
	});
}

const expected: ExpectedSchema = {
	twoFactor: {
		fields: {
			userId: { type: "string" },
			backupCodes: { type: "string", required: false },
		},
	},
};

describe("toPhysicalSchema", () => {
	it("keeps the schema when no plugin renames identifiers", () => {
		expect(toPhysicalSchema(connection(), expected)).toEqual(expected);
	});

	it("uses the identifiers the plugins send", () => {
		expect(
			toPhysicalSchema(connection([new CamelCasePlugin()]), expected),
		).toEqual({
			two_factor: {
				fields: {
					user_id: { type: "string" },
					backup_codes: { type: "string", required: false },
				},
			},
		});
	});

	it("carries the schema a plugin qualifies tables with", () => {
		const physical = toPhysicalSchema(
			connection().withSchema("auth"),
			expected,
		);
		expect(physical.twoFactor?.schema).toBe("auth");
		expect(
			toPhysicalSchema(connection(), expected).twoFactor?.schema,
		).toBeUndefined();
	});

	it("splits a schema-qualified model name into schema and table", () => {
		const physical = toPhysicalSchema(connection(), {
			"internal.users": { fields: { email: { type: "string" } } },
		});
		expect(physical).toEqual({
			users: { fields: { email: { type: "string" } }, schema: "internal" },
		});
	});

	/**
	 * @see https://kysely-org.github.io/kysely-apidoc/classes/CamelCasePlugin.html
	 */
	it("compares the implicit id using its physical identifier", () => {
		const physical = toPhysicalSchema(
			connection([new CamelCasePlugin({ upperCase: true })]),
			expected,
		);
		const columns = ["ID", "USER_ID", "BACKUP_CODES"].map((name) => ({
			name,
			nullable: false,
			hasDefault: false,
		}));
		expect(diffSchema(physical, [{ name: "TWO_FACTOR", columns }])).toEqual([]);
		expect(
			diffSchema(physical, [{ name: "TWO_FACTOR", columns: columns.slice(1) }]),
		).toEqual([{ kind: "missing-column", table: "TWO_FACTOR", column: "ID" }]);
	});

	it("follows the plugin options rather than a fixed rule", () => {
		expect(
			toPhysicalSchema(
				connection([new CamelCasePlugin({ upperCase: true })]),
				expected,
			),
		).toHaveProperty("TWO_FACTOR.fields.USER_ID");
	});
});

/**
 * @see https://github.com/better-auth/better-auth/issues/11346
 */
it("validates SQLite without dialect introspection", async ({
	onTestFinished,
}) => {
	const sqlite = new DatabaseSync(":memory:");
	sqlite.exec(
		"CREATE TABLE widget (id TEXT PRIMARY KEY NOT NULL, name TEXT NOT NULL)",
	);
	const sqliteDialect = new NodeSqliteDialect({ database: sqlite });
	const rejectIntrospection = async (): Promise<never> => {
		throw new Error("D1_ERROR: not authorized: SQLITE_AUTH");
	};
	const getTables = vi.fn(rejectIntrospection);
	vi.spyOn(sqliteDialect, "createIntrospector").mockReturnValue({
		getMetadata: rejectIntrospection,
		getSchemas: async () => [],
		getTables,
	});
	const db = new Kysely<unknown>({ dialect: sqliteDialect });
	onTestFinished(() => db.destroy());

	await expect(
		findSchemaProblems(db, "sqlite", {
			widget: { fields: { name: { type: "string" } } },
		}),
	).resolves.toEqual([]);
	await expect(
		findSchemaProblems(db, "sqlite", {
			missingWidget: { fields: { name: { type: "string" } } },
		}),
	).resolves.toEqual([{ kind: "missing-table", table: "missingWidget" }]);
	expect(getTables).toHaveBeenCalledTimes(2);
});

/**
 * @see https://www.sqlite.org/lang_createtable.html#rowids_and_the_integer_primary_key
 */
it("distinguishes generated and required SQLite primary keys", async ({
	onTestFinished,
}) => {
	const sqlite = new DatabaseSync(":memory:");
	sqlite.exec(
		"CREATE TABLE generated (seq INTEGER PRIMARY KEY NOT NULL, id TEXT NOT NULL UNIQUE)",
	);
	sqlite.exec(
		"CREATE TABLE descending (seq INTEGER PRIMARY KEY DESC NOT NULL, id TEXT NOT NULL UNIQUE)",
	);
	sqlite.exec(
		"CREATE TABLE without_rowid (seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE) WITHOUT ROWID",
	);
	const db = new Kysely<unknown>({
		dialect: new NodeSqliteDialect({ database: sqlite }),
	});
	onTestFinished(() => db.destroy());

	const findings = await findSchemaProblems(db, "sqlite", {
		generated: { fields: {} },
		descending: { fields: {} },
		without_rowid: { fields: {} },
	});

	expect(findings).toEqual([
		{ kind: "unexpected-required-column", table: "descending", column: "seq" },
		{
			kind: "unexpected-required-column",
			table: "without_rowid",
			column: "seq",
		},
	]);
});

/**
 * @see https://www.postgresql.org/docs/current/ddl-schemas.html#DDL-SCHEMAS-PATH
 */
describe("PostgreSQL schema validation", () => {
	const CONNECTION_STRING =
		"postgres://user:password@localhost:5433/better_auth";
	let postgresAvailable = false;

	beforeAll(async () => {
		const probe = new Pool({
			connectionString: CONNECTION_STRING,
			connectionTimeoutMillis: 2000,
		});
		try {
			await probe.query("SELECT 1");
			postgresAvailable = true;
		} catch {
			// Integration tests require the local PostgreSQL test database.
		} finally {
			await probe.end();
		}
	});

	beforeEach(({ skip }) => {
		if (!postgresAvailable)
			skip("Local PostgreSQL test database is unavailable");
	});

	it("keeps the migration fallback when search_path is empty", async ({
		onTestFinished,
	}) => {
		const pool = new Pool({ connectionString: CONNECTION_STRING, max: 1 });
		const db = new Kysely({
			dialect: new PostgresDialect({ pool }),
			plugins: [new CamelCasePlugin()],
		});
		onTestFinished(() => db.destroy());

		await db.transaction().execute(async (trx) => {
			await sql`SET TRANSACTION READ ONLY`.execute(trx);
			await sql`SELECT pg_catalog.set_config('search_path', '', true)`.execute(
				trx,
			);
			await expect(getPostgresSchema(trx)).resolves.toBe("public");
		});
	});

	it("reads PostgreSQL metadata without changing the schema", async ({
		onTestFinished,
	}) => {
		const pool = new Pool({ connectionString: CONNECTION_STRING, max: 1 });
		const db = new Kysely({ dialect: new PostgresDialect({ pool }) });
		onTestFinished(() => db.destroy());
		const table = `ba_missing_${randomUUID().replaceAll("-", "")}`;

		await expect(
			findSchemaProblems(db, "postgres", { [table]: { fields: {} } }),
		).resolves.toEqual([{ kind: "missing-table", table }]);
	});

	it("resolves role schemas and each table in search-path order", async ({
		onTestFinished,
	}) => {
		const role = `ba_readiness_${randomUUID().replaceAll("-", "")}`;
		const fallback = `${role}_fallback`;
		const pool = new Pool({ connectionString: CONNECTION_STRING, max: 1 });
		const db = new Kysely({ dialect: new PostgresDialect({ pool }) });
		onTestFinished(() => db.destroy());
		await pool.query(`CREATE ROLE "${role}"`);
		onTestFinished(async () => {
			await pool.query("RESET ROLE");
			await pool.query(`DROP ROLE "${role}"`);
		});
		await pool.query(`CREATE SCHEMA "${role}" AUTHORIZATION "${role}"`);
		onTestFinished(() =>
			pool.query(`DROP SCHEMA "${role}" CASCADE`).then(() => {}),
		);
		await pool.query(`CREATE SCHEMA "${fallback}" AUTHORIZATION "${role}"`);
		onTestFinished(() =>
			pool.query(`DROP SCHEMA "${fallback}" CASCADE`).then(() => {}),
		);
		await pool.query(`SET ROLE "${role}"`);
		await pool.query(`SET search_path TO "$user", "${fallback}"`);
		await pool.query(
			'CREATE TABLE account (id text PRIMARY KEY, "providerId" text NOT NULL)',
		);
		await pool.query(
			`CREATE TABLE "${fallback}".account (id text PRIMARY KEY, issuer text NOT NULL)`,
		);
		await pool.query(
			`CREATE TABLE "${fallback}".session (id text PRIMARY KEY, token text NOT NULL)`,
		);

		await expect(
			findSchemaProblems(db, "postgres", {
				account: { fields: { providerId: { type: "string" } } },
				session: { fields: { token: { type: "string" } } },
			}),
		).resolves.toEqual([]);
	});

	/**
	 * Some drivers return arrays as unparsed text, such as postgres.js 3 with
	 * `fetch_types: false`.
	 *
	 * @see https://github.com/porsager/postgres/tree/v3.4.12#all-postgres-options
	 */
	it("finds tables when the driver does not parse arrays", async ({
		onTestFinished,
	}) => {
		const TEXT_ARRAY_OID = 1009;
		const pool = new Pool({
			connectionString: CONNECTION_STRING,
			max: 1,
			types: {
				getTypeParser: (oid, format) =>
					(oid as number) === TEXT_ARRAY_OID
						? (value: string) => value
						: types.getTypeParser(oid, format),
			},
		});
		const db = new Kysely({ dialect: new PostgresDialect({ pool }) });
		onTestFinished(() => db.destroy());
		const table = `ba_unparsed_${randomUUID().replaceAll("-", "")}`;
		await pool.query(`CREATE TABLE "${table}" (id text PRIMARY KEY)`);
		onTestFinished(() => pool.query(`DROP TABLE "${table}"`).then(() => {}));

		await expect(
			findSchemaProblems(db, "postgres", { [table]: { fields: {} } }),
		).resolves.toEqual([]);
	});

	it("ignores schemas outside the search path that are dropped during the check", async ({
		onTestFinished,
	}) => {
		const pool = new Pool({ connectionString: CONNECTION_STRING, max: 1 });
		const db = new Kysely({ dialect: new PostgresDialect({ pool }) });
		const other = new Pool({ connectionString: CONNECTION_STRING, max: 1 });
		const dropped = `ba_dropped_${randomUUID().replaceAll("-", "")}`;
		const table = `ba_missing_${randomUUID().replaceAll("-", "")}`;
		onTestFinished(async () => {
			await db.destroy();
			await other.query(`DROP SCHEMA IF EXISTS "${dropped}" CASCADE`);
			await other.end();
		});
		await other.query(`CREATE SCHEMA "${dropped}"`);
		await other.query(`CREATE TABLE "${dropped}".session (id serial)`);

		// The snapshot predates the drop, so the catalog still lists the dropped
		// table while lookups by name no longer find it.
		await pool.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
		try {
			await pool.query("SELECT 1");
			await other.query(`DROP SCHEMA "${dropped}" CASCADE`);
			await expect(
				findSchemaProblems(db, "postgres", { [table]: { fields: {} } }),
			).resolves.toEqual([{ kind: "missing-table", table }]);
		} finally {
			await pool.query("ROLLBACK");
		}
	});

	it("finds tables stored as foreign tables", async ({ onTestFinished }) => {
		const pool = new Pool({ connectionString: CONNECTION_STRING, max: 1 });
		const db = new Kysely({ dialect: new PostgresDialect({ pool }) });
		const name = `ba_foreign_${randomUUID().replaceAll("-", "")}`;
		onTestFinished(async () => {
			await pool.query(`DROP FOREIGN DATA WRAPPER IF EXISTS "${name}" CASCADE`);
			await db.destroy();
		});
		// A wrapper without a handler is enough to declare a foreign table.
		await pool.query(`CREATE FOREIGN DATA WRAPPER "${name}"`);
		await pool.query(`CREATE SERVER "${name}" FOREIGN DATA WRAPPER "${name}"`);
		await pool.query(
			`CREATE FOREIGN TABLE "${name}" (id text NOT NULL, token text NOT NULL) SERVER "${name}"`,
		);

		await expect(
			findSchemaProblems(db, "postgres", {
				[name]: { fields: { token: { type: "string" } } },
			}),
		).resolves.toEqual([]);
	});
});
