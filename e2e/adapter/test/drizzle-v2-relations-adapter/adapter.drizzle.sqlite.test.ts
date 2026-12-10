import fs from "node:fs/promises";
import path from "node:path";
import { drizzleAdapter } from "@better-auth/drizzle-adapter/relations-v2";
import { testAdapter } from "@better-auth/test-utils/adapter";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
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
import {
	clearSchemaCache,
	generateDrizzleSchema,
	resetGenerationCount,
} from "./generate-schema";

const dbFilePath = path.join(import.meta.dirname, "test.db");
let sqliteDB = new Database(dbFilePath);

const { execute } = await testAdapter({
	adapter: async (options) => {
		const { schema } = await generateDrizzleSchema(sqliteDB, options, "sqlite");
		const { authRelations: relations, ...schemas } = schema;
		return drizzleAdapter(drizzle({ client: sqliteDB, relations }), {
			debugLogs: { isRunningAdapterTests: true },
			schema: { ...schemas, relations },
			provider: "sqlite",
		});
	},
	async runMigrations(betterAuthOptions) {
		sqliteDB.close();
		try {
			await fs.unlink(dbFilePath);
		} catch {
			console.log("db file not found");
		}
		sqliteDB = new Database(dbFilePath);

		const { fileName } = await generateDrizzleSchema(
			sqliteDB,
			betterAuthOptions,
			"sqlite",
		);

		console.log(`Options:`, betterAuthOptions);
		try {
			await pushDrizzleSchema(
				import.meta.dirname,
				"sqlite",
				`${fileName}.ts`,
				"./test.db",
			);
		} catch (error) {
			console.error("Failed to push drizzle schema (sqlite):", error);
			throw error;
		}
	},
	prefixTests: "sqlite",
	tests: [
		normalTestSuite(),
		transactionsTestSuite(),
		authFlowTestSuite(),
		numberIdTestSuite(),
		joinsTestSuite(),
		uuidTestSuite(),
		caseInsensitiveTestSuite(),
		ssoDomainLookupTestSuite(),
	],
	async onFinish() {
		clearSchemaCache();
		resetGenerationCount();
		sqliteDB.close();
	},
});

execute();
