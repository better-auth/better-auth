import { DatabaseSync } from "node:sqlite";
import type { BetterAuthOptions, BetterAuthPlugin } from "@better-auth/core";
import { getAuthTables } from "@better-auth/core/db";
import { BetterAuthError } from "@better-auth/core/error";
import type { DatabaseConnection, Dialect, TableMetadata } from "kysely";
import {
	DummyDriver,
	MssqlAdapter,
	MssqlQueryCompiler,
	PostgresAdapter,
	PostgresQueryCompiler,
} from "kysely";
import { describe, expect, it } from "vitest";
import { organization } from "../plugins/organization";
import { getMigrations, UnsafeMigrationError } from "./get-migration";
import { getSchema } from "./get-schema";

// A 1.6-shape team/teamMember schema: the 1.7 `memberCount` and `membershipKey`
// columns are missing, so getMigrations must ADD them to a populated table.
function createLegacyOrgDb() {
	const db = new DatabaseSync(":memory:");
	db.exec(
		`CREATE TABLE "team" (
			"id" text primary key not null,
			"name" text not null,
			"organizationId" text not null,
			"createdAt" date not null,
			"updatedAt" date
		)`,
	);
	db.exec(
		`CREATE TABLE "teamMember" (
			"id" text primary key not null,
			"teamId" text not null,
			"userId" text not null,
			"createdAt" date
		)`,
	);
	db.exec(
		`INSERT INTO "team" ("id", "name", "organizationId", "createdAt")
		 VALUES ('t1', 'Engineering', 'org1', '2020-01-01')`,
	);
	db.exec(
		`INSERT INTO "teamMember" ("id", "teamId", "userId", "createdAt")
		 VALUES ('tm1', 't1', 'u1', '2020-01-01')`,
	);
	return db;
}

describe("get-migration: ALTER TABLE ADD COLUMN on SQLite", () => {
	it("adds a required column with a static default and a unique column to a populated table", async () => {
		const db = createLegacyOrgDb();
		const config: BetterAuthOptions = {
			database: db,
			plugins: [organization({ teams: { enabled: true } })],
		};

		const { toBeAdded, runMigrations, compileMigrations } =
			await getMigrations(config);

		const teamAdditions = toBeAdded.find((t) => t.table === "team");
		expect(teamAdditions?.fields).toHaveProperty("memberCount");
		const teamMemberAdditions = toBeAdded.find((t) => t.table === "teamMember");
		expect(teamMemberAdditions?.fields).toHaveProperty("membershipKey");

		// The generated SQL (also what `auth generate` emits) carries a literal
		// default for the required column and a separate unique index for the
		// unique column, never an inline `ADD COLUMN ... UNIQUE`.
		const sql = (await compileMigrations()).toLowerCase();
		expect(sql).toContain(
			'add column "membercount" integer default 0 not null',
		);
		expect(sql).toContain("create unique index");
		expect(sql).not.toMatch(/add column "membershipkey"[^;]*unique/);
		// The NULL-filtered unique index is MSSQL-only.
		expect(sql).not.toMatch(/create unique index[^;]*where/);

		// SQLite rejects both `ADD COLUMN ... NOT NULL` without a default and
		// `ADD COLUMN ... UNIQUE`, so an unhardened generator throws here.
		await runMigrations();

		// The required column is backfilled with its schema default on the existing row.
		const team = db
			.prepare(`SELECT "memberCount" FROM "team" WHERE "id" = 't1'`)
			.get() as { memberCount: number };
		expect(team.memberCount).toBe(0);

		// The unique column is added and its uniqueness is enforced.
		db.exec(
			`INSERT INTO "teamMember" ("id", "teamId", "userId", "createdAt", "membershipKey")
			 VALUES ('tm2', 't1', 'u2', '2020-01-01', 'org1:t1:u2')`,
		);
		expect(() =>
			db.exec(
				`INSERT INTO "teamMember" ("id", "teamId", "userId", "createdAt", "membershipKey")
				 VALUES ('tm3', 't1', 'u3', '2020-01-01', 'org1:t1:u2')`,
			),
		).toThrow();
	});

	it("adds a required unique column with a static default when the table has one row", async () => {
		const db = new DatabaseSync(":memory:");
		db.exec(
			`CREATE TABLE "user" (
				"id" text primary key not null,
				"name" text not null,
				"email" text not null unique,
				"emailVerified" integer not null,
				"image" text,
				"createdAt" date not null,
				"updatedAt" date not null
			)`,
		);
		db.exec(
			`INSERT INTO "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt")
			 VALUES ('u1', 'Ada', 'ada@example.com', 1, '2020-01-01', '2020-01-01')`,
		);
		const warnings: string[] = [];
		const config: BetterAuthOptions = {
			database: db,
			logger: {
				level: "warn",
				log: (level, message) => {
					if (level === "warn") warnings.push(message);
				},
			},
			user: {
				additionalFields: {
					referralCode: {
						type: "string",
						required: true,
						unique: true,
						defaultValue: "unset",
					},
				},
			},
		};

		const { runMigrations, compileMigrations } = await getMigrations(config);

		// The shared backfill cannot be unique on a multi-row table, so the
		// generator warns that a manual backfill may be needed.
		expect(warnings.some((w) => w.includes('"referralCode"'))).toBe(true);

		// A required unique column keeps its static default so the NOT NULL add
		// succeeds; uniqueness is enforced through a separate index.
		const sql = (await compileMigrations()).toLowerCase();
		expect(sql).toContain(
			`add column "referralcode" text default 'unset' not null`,
		);
		expect(sql).toContain('create unique index "user_referralcode_uidx"');

		await runMigrations();

		const user = db
			.prepare(`SELECT "referralCode" FROM "user" WHERE "id" = 'u1'`)
			.get() as { referralCode: string };
		expect(user.referralCode).toBe("unset");
	});
});

