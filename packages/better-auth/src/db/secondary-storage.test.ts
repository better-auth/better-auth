import type { SecondaryStorage, Session } from "@better-auth/core/db";
import { safeJSONParse } from "@better-auth/core/utils/json";
import { memoryAdapter } from "@better-auth/memory-adapter";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { admin } from "../plugins/admin/admin";
import { adminClient } from "../plugins/admin/client";
import { anonymous } from "../plugins/anonymous";
import { anonymousClient } from "../plugins/anonymous/client";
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
		expect(store.size).toBe(0);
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

	it("does not replace corrupt or expired cache entries with database sessions", async () => {
		const store = new Map<string, string>();
		const { auth, signInWithTestUser } = await getTestInstance({
			secondaryStorage: createStringSecondaryStorage(store),
			session: { storeSessionInDatabase: true },
		});
		const { user } = await signInWithTestUser();
		const { internalAdapter } = await auth.$context;
		const corrupt = await internalAdapter.createSession(user.id);
		const expired = await internalAdapter.createSession(user.id);
		store.set(corrupt.token, "invalid-json");
		store.set(
			expired.token,
			JSON.stringify({
				session: { ...expired, expiresAt: new Date(Date.now() - 60_000) },
				user,
			}),
		);

		expect(
			await internalAdapter.findSessions([corrupt.token, expired.token], {
				onlyActiveSessions: true,
			}),
		).toEqual([]);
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

/**
 * @see https://github.com/better-auth/better-auth/issues/11585
 */
describe("secondary storage - stale session refresh after revocation", () => {
	it("does not recreate a revoked session in secondary storage when refreshing from a stale read", async () => {
		const central = new Map<string, string>();
		const stale = new Map<string, string>();
		const ttls = new Map<string, number | undefined>();

		const secondaryStorage: SecondaryStorage = {
			get(key) {
				return stale.get(key) ?? central.get(key) ?? null;
			},
			getAndDelete(key) {
				const value = stale.get(key) ?? central.get(key) ?? null;
				central.delete(key);
				return value;
			},
			increment(key) {
				const count = Number(central.get(key) ?? 0) + 1;
				central.set(key, String(count));
				return count;
			},
			set(key, value, ttl) {
				central.set(key, value);
				ttls.set(key, ttl);
			},
			delete(key) {
				central.delete(key);
			},
		};

		const { auth, client, signInWithTestUser } = await getTestInstance({
			secondaryStorage,
			session: {
				storeSessionInDatabase: true,
				expiresIn: 7 * 24 * 3600,
				updateAge: 24 * 3600,
			},
		});

		const { headers, user } = await signInWithTestUser();
		const s1 = await client.getSession({ fetchOptions: { headers } });
		const token = s1.data!.session.token;
		const { adapter } = await auth.$context;

		// Age the session so the next getSession triggers a refresh.
		const shiftBack = (value: string | Date) =>
			new Date(new Date(value).getTime() - 2 * 24 * 3600 * 1000);
		const rawCached = central.get(token);
		expect(rawCached).toBeDefined();
		const cached = safeJSONParse<{ session: Session; user: unknown }>(
			rawCached!,
		)!;
		cached.session.expiresAt = shiftBack(cached.session.expiresAt);
		cached.session.updatedAt = shiftBack(cached.session.updatedAt);
		const agedJson = JSON.stringify(cached);
		central.set(token, agedJson);
		await adapter.update({
			model: "session",
			where: [{ field: "token", value: token }],
			update: {
				expiresAt: cached.session.expiresAt,
				updatedAt: cached.session.updatedAt,
			},
		});

		// Model an eventually-consistent reader still holding the pre-revocation
		// copy while the session is revoked in both the database and central store.
		stale.set(token, agedJson);
		const activeKey = `active-sessions-${user.id}`;
		const rawActive = central.get(activeKey);
		if (rawActive) {
			stale.set(activeKey, rawActive);
		}
		await adapter.delete({
			model: "session",
			where: [{ field: "token", value: token }],
		});
		central.delete(token);
		central.delete(activeKey);

		// The refresh request fails because the database row is gone.
		const refreshRes = await client.getSession({
			fetchOptions: { headers },
		});
		expect(refreshRes.error?.code).toBe("FAILED_TO_GET_SESSION");

		// Neither the session key nor its active-sessions reference may be
		// written back to central secondary storage.
		expect(central.has(token)).toBe(false);
		const remainingActive = central.get(activeKey);
		if (remainingActive) {
			const parsedActive =
				safeJSONParse<{ token: string; expiresAt: number }[]>(
					remainingActive,
				) ?? [];
			expect(parsedActive.some((entry) => entry.token === token)).toBe(false);
		}

		// Once the stale copy propagates/clears, the revoked session is rejected.
		stale.clear();
		const afterRes = await client.getSession({
			fetchOptions: { headers },
		});
		expect(afterRes.data).toBeNull();
	});

	it("preserves secondary storage when a session.update.before hook vetoes the update", async () => {
		const store = new Map<string, string>();
		let vetoUpdate = false;
		const { auth, signInWithTestUser } = await getTestInstance({
			secondaryStorage: createStringSecondaryStorage(store),
			session: {
				storeSessionInDatabase: true,
			},
			databaseHooks: {
				session: {
					update: {
						before: async () => {
							if (vetoUpdate) return false;
						},
					},
				},
			},
		});

		const { user } = await signInWithTestUser();
		const { internalAdapter } = await auth.$context;
		const { token } = await internalAdapter.createSession(user.id);
		const beforeVeto = store.get(token);
		expect(beforeVeto).toBeDefined();

		vetoUpdate = true;
		const updated = await internalAdapter.updateSession(token, {
			expiresAt: new Date(Date.now() + 60_000),
		});
		expect(updated).toBeNull();
		expect(store.get(token)).toBe(beforeVeto);
	});

	it("updates both database and secondary storage when the session is live", async () => {
		const store = new Map<string, string>();
		const { auth, signInWithTestUser } = await getTestInstance({
			secondaryStorage: createStringSecondaryStorage(store),
			session: {
				storeSessionInDatabase: true,
			},
		});

		const { user } = await signInWithTestUser();
		const { adapter, internalAdapter } = await auth.$context;
		const { token } = await internalAdapter.createSession(user.id);
		const nextExpiry = new Date(Date.now() + 10 * 24 * 3600 * 1000);

		const updated = await internalAdapter.updateSession(token, {
			expiresAt: nextExpiry,
			updatedAt: new Date(),
		});
		expect(updated).not.toBeNull();
		expect(new Date(updated!.expiresAt).getTime()).toBe(nextExpiry.getTime());

		const dbRow = await adapter.findOne<Session>({
			model: "session",
			where: [{ field: "token", value: token }],
		});
		expect(dbRow).not.toBeNull();
		expect(new Date(dbRow!.expiresAt).getTime()).toBe(nextExpiry.getTime());

		const rawCached = store.get(token);
		expect(rawCached).toBeDefined();
		const cached = safeJSONParse<{ session: Session; user: unknown }>(
			rawCached!,
		)!;
		expect(new Date(cached.session.expiresAt).getTime()).toBe(
			nextExpiry.getTime(),
		);

		const activeList = safeJSONParse<{ token: string; expiresAt: number }[]>(
			store.get(`active-sessions-${user.id}`)!,
		)!;
		expect(activeList.find((entry) => entry.token === token)?.expiresAt).toBe(
			nextExpiry.getTime(),
		);
	});

	it("does not recreate a deleted cache entry during refresh if secondary storage already dropped the token", async () => {
		const store = new Map<string, string>();
		const { auth, signInWithTestUser } = await getTestInstance({
			secondaryStorage: createStringSecondaryStorage(store),
			session: {
				storeSessionInDatabase: true,
			},
		});

		const { user } = await signInWithTestUser();
		const { internalAdapter } = await auth.$context;
		const { token } = await internalAdapter.createSession(user.id);
		store.delete(token);

		const updated = await internalAdapter.updateSession(token, {
			expiresAt: new Date(Date.now() + 10 * 24 * 3600 * 1000),
			updatedAt: new Date(),
		});
		expect(updated).not.toBeNull();
		expect(store.has(token)).toBe(false);
	});

	it("preserves sub-second cached createdAt precision across refresh", async () => {
		const store = new Map<string, string>();
		const { auth, signInWithTestUser } = await getTestInstance({
			secondaryStorage: createStringSecondaryStorage(store),
			session: {
				storeSessionInDatabase: true,
			},
		});

		const { user } = await signInWithTestUser();
		const { adapter, internalAdapter } = await auth.$context;
		const { token } = await internalAdapter.createSession(user.id);

		const preciseCreatedAt = new Date("2026-12-31T12:00:00.250Z");
		const roundedCreatedAt = new Date("2026-12-31T12:00:00.000Z");
		const cached = safeJSONParse<{ session: Session; user: unknown }>(
			store.get(token)!,
		)!;
		cached.session.createdAt = preciseCreatedAt;
		store.set(token, JSON.stringify(cached));
		await adapter.update({
			model: "session",
			where: [{ field: "token", value: token }],
			update: { createdAt: roundedCreatedAt },
		});

		const nextExpiry = new Date(Date.now() + 10 * 24 * 3600 * 1000);
		const updated = await internalAdapter.updateSession(token, {
			expiresAt: nextExpiry,
			updatedAt: new Date(),
		});
		expect(updated).not.toBeNull();

		const afterRefresh = safeJSONParse<{ session: Session; user: unknown }>(
			store.get(token)!,
		)!;
		expect(new Date(afterRefresh.session.expiresAt).getTime()).toBe(
			nextExpiry.getTime(),
		);
		expect(new Date(afterRefresh.session.createdAt).getTime()).toBe(
			preciseCreatedAt.getTime(),
		);
	});

	it("does not extend a preserved session revoked while session.update.before is running", async () => {
		const store = new Map<string, string>();
		let revokeDuringHook: (() => Promise<void>) | null = null;
		const { auth, signInWithTestUser } = await getTestInstance({
			secondaryStorage: createStringSecondaryStorage(store),
			session: {
				storeSessionInDatabase: true,
				preserveSessionInDatabase: true,
			},
			databaseHooks: {
				session: {
					update: {
						before: async () => {
							if (revokeDuringHook) {
								const fn = revokeDuringHook;
								revokeDuringHook = null;
								await fn();
							}
						},
					},
				},
			},
		});

		const { user } = await signInWithTestUser();
		const { adapter, internalAdapter } = await auth.$context;
		const { token } = await internalAdapter.createSession(user.id);
		const nextExpiry = new Date(Date.now() + 10 * 24 * 3600 * 1000);

		revokeDuringHook = async () => {
			await new Promise((resolve) => setTimeout(resolve, 15));
			await internalAdapter.deleteSession(token);
		};

		const updated = await internalAdapter.updateSession(token, {
			expiresAt: nextExpiry,
			updatedAt: new Date(),
		});
		expect(updated).toBeNull();
		expect(store.has(token)).toBe(false);

		const dbRow = await adapter.findOne<Session>({
			model: "session",
			where: [{ field: "token", value: token }],
		});
		expect(dbRow).not.toBeNull();
		expect(new Date(dbRow!.expiresAt).getTime()).toBeLessThanOrEqual(
			Date.now(),
		);
	});

	it("does not resurrect a session when deleteSession races between reading and writing secondary storage during refresh", async () => {
		const store = new Map<string, string>();
		let triggerConcurrentDelete: (() => Promise<void>) | null = null;
		let targetToken = "";
		const secondaryStorage: SecondaryStorage = {
			...createStringSecondaryStorage(store),
			get: async (key) => {
				const value = store.get(key) ?? null;
				if (key === targetToken && triggerConcurrentDelete && value !== null) {
					const fn = triggerConcurrentDelete;
					triggerConcurrentDelete = null;
					await fn();
				}
				return value;
			},
		};

		const { auth, signInWithTestUser } = await getTestInstance({
			secondaryStorage,
			session: {
				storeSessionInDatabase: true,
			},
		});

		const { user } = await signInWithTestUser();
		const { internalAdapter } = await auth.$context;
		const { token } = await internalAdapter.createSession(user.id);
		targetToken = token;
		triggerConcurrentDelete = () => internalAdapter.deleteSession(token);

		await internalAdapter.updateSession(token, {
			expiresAt: new Date(Date.now() + 10 * 24 * 3600 * 1000),
			updatedAt: new Date(),
		});

		expect(store.has(token)).toBe(false);
		const activeRaw = store.get(`active-sessions-${user.id}`);
		if (activeRaw) {
			const list =
				safeJSONParse<{ token: string; expiresAt: number }[]>(activeRaw) ?? [];
			expect(list.some((entry) => entry.token === token)).toBe(false);
		}
	});
});
