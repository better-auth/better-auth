import type { GenericEndpointContext } from "@better-auth/core";
import { createJwk, jwt, signJWT } from "better-auth/plugins/jwt";
import { getTestInstance } from "better-auth/test";
import { createLocalJWKSet, decodeProtectedHeader, jwtVerify } from "jose";
import { afterEach, describe, expect, it, vi } from "vitest";
import { oauthProvider } from "./oauth";

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

async function createLegacyKey(
	ctx: GenericEndpointContext,
	alg: "RS256" | "EdDSA",
) {
	const key = await createJwk(ctx, { jwks: { keyPairConfig: { alg } } });
	await ctx.context.adapter.update({
		model: "jwks",
		where: [{ field: "id", value: key.id }],
		update: { createdAt: new Date(Date.now() - 2 * DAY) },
	});
	return key;
}

/**
 * @see https://openid.net/specs/openid-connect-core-1_0.html#RotateSigKeys
 */
describe("jwt rotation preserves oauthResource.signingKeyId pinned legacy keys", () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	it.each([true, false])(
		"checks stored pins with a provider that predates pin registration (pinned: %s)",
		async (pinned) => {
			const resource = "https://api.example.com";
			const provider = oauthProvider({
				loginPage: "/login",
				consentPage: "/consent",
				resources: [resource],
			});
			// Older providers expose the same schema without a registered pin check.
			const { auth } = await getTestInstance({
				plugins: [jwt({ jwks: { rotationInterval: 3600 } }), { ...provider }],
			});
			const context = await auth.$context;
			const key = await createLegacyKey(
				{ context } as GenericEndpointContext,
				"EdDSA",
			);
			if (pinned) {
				await context.adapter.update({
					model: "oauthResource",
					where: [{ field: "identifier", value: resource }],
					update: { signingKeyId: key.id },
				});
			}
			const { token } = await auth.api.signJWT({
				body: { payload: { sub: "member" } },
			});
			expect(decodeProtectedHeader(token).kid).not.toBe(key.id);
			const previous = await context.adapter.findOne<{ expiresAt?: Date }>({
				model: "jwks",
				where: [{ field: "id", value: key.id }],
			});
			expect(previous).not.toBeNull();
			expect(previous?.expiresAt == null).toBe(pinned);
		},
	);

	it("keeps a due legacy key pinned by oauthResource.signingKeyId unretired while unpinned and signingAlgorithm callers rotate", async () => {
		const jwtOptions = {
			jwks: {
				keyPairConfig: { alg: "RS256" as const },
				rotationInterval: 60 * 60, // 1 hour
				gracePeriod: 30 * 60, // 30 minutes
			},
		};
		const pinnedResourceId = "https://api.example.com/pinned";
		const unpinnedResourceId = "https://api.example.com/unpinned";

		const { auth } = await getTestInstance({
			plugins: [
				jwt(jwtOptions),
				oauthProvider({
					loginPage: "/login",
					consentPage: "/consent",
					resources: [
						{ identifier: pinnedResourceId },
						{ identifier: unpinnedResourceId },
					],
				}),
			],
		});
		const ctx = await auth.$context;
		const endpointCtx = { context: ctx } as GenericEndpointContext;

		const legacyKey = await createLegacyKey(endpointCtx, "RS256");

		await ctx.adapter.update({
			model: "oauthResource",
			where: [{ field: "identifier", value: pinnedResourceId }],
			update: { signingKeyId: legacyKey.id },
		});

		const pinnedBefore = await signJWT(endpointCtx, {
			options: jwtOptions,
			payload: { sub: "user-1", aud: pinnedResourceId },
			signingKeyId: legacyKey.id,
		});
		expect(decodeProtectedHeader(pinnedBefore).kid).toBe(legacyKey.id);

		const { token: unpinnedToken } = await auth.api.signJWT({
			body: { payload: { sub: "user-1", aud: unpinnedResourceId } },
		});
		const rotatedKid = decodeProtectedHeader(unpinnedToken).kid;
		expect(rotatedKid).toBeDefined();
		expect(rotatedKid).not.toBe(legacyKey.id);

		const algPinnedToken = await signJWT(endpointCtx, {
			options: jwtOptions,
			payload: { sub: "user-1", aud: unpinnedResourceId },
			signingAlgorithm: "RS256",
		});
		expect(decodeProtectedHeader(algPinnedToken).kid).toBe(rotatedKid);

		const storedLegacy = await ctx.adapter.findOne<{
			id: string;
			expiresAt?: Date | null;
		}>({
			model: "jwks",
			where: [{ field: "id", value: legacyKey.id }],
		});
		expect(storedLegacy).not.toBeNull();
		expect(storedLegacy!.expiresAt ?? null).toBeNull();
		expect(await ctx.adapter.count({ model: "jwks" })).toBe(2);

		const pinnedAfter = await signJWT(endpointCtx, {
			options: jwtOptions,
			payload: { sub: "user-2", aud: pinnedResourceId },
			signingKeyId: legacyKey.id,
		});
		expect(decodeProtectedHeader(pinnedAfter).kid).toBe(legacyKey.id);

		const jwks = await auth.api.getJwks();
		const jwkSet = createLocalJWKSet(jwks);
		await expect(jwtVerify(pinnedAfter, jwkSet)).resolves.toMatchObject({
			payload: { sub: "user-2", aud: pinnedResourceId },
		});
		await expect(jwtVerify(unpinnedToken, jwkSet)).resolves.toMatchObject({
			payload: { sub: "user-1", aud: unpinnedResourceId },
		});
	});

	it("preserves a resource pin committed during key replacement", async () => {
		const resource = "https://api.example.com/pinned";
		const { auth } = await getTestInstance({
			plugins: [
				jwt({ jwks: { rotationInterval: 3600 } }),
				oauthProvider({
					loginPage: "/login",
					consentPage: "/consent",
					resources: [resource],
				}),
			],
		});
		const ctx = await auth.$context;
		const key = await createLegacyKey(
			{ context: ctx } as GenericEndpointContext,
			"EdDSA",
		);
		const findOne = ctx.adapter.findOne.bind(ctx.adapter);
		let pinned = false;
		const spy = vi
			.spyOn(ctx.adapter, "findOne")
			.mockImplementation(async (params) => {
				const row = await findOne(params);
				if (params.model === "oauthResource" && !pinned) {
					pinned = true;
					await ctx.adapter.update({
						model: "oauthResource",
						where: [{ field: "identifier", value: resource }],
						update: { signingKeyId: key.id },
					});
				}
				return row;
			});
		try {
			const { token } = await auth.api.signJWT({
				body: { payload: { sub: "unpinned" } },
			});
			expect(decodeProtectedHeader(token).kid).not.toBe(key.id);
			expect(pinned).toBe(true);
			const stored = await ctx.adapter.findOne<{ expiresAt?: Date | null }>({
				model: "jwks",
				where: [{ field: "id", value: key.id }],
			});
			expect(stored).not.toBeNull();
			expect(stored!.expiresAt ?? null).toBeNull();
		} finally {
			spy.mockRestore();
		}
	});

	it("preserves a due legacy key when the installed OAuth provider cannot report pins", async () => {
		const { auth } = await getTestInstance({
			plugins: [
				jwt({ jwks: { rotationInterval: 3600 } }),
				{ id: "oauth-provider" },
			],
		});
		const ctx = await auth.$context;
		const key = await createLegacyKey(
			{ context: ctx } as GenericEndpointContext,
			"EdDSA",
		);
		const { token } = await auth.api.signJWT({
			body: { payload: { sub: "unpinned" } },
		});
		expect(decodeProtectedHeader(token).kid).not.toBe(key.id);
		const stored = await ctx.adapter.findOne<{ expiresAt?: Date | null }>({
			model: "jwks",
			where: [{ field: "id", value: key.id }],
		});
		expect(stored).not.toBeNull();
		expect(stored!.expiresAt ?? null).toBeNull();
	});

	it.each(["registered", "wrapped"])(
		"preserves and releases a disabled resource's pin with a %s provider",
		async (kind) => {
			vi.useFakeTimers();
			vi.setSystemTime(new Date("2026-06-01T00:00:00Z"));

			const jwtOptions = {
				jwks: {
					keyPairConfig: { alg: "EdDSA" as const },
					rotationInterval: 60 * 60, // 1 hour
					gracePeriod: 30 * 60, // 30 minutes
				},
			};
			const resourceId = "https://api.example.com/toggle";

			const provider = oauthProvider({
				loginPage: "/login",
				consentPage: "/consent",
				resources: [{ identifier: resourceId, disabled: true }],
			});
			const { auth } = await getTestInstance({
				plugins: [
					jwt(jwtOptions),
					kind === "registered"
						? provider
						: {
								...Object.fromEntries(Object.entries(provider)),
								id: provider.id,
							},
				],
			});
			const ctx = await auth.$context;
			const endpointCtx = { context: ctx } as GenericEndpointContext;

			const legacyKey = await createLegacyKey(endpointCtx, "EdDSA");

			await ctx.adapter.update({
				model: "oauthResource",
				where: [{ field: "identifier", value: resourceId }],
				update: { signingKeyId: legacyKey.id, disabled: true },
			});

			// Temporarily disabled resource still protects its pinned key.
			await auth.api.signJWT({ body: { payload: { sub: "user-1" } } });
			const stillPinned = await ctx.adapter.findOne<{
				id: string;
				expiresAt?: Date | null;
			}>({
				model: "jwks",
				where: [{ field: "id", value: legacyKey.id }],
			});
			expect(stillPinned).not.toBeNull();
			expect(stillPinned!.expiresAt ?? null).toBeNull();

			// Unpin the resource and advance past the rotated key's rotationInterval.
			await ctx.adapter.update({
				model: "oauthResource",
				where: [{ field: "identifier", value: resourceId }],
				update: { signingKeyId: null },
			});
			vi.advanceTimersByTime(61 * 60 * 1000);

			await auth.api.signJWT({ body: { payload: { sub: "user-2" } } });
			const retired = await ctx.adapter.findOne<{
				id: string;
				expiresAt?: Date | null;
			}>({
				model: "jwks",
				where: [{ field: "id", value: legacyKey.id }],
			});
			expect(retired?.expiresAt).toBeInstanceOf(Date);

			// After gracePeriod elapses, the retired unpinned legacy key ages out of /jwks.
			vi.advanceTimersByTime(31 * 60 * 1000);
			const jwksAfterGrace = await auth.api.getJwks();
			expect(jwksAfterGrace.keys.map((k) => k.kid)).not.toContain(legacyKey.id);
		},
	);

	it.each(["", "000"])(
		"keeps a serial key pinned with the prefix %j",
		async (prefix) => {
			const jwtOptions = {
				jwks: {
					keyPairConfig: { alg: "EdDSA" as const },
					rotationInterval: 60 * 60,
					gracePeriod: 30 * 60,
				},
			};
			const resourceId = "https://api.example.com/serial";

			const { auth } = await getTestInstance({
				advanced: { database: { generateId: "serial" } },
				plugins: [
					jwt(jwtOptions),
					oauthProvider({
						loginPage: "/login",
						consentPage: "/consent",
						resources: [{ identifier: resourceId }],
					}),
				],
			});
			const ctx = await auth.$context;
			const endpointCtx = { context: ctx } as GenericEndpointContext;

			const legacyKey = await createLegacyKey(endpointCtx, "EdDSA");

			await ctx.adapter.update({
				model: "oauthResource",
				where: [{ field: "identifier", value: resourceId }],
				update: { signingKeyId: prefix + legacyKey.id },
			});

			const { token } = await auth.api.signJWT({
				body: { payload: { sub: "unpinned" } },
			});
			expect(decodeProtectedHeader(token).kid).not.toBe(String(legacyKey.id));

			const storedLegacy = await ctx.adapter.findOne<{
				id: string;
				expiresAt?: Date | null;
			}>({
				model: "jwks",
				where: [{ field: "id", value: legacyKey.id }],
			});
			expect(storedLegacy).not.toBeNull();
			expect(storedLegacy!.expiresAt ?? null).toBeNull();

			const pinnedToken = await signJWT(endpointCtx, {
				options: jwtOptions,
				payload: { sub: "pinned" },
				signingKeyId: prefix + legacyKey.id,
			});
			expect(decodeProtectedHeader(pinnedToken).kid).toBe(String(legacyKey.id));
		},
	);

	it("preserves a pinned legacy key with a custom oauthResource modelName", async () => {
		const jwtOptions = {
			jwks: {
				keyPairConfig: { alg: "EdDSA" as const },
				rotationInterval: 60 * 60,
				gracePeriod: 30 * 60,
			},
		};
		const resourceId = "https://api.example.com/custom-model";

		const { auth } = await getTestInstance({
			plugins: [
				jwt(jwtOptions),
				oauthProvider({
					loginPage: "/login",
					consentPage: "/consent",
					schema: {
						oauthResource: {
							modelName: "custom_oauth_resource",
						},
					},
					resources: [{ identifier: resourceId }],
				}),
			],
		});
		const ctx = await auth.$context;
		const endpointCtx = { context: ctx } as GenericEndpointContext;

		const legacyKey = await createLegacyKey(endpointCtx, "EdDSA");

		await ctx.adapter.update({
			model: "custom_oauth_resource",
			where: [{ field: "identifier", value: resourceId }],
			update: { signingKeyId: legacyKey.id },
		});

		const { token } = await auth.api.signJWT({
			body: { payload: { sub: "unpinned" } },
		});
		expect(decodeProtectedHeader(token).kid).not.toBe(legacyKey.id);

		const storedLegacy = await ctx.adapter.findOne<{
			id: string;
			expiresAt?: Date | null;
		}>({
			model: "jwks",
			where: [{ field: "id", value: legacyKey.id }],
		});
		expect(storedLegacy).not.toBeNull();
		expect(storedLegacy!.expiresAt ?? null).toBeNull();
	});

	it("falls back to configured resources when oauthResource table is missing and aborts before minting on storage errors", async () => {
		const jwtOptions = {
			jwks: {
				keyPairConfig: { alg: "EdDSA" as const },
				rotationInterval: 60 * 60,
				gracePeriod: 30 * 60,
			},
		};
		const pinnedKeyId = "pre-migration-pinned-kid";
		const { auth } = await getTestInstance({
			plugins: [
				jwt(jwtOptions),
				oauthProvider({
					loginPage: "/login",
					consentPage: "/consent",
					resources: [
						{
							identifier: "https://api.example.com/pre-migration",
							signingKeyId: pinnedKeyId,
						},
					],
				}),
			],
		});
		const ctx = await auth.$context;
		const endpointCtx = { context: ctx } as GenericEndpointContext;

		const template = await createJwk(endpointCtx, {
			jwks: { keyPairConfig: { alg: "EdDSA" } },
		});
		await ctx.adapter.delete({
			model: "jwks",
			where: [{ field: "id", value: template.id }],
		});
		await ctx.adapter.create({
			model: "jwks",
			forceAllowId: true,
			data: {
				id: pinnedKeyId,
				publicKey: template.publicKey,
				privateKey: template.privateKey,
				alg: "EdDSA",
				createdAt: new Date(Date.now() - 2 * DAY),
			},
		});

		// Simulate a transient storage outage during the pin check: must abort
		// before minting any replacement row or retiring the legacy key.
		const origFindOne = ctx.adapter.findOne.bind(ctx.adapter);
		const storageErrorSpy = vi
			.spyOn(ctx.adapter, "findOne")
			.mockImplementation(async (params) => {
				if (params.model === "oauthResource") {
					throw new Error("connection lost");
				}
				return origFindOne(params);
			});
		try {
			await expect(
				auth.api.signJWT({ body: { payload: { sub: "outage" } } }),
			).rejects.toThrow("connection lost");
			expect(await ctx.adapter.count({ model: "jwks" })).toBe(1);
		} finally {
			storageErrorSpy.mockRestore();
		}

		// Simulate missing oauthResource table: must fall back to configured
		// resources and keep `pinnedKeyId` unretired while unpinned signing rotates.
		const missingTableSpy = vi
			.spyOn(ctx.adapter, "findOne")
			.mockImplementation(async (params) => {
				if (params.model === "oauthResource") {
					throw new Error("no such table: oauthResource");
				}
				return origFindOne(params);
			});
		try {
			const { token } = await auth.api.signJWT({
				body: { payload: { sub: "fallback" } },
			});
			expect(decodeProtectedHeader(token).kid).not.toBe(pinnedKeyId);
		} finally {
			missingTableSpy.mockRestore();
		}

		const storedLegacy = await ctx.adapter.findOne<{
			id: string;
			expiresAt?: Date | null;
		}>({
			model: "jwks",
			where: [{ field: "id", value: pinnedKeyId }],
		});
		expect(storedLegacy).not.toBeNull();
		expect(storedLegacy!.expiresAt ?? null).toBeNull();
	});
});