describe("get-migration: compound indexes on SQLite", () => {
	it("rejects duplicate field-level and table-level indexes before creating a table", async () => {
		await expect(
			getMigrations({
				database: new DatabaseSync(":memory:"),
				plugins: [
					{
						id: "directory",
						schema: {
							directoryUser: {
								fields: {
									subject: { type: "string", index: true },
								},
								indexes: [{ fields: ["subject"] }],
							},
						},
					},
				],
			}),
		).rejects.toThrow(
			'Database index name "directoryUser_subject_idx" is already reserved by field-level index metadata on table "directoryUser".',
		);
	});

	/**
	 * An index-definition conflict is a plain `BetterAuthError`, never the
	 * `UnsafeMigrationError` the CLI narrows its catch on. Callers that only
	 * check `instanceof UnsafeMigrationError` must let this rethrow instead
	 * of treating it as the populated-table column refusal.
	 */
	it("does not classify an index-definition conflict as UnsafeMigrationError", async () => {
		const error = await getMigrations({
			database: new DatabaseSync(":memory:"),
			plugins: [
				{
					id: "directory",
					schema: {
						directoryUser: {
							fields: {
								subject: { type: "string", index: true },
							},
							indexes: [{ fields: ["subject"] }],
						},
					},
				},
			],
		}).catch((caught: unknown) => caught);

		expect(error).toBeInstanceOf(BetterAuthError);
		expect(error).not.toBeInstanceOf(UnsafeMigrationError);
	});

	it("enforces a compound unique index with configured table and field names", async () => {
		const db = new DatabaseSync(":memory:");
		const config: BetterAuthOptions = {
			database: db,
			plugins: [
				{
					id: "directory",
					schema: {
						directoryUser: {
							modelName: "directory_user",
							fields: {
								connectionId: {
									type: "string",
									fieldName: "connection_id",
								},
								externalId: {
									type: "string",
									fieldName: "external_id",
								},
							},
							indexes: [
								{
									fields: ["connectionId", "externalId"],
									unique: true,
								},
							],
						},
					},
				},
			],
		};

		const migrations = await getMigrations(config);
		const sql = (await migrations.compileMigrations()).toLowerCase();

		expect(sql).toContain(
			'create unique index "directory_user_connection_id_external_id_uidx" on "directory_user" ("connection_id", "external_id")',
		);

		await migrations.runMigrations();
		db.exec(`
			INSERT INTO "directory_user" ("id", "connection_id", "external_id")
			VALUES
				('du1', 'okta', 'employee-1'),
				('du2', 'entra', 'employee-1');
		`);

		expect(() =>
			db.exec(`
				INSERT INTO "directory_user" ("id", "connection_id", "external_id")
				VALUES ('du3', 'okta', 'employee-1');
			`),
		).toThrow();

		const nextMigration = await getMigrations(config);
		expect(await nextMigration.compileMigrations()).not.toContain(
			"directory_user_connection_id_external_id_uidx",
		);
	});

	it("rejects an existing index with the requested name but different semantics", async () => {
		const db = new DatabaseSync(":memory:");
		db.exec(`
			CREATE TABLE "directory_user" (
				"id" text primary key not null,
				"connection_id" text not null,
				"external_id" text not null
			);
			CREATE INDEX "directory_identity_uidx"
				ON "directory_user" ("external_id");
		`);
		const config: BetterAuthOptions = {
			database: db,
			plugins: [
				{
					id: "directory",
					schema: {
						directoryUser: {
							modelName: "directory_user",
							fields: {
								connectionId: {
									type: "string",
									fieldName: "connection_id",
								},
								externalId: {
									type: "string",
									fieldName: "external_id",
								},
							},
							indexes: [
								{
									fields: ["connectionId", "externalId"],
									name: "directory_identity_uidx",
									unique: true,
								},
							],
						},
					},
				},
			],
		};

		await expect(getMigrations(config)).rejects.toThrow(
			'Database index "directory_identity_uidx" on table "directory_user" does not match the configured fields and uniqueness.',
		);
	});

	it("recognizes existing index names case-insensitively", async () => {
		const db = new DatabaseSync(":memory:");
		db.exec(`
			CREATE TABLE "directory_user" (
				"id" text primary key not null,
				"connection_id" text not null,
				"external_id" text not null
			);
			CREATE UNIQUE INDEX "Directory_Identity_UIDX"
				ON "directory_user" ("connection_id", "external_id");
		`);
		const migrations = await getMigrations({
			database: db,
			plugins: [
				{
					id: "directory",
					schema: {
						directoryUser: {
							modelName: "directory_user",
							fields: {
								connectionId: {
									type: "string",
									fieldName: "connection_id",
								},
								externalId: {
									type: "string",
									fieldName: "external_id",
								},
							},
							indexes: [
								{
									fields: ["connectionId", "externalId"],
									name: "directory_identity_uidx",
									unique: true,
								},
							],
						},
					},
				},
			],
		});

		expect(await migrations.compileMigrations()).not.toContain(
			"directory_identity_uidx",
		);
	});

	it("rejects a case-insensitive existing index name on another table", async () => {
		const db = new DatabaseSync(":memory:");
		db.exec(`
			CREATE TABLE "reserved_index_owner" (
				"id" text primary key not null,
				"subject" text not null
			);
			CREATE INDEX "Directory_Identity_UIDX"
				ON "reserved_index_owner" ("subject");
		`);

		await expect(
			getMigrations({
				database: db,
				plugins: [
					{
						id: "directory",
						schema: {
							directoryUser: {
								fields: { subject: { type: "string" } },
								indexes: [
									{
										fields: ["subject"],
										name: "directory_identity_uidx",
									},
								],
							},
						},
					},
				],
			}),
		).rejects.toThrow(
			'Database index name "directory_identity_uidx" is already used by table "reserved_index_owner".',
		);
	});

	it("does not accept a partial unique index as a full uniqueness guarantee", async () => {
		const db = new DatabaseSync(":memory:");
		db.exec(`
			CREATE TABLE "directory_user" (
				"id" text primary key not null,
				"connection_id" text not null,
				"external_id" text not null
			);
			CREATE UNIQUE INDEX "directory_identity_uidx"
				ON "directory_user" ("connection_id", "external_id")
				WHERE "external_id" IS NOT NULL;
		`);
		const config: BetterAuthOptions = {
			database: db,
			plugins: [
				{
					id: "directory",
					schema: {
						directoryUser: {
							modelName: "directory_user",
							fields: {
								connectionId: {
									type: "string",
									fieldName: "connection_id",
								},
								externalId: {
									type: "string",
									fieldName: "external_id",
								},
							},
							indexes: [
								{
									fields: ["connectionId", "externalId"],
									name: "directory_identity_uidx",
									unique: true,
								},
							],
						},
					},
				},
			],
		};

		await expect(getMigrations(config)).rejects.toThrow(
			'Database index "directory_identity_uidx" on table "directory_user" does not match the configured fields and uniqueness.',
		);
	});
});

