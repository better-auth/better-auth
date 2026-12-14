import type { GenericEndpointContext } from "@better-auth/core";
import {
	getCurrentAdapter,
	runWithTransaction,
} from "@better-auth/core/context";
import { hasActiveTransaction } from "@better-auth/core/db/internal";
import { createJwk, jwt, signJWT } from "better-auth/plugins/jwt";
import { getTestInstance } from "better-auth/test";
import { decodeProtectedHeader } from "jose";
import { assert, expect, it, onTestFinished, vi } from "vitest";
import { oauthProvider } from "./oauth";

const options = { jwks: { rotationInterval: 60 } };
const pages = { loginPage: "/login", consentPage: "/consent" };

async function createDueKey(ctx: GenericEndpointContext, id?: string) {
	const db = ctx.context.adapter;
	const template = await createJwk(ctx);
	const createdAt = new Date(Date.now() - 120_000);
	if (id) {
		await db.create({
			model: "jwks",
			forceAllowId: true,
			data: { ...template, id, createdAt },
		});
		await db.delete({
			model: "jwks",
			where: [{ field: "id", value: template.id }],
		});
		return id;
	}
	await db.update({
		model: "jwks",
		where: [{ field: "id", value: template.id }],
		update: { createdAt },
	});
	return template.id;
}

async function signingKid(ctx: GenericEndpointContext, signingKeyId?: string) {
	const token = await signJWT(ctx, {
		options,
		signingKeyId,
		payload: { sub: "user" },
	});
	const { kid } = decodeProtectedHeader(token);
	assert(kid);
	return kid;
}

/**
 * @see https://openid.net/specs/openid-connect-core-1_0.html#RotateSigKeys
 */
it.each(["uppercase ObjectId", "uppercase UUID", "compact UUID"] as const)(
	"preserves a MongoDB resource pin using the %s spelling",
	async (kind) => {
		const resource = "https://api.example.com/mongo";
		const { auth } = await getTestInstance(
			{
				advanced: {
					database: {
						generateId: kind === "uppercase ObjectId" ? undefined : "uuid",
					},
				},
				plugins: [
					jwt(options),
					oauthProvider({ ...pages, resources: [resource] }),
				],
			},
			{ testWith: "mongodb", disableTestUser: true },
		);
		const ctx = { context: await auth.$context } as GenericEndpointContext;
		const db = ctx.context.adapter;
		onTestFinished(async () => {
			await db.deleteMany({ model: "jwks", where: [] });
		});
		const id = await createDueKey(
			ctx,
			kind === "uppercase ObjectId"
				? "abcdef0123456789abcdef01"
				: "abcd1234-dead-4bee-8510-7ba012345678",
		);
		const pin =
			kind === "compact UUID" ? id.replaceAll("-", "") : id.toUpperCase();
		expect(pin).not.toBe(id);
		await db.update({
			model: "oauthResource",
			where: [{ field: "identifier", value: resource }],
			update: { signingKeyId: pin },
		});
		expect(await signingKid(ctx, pin)).toBe(id);
		expect(await signingKid(ctx)).not.toBe(id);
		expect(await signingKid(ctx, pin)).toBe(id);
	},
);

/**
 * @see https://openid.net/specs/openid-connect-core-1_0.html#RotateSigKeys
 */
it("commits an unpinned signature inside a PostgreSQL transaction before the resource table is migrated", async () => {
	const id = "legacy-postgres-key";
	const { auth } = await getTestInstance(
		{
			advanced: { database: { validateSchema: false } },
			plugins: [
				jwt(options),
				oauthProvider({
					...pages,
					resources: [
						{ identifier: "https://api.example.com/pinned", signingKeyId: id },
					],
				}),
			],
		},
		{ testWith: "postgres", transaction: true, disableTestUser: true },
	);
	const ctx = { context: await auth.$context } as GenericEndpointContext;
	const db = ctx.context.adapter;
	await createDueKey(ctx, id);
	const database = ctx.context.options.database;
	assert(database && typeof database === "object" && "db" in database);
	await database.db.schema
		.alterTable("oauthResource")
		.renameTo("unmigratedResource")
		.execute();
	const kid = await runWithTransaction(db, async () => {
		expect(await hasActiveTransaction()).toBe(true);
		const signingKey = await signingKid(ctx);
		expect(await (await getCurrentAdapter(db)).count({ model: "jwks" })).toBe(
			2,
		);
		return signingKey;
	});
	expect(await signingKid(ctx, id)).toBe(id);
	expect(kid).not.toBe(id);
	expect(
		await db.findOne({ model: "jwks", where: [{ field: "id", value: kid }] }),
	).toBeTruthy();
});

/**
 * @see https://openid.net/specs/openid-connect-core-1_0.html#RotateSigKeys
 */
