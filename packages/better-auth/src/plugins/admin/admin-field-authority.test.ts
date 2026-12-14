import type { BetterAuthPlugin } from "@better-auth/core";
import { afterEach, describe, expect, it } from "vitest";
import { getTestInstance } from "../../test-utils/test-instance";
import { twoFactor } from "../two-factor";
import { adminAc, defaultAc, userAc } from "./access";
import { admin } from "./admin";

/**
 * Stands in for a billing plugin such as `@better-auth/stripe`, which owns
 * `user.stripeCustomerId` and declares it `input: false`.
 */
const billingFixture = () =>
	({
		id: "billing-fixture",
		schema: {
			user: {
				fields: {
					stripeCustomerId: {
						type: "string",
						required: false,
						input: false,
					},
				},
			},
		},
	}) satisfies BetterAuthPlugin;

describe("admin field authority across create-user and update-user", async () => {
	const roles = {
		admin: adminAc,
		user: userAc,
		creator: defaultAc.newRole({ user: ["create"] }),
		support: defaultAc.newRole({ user: ["update"] }),
	};
	const roleByName: Record<string, string> = {
		"Admin Actor": "admin",
		"Creator Actor": "creator",
		"Support Actor": "support",
	};
	const hookChanges: {
		create?: Record<string, unknown>;
		update?: Record<string, unknown>;
		updateInPlace?: Record<string, unknown>;
	} = {};
	afterEach(() => {
		hookChanges.create = undefined;
		hookChanges.update = undefined;
		hookChanges.updateInPlace = undefined;
	});

	const { auth, signInWithUser } = await getTestInstance(
		{
			plugins: [
				admin({ roles, adminUserIds: ["reserved-admin-id", "9001"] }),
				twoFactor(),
				billingFixture(),
			],
			user: {
				additionalFields: {
					supportNote: { type: "string", required: false, input: false },
					tier: { type: "string", required: false },
				},
			},
			databaseHooks: {
				user: {
					create: {
						before: async (user) => {
							const role = roleByName[user.name];
							if (!role && !hookChanges.create) return;
							return {
								data: {
									...user,
									...(role ? { role } : {}),
									...hookChanges.create,
								},
							};
						},
					},
					update: {
						before: async (user) => {
							if (hookChanges.updateInPlace) {
								Object.assign(user, hookChanges.updateInPlace);
								return;
							}
							if (!hookChanges.update) return;
							return { data: hookChanges.update };
						},
					},
				},
			},
		},
		{ disableTestUser: true },
	);
	const ctx = await auth.$context;

	async function actor(name: keyof typeof roleByName) {
		const email = `${name.toLowerCase().replace(" ", "-")}@test.com`;
		await auth.api.signUpEmail({
			body: { email, password: "password1234", name },
		});
		const { headers } = await signInWithUser(email, "password1234");
		return headers;
	}

	const adminHeaders = await actor("Admin Actor");
	const creatorHeaders = await actor("Creator Actor");
	const supportHeaders = await actor("Support Actor");

	let counter = 0;
	const nextEmail = () => `target-${++counter}@test.com`;

	async function createTarget(data: Record<string, unknown> = {}) {
		const { user } = await auth.api.createUser({
			body: { email: nextEmail(), name: "Target", data },
		});
		return user;
	}

	describe("create-user", () => {
		it.for([{ twoFactorEnabled: true }, { stripeCustomerId: "cus_123" }])(
			"rejects plugin-managed input:false field %o for signed-in callers",
			async (data) => {
				for (const headers of [creatorHeaders, adminHeaders]) {
					const email = nextEmail();
					await expect(
						auth.api.createUser({
							body: { email, name: "New User", data },
							headers,
						}),
					).rejects.toMatchObject({
						status: "BAD_REQUEST",
						body: { code: "FIELD_NOT_ALLOWED" },
					});
					expect(await ctx.internalAdapter.findUserByEmail(email)).toBeNull();
				}
			},
		);

		it("requires user:set-email to create an already verified user", async () => {
			const email = nextEmail();
			await expect(
				auth.api.createUser({
					body: { email, name: "New User", data: { emailVerified: true } },
					headers: creatorHeaders,
				}),
			).rejects.toMatchObject({
				status: "FORBIDDEN",
				body: { code: "YOU_ARE_NOT_ALLOWED_TO_SET_USERS_EMAIL" },
			});
			expect(await ctx.internalAdapter.findUserByEmail(email)).toBeNull();

			const { user } = await auth.api.createUser({
				body: { email, name: "New User", data: { emailVerified: false } },
				headers: creatorHeaders,
			});
			expect(user.emailVerified).toBe(false);
		});

		it.for([{ phoneNumber: "+15550000010" }, { phoneNumberVerified: true }])(
			"requires user:set-phone to create a user with %o",
			async (data) => {
				const email = nextEmail();
				await expect(
					auth.api.createUser({
						body: { email, name: "New User", data },
						headers: creatorHeaders,
					}),
				).rejects.toMatchObject({
					status: "FORBIDDEN",
					body: { code: "YOU_ARE_NOT_ALLOWED_TO_SET_USERS_PHONE_NUMBER" },
				});
				expect(await ctx.internalAdapter.findUserByEmail(email)).toBeNull();
			},
		);

		it("rejects an id listed in adminUserIds (including numeric ids) but keeps ordinary ids", async () => {
			for (const id of ["reserved-admin-id", 9001]) {
				const email = nextEmail();
				await expect(
					auth.api.createUser({
						body: {
							email,
							name: "New User",
							data: { id },
						},
						headers: creatorHeaders,
					}),
				).rejects.toMatchObject({
					status: "FORBIDDEN",
					body: { code: "YOU_ARE_NOT_ALLOWED_TO_USE_AN_ADMIN_USER_ID" },
				});
				expect(await ctx.internalAdapter.findUserById(String(id))).toBeNull();
			}

			const { user } = await auth.api.createUser({
				body: {
					email: nextEmail(),
					name: "New User",
					data: { id: "provisioned-id-1" },
				},
				headers: creatorHeaders,
			});
			expect(user.id).toBe("provisioned-id-1");
		});

		it("still writes the application's own additional fields", async () => {
			const { user } = await auth.api.createUser({
				body: {
					email: nextEmail(),
					name: "New User",
					data: { supportNote: "vip", tier: "gold" },
				},
				headers: creatorHeaders,
			});
			const stored = await ctx.internalAdapter.findUserById(user.id);
			expect(stored).toMatchObject({ supportNote: "vip", tier: "gold" });
		});

		it.for([
			{ banned: "false" },
			{ banReason: 42 },
			{ banExpires: "not-a-date" },
		])("rejects malformed ban value %o", async (data) => {
			const email = nextEmail();
			await expect(
				auth.api.createUser({
					body: { email, name: "New User", data },
					headers: adminHeaders,
				}),
			).rejects.toMatchObject({
				status: "BAD_REQUEST",
				body: { code: "INVALID_BAN_VALUE" },
			});
			expect(await ctx.internalAdapter.findUserByEmail(email)).toBeNull();
		});

		it("stores banExpires as a date", async () => {
			const { user } = await auth.api.createUser({
				body: {
					email: nextEmail(),
					name: "New User",
					data: { banned: true, banExpires: "2099-01-01T00:00:00.000Z" },
				},
				headers: adminHeaders,
			});
			const stored = (await ctx.internalAdapter.findUserById(user.id)) as {
				banExpires: Date;
			} | null;
			expect(stored?.banExpires).toBeInstanceOf(Date);
			expect(stored?.banExpires.toISOString()).toBe("2099-01-01T00:00:00.000Z");
		});

		it.for([
			{
				changes: { emailVerified: true },
				code: "YOU_ARE_NOT_ALLOWED_TO_SET_USERS_EMAIL",
			},
			{
				changes: { role: "admin" },
				code: "YOU_ARE_NOT_ALLOWED_TO_CHANGE_USERS_ROLE",
			},
			{ changes: { twoFactorEnabled: true }, code: "FIELD_NOT_ALLOWED" },
		])(
			"enforces field permissions after create.before hook adds $changes",
			async ({ changes, code }) => {
				hookChanges.create = changes;
				const email = nextEmail();
				await expect(
					auth.api.createUser({
						body: { email, name: "New User" },
						headers: creatorHeaders,
					}),
				).rejects.toMatchObject({ body: { code } });
				expect(await ctx.internalAdapter.findUserByEmail(email)).toBeNull();
			},
		);

		it("persists normalized role and banExpires added by create.before hook", async () => {
			hookChanges.create = {
				role: ["admin", "user"],
				banned: true,
				banExpires: "2099-01-01T00:00:00.000Z",
			};
			const { user } = await auth.api.createUser({
				body: { email: nextEmail(), name: "Hook Normalized" },
				headers: adminHeaders,
			});
			const stored = (await ctx.internalAdapter.findUserById(user.id)) as {
				role: string;
				banned: boolean;
				banExpires: Date;
			} | null;
			expect(stored?.role).toBe("admin,user");
			expect(stored?.banned).toBe(true);
			expect(stored?.banExpires).toBeInstanceOf(Date);
			expect(stored?.banExpires.toISOString()).toBe("2099-01-01T00:00:00.000Z");
		});

		it("keeps full authority for a session-less server call", async () => {
			hookChanges.create = {
				supportNote: "from-hook",
				role: ["admin", "user"],
				banned: true,
				banExpires: "2099-01-01T00:00:00.000Z",
			};
			const { user } = await auth.api.createUser({
				body: {
					email: nextEmail(),
					name: "Seeded User",
					data: {
						id: "reserved-admin-id",
						emailVerified: true,
						twoFactorEnabled: true,
						stripeCustomerId: "cus_seeded",
					},
				},
			});
			const stored = (await ctx.internalAdapter.findUserById(user.id)) as {
				banExpires: Date;
			} | null;
			expect(stored).toMatchObject({
				id: "reserved-admin-id",
				emailVerified: true,
				twoFactorEnabled: true,
				stripeCustomerId: "cus_seeded",
				supportNote: "from-hook",
				role: "admin,user",
				banned: true,
			});
			expect(stored?.banExpires).toBeInstanceOf(Date);
			expect(stored?.banExpires.toISOString()).toBe("2099-01-01T00:00:00.000Z");
		});

		it("still validates hook-provided values on a session-less server call", async () => {
			hookChanges.create = { banExpires: "not-a-date" };
			const email = nextEmail();
			await expect(
				auth.api.createUser({
					body: { email, name: "Invalid Hook Value" },
				}),
			).rejects.toMatchObject({
				status: "BAD_REQUEST",
				body: { code: "INVALID_BAN_VALUE" },
			});
			expect(await ctx.internalAdapter.findUserByEmail(email)).toBeNull();
		});
	});

	describe("update-user", () => {
		it.for([{ twoFactorEnabled: false }, { stripeCustomerId: "cus_456" }])(
			"rejects plugin-managed input:false field %o for every role",
			async (data) => {
				const target = await createTarget({
					twoFactorEnabled: true,
					stripeCustomerId: "cus_target",
				});
				for (const headers of [supportHeaders, adminHeaders]) {
					await expect(
						auth.api.adminUpdateUser({
							body: { userId: target.id, data },
							headers,
						}),
					).rejects.toMatchObject({
						status: "BAD_REQUEST",
						body: { code: "FIELD_NOT_ALLOWED" },
					});
				}
				expect(await ctx.internalAdapter.findUserById(target.id)).toMatchObject(
					{
						twoFactorEnabled: true,
						stripeCustomerId: "cus_target",
					},
				);
			},
		);

		it("still writes the application's own additional fields", async () => {
			const target = await createTarget();
			await auth.api.adminUpdateUser({
				body: {
					userId: target.id,
					data: { supportNote: "follow-up", tier: "silver" },
				},
				headers: supportHeaders,
			});
			expect(await ctx.internalAdapter.findUserById(target.id)).toMatchObject({
				supportNote: "follow-up",
				tier: "silver",
			});
		});

		it.for([{ banned: "yes" }, { banExpires: "soon" }])(
			"rejects malformed ban value %o",
			async (data) => {
				const target = await createTarget();
				await expect(
					auth.api.adminUpdateUser({
						body: { userId: target.id, data },
						headers: adminHeaders,
					}),
				).rejects.toMatchObject({
					status: "BAD_REQUEST",
					body: { code: "INVALID_BAN_VALUE" },
				});
				expect(await ctx.internalAdapter.findUserById(target.id)).toMatchObject(
					{ banned: false },
				);
			},
		);

		it.for([
			{
				changes: { twoFactorEnabled: false },
				code: "FIELD_NOT_ALLOWED",
			},
			{
				changes: { emailVerified: true },
				code: "YOU_ARE_NOT_ALLOWED_TO_SET_USERS_EMAIL",
			},
			{
				changes: { banned: true },
				code: "YOU_ARE_NOT_ALLOWED_TO_BAN_USERS",
			},
		])(
			"enforces field permissions after update.before hook adds $changes",
			async ({ changes, code }) => {
				const target = await createTarget({ twoFactorEnabled: true });
				hookChanges.update = changes;
				await expect(
					auth.api.adminUpdateUser({
						body: { userId: target.id, data: { name: "Renamed" } },
						headers: supportHeaders,
					}),
				).rejects.toMatchObject({ body: { code } });
				expect(await ctx.internalAdapter.findUserById(target.id)).toMatchObject(
					{
						name: "Target",
						twoFactorEnabled: true,
						emailVerified: false,
						banned: false,
					},
				);
			},
		);

		it("persists normalized role and banExpires added by update.before hook", async () => {
			const target = await createTarget();
			hookChanges.update = {
				role: ["admin", "user"],
				banned: true,
				banExpires: "2099-01-01T00:00:00.000Z",
			};
			await auth.api.adminUpdateUser({
				body: { userId: target.id, data: { name: "Hook Updated" } },
				headers: adminHeaders,
			});
			const stored = (await ctx.internalAdapter.findUserById(target.id)) as {
				role: string;
				banned: boolean;
				banExpires: Date;
			} | null;
			expect(stored?.role).toBe("admin,user");
			expect(stored?.banned).toBe(true);
			expect(stored?.banExpires).toBeInstanceOf(Date);
			expect(stored?.banExpires.toISOString()).toBe("2099-01-01T00:00:00.000Z");
		});

		it("revokes sessions when an authorized hook bans the user", async () => {
			const email = nextEmail();
			const { user: target } = await auth.api.signUpEmail({
				body: { email, password: "password1234", name: "Target" },
			});
			await signInWithUser(email, "password1234");
			expect(
				(await ctx.internalAdapter.listSessions(target.id)).length,
			).toBeGreaterThan(0);

			hookChanges.update = { banned: true };
			await auth.api.adminUpdateUser({
				body: { userId: target.id, data: { name: "Renamed" } },
				headers: adminHeaders,
			});
			expect(await ctx.internalAdapter.listSessions(target.id)).toHaveLength(0);
		});

		it.for([
			{
				changes: { twoFactorEnabled: false },
				code: "FIELD_NOT_ALLOWED",
			},
			{
				changes: { emailVerified: true },
				code: "YOU_ARE_NOT_ALLOWED_TO_SET_USERS_EMAIL",
			},
			{
				changes: { banned: true },
				code: "YOU_ARE_NOT_ALLOWED_TO_BAN_USERS",
			},
		])(
			"checks permissions for $changes applied in place by an update hook",
			async ({ changes, code }) => {
				const target = await createTarget({ twoFactorEnabled: true });
				hookChanges.updateInPlace = changes;
				await expect(
					auth.api.adminUpdateUser({
						body: { userId: target.id, data: { name: "Renamed" } },
						headers: supportHeaders,
					}),
				).rejects.toMatchObject({ body: { code } });
				expect(await ctx.internalAdapter.findUserById(target.id)).toMatchObject(
					{
						name: "Target",
						twoFactorEnabled: true,
						emailVerified: false,
						banned: false,
					},
				);
			},
		);

		it("normalizes role and banExpires set in place by an update hook", async () => {
			const target = await createTarget();
			hookChanges.updateInPlace = {
				role: ["admin", "user"],
				banned: true,
				banExpires: "2099-01-01T00:00:00.000Z",
			};
			await auth.api.adminUpdateUser({
				body: { userId: target.id, data: { name: "Hook Updated" } },
				headers: adminHeaders,
			});
			const stored = (await ctx.internalAdapter.findUserById(target.id)) as {
				role: string;
				banned: boolean;
				banExpires: Date;
			} | null;
			expect(stored?.role).toBe("admin,user");
			expect(stored?.banned).toBe(true);
			expect(stored?.banExpires).toBeInstanceOf(Date);
			expect(stored?.banExpires.toISOString()).toBe("2099-01-01T00:00:00.000Z");
		});
	});
});