// An account table whose required `plan` additional field is either absent
// (the column has not been added yet) or present as a nullable column (added
// by hand without the NOT NULL step).
function createAccountDb({
	plan,
	planColumn = "plan",
	seeded = true,
}: {
	plan?: "nullable" | "notNull";
	planColumn?: string;
	seeded?: boolean;
}) {
	const db = new DatabaseSync(":memory:");
	db.exec(
		`CREATE TABLE "user" (
			"id" text primary key not null,
			"name" text not null,
			"email" text not null unique,
			"emailVerified" integer not null,
			"image" text,
			"createdAt" date not null,
			"updatedAt" date not null
		)`,
	);
	const planDefinition =
		plan === "nullable"
			? `"${planColumn}" text,`
			: plan === "notNull"
				? `"${planColumn}" text not null,`
				: "";
	db.exec(
		`CREATE TABLE "account" (
			"id" text primary key not null,
			${planDefinition}
			"accountId" text not null,
			"providerId" text not null,
			"userId" text not null references "user" ("id"),
			"accessToken" text,
			"refreshToken" text,
			"idToken" text,
			"accessTokenExpiresAt" date,
			"refreshTokenExpiresAt" date,
			"scope" text,
			"password" text,
			"createdAt" date not null,
			"updatedAt" date not null
		)`,
	);
	if (!seeded) return db;
	db.exec(
		`INSERT INTO "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt")
		 VALUES ('u1', 'Ada', 'ada@example.com', 1, '2020-01-01', '2020-01-01')`,
	);
	const planValue = plan ? `, 'free'` : "";
	const planTarget = plan ? `, "${planColumn}"` : "";
	db.exec(
		`INSERT INTO "account" ("id", "accountId", "providerId", "userId", "createdAt", "updatedAt"${planTarget})
		 VALUES ('a1', '10769150350006150715113082367', 'google', 'u1', '2020-01-01', '2020-01-01'${planValue})`,
	);
	return db;
}

