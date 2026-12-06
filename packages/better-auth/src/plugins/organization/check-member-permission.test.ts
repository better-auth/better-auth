import { describe, expect, expectTypeOf, it } from "vitest";
import { createAuthClient } from "../../client";
import { getTestInstance } from "../../test-utils/test-instance";
import { createAccessControl } from "../access";
import { adminAc, defaultStatements, memberAc, ownerAc } from "./access";
import { organizationClient } from "./client";
import { organization } from "./organization";

/**
 * @see https://github.com/better-auth/better-auth/issues/11096
 */
describe("checkMemberPermission", () => {
	const ac = createAccessControl({
		...defaultStatements,
		project: ["create", "read", "delete"],
		sales: ["read"],
	});
	const roles = {
		owner: ac.newRole({
			...ownerAc.statements,
			project: ["create", "read", "delete"],
			sales: ["read"],
		}),
		admin: ac.newRole({
			...adminAc.statements,
			project: ["create", "read"],
		}),
		member: ac.newRole({
			...memberAc.statements,
			project: ["read"],
		}),
	};

	async function setup() {
		const { auth, db, signInWithTestUser } = await getTestInstance({
			plugins: [
				organization({ ac, roles, dynamicAccessControl: { enabled: true } }),
			],
		});
		const { headers } = await signInWithTestUser();

		async function createOrganization() {
			const slug = crypto.randomUUID();
			const org = await auth.api.createOrganization({
				body: { name: slug, slug },
				headers,
			});
			if (!org) throw new Error("Organization not created");
			return org.id;
		}

		async function createUser() {
			const { user } = await auth.api.signUpEmail({
				body: {
					name: "member",
					email: `${crypto.randomUUID()}@example.com`,
					password: "password1234",
				},
			});
			return user.id;
		}

		const organizationId = await createOrganization();
		const userId = await createUser();
		const member = await auth.api.addMember({
			body: { organizationId, userId, role: "member" },
		});
		if (!member) throw new Error("Member not added");

		const setRole = (role: string) =>
			db.update({
				model: "member",
				where: [{ field: "id", value: member.id }],
				update: { role },
			});

		const createRole = (
			role: string,
			permission: string,
			inOrganization = organizationId,
		) =>
			db.create({
				model: "organizationRole",
				data: {
					organizationId: inOrganization,
					role,
					permission,
					createdAt: new Date(),
				},
			});

		type Body = NonNullable<
			Parameters<typeof auth.api.checkMemberPermission>[0]
		>["body"];

		const check = async (
			permissions: Body["permissions"],
			target: { userId?: string; organizationId?: string } = {},
		) => {
			const result = await auth.api.checkMemberPermission({
				body: { userId, organizationId, permissions, ...target },
			});
			return result.success;
		};

		return {
			auth,
			db,
			userId,
			organizationId,
			member,
			createOrganization,
			createUser,
			setRole,
			createRole,
			check,
		};
	}

	it("checks a member's role without a session", async () => {
		const { check } = await setup();

		expect(await check({ project: ["read"] })).toBe(true);
		expect(await check({ project: ["delete"] })).toBe(false);
	});

	it("requires every requested permission", async () => {
		const { check, setRole } = await setup();
		await setRole("admin");

		expect(
			await check({ project: ["create", "read"], invitation: ["create"] }),
		).toBe(true);
		expect(await check({ project: ["read"], sales: ["read"] })).toBe(false);
		expect(await check({})).toBe(false);
	});

	it("uses the member's current roles", async () => {
		const { check, setRole } = await setup();
		expect(await check({ project: ["create"] })).toBe(false);

		await setRole("member,admin");

		expect(await check({ project: ["create"] })).toBe(true);
	});

	it("returns false for a user who is not a member of the organization", async () => {
		const { check, createUser, createOrganization } = await setup();

		expect(
			await check({ project: ["read"] }, { userId: await createUser() }),
		).toBe(false);
		expect(await check({ project: ["read"] }, { userId: "missing" })).toBe(
			false,
		);
		expect(
			await check(
				{ project: ["read"] },
				{ organizationId: await createOrganization() },
			),
		).toBe(false);
	});

	it("returns false once the member is removed", async () => {
		const { check, db, member } = await setup();

		await db.delete({
			model: "member",
			where: [{ field: "id", value: member.id }],
		});

		expect(await check({ project: ["read"] })).toBe(false);
	});

	it("grants nothing for a role that does not exist", async () => {
		const { check, setRole } = await setup();
		await setRole("ghost");
		expect(await check({ project: ["read"] })).toBe(false);

		// The member's other roles still apply, as in `hasPermission`.
		await setRole("ghost,member");
		expect(await check({ project: ["read"] })).toBe(true);
		expect(await check({ project: ["create"] })).toBe(false);
	});

	it("evaluates dynamic roles of the same organization only", async () => {
		const { check, setRole, createRole, createOrganization } = await setup();
		await setRole("seller");
		await createRole(
			"seller",
			JSON.stringify({ sales: ["read"] }),
			await createOrganization(),
		);
		expect(await check({ sales: ["read"] })).toBe(false);

		await createRole("seller", JSON.stringify({ sales: ["read"] }));

		expect(await check({ sales: ["read"] })).toBe(true);
		expect(await check({ project: ["read"] })).toBe(false);
	});

	it("does not grant access when a stored role is malformed", async () => {
		const { check, createRole } = await setup();
		await createRole("seller", JSON.stringify({ sales: "read" }));

		await expect(check({ project: ["read"] })).rejects.toThrow(
			"Invalid permissions for role seller",
		);
	});

	it("types permissions from the access control statements", async () => {
		const { check } = await setup();

		// @ts-expect-error: not an action of `project`
		expect(await check({ project: ["publish"] })).toBe(false);
		// @ts-expect-error: not a resource
		expect(await check({ invoice: ["read"] })).toBe(false);
	});

	it("is not exposed to the client", async () => {
		const client = createAuthClient({ plugins: [organizationClient()] });

		expectTypeOf(client.organization).toHaveProperty("hasPermission");
		expectTypeOf(client.organization).not.toHaveProperty(
			"checkMemberPermission",
		);
	});
});
