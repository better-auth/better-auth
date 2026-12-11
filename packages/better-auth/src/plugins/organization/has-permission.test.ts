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
import {
	hasPermissionFn,
	MAX_ACTIONS_PER_CHECK,
	MAX_RESOURCES_PER_CHECK,
	MAX_ROLES_PER_CHECK,
} from "./permission";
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

	it("rejects member role overflow before dynamic role DB queries, even with creator bypass", async () => {
		const { auth } = await getTestInstance({
			plugins: [organization(options)],
		});
		const context = await auth.$context;
		const ctx = { context } as unknown as GenericEndpointContext;
		const findManySpy = vi.spyOn(context.adapter, "findMany");

		const tooManyRoles = [
			"owner",
			...Array.from(
				{ length: MAX_ROLES_PER_CHECK },
				(_, index) => `role-${index}`,
			),
		].join(",");

		await expect(
			hasPermission(
				{
					organizationId: "org-1",
					role: tooManyRoles,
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
		expect(findManySpy).not.toHaveBeenCalled();
	});

	it("rejects oversized permission requests before dynamic role DB queries", async () => {
		const { auth } = await getTestInstance({
			plugins: [organization(options)],
		});
		const context = await auth.$context;
		const ctx = { context } as unknown as GenericEndpointContext;
		const findManySpy = vi.spyOn(context.adapter, "findMany");

		const tooManyActions = Array.from(
			{ length: MAX_ACTIONS_PER_CHECK + 1 },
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
			Array.from({ length: MAX_RESOURCES_PER_CHECK + 1 }, (_, index) => [
				`resource-${index}`,
				["read"],
			]),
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
			{ length: MAX_ROLES_PER_CHECK + 1 },
			(_, index) => `role-${index}`,
		).join(",");
		const tooManyActions = Array.from(
			{ length: MAX_ACTIONS_PER_CHECK + 1 },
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
			{ length: MAX_ACTIONS_PER_CHECK + 1 },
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
