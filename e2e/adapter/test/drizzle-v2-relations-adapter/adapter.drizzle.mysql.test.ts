import { drizzleAdapter } from "@better-auth/drizzle-adapter/relations-v2";
import { testAdapter } from "@better-auth/test-utils/adapter";
import { drizzle } from "drizzle-orm/mysql2";
import { createPool } from "mysql2/promise";
import { assert } from "vitest";
import {
	authFlowTestSuite,
	caseInsensitiveTestSuite,
	joinsTestSuite,
	normalTestSuite,
	numberIdTestSuite,
	transactionsTestSuite,
	uuidTestSuite,
} from "../adapter-factory";
import { ssoDomainLookupTestSuite } from "../adapter-factory/sso-domain-lookup-test-suite";
import { pushDrizzleSchema } from "../drizzle-adapter/push-drizzle-schema";
import { generateDrizzleSchema, resetGenerationCount } from "./generate-schema";

const dbName = "better_auth";
const mysqlDB = createPool({
	uri: `mysql://user:password@127.0.0.1:3306/${dbName}`,
	timezone: "Z",
});

const { execute } = await testAdapter({
	adapter: async (options) => {
		const { schema } = await generateDrizzleSchema(mysqlDB, options, "mysql");
		const { authRelations: relations, ...schema1 } = schema;
		const drizzleI2 = drizzle<typeof relations>({
			client: mysqlDB,
			relations,
		});
		return drizzleAdapter(drizzleI2, {
			debugLogs: { isRunningAdapterTests: true },
			schema: { ...schema1, relations },
			provider: "mysql",
		});
	},
	async runMigrations(betterAuthOptions) {
		await mysqlDB.query(`DROP DATABASE IF EXISTS ${dbName}`);
		await mysqlDB.query(`CREATE DATABASE IF NOT EXISTS ${dbName}`);
		await mysqlDB.query(`USE ${dbName}`);

		const { fileName } = await generateDrizzleSchema(
			mysqlDB,
			betterAuthOptions,
			"mysql",
		);

		console.log(`Options:`, betterAuthOptions);
		try {
			await pushDrizzleSchema(
				import.meta.dirname,
				"mysql",
				`${fileName}.ts`,
				`mysql://user:password@localhost:3306/${dbName}`,
			);
		} catch (error) {
			console.error("Failed to push drizzle schema (mysql):", error);
			throw error;
		}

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
		transactionsTestSuite(),
		authFlowTestSuite(),
		numberIdTestSuite(),
		joinsTestSuite(),
		uuidTestSuite(),
		caseInsensitiveTestSuite({
			disableTests: {
				"findOne - eq with mode sensitive (default) should not match different case": true,
			},
		}),
		ssoDomainLookupTestSuite(),
	],
	async onFinish() {
		await mysqlDB.end();
		resetGenerationCount();
	},
});

execute();