// A required additional field whose live column was left nullable, on a table
// that has nothing to do with account identity.
function addNullableTierColumn(db: DatabaseSync) {
	db.exec(`ALTER TABLE "user" ADD COLUMN "tier" text`);
	db.exec(`UPDATE "user" SET "tier" = 'free'`);
	return db;
}

const tierField = {
	user: { additionalFields: { tier: { type: "string", required: true } } },
} satisfies BetterAuthOptions;

const accountPlanField = {
	account: { additionalFields: { plan: { type: "string", required: true } } },
} satisfies BetterAuthOptions;

function captureFailure(promise: Promise<unknown>) {
	return promise.then(
		() => null,
		(error: unknown) => error,
	);
}

function warnLogger(warnings: string[]) {
	return {
		level: "warn" as const,
		log: (level: string, message: string) => {
			if (level === "warn") warnings.push(message);
		},
	};
}

/**
 * @see https://github.com/better-auth/better-auth/issues/11520
 */
describe("get-migration: indexes on the implicit primary key", () => {
	const memberOrganizationKeyPlugin = {
		id: "member-organization-candidate-key",
		schema: {
			member: {
				fields: {},
				indexes: [
					{
						name: "member_organization_id_id_unique",
						fields: ["organizationId", "id"],
						unique: true,
					},
				],
			},
		},
	} satisfies BetterAuthPlugin;

	it("resolves the reported getAuthTables schema", () => {
		expect(() =>
			getAuthTables({
				plugins: [organization(), memberOrganizationKeyPlugin],
			}),
		).not.toThrow();
	});

	it("creates an index on the primary key that a composite foreign key can reference", async () => {
		const db = new DatabaseSync(":memory:");
		const migrations = await getMigrations({
			database: db,
			plugins: [organization(), memberOrganizationKeyPlugin],
		});
		const sql = (await migrations.compileMigrations()).toLowerCase();

		expect(sql).toContain(
			'create unique index "member_organization_id_id_unique" on "member" ("organizationid", "id")',
		);

		await migrations.runMigrations();
		db.exec(`
			PRAGMA foreign_keys = ON;
			INSERT INTO "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt")
			VALUES ('u1', 'User', 'u1@example.com', 0, '2020-01-01', '2020-01-01');
			INSERT INTO "organization" ("id", "name", "slug", "createdAt")
			VALUES ('o1', 'One', 'one', '2020-01-01'), ('o2', 'Two', 'two', '2020-01-01');
			INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt")
			VALUES ('m1', 'o1', 'u1', 'owner', '2020-01-01');
			CREATE TABLE "assignment" (
				"id" text primary key not null,
				"organizationId" text not null,
				"memberId" text not null,
				FOREIGN KEY ("organizationId", "memberId")
					REFERENCES "member" ("organizationId", "id")
			);
			INSERT INTO "assignment" ("id", "organizationId", "memberId")
			VALUES ('a1', 'o1', 'm1');
		`);

		expect(() =>
			db.exec(`
				INSERT INTO "assignment" ("id", "organizationId", "memberId")
				VALUES ('a2', 'o2', 'm1');
			`),
		).toThrow();
	});
});

