import { describe, expect, it } from "vitest";
import { getTestInstance } from "../../../test-utils/test-instance";
import { organizationClient } from "../client";
import { organization } from "../organization";

describe("active team follows the active organization", () => {
	it("clears activeTeamId when the active organization changes or is unset", async () => {
		const { auth, client, signInWithTestUser, cookieSetter } =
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

		const { headers, user } = await signInWithTestUser();

		const orgA = await client.organization.create({
			name: "Org A",
			slug: "org-a",
			fetchOptions: { headers, onSuccess: cookieSetter(headers) },
		});
		expect(orgA.data?.id).toBeDefined();

		const teamA = await client.organization.createTeam({
			name: "Team A",
			organizationId: orgA.data!.id,
			fetchOptions: { headers, onSuccess: cookieSetter(headers) },
		});
		expect(teamA.data?.id).toBeDefined();

		await auth.api.addTeamMember({
			body: {
				userId: user.id,
				teamId: teamA.data!.id,
				organizationId: orgA.data!.id,
			},
			headers,
		});

		const setTeam = await client.organization.setActiveTeam({
			teamId: teamA.data!.id,
			fetchOptions: { headers, onSuccess: cookieSetter(headers) },
		});
		expect(setTeam.error).toBeNull();

		const orgB = await client.organization.create({
			name: "Org B",
			slug: "org-b",
			fetchOptions: { headers, onSuccess: cookieSetter(headers) },
		});
		expect(orgB.data?.id).toBeDefined();

		const backToA = await client.organization.setActive({
			organizationId: orgA.data!.id,
			fetchOptions: { headers, onSuccess: cookieSetter(headers) },
		});
		expect(backToA.error).toBeNull();
		const resetTeam = await client.organization.setActiveTeam({
			teamId: teamA.data!.id,
			fetchOptions: { headers, onSuccess: cookieSetter(headers) },
		});
		expect(resetTeam.error).toBeNull();

		const switched = await client.organization.setActive({
			organizationId: orgB.data!.id,
			fetchOptions: { headers, onSuccess: cookieSetter(headers) },
		});
		expect(switched.error).toBeNull();

		const sessionOnB = await auth.api.getSession({ headers });
		expect(sessionOnB?.session.activeOrganizationId).toBe(orgB.data!.id);
		expect(sessionOnB?.session.activeTeamId ?? null).toBeNull();

		const returnToA = await client.organization.setActive({
			organizationId: orgA.data!.id,
			fetchOptions: { headers, onSuccess: cookieSetter(headers) },
		});
		expect(returnToA.error).toBeNull();
		const setTeamAgain = await client.organization.setActiveTeam({
			teamId: teamA.data!.id,
			fetchOptions: { headers, onSuccess: cookieSetter(headers) },
		});
		expect(setTeamAgain.error).toBeNull();

		const sameOrg = await client.organization.setActive({
			organizationId: orgA.data!.id,
			fetchOptions: { headers, onSuccess: cookieSetter(headers) },
		});
		expect(sameOrg.error).toBeNull();
		const sessionStillOnA = await auth.api.getSession({ headers });
		expect(sessionStillOnA?.session.activeTeamId).toBe(teamA.data!.id);

		const unset = await client.organization.setActive({
			organizationId: null,
			fetchOptions: { headers, onSuccess: cookieSetter(headers) },
		});
		expect(unset.error).toBeNull();
		const sessionUnset = await auth.api.getSession({ headers });
		expect(sessionUnset?.session.activeOrganizationId ?? null).toBeNull();
		expect(sessionUnset?.session.activeTeamId ?? null).toBeNull();
	});
});
