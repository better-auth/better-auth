import type { BetterAuthOptions } from "@better-auth/core";
import { prismaAdapter } from "@better-auth/prisma-adapter";
import { testAdapter } from "@better-auth/test-utils/adapter";
import {
	authFlowTestSuite,
	caseInsensitiveTestSuite,
	joinsTestSuite,
	normalTestSuite,
	numberIdTestSuite,
	transactionsTestSuite,
	uuidTestSuite,
} from "../adapter-factory";
import { cimdRefreshTestSuite } from "../adapter-factory/cimd-refresh-test-suite";
import { scimHttpTestSuite } from "../adapter-factory/scim-http-test-suite";
import { ssoDomainLookupTestSuite } from "../adapter-factory/sso-domain-lookup-test-suite";
import { generateAuthConfigFile } from "./generate-auth-config";
import { generatePrismaSchema } from "./generate-prisma-schema";
import {
	destroyPrismaClient,
	getPrismaClient,
	incrementMigrationCount,
} from "./get-prisma-client";
import { pushPrismaSchema } from "./push-prisma-schema";

const dialect = "postgresql";
const { execute } = await testAdapter({
	adapter: async () => {
		const db = await getPrismaClient(dialect);
		return prismaAdapter(db, {
			provider: dialect,
			debugLogs: { isRunningAdapterTests: true },
			transaction: true,
		});
	},
	runMigrations: async (options: BetterAuthOptions) => {
		const db = await getPrismaClient(dialect);
		const migrationCount = incrementMigrationCount();
		await generateAuthConfigFile(options);
		await generatePrismaSchema(options, db, migrationCount, dialect);
		await pushPrismaSchema(dialect, db);
		destroyPrismaClient({ migrationCount: migrationCount - 1, dialect });
	},
	tests: [
		normalTestSuite(),
		transactionsTestSuite(),
		authFlowTestSuite(),
		numberIdTestSuite(),
		joinsTestSuite(),
		uuidTestSuite({}),
		caseInsensitiveTestSuite(),
		scimHttpTestSuite({
			connectionId: "prisma-postgres-workforce",
			token: "prisma-postgres-scim-token",
			testId: "prisma-postgres",
		}),
		cimdRefreshTestSuite(),
		ssoDomainLookupTestSuite(),
	],
	onFinish: async () => {},
	prefixTests: "pg",
});

execute();
