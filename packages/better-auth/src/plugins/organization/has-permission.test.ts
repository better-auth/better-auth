import type { GenericEndpointContext } from "@better-auth/core";
import { runWithRequestState } from "@better-auth/core/context";
import { getTestInstance } from "better-auth/test";
import { describe, expect, it, vi } from "vitest";
import { createAccessControl } from "../access";
import { adminAc, defaultStatements, memberAc, ownerAc } from "./access";
import { clientSideHasPermission, organizationClient } from "./client";
import { ORGANIZATION_ERROR_CODES } from "./error-codes";
import { hasPermission } from "./has-permission";
import { organization } from "./organization";
import { hasPermissionFn } from "./permission";
import type { OrganizationRole } from "./schema";
import type { OrganizationOptions } from "./types";

/**
 * The `useMemoryCache` role cache used to be a process-global `Map` keyed by
 * organization id that was written on every call and never evicted, so it
 * grew without bound and served stale roles across requests.
 */
describe("hasPermission role cache", () => {
	const ac = createAccessControl({
		project: ["create", "read", "update", "delete"],
		...defaultStatements,
	});
	const roles = {
		owner: ac.newRole({
			project: ["create", "read", "update", "delete"],
			...ownerAc.statements,
		}),
		admin: ac.newRole({
			project: ["create", "read"],
			...adminAc.statements,
		}),
		member: ac.newRole({
			project: ["read"],
			...memberAc.statements,
		}),
	};
	const options = {
		ac,
		roles,
		dynamicAccessControl: { enabled: true },
	} satisfies OrganizationOptions;

	async function setup() {
		const { auth, signInWithTestUser } = await getTestInstance({
			plugins: [organization(options)],
		});
		const context = await auth.$context;
		const ctx = { context } as unknown as GenericEndpointContext;
		const { headers } = await signInWithTestUser();

		async function createOrgWithRole(permission: Record<string, string[]>) {
			const slug = crypto.randomUUID();
			const org = await auth.api.createOrganization({
				body: {
					name: slug,
					slug,
				},
				headers,
			});
			if (!org) throw new Error("Organization not created");
			const organizationId = org.id;
			const role = await context.adapter.create<
				Omit<OrganizationRole, "permission"> & { permission: string }
			>({
				model: "organizationRole",
				data: {
					organizationId,
					role: "editor",
					permission: JSON.stringify(permission),
					createdAt: new Date(),
				},
			});
			return { organizationId, roleId: role.id };
		}

		const check = (
			organizationId: string,
			action: "read" | "update",
			useMemoryCache: boolean,
		) =>
			hasPermission(
				{
					organizationId,
					role: "editor",
					permissions: { project: [action] },
					options,
					useMemoryCache,
				},
				ctx,
			);

		return {
			context,
			ctx,
			createOrgWithRole,
			check,
		};
	}

	it("loads dynamic roles on the first cached call within a request", async () => {
		const { createOrgWithRole, check } = await setup();
		const { organizationId } = await createOrgWithRole({
			project: ["update"],
		});

		await runWithRequestState(new WeakMap(), async () => {
			expect(await check(organizationId, "update", true)).toBe(true);
		});
	});

	it("reuses resolved roles within the same request", async () => {
		const { context, createOrgWithRole, check } = await setup();
		const { organizationId, roleId } = await createOrgWithRole({
			project: ["read", "update"],
		});

		await runWithRequestState(new WeakMap(), async () => {
			expect(await check(organizationId, "update", true)).toBe(true);

			await context.adapter.update({
				model: "organizationRole",
				where: [{ field: "id", value: roleId }],
				update: {
					permission: JSON.stringify({
						project: ["read"],
					}),
				},
			});

			expect(await check(organizationId, "update", true)).toBe(true);
			expect(await check(organizationId, "read", true)).toBe(true);
		});
	});

	it("isolates adapters even when auth instances share the same options", async () => {
		const { createOrgWithRole, check } = await setup();
		const { organizationId } = await createOrgWithRole({ project: ["update"] });
		const other = await getTestInstance({
			advanced: {
				database: {
					generateId: ({ model }) =>
						model === "organization" ? organizationId : crypto.randomUUID(),
				},
			},
			plugins: [organization(options)],
		});
		const { headers: otherHeaders } = await other.signInWithTestUser();
		await other.auth.api.createOrganization({
			body: {
				name: "Other",
				slug: "other",
			},
			headers: otherHeaders,
		});
		const otherContext = await other.auth.$context;
		await otherContext.adapter.create({
			model: "organizationRole",
			data: {
				organizationId,
				role: "editor",
				permission: JSON.stringify({
					project: ["read"],
				}),
				createdAt: new Date(),
			},
		});
		const otherCtx = {
			context: otherContext,
		} as unknown as GenericEndpointContext;
		await runWithRequestState(new WeakMap(), async () => {
			expect(await check(organizationId, "update", true)).toBe(true);
			expect(
				await hasPermission(
					{
						organizationId,
						role: "editor",
						permissions: { project: ["update"] },
						options,
						useMemoryCache: true,
					},
					otherCtx,
				),
			).toBe(false);
			expect(await check(organizationId, "update", true)).toBe(true);
		});
	});

	it("isolates organization options that use the same adapter", async () => {
		const { ctx, createOrgWithRole } = await setup();
		const { organizationId } = await createOrgWithRole({ project: ["read"] });
		const otherOptions = {
			...options,
			roles: {
				...roles,
				admin: ac.newRole({
					...adminAc.statements,
					project: ["update"],
				}),
			},
		};
		await runWithRequestState(new WeakMap(), async () => {
			const input = {
				organizationId,
				role: "admin",
				permissions: { project: ["update"] },
				options,
				useMemoryCache: true,
			};
			expect(await hasPermission(input, ctx)).toBe(false);
			expect(
				await hasPermission(
					{
						...input,
						options: otherOptions,
					},
					ctx,
				),
			).toBe(true);
			expect(await hasPermission(input, ctx)).toBe(false);
		});
	});

	it("does not serve roles cached by a previous request", async () => {
		const { context, createOrgWithRole, check } = await setup();
		const { organizationId, roleId } = await createOrgWithRole({
			project: ["update"],
		});

		await runWithRequestState(new WeakMap(), async () => {
			expect(await check(organizationId, "update", true)).toBe(true);
		});

		await context.adapter.update({
			model: "organizationRole",
			where: [{ field: "id", value: roleId }],
			update: {
				permission: JSON.stringify({
					project: ["read"],
				}),
			},
		});

		await runWithRequestState(new WeakMap(), async () => {
			expect(await check(organizationId, "update", true)).toBe(false);
			expect(await check(organizationId, "read", true)).toBe(true);
		});
	});

	it("does not retain roles when called outside of a request context", async () => {
		const { context, createOrgWithRole, check } = await setup();
		const { organizationId, roleId } = await createOrgWithRole({
			project: ["update"],
		});

		expect(await check(organizationId, "update", true)).toBe(true);

		await context.adapter.update({
			model: "organizationRole",
			where: [{ field: "id", value: roleId }],
			update: {
				permission: JSON.stringify({
					project: ["read"],
				}),
			},
		});

		expect(await check(organizationId, "update", true)).toBe(false);
	});
});

