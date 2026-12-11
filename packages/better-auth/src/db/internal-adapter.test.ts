import { DatabaseSync } from "node:sqlite";
import type { GenericEndpointContext } from "@better-auth/core";
import {
	runWithEndpointContext,
	runWithTransaction,
} from "@better-auth/core/context";
import type { SecondaryStorage, Verification } from "@better-auth/core/db";
import { encodeDeterministicIdCandidates } from "@better-auth/core/db/internal";
import { safeJSONParse } from "@better-auth/core/utils/json";
import { kyselyAdapter } from "@better-auth/kysely-adapter";
import { NodeSqliteDialect } from "@better-auth/kysely-adapter/node-sqlite-dialect";
import { memoryAdapter } from "@better-auth/memory-adapter";
import { createHash } from "@better-auth/utils/hash";
import { Kysely } from "kysely";
import {
	afterEach,
	beforeAll,
	describe,
	expect,
	it,
	onTestFinished,
	vi,
} from "vitest";
import { prismaAdapter } from "../adapters/prisma-adapter";
import { betterAuth } from "../auth/full";
import { init } from "../context/init";
import { getTestInstance } from "../test-utils/test-instance";
import type {
	BetterAuthOptions,
	BetterAuthPlugin,
	Session,
	User,
} from "../types";
import { getMigrations } from "./get-migration";

function createStringSecondaryStorage(
	store: Map<string, string>,
	ttlStore?: Map<string, number>,
): SecondaryStorage {
	return {
		set(key, value, ttl) {
			store.set(key, value);
			if (ttl !== undefined) ttlStore?.set(key, ttl);
		},
		get(key) {
			return store.get(key) || null;
		},
		getAndDelete(key) {
			const value = store.get(key) || null;
			store.delete(key);
			ttlStore?.delete(key);
			return value;
		},
		increment(key, ttl) {
			const current = Number(store.get(key) ?? 0);
			const count = Number.isFinite(current) ? current + 1 : 1;
			store.set(key, String(count));
			if (current === 0 && ttl !== undefined) ttlStore?.set(key, ttl);
			return count;
		},
		delete(key) {
			store.delete(key);
			ttlStore?.delete(key);
		},
	};
}

