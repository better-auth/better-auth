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

	it("keeps a team selected while deletion is still scanning sessions", async () => {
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

		const first = await signInWithTestUser();
		const second = await signInWithTestUser();
		const org = await client.organization.create({
			name: "Switch Team Org",
			slug: "switch-team-org",
			fetchOptions: {
				headers: first.headers,
				onSuccess: cookieSetter(first.headers),
			},
		});
		const extra = await client.organization.createTeam({
			name: "Replacement Team",
			organizationId: org.data!.id,
			fetchOptions: {
				headers: first.headers,
				onSuccess: cookieSetter(first.headers),
			},
		});
		const owner = await auth.api.getSession({ headers: first.headers });
		const deletedTeamId = owner?.session.activeTeamId;
		expect(deletedTeamId).toBeTruthy();
		expect(extra.data?.id).toBeTruthy();

		await auth.api.addTeamMember({
			body: {
				organizationId: org.data!.id,
				teamId: extra.data!.id,
				userId: owner!.user.id,
			},
			headers: first.headers,
		});
		await client.organization.setActive({
			organizationId: org.data!.id,
			fetchOptions: {
				headers: second.headers,
				onSuccess: cookieSetter(second.headers),
			},
		});
		const secondTeam = await client.organization.setActiveTeam({
			teamId: deletedTeamId!,
			fetchOptions: {
				headers: second.headers,
				onSuccess: cookieSetter(second.headers),
			},
		});
		expect(secondTeam.error).toBeNull();
		const secondSession = await auth.api.getSession({
			headers: second.headers,
		});
		expect(secondSession?.session.activeTeamId).toBe(deletedTeamId);

		const context = await auth.$context;
		const listSessions = context.internalAdapter.listSessions.bind(
			context.internalAdapter,
		);
		const findSession = context.internalAdapter.findSession.bind(
			context.internalAdapter,
		);
		let switched = false;
		let staleReadPending = false;
		context.internalAdapter.listSessions = async (userId) => {
			const sessions = await listSessions(userId);
			if (
				!switched &&
				sessions.some(
					(session) =>
						session.token === secondSession!.session.token &&
						"activeTeamId" in session &&
						session.activeTeamId === deletedTeamId,
				)
			) {
				switched = true;
				const selected = await client.organization.setActiveTeam({
					teamId: extra.data!.id,
					fetchOptions: {
						headers: second.headers,
						onSuccess: cookieSetter(second.headers),
					},
				});
				expect(selected.error).toBeNull();
				// The next read of this session is the cleanup scan. Hand it the
				// team id from before the switch so a later write has to re-check.
				staleReadPending = true;
			}
			return sessions;
		};
		context.internalAdapter.findSession = async (token) => {
			const live = await findSession(token);
			if (staleReadPending && token === secondSession!.session.token && live) {
				staleReadPending = false;
				return {
					...live,
					session: {
						...live.session,
						activeTeamId: deletedTeamId,
					},
				};
			}
			return live;
		};

		const removed = await client.organization.removeTeam({
			teamId: deletedTeamId!,
			organizationId: org.data!.id,
			fetchOptions: {
				headers: first.headers,
				onSuccess: cookieSetter(first.headers),
			},
		});
		expect(removed.error).toBeNull();
		expect(switched).toBe(true);

		const stored = await findSession(secondSession!.session.token);
		expect(stored?.session.activeTeamId).toBe(extra.data!.id);
	});

	it("keeps a database session's new team when deletion writes later", async () => {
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

		const first = await signInWithTestUser();
		const second = await signInWithTestUser();
		const org = await client.organization.create({
			name: "Database Switch Org",
			slug: "database-switch-org",
			fetchOptions: {
				headers: first.headers,
				onSuccess: cookieSetter(first.headers),
			},
		});
		const extra = await client.organization.createTeam({
			name: "Replacement Team",
			organizationId: org.data!.id,
			fetchOptions: {
				headers: first.headers,
				onSuccess: cookieSetter(first.headers),
			},
		});
		const owner = await auth.api.getSession({ headers: first.headers });
		const deletedTeamId = owner?.session.activeTeamId;
		expect(deletedTeamId).toBeTruthy();

		await auth.api.addTeamMember({
			body: {
				organizationId: org.data!.id,
				teamId: extra.data!.id,
				userId: owner!.user.id,
			},
			headers: first.headers,
		});
		await client.organization.setActive({
			organizationId: org.data!.id,
			fetchOptions: {
				headers: second.headers,
				onSuccess: cookieSetter(second.headers),
			},
		});
		const secondTeam = await client.organization.setActiveTeam({
			teamId: deletedTeamId!,
			fetchOptions: {
				headers: second.headers,
				onSuccess: cookieSetter(second.headers),
			},
		});
		expect(secondTeam.error).toBeNull();
		const secondSession = await auth.api.getSession({
			headers: second.headers,
		});

		const context = await auth.$context;
		const findMany = context.adapter.findMany.bind(context.adapter);
		let switched = false;
		const switchToReplacementTeam = async () => {
			if (switched) {
				return;
			}
			switched = true;
			const selected = await client.organization.setActiveTeam({
				teamId: extra.data!.id,
				fetchOptions: {
					headers: second.headers,
					onSuccess: cookieSetter(second.headers),
				},
			});
			expect(selected.error).toBeNull();
		};
		context.adapter.findMany = (async (args) => {
			const rows = await findMany(args);
			if (
				args.model === "session" &&
				args.where?.some(
					(clause) =>
						clause.field === "activeTeamId" && clause.value === deletedTeamId,
				)
			) {
				await switchToReplacementTeam();
			}
			return rows;
		}) as typeof context.adapter.findMany;
		const removed = await client.organization.removeTeam({
			teamId: deletedTeamId!,
			organizationId: org.data!.id,
			fetchOptions: {
				headers: first.headers,
				onSuccess: cookieSetter(first.headers),
			},
		});
		expect(removed.error).toBeNull();
		expect(switched).toBe(true);

		const stored = await context.internalAdapter.findSession(
			secondSession!.session.token,
		);
		expect(stored?.session.activeTeamId).toBe(extra.data!.id);
	});

	it("does not re-read unrelated secondary-storage sessions while deleting a team", async () => {
		const { auth, client, signInWithTestUser, signInWithUser, cookieSetter } =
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

		const owner = await signInWithTestUser();
		const org = await client.organization.create({
			name: "Scan Team Org",
			slug: "scan-team-org",
			fetchOptions: {
				headers: owner.headers,
				onSuccess: cookieSetter(owner.headers),
			},
		});
		const extra = await client.organization.createTeam({
			name: "Other Team",
			organizationId: org.data!.id,
			fetchOptions: {
				headers: owner.headers,
				onSuccess: cookieSetter(owner.headers),
			},
		});
		const before = await auth.api.getSession({ headers: owner.headers });
		const deletedTeamId = before?.session.activeTeamId;
		expect(deletedTeamId).toBeTruthy();

		const memberEmail = "scan-member@test.com";
		const created = await auth.api.signUpEmail({
			body: {
				email: memberEmail,
				password: "password123",
				name: "Scan Member",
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
				teamId: extra.data!.id,
				userId: created.user.id,
			},
			headers: owner.headers,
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
			teamId: extra.data!.id,
			fetchOptions: {
				headers: memberHeaders,
				onSuccess: cookieSetter(memberHeaders),
			},
		});
		expect(memberTeam.error).toBeNull();
		const memberSession = await auth.api.getSession({ headers: memberHeaders });
		expect(memberSession?.session.activeTeamId).toBe(extra.data!.id);

		const context = await auth.$context;
		const findSession = context.internalAdapter.findSession.bind(
			context.internalAdapter,
		);
		const seenTokens = new Set<string>();
		context.internalAdapter.findSession = async (token) => {
			seenTokens.add(token);
			return findSession(token);
		};

		const removed = await client.organization.removeTeam({
			teamId: deletedTeamId!,
			organizationId: org.data!.id,
			fetchOptions: {
				headers: owner.headers,
				onSuccess: cookieSetter(owner.headers),
			},
		});
		expect(removed.error).toBeNull();
		expect(seenTokens.has(memberSession!.session.token)).toBe(false);

		const memberAfter = await auth.api.getSession({ headers: memberHeaders });
		expect(memberAfter?.session.activeTeamId).toBe(extra.data!.id);
	});

	it("clears a cached session past the first database page", async () => {
		const { auth, client, signInWithTestUser, cookieSetter } =
			await getTestInstance(
				{
					secondaryStorage: createSecondaryStorage(),
					session: { storeSessionInDatabase: true },
					advanced: { database: { defaultFindManyLimit: 1 } },
					plugins: [
						organization({
							teams: { enabled: true, allowRemovingAllTeams: true },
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
			name: "Paged Team Org",
			slug: "paged-team-org",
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
		const owner = await auth.api.getSession({ headers: first.headers });
		const deletedTeamId = owner?.session.activeTeamId;
		expect(deletedTeamId).toBeTruthy();
		await client.organization.setActive({
			organizationId: org.data!.id,
			fetchOptions: {
				headers: second.headers,
				onSuccess: cookieSetter(second.headers),
			},
		});
		const secondTeam = await client.organization.setActiveTeam({
			teamId: deletedTeamId!,
			fetchOptions: {
				headers: second.headers,
				onSuccess: cookieSetter(second.headers),
			},
		});
		expect(secondTeam.error).toBeNull();
		const secondSession = await auth.api.getSession({
			headers: second.headers,
		});
		expect(secondSession?.session.activeTeamId).toBe(deletedTeamId);

		const removed = await client.organization.removeTeam({
			teamId: deletedTeamId!,
			organizationId: org.data!.id,
			fetchOptions: {
				headers: first.headers,
				onSuccess: cookieSetter(first.headers),
			},
		});
		expect(removed.error).toBeNull();

		const stored = await (await auth.$context).internalAdapter.findSession(
			secondSession!.session.token,
		);
		expect(stored?.session.activeTeamId ?? null).toBeNull();
	});

	it("runs session update hooks when clearing a deleted team", async () => {
		const updatedTokens: string[] = [];
		const { auth, client, signInWithTestUser, cookieSetter } =
			await getTestInstance(
				{
					databaseHooks: {
						session: {
							update: {
								after: async (session) => {
									updatedTokens.push(session.token);
								},
							},
						},
					},
					plugins: [organization({ teams: { enabled: true } })],
				},
				{
					clientOptions: {
						plugins: [organizationClient({ teams: { enabled: true } })],
					},
				},
			);

		const { headers } = await signInWithTestUser();
		const org = await client.organization.create({
			name: "Hook Session Org",
			slug: "hook-session-org",
			fetchOptions: { headers, onSuccess: cookieSetter(headers) },
		});
		await client.organization.createTeam({
			name: "Extra Team",
			organizationId: org.data!.id,
			fetchOptions: { headers, onSuccess: cookieSetter(headers) },
		});
		const before = await auth.api.getSession({ headers });
		const deletedTeamId = before?.session.activeTeamId;
		expect(deletedTeamId).toBeTruthy();
		updatedTokens.length = 0;

		const removed = await client.organization.removeTeam({
			teamId: deletedTeamId!,
			organizationId: org.data!.id,
			fetchOptions: { headers, onSuccess: cookieSetter(headers) },
		});
		expect(removed.error).toBeNull();
		expect(updatedTokens).toContain(before!.session.token);
	});

	it("keeps a team selected while the cleanup write is in flight", async () => {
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

		const first = await signInWithTestUser();
		const second = await signInWithTestUser();
		const org = await client.organization.create({
			name: "Write Race Org",
			slug: "write-race-org",
			fetchOptions: {
				headers: first.headers,
				onSuccess: cookieSetter(first.headers),
			},
		});
		const extra = await client.organization.createTeam({
			name: "Replacement Team",
			organizationId: org.data!.id,
			fetchOptions: {
				headers: first.headers,
				onSuccess: cookieSetter(first.headers),
			},
		});
		const owner = await auth.api.getSession({ headers: first.headers });
		const deletedTeamId = owner?.session.activeTeamId;
		expect(deletedTeamId).toBeTruthy();

		await auth.api.addTeamMember({
			body: {
				organizationId: org.data!.id,
				teamId: extra.data!.id,
				userId: owner!.user.id,
			},
			headers: first.headers,
		});
		await client.organization.setActive({
			organizationId: org.data!.id,
			fetchOptions: {
				headers: second.headers,
				onSuccess: cookieSetter(second.headers),
			},
		});
		const secondTeam = await client.organization.setActiveTeam({
			teamId: deletedTeamId!,
			fetchOptions: {
				headers: second.headers,
				onSuccess: cookieSetter(second.headers),
			},
		});
		expect(secondTeam.error).toBeNull();
		const secondSession = await auth.api.getSession({
			headers: second.headers,
		});

		const context = await auth.$context;
		const updateSession = context.internalAdapter.updateSession.bind(
			context.internalAdapter,
		);
		let switched = false;
		context.internalAdapter.updateSession = async (token, data, guard) => {
			if (
				!switched &&
				token === secondSession!.session.token &&
				data.activeTeamId === null
			) {
				switched = true;
				const selected = await client.organization.setActiveTeam({
					teamId: extra.data!.id,
					fetchOptions: {
						headers: second.headers,
						onSuccess: cookieSetter(second.headers),
					},
				});
				expect(selected.error).toBeNull();
			}
			return updateSession(token, data, guard);
		};

		const removed = await client.organization.removeTeam({
			teamId: deletedTeamId!,
			organizationId: org.data!.id,
			fetchOptions: {
				headers: first.headers,
				onSuccess: cookieSetter(first.headers),
			},
		});
		expect(removed.error).toBeNull();
		expect(switched).toBe(true);

		const stored = await context.internalAdapter.findSession(
			secondSession!.session.token,
		);
		expect(stored?.session.activeTeamId).toBe(extra.data!.id);
	});

	it("clears every matching session when an earlier page leaves the deleted team", async () => {
		const { auth, client, signInWithTestUser, cookieSetter } =
			await getTestInstance(
				{
					advanced: { database: { defaultFindManyLimit: 1 } },
					plugins: [
						organization({
							teams: { enabled: true, allowRemovingAllTeams: true },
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
		const third = await signInWithTestUser();
		const org = await client.organization.create({
			name: "Skip Page Org",
			slug: "skip-page-org",
			fetchOptions: {
				headers: first.headers,
				onSuccess: cookieSetter(first.headers),
			},
		});
		const extra = await client.organization.createTeam({
			name: "Replacement Team",
			organizationId: org.data!.id,
			fetchOptions: {
				headers: first.headers,
				onSuccess: cookieSetter(first.headers),
			},
		});
		const owner = await auth.api.getSession({ headers: first.headers });
		const deletedTeamId = owner?.session.activeTeamId;
		expect(deletedTeamId).toBeTruthy();

		await auth.api.addTeamMember({
			body: {
				organizationId: org.data!.id,
				teamId: extra.data!.id,
				userId: owner!.user.id,
			},
			headers: first.headers,
		});

		for (const headers of [second.headers, third.headers]) {
			await client.organization.setActive({
				organizationId: org.data!.id,
				fetchOptions: {
					headers,
					onSuccess: cookieSetter(headers),
				},
			});
			const selected = await client.organization.setActiveTeam({
				teamId: deletedTeamId!,
				fetchOptions: {
					headers,
					onSuccess: cookieSetter(headers),
				},
			});
			expect(selected.error).toBeNull();
		}

		const secondSession = await auth.api.getSession({
			headers: second.headers,
		});
		const thirdSession = await auth.api.getSession({
			headers: third.headers,
		});
		expect(secondSession?.session.activeTeamId).toBe(deletedTeamId);
		expect(thirdSession?.session.activeTeamId).toBe(deletedTeamId);

		const context = await auth.$context;
		const findMany = context.adapter.findMany.bind(context.adapter);
		let shifted = false;
		context.adapter.findMany = (async (args) => {
			const rows = await findMany(args);
			if (
				!shifted &&
				args.model === "session" &&
				args.where?.some(
					(clause) =>
						clause.field === "activeTeamId" && clause.value === deletedTeamId,
				) &&
				rows.length > 0
			) {
				shifted = true;
				const leaving = rows[0] as { token?: string };
				const leavingHeaders =
					leaving.token === secondSession!.session.token
						? second.headers
						: leaving.token === thirdSession!.session.token
							? third.headers
							: first.headers;
				const selected = await client.organization.setActiveTeam({
					teamId: extra.data!.id,
					fetchOptions: {
						headers: leavingHeaders,
						onSuccess: cookieSetter(leavingHeaders),
					},
				});
				expect(selected.error).toBeNull();
			}
			return rows;
		}) as typeof context.adapter.findMany;

		const removed = await client.organization.removeTeam({
			teamId: deletedTeamId!,
			organizationId: org.data!.id,
			fetchOptions: {
				headers: first.headers,
				onSuccess: cookieSetter(first.headers),
			},
		});
		expect(removed.error).toBeNull();
		expect(shifted).toBe(true);

		const remaining = await Promise.all(
			[first.headers, second.headers, third.headers].map(async (headers) =>
				auth.api.getSession({ headers }),
			),
		);
		for (const session of remaining) {
			expect(session?.session.activeTeamId ?? null).not.toBe(deletedTeamId);
		}
	});

	it("finishes deleting a team when the session page size is zero", async () => {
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
			name: "Zero Page Org",
			slug: "zero-page-org",
			fetchOptions: { headers, onSuccess: cookieSetter(headers) },
		});
		await client.organization.createTeam({
			name: "Extra Team",
			organizationId: org.data!.id,
			fetchOptions: { headers, onSuccess: cookieSetter(headers) },
		});
		const before = await auth.api.getSession({ headers });
		const deletedTeamId = before?.session.activeTeamId;
		expect(deletedTeamId).toBeTruthy();

		const context = await auth.$context;
		const options = context.options as typeof context.options & {
			advanced?: { database?: { defaultFindManyLimit?: number } };
		};
		options.advanced = {
			...options.advanced,
			database: {
				...options.advanced?.database,
				defaultFindManyLimit: 0,
			},
		};

		const removed = await client.organization.removeTeam({
			teamId: deletedTeamId!,
			organizationId: org.data!.id,
			fetchOptions: { headers, onSuccess: cookieSetter(headers) },
		});
		expect(removed.error).toBeNull();

		const after = await auth.api.getSession({ headers });
		expect(after?.session.activeTeamId ?? null).toBeNull();
	});
});
