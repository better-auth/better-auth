import type { GenericEndpointContext } from "@better-auth/core";
import { decodeProtectedHeader } from "jose";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getTestInstance } from "../../test-utils/test-instance";
import { jwt } from ".";
import { signJWT } from "./sign";
import type { Jwk, JwtOptions } from "./types";
import { createJwk } from "./utils";

describe("jwt rotation", async () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	it("should rotate keys when expired", async () => {
		vi.useFakeTimers();
		const storage: Jwk[] = [];
		const { auth } = await getTestInstance({
			plugins: [
				jwt({
					jwks: {
						rotationInterval: 1, // 1 second
					},
					adapter: {
						getJwks: async () => storage,
						createJwk: async (data) => {
							const key = {
								...data,
								id: crypto.randomUUID(),
							};
							storage.push(key);
							return key;
						},
					},
				}),
			],
		});

		// First key creation
		await auth.api.signJWT({
			body: { payload: { sub: "user1" } },
		});
		expect(storage.length).toBe(1);
		const firstKey = storage[0];

		// Advance time past rotation interval
		vi.advanceTimersByTime(1100);

		// Second key creation (should rotate)
		await auth.api.signJWT({
			body: { payload: { sub: "user1" } },
		});
		expect(storage.length).toBe(2);
		const secondKey = storage[1];
		expect(secondKey!.id).not.toBe(firstKey!.id);

		vi.useRealTimers();
	});

	it("should return keys within grace period", async () => {
		vi.useFakeTimers();
		const storage: Jwk[] = [];
		const rotationInterval = 1; // 1 second
		const gracePeriod = 1; // 1 second

		const { auth } = await getTestInstance({
			plugins: [
				jwt({
					jwks: {
						rotationInterval,
						gracePeriod,
					},
					adapter: {
						getJwks: async () => storage,
						createJwk: async (data) => {
							const key = {
								...data,
								id: crypto.randomUUID(),
							};
							storage.push(key);
							return key;
						},
					},
				}),
			],
		});

		// Create first key
		await auth.api.signJWT({ body: { payload: { sub: "user1" } } });

		// Advance time past rotation interval but within grace period
		vi.advanceTimersByTime(1100);

		// Trigger rotation by signing
		await auth.api.signJWT({ body: { payload: { sub: "user1" } } });
		expect(storage.length).toBe(2);

		// Check JWKS endpoint
		const jwks = await auth.api.getJwks();
		expect(jwks.keys.length).toBe(2); // Both keys should be present

		// Advance time past grace period
		vi.advanceTimersByTime(1000);

		const jwksAfterGrace = await auth.api.getJwks();
		expect(jwksAfterGrace.keys.length).toBe(1); // First key should be gone
		expect(jwksAfterGrace.keys[0]?.kid).toBe(storage[1]!.id);

		vi.useRealTimers();
	});
});

/**
 * @see https://better-auth.com/docs/plugins/jwt#key-rotation
 */
