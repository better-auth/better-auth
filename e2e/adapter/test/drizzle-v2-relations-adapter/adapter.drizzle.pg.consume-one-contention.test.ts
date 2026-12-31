import { drizzleAdapter } from "@better-auth/drizzle-adapter/relations-v2";
import { drizzle } from "drizzle-orm/node-postgres";
import { pgSchema, text } from "drizzle-orm/pg-core";
import type { PoolClient } from "pg";
import { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

// A schema of its own: the sibling suite in this directory runs
// `DROP SCHEMA public CASCADE` while files run in parallel.
const schema = pgSchema("consume_one_contention_v2");
const tokens = schema.table("tokens", {
	id: text("id").primaryKey(),
	status: text("status").notNull(),
});

const CONCURRENT_CALLS = 20;

type TokenRow = { id: string; status: string };

/**
 * @see https://github.com/better-auth/better-auth/issues/12618
 */
describe("drizzle adapter relations-v2 (pg): consumeOne under contention", () => {
	const pool = new Pool({
		connectionString:
			process.env.BETTER_AUTH_ADAPTER_TEST_DATABASE_URL ??
			"postgres://user:password@localhost:5432/better_auth",
		max: CONCURRENT_CALLS,
	});
	// The server can drop an idle client between queries; without a handler
	// node-postgres emits an unhandled 'error' that ends the whole run.
	pool.on("error", (error) => {
		console.error("idle client error", error);
	});
	const createAdapter = (client: Pool | PoolClient) =>
		drizzleAdapter(drizzle({ client }), {
			provider: "pg",
			schema: { tokens },
		})({
			plugins: [
				{
					id: "tokens-test",
					schema: {
						tokens: {
							fields: {
								status: { type: "string" },
							},
						},
					},
				},
			],
		});

	const adapter = createAdapter(pool);

	const seed = (ids: string[]) =>
		pool.query(
			`INSERT INTO "consume_one_contention_v2"."tokens" ("id", "status")
			 VALUES ${ids.map((_, i) => `($${i + 1}, 'pending')`).join(", ")}`,
			ids,
		);

	const rows = async () => {
		const { rows } = await pool.query<TokenRow>(
			`SELECT "id", "status" FROM "consume_one_contention_v2"."tokens" ORDER BY "id"`,
		);
		return rows;
	};

	async function whileRowChanges(
		id: string,
		operation: (
			adapter: ReturnType<typeof createAdapter>,
		) => Promise<TokenRow | null>,
	) {
		const blocker = await pool.connect();
		const consumer = await pool.connect();
		let transactionOpen = false;
		let pending: Promise<TokenRow | null> | undefined;
		try {
			await blocker.query("BEGIN");
			transactionOpen = true;
			await blocker.query(
				`UPDATE "consume_one_contention_v2"."tokens" SET "status" = 'revoked' WHERE "id" = $1`,
				[id],
			);
			const { rows } = await consumer.query<{ pid: number }>(
				"SELECT pg_backend_pid() AS pid",
			);
			pending = operation(createAdapter(consumer));
			void pending.catch(() => {});
			// Commit only once the consume waits on the row lock.
			const deadline = Date.now() + 3000;
			let waiting = false;
			while (Date.now() < deadline) {
				const result = await pool.query<{ blocked: boolean }>(
					"SELECT wait_event_type = 'Lock' AS blocked FROM pg_stat_activity WHERE pid = $1",
					[rows[0]!.pid],
				);
				if (result.rows[0]?.blocked) {
					waiting = true;
					break;
				}
				await new Promise((resolve) => setTimeout(resolve, 10));
			}
			if (!waiting) {
				throw new Error("The consume did not reach the held row lock");
			}
			await blocker.query("COMMIT");
			transactionOpen = false;
			return await pending;
		} finally {
			try {
				if (transactionOpen) await blocker.query("ROLLBACK");
			} finally {
				await pending?.catch(() => {});
				blocker.release();
				consumer.release();
			}
		}
	}

	beforeAll(async () => {
		expect(pool.options.max).toBe(CONCURRENT_CALLS);
		await pool.query(`
			CREATE SCHEMA IF NOT EXISTS "consume_one_contention_v2";
			DROP TABLE IF EXISTS "consume_one_contention_v2"."tokens";
			CREATE TABLE "consume_one_contention_v2"."tokens" (
				"id" text PRIMARY KEY,
				"status" text NOT NULL
			);
		`);
	});

	beforeEach(async () => {
		await pool.query(`DELETE FROM "consume_one_contention_v2"."tokens"`);
	});

	afterAll(async () => {
		await pool.query(
			`DROP SCHEMA IF EXISTS "consume_one_contention_v2" CASCADE`,
		);
		await pool.end();
	});

	it("lets exactly one caller consume a row", async () => {
		await seed(["shared"]);

		const results = await Promise.all(
			Array.from({ length: CONCURRENT_CALLS }, () =>
				adapter.consumeOne<TokenRow>({
					model: "tokens",
					where: [
						{ field: "id", value: "shared" },
						{ field: "status", value: "pending" },
					],
				}),
			),
		);

		expect(results.filter((result) => result !== null)).toHaveLength(1);
		expect(await rows()).toEqual([]);
	});

	it("keeps a row whose guard changes while waiting", async () => {
		await seed(["shared"]);

		const result = await whileRowChanges("shared", (adapter) =>
			adapter.consumeOne<TokenRow>({
				model: "tokens",
				where: [
					{ field: "id", value: "shared" },
					{ field: "status", value: "pending" },
				],
			}),
		);

		expect(result).toBeNull();
		expect(await rows()).toEqual([{ id: "shared", status: "revoked" }]);
	});

	it("consumes the next match when the first stops matching while waiting", async () => {
		await seed(["a", "b"]);

		const result = await whileRowChanges("a", (adapter) =>
			adapter.consumeOne<TokenRow>({
				model: "tokens",
				where: [{ field: "status", value: "pending" }],
			}),
		);

		expect(result).toEqual({ id: "b", status: "pending" });
		expect(await rows()).toEqual([{ id: "a", status: "revoked" }]);
	});
});
