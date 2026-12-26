// cspell:ignore onnotice
import { expect, test } from "@playwright/test";
import { betterAuth } from "better-auth";
import { getMigrations } from "better-auth/db/migration";
import { nextCookies } from "better-auth/next-js";
import { PostgresJSDialect } from "kysely-postgres-js";
import postgres from "postgres";

test.describe("postgres-js", () => {
	test.describe.configure({ mode: "serial" });

	test("run migration", async () => {
		const sql = postgres(
			process.env.DATABASE_URL ||
				"postgres://user:password@localhost:5432/better_auth",
		);
		const dialect = new PostgresJSDialect({
			postgres: sql,
		});
		const auth = betterAuth({
			database: {
				dialect,
				type: "postgres",
				transaction: false,
			},
			emailAndPassword: {
				enabled: true,
			},
			plugins: [nextCookies()],
			baseURL: "http://localhost:3000",
		});

		const { runMigrations } = await getMigrations(auth.options);
		await runMigrations();
		const allTables = await sql`
      SELECT table_name
      FROM information_schema.tables
      WHERE table_schema='public'
      AND table_type='BASE TABLE';
    `;
		const tableNames = allTables.map((row) => row.table_name);
		const expectedTableNames = ["user", "session", "account", "verification"];
		expect([...tableNames].sort()).toEqual([...expectedTableNames].sort());
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/13652
	 */
	test("round-trips JSON arrays and objects", async () => {
		const sql = postgres(
			process.env.DATABASE_URL ||
				"postgres://user:password@localhost:5432/better_auth",
			{ onnotice: () => {} },
		);
		try {
			await sql`DROP TABLE IF EXISTS demo`;
			const auth = betterAuth({
				secret: "only-for-this-reproduction-0123456789",
				baseURL: "http://localhost:3000",
				database: {
					dialect: new PostgresJSDialect({ postgres: sql }),
					type: "postgres",
				},
				plugins: [
					{
						id: "demo",
						schema: {
							demo: {
								fields: {
									rules: { type: "json" },
									settings: { type: "json" },
								},
							},
						},
					},
				],
			});
			await (await getMigrations(auth.options)).runMigrations();

			const { adapter } = await auth.$context;
			const created = await adapter.create<{
				id: string;
				rules: unknown;
				settings: unknown;
			}>({
				model: "demo",
				data: {
					rules: ["a", "b"],
					settings: { enabled: true, threshold: 2 },
				},
			});
			const row = await adapter.findOne<{
				rules: unknown;
				settings: unknown;
			}>({
				model: "demo",
				where: [{ field: "id", value: created.id }],
			});

			expect(row?.rules).toEqual(["a", "b"]);
			expect(Array.isArray(row?.rules)).toBe(true);
			expect(row?.settings).toEqual({ enabled: true, threshold: 2 });
			const [types] = await sql`
				SELECT jsonb_typeof(rules) AS rules, jsonb_typeof(settings) AS settings
				FROM demo
				WHERE id = ${created.id}
			`;
			expect(types?.rules).toBe("array");
			expect(types?.settings).toBe("object");
		} finally {
			await sql`DROP TABLE IF EXISTS demo`;
			await sql.end();
		}
	});
});
