import { beforeAll, describe, expect, it } from "vitest";
import { getTestInstance } from "../../test-utils/test-instance";
import { organizationClient } from "./client";
import { organization } from "./organization";

/**
 * The default `member` role has no permission to change an organization, its
 * members or its teams. Each test calls an endpoint as a member, then checks
 * both the refusal and that nothing changed.
 */
describe("member without permission", async () => {
	const { auth, client, signInWithTestUser, signInWithUser } =
		await getTestInstance(
			{
				plugins: [
					organization({
						async sendInvitationEmail() {},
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

	let organizationId: string;
	let teamId: string;
	let memberHeaders: Headers;
	let memberUserId: string;
	let colleagueUserId: string;
	let colleagueMemberId: string;

	const signUp = async (name: string) => {
		const credentials = { email: `${name}@test.com`, password: "password123" };
		const { user } = await auth.api.signUpEmail({
			body: { ...credentials, name },
		});
		const { headers } = await signInWithUser(
			credentials.email,
			credentials.password,
		);
		return { userId: user.id, email: credentials.email, headers };
	};

	const getOrganization = () =>
		auth.api.getFullOrganization({
			query: { organizationId },
			headers: ownerHeaders,
		});

	const getTeams = () =>
		auth.api.listOrganizationTeams({
			query: { organizationId },
			headers: ownerHeaders,
		});

	const getTeamUserIds = async () => {
		const members = await auth.api.listTeamMembers({
			query: { teamId },
			headers: ownerHeaders,
		});
		return members.map((member) => member.userId);
	};

	beforeAll(async () => {
		const org = await auth.api.createOrganization({
			body: { name: "Acme", slug: "acme" },
			headers: ownerHeaders,
		});
		organizationId = org.id;

		const member = await signUp("member");
		memberHeaders = member.headers;
		memberUserId = member.userId;
		const colleague = await signUp("colleague");
		colleagueUserId = colleague.userId;

		await auth.api.addMember({
			body: { organizationId, userId: memberUserId, role: "member" },
		});
		const colleagueMember = await auth.api.addMember({
			body: { organizationId, userId: colleagueUserId, role: "member" },
		});
		colleagueMemberId = colleagueMember.id;

		const team = await auth.api.createTeam({
			body: { name: "Engineering", organizationId },
			headers: ownerHeaders,
		});
		teamId = team.id;
		// Listing a team's members requires belonging to the team.
		const owner = await auth.api.getSession({ headers: ownerHeaders });
		for (const userId of [owner!.user.id, colleagueUserId]) {
			await auth.api.addTeamMember({
				body: { teamId, userId, organizationId },
				headers: ownerHeaders,
			});
		}
	});

	it("cannot update the organization", async () => {
		const res = await client.organization.update({
			organizationId,
			data: { name: "Renamed" },
			fetchOptions: { headers: memberHeaders },
		});

		expect(res.error?.status).toBe(403);
		expect(res.error?.code).toBe(
			"YOU_ARE_NOT_ALLOWED_TO_UPDATE_THIS_ORGANIZATION",
		);
		expect((await getOrganization())?.name).toBe("Acme");
	});

	it("cannot delete the organization", async () => {
		const res = await client.organization.delete({
			organizationId,
			fetchOptions: { headers: memberHeaders },
		});

		expect(res.error?.status).toBe(403);
		expect(res.error?.code).toBe(
			"YOU_ARE_NOT_ALLOWED_TO_DELETE_THIS_ORGANIZATION",
		);
		expect((await getOrganization())?.id).toBe(organizationId);
	});

	it("cannot remove another member", async () => {
		const res = await client.organization.removeMember({
			organizationId,
			memberIdOrEmail: colleagueMemberId,
			fetchOptions: { headers: memberHeaders },
		});

		expect(res.error?.status).toBe(401);
		expect(res.error?.code).toBe("YOU_ARE_NOT_ALLOWED_TO_DELETE_THIS_MEMBER");
		const members = (await getOrganization())?.members;
		expect(members?.map((member) => member.id)).toContain(colleagueMemberId);
	});

	it("cannot create a team", async () => {
		const res = await client.organization.createTeam({
			name: "Shadow",
			organizationId,
			fetchOptions: { headers: memberHeaders },
		});

		expect(res.error?.status).toBe(403);
		expect(res.error?.code).toBe(
			"YOU_ARE_NOT_ALLOWED_TO_CREATE_TEAMS_IN_THIS_ORGANIZATION",
		);
		const names = (await getTeams()).map((team) => team.name);
		expect(names).not.toContain("Shadow");
	});

	it("cannot update a team", async () => {
		const res = await client.organization.updateTeam({
			teamId,
			data: { name: "Renamed", organizationId },
			fetchOptions: { headers: memberHeaders },
		});

		expect(res.error?.status).toBe(403);
		expect(res.error?.code).toBe("YOU_ARE_NOT_ALLOWED_TO_UPDATE_THIS_TEAM");
		const team = (await getTeams()).find((team) => team.id === teamId);
		expect(team?.name).toBe("Engineering");
	});

	it("cannot remove a team", async () => {
		const res = await client.organization.removeTeam({
			teamId,
			organizationId,
			fetchOptions: { headers: memberHeaders },
		});

		expect(res.error?.status).toBe(403);
		expect(res.error?.code).toBe(
			"YOU_ARE_NOT_ALLOWED_TO_DELETE_TEAMS_IN_THIS_ORGANIZATION",
		);
		expect((await getTeams()).map((team) => team.id)).toContain(teamId);
	});

	it("cannot add themselves to a team", async () => {
		const res = await client.organization.addTeamMember({
			teamId,
			userId: memberUserId,
			organizationId,
			fetchOptions: { headers: memberHeaders },
		});

		expect(res.error?.status).toBe(403);
		expect(res.error?.code).toBe(
			"YOU_ARE_NOT_ALLOWED_TO_CREATE_A_NEW_TEAM_MEMBER",
		);
		expect(await getTeamUserIds()).not.toContain(memberUserId);
	});

	it("cannot remove someone from a team", async () => {
		const res = await client.organization.removeTeamMember({
			teamId,
			userId: colleagueUserId,
			organizationId,
			fetchOptions: { headers: memberHeaders },
		});

		expect(res.error?.status).toBe(403);
		expect(res.error?.code).toBe("YOU_ARE_NOT_ALLOWED_TO_REMOVE_A_TEAM_MEMBER");
		expect(await getTeamUserIds()).toContain(colleagueUserId);
	});

	it("cannot reject an invitation sent to someone else", async () => {
		const invitation = await auth.api.createInvitation({
			body: { email: "invitee@test.com", role: "member", organizationId },
			headers: ownerHeaders,
		});

		const res = await client.organization.rejectInvitation({
			invitationId: invitation.id,
			fetchOptions: { headers: memberHeaders },
		});

		expect(res.error?.status).toBe(403);
		expect(res.error?.code).toBe("YOU_ARE_NOT_THE_RECIPIENT_OF_THE_INVITATION");
		const invitations = await auth.api.listInvitations({
			query: { organizationId },
			headers: ownerHeaders,
		});
		expect(invitations.find(({ id }) => id === invitation.id)?.status).toBe(
			"pending",
		);
	});
});
