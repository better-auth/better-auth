import {
	json as mysqlJson,
	mysqlTable,
	text as mysqlText,
} from "drizzle-orm/mysql-core";
import { jsonb as pgJsonb, pgTable, text as pgText } from "drizzle-orm/pg-core";
import { sqliteTable, text as sqliteText } from "drizzle-orm/sqlite-core";
import { describe, expect, it } from "vitest";
import {
	fromDriverJsonOrArray,
	resolveDrizzleColumn,
	toDriverJsonOrArray,
} from "./json-columns";

describe("json-columns", () => {
	const sqlite = sqliteTable("testModel", {
		id: sqliteText("id").primaryKey(),
		jsonMode: sqliteText("jsonMode", { mode: "json" }),
		plainText: sqliteText("plainText"),
	});
	const mysql = mysqlTable("testModel", {
		id: mysqlText("id").primaryKey(),
		jsonCol: mysqlJson("jsonCol"),
		arrayText: mysqlText("arrayText"),
	});
	const pg = pgTable("testModel", {
		id: pgText("id").primaryKey(),
		jsonCol: pgJsonb("jsonCol"),
		arrayCol: pgText("arrayCol").array(),
	});

	describe("toDriverJsonOrArray", () => {
		it("leaves objects and arrays unstringified for JSON-mode and native columns", () => {
			const payload = { theme: "dark", nested: [1, 2] };
			const tags = ["admin", "user"];

			expect(toDriverJsonOrArray(payload, sqlite.jsonMode, "json")).toEqual(
				payload,
			);
			expect(toDriverJsonOrArray(tags, sqlite.jsonMode, "string[]")).toEqual(
				tags,
			);
			expect(toDriverJsonOrArray(payload, mysql.jsonCol, "json")).toEqual(
				payload,
			);
			expect(toDriverJsonOrArray(payload, pg.jsonCol, "json")).toEqual(payload);
			expect(toDriverJsonOrArray(tags, pg.arrayCol, "string[]")).toEqual(tags);
		});

		it("stringifies objects and arrays for plain text columns (MySQL text arrays & pre-#6601 SQLite text)", () => {
			const payload = { theme: "dark" };
			const tags = ["auth", "drizzle"];
			const scores = [10, 20];

			expect(toDriverJsonOrArray(payload, sqlite.plainText, "json")).toBe(
				JSON.stringify(payload),
			);
			expect(toDriverJsonOrArray(tags, sqlite.plainText, "string[]")).toBe(
				JSON.stringify(tags),
			);
			expect(toDriverJsonOrArray(tags, mysql.arrayText, "string[]")).toBe(
				JSON.stringify(tags),
			);
			expect(toDriverJsonOrArray(scores, mysql.arrayText, "number[]")).toBe(
				JSON.stringify(scores),
			);
		});

		it("does not double-stringify already serialized strings when supportsJSON/supportsArrays is false", () => {
			const preSerialized = '{"theme":"dark"}';
			expect(toDriverJsonOrArray(preSerialized, sqlite.plainText, "json")).toBe(
				preSerialized,
			);
			expect(toDriverJsonOrArray('["a"]', mysql.arrayText, "string[]")).toBe(
				'["a"]',
			);
		});

		it("preserves null, undefined, and non-json field types", () => {
			expect(toDriverJsonOrArray(null, sqlite.plainText, "json")).toBeNull();
			expect(
				toDriverJsonOrArray(undefined, sqlite.plainText, "string[]"),
			).toBeUndefined();
			expect(
				toDriverJsonOrArray({ raw: true }, sqlite.plainText, "string"),
			).toEqual({ raw: true });
		});
	});

	describe("fromDriverJsonOrArray", () => {
		it("parses JSON strings from plain text columns", () => {
			expect(
				fromDriverJsonOrArray('{"theme":"dark"}', sqlite.plainText, "json"),
			).toEqual({ theme: "dark" });
			expect(
				fromDriverJsonOrArray(
					'["auth","drizzle"]',
					mysql.arrayText,
					"string[]",
				),
			).toEqual(["auth", "drizzle"]);
			expect(
				fromDriverJsonOrArray("[1,2,3]", mysql.arrayText, "number[]"),
			).toEqual([1, 2, 3]);
		});

		it("decodes legacy double-encoded SQLite rows after Drizzle's first JSON.parse", () => {
			const legacyStoredObj = JSON.stringify(JSON.stringify({ theme: "dark" }));
			const firstDecodeObj =
				sqlite.jsonMode.mapFromDriverValue(legacyStoredObj);
			expect(firstDecodeObj).toBe('{"theme":"dark"}');
			expect(
				fromDriverJsonOrArray(firstDecodeObj, sqlite.jsonMode, "json"),
			).toEqual({ theme: "dark" });

			const legacyStoredArr = JSON.stringify(
				JSON.stringify(["https://app.example/cb"]),
			);
			const firstDecodeArr =
				sqlite.jsonMode.mapFromDriverValue(legacyStoredArr);
			expect(firstDecodeArr).toBe('["https://app.example/cb"]');
			expect(
				fromDriverJsonOrArray(firstDecodeArr, sqlite.jsonMode, "string[]"),
			).toEqual(["https://app.example/cb"]);
		});

		it("preserves legitimate primitive strings stored in JSON-mode columns", () => {
			expect(fromDriverJsonOrArray("hello", sqlite.jsonMode, "json")).toBe(
				"hello",
			);
			expect(fromDriverJsonOrArray("123", sqlite.jsonMode, "json")).toBe("123");
			expect(fromDriverJsonOrArray("{not json", sqlite.jsonMode, "json")).toBe(
				"{not json",
			);
		});

		it("revives ISO date strings when decoding JSON payloads", () => {
			const decoded = fromDriverJsonOrArray(
				'{"createdAt":"2026-01-16T16:50:54.888Z"}',
				sqlite.jsonMode,
				"json",
			) as { createdAt: unknown };
			expect(decoded.createdAt).toBeInstanceOf(Date);
			expect((decoded.createdAt as Date).toISOString()).toBe(
				"2026-01-16T16:50:54.888Z",
			);
		});
	});

	describe("resolveDrizzleColumn", () => {
		it("resolves columns by adapter field key or mapped fieldName", () => {
			expect(resolveDrizzleColumn(sqlite, "jsonMode")).toBe(sqlite.jsonMode);
			expect(resolveDrizzleColumn(sqlite, "aliasKey", "plainText")).toBe(
				sqlite.plainText,
			);
		});
	});
});
