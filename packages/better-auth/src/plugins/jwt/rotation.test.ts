import type { GenericEndpointContext } from "@better-auth/core";
import { decodeProtectedHeader } from "jose";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseCookies } from "../../cookies/cookie-utils";
import { getTestInstance } from "../../test-utils/test-instance";
import { jwt } from ".";
import { getJwksAdapter } from "./adapter";
import { createCookieCacheSigner } from "./cookie-cache";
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
 * @see https://better-auth.com/docs/reference/options#advanced
 */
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

/**
 * @see https://better-auth.com/docs/reference/options#advanced
 */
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

	it("publishes a key inserted between the empty read and the emptiness check", async () => {
		const { auth } = await getTestInstance({
			plugins: [jwt({ jwks: { gracePeriod: 60 * 60 } })],
		});
		const ctx = await auth.$context;
		const template = await mintTemplateKey(
			() => auth.api.getJwks(),
			ctx.adapter,
		);
		let inserted: Jwk | undefined;
		const findManySpy = vi
			.spyOn(ctx.adapter, "findMany")
			.mockImplementationOnce(async () => {
				inserted = await ctx.adapter.create<Omit<Jwk, "id">, Jwk>({
					model: "jwks",
					data: {
						publicKey: template.publicKey,
						privateKey: template.privateKey,
						alg: template.alg,
						createdAt: new Date(),
					},
				});
				return [];
			});
		try {
			const jwks = await auth.api.getJwks();
			expect(inserted).toBeDefined();
			expect(jwks.keys.map((key) => key.kid)).toEqual([inserted!.id]);
			expect(await ctx.adapter.count({ model: "jwks" })).toBe(1);
		} finally {
			findManySpy.mockRestore();
		}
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

	it("retires a due legacy fallback key and mints the configured primary key", async () => {
		const { auth } = await getTestInstance({
			plugins: [
				jwt({
					jwks: {
						keyPairConfig: { alg: "EdDSA" },
						rotationInterval: 24 * 60 * 60,
						gracePeriod: 60 * 60,
					},
				}),
			],
		});
		const ctx = await auth.$context;
		const endpointCtx = { context: ctx } as GenericEndpointContext;
		const rsaTemplate = await mintTemplateKey(endpointCtx, {
			jwks: { keyPairConfig: { alg: "RS256" } },
		});

		const legacyRsa = await ctx.adapter.create<Omit<Jwk, "id">, Jwk>({
			model: "jwks",
			data: {
				publicKey: rsaTemplate.publicKey,
				privateKey: rsaTemplate.privateKey,
				alg: "RS256",
				createdAt: new Date(Date.now() - 2 * DAY),
			},
		});

		const beforeSign = Date.now();
		const { token } = await auth.api.signJWT({
			body: { payload: { sub: "user1" } },
		});
		const afterSign = Date.now();

		const header = decodeProtectedHeader(token);
		expect(header.alg).toBe("EdDSA");
		expect(header.kid).toBeDefined();
		expect(header.kid).not.toBe(legacyRsa.id);
		expect(await ctx.adapter.count({ model: "jwks" })).toBe(2);

		const retiredRow = await ctx.adapter.findOne<Jwk>({
			model: "jwks",
			where: [{ field: "id", value: legacyRsa.id }],
		});
		expect(retiredRow?.expiresAt).toBeInstanceOf(Date);
		expect(retiredRow!.expiresAt!.getTime()).toBeGreaterThanOrEqual(beforeSign);
		expect(retiredRow!.expiresAt!.getTime()).toBeLessThanOrEqual(afterSign);
	});
});
