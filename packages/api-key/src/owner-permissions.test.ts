import { createAccessControl } from "better-auth/plugins/access";
import { admin } from "better-auth/plugins/admin";
import { organization } from "better-auth/plugins/organization";
import { getTestInstance } from "better-auth/test";
import { describe, expect, it, vi } from "vitest";
import { apiKey } from ".";

const reportStatements = {
	report: ["read", "publish", "delete"],
} as const;

const ac = createAccessControl(reportStatements);

const viewerRole = ac.newRole({
	report: ["read"],
});

const publisherRole = ac.newRole({
	report: ["read", "publish"],
});

const adminRole = ac.newRole({
	report: ["read", "publish", "delete"],
});

describe("API key owner permissions", () => {
	it("should follow owner role changes dynamically without a session", async () => {
		const { auth, signInWithTestUser } = await getTestInstance({
			plugins: [
				admin({
					ac,
					roles: {
						viewer: viewerRole,
						publisher: publisherRole,
						admin: adminRole,
					},
					defaultRole: "viewer",
				}),
				apiKey({
					enableSessionForAPIKeys: false,
					rateLimit: { enabled: false },
				}),
			],
		});

		const { user, headers } = await signInWithTestUser();

		const created = await auth.api.createApiKey({
			body: {
				name: "CLI Key",
				userId: user.id,
				permissions: "owner",
			},
		});

		expect(created.permissions).toBe("owner");

		// Confirm API key does not create a session when enableSessionForAPIKeys is off
		const sessionFromKey = await auth.api.getSession({
			headers: new Headers({ "x-api-key": created.key }),
		});
		expect(sessionFromKey).toBeNull();

		// Initial role is viewer: read allowed, publish denied
		const initialRead = await auth.api.verifyApiKey({
			body: {
				key: created.key,
				permissions: { report: ["read"] },
			},
		});
		expect(initialRead.valid).toBe(true);
		expect(initialRead.key?.permissions).toBe("owner");

		const initialPublish = await auth.api.verifyApiKey({
			body: {
				key: created.key,
				permissions: { report: ["publish"] },
			},
		});
		expect(initialPublish.valid).toBe(false);
		expect(initialPublish.error?.code).toBe("KEY_NOT_FOUND");

		// Owner gains publisher role -> same key now allows publish
		const ctx = await auth.$context;
		await ctx.internalAdapter.updateUser(user.id, { role: "publisher" });

		const afterGain = await auth.api.verifyApiKey({
			body: {
				key: created.key,
				permissions: { report: ["publish"] },
			},
		});
		expect(afterGain.valid).toBe(true);
		expect(afterGain.key?.permissions).toBe("owner");

		// Owner loses publisher role -> same key denies publish again
		await ctx.internalAdapter.updateUser(user.id, { role: "viewer" });

		const afterLoss = await auth.api.verifyApiKey({
			body: {
				key: created.key,
				permissions: { report: ["publish"] },
			},
		});
		expect(afterLoss.valid).toBe(false);
		expect(afterLoss.error?.code).toBe("KEY_NOT_FOUND");

		// Still allows read
		const readAfterLoss = await auth.api.verifyApiKey({
			body: {
				key: created.key,
				permissions: { report: ["read"] },
			},
		});
		expect(readAfterLoss.valid).toBe(true);

		// getApiKey and listApiKeys return permissions: "owner"
		const fetched = await auth.api.getApiKey({
			query: { id: created.id },
			headers,
		});
		expect(fetched.permissions).toBe("owner");

		const listed = await auth.api.listApiKeys({ headers });
		const found = listed.apiKeys.find((k) => k.id === created.id);
		expect(found?.permissions).toBe("owner");

		// verifyApiKey without permissions succeeds and returns permissions: "owner"
		const verifyNoPerms = await auth.api.verifyApiKey({
			body: { key: created.key },
		});
		expect(verifyNoPerms.valid).toBe(true);
		expect(verifyNoPerms.key?.permissions).toBe("owner");
	});

	it("should support multiple comma-separated roles and adminUserIds", async () => {
		const { auth, signInWithTestUser } = await getTestInstance({
			plugins: [
				admin({
					ac,
					roles: {
						viewer: viewerRole,
						publisher: publisherRole,
					},
					defaultRole: "viewer",
				}),
				apiKey({
					rateLimit: { enabled: false },
				}),
			],
		});

		const { user } = await signInWithTestUser();

		const created = await auth.api.createApiKey({
			body: {
				userId: user.id,
				permissions: "owner",
			},
		});

		const ctx = await auth.$context;
		await ctx.internalAdapter.updateUser(user.id, {
			role: "viewer, publisher",
		});

		const res = await auth.api.verifyApiKey({
			body: {
				key: created.key,
				permissions: { report: ["publish"] },
			},
		});
		expect(res.valid).toBe(true);

		// Test adminUserIds bypass
		const superUserId = "super-admin-user-id";
		const instance2 = await getTestInstance({
			plugins: [
				admin({
					ac,
					roles: {
						viewer: viewerRole,
					},
					defaultRole: "viewer",
					adminUserIds: [superUserId],
				}),
				apiKey({
					rateLimit: { enabled: false },
				}),
			],
		});
		const ctx2 = await instance2.auth.$context;
		await ctx2.adapter.create({
			model: "user",
			forceAllowId: true,
			data: {
				id: superUserId,
				email: "super@example.com",
				name: "Super Admin",
				emailVerified: true,
				createdAt: new Date(),
				updatedAt: new Date(),
			},
		});
		const superKey = await instance2.auth.api.createApiKey({
			body: {
				userId: superUserId,
				permissions: "owner",
			},
		});
		const superVerify = await instance2.auth.api.verifyApiKey({
			body: {
				key: superKey.key,
				permissions: { report: ["delete"] },
			},
		});
		expect(superVerify.valid).toBe(true);
	});

	it("should keep fixed scopes as default and not opt in when permissions are omitted", async () => {
		const { auth, signInWithTestUser } = await getTestInstance({
			plugins: [
				admin({
					ac,
					roles: {
						viewer: viewerRole,
						publisher: publisherRole,
					},
					defaultRole: "viewer",
				}),
				apiKey({
					rateLimit: { enabled: false },
				}),
			],
		});

		const { user } = await signInWithTestUser();

		// Omitting permissions does not opt into owner permissions
		const noPermsKey = await auth.api.createApiKey({
			body: {
				userId: user.id,
			},
		});
		expect(noPermsKey.permissions).toBeNull();

		const noPermsVerify = await auth.api.verifyApiKey({
			body: {
				key: noPermsKey.key,
				permissions: { report: ["read"] },
			},
		});
		expect(noPermsVerify.valid).toBe(false);

		// Fixed read-only key does not gain publish when owner becomes publisher
		const readOnlyKey = await auth.api.createApiKey({
			body: {
				userId: user.id,
				permissions: { report: ["read"] },
			},
		});

		const ctx = await auth.$context;
		await ctx.internalAdapter.updateUser(user.id, { role: "publisher" });

		const readOnlyPublish = await auth.api.verifyApiKey({
			body: {
				key: readOnlyKey.key,
				permissions: { report: ["publish"] },
			},
		});
		expect(readOnlyPublish.valid).toBe(false);

		const readOnlyRead = await auth.api.verifyApiKey({
			body: {
				key: readOnlyKey.key,
				permissions: { report: ["read"] },
			},
		});
		expect(readOnlyRead.valid).toBe(true);
	});

	it("should override defaultPermissions when permissions is explicitly 'owner'", async () => {
		const defaultPermsFn = vi.fn(() => ({ report: ["read"] }));
		const { auth, signInWithTestUser } = await getTestInstance({
			plugins: [
				admin({
					ac,
					roles: {
						viewer: viewerRole,
						publisher: publisherRole,
					},
					defaultRole: "publisher",
				}),
				apiKey({
					rateLimit: { enabled: false },
					permissions: {
						defaultPermissions: defaultPermsFn,
					},
				}),
			],
		});

		const { user } = await signInWithTestUser();

		const ownerKey = await auth.api.createApiKey({
			body: {
				userId: user.id,
				permissions: "owner",
			},
		});
		expect(ownerKey.permissions).toBe("owner");
		expect(defaultPermsFn).not.toHaveBeenCalled();

		const verifyPublish = await auth.api.verifyApiKey({
			body: {
				key: ownerKey.key,
				permissions: { report: ["publish"] },
			},
		});
		expect(verifyPublish.valid).toBe(true);
	});

	it("should still reject disabled and expired owner-permission keys and not consume quota on denied checks", async () => {
		const { auth, signInWithTestUser } = await getTestInstance({
			plugins: [
				admin({
					ac,
					roles: {
						viewer: viewerRole,
						publisher: publisherRole,
					},
					defaultRole: "viewer",
				}),
				apiKey({
					rateLimit: { enabled: false },
					keyExpiration: { minExpiresIn: 0 },
				}),
			],
		});

		const { user } = await signInWithTestUser();

		// Denied permission check must not consume remaining quota
		const quotaKey = await auth.api.createApiKey({
			body: {
				userId: user.id,
				permissions: "owner",
				remaining: 2,
			},
		});

		const denied = await auth.api.verifyApiKey({
			body: {
				key: quotaKey.key,
				permissions: { report: ["publish"] },
			},
		});
		expect(denied.valid).toBe(false);

		const allowed = await auth.api.verifyApiKey({
			body: {
				key: quotaKey.key,
				permissions: { report: ["read"] },
			},
		});
		expect(allowed.valid).toBe(true);
		expect(allowed.key?.remaining).toBe(1);

		// Disabled key must be rejected
		await auth.api.updateApiKey({
			body: {
				keyId: quotaKey.id,
				userId: user.id,
				enabled: false,
			},
		});
		const disabledRes = await auth.api.verifyApiKey({
			body: {
				key: quotaKey.key,
				permissions: { report: ["read"] },
			},
		});
		expect(disabledRes.valid).toBe(false);
		expect(disabledRes.error?.code).toBe("KEY_DISABLED");

		// Expired key must be rejected
		const expiringKey = await auth.api.createApiKey({
			body: {
				userId: user.id,
				permissions: "owner",
				expiresIn: 1,
			},
		});
		const ctx = await auth.$context;
		await ctx.adapter.update({
			model: "apikey",
			where: [{ field: "id", value: expiringKey.id }],
			update: { expiresAt: new Date(Date.now() - 10_000) },
		});

		const expiredRes = await auth.api.verifyApiKey({
			body: {
				key: expiringKey.key,
				permissions: { report: ["read"] },
			},
		});
		expect(expiredRes.valid).toBe(false);
		expect(expiredRes.error?.code).toBe("KEY_EXPIRED");
	});

	it("should reject client requests trying to set permissions to 'owner'", async () => {
		const { auth, signInWithTestUser } = await getTestInstance({
			plugins: [
				admin({
					ac,
					roles: { viewer: viewerRole },
					defaultRole: "viewer",
				}),
				apiKey({
					rateLimit: { enabled: false },
				}),
			],
		});

		const { user, headers } = await signInWithTestUser();

		await expect(
			auth.api.createApiKey({
				headers,
				body: {
					name: "Client attempt",
					permissions: "owner",
				},
			}),
		).rejects.toThrow("can only be set from the server");

		const fixedKey = await auth.api.createApiKey({
			body: {
				userId: user.id,
				permissions: { report: ["read"] },
			},
		});

		await expect(
			auth.api.updateApiKey({
				headers,
				body: {
					keyId: fixedKey.id,
					permissions: "owner",
				},
			}),
		).rejects.toThrow("can only be set from the server");
	});

	it("should reject permissions: 'owner' for organization-owned keys", async () => {
		const { auth, signInWithTestUser } = await getTestInstance({
			plugins: [
				admin({
					ac,
					roles: { viewer: viewerRole },
					defaultRole: "viewer",
				}),
				organization(),
				apiKey({
					configId: "org-keys",
					references: "organization",
					rateLimit: { enabled: false },
				}),
			],
		});

		const { user, headers } = await signInWithTestUser();
		const org = await auth.api.createOrganization({
			headers,
			body: {
				name: "Acme",
				slug: "acme-owner-perms",
			},
		});

		await expect(
			auth.api.createApiKey({
				body: {
					configId: "org-keys",
					organizationId: org!.id,
					userId: user.id,
					permissions: "owner",
				},
			}),
		).rejects.toThrow(
			"Owner permissions are only supported for user-owned API keys.",
		);

		const orgKey = await auth.api.createApiKey({
			body: {
				configId: "org-keys",
				organizationId: org!.id,
				userId: user.id,
				permissions: { report: ["read"] },
			},
		});

		await expect(
			auth.api.updateApiKey({
				body: {
					configId: "org-keys",
					keyId: orgKey.id,
					userId: user.id,
					permissions: "owner",
				},
			}),
		).rejects.toThrow(
			"Owner permissions are only supported for user-owned API keys.",
		);
	});

	it("should reject permissions: 'owner' when neither admin plugin nor resolveOwnerPermissions is configured", async () => {
		const { auth, signInWithTestUser } = await getTestInstance({
			plugins: [
				apiKey({
					rateLimit: { enabled: false },
				}),
			],
		});

		const { user } = await signInWithTestUser();

		await expect(
			auth.api.createApiKey({
				body: {
					userId: user.id,
					permissions: "owner",
				},
			}),
		).rejects.toThrow(
			"Owner permissions require the admin plugin or a custom resolveOwnerPermissions handler.",
		);
	});

	it("should reject banned or deleted owners during verifyApiKey", async () => {
		const { auth, signInWithTestUser } = await getTestInstance({
			plugins: [
				admin({
					ac,
					roles: {
						viewer: viewerRole,
						publisher: publisherRole,
					},
					defaultRole: "publisher",
				}),
				apiKey({
					rateLimit: { enabled: false },
				}),
			],
		});

		const { user } = await signInWithTestUser();

		const created = await auth.api.createApiKey({
			body: {
				userId: user.id,
				permissions: "owner",
			},
		});

		const ctx = await auth.$context;

		// Permanently banned user
		await ctx.internalAdapter.updateUser(user.id, {
			banned: true,
			banExpires: null,
		});
		const bannedRes = await auth.api.verifyApiKey({
			body: {
				key: created.key,
				permissions: { report: ["publish"] },
			},
		});
		expect(bannedRes.valid).toBe(false);
		expect(bannedRes.error?.code).toBe("USER_BANNED");

		// Future banExpires -> still banned
		await ctx.internalAdapter.updateUser(user.id, {
			banned: true,
			banExpires: new Date(Date.now() + 60_000),
		});
		const futureBanRes = await auth.api.verifyApiKey({
			body: {
				key: created.key,
				permissions: { report: ["publish"] },
			},
		});
		expect(futureBanRes.valid).toBe(false);
		expect(futureBanRes.error?.code).toBe("USER_BANNED");

		// Expired ban -> allowed again
		await ctx.internalAdapter.updateUser(user.id, {
			banned: true,
			banExpires: new Date(Date.now() - 60_000),
		});
		const expiredBanRes = await auth.api.verifyApiKey({
			body: {
				key: created.key,
				permissions: { report: ["publish"] },
			},
		});
		expect(expiredBanRes.valid).toBe(true);

		// Deleted owner -> rejected
		await ctx.internalAdapter.deleteUser(user.id);
		const deletedRes = await auth.api.verifyApiKey({
			body: {
				key: created.key,
				permissions: { report: ["publish"] },
			},
		});
		expect(deletedRes.valid).toBe(false);
		expect(deletedRes.error?.code).toBe("INVALID_USER_ID_FROM_API_KEY");
	});

	it("should allow server-side updateApiKey to switch between fixed scopes and 'owner'", async () => {
		const { auth, signInWithTestUser } = await getTestInstance({
			plugins: [
				admin({
					ac,
					roles: {
						viewer: viewerRole,
						publisher: publisherRole,
					},
					defaultRole: "publisher",
				}),
				apiKey({
					rateLimit: { enabled: false },
				}),
			],
		});

		const { user } = await signInWithTestUser();

		const created = await auth.api.createApiKey({
			body: {
				userId: user.id,
				permissions: { report: ["read"] },
			},
		});

		// Initially fixed read-only
		const beforeSwitch = await auth.api.verifyApiKey({
			body: {
				key: created.key,
				permissions: { report: ["publish"] },
			},
		});
		expect(beforeSwitch.valid).toBe(false);

		// Switch to "owner"
		const updatedToOwner = await auth.api.updateApiKey({
			body: {
				keyId: created.id,
				userId: user.id,
				permissions: "owner",
			},
		});
		expect(updatedToOwner.permissions).toBe("owner");

		const afterSwitchToOwner = await auth.api.verifyApiKey({
			body: {
				key: created.key,
				permissions: { report: ["publish"] },
			},
		});
		expect(afterSwitchToOwner.valid).toBe(true);

		// Switch back to fixed scopes
		const updatedToFixed = await auth.api.updateApiKey({
			body: {
				keyId: created.id,
				userId: user.id,
				permissions: { report: ["read"] },
			},
		});
		expect(updatedToFixed.permissions).toEqual({ report: ["read"] });

		const afterSwitchToFixed = await auth.api.verifyApiKey({
			body: {
				key: created.key,
				permissions: { report: ["publish"] },
			},
		});
		expect(afterSwitchToFixed.valid).toBe(false);
	});

	it("should support custom resolveOwnerPermissions returning statements or boolean without admin plugin", async () => {
		let currentGrants: Record<string, string[]> | null = { report: ["read"] };

		const { auth, signInWithTestUser } = await getTestInstance({
			plugins: [
				apiKey({
					rateLimit: { enabled: false },
					permissions: {
						resolveOwnerPermissions: async () => currentGrants,
					},
				}),
			],
		});

		const { user } = await signInWithTestUser();

		const created = await auth.api.createApiKey({
			body: {
				userId: user.id,
				permissions: "owner",
			},
		});

		expect(
			(
				await auth.api.verifyApiKey({
					body: { key: created.key, permissions: { report: ["publish"] } },
				})
			).valid,
		).toBe(false);

		currentGrants = { report: ["read", "publish"] };
		expect(
			(
				await auth.api.verifyApiKey({
					body: { key: created.key, permissions: { report: ["publish"] } },
				})
			).valid,
		).toBe(true);

		currentGrants = null;
		expect(
			(
				await auth.api.verifyApiKey({
					body: { key: created.key, permissions: { report: ["read"] } },
				})
			).valid,
		).toBe(false);

		// Boolean resolver
		let allowPublish = false;
		const instance2 = await getTestInstance({
			plugins: [
				apiKey({
					rateLimit: { enabled: false },
					permissions: {
						resolveOwnerPermissions: ({ permissions }) => {
							if (permissions.report?.includes("publish")) {
								return allowPublish;
							}
							return true;
						},
					},
				}),
			],
		});

		const { user: user2 } = await instance2.signInWithTestUser();

		const key2 = await instance2.auth.api.createApiKey({
			body: {
				userId: user2.id,
				permissions: "owner",
			},
		});

		expect(
			(
				await instance2.auth.api.verifyApiKey({
					body: { key: key2.key, permissions: { report: ["publish"] } },
				})
			).valid,
		).toBe(false);

		allowPublish = true;
		expect(
			(
				await instance2.auth.api.verifyApiKey({
					body: { key: key2.key, permissions: { report: ["publish"] } },
				})
			).valid,
		).toBe(true);
	});

	it("should work with secondary storage", async () => {
		const store = new Map<string, string>();
		const { auth, signInWithTestUser } = await getTestInstance({
			plugins: [
				admin({
					ac,
					roles: {
						viewer: viewerRole,
						publisher: publisherRole,
					},
					defaultRole: "viewer",
				}),
				apiKey({
					storage: "secondary-storage",
					rateLimit: { enabled: false },
					customStorage: {
						get: async (key) => store.get(key) ?? null,
						set: async (key, value) => {
							store.set(key, value);
						},
						delete: async (key) => {
							store.delete(key);
						},
						getAndDelete: async (key) => {
							const value = store.get(key) ?? null;
							store.delete(key);
							return value;
						},
						increment: async (key) => {
							const next = Number(store.get(key) ?? "0") + 1;
							store.set(key, String(next));
							return next;
						},
					},
				}),
			],
		});

		const { user } = await signInWithTestUser();

		const created = await auth.api.createApiKey({
			body: {
				userId: user.id,
				permissions: "owner",
			},
		});

		expect(
			(
				await auth.api.verifyApiKey({
					body: { key: created.key, permissions: { report: ["publish"] } },
				})
			).valid,
		).toBe(false);

		const ctx = await auth.$context;
		await ctx.internalAdapter.updateUser(user.id, { role: "publisher" });

		expect(
			(
				await auth.api.verifyApiKey({
					body: { key: created.key, permissions: { report: ["publish"] } },
				})
			).valid,
		).toBe(true);
	});

	it("should reject a banned or deleted owner when verifyApiKey omits permissions, without spending quota", async () => {
		const { auth, signInWithTestUser } = await getTestInstance({
			plugins: [
				admin({
					ac,
					roles: {
						viewer: viewerRole,
						publisher: publisherRole,
					},
					defaultRole: "publisher",
				}),
				apiKey({
					rateLimit: { enabled: false },
				}),
			],
		});

		const { user } = await signInWithTestUser();
		const created = await auth.api.createApiKey({
			body: {
				userId: user.id,
				permissions: "owner",
				remaining: 2,
			},
		});

		const ctx = await auth.$context;
		await ctx.internalAdapter.updateUser(user.id, {
			banned: true,
			banExpires: null,
		});

		const banned = await auth.api.verifyApiKey({
			body: { key: created.key },
		});
		expect(banned.valid).toBe(false);
		expect(banned.error?.code).toBe("USER_BANNED");

		await ctx.internalAdapter.updateUser(user.id, {
			banned: false,
			banExpires: null,
		});

		const restored = await auth.api.verifyApiKey({
			body: { key: created.key },
		});
		expect(restored.valid).toBe(true);
		expect(restored.key?.remaining).toBe(1);

		await ctx.internalAdapter.deleteUser(user.id);
		const deleted = await auth.api.verifyApiKey({
			body: { key: created.key },
		});
		expect(deleted.valid).toBe(false);
		expect(deleted.error?.code).toBe("INVALID_USER_ID_FROM_API_KEY");
	});

	it("should not mock a session for an owner-permission key whose owner is banned or deleted", async () => {
		const { auth, signInWithTestUser } = await getTestInstance({
			plugins: [
				admin({
					ac,
					roles: {
						viewer: viewerRole,
						publisher: publisherRole,
					},
					defaultRole: "publisher",
				}),
				apiKey({
					enableSessionForAPIKeys: true,
					rateLimit: { enabled: false },
				}),
			],
		});

		const { user } = await signInWithTestUser();
		const created = await auth.api.createApiKey({
			body: {
				userId: user.id,
				permissions: "owner",
			},
		});
		const keyHeaders = new Headers({ "x-api-key": created.key });

		const active = await auth.api.getSession({ headers: keyHeaders });
		expect(active?.user.id).toBe(user.id);

		const ctx = await auth.$context;
		await ctx.internalAdapter.updateUser(user.id, {
			banned: true,
			banExpires: null,
		});

		await expect(auth.api.getSession({ headers: keyHeaders })).rejects.toThrow(
			"User is banned",
		);

		await ctx.internalAdapter.updateUser(user.id, {
			banned: false,
			banExpires: null,
		});
		await ctx.internalAdapter.deleteUser(user.id);

		await expect(
			auth.api.getSession({ headers: keyHeaders }),
		).rejects.toThrow();
	});

	it("should clear stored permissions when updateApiKey receives permissions: null", async () => {
		const { auth, signInWithTestUser } = await getTestInstance({
			plugins: [
				admin({
					ac,
					roles: { viewer: viewerRole },
					defaultRole: "viewer",
				}),
				apiKey({
					rateLimit: { enabled: false },
				}),
			],
		});

		const { user } = await signInWithTestUser();
		const created = await auth.api.createApiKey({
			body: {
				userId: user.id,
				permissions: "owner",
			},
		});
		expect(created.permissions).toBe("owner");

		const cleared = await auth.api.updateApiKey({
			body: {
				keyId: created.id,
				userId: user.id,
				permissions: null,
			},
		});
		expect(cleared.permissions).toBeNull();
	});

	it("should read the owner once when verifyApiKey checks permissions on an owner-permission key", async () => {
		const { auth, signInWithTestUser } = await getTestInstance({
			plugins: [
				admin({
					ac,
					roles: {
						viewer: viewerRole,
						publisher: publisherRole,
					},
					defaultRole: "publisher",
				}),
				apiKey({
					rateLimit: { enabled: false },
				}),
			],
		});

		const { user } = await signInWithTestUser();
		const created = await auth.api.createApiKey({
			body: {
				userId: user.id,
				permissions: "owner",
			},
		});

		const ctx = await auth.$context;
		const findUserSpy = vi.spyOn(ctx.internalAdapter, "findUserById");

		const allowed = await auth.api.verifyApiKey({
			body: {
				key: created.key,
				permissions: { report: ["publish"] },
			},
		});
		expect(allowed.valid).toBe(true);
		expect(
			findUserSpy.mock.calls.filter(([userId]) => userId === user.id),
		).toHaveLength(1);

		findUserSpy.mockClear();
		const denied = await auth.api.verifyApiKey({
			body: {
				key: created.key,
				permissions: { report: ["delete"] },
			},
		});
		expect(denied.valid).toBe(false);
		expect(
			findUserSpy.mock.calls.filter(([userId]) => userId === user.id),
		).toHaveLength(1);

		findUserSpy.mockRestore();
	});
});