describe("hasPermission canonicalization and bounds", () => {
	const ac = createAccessControl({
		project: ["create", "read", "update", "delete"],
		...defaultStatements,
	});
	const roles = {
		owner: ac.newRole({
			project: ["create", "read", "update", "delete"],
			...ownerAc.statements,
		}),
		admin: ac.newRole({
			project: ["create", "read"],
			...adminAc.statements,
		}),
		member: ac.newRole({
			project: ["read"],
			...memberAc.statements,
		}),
	};
	const options = {
		ac,
		roles,
		dynamicAccessControl: { enabled: true },
	} satisfies OrganizationOptions;

	it("deduplicates member roles and requested actions once before calling authorize", () => {
		const memberRole = ac.newRole({ project: ["read"] });
		const authorizeSpy = vi.spyOn(memberRole, "authorize");
		const customRoles = {
			...roles,
			member: memberRole,
		};

		const allowed = hasPermissionFn(
			{
				role: "member, member , member",
				permissions: {
					project: ["read", "read", "read"],
				},
				options: {
					...options,
					roles: customRoles,
				},
			},
			customRoles,
		);

		expect(allowed).toBe(true);
		expect(authorizeSpy).toHaveBeenCalledTimes(1);
		expect(authorizeSpy).toHaveBeenCalledWith(
			expect.objectContaining({
				project: ["read"],
			}),
		);
	});

	it("rejects 65 genuinely unknown roles even with creator bypass, and rejects static-only overflow before DB queries", async () => {
		const { auth } = await getTestInstance({
			plugins: [organization(options)],
		});
		const context = await auth.$context;
		const ctx = { context } as unknown as GenericEndpointContext;
		const findManySpy = vi.spyOn(context.adapter, "findMany");

		const tooManyUnknownRoles = [
			"owner",
			...Array.from({ length: 65 }, (_, index) => `role-${index}`),
		].join(",");

		await expect(
			hasPermission(
				{
					organizationId: "org-1",
					role: tooManyUnknownRoles,
					permissions: { project: ["read"] },
					options: {
						...options,
						dynamicAccessControl: { enabled: false },
					},
					allowCreatorAllPermissions: true,
				},
				ctx,
			),
		).rejects.toMatchObject({
			status: "BAD_REQUEST",
			body: {
				code: ORGANIZATION_ERROR_CODES.TOO_MANY_MEMBER_ROLES.code,
			},
		});
		expect(findManySpy).not.toHaveBeenCalled();

		await expect(
			hasPermission(
				{
					organizationId: "org-1",
					role: tooManyUnknownRoles,
					permissions: { project: ["read"] },
					options,
					allowCreatorAllPermissions: true,
				},
				ctx,
			),
		).rejects.toMatchObject({
			status: "BAD_REQUEST",
			body: {
				code: ORGANIZATION_ERROR_CODES.TOO_MANY_MEMBER_ROLES.code,
			},
		});
		expect(findManySpy).toHaveBeenCalledTimes(1);
	});

	it("rejects oversized permission requests before dynamic role DB queries", async () => {
		const { auth } = await getTestInstance({
			plugins: [organization(options)],
		});
		const context = await auth.$context;
		const ctx = { context } as unknown as GenericEndpointContext;
		const findManySpy = vi.spyOn(context.adapter, "findMany");

		const tooManyActions = Array.from(
			{ length: 257 },
			(_, index) => `action-${index}`,
		);
		await expect(
			hasPermission(
				{
					organizationId: "org-1",
					role: "member",
					permissions: { project: tooManyActions },
					options,
				},
				ctx,
			),
		).rejects.toMatchObject({
			status: "BAD_REQUEST",
			body: {
				code: ORGANIZATION_ERROR_CODES.PERMISSION_CHECK_LIMIT_EXCEEDED.code,
			},
		});

		const tooManyResources = Object.fromEntries(
			Array.from({ length: 65 }, (_, index) => [`resource-${index}`, ["read"]]),
		);
		await expect(
			hasPermission(
				{
					organizationId: "org-1",
					role: "member",
					permissions: tooManyResources,
					options,
				},
				ctx,
			),
		).rejects.toMatchObject({
			status: "BAD_REQUEST",
			body: {
				code: ORGANIZATION_ERROR_CODES.PERMISSION_CHECK_LIMIT_EXCEEDED.code,
			},
		});
		expect(findManySpy).not.toHaveBeenCalled();
	});

	it("fails closed in sync and client-side permission helpers on overflow", () => {
		const tooManyRoles = Array.from(
			{ length: 65 },
			(_, index) => `role-${index}`,
		).join(",");
		const tooManyActions = Array.from(
			{ length: 257 },
			(_, index) => `action-${index}`,
		);

		expect(
			clientSideHasPermission({
				role: tooManyRoles,
				permissions: { project: ["read"] },
				options,
			}),
		).toBe(false);
		expect(
			clientSideHasPermission({
				role: "owner",
				permissions: { project: tooManyActions },
				options,
			}),
		).toBe(false);
		expect(
			clientSideHasPermission({
				role: "toString",
				permissions: { project: ["read"] },
				options,
			}),
		).toBe(false);
	});

	it("enforces bounds on /organization/has-permission before member lookup and supports legacy permission key", async () => {
		const { auth, client, signInWithTestUser } = await getTestInstance(
			{
				plugins: [organization(options)],
			},
			{
				clientOptions: {
					plugins: [organizationClient({ ac, roles })],
				},
			},
		);
		const { headers } = await signInWithTestUser();
		const org = await auth.api.createOrganization({
			body: { name: "Bounds Org", slug: "bounds-org" },
			headers,
		});
		const context = await auth.$context;
		const findOneSpy = vi.spyOn(context.adapter, "findOne");

		const tooManyActions = Array.from(
			{ length: 257 },
			(_, index) => `action-${index}`,
		);
		const overflowRes = await client.organization.hasPermission({
			organizationId: org!.id,
			permissions: { project: tooManyActions as never },
			fetchOptions: { headers },
		});
		expect(overflowRes.error?.status).toBe(400);
		expect(overflowRes.error?.code).toBe(
			ORGANIZATION_ERROR_CODES.PERMISSION_CHECK_LIMIT_EXCEEDED.code,
		);
		expect(
			findOneSpy.mock.calls.some(
				([query]) => (query as { model?: string })?.model === "member",
			),
		).toBe(false);

		const legacyRes = await client.$fetch<{
			error: string | null;
			success: boolean;
		}>("/organization/has-permission", {
			method: "POST",
			headers,
			body: {
				organizationId: org!.id,
				permission: { project: ["read", "read"] },
			},
		});
		expect(legacyRes.error).toBeNull();
		expect(legacyRes.data).toEqual({ error: null, success: true });

		const protoRes = await client.$fetch<{
			error: string | null;
			success: boolean;
		}>("/organization/has-permission", {
			method: "POST",
			headers,
			body: {
				organizationId: org!.id,
				permissions: { toString: ["read"] },
			},
		});
		expect(protoRes.error).toBeNull();
		expect(protoRes.data).toEqual({ error: null, success: false });
	});
});

