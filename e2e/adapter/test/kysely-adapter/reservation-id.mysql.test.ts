import { createHash } from "node:crypto";
import type { BetterAuthOptions } from "@better-auth/core";
import { isValueTooLong } from "@better-auth/core/db/internal";
import { betterAuth } from "better-auth";
import { getMigrations } from "better-auth/db/migration";
import { Kysely, MysqlDialect } from "kysely";
import { createPool } from "mysql2";
import { createPool as createPromisePool } from "mysql2/promise";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// Its own database, so suites that recreate `better_auth` cannot drop it mid-run.
const DATABASE = "better_auth_reservation_id";
const ROOT_URI = "mysql://root:root_password@localhost:3307/";
const admin = createPromisePool({ uri: ROOT_URI });
const pools: ReturnType<typeof createPool>[] = [];

beforeAll(async () => {
	await admin.query(`DROP DATABASE IF EXISTS \`${DATABASE}\``);
	await admin.query(`CREATE DATABASE \`${DATABASE}\``);
});

afterAll(async () => {
	await Promise.all(
		pools.map((pool) => new Promise((resolve) => pool.end(resolve))),
	);
	await admin.query(`DROP DATABASE IF EXISTS \`${DATABASE}\``);
	await admin.end();
});

async function setup(sqlMode: string, table: string) {
	const pool = createPool({ uri: `${ROOT_URI}${DATABASE}`, timezone: "Z" });
	pools.push(pool);
	pool.on("connection", (connection) => {
		connection.query("SET SESSION sql_mode = ?", [sqlMode]);
	});
	const options = {
		database: {
			db: new Kysely({ dialect: new MysqlDialect({ pool }) }),
			type: "mysql",
		},
		verification: { modelName: table },
	} satisfies BetterAuthOptions;
	await admin.query(`DROP TABLE IF EXISTS \`${DATABASE}\`.\`${table}\``);
	await (await getMigrations(options)).runMigrations();
	const [columns] = await admin.query(
		"SELECT CHARACTER_MAXIMUM_LENGTH AS length FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND COLUMN_NAME = 'id'",
		[DATABASE, table],
	);
	expect(columns).toEqual([{ length: 36 }]);

	const ctx = await betterAuth(options).$context;
	const reserve = (identifier: string) =>
		ctx.internalAdapter.reserveVerificationValue({
			identifier,
			value: "jti",
			expiresAt: new Date(Date.now() + 60_000),
		});
	// Earlier releases stored the full 43-character derived id.
	const storeAsEarlierRelease = (identifier: string) =>
		ctx.adapter.create({
			model: "verification",
			data: {
				id: createHash("sha256")
					.update(`reserve:${identifier}`)
					.digest("base64url"),
				identifier,
				value: "earlier-release",
				expiresAt: new Date(Date.now() + 60_000),
			},
			forceAllowId: true,
		});
	const storedIds = async (identifier: string) => {
		const [rows] = await admin.query(
			`SELECT id FROM \`${DATABASE}\`.\`${table}\` WHERE identifier = ?`,
			[identifier],
		);
		return (rows as { id: string }[]).map((row) => row.id);
	};
	return { reserve, storeAsEarlierRelease, storedIds };
}

/**
 * Generated MySQL schemas store ids in `varchar(36)`, shorter than the
 * 43-character id a reservation derives from its identifier.
 *
 * @see https://github.com/better-auth/better-auth/issues/12943
 */
describe.for([
	{ name: "strict", sqlMode: "STRICT_TRANS_TABLES", table: "reserve_strict" },
	{ name: "non-strict", sqlMode: "", table: "reserve_lenient" },
])("reservations on a $name MySQL varchar(36) id", ({ sqlMode, table }) => {
	it("rejects a second reservation of the same value", async () => {
		const { reserve, storedIds } = await setup(sqlMode, table);

		expect(await reserve("dpop:jti-1")).toBe(true);
		expect(await reserve("dpop:jti-1")).toBe(false);

		const ids = await storedIds("dpop:jti-1");
		expect(ids).toHaveLength(1);
		expect(ids[0]).toHaveLength(36);
	});

	it("lets exactly one concurrent reservation win", async () => {
		const { reserve, storedIds } = await setup(sqlMode, table);

		const results = await Promise.all(
			Array.from({ length: 8 }, () => reserve("dpop:jti-2")),
		);

		expect(results.filter(Boolean)).toHaveLength(1);
		expect(await storedIds("dpop:jti-2")).toHaveLength(1);
	});
});

describe("reservations across releases on MySQL varchar(36) ids", () => {
	it("recognizes the strict-mode error an earlier release failed with", async () => {
		const { storeAsEarlierRelease } = await setup(
			"STRICT_TRANS_TABLES",
			"reserve_strict_error",
		);

		await expect(storeAsEarlierRelease("dpop:jti-3")).rejects.toSatisfy(
			isValueTooLong,
		);
	});

	it("rejects a value an earlier release stored truncated without strict mode", async () => {
		const { reserve, storeAsEarlierRelease, storedIds } = await setup(
			"",
			"reserve_lenient_upgrade",
		);
		await storeAsEarlierRelease("dpop:jti-4");
		expect((await storedIds("dpop:jti-4"))[0]).toHaveLength(36);

		expect(await reserve("dpop:jti-4")).toBe(false);
	});
});
