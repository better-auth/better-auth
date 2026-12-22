import type { SecondaryStorage } from "@better-auth/core/db";
import { describe, expect, it } from "vitest";
import { getTestInstance } from "../../../test-utils/test-instance";
import { organizationClient } from "../client";
import { organization } from "../organization";

function createSecondaryStorage(): SecondaryStorage {
	const values = new Map<string, string>();
	return {
		set(key, value) {
			values.set(key, value);
		},
		get(key) {
			return values.get(key) ?? null;
		},
		getAndDelete(key) {
			const value = values.get(key) ?? null;
			values.delete(key);
			return value;
		},
		increment(key) {
			const count = Number(values.get(key) ?? 0) + 1;
			values.set(key, String(count));
			return count;
		},
		delete(key) {
			values.delete(key);
		},
	};
}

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

	it("deletes the active team when sessions live only in secondary storage", async () => {
		const { auth, client, signInWithTestUser, cookieSetter } =
			await getTestInstance(
				{
					secondaryStorage: createSecondaryStorage(),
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
			name: "Secondary Team Org",
			slug: "secondary-team-org",
			fetchOptions: { headers, onSuccess: cookieSetter(headers) },
		});
		await client.organization.createTeam({
			name: "Extra Team",
			organizationId: org.data!.id,
			fetchOptions: { headers, onSuccess: cookieSetter(headers) },
		});

		const before = await auth.api.getSession({ headers });
		const activeTeamId = before?.session.activeTeamId;
		expect(activeTeamId).toBeTruthy();

		const removed = await client.organization.removeTeam({
			teamId: activeTeamId!,
			organizationId: org.data!.id,
			fetchOptions: { headers, onSuccess: cookieSetter(headers) },
		});
		expect(removed.error).toBeNull();

		const after = await auth.api.getSession({ headers });
		expect(after?.session.activeTeamId ?? null).toBeNull();
	});

	it("clears the deleted team from another session stored in secondary storage", async () => {
		const { auth, client, signInWithTestUser, cookieSetter } =
			await getTestInstance(
				{
					secondaryStorage: createSecondaryStorage(),
					session: { storeSessionInDatabase: true },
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

		const first = await signInWithTestUser();
		const second = await signInWithTestUser();
		const org = await client.organization.create({
			name: "Mirrored Team Org",
			slug: "mirrored-team-org",
			fetchOptions: {
				headers: first.headers,
				onSuccess: cookieSetter(first.headers),
			},
		});
		await client.organization.createTeam({
			name: "Extra Team",
			organizationId: org.data!.id,
			fetchOptions: {
				headers: first.headers,
				onSuccess: cookieSetter(first.headers),
			},
		});

		const firstSession = await auth.api.getSession({ headers: first.headers });
		const activeTeamId = firstSession?.session.activeTeamId;
		expect(activeTeamId).toBeTruthy();

		await client.organization.setActive({
			organizationId: org.data!.id,
			fetchOptions: {
				headers: second.headers,
				onSuccess: cookieSetter(second.headers),
			},
		});
		const setTeam = await client.organization.setActiveTeam({
			teamId: activeTeamId!,
			fetchOptions: {
				headers: second.headers,
				onSuccess: cookieSetter(second.headers),
			},
		});
		expect(setTeam.error).toBeNull();

		const removed = await client.organization.removeTeam({
			teamId: activeTeamId!,
			organizationId: org.data!.id,
			fetchOptions: {
				headers: first.headers,
				onSuccess: cookieSetter(first.headers),
			},
		});
		expect(removed.error).toBeNull();

		const other = await auth.api.getSession({ headers: second.headers });
		expect(other?.session.activeTeamId ?? null).toBeNull();
	});

	it("clears the deleted team even when afterDeleteTeam rejects", async () => {
		const { auth, client, signInWithTestUser, cookieSetter } =
			await getTestInstance(
				{
					plugins: [
						organization({
							teams: { enabled: true },
							organizationHooks: {
								afterDeleteTeam: async () => {
									throw new Error("afterDeleteTeam failed");
								},
							},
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
			name: "Hook Team Org",
			slug: "hook-team-org",
			fetchOptions: { headers, onSuccess: cookieSetter(headers) },
		});
		await client.organization.createTeam({
			name: "Extra Team",
			organizationId: org.data!.id,
			fetchOptions: { headers, onSuccess: cookieSetter(headers) },
		});
		const before = await auth.api.getSession({ headers });
		const activeTeamId = before?.session.activeTeamId;
		expect(activeTeamId).toBeTruthy();

		const removed = await client.organization.removeTeam({
			teamId: activeTeamId!,
			organizationId: org.data!.id,
			fetchOptions: { headers, onSuccess: cookieSetter(headers) },
		});
		expect(removed.error).not.toBeNull();

		const after = await auth.api.getSession({ headers });
		expect(after?.session.activeTeamId ?? null).toBeNull();
	});

	it("rejects a member who cannot delete teams", async () => {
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

		const { headers } = await signInWithTestUser();
		const org = await client.organization.create({
			name: "Permission Team Org",
			slug: "permission-team-org",
			fetchOptions: { headers, onSuccess: cookieSetter(headers) },
		});
		await client.organization.createTeam({
			name: "Extra Team",
			organizationId: org.data!.id,
			fetchOptions: { headers, onSuccess: cookieSetter(headers) },
		});
		const before = await auth.api.getSession({ headers });
		const activeTeamId = before?.session.activeTeamId;
		expect(activeTeamId).toBeTruthy();

		const memberEmail = "team-member@test.com";
		const created = await auth.api.signUpEmail({
			body: {
				email: memberEmail,
				password: "password123",
				name: "Team Member",
			},
		});
		await auth.api.addMember({
			body: {
				organizationId: org.data!.id,
				userId: created.user.id,
				role: "member",
			},
		});
		await auth.api.addTeamMember({
			body: {
				organizationId: org.data!.id,
				teamId: activeTeamId!,
				userId: created.user.id,
			},
			headers,
		});
		const { headers: memberHeaders } = await signInWithUser(
			memberEmail,
			"password123",
		);
		await client.organization.setActive({
			organizationId: org.data!.id,
			fetchOptions: {
				headers: memberHeaders,
				onSuccess: cookieSetter(memberHeaders),
			},
		});
		const memberTeam = await client.organization.setActiveTeam({
			teamId: activeTeamId!,
			fetchOptions: {
				headers: memberHeaders,
				onSuccess: cookieSetter(memberHeaders),
			},
		});
		expect(memberTeam.error).toBeNull();

		const removed = await client.organization.removeTeam({
			teamId: activeTeamId!,
			organizationId: org.data!.id,
			fetchOptions: { headers: memberHeaders },
		});
		expect(removed.error?.status).toBe(403);
		expect(removed.error?.code).toBe(
			"YOU_ARE_NOT_ALLOWED_TO_DELETE_TEAMS_IN_THIS_ORGANIZATION",
		);

		const teams = await client.organization.listTeams({
			query: { organizationId: org.data!.id },
			fetchOptions: { headers },
		});
		expect(teams.data?.some((team) => team.id === activeTeamId)).toBe(true);
	});
});
