import type { BetterAuthOptions, BetterAuthPlugin } from "@better-auth/core";
import { kyselyAdapter } from "@better-auth/kysely-adapter";
import { createTestSuite, testAdapter } from "@better-auth/test-utils/adapter";
import { getMigrations } from "better-auth/db/migration";
import { Kysely, MysqlDialect } from "kysely";
import { createPool } from "mysql2/promise";
import { assert, expect } from "vitest";
import {
	authFlowTestSuite,
	caseInsensitiveTestSuite,
	joinsTestSuite,
	normalTestSuite,
	numberIdTestSuite,
	transactionsTestSuite,
	uuidTestSuite,
} from "../adapter-factory";
import { compoundIndexTestSuite } from "../adapter-factory/compound-index-test-suite";
import { emailLookupTestSuite } from "../adapter-factory/email-lookup-test-suite";
import { ssoDomainLookupTestSuite } from "../adapter-factory/sso-domain-lookup-test-suite";

const mysqlDB = createPool({
	uri: "mysql://user:password@localhost:3307/better_auth",
	timezone: "Z",
});

const kyselyDB = new Kysely({
	dialect: new MysqlDialect(mysqlDB),
});

const mysqlMigrationIndexTestSuite = createTestSuite(
	"mysql migration index introspection",
	{},
	() => ({
		/**
		 * @see https://dev.mysql.com/doc/refman/8.4/en/information-schema-columns-table.html
		 */
		"uses the column byte length when validating an index": async () => {
			const tableName = "mysql_index_byte_length_subject";
			const indexName = "mysql_byte_length_subject_idx";
			const options = {
				database: mysqlDB,
				plugins: [
					{
						id: "mysql-index-byte-length",
						schema: {
							mysqlIndexByteLengthSubject: {
								modelName: tableName,
								fields: {
									subject: { type: "string" },
								},
								indexes: [{ fields: ["subject"], name: indexName }],
							},
						},
					} satisfies BetterAuthPlugin,
				],
			} satisfies BetterAuthOptions;

			await mysqlDB.query(`
				CREATE TABLE \`${tableName}\` (
					\`id\` varchar(191) NOT NULL,
					\`subject\` varchar(1000) CHARACTER SET latin1 NOT NULL,
					PRIMARY KEY (\`id\`)
				) ENGINE=InnoDB
			`);
			try {
				const migrations = await getMigrations(options);
				expect(await migrations.compileMigrations()).toContain(
					`create index \`${indexName}\` on \`${tableName}\` (\`subject\`)`,
				);
				await migrations.runMigrations();
			} finally {
				await mysqlDB.query(`DROP TABLE \`${tableName}\``);
			}
		},

		/**
		 * @see https://dev.mysql.com/doc/refman/8.4/en/alter-table.html
		 */
		"rejects a disabled MyISAM index": async () => {
			const tableName = "mysql_disabled_index_subject";
			const indexName = "mysql_disabled_subject_idx";
			const options = {
				database: mysqlDB,
				plugins: [
					{
						id: "mysql-disabled-index",
						schema: {
							mysqlDisabledIndexSubject: {
								modelName: tableName,
								fields: {
									subject: { type: "string" },
								},
								indexes: [{ fields: ["subject"], name: indexName }],
							},
						},
					} satisfies BetterAuthPlugin,
				],
			} satisfies BetterAuthOptions;

			await mysqlDB.query(`
				CREATE TABLE \`${tableName}\` (
					\`id\` varchar(191) NOT NULL,
					\`subject\` varchar(191) NOT NULL,
					PRIMARY KEY (\`id\`),
					INDEX \`${indexName}\` (\`subject\`)
				) ENGINE=MyISAM
			`);
			try {
				await expect(getMigrations(options)).resolves.toBeDefined();
				await mysqlDB.query(`ALTER TABLE \`${tableName}\` DISABLE KEYS`);
				await expect(getMigrations(options)).rejects.toThrow(
					`Database index "${indexName}" on table "${tableName}" does not match the configured fields and uniqueness.`,
				);
			} finally {
				await mysqlDB.query(`DROP TABLE \`${tableName}\``);
			}
		},
	}),
);

const { execute } = await testAdapter({
	adapter: () =>
		kyselyAdapter(kyselyDB, {
			type: "mysql",
			debugLogs: { isRunningAdapterTests: true },
		}),
	async runMigrations(betterAuthOptions) {
		await mysqlDB.query("DROP DATABASE IF EXISTS better_auth");
		await mysqlDB.query("CREATE DATABASE better_auth");
		await mysqlDB.query("USE better_auth");
		const opts = Object.assign(betterAuthOptions, { database: mysqlDB });
		const { runMigrations } = await getMigrations(opts);
		await runMigrations();

		// ensure migrations were run successfully
		const [tables_result] = (await mysqlDB.query("SHOW TABLES")) as unknown as [
			{ Tables_in_better_auth: string }[],
		];
		const tables = tables_result.map((table) => table.Tables_in_better_auth);
		assert(tables.length > 0, "No tables found");
	},
	prefixTests: "mysql",
	tests: [
		normalTestSuite(),
		transactionsTestSuite({ disableTests: { ALL: true } }),
		authFlowTestSuite(),
		emailLookupTestSuite(),
		numberIdTestSuite(),
		joinsTestSuite(),
		uuidTestSuite(),
		mysqlMigrationIndexTestSuite(),
		caseInsensitiveTestSuite({
			disableTests: {
				"findOne - eq with mode sensitive (default) should not match different case": true,
			},
		}),
		ssoDomainLookupTestSuite(),
		compoundIndexTestSuite({
			async rerunMigrations(options) {
				const migrations = await getMigrations({
					...options,
					database: mysqlDB,
				});
				const pendingMigration = await migrations.compileMigrations();
				await migrations.runMigrations();
				return pendingMigration;
			},
			mismatchError:
				'Database index "compound_identity_uidx" on table "compound_index_subject" does not match the configured fields and uniqueness.',
			async verifyMismatchedIndexRejected(options) {
				await mysqlDB.query(
					"ALTER TABLE `compound_index_subject` DROP INDEX `compound_identity_uidx`",
				);
				await mysqlDB.query(
					"CREATE INDEX `compound_identity_uidx` ON `compound_index_subject` (`provider_subject`)",
				);
				try {
					await getMigrations({ ...options, database: mysqlDB });
				} finally {
					await mysqlDB.query(
						"ALTER TABLE `compound_index_subject` DROP INDEX `compound_identity_uidx`",
					);
					await mysqlDB.query(
						"CREATE UNIQUE INDEX `compound_identity_uidx` ON `compound_index_subject` (`issuer_url`, `provider_subject`)",
					);
				}
			},
		}),
	],
	async onFinish() {
		await mysqlDB.end();
	},
});
execute();