describe("get-migration: unsafe schema changes on populated tables", () => {
	it("refuses to add a required column without a default to a populated table", async () => {
		const db = new DatabaseSync(":memory:");
		db.exec(
			`CREATE TABLE "directoryUser" (
				"id" text primary key not null,
				"externalId" text not null
			)`,
		);
		db.exec(
			`INSERT INTO "directoryUser" ("id", "externalId") VALUES ('du1', 'employee-1')`,
		);

		const failure = await captureFailure(
			getMigrations({
				database: db,
				plugins: [
					{
						id: "directory",
						schema: {
							directoryUser: {
								fields: {
									externalId: { type: "string" },
									connectionIssuer: { type: "string", required: true },
								},
							},
						},
					},
				],
			}),
		);

		expect(failure).toBeInstanceOf(BetterAuthError);
		expect(failure).toBeInstanceOf(UnsafeMigrationError);
		expect(String(failure)).toContain(
			'Cannot add required column "connectionIssuer" to populated table "directoryUser"',
		);
		expect(String(failure)).toContain("MySQL");
		expect(String(failure)).toContain("empty string");
	});

	it("refuses to add a required additional field to a populated account table", async () => {
		const failure = await captureFailure(
			getMigrations({ database: createAccountDb({}), ...accountPlanField }),
		);

		expect(failure).toBeInstanceOf(BetterAuthError);
		expect(String(failure)).toContain(
			'Cannot add required column "plan" to populated table "account"',
		);
	});

	it("reports the physical column name of a renamed required field", async () => {
		const failure = await captureFailure(
			getMigrations({
				database: createAccountDb({}),
				account: {
					additionalFields: {
						plan: { type: "string", required: true, fieldName: "account_plan" },
					},
				},
			}),
		);

		expect(String(failure)).toContain(
			'Cannot add required column "account_plan" to populated table "account"',
		);
	});

	it("plans a required column without a default when the table is empty", async () => {
		const { compileMigrations, toBeAdded } = await getMigrations({
			database: createAccountDb({ seeded: false }),
			...accountPlanField,
		});

		expect(toBeAdded.find((t) => t.table === "account")?.fields).toHaveProperty(
			"plan",
		);
		expect((await compileMigrations()).toLowerCase()).toContain(
			'add column "plan" text not null',
		);
	});

	it("still adds a required column with a static default to a populated table", async () => {
		const db = new DatabaseSync(":memory:");
		db.exec(
			`CREATE TABLE "directoryUser" (
				"id" text primary key not null,
				"externalId" text not null
			)`,
		);
		db.exec(
			`INSERT INTO "directoryUser" ("id", "externalId") VALUES ('du1', 'employee-1')`,
		);

		const { compileMigrations, runMigrations } = await getMigrations({
			database: db,
			plugins: [
				{
					id: "directory",
					schema: {
						directoryUser: {
							fields: {
								externalId: { type: "string" },
								connectionIssuer: {
									type: "string",
									required: true,
									defaultValue: "local:directory",
								},
							},
						},
					},
				},
			],
		});

		expect((await compileMigrations()).toLowerCase()).toContain(
			`add column "connectionissuer" text default 'local:directory' not null`,
		);

		await runMigrations();

		const row = db
			.prepare(`SELECT "connectionIssuer" FROM "directoryUser"`)
			.get() as { connectionIssuer: string };
		expect(row.connectionIssuer).toBe("local:directory");
	});
});

