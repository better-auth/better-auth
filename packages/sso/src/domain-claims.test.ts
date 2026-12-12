import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { NodeSqliteDialect } from "@better-auth/kysely-adapter/node-sqlite-dialect";
import { betterAuth } from "better-auth";
import { getMigrations } from "better-auth/db/migration";
import { getTestInstance } from "better-auth/test";
import { Kysely } from "kysely";
import { expect, it, onTestFinished } from "vitest";
import { sso } from ".";

it("upgrades a populated provider table and backfills normalized aliases with custom database names", async () => {
	const database = new DatabaseSync(":memory:");
	onTestFinished(() => database.close());
	const plugin = sso({
		schema: {
			ssoProvider: {
				modelName: "tenantIdp",
				fields: { domainClaimVersion: "claimVersion" },
			},
			ssoDomainClaim: {
				modelName: "tenantClaim",
				fields: { reservationKey: "reservation", providerId: "owner" },
			},
		},
	});
	const { domainClaimVersion: _version, ...fields } =
		plugin.schema.ssoProvider.fields;
	const previous = {
		id: "sso",
		schema: { ssoProvider: { modelName: "tenantIdp", fields } },
	};
	await (
		await getMigrations({ database, plugins: [previous] })
	).runMigrations();
	database
		.prepare(
			"INSERT INTO user (id,name,email,emailVerified,createdAt,updatedAt) VALUES (?,?,?,?,?,?)",
		)
		.run("user", "A", "a@example.org", 0, 1, 1);
	database
		.prepare(
			"INSERT INTO tenantIdp (id,providerId,userId,issuer,domain) VALUES (?,?,?,?,?)",
		)
		.run(
			"record",
			"legacy",
			"user",
			"https://idp.example.org",
			" ONE.example.org , TWO.example.org ",
		);
	const auth = betterAuth({ database, plugins: [plugin] });
	await (await getMigrations(auth.options)).runMigrations();
	expect(
		database.prepare("SELECT claimVersion FROM tenantIdp").get(),
	).toMatchObject({ claimVersion: null });
	expect(await auth.api.migrateSSODomainClaims({ body: {} })).toEqual({
		migrated: 1,
		done: true,
	});
	expect(await auth.api.migrateSSODomainClaims({ body: {} })).toEqual({
		migrated: 0,
		done: true,
	});
	const rows = database
		.prepare("SELECT owner,domainKey FROM tenantClaim")
		.all();
	const expectedKeys = [
		"one.example.org , two.example.org",
		"one.example.org",
		"two.example.org",
	].map((domain) => createHash("sha256").update(domain).digest("hex"));
	expect(rows.map((row) => row.domainKey).sort()).toEqual(expectedKeys.sort());
	expect(rows.every((row) => row.owner === "record")).toBe(true);
	expect(database.prepare("SELECT domain FROM tenantIdp").get()?.domain).toBe(
		" ONE.example.org , TWO.example.org ",
	);
	expect(() =>
		database
			.prepare(
				"INSERT INTO tenantClaim (id, owner, domainKey, reservation) SELECT 'duplicate', owner, domainKey, reservation FROM tenantClaim LIMIT 1",
			)
			.run(),
	).toThrow(/UNIQUE constraint failed: tenantClaim.reservation/);
});

it("reclaims a released domain when a nontransactional update stops during cleanup", async () => {
	const sqlite = new DatabaseSync(":memory:");
	const database = {
		db: new Kysely({ dialect: new NodeSqliteDialect({ database: sqlite }) }),
		type: "sqlite" as const,
		transaction: false,
	};
	onTestFinished(() => database.db.destroy());
	const plugins = [sso()];
	await (await getMigrations({ database, plugins })).runMigrations();
	const { auth, signInWithTestUser } = await getTestInstance({
		database,
		plugins,
	});
	const { headers } = await signInWithTestUser();
	const register = (providerId: string, domain: string) =>
		auth.api.registerSSOProvider({
			headers,
			body: {
				providerId,
				domain,
				issuer: "https://idp.example.org",
				samlConfig: {
					entryPoint: "https://idp.example.org/sso",
					cert: "test-certificate",
					idpMetadata: { entityID: "https://idp.example.org" },
					spMetadata: {},
				},
			},
		});
	await register("original", "one.example.org");
	sqlite.exec(
		"CREATE TRIGGER pause_cleanup BEFORE DELETE ON ssoDomainClaim BEGIN SELECT RAISE(ABORT, 'cleanup interrupted'); END",
	);
	await expect(
		auth.api.updateSSOProvider({
			headers,
			body: { providerId: "original", domain: "two.example.org" },
		}),
	).rejects.toThrow();
	expect(
		sqlite
			.prepare("SELECT domain FROM ssoProvider WHERE providerId = 'original'")
			.get()?.domain,
	).toBe("two.example.org");
	sqlite.exec("DROP TRIGGER pause_cleanup");
	await expect(
		register("replacement", "one.example.org"),
	).resolves.toMatchObject({ providerId: "replacement" });
	await expect(register("another", "two.example.org")).rejects.toMatchObject({
		status: "CONFLICT",
	});
});
