import { describe, expect, it } from "vitest";
import { getTestInstance } from "../../../test-utils/test-instance";
import { organizationClient } from "../client";
import { ORGANIZATION_ERROR_CODES } from "../error-codes";
import { organization } from "../organization";

describe("organization membershipLimit 0", () => {
	it("rejects addMember and acceptInvitation when membershipLimit is 0", async () => {
		const { auth, client, signInWithTestUser, signInWithUser } =
			await getTestInstance(
				{
					plugins: [
						organization({
							membershipLimit: 0,
						}),
					],
				},
				{
					clientOptions: {
						plugins: [organizationClient()],
					},
				},
			);

		const { headers } = await signInWithTestUser();
		const org = await auth.api.createOrganization({
			body: {
				name: "Zero Limit Org",
				slug: "zero-limit-org",
			},
			headers,
		});
		expect(org?.id).toBeDefined();

		const addedUser = await auth.api.signUpEmail({
			body: {
				email: "zero-limit-add@test.com",
				password: "password123",
				name: "Zero Limit Add",
			},
		});

		await expect(
			auth.api.addMember({
				body: {
					organizationId: org!.id,
					userId: addedUser.user.id,
					role: "member",
				},
			}),
		).rejects.toMatchObject({
			body: {
				code: ORGANIZATION_ERROR_CODES.ORGANIZATION_MEMBERSHIP_LIMIT_REACHED
					.code,
			},
		});

		const inviteeEmail = "zero-limit-invite@test.com";
		const invite = await client.organization.inviteMember({
			organizationId: org!.id,
			email: inviteeEmail,
			role: "member",
			fetchOptions: { headers },
		});
		expect(invite.data?.id).toBeDefined();

		await client.signUp.email({
			email: inviteeEmail,
			password: "password123",
			name: "Zero Limit Invite",
		});
		const { headers: inviteeHeaders } = await signInWithUser(
			inviteeEmail,
			"password123",
		);

		const accepted = await client.organization.acceptInvitation({
			invitationId: invite.data!.id!,
			fetchOptions: { headers: inviteeHeaders },
		});
		expect(accepted.error?.message).toBe(
			ORGANIZATION_ERROR_CODES.ORGANIZATION_MEMBERSHIP_LIMIT_REACHED.message,
		);

		const members = await auth.api.listMembers({
			query: { organizationId: org!.id },
			headers,
		});
		expect(members.members).toHaveLength(1);
	});
});
