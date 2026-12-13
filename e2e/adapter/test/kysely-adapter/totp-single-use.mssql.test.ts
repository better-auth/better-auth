import { Kysely, MssqlDialect, sql } from "kysely";
import * as Tarn from "tarn";
import * as Tedious from "tedious";
import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vitest";
import { verifyOneCodeConcurrently } from "./totp-single-use-suite";

// Its own database, so suites that recreate `better_auth` cannot drop it mid-run.
const DATABASE = "better_auth_totp_single_use";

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
let db: Kysely<unknown>;

beforeAll(async () => {
	await sql
		.raw(
			`IF DB_ID('${DATABASE}') IS NOT NULL BEGIN ALTER DATABASE ${DATABASE} SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE ${DATABASE}; END; CREATE DATABASE ${DATABASE}`,
		)
		.execute(master);
	db = connect(DATABASE);
}, 60_000);

afterAll(async () => {
	await db.destroy();
	await master.destroy();
});

/**
 * Generated SQL Server schemas store verification ids in `varchar(36)`,
 * shorter than the id derived for a used TOTP step.
 *
 * @see https://github.com/better-auth/better-auth/issues/10387
 */
describe("TOTP single use on SQL Server", () => {
	beforeEach(() => {
		vi.useFakeTimers({ toFake: ["Date"] });
		// Start of a TOTP step, so both codes the suite sends stay in the window.
		vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it("accepts a code from only one of several concurrent sign-ins", {
		timeout: 60_000,
	}, async () => {
		const { statuses, twoFactorId, step } = await verifyOneCodeConcurrently(
			{ db, type: "mssql" },
			6,
		);

		expect(statuses.filter((status) => status === 200)).toHaveLength(1);
		expect(statuses.filter((status) => status === 401)).toHaveLength(5);
		const { rows } = await sql<{ id: string }>`
			SELECT id FROM verification
			WHERE identifier = ${`totp-used:${twoFactorId}:${step}`}
		`.execute(db);
		expect(rows).toHaveLength(1);
		expect(rows[0]!.id).toHaveLength(36);
	});
});
