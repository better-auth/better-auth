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

	it("keeps the session cookie lifetime when accepting an invitation", async () => {
		const expiresIn = 60 * 60 * 24 * 7;
		const {
			auth,
			client,
			signInWithTestUser,
			signInWithUser,
			cookieSetter,
			db,
		} = await getTestInstance(
			{
				session: {
					expiresIn,
					updateAge: expiresIn,
				},
				plugins: [organization()],
			},
			{
				clientOptions: {
					plugins: [organizationClient()],
				},
			},
		);

		const { headers: ownerHeaders } = await signInWithTestUser();
		const org = await client.organization.create({
			name: "Cookie Org",
			slug: "cookie-org",
			fetchOptions: {
				headers: ownerHeaders,
				onSuccess: cookieSetter(ownerHeaders),
			},
		});

		const inviteeEmail = "cookie-invitee@test.com";
		const invite = await client.organization.inviteMember({
			organizationId: org.data!.id,
			email: inviteeEmail,
			role: "member",
			fetchOptions: { headers: ownerHeaders },
		});

		await client.signUp.email({
			email: inviteeEmail,
			password: "password123",
			name: "Cookie Invitee",
		});
		const { headers: inviteeHeaders } = await signInWithUser(
			inviteeEmail,
			"password123",
		);
		const current = await auth.api.getSession({ headers: inviteeHeaders });
		const expiresAt = new Date(Date.now() + 60 * 60 * 1000);
		await db.update({
			model: "session",
			where: [{ field: "id", value: current!.session.id }],
			update: { expiresAt },
		});

		let setCookie = "";
		const accepted = await client.organization.acceptInvitation({
			invitationId: invite.data!.id!,
			fetchOptions: {
				headers: inviteeHeaders,
				onResponse(context) {
					setCookie = context.response.headers.get("set-cookie") || "";
				},
			},
		});
		expect(accepted.error).toBeNull();

		const sessionCookie = setCookie
			.split(/,(?=\s*better-auth\.)/)
			.find((part) => part.includes("session_token="));
		expect(sessionCookie).toBeDefined();
		const maxAgeMatch = sessionCookie!.match(/Max-Age=(\d+)/i);
		expect(maxAgeMatch).not.toBeNull();
		const maxAge = Number(maxAgeMatch![1]);
		expect(maxAge).toBeGreaterThan(30 * 60);
		expect(maxAge).toBeLessThan(2 * 60 * 60);
		expect(maxAge).toBeLessThan(expiresIn);

		const sessionOnlyEmail = "cookie-session-invitee@test.com";
		const sessionOnlyInvite = await client.organization.inviteMember({
			organizationId: org.data!.id,
			email: sessionOnlyEmail,
			role: "member",
			fetchOptions: { headers: ownerHeaders },
		});
		await client.signUp.email({
			email: sessionOnlyEmail,
			password: "password123",
			name: "Session Invitee",
		});
		const sessionOnlyHeaders = new Headers();
		await client.signIn.email(
			{
				email: sessionOnlyEmail,
				password: "password123",
				rememberMe: false,
			},
			{
				onSuccess: cookieSetter(sessionOnlyHeaders),
			},
		);

		let sessionOnlyCookie = "";
		const sessionOnlyAccept = await client.organization.acceptInvitation({
			invitationId: sessionOnlyInvite.data!.id!,
			fetchOptions: {
				headers: sessionOnlyHeaders,
				onResponse(context) {
					sessionOnlyCookie = context.response.headers.get("set-cookie") || "";
				},
			},
		});
		expect(sessionOnlyAccept.error).toBeNull();
		const sessionOnlyToken = sessionOnlyCookie
			.split(/,(?=\s*better-auth\.)/)
			.find((part) => part.includes("session_token="));
		expect(sessionOnlyToken).toBeDefined();
		expect(sessionOnlyToken).not.toMatch(/Max-Age=/i);
	});
});
