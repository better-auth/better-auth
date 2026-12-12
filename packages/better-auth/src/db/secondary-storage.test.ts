import { runWithTransaction } from "@better-auth/core/context";
import type { SecondaryStorage, Session } from "@better-auth/core/db";
import { safeJSONParse } from "@better-auth/core/utils/json";
import { memoryAdapter } from "@better-auth/memory-adapter";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { admin } from "../plugins/admin/admin";
import { adminClient } from "../plugins/admin/client";
import { anonymous } from "../plugins/anonymous";
import { anonymousClient } from "../plugins/anonymous/client";
import { bearer } from "../plugins/bearer";
import { deviceAuthorization } from "../plugins/device-authorization";
import { getTestInstance } from "../test-utils/test-instance";

function createStringSecondaryStorage(
	store: Map<string, string>,
): SecondaryStorage {
	return {
		set(key, value) {
			store.set(key, value);
		},
		get(key) {
			return store.get(key) || null;
		},
		getAndDelete(key) {
			const value = store.get(key) || null;
			store.delete(key);
			return value;
		},
		increment(key) {
			const count = Number(store.get(key) ?? 0) + 1;
			store.set(key, String(count));
			return count;
		},
		delete(key) {
			store.delete(key);
		},
	};
}

function createParsedSecondaryStorage(
	store: Map<string, unknown>,
): SecondaryStorage {
	return {
		set(key, value) {
			store.set(key, safeJSONParse<unknown>(value));
		},
		get(key) {
			return store.get(key) ?? null;
		},
		getAndDelete(key) {
			const value = store.get(key) ?? null;
			store.delete(key);
			return value;
		},
		increment(key) {
			const count = Number(store.get(key) ?? 0) + 1;
			store.set(key, count);
			return count;
		},
		delete(key) {
			store.delete(key);
		},
	};
}

/**
 * Adds an atomic `compareAndSet` to a string store. The comparison and write
 * run without an `await` between them.
 */
function withCompareAndSet(
	store: Map<string, string>,
	storage: SecondaryStorage = createStringSecondaryStorage(store),
	ttls?: Map<string, number | undefined>,
): SecondaryStorage {
	return {
		...storage,
		compareAndSet: vi.fn(
			async (
				key: string,
				expected: string | null,
				value: string,
				ttl?: number,
			) => {
				if ((store.get(key) ?? null) !== expected) return false;
				store.set(key, value);
				ttls?.set(key, ttl);
				return true;
			},
		),
	};
}

describe("secondary storage - get returns JSON string", async () => {
	const store = new Map<string, string>();

	const { client, signInWithTestUser } = await getTestInstance({
		secondaryStorage: createStringSecondaryStorage(store),
		rateLimit: {
			enabled: false,
		},
	});

	beforeEach(() => {
		store.clear();
	});

	it("should work end-to-end with string return", async () => {
		expect(store.size).toBe(0);
		const { headers } = await signInWithTestUser();
		expect(store.size).toBe(2);

		const s1 = await client.getSession({
			fetchOptions: { headers },
		});
		expect(s1.data).toMatchObject({
			session: {
				userId: expect.any(String),
				token: expect.any(String),
				expiresAt: expect.any(Date),
				ipAddress: expect.any(String),
				userAgent: expect.any(String),
			},
			user: {
				id: expect.any(String),
				name: "test user",
				email: "test@test.com",
				emailVerified: false,
				image: null,
				createdAt: expect.any(Date),
				updatedAt: expect.any(Date),
			},
		});

		const list = await client.listSessions({ fetchOptions: { headers } });
		expect(list.data?.length).toBe(1);

		const token = s1.data!.session.token;
		const revoke = await client.revokeSession({
			fetchOptions: { headers },
			token,
		});
		expect(revoke.data?.status).toBe(true);

		const after = await client.getSession({ fetchOptions: { headers } });
		expect(after.data).toBeNull();
		expect([...store.keys()]).toEqual([`revoked-session-${token}`]);
	});
});

describe("secondary storage - get returns already-parsed object", async () => {
	const store = new Map<string, unknown>();

	const { client, signInWithTestUser } = await getTestInstance({
		secondaryStorage: createParsedSecondaryStorage(store),
		rateLimit: {
			enabled: false,
		},
	});

	beforeEach(() => {
		store.clear();
	});

	it("should work end-to-end with object return", async () => {
		const { headers } = await signInWithTestUser();

		const s1 = await client.getSession({ fetchOptions: { headers } });
		expect(s1.data).not.toBeNull();

		const userId = s1.data!.session.userId;
		const activeList = store.get(`active-sessions-${userId}`);
		expect(Array.isArray(activeList)).toBe(true);
		if (!Array.isArray(activeList)) {
			throw new Error("Expected active sessions to be stored as an array");
		}
		expect(activeList.length).toBe(1);

		const list = await client.listSessions({ fetchOptions: { headers } });
		expect(list.data?.length).toBe(1);

		const token = s1.data!.session.token;
		const revoke = await client.revokeSession({
			fetchOptions: { headers },
			token,
		});
		expect(revoke.data?.status).toBe(true);

		const after = await client.getSession({ fetchOptions: { headers } });
		expect(after.data).toBeNull();
		const activeAfter = store.get(`active-sessions-${userId}`);
		expect(activeAfter ?? null).toBeNull();
	});
});

describe("secondary storage - ISO-shaped user IDs", () => {
	const userId = "2025-01-02T03:04:05Z";
	const otherId = "2025-01-02T03:04:05.000Z";

	function setup(
		secondaryStorage: SecondaryStorage,
		storeSessionInDatabase = false,
	) {
		const ids = [userId, otherId];
		return getTestInstance({
			secondaryStorage,
			session: { storeSessionInDatabase },
			advanced: {
				database: {
					generateId: ({ model }) =>
						model === "user" ? ids.shift()! : crypto.randomUUID(),
				},
			},
		});
	}

	it.each(["string", "parsed"])(
		"revokes the requested session in %s storage",
		async (format) => {
			const secondaryStorage =
				format === "string"
					? createStringSecondaryStorage(new Map())
					: createParsedSecondaryStorage(new Map());
			const { auth, client, signInWithTestUser } =
				await setup(secondaryStorage);
			const { headers } = await signInWithTestUser();
			const { internalAdapter } = await auth.$context;
			const { token } = await internalAdapter.createSession(userId);
			expect(await secondaryStorage.get(token)).toBeTruthy();

			const result = await client.revokeSession({
				token,
				fetchOptions: { headers },
			});
			expect(result.data?.status).toBe(true);
			expect(await secondaryStorage.get(token)).toBeNull();
			expect(await auth.api.getSession({ headers })).toMatchObject({
				session: { userId, expiresAt: expect.any(Date) },
				user: { id: userId, createdAt: expect.any(Date) },
			});
		},
	);

	it.each(["string", "parsed"])(
		"keeps a different literal owner in a stale %s index",
		async (format) => {
			const secondaryStorage =
				format === "string"
					? createStringSecondaryStorage(new Map())
					: createParsedSecondaryStorage(new Map());
			const { auth } = await setup(secondaryStorage);
			const { internalAdapter } = await auth.$context;
			const other = await internalAdapter.createUser(
				{ name: "Other", email: "other@example.com" },
				{ method: "test" },
			);
			expect(other.id).toBe(otherId);
			const { token, expiresAt } = await internalAdapter.createSession(
				other.id,
			);
			await secondaryStorage.set(
				`active-sessions-${userId}`,
				JSON.stringify([{ token, expiresAt: expiresAt.getTime() }]),
			);

			await internalAdapter.deleteUserSessions(userId);
			expect(await internalAdapter.findSession(token)).toMatchObject({
				session: { userId: otherId },
				user: { id: otherId, email: other.email },
			});
			await internalAdapter.deleteSession(token);
			expect(
				await secondaryStorage.get(`active-sessions-${otherId}`),
			).toBeNull();
		},
	);

	/**
	 * @see https://github.com/better-auth/better-auth/pull/13367
	 */
	it("preserves the exact user ID when refreshing a session in string storage", async () => {
		const store = new Map<string, string>();
		const { auth } = await setup(createStringSecondaryStorage(store));
		const { internalAdapter } = await auth.$context;
		const { token } = await internalAdapter.createSession(userId);

		await internalAdapter.updateSession(token, { userAgent: "updated" });

		expect(JSON.parse(store.get(token)!)).toMatchObject({
			session: { userId, userAgent: "updated" },
			user: { id: userId },
		});
	});

	it("keeps distinct user IDs through staging, refresh, and bulk reads", async () => {
		const { auth } = await setup(createParsedSecondaryStorage(new Map()));
		const { adapter, internalAdapter } = await auth.$context;
		const other = await internalAdapter.createUser(
			{ name: "Other", email: "other@example.com" },
			{ method: "test" },
		);
		expect(other.id).toBe(otherId);
		const first = await runWithTransaction(adapter, () =>
			internalAdapter.createSession(userId),
		);
		const second = await internalAdapter.createSession(other.id);
		await internalAdapter.updateSession(first.token, { userAgent: "updated" });
		expect(
			await internalAdapter.findSessions([first.token, second.token]),
		).toMatchObject([
			{ session: { userId, userAgent: "updated" }, user: { id: userId } },
			{
				session: { userId: otherId },
				user: { id: otherId, email: other.email },
			},
		]);
		expect(await internalAdapter.listSessions(userId)).toContainEqual(
			expect.objectContaining({ token: first.token, userId }),
		);
	});

	it("recovers an ambiguous ID only while the matching database session is active", async () => {
		const store = new Map<string, unknown>();
		const { auth, db } = await setup(createParsedSecondaryStorage(store), true);
		const { internalAdapter } = await auth.$context;
		const session = await internalAdapter.createSession(userId);
		store.set(session.token, {
			session: { ...session, userId: new Date(userId) },
			user: null,
		});
		expect(await internalAdapter.findSession(session.token)).toMatchObject({
			session: { userId },
			user: { id: userId },
		});
		await db.update({
			model: "session",
			where: [{ field: "token", value: session.token }],
			update: { expiresAt: new Date(0) },
		});
		expect(await internalAdapter.findSession(session.token)).toBeNull();
	});

	it("reads the original ID from older JSON only when the spelling is unambiguous", async () => {
		const store = new Map<string, string>();
		const { auth } = await setup(createStringSecondaryStorage(store));
		const { internalAdapter } = await auth.$context;
		const session = await internalAdapter.createSession(userId);
		const user = await internalAdapter.findUserById(userId);
		expect(user?.id).toBe(userId);
		store.set(session.token, JSON.stringify({ session, user }));
		expect(await internalAdapter.findSession(session.token)).toMatchObject({
			session: { userId },
			user: { id: userId },
		});
		store.set(
			session.token,
			JSON.stringify({ session, user: { ...user, id: otherId } }),
		);
		expect(await internalAdapter.findSession(session.token)).toBeNull();

		// Older refreshes serialized both IDs as dates, losing the original spelling.
		store.set(
			session.token,
			JSON.stringify({
				session: { ...session, userId: otherId },
				user: { ...user, id: otherId },
			}),
		);
		expect(await internalAdapter.findSession(session.token)).toBeNull();
		expect(await internalAdapter.findSessions([session.token])).toEqual([]);
		expect(
			await internalAdapter.updateSession(session.token, {
				userAgent: "updated",
			}),
		).toBeNull();
	});
});