describe("jwt rotation - keys created before rotationInterval", () => {
	const HOUR = 60 * 60 * 1000;
	const DAY = 24 * HOUR;

	async function mintTemplateKey(
		endpointCtx: GenericEndpointContext,
		options?: JwtOptions,
	) {
		const minted = await createJwk(endpointCtx, options);
		await endpointCtx.context.adapter.delete({
			model: "jwks",
			where: [{ field: "id", value: minted.id }],
		});
		return minted;
	}

	it("retires a due legacy key, mints a replacement, publishes both, and keeps verifying old tokens", async () => {
		const jwtOptions = {
			jwks: {
				rotationInterval: 24 * 60 * 60,
				gracePeriod: 60 * 60,
			},
		} satisfies JwtOptions;
		const { auth } = await getTestInstance({
			plugins: [jwt(jwtOptions)],
		});
		const ctx = await auth.$context;
		const endpointCtx = { context: ctx } as GenericEndpointContext;
		const template = await mintTemplateKey(endpointCtx);

		const now = Date.now();
		const legacyKey = await ctx.adapter.create<Omit<Jwk, "id">, Jwk>({
			model: "jwks",
			data: {
				publicKey: template.publicKey,
				privateKey: template.privateKey,
				alg: template.alg,
				crv: template.crv,
				createdAt: new Date(now - 2 * DAY),
			},
		});

		const oldToken = await signJWT(endpointCtx, {
			options: jwtOptions,
			payload: { sub: "user-before-rotation" },
			signingKeyId: legacyKey.id,
		});
		expect(decodeProtectedHeader(oldToken).kid).toBe(legacyKey.id);

		const beforeSign = Date.now();
		const { token } = await auth.api.signJWT({
			body: { payload: { sub: "user-after-rotation" } },
		});
		const afterSign = Date.now();

		const newKid = decodeProtectedHeader(token).kid;
		expect(newKid).toBeDefined();
		expect(newKid).not.toBe(legacyKey.id);
		expect(await ctx.adapter.count({ model: "jwks" })).toBe(2);

		const retiredRow = await ctx.adapter.findOne<Jwk>({
			model: "jwks",
			where: [{ field: "id", value: legacyKey.id }],
		});
		expect(retiredRow?.expiresAt).toBeInstanceOf(Date);
		expect(retiredRow!.expiresAt!.getTime()).toBeGreaterThanOrEqual(beforeSign);
		expect(retiredRow!.expiresAt!.getTime()).toBeLessThanOrEqual(afterSign);

		const jwks = await auth.api.getJwks();
		expect(new Set(jwks.keys.map((k) => k.kid))).toEqual(
			new Set([legacyKey.id, newKid]),
		);

		await expect(
			auth.api.verifyJWT({ body: { token: oldToken } }),
		).resolves.toMatchObject({ payload: { sub: "user-before-rotation" } });
		await expect(
			auth.api.verifyJWT({ body: { token } }),
		).resolves.toMatchObject({ payload: { sub: "user-after-rotation" } });
	});

	it("reuses a legacy key younger than rotationInterval without setting expiresAt", async () => {
		const { auth } = await getTestInstance({
			plugins: [
				jwt({
					jwks: {
						rotationInterval: 24 * 60 * 60,
						gracePeriod: 60 * 60,
					},
				}),
			],
		});
		const ctx = await auth.$context;
		const endpointCtx = { context: ctx } as GenericEndpointContext;
		const template = await mintTemplateKey(endpointCtx);

		const legacyKey = await ctx.adapter.create<Omit<Jwk, "id">, Jwk>({
			model: "jwks",
			data: {
				publicKey: template.publicKey,
				privateKey: template.privateKey,
				alg: template.alg,
				crv: template.crv,
				createdAt: new Date(Date.now() - 12 * HOUR),
			},
		});

		const { token } = await auth.api.signJWT({
			body: { payload: { sub: "user1" } },
		});
		expect(decodeProtectedHeader(token).kid).toBe(legacyKey.id);
		expect(await ctx.adapter.count({ model: "jwks" })).toBe(1);

		const stored = await ctx.adapter.findOne<Jwk>({
			model: "jwks",
			where: [{ field: "id", value: legacyKey.id }],
		});
		expect(stored?.expiresAt ?? null).toBeNull();
	});

	it("leaves a due legacy key unchanged when a custom JWKS adapter is configured", async () => {
		const storage: Jwk[] = [];
		const { auth } = await getTestInstance({
			plugins: [
				jwt({
					jwks: {
						rotationInterval: 60 * 60,
						gracePeriod: 60 * 60,
					},
					adapter: {
						getJwks: async () => storage,
						createJwk: async (data) => {
							const key: Jwk = {
								...data,
								id: crypto.randomUUID(),
							};
							storage.push(key);
							return key;
						},
					},
				}),
			],
		});

		await auth.api.signJWT({ body: { payload: { sub: "seed" } } });
		expect(storage).toHaveLength(1);
		const seeded = storage[0]!;
		storage[0] = {
			id: seeded.id,
			publicKey: seeded.publicKey,
			privateKey: seeded.privateKey,
			alg: seeded.alg,
			crv: seeded.crv,
			createdAt: new Date(Date.now() - 2 * HOUR),
		};

		const { token } = await auth.api.signJWT({
			body: { payload: { sub: "user1" } },
		});
		expect(decodeProtectedHeader(token).kid).toBe(seeded.id);
		expect(storage).toHaveLength(1);
		expect(storage[0]!.expiresAt).toBeUndefined();
	});

	it("retires a due legacy key for a keyPairConfigs algorithm and mints a replacement of that algorithm", async () => {
		const jwtOptions = {
			jwks: {
				keyPairConfig: { alg: "EdDSA" },
				keyPairConfigs: [{ alg: "ES256" }],
				rotationInterval: 24 * 60 * 60,
				gracePeriod: 60 * 60,
			},
		} satisfies JwtOptions;
		const { auth } = await getTestInstance({
			plugins: [jwt(jwtOptions)],
		});
		const ctx = await auth.$context;
		const endpointCtx = { context: ctx } as GenericEndpointContext;
		const template = await mintTemplateKey(endpointCtx, {
			jwks: { keyPairConfig: { alg: "ES256" } },
		});

		const legacyEs256 = await ctx.adapter.create<Omit<Jwk, "id">, Jwk>({
			model: "jwks",
			data: {
				publicKey: template.publicKey,
				privateKey: template.privateKey,
				alg: "ES256",
				crv: template.crv,
				createdAt: new Date(Date.now() - 2 * DAY),
			},
		});

		const beforeSign = Date.now();
		const token = await signJWT(endpointCtx, {
			options: jwtOptions,
			payload: { sub: "user1" },
			signingAlgorithm: "ES256",
		});
		const afterSign = Date.now();

		const header = decodeProtectedHeader(token);
		expect(header.alg).toBe("ES256");
		expect(header.kid).toBeDefined();
		expect(header.kid).not.toBe(legacyEs256.id);
		expect(await ctx.adapter.count({ model: "jwks" })).toBe(2);

		const retiredRow = await ctx.adapter.findOne<Jwk>({
			model: "jwks",
			where: [{ field: "id", value: legacyEs256.id }],
		});
		expect(retiredRow?.expiresAt).toBeInstanceOf(Date);
		expect(retiredRow!.expiresAt!.getTime()).toBeGreaterThanOrEqual(beforeSign);
		expect(retiredRow!.expiresAt!.getTime()).toBeLessThanOrEqual(afterSign);

		const replacementRow = await ctx.adapter.findOne<Jwk>({
			model: "jwks",
			where: [{ field: "id", value: header.kid! }],
		});
		expect(replacementRow?.alg).toBe("ES256");
		expect(replacementRow?.expiresAt).toBeInstanceOf(Date);
		expect(replacementRow!.expiresAt!.getTime()).toBeGreaterThan(afterSign);
	});

	it("keeps signing with a due provisioned key for an algorithm the plugin cannot mint", async () => {
		const jwtOptions = {
			jwks: {
				keyPairConfig: { alg: "EdDSA" },
				rotationInterval: 24 * 60 * 60,
				gracePeriod: 60 * 60,
			},
		} satisfies JwtOptions;
		const { auth } = await getTestInstance({
			plugins: [jwt(jwtOptions)],
		});
		const ctx = await auth.$context;
		const endpointCtx = { context: ctx } as GenericEndpointContext;
		const template = await mintTemplateKey(endpointCtx, {
			jwks: { keyPairConfig: { alg: "ES256" } },
		});
		const provisionedEs256 = await ctx.adapter.create<Omit<Jwk, "id">, Jwk>({
			model: "jwks",
			data: {
				publicKey: template.publicKey,
				privateKey: template.privateKey,
				alg: "ES256",
				crv: template.crv,
				createdAt: new Date(Date.now() - 2 * DAY),
			},
		});

		const sign = () =>
			signJWT(endpointCtx, {
				options: jwtOptions,
				payload: { sub: "user1" },
				signingAlgorithm: "ES256",
			});

		expect(decodeProtectedHeader(await sign()).kid).toBe(provisionedEs256.id);
		expect(decodeProtectedHeader(await sign()).kid).toBe(provisionedEs256.id);
		const row = await ctx.adapter.findOne<Jwk>({
			model: "jwks",
			where: [{ field: "id", value: provisionedEs256.id }],
		});
		expect(row?.expiresAt ?? null).toBeNull();
	});

	it("signs with a due legacy key without retiring it when signingKeyId is pinned", async () => {
		const jwtOptions = {
			jwks: {
				rotationInterval: 24 * 60 * 60,
				gracePeriod: 60 * 60,
			},
		} satisfies JwtOptions;
		const { auth } = await getTestInstance({
			plugins: [jwt(jwtOptions)],
		});
		const ctx = await auth.$context;
		const endpointCtx = { context: ctx } as GenericEndpointContext;
		const template = await mintTemplateKey(endpointCtx);

		const legacyKey = await ctx.adapter.create<Omit<Jwk, "id">, Jwk>({
			model: "jwks",
			data: {
				publicKey: template.publicKey,
				privateKey: template.privateKey,
				alg: template.alg,
				crv: template.crv,
				createdAt: new Date(Date.now() - 2 * DAY),
			},
		});

		const token = await signJWT(endpointCtx, {
			options: jwtOptions,
			payload: { sub: "user1" },
			signingKeyId: legacyKey.id,
		});
		expect(decodeProtectedHeader(token).kid).toBe(legacyKey.id);
		expect(await ctx.adapter.count({ model: "jwks" })).toBe(1);

		const stored = await ctx.adapter.findOne<Jwk>({
			model: "jwks",
			where: [{ field: "id", value: legacyKey.id }],
		});
		expect(stored?.expiresAt ?? null).toBeNull();
	});
});
