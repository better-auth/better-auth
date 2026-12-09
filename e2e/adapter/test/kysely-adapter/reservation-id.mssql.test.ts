import { createHash } from "node:crypto";
import type { BetterAuthOptions } from "@better-auth/core";
import { isValueTooLong } from "@better-auth/core/db/internal";
import { betterAuth } from "better-auth";
import { getMigrations } from "better-auth/db/migration";
import { Kysely, MssqlDialect, sql } from "kysely";
import * as Tarn from "tarn";
import * as Tedious from "tedious";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// Its own database, so suites that recreate `better_auth` cannot drop it mid-run.
const DATABASE = "better_auth_reservation_id";
const TABLE = "reserve_mssql";

const connect = (database: string) =>
	new Kysely({
		dialect: new MssqlDialect({
			tarn: { ...Tarn, options: { min: 0, max: 10 } },
			tedious: {
				...Tedious,
				connectionFactory: () =>
					new Tedious.Connection({
						authentication: {
							options: { password: "Password123!", userName: "sa" },
							type: "default",
						},
						options: {
							database,
							port: 1433,
							trustServerCertificate: true,
							encrypt: false,
							connectTimeout: 30000,
							requestTimeout: 30000,
						},
						server: "localhost",
					}),
				TYPES: { ...Tedious.TYPES, DateTime: Tedious.TYPES.DateTime2 },
			},
		}),
	});

const master = connect("master");
const db = connect(DATABASE);

beforeAll(async () => {
	await sql
		.raw(`IF DB_ID('${DATABASE}') IS NULL CREATE DATABASE ${DATABASE}`)
		.execute(master);
	await sql.raw(`DROP TABLE IF EXISTS ${TABLE}`).execute(db);
}, 60_000);

afterAll(async () => {
	await db.destroy();
	await master.destroy();
});

async function setup() {
	const options = {
		database: { db, type: "mssql" },
		verification: { modelName: TABLE },
	} satisfies BetterAuthOptions;
	await (await getMigrations(options)).runMigrations();
	const { rows } = await sql<{ length: number }>`
		SELECT CHARACTER_MAXIMUM_LENGTH AS length FROM INFORMATION_SCHEMA.COLUMNS
		WHERE TABLE_NAME = ${TABLE} AND COLUMN_NAME = 'id'
	`.execute(db);
	expect(rows).toEqual([{ length: 36 }]);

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
		const { rows } = await sql<{ id: string }>`
			SELECT id FROM ${sql.table(TABLE)} WHERE identifier = ${identifier}
		`.execute(db);
		return rows.map((row) => row.id);
	};
	return { reserve, storeAsEarlierRelease, storedIds };
}

/**
 * Generated SQL Server schemas store ids in `varchar(36)`, shorter than the
 * 43-character id a reservation derives from its identifier.
 *
 * @see https://github.com/better-auth/better-auth/issues/12943
 */
describe("reservations on a SQL Server varchar(36) id", () => {
	it("recognizes the truncation error an earlier release failed with", async () => {
		const { storeAsEarlierRelease } = await setup();

		await expect(storeAsEarlierRelease("dpop:jti-1")).rejects.toSatisfy(
			isValueTooLong,
		);
	});

	it("rejects a second reservation of the same value", async () => {
		const { reserve, storedIds } = await setup();

		expect(await reserve("dpop:jti-2")).toBe(true);
		expect(await reserve("dpop:jti-2")).toBe(false);

		const ids = await storedIds("dpop:jti-2");
		expect(ids).toHaveLength(1);
		expect(ids[0]).toHaveLength(36);
	});

	it("lets exactly one concurrent reservation win", async () => {
		const { reserve, storedIds } = await setup();

		const results = await Promise.all(
			Array.from({ length: 8 }, () => reserve("dpop:jti-3")),
		);

		expect(results.filter(Boolean)).toHaveLength(1);
		expect(await storedIds("dpop:jti-3")).toHaveLength(1);
	});
});
