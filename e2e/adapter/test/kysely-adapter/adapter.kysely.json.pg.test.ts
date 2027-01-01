import { kyselyAdapter } from "@better-auth/kysely-adapter";
import { Kysely, PostgresDialect } from "kysely";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * @see https://node-postgres.com/features/queries#parameterized-query
 * @see https://www.postgresql.org/docs/current/functions-json.html
 */
describe.each(["json", "jsonb"])(
	"JSON membership on PostgreSQL %s columns",
	(type) => {
		const pool = new Pool({
			connectionString:
				process.env.BETTER_AUTH_ADAPTER_TEST_DATABASE_URL ??
				"postgres://user:password@localhost:5433/better_auth",
			max: 1,
		});
		const db = new Kysely({ dialect: new PostgresDialect({ pool }) });
		const adapter = kyselyAdapter(db, { type: "postgres" })({
			user: {
				modelName: "json_membership",
				additionalFields: {
					metadata: { type: "json", fieldName: "payload", required: false },
				},
			},
		});

		beforeAll(async () => {
			await pool.query(`
			CREATE TEMP TABLE json_membership (id text PRIMARY KEY, payload ${type});
			INSERT INTO json_membership VALUES
				('a', '"a"'), ('b', '"1"'), ('c', '1'), ('d', '2'), ('e', NULL);
		`);
		});
		afterAll(() => db.destroy());

		it.each([
			{ operator: "in", value: ["a", "1"], ids: ["a", "b"] },
			{ operator: "not_in", value: ["a", "1"], ids: ["c", "d"] },
			{ operator: "in", value: ["1"], ids: ["b"] },
			{ operator: "in", value: [1, 2], ids: ["c", "d"] },
		] satisfies {
			operator: "in" | "not_in";
			value: string[] | number[];
			ids: string[];
		}[])(
			"matches $operator $value by JSON type",
			async ({ operator, value, ids }) => {
				const rows = await adapter.findMany<{ id: string }>({
					model: "user",
					where: [{ field: "metadata", operator, value }],
					select: ["id"],
					sortBy: { field: "id", direction: "asc" },
				});
				expect(rows.map((row) => row.id)).toEqual(ids);
			},
		);
	},
);
