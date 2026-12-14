import type { GenericEndpointContext } from "@better-auth/core";
import { runWithRequestState } from "@better-auth/core/context";
import { createLocalJWKSet, decodeProtectedHeader, jwtVerify } from "jose";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseCookies } from "../../cookies/cookie-utils";
import { getTestInstance } from "../../test-utils/test-instance";
import { jwt } from ".";
import { getJwksAdapter } from "./adapter";
import { createCookieCacheSigner } from "./cookie-cache";
import { signJWT } from "./sign";
import type { Jwk, JwtOptions } from "./types";
import { createJwk } from "./utils";

/** The documented `/jwks` cap. */
const MAX_PUBLISHED_KEYS = 1000;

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

	/**
	 * @see https://openid.net/specs/openid-connect-core-1_0.html#RotateSigKeys
	 */
	it.each(["signing", "JWKS bootstrap"])(
		"starts the full rotation interval at persistence after slow reads during %s",
		async (entryPoint) => {
			vi.useFakeTimers({ toFake: ["Date"] });
			const { auth } = await getTestInstance({
				plugins: [jwt({ jwks: { rotationInterval: 1, gracePeriod: 0 } })],
			});
			const ctx = await auth.$context;
			if (entryPoint === "signing") {
				await auth.api.signJWT({ body: { payload: { sub: "before" } } });
				vi.setSystemTime(Date.now() + 2000);
			}
			const findMany = ctx.adapter.findMany.bind(ctx.adapter);
			const slowRead = vi
				.spyOn(ctx.adapter, "findMany")
				.mockImplementation(async (args) => {
					const rows = await findMany(args);
					if (args.model === "jwks" && !rows?.length)
						vi.setSystemTime(Date.now() + 2000);
					return rows;
				});
			let kid: string | undefined;
			try {
				if (entryPoint === "signing") {
					const { token } = await auth.api.signJWT({
						body: { payload: { sub: "after" } },
					});
					kid = decodeProtectedHeader(token).kid;
				} else {
					kid = (await auth.api.getJwks()).keys[0]?.kid;
				}
			} finally {
				slowRead.mockRestore();
			}
			expect(kid).toBeDefined();
			const key = await ctx.adapter.findOne<Jwk>({
				model: "jwks",
				where: [{ field: "id", value: kid! }],
			});
			expect(key?.createdAt.getTime()).toBe(Date.now());
			expect(key?.expiresAt?.getTime()).toBe(Date.now() + 1000);
			expect(
				(await auth.api.getJwks()).keys.map((entry) => entry.kid),
			).toContain(kid);
		},
	);

	/**
	 * @see https://openid.net/specs/openid-connect-core-1_0.html#RotateSigKeys
	 */
	it.each(["database", "custom"])(
		"allows a %s key writer to await signing on another auth instance",
		async (writer) => {
			const { auth: inner } = await getTestInstance({ plugins: [jwt()] });
			let innerKid: string | undefined;
			async function signOnInner() {
				const { token } = await inner.api.signJWT({
					body: { payload: { sub: "inner" } },
				});
				innerKid = decodeProtectedHeader(token).kid;
			}
			const stored: Jwk[] = [];
			const keyring: JwtOptions["adapter"] = {
				getJwks: async () => stored,
				createJwk: async (data) => {
					await signOnInner();
					const key = { ...data, id: crypto.randomUUID() };
					stored.push(key);
					return key;
				},
			};
			const { auth: outer } = await getTestInstance({
				plugins: [jwt({ adapter: writer === "custom" ? keyring : undefined })],
			});
			if (writer === "database") {
				const { adapter } = await outer.$context;
				const create = adapter.create.bind(adapter);
				vi.spyOn(adapter, "create").mockImplementationOnce(async (args) => {
					await signOnInner();
					return create(args);
				});
			}
			const { token } = await outer.api.signJWT({
				body: { payload: { sub: "outer" } },
			});
			const outerKid = decodeProtectedHeader(token).kid;
			expect(innerKid).toBeDefined();
			expect(outerKid).not.toBe(innerKid);
			expect((await inner.api.getJwks()).keys.map((key) => key.kid)).toEqual([
				innerKid,
			]);
			expect((await outer.api.getJwks()).keys.map((key) => key.kid)).toEqual([
				outerKid,
			]);
		},
	);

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
});

describe("jwt rotation - keyring past the default findMany limit", async () => {
	const DAY = 24 * 60 * 60 * 1000;
	const { auth } = await getTestInstance({
		plugins: [
			jwt({
				jwks: {
					keyPairConfig: { alg: "RS256" },
					rotationInterval: 24 * 60 * 60,
					gracePeriod: 60 * 60,
				},
			}),
		],
	});
	const ctx = await auth.$context;

	/**
	 * Daily rotation that never prunes leaves 100 expired keys, which fill the
	 * default `findMany` page before the live key.
	 */
	async function seedKeyring() {
		await auth.api.getJwks();
		const [minted] = await ctx.adapter.findMany<Jwk>({ model: "jwks" });
		await ctx.adapter.delete({
			model: "jwks",
			where: [{ field: "id", value: minted!.id }],
		});
		const now = Date.now();
		for (let day = 101; day >= 2; day--) {
			const createdAt = new Date(now - day * DAY);
			await ctx.adapter.create({
				model: "jwks",
				data: {
					publicKey: minted!.publicKey,
					privateKey: minted!.privateKey,
					alg: minted!.alg,
					createdAt,
					expiresAt: new Date(createdAt.getTime() + DAY),
				},
			});
		}
		return ctx.adapter.create<Omit<Jwk, "id">, Jwk>({
			model: "jwks",
			data: {
				publicKey: minted!.publicKey,
				privateKey: minted!.privateKey,
				alg: minted!.alg,
				createdAt: new Date(now),
				expiresAt: new Date(now + DAY),
			},
		});
	}

	it("signs with the live key, publishes it, and verifies its tokens", async () => {
		const live = await seedKeyring();

		const { token } = await auth.api.signJWT({
			body: { payload: { sub: "user1" } },
		});
		expect(decodeProtectedHeader(token).kid).toBe(live.id);
		expect(await ctx.adapter.count({ model: "jwks" })).toBe(101);

		const jwks = await auth.api.getJwks();
		expect(jwks.keys.map((k) => k.kid)).toEqual([live.id]);

		await expect(
			auth.api.verifyJWT({ body: { token } }),
		).resolves.toMatchObject({ payload: { sub: "user1" } });
	});
});