describe("secondary storage - session cache consistency", () => {
	it.each(["string", "object"])(
		"preserves a timestamp-shaped token in the session and index in %s storage",
		async (format) => {
			const store = new Map<string, string>();
			const secondaryStorage = createStringSecondaryStorage(store);
			if (format === "object") {
				secondaryStorage.get = (key) => JSON.parse(store.get(key) ?? "null");
			}
			const { auth, testUser } = await getTestInstance({ secondaryStorage });
			const { internalAdapter } = await auth.$context;
			const { user } = (await internalAdapter.findUserByEmail(testUser.email))!;
			const token = "2025-01-02T03:04:05Z";
			await internalAdapter.createSession(user.id, false, { token }, true);

			expect(
				await internalAdapter.updateSession(token, { userAgent: "updated" }),
			).toMatchObject({
				token,
				userAgent: "updated",
				expiresAt: expect.any(Date),
			});
			expect(await internalAdapter.listSessions(user.id)).toContainEqual(
				expect.objectContaining({ token, userAgent: "updated" }),
			);
			const original = store.get(token)!;
			const cached = JSON.parse(original);
			expect(cached.session.token).toBe(token);
			cached.session.token = "2025-01-02T03:04:05.000Z";
			store.set(token, JSON.stringify(cached));
			expect(await internalAdapter.findSession(token)).toBeNull();

			store.set(token, original);
			await internalAdapter.deleteSession(token);
			expect(store.has(token)).toBe(false);
			expect(
				JSON.parse(store.get(`active-sessions-${user.id}`) ?? "[]"),
			).not.toContainEqual(expect.objectContaining({ token }));
		},
	);

	it("keeps distinct tokens for the same instant when storage revives dates", async () => {
		const store = new Map<string, unknown>();
		const { auth, testUser } = await getTestInstance({
			secondaryStorage: createParsedSecondaryStorage(store),
		});
		const { adapter, internalAdapter } = await auth.$context;
		const { user } = (await internalAdapter.findUserByEmail(testUser.email))!;
		const first = "2025-01-02T03:04:05Z";
		const second = "2025-01-02T03:04:05.000Z";
		const index = `active-sessions-${user.id}`;
		store.clear();
		await runWithTransaction(adapter, () =>
			internalAdapter.createSession(user.id, false, { token: first }, true),
		);
		await internalAdapter.createSession(
			user.id,
			false,
			{ token: second },
			true,
		);

		expect(store.get(index)).toEqual([
			expect.objectContaining({ token: new Date(first) }),
			expect.objectContaining({ token: new Date(second) }),
		]);
		const listTokens = async () =>
			(await internalAdapter.listSessions(user.id)).map(({ token }) => token);
		expect((await listTokens()).sort()).toEqual([second, first]);
		expect(
			await internalAdapter.updateSession(first, { userAgent: "updated" }),
		).toMatchObject({ token: first, userAgent: "updated" });
		expect((await listTokens()).sort()).toEqual([second, first]);

		await internalAdapter.deleteSession(first);
		expect(store.has(first)).toBe(false);
		expect(await listTokens()).toEqual([second]);
		await internalAdapter.deleteUserSessions(user.id);
		expect(store.has(second)).toBe(false);
		expect(store.has(index)).toBe(false);
	});

	it("does not infer a literal token from an older date-only record or index", async () => {
		const store = new Map<string, unknown>();
		const { auth, testUser } = await getTestInstance({
			secondaryStorage: createParsedSecondaryStorage(store),
		});
		const { internalAdapter } = await auth.$context;
		const { user } = (await internalAdapter.findUserByEmail(testUser.email))!;
		const token = "2025-01-02T03:04:05.000Z";
		const session = await internalAdapter.createSession(
			user.id,
			false,
			{ token },
			true,
		);
		const index = `active-sessions-${user.id}`;
		store.set(index, [
			{ token: new Date(token), expiresAt: session.expiresAt.getTime() },
		]);
		expect(await internalAdapter.findSession(token)).toMatchObject({
			session: { token },
		});
		expect(await internalAdapter.listSessions(user.id)).toEqual([]);

		store.set(token, { session: { ...session, token: new Date(token) }, user });
		expect(await internalAdapter.findSession(token)).toBeNull();
	});

	it("restores cached timestamps with UTC offsets for session updates and their hooks", async () => {
		const after = vi.fn();
		const store = new Map<string, string>();
		const { auth, signInWithTestUser } = await getTestInstance({
			secondaryStorage: createStringSecondaryStorage(store),
			databaseHooks: { session: { update: { after } } },
		});
		const { headers } = await signInWithTestUser();
		const { internalAdapter } = await auth.$context;
		const { session } = (await auth.api.getSession({ headers }))!;
		const cached = JSON.parse(store.get(session.token)!) as {
			session: Record<"createdAt" | "updatedAt" | "expiresAt", string>;
		};
		for (const field of ["createdAt", "updatedAt", "expiresAt"] as const) {
			cached.session[field] = cached.session[field].replace(/Z$/, "+00:00");
		}
		store.set(session.token, JSON.stringify(cached));

		const updated = await internalAdapter.updateSession(session.token, {
			ipAddress: "192.0.2.1",
		});
		const expected = {
			token: session.token,
			ipAddress: "192.0.2.1",
			createdAt: new Date(session.createdAt),
			updatedAt: new Date(session.updatedAt),
			expiresAt: new Date(session.expiresAt),
		};
		expect(updated).toMatchObject(expected);
		expect(after).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining(expected),
			undefined,
		);
	});

	it("keeps the generation on a session issued by device authorization", async () => {
		const store = new Map<string, string>();
		const storage = createStringSecondaryStorage(store);
		const set = vi.fn(storage.set);
		const { auth, signInWithTestUser } = await getTestInstance({
			secondaryStorage: { ...storage, set },
			plugins: [deviceAuthorization()],
		});
		const { user } = await signInWithTestUser();
		const { internalAdapter } = await auth.$context;
		await internalAdapter.deleteUserSessions(user.id);
		const { headers } = await signInWithTestUser();
		const { device_code, user_code } = await auth.api.deviceCode({
			body: { client_id: "test-client" },
		});
		await auth.api.deviceVerify({ query: { user_code }, headers });
		await auth.api.deviceApprove({ body: { userCode: user_code }, headers });

		const result = await auth.api.deviceToken({
			body: {
				grant_type: "urn:ietf:params:oauth:grant-type:device_code",
				device_code,
				client_id: "test-client",
			},
		});
		expect(result).toHaveProperty("access_token");
		if (!("access_token" in result)) return;
		const token = result.access_token;
		expect(set.mock.calls.filter(([key]) => key === token)).toHaveLength(1);
		const { epoch, seq } = safeJSONParse<{ epoch: string; seq: number }>(
			store.get(`revoked-sessions-gen-${user.id}`),
		)!;
		expect(JSON.parse(store.get(token)!)).toMatchObject({
			revocation: { epoch, seq },
			session: { token },
		});
	});

	it("keeps the newer generation when bulk revocations complete out of order", async () => {
		const store = new Map<string, string>();
		const firstAdvanced = Promise.withResolvers<void>();
		const releaseFirst = Promise.withResolvers<void>();
		const { auth, testUser } = await getTestInstance({
			secondaryStorage: {
				...createStringSecondaryStorage(store),
				async compareAndSet(key, expected, value) {
					if ((store.get(key) ?? null) !== expected) return false;
					store.set(key, value);
					if (JSON.parse(value).seq === 1) {
						firstAdvanced.resolve();
						await releaseFirst.promise;
					}
					return true;
				},
			},
		});
		const { internalAdapter } = await auth.$context;
		const user = (await internalAdapter.findUserByEmail(testUser.email))!.user;
		const old = await internalAdapter.createSession(user.id);
		store.delete(`active-sessions-${user.id}`);

		const first = internalAdapter.deleteUserSessions(user.id);
		await firstAdvanced.promise;
		try {
			const between = await internalAdapter.createSession(user.id);
			store.delete(`active-sessions-${user.id}`);
			await internalAdapter.deleteUserSessions(user.id);
			const after = await internalAdapter.createSession(user.id);
			const key = `revoked-sessions-gen-${user.id}`;
			const newest = store.get(key);
			expect(newest && JSON.parse(newest)).toMatchObject({ seq: 2 });
			releaseFirst.resolve();
			await first;

			expect(store.get(key)).toBe(newest);
			expect(store.has(old.token)).toBe(true);
			expect(store.has(between.token)).toBe(true);
			await expect(
				internalAdapter.findSessions([old.token, between.token, after.token]),
			).resolves.toMatchObject([{ session: { token: after.token } }]);
		} finally {
			releaseFirst.resolve();
			await first;
		}
	});

	it("mints a fresh epoch without compareAndSet so a delayed revocation write cannot reactivate a revoked session", async () => {
		const store = new Map<string, string>();
		const delayedSetStarted = Promise.withResolvers<void>();
		const releaseDelayedSet = Promise.withResolvers<void>();

		const { auth: authA, testUser } = await getTestInstance({
			secondaryStorage: createStringSecondaryStorage(store),
		});
		const { auth: authB } = await getTestInstance({
			secondaryStorage: {
				...createStringSecondaryStorage(store),
				async set(key, value) {
					if (key.startsWith("revoked-sessions-gen-")) {
						delayedSetStarted.resolve();
						await releaseDelayedSet.promise;
					}
					store.set(key, value);
				},
			},
		});

		const { internalAdapter: adapterA } = await authA.$context;
		const { internalAdapter: adapterB } = await authB.$context;
		const user = (await adapterA.findUserByEmail(testUser.email))!.user;
		const genKey = `revoked-sessions-gen-${user.id}`;

		// Establish initial generation (seq 1).
		await adapterA.deleteUserSessions(user.id);
		expect(JSON.parse(store.get(genKey)!)).toMatchObject({ seq: 1 });

		// Instance B reads seq 1 and prepares a seq 2 write, then stalls before storing it.
		const delayedRevocation = adapterB.deleteUserSessions(user.id);
		await delayedSetStarted.promise;
		try {
			// Meanwhile Instance A advances to seq 2, issues a session at that generation,
			// and then revokes it by advancing to seq 3.
			await adapterA.deleteUserSessions(user.id);
			const intermediate = await adapterA.createSession(user.id);
			const intermediateGen = JSON.parse(store.get(genKey)!);
			expect(intermediateGen).toMatchObject({ seq: 2 });
			// Drop from the active-session index so liveness relies on the generation check.
			store.delete(`active-sessions-${user.id}`);

			await adapterA.deleteUserSessions(user.id);
			expect(JSON.parse(store.get(genKey)!)).toMatchObject({ seq: 3 });

			// Release Instance B's delayed seq 2 write, overwriting seq 3.
			releaseDelayedSet.resolve();
			await delayedRevocation;

			const overwritten = JSON.parse(store.get(genKey)!);
			expect(overwritten.seq).toBe(2);
			expect(overwritten.epoch).not.toBe(intermediateGen.epoch);
			expect(store.has(intermediate.token)).toBe(true);
			await expect(
				adapterA.findSession(intermediate.token),
			).resolves.toBeNull();
			await expect(
				adapterA.findSessions([intermediate.token]),
			).resolves.toEqual([]);
		} finally {
			releaseDelayedSet.resolve();
			await delayedRevocation;
		}
	});

	/** @see SecondaryStorage.compareAndSet */
	it("retries the revocation generation when another process advances it first", async () => {
		const store = new Map<string, string>();
		const ttls = new Map<string, number | undefined>();
		const storage = withCompareAndSet(store, undefined, ttls);
		const { auth, testUser } = await getTestInstance({
			secondaryStorage: storage,
		});
		const { internalAdapter } = await auth.$context;
		const user = (await internalAdapter.findUserByEmail(testUser.email))!.user;
		const old = await internalAdapter.createSession(user.id);
		const key = `revoked-sessions-gen-${user.id}`;
		const otherExpiresAt = Date.now() + 30 * 24 * 60 * 60 * 1000;
		const competing = JSON.stringify({
			epoch: "other",
			seq: 5,
			expiresAt: otherExpiresAt,
		});
		const compareAndSet = vi.mocked(storage.compareAndSet!);
		const atomic = compareAndSet.getMockImplementation()!;
		compareAndSet.mockImplementationOnce(async (...args) => {
			// Another process advances the generation after this one read it.
			store.set(key, competing);
			return atomic(...args);
		});

		await internalAdapter.deleteUserSessions(user.id);

		expect(compareAndSet.mock.calls.map((call) => call.slice(0, 2))).toEqual([
			[key, null],
			[key, competing],
		]);
		expect(JSON.parse(store.get(key)!)).toEqual({
			epoch: "other",
			seq: 6,
			expiresAt: otherExpiresAt,
		});
		expect(ttls.get(key)).toBe(Math.ceil((otherExpiresAt - Date.now()) / 1000));
		store.set(
			old.token,
			JSON.stringify({ session: old, user, revocation: null }),
		);
		const after = await internalAdapter.createSession(user.id);
		expect(JSON.parse(store.get(after.token)!)).toMatchObject({
			revocation: { epoch: "other", seq: 6 },
		});
		await expect(
			internalAdapter.findSessions([old.token, after.token]),
		).resolves.toMatchObject([{ session: { token: after.token } }]);
	});

	it("fails the revocation when the generation changes on every attempt", async () => {
		const store = new Map<string, string>();
		const storage = withCompareAndSet(store);
		vi.mocked(storage.compareAndSet!).mockResolvedValue(false);
		const { auth, testUser } = await getTestInstance({
			secondaryStorage: storage,
		});
		const { internalAdapter } = await auth.$context;
		const user = (await internalAdapter.findUserByEmail(testUser.email))!.user;
		await internalAdapter.createSession(user.id);

		await expect(internalAdapter.deleteUserSessions(user.id)).rejects.toThrow(
			"Secondary storage revocation generation changed on every attempt",
		);
		expect(storage.compareAndSet).toHaveBeenCalledTimes(10);
	});

	it("compares the stored generation when get returns parsed JSON", async () => {
		const store = new Map<string, unknown>();
		const parsed = createParsedSecondaryStorage(store);
		const compareAndSet = vi.fn(
			async (key: string, expected: string | null, value: string) => {
				const current = store.has(key) ? JSON.stringify(store.get(key)) : null;
				if (current !== expected) return false;
				store.set(key, JSON.parse(value));
				return true;
			},
		);
		const { auth, testUser } = await getTestInstance({
			secondaryStorage: { ...parsed, compareAndSet },
		});
		const { internalAdapter } = await auth.$context;
		const user = (await internalAdapter.findUserByEmail(testUser.email))!.user;

		await internalAdapter.deleteUserSessions(user.id);
		await internalAdapter.deleteUserSessions(user.id);

		expect(compareAndSet).toHaveBeenCalledTimes(2);
		expect(store.get(`revoked-sessions-gen-${user.id}`)).toMatchObject({
			seq: 2,
		});
	});

	it("applies the legacy cutoff only to unstamped sessions", async () => {
		const store = new Map<string, string>();
		const { auth, signInWithTestUser } = await getTestInstance({
			secondaryStorage: createStringSecondaryStorage(store),
		});
		const { user } = await signInWithTestUser();
		const { internalAdapter } = await auth.$context;
		const createdAt = new Date(Date.now() - 10_000);
		await internalAdapter.deleteUserSessions(user.id);
		const stamped = await internalAdapter.createSession(user.id, false, {
			createdAt,
		});
		const legacy = await internalAdapter.createSession(user.id, false, {
			createdAt,
		});
		const parsed = safeJSONParse<{ session: Session; user: unknown }>(
			store.get(legacy.token),
		)!;
		store.set(
			legacy.token,
			JSON.stringify({ session: parsed.session, user: parsed.user }),
		);

		await expect(internalAdapter.findSession(legacy.token)).resolves.toBeNull();
		await expect(
			internalAdapter.findSession(stamped.token),
		).resolves.toMatchObject({
			session: { createdAt, token: stamped.token },
		});
	});

	it("discards the pending generation and replacement when a transaction rolls back", async () => {
		const store = new Map<string, string>();
		const { auth, signInWithTestUser } = await getTestInstance(
			{ secondaryStorage: createStringSecondaryStorage(store) },
			{ transaction: true },
		);
		const { internalAdapter, adapter } = await auth.$context;
		const { user } = await signInWithTestUser();
		const original = await internalAdapter.createSession(user.id);
		const keys = [...store.keys()];

		await expect(
			runWithTransaction(adapter, async () => {
				await internalAdapter.deleteUserSessions(user.id);
				const replacement = await internalAdapter.createSession(user.id);
				expect(store.has(`pending-session-${replacement.token}`)).toBe(true);
				expect(store.has(replacement.token)).toBe(false);
				throw new Error("cancel transaction");
			}),
		).rejects.toThrow("cancel transaction");

		expect([...store.keys()]).toEqual(keys);
		await expect(
			internalAdapter.findSession(original.token),
		).resolves.toMatchObject({
			session: { token: original.token },
		});
		const next = await internalAdapter.createSession(user.id);
		expect(store.has(next.token)).toBe(true);
	});

	it.each([
		{ name: "secondary storage only", session: {}, staged: true },
		{
			name: "database fallback",
			session: { storeSessionInDatabase: true },
			staged: false,
		},
		{
			name: "preserved database sessions",
			session: {
				storeSessionInDatabase: true,
				preserveSessionInDatabase: true,
			},
			staged: true,
		},
	])(
		"publishes a session created in a transaction only after commit ($name)",
		async ({ session, staged }) => {
			const store = new Map<string, string>();
			const { auth, signInWithTestUser } = await getTestInstance(
				{ secondaryStorage: createStringSecondaryStorage(store), session },
				{ transaction: true },
			);
			const { internalAdapter, adapter } = await auth.$context;
			const { user } = await signInWithTestUser();
			const keys = [...store.keys()];
			let rolledBack: Session | undefined;

			await expect(
				runWithTransaction(adapter, async () => {
					rolledBack = await internalAdapter.createSession(user.id);
					expect(store.has(rolledBack.token)).toBe(false);
					expect(store.has(`pending-session-${rolledBack.token}`)).toBe(staged);
					throw new Error("cancel transaction");
				}),
			).rejects.toThrow("cancel transaction");

			expect([...store.keys()]).toEqual(keys);
			await expect(
				internalAdapter.findSession(rolledBack!.token),
			).resolves.toBeNull();

			const committed = await runWithTransaction(adapter, () =>
				internalAdapter.createSession(user.id),
			);
			expect(store.has(`pending-session-${committed.token}`)).toBe(false);
			await expect(
				internalAdapter.findSession(committed.token),
			).resolves.toMatchObject({ session: { token: committed.token } });
		},
	);

	it.each(["deleteSession", "deleteSessions"] as const)(
		"commits %s to the database before evicting the cache",
		async (method) => {
			const store = new Map<string, string>();
			const storage = createStringSecondaryStorage(store);
			const deleteKey = vi.fn(storage.delete);
			const { auth, db, signInWithTestUser } = await getTestInstance(
				{
					secondaryStorage: { ...storage, delete: deleteKey },
					session: { storeSessionInDatabase: true },
				},
				{ transaction: true },
			);
			const { adapter, internalAdapter } = await auth.$context;
			const { user } = await signInWithTestUser();
			const { token } = await internalAdapter.createSession(user.id);
			const where = [{ field: "token", value: token }];
			deleteKey.mockImplementation(async (key) => {
				if (key === token)
					await expect(
						db.findOne({ model: "session", where }),
					).resolves.toBeNull();
				await storage.delete(key);
			});

			await runWithTransaction(adapter, async () => {
				if (method === "deleteSession")
					await internalAdapter.deleteSession(token);
				else await internalAdapter.deleteSessions([token]);
				expect(store.has(token)).toBe(true);
				expect(deleteKey).not.toHaveBeenCalled();
			});

			expect(deleteKey).toHaveBeenCalledWith(token);
			await expect(internalAdapter.findSession(token)).resolves.toBeNull();
		},
	);

	it.each(["update", "refresh"] as const)(
		"keeps a removed token invalid during an in-flight cache %s",
		async (operation) => {
			const store = new Map<string, string>();
			const storage = createStringSecondaryStorage(store);
			const publishing = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			let pauseToken: string | undefined;
			const { auth, signInWithTestUser } = await getTestInstance({
				secondaryStorage: {
					...storage,
					async set(key, value, ttl) {
						if (key === pauseToken) {
							pauseToken = undefined;
							publishing.resolve();
							await release.promise;
						}
						await storage.set(key, value, ttl);
					},
				},
				session: { storeSessionInDatabase: true },
			});
			const { internalAdapter } = await auth.$context;
			const { user } = await signInWithTestUser();
			const { token } = await internalAdapter.createSession(user.id);
			pauseToken = token;
			const write =
				operation === "update"
					? internalAdapter.updateSession(token, { userAgent: "updated" })
					: internalAdapter.updateUser(user.id, { name: "Updated" });
			await publishing.promise;
			try {
				await internalAdapter.deleteSession(token);
				expect(store.has(token)).toBe(false);
			} finally {
				release.resolve();
			}
			const result = await write;
			if (operation === "update") expect(result).toBeNull();
			expect(store.has(token)).toBe(false);
			await expect(internalAdapter.findSession(token)).resolves.toBeNull();
		},
	);

	it("never mirrors an update that found no database row", async () => {
		const store = new Map<string, string>();
		const { auth, db, signInWithTestUser } = await getTestInstance({
			secondaryStorage: createStringSecondaryStorage(store),
			session: { storeSessionInDatabase: true },
		});
		const { internalAdapter } = await auth.$context;
		const { user } = await signInWithTestUser();
		const { token } = await internalAdapter.createSession(user.id);
		const cached = store.get(token);
		expect(cached).toBeDefined();
		await db.delete({
			model: "session",
			where: [{ field: "token", value: token }],
		});

		await expect(
			internalAdapter.updateSession(token, { userAgent: "updated" }),
		).resolves.toBeNull();
		expect(store.get(token)).toBe(cached);
	});

	it("mirrors later committed session updates when an update.after hook throws", async () => {
		const store = new Map<string, string>();
		const hookError = new Error("session update.after hook failed");
		const { auth, db, signInWithTestUser } = await getTestInstance(
			{
				secondaryStorage: createStringSecondaryStorage(store),
				session: { storeSessionInDatabase: true },
				databaseHooks: {
					session: {
						update: {
							async after(session) {
								if (session.userAgent === "first update") throw hookError;
							},
						},
					},
				},
			},
			{ transaction: true },
		);
		const { user } = await signInWithTestUser();
		const { adapter, internalAdapter } = await auth.$context;
		const first = await internalAdapter.createSession(user.id);
		const second = await internalAdapter.createSession(user.id);

		await expect(
			runWithTransaction(adapter, async () => {
				await internalAdapter.updateSession(first.token, {
					userAgent: "first update",
				});
				await internalAdapter.updateSession(second.token, {
					userAgent: "second update",
				});
			}),
		).rejects.toBe(hookError);

		await expect(
			db.findOne({
				model: "session",
				where: [{ field: "token", value: second.token }],
			}),
		).resolves.toMatchObject({ userAgent: "second update" });
		expect(
			safeJSONParse<{ session: Session }>(store.get(second.token)),
		).toMatchObject({
			session: { userAgent: "second update" },
		});
	});

	it("does not extend an ended row when audit sessions are preserved", async () => {
		const store = new Map<string, string>();
		const { auth, db, signInWithTestUser } = await getTestInstance({
			secondaryStorage: createStringSecondaryStorage(store),
			session: {
				storeSessionInDatabase: true,
				preserveSessionInDatabase: true,
			},
		});
		const { internalAdapter } = await auth.$context;
		const { user } = await signInWithTestUser();
		const { token } = await internalAdapter.createSession(user.id);
		const where = [{ field: "token", value: token }];
		const endedAt = new Date(Date.now() - 10_000);
		await db.update({
			model: "session",
			where,
			update: { expiresAt: endedAt },
		});

		await expect(
			internalAdapter.updateSession(token, {
				expiresAt: new Date(Date.now() + 60_000),
			}),
		).resolves.toBeNull();
		await expect(
			db.findOne({ model: "session", where }),
		).resolves.toMatchObject({
			expiresAt: endedAt,
		});
	});

	it("ignores an expired payload while the cache key still exists", async () => {
		const store = new Map<string, string>();
		const { auth, signInWithTestUser } = await getTestInstance({
			secondaryStorage: createStringSecondaryStorage(store),
		});
		const { internalAdapter } = await auth.$context;
		const { user } = await signInWithTestUser();
		const { token, userId } = await internalAdapter.createSession(user.id);
		const payload = safeJSONParse<{ session: Session }>(store.get(token));
		expect(payload).not.toBeNull();
		payload!.session.expiresAt = new Date(Date.now() - 1);
		store.set(token, JSON.stringify(payload));

		await expect(internalAdapter.findSession(token)).resolves.toBeNull();
		await expect(internalAdapter.findSessions([token])).resolves.toEqual([]);
		const listed = await internalAdapter.listSessions(userId);
		expect(listed.map((session) => session.token)).not.toContain(token);
		expect(store.has(token)).toBe(true);
	});

	it("refreshes cached sessions with the current database user", async () => {
		const store = new Map<string, string>();
		const { auth, db, signInWithTestUser } = await getTestInstance({
			secondaryStorage: createStringSecondaryStorage(store),
		});
		const { user } = await signInWithTestUser();
		const { internalAdapter } = await auth.$context;
		const { token } = await internalAdapter.createSession(user.id);
		await db.update({
			model: "user",
			where: [{ field: "id", value: user.id }],
			update: { name: "Current name" },
		});

		await internalAdapter.refreshUserSessions(user);

		await expect(internalAdapter.findSession(token)).resolves.toMatchObject({
			user: { name: "Current name" },
		});
	});
});