describe("internal adapter test", async () => {
	const map = new Map<string, string>();
	const expirationMap = new Map<string, number>();
	let id = 1;
	const hookUserCreateBefore = vi.fn();
	const hookUserCreateAfter = vi.fn();
	const hookVerificationCreateBefore = vi.fn();
	const hookVerificationCreateAfter = vi.fn();
	const hookVerificationDeleteBefore = vi.fn();
	const hookVerificationDeleteAfter = vi.fn();
	const pluginHookUserCreateBefore = vi.fn();
	const pluginHookUserCreateAfter = vi.fn();
	const opts = {
		database: new DatabaseSync(":memory:"),
		user: {
			fields: {
				email: "email_address",
				emailVerified: "email_verified",
			},
		},
		verification: {
			storeInDatabase: true,
		},
		secondaryStorage: createStringSecondaryStorage(map, expirationMap),
		advanced: {
			database: {
				generateId() {
					return (id++).toString();
				},
			},
		},
		databaseHooks: {
			user: {
				create: {
					async before(user, context) {
						hookUserCreateBefore(user, context);
						return { data: user };
					},
					async after(user, context) {
						hookUserCreateAfter(user, context);
						return;
					},
				},
			},
			verification: {
				create: {
					async before(verification, context) {
						hookVerificationCreateBefore(verification, context);
						return { data: verification };
					},
					async after(verification, context) {
						hookVerificationCreateAfter(verification, context);
						return;
					},
				},
				delete: {
					async before(verification, context) {
						hookVerificationDeleteBefore(verification, context);
						return;
					},
					async after(verification, context) {
						hookVerificationDeleteAfter(verification, context);
						return;
					},
				},
			},
		},
		plugins: [
			{
				id: "test-plugin",
				init(ctx) {
					return {
						options: {
							databaseHooks: {
								user: {
									create: {
										async before(user, context) {
											pluginHookUserCreateBefore(user, context);
											return { data: user };
										},
										async after(user, context) {
											pluginHookUserCreateAfter(user, context);
										},
									},
								},
								session: {
									create: {
										before: async (session) => {
											return {
												data: {
													...session,
													activeOrganizationId: "1",
												},
											};
										},
									},
								},
							},
						},
					};
				},
			} satisfies BetterAuthPlugin,
		],
	} satisfies BetterAuthOptions;
	beforeAll(async () => {
		await (await getMigrations(opts)).runMigrations();
	});
	afterEach(async () => {
		vi.clearAllMocks();
		map.clear();
	});
	const authContext = await init(opts);
	const internalAdapter = authContext.internalAdapter;

	it("should create oauth user with custom generate id", async () => {
		const user = await internalAdapter.createOAuthUser(
			{
				email: "email@email.com",
				name: "name",
				emailVerified: false,
			},
			{
				providerId: "provider",
				accountId: "account",
				accessTokenExpiresAt: new Date(),
				refreshTokenExpiresAt: new Date(),
				createdAt: new Date(),
				updatedAt: new Date(),
			},
		);
		expect(user).toMatchObject({
			user: {
				id: "1",
				name: "name",
				email: "email@email.com",
				emailVerified: false,
				image: null,
				createdAt: expect.any(Date),
				updatedAt: expect.any(Date),
			},
			account: {
				id: "2",
				userId: expect.any(String),
				providerId: "provider",
				accountId: "account",
				accessToken: null,
				refreshToken: null,
				refreshTokenExpiresAt: expect.any(Date),
				accessTokenExpiresAt: expect.any(Date),
			},
		});
		expect(user?.user.id).toBe(user?.account.userId);
		expect(pluginHookUserCreateAfter).toHaveBeenCalledOnce();
		expect(pluginHookUserCreateBefore).toHaveBeenCalledOnce();
		expect(hookUserCreateAfter).toHaveBeenCalledOnce();
		expect(hookUserCreateBefore).toHaveBeenCalledOnce();
	});

	it("should abort oauth account creation when user creation is vetoed", async () => {
		const database = new DatabaseSync(":memory:");
		const abortingOptions = {
			...opts,
			database,
			databaseHooks: {
				user: {
					create: {
						async before() {
							return false;
						},
					},
				},
			},
			plugins: [],
		} satisfies BetterAuthOptions;
		try {
			await (await getMigrations(abortingOptions)).runMigrations();
			const abortingContext = await init(abortingOptions);

			await expect(
				abortingContext.internalAdapter.createOAuthUser(
					{
						email: "blocked@email.com",
						name: "Blocked",
						emailVerified: false,
					},
					{
						providerId: "provider",
						accountId: "account",
						accessTokenExpiresAt: new Date(),
						refreshTokenExpiresAt: new Date(),
					},
				),
			).rejects.toThrow("Failed to create user");
		} finally {
			database.close();
		}
	});

	it("should roll back user creation when account.create.before vetoes in createOAuthUser", async () => {
		const database = new DatabaseSync(":memory:");
		const abortingOptions = {
			...opts,
			database,
			databaseHooks: {
				account: {
					create: {
						async before() {
							return false;
						},
					},
				},
			},
			plugins: [],
		} satisfies BetterAuthOptions;
		try {
			await (await getMigrations(abortingOptions)).runMigrations();
			const abortingContext = await init(abortingOptions);

			await expect(
				abortingContext.internalAdapter.createOAuthUser(
					{
						email: "account-vetoed@email.com",
						name: "Blocked Account",
						emailVerified: false,
					},
					{
						providerId: "provider",
						accountId: "account",
						accessTokenExpiresAt: new Date(),
						refreshTokenExpiresAt: new Date(),
					},
				),
			).rejects.toThrow("Failed to create account");

			const storedUser = await abortingContext.internalAdapter.findUserByEmail(
				"account-vetoed@email.com",
			);
			expect(storedUser).toBeNull();
		} finally {
			database.close();
		}
	});

	/**
	 * @see https://github.com/better-auth/better-auth/pull/9864
	 */
	it("rejects createUser outside an endpoint context when validateUserInfo is configured", async () => {
		const { auth } = await getTestInstance(
			{
				user: {
					validateUserInfo() {
						return;
					},
				},
			},
			{ disableTestUser: true },
		);
		const context = await auth.$context;

		await expect(
			context.internalAdapter.createUser(
				{
					email: "missing-context@example.com",
					name: "Missing Context",
					emailVerified: false,
				},
				{ method: "test" },
			),
		).rejects.toMatchObject({
			body: { code: "validation_context_missing" },
		});
	});

	/**
	 * @see https://github.com/better-auth/better-auth/pull/9864
	 */
	it("requires a provisioning source when validateUserInfo is configured", async () => {
		const { auth } = await getTestInstance(
			{
				user: {
					validateUserInfo() {
						return;
					},
				},
			},
			{ disableTestUser: true },
		);
		const context = await auth.$context;
		const missingSource = undefined as unknown as Parameters<
			typeof context.internalAdapter.createUser
		>[1];

		await runWithEndpointContext(
			{ context } as unknown as GenericEndpointContext,
			async () => {
				await expect(
					context.internalAdapter.createUser(
						{
							email: "missing-source@example.com",
							name: "Missing Source",
							emailVerified: false,
						},
						missingSource,
					),
				).rejects.toMatchObject({
					body: { code: "validation_source_missing" },
				});
			},
		);
	});

	/**
	 * @see https://github.com/better-auth/better-auth/pull/9864
	 */
	it("forces create-user as the createUser validation action", async () => {
		let capturedAction: string | undefined;
		const { auth } = await getTestInstance(
			{
				user: {
					validateUserInfo({ source }) {
						capturedAction = source.action;
					},
				},
			},
			{ disableTestUser: true },
		);
		const context = await auth.$context;
		const spoofedSource = {
			method: "test",
			action: "sign-in",
		} as unknown as Parameters<typeof context.internalAdapter.createUser>[1];

		await runWithEndpointContext(
			{ context } as unknown as GenericEndpointContext,
			async () => {
				await context.internalAdapter.createUser(
					{
						email: "canonical-action@example.com",
						name: "Canonical Action",
						emailVerified: false,
					},
					spoofedSource,
				);
			},
		);

		expect(capturedAction).toBe("create-user");
	});
	it("should find session with custom userId", async () => {
		const { client, signInWithTestUser } = await getTestInstance({
			session: {
				fields: {
					userId: "user_id",
				},
			},
		});
		const { headers } = await signInWithTestUser();
		const session = await client.getSession({
			fetchOptions: {
				headers,
			},
		});
		expect(session.data?.session).toBeDefined();
	});

	it("deletes expired verification values at most once a minute", async () => {
		const opts = {
			database: new DatabaseSync(":memory:"),
		} satisfies BetterAuthOptions;
		await (await getMigrations(opts)).runMigrations();
		const ctx = await init(opts);
		const expire = (identifier: string) =>
			ctx.internalAdapter.createVerificationValue({
				identifier,
				value: "stale",
				expiresAt: new Date(Date.now() - 1_000),
			});
		const remaining = (identifier: string) =>
			ctx.adapter.count({
				model: "verification",
				where: [{ field: "identifier", value: identifier }],
			});

		await expire("cleanup:first");
		await ctx.internalAdapter.findVerificationValue("cleanup:lookup");
		expect(await remaining("cleanup:first")).toBe(0);

		await expire("cleanup:second");
		await ctx.internalAdapter.findVerificationValue("cleanup:lookup");
		expect(await remaining("cleanup:second")).toBe(1);

		vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 61_000 });
		try {
			await ctx.internalAdapter.findVerificationValue("cleanup:lookup");
		} finally {
			vi.useRealTimers();
		}
		expect(await remaining("cleanup:second")).toBe(0);
	});

	/**
	 * @see https://github.com/better-auth/better-auth/pull/12593
	 */
	it("returns an expired verification value to only the first of sequential lookups between cleanups", async () => {
		const opts = {
			database: new DatabaseSync(":memory:"),
		} satisfies BetterAuthOptions;
		await (await getMigrations(opts)).runMigrations();
		const ctx = await init(opts);
		// The first lookup runs the minute's cleanup.
		await ctx.internalAdapter.findVerificationValue("cleanup:lookup");
		const add = (value: string, createdAgo: number, expiresIn: number) =>
			ctx.internalAdapter.createVerificationValue({
				identifier: "expired:challenge",
				value,
				createdAt: new Date(Date.now() - createdAgo),
				expiresAt: new Date(Date.now() + expiresIn),
			});
		await add("valid", 3_000, 60_000);
		await add("older", 2_000, -2_000);
		await add("stale", 1_000, -1_000);

		expect(
			await ctx.internalAdapter.findVerificationValue("expired:challenge"),
		).toMatchObject({ value: "stale" });
		expect(
			await ctx.internalAdapter.findVerificationValue("expired:challenge"),
		).toMatchObject({ value: "valid" });
	});

	it("should delete expired verification values on find", async () => {
		await internalAdapter.createVerificationValue({
			identifier: `test-id-1`,
			value: "test-id-1",
			expiresAt: new Date(Date.now() - 1000),
		});
		expect(hookVerificationCreateBefore).toHaveBeenCalledOnce();
		expect(hookVerificationCreateAfter).toHaveBeenCalledOnce();

		const value = await internalAdapter.findVerificationValue("test-id-1");
		expect(value).toMatchObject({
			identifier: "test-id-1",
		});
		expect(hookVerificationDeleteBefore).toHaveBeenCalledOnce();
		expect(hookVerificationDeleteAfter).toHaveBeenCalledOnce();

		const value2 = await internalAdapter.findVerificationValue("test-id-1");
		expect(value2).toBeNull();
		await internalAdapter.createVerificationValue({
			identifier: `test-id-1`,
			value: "test-id-1",
			expiresAt: new Date(Date.now() + 1000),
		});
		const value3 = await internalAdapter.findVerificationValue("test-id-1");
		expect(value3).toMatchObject({
			identifier: "test-id-1",
		});
		const value4 = await internalAdapter.findVerificationValue("test-id-1");
		expect(value4).toMatchObject({
			identifier: "test-id-1",
		});
	});

	it("should delete verification by value with hooks", async () => {
		await internalAdapter.createVerificationValue({
			identifier: `test-id-1`,
			value: "test-id-1",
			expiresAt: new Date(Date.now() + 1000),
		});

		await internalAdapter.deleteVerificationByIdentifier("test-id-1");
		expect(hookVerificationDeleteBefore).toHaveBeenCalledOnce();
		expect(hookVerificationDeleteAfter).toHaveBeenCalledOnce();
	});

	it("should delete verification by identifier with hooks", async () => {
		const verification = await internalAdapter.createVerificationValue({
			identifier: `test-id-1`,
			value: "test-id-1",
			expiresAt: new Date(Date.now() + 1000),
		});

		await internalAdapter.deleteVerificationByIdentifier(
			verification!.identifier,
		);
		expect(hookVerificationDeleteBefore).toHaveBeenCalledOnce();
		expect(hookVerificationDeleteAfter).toHaveBeenCalledOnce();
	});

	it("should not call adapter.delete for missing verification record (prevents Prisma P2025)", async () => {
		const verification = await internalAdapter.createVerificationValue({
			identifier: "missing-entity-test",
			value: "test-value",
			expiresAt: new Date(Date.now() + 60000),
		});

		// Remove the DB record so the entity no longer exists
		await authContext.adapter.deleteMany({
			model: "verification",
			where: [{ field: "identifier", value: verification!.identifier }],
		});

		const deleteSpy = vi.spyOn(authContext.adapter, "delete");

		await internalAdapter.deleteVerificationByIdentifier("missing-entity-test");

		// adapter.delete should NOT have been called because
		// deleteWithHooks skips deletion when the entity is not found
		const verificationDeleteCalls = deleteSpy.mock.calls.filter(
			(call) => call[0].model === "verification",
		);
		expect(verificationDeleteCalls.length).toBe(0);
		deleteSpy.mockRestore();
	});

	/**
	 * @see https://github.com/better-auth/better-auth/pull/12806
	 */
	it("deletes a user that a concurrent request removes after the lookup", async () => {
		const user = await internalAdapter.createUser(
			{
				name: "Concurrently Removed",
				email: "concurrently-removed@email.com",
			},
			{ method: "test" },
		);
		const session = await internalAdapter.createSession(user.id);
		let removedConcurrently = false;
		const userDeletes: unknown[] = [];
		const transaction = authContext.adapter.transaction.bind(
			authContext.adapter,
		);
		const transactionSpy = vi
			.spyOn(authContext.adapter, "transaction")
			.mockImplementation(async (callback) =>
				transaction(async (trx) => {
					const findMany = trx.findMany.bind(trx);
					vi.spyOn(trx, "findMany").mockImplementation(async (args) => {
						const rows = await findMany(args);
						if (args.model === "user" && !removedConcurrently) {
							removedConcurrently = true;
							await trx.deleteMany({
								model: "user",
								where: [{ field: "id", value: user.id }],
							});
						}
						return rows;
					});
					// Prisma's delete throws P2025 when the row is already gone.
					vi.spyOn(trx, "delete").mockImplementation(async (args) => {
						if (args.model === "user") userDeletes.push(args);
						throw new Error("record not found");
					});
					return callback(trx);
				}),
			);

		await expect(internalAdapter.deleteUser(user.id)).resolves.toBeUndefined();
		transactionSpy.mockRestore();

		expect(removedConcurrently).toBe(true);
		expect(userDeletes).toHaveLength(0);
		expect(await internalAdapter.findUserById(user.id)).toBeNull();
		expect(map.has(session.token)).toBe(false);
	});

	describe("verification token storage", () => {
		it("should hash identifier when storeIdentifier is 'hashed'", async () => {
			const hashedOpts = {
				database: new DatabaseSync(":memory:"),
				verification: {
					storeIdentifier: "hashed" as const,
				},
			} satisfies BetterAuthOptions;

			await (await getMigrations(hashedOpts)).runMigrations();
			const hashedCtx = await init(hashedOpts);
			const hashedAdapter = hashedCtx.internalAdapter;

			const verification = await hashedAdapter.createVerificationValue({
				identifier: "reset-password:my-token-123",
				value: "user-id-123",
				expiresAt: new Date(Date.now() + 60000),
			});

			// Stored identifier should be hashed (not equal to original)
			expect(verification!.identifier).not.toBe("reset-password:my-token-123");

			// Should be able to find by original identifier
			const found = await hashedAdapter.findVerificationValue(
				"reset-password:my-token-123",
			);
			expect(found).toBeDefined();
			expect(found?.value).toBe("user-id-123");

			// Should be able to delete by original identifier
			await hashedAdapter.deleteVerificationByIdentifier(
				"reset-password:my-token-123",
			);
			const deleted = await hashedAdapter.findVerificationValue(
				"reset-password:my-token-123",
			);
			expect(deleted).toBeNull();
		});

		it("should use overrides for specific prefixes", async () => {
			const overrideOpts = {
				database: new DatabaseSync(":memory:"),
				verification: {
					storeIdentifier: {
						default: "plain" as const,
						overrides: {
							"reset-password": "hashed" as const,
						},
					},
				},
			} satisfies BetterAuthOptions;

			await (await getMigrations(overrideOpts)).runMigrations();
			const overrideCtx = await init(overrideOpts);
			const overrideAdapter = overrideCtx.internalAdapter;

			// reset-password should be hashed
			const hashedVerification = await overrideAdapter.createVerificationValue({
				identifier: "reset-password:token-abc",
				value: "user-1",
				expiresAt: new Date(Date.now() + 60000),
			});
			expect(hashedVerification!.identifier).not.toBe(
				"reset-password:token-abc",
			);

			// other identifiers should be plain
			const plainVerification = await overrideAdapter.createVerificationValue({
				identifier: "magic-link:token-xyz",
				value: "user-2",
				expiresAt: new Date(Date.now() + 60000),
			});
			expect(plainVerification!.identifier).toBe("magic-link:token-xyz");
		});

		it("should fallback to plain lookup for old tokens", async () => {
			const database = new DatabaseSync(":memory:");

			// First create with plain storage
			const plainOpts = {
				database,
				verification: { storeIdentifier: "plain" as const },
			} satisfies BetterAuthOptions;

			await (await getMigrations(plainOpts)).runMigrations();
			const plainCtx = await init(plainOpts);
			await plainCtx.internalAdapter.createVerificationValue({
				identifier: "old-token:abc123",
				value: "old-value",
				expiresAt: new Date(Date.now() + 60000),
			});

			// Now switch to hashed storage (simulating config change)
			const hashedOpts = {
				database,
				verification: { storeIdentifier: "hashed" as const },
			} satisfies BetterAuthOptions;

			const hashedCtx = await init(hashedOpts);

			// Should still find old plain token via fallback
			const found =
				await hashedCtx.internalAdapter.findVerificationValue(
					"old-token:abc123",
				);
			expect(found).toBeDefined();
			expect(found?.value).toBe("old-value");
		});
	});

	it("runs the after hook after adding user to db", async () => {
		const sampleUser = {
			name: "sample",
			email: "sample@sampling.com",
			password: "some-sample-password",
		};
		const hookUserCreateAfter = vi.fn();

		const database = new DatabaseSync(":memory:");

		const opts = {
			database,
			databaseHooks: {
				user: {
					create: {
						async after(user, context) {
							hookUserCreateAfter(user, context);

							const userFromDb = database
								.prepare("SELECT * FROM user WHERE id = ?")
								.get(user.id)!;

							expect(user.id).toBe(userFromDb.id);
							expect(user.name).toBe(userFromDb.name);
							expect(user.email).toBe(userFromDb.email);
							expect(user.image).toBe(userFromDb.image);
							expect(user.emailVerified).toBe(
								Boolean(userFromDb.emailVerified),
							);
							expect(user.createdAt).toStrictEqual(
								new Date(userFromDb.createdAt as string),
							);
							expect(user.updatedAt).toStrictEqual(
								new Date(userFromDb.updatedAt as string),
							);
						},
					},
				},
			},
			emailAndPassword: { enabled: true },
		} satisfies BetterAuthOptions;

		const migrations = await getMigrations(opts);
		await migrations.runMigrations();

		const auth = betterAuth(opts);

		await auth.api.signUpEmail({
			body: {
				name: sampleUser.name,
				email: sampleUser.email,
				password: sampleUser.password,
			},
		});

		expect(hookUserCreateAfter).toHaveBeenCalledOnce();
	});

	it("rounds positive session TTLs up in secondary storage", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		onTestFinished(() => {
			vi.useRealTimers();
		});
		const mockStorage = new Map<
			string,
			{ value: string; ttl?: number | undefined }
		>();
		const capturedTTLs: number[] = [];

		const testOpts = {
			database: new DatabaseSync(":memory:"),
			secondaryStorage: {
				set(key: string, value: string, ttl?: number | undefined) {
					if (ttl !== undefined) {
						capturedTTLs.push(ttl);
						mockStorage.set(key, { value, ttl });
					} else {
						mockStorage.set(key, { value });
					}
				},
				get(key: string) {
					const item = mockStorage.get(key);
					return item?.value || null;
				},
				getAndDelete(key: string) {
					const item = mockStorage.get(key);
					mockStorage.delete(key);
					return item?.value || null;
				},
				increment(key: string, ttl: number) {
					const item = mockStorage.get(key);
					const count = Number(item?.value ?? 0) + 1;
					mockStorage.set(key, { value: String(count), ttl });
					return count;
				},
				delete(key: string) {
					mockStorage.delete(key);
				},
			},
		} satisfies BetterAuthOptions;

		// Run migrations for the new database
		await (await getMigrations(testOpts)).runMigrations();

		// Test the actual refreshUserSessions functionality from internal adapter
		const testCtx = await init(testOpts);
		const ctx = {
			context: testCtx,
		} as GenericEndpointContext;

		const testUser = {
			id: "test-user-id",
			name: "Test User",
			email: "test@example.com",
			emailVerified: true,
			image: null,
			createdAt: new Date(),
			updatedAt: new Date(),
		};

		// Create a user in the database first
		await ctx.context.internalAdapter.createUser(testUser, { method: "test" });

		// Test case 1: Session with fractional seconds in TTL
		const expiresAt = new Date(Date.now() + 3599500); // 59 minutes and 59.5 seconds from now

		const session = {
			userId: testUser.id,
			token: "test-token",
			expiresAt,
			ipAddress: "127.0.0.1",
			userAgent: "test-agent",
		};

		// Set up active sessions and session data for refresh test
		const activeSessions = [
			{ token: session.token, expiresAt: expiresAt.getTime() },
		];

		await testCtx.options.secondaryStorage?.set(
			`active-sessions-${testUser.id}`,
			JSON.stringify(activeSessions),
		);

		await testCtx.options.secondaryStorage?.set(
			session.token,
			JSON.stringify({ session, user: testUser }),
		);

		// Trigger refreshUserSessions by updating the user
		await ctx.context.internalAdapter.updateUser(testUser.id, {
			name: "Updated Name",
		});

		const lastTTL = capturedTTLs[capturedTTLs.length - 1];
		expect(lastTTL).toBe(3600);

		// Test case 2: less than one second remaining.
		capturedTTLs.length = 0; // Clear array
		const almostExpiredSession = {
			...session,
			token: "almost-expired-token",
			expiresAt: new Date(Date.now() + 500), // 0.5 seconds from now
		};

		await testCtx.options.secondaryStorage?.set(
			`active-sessions-${testUser.id}`,
			JSON.stringify([
				{
					token: almostExpiredSession.token,
					expiresAt: almostExpiredSession.expiresAt.getTime(),
				},
			]),
		);

		await testCtx.options.secondaryStorage?.set(
			almostExpiredSession.token,
			JSON.stringify({ session: almostExpiredSession, user: testUser }),
		);

		await ctx.context.internalAdapter.updateUser(testUser.id, {
			name: "Updated Again",
		});

		expect(capturedTTLs.at(-1)).toBe(1);

		// Test case 3: Large TTL with fractional component
		capturedTTLs.length = 0; // Clear array
		const longSession = {
			...session,
			token: "long-token",
			expiresAt: new Date(Date.now() + 7199999), // ~2 hours from now (7199.999 seconds)
		};

		await testCtx.options.secondaryStorage?.set(
			`active-sessions-${testUser.id}`,
			JSON.stringify([
				{
					token: longSession.token,
					expiresAt: longSession.expiresAt.getTime(),
				},
			]),
		);

		await testCtx.options.secondaryStorage?.set(
			longSession.token,
			JSON.stringify({ session: longSession, user: testUser }),
		);

		await ctx.context.internalAdapter.updateUser(testUser.id, {
			name: "Final Update",
		});

		expect(capturedTTLs.at(-1)).toBe(7200);
	});

	it("should create on secondary storage", async () => {
		// Create session
		const now = Date.now();
		const expiresAt = new Date(now + 60 * 60 * 24 * 7 * 1000);
		const user = await internalAdapter.createUser(
			{
				name: "test-user",
				email: "test@email.com",
			},
			{ method: "test" },
		);
		const session = await internalAdapter.createSession(user.id);

		// Session should always have an id, even with secondary storage only
		expect(session.id).toBeDefined();
		expect(typeof session.id).toBe("string");
		expect(session.id.length).toBeGreaterThan(0);

		const storedSessionsRaw = map.get(`active-sessions-${user.id}`);
		expect(storedSessionsRaw).toBeDefined();
		const storedSessions: { token: string; expiresAt: number }[] = JSON.parse(
			storedSessionsRaw!,
		);
		const token = session.token;
		// Check stored sessions
		expect(storedSessions.length).toBe(1);
		expect(storedSessions.at(0)?.token).toBe(session.token);
		// Check expiration time set is the last expiration set
		const lastExpiration = storedSessions.reduce((prev, curr) =>
			prev.expiresAt >= curr.expiresAt ? prev : curr,
		);
		const actualExp = expirationMap.get(`active-sessions-${user.id}`);
		expect(actualExp).toBeDefined();
		const expectedExp = Math.floor(
			(lastExpiration.expiresAt - Date.now()) / 1000,
		);
		// max 1s clock drift between check and set
		expect(actualExp! - expectedExp).toBeLessThanOrEqual(1);
		expect(actualExp! - expectedExp).toBeGreaterThanOrEqual(0);

		const storedSession = safeJSONParse<{
			session: Session;
			user: User;
		}>(map.get(token));
		expect(storedSession?.user).toMatchObject(user);
		expect(storedSession?.session).toMatchObject({
			...session,
			activeOrganizationId: "1",
		});
		const actualTokenExp = expirationMap.get(token);
		expect(actualTokenExp).toBeDefined();
		const expectedTokenExp = Math.floor(
			(expiresAt.getTime() - Date.now()) / 1000,
		);
		// max 1s clock drift between check and set
		expect(actualTokenExp! - expectedTokenExp).toBeLessThanOrEqual(1);
		expect(actualTokenExp! - expectedTokenExp).toBeGreaterThanOrEqual(0);
	});

	it("keeps the creation time an override passes", async () => {
		const user = await internalAdapter.createUser(
			{
				name: "created-at-override",
				email: "created-at-override@email.com",
			},
			{ method: "test" },
		);
		const createdAt = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);

		const session = await internalAdapter.createSession(user.id, false, {
			createdAt,
		});

		expect(session.createdAt).toEqual(createdAt);
		const found = await internalAdapter.findSession(session.token);
		expect(found?.session.createdAt).toEqual(createdAt);
	});

	it("sets the creation time when an override leaves it undefined", async () => {
		const user = await internalAdapter.createUser(
			{
				name: "created-at-undefined",
				email: "created-at-undefined@email.com",
			},
			{ method: "test" },
		);

		const session = await internalAdapter.createSession(user.id, false, {
			createdAt: undefined,
		});

		const found = await internalAdapter.findSession(session.token);
		expect(found?.session.createdAt.getTime()).toBeGreaterThan(0);
		expect(found?.session.createdAt.getTime()).toBe(
			session.createdAt.getTime(),
		);
	});

	it("should delete on secondary storage", async () => {
		// Create multiple sessions in past and future
		const now = Date.now();
		const userId = "test-user";
		// 10 consecutive days (5 in past, 1 now, 4 in future)
		for (let i = -5; i < 5; i++) {
			const expiresIn = i * 60 * 60 * 24 * 1000;
			const expiresAt = new Date(now + expiresIn);
			await internalAdapter.createSession(
				userId,
				undefined,
				{
					expiresAt,
				},
				true,
			);
			if (i > 0) {
				const actualExp = expirationMap.get(`active-sessions-${userId}`);
				expect(actualExp).toBeDefined();
				const expectedExp = Math.floor(
					(expiresAt.getTime() - Date.now()) / 1000,
				);
				expect(actualExp! - expectedExp).toBeLessThanOrEqual(1); // max 1s clock drift between check and set
				expect(actualExp! - expectedExp).toBeGreaterThanOrEqual(0); // max 1s clock drift between check and set
			} else {
				expect(expirationMap.get(`active-sessions-${userId}`)).toBeUndefined();
			}
		}
		const storedSessionsRaw = map.get(`active-sessions-${userId}`);
		expect(storedSessionsRaw).toBeDefined();
		const storedSessions: { token: string; expiresAt: number }[] = JSON.parse(
			storedSessionsRaw!,
		);
		expect(storedSessions.length).toBe(4);
		const token = storedSessions.at(-1)!.token;
		const tokenStored = map.get(token);
		expect(tokenStored).toBeDefined();

		// Delete session should clean expiresAt and token
		await internalAdapter.deleteSession(token!);
		const afterDeletedRaw = map.get(`active-sessions-${userId}`);
		expect(afterDeletedRaw).toBeDefined();
		const afterDeleted: { token: string; expiresAt: number }[] = JSON.parse(
			afterDeletedRaw!,
		);
		expect(afterDeleted.length).toBe(3);
		const removedToken = map.get(token);
		expect(removedToken).toBeUndefined();
		// Check expiration time set is the last expiration set
		const lastExpiration = afterDeleted.reduce((prev, curr) =>
			prev.expiresAt >= curr.expiresAt ? prev : curr,
		);
		const actualExp = expirationMap.get(`active-sessions-${userId}`);
		expect(actualExp).toBeDefined();
		const expectedExp = Math.floor(
			(lastExpiration.expiresAt - Date.now()) / 1000,
		);
		expect(actualExp! - expectedExp).toBeLessThanOrEqual(1); // max 1s clock drift between check and set
		expect(actualExp! - expectedExp).toBeGreaterThanOrEqual(0); // max 1s clock drift between check and set
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/10992
	 */
	it("keeps a sub-second session in the index until it expires", async () => {
		const store = new Map<string, string>();
		const ttls = new Map<string, number>();
		const { client, testUser, signInWithTestUser, sessionSetter } =
			await getTestInstance({
				secondaryStorage: createStringSecondaryStorage(store, ttls),
				session: {
					expiresIn: 7200,
				},
			});
		const { user } = await signInWithTestUser();
		const listKey = `active-sessions-${user.id}`;
		const [{ expiresAt: firstExpiry }] = JSON.parse(store.get(listKey)!) as [
			{ expiresAt: number },
		];

		vi.useFakeTimers({ toFake: ["Date"] });
		onTestFinished(() => {
			vi.useRealTimers();
		});
		vi.setSystemTime(firstExpiry - 3_600_000);
		const headers = new Headers();
		const second = await client.signIn.email({
			email: testUser.email,
			password: testUser.password,
			fetchOptions: {
				onSuccess: sessionSetter(headers),
			},
		});

		vi.setSystemTime(firstExpiry - 300);
		await client.revokeSession({
			token: second.data!.token,
			fetchOptions: {
				headers,
			},
		});

		expect(ttls.get(listKey)).toBe(1);
	});

	it("should delete a single account", async () => {
		const user = await internalAdapter.createUser(
			{
				name: "Account Delete User",
				email: "account.delete@example.com",
			},
			{ method: "test" },
		);

		const account = await internalAdapter.createAccount({
			userId: user.id,
			providerId: "test-provider",
			accountId: "test-account-id-1",
		});

		let foundAccount = await internalAdapter.findAccountByKey({
			providerId: account.providerId,
			accountId: account.accountId,
		});
		expect(foundAccount).toBeDefined();

		await internalAdapter.deleteAccount(account.id);

		foundAccount = await internalAdapter.findAccountByKey({
			providerId: account.providerId,
			accountId: account.accountId,
		});
		expect(foundAccount).toBeNull();
	});

	it.each([false, true])(
		"rejects ambiguous account keys with joins=%s",
		async (joins) => {
			const { auth } = await getTestInstance(
				{ advanced: { database: { joins } } },
				{ disableTestUser: true },
			);
			const { internalAdapter: accounts } = await auth.$context;
			for (const name of ["first", "second"]) {
				const user = await accounts.createUser(
					{ name, email: `${name}@ambiguous-account.test` },
					{ method: "test" },
				);
				await accounts.createAccount({
					userId: user.id,
					providerId: "tenant",
					accountId: "shared-subject",
				});
			}
			const key = { providerId: "tenant", accountId: "shared-subject" };
			await expect(accounts.findAccountByKey(key)).rejects.toThrow(
				'Multiple accounts match the same accountId for provider "tenant".',
			);
			await expect(accounts.findAccountOwnerByKey(key)).rejects.toThrow(
				'Multiple accounts match the same accountId for provider "tenant".',
			);
		},
	);

	it("finds an account owner by the exact account key", async () => {
		const firstUser = await internalAdapter.createUser(
			{
				name: "First Account Key User",
				email: "first.account.key@example.com",
			},
			{ method: "test" },
		);
		const secondUser = await internalAdapter.createUser(
			{
				name: "Second Account Key User",
				email: "second.account.key@example.com",
			},
			{ method: "test" },
		);
		const accountId = "shared-provider-subject";
		const firstAccount = await internalAdapter.createAccount({
			userId: firstUser.id,
			providerId: "first-provider-configuration",
			accountId,
		});
		const secondAccount = await internalAdapter.createAccount({
			userId: secondUser.id,
			providerId: "second-provider-configuration",
			accountId,
		});

		await expect(
			internalAdapter.findAccountByKey({
				providerId: firstAccount.providerId,
				accountId,
			}),
		).resolves.toMatchObject({ id: firstAccount.id });
		await expect(
			internalAdapter.findAccountOwnerByKey({
				providerId: secondAccount.providerId,
				accountId,
			}),
		).resolves.toMatchObject({
			kind: "owned",
			user: { id: secondUser.id },
			account: {
				id: secondAccount.id,
				providerId: "second-provider-configuration",
			},
		});
		await expect(
			internalAdapter.findAccountOwnerByKey({
				providerId: "missing-provider-configuration",
				accountId,
			}),
		).resolves.toBeNull();
	});

	it("reports an account whose owner is missing", async () => {
		const database = opts.database as DatabaseSync;
		const account = await (async () => {
			database.exec("PRAGMA foreign_keys = OFF");
			try {
				return await internalAdapter.createAccount({
					userId: "missing-account-owner",
					providerId: "orphaned-provider",
					accountId: "orphaned-subject",
				});
			} finally {
				database.exec("PRAGMA foreign_keys = ON");
			}
		})();

		await expect(
			internalAdapter.findAccountOwnerByKey({
				providerId: account.providerId,
				accountId: account.accountId,
			}),
		).resolves.toMatchObject({
			kind: "orphaned",
			account: { id: account.id, userId: "missing-account-owner" },
		});
	});

	it("finds the same credential account after the user email changes", async () => {
		const user = await internalAdapter.createUser(
			{
				name: "Stable Credential User",
				email: "stable.credential@example.com",
			},
			{ method: "test" },
		);
		const account = await internalAdapter.createAccount({
			userId: user.id,
			providerId: "credential",
			accountId: user.id,
			password: "password-hash",
		});

		await expect(
			internalAdapter.findCredentialAccount(user.id),
		).resolves.toMatchObject({ id: account.id, accountId: user.id });
		await internalAdapter.updateUser(user.id, {
			email: "changed.stable.credential@example.com",
		});
		await expect(
			internalAdapter.findCredentialAccount(user.id),
		).resolves.toMatchObject({ id: account.id, accountId: user.id });
	});

	it("should delete multiple accounts for a user", async () => {
		const user = await internalAdapter.createUser(
			{
				name: "Accounts Delete User",
				email: "accounts.delete@example.com",
			},
			{ method: "test" },
		);

		await internalAdapter.createAccount({
			userId: user.id,
			providerId: "test-provider-1",
			accountId: "test-account-id-2",
		});

		await internalAdapter.createAccount({
			userId: user.id,
			providerId: "test-provider-2",
			accountId: "test-account-id-3",
		});

		let accounts = await internalAdapter.findAccounts(user.id);
		expect(accounts.length).toBe(2);

		await internalAdapter.deleteAccounts(user.id);

		accounts = await internalAdapter.findAccounts(user.id);
		expect(accounts.length).toBe(0);
	});

	it("listSessions should skip missing sessions without blanking the list", async () => {
		const testMap = new Map<string, string>();

		const testOpts = {
			database: new DatabaseSync(":memory:"),
			secondaryStorage: createStringSecondaryStorage(testMap),
		} satisfies BetterAuthOptions;

		await (await getMigrations(testOpts)).runMigrations();

		const testCtx = await init(testOpts);
		const testInternalAdapter = testCtx.internalAdapter;

		const user = await testInternalAdapter.createUser(
			{
				name: "test-user-skip",
				email: "test-skip@email.com",
			},
			{ method: "test" },
		);

		// Create 3 sessions
		const session1 = await testInternalAdapter.createSession(user.id);
		const session2 = await testInternalAdapter.createSession(user.id);
		const session3 = await testInternalAdapter.createSession(user.id);

		// Verify all 3 sessions exist
		let sessions = await testInternalAdapter.listSessions(user.id);
		expect(sessions.length).toBe(3);

		// Delete session2 from storage (simulating missing/expired session)
		testMap.delete(session2.token);

		// listSessions should still return session1 and session3
		sessions = await testInternalAdapter.listSessions(user.id);
		expect(sessions.length).toBe(2);
		expect(sessions.map((s) => s.token).sort()).toEqual(
			[session1.token, session3.token].sort(),
		);
	});

	it("defers secondary session deletion until commit and discards it on rollback", async () => {
		const testMap = new Map<string, string>();
		const testOpts = {
			database: new DatabaseSync(":memory:"),
			secondaryStorage: createStringSecondaryStorage(testMap),
		} satisfies BetterAuthOptions;
		await (await getMigrations(testOpts)).runMigrations();
		const testCtx = await init(testOpts);
		const user = await testCtx.internalAdapter.createUser(
			{
				name: "transactional-session-user",
				email: "transactional-session@example.com",
			},
			{ method: "test" },
		);
		const session = await testCtx.internalAdapter.createSession(user.id);

		await expect(
			runWithTransaction(testCtx.adapter, async () => {
				await testCtx.internalAdapter.deleteUserSessions(user.id);
				expect(testMap.has(session.token)).toBe(true);
				throw new Error("rollback");
			}),
		).rejects.toThrow("rollback");
		expect(testMap.has(session.token)).toBe(true);
		expect(testMap.has(`active-sessions-${user.id}`)).toBe(true);

		await runWithTransaction(testCtx.adapter, async () => {
			await testCtx.internalAdapter.deleteUserSessions(user.id);
			expect(testMap.has(session.token)).toBe(true);
		});
		expect(testMap.has(session.token)).toBe(false);
		expect(testMap.has(`active-sessions-${user.id}`)).toBe(false);
	});

	it("defers secondary session creation until commit and discards it on rollback", async () => {
		const testMap = new Map<string, string>();
		const testOpts = {
			database: new DatabaseSync(":memory:"),
			secondaryStorage: createStringSecondaryStorage(testMap),
			session: { storeSessionInDatabase: true },
		} satisfies BetterAuthOptions;
		await (await getMigrations(testOpts)).runMigrations();
		const testCtx = await init(testOpts);
		const user = await testCtx.internalAdapter.createUser(
			{
				name: "deferred-session-user",
				email: "deferred-session@example.com",
			},
			{ method: "test" },
		);

		const committed = await runWithTransaction(testCtx.adapter, async () => {
			const session = await testCtx.internalAdapter.createSession(
				user.id,
				undefined,
				undefined,
				undefined,
				{ deferSecondaryStorageWrites: true },
			);
			expect(testMap.has(session.token)).toBe(false);
			return session;
		});
		expect(testMap.has(committed.token)).toBe(true);

		let rolledBackToken = "";
		await expect(
			runWithTransaction(testCtx.adapter, async () => {
				const session = await testCtx.internalAdapter.createSession(
					user.id,
					undefined,
					undefined,
					undefined,
					{ deferSecondaryStorageWrites: true },
				);
				rolledBackToken = session.token;
				expect(testMap.has(session.token)).toBe(false);
				throw new Error("rollback");
			}),
		).rejects.toThrow("rollback");
		expect(testMap.has(rolledBackToken)).toBe(false);
	});

	/**
	 * @see https://github.com/better-auth/better-auth/pull/10473#discussion_r3626724281
	 */
	it("rejects deferred secondary-only session creation when persistence fails", async () => {
		const testMap = new Map<string, string>();
		const secondaryStorage = createStringSecondaryStorage(testMap);
		const testOpts = {
			database: new DatabaseSync(":memory:"),
			secondaryStorage: {
				...secondaryStorage,
				set: async () => {
					throw new Error("secondary storage unavailable");
				},
			},
		} satisfies BetterAuthOptions;
		await (await getMigrations(testOpts)).runMigrations();
		const testCtx = await init(testOpts);
		const user = await testCtx.internalAdapter.createUser(
			{
				name: "failed-deferred-session-user",
				email: "failed-deferred-session@example.com",
			},
			{ method: "test" },
		);

		await expect(
			runWithTransaction(testCtx.adapter, () =>
				testCtx.internalAdapter.createSession(
					user.id,
					undefined,
					undefined,
					undefined,
					{ deferSecondaryStorageWrites: true },
				),
			),
		).rejects.toThrow("secondary storage unavailable");
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/11642
	 */
	it("keeps a secondary-only session write inside the transaction even when deferral is requested", async () => {
		const testMap = new Map<string, string>();
		const secondaryStorage = createStringSecondaryStorage(testMap);
		const testOpts = {
			database: new DatabaseSync(":memory:"),
			secondaryStorage: {
				...secondaryStorage,
				set: async () => {
					throw new Error("secondary storage unavailable");
				},
			},
		} satisfies BetterAuthOptions;
		await (await getMigrations(testOpts)).runMigrations();
		const testCtx = await init(testOpts);

		await expect(
			runWithTransaction(testCtx.adapter, async () => {
				const user = await testCtx.internalAdapter.createUser(
					{
						name: "rolled-back-user",
						email: "rolled-back@example.com",
					},
					{ method: "test" },
				);
				await testCtx.internalAdapter.createSession(
					user.id,
					undefined,
					undefined,
					undefined,
					{ deferSecondaryStorageWrites: true },
				);
			}),
		).rejects.toThrow("secondary storage unavailable");
		expect(
			await testCtx.internalAdapter.findUserByEmail("rolled-back@example.com"),
		).toBeNull();
	});

	/**
	 * @see https://github.com/better-auth/better-auth/pull/10390#discussion_r3585595438
	 */
	it("preserves sessions created after user session deletion is requested", async () => {
		const testMap = new Map<string, string>();
		const testOpts = {
			database: new DatabaseSync(":memory:"),
			secondaryStorage: createStringSecondaryStorage(testMap),
		} satisfies BetterAuthOptions;
		await (await getMigrations(testOpts)).runMigrations();
		const testCtx = await init(testOpts);
		const user = await testCtx.internalAdapter.createUser(
			{
				name: "replacement-session-user",
				email: "replacement-session@example.com",
			},
			{ method: "test" },
		);
		const previousSession = await testCtx.internalAdapter.createSession(
			user.id,
		);

		const replacementSession = await runWithTransaction(
			testCtx.adapter,
			async () => {
				await testCtx.internalAdapter.deleteUserSessions(user.id);
				const session = await testCtx.internalAdapter.createSession(user.id);

				expect(testMap.has(previousSession.token)).toBe(true);
				expect(testMap.has(session.token)).toBe(false);
				return session;
			},
		);

		expect(testMap.has(previousSession.token)).toBe(false);
		expect(testMap.has(replacementSession.token)).toBe(true);
		expect(testMap.has(`pending-session-${replacementSession.token}`)).toBe(
			false,
		);
		expect(
			safeJSONParse<{ token: string }[]>(
				testMap.get(`active-sessions-${user.id}`) ?? "[]",
			),
		).toEqual([expect.objectContaining({ token: replacementSession.token })]);
	});

	/**
	 * @see https://github.com/better-auth/better-auth/pull/10390
	 */
	it("keeps stored sessions when the revocation snapshot cannot be read", async () => {
		const testMap = new Map<string, string>();
		const storage = createStringSecondaryStorage(testMap);
		let shouldFailActiveSessionReads = false;
		const testOpts = {
			database: new DatabaseSync(":memory:"),
			secondaryStorage: {
				...storage,
				get(key: string) {
					if (
						shouldFailActiveSessionReads &&
						key.startsWith("active-sessions-")
					) {
						throw new Error("secondary storage is unavailable");
					}
					return storage.get(key);
				},
			},
			session: {
				storeSessionInDatabase: true,
			},
		} satisfies BetterAuthOptions;
		await (await getMigrations(testOpts)).runMigrations();
		const testCtx = await init(testOpts);
		const user = await testCtx.internalAdapter.createUser(
			{
				name: "snapshot-failure-user",
				email: "snapshot-failure@example.com",
			},
			{ method: "test" },
		);
		const session = await testCtx.internalAdapter.createSession(user.id);

		shouldFailActiveSessionReads = true;
		await expect(
			testCtx.internalAdapter.deleteUserSessions(user.id),
		).rejects.toThrow("secondary storage is unavailable");

		shouldFailActiveSessionReads = false;
		testMap.delete(session.token);
		const storedSession = await testCtx.internalAdapter.findSession(
			session.token,
		);
		expect(storedSession?.session.token).toBe(session.token);
	});

	it("listSessions should skip malformed session data (valid JSON but wrong structure)", async () => {
		const testMap = new Map<string, string>();

		const testOpts = {
			database: new DatabaseSync(":memory:"),
			secondaryStorage: createStringSecondaryStorage(testMap),
		} satisfies BetterAuthOptions;

		await (await getMigrations(testOpts)).runMigrations();

		const testCtx = await init(testOpts);
		const testInternalAdapter = testCtx.internalAdapter;

		const user = await testInternalAdapter.createUser(
			{
				name: "test-user-malformed",
				email: "test-malformed@email.com",
			},
			{ method: "test" },
		);

		// Create 3 sessions
		const session1 = await testInternalAdapter.createSession(user.id);
		const session2 = await testInternalAdapter.createSession(user.id);
		const session3 = await testInternalAdapter.createSession(user.id);

		// Set session2 to valid JSON but malformed structure (session is null, will throw on property access)
		testMap.set(session2.token, JSON.stringify({ session: null, user: null }));

		// listSessions should still return session1 and session3
		const sessions = await testInternalAdapter.listSessions(user.id);
		expect(sessions.length).toBe(2);
		expect(sessions.map((s) => s.token).sort()).toEqual(
			[session1.token, session3.token].sort(),
		);
	});

	it("listSessions should skip corrupt/unparsable sessions without blanking the list", async () => {
		const testMap = new Map<string, string>();

		const testOpts = {
			database: new DatabaseSync(":memory:"),
			secondaryStorage: createStringSecondaryStorage(testMap),
		} satisfies BetterAuthOptions;

		await (await getMigrations(testOpts)).runMigrations();

		const testCtx = await init(testOpts);
		const testInternalAdapter = testCtx.internalAdapter;

		const user = await testInternalAdapter.createUser(
			{
				name: "test-user-corrupt",
				email: "test-corrupt@email.com",
			},
			{ method: "test" },
		);

		// Create 3 sessions
		const session1 = await testInternalAdapter.createSession(user.id);
		const session2 = await testInternalAdapter.createSession(user.id);
		const session3 = await testInternalAdapter.createSession(user.id);

		// Corrupt session2 data
		testMap.set(session2.token, "invalid-json{{{");

		// listSessions should still return session1 and session3
		const sessions = await testInternalAdapter.listSessions(user.id);
		expect(sessions.length).toBe(2);
		expect(sessions.map((s) => s.token).sort()).toEqual(
			[session1.token, session3.token].sort(),
		);
	});

	it("listSessions should return empty array when all sessions are missing/corrupt", async () => {
		const testMap = new Map<string, string>();
		const testOpts = {
			database: new DatabaseSync(":memory:"),
			secondaryStorage: createStringSecondaryStorage(testMap),
		} satisfies BetterAuthOptions;

		await (await getMigrations(testOpts)).runMigrations();

		const testCtx = await init(testOpts);
		const testInternalAdapter = testCtx.internalAdapter;

		const user = await testInternalAdapter.createUser(
			{
				name: "test-user-all-corrupt",
				email: "test-all-corrupt@email.com",
			},
			{ method: "test" },
		);

		// Create 2 sessions
		const session1 = await testInternalAdapter.createSession(user.id);
		const session2 = await testInternalAdapter.createSession(user.id);

		// Corrupt both sessions
		testMap.set(session1.token, "invalid-json");
		testMap.set(session2.token, "also-invalid");

		// listSessions should return empty array
		const sessions = await testInternalAdapter.listSessions(user.id);
		expect(sessions.length).toBe(0);
	});

	it.each([
		{
			caseName: "malformed JSON sessions",
			storedValue: "invalid-json{{{",
		},
		{
			caseName: "JSON null sessions",
			storedValue: "null",
		},
	])(
		"findSessions skips $caseName without discarding valid sessions",
		async ({ storedValue }) => {
			const testMap = new Map<string, string>();
			const testOpts = {
				database: new DatabaseSync(":memory:"),
				secondaryStorage: createStringSecondaryStorage(testMap),
			} satisfies BetterAuthOptions;

			await (await getMigrations(testOpts)).runMigrations();
			const { internalAdapter } = await init(testOpts);
			const user = await internalAdapter.createUser(
				{
					name: "test-user-find",
					email: "test-find@email.com",
				},
				{ method: "test" },
			);
			const session1 = await internalAdapter.createSession(user.id);
			const session2 = await internalAdapter.createSession(user.id);
			const session3 = await internalAdapter.createSession(user.id);

			testMap.set(session2.token, storedValue);

			const sessions = await internalAdapter.findSessions([
				session1.token,
				session2.token,
				session3.token,
			]);

			expect(sessions.map(({ session }) => session.token)).toEqual([
				session1.token,
				session3.token,
			]);
		},
	);

	it("should update session and active-sessions list in secondary storage", async () => {
		const testMap = new Map<string, string>();
		const testExpirationMap = new Map<string, number>();

		const testOpts = {
			database: new DatabaseSync(":memory:"),
			secondaryStorage: createStringSecondaryStorage(
				testMap,
				testExpirationMap,
			),
		} satisfies BetterAuthOptions;

		// Run migrations for the new database
		await (await getMigrations(testOpts)).runMigrations();

		const testCtx = await init(testOpts);
		const testInternalAdapter = testCtx.internalAdapter;

		// Create a user first
		const user = await testInternalAdapter.createUser(
			{
				name: "test-user-update",
				email: "test-update@email.com",
			},
			{ method: "test" },
		);

		// Create a session
		const session = await testInternalAdapter.createSession(user.id);

		// Verify session is in secondary storage
		const storedSessionStr = testMap.get(session.token);
		expect(storedSessionStr).toBeDefined();

		const storedSession = safeJSONParse<{
			session: Session;
			user: User;
		}>(storedSessionStr!);

		expect(storedSession?.session.ipAddress).toBe("");

		// Get initial active-sessions list
		const initialListStr = testMap.get(`active-sessions-${user.id}`);
		expect(initialListStr).toBeDefined();
		const initialList = safeJSONParse<{ token: string; expiresAt: number }[]>(
			initialListStr!,
		);
		expect(initialList).toBeDefined();
		expect(initialList!.length).toBe(1);
		const initialExpiresAt = initialList![0]!.expiresAt;

		// Update the session with new ipAddress and expiresAt
		const updatedIpAddress = "192.168.1.1";
		const newExpiresAt = new Date(initialExpiresAt + 60 * 60 * 1000);
		await testInternalAdapter.updateSession(session.token, {
			ipAddress: updatedIpAddress,
			expiresAt: newExpiresAt,
		});

		// Get the session from secondary storage again
		const updatedStoredSessionStr = testMap.get(session.token);
		expect(updatedStoredSessionStr).toBeDefined();

		const updatedStoredSession = safeJSONParse<{
			session: Session;
			user: User;
		}>(updatedStoredSessionStr!);

		// The session in secondary storage MUST have the updated data
		expect(updatedStoredSession?.session.ipAddress).toBe(updatedIpAddress);

		// User should still be intact
		expect(updatedStoredSession?.user.id).toBe(user.id);

		// Get updated active-sessions list
		const updatedListStr = testMap.get(`active-sessions-${user.id}`);
		expect(updatedListStr).toBeDefined();
		const updatedList = safeJSONParse<{ token: string; expiresAt: number }[]>(
			updatedListStr!,
		);
		expect(updatedList).toBeDefined();

		// The expiresAt in active-sessions list should be updated
		expect(updatedList!.length).toBe(1);
		expect(updatedList![0]!.token).toBe(session.token);
		expect(updatedList![0]!.expiresAt).toBe(newExpiresAt.getTime());

		// TTL should also be updated
		const updatedTTL = testExpirationMap.get(`active-sessions-${user.id}`);
		const expectedTTL = Math.floor(
			(newExpiresAt.getTime() - Date.now()) / 1000,
		);
		expect(updatedTTL).toBeDefined();
		expect(updatedTTL! - expectedTTL).toBeLessThanOrEqual(1);
		expect(updatedTTL! - expectedTTL).toBeGreaterThanOrEqual(0);
	});

	it("should deduplicate sessions when active-sessions list contains duplicates", async () => {
		const testMap = new Map<string, string>();
		const testExpirationMap = new Map<string, number>();

		const testOpts = {
			database: new DatabaseSync(":memory:"),
			secondaryStorage: createStringSecondaryStorage(
				testMap,
				testExpirationMap,
			),
		} satisfies BetterAuthOptions;

		await (await getMigrations(testOpts)).runMigrations();
		const testAuthContext = await init(testOpts);
		const testInternalAdapter = testAuthContext.internalAdapter;

		// Create a user
		const user = await testInternalAdapter.createUser(
			{
				name: "corrupt-sessions-test-user",
				email: "corrupt-sessions-test@example.com",
			},
			{ method: "test" },
		);

		// Create a session
		const session = await testInternalAdapter.createSession(user.id);

		// Manually corrupt the active-sessions list by adding duplicate tokens
		const listStr = testMap.get(`active-sessions-${user.id}`);
		const list = safeJSONParse<{ token: string; expiresAt: number }[]>(
			listStr!,
		);

		// Add duplicates of the same token
		const corruptedList = [
			...list!,
			{ token: session.token, expiresAt: session.expiresAt.getTime() },
			{ token: session.token, expiresAt: session.expiresAt.getTime() },
		];
		testMap.set(`active-sessions-${user.id}`, JSON.stringify(corruptedList));

		// Verify corruption
		const corruptedListStr = testMap.get(`active-sessions-${user.id}`);
		const parsed = safeJSONParse<{ token: string; expiresAt: number }[]>(
			corruptedListStr!,
		);
		expect(parsed!.length).toBe(3); // 1 original + 2 duplicates

		// listSessions should deduplicate and return only unique sessions
		const sessions = await testInternalAdapter.listSessions(user.id);
		expect(sessions.length).toBe(1);
	});

	describe("verification secondary storage", () => {
		function createMockStorage() {
			const dataMap = new Map<string, string>();
			const ttlMap = new Map<string, number>();
			return {
				dataMap,
				ttlMap,
				storage: createStringSecondaryStorage(dataMap, ttlMap),
			};
		}

		it("should store verification in secondary storage by default", async () => {
			const { dataMap, ttlMap, storage } = createMockStorage();

			const secondaryOnlyOpts = {
				database: new DatabaseSync(":memory:"),
				secondaryStorage: storage,
			} satisfies BetterAuthOptions;

			await (await getMigrations(secondaryOnlyOpts)).runMigrations();
			const ctx = await init(secondaryOnlyOpts);

			const verification = await ctx.internalAdapter.createVerificationValue({
				identifier: "test-verification",
				value: "test-value",
				expiresAt: new Date(Date.now() + 60000),
			});

			expect(dataMap.has(`verification:${verification!.identifier}`)).toBe(
				true,
			);
			expect(ttlMap.has(`verification:${verification!.identifier}`)).toBe(true);
		});

		it("should find verification from secondary storage", async () => {
			const { storage } = createMockStorage();

			const secondaryOnlyOpts = {
				database: new DatabaseSync(":memory:"),
				secondaryStorage: storage,
			} satisfies BetterAuthOptions;

			await (await getMigrations(secondaryOnlyOpts)).runMigrations();
			const ctx = await init(secondaryOnlyOpts);

			await ctx.internalAdapter.createVerificationValue({
				identifier: "find-test",
				value: "find-value",
				expiresAt: new Date(Date.now() + 60000),
			});

			const found =
				await ctx.internalAdapter.findVerificationValue("find-test");
			expect(found).not.toBeNull();
			expect(found?.identifier).toBe("find-test");
			expect(found?.value).toBe("find-value");
		});

		it("should NOT store in database when secondary-only mode", async () => {
			const { dataMap, storage } = createMockStorage();

			const secondaryOnlyOpts = {
				database: new DatabaseSync(":memory:"),
				secondaryStorage: storage,
			} satisfies BetterAuthOptions;

			await (await getMigrations(secondaryOnlyOpts)).runMigrations();
			const ctx = await init(secondaryOnlyOpts);

			await ctx.internalAdapter.createVerificationValue({
				identifier: "secondary-only-test",
				value: "test-value",
				expiresAt: new Date(Date.now() + 60000),
			});

			expect(dataMap.has("verification:secondary-only-test")).toBe(true);

			dataMap.clear();
			const found = await ctx.internalAdapter.findVerificationValue(
				"secondary-only-test",
			);
			expect(found).toBeNull(); // Proves DB was NOT used
		});

		it("should delete verification from secondary storage", async () => {
			const { dataMap, storage } = createMockStorage();

			const secondaryOnlyOpts = {
				database: new DatabaseSync(":memory:"),
				secondaryStorage: storage,
			} satisfies BetterAuthOptions;

			await (await getMigrations(secondaryOnlyOpts)).runMigrations();
			const ctx = await init(secondaryOnlyOpts);

			await ctx.internalAdapter.createVerificationValue({
				identifier: "delete-test",
				value: "delete-value",
				expiresAt: new Date(Date.now() + 60000),
			});

			expect(dataMap.has("verification:delete-test")).toBe(true);

			await ctx.internalAdapter.deleteVerificationByIdentifier("delete-test");

			expect(dataMap.has("verification:delete-test")).toBe(false);
		});

		it("should store in both when storeInDatabase is true", async () => {
			const { dataMap, storage } = createMockStorage();

			const dualStorageOpts = {
				database: new DatabaseSync(":memory:"),
				verification: {
					storeInDatabase: true,
				},
				secondaryStorage: storage,
			} satisfies BetterAuthOptions;

			await (await getMigrations(dualStorageOpts)).runMigrations();
			const ctx = await init(dualStorageOpts);

			await ctx.internalAdapter.createVerificationValue({
				identifier: "both-test",
				value: "both-value",
				expiresAt: new Date(Date.now() + 60000),
			});

			expect(dataMap.has("verification:both-test")).toBe(true);

			dataMap.clear();
			const found =
				await ctx.internalAdapter.findVerificationValue("both-test");
			expect(found).not.toBeNull();
			expect(found?.value).toBe("both-value");
		});

		it("should fallback to database when not in secondary storage", async () => {
			const { dataMap, storage } = createMockStorage();

			const dualStorageOpts = {
				database: new DatabaseSync(":memory:"),
				verification: {
					storeInDatabase: true,
				},
				secondaryStorage: storage,
			} satisfies BetterAuthOptions;

			await (await getMigrations(dualStorageOpts)).runMigrations();
			const ctx = await init(dualStorageOpts);

			await ctx.internalAdapter.createVerificationValue({
				identifier: "fallback-test",
				value: "fallback-value",
				expiresAt: new Date(Date.now() + 60000),
			});

			dataMap.clear();

			const found =
				await ctx.internalAdapter.findVerificationValue("fallback-test");
			expect(found).not.toBeNull();
			expect(found?.value).toBe("fallback-value");
		});

		it("should set correct TTL based on expiresAt", async () => {
			const { ttlMap, storage } = createMockStorage();

			const secondaryOnlyOpts = {
				database: new DatabaseSync(":memory:"),
				secondaryStorage: storage,
			} satisfies BetterAuthOptions;

			await (await getMigrations(secondaryOnlyOpts)).runMigrations();
			const ctx = await init(secondaryOnlyOpts);

			const expiresIn = 300000; // 5 minutes in ms
			const expiresAt = new Date(Date.now() + expiresIn);

			await ctx.internalAdapter.createVerificationValue({
				identifier: "ttl-test",
				value: "ttl-value",
				expiresAt,
			});

			const ttl = ttlMap.get("verification:ttl-test");
			expect(ttl).toBeDefined();
			expect(ttl).toBeGreaterThanOrEqual(298);
			expect(ttl).toBeLessThanOrEqual(300);
		});

		it.for([
			{ mode: "database", secondary: false, storeInDatabase: false },
			{ mode: "secondary storage", secondary: true, storeInDatabase: false },
			{ mode: "both", secondary: true, storeInDatabase: true },
		])(
			"keeps the stored value when an update.before hook vetoes an update ($mode)",
			async ({ secondary, storeInDatabase }) => {
				const { dataMap, storage } = createMockStorage();
				const veto = vi.fn().mockReturnValue(false);
				const opts = {
					database: new DatabaseSync(":memory:"),
					verification: { storeInDatabase },
					secondaryStorage: secondary ? storage : undefined,
					databaseHooks: { verification: { update: { before: veto } } },
				} satisfies BetterAuthOptions;
				await (await getMigrations(opts)).runMigrations();
				const ctx = await init(opts);
				await ctx.internalAdapter.createVerificationValue({
					identifier: "veto-update",
					value: "stored",
					expiresAt: new Date(Date.now() + 60_000),
				});

				const updated =
					await ctx.internalAdapter.updateVerificationByIdentifier(
						"veto-update",
						{ value: "replacement" },
					);

				expect(veto).toHaveBeenCalledTimes(1);
				expect(updated).toBeNull();
				const found =
					await ctx.internalAdapter.findVerificationValue("veto-update");
				expect(found?.value).toBe("stored");
				if (storeInDatabase) {
					dataMap.clear();
					const fromDatabase =
						await ctx.internalAdapter.findVerificationValue("veto-update");
					expect(fromDatabase?.value).toBe("stored");
				}
			},
		);

		it.for([{ transaction: false }, { transaction: true }])(
			"shows an update.after hook the updated value in both stores (transaction: $transaction)",
			async ({ transaction }) => {
				const { storage } = createMockStorage();
				const seen: (string | undefined)[] = [];
				let readVerification: () => Promise<void> = async () => {};
				const opts = {
					database: new DatabaseSync(":memory:"),
					verification: { storeInDatabase: true },
					secondaryStorage: storage,
					databaseHooks: {
						verification: { update: { after: () => readVerification() } },
					},
				} satisfies BetterAuthOptions;
				await (await getMigrations(opts)).runMigrations();
				const ctx = await init(opts);
				readVerification = async () => {
					const found =
						await ctx.internalAdapter.findVerificationValue("after-update");
					seen.push(found?.value);
				};
				await ctx.internalAdapter.createVerificationValue({
					identifier: "after-update",
					value: "stored",
					expiresAt: new Date(Date.now() + 60_000),
				});
				const update = () =>
					ctx.internalAdapter.updateVerificationByIdentifier("after-update", {
						value: "replacement",
					});

				if (transaction) {
					await runWithTransaction(ctx.adapter, update);
				} else {
					await update();
				}

				expect(seen).toEqual(["replacement"]);
			},
		);

		it("updates the secondary storage copy when an update.after hook throws (both)", async () => {
			const { dataMap, storage } = createMockStorage();
			const opts = {
				database: new DatabaseSync(":memory:"),
				verification: { storeInDatabase: true },
				secondaryStorage: storage,
				databaseHooks: {
					verification: {
						update: {
							async after() {
								throw new Error("after hook failed");
							},
						},
					},
				},
			} satisfies BetterAuthOptions;
			await (await getMigrations(opts)).runMigrations();
			const ctx = await init(opts);
			await ctx.internalAdapter.createVerificationValue({
				identifier: "throwing-after",
				value: "stored",
				expiresAt: new Date(Date.now() + 60_000),
			});

			await expect(
				ctx.internalAdapter.updateVerificationByIdentifier("throwing-after", {
					value: "replacement",
				}),
			).rejects.toThrow("after hook failed");

			const cached = safeJSONParse<{ value: string }>(
				dataMap.get("verification:throwing-after") ?? "",
			);
			expect(cached?.value).toBe("replacement");
		});

		it.for([
			{ mode: "secondary storage", secondary: true },
			{ mode: "database", secondary: false },
		])(
			"does not run update.after hooks when no verification value was updated ($mode)",
			async ({ secondary }) => {
				const { storage } = createMockStorage();
				const after = vi.fn();
				const opts = {
					database: new DatabaseSync(":memory:"),
					secondaryStorage: secondary ? storage : undefined,
					databaseHooks: { verification: { update: { after } } },
				} satisfies BetterAuthOptions;
				await (await getMigrations(opts)).runMigrations();
				const ctx = await init(opts);

				const updated =
					await ctx.internalAdapter.updateVerificationByIdentifier(
						"no-such-verification",
						{ value: "replacement" },
					);

				expect(updated).toBeNull();
				expect(after).not.toHaveBeenCalled();
			},
		);

		it("does not run user update.after hooks when no user was updated", async () => {
			const after = vi.fn();
			const opts = {
				database: new DatabaseSync(":memory:"),
				databaseHooks: { user: { update: { after } } },
			} satisfies BetterAuthOptions;
			await (await getMigrations(opts)).runMigrations();
			const ctx = await init(opts);

			const updated = await ctx.internalAdapter.updateUser("no-such-user", {
				name: "renamed",
			});

			expect(updated).toBeNull();
			expect(after).not.toHaveBeenCalled();
		});

		it("runs update.after hooks and rejects when the cache write fails after the database update (both)", async () => {
			const { storage } = createMockStorage();
			let failWrites = false;
			const after = vi.fn();
			const opts = {
				database: new DatabaseSync(":memory:"),
				verification: { storeInDatabase: true },
				secondaryStorage: {
					...storage,
					set(key, value, ttl) {
						if (failWrites) throw new Error("cache write failed");
						return storage.set(key, value, ttl);
					},
				},
				databaseHooks: { verification: { update: { after } } },
			} satisfies BetterAuthOptions;
			await (await getMigrations(opts)).runMigrations();
			const ctx = await init(opts);
			await ctx.internalAdapter.createVerificationValue({
				identifier: "cache-write-fails",
				value: "stored",
				expiresAt: new Date(Date.now() + 60_000),
			});
			failWrites = true;

			await expect(
				ctx.internalAdapter.updateVerificationByIdentifier(
					"cache-write-fails",
					{ value: "replacement" },
				),
			).rejects.toThrow("cache write failed");

			expect(after).toHaveBeenCalledTimes(1);
			expect(after.mock.calls[0]![0]).toMatchObject({ value: "replacement" });
		});

		it("does not report an update to a secondary storage value that is gone", async () => {
			const { storage } = createMockStorage();
			const opts = {
				database: new DatabaseSync(":memory:"),
				secondaryStorage: storage,
			} satisfies BetterAuthOptions;
			await (await getMigrations(opts)).runMigrations();
			const ctx = await init(opts);

			const updated = await ctx.internalAdapter.updateVerificationByIdentifier(
				"missing-update",
				{ value: "replacement" },
			);

			expect(updated).toBeNull();
			expect(
				await ctx.internalAdapter.findVerificationValue("missing-update"),
			).toBeNull();
		});

		it("keeps the secondary storage copy when the database row is gone (both)", async () => {
			const { storage } = createMockStorage();
			const opts = {
				database: new DatabaseSync(":memory:"),
				verification: { storeInDatabase: true },
				secondaryStorage: storage,
			} satisfies BetterAuthOptions;
			await (await getMigrations(opts)).runMigrations();
			const ctx = await init(opts);
			await ctx.internalAdapter.createVerificationValue({
				identifier: "gone-from-database",
				value: "stored",
				expiresAt: new Date(Date.now() + 60_000),
			});
			await ctx.adapter.deleteMany({
				model: "verification",
				where: [{ field: "identifier", value: "gone-from-database" }],
			});

			const updated = await ctx.internalAdapter.updateVerificationByIdentifier(
				"gone-from-database",
				{ value: "replacement" },
			);

			expect(updated).toBeNull();
			const cached =
				await ctx.internalAdapter.findVerificationValue("gone-from-database");
			expect(cached?.value).toBe("stored");
		});
	});

	describe("safeJSONParse date revival in secondary storage", () => {
		/**
		 * Simulates a Redis client that auto-parses JSON (e.g. ioredis with
		 * certain configurations). The `get` method returns a pre-parsed object
		 * where date fields are still ISO 8601 strings, not Date instances.
		 */
		function createPreParsedStorage() {
			const dataMap = new Map<string, unknown>();
			const ttlMap = new Map<string, number>();
			return {
				dataMap,
				ttlMap,
				storage: {
					set(key: string, value: string, ttl?: number) {
						// Store as pre-parsed object (simulating Redis auto-parse)
						dataMap.set(key, JSON.parse(value));
						if (ttl) ttlMap.set(key, ttl);
					},
					get(key: string) {
						return dataMap.get(key) ?? null;
					},
					getAndDelete(key: string) {
						const value = dataMap.get(key) ?? null;
						dataMap.delete(key);
						ttlMap.delete(key);
						return value;
					},
					increment(key: string, ttl: number) {
						const current = Number(dataMap.get(key) ?? 0);
						const count = Number.isFinite(current) ? current + 1 : 1;
						dataMap.set(key, count);
						if (current === 0) ttlMap.set(key, ttl);
						return count;
					},
					delete(key: string) {
						dataMap.delete(key);
						ttlMap.delete(key);
					},
				},
			};
		}

		it("should return Date objects from findVerificationValue when storage returns pre-parsed objects", async () => {
			const { storage } = createPreParsedStorage();

			const opts = {
				database: new DatabaseSync(":memory:"),
				secondaryStorage: storage,
			} satisfies BetterAuthOptions;

			await (await getMigrations(opts)).runMigrations();
			const ctx = await init(opts);

			await ctx.internalAdapter.createVerificationValue({
				identifier: "date-test",
				value: "test-value",
				expiresAt: new Date(Date.now() + 60000),
			});

			const found =
				await ctx.internalAdapter.findVerificationValue("date-test");
			expect(found).not.toBeNull();
			expect(found!.expiresAt).toBeInstanceOf(Date);
			expect(found!.createdAt).toBeInstanceOf(Date);
			expect(found!.updatedAt).toBeInstanceOf(Date);
		});

		it("should correctly detect expired verification when storage returns pre-parsed objects", async () => {
			const { storage } = createPreParsedStorage();

			const opts = {
				database: new DatabaseSync(":memory:"),
				secondaryStorage: storage,
			} satisfies BetterAuthOptions;

			await (await getMigrations(opts)).runMigrations();
			const ctx = await init(opts);

			await ctx.internalAdapter.createVerificationValue({
				identifier: "expiry-check",
				value: "test-value",
				expiresAt: new Date(Date.now() + 60000),
			});

			const found =
				await ctx.internalAdapter.findVerificationValue("expiry-check");
			expect(found).not.toBeNull();
			// This comparison would silently fail if expiresAt were a string
			// because string < Date coerces to NaN, making it always false
			expect(found!.expiresAt > new Date()).toBe(true);
			expect(found!.expiresAt < new Date(Date.now() + 120000)).toBe(true);
		});

		it("should return Date objects for all date fields across multiple reads", async () => {
			const { storage } = createPreParsedStorage();

			const opts = {
				database: new DatabaseSync(":memory:"),
				secondaryStorage: storage,
			} satisfies BetterAuthOptions;

			await (await getMigrations(opts)).runMigrations();
			const ctx = await init(opts);

			const expiresAt = new Date(Date.now() + 60000);
			await ctx.internalAdapter.createVerificationValue({
				identifier: "multi-read-test",
				value: "test-value",
				expiresAt,
			});

			// First read: safeJSONParse receives pre-parsed object from storage
			const first =
				await ctx.internalAdapter.findVerificationValue("multi-read-test");
			expect(first).not.toBeNull();
			expect(first!.expiresAt).toBeInstanceOf(Date);
			expect(first!.createdAt).toBeInstanceOf(Date);
			expect(first!.updatedAt).toBeInstanceOf(Date);

			// Second read: verify consistency (the stored object wasn't mutated)
			const second =
				await ctx.internalAdapter.findVerificationValue("multi-read-test");
			expect(second).not.toBeNull();
			expect(second!.expiresAt).toBeInstanceOf(Date);
			expect(second!.expiresAt.getTime()).toBe(first!.expiresAt.getTime());
		});

		it("should preserve non-date string fields when reviving dates", async () => {
			const { storage } = createPreParsedStorage();

			const opts = {
				database: new DatabaseSync(":memory:"),
				secondaryStorage: storage,
			} satisfies BetterAuthOptions;

			await (await getMigrations(opts)).runMigrations();
			const ctx = await init(opts);

			await ctx.internalAdapter.createVerificationValue({
				identifier: "string-field-test",
				value: "my-token-value-123",
				expiresAt: new Date(Date.now() + 60000),
			});

			const found =
				await ctx.internalAdapter.findVerificationValue("string-field-test");
			expect(found).not.toBeNull();
			// Non-date strings must NOT be converted
			expect(found!.identifier).toBe("string-field-test");
			expect(typeof found!.identifier).toBe("string");
			expect(found!.value).toBe("my-token-value-123");
			expect(typeof found!.value).toBe("string");
			// Date strings MUST be converted
			expect(found!.expiresAt).toBeInstanceOf(Date);
		});
	});

	describe("consumeVerificationValue", () => {
		async function makeAdapter(overrides?: Partial<BetterAuthOptions>) {
			const opts = {
				database: new DatabaseSync(":memory:"),
				...overrides,
			} satisfies BetterAuthOptions;
			await (await getMigrations(opts)).runMigrations();
			const ctx = await init(opts);
			return ctx.internalAdapter;
		}

		it("returns the row to the first caller and null to subsequent reads", async () => {
			const adapter = await makeAdapter();
			await adapter.createVerificationValue({
				identifier: "consume:single",
				value: "user-1",
				expiresAt: new Date(Date.now() + 60_000),
			});

			const first = await adapter.consumeVerificationValue("consume:single");
			expect(first).not.toBeNull();
			expect(first!.value).toBe("user-1");

			const second = await adapter.consumeVerificationValue("consume:single");
			expect(second).toBeNull();
		});

		it("yields exactly one winner under concurrent consume", async () => {
			const adapter = await makeAdapter();
			await adapter.createVerificationValue({
				identifier: "consume:race",
				value: "user-2",
				expiresAt: new Date(Date.now() + 60_000),
			});

			const results = await Promise.all([
				adapter.consumeVerificationValue("consume:race"),
				adapter.consumeVerificationValue("consume:race"),
				adapter.consumeVerificationValue("consume:race"),
			]);

			const winners = results.filter((r) => r !== null);
			expect(winners).toHaveLength(1);
			expect(winners[0]!.value).toBe("user-2");
		});

		it("does not wait on a consume that never settles on Cloudflare Workers", async () => {
			vi.stubGlobal("navigator", { userAgent: "Cloudflare-Workers" });
			onTestFinished(() => {
				vi.unstubAllGlobals();
			});
			// The first consume stalls like I/O owned by a request that has ended.
			const before = vi
				.fn()
				.mockReturnValueOnce(new Promise(() => {}))
				.mockReturnValue(true);
			// Memory transactions never block each other, so only the lock orders consumes.
			const { internalAdapter: adapter } = await init({
				database: memoryAdapter({ verification: [] }),
				databaseHooks: { verification: { delete: { before } } },
			});
			await adapter.createVerificationValue({
				identifier: "consume:stalled",
				value: "user-stalled",
				expiresAt: new Date(Date.now() + 60_000),
			});

			void adapter.consumeVerificationValue("consume:stalled");
			await vi.waitFor(() => expect(before).toHaveBeenCalledOnce());

			const consumed =
				await adapter.consumeVerificationValue("consume:stalled");
			expect(consumed?.value).toBe("user-stalled");
		});

		/** A store without transactions whose first verification cleanup waits for `release`. */
		async function makeHeldAdapter() {
			vi.stubGlobal("navigator", { userAgent: "Cloudflare-Workers" });
			onTestFinished(() => {
				vi.unstubAllGlobals();
			});
			const database = new DatabaseSync(":memory:");
			await (await getMigrations({ database })).runMigrations();
			const db = new Kysely<Record<string, never>>({
				dialect: new NodeSqliteDialect({ database }),
			});
			let release = () => {};
			const held = new Promise<void>((resolve) => {
				release = resolve;
			});
			let holding = false;
			const { internalAdapter: adapter } = await init({
				database: (options) => {
					const base = kyselyAdapter(db, {
						type: "sqlite",
						transaction: false,
					})(options);
					const withoutTransaction: typeof base = {
						...base,
						transaction: (callback) => callback(withoutTransaction),
						deleteMany: async (data) => {
							if (data.model === "verification" && !holding) {
								holding = true;
								await held;
							}
							return base.deleteMany(data);
						},
					};
					return withoutTransaction;
				},
			});
			const create = async (identifier: string, value: string) => {
				await adapter.createVerificationValue({
					identifier,
					value,
					expiresAt: new Date(Date.now() + 60_000),
				});
				// The newest row is picked by `createdAt`.
				await new Promise((resolve) => setTimeout(resolve, 10));
			};
			return {
				adapter,
				create,
				release,
				untilHeld: () => vi.waitFor(() => expect(holding).toBe(true)),
			};
		}

		it("never consumes a superseded row on Cloudflare Workers without transactions", async () => {
			const { adapter, create, release, untilHeld } = await makeHeldAdapter();
			await create("consume:superseded", "old");
			await create("consume:superseded", "new");

			const first = adapter.consumeVerificationValue("consume:superseded");
			await untilHeld();
			const second =
				await adapter.consumeVerificationValue("consume:superseded");
			release();

			const values = [(await first)?.value, second?.value];
			expect(values).toContain("new");
			expect(values).not.toContain("old");
			expect(values.filter(Boolean)).toHaveLength(1);
		});

		it("keeps a row created while a consume is in flight", async () => {
			const { adapter, create, release, untilHeld } = await makeHeldAdapter();
			await create("consume:reissued", "first");

			const consumed = adapter.consumeVerificationValue("consume:reissued");
			await untilHeld();
			await create("consume:reissued", "second");
			release();

			expect((await consumed)?.value).toBe("first");
			const remaining = await adapter.findVerificationValue("consume:reissued");
			expect(remaining?.value).toBe("second");
		});

		it("returns null for an unknown identifier", async () => {
			const adapter = await makeAdapter();
			const result = await adapter.consumeVerificationValue("consume:missing");
			expect(result).toBeNull();
		});

		it("returns null when the row exists but has already expired", async () => {
			const adapter = await makeAdapter();
			await adapter.createVerificationValue({
				identifier: "consume:expired",
				value: "user-expired",
				expiresAt: new Date(Date.now() - 1_000),
			});

			const result = await adapter.consumeVerificationValue("consume:expired");
			expect(result).toBeNull();

			// The expired row must still be invalidated so a later replay cannot
			// consume it after a cleanup pass.
			const replay = await adapter.findVerificationValue("consume:expired");
			expect(replay).toBeNull();
		});

		it("aborts the consume when a delete.before hook returns false", async () => {
			const veto = vi.fn().mockReturnValue(false);
			const adapter = await makeAdapter({
				databaseHooks: {
					verification: {
						delete: {
							before: veto,
						},
					},
				},
			});
			await adapter.createVerificationValue({
				identifier: "consume:veto",
				value: "user-3",
				expiresAt: new Date(Date.now() + 60_000),
			});

			const result = await adapter.consumeVerificationValue("consume:veto");
			expect(result).toBeNull();
			expect(veto).toHaveBeenCalledTimes(1);

			const stillThere = await adapter.findVerificationValue("consume:veto");
			expect(stillThere).not.toBeNull();
		});

		it("fires delete.after only for the winning racer", async () => {
			const afterHook = vi.fn();
			const adapter = await makeAdapter({
				databaseHooks: {
					verification: {
						delete: {
							after: afterHook,
						},
					},
				},
			});
			await adapter.createVerificationValue({
				identifier: "consume:after-once",
				value: "user-4",
				expiresAt: new Date(Date.now() + 60_000),
			});

			const results = await Promise.all([
				adapter.consumeVerificationValue("consume:after-once"),
				adapter.consumeVerificationValue("consume:after-once"),
			]);

			expect(results.filter((r) => r !== null)).toHaveLength(1);
			expect(afterHook).toHaveBeenCalledTimes(1);
		});

		it("consumes via the original identifier when storeIdentifier is hashed", async () => {
			const adapter = await makeAdapter({
				verification: { storeIdentifier: "hashed" },
			});
			await adapter.createVerificationValue({
				identifier: "consume:hashed",
				value: "user-5",
				expiresAt: new Date(Date.now() + 60_000),
			});

			const result = await adapter.consumeVerificationValue("consume:hashed");
			expect(result).not.toBeNull();
			expect(result!.value).toBe("user-5");

			const replay = await adapter.consumeVerificationValue("consume:hashed");
			expect(replay).toBeNull();
		});

		it("consumes the latest row and invalidates stale rows for the identifier", async () => {
			const adapter = await makeAdapter();
			await adapter.createVerificationValue({
				identifier: "consume:multi",
				value: "older",
				expiresAt: new Date(Date.now() + 60_000),
			});
			await new Promise((resolve) => setTimeout(resolve, 5));
			await adapter.createVerificationValue({
				identifier: "consume:multi",
				value: "newer",
				expiresAt: new Date(Date.now() + 60_000),
			});

			const consumed = await adapter.consumeVerificationValue("consume:multi");
			expect(consumed).not.toBeNull();
			expect(consumed!.value).toBe("newer");

			const leftover = await adapter.findVerificationValue("consume:multi");
			expect(leftover).toBeNull();
		});

		it("uses secondary storage getAndDelete when verification values are storage-only", async () => {
			const store = new Map<string, string>();
			const getAndDelete = vi.fn((key: string) => {
				const value = store.get(key) ?? null;
				store.delete(key);
				return value;
			});
			const adapter = await makeAdapter({
				verification: { storeInDatabase: false },
				secondaryStorage: {
					set(key, value) {
						store.set(key, value);
					},
					get(key) {
						return store.get(key) ?? null;
					},
					getAndDelete,
					increment(key) {
						const count = Number(store.get(key) ?? 0) + 1;
						store.set(key, String(count));
						return count;
					},
					delete(key) {
						store.delete(key);
					},
				},
			});
			await adapter.createVerificationValue({
				identifier: "consume:secondary",
				value: "secondary-user",
				expiresAt: new Date(Date.now() + 60_000),
			});

			const results = await Promise.all([
				adapter.consumeVerificationValue("consume:secondary"),
				adapter.consumeVerificationValue("consume:secondary"),
			]);

			expect(results.filter((r) => r !== null)).toHaveLength(1);
			expect(results.find((r) => r !== null)?.value).toBe("secondary-user");
			expect(getAndDelete).toHaveBeenCalledWith(
				"verification:consume:secondary",
			);
			expect(store.has("verification:consume:secondary")).toBe(false);
		});

		it("returns null when the secondary storage row has already expired", async () => {
			const store = new Map<string, string>();
			const adapter = await makeAdapter({
				verification: { storeInDatabase: false },
				secondaryStorage: createStringSecondaryStorage(store),
			});

			// Bypass `createVerificationValue`'s TTL gate by writing directly
			// with an `expiresAt` already in the past. This mirrors a row that
			// was valid when written but reached the consume call after expiry.
			store.set(
				"verification:consume:secondary-expired",
				JSON.stringify({
					id: "row-id",
					identifier: "consume:secondary-expired",
					value: "secondary-expired-user",
					expiresAt: new Date(Date.now() - 1_000),
					createdAt: new Date(),
					updatedAt: new Date(),
				}),
			);

			const result = await adapter.consumeVerificationValue(
				"consume:secondary-expired",
			);
			expect(result).toBeNull();
			// The expired row is still consumed (deleted) so it cannot be
			// replayed later.
			expect(store.has("verification:consume:secondary-expired")).toBe(false);
		});

		it("rehydrates string `expiresAt` from secondary storage JSON", async () => {
			const store = new Map<string, string>();
			const adapter = await makeAdapter({
				verification: { storeInDatabase: false },
				secondaryStorage: createStringSecondaryStorage(store),
			});
			await adapter.createVerificationValue({
				identifier: "consume:secondary-hydrate",
				value: "hydrate-user",
				expiresAt: new Date(Date.now() + 60_000),
			});

			const result = await adapter.consumeVerificationValue(
				"consume:secondary-hydrate",
			);
			expect(result).not.toBeNull();
			expect(result!.value).toBe("hydrate-user");
			expect(result!.expiresAt).toBeInstanceOf(Date);
			expect(result!.expiresAt.getTime()).toBeGreaterThan(Date.now());
		});

		it("returns null when secondary storage `expiresAt` cannot be parsed", async () => {
			const store = new Map<string, string>();
			const adapter = await makeAdapter({
				verification: { storeInDatabase: false },
				secondaryStorage: createStringSecondaryStorage(store),
			});

			store.set(
				"verification:consume:secondary-invalid-date",
				JSON.stringify({
					id: "row-id",
					identifier: "consume:secondary-invalid-date",
					value: "bad-row",
					expiresAt: "not-a-date",
					createdAt: new Date(),
					updatedAt: new Date(),
				}),
			);

			const result = await adapter.consumeVerificationValue(
				"consume:secondary-invalid-date",
			);
			expect(result).toBeNull();
		});
	});

	describe("verifyVerificationValue", () => {
		async function makeAdapter(overrides?: Partial<BetterAuthOptions>) {
			const opts = {
				database: new DatabaseSync(":memory:"),
				...overrides,
			} satisfies BetterAuthOptions;
			await (await getMigrations(opts)).runMigrations();
			const ctx = await init(opts);
			return ctx.internalAdapter;
		}

		it("runs the update hooks to count an attempt and the delete hooks to consume", async () => {
			const events: string[] = [];
			const adapter = await makeAdapter({
				databaseHooks: {
					verification: {
						update: {
							async before(data) {
								events.push(`update.before ${String(data.value)}`);
							},
							async after(verification) {
								events.push(`update.after ${verification.value}`);
							},
						},
						delete: {
							async before(verification) {
								events.push(`delete.before ${verification.value}`);
							},
							async after(verification) {
								events.push(`delete.after ${verification.value}`);
							},
						},
					},
				},
			});
			await adapter.createVerificationValue({
				identifier: "attempt:hooks",
				value: "123456:0",
				expiresAt: new Date(Date.now() + 60_000),
			});
			const verify = (guess: string) =>
				adapter.verifyVerificationValue("attempt:hooks", {
					allowedAttempts: 3,
					matches: (code) => code === guess,
				});

			expect((await verify("000000")).status).toBe("invalid");
			const verified = await verify("123456");

			expect(verified.status).toBe("verified");
			expect(events).toEqual([
				"update.before 123456:1",
				"update.after 123456:1",
				"update.before 123456:2",
				"update.after 123456:2",
				"delete.before 123456:2",
				"delete.after 123456:2",
			]);
			expect(await adapter.findVerificationValue("attempt:hooks")).toBeNull();
		});

		it("does not compare a guess when an update hook vetoes counting it", async () => {
			const adapter = await makeAdapter({
				databaseHooks: {
					verification: {
						update: {
							async before() {
								return false;
							},
						},
					},
				},
			});
			await adapter.createVerificationValue({
				identifier: "attempt:veto",
				value: "123456:0",
				expiresAt: new Date(Date.now() + 60_000),
			});
			const matches = vi.fn(() => true);

			const result = await adapter.verifyVerificationValue("attempt:veto", {
				allowedAttempts: 3,
				matches,
			});

			expect(result.status).toBe("vetoed");
			expect(matches).not.toHaveBeenCalled();
			expect((await adapter.findVerificationValue("attempt:veto"))?.value).toBe(
				"123456:0",
			);
		});

		/**
		 * Some adapters read a guarded write back by id alone, outside the write.
		 * A code sent in between under the same id must not stand in for the
		 * code a guess matched, and the cached copy of the written row must go.
		 */
		it.for([
			{ keep: false, write: 1, cache: false },
			{ keep: false, write: 1, cache: true },
			{ keep: true, write: 2, cache: false },
		])(
			"does not verify a code that replaced the written one before it was read back (keep: $keep, cache: $cache)",
			async ({ keep, write, cache }) => {
				const values = new Map<string, string>();
				const opts = {
					database: new DatabaseSync(":memory:"),
					...(cache && {
						secondaryStorage: {
							get: (key) => values.get(key) ?? null,
							getAndDelete: (key) => {
								const value = values.get(key) ?? null;
								values.delete(key);
								return value;
							},
							increment: (key) => {
								const value = Number(values.get(key) ?? 0) + 1;
								values.set(key, String(value));
								return value;
							},
							set: (key, value) => {
								values.set(key, value);
							},
							delete: (key) => {
								values.delete(key);
							},
						} satisfies SecondaryStorage,
						verification: { storeInDatabase: true },
					}),
				} satisfies BetterAuthOptions;
				await (await getMigrations(opts)).runMigrations();
				const ctx = await init(opts);
				const adapter = ctx.internalAdapter;
				await adapter.createVerificationValue({
					identifier: "attempt:read-back",
					value: "111111:0",
					expiresAt: new Date(Date.now() + 60_000),
				});
				const incrementOne = ctx.adapter.incrementOne.bind(ctx.adapter);
				let writes = 0;
				vi.spyOn(ctx.adapter, "incrementOne").mockImplementation(
					async (args) => {
						const written = await incrementOne<Verification>(args);
						if (!written || ++writes !== write) return written;
						await ctx.adapter.update({
							model: "verification",
							where: [{ field: "id", value: written.id }],
							update: { value: "222222:0" },
						});
						return ctx.adapter.findOne({
							model: "verification",
							where: [{ field: "id", value: written.id }],
						});
					},
				);

				const result = await adapter.verifyVerificationValue(
					"attempt:read-back",
					{ allowedAttempts: 3, keep, matches: (code) => code === "111111" },
				);

				expect(result.status).toBe("superseded");
				expect(
					(await adapter.findVerificationValue("attempt:read-back"))?.value,
				).toBe("222222:0");
			},
		);

		it("keeps the attempt count of secondary storage until the code expires", async () => {
			const values = new Map<string, string>();
			const ttls = new Map<string, number>();
			const adapter = await makeAdapter({
				secondaryStorage: {
					get: (key) => values.get(key) ?? null,
					getAndDelete: (key) => {
						const value = values.get(key) ?? null;
						values.delete(key);
						return value;
					},
					increment: (key, ttl) => {
						if (!values.has(key)) ttls.set(key, ttl);
						const value = Number(values.get(key) ?? 0) + 1;
						values.set(key, String(value));
						return value;
					},
					set: (key, value) => {
						values.set(key, value);
					},
					delete: (key) => {
						values.delete(key);
					},
				},
			});
			const expiresAt = new Date(Date.now() + 10_500);
			await adapter.createVerificationValue({
				identifier: "attempt:ttl",
				value: "123456:0",
				expiresAt,
			});

			await adapter.verifyVerificationValue("attempt:ttl", {
				allowedAttempts: 3,
				matches: () => false,
			});

			const [ttl] = [...ttls.values()];
			expect(Date.now() + ttl! * 1000).toBeGreaterThanOrEqual(
				expiresAt.getTime(),
			);
		});

		it("reports a kept code that expired during the comparison as expired", async () => {
			const adapter = await makeAdapter();
			await adapter.createVerificationValue({
				identifier: "attempt:expiring",
				value: "123456:0",
				expiresAt: new Date(Date.now() + 60_000),
			});
			vi.useFakeTimers({ toFake: ["Date"] });
			try {
				const result = await adapter.verifyVerificationValue(
					"attempt:expiring",
					{
						allowedAttempts: 3,
						matches: () => {
							vi.setSystemTime(new Date(Date.now() + 120_000));
							return true;
						},
						keep: true,
					},
				);

				expect(result.status).toBe("expired");
			} finally {
				vi.useRealTimers();
			}
		});

		function memoryStorage(): SecondaryStorage {
			const values = new Map<string, string>();
			return {
				get: (key) => values.get(key) ?? null,
				getAndDelete: (key) => {
					const value = values.get(key) ?? null;
					values.delete(key);
					return value;
				},
				increment: (key) => {
					const value = Number(values.get(key) ?? 0) + 1;
					values.set(key, String(value));
					return value;
				},
				set: (key, value) => {
					values.set(key, value);
				},
				delete: (key) => {
					values.delete(key);
				},
			};
		}

		it("reports a kept secondary storage code that expired during the comparison as expired", async () => {
			const adapter = await makeAdapter({ secondaryStorage: memoryStorage() });
			await adapter.createVerificationValue({
				identifier: "attempt:expiring-kv",
				value: "123456:0",
				expiresAt: new Date(Date.now() + 60_000),
			});
			vi.useFakeTimers({ toFake: ["Date"] });
			try {
				const result = await adapter.verifyVerificationValue(
					"attempt:expiring-kv",
					{
						allowedAttempts: 3,
						matches: () => {
							vi.setSystemTime(new Date(Date.now() + 120_000));
							return true;
						},
						keep: true,
					},
				);

				expect(result.status).toBe("expired");
			} finally {
				vi.useRealTimers();
			}
		});

		it("does not count a refused attempt against a code a check keeps in secondary storage", async () => {
			const adapter = await makeAdapter({ secondaryStorage: memoryStorage() });
			await adapter.createVerificationValue({
				identifier: "attempt:refused",
				value: "123456:0",
				expiresAt: new Date(Date.now() + 60_000),
			});
			const verify = (
				guess: string,
				options: {
					keep?: boolean;
					hold?: Promise<void>;
					onCompare?: () => void;
				} = {},
			) =>
				adapter.verifyVerificationValue("attempt:refused", {
					allowedAttempts: 2,
					keep: options.keep,
					matches: async (code) => {
						options.onCompare?.();
						await options.hold;
						return code === guess;
					},
				});
			expect((await verify("000000")).status).toBe("invalid");

			let release: () => void = () => {};
			const hold = new Promise<void>((resolve) => {
				release = resolve;
			});
			let compareStarted: () => void = () => {};
			const comparing = new Promise<void>((resolve) => {
				compareStarted = resolve;
			});
			const check = verify("123456", {
				keep: true,
				hold,
				onCompare: compareStarted,
			});
			// The check has claimed the last attempt and is comparing.
			await comparing;
			expect((await verify("111111")).status).toBe("exhausted");
			release();

			expect((await check).status).toBe("verified");
			expect((await verify("123456")).status).toBe("verified");
		});

		it("does not count an attempt refused after both requests passed the count check", async () => {
			const storage = memoryStorage();
			const increment = storage.increment;
			const arrivals: Array<() => void> = [];
			let gateIncrements = false;
			let bothArrived: () => void = () => {};
			const gateOpen = new Promise<void>((resolve) => {
				bothArrived = resolve;
			});
			// Hold the first two attempt claims until both have read the count,
			// then let them increment in arrival order.
			storage.increment = async (key, ttl) => {
				if (!gateIncrements || !key.startsWith("verification-attempts:")) {
					return increment(key, ttl);
				}
				const turn = arrivals.length;
				let proceed: () => void = () => {};
				const allowed = new Promise<void>((resolve) => {
					proceed = resolve;
				});
				arrivals.push(proceed);
				if (arrivals.length === 2) {
					gateIncrements = false;
					bothArrived();
				}
				await gateOpen;
				if (turn === 0) arrivals[0]!();
				await allowed;
				const value = await increment(key, ttl);
				arrivals[turn + 1]?.();
				return value;
			};
			const adapter = await makeAdapter({ secondaryStorage: storage });
			await adapter.createVerificationValue({
				identifier: "attempt:both-passed",
				value: "123456:0",
				expiresAt: new Date(Date.now() + 60_000),
			});
			const verify = (guess: string, keep?: boolean) =>
				adapter.verifyVerificationValue("attempt:both-passed", {
					allowedAttempts: 2,
					keep,
					matches: (code) => code === guess,
				});
			expect((await verify("000000")).status).toBe("invalid");

			gateIncrements = true;
			const [check, refused] = await Promise.all([
				verify("123456", true),
				verify("111111"),
			]);

			expect(check.status).toBe("verified");
			expect(refused.status).toBe("exhausted");
			expect((await verify("123456")).status).toBe("verified");
		});

		it("compares at most allowedAttempts when a refused claim refunds before earlier claims check the bound", async () => {
			const storage = memoryStorage();
			const increment = storage.increment;
			const arrivals: Array<() => void> = [];
			let gateIncrements = true;
			let signalAllArrived: () => void = () => {};
			const allArrived = new Promise<void>((resolve) => {
				signalAllArrived = resolve;
			});
			let signalRefunded: () => void = () => {};
			const refunded = new Promise<void>((resolve) => {
				signalRefunded = resolve;
			});
			storage.increment = async (key, ttl) => {
				if (key.startsWith("verification-attempts-returned:")) {
					const value = await increment(key, ttl);
					signalRefunded();
					return value;
				}
				if (!gateIncrements || !key.startsWith("verification-attempts:")) {
					return increment(key, ttl);
				}
				const turn = arrivals.length;
				let proceed: () => void = () => {};
				const allowed = new Promise<void>((resolve) => {
					proceed = resolve;
				});
				arrivals.push(proceed);
				if (arrivals.length === 3) {
					gateIncrements = false;
					signalAllArrived();
				}
				await allArrived;
				if (turn === 0) arrivals[0]!();
				await allowed;
				const value = await increment(key, ttl);
				arrivals[turn + 1]?.();
				if (turn < 2) await refunded;
				return value;
			};
			const adapter = await makeAdapter({ secondaryStorage: storage });
			await adapter.createVerificationValue({
				identifier: "attempt:refund-race",
				value: "123456:0",
				expiresAt: new Date(Date.now() + 60_000),
			});
			let compared = 0;
			const verify = (guess: string) =>
				adapter.verifyVerificationValue("attempt:refund-race", {
					allowedAttempts: 1,
					matches: (code) => {
						compared++;
						return code === guess;
					},
				});

			const results = await Promise.all([
				verify("000001"),
				verify("000002"),
				verify("000003"),
			]);

			expect(compared).toBe(1);
			expect(results.map((r) => r.status).sort()).toEqual([
				"exhausted",
				"exhausted",
				"invalid",
			]);
			expect((await verify("123456")).status).toBe("exhausted");
			expect(compared).toBe(1);
		});

		it.for(["database", "secondary"] as const)(
			"rejects a code that expired while a slow comparison ran in %s storage",
			async (storage) => {
				const adapter = await makeAdapter(
					storage === "secondary" ? { secondaryStorage: memoryStorage() } : {},
				);
				await adapter.createVerificationValue({
					identifier: "attempt:slow",
					value: "123456:0",
					expiresAt: new Date(Date.now() + 60_000),
				});
				vi.useFakeTimers({ toFake: ["Date"] });
				try {
					const result = await adapter.verifyVerificationValue("attempt:slow", {
						allowedAttempts: 3,
						matches: () => {
							vi.setSystemTime(new Date(Date.now() + 120_000));
							return true;
						},
					});

					expect(result.status).toBe("expired");
				} finally {
					vi.useRealTimers();
				}
			},
		);

		it.for([false, true] as const)(
			"verifies a database code whose expiry is extended during a slow comparison (keep=%s)",
			async (keep) => {
				const adapter = await makeAdapter();
				vi.useFakeTimers({ toFake: ["Date"] });
				try {
					vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
					await adapter.createVerificationValue({
						identifier: "attempt:extended-during-compare",
						value: "123456:0",
						expiresAt: new Date("2026-01-01T00:01:00.000Z"),
					});

					const result = await adapter.verifyVerificationValue(
						"attempt:extended-during-compare",
						{
							allowedAttempts: 3,
							keep,
							matches: async (code) => {
								await adapter.updateVerificationByIdentifier(
									"attempt:extended-during-compare",
									{ expiresAt: new Date("2026-01-01T00:05:00.000Z") },
								);
								vi.setSystemTime(new Date("2026-01-01T00:02:00.000Z"));
								return code === "123456";
							},
						},
					);

					expect(result.status).toBe("verified");
					if (keep) {
						expect(
							(
								await adapter.findVerificationValue(
									"attempt:extended-during-compare",
								)
							)?.value,
						).toBe("123456:0");
					} else {
						expect(
							await adapter.findVerificationValue(
								"attempt:extended-during-compare",
							),
						).toBeNull();
					}
				} finally {
					vi.useRealTimers();
				}
			},
		);

		it("reports a kept database code whose attempts reset to zero and expired during comparison as expired", async () => {
			const adapter = await makeAdapter();
			vi.useFakeTimers({ toFake: ["Date"] });
			try {
				vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
				await adapter.createVerificationValue({
					identifier: "attempt:keep-zero-expired",
					value: "123456:0",
					expiresAt: new Date("2026-01-01T00:01:00.000Z"),
				});

				const result = await adapter.verifyVerificationValue(
					"attempt:keep-zero-expired",
					{
						allowedAttempts: 3,
						keep: true,
						matches: async (code) => {
							await adapter.updateVerificationByIdentifier(
								"attempt:keep-zero-expired",
								{ value: "123456:0" },
							);
							vi.setSystemTime(new Date("2026-01-01T00:02:00.000Z"));
							return code === "123456";
						},
					},
				);

				expect(result.status).toBe("expired");
			} finally {
				vi.useRealTimers();
			}
		});

		it("returns the attempt of a matching guess it keeps", async () => {
			const adapter = await makeAdapter();
			await adapter.createVerificationValue({
				identifier: "attempt:keep",
				value: "123456:1",
				expiresAt: new Date(Date.now() + 60_000),
			});

			const result = await adapter.verifyVerificationValue("attempt:keep", {
				allowedAttempts: 3,
				matches: (code) => code === "123456",
				keep: true,
			});

			expect(result.status).toBe("verified");
			expect((await adapter.findVerificationValue("attempt:keep"))?.value).toBe(
				"123456:1",
			);
		});
	});

	describe("reserveVerificationValue", () => {
		async function makeAdapter(overrides?: Partial<BetterAuthOptions>) {
			const opts = {
				database: new DatabaseSync(":memory:"),
				...overrides,
			} satisfies BetterAuthOptions;
			await (await getMigrations(opts)).runMigrations();
			const ctx = await init(opts);
			return ctx.internalAdapter;
		}

		it("returns true the first time and the row is findable", async () => {
			const adapter = await makeAdapter();

			const reserved = await adapter.reserveVerificationValue({
				identifier: "reserve:fresh",
				value: "jti-1",
				expiresAt: new Date(Date.now() + 60_000),
			});
			expect(reserved).toBe(true);

			const found = await adapter.findVerificationValue("reserve:fresh");
			expect(found).not.toBeNull();
			expect(found!.value).toBe("jti-1");
		});

		it("returns false the second time for the same identifier", async () => {
			const adapter = await makeAdapter();

			const first = await adapter.reserveVerificationValue({
				identifier: "reserve:once",
				value: "jti-2",
				expiresAt: new Date(Date.now() + 60_000),
			});
			expect(first).toBe(true);

			const second = await adapter.reserveVerificationValue({
				identifier: "reserve:once",
				value: "jti-2-replay",
				expiresAt: new Date(Date.now() + 60_000),
			});
			expect(second).toBe(false);
		});

		describe("across releases that store the full or short id", () => {
			async function setup() {
				const store = new Map<string, string>();
				const opts = {
					database: new DatabaseSync(":memory:"),
					verification: { storeInDatabase: true },
					secondaryStorage: createStringSecondaryStorage(store),
				} satisfies BetterAuthOptions;
				await (await getMigrations(opts)).runMigrations();
				const ctx = await init(opts);
				const identifier = "reserve:upgrade";
				const [fullId, shortId] = encodeDeterministicIdCandidates(
					new Uint8Array(
						await createHash("SHA-256").digest(
							new TextEncoder().encode(`reserve:${identifier}`),
						),
					),
					ctx.options,
					{ adapter: ctx.adapter, model: "verification" },
				);
				const insertMarker = (id: string) =>
					ctx.adapter.create({
						model: "verification",
						data: {
							id,
							identifier,
							value: "other-release",
							expiresAt: new Date(Date.now() + 60_000),
						},
						forceAllowId: true,
					});
				const cachedId = () =>
					safeJSONParse<{ id: string }>(
						store.get(`verification:${identifier}`) ?? "",
					)?.id;
				return {
					ctx,
					identifier,
					fullId,
					shortId: shortId!,
					insertMarker,
					cachedId,
				};
			}

			it("stores the full id, so an earlier release collides with it", async () => {
				const { ctx, identifier, fullId, insertMarker } = await setup();

				expect(
					await ctx.internalAdapter.reserveVerificationValue({
						identifier,
						value: "jti",
						expiresAt: new Date(Date.now() + 60_000),
					}),
				).toBe(true);

				expect(fullId).toHaveLength(43);
				await expect(insertMarker(fullId)).rejects.toThrow();
			});

			it("rejects a marker an earlier release stored under the full id", async () => {
				const { ctx, identifier, fullId, insertMarker } = await setup();
				await insertMarker(fullId);

				expect(
					await ctx.internalAdapter.reserveVerificationValue({
						identifier,
						value: "jti",
						expiresAt: new Date(Date.now() + 60_000),
					}),
				).toBe(false);
			});

			it("does not fall back to the short id after another failure", async () => {
				const { ctx, identifier, shortId } = await setup();
				const busy = Object.assign(new Error("database is locked"), {
					code: "SQLITE_BUSY",
				});
				const create = vi
					.spyOn(ctx.adapter, "create")
					.mockRejectedValueOnce(busy);

				await expect(
					ctx.internalAdapter.reserveVerificationValue({
						identifier,
						value: "jti",
						expiresAt: new Date(Date.now() + 60_000),
					}),
				).rejects.toBe(busy);

				expect(create).toHaveBeenCalledOnce();
				expect(
					await ctx.adapter.findOne({
						model: "verification",
						where: [{ field: "id", value: shortId }],
					}),
				).toBeNull();
			});

			const tooLong = () =>
				Object.assign(new Error("Data too long for column 'id'"), {
					code: "ER_DATA_TOO_LONG",
					errno: 1406,
				});

			it("falls back to the short id when the full id is too long", async () => {
				const { ctx, identifier, shortId, cachedId } = await setup();
				vi.spyOn(ctx.adapter, "create").mockRejectedValueOnce(tooLong());
				// The column cannot hold the full id, so no copy stored it, and only
				// the short id is looked up.
				const findOne = vi.spyOn(ctx.adapter, "findOne");

				expect(
					await ctx.internalAdapter.reserveVerificationValue({
						identifier,
						value: "jti",
						expiresAt: new Date(Date.now() + 60_000),
					}),
				).toBe(true);
				expect(findOne).toHaveBeenCalledOnce();
				expect(findOne.mock.calls[0]![0].where[0]!.value).toBe(shortId);
				expect(
					await ctx.adapter.findOne({
						model: "verification",
						where: [{ field: "id", value: shortId }],
					}),
				).not.toBeNull();
				expect(cachedId()).toBe(shortId);
			});

			it("rejects a duplicate that MySQL truncated to the short id", async () => {
				const { ctx, identifier, shortId, insertMarker } = await setup();
				// A concurrent copy won, and MySQL without strict mode stored it
				// truncated to the short id.
				vi.spyOn(ctx.adapter, "create").mockImplementationOnce(async () => {
					await insertMarker(shortId);
					throw Object.assign(new Error("Duplicate entry"), {
						code: "ER_DUP_ENTRY",
						errno: 1062,
					});
				});

				expect(
					await ctx.internalAdapter.reserveVerificationValue({
						identifier,
						value: "jti",
						expiresAt: new Date(Date.now() + 60_000),
					}),
				).toBe(false);
			});

			it("caches the short id that MySQL stored after truncating the full id", async () => {
				const { ctx, identifier, shortId, insertMarker, cachedId } =
					await setup();
				// MySQL without strict mode stores the truncated id, and the
				// adapter's read-back by the full id finds no row.
				vi.spyOn(ctx.adapter, "create").mockImplementationOnce(async () => {
					await insertMarker(shortId);
					return null;
				});

				expect(
					await ctx.internalAdapter.reserveVerificationValue({
						identifier,
						value: "jti",
						expiresAt: new Date(Date.now() + 60_000),
					}),
				).toBe(true);
				expect(cachedId()).toBe(shortId);
			});

			it("rejects a short-id marker after the id column is widened", async () => {
				const { ctx, identifier, shortId, insertMarker } = await setup();
				await insertMarker(shortId);

				expect(
					await ctx.internalAdapter.reserveVerificationValue({
						identifier,
						value: "jti",
						expiresAt: new Date(Date.now() + 60_000),
					}),
				).toBe(false);
			});

			it("caches the id the database returns", async () => {
				const { ctx, identifier, shortId, cachedId } = await setup();
				const create = ctx.adapter.create;
				vi.spyOn(ctx.adapter, "create").mockImplementationOnce((args) =>
					create({ ...args, data: { ...args.data, id: shortId } }),
				);

				expect(
					await ctx.internalAdapter.reserveVerificationValue({
						identifier,
						value: "jti",
						expiresAt: new Date(Date.now() + 60_000),
					}),
				).toBe(true);
				expect(cachedId()).toBe(shortId);
			});

			it("caches the full id when the database stores it", async () => {
				const { ctx, identifier, fullId, cachedId } = await setup();

				expect(
					await ctx.internalAdapter.reserveVerificationValue({
						identifier,
						value: "jti",
						expiresAt: new Date(Date.now() + 60_000),
					}),
				).toBe(true);
				expect(cachedId()).toBe(fullId);
			});

			it("rejects a short id another request stores while the full id is too long", async () => {
				const { ctx, identifier, shortId, insertMarker } = await setup();
				expect(shortId).toHaveLength(36);
				// The other request wins after the short-id lookup, before the retry.
				const create = vi
					.spyOn(ctx.adapter, "create")
					.mockImplementationOnce(async () => {
						await insertMarker(shortId);
						throw tooLong();
					});

				expect(
					await ctx.internalAdapter.reserveVerificationValue({
						identifier,
						value: "jti",
						expiresAt: new Date(Date.now() + 60_000),
					}),
				).toBe(false);
				// The full id, the other request's short id, and the retry.
				expect(create).toHaveBeenCalledTimes(3);
			});
		});

		it("yields exactly one winner under concurrent reserve", async () => {
			const adapter = await makeAdapter();

			const results = await Promise.all([
				adapter.reserveVerificationValue({
					identifier: "reserve:race",
					value: "jti-3",
					expiresAt: new Date(Date.now() + 60_000),
				}),
				adapter.reserveVerificationValue({
					identifier: "reserve:race",
					value: "jti-3",
					expiresAt: new Date(Date.now() + 60_000),
				}),
			]);

			expect(results.filter((r) => r === true)).toHaveLength(1);
			expect(results.filter((r) => r === false)).toHaveLength(1);
		});

		it("reserves independently across different identifiers", async () => {
			const adapter = await makeAdapter();

			const first = await adapter.reserveVerificationValue({
				identifier: "reserve:independent-a",
				value: "jti-a",
				expiresAt: new Date(Date.now() + 60_000),
			});
			const second = await adapter.reserveVerificationValue({
				identifier: "reserve:independent-b",
				value: "jti-b",
				expiresAt: new Date(Date.now() + 60_000),
			});

			expect(first).toBe(true);
			expect(second).toBe(true);
		});

		it("fails closed when verification reservation is secondary-storage-only", async () => {
			const adapter = await makeAdapter({
				verification: { storeInDatabase: false },
				secondaryStorage: createStringSecondaryStorage(new Map()),
			});

			await expect(
				adapter.reserveVerificationValue({
					identifier: "reserve:secondary-only",
					value: "jti-secondary",
					expiresAt: new Date(Date.now() + 60_000),
				}),
			).rejects.toThrow(/requires database-backed verification storage/);
		});

		/**
		 * Secondary-only verification is omitted from the adapter schema.
		 * Encoding the reservation id looks that model up on adapters that
		 * resolve it from the logical schema, so the refuse must run first
		 * or the documented error is replaced.
		 */
		it("fails closed with the documented error when the adapter schema omits secondary-only verification", async () => {
			const ctx = await init({
				database: prismaAdapter({ $transaction: vi.fn() } as never, {
					provider: "sqlite",
				}),
				secondaryStorage: createStringSecondaryStorage(new Map()),
			});

			await expect(
				ctx.internalAdapter.reserveVerificationValue({
					identifier: "reserve:schema-omits-verification",
					value: "jti-secondary",
					expiresAt: new Date(Date.now() + 60_000),
				}),
			).rejects.toThrow(/requires database-backed verification storage/);
		});

		async function makeContext() {
			const opts = {
				database: new DatabaseSync(":memory:"),
			} satisfies BetterAuthOptions;
			await (await getMigrations(opts)).runMigrations();
			return init(opts);
		}

		it("takes over a marker the holder released before the duplicate was confirmed", async () => {
			const ctx = await makeContext();
			const reserve = (value: string) =>
				ctx.internalAdapter.reserveVerificationValue({
					identifier: "reserve:released-lock",
					value,
					expiresAt: new Date(Date.now() + 60_000),
				});
			expect(await reserve("holder")).toBe(true);

			// The holder deletes its marker between the contender's failed insert
			// and the follow-up read.
			const create = ctx.adapter.create.bind(ctx.adapter);
			let released = false;
			vi.spyOn(ctx.adapter, "create").mockImplementation(async (args) => {
				try {
					return await create(args);
				} catch (error) {
					if (!released) {
						released = true;
						await ctx.internalAdapter.deleteVerificationByIdentifier(
							"reserve:released-lock",
						);
					}
					throw error;
				}
			});

			expect(await reserve("contender")).toBe(true);
			const marker = await ctx.internalAdapter.findVerificationValue(
				"reserve:released-lock",
			);
			expect(marker?.value).toBe("contender");
		});

		it("takes over a marker that another contender held and released during the retry", async () => {
			const ctx = await makeContext();
			const identifier = "reserve:relayed-lock";
			const reserve = (value: string) =>
				ctx.internalAdapter.reserveVerificationValue({
					identifier,
					value,
					expiresAt: new Date(Date.now() + 60_000),
				});
			expect(await reserve("first holder")).toBe(true);

			// The first holder releases after the contender's insert fails. A
			// second holder takes the marker before the contender's retry and
			// releases it after that retry fails too.
			const create = ctx.adapter.create.bind(ctx.adapter);
			let attempts = 0;
			let failures = 0;
			vi.spyOn(ctx.adapter, "create").mockImplementation(async (args) => {
				attempts++;
				if (attempts === 2) await create(args);
				try {
					return await create(args);
				} catch (error) {
					failures++;
					await ctx.internalAdapter.deleteVerificationByIdentifier(identifier);
					throw error;
				}
			});

			expect(await reserve("contender")).toBe(true);
			expect(failures).toBe(2);
			const marker =
				await ctx.internalAdapter.findVerificationValue(identifier);
			expect(marker?.value).toBe("contender");
		});

		it("rethrows a unique violation that the reservation row does not explain", async () => {
			const ctx = await makeContext();
			// A unique index other than the primary key rejects the insert.
			const conflict = Object.assign(new Error("unique constraint failed"), {
				code: "23505",
			});
			vi.spyOn(ctx.adapter, "create").mockRejectedValue(conflict);

			await expect(
				ctx.internalAdapter.reserveVerificationValue({
					identifier: "reserve:other-constraint",
					value: "jti",
					expiresAt: new Date(Date.now() + 60_000),
				}),
			).rejects.toBe(conflict);
		});

		it("rethrows the insert error when the duplicate lookup also fails", async () => {
			const ctx = await makeContext();
			const insertError = new Error("insert failed");
			vi.spyOn(ctx.adapter, "create").mockImplementation(async () => {
				vi.spyOn(ctx.adapter, "findOne").mockRejectedValue(
					new Error("lookup failed"),
				);
				throw insertError;
			});

			await expect(
				ctx.internalAdapter.reserveVerificationValue({
					identifier: "reserve:insert-error",
					value: "jti",
					expiresAt: new Date(Date.now() + 60_000),
				}),
			).rejects.toBe(insertError);
		});

		it("commits the marker outside the caller's transaction", async () => {
			const ctx = await makeContext();
			// A transaction handle that fails every write, as a PostgreSQL
			// transaction does after a failed statement.
			const aborted = new Error("current transaction is aborted");
			const trx = {
				...ctx.adapter,
				create: () => Promise.reject(aborted),
				findOne: () => Promise.reject(aborted),
			};
			vi.spyOn(ctx.adapter, "transaction").mockImplementation((callback) =>
				callback(trx as Parameters<typeof callback>[0]),
			);
			const reserve = () =>
				ctx.internalAdapter.reserveVerificationValue({
					identifier: "reserve:in-transaction",
					value: "jti",
					expiresAt: new Date(Date.now() + 60_000),
				});

			const rolledBack = new Error("roll back the caller's work");
			await expect(
				runWithTransaction(ctx.adapter, async () => {
					expect(await reserve()).toBe(true);
					expect(await reserve()).toBe(false);
					throw rolledBack;
				}),
			).rejects.toBe(rolledBack);
			expect(await reserve()).toBe(false);
		});

		/**
		 * @see https://github.com/better-auth/better-auth/issues/10624
		 */
		describe("with configured id strategies", () => {
			it("yields exactly one winner when ids are uuids", async () => {
				const adapter = await makeAdapter({
					advanced: { database: { generateId: "uuid" } },
				});
				const reserve = () =>
					adapter.reserveVerificationValue({
						identifier: "reserve:uuid-race",
						value: "jti-uuid",
						expiresAt: new Date(Date.now() + 60_000),
					});

				const results = await Promise.all([reserve(), reserve(), reserve()]);
				expect(results.filter((r) => r === true)).toHaveLength(1);
				expect(await reserve()).toBe(false);
			});

			it("yields exactly one winner and keeps auto-increment ids disjoint when ids are database-generated numbers", async () => {
				const adapter = await makeAdapter({
					advanced: { database: { generateId: "serial" } },
				});
				const before = await adapter.createVerificationValue({
					identifier: "normal-before-serial-reserve",
					value: "token-before",
					expiresAt: new Date(Date.now() + 60_000),
				});
				expect(before).not.toBeNull();
				expect(Number(before!.id)).toBe(1);

				const reserve = () =>
					adapter.reserveVerificationValue({
						identifier: "reserve:serial-race",
						value: "jti-serial",
						expiresAt: new Date(Date.now() + 60_000),
					});

				const results = await Promise.all([reserve(), reserve(), reserve()]);
				expect(results.filter((r) => r === true)).toHaveLength(1);
				expect(await reserve()).toBe(false);

				// Negative deterministic ids leave the positive auto-increment sequence intact.
				const after = await adapter.createVerificationValue({
					identifier: "normal-after-serial-reserve",
					value: "token-after",
					expiresAt: new Date(Date.now() + 60_000),
				});
				expect(after).not.toBeNull();
				expect(Number(after!.id)).toBe(2);

				// Expired markers are reclaimed cleanly on reuse/collision.
				expect(
					await adapter.reserveVerificationValue({
						identifier: "reserve:serial-expired",
						value: "first",
						expiresAt: new Date(Date.now() - 1_000),
					}),
				).toBe(true);
				expect(
					await adapter.reserveVerificationValue({
						identifier: "reserve:serial-expired",
						value: "second",
						expiresAt: new Date(Date.now() + 60_000),
					}),
				).toBe(true);
			});

			it("throws instead of returning false when a different active identifier occupies the same reservation id", async () => {
				const opts = {
					database: new DatabaseSync(":memory:"),
					advanced: { database: { generateId: "serial" as const } },
				} satisfies BetterAuthOptions;
				await (await getMigrations(opts)).runMigrations();
				const ctx = await init(opts);

				// First reserve the target identifier to learn its deterministic serial id,
				// then swap the row's identifier to simulate a live hash collision from
				// another reservation purpose.
				expect(
					await ctx.internalAdapter.reserveVerificationValue({
						identifier: "revoke-unproven-account-access:1",
						value: "lock",
						expiresAt: new Date(Date.now() + 60_000),
					}),
				).toBe(true);
				const marker = await ctx.internalAdapter.findVerificationValue(
					"revoke-unproven-account-access:1",
				);
				expect(marker).not.toBeNull();
				await ctx.adapter.update({
					model: "verification",
					where: [{ field: "id", value: marker!.id }],
					update: { identifier: "other-purpose:colliding-key" },
				});

				await expect(
					ctx.internalAdapter.reserveVerificationValue({
						identifier: "revoke-unproven-account-access:1",
						value: "lock",
						expiresAt: new Date(Date.now() + 60_000),
					}),
				).rejects.toThrow();
			});

			it("keys serial reservation ids with the server secret so ids cannot be derived offline", async () => {
				const makeSerialCtx = async (secret: string) => {
					const opts = {
						secret,
						database: new DatabaseSync(":memory:"),
						advanced: { database: { generateId: "serial" as const } },
					} satisfies BetterAuthOptions;
					await (await getMigrations(opts)).runMigrations();
					return init(opts);
				};

				const ctxA = await makeSerialCtx(
					"secret-a-01234567890123456789012345678901",
				);
				const ctxB = await makeSerialCtx(
					"secret-b-01234567890123456789012345678901",
				);
				const data = {
					identifier: "revoke-unproven-account-access:1",
					value: "lock",
					expiresAt: new Date(Date.now() + 60_000),
				};

				expect(await ctxA.internalAdapter.reserveVerificationValue(data)).toBe(
					true,
				);
				expect(await ctxB.internalAdapter.reserveVerificationValue(data)).toBe(
					true,
				);
				const markerA = await ctxA.internalAdapter.findVerificationValue(
					data.identifier,
				);
				const markerB = await ctxB.internalAdapter.findVerificationValue(
					data.identifier,
				);
				expect(markerA).not.toBeNull();
				expect(markerB).not.toBeNull();
				expect(markerA!.id).not.toBe(markerB!.id);
			});

			it("preserves serial reservations across secret rotation and cleans up all rotated rows on delete", async () => {
				const oldSecret = "secret-v1-01234567890123456789012345678901";
				const newSecret = "secret-v2-01234567890123456789012345678901";
				const sharedDb = new DatabaseSync(":memory:");

				const preRotationOpts = {
					secret: oldSecret,
					database: sharedDb,
					advanced: { database: { generateId: "serial" as const } },
				} satisfies BetterAuthOptions;
				await (await getMigrations(preRotationOpts)).runMigrations();
				const preRotationCtx = await init(preRotationOpts);
				const rotatingCtx = await init({
					secrets: [
						{ version: 2, value: newSecret },
						{ version: 1, value: oldSecret },
					],
					database: sharedDb,
					advanced: { database: { generateId: "serial" as const } },
				});
				const postRotationCtx = await init({
					secrets: [{ version: 2, value: newSecret }],
					database: sharedDb,
					advanced: { database: { generateId: "serial" as const } },
				});

				// 1. Existing pre-rotation marker blocks the rotated worker and rolls
				// back any partial insert.
				const preData = {
					identifier: "reserve:before-rotation",
					value: "lock",
					expiresAt: new Date(Date.now() + 60_000),
				};
				expect(
					await preRotationCtx.internalAdapter.reserveVerificationValue(
						preData,
					),
				).toBe(true);
				expect(
					await rotatingCtx.internalAdapter.reserveVerificationValue(preData),
				).toBe(false);
				const preRows = await rotatingCtx.adapter.findMany({
					model: "verification",
					where: [{ field: "identifier", value: preData.identifier }],
				});
				expect(preRows).toHaveLength(1);

				// 2. Concurrent rolling-deployment race between [old] and [new, old]
				// yields exactly one winner.
				const raceData = {
					identifier: "reserve:rolling-race",
					value: "lock",
					expiresAt: new Date(Date.now() + 60_000),
				};
				const raceResults = await Promise.all([
					preRotationCtx.internalAdapter.reserveVerificationValue(raceData),
					rotatingCtx.internalAdapter.reserveVerificationValue(raceData),
				]);
				expect(raceResults.filter(Boolean)).toHaveLength(1);

				// 3. Marker acquired during rotation blocks post-rotation workers, and
				// deleteVerificationByIdentifier clears all rotated rows so a lock can
				// be acquired again.
				const transitionData = {
					identifier: "reserve:during-rotation",
					value: "lock",
					expiresAt: new Date(Date.now() + 60_000),
				};
				expect(
					await rotatingCtx.internalAdapter.reserveVerificationValue(
						transitionData,
					),
				).toBe(true);
				expect(
					await postRotationCtx.internalAdapter.reserveVerificationValue(
						transitionData,
					),
				).toBe(false);
				await rotatingCtx.internalAdapter.deleteVerificationByIdentifier(
					transitionData.identifier,
				);
				const remainingRows = await rotatingCtx.adapter.findMany({
					model: "verification",
					where: [{ field: "identifier", value: transitionData.identifier }],
				});
				expect(remainingRows).toHaveLength(0);
				expect(
					await postRotationCtx.internalAdapter.reserveVerificationValue(
						transitionData,
					),
				).toBe(true);
			});
		});
	});

	describe("reserveVerificationValue", () => {
		async function makeAdapter(overrides?: Partial<BetterAuthOptions>) {
			const opts = {
				database: new DatabaseSync(":memory:"),
				...overrides,
			} satisfies BetterAuthOptions;
			await (await getMigrations(opts)).runMigrations();
			const ctx = await init(opts);
			return ctx.internalAdapter;
		}

		it("returns true the first time and the row is findable", async () => {
			const adapter = await makeAdapter();

			const reserved = await adapter.reserveVerificationValue({
				identifier: "reserve:fresh",
				value: "jti-1",
				expiresAt: new Date(Date.now() + 60_000),
			});
			expect(reserved).toBe(true);

			const found = await adapter.findVerificationValue("reserve:fresh");
			expect(found).not.toBeNull();
			expect(found!.value).toBe("jti-1");
		});

		it("returns false the second time for the same identifier", async () => {
			const adapter = await makeAdapter();

			const first = await adapter.reserveVerificationValue({
				identifier: "reserve:once",
				value: "jti-2",
				expiresAt: new Date(Date.now() + 60_000),
			});
			expect(first).toBe(true);

			const second = await adapter.reserveVerificationValue({
				identifier: "reserve:once",
				value: "jti-2-replay",
				expiresAt: new Date(Date.now() + 60_000),
			});
			expect(second).toBe(false);
		});

		it("yields exactly one winner under concurrent reserve", async () => {
			const adapter = await makeAdapter();

			const results = await Promise.all([
				adapter.reserveVerificationValue({
					identifier: "reserve:race",
					value: "jti-3",
					expiresAt: new Date(Date.now() + 60_000),
				}),
				adapter.reserveVerificationValue({
					identifier: "reserve:race",
					value: "jti-3",
					expiresAt: new Date(Date.now() + 60_000),
				}),
			]);

			expect(results.filter((r) => r === true)).toHaveLength(1);
			expect(results.filter((r) => r === false)).toHaveLength(1);
		});

		it("reserves independently across different identifiers", async () => {
			const adapter = await makeAdapter();

			const first = await adapter.reserveVerificationValue({
				identifier: "reserve:independent-a",
				value: "jti-a",
				expiresAt: new Date(Date.now() + 60_000),
			});
			const second = await adapter.reserveVerificationValue({
				identifier: "reserve:independent-b",
				value: "jti-b",
				expiresAt: new Date(Date.now() + 60_000),
			});

			expect(first).toBe(true);
			expect(second).toBe(true);
		});
	});

	describe("paginated session listing and bulk delete hooks", () => {
		it("lists more than 100 sessions and filters expired rows when onlyActiveSessions is set", async () => {
			const { auth, testUser } = await getTestInstance();
			const { internalAdapter, adapter } = await auth.$context;
			const user = (await internalAdapter.findUserByEmail(testUser.email))!
				.user;
			// Clear the sign-up session created by getTestInstance so counts are exact.
			await internalAdapter.deleteUserSessions(user.id);

			const past = new Date(Date.now() - 60_000);
			const future = new Date(Date.now() + 3_600_000);
			for (let i = 0; i < 110; i++) {
				await adapter.create({
					model: "session",
					data: {
						userId: user.id,
						token: `expired-list-token-${String(i).padStart(3, "0")}`,
						expiresAt: past,
						createdAt: past,
						updatedAt: past,
					},
				});
			}
			const activeTokens: string[] = [];
			for (let i = 0; i < 15; i++) {
				const token = `active-list-token-${String(i).padStart(3, "0")}`;
				activeTokens.push(token);
				await adapter.create({
					model: "session",
					data: {
						userId: user.id,
						token,
						expiresAt: future,
						createdAt: new Date(),
						updatedAt: new Date(),
					},
				});
			}

			const allSessions = await internalAdapter.listSessions(user.id);
			expect(allSessions).toHaveLength(125);

			const activeSessions = await internalAdapter.listSessions(user.id, {
				onlyActiveSessions: true,
			});
			expect(activeSessions).toHaveLength(15);
			expect(activeSessions.map((s) => s.token).sort()).toEqual(activeTokens);
		});

		it("runs delete.before and delete.after hooks for every row past the 100-row default page", async () => {
			const beforeIds: string[] = [];
			const afterIds: string[] = [];
			const { auth, testUser } = await getTestInstance({
				databaseHooks: {
					session: {
						delete: {
							before: async (session) => {
								beforeIds.push(session.id);
							},
							after: async (session) => {
								afterIds.push(session.id);
							},
						},
					},
				},
			});
			const { internalAdapter, adapter } = await auth.$context;
			const user = (await internalAdapter.findUserByEmail(testUser.email))!
				.user;
			await internalAdapter.deleteUserSessions(user.id);
			beforeIds.length = 0;
			afterIds.length = 0;

			const future = new Date(Date.now() + 3_600_000);
			const createdIds: string[] = [];
			for (let i = 0; i < 125; i++) {
				const row = await adapter.create<{ id: string }>({
					model: "session",
					data: {
						userId: user.id,
						token: `hook-bulk-token-${String(i).padStart(3, "0")}`,
						expiresAt: future,
						createdAt: new Date(),
						updatedAt: new Date(),
					},
				});
				createdIds.push(row.id);
			}

			await internalAdapter.deleteUserSessions(user.id);

			expect(new Set(beforeIds).size).toBe(125);
			expect(new Set(afterIds).size).toBe(125);
			expect(beforeIds.sort()).toEqual([...createdIds].sort());
			expect(afterIds.sort()).toEqual([...createdIds].sort());
			expect(await internalAdapter.listSessions(user.id)).toHaveLength(0);
		});

		it("aborts bulk deletion when a delete.before hook vetoes a row past the first 100 rows", async () => {
			let vetoToken = "";
			const afterIds: string[] = [];
			const { auth, testUser } = await getTestInstance({
				databaseHooks: {
					session: {
						delete: {
							before: async (session) => {
								if (session.token === vetoToken) {
									return false;
								}
							},
							after: async (session) => {
								afterIds.push(session.id);
							},
						},
					},
				},
			});
			const { internalAdapter, adapter } = await auth.$context;
			const user = (await internalAdapter.findUserByEmail(testUser.email))!
				.user;
			await internalAdapter.deleteUserSessions(user.id);
			afterIds.length = 0;

			const future = new Date(Date.now() + 3_600_000);
			for (let i = 0; i < 120; i++) {
				const token = `veto-bulk-token-${String(i).padStart(3, "0")}`;
				if (i === 115) {
					vetoToken = token;
				}
				await adapter.create({
					model: "session",
					forceAllowId: true,
					data: {
						id: `veto-sess-${String(i).padStart(3, "0")}`,
						userId: user.id,
						token,
						expiresAt: future,
						createdAt: new Date(),
						updatedAt: new Date(),
					},
				});
			}

			await internalAdapter.deleteUserSessions(user.id);

			expect(afterIds).toHaveLength(0);
			expect(await internalAdapter.listSessions(user.id)).toHaveLength(120);
		});

		it("skips the pre-delete snapshot query in deleteManyWithHooks when no delete hooks are registered", async () => {
			const { auth, testUser } = await getTestInstance();
			const { internalAdapter, adapter } = await auth.$context;
			const user = (await internalAdapter.findUserByEmail(testUser.email))!
				.user;

			const findManySpy = vi.spyOn(adapter, "findMany");
			await internalAdapter.deleteUserSessions(user.id);
			expect(findManySpy).not.toHaveBeenCalled();
			findManySpy.mockRestore();
		});
	});

	describe("account key lookups on a collation-insensitive database", () => {
		const foldCollation = (value: string) =>
			value
				.replace(/ +$/g, "")
				.normalize("NFD")
				.replace(/\p{M}/gu, "")
				.toLowerCase();

		function createCollatingDatabase(
			db: Record<string, Record<string, unknown>[]>,
		) {
			return (options: BetterAuthOptions) => {
				const base = memoryAdapter(db)(options);
				const matchesWhere = (
					row: Record<string, unknown>,
					where?: Parameters<typeof base.findMany>[0]["where"],
				) => {
					if (!where || where.length === 0) return true;
					return where.every((clause) => {
						const rowValue = row[clause.field];
						const operator = clause.operator ?? "eq";
						if (
							operator === "eq" &&
							typeof rowValue === "string" &&
							typeof clause.value === "string"
						) {
							return foldCollation(rowValue) === foldCollation(clause.value);
						}
						return rowValue === clause.value;
					});
				};
				const queryRows = (
					model: string,
					query: {
						where?: Parameters<typeof base.findMany>[0]["where"];
						sortBy?: { field: string; direction: "asc" | "desc" };
						offset?: number;
						limit?: number;
					},
				) => {
					const rows = [...(db[model] ?? [])].filter((row) =>
						matchesWhere(row, query.where),
					);
					if (query.sortBy) {
						const { field, direction } = query.sortBy;
						rows.sort((a, b) => {
							const left = String(a[field] ?? "");
							const right = String(b[field] ?? "");
							const cmp = left.localeCompare(right);
							return direction === "desc" ? -cmp : cmp;
						});
					}
					const offset = query.offset ?? 0;
					const limit = query.limit ?? rows.length;
					return rows.slice(offset, offset + limit);
				};
				const findOne: typeof base.findOne = async <T>(
					query: Parameters<typeof base.findOne>[0],
				): Promise<T | null> => {
					if (query.model !== "account" && query.model !== "user") {
						return base.findOne<T>(query);
					}
					const [row] = queryRows(query.model, {
						where: query.where,
						limit: 1,
					});
					return (row ?? null) as T | null;
				};
				const findMany: typeof base.findMany = async <T>(
					query: Parameters<typeof base.findMany>[0],
				): Promise<T[]> => {
					if (query.model !== "account") {
						return base.findMany<T>(query);
					}
					const rows = queryRows(query.model, query);
					if (query.join && "user" in query.join && query.join.user) {
						return rows.map((row) => {
							const matchedUser =
								(db.user ?? []).find(
									(candidate) =>
										typeof candidate.id === "string" &&
										typeof row.userId === "string" &&
										foldCollation(candidate.id) === foldCollation(row.userId),
								) ?? null;
							return { ...row, user: matchedUser };
						}) as T[];
					}
					return rows as T[];
				};
				return { ...base, findOne, findMany };
			};
		}

		it("rejects case, accent, trailing-space, and providerId collation-only matches", async () => {
			const db: Record<string, Record<string, unknown>[]> = {
				user: [],
				session: [],
				account: [],
				verification: [],
			};
			const { auth } = await getTestInstance(
				{ database: createCollatingDatabase(db) },
				{ disableTestUser: true },
			);
			const ctx = await auth.$context;
			const user = await ctx.internalAdapter.createUser(
				{ name: "Owner", email: "owner@collation.test" },
				{ method: "test" },
			);
			await ctx.internalAdapter.createAccount({
				userId: user.id,
				providerId: "github",
				accountId: "café-sub",
			});

			// Confirm the simulated collation adapter returns the near-match row.
			const collated = await ctx.adapter.findMany({
				model: "account",
				where: [
					{ field: "providerId", value: "GitHub" },
					{ field: "accountId", value: "cafe-sub   " },
				],
			});
			expect(collated).toHaveLength(1);

			for (const key of [
				{ providerId: "github", accountId: "CAFÉ-SUB" },
				{ providerId: "github", accountId: "cafe-sub" },
				{ providerId: "github", accountId: "cafe\u0301-sub" },
				{ providerId: "github", accountId: "café-sub   " },
				{ providerId: "GitHub", accountId: "café-sub" },
			]) {
				await expect(
					ctx.internalAdapter.findAccountByKey(key),
				).resolves.toBeNull();
				await expect(
					ctx.internalAdapter.findAccountOwnerByKey(key),
				).resolves.toBeNull();
			}

			await expect(
				ctx.internalAdapter.findAccountByKey({
					providerId: "github",
					accountId: "café-sub",
				}),
			).resolves.toMatchObject({
				userId: user.id,
				providerId: "github",
				accountId: "café-sub",
			});
		});

		it("resolves an exact account behind near-matches across page boundaries without false conflicts", async () => {
			const db: Record<string, Record<string, unknown>[]> = {
				user: [],
				session: [],
				account: [],
				verification: [],
			};
			const { auth } = await getTestInstance(
				{ database: createCollatingDatabase(db) },
				{ disableTestUser: true },
			);
			const ctx = await auth.$context;
			const exactUser = await ctx.internalAdapter.createUser(
				{ name: "Exact User", email: "exact@collation.test" },
				{ method: "test" },
			);

			const now = new Date();
			// Seed 105 near-match rows with lexicographically earlier IDs than the exact row.
			for (let i = 0; i < 105; i++) {
				db.account!.push({
					id: `acc-${String(i).padStart(4, "0")}`,
					userId: exactUser.id,
					providerId: "oidc",
					accountId: i % 2 === 0 ? "SUB-EXACT" : "sub-exact ",
					createdAt: now,
					updatedAt: now,
				});
			}
			db.account!.push({
				id: "acc-0200",
				userId: exactUser.id,
				providerId: "oidc",
				accountId: "sub-exact",
				createdAt: now,
				updatedAt: now,
			});

			await expect(
				ctx.internalAdapter.findAccountByKey({
					providerId: "oidc",
					accountId: "sub-exact",
				}),
			).resolves.toMatchObject({
				id: "acc-0200",
				accountId: "sub-exact",
			});
			await expect(
				ctx.internalAdapter.findAccountOwnerByKey({
					providerId: "oidc",
					accountId: "sub-exact",
				}),
			).resolves.toMatchObject({
				kind: "owned",
				user: { id: exactUser.id },
				account: { id: "acc-0200", accountId: "sub-exact" },
			});
		});

		it("reports orphaned when the joined user id only collation-matches account.userId", async () => {
			const db: Record<string, Record<string, unknown>[]> = {
				user: [],
				session: [],
				account: [],
				verification: [],
			};
			const { auth } = await getTestInstance(
				{ database: createCollatingDatabase(db) },
				{ disableTestUser: true },
			);
			const ctx = await auth.$context;
			const now = new Date();
			db.user!.push({
				id: "user-lower",
				name: "Lower User",
				email: "lower@collation.test",
				emailVerified: true,
				createdAt: now,
				updatedAt: now,
			});
			db.account!.push({
				id: "acc-orphan",
				userId: "USER-LOWER",
				providerId: "github",
				accountId: "exact-sub",
				createdAt: now,
				updatedAt: now,
			});

			await expect(
				ctx.internalAdapter.findAccountOwnerByKey({
					providerId: "github",
					accountId: "exact-sub",
				}),
			).resolves.toMatchObject({
				kind: "orphaned",
				account: { id: "acc-orphan", userId: "USER-LOWER" },
			});
		});
	});
});

describe("createSession additionalFields precedence", () => {
	it("preserves explicit additional field values over defaults and keeps identity fields authoritative in DB mode", async () => {
		let factoryCalls = 0;
		const { auth } = await getTestInstance({
			session: {
				additionalFields: {
					label: {
						type: "string",
						required: false,
						defaultValue: "default-label",
					},
					flag: {
						type: "boolean",
						required: false,
						defaultValue: true,
					},
					count: {
						type: "number",
						required: false,
						defaultValue: 7,
					},
					nullableNote: {
						type: "string",
						required: false,
						defaultValue: "default-note",
					},
					generatedKey: {
						type: "string",
						required: false,
						defaultValue: () => {
							factoryCalls += 1;
							return `gen-${factoryCalls}`;
						},
					},
				},
			},
		});
		const ctx = await auth.$context;
		factoryCalls = 0;
		const user = await ctx.internalAdapter.createUser(
			{
				name: "Session Precedence User",
				email: "session-precedence@example.com",
				emailVerified: false,
			},
			{ method: "test" },
		);

		type PrecedenceSession = {
			label?: string;
			flag?: boolean;
			count?: number;
			nullableNote?: string | null;
			generatedKey?: string;
		};

		// Without override, defaults apply
		const defaultSession = (await ctx.internalAdapter.createSession(
			user.id,
		)) as Awaited<ReturnType<typeof ctx.internalAdapter.createSession>> &
			PrecedenceSession;
		expect(defaultSession.label).toBe("default-label");
		expect(defaultSession.flag).toBe(true);
		expect(defaultSession.count).toBe(7);
		expect(defaultSession.nullableNote).toBe("default-note");
		expect(defaultSession.generatedKey).toBe("gen-1");
		expect(factoryCalls).toBe(1);

		// Explicit override values (including falsy and null) beat defaults,
		// while forged identity fields are ignored when overrideAll is false
		const pastDate = new Date("2020-01-01T00:00:00.000Z");
		const carriedCreatedAt = new Date("2024-06-01T00:00:00.000Z");
		const explicitSession = (await ctx.internalAdapter.createSession(
			user.id,
			false,
			{
				id: "forged-id",
				userId: "forged-user",
				token: "forged-token",
				expiresAt: pastDate,
				createdAt: carriedCreatedAt,
				updatedAt: pastDate,
				label: "",
				flag: false,
				count: 0,
				nullableNote: null,
				generatedKey: "explicit-key",
			},
		)) as Awaited<ReturnType<typeof ctx.internalAdapter.createSession>> &
			PrecedenceSession;
		expect(explicitSession.id).not.toBe("forged-id");
		expect(explicitSession.userId).toBe(user.id);
		expect(explicitSession.token).not.toBe("forged-token");
		expect(explicitSession.expiresAt.getTime()).toBeGreaterThan(Date.now());
		expect(explicitSession.createdAt).toEqual(carriedCreatedAt);
		expect(explicitSession.updatedAt.getTime()).toBeGreaterThan(
			pastDate.getTime(),
		);
		expect(explicitSession.label).toBe("");
		expect(explicitSession.flag).toBe(false);
		expect(explicitSession.count).toBe(0);
		expect(explicitSession.nullableNote).toBeNull();
		expect(explicitSession.generatedKey).toBe("explicit-key");
		expect(factoryCalls).toBe(1);

		const stored = await ctx.internalAdapter.findSession(explicitSession.token);
		const storedSession = stored?.session as PrecedenceSession | undefined;
		expect(storedSession?.label).toBe("");
		expect(storedSession?.flag).toBe(false);
		expect(storedSession?.count).toBe(0);
		expect(storedSession?.nullableNote).toBeNull();
		expect(storedSession?.generatedKey).toBe("explicit-key");

		// Explicit undefined falls back to defaults
		const undefinedOverride = (await ctx.internalAdapter.createSession(
			user.id,
			false,
			{
				label: undefined,
				generatedKey: undefined,
			},
		)) as Awaited<ReturnType<typeof ctx.internalAdapter.createSession>> &
			PrecedenceSession;
		expect(undefinedOverride.label).toBe("default-label");
		expect(undefinedOverride.generatedKey).toBe("gen-2");
		expect(factoryCalls).toBe(2);

		// overrideAll still honors explicit expiresAt, ignores id, and does not
		// clobber generated token with undefined
		const customExpiry = new Date(Date.now() + 120_000);
		const overrideAllSession = (await ctx.internalAdapter.createSession(
			user.id,
			false,
			{
				id: "forged-override-all-id",
				expiresAt: customExpiry,
				token: undefined,
				label: "override-all-label",
			},
			true,
		)) as Awaited<ReturnType<typeof ctx.internalAdapter.createSession>> &
			PrecedenceSession;
		expect(overrideAllSession.id).not.toBe("forged-override-all-id");
		expect(overrideAllSession.token).toEqual(expect.any(String));
		expect(overrideAllSession.token.length).toBeGreaterThan(0);
		expect(overrideAllSession.expiresAt).toEqual(customExpiry);
		expect(overrideAllSession.label).toBe("override-all-label");
	});

	it("preserves explicit additional fields and falls back on undefined in secondary-storage-only mode", async () => {
		const store = new Map<string, string>();
		const { auth } = await getTestInstance({
			secondaryStorage: {
				get: async (key) => store.get(key) ?? null,
				set: async (key, value) => {
					store.set(key, value);
				},
				delete: async (key) => {
					store.delete(key);
				},
				getAndDelete: async (key) => {
					const val = store.get(key) ?? null;
					store.delete(key);
					return val;
				},
				increment: async (key) => {
					const next = Number(store.get(key) ?? 0) + 1;
					store.set(key, String(next));
					return next;
				},
			},
			session: {
				additionalFields: {
					tier: {
						type: "string",
						required: false,
						defaultValue: "free",
					},
					enabled: {
						type: "boolean",
						required: false,
						defaultValue: true,
					},
				},
			},
		});
		const ctx = await auth.$context;
		const user = await ctx.internalAdapter.createUser(
			{
				name: "Secondary Session User",
				email: "secondary-session-precedence@example.com",
				emailVerified: false,
			},
			{ method: "test" },
		);

		type SecondaryPrecedenceSession = {
			tier?: string;
			enabled?: boolean;
		};

		const explicit = (await ctx.internalAdapter.createSession(user.id, false, {
			tier: "enterprise",
			enabled: false,
		})) as Awaited<ReturnType<typeof ctx.internalAdapter.createSession>> &
			SecondaryPrecedenceSession;
		expect(explicit.tier).toBe("enterprise");
		expect(explicit.enabled).toBe(false);

		const cached = await ctx.internalAdapter.findSession(explicit.token);
		const cachedSession = cached?.session as
			| SecondaryPrecedenceSession
			| undefined;
		expect(cachedSession?.tier).toBe("enterprise");
		expect(cachedSession?.enabled).toBe(false);

		const fallback = (await ctx.internalAdapter.createSession(user.id, false, {
			tier: undefined,
			enabled: undefined,
		})) as Awaited<ReturnType<typeof ctx.internalAdapter.createSession>> &
			SecondaryPrecedenceSession;
		expect(fallback.tier).toBe("free");
		expect(fallback.enabled).toBe(true);
	});
});