describe("jwt rotation - findMany limit and key lookup edge cases", () => {
	const HOUR = 60 * 60 * 1000;
	const DAY = 24 * HOUR;

	async function mintTemplateKey(
		getJwks: () => Promise<unknown>,
		adapter: {
			findMany: <T>(data: { model: string }) => Promise<T[]>;
			delete: (data: {
				model: string;
				where: { field: string; value: string }[];
			}) => Promise<void>;
		},
	) {
		await getJwks();
		const [minted] = await adapter.findMany<Jwk>({ model: "jwks" });
		await adapter.delete({
			model: "jwks",
			where: [{ field: "id", value: minted!.id }],
		});
		return minted!;
	}

	it("publishes all keys in grace and signs with newest live key when defaultFindManyLimit is small", async () => {
		const { auth } = await getTestInstance({
			advanced: { database: { defaultFindManyLimit: 2 } },
			plugins: [
				jwt({
					jwks: {
						rotationInterval: 24 * 60 * 60,
						gracePeriod: 24 * 60 * 60,
					},
				}),
			],
		});
		const ctx = await auth.$context;
		const template = await mintTemplateKey(
			() => auth.api.getJwks(),
			ctx.adapter,
		);
		const now = Date.now();

		const createdIds: string[] = [];
		for (let i = 4; i >= 2; i--) {
			const row = await ctx.adapter.create<Omit<Jwk, "id">, Jwk>({
				model: "jwks",
				data: {
					publicKey: template.publicKey,
					privateKey: template.privateKey,
					alg: template.alg,
					createdAt: new Date(now - i * HOUR),
					expiresAt: new Date(now - (i - 1) * HOUR),
				},
			});
			createdIds.push(row.id);
		}
		const newestLive = await ctx.adapter.create<Omit<Jwk, "id">, Jwk>({
			model: "jwks",
			data: {
				publicKey: template.publicKey,
				privateKey: template.privateKey,
				alg: template.alg,
				createdAt: new Date(now),
				expiresAt: new Date(now + DAY),
			},
		});
		createdIds.push(newestLive.id);

		const jwks = await auth.api.getJwks();
		expect(new Set(jwks.keys.map((k) => k.kid))).toEqual(new Set(createdIds));

		const { token } = await auth.api.signJWT({
			body: { payload: { sub: "user1" } },
		});
		expect(decodeProtectedHeader(token).kid).toBe(newestLive.id);
		expect(await ctx.adapter.count({ model: "jwks" })).toBe(4);
	});

	it("reuses a never-expiring key created before 100+ newer expired keys", async () => {
		const { auth } = await getTestInstance({
			plugins: [
				jwt({
					jwks: {
						gracePeriod: 60 * 60,
					},
				}),
			],
		});
		const ctx = await auth.$context;
		const template = await mintTemplateKey(
			() => auth.api.getJwks(),
			ctx.adapter,
		);
		const now = Date.now();

		for (let i = 1; i <= 101; i++) {
			const createdAt = new Date(now - i * HOUR);
			await ctx.adapter.create({
				model: "jwks",
				data: {
					publicKey: template.publicKey,
					privateKey: template.privateKey,
					alg: template.alg,
					createdAt,
					expiresAt: new Date(createdAt.getTime() + 10 * 60 * 1000),
				},
			});
		}

		const neverExpiring = await ctx.adapter.create<Omit<Jwk, "id">, Jwk>({
			model: "jwks",
			data: {
				publicKey: template.publicKey,
				privateKey: template.privateKey,
				alg: template.alg,
				createdAt: new Date(now - 200 * DAY),
			},
		});

		const { token } = await auth.api.signJWT({
			body: { payload: { sub: "user1" } },
		});
		expect(decodeProtectedHeader(token).kid).toBe(neverExpiring.id);
		expect(await ctx.adapter.count({ model: "jwks" })).toBe(102);
	});

	it("reuses an older live key of a secondary alg behind 100+ newer primary keys", async () => {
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

		await signJWT(endpointCtx, {
			options: jwtOptions,
			payload: { sub: "seed" },
		});
		await signJWT(endpointCtx, {
			options: jwtOptions,
			payload: { sub: "seed" },
			signingAlgorithm: "ES256",
		});
		const seeded = await ctx.adapter.findMany<Jwk>({ model: "jwks" });
		const primaryTemplate = seeded.find((k) => k.alg === "EdDSA")!;
		const secondaryTemplate = seeded.find((k) => k.alg === "ES256")!;
		for (const row of seeded) {
			await ctx.adapter.delete({
				model: "jwks",
				where: [{ field: "id", value: row.id }],
			});
		}

		const now = Date.now();
		for (let i = 1; i <= 101; i++) {
			await ctx.adapter.create({
				model: "jwks",
				data: {
					publicKey: primaryTemplate.publicKey,
					privateKey: primaryTemplate.privateKey,
					alg: primaryTemplate.alg,
					createdAt: new Date(now - i * HOUR),
					expiresAt: new Date(now + DAY),
				},
			});
		}
		const olderSecondary = await ctx.adapter.create<Omit<Jwk, "id">, Jwk>({
			model: "jwks",
			data: {
				publicKey: secondaryTemplate.publicKey,
				privateKey: secondaryTemplate.privateKey,
				alg: secondaryTemplate.alg,
				createdAt: new Date(now - 200 * DAY),
				expiresAt: new Date(now + DAY),
			},
		});

		const token = await signJWT(endpointCtx, {
			options: jwtOptions,
			payload: { sub: "user1" },
			signingAlgorithm: "ES256",
		});
		expect(decodeProtectedHeader(token).kid).toBe(olderSecondary.id);
		expect(decodeProtectedHeader(token).alg).toBe("ES256");
		expect(await ctx.adapter.count({ model: "jwks" })).toBe(102);
	});

	it("publishes all keys when more than 100 keys are inside the grace window", async () => {
		const { auth } = await getTestInstance({
			plugins: [
				jwt({
					jwks: {
						rotationInterval: 24 * 60 * 60,
						gracePeriod: 30 * 24 * 60 * 60,
					},
				}),
			],
		});
		const ctx = await auth.$context;
		const template = await mintTemplateKey(
			() => auth.api.getJwks(),
			ctx.adapter,
		);
		const now = Date.now();

		const expectedIds: string[] = [];
		for (let i = 1; i <= 105; i++) {
			const row = await ctx.adapter.create<Omit<Jwk, "id">, Jwk>({
				model: "jwks",
				data: {
					publicKey: template.publicKey,
					privateKey: template.privateKey,
					alg: template.alg,
					createdAt: new Date(now - i * HOUR),
					expiresAt: new Date(now - i * 1000),
				},
			});
			expectedIds.push(row.id);
		}

		const jwks = await auth.api.getJwks();
		expect(jwks.keys.length).toBe(105);
		expect(new Set(jwks.keys.map((k) => k.kid))).toEqual(new Set(expectedIds));
	});

	it("verifies JWTs and session cookie-cache tokens signed by a key outside the newest 100 rows", async () => {
		const jwtOptions = {
			sessionCookieCache: true,
			jwks: {
				rotationInterval: 24 * 60 * 60,
				gracePeriod: 60 * 60,
			},
		} satisfies JwtOptions;
		const { auth, client, testUser, cookieSetter } = await getTestInstance({
			session: { cookieCache: { enabled: true, strategy: "jwt" } },
			plugins: [jwt(jwtOptions)],
		});
		const ctx = await auth.$context;
		const endpointCtx = { context: ctx } as GenericEndpointContext;
		const template = await mintTemplateKey(
			() => auth.api.getJwks(),
			ctx.adapter,
		);
		const now = Date.now();

		for (let i = 1; i <= 105; i++) {
			const createdAt = new Date(now - i * HOUR);
			await ctx.adapter.create({
				model: "jwks",
				data: {
					publicKey: template.publicKey,
					privateKey: template.privateKey,
					alg: template.alg,
					createdAt,
					expiresAt: new Date(createdAt.getTime() + 10 * 60 * 1000),
				},
			});
		}
		const target = await ctx.adapter.create<Omit<Jwk, "id">, Jwk>({
			model: "jwks",
			data: {
				publicKey: template.publicKey,
				privateKey: template.privateKey,
				alg: template.alg,
				createdAt: new Date(now - 200 * DAY),
				expiresAt: new Date(now + DAY),
			},
		});

		const token = await signJWT(endpointCtx, {
			options: jwtOptions,
			payload: { sub: "user1" },
			signingKeyId: target.id,
		});
		expect(decodeProtectedHeader(token).kid).toBe(target.id);

		const headers = new Headers();
		await client.signIn.email(
			{ email: testUser.email, password: testUser.password },
			{ onSuccess: cookieSetter(headers) },
		);
		const cookieToken = parseCookies(headers.get("cookie") || "").get(
			"better-auth.session_data",
		);
		expect(cookieToken).toBeDefined();

		// Move target into grace (expired) and add a newer live key so target is
		// neither live nor among the newest 100 rows.
		await ctx.adapter.update({
			model: "jwks",
			where: [{ field: "id", value: target.id }],
			update: { expiresAt: new Date(now - 1000) },
		});
		await ctx.adapter.create({
			model: "jwks",
			data: {
				publicKey: template.publicKey,
				privateKey: template.privateKey,
				alg: template.alg,
				createdAt: new Date(now),
				expiresAt: new Date(now + DAY),
			},
		});

		await expect(
			auth.api.verifyJWT({ body: { token } }),
		).resolves.toMatchObject({ payload: { sub: "user1" } });

		const signer = createCookieCacheSigner(jwtOptions);
		const verifiedCookie = await signer.verify(endpointCtx, cookieToken!);
		expect(verifiedCookie).not.toBeNull();
		expect(verifiedCookie!.payload.user.email).toBe(testUser.email);
		expect(decodeProtectedHeader(cookieToken!).kid).toBe(target.id);

		// Delete DB sessions so getSession must succeed via the verified cookie cache.
		await ctx.adapter.deleteMany({
			model: "session",
			where: [{ field: "userId", value: verifiedCookie!.payload.user.id }],
		});
		const sessionRes = await auth.api.getSession({ headers });
		expect(sessionRes?.user.email).toBe(testUser.email);
	});

	it("bootstraps on an empty table and returns empty without minting when all keys are past grace", async () => {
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

		expect(await ctx.adapter.count({ model: "jwks" })).toBe(0);
		const bootstrapped = await auth.api.getJwks();
		expect(bootstrapped.keys.length).toBe(1);
		expect(await ctx.adapter.count({ model: "jwks" })).toBe(1);

		await ctx.adapter.update({
			model: "jwks",
			where: [{ field: "id", value: bootstrapped.keys[0]!.kid! }],
			update: { expiresAt: new Date(Date.now() - 2 * DAY) },
		});

		const pastGrace = await auth.api.getJwks();
		expect(pastGrace.keys).toEqual([]);
		expect(await ctx.adapter.count({ model: "jwks" })).toBe(1);
	});

	it("keeps a never-expiring pinned key in /jwks when more than MAX_PUBLISHED_KEYS keys are publishable", async () => {
		const jwtOptions = {
			jwks: {
				keyPairConfig: { alg: "RS256" },
				rotationInterval: 24 * 60 * 60,
				gracePeriod: 30 * 24 * 60 * 60,
			},
		} satisfies JwtOptions;
		const { auth } = await getTestInstance({
			plugins: [jwt(jwtOptions)],
		});
		const ctx = await auth.$context;
		const endpointCtx = { context: ctx } as GenericEndpointContext;
		await signJWT(endpointCtx, {
			options: jwtOptions,
			payload: { sub: "seed" },
		});
		const [template] = await ctx.adapter.findMany<Jwk>({ model: "jwks" });
		await ctx.adapter.delete({
			model: "jwks",
			where: [{ field: "id", value: template!.id }],
		});

		const now = Date.now();
		// A provisioned key, as pinned through `oauthResource.signingKeyId`.
		const pinned = await ctx.adapter.create<Omit<Jwk, "id">, Jwk>({
			model: "jwks",
			data: {
				publicKey: template!.publicKey,
				privateKey: template!.privateKey,
				alg: "RS256",
				createdAt: new Date(now - 10 * DAY),
			},
		});
		for (let i = MAX_PUBLISHED_KEYS + 5; i >= 1; i--) {
			await ctx.adapter.create<Omit<Jwk, "id">, Jwk>({
				model: "jwks",
				data: {
					publicKey: template!.publicKey,
					privateKey: template!.privateKey,
					alg: "RS256",
					createdAt: new Date(now - i * 1000),
					expiresAt: new Date(now + DAY),
				},
			});
		}

		const token = await signJWT(endpointCtx, {
			options: jwtOptions,
			payload: { sub: "resource-user" },
			signingKeyId: pinned.id,
		});
		// oauth-provider verifies its own tokens against this key set.
		const jwks = await auth.api.getJwks();
		const { payload, protectedHeader } = await jwtVerify(
			token,
			createLocalJWKSet(jwks),
		);

		expect(protectedHeader.kid).toBe(pinned.id);
		expect(payload.sub).toBe("resource-user");
	});

	it("returns null without querying or throwing for non-numeric kid with serial ids", async () => {
		const { auth } = await getTestInstance({
			advanced: { database: { generateId: "serial" } },
			plugins: [jwt()],
		});
		const ctx = await auth.$context;
		const endpointCtx = { context: ctx } as GenericEndpointContext;

		const { token } = await auth.api.signJWT({
			body: { payload: { sub: "user1" } },
		});
		expect(decodeProtectedHeader(token).kid).toMatch(/^\d+$/);
		await expect(
			auth.api.verifyJWT({ body: { token } }),
		).resolves.toMatchObject({ payload: { sub: "user1" } });

		const [, payloadPart, sigPart] = token.split(".");
		const encodeHeader = (kid: string) =>
			Buffer.from(JSON.stringify({ alg: "EdDSA", kid })).toString("base64url");

		const findOneSpy = vi.spyOn(ctx.adapter, "findOne");
		try {
			const nonNumericToken = `${encodeHeader("not-a-number")}.${payloadPart}.${sigPart}`;
			await expect(
				auth.api.verifyJWT({ body: { token: nonNumericToken } }),
			).resolves.toEqual({ payload: null });

			const unsafeIntToken = `${encodeHeader("9007199254740992")}.${payloadPart}.${sigPart}`;
			await expect(
				auth.api.verifyJWT({ body: { token: unsafeIntToken } }),
			).resolves.toEqual({ payload: null });

			const adapter = getJwksAdapter(endpointCtx.context.adapter);
			await expect(
				adapter.getKeyById(endpointCtx, "not-a-number"),
			).resolves.toBeUndefined();
			expect(findOneSpy).not.toHaveBeenCalled();

			// A leading-zero kid matches row 1 numerically after coercion, so the
			// strict `key.id === kid` check must still reject it.
			const leadingZeroToken = `${encodeHeader(`0${decodeProtectedHeader(token).kid}`)}.${payloadPart}.${sigPart}`;
			await expect(
				auth.api.verifyJWT({ body: { token: leadingZeroToken } }),
			).resolves.toEqual({ payload: null });
		} finally {
			findOneSpy.mockRestore();
		}
	});

	it("reads at most one jwks row per query when signing with more than 100 live primary keys", async () => {
		const { auth } = await getTestInstance({
			plugins: [
				jwt({
					jwks: {
						keyPairConfig: { alg: "RS256" },
						rotationInterval: 24 * 60 * 60,
						gracePeriod: 60 * 60,
					},
				}),
			],
		});
		const ctx = await auth.$context;
		const template = await mintTemplateKey(
			() => auth.api.getJwks(),
			ctx.adapter,
		);
		const now = Date.now();

		let newestLive: Jwk | undefined;
		for (let i = 105; i >= 1; i--) {
			const row = await ctx.adapter.create<Omit<Jwk, "id">, Jwk>({
				model: "jwks",
				data: {
					publicKey: template.publicKey,
					privateKey: template.privateKey,
					alg: template.alg,
					createdAt: new Date(now - i * 1000),
					expiresAt: new Date(now + DAY),
				},
			});
			if (i === 1) newestLive = row;
		}

		const findManySpy = vi.spyOn(ctx.adapter, "findMany");
		try {
			const { token } = await auth.api.signJWT({
				body: { payload: { sub: "user1" } },
			});
			expect(decodeProtectedHeader(token).kid).toBe(newestLive!.id);

			const jwksCalls = findManySpy.mock.calls
				.map(([query]) => query)
				.filter((query) => query.model === "jwks");
			expect(jwksCalls.length).toBeGreaterThan(0);
			for (const query of jwksCalls) {
				expect(query.limit).toBeDefined();
				expect(query.limit).toBeLessThanOrEqual(1);
			}
		} finally {
			findManySpy.mockRestore();
		}
	});

	it("signs with a buried secondary-algorithm key without an unbounded scan", async () => {
		const jwtOptions = {
			jwks: {
				keyPairConfig: { alg: "RS256" },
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

		await signJWT(endpointCtx, {
			options: jwtOptions,
			payload: { sub: "seed" },
		});
		await signJWT(endpointCtx, {
			options: jwtOptions,
			payload: { sub: "seed" },
			signingAlgorithm: "ES256",
		});
		const seeded = await ctx.adapter.findMany<Jwk>({ model: "jwks" });
		const primaryTemplate = seeded.find((k) => k.alg === "RS256")!;
		const secondaryTemplate = seeded.find((k) => k.alg === "ES256")!;
		for (const row of seeded) {
			await ctx.adapter.delete({
				model: "jwks",
				where: [{ field: "id", value: row.id }],
			});
		}

		const now = Date.now();
		const olderSecondary = await ctx.adapter.create<Omit<Jwk, "id">, Jwk>({
			model: "jwks",
			data: {
				publicKey: secondaryTemplate.publicKey,
				privateKey: secondaryTemplate.privateKey,
				alg: secondaryTemplate.alg,
				createdAt: new Date(now - 200 * DAY),
				expiresAt: new Date(now + DAY),
			},
		});
		for (let i = 105; i >= 1; i--) {
			await ctx.adapter.create({
				model: "jwks",
				data: {
					publicKey: primaryTemplate.publicKey,
					privateKey: primaryTemplate.privateKey,
					alg: primaryTemplate.alg,
					createdAt: new Date(now - i * 1000),
					expiresAt: new Date(now + DAY),
				},
			});
		}

		const findManySpy = vi.spyOn(ctx.adapter, "findMany");
		try {
			const token = await signJWT(endpointCtx, {
				options: jwtOptions,
				payload: { sub: "user1" },
				signingAlgorithm: "ES256",
			});
			expect(decodeProtectedHeader(token).kid).toBe(olderSecondary.id);
			expect(decodeProtectedHeader(token).alg).toBe("ES256");
			expect(await ctx.adapter.count({ model: "jwks" })).toBe(106);

			const jwksCalls = findManySpy.mock.calls
				.map(([query]) => query)
				.filter((query) => query.model === "jwks");
			expect(jwksCalls.length).toBeGreaterThan(0);
			for (const query of jwksCalls) {
				expect(query.limit).toBeDefined();
				expect(query.limit).toBeLessThanOrEqual(100);
			}
		} finally {
			findManySpy.mockRestore();
		}
	});

	it("caps /jwks at MAX_PUBLISHED_KEYS plus each configured algorithm's live signing key, including a legacy key, without private material", async () => {
		const jwtOptions = {
			jwks: {
				keyPairConfig: { alg: "RS256" },
				keyPairConfigs: [{ alg: "ES256" }, { alg: "EdDSA" }],
				rotationInterval: 24 * 60 * 60,
				gracePeriod: 30 * 24 * 60 * 60,
			},
		} satisfies JwtOptions;
		const { auth } = await getTestInstance({
			plugins: [jwt(jwtOptions)],
		});
		const ctx = await auth.$context;
		const endpointCtx = { context: ctx } as GenericEndpointContext;

		await signJWT(endpointCtx, {
			options: jwtOptions,
			payload: { sub: "seed" },
		});
		await signJWT(endpointCtx, {
			options: jwtOptions,
			payload: { sub: "seed" },
			signingAlgorithm: "ES256",
		});
		await signJWT(endpointCtx, {
			options: jwtOptions,
			payload: { sub: "seed" },
			signingAlgorithm: "EdDSA",
		});
		const seeded = await ctx.adapter.findMany<Jwk>({ model: "jwks" });
		const primaryTemplate = seeded.find((k) => k.alg === "RS256")!;
		const secondaryTemplate = seeded.find((k) => k.alg === "ES256")!;
		const legacyTemplate = seeded.find((k) => k.alg === "EdDSA")!;
		for (const row of seeded) {
			await ctx.adapter.delete({
				model: "jwks",
				where: [{ field: "id", value: row.id }],
			});
		}

		const now = Date.now();
		const olderSecondary = await ctx.adapter.create<Omit<Jwk, "id">, Jwk>({
			model: "jwks",
			data: {
				publicKey: secondaryTemplate.publicKey,
				privateKey: secondaryTemplate.privateKey,
				alg: secondaryTemplate.alg,
				createdAt: new Date(now - (MAX_PUBLISHED_KEYS + 10) * 1000),
				expiresAt: new Date(now + DAY),
			},
		});
		// Written before the `alg` column existed; its algorithm comes from the
		// public key.
		const legacySigner = await ctx.adapter.create<Omit<Jwk, "id">, Jwk>({
			model: "jwks",
			data: {
				publicKey: legacyTemplate.publicKey,
				privateKey: legacyTemplate.privateKey,
				createdAt: new Date(now - (MAX_PUBLISHED_KEYS + 20) * 1000),
				expiresAt: new Date(now + DAY),
			},
		});
		const newestPrimaryIds: string[] = [];
		const droppedPrimaryIds: string[] = [];
		for (let i = MAX_PUBLISHED_KEYS + 5; i >= 1; i--) {
			const row = await ctx.adapter.create<Omit<Jwk, "id">, Jwk>({
				model: "jwks",
				data: {
					publicKey: primaryTemplate.publicKey,
					privateKey: primaryTemplate.privateKey,
					alg: primaryTemplate.alg,
					createdAt: new Date(now - i * 1000),
					expiresAt: new Date(now + DAY),
				},
			});
			if (i <= MAX_PUBLISHED_KEYS) {
				newestPrimaryIds.push(row.id);
			} else {
				droppedPrimaryIds.push(row.id);
			}
		}
		newestPrimaryIds.reverse();
		const legacyToken = await signJWT(endpointCtx, {
			options: jwtOptions,
			payload: { sub: "legacy-user" },
			signingAlgorithm: "EdDSA",
		});

		const findManySpy = vi.spyOn(ctx.adapter, "findMany");
		try {
			const jwks = await auth.api.getJwks();
			expect(jwks.keys.length).toBe(MAX_PUBLISHED_KEYS + 2);
			expect(jwks.keys.map((k) => k.kid)).toEqual([
				...newestPrimaryIds,
				olderSecondary.id,
				legacySigner.id,
			]);
			const { protectedHeader } = await jwtVerify(
				legacyToken,
				createLocalJWKSet(jwks),
			);
			expect(protectedHeader.kid).toBe(legacySigner.id);
			const publishedIds = new Set(jwks.keys.map((k) => k.kid));
			for (const droppedId of droppedPrimaryIds) {
				expect(publishedIds.has(droppedId)).toBe(false);
			}
			for (const key of jwks.keys) {
				expect(key).not.toHaveProperty("d");
				expect(key).not.toHaveProperty("p");
				expect(key).not.toHaveProperty("q");
				expect(key).not.toHaveProperty("dp");
				expect(key).not.toHaveProperty("dq");
				expect(key).not.toHaveProperty("qi");
				expect(key).not.toHaveProperty("privateKey");
			}

			const jwksCalls = findManySpy.mock.calls
				.map(([query]) => query)
				.filter((query) => query.model === "jwks");
			expect(jwksCalls.length).toBeGreaterThan(0);
			for (const query of jwksCalls) {
				expect(query.select).toBeDefined();
				expect(query.select).not.toContain("privateKey");
			}
		} finally {
			findManySpy.mockRestore();
		}
	});

	it("warns once per process across repeated /jwks calls over the cap", async () => {
		// The warning flag is module state; a fresh module graph starts unwarned.
		vi.resetModules();
		const { jwt } = await import(".");
		const warn = vi.fn();
		const { auth } = await getTestInstance({
			logger: {
				log: (level, message) => {
					if (level === "warn") warn(message);
				},
			},
			plugins: [
				jwt({
					jwks: {
						rotationInterval: 24 * 60 * 60,
						gracePeriod: 30 * 24 * 60 * 60,
					},
				}),
			],
		});
		const ctx = await auth.$context;
		const template = await mintTemplateKey(
			() => auth.api.getJwks(),
			ctx.adapter,
		);
		const now = Date.now();
		for (let i = MAX_PUBLISHED_KEYS + 2; i >= 1; i--) {
			await ctx.adapter.create({
				model: "jwks",
				data: {
					publicKey: template.publicKey,
					privateKey: template.privateKey,
					alg: template.alg,
					createdAt: new Date(now - i * 1000),
					expiresAt: new Date(now + DAY),
				},
			});
		}

		const first = await auth.api.getJwks();
		const second = await auth.api.getJwks();
		expect(warn).toHaveBeenCalledTimes(1);
		expect(warn).toHaveBeenCalledWith(
			expect.stringContaining(String(MAX_PUBLISHED_KEYS)),
		);
		expect(first.keys.length).toBe(MAX_PUBLISHED_KEYS);
		expect(second.keys.length).toBe(MAX_PUBLISHED_KEYS);
	});

	/**
	 * @see https://openid.net/specs/openid-connect-core-1_0.html#RotateSigKeys
	 */
	it("keeps pre-burst grace keys verifiable across concurrent rotation bursts and coalesces within a single request", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-06-01T00:00:00Z"));
		const jwtOptions = {
			jwks: {
				rotationInterval: 60,
				gracePeriod: 3600,
			},
		} satisfies JwtOptions;
		const { auth } = await getTestInstance({
			plugins: [jwt(jwtOptions)],
		});
		const ctx = await auth.$context;
		const endpointCtx = { context: ctx } as GenericEndpointContext;

		const { token: oldToken } = await auth.api.signJWT({
			body: { payload: { sub: "before-rotation" } },
		});
		const oldKid = decodeProtectedHeader(oldToken).kid;
		expect(await ctx.adapter.count({ model: "jwks" })).toBe(1);

		// Advance past rotationInterval while staying well inside gracePeriod.
		vi.advanceTimersByTime(61 * 1000);

		// Within a single request (e.g. parallel access + ID token issuance),
		// request-scoped locking coalesces rotation to a single replacement key.
		const sameRequestTokens = await runWithRequestState(new WeakMap(), () =>
			Promise.all(
				Array.from({ length: 5 }, (_, i) =>
					signJWT(endpointCtx, {
						options: jwtOptions,
						payload: { sub: `same-req-${i}` },
					}),
				),
			),
		);
		expect(await ctx.adapter.count({ model: "jwks" })).toBe(2);
		const sameReqKids = new Set(
			sameRequestTokens.map((token) => decodeProtectedHeader(token).kid),
		);
		expect(sameReqKids.size).toBe(1);

		// Advance past the second key's rotationInterval and fire concurrent
		// independent requests; every token and the prior grace keys must verify.
		vi.advanceTimersByTime(61 * 1000);
		const burstResults = await Promise.all(
			Array.from({ length: 12 }, (_, i) =>
				auth.api.signJWT({ body: { payload: { sub: `user-${i}` } } }),
			),
		);

		const jwks = await auth.api.getJwks();
		const jwkSet = createLocalJWKSet(jwks);
		expect(jwks.keys.map((k) => k.kid)).toContain(oldKid);
		await expect(jwtVerify(oldToken, jwkSet)).resolves.toMatchObject({
			payload: { sub: "before-rotation" },
		});
		for (const token of sameRequestTokens) {
			await expect(jwtVerify(token, jwkSet)).resolves.toBeDefined();
		}
		for (const { token } of burstResults) {
			await expect(jwtVerify(token, jwkSet)).resolves.toBeDefined();
		}
	});

	/**
	 * @see https://openid.net/specs/openid-connect-core-1_0.html#RotateSigKeys
	 */
	it("handles concurrent empty-table /jwks bootstrap calls safely and coalesces within a single request", async () => {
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
		expect(await ctx.adapter.count({ model: "jwks" })).toBe(0);

		const results = await runWithRequestState(new WeakMap(), () =>
			Promise.all(Array.from({ length: 5 }, () => auth.api.getJwks())),
		);
		expect(await ctx.adapter.count({ model: "jwks" })).toBe(1);
		const kids = new Set(results.flatMap((r) => r.keys.map((k) => k.kid)));
		expect(kids.size).toBe(1);
	});

	/**
	 * @see https://openid.net/specs/openid-connect-core-1_0.html#RotateSigKeys
	 */
	it("re-checks after key generation and reuses a concurrently persisted key without inserting a duplicate", async () => {
		const { auth: seedAuth } = await getTestInstance({
			plugins: [jwt()],
		});
		const seedCtx = await seedAuth.$context;
		const seedEndpointCtx = { context: seedCtx } as GenericEndpointContext;
		const replicaKey = await createJwk(seedEndpointCtx, {
			jwks: {
				keyPairConfig: { alg: "ES256" },
				rotationInterval: 3600,
				gracePeriod: 3600,
			},
		});

		let getJwksCalls = 0;
		const createJwkSpy = vi.fn(async (data: Omit<Jwk, "id">) => ({
			...data,
			id: crypto.randomUUID(),
		}));
		const jwtOptions = {
			jwks: {
				keyPairConfig: { alg: "ES256" as const },
				rotationInterval: 3600,
				gracePeriod: 3600,
			},
			adapter: {
				getJwks: async () => {
					getJwksCalls++;
					// First read observes empty keyring; by the time keygen finishes,
					// another replica has persisted `replicaKey`.
					return getJwksCalls === 1 ? [] : [replicaKey];
				},
				createJwk: createJwkSpy,
			},
		} satisfies JwtOptions;

		const { auth } = await getTestInstance({
			secret: seedCtx.secret,
			plugins: [jwt(jwtOptions)],
		});
		const ctx = await auth.$context;
		const endpointCtx = { context: ctx } as GenericEndpointContext;

		const token = await signJWT(endpointCtx, {
			options: jwtOptions,
			payload: { sub: "user" },
			signingAlgorithm: "ES256",
		});

		expect(decodeProtectedHeader(token).kid).toBe(replicaKey.id);
		expect(createJwkSpy).not.toHaveBeenCalled();
	});

	/**
	 * @see https://openid.net/specs/openid-connect-core-1_0.html#RotateSigKeys
	 */
	it("publishes both replacements when separate requests finish their reuse checks before either write", async () => {
		const { auth } = await getTestInstance({
			plugins: [jwt({ jwks: { rotationInterval: 60, gracePeriod: 3600 } })],
		});
		const ctx = await auth.$context;
		const issue = (sub: string) =>
			auth.api.signJWT({ body: { payload: { sub } } });
		const previous = await issue("previous");
		await ctx.adapter.update({
			model: "jwks",
			where: [
				{ field: "id", value: decodeProtectedHeader(previous.token).kid! },
			],
			update: { expiresAt: new Date(Date.now() - 1000) },
		});

		const create = ctx.adapter.create.bind(ctx.adapter);
		let writers = 0;
		let release!: () => void;
		const bothWriting = new Promise<void>((resolve) => {
			release = resolve;
		});
		vi.spyOn(ctx.adapter, "create").mockImplementation(async (args) => {
			if (args.model === "jwks") {
				if (++writers === 2) release();
				await bothWriting;
			}
			return create(args);
		});
		const [first, second] = await Promise.all([
			issue("first"),
			issue("second"),
		]);
		expect(decodeProtectedHeader(first.token).kid).not.toBe(
			decodeProtectedHeader(second.token).kid,
		);
		const verifier = createLocalJWKSet(await auth.api.getJwks());
		for (const { token } of [previous, first, second]) {
			await expect(jwtVerify(token, verifier)).resolves.toBeDefined();
		}
	});

	/**
	 * @see https://openid.net/specs/openid-connect-core-1_0.html#RotateSigKeys
	 */
	it("retains active grace-period verification keys in /jwks when live burst rows exceed MAX_PUBLISHED_KEYS", async () => {
		const jwtOptions = {
			jwks: {
				keyPairConfig: { alg: "RS256" },
				keyPairConfigs: [{ alg: "ES256" }],
				rotationInterval: 24 * 60 * 60,
				gracePeriod: 30 * 24 * 60 * 60,
			},
		} satisfies JwtOptions;
		const { auth } = await getTestInstance({
			plugins: [jwt(jwtOptions)],
		});
		const ctx = await auth.$context;
		const endpointCtx = { context: ctx } as GenericEndpointContext;

		const rsTemplate = await mintTemplateKey(
			() =>
				signJWT(endpointCtx, {
					options: jwtOptions,
					payload: { sub: "seed-rs" },
				}),
			ctx.adapter,
		);
		const esTemplate = await mintTemplateKey(
			() =>
				signJWT(endpointCtx, {
					options: jwtOptions,
					payload: { sub: "seed-es" },
					signingAlgorithm: "ES256",
				}),
			ctx.adapter,
		);

		const now = Date.now();
		// Pre-burst grace-period keys (an older RS256 generation, a secondary ES256
		// grace key, and 120 expired RS256 burst duplicates) plus >MAX_PUBLISHED_KEYS
		// live RS256 keys.
		const oldestGraceRs = await ctx.adapter.create<Omit<Jwk, "id">, Jwk>({
			model: "jwks",
			data: {
				publicKey: rsTemplate.publicKey,
				privateKey: rsTemplate.privateKey,
				alg: "RS256",
				createdAt: new Date(now - 5 * HOUR),
				expiresAt: new Date(now - 4 * HOUR),
			},
		});
		const esGraceKey = await ctx.adapter.create<Omit<Jwk, "id">, Jwk>({
			model: "jwks",
			data: {
				publicKey: esTemplate.publicKey,
				privateKey: esTemplate.privateKey,
				alg: "ES256",
				createdAt: new Date(now - 4 * HOUR),
				expiresAt: new Date(now - 3 * HOUR),
			},
		});
		// Temporarily sign tokens while keys are still live, then move them into grace.
		await ctx.adapter.update({
			model: "jwks",
			where: [{ field: "id", value: oldestGraceRs.id }],
			update: { expiresAt: new Date(now + HOUR) },
		});
		await ctx.adapter.update({
			model: "jwks",
			where: [{ field: "id", value: esGraceKey.id }],
			update: { expiresAt: new Date(now + HOUR) },
		});
		const rsGraceToken = await signJWT(endpointCtx, {
			options: jwtOptions,
			payload: { sub: "rs-grace-user" },
			signingKeyId: oldestGraceRs.id,
		});
		const esGraceToken = await signJWT(endpointCtx, {
			options: jwtOptions,
			payload: { sub: "es-grace-user" },
			signingKeyId: esGraceKey.id,
		});
		await ctx.adapter.update({
			model: "jwks",
			where: [{ field: "id", value: oldestGraceRs.id }],
			update: { expiresAt: new Date(now - 4 * HOUR) },
		});
		await ctx.adapter.update({
			model: "jwks",
			where: [{ field: "id", value: esGraceKey.id }],
			update: { expiresAt: new Date(now - 3 * HOUR) },
		});

		let newestExpiredRsId = "";
		for (let i = 120; i >= 1; i--) {
			const row = await ctx.adapter.create<Omit<Jwk, "id">, Jwk>({
				model: "jwks",
				data: {
					publicKey: rsTemplate.publicKey,
					privateKey: rsTemplate.privateKey,
					alg: "RS256",
					createdAt: new Date(now - 2 * HOUR - i * 1000),
					expiresAt: new Date(now - HOUR - i * 1000),
				},
			});
			if (i === 1) {
				newestExpiredRsId = row.id;
			}
		}

		for (let i = MAX_PUBLISHED_KEYS + 15; i >= 1; i--) {
			await ctx.adapter.create<Omit<Jwk, "id">, Jwk>({
				model: "jwks",
				data: {
					publicKey: rsTemplate.publicKey,
					privateKey: rsTemplate.privateKey,
					alg: "RS256",
					createdAt: new Date(now - i * 1000),
					expiresAt: new Date(now + DAY),
				},
			});
		}

		const findManySpy = vi.spyOn(ctx.adapter, "findMany");
		try {
			const jwks = await auth.api.getJwks();
			const publishedIds = new Set(jwks.keys.map((k) => k.kid));
			expect(publishedIds.has(oldestGraceRs.id)).toBe(true);
			expect(publishedIds.has(esGraceKey.id)).toBe(true);
			expect(publishedIds.has(newestExpiredRsId)).toBe(true);

			const jwkSet = createLocalJWKSet(jwks);
			await expect(jwtVerify(rsGraceToken, jwkSet)).resolves.toMatchObject({
				payload: { sub: "rs-grace-user" },
			});
			await expect(jwtVerify(esGraceToken, jwkSet)).resolves.toMatchObject({
				payload: { sub: "es-grace-user" },
			});

			const jwksCalls = findManySpy.mock.calls
				.map(([query]) => query)
				.filter((query) => query.model === "jwks");
			for (const query of jwksCalls) {
				expect(query.select).toBeDefined();
				expect(query.select).not.toContain("privateKey");
				expect(query.limit).toBeDefined();
			}
		} finally {
			findManySpy.mockRestore();
		}
	});
});