/**
 * @see https://github.com/better-auth/better-auth/issues/11713
 */
describe("secondary storage - bulk session cache eviction", () => {
	it.each([
		{ storeSessionInDatabase: true, preserveSessionInDatabase: false },
		{ storeSessionInDatabase: true, preserveSessionInDatabase: true },
		{ storeSessionInDatabase: false, preserveSessionInDatabase: false },
	])("matches single lookup after eviction with %o", async (sessionOptions) => {
		const store = new Map<string, string>();
		const { auth, signInWithTestUser } = await getTestInstance({
			secondaryStorage: createStringSecondaryStorage(store),
			session: sessionOptions,
		});
		const { user } = await signInWithTestUser();
		const { internalAdapter } = await auth.$context;
		const session = await internalAdapter.createSession(user.id);
		expect(store.has(session.token)).toBe(true);
		expect(await internalAdapter.findSessions([session.token])).toHaveLength(1);

		store.clear();

		const single = await internalAdapter.findSession(session.token);
		const fallbackEnabled =
			sessionOptions.storeSessionInDatabase &&
			!sessionOptions.preserveSessionInDatabase;
		if (fallbackEnabled) {
			expect(single?.session.token).toBe(session.token);
		} else {
			expect(single).toBeNull();
		}
		expect(
			(await internalAdapter.findSessions([session.token])).map(
				(result) => result.session.token,
			),
		).toEqual(single ? [single.session.token] : []);
	});

	it("combines cached and database sessions while respecting expiration", async () => {
		const store = new Map<string, string>();
		const { auth, signInWithTestUser } = await getTestInstance({
			secondaryStorage: createStringSecondaryStorage(store),
			session: { storeSessionInDatabase: true },
		});
		const { user } = await signInWithTestUser();
		const { adapter, internalAdapter } = await auth.$context;
		const cached = await internalAdapter.createSession(user.id);
		const evicted = await internalAdapter.createSession(user.id);
		const expired = await internalAdapter.createSession(user.id);
		await adapter.update({
			model: "session",
			where: [{ field: "token", value: expired.token }],
			update: { expiresAt: new Date(Date.now() - 60_000) },
		});
		store.delete(evicted.token);
		store.delete(expired.token);
		const tokens = [cached.token, evicted.token, expired.token, evicted.token];

		const active = await internalAdapter.findSessions(tokens, {
			onlyActiveSessions: true,
		});
		expect(active.map(({ session }) => session.token).sort()).toEqual(
			[cached.token, evicted.token].sort(),
		);
		const all = await internalAdapter.findSessions(tokens);
		expect(all.map(({ session }) => session.token).sort()).toEqual(
			[cached.token, evicted.token, expired.token].sort(),
		);
	});

	it.each([true, false])(
		"returns sessions once in input order (secondary storage: %s)",
		async (secondaryStorageEnabled) => {
			const store = new Map<string, string>();
			const { auth, signInWithTestUser } = await getTestInstance({
				secondaryStorage: secondaryStorageEnabled
					? createStringSecondaryStorage(store)
					: undefined,
				session: { storeSessionInDatabase: true },
			});
			const { user } = await signInWithTestUser();
			const { internalAdapter } = await auth.$context;
			const first = await internalAdapter.createSession(user.id);
			const second = await internalAdapter.createSession(user.id);
			const third = await internalAdapter.createSession(user.id);
			store.delete(first.token);
			store.delete(third.token);

			const sessions = await internalAdapter.findSessions([
				third.token,
				second.token,
				first.token,
				third.token,
				"missing-session",
			]);
			expect(sessions.map(({ session }) => session.token)).toEqual([
				third.token,
				second.token,
				first.token,
			]);
		},
	);

	it.each([true, false])(
		"returns every requested session beyond the default query limit (secondary storage: %s)",
		async (secondaryStorageEnabled) => {
			const store = new Map<string, string>();
			const { auth, signInWithTestUser } = await getTestInstance({
				secondaryStorage: secondaryStorageEnabled
					? createStringSecondaryStorage(store)
					: undefined,
				session: { storeSessionInDatabase: true },
				advanced: { database: { defaultFindManyLimit: 1 } },
			});
			const { user } = await signInWithTestUser();
			const { internalAdapter } = await auth.$context;
			const first = await internalAdapter.createSession(user.id);
			const second = await internalAdapter.createSession(user.id);
			store.clear();

			const sessions = await internalAdapter.findSessions([
				first.token,
				second.token,
			]);
			expect(sessions.map(({ session }) => session.token)).toEqual([
				first.token,
				second.token,
			]);
		},
	);

	it("falls back for a stale expiry and rejects corrupt or tombstoned entries", async () => {
		const store = new Map<string, string>();
		const { auth, signInWithTestUser } = await getTestInstance({
			secondaryStorage: createStringSecondaryStorage(store),
			session: { storeSessionInDatabase: true },
		});
		const { user } = await signInWithTestUser();
		const { internalAdapter } = await auth.$context;
		const corrupt = await internalAdapter.createSession(user.id);
		const refreshed = await internalAdapter.createSession(user.id);
		const tombstoned = await internalAdapter.createSession(user.id);
		store.set(corrupt.token, "invalid-json");
		for (const session of [refreshed, tombstoned]) {
			const payload = safeJSONParse<{ session: Session }>(
				store.get(session.token),
			);
			expect(payload).not.toBeNull();
			payload!.session.expiresAt = new Date(Date.now() - 60_000);
			store.set(session.token, JSON.stringify(payload));
		}
		store.set(`revoked-session-${tombstoned.token}`, "1");

		await expect(
			internalAdapter.findSessions(
				[corrupt.token, refreshed.token, tombstoned.token],
				{ onlyActiveSessions: true },
			),
		).resolves.toMatchObject([
			{ session: { token: refreshed.token, expiresAt: refreshed.expiresAt } },
		]);
		await expect(
			internalAdapter.findSession(refreshed.token),
		).resolves.toMatchObject({
			session: { token: refreshed.token, expiresAt: refreshed.expiresAt },
		});
		await expect(
			internalAdapter.findSession(tombstoned.token),
		).resolves.toBeNull();
	});

	it.each([true, false])(
		"keeps valid sessions when a database session has no user (secondary storage: %s)",
		async (secondaryStorageEnabled) => {
			const store = new Map<string, string>();
			const { auth, signInWithTestUser } = await getTestInstance({
				database: memoryAdapter({
					user: [],
					account: [],
					session: [],
					verification: [],
				}),
				secondaryStorage: secondaryStorageEnabled
					? createStringSecondaryStorage(store)
					: undefined,
				session: { storeSessionInDatabase: true },
			});
			const { user } = await signInWithTestUser();
			const { adapter, internalAdapter } = await auth.$context;
			const cached = await internalAdapter.createSession(user.id);
			const evicted = await internalAdapter.createSession(user.id);
			const deletedUser = await internalAdapter.createUser(
				{
					name: "Deleted user",
					email: "deleted@test.com",
				},
				{ method: "test" },
			);
			const orphaned = await internalAdapter.createSession(deletedUser.id);
			await adapter.delete({
				model: "user",
				where: [{ field: "id", value: deletedUser.id }],
			});
			store.delete(evicted.token);
			store.delete(orphaned.token);
			expect(
				await adapter.findOne({
					model: "session",
					where: [{ field: "token", value: orphaned.token }],
				}),
			).not.toBeNull();
			expect(await internalAdapter.findSession(orphaned.token)).toBeNull();

			const sessions = await internalAdapter.findSessions([
				cached.token,
				evicted.token,
				orphaned.token,
			]);
			expect(sessions.map(({ session }) => session.token).sort()).toEqual(
				[cached.token, evicted.token].sort(),
			);
		},
	);
});

