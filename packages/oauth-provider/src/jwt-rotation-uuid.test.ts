import type { GenericEndpointContext } from "@better-auth/core";
import { createJwk, jwt, signJWT } from "better-auth/plugins/jwt";
import { getTestInstance } from "better-auth/test";
import { decodeProtectedHeader } from "jose";
import { assert, expect, it } from "vitest";
import { oauthProvider } from "./oauth";

const keyId = "abcd1234-dead-4bee-8510-7ba012345678";

/**
 * @see https://openid.net/specs/openid-connect-core-1_0.html#RotateSigKeys
 */
it.each([
	["stored", keyId.toUpperCase()],
	["stored", "{aBCd-1234Dead4Bee85107Ba012345678}"],
	["configured", keyId.toUpperCase()],
])(
	"preserves a %s PostgreSQL UUID resource pin spelled %s",
	async (source, pin) => {
		const options = { jwks: { rotationInterval: 60 } };
		const resource = "https://api.example.com/pinned";
		const { auth } = await getTestInstance(
			{
				advanced: { database: { generateId: "uuid" } },
				plugins: [
					jwt(options),
					oauthProvider({
						loginPage: "/login",
						consentPage: "/consent",
						resources: [{ identifier: resource, signingKeyId: pin }],
					}),
				],
			},
			{ testWith: "postgres", disableTestUser: true },
		);
		const ctx = { context: await auth.$context } as GenericEndpointContext;
		const db = ctx.context.adapter;
		const template = await createJwk(ctx);
		await db.create({
			model: "jwks",
			forceAllowId: true,
			data: {
				...template,
				id: keyId,
				createdAt: new Date(Date.now() - 120_000),
			},
		});
		await db.delete({
			model: "jwks",
			where: [{ field: "id", value: template.id }],
		});

		if (source === "configured") {
			const database = ctx.context.options.database;
			assert(database && typeof database === "object" && "db" in database);
			await database.db.schema
				.alterTable("oauthResource")
				.renameTo("unmigratedResource")
				.execute();
		}
		const pinned = () =>
			signJWT(ctx, { options, signingKeyId: pin, payload: { sub: "user" } });
		expect(decodeProtectedHeader(await pinned()).kid).toBe(keyId);
		const token = await signJWT(ctx, {
			options,
			payload: { sub: "user" },
		});
		expect(decodeProtectedHeader(token).kid).not.toBe(keyId);
		const pinnedKey = await db.findOne({
			model: "jwks",
			where: [{ field: "id", value: keyId }],
		});
		expect(pinnedKey).toMatchObject({ expiresAt: null });
		expect(decodeProtectedHeader(await pinned()).kid).toBe(keyId);
	},
);
