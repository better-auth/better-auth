import { DatabaseSync } from "node:sqlite";
import type { BetterAuthOptions } from "@better-auth/core";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { drizzle } from "drizzle-orm/sqlite-proxy";
import { afterEach, describe, expect, it } from "vitest";
import { drizzleAdapter } from "./drizzle-adapter";
import { drizzleAdapter as drizzleRelationsV2Adapter } from "./relations-v2";

const counters = sqliteTable("counters", {
	id: text("id").primaryKey(),
	name: text("name"),
	attempts: integer("attempts"),
	status: text("status"),
});

const options: BetterAuthOptions = {
	plugins: [
		{
			id: "counters-test",
			schema: {
				counters: {
					fields: {
						name: { type: "string" },
						attempts: { type: "number", required: false },
						status: { type: "string" },
					},
				},
			},
		},
	],
};

let sqlite: DatabaseSync | undefined;

afterEach(() => {
	sqlite?.close();
	sqlite = undefined;
});

// Runs the adapter against a real SQLite database through Drizzle's proxy
// driver, so the generated SQL is executed rather than inspected.
function setup(adapterFactory: typeof drizzleAdapter) {
	const database = new DatabaseSync(":memory:");
	sqlite = database;
	database.exec(
		"CREATE TABLE counters (id TEXT PRIMARY KEY, name TEXT, attempts INTEGER, status TEXT)",
	);
	const db = drizzle(async (query, params, method) => {
		const statement = database.prepare(query);
		if (method === "run") {
			statement.run(...params);
			return { rows: [] };
		}
		if (method === "get") {
			const row = statement.get(...params);
			return { rows: row ? Object.values(row) : [] };
		}
		return {
			rows: statement.all(...params).map((row) => Object.values(row)),
		};
	});
	const adapter = adapterFactory(db, {
		provider: "sqlite",
		schema: { counters },
	})(options);
	const read = (id: string) =>
		database.prepare("SELECT * FROM counters WHERE id = ?").get(id);
	return { database, adapter, read };
}

describe.each([
	{ relations: "Relations v1", adapterFactory: drizzleAdapter },
	{ relations: "Relations v2", adapterFactory: drizzleRelationsV2Adapter },
])("atomic mutations on SQLite ($relations)", ({ adapterFactory }) => {
	it("increments a NULL counter from 0", async () => {
		const { database, adapter, read } = setup(adapterFactory);
		database.exec("INSERT INTO counters VALUES ('a', 'alpha', NULL, 'open')");

		const result = await adapter.incrementOne<{ attempts: number }>({
			model: "counters",
			where: [{ field: "id", value: "a" }],
			increment: { attempts: 1 },
		});

		expect(result?.attempts).toBe(1);
		expect(read("a")).toMatchObject({ attempts: 1 });
	});

	it("keeps NULL out of a numeric guard while incrementing", async () => {
		const { database, adapter, read } = setup(adapterFactory);
		database.exec("INSERT INTO counters VALUES ('a', 'alpha', NULL, 'open')");

		// `attempts > 0` is unknown for NULL, so the guard must not match.
		const result = await adapter.incrementOne({
			model: "counters",
			where: [{ field: "attempts", value: 0, operator: "gt" }],
			increment: { attempts: -1 },
		});

		expect(result).toBeNull();
		expect(read("a")).toMatchObject({ attempts: null });
	});

	it("does not consume a row whose guard no longer matches", async () => {
		const { database, adapter, read } = setup(adapterFactory);
		database.exec("INSERT INTO counters VALUES ('a', 'alpha', 0, 'revoked')");

		const result = await adapter.consumeOne({
			model: "counters",
			where: [
				{ field: "id", value: "a" },
				{ field: "status", value: "open" },
			],
		});

		expect(result).toBeNull();
		expect(read("a")).toMatchObject({ status: "revoked" });
	});
});