describe("secondary storage - storeSessionInDatabase", () => {
	describe("preserveSessionInDatabase: false", async () => {
		const store = new Map<string, string>();

		const { client, signInWithTestUser } = await getTestInstance({
			secondaryStorage: createStringSecondaryStorage(store),
			session: {
				storeSessionInDatabase: true,
				preserveSessionInDatabase: false,
			},
			rateLimit: {
				enabled: false,
			},
		});

		beforeEach(() => {
			store.clear();
		});

		it("should not return a revoked session when it is deleted from both storages", async () => {
			const { headers } = await signInWithTestUser();

			const s1 = await client.getSession({ fetchOptions: { headers } });
			expect(s1.data).not.toBeNull();
			const token = s1.data!.session.token;

			expect(store.has(token)).toBe(true);

			const revoke = await client.revokeSession({
				fetchOptions: { headers },
				token,
			});
			expect(revoke.data?.status).toBe(true);

			expect(store.has(token)).toBe(false);

			// Revoke deletes from both secondary storage and database,
			// so the session should not be usable
			const after = await client.getSession({ fetchOptions: { headers } });
			expect(after.data).toBeNull();
		});
	});

	describe("preserveSessionInDatabase: true", async () => {
		const store = new Map<string, string>();

		const { client, signInWithTestUser } = await getTestInstance({
			secondaryStorage: createStringSecondaryStorage(store),
			session: {
				storeSessionInDatabase: true,
				preserveSessionInDatabase: true,
			},
			rateLimit: {
				enabled: false,
			},
		});

		beforeEach(() => {
			store.clear();
		});

		it("should not return a revoked session even if it exists in database", async () => {
			const { headers } = await signInWithTestUser();

			const s1 = await client.getSession({ fetchOptions: { headers } });
			expect(s1.data).not.toBeNull();
			const token = s1.data!.session.token;

			// Session should exist in secondary storage
			expect(store.has(token)).toBe(true);

			// Revoke the session
			const revoke = await client.revokeSession({
				fetchOptions: { headers },
				token,
			});
			expect(revoke.data?.status).toBe(true);

			// Session should be removed from secondary storage
			expect(store.has(token)).toBe(false);

			// Session should NOT be usable anymore, even though it's preserved in database
			const after = await client.getSession({ fetchOptions: { headers } });
			expect(after.data).toBeNull();
		});

		it("runs the session-delete hook and marks the preserved row ended", async () => {
			const store = new Map<string, string>();
			const deletedSessionIds: string[] = [];

			const { auth, client, db, signInWithTestUser } = await getTestInstance({
				secondaryStorage: createStringSecondaryStorage(store),
				session: {
					storeSessionInDatabase: true,
					preserveSessionInDatabase: true,
				},
				databaseHooks: {
					session: {
						delete: {
							before: async (session) => {
								deletedSessionIds.push(session.id);
							},
						},
					},
				},
				rateLimit: { enabled: false },
			});

			const { headers } = await signInWithTestUser();
			const token = (await client.getSession({ fetchOptions: { headers } }))
				.data!.session.token;

			await client.revokeSession({ fetchOptions: { headers }, token });

			// The hook fires even though the row is preserved, so OAuth token
			// revocation and back-channel logout run on session end.
			expect(deletedSessionIds).toHaveLength(1);

			// The row is kept for audit but marked ended, so session-row liveness
			// checks (introspection, /userinfo) treat bound tokens as inactive.
			const preserved = await db.findOne<{ id: string; expiresAt: Date }>({
				model: "session",
				where: [{ field: "token", value: token }],
			});
			expect(preserved).not.toBeNull();
			expect(new Date(preserved!.expiresAt).getTime()).toBeLessThanOrEqual(
				Date.now(),
			);

			// Ending an already-ended session must not re-fire the hook. The
			// preserved row outlives the session, so a repeat delete would
			// otherwise re-dispatch back-channel logout.
			await (await auth.$context).internalAdapter.deleteSession(token);
			expect(deletedSessionIds).toHaveLength(1);
		});

		it("evicts cached sessions even when the audit-row update fails outside a transaction", async () => {
			const store = new Map<string, string>();
			const { auth, client, signInWithTestUser } = await getTestInstance({
				secondaryStorage: createStringSecondaryStorage(store),
				session: {
					storeSessionInDatabase: true,
					preserveSessionInDatabase: true,
				},
				rateLimit: { enabled: false },
			});
			const ctx = await auth.$context;

			// 1. deleteSession still evicts secondary storage and rethrows the DB error.
			const { headers: headers1 } = await signInWithTestUser();
			const token1 = (
				await client.getSession({ fetchOptions: { headers: headers1 } })
			).data!.session.token;
			expect(store.has(token1)).toBe(true);

			vi.spyOn(ctx.adapter, "updateMany").mockRejectedValueOnce(
				new Error("db unavailable"),
			);
			await expect(ctx.internalAdapter.deleteSession(token1)).rejects.toThrow(
				"db unavailable",
			);
			expect(store.has(token1)).toBe(false);
			await expect(ctx.internalAdapter.findSession(token1)).resolves.toBeNull();

			// 2. /sign-out swallows the DB error, but the session cannot be replayed.
			const { headers: headers2 } = await signInWithTestUser();
			const token2 = (
				await client.getSession({ fetchOptions: { headers: headers2 } })
			).data!.session.token;
			expect(store.has(token2)).toBe(true);

			vi.spyOn(ctx.adapter, "updateMany").mockRejectedValueOnce(
				new Error("db unavailable"),
			);
			const signOutRes = await client.signOut({
				fetchOptions: { headers: headers2 },
			});
			expect(signOutRes.data?.success).toBe(true);
			expect(store.has(token2)).toBe(false);
			expect(
				(await client.getSession({ fetchOptions: { headers: headers2 } })).data,
			).toBeNull();

			// 3. deleteSessions and deleteUserSessions also evict on audit-row failure.
			const { headers: headers3, user } = await signInWithTestUser();
			const token3 = (
				await client.getSession({ fetchOptions: { headers: headers3 } })
			).data!.session.token;
			expect(store.has(token3)).toBe(true);

			vi.spyOn(ctx.adapter, "updateMany").mockRejectedValueOnce(
				new Error("db unavailable"),
			);
			await expect(
				ctx.internalAdapter.deleteSessions([token3]),
			).rejects.toThrow("db unavailable");
			expect(store.has(token3)).toBe(false);
			await expect(ctx.internalAdapter.findSession(token3)).resolves.toBeNull();

			const { headers: headers4 } = await signInWithTestUser();
			const token4 = (
				await client.getSession({ fetchOptions: { headers: headers4 } })
			).data!.session.token;
			expect(store.has(token4)).toBe(true);

			vi.spyOn(ctx.adapter, "updateMany").mockRejectedValueOnce(
				new Error("db unavailable"),
			);
			await expect(
				ctx.internalAdapter.deleteUserSessions(user.id),
			).rejects.toThrow("db unavailable");
			expect(store.has(token4)).toBe(false);
			await expect(ctx.internalAdapter.findSession(token4)).resolves.toBeNull();
		});

		it("evicts cached sessions when a preserved audit-row update fails inside adapter.transaction on a non-transactional adapter", async () => {
			const store = new Map<string, string>();
			const { auth, client, signInWithTestUser } = await getTestInstance({
				secondaryStorage: createStringSecondaryStorage(store),
				session: {
					storeSessionInDatabase: true,
					preserveSessionInDatabase: true,
				},
				rateLimit: { enabled: false },
			});
			const ctx = await auth.$context;
			ctx.adapter.transaction = (cb) => cb(ctx.adapter);
			const adapterConfig = ctx.adapter.options!.adapterConfig as {
				transaction: unknown;
			};
			adapterConfig.transaction = false;

			const { headers } = await signInWithTestUser();
			const token = (await client.getSession({ fetchOptions: { headers } }))
				.data!.session.token;
			expect(store.has(token)).toBe(true);

			vi.spyOn(ctx.adapter, "updateMany").mockRejectedValueOnce(
				new Error("db unavailable"),
			);

			await expect(
				runWithTransaction(ctx.adapter, async () => {
					await ctx.internalAdapter.deleteSession(token);
				}),
			).rejects.toThrow("db unavailable");

			expect(store.has(token)).toBe(false);
			await expect(ctx.internalAdapter.findSession(token)).resolves.toBeNull();
		});

		it("keeps cached sessions when a preserved audit-row update fails inside a rolled-back transaction", async () => {
			const store = new Map<string, string>();
			const { auth, client, signInWithTestUser } = await getTestInstance({
				secondaryStorage: createStringSecondaryStorage(store),
				session: {
					storeSessionInDatabase: true,
					preserveSessionInDatabase: true,
				},
				rateLimit: { enabled: false },
			});
			const ctx = await auth.$context;

			const { headers } = await signInWithTestUser();
			const token = (await client.getSession({ fetchOptions: { headers } }))
				.data!.session.token;
			expect(store.has(token)).toBe(true);

			const baseTransaction = ctx.adapter.transaction.bind(ctx.adapter);
			vi.spyOn(ctx.adapter, "transaction").mockImplementationOnce((cb) =>
				baseTransaction(async (tx) => {
					vi.spyOn(tx, "updateMany").mockRejectedValueOnce(
						new Error("tx failed"),
					);
					return cb(tx);
				}),
			);

			await expect(
				runWithTransaction(ctx.adapter, async () => {
					await ctx.internalAdapter.deleteSession(token);
				}),
			).rejects.toThrow("tx failed");

			expect(store.has(token)).toBe(true);
			await expect(
				ctx.internalAdapter.findSession(token),
			).resolves.not.toBeNull();
		});
	});
});

