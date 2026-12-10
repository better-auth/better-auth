import type { AuthContext } from "@better-auth/core";
import { getTestInstance } from "better-auth/test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAccessControl } from "../access";
import { adminAc, defaultStatements, memberAc, ownerAc } from "./access";
import { getOrgAdapter } from "./adapter";
import { ORGANIZATION_ERROR_CODES } from "./error-codes";
import { organization } from "./organization";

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

/**
 * @see https://github.com/better-auth/better-auth/issues/12698
 */
describe("organization complete reads past defaultFindManyLimit", () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	it("allows a member holding the 3rd dynamic role to pass hasPermission", async () => {
		const { auth, signInWithTestUser, signInWithUser } = await getTestInstance({
			advanced: { database: { defaultFindManyLimit: 2 } },
			plugins: [
				organization({
					ac,
					roles,
					dynamicAccessControl: { enabled: true },
				}),
			],
		});
		const { headers: ownerHeaders } = await signInWithTestUser();
		const org = await auth.api.createOrganization({
			headers: ownerHeaders,
			body: { name: "Org", slug: "org-has-perm" },
		});
		if (!org) throw new Error("Organization not created");

		await auth.api.createOrgRole({
			headers: ownerHeaders,
			body: {
				organizationId: org.id,
				role: "role-1",
				permission: { project: ["read"] },
			},
		});
		await auth.api.createOrgRole({
			headers: ownerHeaders,
			body: {
				organizationId: org.id,
				role: "role-2",
				permission: { project: ["read"] },
			},
		});
		await auth.api.createOrgRole({
			headers: ownerHeaders,
			body: {
				organizationId: org.id,
				role: "role-3",
				permission: { project: ["update"] },
			},
		});

		const { user: memberUser } = await auth.api.signUpEmail({
			body: {
				email: "member-role3@example.com",
				password: "password123",
				name: "Member Role 3",
			},
		});
		const member = await auth.api.addMember({
			body: {
				organizationId: org.id,
				userId: memberUser.id,
				role: "member",
			},
		});
		if (!member) throw new Error("Member not created");
		await auth.api.updateMemberRole({
			headers: ownerHeaders,
			body: {
				organizationId: org.id,
				memberId: member.id,
				role: "role-3",
			},
		});

		const { headers: memberHeaders } = await signInWithUser(
			"member-role3@example.com",
			"password123",
		);
		await auth.api.setActiveOrganization({
			headers: memberHeaders,
			body: { organizationId: org.id },
		});

		const result = await auth.api.hasPermission({
			headers: memberHeaders,
			body: {
				permissions: { project: ["update"] },
			},
		});

		expect(result.success).toBe(true);
	});

	it("clears a removed member's membership and seat in the 3rd team", async () => {
		const { auth, signInWithTestUser, db } = await getTestInstance({
			advanced: { database: { defaultFindManyLimit: 2 } },
			plugins: [
				organization({
					teams: {
						enabled: true,
						defaultTeam: { enabled: false },
					},
				}),
			],
		});
		const { headers } = await signInWithTestUser();
		const org = await auth.api.createOrganization({
			headers,
			body: { name: "Org", slug: "org-remove-member-teams" },
		});
		if (!org) throw new Error("Organization not created");

		const team1 = await auth.api.createTeam({
			headers,
			body: { name: "Team 1", organizationId: org.id },
		});
		const team2 = await auth.api.createTeam({
			headers,
			body: { name: "Team 2", organizationId: org.id },
		});
		const team3 = await auth.api.createTeam({
			headers,
			body: { name: "Team 3", organizationId: org.id },
		});

		const { user: targetUser } = await auth.api.signUpEmail({
			body: {
				email: "team-member@example.com",
				password: "password123",
				name: "Team Member",
			},
		});
		const member = await auth.api.addMember({
			body: {
				organizationId: org.id,
				userId: targetUser.id,
				role: "member",
			},
		});
		if (!member) throw new Error("Member not created");

		for (const team of [team1, team2, team3]) {
			await auth.api.addTeamMember({
				headers,
				body: { teamId: team.id, userId: targetUser.id },
			});
		}

		await auth.api.removeMember({
			headers,
			body: { organizationId: org.id, memberIdOrEmail: member.id },
		});

		const remainingTeam3Membership = await db.findOne({
			model: "teamMember",
			where: [
				{ field: "teamId", value: team3.id },
				{ field: "userId", value: targetUser.id },
			],
		});
		expect(remainingTeam3Membership).toBeNull();

		const storedTeam3 = await db.findOne<{ memberCount?: number }>({
			model: "team",
			where: [{ field: "id", value: team3.id }],
		});
		expect(storedTeam3?.memberCount).toBe(0);
	});

	it("returns all organizations from listOrganizations", async () => {
		const { auth, signInWithTestUser } = await getTestInstance({
			advanced: { database: { defaultFindManyLimit: 2 } },
			plugins: [organization()],
		});
		const { headers } = await signInWithTestUser();

		for (const slug of ["org-1", "org-2", "org-3"]) {
			await auth.api.createOrganization({
				headers,
				body: { name: slug, slug },
			});
		}

		const orgs = await auth.api.listOrganizations({ headers });
		expect([...orgs.map((o) => o.slug)].sort()).toEqual(
			[...["org-1", "org-2", "org-3"]].sort(),
		);
	});

	it("returns all teams from listOrganizationTeams", async () => {
		const { auth, signInWithTestUser } = await getTestInstance({
			advanced: { database: { defaultFindManyLimit: 2 } },
			plugins: [
				organization({
					teams: { enabled: true, defaultTeam: { enabled: false } },
				}),
			],
		});
		const { headers } = await signInWithTestUser();
		const org = await auth.api.createOrganization({
			headers,
			body: { name: "Org", slug: "org-list-teams" },
		});
		if (!org) throw new Error("Organization not created");

		for (const name of ["Team 1", "Team 2", "Team 3"]) {
			await auth.api.createTeam({
				headers,
				body: { name, organizationId: org.id },
			});
		}

		const teams = await auth.api.listOrganizationTeams({
			headers,
			query: { organizationId: org.id },
		});
		expect([...teams.map((t) => t.name)].sort()).toEqual(
			[...["Team 1", "Team 2", "Team 3"]].sort(),
		);
	});

	it("returns all team members from listTeamMembers", async () => {
		const { auth, signInWithTestUser } = await getTestInstance({
			advanced: { database: { defaultFindManyLimit: 2 } },
			plugins: [
				organization({
					teams: { enabled: true, defaultTeam: { enabled: false } },
				}),
			],
		});
		const { headers, user: ownerUser } = await signInWithTestUser();
		const org = await auth.api.createOrganization({
			headers,
			body: { name: "Org", slug: "org-list-team-members" },
		});
		if (!org) throw new Error("Organization not created");

		const team = await auth.api.createTeam({
			headers,
			body: { name: "Team", organizationId: org.id },
		});
		await auth.api.addTeamMember({
			headers,
			body: { teamId: team.id, userId: ownerUser.id },
		});

		const userIds = [ownerUser.id];
		for (let i = 1; i <= 2; i++) {
			const { user } = await auth.api.signUpEmail({
				body: {
					email: `tm-${i}@example.com`,
					password: "password123",
					name: `TM ${i}`,
				},
			});
			await auth.api.addMember({
				body: { organizationId: org.id, userId: user.id, role: "member" },
			});
			await auth.api.addTeamMember({
				headers,
				body: { teamId: team.id, userId: user.id },
			});
			userIds.push(user.id);
		}

		const teamMembers = await auth.api.listTeamMembers({
			headers,
			query: { teamId: team.id },
		});
		expect([...teamMembers.map((m) => m.userId)].sort()).toEqual(
			[...userIds].sort(),
		);
	});

	it("returns all user teams from listUserTeams, including when filtered by organizationId", async () => {
		const { auth, signInWithTestUser } = await getTestInstance({
			advanced: { database: { defaultFindManyLimit: 2 } },
			plugins: [
				organization({
					teams: { enabled: true, defaultTeam: { enabled: false } },
				}),
			],
		});
		const { headers, user } = await signInWithTestUser();
		const orgA = await auth.api.createOrganization({
			headers,
			body: { name: "Org A", slug: "org-a-user-teams" },
		});
		const orgB = await auth.api.createOrganization({
			headers,
			body: { name: "Org B", slug: "org-b-user-teams" },
		});
		if (!orgA || !orgB) throw new Error("Organizations not created");

		const teamA1 = await auth.api.createTeam({
			headers,
			body: { name: "Team A1", organizationId: orgA.id },
		});
		const teamA2 = await auth.api.createTeam({
			headers,
			body: { name: "Team A2", organizationId: orgA.id },
		});
		const teamB1 = await auth.api.createTeam({
			headers,
			body: { name: "Team B1", organizationId: orgB.id },
		});

		for (const team of [teamA1, teamA2, teamB1]) {
			await auth.api.addTeamMember({
				headers,
				body: {
					teamId: team.id,
					userId: user.id,
					organizationId: team.organizationId,
				},
			});
		}

		const allTeams = await auth.api.listUserTeams({ headers });
		expect([...allTeams.map((t) => t.id)].sort()).toEqual(
			[...[teamA1.id, teamA2.id, teamB1.id]].sort(),
		);

		const orgBTeams = await auth.api.listUserTeams({
			headers,
			query: { organizationId: orgB.id },
		});
		expect([...orgBTeams.map((t) => t.id)].sort()).toEqual(
			[...[teamB1.id]].sort(),
		);
	});

	it("returns all organization invitations from listInvitations", async () => {
		const { auth, signInWithTestUser } = await getTestInstance({
			advanced: { database: { defaultFindManyLimit: 2 } },
			plugins: [organization()],
		});
		const { headers } = await signInWithTestUser();
		const org = await auth.api.createOrganization({
			headers,
			body: { name: "Org", slug: "org-list-invitations" },
		});
		if (!org) throw new Error("Organization not created");

		const emails = ["a@example.com", "b@example.com", "c@example.com"];
		for (const email of emails) {
			await auth.api.createInvitation({
				headers,
				body: { organizationId: org.id, email, role: "member" },
			});
		}

		const invitations = await auth.api.listInvitations({
			headers,
			query: { organizationId: org.id },
		});
		expect([...invitations.map((i) => i.email)].sort()).toEqual(
			[...emails].sort(),
		);
	});

	it("returns all pending user invitations from listUserInvitations behind canceled ones", async () => {
		const { auth, signInWithTestUser } = await getTestInstance({
			advanced: { database: { defaultFindManyLimit: 2 } },
			plugins: [organization()],
		});
		const { headers } = await signInWithTestUser();
		const inviteeEmail = "invitee-list@example.com";

		const canceledOrg = await auth.api.createOrganization({
			headers,
			body: { name: "Canceled Org", slug: "canceled-org" },
		});
		if (!canceledOrg) throw new Error("Organization not created");

		for (let i = 0; i < 2; i++) {
			const inv = await auth.api.createInvitation({
				headers,
				body: {
					organizationId: canceledOrg.id,
					email: inviteeEmail,
					role: "member",
				},
			});
			await auth.api.cancelInvitation({
				headers,
				body: { invitationId: inv.id },
			});
		}

		const pendingOrgIds: string[] = [];
		for (let i = 1; i <= 3; i++) {
			const org = await auth.api.createOrganization({
				headers,
				body: { name: `Pending Org ${i}`, slug: `pending-org-${i}` },
			});
			if (!org) throw new Error("Organization not created");
			await auth.api.createInvitation({
				headers,
				body: { organizationId: org.id, email: inviteeEmail, role: "member" },
			});
			pendingOrgIds.push(org.id);
		}

		const userInvitations = await auth.api.listUserInvitations({
			query: { email: inviteeEmail },
		});
		expect([...userInvitations.map((i) => i.organizationId)].sort()).toEqual(
			[...pendingOrgIds].sort(),
		);
	});

	it("returns all live pending invitations from adapter.findPendingInvitations", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(new Date("2030-01-01T00:00:00.000Z"));
		const orgOptions = { invitationExpiresIn: 60 };
		const { auth, signInWithTestUser } = await getTestInstance({
			advanced: { database: { defaultFindManyLimit: 2 } },
			plugins: [organization(orgOptions)],
		});
		const { headers } = await signInWithTestUser();
		const org = await auth.api.createOrganization({
			headers,
			body: { name: "Org", slug: "org-find-pending-invitations" },
		});
		if (!org) throw new Error("Organization not created");

		for (const email of ["exp-1@example.com", "exp-2@example.com"]) {
			await auth.api.createInvitation({
				headers,
				body: { organizationId: org.id, email, role: "member" },
			});
		}

		vi.setSystemTime(new Date("2030-01-01T00:01:01.000Z"));
		const liveEmails = [
			"live-1@example.com",
			"live-2@example.com",
			"live-3@example.com",
		];
		for (const email of liveEmails) {
			await auth.api.createInvitation({
				headers,
				body: { organizationId: org.id, email, role: "member" },
			});
		}

		const ctx = await auth.$context;
		const orgAdapter = getOrgAdapter(ctx as unknown as AuthContext, orgOptions);
		const pending = await orgAdapter.findPendingInvitations({
			organizationId: org.id,
		});
		expect([...pending.map((i) => i.email)].sort()).toEqual(
			[...liveEmails].sort(),
		);
	});

	it("returns all dynamic roles from listOrgRoles", async () => {
		const { auth, signInWithTestUser } = await getTestInstance({
			advanced: { database: { defaultFindManyLimit: 2 } },
			plugins: [
				organization({
					ac,
					roles,
					dynamicAccessControl: { enabled: true },
				}),
			],
		});
		const { headers } = await signInWithTestUser();
		const org = await auth.api.createOrganization({
			headers,
			body: { name: "Org", slug: "org-list-roles" },
		});
		if (!org) throw new Error("Organization not created");

		const roleNames = ["role-1", "role-2", "role-3"];
		for (const role of roleNames) {
			await auth.api.createOrgRole({
				headers,
				body: {
					organizationId: org.id,
					role,
					permission: { project: ["read"] },
				},
			});
		}

		const listedRoles = await auth.api.listOrgRoles({
			headers,
			query: { organizationId: org.id },
		});
		expect([...listedRoles.map((r) => r.role)].sort()).toEqual(
			[...roleNames].sort(),
		);
	});

	it("refuses deleting a role held only by a member behind 2 substring-matching members", async () => {
		const { auth, signInWithTestUser, db } = await getTestInstance({
			advanced: { database: { defaultFindManyLimit: 2 } },
			plugins: [
				organization({
					ac,
					roles,
					dynamicAccessControl: { enabled: true },
				}),
			],
		});
		const { headers } = await signInWithTestUser();
		const org = await auth.api.createOrganization({
			headers,
			body: { name: "Org", slug: "org-delete-role-substring" },
		});
		if (!org) throw new Error("Organization not created");

		for (const role of ["dev-lead", "dev-ops", "dev"]) {
			await auth.api.createOrgRole({
				headers,
				body: {
					organizationId: org.id,
					role,
					permission: { project: ["read"] },
				},
			});
		}

		for (const [idx, role] of ["dev-lead", "dev-ops", "dev"].entries()) {
			const { user } = await auth.api.signUpEmail({
				body: {
					email: `dev-${idx}@example.com`,
					password: "password123",
					name: `Dev ${idx}`,
				},
			});
			const member = await auth.api.addMember({
				body: { organizationId: org.id, userId: user.id, role: "member" },
			});
			if (!member) throw new Error("Member not created");
			await auth.api.updateMemberRole({
				headers,
				body: {
					organizationId: org.id,
					memberId: member.id,
					role,
				},
			});
		}

		await expect(
			auth.api.deleteOrgRole({
				headers,
				body: { organizationId: org.id, roleName: "dev" },
			}),
		).rejects.toThrow(
			ORGANIZATION_ERROR_CODES.ROLE_IS_ASSIGNED_TO_MEMBERS.message,
		);

		const remainingRole = await db.findOne({
			model: "organizationRole",
			where: [
				{ field: "organizationId", value: org.id },
				{ field: "role", value: "dev" },
			],
		});
		expect(remainingRole).not.toBeNull();
	});

	it("succeeds inviting a member with 3 dynamic roles", async () => {
		const { auth, signInWithTestUser } = await getTestInstance({
			advanced: { database: { defaultFindManyLimit: 2 } },
			plugins: [
				organization({
					ac,
					roles,
					dynamicAccessControl: { enabled: true },
				}),
			],
		});
		const { headers } = await signInWithTestUser();
		const org = await auth.api.createOrganization({
			headers,
			body: { name: "Org", slug: "org-invite-three-dynamic-roles" },
		});
		if (!org) throw new Error("Organization not created");

		const dynamicRoles = ["role-1", "role-2", "role-3"];
		for (const role of dynamicRoles) {
			await auth.api.createOrgRole({
				headers,
				body: {
					organizationId: org.id,
					role,
					permission: { project: ["read"] },
				},
			});
		}

		const invitation = await auth.api.createInvitation({
			headers,
			body: {
				organizationId: org.id,
				email: "multi-role-invitee@example.com",
				role: dynamicRoles,
			},
		});
		expect(invitation.role).toBe("role-1,role-2,role-3");
	});

	it("succeeds updating a member with 3 dynamic roles", async () => {
		const { auth, signInWithTestUser } = await getTestInstance({
			advanced: { database: { defaultFindManyLimit: 2 } },
			plugins: [
				organization({
					ac,
					roles,
					dynamicAccessControl: { enabled: true },
				}),
			],
		});
		const { headers } = await signInWithTestUser();
		const org = await auth.api.createOrganization({
			headers,
			body: { name: "Org", slug: "org-update-three-dynamic-roles" },
		});
		if (!org) throw new Error("Organization not created");

		const dynamicRoles = ["role-1", "role-2", "role-3"];
		for (const role of dynamicRoles) {
			await auth.api.createOrgRole({
				headers,
				body: {
					organizationId: org.id,
					role,
					permission: { project: ["read"] },
				},
			});
		}

		const { user: memberUser } = await auth.api.signUpEmail({
			body: {
				email: "multi-role-member@example.com",
				password: "password123",
				name: "Multi Role Member",
			},
		});
		const member = await auth.api.addMember({
			body: {
				organizationId: org.id,
				userId: memberUser.id,
				role: "member",
			},
		});
		if (!member) throw new Error("Member not created");

		const updated = await auth.api.updateMemberRole({
			headers,
			body: {
				organizationId: org.id,
				memberId: member.id,
				role: dynamicRoles,
			},
		});
		expect(updated.role).toBe("role-1,role-2,role-3");
	});

	it("finds a live pending invitation behind 2 expired ones when re-inviting", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(new Date("2030-01-01T00:00:00.000Z"));
		const { auth, signInWithTestUser } = await getTestInstance({
			advanced: { database: { defaultFindManyLimit: 2 } },
			plugins: [organization({ invitationExpiresIn: 60 })],
		});
		const { headers } = await signInWithTestUser();
		const org = await auth.api.createOrganization({
			headers,
			body: { name: "Org", slug: "org-live-behind-expired" },
		});
		if (!org) throw new Error("Organization not created");

		const email = "repeat@example.com";
		await auth.api.createInvitation({
			headers,
			body: { organizationId: org.id, email, role: "member" },
		});
		vi.setSystemTime(new Date("2030-01-01T00:01:01.000Z"));
		await auth.api.createInvitation({
			headers,
			body: { organizationId: org.id, email, role: "member" },
		});
		vi.setSystemTime(new Date("2030-01-01T00:02:02.000Z"));
		const liveInvitation = await auth.api.createInvitation({
			headers,
			body: { organizationId: org.id, email, role: "member" },
		});

		await expect(
			auth.api.createInvitation({
				headers,
				body: { organizationId: org.id, email, role: "member" },
			}),
		).rejects.toThrow(
			ORGANIZATION_ERROR_CODES.USER_IS_ALREADY_INVITED_TO_THIS_ORGANIZATION
				.message,
		);

		const resent = await auth.api.createInvitation({
			headers,
			body: { organizationId: org.id, email, role: "member", resend: true },
		});
		expect(resent.id).toBe(liveInvitation.id);
	});
});
