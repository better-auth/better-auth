import { describe, expect, it, vi } from "vitest";
import { twoFactor } from "../plugins/two-factor";
import { getTestInstance } from "../test-utils/test-instance";
import type { User } from "../types";

describe("db", async () => {
	it("should work with custom model names", async () => {
		const { client, db } = await getTestInstance({
			user: {
				modelName: "users",
			},
			session: {
				modelName: "sessions",
			},
			account: {
				modelName: "accounts",
			},
		});
		const res = await client.signUp.email({
			email: "test@email2.com",
			password: "password",
			name: "Test User",
		});
		const users = await db.findMany({
			model: "user",
		});
		const session = await db.findMany({
			model: "session",
		});
		const accounts = await db.findMany({
			model: "account",
		});
		expect(res.data).toBeDefined();
		//including the user that was created in the test instance
		expect(users).toHaveLength(2);
		expect(session).toHaveLength(2);
		expect(accounts).toHaveLength(2);
	});

	it("db hooks", async () => {
		let callback = false;
		const { client } = await getTestInstance({
			databaseHooks: {
				user: {
					create: {
						async before(user) {
							return {
								data: {
									...user,
									image: "test-image",
								},
							};
						},
						async after(user) {
							callback = true;
						},
					},
				},
			},
		});
		const res = await client.signUp.email({
			email: "test@email.com",
			name: "test",
			password: "password",
		});
		const session = await client.getSession({
			fetchOptions: {
				headers: {
					Authorization: `Bearer ${res.data?.token}`,
				},
				throw: true,
			},
		});
		expect(session?.user?.image).toBe("test-image");
		expect(callback).toBe(true);
	});

	it("db hooks should preserve a forced UUID on postgres when generateId is uuid", async () => {
		const existingId = "a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d";
		const email = `forced-id-${crypto.randomUUID()}@test.com`;
		const { auth, db } = await getTestInstance(
			{
				advanced: {
					database: {
						generateId: "uuid",
					},
				},
				databaseHooks: {
					user: {
						create: {
							async before(user) {
								return {
									data: {
										...user,
										id: existingId,
									},
								};
							},
						},
					},
				},
			},
			{
				testWith: "postgres",
				disableTestUser: true,
			},
		);

		const result = await auth.api.signUpEmail({
			body: {
				email,
				name: "forced-id-user",
				password: "password",
			},
		});

		expect(result.user.id).toBe(existingId);

		const createdUser = await db.findOne<User>({
			model: "user",
			where: [{ field: "id", value: existingId }],
		});

		expect(createdUser?.id).toBe(existingId);
		expect(createdUser?.email).toBe(email);
	});

	it("should work with custom field names", async () => {
		const { client } = await getTestInstance({
			user: {
				fields: {
					email: "email_address",
				},
			},
		});
		const res = await client.signUp.email({
			email: "test@email.com",
			password: "password",
			name: "Test User",
		});
		const session = await client.getSession({
			fetchOptions: {
				headers: {
					Authorization: `Bearer ${res.data?.token}`,
				},
				throw: true,
			},
		});
		expect(session?.user.email).toBe("test@email.com");
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/12122
	 */
	it("should keep plugin schema overrides local to each plugin instance", () => {
		const member = twoFactor({
			schema: {
				twoFactor: {
					modelName: "memberTwoFactor",
					fields: {
						secret: "memberSecret",
					},
				},
			},
		});
		twoFactor({
			schema: {
				twoFactor: {
					modelName: "staffTwoFactor",
					fields: {
						secret: "staffSecret",
					},
				},
			},
		});
		const plain = twoFactor();

		expect(member.schema.twoFactor).toMatchObject({
			modelName: "memberTwoFactor",
			fields: {
				secret: {
					fieldName: "memberSecret",
				},
			},
		});
		expect(plain.schema.twoFactor).not.toHaveProperty("modelName");
		expect(plain.schema.twoFactor.fields.secret).not.toHaveProperty(
			"fieldName",
		);
	});

	it("delete hooks", async () => {
		const hookUserDeleteBefore = vi.fn();
		const hookUserDeleteAfter = vi.fn();
		const hookSessionDeleteBefore = vi.fn();
		const hookSessionDeleteAfter = vi.fn();

		const { client } = await getTestInstance({
			session: {
				storeSessionInDatabase: true,
			},
			user: {
				deleteUser: {
					enabled: true,
				},
			},
			databaseHooks: {
				user: {
					delete: {
						async before(user, context) {
							hookUserDeleteBefore(user, context);
							return true;
						},
						async after(user, context) {
							hookUserDeleteAfter(user, context);
						},
					},
				},
				session: {
					delete: {
						async before(session, context) {
							hookSessionDeleteBefore(session, context);
							return true;
						},
						async after(session, context) {
							hookSessionDeleteAfter(session, context);
						},
					},
				},
			},
		});

		const res = await client.signUp.email({
			email: "delete-test@email.com",
			password: "password",
			name: "Delete Test User",
		});

		expect(res.data).toBeDefined();
		const userId = res.data?.user.id;

		await client.deleteUser({
			fetchOptions: {
				headers: {
					Authorization: `Bearer ${res.data?.token}`,
				},
				throw: true,
			},
		});

		expect(hookUserDeleteBefore).toHaveBeenCalledOnce();
		expect(hookUserDeleteAfter).toHaveBeenCalledOnce();
		expect(hookSessionDeleteBefore).toHaveBeenCalledOnce();
		expect(hookSessionDeleteAfter).toHaveBeenCalledOnce();

		expect(hookUserDeleteBefore).toHaveBeenCalledWith(
			expect.objectContaining({
				id: userId,
				email: "delete-test@email.com",
				name: "Delete Test User",
			}),
			expect.any(Object),
		);

		expect(hookUserDeleteAfter).toHaveBeenCalledWith(
			expect.objectContaining({
				id: userId,
				email: "delete-test@email.com",
				name: "Delete Test User",
			}),
			expect.any(Object),
		);
	});

	it("delete hooks abort", async () => {
		const hookUserDeleteBefore = vi.fn();
		const hookUserDeleteAfter = vi.fn();

		const { client } = await getTestInstance({
			user: {
				deleteUser: {
					enabled: true,
				},
			},
			databaseHooks: {
				user: {
					delete: {
						async before(user, context) {
							hookUserDeleteBefore(user, context);
							return false;
						},
						async after(user, context) {
							hookUserDeleteAfter(user, context);
						},
					},
				},
			},
		});

		const res = await client.signUp.email({
			email: "abort-delete-test@email.com",
			password: "password",
			name: "Abort Delete Test User",
		});

		expect(res.data).toBeDefined();
		const userId = res.data?.user.id;

		try {
			await client.deleteUser({
				fetchOptions: {
					headers: {
						Authorization: `Bearer ${res.data?.token}`,
					},
					throw: true,
				},
			});
		} catch {
			// Expected to fail due to hook returning false
		}

		expect(hookUserDeleteBefore).toHaveBeenCalledOnce();
		expect(hookUserDeleteAfter).not.toHaveBeenCalled();

		expect(hookUserDeleteBefore).toHaveBeenCalledWith(
			expect.objectContaining({
				id: userId,
				email: "abort-delete-test@email.com",
				name: "Abort Delete Test User",
			}),
			expect.any(Object),
		);
	});

	it("passes accumulated update.before payload across hooks and removes keys set to undefined", async () => {
		const observedBySecondHook: Array<Record<string, unknown>> = [];
		const observedHasImageKey: boolean[] = [];
		let stripImage = true;

		const { auth, db } = await getTestInstance(
			{
				user: {
					additionalFields: {
						nickname: {
							type: "string",
							required: false,
						},
					},
				},
				plugins: [
					{
						id: "first-update-hook",
						init() {
							return {
								options: {
									databaseHooks: {
										user: {
											update: {
												async before(user) {
													// Mutating the passed copy without returning it must not leak
													(user as Record<string, unknown>).leakedMutation =
														"should-not-leak";
													return {
														data: {
															name: `${user.name ?? ""}-plugin`,
															...(stripImage ? { image: undefined } : {}),
														},
													};
												},
											},
										},
									},
								},
							};
						},
					},
				],
				databaseHooks: {
					user: {
						update: {
							async before(user) {
								observedBySecondHook.push({ ...user });
								observedHasImageKey.push("image" in user);
								return {
									data: {
										name: `${user.name ?? ""}-user`,
									},
								};
							},
						},
					},
				},
			},
			{ disableTestUser: true },
		);

		const ctx = await auth.$context;
		const created = await ctx.internalAdapter.createUser(
			{
				email: "accumulate-update@test.com",
				name: "Initial",
				image: "https://example.com/original.png",
			},
			{ method: "test" },
		);

		const updated = await ctx.internalAdapter.updateUser(created.id, {
			name: "Next",
			image: "https://example.com/override.png",
			nickname: "nick",
		});

		expect(observedBySecondHook).toEqual([
			expect.objectContaining({
				name: "Next-plugin",
				nickname: "nick",
			}),
		]);
		expect(observedBySecondHook[0]).not.toHaveProperty("leakedMutation");
		expect(observedHasImageKey).toEqual([false]);
		expect(updated?.name).toBe("Next-plugin-user");
		expect(updated?.image).toBe("https://example.com/original.png");

		const stored = await db.findOne<User & { nickname?: string | null }>({
			model: "user",
			where: [{ field: "id", value: created.id }],
		});
		expect(stored?.name).toBe("Next-plugin-user");
		expect(stored?.image).toBe("https://example.com/original.png");
		expect(stored?.nickname).toBe("nick");

		// Explicit null still clears nullable columns when not stripped
		stripImage = false;
		const cleared = await ctx.internalAdapter.updateUser(created.id, {
			image: null,
		});
		expect(cleared?.image).toBeNull();
	});

	it("passes accumulated updateMany.before payload across hooks and removes keys set to undefined", async () => {
		const observedBySecondHook: Array<Record<string, unknown>> = [];
		const observedHasScopeKey: boolean[] = [];

		const { auth, db } = await getTestInstance(
			{
				plugins: [
					{
						id: "first-account-update-hook",
						init() {
							return {
								options: {
									databaseHooks: {
										account: {
											update: {
												async before(account) {
													return {
														data: {
															password: `${account.password ?? ""}-plugin`,
															scope: undefined,
														},
													};
												},
											},
										},
									},
								},
							};
						},
					},
				],
				databaseHooks: {
					account: {
						update: {
							async before(account) {
								observedBySecondHook.push({ ...account });
								observedHasScopeKey.push("scope" in account);
								return {
									data: {
										password: `${account.password ?? ""}-user`,
									},
								};
							},
						},
					},
				},
			},
			{ disableTestUser: true },
		);

		const ctx = await auth.$context;
		const created = await ctx.internalAdapter.createUser(
			{
				email: "accumulate-updatemany@test.com",
				name: "Bulk",
			},
			{ method: "test" },
		);
		await ctx.internalAdapter.createAccount({
			userId: created.id,
			providerId: "credential",
			accountId: created.id,
			password: "old-password",
			scope: "keep-scope",
		});

		await ctx.internalAdapter.updatePassword(created.id, "new-password");

		expect(observedBySecondHook).toEqual([
			expect.objectContaining({
				password: "new-password-plugin",
			}),
		]);
		expect(observedHasScopeKey).toEqual([false]);

		const account = await db.findOne<{ password?: string; scope?: string }>({
			model: "account",
			where: [{ field: "userId", value: created.id }],
		});
		expect(account?.password).toBe("new-password-plugin-user");
		expect(account?.scope).toBe("keep-scope");
	});

	it("tolerates a before hook returning null without throwing", async () => {
		const { auth } = await getTestInstance(
			{
				databaseHooks: {
					user: {
						update: {
							async before() {
								return null as unknown as void;
							},
						},
					},
				},
			},
			{ disableTestUser: true },
		);
		const ctx = await auth.$context;
		const created = await ctx.internalAdapter.createUser(
			{ email: "null-hook@test.com", name: "Before" },
			{ method: "test" },
		);

		const updated = await ctx.internalAdapter.updateUser(created.id, {
			name: "After",
		});
		expect(updated?.name).toBe("After");
	});

	it("short-circuits empty update payloads when a before hook strips every field", async () => {
		const userAfter = vi.fn();
		const accountAfter = vi.fn();
		const { auth } = await getTestInstance(
			{
				databaseHooks: {
					user: {
						update: {
							async before() {
								return {
									data: {
										name: undefined,
									},
								};
							},
							async after(user) {
								userAfter(user);
							},
						},
					},
					account: {
						update: {
							async before() {
								return {
									data: {
										password: undefined,
									},
								};
							},
							async after(account) {
								accountAfter(account);
							},
						},
					},
				},
			},
			{ disableTestUser: true },
		);

		const ctx = await auth.$context;
		const created = await ctx.internalAdapter.createUser(
			{ email: "empty-update@test.com", name: "Original" },
			{ method: "test" },
		);
		await ctx.internalAdapter.createAccount({
			userId: created.id,
			providerId: "credential",
			accountId: created.id,
			password: "original-password",
		});

		const updateSpy = vi.spyOn(ctx.adapter, "update");
		const updateManySpy = vi.spyOn(ctx.adapter, "updateMany");

		const updatedUser = await ctx.internalAdapter.updateUser(created.id, {
			name: "Stripped",
		});
		expect(updateSpy).not.toHaveBeenCalled();
		expect(userAfter).not.toHaveBeenCalled();
		expect(updatedUser?.name).toBe("Original");

		await ctx.internalAdapter.updatePassword(created.id, "stripped-password");
		expect(updateManySpy).not.toHaveBeenCalled();
		expect(accountAfter).not.toHaveBeenCalled();

		const credential = await ctx.internalAdapter.findCredentialAccount(
			created.id,
		);
		expect(credential?.password).toBe("original-password");

		updateSpy.mockRestore();
		updateManySpy.mockRestore();
	});
});