describe("secondary storage - deleteUser", () => {
	/**
	 * @see https://github.com/better-auth/better-auth/pull/10687#discussion_r3716703104
	 */
	it("keeps cached sessions when user deletion is vetoed", async () => {
		const store = new Map<string, string>();
		const { auth } = await getTestInstance({
			secondaryStorage: createStringSecondaryStorage(store),
			databaseHooks: {
				user: {
					delete: {
						before: async () => false,
					},
				},
			},
			rateLimit: { enabled: false },
		});
		const { internalAdapter } = await auth.$context;
		const user = await internalAdapter.createUser(
			{
				name: "Retained User",
				email: "retained-user@test.com",
			},
			{ method: "test" },
		);
		const session = await internalAdapter.createSession(user.id);
		const activeSessionsKey = `active-sessions-${user.id}`;

		await internalAdapter.deleteUser(user.id);

		expect(await internalAdapter.findUserById(user.id)).not.toBeNull();
		expect(store.has(session.token)).toBe(true);
		expect(store.has(activeSessionsKey)).toBe(true);
	});

	/**
	 * @see https://github.com/better-auth/better-auth/pull/10687#discussion_r3716703104
	 */
	it("keeps cached sessions when session deletion is vetoed", async () => {
		const store = new Map<string, string>();
		const { auth, db } = await getTestInstance({
			secondaryStorage: createStringSecondaryStorage(store),
			session: { storeSessionInDatabase: true },
			databaseHooks: {
				session: {
					delete: {
						before: async () => false,
					},
				},
			},
			rateLimit: { enabled: false },
		});
		const { internalAdapter } = await auth.$context;
		const user = await internalAdapter.createUser(
			{
				name: "Retained Session User",
				email: "retained-session-user@test.com",
			},
			{ method: "test" },
		);
		const session = await internalAdapter.createSession(user.id);
		const activeSessionsKey = `active-sessions-${user.id}`;

		await internalAdapter.deleteUserSessions(user.id);

		expect(
			await db.findMany({
				model: "session",
				where: [{ field: "userId", value: user.id }],
			}),
		).toHaveLength(1);
		expect(store.has(session.token)).toBe(true);
		expect(store.has(activeSessionsKey)).toBe(true);
	});

	it("deletes user sessions from secondary storage and database", async () => {
		const store = new Map<string, string>();
		const { auth, db } = await getTestInstance({
			secondaryStorage: createStringSecondaryStorage(store),
			session: {
				storeSessionInDatabase: true,
				preserveSessionInDatabase: true,
			},
			rateLimit: { enabled: false },
		});
		const { internalAdapter } = await auth.$context;
		const user = await internalAdapter.createUser(
			{
				name: "Deleted User",
				email: "deleted-user@test.com",
			},
			{ method: "test" },
		);
		const session = await internalAdapter.createSession(user.id);
		const activeSessionsKey = `active-sessions-${user.id}`;

		expect(store.has(session.token)).toBe(true);
		expect(store.has(activeSessionsKey)).toBe(true);
		expect(
			await db.findMany({
				model: "session",
				where: [{ field: "userId", value: user.id }],
			}),
		).toHaveLength(1);

		await internalAdapter.deleteUser(user.id);

		expect(store.has(session.token)).toBe(false);
		expect(store.has(activeSessionsKey)).toBe(false);
		expect(
			await db.findMany({
				model: "session",
				where: [{ field: "userId", value: user.id }],
			}),
		).toHaveLength(0);
	});

	it("revokes a session created after the session rows are deleted", async () => {
		const store = new Map<string, string>();
		let lateSessionToken: string | undefined;
		let createLateSession: (() => Promise<void>) | undefined;
		const { auth } = await getTestInstance({
			secondaryStorage: createStringSecondaryStorage(store),
			session: { storeSessionInDatabase: true },
			databaseHooks: {
				account: {
					delete: {
						// Runs after the session rows are gone and before the user row
						// is deleted, like a sign-in that finishes in that window.
						before: async () => {
							await createLateSession?.();
						},
					},
				},
			},
			rateLimit: { enabled: false },
		});
		const { internalAdapter } = await auth.$context;
		const user = await internalAdapter.createUser(
			{
				name: "Late Session User",
				email: "late-session-user@test.com",
			},
			{ method: "test" },
		);
		await internalAdapter.createAccount({
			userId: user.id,
			providerId: "credential",
			accountId: user.id,
		});
		await internalAdapter.createSession(user.id);
		createLateSession = async () => {
			createLateSession = undefined;
			lateSessionToken = (await internalAdapter.createSession(user.id)).token;
		};

		await internalAdapter.deleteUser(user.id);

		expect(lateSessionToken).toBeDefined();
		expect(await internalAdapter.findSession(lateSessionToken!)).toBeNull();
	});

	it("revokes cached sessions when a hook vetoes the session row delete", async () => {
		const store = new Map<string, string>();
		const { auth } = await getTestInstance({
			secondaryStorage: createStringSecondaryStorage(store),
			session: { storeSessionInDatabase: true },
			databaseHooks: {
				session: {
					delete: {
						before: async () => false,
					},
				},
			},
			rateLimit: { enabled: false },
		});
		const { internalAdapter } = await auth.$context;
		const user = await internalAdapter.createUser(
			{
				name: "Vetoed Session User",
				email: "vetoed-session-user@test.com",
			},
			{ method: "test" },
		);
		const session = await internalAdapter.createSession(user.id);

		await internalAdapter.deleteUser(user.id);

		expect(await internalAdapter.findUserById(user.id)).toBeNull();
		expect(store.has(session.token)).toBe(false);
		expect(store.has(`active-sessions-${user.id}`)).toBe(false);
		expect(store.has(`revoked-sessions-before-${user.id}`)).toBe(true);
	});
});

/**
 * @see https://github.com/better-auth/better-auth/issues/10884
 */
describe("secondary storage - session cached while the user read missed", () => {
	async function signInWhileTheUserReadMisses() {
		const db = {
			user: [] as { id: string }[],
			session: [],
			account: [],
			verification: [],
		};
		const store = new Map<string, string>();
		let missNextUserRead = false;
		let userReadsFail = false;
		const database = (
			options: Parameters<ReturnType<typeof memoryAdapter>>[0],
		) => {
			const adapter = memoryAdapter(db)(options);
			return {
				...adapter,
				findOne: async <T>(data: Parameters<typeof adapter.findOne>[0]) => {
					const readsUserById =
						data.model === "user" &&
						data.where.some((condition) => condition.field === "id");
					if (readsUserById && userReadsFail) {
						throw new Error("database read timed out");
					}
					if (readsUserById && missNextUserRead) {
						missNextUserRead = false;
						return null;
					}
					return adapter.findOne<T>(data);
				},
			};
		};
		const { auth, client, testUser, sessionSetter } = await getTestInstance({
			database,
			secondaryStorage: createStringSecondaryStorage(store),
			rateLimit: { enabled: false },
		});
		const headers = new Headers();
		missNextUserRead = true;
		const signedIn = await client.signIn.email(
			{ email: testUser.email, password: testUser.password },
			{ onSuccess: sessionSetter(headers), throw: true },
		);
		expect(missNextUserRead).toBe(false);
		expect(JSON.parse(store.get(signedIn.token)!).user).toBeNull();
		return {
			auth,
			client,
			headers,
			token: signedIn.token,
			testUser,
			failUserReads: () => {
				userReadsFail = true;
			},
		};
	}

	it("returns the session with its user from getSession", async () => {
		const { client, headers, testUser } = await signInWhileTheUserReadMisses();

		const session = await client.getSession({ fetchOptions: { headers } });

		expect(session.error).toBeNull();
		expect(session.data?.user.email).toBe(testUser.email);
	});

	it("returns the session with its user from findSessions", async () => {
		const { auth, token, testUser } = await signInWhileTheUserReadMisses();
		const { internalAdapter } = await auth.$context;

		const sessions = await internalAdapter.findSessions([token]);

		expect(sessions).toHaveLength(1);
		expect(sessions[0]?.user.email).toBe(testUser.email);
	});

	it("rejects findSessions when reading the missing user fails", async () => {
		const { auth, token, failUserReads } = await signInWhileTheUserReadMisses();
		const { internalAdapter } = await auth.$context;

		failUserReads();

		await expect(internalAdapter.findSessions([token])).rejects.toThrow(
			"database read timed out",
		);
	});
});

/**
 * @see https://github.com/better-auth/better-auth/issues/11326
 */
