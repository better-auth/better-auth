import { DatabaseSync } from "node:sqlite";
import { chunkArray, findAllPages } from "@better-auth/core/db/internal";
import { NodeSqliteDialect } from "@better-auth/kysely-adapter/node-sqlite-dialect";
import { Kysely } from "kysely";
import { describe, expect, it } from "vitest";
import { betterAuth } from "../auth/full";
import { getMigrations } from "./get-migration";

/**
 * @see https://developers.cloudflare.com/d1/platform/limits/
 */
describe("chunked `in` statements stay within D1's 100 bound parameters", () => {
	it("reads and updates 150 rows in chunks of at most 100 bound parameters", async () => {
		let trackParameters = false;
		let maxParameters = 0;
		const db = new Kysely({
			dialect: new NodeSqliteDialect({
				database: new DatabaseSync(":memory:"),
			}),
			log(event) {
				if (!trackParameters) return;
				maxParameters = Math.max(maxParameters, event.query.parameters.length);
			},
		});
		const options = {
			baseURL: "http://localhost:3000",
			secret: "better-auth-secret-that-is-long-enough-for-validation-test",
			database: { db, type: "sqlite" as const },
		};
		const { runMigrations } = await getMigrations(options);
		await runMigrations();
		const { adapter } = await betterAuth(options).$context;

		const ids: string[] = [];
		for (let i = 0; i < 150; i++) {
			const user = await adapter.create<{ id: string }>({
				model: "user",
				data: { email: `user-${i}@example.com`, name: `User ${i}` },
			});
			ids.push(user.id);
		}

		trackParameters = true;
		const found: string[] = [];
		for (const chunk of chunkArray(ids)) {
			const rows = await findAllPages<{ id: string }>(adapter, {
				model: "user",
				where: [{ field: "id", operator: "in", value: chunk }],
			});
			found.push(...rows.map((row) => row.id));
			await adapter.updateMany({
				model: "user",
				where: [{ field: "id", operator: "in", value: chunk }],
				update: { name: "Renamed" },
			});
		}
		trackParameters = false;

		expect(found.sort()).toEqual([...ids].sort());
		const renamed = await adapter.count({
			model: "user",
			where: [{ field: "name", value: "Renamed" }],
		});
		expect(renamed).toBe(150);
		expect(maxParameters).toBeGreaterThan(0);
		expect(maxParameters).toBeLessThanOrEqual(100);
	});
});
