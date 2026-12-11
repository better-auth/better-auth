import { Kysely, MysqlDialect } from "kysely";
import { createPool } from "mysql2";
import { createPool as createPromisePool } from "mysql2/promise";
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

/**
 * Generated MySQL schemas store verification ids in `varchar(36)`, shorter
 * than the id derived for a used TOTP step.
 *
 * @see https://github.com/better-auth/better-auth/issues/10387
 */
describe.for([
	{ name: "strict", sqlMode: "STRICT_TRANS_TABLES" },
	{ name: "non-strict", sqlMode: "" },
])("TOTP single use on $name MySQL", ({ sqlMode }) => {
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
		const pool = createPool({ uri: `${ROOT_URI}${DATABASE}`, timezone: "Z" });
		pools.push(pool);
		pool.on("connection", (connection) => {
			connection.query("SET SESSION sql_mode = ?", [sqlMode]);
		});

		const { statuses, twoFactorId, step } = await verifyOneCodeConcurrently(
			{
				db: new Kysely({ dialect: new MysqlDialect({ pool }) }),
				type: "mysql",
			},
			6,
		);

		expect(statuses.filter((status) => status === 200)).toHaveLength(1);
		expect(statuses.filter((status) => status === 401)).toHaveLength(5);
		const [rows] = await admin.query(
			`SELECT id FROM \`${DATABASE}\`.\`verification\` WHERE identifier = ?`,
			[`totp-used:${twoFactorId}:${step}`],
		);
		expect(rows).toEqual([{ id: expect.any(String) }]);
		expect((rows as { id: string }[])[0]!.id).toHaveLength(36);
	});
});