describe("secondary storage - bulk revocation when cache writes fail", () => {
	it.each([
		{ storeSessionInDatabase: false, preserveSessionInDatabase: false },
		{ storeSessionInDatabase: true, preserveSessionInDatabase: false },
		{ storeSessionInDatabase: true, preserveSessionInDatabase: true },
	])(
		"does not report success while the cached session stays usable (storeSessionInDatabase: $storeSessionInDatabase, preserveSessionInDatabase: $preserveSessionInDatabase)",
		async ({ storeSessionInDatabase, preserveSessionInDatabase }) => {
			const store = new Map<string, string>();
			const storage = createStringSecondaryStorage(store);
			let rejectWrites = false;
			const { client, signInWithTestUser } = await getTestInstance({
				secondaryStorage: {
					...storage,
					set(key, value, ttl) {
						if (rejectWrites) throw new Error("READONLY replica");
						return storage.set(key, value, ttl);
					},
					delete(key) {
						if (rejectWrites) throw new Error("READONLY replica");
						return storage.delete(key);
					},
				},
				session: { storeSessionInDatabase, preserveSessionInDatabase },
				rateLimit: { enabled: false },
			});
			const { headers } = await signInWithTestUser();

			rejectWrites = true;
			const revoked = await client.revokeSessions({
				fetchOptions: { headers },
			});
			const session = await client.getSession({
				query: { disableCookieCache: true },
				fetchOptions: { headers },
			});

			expect(session.data).not.toBeNull();
			expect(revoked.data?.status).not.toBe(true);
			expect(revoked.error?.status).toBe(500);
		},
	);

	it("runs the user delete.after hooks when the cache eviction fails", async () => {
		const store = new Map<string, string>();
		const storage = createStringSecondaryStorage(store);
		let rejectWrites = false;
		const deletedUsers: string[] = [];
		const { auth, signInWithTestUser } = await getTestInstance({
			secondaryStorage: {
				...storage,
				set(key, value, ttl) {
					if (rejectWrites) throw new Error("READONLY replica");
					return storage.set(key, value, ttl);
				},
				delete(key) {
					if (rejectWrites) throw new Error("READONLY replica");
					return storage.delete(key);
				},
			},
			databaseHooks: {
				user: {
					delete: {
						async after(user) {
							deletedUsers.push(user.id);
						},
					},
				},
			},
		});
		const { user } = await signInWithTestUser();
		const { internalAdapter } = await auth.$context;

		rejectWrites = true;
		await expect(internalAdapter.deleteUser(user.id)).rejects.toThrow(
			"READONLY replica",
		);
		expect(deletedUsers).toEqual([user.id]);
	});
});

/**
 * @see https://github.com/better-auth/better-auth/security/advisories/GHSA-2vg6-77g8-24mp
 */
describe("secondary storage - admin removeUser cleans up sessions", async () => {
	const store = new Map<string, string>();

	beforeEach(() => {
		store.clear();
	});

	const { client, signInWithUser, customFetchImpl } = await getTestInstance({
		plugins: [admin()],
		secondaryStorage: createStringSecondaryStorage(store),
		databaseHooks: {
			user: {
				create: {
					before: async (user) => {
						if (user.email === "admin@test.com") {
							return { data: { ...user, role: "admin" } };
						}
					},
				},
			},
		},
		rateLimit: {
			enabled: false,
		},
	});

	const { createAuthClient } = await import("../client");
	const adminAuthClient = createAuthClient({
		fetchOptions: { customFetchImpl },
		plugins: [adminClient()],
		baseURL: "http://localhost:3000",
	});

	it("should clear secondary storage sessions when removing a user via admin", async () => {
		await client.signUp.email({
			email: "admin@test.com",
			password: "password",
			name: "Admin",
		});
		const { headers: adminHeaders } = await signInWithUser(
			"admin@test.com",
			"password",
		);

		await client.signUp.email({
			email: "victim@test.com",
			password: "password",
			name: "Victim",
		});
		const { headers: victimHeaders } = await signInWithUser(
			"victim@test.com",
			"password",
		);

		const victimSession = await client.getSession({
			fetchOptions: { headers: victimHeaders },
		});
		expect(victimSession.data).not.toBeNull();

		const victimId = victimSession.data!.user.id;
		const victimToken = victimSession.data!.session.token;
		expect(store.has(victimToken)).toBe(true);

		await adminAuthClient.admin.removeUser(
			{ userId: victimId },
			{ headers: adminHeaders },
		);

		expect(store.has(victimToken)).toBe(false);

		const after = await client.getSession({
			fetchOptions: { headers: victimHeaders },
		});
		expect(after.data).toBeNull();
	});
});

/**
 * @see https://github.com/better-auth/better-auth/security/advisories/GHSA-2vg6-77g8-24mp
 */
describe("secondary storage - /delete-anonymous-user cleans up sessions", async () => {
	const store = new Map<string, string>();

	beforeEach(() => {
		store.clear();
	});

	const { client, auth, sessionSetter } = await getTestInstance(
		{
			plugins: [anonymous()],
			secondaryStorage: createStringSecondaryStorage(store),
			rateLimit: {
				enabled: false,
			},
		},
		{
			clientOptions: {
				plugins: [anonymousClient()],
			},
		},
	);

	it("should clear secondary storage sessions when an anonymous user calls /delete-anonymous-user", async () => {
		const headers = new Headers();
		await client.signIn.anonymous({
			fetchOptions: { onSuccess: sessionSetter(headers) },
		});

		const session = await client.getSession({ fetchOptions: { headers } });
		expect(session.data).not.toBeNull();

		const sessionToken = session.data!.session.token;
		expect(store.has(sessionToken)).toBe(true);

		await auth.api.deleteAnonymousUser({ headers });

		expect(store.has(sessionToken)).toBe(false);

		const after = await client.getSession({ fetchOptions: { headers } });
		expect(after.data).toBeNull();
	});
});

/**
 * The active-sessions index is a read-modify-write list, so concurrent writes
 * can drop a token from it. Revoking all sessions must still end such a session.
 */
