import { drizzleAdapter } from "@better-auth/drizzle-adapter";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { sqliteTable, text } from "drizzle-orm/sqlite-core";
import { afterAll, describe, expect, it } from "vitest";

const pluginOptions = {
	plugins: [
		{
			id: "json-array-sqlite-test",
			schema: {
				jsonRecord: {
					fields: {
						metadata: { type: "json" as const },
						redirectUris: { type: "string[]" as const },
						scores: { type: "number[]" as const },
					},
				},
			},
		},
	],
};

describe("drizzle adapter (v1): SQLite JSON and array columns with better-sqlite3", () => {
	describe('text(..., { mode: "json" }) columns', () => {
		const sqliteDb = new Database(":memory:");
		sqliteDb.exec(
			"CREATE TABLE jsonRecord (id TEXT PRIMARY KEY, metadata TEXT, redirectUris TEXT, scores TEXT)",
		);
		const jsonRecord = sqliteTable("jsonRecord", {
			id: text("id").primaryKey(),
			metadata: text("metadata", { mode: "json" }),
			redirectUris: text("redirectUris", { mode: "json" }),
			scores: text("scores", { mode: "json" }),
		});
		const adapter = drizzleAdapter(
			drizzle(sqliteDb, { schema: { jsonRecord } }),
			{ provider: "sqlite", schema: { jsonRecord } },
		)(pluginOptions);

		afterAll(() => {
			sqliteDb.close();
		});

		it("writes single-encoded JSON without double-stringifying and reads back parsed values", async () => {
			const created = await adapter.create<{
				id: string;
				metadata: Record<string, unknown>;
				redirectUris: string[];
				scores: number[];
			}>({
				model: "jsonRecord",
				data: {
					metadata: { theme: "dark" },
					redirectUris: ["https://app.example/callback"],
					scores: [10, 20],
				},
			});

			const raw = sqliteDb
				.prepare(
					"SELECT metadata, redirectUris, scores FROM jsonRecord WHERE id = ?",
				)
				.get(created.id) as {
				metadata: string;
				redirectUris: string;
				scores: string;
			};

			expect(raw.metadata).toBe('{"theme":"dark"}');
			expect(raw.redirectUris).toBe('["https://app.example/callback"]');
			expect(raw.scores).toBe("[10,20]");

			const found = await adapter.findOne<{
				metadata: Record<string, unknown>;
				redirectUris: string[];
				scores: number[];
			}>({
				model: "jsonRecord",
				where: [{ field: "id", value: created.id }],
			});
			expect(found?.metadata).toEqual({ theme: "dark" });
			expect(found?.redirectUris).toEqual(["https://app.example/callback"]);
			expect(found?.scores).toEqual([10, 20]);
		});

		it("decodes pre-existing double-encoded SQLite rows as objects and arrays instead of strings", async () => {
			sqliteDb
				.prepare(
					"INSERT INTO jsonRecord (id, metadata, redirectUris, scores) VALUES (?, ?, ?, ?)",
				)
				.run(
					"legacy-1",
					JSON.stringify(JSON.stringify({ theme: "light" })),
					JSON.stringify(JSON.stringify(["https://legacy.example/cb"])),
					JSON.stringify(JSON.stringify([1, 2, 3])),
				);

			const found = await adapter.findOne<{
				metadata: Record<string, unknown>;
				redirectUris: string[];
				scores: number[];
			}>({
				model: "jsonRecord",
				where: [{ field: "id", value: "legacy-1" }],
			});

			expect(found?.metadata).toEqual({ theme: "light" });
			expect(found?.redirectUris).toEqual(["https://legacy.example/cb"]);
			expect(found?.scores).toEqual([1, 2, 3]);
		});
	});

	describe("pre-#6601 plain text() columns without JSON mode", () => {
		const sqliteDb = new Database(":memory:");
		sqliteDb.exec(
			"CREATE TABLE jsonRecord (id TEXT PRIMARY KEY, metadata TEXT, redirectUris TEXT, scores TEXT)",
		);
		const jsonRecord = sqliteTable("jsonRecord", {
			id: text("id").primaryKey(),
			metadata: text("metadata"),
			redirectUris: text("redirectUris"),
			scores: text("scores"),
		});
		const adapter = drizzleAdapter(
			drizzle(sqliteDb, { schema: { jsonRecord } }),
			{ provider: "sqlite", schema: { jsonRecord } },
		)(pluginOptions);

		afterAll(() => {
			sqliteDb.close();
		});

		it("writes, updates, and reads back objects and arrays on plain text() SQLite columns", async () => {
			const created = await adapter.create<{
				id: string;
				metadata: Record<string, unknown>;
				redirectUris: string[];
				scores: number[];
			}>({
				model: "jsonRecord",
				data: {
					metadata: { mode: "plain" },
					redirectUris: ["https://plain.example/cb"],
					scores: [4, 5],
				},
			});

			expect(created.metadata).toEqual({ mode: "plain" });
			expect(created.redirectUris).toEqual(["https://plain.example/cb"]);
			expect(created.scores).toEqual([4, 5]);

			const updated = await adapter.update<{
				metadata: Record<string, unknown>;
				redirectUris: string[];
			}>({
				model: "jsonRecord",
				where: [{ field: "id", value: created.id }],
				update: {
					metadata: { mode: "updated" },
					redirectUris: ["https://plain.example/cb2"],
				},
			});

			expect(updated?.metadata).toEqual({ mode: "updated" });
			expect(updated?.redirectUris).toEqual(["https://plain.example/cb2"]);
		});
	});
});