it("keeps a serial key pinned when an earlier nonmatching resource disappears", async () => {
	const other = "https://api.example.com/other";
	const pinned = "https://api.example.com/pinned";
	const { auth } = await getTestInstance(
		{
			advanced: { database: { generateId: "serial", defaultFindManyLimit: 1 } },
			plugins: [
				jwt(options),
				oauthProvider({ ...pages, resources: [other, pinned] }),
			],
		},
		{ disableTestUser: true },
	);
	const ctx = { context: await auth.$context } as GenericEndpointContext;
	const db = ctx.context.adapter;
	const id = await createDueKey(ctx);
	const pin = `0${id}`;
	await db.update({
		model: "oauthResource",
		where: [{ field: "identifier", value: other }],
		update: { signingKeyId: `${pin}9` },
	});
	await db.update({
		model: "oauthResource",
		where: [{ field: "identifier", value: pinned }],
		update: { signingKeyId: pin },
	});
	expect(await signingKid(ctx, pin)).toBe(String(id));
	const findMany = db.findMany.bind(db);
	let removed = false;
	const lookup = vi
		.spyOn(db, "findMany")
		.mockImplementation(
			async <T>(params: Parameters<typeof db.findMany>[0]) => {
				const rows = await findMany<T>(params);
				if (params.model === "oauthResource" && !removed) {
					expect(params.limit).toBe(1);
					expect(rows).toMatchObject([{ signingKeyId: `${pin}9` }]);
					await db.delete({
						model: "oauthResource",
						where: [{ field: "identifier", value: other }],
					});
					removed = true;
				}
				return rows;
			},
		);
	onTestFinished(() => lookup.mockRestore());
	expect(await signingKid(ctx)).not.toBe(String(id));
	expect(await signingKid(ctx, pin)).toBe(String(id));
	expect(removed).toBe(true);
});

/**
 * @see https://openid.net/specs/openid-connect-core-1_0.html#RotateSigKeys
 */
it.each(["pin", "leave unpinned", "roll back", "read error"] as const)(
	"checks pins after a signing transaction: %s",
	async (outcome) => {
		const identifier = "https://api.example.com/late-pin";
		const { auth } = await getTestInstance(
			{
				plugins: [
					jwt(options),
					oauthProvider({ ...pages, resources: [identifier] }),
				],
			},
			{ testWith: "postgres", transaction: true, disableTestUser: true },
		);
		const ctx = { context: await auth.$context } as GenericEndpointContext;
		const db = ctx.context.adapter;
		const id = await createDueKey(ctx);
		const read = db.findOne.bind(db);
		if (outcome === "read error") {
			const failingRead = vi
				.spyOn(db, "findOne")
				.mockImplementation(async (args) => {
					if (args.model === "oauthResource")
						throw new Error("resource store unavailable");
					return read(args);
				});
			onTestFinished(() => failingRead.mockRestore());
		}
		const rotation = runWithTransaction(db, async () => {
			const replacement = await signingKid(ctx);
			expect(replacement).not.toBe(id);
			if (outcome === "pin") {
				const trx = await getCurrentAdapter(db);
				await trx.update({
					model: "oauthResource",
					where: [{ field: "identifier", value: identifier }],
					update: { signingKeyId: id },
				});
			}
			if (outcome === "roll back") throw new Error("cancel rotation");
			return replacement;
		});
		if (outcome === "roll back")
			await expect(rotation).rejects.toThrow("cancel rotation");
		else {
			const replacement = await rotation;
			expect(await signingKid(ctx, replacement)).toBe(replacement);
		}
		expect(await db.count({ model: "jwks" })).toBe(
			outcome === "roll back" ? 1 : 2,
		);
		if (outcome === "leave unpinned") {
			const previous = await db.findOne<{ expiresAt?: Date | null }>({
				model: "jwks",
				where: [{ field: "id", value: id }],
			});
			expect(previous?.expiresAt).toBeInstanceOf(Date);
		} else expect(await signingKid(ctx, id)).toBe(id);
	},
);

/**
 * @see https://openid.net/specs/openid-connect-core-1_0.html#RotateSigKeys
 */
it("keeps other signers available when PostgreSQL rejects a malformed resource key ID", async () => {
	const { auth } = await getTestInstance(
		{
			advanced: { database: { generateId: "uuid" } },
			plugins: [
				jwt(options),
				oauthProvider({
					...pages,
					resources: [
						{
							identifier: "https://api.example.com/unresolved",
							signingKeyId: "not-a-uuid",
						},
					],
				}),
			],
		},
		{ testWith: "postgres", disableTestUser: true },
	);
	const ctx = { context: await auth.$context } as GenericEndpointContext;
	const old = await createDueKey(ctx);
	expect(await signingKid(ctx)).not.toBe(old);
	expect(await signingKid(ctx, old)).toBe(old);
});
