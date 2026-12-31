import type { D1Database as CloudflareD1Database } from "@cloudflare/workers-types";
import type { SQL as BunSQL } from "bun";
import { describe, expectTypeOf, it } from "vitest";
import type { BunSqlClient, D1Database } from "./database";

describe("D1Database", () => {
	it("accepts Cloudflare's D1 database type", () => {
		expectTypeOf<CloudflareD1Database>().toExtend<D1Database>();
	});
});

/**
 * @see https://github.com/better-auth/better-auth/issues/12020
 */
describe("BunSqlClient", () => {
	it("accepts Bun.SQL instances without importing bun types in published declarations", () => {
		expectTypeOf<BunSQL>().toExtend<BunSqlClient>();
	});
});
