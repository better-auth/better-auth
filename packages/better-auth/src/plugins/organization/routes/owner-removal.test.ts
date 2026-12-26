import { describe, expect, it } from "vitest";
import { getTestInstance } from "../../../test-utils/test-instance";
import { organization } from "../organization";

/**
 * @see https://github.com/better-auth/better-auth/issues/12791
 */
describe("owner removal policy", () => {
	async function setup(
		requireRoleChangeBeforeOwnerRemoval?: boolean,
		creatorRole: "owner" | "admin" = "owner",
	) {
		const { auth, signInWithTestUser, signInWithUser } = await getTestInstance({
			plugins: [
				organization({
					creatorRole,
					requireRoleChangeBeforeOwnerRemoval,
				}),
			],
		});
		const { headers } = await signInWithTestUser();
		const org = await auth.api.createOrganization({
			headers,
			body: { name: "Example", slug: "example" },
		});
		const organizationId = org!.id;
		const credentials = { email: "second@example.com", password: "password" };
		const { user } = await auth.api.signUpEmail({
			body: { ...credentials, name: "Second owner" },
		});
		const { headers: secondHeaders } = await signInWithUser(
			credentials.email,
			credentials.password,
		);
		const member = await auth.api.addMember({
			body: { organizationId, userId: user.id, role: ["member", creatorRole] },
		});
		const memberId = member!.id;
		return {
			remove: (actor = headers) =>
				auth.api.removeMember({
					headers: actor,
					body: { organizationId, memberIdOrEmail: memberId },
				}),
			leave: () =>
				auth.api.leaveOrganization({
					headers: secondHeaders,
					body: { organizationId },
				}),
			demote: () =>
				auth.api.updateMemberRole({
					headers,
					body: { organizationId, memberId, role: "member" },
				}),
			leaveAsCreator: () =>
				auth.api.leaveOrganization({ headers, body: { organizationId } }),
			secondHeaders,
			memberId,
		};
	}

	it("allows another owner to remove a co-owner by default", async () => {
		const { remove, memberId } = await setup();
		expect((await remove()).member.id).toBe(memberId);
	});

	it("allows a co-owner to leave by default", async () => {
		const { leave, memberId } = await setup();
		expect((await leave()).id).toBe(memberId);
	});

	it("preserves the last-owner error when the policy is enabled", async () => {
		const { demote, leaveAsCreator } = await setup(true);
		await demote();
		await expect(leaveAsCreator()).rejects.toMatchObject({
			body: { code: "YOU_CANNOT_LEAVE_THE_ORGANIZATION_AS_THE_ONLY_OWNER" },
		});
	});

	it("blocks removal by another owner and self-removal until the role changes", async () => {
		const { remove, demote, secondHeaders, memberId } = await setup(true);
		const error = { body: { code: "OWNER_ROLE_CHANGE_REQUIRED" } };
		await expect(remove()).rejects.toMatchObject(error);
		await expect(remove(secondHeaders)).rejects.toMatchObject(error);
		await demote();
		expect((await remove()).member.id).toBe(memberId);
	});

	it("requires a role change before a member with the configured creator role can leave", async () => {
		const { leave, demote, memberId } = await setup(true, "admin");
		await expect(leave()).rejects.toMatchObject({
			body: { code: "OWNER_ROLE_CHANGE_REQUIRED" },
		});
		await demote();
		expect((await leave()).id).toBe(memberId);
	});
});
