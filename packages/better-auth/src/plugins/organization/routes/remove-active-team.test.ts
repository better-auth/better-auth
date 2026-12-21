import { describe, expect, it } from "vitest";
import { getTestInstance } from "../../../test-utils/test-instance";
import { organizationClient } from "../client";
import { organization } from "../organization";

describe("removeTeam and the active team", () => {
	it("lets an owner delete the team that is currently active", async () => {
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

		const { headers } = await signInWithTestUser();
		const org = await client.organization.create({
			name: "Active Team Org",
			slug: "active-team-org",
			fetchOptions: { headers, onSuccess: cookieSetter(headers) },
		});
		expect(org.data?.id).toBeDefined();

		const extra = await client.organization.createTeam({
			name: "Extra Team",
			organizationId: org.data!.id,
			fetchOptions: { headers, onSuccess: cookieSetter(headers) },
		});
		expect(extra.data?.id).toBeDefined();

		const before = await auth.api.getSession({ headers });
		const activeTeamId = before?.session.activeTeamId;
		expect(activeTeamId).toBeTruthy();
		expect(activeTeamId).not.toBe(extra.data!.id);

		const removed = await client.organization.removeTeam({
			teamId: activeTeamId!,
			organizationId: org.data!.id,
			fetchOptions: { headers, onSuccess: cookieSetter(headers) },
		});
		expect(removed.error).toBeNull();
		expect(removed.data?.message).toBe("Team removed successfully.");

		const teams = await client.organization.listTeams({
			query: { organizationId: org.data!.id },
			fetchOptions: { headers },
		});
		expect(teams.error).toBeNull();
		expect(teams.data?.map((team) => team.id)).toEqual([extra.data!.id]);

		const after = await auth.api.getSession({ headers });
		expect(after?.session.activeTeamId ?? null).toBeNull();
	});
});
