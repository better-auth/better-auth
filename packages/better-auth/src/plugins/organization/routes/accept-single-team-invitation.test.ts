import { describe, expect, it } from "vitest";
import { getTestInstance } from "../../../test-utils/test-instance";
import { organizationClient } from "../client";
import { organization } from "../organization";

describe("acceptInvitation with one team", () => {
	it("leaves the invited team active after the organization is selected", async () => {
		const { auth, client, signInWithTestUser, signInWithUser, cookieSetter } =
			await getTestInstance(
				{
					plugins: [
						organization({
							teams: { enabled: true },
						}),
					],
				},
				{
					clientOptions: {
						plugins: [organizationClient({ teams: { enabled: true } })],
					},
				},
			);

		const { headers: ownerHeaders } = await signInWithTestUser();
		const org = await client.organization.create({
			name: "Invite Org",
			slug: "invite-org",
			fetchOptions: {
				headers: ownerHeaders,
				onSuccess: cookieSetter(ownerHeaders),
			},
		});
		const team = await client.organization.createTeam({
			name: "Invited Team",
			organizationId: org.data!.id,
			fetchOptions: { headers: ownerHeaders },
		});
		expect(team.data?.id).toBeDefined();

		const inviteeEmail = "single-team-invitee@test.com";
		const invite = await client.organization.inviteMember({
			organizationId: org.data!.id,
			email: inviteeEmail,
			role: "member",
			teamId: team.data!.id,
			fetchOptions: { headers: ownerHeaders },
		});
		expect(invite.data?.id).toBeDefined();

		await client.signUp.email({
			email: inviteeEmail,
			password: "password123",
			name: "Invitee",
		});
		const { headers: inviteeHeaders } = await signInWithUser(
			inviteeEmail,
			"password123",
		);

		const accepted = await client.organization.acceptInvitation({
			invitationId: invite.data!.id!,
			fetchOptions: {
				headers: inviteeHeaders,
				onSuccess: cookieSetter(inviteeHeaders),
			},
		});
		expect(accepted.error).toBeNull();

		const session = await auth.api.getSession({ headers: inviteeHeaders });
		expect(session?.session.activeOrganizationId).toBe(org.data!.id);
		expect(session?.session.activeTeamId).toBe(team.data!.id);
	});
});