describe("get-migration: nullable columns for required fields", () => {
	it("warns and proceeds when a required field's live column is nullable", async () => {
		const db = addNullableTierColumn(createAccountDb({}));
		const warnings: string[] = [];

		const { runMigrations, toBeCreated } = await getMigrations({
			database: db,
			...tierField,
			logger: warnLogger(warnings),
			plugins: [
				{
					id: "directory",
					schema: {
						directoryUser: {
							fields: { externalId: { type: "string", required: true } },
						},
					},
				},
			],
		});

		expect(
			warnings.some((warning) =>
				warning.includes('Column "tier" on table "user"'),
			),
		).toBe(true);
		expect(toBeCreated.map((table) => table.table)).toContain("directoryUser");

		await runMigrations();

		expect(
			db
				.prepare(
					`SELECT "name" FROM sqlite_master WHERE "name" = 'directoryUser'`,
				)
				.get(),
		).toBeDefined();
	});

	it("accepts a required field whose live column is not null", async () => {
		const { compileMigrations, toBeAdded } = await getMigrations({
			database: createAccountDb({ plan: "notNull" }),
			...accountPlanField,
		});

		expect(toBeAdded.find((t) => t.table === "account")).toBeUndefined();
		expect((await compileMigrations()).toLowerCase()).not.toContain(
			'alter table "account"',
		);
	});

	it("warns with the real field and table name for a nullable account column", async () => {
		const warnings: string[] = [];

		await getMigrations({
			database: createAccountDb({ plan: "nullable" }),
			...accountPlanField,
			logger: warnLogger(warnings),
		});

		expect(
			warnings.some((warning) =>
				warning.includes('Column "plan" on table "account"'),
			),
		).toBe(true);
	});

	it("warns about both nullable drift and a type mismatch on the same column", async () => {
		const db = new DatabaseSync(":memory:");
		db.exec(
			`CREATE TABLE "directoryUser" (
				"id" text primary key not null,
				"seatCount" text
			)`,
		);
		db.exec(`INSERT INTO "directoryUser" ("id") VALUES ('du1')`);
		const warnings: string[] = [];

		await getMigrations({
			database: db,
			logger: warnLogger(warnings),
			plugins: [
				{
					id: "directory",
					schema: {
						directoryUser: {
							fields: { seatCount: { type: "number", required: true } },
						},
					},
				},
			],
		});

		expect(
			warnings.some((warning) =>
				warning.includes('Column "seatCount" on table "directoryUser"'),
			),
		).toBe(true);
		expect(
			warnings.some((warning) =>
				warning.includes(
					"Field seatCount in table directoryUser has a different type in the database",
				),
			),
		).toBe(true);
	});
});

describe("get-migration: inspecting a migration that cannot be applied", () => {
	it("reports the unsafe column change and still compiles the statements", async () => {
		const { compileMigrations, unsafeChanges } = await getMigrations(
			{ database: createAccountDb({}), ...accountPlanField },
			{ throwOnUnsafe: false },
		);

		expect(unsafeChanges).toHaveLength(1);
		expect(unsafeChanges[0]).toContain(
			'Cannot add required column "plan" to populated table "account"',
		);
		expect((await compileMigrations()).toLowerCase()).toContain(
			'alter table "account" add column "plan" text not null',
		);
	});

	it("keeps the empty-string detail out of a non-text column's message", async () => {
		const db = new DatabaseSync(":memory:");
		db.exec(
			`CREATE TABLE "directoryUser" ("id" text primary key not null, "externalId" text not null)`,
		);
		db.exec(
			`INSERT INTO "directoryUser" ("id", "externalId") VALUES ('du1', 'employee-1')`,
		);

		const { unsafeChanges } = await getMigrations(
			{
				database: db,
				plugins: [
					{
						id: "directory",
						schema: {
							directoryUser: {
								fields: {
									externalId: { type: "string" },
									seatCount: { type: "number", required: true },
								},
							},
						},
					},
				],
			},
			{ throwOnUnsafe: false },
		);

		expect(unsafeChanges[0]).toContain(
			'Cannot add required column "seatCount" to populated table "directoryUser"',
		);
		expect(unsafeChanges[0]).toContain("implicit default for the column type");
		expect(unsafeChanges[0]).not.toContain("empty string");
	});
});