/**
 * @see https://www.better-auth.com/docs/plugins/organization#access-control-usage
 */
describe("members with more than 64 roles", () => {
	const customStatements = {
		...defaultStatements,
		document: ["view", "edit", "publish", "delete"],
	} as const;
	const ac = createAccessControl(customStatements);

	const baseRoles = {
		owner: ac.newRole(customStatements),
		admin: ac.newRole({
			...adminAc.statements,
			document: ["view", "edit"],
		}),
		member: ac.newRole({
			...memberAc.statements,
			document: ["view"],
		}),
	};
	const configuredRoles: Record<string, ReturnType<typeof ac.newRole>> = {
		...baseRoles,
	};
	for (let i = 1; i <= 130; i++) {
		if (i === 1) {
			configuredRoles[`custom-${i}`] = ac.newRole({ document: ["view"] });
		} else if (i === 65) {
			configuredRoles[`custom-${i}`] = ac.newRole({
				document: ["edit"],
				organization: ["update"],
			});
		} else if (i === 130) {
			configuredRoles[`custom-${i}`] = ac.newRole({ document: ["publish"] });
		} else {
			configuredRoles[`custom-${i}`] = ac.newRole({ document: [] });
		}
	}

	const staticOptions = {
		ac,
		roles: configuredRoles,
	} satisfies OrganizationOptions;

	async function setupStaticInstance(optionsOverride?: {
		roles?: Record<string, ReturnType<typeof ac.newRole>>;
		dynamicAccessControl?: { enabled: boolean };
	}) {
		const roles = optionsOverride?.roles ?? configuredRoles;
		const dynamicAccessControl = optionsOverride?.dynamicAccessControl;
		const instance = await getTestInstance(
			{
				plugins: [
					organization({
						ac,
						roles,
						...(dynamicAccessControl ? { dynamicAccessControl } : {}),
					}),
				],
			},
			{
				clientOptions: {
					plugins: [
						organizationClient({
							ac,
							roles,
							...(dynamicAccessControl ? { dynamicAccessControl } : {}),
						}),
					],
				},
			},
		);
		const { headers: ownerHeaders } = await instance.signInWithTestUser();
		const org = await instance.auth.api.createOrganization({
			body: { name: "Large Role Org", slug: `org-${crypto.randomUUID()}` },
			headers: ownerHeaders,
		});
		if (!org) throw new Error("Organization not created");

		async function createMemberWithRoles(email: string, role: string[]) {
			const { user } = await instance.auth.api.signUpEmail({
				body: { email, password: "password123", name: email },
			});
			await instance.auth.api.addMember({
				body: {
					organizationId: org!.id,
					userId: user.id,
					role: role as never,
				},
			});
			const { headers } = await instance.signInWithUser(email, "password123");
			await instance.auth.api.setActiveOrganization({
				body: { organizationId: org!.id },
				headers,
			});
			return headers;
		}

		return { ...instance, org, createMemberWithRoles };
	}

	it("checks every configured role without combining grants across roles", async () => {
		const { client, org, createMemberWithRoles } = await setupStaticInstance();

		for (const count of [64, 65, 130]) {
			const headers = await createMemberWithRoles(
				`member-${count}@example.com`,
				Array.from({ length: count }, (_, i) => `custom-${i + 1}`),
			);

			for (const [actions, expected] of [
				[["view"], true],
				[["edit"], count >= 65],
				[["publish"], count >= 130],
				[["delete"], false],
				[["view", "edit"], false],
			] as const) {
				const result = await client.organization.hasPermission({
					organizationId: org.id,
					permissions: { document: [...actions] },
					fetchOptions: { headers },
				});
				expect(result.error).toBeNull();
				expect(result.data?.success).toBe(expected);
			}
		}
	});

	it("honors organization grants and the creator role past position 64", async () => {
		const { auth, org, createMemberWithRoles } = await setupStaticInstance();
		const updaterHeaders = await createMemberWithRoles(
			"late-updater@example.com",
			Array.from({ length: 65 }, (_, i) => `custom-${i + 1}`),
		);

		const updatedOrg = await auth.api.updateOrganization({
			headers: updaterHeaders,
			body: {
				organizationId: org.id,
				data: { name: "Updated Name" },
			},
		});
		expect(updatedOrg?.name).toBe("Updated Name");

		await expect(
			auth.api.createInvitation({
				headers: updaterHeaders,
				body: {
					organizationId: org.id,
					email: "invitee@example.com",
					role: "member",
				},
			}),
		).rejects.toMatchObject({
			status: "FORBIDDEN",
		});

		const lateOwnerHeaders = await createMemberWithRoles(
			"late-owner@example.com",
			[...Array.from({ length: 64 }, (_, i) => `custom-${i + 1}`), "owner"],
		);
		const createdInvite = await auth.api.createInvitation({
			headers: lateOwnerHeaders,
			body: {
				organizationId: org.id,
				email: "invitee@example.com",
				role: "member",
			},
		});
		expect(createdInvite.email).toBe("invitee@example.com");
	});

	it("checks configured roles past position 64 in synchronous helpers", () => {
		const role65 = Array.from({ length: 65 }, (_, i) => `custom-${i + 1}`).join(
			",",
		);
		const role130 = Array.from(
			{ length: 130 },
			(_, i) => `custom-${i + 1}`,
		).join(",");

		expect(
			hasPermissionFn(
				{
					role: role65,
					permissions: { document: ["edit"] },
					options: staticOptions,
				},
				configuredRoles,
			),
		).toBe(true);
		expect(
			clientSideHasPermission({
				role: role130,
				permissions: { document: ["publish"] },
				options: staticOptions,
			}),
		).toBe(true);
		expect(
			clientSideHasPermission({
				role: role130,
				permissions: { document: ["view", "edit"] },
				options: staticOptions,
			}),
		).toBe(false);
		expect(
			clientSideHasPermission({
				role: role130,
				permissions: { document: ["delete"] },
				options: staticOptions,
			}),
		).toBe(false);
	});

	it("limits the total work for large checks before loading dynamic roles", async () => {
		const { auth, client, org, createMemberWithRoles } =
			await setupStaticInstance({
				dynamicAccessControl: { enabled: true },
			});
		const context = await auth.$context;
		const ctx = { context } as unknown as GenericEndpointContext;
		const findManySpy = vi.spyOn(context.adapter, "findMany");

		const maxActionsPerCheck = Array.from(
			{ length: 256 },
			(_, i) => `act-${i}`,
		);
		const maxCheckPermissions: Record<string, string[]> = {
			"res-0": maxActionsPerCheck,
		};
		for (let i = 1; i < 64; i++) {
			maxCheckPermissions[`res-${i}`] = [];
		}

		const headers64 = await createMemberWithRoles(
			"budget-64@example.com",
			Array.from({ length: 64 }, (_, i) => `custom-${i + 1}`),
		);
		const withinBudgetRes = await client.organization.hasPermission({
			organizationId: org.id,
			permissions: maxCheckPermissions as never,
			fetchOptions: { headers: headers64 },
		});
		expect(withinBudgetRes.error).toBeNull();
		expect(withinBudgetRes.data?.success).toBe(false);

		const headers65 = await createMemberWithRoles(
			"budget-65@example.com",
			Array.from({ length: 65 }, (_, i) => `custom-${i + 1}`),
		);
		findManySpy.mockClear();
		const overBudgetRes = await client.organization.hasPermission({
			organizationId: org.id,
			permissions: maxCheckPermissions as never,
			fetchOptions: { headers: headers65 },
		});
		expect(overBudgetRes.error?.status).toBe(400);
		expect(overBudgetRes.error?.code).toBe(
			ORGANIZATION_ERROR_CODES.PERMISSION_CHECK_LIMIT_EXCEEDED.code,
		);
		expect(
			findManySpy.mock.calls.some(
				([query]) =>
					(query as { model?: string })?.model === "organizationRole",
			),
		).toBe(false);

		expect(
			clientSideHasPermission({
				role: Array.from({ length: 65 }, (_, i) => `custom-${i + 1}`).join(","),
				permissions: {
					document: ["view"],
					...Object.fromEntries(
						Array.from({ length: 63 }, (_, i) => [`res-${i}`, []]),
					),
					"res-63": Array.from({ length: 255 }, (_, i) => `act-${i}`),
				},
				options: staticOptions,
			}),
		).toBe(false);

		await expect(
			hasPermission(
				{
					organizationId: org.id,
					role: Array.from({ length: 65 }, (_, i) => `custom-${i + 1}`).join(
						",",
					),
					permissions: maxCheckPermissions,
					options: {
						...staticOptions,
						dynamicAccessControl: { enabled: true },
					},
				},
				ctx,
			),
		).rejects.toMatchObject({
			status: "BAD_REQUEST",
			body: {
				code: ORGANIZATION_ERROR_CODES.PERMISSION_CHECK_LIMIT_EXCEEDED.code,
			},
		});
		expect(findManySpy).not.toHaveBeenCalled();
	});

	it("honors a late dynamic grant unless its role definitions conflict", async () => {
		const { auth, client, org, createMemberWithRoles } =
			await setupStaticInstance({
				roles: baseRoles,
				dynamicAccessControl: { enabled: true },
			});

		const context = await auth.$context;
		for (let i = 1; i <= 65; i++) {
			await context.adapter.create({
				model: "organizationRole",
				data: {
					organizationId: org.id,
					role: `dyn-${i}`,
					permission: JSON.stringify(
						i === 1
							? { document: ["view"] }
							: i === 65
								? { document: ["publish"] }
								: { document: [] },
					),
					createdAt: new Date(),
				},
			});
		}

		const dynRoleList = Array.from({ length: 65 }, (_, i) => `dyn-${i + 1}`);
		const headers = await createMemberWithRoles(
			"dyn-65@example.com",
			dynRoleList,
		);

		const lateGrant = await client.organization.hasPermission({
			organizationId: org.id,
			permissions: { document: ["publish"] },
			fetchOptions: { headers },
		});
		expect(lateGrant.error).toBeNull();
		expect(lateGrant.data?.success).toBe(true);

		const ctx = { context } as unknown as GenericEndpointContext;
		const dynamicOpts = {
			ac,
			roles: baseRoles,
			dynamicAccessControl: { enabled: true },
		} satisfies OrganizationOptions;
		expect(
			await hasPermission(
				{
					organizationId: org.id,
					role: dynRoleList.join(","),
					permissions: { document: ["publish"] },
					options: dynamicOpts,
				},
				ctx,
			),
		).toBe(true);

		const denial = await client.organization.hasPermission({
			organizationId: org.id,
			permissions: { document: ["delete"] },
			fetchOptions: { headers },
		});
		expect(denial.error).toBeNull();
		expect(denial.data?.success).toBe(false);

		const crossRoleMerge = await client.organization.hasPermission({
			organizationId: org.id,
			permissions: { document: ["view", "publish"] },
			fetchOptions: { headers },
		});
		expect(crossRoleMerge.error).toBeNull();
		expect(crossRoleMerge.data?.success).toBe(false);

		await context.adapter.create({
			model: "organizationRole",
			data: {
				organizationId: org.id,
				role: "dyn-65",
				permission: JSON.stringify({ document: ["view"] }),
				createdAt: new Date(),
			},
		});
		const afterConflict = await client.organization.hasPermission({
			organizationId: org.id,
			permissions: { document: ["publish"] },
			fetchOptions: { headers },
		});
		expect(afterConflict.error).toBeNull();
		expect(afterConflict.data?.success).toBe(false);
	});

	it("counts only unresolved roles toward the 64-name limit", async () => {
		const { auth, client, org, createMemberWithRoles } =
			await setupStaticInstance();
		const context = await auth.$context;
		const ctx = { context } as unknown as GenericEndpointContext;

		const bogusHeaders = await createMemberWithRoles(
			"bogus-65@example.com",
			Array.from({ length: 65 }, (_, i) => `unknown-${i + 1}`),
		);
		const bogusRes = await client.organization.hasPermission({
			organizationId: org.id,
			permissions: { document: ["view"] },
			fetchOptions: { headers: bogusHeaders },
		});
		expect(bogusRes.error?.status).toBe(400);
		expect(bogusRes.error?.code).toBe(
			ORGANIZATION_ERROR_CODES.TOO_MANY_MEMBER_ROLES.code,
		);

		const staleRoleList = [
			...Array.from({ length: 64 }, (_, i) => `custom-${i + 1}`),
			"deleted-legacy-role",
		];
		const staleHeaders = await createMemberWithRoles(
			"stale-plus-64@example.com",
			staleRoleList,
		);
		const staleRes = await client.organization.hasPermission({
			organizationId: org.id,
			permissions: { document: ["view"] },
			fetchOptions: { headers: staleHeaders },
		});
		expect(staleRes.error).toBeNull();
		expect(staleRes.data?.success).toBe(true);
		expect(
			await hasPermission(
				{
					organizationId: org.id,
					role: staleRoleList.join(","),
					permissions: { document: ["view"] },
					options: staticOptions,
				},
				ctx,
			),
		).toBe(true);
		expect(
			clientSideHasPermission({
				role: staleRoleList.join(","),
				permissions: { document: ["view"] },
				options: staticOptions,
			}),
		).toBe(true);

		const role65 = Array.from({ length: 65 }, (_, i) => `custom-${i + 1}`).join(
			",",
		);
		expect(
			await hasPermission(
				{
					organizationId: "org-static-direct",
					role: role65,
					permissions: { document: ["edit"] },
					options: staticOptions,
				},
				ctx,
			),
		).toBe(true);
		expect(
			await hasPermission(
				{
					organizationId: "org-static-direct",
					role: role65,
					permissions: { document: ["view", "edit"] },
					options: staticOptions,
				},
				ctx,
			),
		).toBe(false);
	});
});