describe("secondary storage - bulk revocation of unindexed sessions", () => {
	beforeEach(() => {
		vi.useFakeTimers({ toFake: ["Date"] });
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it.for([false, true])(
		"revokes a session missing from the index (storeSessionInDatabase: %s)",
		async (storeSessionInDatabase) => {
			const store = new Map<string, string>();
			const { client, signInWithTestUser } = await getTestInstance({
				secondaryStorage: createStringSecondaryStorage(store),
				session: {
					storeSessionInDatabase,
				},
			});
			const first = await signInWithTestUser();
			const unindexed = await signInWithTestUser();
			const current = await client.getSession({
				fetchOptions: {
					headers: unindexed.headers,
				},
			});
			const userId = current.data!.user.id;
			const indexKey = `active-sessions-${userId}`;
			const index = JSON.parse(store.get(indexKey)!) as Pick<
				Session,
				"token"
			>[];
			store.set(
				indexKey,
				JSON.stringify(
					index.filter((s) => s.token !== current.data!.session.token),
				),
			);
			vi.setSystemTime(Date.now() + 1000);

			await client.revokeSessions({
				fetchOptions: {
					headers: first.headers,
				},
			});

			const revoked = await client.getSession({
				fetchOptions: {
					headers: unindexed.headers,
				},
			});
			expect(revoked.data).toBeNull();

			vi.setSystemTime(Date.now() + 1000);
			const replacement = await signInWithTestUser();
			const active = await client.getSession({
				fetchOptions: {
					headers: replacement.headers,
				},
			});
			expect(active.data?.user.id).toBe(userId);
		},
	);

	it("ends an unindexed session when the user is deleted", async () => {
		const store = new Map<string, string>();
		const { auth, client, signInWithTestUser } = await getTestInstance({
			secondaryStorage: createStringSecondaryStorage(store),
		});
		const unindexed = await signInWithTestUser();
		const current = await client.getSession({
			fetchOptions: {
				headers: unindexed.headers,
			},
		});
		const userId = current.data!.user.id;
		store.set(`active-sessions-${userId}`, JSON.stringify([]));
		vi.setSystemTime(Date.now() + 1000);

		const ctx = await auth.$context;
		await ctx.internalAdapter.deleteUser(userId);

		expect(store.has(`revoked-sessions-before-${userId}`)).toBe(true);
		const revoked = await client.getSession({
			fetchOptions: {
				headers: unindexed.headers,
			},
		});
		expect(revoked.data).toBeNull();
	});

	/** @see SecondaryStorage.compareAndSet */
	it.for([false, true])(
		"keeps the generation expiry across consecutive revocations (compareAndSet: %s)",
		async (atomic) => {
			const store = new Map<string, string>();
			const expirations = new Map<string, number>();
			const storage = createStringSecondaryStorage(store);
			const get = (key: string) =>
				(expirations.get(key) ?? Infinity) > Date.now()
					? storage.get(key)
					: null;
			const set = (key: string, value: string, ttl?: number) => {
				expirations.set(key, Date.now() + (ttl ?? Infinity) * 1000);
				return storage.set(key, value, ttl);
			};
			const secondaryStorage: SecondaryStorage = {
				...storage,
				get,
				set,
				...(atomic && {
					async compareAndSet(key, expected, value, ttl) {
						if ((await get(key)) !== expected) return false;
						await set(key, value, ttl);
						return true;
					},
				}),
			};
			const { auth, testUser } = await getTestInstance({
				secondaryStorage,
				session: { expiresIn: 60 * 60 },
			});
			const { internalAdapter } = await auth.$context;
			const user = (await internalAdapter.findUserByEmail(testUser.email))!
				.user;
			const expiresAt = new Date(Date.now() + 2 * 24 * 60 * 60 * 1000);
			await internalAdapter.createSession(user.id, false, { expiresAt }, true);
			const key = `revoked-sessions-gen-${user.id}`;

			await internalAdapter.deleteUserSessions(user.id);
			const firstExpiry = expirations.get(key)!;
			expect(firstExpiry).toBeGreaterThan(expiresAt.getTime());
			vi.setSystemTime(Date.now() + 1000);
			await internalAdapter.deleteUserSessions(user.id);

			vi.setSystemTime(firstExpiry - 1);
			const generation = await secondaryStorage.get(key);
			expect(safeJSONParse(generation)).toMatchObject({ seq: 2 });
			vi.setSystemTime(firstExpiry);
			expect(await secondaryStorage.get(key)).toBeNull();
		},
	);

	it("keeps the cutoff for as long as any session created before it can live", async () => {
		const ttls = new Map<string, number | undefined>();
		const store = new Map<string, string>();
		const storage = createStringSecondaryStorage(store);
		const { client, signInWithTestUser } = await getTestInstance({
			secondaryStorage: {
				...storage,
				set(key, value, ttl) {
					ttls.set(key, ttl);
					return storage.set(key, value, ttl);
				},
			},
			session: {
				expiresIn: 60 * 60,
			},
			plugins: [
				admin({
					impersonationSessionDuration: 60 * 60 * 24 * 3,
				}),
			],
		});
		const { headers } = await signInWithTestUser();
		const current = await client.getSession({
			fetchOptions: {
				headers,
			},
		});

		await client.revokeSessions({
			fetchOptions: {
				headers,
			},
		});

		expect(ttls.get(`revoked-sessions-before-${current.data!.user.id}`)).toBe(
			60 * 60 * 24 * 3,
		);
	});
});

describe("secondary storage - bulk revocation with a replacement session", () => {
	beforeEach(() => {
		vi.useFakeTimers({ toFake: ["Date"] });
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it("keeps a session created by a session delete hook active", async () => {
		const store = new Map<string, string>();
		const replacementTokens: string[] = [];
		const { auth, client, signInWithTestUser } = await getTestInstance({
			secondaryStorage: createStringSecondaryStorage(store),
			session: {
				storeSessionInDatabase: true,
			},
			databaseHooks: {
				session: {
					delete: {
						async after(session, ctx) {
							if (!ctx || replacementTokens.length) return;
							const replacement =
								await ctx.context.internalAdapter.createSession(session.userId);
							replacementTokens.push(replacement.token);
							// Later revocation work must not move the cutoff past this session.
							vi.setSystemTime(Date.now() + 1000);
						},
					},
				},
			},
		});
		const { headers } = await signInWithTestUser();
		const current = await client.getSession({
			fetchOptions: {
				headers,
			},
		});
		vi.setSystemTime(Date.now() + 1000);

		await client.revokeSessions({
			fetchOptions: {
				headers,
			},
		});

		const { internalAdapter } = await auth.$context;
		expect(replacementTokens).toHaveLength(1);
		await expect(
			internalAdapter.findSession(current.data!.session.token),
		).resolves.toBeNull();
		await expect(
			internalAdapter.findSession(replacementTokens[0]!),
		).resolves.toMatchObject({
			session: {
				userId: current.data!.user.id,
			},
		});
	});
});

/**
 * @see https://github.com/better-auth/better-auth/pull/12212
 */
describe("secondary storage - bulk revocation during a pending delete hook", () => {
	beforeEach(() => {
		vi.useFakeTimers({ toFake: ["Date"] });
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it.each([
		{ preserveSessionInDatabase: false, sameMillisecond: false },
		{ preserveSessionInDatabase: false, sameMillisecond: true },
		{ preserveSessionInDatabase: true, sameMillisecond: false },
		{ preserveSessionInDatabase: true, sameMillisecond: true },
	])(
		"revokes a session created while a delete.before hook runs (preserveSessionInDatabase: $preserveSessionInDatabase, created in the cutoff's millisecond: $sameMillisecond)",
		async ({ preserveSessionInDatabase, sameMillisecond }) => {
			const store = new Map<string, string>();
			let pauseNextDelete = false;
			let hookStarted!: () => void;
			let resumeHook!: () => void;
			const started = new Promise<void>((resolve) => {
				hookStarted = resolve;
			});
			const resumed = new Promise<void>((resolve) => {
				resumeHook = resolve;
			});
			const { client, signInWithTestUser } = await getTestInstance({
				secondaryStorage: createStringSecondaryStorage(store),
				session: {
					storeSessionInDatabase: true,
					preserveSessionInDatabase,
				},
				databaseHooks: {
					session: {
						delete: {
							async before() {
								if (!pauseNextDelete) return;
								pauseNextDelete = false;
								hookStarted();
								await resumed;
							},
						},
					},
				},
			});
			const { headers } = await signInWithTestUser();
			vi.setSystemTime(Date.now() + 1000);

			pauseNextDelete = true;
			const revoking = client.revokeSessions({
				fetchOptions: { headers },
			});
			await started;
			vi.setSystemTime(Date.now() + 1000);
			const concurrent = await signInWithTestUser();
			if (!sameMillisecond) {
				vi.setSystemTime(Date.now() + 1000);
			}
			resumeHook();
			await revoking;

			const session = await client.getSession({
				query: { disableCookieCache: true },
				fetchOptions: { headers: concurrent.headers },
			});
			expect(session.data).toBeNull();
		},
	);

	it("revokes the cached sessions when a delete.after hook throws", async () => {
		const store = new Map<string, string>();
		let throwNextAfterHook = false;
		const { client, signInWithTestUser } = await getTestInstance({
			secondaryStorage: createStringSecondaryStorage(store),
			session: { storeSessionInDatabase: true },
			databaseHooks: {
				session: {
					delete: {
						async after() {
							if (!throwNextAfterHook) return;
							throwNextAfterHook = false;
							throw new Error("delete.after hook failed");
						},
					},
				},
			},
		});
		const { headers } = await signInWithTestUser();
		vi.setSystemTime(Date.now() + 1000);

		throwNextAfterHook = true;
		const revoked = await client.revokeSessions({
			fetchOptions: { headers },
		});
		expect(revoked.error).not.toBeNull();

		const session = await client.getSession({
			query: { disableCookieCache: true },
			fetchOptions: { headers },
		});
		expect(session.data).toBeNull();
	});

	it("revokes other cached sessions when a delete.after hook throws during a password change", async () => {
		const store = new Map<string, string>();
		let throwNextAfterHook = false;
		const { client, testUser, signInWithTestUser } = await getTestInstance({
			secondaryStorage: createStringSecondaryStorage(store),
			session: { storeSessionInDatabase: true },
			databaseHooks: {
				session: {
					delete: {
						async after() {
							if (!throwNextAfterHook) return;
							throwNextAfterHook = false;
							throw new Error("delete.after hook failed");
						},
					},
				},
			},
		});
		const other = await signInWithTestUser();
		vi.setSystemTime(Date.now() + 1000);
		const { headers } = await signInWithTestUser();
		vi.setSystemTime(Date.now() + 1000);

		throwNextAfterHook = true;
		const changed = await client.changePassword({
			currentPassword: testUser.password,
			newPassword: "new-password-1234",
			revokeOtherSessions: true,
			fetchOptions: { headers },
		});
		expect(changed.error).not.toBeNull();

		const session = await client.getSession({
			query: { disableCookieCache: true },
			fetchOptions: { headers: other.headers },
		});
		expect(session.data).toBeNull();
	});

	it("keeps a session created by a delete.after hook with preserveSessionInDatabase", async () => {
		const store = new Map<string, string>();
		const replacementTokens: string[] = [];
		const { auth, client, signInWithTestUser } = await getTestInstance({
			secondaryStorage: createStringSecondaryStorage(store),
			session: {
				storeSessionInDatabase: true,
				preserveSessionInDatabase: true,
			},
			databaseHooks: {
				session: {
					delete: {
						async after(session, ctx) {
							if (!ctx || replacementTokens.length) return;
							const replacement =
								await ctx.context.internalAdapter.createSession(session.userId);
							replacementTokens.push(replacement.token);
							vi.setSystemTime(Date.now() + 1000);
						},
					},
				},
			},
		});
		const { headers } = await signInWithTestUser();
		const current = await client.getSession({
			fetchOptions: { headers },
		});
		vi.setSystemTime(Date.now() + 1000);

		await client.revokeSessions({
			fetchOptions: { headers },
		});

		const { internalAdapter } = await auth.$context;
		expect(replacementTokens).toHaveLength(1);
		await expect(
			internalAdapter.findSession(current.data!.session.token),
		).resolves.toBeNull();
		await expect(
			internalAdapter.findSession(replacementTokens[0]!),
		).resolves.toMatchObject({
			session: {
				userId: current.data!.user.id,
			},
		});
	});
});

describe("secondary storage - revocation when an earlier after hook throws", () => {
	beforeEach(() => {
		vi.useFakeTimers({ toFake: ["Date"] });
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it.for([true, false])(
		"revokes the cached sessions on password reset when a verification delete.after hook throws (storeSessionInDatabase: %s)",
		async (storeSessionInDatabase) => {
			const store = new Map<string, string>();
			let resetToken = "";
			let throwNextAfterHook = false;
			const { client, testUser, signInWithTestUser } = await getTestInstance({
				secondaryStorage: createStringSecondaryStorage(store),
				session: { storeSessionInDatabase },
				verification: { storeInDatabase: true },
				emailAndPassword: {
					enabled: true,
					revokeSessionsOnPasswordReset: true,
					async sendResetPassword({ token }) {
						resetToken = token;
					},
				},
				databaseHooks: {
					verification: {
						delete: {
							async after() {
								if (!throwNextAfterHook) return;
								throwNextAfterHook = false;
								throw new Error("verification delete.after hook failed");
							},
						},
					},
				},
			});
			const { headers } = await signInWithTestUser();
			await client.requestPasswordReset({
				email: testUser.email,
				redirectTo: "http://localhost:3000",
			});
			vi.setSystemTime(Date.now() + 1000);

			throwNextAfterHook = true;
			const reset = await client.resetPassword({
				newPassword: "new-password-1234",
				token: resetToken,
			});
			expect(reset.error).not.toBeNull();

			const session = await client.getSession({
				query: { disableCookieCache: true },
				fetchOptions: { headers },
			});
			expect(session.data).toBeNull();
		},
	);

	it("revokes the cached sessions on user deletion when a session delete.after hook throws", async () => {
		const store = new Map<string, string>();
		let throwNextAfterHook = false;
		const { client, signInWithTestUser } = await getTestInstance({
			secondaryStorage: createStringSecondaryStorage(store),
			session: { storeSessionInDatabase: true },
			user: { deleteUser: { enabled: true } },
			databaseHooks: {
				session: {
					delete: {
						async after() {
							if (!throwNextAfterHook) return;
							throwNextAfterHook = false;
							throw new Error("session delete.after hook failed");
						},
					},
				},
			},
		});
		const other = await signInWithTestUser();
		const { headers } = await signInWithTestUser();
		vi.setSystemTime(Date.now() + 1000);

		throwNextAfterHook = true;
		const deleted = await client.deleteUser({
			fetchOptions: { headers },
		});
		expect(deleted.error).not.toBeNull();

		for (const signedIn of [headers, other.headers]) {
			const session = await client.getSession({
				query: { disableCookieCache: true },
				fetchOptions: { headers: signedIn },
			});
			expect(session.data).toBeNull();
		}
	});

	it.for([true, false])(
		"revokes the cached sessions on user deletion when a user delete.after hook throws (storeSessionInDatabase: %s)",
		async (storeSessionInDatabase) => {
			const store = new Map<string, string>();
			let throwNextAfterHook = false;
			const { client, signInWithTestUser } = await getTestInstance({
				secondaryStorage: createStringSecondaryStorage(store),
				session: { storeSessionInDatabase },
				user: { deleteUser: { enabled: true } },
				databaseHooks: {
					user: {
						delete: {
							async after() {
								if (!throwNextAfterHook) return;
								throwNextAfterHook = false;
								throw new Error("user delete.after hook failed");
							},
						},
					},
				},
			});
			const other = await signInWithTestUser();
			const { headers } = await signInWithTestUser();
			vi.setSystemTime(Date.now() + 1000);

			throwNextAfterHook = true;
			const deleted = await client.deleteUser({
				fetchOptions: { headers },
			});
			expect(deleted.error).not.toBeNull();

			for (const signedIn of [headers, other.headers]) {
				const session = await client.getSession({
					query: { disableCookieCache: true },
					fetchOptions: { headers: signedIn },
				});
				expect(session.data).toBeNull();
			}
		},
	);

	it.for([
		{ storeSessionInDatabase: true, model: "session" },
		{ storeSessionInDatabase: false, model: "user" },
	] as const)(
		"revokes a session created while a $model delete.before hook runs when its delete.after hook throws (storeSessionInDatabase: $storeSessionInDatabase)",
		async ({ storeSessionInDatabase, model }) => {
			const store = new Map<string, string>();
			let pauseNextDelete = false;
			let throwNextAfterHook = false;
			let hookStarted!: () => void;
			let resumeHook!: () => void;
			const started = new Promise<void>((resolve) => {
				hookStarted = resolve;
			});
			const resumed = new Promise<void>((resolve) => {
				resumeHook = resolve;
			});
			// Single-connection SQLite would serialize the write below behind the transaction.
			const { auth, client, signInWithTestUser } = await getTestInstance(
				{
					secondaryStorage: createStringSecondaryStorage(store),
					session: { storeSessionInDatabase },
					user: { deleteUser: { enabled: true } },
					databaseHooks: {
						[model]: {
							delete: {
								async before() {
									if (!pauseNextDelete) return;
									pauseNextDelete = false;
									hookStarted();
									await resumed;
								},
								async after() {
									if (!throwNextAfterHook) return;
									throwNextAfterHook = false;
									throw new Error(`${model} delete.after hook failed`);
								},
							},
						},
					},
				},
				{ testWith: "postgres", transaction: true },
			);
			const { internalAdapter } = await auth.$context;
			const { headers, user } = await signInWithTestUser();
			vi.setSystemTime(Date.now() + 1000);

			pauseNextDelete = true;
			throwNextAfterHook = true;
			const deleting = client.deleteUser({
				fetchOptions: { headers },
			});
			await started;
			// Created in the same millisecond as the revocation cutoff.
			vi.setSystemTime(Date.now() + 1000);
			const concurrent = await internalAdapter.createSession(user.id);
			resumeHook();
			const deleted = await deleting;
			expect(deleted.error).not.toBeNull();

			expect(await internalAdapter.findSession(concurrent.token)).toBeNull();
		},
	);
});

describe("secondary storage - reserved metadata key isolation", () => {
	it("preserves plugin-owned entries during session deletion", async () => {
		const entries = [
			["totp-used:example:1", "1"],
			["verification-attempts:example", "2"],
			["verification-attempts-returned:example", "1"],
		] as const;
		const store = new Map<string, string>(entries);
		const { auth } = await getTestInstance({
			secondaryStorage: createStringSecondaryStorage(store),
		});
		const { internalAdapter } = await auth.$context;
		await internalAdapter.deleteSession(entries[0][0]);
		await internalAdapter.deleteSessions(entries.map(([key]) => key));
		for (const [key, value] of entries) {
			expect(store.get(key)).toBe(value);
			expect(store.has(`revoked-session-${key}`)).toBe(false);
		}
	});

	it("preserves unrelated values while recording revocation for unreserved tokens", async () => {
		const store = new Map<string, string>();
		const { auth } = await getTestInstance({
			secondaryStorage: createStringSecondaryStorage(store),
		});
		const { internalAdapter } = await auth.$context;
		const entries = [
			["ordinary-key", "app value"],
			[
				"different-session",
				JSON.stringify({
					session: { token: "other", userId: "user", expiresAt: new Date() },
				}),
			],
			[
				"partial",
				JSON.stringify({ session: { token: "partial", userId: "user" } }),
			],
		] as const;
		for (const [key, value] of entries) store.set(key, value);
		await internalAdapter.deleteSessions([
			"missing",
			...entries.map(([key]) => key),
		]);
		for (const [key, value] of entries) {
			expect(store.get(key)).toBe(value);
			expect(store.get(`revoked-session-${key}`)).toBe("1");
		}
		expect(store.get("revoked-session-missing")).toBe("1");
	});

	it.each(["string", "parsed"])(
		"revokes indexed sessions with an ISO-shaped user ID in %s storage",
		async (format) => {
			const userId = "2025-01-02T03:04:05Z";
			const secondaryStorage =
				format === "string"
					? createStringSecondaryStorage(new Map())
					: createParsedSecondaryStorage(new Map());
			const { auth } = await getTestInstance({
				secondaryStorage,
				advanced: {
					database: {
						generateId: ({ model }) =>
							model === "user" ? userId : crypto.randomUUID(),
					},
				},
			});
			const { internalAdapter } = await auth.$context;
			const { token } = await internalAdapter.createSession(userId);
			expect(await internalAdapter.findSession(token)).not.toBeNull();

			await internalAdapter.deleteUserSessions(userId);

			expect(await secondaryStorage.get(token)).toBeNull();
			expect(await internalAdapter.findSession(token)).toBeNull();
		},
	);

	it("keeps another user's session when a stale index names a distinct literal ID", async () => {
		const store = new Map<string, string>();
		const { auth, signInWithTestUser } = await getTestInstance({
			secondaryStorage: createStringSecondaryStorage(store),
		});
		const { user, headers } = await signInWithTestUser();
		const { session } = (await auth.api.getSession({ headers }))!;
		const { internalAdapter } = await auth.$context;
		store.set(
			"active-sessions-former-user",
			store.get(`active-sessions-${user.id}`)!,
		);

		await internalAdapter.deleteUserSessions("former-user");

		expect(store.has("active-sessions-former-user")).toBe(false);
		expect((await internalAdapter.findSession(session.token))?.user.id).toBe(
			user.id,
		);
	});

	it("keeps the other user's session when an older refresh normalized an ISO-shaped ID", async () => {
		const store = new Map<string, string>();
		const userId = "2025-01-02T03:04:05Z";
		const otherId = "2025-01-02T03:04:05.000Z";
		const ids = [userId, otherId];
		const { auth } = await getTestInstance({
			secondaryStorage: createStringSecondaryStorage(store),
			advanced: {
				database: {
					generateId: ({ model }) =>
						model === "user" ? ids.shift()! : crypto.randomUUID(),
				},
			},
		});
		const { internalAdapter } = await auth.$context;
		const other = await internalAdapter.createUser(
			{ name: "Other", email: "other@example.com" },
			{ method: "test" },
		);
		expect(other.id).toBe(otherId);
		const session = await internalAdapter.createSession(userId);
		const retained = await internalAdapter.createSession(other.id);
		const user = await internalAdapter.findUserById(userId);
		store.set(
			session.token,
			JSON.stringify({
				session: { ...session, userId: new Date(userId) },
				user: { ...user, id: new Date(userId) },
			}),
		);
		expect(JSON.parse(store.get(session.token)!).session.userId).toBe(otherId);

		await internalAdapter.deleteUserSessions(userId);

		expect(store.has(session.token)).toBe(false);
		expect(await internalAdapter.findSession(session.token)).toBeNull();
		expect(await internalAdapter.findSession(retained.token)).toMatchObject({
			session: { token: retained.token },
			user: { email: other.email },
		});
	});

	it("preserves a replacement written while recording revocation", async () => {
		const store = new Map<string, string>();
		const storage = createStringSecondaryStorage(store);
		const { auth, signInWithTestUser } = await getTestInstance({
			secondaryStorage: storage,
		});
		const { headers } = await signInWithTestUser();
		const { session } = (await auth.api.getSession({ headers }))!;
		const set = storage.set;
		storage.set = (key, value, ttl) => {
			if (key === `revoked-session-${session.token}`)
				store.set(session.token, "app value");
			return set(key, value, ttl);
		};

		await (await auth.$context).internalAdapter.deleteSession(session.token);

		expect(store.get(session.token)).toBe("app value");
	});

	it("preserves an unrelated value under a stale session index entry", async () => {
		const store = new Map<string, string>();
		const { auth, signInWithTestUser } = await getTestInstance({
			secondaryStorage: createStringSecondaryStorage(store),
		});
		const { headers, user } = await signInWithTestUser();
		const { session } = (await auth.api.getSession({ headers }))!;
		store.set(session.token, "app value");
		await (await auth.$context).internalAdapter.deleteUserSessions(user.id);
		expect(store.get(session.token)).toBe("app value");
		expect(store.has(`active-sessions-${user.id}`)).toBe(false);
	});

	it("does not delete revocation or index metadata via sign-out bearer tokens", async () => {
		const store = new Map<string, string>();
		const { auth, client, signInWithTestUser } = await getTestInstance({
			secondaryStorage: createStringSecondaryStorage(store),
			plugins: [bearer()],
		});
		const { internalAdapter } = await auth.$context;
		const { headers: firstHeaders, user } = await signInWithTestUser();
		const firstSession = await client.getSession({
			fetchOptions: { headers: firstHeaders },
		});
		const revokedToken = firstSession.data!.session.token;

		// Simulate an unindexed session entry whose revocation relies on the
		// generation/cutoff metadata keys.
		store.delete(`active-sessions-${user.id}`);
		await internalAdapter.deleteUserSessions(user.id);

		const genKey = `revoked-sessions-gen-${user.id}`;
		const beforeKey = `revoked-sessions-before-${user.id}`;
		const activeKey = `active-sessions-${user.id}`;
		const genValue = store.get(genKey);
		const beforeValue = store.get(beforeKey);
		expect(genValue).toBeDefined();
		expect(beforeValue).toBeDefined();

		// Create a new active session so active-sessions-<userId> is populated.
		await signInWithTestUser();
		const activeValue = store.get(activeKey);
		expect(activeValue).toBeDefined();

		// Calling /sign-out with reserved metadata keys as bearer tokens must not
		// remove or tombstone those keys.
		for (const reservedKey of [genKey, beforeKey, activeKey]) {
			const res = await client.signOut({
				fetchOptions: {
					headers: {
						Authorization: `Bearer ${reservedKey}`,
					},
				},
			});
			expect(res.error).toBeNull();
			expect(store.has(`revoked-session-${reservedKey}`)).toBe(false);
		}

		expect(store.get(genKey)).toBe(genValue);
		expect(store.get(beforeKey)).toBe(beforeValue);
		expect(store.get(activeKey)).toBe(activeValue);

		// The previously revoked session must remain rejected.
		const revokedResult = await client.getSession({
			fetchOptions: {
				headers: {
					Authorization: `Bearer ${revokedToken}`,
				},
			},
		});
		expect(revokedResult.data).toBeNull();
	});

	it("ignores reserved metadata keys in deleteSession and deleteSessions", async () => {
		const store = new Map<string, string>();
		const { auth, testUser } = await getTestInstance({
			secondaryStorage: createStringSecondaryStorage(store),
		});
		const { internalAdapter } = await auth.$context;
		const user = (await internalAdapter.findUserByEmail(testUser.email))!.user;
		const session = await internalAdapter.createSession(user.id);

		await internalAdapter.deleteUserSessions(user.id);
		await internalAdapter.deleteSession(session.token);

		const beforeKey = `revoked-sessions-before-${user.id}`;
		const genKey = `revoked-sessions-gen-${user.id}`;
		const tombstone = `revoked-session-${session.token}`;
		const pendingKey = `pending-session-${session.token}`;
		const verificationKey = "verification:test-identifier";
		store.set(pendingKey, JSON.stringify({ session, user }));
		store.set(verificationKey, JSON.stringify({ id: "v1", value: "abc" }));

		const beforeValue = store.get(beforeKey);
		const genValue = store.get(genKey);
		const tombstoneValue = store.get(tombstone);
		expect(beforeValue).toBeDefined();
		expect(genValue).toBeDefined();
		expect(tombstoneValue).toBe("1");

		await internalAdapter.deleteSession(beforeKey);
		await internalAdapter.deleteSession(tombstone);
		await internalAdapter.deleteSessions([genKey, pendingKey, verificationKey]);

		expect(store.get(beforeKey)).toBe(beforeValue);
		expect(store.get(genKey)).toBe(genValue);
		expect(store.get(tombstone)).toBe(tombstoneValue);
		expect(store.get(pendingKey)).toBeDefined();
		expect(store.get(verificationKey)).toBeDefined();

		for (const key of [
			beforeKey,
			genKey,
			tombstone,
			pendingKey,
			verificationKey,
		]) {
			expect(store.has(`revoked-session-${key}`)).toBe(false);
		}

		expect(await internalAdapter.findSession(pendingKey)).toBeNull();
		expect(await internalAdapter.findSessions([pendingKey, genKey])).toEqual(
			[],
		);
		expect(
			await internalAdapter.updateSession(pendingKey, { ipAddress: "1.2.3.4" }),
		).toBeNull();
	});

	it("does not delete secondary-storage rate-limit entries via sign-out bearer tokens", async () => {
		const store = new Map<string, string>();
		const { client, testUser } = await getTestInstance({
			secondaryStorage: createStringSecondaryStorage(store),
			plugins: [bearer()],
			rateLimit: {
				enabled: true,
				storage: "secondary-storage",
				customRules: {
					"/sign-in/email": {
						window: 60,
						max: 2,
					},
				},
			},
		});

		const noTrustedIpKey = "no-trusted-ip|/sign-in/email";
		store.set(noTrustedIpKey, "2");

		for (let i = 0; i < 2; i++) {
			await client.signIn.email({
				email: testUser.email,
				password: "wrong-password",
			});
		}

		const activeRateLimitKey = [...store.keys()].find(
			(key) => key !== noTrustedIpKey && key.endsWith("|/sign-in/email"),
		);
		expect(activeRateLimitKey).toBeDefined();
		expect(store.get(activeRateLimitKey!)).toBe("2");

		for (const rateLimitKey of [activeRateLimitKey!, noTrustedIpKey]) {
			const signOutRes = await client.signOut({
				fetchOptions: {
					headers: {
						Authorization: `Bearer ${rateLimitKey}`,
					},
				},
			});
			expect(signOutRes.error).toBeNull();
			expect(store.get(rateLimitKey)).toBe("2");
			expect(store.has(`revoked-session-${rateLimitKey}`)).toBe(false);
		}

		const blocked = await client.signIn.email({
			email: testUser.email,
			password: testUser.password,
		});
		expect(blocked.error?.status).toBe(429);
	});

	it("rejects reserved storage keys in createSession", async () => {
		const store = new Map<string, string>();
		const { auth, testUser } = await getTestInstance({
			secondaryStorage: createStringSecondaryStorage(store),
		});
		const { internalAdapter } = await auth.$context;
		const user = (await internalAdapter.findUserByEmail(testUser.email))!.user;

		const reservedTokens = [
			`active-sessions-${user.id}`,
			`revoked-sessions-gen-${user.id}`,
			"verification:test-id",
			"no-trusted-ip|/sign-in/email",
			"",
		];

		for (const token of reservedTokens) {
			const before = token ? store.get(token) : undefined;
			await expect(
				internalAdapter.createSession(user.id, false, { token }, true),
			).rejects.toThrow("reserved secondary-storage key format");
			if (token) {
				expect(store.get(token)).toBe(before);
			}
		}
	});

	it("rejects reserved storage keys returned by session.create.before hooks", async () => {
		const store = new Map<string, string>();
		let overrideToken = false;
		const { auth, testUser } = await getTestInstance({
			secondaryStorage: createStringSecondaryStorage(store),
			databaseHooks: {
				session: {
					create: {
						before: async (session) =>
							overrideToken
								? {
										data: {
											...session,
											token: "no-trusted-ip|/sign-in/email",
										},
									}
								: undefined,
					},
				},
			},
		});
		const { internalAdapter } = await auth.$context;
		const user = (await internalAdapter.findUserByEmail(testUser.email))!.user;

		overrideToken = true;
		await expect(internalAdapter.createSession(user.id)).rejects.toThrow(
			"reserved secondary-storage key format",
		);
		expect(store.has("no-trusted-ip|/sign-in/email")).toBe(false);
	});

	it.each([
		{ label: "secondary storage with database persistence", storeInDb: true },
		{ label: "secondary storage only", storeInDb: false },
	])(
		"lists and revokes more than 100 other sessions in $label mode",
		async ({ storeInDb }) => {
			const store = new Map<string, string>();
			const { auth, client, signInWithTestUser } = await getTestInstance({
				secondaryStorage: createStringSecondaryStorage(store),
				session: {
					storeSessionInDatabase: storeInDb,
				},
			});
			const { headers, user } = await signInWithTestUser();
			const { internalAdapter } = await auth.$context;

			const initialCount = (await internalAdapter.listSessions(user.id)).length;
			const otherTokens: string[] = [];
			for (let i = 0; i < 115; i++) {
				const created = await internalAdapter.createSession(user.id);
				otherTokens.push(created.token);
			}

			const listed = await internalAdapter.listSessions(user.id);
			expect(listed).toHaveLength(initialCount + 115);

			const response = await client.revokeOtherSessions({
				fetchOptions: { headers },
			});
			expect(response.error).toBeNull();
			expect(response.data?.status).toBe(true);

			const remaining = await internalAdapter.listSessions(user.id);
			expect(remaining).toHaveLength(1);
			expect(await internalAdapter.findSession(otherTokens[0]!)).toBeNull();
			expect(
				await internalAdapter.findSession(otherTokens[otherTokens.length - 1]!),
			).toBeNull();
			expect(await auth.api.getSession({ headers })).not.toBeNull();
		},
	);
});