describe("get-migration: schema problems the migration cannot fix", () => {
	it("reports a required column Better Auth never writes", async () => {
		const plan = await getMigrations({
			database: createAccountDb({ plan: "notNull" }),
		});
		expect(plan.schemaProblems).toHaveLength(1);
		expect(plan.schemaProblems[0]).toContain(
			'Column "plan" on table "account" is required but Better Auth never writes it',
		);
		expect(plan.toBeAdded).toEqual([]);
	});

	it("reports nothing for a nullable or a configured extra column", async () => {
		const nullable = await getMigrations({
			database: createAccountDb({ plan: "nullable" }),
		});
		expect(nullable.schemaProblems).toEqual([]);

		const configured = await getMigrations({
			database: createAccountDb({ plan: "notNull" }),
			...accountPlanField,
		});
		expect(configured.schemaProblems).toEqual([]);
	});
});

function createPostgresDialect(tables: TableMetadata[] = []) {
	const executed: string[] = [];
	const connection: DatabaseConnection = {
		async executeQuery(compiledQuery) {
			executed.push(compiledQuery.sql);
			return { rows: [] };
		},
		async *streamQuery() {
			throw new Error("The migration plan must not stream queries");
		},
	};
	const dialect: Dialect = {
		createAdapter: () => new PostgresAdapter(),
		createDriver: () => ({
			async init() {},
			async acquireConnection() {
				return connection;
			},
			async beginTransaction() {},
			async commitTransaction() {},
			async rollbackTransaction() {},
			async releaseConnection() {},
			async destroy() {},
		}),
		createIntrospector: () => ({
			async getSchemas() {
				return [];
			},
			async getTables() {
				return tables;
			},
			async getMetadata() {
				return { tables };
			},
		}),
		createQueryCompiler: () => new PostgresQueryCompiler(),
	};
	return { dialect, executed };
}

describe("get-migration: configured PostgreSQL schema", () => {
	it("qualifies every planned statement with the configured schema", async () => {
		const { dialect } = createPostgresDialect();
		const config: BetterAuthOptions = {
			database: { dialect, schemaName: "auth", type: "postgres" },
		};

		const { compileMigrations } = await getMigrations(config);
		const migration = await compileMigrations();

		expect(migration).toContain('create schema if not exists "auth"');
		expect(migration).toContain('create table "auth"."user"');
		expect(migration).toContain('create table "auth"."session"');
		expect(migration).toContain('references "auth"."user" ("id")');
		expect(migration).toContain(
			'create index "session_userId_idx" on "auth"."session"',
		);
		expect(migration).not.toContain('create table "user"');
	});

	it("creates the schema before the tables that live in it", async () => {
		const { dialect, executed } = createPostgresDialect();
		const config: BetterAuthOptions = {
			database: { dialect, schemaName: "auth", type: "postgres" },
		};

		const { runMigrations } = await getMigrations(config);
		await runMigrations();

		const createSchema = executed.findIndex((statement) =>
			statement.startsWith('create schema if not exists "auth"'),
		);
		const createUser = executed.findIndex((statement) =>
			statement.startsWith('create table "auth"."user"'),
		);
		expect(createSchema).toBeGreaterThanOrEqual(0);
		expect(createSchema).toBeLessThan(createUser);
	});

	it("leaves the plan unqualified when no schema is configured", async () => {
		const { dialect } = createPostgresDialect();
		const config: BetterAuthOptions = {
			database: { dialect, type: "postgres" },
		};

		const { compileMigrations } = await getMigrations(config);
		const migration = await compileMigrations();

		expect(migration).not.toContain("create schema");
		expect(migration).toContain('create table "user"');
		expect(migration).toContain('references "user" ("id")');
	});

	it("ignores tables from other schemas", async () => {
		const { dialect } = createPostgresDialect([
			{
				columns: [],
				isView: false,
				name: "user",
				schema: "public",
			},
		]);
		const config: BetterAuthOptions = {
			database: { dialect, schemaName: "auth", type: "postgres" },
		};

		const { toBeCreated } = await getMigrations(config);

		expect(toBeCreated.map(({ table }) => table)).toContain("user");
	});
});

/**
 * @see https://learn.microsoft.com/en-us/sql/t-sql/language-elements/comparison-operators-transact-sql
 */
