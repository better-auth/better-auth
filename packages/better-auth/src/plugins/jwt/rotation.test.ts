import { decodeProtectedHeader } from "jose";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseSetCookieHeader } from "../../cookies";
import { getTestInstance } from "../../test-utils/test-instance";
import { jwt } from ".";
import type { Jwk } from "./types";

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

	/**
	 * @see https://github.com/better-auth/better-auth/issues/13630
	 */
	describe("gracePeriod verification", () => {
		it("should reject verifyJWT tokens signed by keys past gracePeriod while accepting keys within gracePeriod", async () => {
			vi.useFakeTimers();
			const storage: Jwk[] = [];
			const rotationInterval = 1;
			const gracePeriod = 1;

			const { auth } = await getTestInstance({
				plugins: [
					jwt({
						jwks: {
							rotationInterval,
							gracePeriod,
						},
						jwt: {
							expirationTime: "1h",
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

			const { token: firstToken } = await auth.api.signJWT({
				body: { payload: { sub: "user1" } },
			});

			// Past rotationInterval (1s), still within gracePeriod (expiresAt + 1s = 2s)
			vi.advanceTimersByTime(1100);

			const { token: secondToken } = await auth.api.signJWT({
				body: { payload: { sub: "user1" } },
			});
			expect(storage.length).toBe(2);

			await expect(
				auth.api.verifyJWT({ body: { token: firstToken } }),
			).resolves.toMatchObject({ payload: { sub: "user1" } });

			// Past gracePeriod (2.1s > 2s), token exp (1h) is still valid
			vi.advanceTimersByTime(1000);

			const jwksAfterGrace = await auth.api.getJwks();
			expect(jwksAfterGrace.keys.map((k) => k.kid)).toEqual([storage[1]!.id]);
			await expect(
				auth.api.verifyJWT({ body: { token: firstToken } }),
			).resolves.toEqual({ payload: null });
			await expect(
				auth.api.verifyJWT({ body: { token: secondToken } }),
			).resolves.toMatchObject({ payload: { sub: "user1" } });

			vi.useRealTimers();
		});

		it("should honor gracePeriod: 0 in verifyJWT and getJwks", async () => {
			vi.useFakeTimers();
			const storage: Jwk[] = [];

			const { auth } = await getTestInstance({
				plugins: [
					jwt({
						jwks: {
							rotationInterval: 1,
							gracePeriod: 0,
						},
						jwt: {
							expirationTime: "1h",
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

			const { token } = await auth.api.signJWT({
				body: { payload: { sub: "user1" } },
			});

			await expect(
				auth.api.verifyJWT({ body: { token } }),
			).resolves.toMatchObject({ payload: { sub: "user1" } });

			vi.advanceTimersByTime(1100);

			const jwks = await auth.api.getJwks();
			expect(jwks.keys).toHaveLength(0);
			await expect(auth.api.verifyJWT({ body: { token } })).resolves.toEqual({
				payload: null,
			});

			vi.useRealTimers();
		});

		it("should handle string-serialized expiresAt returned by custom getJwks adapters", async () => {
			vi.useFakeTimers();
			const storage: Jwk[] = [];

			const { auth } = await getTestInstance({
				plugins: [
					jwt({
						jwks: {
							rotationInterval: 1,
							gracePeriod: 1,
						},
						jwt: {
							expirationTime: "1h",
						},
						adapter: {
							getJwks: async () =>
								storage.map((key) => ({
									...key,
									expiresAt: key.expiresAt
										? (key.expiresAt.toISOString() as unknown as Date)
										: undefined,
								})),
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

			const { token } = await auth.api.signJWT({
				body: { payload: { sub: "user1" } },
			});

			vi.advanceTimersByTime(1100);
			await expect(
				auth.api.verifyJWT({ body: { token } }),
			).resolves.toMatchObject({ payload: { sub: "user1" } });

			vi.advanceTimersByTime(1000);
			expect((await auth.api.getJwks()).keys).toHaveLength(0);
			await expect(auth.api.verifyJWT({ body: { token } })).resolves.toEqual({
				payload: null,
			});

			vi.useRealTimers();
		});

		it.each([0, ""])(
			"should reject falsy expiresAt value %j instead of treating it as non-expiring",
			async (falsyExpiresAt) => {
				const storage: Jwk[] = [];
				let returnFalsyExpiry = false;

				const { auth } = await getTestInstance({
					plugins: [
						jwt({
							jwks: {
								gracePeriod: 60,
							},
							jwt: {
								expirationTime: "1h",
							},
							adapter: {
								getJwks: async () =>
									storage.map((key) => ({
										...key,
										expiresAt: returnFalsyExpiry
											? (falsyExpiresAt as unknown as Date)
											: undefined,
									})),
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

				const { token } = await auth.api.signJWT({
					body: { payload: { sub: "user1" } },
				});

				returnFalsyExpiry = true;

				expect((await auth.api.getJwks()).keys).toHaveLength(0);
				await expect(auth.api.verifyJWT({ body: { token } })).resolves.toEqual({
					payload: null,
				});
			},
		);

		it("should stop verifying cookie-cache JWTs signed by keys past gracePeriod", async () => {
			vi.useFakeTimers();

			const { client, testUser, cookieSetter } = await getTestInstance({
				session: {
					cookieCache: {
						enabled: true,
						strategy: "jwt",
						maxAge: 300,
					},
				},
				plugins: [
					jwt({
						sessionCookieCache: true,
						jwks: {
							rotationInterval: 1,
							gracePeriod: 1,
						},
					}),
				],
				logger: { level: "error" },
			});

			const headers = new Headers();
			await client.signIn.email(
				{
					email: testUser.email,
					password: testUser.password,
				},
				{
					onSuccess: cookieSetter(headers),
				},
			);

			const originalCookie = headers
				.get("cookie")
				?.split(";")
				.map((part) => part.trim())
				.find((part) => part.startsWith("better-auth.session_data="))
				?.slice("better-auth.session_data=".length);
			expect(originalCookie).toBeTruthy();
			const originalKid = decodeProtectedHeader(originalCookie!).kid;

			// Within gracePeriod (1.1s): cookie cache is still trusted, no re-mint
			await vi.advanceTimersByTimeAsync(1100);
			let withinGraceReminted: string | undefined;
			const withinGraceRes = await client.getSession({
				fetchOptions: {
					headers,
					onSuccess(context) {
						withinGraceReminted = parseSetCookieHeader(
							context.response.headers.get("set-cookie") || "",
						).get("better-auth.session_data")?.value;
					},
				},
			});
			expect(withinGraceRes.data?.user.email).toBe(testUser.email);
			expect(withinGraceReminted).toBeUndefined();

			// Past gracePeriod (2.1s < cookie maxAge 300s): retired key must be rejected,
			// falling back to DB and minting a replacement cookie cache under a new kid.
			await vi.advanceTimersByTimeAsync(1000);
			let pastGraceReminted: string | undefined;
			const pastGraceRes = await client.getSession({
				fetchOptions: {
					headers,
					onSuccess(context) {
						pastGraceReminted = parseSetCookieHeader(
							context.response.headers.get("set-cookie") || "",
						).get("better-auth.session_data")?.value;
					},
				},
			});
			expect(pastGraceRes.data?.user.email).toBe(testUser.email);
			expect(pastGraceReminted).toBeTruthy();
			expect(decodeProtectedHeader(pastGraceReminted!).kid).not.toBe(
				originalKid,
			);

			vi.useRealTimers();
		});
	});
});
