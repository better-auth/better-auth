import { DatabaseSync } from "node:sqlite";
import type { BetterAuthOptions } from "@better-auth/core";
import { Kysely } from "kysely";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { kyselyAdapter } from "./kysely-adapter";
import { NodeSqliteDialect } from "./node-sqlite-dialect";

interface TokensTable {
	id: string;
	revoked: string | null;
	clientId: string;
}

interface TestDatabase {
	tokens: TokensTable;
}

// Register `tokens` as a known model through a plugin schema so the factory
// recognizes the table and maps field names. Empty `where` returns before
// any SQL, so this file can still use `type: "mysql"` on SQLite. MySQL
// `update` SQL (`FOR UPDATE`, pin by id) is asserted with mocks in
// `kysely-adapter.test.ts`.
const options: BetterAuthOptions = {
	plugins: [
		{
			id: "tokens-test",
			schema: {
				tokens: {
					fields: {
						revoked: { type: "string" },
						clientId: { type: "string" },
					},
				},
			},
		},
	],
};

let sqlite: DatabaseSync;
let db: Kysely<TestDatabase>;

function buildAdapter() {
	return kyselyAdapter(db as unknown as Kysely<any>, { type: "mysql" })(
		options,
	);
}

beforeEach(() => {
	sqlite = new DatabaseSync(":memory:");
	sqlite
		.prepare(
			"CREATE TABLE tokens (id TEXT PRIMARY KEY, revoked TEXT, clientId TEXT)",
		)
		.run();
	db = new Kysely<TestDatabase>({
		dialect: new NodeSqliteDialect({ database: sqlite }),
	});
});

afterEach(async () => {
	await db.destroy();
});

describe("kysely withReturning mysql update", () => {
	// `update` is the single-row variant. An empty `where` would otherwise
	// compile to `UPDATE table SET ...` with no predicate and silently
	// mutate every row in the table; on MySQL it would also fall through
	// to the `withReturning` insert-fetch cascade. Use `updateMany` for
	// bulk operations instead.
	it("returns null and does not mutate any row when where is empty", async () => {
		await db
			.insertInto("tokens")
			.values([
				{ id: "a", revoked: null, clientId: "c1" },
				{ id: "b", revoked: null, clientId: "c1" },
			])
			.execute();

		const adapter = buildAdapter();

		const result = await adapter.update<TokensTable>({
			model: "tokens",
			where: [],
			update: { clientId: "c2" },
		});
		expect(result).toBeNull();

		const rows = await db
			.selectFrom("tokens")
			.selectAll()
			.orderBy("id")
			.execute();
		expect(rows).toHaveLength(2);
		for (const row of rows) {
			expect(row.clientId).toBe("c1");
		}
	});
});