it("creates mssql enum columns as varchar instead of text", async () => {
	const dialect: Dialect = {
		createAdapter: () => new MssqlAdapter(),
		createDriver: () => new DummyDriver(),
		createIntrospector: () => ({
			async getSchemas() {
				return [];
			},
			async getTables() {
				return [];
			},
			async getMetadata() {
				return { tables: [] };
			},
		}),
		createQueryCompiler: () => new MssqlQueryCompiler(),
	};
	const { compileMigrations } = await getMigrations({
		database: { dialect, type: "mssql" },
		user: {
			additionalFields: {
				plan: { type: ["free", "pro"], required: false },
			},
		},
	});

	expect(await compileMigrations()).toContain('"plan" varchar(8000)');
});

/**
 * @see https://github.com/better-auth/better-auth/issues/8111
 */
describe("get-migration: foreign key model identity", () => {
	it("references the user table when its name matches another model key", async () => {
		const database = new DatabaseSync(":memory:");
		const config: BetterAuthOptions = {
			database,
			user: { modelName: "account" },
			account: { modelName: "identity" },
		};

		const { runMigrations } = await getMigrations(config);
		await runMigrations();

		const sessionForeignKeys = database
			.prepare('PRAGMA foreign_key_list("session")')
			.all();
		const identityForeignKeys = database
			.prepare('PRAGMA foreign_key_list("identity")')
			.all();
		expect(sessionForeignKeys).toContainEqual(
			expect.objectContaining({ table: "account", from: "userId", to: "id" }),
		);
		expect(identityForeignKeys).toContainEqual(
			expect.objectContaining({ table: "account", from: "userId", to: "id" }),
		);
	});

	it("references the user table when adding a column", async () => {
		const database = new DatabaseSync(":memory:");
		const config: BetterAuthOptions = {
			database,
			user: { modelName: "account" },
			account: { modelName: "identity" },
		};
		await (await getMigrations(config)).runMigrations();

		const { compileMigrations } = await getMigrations({
			...config,
			account: {
				modelName: "identity",
				additionalFields: {
					inviterId: {
						type: "string",
						required: false,
						references: { model: "user", field: "id" },
					},
				},
			},
		});

		expect(await compileMigrations()).toContain(
			'alter table "identity" add column "inviterId" text references "account" ("id")',
		);
	});

	it("retains the reference key after reading the public schema", async () => {
		const config: BetterAuthOptions = {
			database: new DatabaseSync(":memory:"),
			user: {
				modelName: "account",
				fields: { email: "email_address" },
			},
			account: { modelName: "identity" },
			plugins: [
				{
					id: "audit",
					schema: {
						audit: {
							fields: {
								userEmail: {
									type: "string",
									references: { model: "user", field: "email" },
								},
							},
						},
					},
				},
			],
		};

		expect(getSchema(config).audit?.fields.userEmail?.references).toMatchObject(
			{
				model: "account",
				field: "email",
			},
		);
		const { compileMigrations } = await getMigrations(config);

		expect(await compileMigrations()).toContain(
			'"userEmail" text not null references "account" ("email_address")',
		);
	});

	it("keeps the referenced key when two models share a table", async () => {
		const config: BetterAuthOptions = {
			database: new DatabaseSync(":memory:"),
			plugins: [
				{
					id: "shared-table",
					schema: {
						first: {
							modelName: "shared",
							fields: { name: { type: "string" } },
						},
						second: {
							modelName: "shared",
							fields: {
								code: { type: "string", fieldName: "shared_code" },
							},
						},
						audit: {
							fields: {
								sharedCode: {
									type: "string",
									references: { model: "second", field: "code" },
								},
							},
						},
					},
				},
			],
		};

		const { compileMigrations } = await getMigrations(config);
		expect(await compileMigrations()).toContain(
			'"sharedCode" text not null references "shared" ("shared_code")',
		);
	});
});

it("preserves external table references in generated migrations", async () => {
	const config: BetterAuthOptions = {
		database: new DatabaseSync(":memory:"),
		plugins: [
			{
				id: "audit",
				schema: {
					audit: {
						fields: {
							externalUserId: {
								type: "string",
								references: { model: "external_user", field: "id" },
							},
						},
					},
				},
			},
		],
	};

	const { compileMigrations } = await getMigrations(config);
	expect(await compileMigrations()).toContain(
		'"externalUserId" text not null references "external_user" ("id")',
	);
});
