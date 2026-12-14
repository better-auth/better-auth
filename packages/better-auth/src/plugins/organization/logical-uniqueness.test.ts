import type { BetterAuthOptions } from "@better-auth/core";
import { runWithTransaction } from "@better-auth/core/context";
import type { SecondaryStorage } from "@better-auth/core/db";
import type { DBAdapter } from "@better-auth/core/db/adapter";
import { memoryAdapter } from "@better-auth/memory-adapter";
import { getTestInstance } from "better-auth/test";
import { describe, expect, it, vi } from "vitest";
import { parseSetCookieHeader } from "../../cookies";
import { createSecondaryStorage } from "../../test-utils/fixtures/verification";
import { createAccessControl } from "../access";
import { defaultStatements } from "./access/statement";
import { ORGANIZATION_ERROR_CODES } from "./error-codes";
import { organization } from "./organization";

const ac = createAccessControl({
	...defaultStatements,
	project: ["create", "read", "update", "delete"],
});

const acRoles = {
	owner: ac.newRole({
		...defaultStatements,
		project: ["create", "read", "update", "delete"],
	}),
	admin: ac.newRole({
		...defaultStatements,
		project: ["create", "read", "update"],
	}),
	member: ac.newRole({
		project: ["read"],
	}),
};

/**
 * Tables for a memory adapter. Unlike in-memory SQLite, its open transactions
 * do not block writes made outside them.
 */
function emptyStore(...pluginModels: string[]) {
	const models = [
		"user",
		"session",
		"account",
		"verification",
		"organization",
		"member",
		"invitation",
		...pluginModels,
	];
	return Object.fromEntries(models.map((model) => [model, []])) as Record<
		string,
		Record<string, unknown>[]
	>;
}

const verifyNewUsers: BetterAuthOptions["databaseHooks"] = {
	user: {
		create: {
			before: async (user) => ({ data: { ...user, emailVerified: true } }),
		},
	},
};

const alreadyMember = {
	status: "BAD_REQUEST",
	body: {
		code: ORGANIZATION_ERROR_CODES.USER_IS_ALREADY_A_MEMBER_OF_THIS_ORGANIZATION
			.code,
	},
};
const teamLimitReached = {
	status: "FORBIDDEN",
	body: { code: ORGANIZATION_ERROR_CODES.TEAM_MEMBER_LIMIT_REACHED.code },
};
const orgLimitReached = {
	status: "FORBIDDEN",
	body: {
		code: ORGANIZATION_ERROR_CODES.ORGANIZATION_MEMBERSHIP_LIMIT_REACHED.code,
	},
};

const findMemberRows = (
	db: DBAdapter,
	organizationId: string,
	userId: string,
) =>
	db.findMany<{ id: string; role: string }>({
		model: "member",
		where: [
			{ field: "organizationId", value: organizationId },
			{ field: "userId", value: userId },
		],
		limit: 200,
	});
const findTeamMemberRows = (db: DBAdapter, teamId: string, userId: string) =>
	db.findMany<{ id: string }>({
		model: "teamMember",
		where: [
			{ field: "teamId", value: teamId },
			{ field: "userId", value: userId },
		],
		limit: 200,
	});
const findInvitationStatus = async (db: DBAdapter, invitationId: string) =>
	(
		await db.findOne<{ status: string }>({
			model: "invitation",
			where: [{ field: "id", value: invitationId }],
		})
	)?.status;
const findTeamMemberCount = async (db: DBAdapter, teamId: string) =>
	(
		await db.findOne<{ memberCount: number }>({
			model: "team",
			where: [{ field: "id", value: teamId }],
		})
	)?.memberCount;

/**
 * Inserts a competing "admin" member row for `userId` right before the next
 * member insert for that user, so the route's pre-check has already passed.
 */
function injectCompetingMember(
	adapter: Pick<DBAdapter, "create">,
	data: {
		organizationId: string;
		userId: string;
		competitorUserId?: string;
		createdAtOffsetMs?: number;
	},
) {
	const originalCreate = adapter.create.bind(adapter);
	const competitor: { id?: string } = {};
	const spy = vi.spyOn(adapter, "create").mockImplementation((async (
		args: Parameters<typeof originalCreate>[0],
	) => {
		if (
			args.model === "member" &&
			(args.data as { userId?: string }).userId === data.userId &&
			!competitor.id
		) {
			const competing = await originalCreate<
				Record<string, unknown>,
				{ id: string }
			>({
				model: "member",
				data: {
					organizationId: data.organizationId,
					userId: data.competitorUserId ?? data.userId,
					role: "admin",
					createdAt: new Date(Date.now() + (data.createdAtOffsetMs ?? 0)),
				},
			});
			competitor.id = competing.id;
		}
		return originalCreate(args);
	}) as typeof originalCreate);
	return { spy, competitor };
}

async function seedPreExistingTeamSeat(
	db: DBAdapter,
	teamId: string,
	userId: string,
) {
	const seat = await db.create<{ id: string }>({
		model: "teamMember",
		data: { teamId, userId, createdAt: new Date() },
	});
	await db.update({
		model: "team",
		where: [{ field: "id", value: teamId }],
		update: { memberCount: 1 },
	});
	return seat;
}

describe("organization membership logical uniqueness", () => {
	it("deletes a losing addMember insert when a concurrent row lands after pre-check", async () => {
		let afterAddMemberCount = 0;
		const { auth, signInWithTestUser, db } = await getTestInstance({
			plugins: [
				organization({
					organizationHooks: {
						afterAddMember: async () => {
							afterAddMemberCount++;
						},
					},
				}),
			],
		});

		const { headers } = await signInWithTestUser();
		const org = await auth.api.createOrganization({
			headers,
			body: { name: "Race Org", slug: "race-org" },
		});
		const { user } = await auth.api.signUpEmail({
			body: {
				email: "race-member@example.com",
				password: "password123",
				name: "Race Member",
			},
		});

		// Reset hook count after createOrganization added the founding owner.
		afterAddMemberCount = 0;

		const { spy, competitor } = injectCompetingMember(
			(await auth.$context).adapter,
			{
				organizationId: org!.id,
				userId: user.id,
				createdAtOffsetMs: 10_000,
			},
		);
		try {
			await expect(
				auth.api.addMember({
					body: { organizationId: org!.id, userId: user.id, role: "member" },
				}),
			).rejects.toMatchObject(alreadyMember);
		} finally {
			spy.mockRestore();
		}

		expect(afterAddMemberCount).toBe(0);
		const storedMembers = await findMemberRows(db, org!.id, user.id);
		expect(storedMembers).toHaveLength(1);
		expect(storedMembers[0]!.id).toBe(competitor.id);
		expect(storedMembers[0]!.role).toBe("admin");
	});

	it("deletes all losing transactional createMember inserts after commit even when multiple users conflict", async () => {
		const { auth, signInWithTestUser, db } = await getTestInstance({
			database: memoryAdapter(emptyStore(), { debugLogs: false }),
			plugins: [organization()],
		});

		const { headers } = await signInWithTestUser();
		const org = await auth.api.createOrganization({
			headers,
			body: { name: "Delayed Commit Org", slug: "delayed-commit-org" },
		});
		const users: { id: string }[] = [];
		for (const i of [1, 2]) {
			const { user } = await auth.api.signUpEmail({
				body: {
					email: `delayed-commit-${i}@example.com`,
					password: "password123",
					name: `Delayed Commit ${i}`,
				},
			});
			users.push(user);
		}
		const addMember = (userId: string, role: "member" | "admin") =>
			auth.api.addMember({
				body: { organizationId: org!.id, userId, role },
			});

		const inserted = Promise.withResolvers<void>();
		const commit = Promise.withResolvers<void>();
		// B adds two members inside one outer transaction and pauses before commit.
		const txPromise = runWithTransaction(
			(await auth.$context).adapter,
			async () => {
				for (const user of users) {
					await addMember(user.id, "member");
				}
				inserted.resolve();
				await commit.promise;
			},
		);
		await inserted.promise;

		// A inserts both users outside the transaction and succeeds first.
		const winners: Awaited<ReturnType<typeof addMember>>[] = [];
		for (const user of users) {
			winners.push(await addMember(user.id, "admin"));
		}

		// B now commits; BOTH queued after-commit checks must run and clean up.
		commit.resolve();
		await expect(txPromise).rejects.toMatchObject(alreadyMember);

		for (const [i, user] of users.entries()) {
			const stored = await findMemberRows(db, org!.id, user.id);
			expect(stored).toHaveLength(1);
			expect(stored[0]!.id).toBe(winners[i]!.id);
			expect(stored[0]!.role).toBe("admin");
		}
	});

	it("rejects acceptInvitation for an existing member and keeps the invitation pending", async () => {
		let beforeAcceptCount = 0;
		let afterAcceptCount = 0;
		const { auth, signInWithTestUser, signInWithUser, db } =
			await getTestInstance({
				databaseHooks: verifyNewUsers,
				plugins: [
					organization({
						async sendInvitationEmail() {},
						organizationHooks: {
							beforeAcceptInvitation: async () => {
								beforeAcceptCount++;
							},
							afterAcceptInvitation: async () => {
								afterAcceptCount++;
							},
						},
					}),
				],
			});

		const { headers: ownerHeaders } = await signInWithTestUser();
		const org = await auth.api.createOrganization({
			headers: ownerHeaders,
			body: { name: "Invite Org", slug: "invite-org" },
		});
		const inviteeEmail = "existing-member@example.com";
		const invitation = await auth.api.createInvitation({
			headers: ownerHeaders,
			body: { email: inviteeEmail, role: "member", organizationId: org!.id },
		});

		const { user } = await auth.api.signUpEmail({
			body: { email: inviteeEmail, password: "password123", name: "Invitee" },
		});
		await auth.api.addMember({
			body: { organizationId: org!.id, userId: user.id, role: "admin" },
		});

		const { headers: inviteeHeaders } = await signInWithUser(
			inviteeEmail,
			"password123",
		);
		await expect(
			auth.api.acceptInvitation({
				headers: inviteeHeaders,
				body: { invitationId: invitation.id },
			}),
		).rejects.toMatchObject(alreadyMember);

		expect(beforeAcceptCount).toBe(0);
		expect(afterAcceptCount).toBe(0);
		expect(await findInvitationStatus(db, invitation.id)).toBe("pending");
		const storedMembers = await findMemberRows(db, org!.id, user.id);
		expect(storedMembers).toHaveLength(1);
		expect(storedMembers[0]!.role).toBe("admin");
	});

	it("cleans up losing acceptInvitation insert and restores session and team state on late failure", async () => {
		const store: Record<string, Record<string, unknown>[]> = {
			user: [],
			session: [],
			account: [],
			verification: [],
			organization: [],
			member: [],
			invitation: [],
			team: [],
			teamMember: [],
		};

		const { auth, signInWithTestUser, signInWithUser, db } =
			await getTestInstance({
				database: memoryAdapter(store, { debugLogs: false }),
				databaseHooks: {
					user: {
						create: {
							before: async (user) => ({
								data: { ...user, emailVerified: true },
							}),
						},
					},
				},
				plugins: [
					organization({
						teams: { enabled: true },
						async sendInvitationEmail() {},
					}),
				],
			});

		const { headers: ownerHeaders } = await signInWithTestUser();
		const org = await auth.api.createOrganization({
			headers: ownerHeaders,
			body: { name: "Tx Invite Org", slug: "tx-invite-org" },
		});
		const team = await auth.api.createTeam({
			headers: ownerHeaders,
			body: { name: "Core Team", organizationId: org!.id },
		});

		// Case 1: Competing member row arrives right before acceptInvitation's create.
		const inviteeEmail = "tx-race@example.com";
		const invitation = await auth.api.createInvitation({
			headers: ownerHeaders,
			body: {
				email: inviteeEmail,
				role: "member",
				organizationId: org!.id,
				teamId: team.id,
			},
		});
		const { user } = await auth.api.signUpEmail({
			body: {
				email: inviteeEmail,
				password: "password123",
				name: "Tx Race User",
			},
		});
		const { headers: inviteeHeaders } = await signInWithUser(
			inviteeEmail,
			"password123",
		);

		const ctx = await auth.$context;
		const originalCreate = ctx.adapter.create.bind(ctx.adapter);
		let competingId: string | undefined;
		const createSpy = vi
			.spyOn(ctx.adapter, "create")
			.mockImplementation((async (
				args: Parameters<typeof originalCreate>[0],
			) => {
				if (
					args.model === "member" &&
					(args.data as { userId?: string }).userId === user.id &&
					!competingId
				) {
					const competing = await originalCreate<
						{
							organizationId: string;
							userId: string;
							role: string;
							createdAt: Date;
						},
						{ id: string }
					>({
						model: "member",
						data: {
							organizationId: org!.id,
							userId: user.id,
							role: "admin",
							createdAt: new Date(),
						},
					});
					competingId = competing.id;
				}
				return originalCreate(args);
			}) as typeof originalCreate);

		try {
			await expect(
				auth.api.acceptInvitation({
					headers: inviteeHeaders,
					body: { invitationId: invitation.id },
				}),
			).rejects.toMatchObject({
				status: "BAD_REQUEST",
				body: {
					code: ORGANIZATION_ERROR_CODES
						.USER_IS_ALREADY_A_MEMBER_OF_THIS_ORGANIZATION.code,
				},
			});
		} finally {
			createSpy.mockRestore();
		}

		const members = await db.findMany<{ id: string; role: string }>({
			model: "member",
			where: [
				{ field: "organizationId", value: org!.id },
				{ field: "userId", value: user.id },
			],
		});
		expect(members).toHaveLength(1);
		expect(members[0]!.id).toBe(competingId);
		expect(members[0]!.role).toBe("admin");
		expect(
			await db.findMany({
				model: "teamMember",
				where: [{ field: "userId", value: user.id }],
			}),
		).toHaveLength(0);
		expect(
			(
				await db.findOne<{ status: string }>({
					model: "invitation",
					where: [{ field: "id", value: invitation.id }],
				})
			)?.status,
		).toBe("pending");

		// Case 2: Team transaction commits and setActiveTeam persists, then
		// setActiveOrganization fails -> activeTeamId, teamMember, and member are all rolled back.
		const invitee2Email = "tx-late-fail@example.com";
		const invitation2 = await auth.api.createInvitation({
			headers: ownerHeaders,
			body: {
				email: invitee2Email,
				role: "member",
				organizationId: org!.id,
				teamId: team.id,
			},
		});
		const { user: user2 } = await auth.api.signUpEmail({
			body: {
				email: invitee2Email,
				password: "password123",
				name: "Late Fail User",
			},
		});
		const { headers: invitee2Headers } = await signInWithUser(
			invitee2Email,
			"password123",
		);
		const originalUpdateSession = ctx.internalAdapter.updateSession.bind(
			ctx.internalAdapter,
		);
		let sawRealActiveTeamWrite = false;
		const updateSessionSpy = vi
			.spyOn(ctx.internalAdapter, "updateSession")
			.mockImplementation(async (token, data) => {
				if ("activeOrganizationId" in data && data.activeOrganizationId) {
					throw new Error("simulated session update failure");
				}
				if ("activeTeamId" in data && data.activeTeamId === team.id) {
					sawRealActiveTeamWrite = true;
				}
				return originalUpdateSession(token, data);
			});

		try {
			await expect(
				auth.api.acceptInvitation({
					headers: invitee2Headers,
					body: { invitationId: invitation2.id },
				}),
			).rejects.toThrow("simulated session update failure");
		} finally {
			updateSessionSpy.mockRestore();
		}

		expect(sawRealActiveTeamWrite).toBe(true);
		const user2Session = await db.findOne<{
			activeTeamId?: string | null;
			activeOrganizationId?: string | null;
		}>({
			model: "session",
			where: [{ field: "userId", value: user2.id }],
		});
		expect(user2Session?.activeTeamId ?? null).toBeNull();
		expect(user2Session?.activeOrganizationId ?? null).toBeNull();

		expect(
			await db.findMany({
				model: "member",
				where: [
					{ field: "organizationId", value: org!.id },
					{ field: "userId", value: user2.id },
				],
			}),
		).toHaveLength(0);
		expect(
			await db.findMany({
				model: "teamMember",
				where: [{ field: "userId", value: user2.id }],
			}),
		).toHaveLength(0);
		expect(
			(
				await db.findOne<{ status: string }>({
					model: "invitation",
					where: [{ field: "id", value: invitation2.id }],
				})
			)?.status,
		).toBe("pending");
	});

	it("does not expose organization membership while team capacity is checked on acceptInvitation", async () => {
		let concurrentChecksError: unknown = null;
		let ranConcurrentChecks = false;
		let orgId = "";
		let inviteeHeaders!: Headers;

		const { auth, signInWithTestUser, signInWithUser, db } =
			await getTestInstance({
				databaseHooks: verifyNewUsers,
				plugins: [
					organization({
						teams: {
							enabled: true,
							maximumMembersPerTeam: async ({ organizationId }) => {
								if (organizationId === orgId && inviteeHeaders) {
									ranConcurrentChecks = true;
									try {
										await expect(
											auth.api.listMembers({
												headers: inviteeHeaders,
												query: { organizationId },
											}),
										).rejects.toMatchObject({
											status: "FORBIDDEN",
											body: {
												code: ORGANIZATION_ERROR_CODES
													.YOU_ARE_NOT_A_MEMBER_OF_THIS_ORGANIZATION.code,
											},
										});
										await expect(
											auth.api.getFullOrganization({
												headers: inviteeHeaders,
												query: { organizationId },
											}),
										).rejects.toMatchObject({
											status: "FORBIDDEN",
											body: {
												code: ORGANIZATION_ERROR_CODES
													.USER_IS_NOT_A_MEMBER_OF_THE_ORGANIZATION.code,
											},
										});
										await expect(
											auth.api.createInvitation({
												headers: inviteeHeaders,
												body: {
													email: "side-invite@example.com",
													role: "member",
													organizationId,
												},
											}),
										).rejects.toMatchObject({
											status: "BAD_REQUEST",
											body: {
												code: ORGANIZATION_ERROR_CODES.MEMBER_NOT_FOUND.code,
											},
										});
									} catch (error) {
										concurrentChecksError = error;
									}
								}
								return 1;
							},
						},
						async sendInvitationEmail() {},
					}),
				],
			});

		const { headers: ownerHeaders, user: owner } = await signInWithTestUser();
		const org = await auth.api.createOrganization({
			headers: ownerHeaders,
			body: { name: "Full Team Org", slug: "full-team-org" },
		});
		orgId = org!.id;

		const team = await auth.api.createTeam({
			headers: ownerHeaders,
			body: { name: "Capped Team", organizationId: org!.id },
		});

		const inviteeEmail = "capped-invitee@example.com";
		const invitation = await auth.api.createInvitation({
			headers: ownerHeaders,
			body: {
				email: inviteeEmail,
				role: "admin",
				organizationId: org!.id,
				teamId: team.id,
			},
		});
		// Fill the team after the invitation is issued.
		await auth.api.addTeamMember({
			headers: ownerHeaders,
			body: { teamId: team.id, userId: owner.id, organizationId: org!.id },
		});
		const { user: invitee } = await auth.api.signUpEmail({
			body: {
				email: inviteeEmail,
				password: "password123",
				name: "Capped Invitee",
			},
		});
		inviteeHeaders = (await signInWithUser(inviteeEmail, "password123"))
			.headers;

		await expect(
			auth.api.acceptInvitation({
				headers: inviteeHeaders,
				body: { invitationId: invitation.id },
			}),
		).rejects.toMatchObject(teamLimitReached);

		expect(ranConcurrentChecks).toBe(true);
		if (concurrentChecksError) {
			throw concurrentChecksError;
		}
		expect(await findMemberRows(db, org!.id, invitee.id)).toHaveLength(0);
		expect(await findInvitationStatus(db, invitation.id)).toBe("pending");
	});

	it("undoes only team seats acquired by a failed acceptInvitation on non-transactional adapters and preserves pre-existing seats", async () => {
		const { auth, signInWithTestUser, signInWithUser, db } =
			await getTestInstance({
				database: memoryAdapter(emptyStore("team", "teamMember"), {
					debugLogs: false,
				}),
				databaseHooks: verifyNewUsers,
				plugins: [
					organization({
						teams: {
							enabled: true,
							maximumMembersPerTeam: 1,
						},
						async sendInvitationEmail() {},
					}),
				],
			});

		const ctx = await auth.$context;
		// Simulate a non-transactional adapter where writes persist immediately.
		const origTxConfig = ctx.adapter.options?.adapterConfig.transaction;
		if (ctx.adapter.options?.adapterConfig) {
			ctx.adapter.options.adapterConfig.transaction = false;
		}
		const txSpy = vi
			.spyOn(ctx.adapter, "transaction")
			.mockImplementation(async (cb) => cb(ctx.adapter));

		try {
			const { headers: ownerHeaders, user: owner } = await signInWithTestUser();
			const org = await auth.api.createOrganization({
				headers: ownerHeaders,
				body: { name: "NonTx Teams Org", slug: "nontx-teams-org" },
			});
			const createTeam = (name: string) =>
				auth.api.createTeam({
					headers: ownerHeaders,
					body: { name, organizationId: org!.id },
				});
			const inviteToTeams = (email: string, teamIds: string[]) =>
				auth.api.createInvitation({
					headers: ownerHeaders,
					body: {
						email,
						role: "member",
						organizationId: org!.id,
						teamId: teamIds,
					},
				});
			const signUpAndSignIn = async (email: string) => {
				const { user } = await auth.api.signUpEmail({
					body: { email, password: "password123", name: email },
				});
				const { headers } = await signInWithUser(email, "password123");
				return { user, headers };
			};
			const openTeam = await createTeam("Open Team");
			const fullTeam = await createTeam("Full Team");

			// Case 1: Multi-team invitation where team 1 admits and team 2 fills before accept.
			const email1 = "nontx-full@example.com";
			const inv1 = await inviteToTeams(email1, [openTeam.id, fullTeam.id]);
			await auth.api.addTeamMember({
				headers: ownerHeaders,
				body: {
					teamId: fullTeam.id,
					userId: owner.id,
					organizationId: org!.id,
				},
			});
			const user1 = await signUpAndSignIn(email1);

			await expect(
				auth.api.acceptInvitation({
					headers: user1.headers,
					body: { invitationId: inv1.id },
				}),
			).rejects.toMatchObject(teamLimitReached);

			expect(await findMemberRows(db, org!.id, user1.user.id)).toHaveLength(0);
			expect(
				await findTeamMemberRows(db, openTeam.id, user1.user.id),
			).toHaveLength(0);
			expect(await findTeamMemberCount(db, openTeam.id)).toBe(0);

			// Case 2: Pre-existing seat in openTeam survives when createMember loses a
			// uniqueness race, while the newly acquired seat in secondOpenTeam is undone.
			const secondOpenTeam = await createTeam("Second Open Team");
			const email2 = "nontx-race-seat@example.com";
			const inv2 = await inviteToTeams(email2, [
				openTeam.id,
				secondOpenTeam.id,
			]);
			const user2 = await signUpAndSignIn(email2);

			// Pre-create a teamMember in openTeam only (capacity 1, so user2 already holds it).
			const existingTeamRow = await db.create<{ id: string }>({
				model: "teamMember",
				data: {
					teamId: openTeam.id,
					userId: user2.user.id,
					createdAt: new Date(),
				},
			});
			await db.update({
				model: "team",
				where: [{ field: "id", value: openTeam.id }],
				update: { memberCount: 1 },
			});

			const { spy: createSpy } = injectCompetingMember(ctx.adapter, {
				organizationId: org!.id,
				userId: user2.user.id,
			});
			try {
				await expect(
					auth.api.acceptInvitation({
						headers: user2.headers,
						body: { invitationId: inv2.id },
					}),
				).rejects.toMatchObject(alreadyMember);
			} finally {
				createSpy.mockRestore();
			}

			// Pre-existing openTeam seat must survive; newly acquired secondOpenTeam seat must be undone.
			const remainingOpenSeats = await findTeamMemberRows(
				db,
				openTeam.id,
				user2.user.id,
			);
			expect(remainingOpenSeats.map((row) => row.id)).toEqual([
				existingTeamRow.id,
			]);
			expect(await findTeamMemberCount(db, openTeam.id)).toBe(1);
			expect(
				await findTeamMemberRows(db, secondOpenTeam.id, user2.user.id),
			).toHaveLength(0);
			expect(await findTeamMemberCount(db, secondOpenTeam.id)).toBe(0);
		} finally {
			txSpy.mockRestore();
			if (ctx.adapter.options?.adapterConfig && origTxConfig !== undefined) {
				ctx.adapter.options.adapterConfig.transaction = origTxConfig;
			}
		}
	});

	it("removes every pre-existing duplicate member row while preserving a concurrent re-admission", async () => {
		let reAdmittedMemberId: string | undefined;
		let reAdmittedTeamMemberId: string | undefined;
		let orgId = "";
		let teamId = "";
		let targetUserId = "";
		let dbRef: Awaited<ReturnType<typeof getTestInstance>>["db"];

		const instance = await getTestInstance({
			advanced: { database: { defaultFindManyLimit: 2 } },
			plugins: [
				organization({
					teams: { enabled: true },
					organizationHooks: {
						beforeRemoveMember: async () => {
							// Simulate an authorized re-admission occurring after the
							// removal snapshot was captured.
							const newMember = await dbRef.create<{ id: string }>({
								model: "member",
								data: {
									organizationId: orgId,
									userId: targetUserId,
									role: "member",
									createdAt: new Date(),
								},
							});
							reAdmittedMemberId = newMember.id;
							const newTeamMember = await dbRef.create<{ id: string }>({
								model: "teamMember",
								data: {
									teamId,
									userId: targetUserId,
									createdAt: new Date(),
								},
							});
							reAdmittedTeamMemberId = newTeamMember.id;
						},
					},
				}),
			],
		});
		dbRef = instance.db;
		const { auth, signInWithTestUser, db } = instance;

		const { headers: ownerHeaders } = await signInWithTestUser();
		const org = await auth.api.createOrganization({
			headers: ownerHeaders,
			body: { name: "Snapshot Org", slug: "snapshot-org" },
		});
		orgId = org!.id;
		const team = await auth.api.createTeam({
			headers: ownerHeaders,
			body: { name: "Snapshot Team", organizationId: orgId },
		});
		teamId = team.id;

		const { user } = await auth.api.signUpEmail({
			body: {
				email: "dup-remove@example.com",
				password: "password123",
				name: "Dup Remove",
			},
		});
		targetUserId = user.id;

		// Seed 3 duplicate member rows (exceeding defaultFindManyLimit: 2).
		const seededIds: string[] = [];
		for (let i = 0; i < 3; i++) {
			const row = await db.create<{ id: string }>({
				model: "member",
				data: {
					organizationId: orgId,
					userId: targetUserId,
					role: "member",
					createdAt: new Date(Date.now() + i),
				},
			});
			seededIds.push(row.id);
		}

		await auth.api.removeMember({
			headers: ownerHeaders,
			body: { organizationId: orgId, memberIdOrEmail: seededIds[0]! },
		});

		const remainingMembers = await findMemberRows(db, orgId, targetUserId);
		expect(remainingMembers.map((m) => m.id)).toEqual([reAdmittedMemberId]);
		const remainingTeamMembers = await findTeamMemberRows(
			db,
			teamId,
			targetUserId,
		);
		expect(remainingTeamMembers.map((tm) => tm.id)).toEqual([
			reAdmittedTeamMemberId,
		]);
	});

	it("protects owner invariants when duplicate member rows exist on removeMember, leaveOrganization, and updateMemberRole", async () => {
		const { auth, signInWithTestUser, signInWithUser, db } =
			await getTestInstance({
				advanced: { database: { defaultFindManyLimit: 2 } },
				plugins: [organization()],
			});

		const { headers: ownerHeaders, user: ownerUser } =
			await signInWithTestUser();
		const org = await auth.api.createOrganization({
			headers: ownerHeaders,
			body: { name: "Owner Guard Org", slug: "owner-guard-org" },
		});
		const originalOwnerMember = await db.findOne<{ id: string }>({
			model: "member",
			where: [
				{ field: "organizationId", value: org!.id },
				{ field: "userId", value: ownerUser.id },
			],
		});

		// Seed a duplicate owner row AND a duplicate member row for the sole owner.
		await db.create({
			model: "member",
			data: {
				organizationId: org!.id,
				userId: ownerUser.id,
				role: "owner",
				createdAt: new Date(),
			},
		});
		const ownerMemberRow = await db.create<{ id: string }>({
			model: "member",
			data: {
				organizationId: org!.id,
				userId: ownerUser.id,
				role: "member",
				createdAt: new Date(),
			},
		});

		// Sole owner with two owner rows still cannot leave.
		await expect(
			auth.api.leaveOrganization({
				headers: ownerHeaders,
				body: { organizationId: org!.id },
			}),
		).rejects.toMatchObject({
			status: "BAD_REQUEST",
			body: {
				code: ORGANIZATION_ERROR_CODES
					.YOU_CANNOT_LEAVE_THE_ORGANIZATION_AS_THE_ONLY_OWNER.code,
			},
		});

		// Sole owner with two owner rows cannot demote themselves via updateMemberRole.
		await expect(
			auth.api.updateMemberRole({
				headers: ownerHeaders,
				body: {
					organizationId: org!.id,
					memberId: originalOwnerMember!.id,
					role: "member",
				},
			}),
		).rejects.toMatchObject({
			status: "BAD_REQUEST",
			body: {
				code: ORGANIZATION_ERROR_CODES
					.YOU_CANNOT_LEAVE_THE_ORGANIZATION_WITHOUT_AN_OWNER.code,
			},
		});

		// An admin targeting the owner's duplicate "member" row must not remove the owner.
		const { user: adminUser } = await auth.api.signUpEmail({
			body: {
				email: "admin-guard@example.com",
				password: "password123",
				name: "Admin Guard",
			},
		});
		await auth.api.addMember({
			body: { organizationId: org!.id, userId: adminUser.id, role: "admin" },
		});
		const { headers: adminHeaders } = await signInWithUser(
			"admin-guard@example.com",
			"password123",
		);
		await expect(
			auth.api.removeMember({
				headers: adminHeaders,
				body: {
					organizationId: org!.id,
					memberIdOrEmail: ownerMemberRow.id,
				},
			}),
		).rejects.toMatchObject({
			status: "BAD_REQUEST",
			body: {
				code: ORGANIZATION_ERROR_CODES
					.YOU_CANNOT_LEAVE_THE_ORGANIZATION_AS_THE_ONLY_OWNER.code,
			},
		});
	});

	it("rejects acceptInvitation when membershipLimit is 0", async () => {
		const zero = await getTestInstance({
			databaseHooks: verifyNewUsers,
			plugins: [
				organization({ membershipLimit: 0, async sendInvitationEmail() {} }),
			],
		});
		const { user: zeroOwner } = await zero.signInWithTestUser();
		const zeroOrg = await zero.db.create<{ id: string }>({
			model: "organization",
			data: { name: "Zero Org", slug: "zero-org", createdAt: new Date() },
		});
		const zeroInv = await zero.db.create<{ id: string }>({
			model: "invitation",
			data: {
				organizationId: zeroOrg.id,
				email: "zero@example.com",
				role: "member",
				status: "pending",
				expiresAt: new Date(Date.now() + 60_000),
				inviterId: zeroOwner.id,
				createdAt: new Date(),
			},
		});
		const { user: zeroInvitee } = await zero.auth.api.signUpEmail({
			body: {
				email: "zero@example.com",
				password: "password123",
				name: "Zero",
			},
		});
		const { headers: zeroHeaders } = await zero.signInWithUser(
			"zero@example.com",
			"password123",
		);
		await expect(
			zero.auth.api.acceptInvitation({
				headers: zeroHeaders,
				body: { invitationId: zeroInv.id },
			}),
		).rejects.toMatchObject(orgLimitReached);
		expect(await findMemberRows(zero.db, zeroOrg.id, zeroInvitee.id)).toEqual(
			[],
		);
		expect(await findInvitationStatus(zero.db, zeroInv.id)).toBe("pending");
	});

	it("releases new team seats when a concurrent admission reaches the membership limit", async () => {
		const { auth, signInWithTestUser, signInWithUser, db } =
			await getTestInstance({
				databaseHooks: verifyNewUsers,
				plugins: [
					organization({
						membershipLimit: async () => 2,
						teams: { enabled: true, maximumMembersPerTeam: 2 },
						async sendInvitationEmail() {},
					}),
				],
			});
		const { headers: ownerHeaders } = await signInWithTestUser();
		const org = await auth.api.createOrganization({
			headers: ownerHeaders,
			body: { name: "Limit Race Org", slug: "limit-race-org" },
		});
		const team = await auth.api.createTeam({
			headers: ownerHeaders,
			body: { name: "Limit Team", organizationId: org!.id },
		});
		const preservedTeam = await auth.api.createTeam({
			headers: ownerHeaders,
			body: { name: "Preserved Team", organizationId: org!.id },
		});
		const inviteeEmail = "limit-invitee@example.com";
		const invitation = await auth.api.createInvitation({
			headers: ownerHeaders,
			body: {
				email: inviteeEmail,
				role: "member",
				organizationId: org!.id,
				teamId: [team.id, preservedTeam.id],
			},
		});
		const { user: invitee } = await auth.api.signUpEmail({
			body: {
				email: inviteeEmail,
				password: "password123",
				name: "Limit Invitee",
			},
		});
		const { user: competitor } = await auth.api.signUpEmail({
			body: {
				email: "limit-competitor@example.com",
				password: "password123",
				name: "Limit Competitor",
			},
		});
		const { headers: inviteeHeaders } = await signInWithUser(
			inviteeEmail,
			"password123",
		);
		const existingSeat = await seedPreExistingTeamSeat(
			db,
			preservedTeam.id,
			invitee.id,
		);

		const ctx = await auth.$context;
		const { spy, competitor: winner } = injectCompetingMember(ctx.adapter, {
			organizationId: org!.id,
			userId: invitee.id,
			competitorUserId: competitor.id,
		});
		try {
			await expect(
				auth.api.acceptInvitation({
					headers: inviteeHeaders,
					body: { invitationId: invitation.id },
				}),
			).rejects.toMatchObject(orgLimitReached);
		} finally {
			spy.mockRestore();
		}

		expect(await findMemberRows(db, org!.id, invitee.id)).toEqual([]);
		expect(
			(await findMemberRows(db, org!.id, competitor.id)).map((m) => m.id),
		).toEqual([winner.id]);
		expect(await findTeamMemberRows(db, team.id, invitee.id)).toEqual([]);
		expect(await findTeamMemberCount(db, team.id)).toBe(0);
		expect(
			(await findTeamMemberRows(db, preservedTeam.id, invitee.id)).map(
				(r) => r.id,
			),
		).toEqual([existingSeat.id]);
		expect(await findTeamMemberCount(db, preservedTeam.id)).toBe(1);
		expect(await findInvitationStatus(db, invitation.id)).toBe("pending");
	});

	const setupOuterTxOrg = async (opts?: {
		secondaryStorage?: SecondaryStorage;
		cookieCache?: boolean;
	}) => {
		const { auth, signInWithTestUser, signInWithUser, db, cookieSetter } =
			await getTestInstance({
				database: memoryAdapter(emptyStore("team", "teamMember"), {
					debugLogs: false,
				}),
				...(opts?.secondaryStorage
					? {
							secondaryStorage: opts.secondaryStorage,
							session: { storeSessionInDatabase: true },
						}
					: opts?.cookieCache
						? { session: { cookieCache: { enabled: true, maxAge: 300 } } }
						: {}),
				databaseHooks: verifyNewUsers,
				plugins: [
					organization({
						membershipLimit: async () => 2,
						teams: { enabled: true, maximumMembersPerTeam: 2 },
						async sendInvitationEmail() {},
					}),
				],
			});
		const { headers: ownerHeaders, user: owner } = await signInWithTestUser();
		const org = await auth.api.createOrganization({
			headers: ownerHeaders,
			body: { name: "Outer Tx Org", slug: "outer-tx-org" },
		});
		const team = await auth.api.createTeam({
			headers: ownerHeaders,
			body: { name: "Outer Tx Team", organizationId: org!.id },
		});
		const preExistingSeat = await seedPreExistingTeamSeat(
			db,
			team.id,
			owner.id,
		);
		const inviteeEmail = "outer-tx-invitee@example.com";
		const { user: invitee } = await auth.api.signUpEmail({
			body: {
				email: inviteeEmail,
				password: "password123",
				name: "Outer Tx Invitee",
			},
		});
		const { user: competitor } = await auth.api.signUpEmail({
			body: {
				email: "outer-tx-competitor@example.com",
				password: "password123",
				name: "Outer Tx Competitor",
			},
		});
		const { headers: inviteeHeaders } = await signInWithUser(
			inviteeEmail,
			"password123",
		);
		const priorOrg = await auth.api.createOrganization({
			headers: inviteeHeaders,
			body: { name: "Prior Org", slug: "prior-org" },
		});
		const priorTeam = await auth.api.createTeam({
			headers: inviteeHeaders,
			body: { name: "Prior Team", organizationId: priorOrg!.id },
		});
		await auth.api.addTeamMember({
			headers: inviteeHeaders,
			body: {
				teamId: priorTeam.id,
				userId: invitee.id,
				organizationId: priorOrg!.id,
			},
		});
		const setOrgRes = await auth.api.setActiveOrganization({
			headers: inviteeHeaders,
			body: { organizationId: priorOrg!.id },
			asResponse: true,
		});
		cookieSetter(inviteeHeaders)({ response: setOrgRes });
		const setTeamRes = await auth.api.setActiveTeam({
			headers: inviteeHeaders,
			body: { teamId: priorTeam.id },
			asResponse: true,
		});
		cookieSetter(inviteeHeaders)({ response: setTeamRes });
		const invitation = await auth.api.createInvitation({
			headers: ownerHeaders,
			body: {
				email: inviteeEmail,
				role: "member",
				organizationId: org!.id,
				teamId: team.id,
			},
		});
		const ctx = await auth.$context;
		const runCompetingAccept = async () => {
			const accepted = Promise.withResolvers<void>();
			const commit = Promise.withResolvers<void>();
			let response: Response | undefined;
			const txPromise = runWithTransaction(ctx.adapter, async () => {
				response = await auth.api.acceptInvitation({
					headers: inviteeHeaders,
					body: { invitationId: invitation.id },
					asResponse: true,
				});
				accepted.resolve();
				await commit.promise;
			});
			await accepted.promise;
			await auth.api.addMember({
				body: {
					organizationId: org!.id,
					userId: competitor.id,
					role: "member",
				},
			});
			commit.resolve();
			await expect(txPromise).rejects.toMatchObject(orgLimitReached);
			return response!;
		};
		return {
			auth,
			ctx,
			db,
			cookieSetter,
			owner,
			ownerHeaders,
			invitee,
			inviteeHeaders,
			competitor,
			org: org!,
			team,
			priorOrg: priorOrg!,
			priorTeam,
			preExistingSeat,
			invitation,
			runCompetingAccept,
		};
	};

	it.each([false, true])(
		"cleans up invitation claim, acquired team seat, and active selection when post-commit reconcile rejects acceptInvitation inside an outer transaction (mirroredSession=%s)",
		async (mirroredSession) => {
			const secondaryStore = new Map<string, string>();
			const {
				auth,
				ctx,
				db,
				owner,
				ownerHeaders,
				invitee,
				inviteeHeaders,
				competitor,
				org,
				team,
				priorOrg,
				priorTeam,
				preExistingSeat,
				invitation,
				runCompetingAccept,
			} = await setupOuterTxOrg({
				secondaryStorage: mirroredSession
					? createSecondaryStorage(secondaryStore)
					: undefined,
			});

			await runCompetingAccept();

			expect(await findMemberRows(db, org.id, invitee.id)).toEqual([]);
			expect(await findMemberRows(db, org.id, competitor.id)).toHaveLength(1);
			expect(await findTeamMemberRows(db, team.id, invitee.id)).toEqual([]);
			expect(
				(await findTeamMemberRows(db, team.id, owner.id)).map((r) => r.id),
			).toEqual([preExistingSeat.id]);
			expect(await findTeamMemberCount(db, team.id)).toBe(1);
			expect(await findInvitationStatus(db, invitation.id)).toBe("pending");
			const expectActiveSelection = async (expected: {
				activeOrganizationId: string | null;
				activeTeamId: string | null;
			}) => {
				const currentSession = await auth.api.getSession({
					headers: inviteeHeaders,
				});
				expect(currentSession?.session).toMatchObject(expected);
				const dbSession = await db.findOne({
					model: "session",
					where: [{ field: "token", value: currentSession!.session.token }],
				});
				expect(dbSession).toMatchObject(expected);
				if (mirroredSession) {
					expect(
						JSON.parse(
							secondaryStore.get(currentSession!.session.token) ?? "null",
						),
					).toMatchObject({ session: expected });
				}
			};
			await expectActiveSelection({
				activeOrganizationId: priorOrg.id,
				activeTeamId: priorTeam.id,
			});

			// A second attempt commits while a concurrent session switch clears active
			// selection right before post-commit rollback; cleanup must not clobber it.
			await auth.api.removeMember({
				headers: ownerHeaders,
				body: {
					memberIdOrEmail: competitor.email,
					organizationId: org.id,
				},
			});
			const originalDeleteMany = ctx.adapter.deleteMany.bind(ctx.adapter);
			let switchedSession = false;
			const sessionSwitchSpy = vi
				.spyOn(ctx.adapter, "deleteMany")
				.mockImplementation(async (query) => {
					const deleted = await originalDeleteMany(query);
					if (query.model === "member" && !switchedSession) {
						switchedSession = true;
						await auth.api.setActiveTeam({
							headers: inviteeHeaders,
							body: { teamId: null },
						});
						await auth.api.setActiveOrganization({
							headers: inviteeHeaders,
							body: { organizationId: null },
						});
					}
					return deleted;
				});
			try {
				await runCompetingAccept();
			} finally {
				sessionSwitchSpy.mockRestore();
			}
			expect(switchedSession).toBe(true);
			await expectActiveSelection({
				activeOrganizationId: null,
				activeTeamId: null,
			});
			expect(await findInvitationStatus(db, invitation.id)).toBe("pending");
			expect(await findTeamMemberCount(db, team.id)).toBe(1);
		},
	);

	it("does not emit a provisional session_data cookie with rejected team selection inside an outer transaction", async () => {
		const {
			auth,
			ctx,
			cookieSetter,
			ownerHeaders,
			inviteeHeaders,
			competitor,
			org,
			team,
			priorOrg,
			priorTeam,
			invitation,
			runCompetingAccept,
		} = await setupOuterTxOrg({ cookieCache: true });

		// Include a chunked session_data cookie so chunk expiry is verified too.
		const existingCookie = inviteeHeaders.get("cookie") ?? "";
		inviteeHeaders.set(
			"cookie",
			existingCookie
				? `${existingCookie}; better-auth.session_data.0=stale-chunk`
				: "better-auth.session_data.0=stale-chunk",
		);

		const txResponse = await runCompetingAccept();
		const rejectedCookies = parseSetCookieHeader(
			txResponse.headers.get("set-cookie") ?? "",
		);
		expect(rejectedCookies.get("better-auth.session_data.0")?.["max-age"]).toBe(
			0,
		);
		const liveRejectedCookies = [...rejectedCookies.entries()]
			.filter(([, c]) => c.value !== "" && c["max-age"] !== 0)
			.map(([name]) => name);
		expect(liveRejectedCookies).not.toContain("better-auth.session_data");
		expect(liveRejectedCookies).not.toContain("better-auth.session_token");

		cookieSetter(inviteeHeaders)({ response: txResponse });
		expect(
			(await auth.api.getSession({ headers: inviteeHeaders }))?.session,
		).toMatchObject({
			activeOrganizationId: priorOrg.id,
			activeTeamId: priorTeam.id,
		});

		await auth.api.removeMember({
			headers: ownerHeaders,
			body: {
				memberIdOrEmail: competitor.email,
				organizationId: org.id,
			},
		});
		let okResponse: Response | undefined;
		await runWithTransaction(ctx.adapter, async () => {
			okResponse = await auth.api.acceptInvitation({
				headers: inviteeHeaders,
				body: { invitationId: invitation.id },
				asResponse: true,
			});
		});
		cookieSetter(inviteeHeaders)({ response: okResponse! });
		expect(
			(await auth.api.getSession({ headers: inviteeHeaders }))?.session,
		).toMatchObject({
			activeOrganizationId: org.id,
			activeTeamId: team.id,
		});
	});

	it("resolves repeated invitation team IDs once on acceptInvitation without relaxing empty segment validation", async () => {
		const limitCalls: string[] = [];
		const { auth, signInWithTestUser, signInWithUser, db } =
			await getTestInstance({
				databaseHooks: verifyNewUsers,
				plugins: [
					organization({
						teams: {
							enabled: true,
							maximumMembersPerTeam: async ({ teamId }) => {
								limitCalls.push(teamId);
								return 2;
							},
						},
						async sendInvitationEmail() {},
					}),
				],
			});
		const { headers: ownerHeaders, user: owner } = await signInWithTestUser();
		const org = await auth.api.createOrganization({
			headers: ownerHeaders,
			body: { name: "Repeated Team Org", slug: "repeated-team-org" },
		});
		const team = await auth.api.createTeam({
			headers: ownerHeaders,
			body: { name: "Repeated Team", organizationId: org!.id },
		});
		const invitation = await auth.api.createInvitation({
			headers: ownerHeaders,
			body: {
				email: "repeat-team@example.com",
				role: "member",
				organizationId: org!.id,
				teamId: [team.id, team.id],
			},
		});
		const { user: invitee } = await auth.api.signUpEmail({
			body: {
				email: "repeat-team@example.com",
				password: "password123",
				name: "Repeat",
			},
		});
		const { headers: inviteeHeaders } = await signInWithUser(
			"repeat-team@example.com",
			"password123",
		);
		limitCalls.length = 0;
		await auth.api.acceptInvitation({
			headers: inviteeHeaders,
			body: { invitationId: invitation.id },
		});
		expect(limitCalls).toEqual([team.id]);
		expect(await findTeamMemberRows(db, team.id, invitee.id)).toHaveLength(1);
		const inviteeSession = await auth.api.getSession({
			headers: inviteeHeaders,
		});
		expect(
			(inviteeSession?.session as { activeTeamId?: string | null } | undefined)
				?.activeTeamId,
		).toBe(team.id);

		const malformedInv = await db.create<{ id: string }>({
			model: "invitation",
			data: {
				organizationId: org!.id,
				email: "malformed-team@example.com",
				role: "member",
				teamId: `${team.id},,`,
				status: "pending",
				expiresAt: new Date(Date.now() + 60_000),
				inviterId: owner.id,
				createdAt: new Date(),
			},
		});
		const { user: malformedUser } = await auth.api.signUpEmail({
			body: {
				email: "malformed-team@example.com",
				password: "password123",
				name: "Malformed",
			},
		});
		const { headers: malformedHeaders } = await signInWithUser(
			"malformed-team@example.com",
			"password123",
		);
		await expect(
			auth.api.acceptInvitation({
				headers: malformedHeaders,
				body: { invitationId: malformedInv.id },
			}),
		).rejects.toMatchObject({
			status: "BAD_REQUEST",
			body: { code: ORGANIZATION_ERROR_CODES.TEAM_NOT_FOUND.code },
		});
		expect(await findMemberRows(db, org!.id, malformedUser.id)).toEqual([]);
		expect(await findInvitationStatus(db, malformedInv.id)).toBe("pending");
	});
});

describe("organization dynamic role logical uniqueness", () => {
	/**
	 * Creates a fresh instance and an organization owned by the test user. A
	 * case that depends on the page size or on a non-blocking adapter names it.
	 */
	async function setupRoleOrganization(
		setup: {
			defaultFindManyLimit?: number;
			database?: ReturnType<typeof memoryAdapter>;
		} = {},
	) {
		const instance = await getTestInstance({
			...(setup.database && { database: setup.database }),
			...(setup.defaultFindManyLimit !== undefined && {
				advanced: {
					database: { defaultFindManyLimit: setup.defaultFindManyLimit },
				},
			}),
			plugins: [
				organization({
					ac,
					roles: acRoles,
					dynamicAccessControl: { enabled: true },
				}),
			],
		});
		const { auth, db, signInWithUser } = instance;
		const { headers } = await instance.signInWithTestUser();
		const org = await auth.api.createOrganization({
			headers,
			body: { name: "Role Org", slug: "role-org" },
		});
		const organizationId = org!.id;

		const seedRole = (
			role: string,
			permission: Record<string, string[]>,
			createdAt = new Date(),
		) =>
			db.create<{ id: string }>({
				model: "organizationRole",
				data: {
					organizationId,
					role,
					permission: JSON.stringify(permission),
					createdAt,
				},
			});
		const findRoles = (role: string) =>
			db.findMany<{ id: string; permission: string }>({
				model: "organizationRole",
				where: [
					{ field: "organizationId", value: organizationId },
					{ field: "role", value: role },
				],
				limit: 200,
			});
		const findRole = (id: string) =>
			db.findOne<{ role: string; permission: string }>({
				model: "organizationRole",
				where: [{ field: "id", value: id }],
			});
		/**
		 * Adds an active member, then writes `role` straight to storage. This
		 * bypasses updateMemberRole validation, so it can hold roles the API rejects.
		 */
		const addMemberWithStoredRole = async (email: string, role: string) => {
			const { user } = await auth.api.signUpEmail({
				body: { email, password: "password123", name: email },
			});
			const member = await auth.api.addMember({
				body: { organizationId, userId: user.id, role: "member" },
			});
			await db.update({
				model: "member",
				where: [{ field: "id", value: member!.id }],
				update: { role },
			});
			const signedIn = await signInWithUser(email, "password123");
			await auth.api.setActiveOrganization({
				headers: signedIn.headers,
				body: { organizationId },
			});
			return { headers: signedIn.headers, memberId: member!.id };
		};
		const can = async (
			memberHeaders: Headers,
			permissions: Record<string, string[]>,
		) =>
			(
				await auth.api.hasPermission({
					headers: memberHeaders,
					body: { permissions },
				})
			).success;

		return {
			...instance,
			ctx: await auth.$context,
			headers,
			organizationId,
			seedRole,
			findRoles,
			findRole,
			addMemberWithStoredRole,
			can,
		};
	}

	const roleNameTaken = {
		status: "BAD_REQUEST",
		body: { code: ORGANIZATION_ERROR_CODES.ROLE_NAME_IS_ALREADY_TAKEN.code },
	};
	const conflictingDuplicates = {
		status: "BAD_REQUEST",
		body: {
			code: ORGANIZATION_ERROR_CODES.CONFLICTING_DUPLICATE_ROLE_DEFINITIONS
				.code,
		},
	};

	it("deletes a losing createOrgRole insert when a concurrent role lands after pre-check", async () => {
		const { auth, ctx, headers, organizationId, findRoles } =
			await setupRoleOrganization({ defaultFindManyLimit: 2 });

		const originalCreate = ctx.adapter.create.bind(ctx.adapter);
		let competingId: string | undefined;
		const spy = vi.spyOn(ctx.adapter, "create").mockImplementation((async (
			args: Parameters<typeof originalCreate>[0],
		) => {
			if (
				args.model === "organizationRole" &&
				(args.data as { role?: string }).role === "editor" &&
				!competingId
			) {
				const competing = await originalCreate<
					Record<string, unknown>,
					{ id: string }
				>({
					model: "organizationRole",
					data: {
						organizationId,
						role: "editor",
						permission: JSON.stringify({ project: ["read"] }),
						createdAt: new Date(Date.now() + 10_000),
					},
				});
				competingId = competing.id;
			}
			return originalCreate(args);
		}) as typeof originalCreate);

		try {
			await expect(
				auth.api.createOrgRole({
					headers,
					body: {
						organizationId,
						role: "editor",
						permission: { project: ["update"] },
					},
				}),
			).rejects.toMatchObject(roleNameTaken);
		} finally {
			spy.mockRestore();
		}

		const roles = await findRoles("editor");
		expect(roles).toHaveLength(1);
		expect(roles[0]!.id).toBe(competingId);
		expect(JSON.parse(roles[0]!.permission)).toEqual({ project: ["read"] });
	});

	it("reverts a losing updateOrgRole rename without corrupting either role", async () => {
		const {
			auth,
			ctx,
			headers,
			organizationId,
			seedRole,
			findRoles,
			findRole,
		} = await setupRoleOrganization();
		const legacyRole = await seedRole(
			"legacy",
			{ project: ["read"] },
			new Date("2025-01-01T00:00:00.000Z"),
		);

		const originalUpdateMany = ctx.adapter.updateMany.bind(ctx.adapter);
		let createdCompetingId: string | undefined;
		const spy = vi
			.spyOn(ctx.adapter, "updateMany")
			.mockImplementation(async (query) => {
				if (
					query.model === "organizationRole" &&
					(query.update as { role?: string }).role === "target" &&
					!createdCompetingId
				) {
					const competing = await seedRole(
						"target",
						{ project: ["delete"] },
						new Date(Date.now() + 10_000),
					);
					createdCompetingId = competing.id;
				}
				return originalUpdateMany(query);
			});

		try {
			await expect(
				auth.api.updateOrgRole({
					headers,
					body: {
						organizationId,
						roleId: legacyRole.id,
						data: {
							roleName: "target",
							permission: { project: ["update"] },
						},
					},
				}),
			).rejects.toMatchObject(roleNameTaken);
		} finally {
			spy.mockRestore();
		}

		// Legacy role must be reverted to its original name AND untouched permissions.
		const reverted = await findRole(legacyRole.id);
		expect(reverted?.role).toBe("legacy");
		expect(JSON.parse(reverted!.permission)).toEqual({ project: ["read"] });

		// Competing role must survive untouched.
		const targetRows = await findRoles("target");
		expect(targetRows).toHaveLength(1);
		expect(targetRows[0]!.id).toBe(createdCompetingId);
		expect(JSON.parse(targetRows[0]!.permission)).toEqual({
			project: ["delete"],
		});
	});

	it("fails updateOrgRole when the target row moves before the atomic rename and permission update applies", async () => {
		const { auth, ctx, headers, organizationId, seedRole, findRole } =
			await setupRoleOrganization();
		const legacyRole = await seedRole(
			"legacy",
			{ project: ["read"] },
			new Date("2025-01-01T00:00:00.000Z"),
		);

		const originalUpdateMany = ctx.adapter.updateMany.bind(ctx.adapter);
		let movedConcurrently = false;
		const spy = vi
			.spyOn(ctx.adapter, "updateMany")
			.mockImplementation(async (query) => {
				if (
					query.model === "organizationRole" &&
					"permission" in (query.update as Record<string, unknown>) &&
					!movedConcurrently
				) {
					movedConcurrently = true;
					await originalUpdateMany({
						model: "organizationRole",
						where: [
							{ field: "id", value: legacyRole.id },
							{ field: "organizationId", value: organizationId },
						],
						update: { role: "moved-elsewhere" },
					});
				}
				return originalUpdateMany(query);
			});

		try {
			await expect(
				auth.api.updateOrgRole({
					headers,
					body: {
						organizationId,
						roleId: legacyRole.id,
						data: {
							roleName: "target",
							permission: { project: ["update"] },
						},
					},
				}),
			).rejects.toMatchObject({
				status: "BAD_REQUEST",
				body: { code: ORGANIZATION_ERROR_CODES.ROLE_NOT_FOUND.code },
			});
		} finally {
			spy.mockRestore();
		}

		const stored = await findRole(legacyRole.id);
		expect(stored?.role).toBe("moved-elsewhere");
		expect(JSON.parse(stored!.permission)).toEqual({ project: ["read"] });
	});

	it("deletes all pre-existing duplicate role rows on deleteOrgRole by roleId without deleting a concurrently re-created role", async () => {
		const { auth, ctx, headers, organizationId, seedRole, findRoles } =
			await setupRoleOrganization({ defaultFindManyLimit: 2 });
		const seededIds: string[] = [];
		for (let i = 0; i < 3; i++) {
			const row = await seedRole(
				"reviewer",
				{ project: ["read"] },
				new Date(Date.now() + i),
			);
			seededIds.push(row.id);
		}

		// Simulate a brand-new "reviewer" role created after the snapshot was taken.
		const originalDeleteMany = ctx.adapter.deleteMany.bind(ctx.adapter);
		let recreatedRoleId: string | undefined;
		const spy = vi
			.spyOn(ctx.adapter, "deleteMany")
			.mockImplementation(async (args) => {
				if (args.model === "organizationRole" && !recreatedRoleId) {
					const created = await seedRole("reviewer", { project: ["create"] });
					recreatedRoleId = created.id;
				}
				return originalDeleteMany(args);
			});

		try {
			await auth.api.deleteOrgRole({
				headers,
				body: { organizationId, roleId: seededIds[0]! },
			});
		} finally {
			spy.mockRestore();
		}

		const remaining = await findRoles("reviewer");
		expect(remaining.map((r) => r.id)).toEqual([recreatedRoleId]);
	});

	it("fails closed in hasPermission when conflicting duplicate role rows exist", async () => {
		const {
			auth,
			signInWithUser,
			headers,
			organizationId,
			seedRole,
			addMemberWithStoredRole,
			can,
		} = await setupRoleOrganization({ defaultFindManyLimit: 2 });

		// Seed a filler role so the conflicting duplicate sits beyond defaultFindManyLimit: 2.
		await seedRole("editor", { project: ["read", "update"] });
		await seedRole("filler-1", { project: ["read"] });
		await seedRole("editor", { project: ["read"] });
		// Seed identical duplicate rows for "viewer" (different action ordering).
		await seedRole("viewer", { project: ["read", "create"] });
		await seedRole("viewer", { project: ["create", "read"] });

		// The owner assigns the conflicted role through the API before the editor
		// signs in.
		const { user: editorUser } = await auth.api.signUpEmail({
			body: {
				email: "editor@example.com",
				password: "password123",
				name: "Editor",
			},
		});
		const editorMember = await auth.api.addMember({
			body: { organizationId, userId: editorUser.id, role: "member" },
		});
		await auth.api.updateMemberRole({
			headers,
			body: { organizationId, memberId: editorMember!.id, role: "editor" },
		});
		const { headers: editorHeaders } = await signInWithUser(
			"editor@example.com",
			"password123",
		);
		await auth.api.setActiveOrganization({
			headers: editorHeaders,
			body: { organizationId },
		});

		// Conflicting duplicate "editor" rows must deny both "update" AND "read".
		expect(await can(editorHeaders, { project: ["update"] })).toBe(false);
		expect(await can(editorHeaders, { project: ["read"] })).toBe(false);

		// Identical duplicate "viewer" rows remain valid, and comma-separated
		// roles keep non-conflicted roles working.
		const multi = await addMemberWithStoredRole(
			"multi@example.com",
			"editor,viewer",
		);
		expect(await can(multi.headers, { project: ["read"] })).toBe(true);
		expect(await can(multi.headers, { project: ["update"] })).toBe(false);

		// Unrelated predefined owner role retains ac:delete permission despite a
		// conflicted dynamic role in the same organization.
		expect(await can(headers, { ac: ["delete"] })).toBe(true);
	});

	it("removes leftover duplicate role definitions when updateOrgRole renames a role", async () => {
		const {
			auth,
			db,
			headers,
			organizationId,
			seedRole,
			findRoles,
			addMemberWithStoredRole,
			can,
		} = await setupRoleOrganization({ defaultFindManyLimit: 2 });
		for (let i = 0; i < 3; i++) {
			await seedRole(
				"legacy-editor",
				{ project: ["read", "delete"] },
				new Date(Date.now() + i),
			);
		}
		const oldRole = await addMemberWithStoredRole(
			"old-role@example.com",
			"legacy-editor",
		);

		await auth.api.updateOrgRole({
			headers,
			body: {
				organizationId,
				roleName: "legacy-editor",
				data: {
					roleName: "viewer-only",
					permission: { project: ["read"] },
				},
			},
		});

		expect(await findRoles("legacy-editor")).toHaveLength(0);
		const renamedRows = await findRoles("viewer-only");
		expect(renamedRows).toHaveLength(1);
		expect(JSON.parse(renamedRows[0]!.permission)).toEqual({
			project: ["read"],
		});

		expect(await can(oldRole.headers, { project: ["delete"] })).toBe(false);
		expect(await can(oldRole.headers, { project: ["read"] })).toBe(false);

		await db.update({
			model: "member",
			where: [{ field: "id", value: oldRole.memberId }],
			update: { role: "viewer-only" },
		});
		expect(await can(oldRole.headers, { project: ["read"] })).toBe(true);
		expect(await can(oldRole.headers, { project: ["delete"] })).toBe(false);
	});

	it("rejects renaming a role with conflicting duplicate definitions without modifying any row", async () => {
		const { auth, headers, organizationId, seedRole, findRoles } =
			await setupRoleOrganization();
		const row1 = await seedRole(
			"conflicted-role",
			{ project: ["delete"] },
			new Date("2025-01-01T00:00:00.000Z"),
		);
		const row2 = await seedRole(
			"conflicted-role",
			{ project: ["read"] },
			new Date("2025-01-02T00:00:00.000Z"),
		);

		await expect(
			auth.api.updateOrgRole({
				headers,
				body: {
					organizationId,
					roleName: "conflicted-role",
					data: {
						roleName: "renamed-role",
						permission: { project: ["read"] },
					},
				},
			}),
		).rejects.toMatchObject(conflictingDuplicates);

		const untouched = await findRoles("conflicted-role");
		expect(
			Object.fromEntries(
				untouched.map((row) => [row.id, JSON.parse(row.permission)]),
			),
		).toEqual({
			[row1.id]: { project: ["delete"] },
			[row2.id]: { project: ["read"] },
		});
		expect(await findRoles("renamed-role")).toHaveLength(0);

		// Updating permissions by roleName harmonizes duplicates so rename succeeds.
		await auth.api.updateOrgRole({
			headers,
			body: {
				organizationId,
				roleName: "conflicted-role",
				data: { permission: { project: ["read"] } },
			},
		});
		await auth.api.updateOrgRole({
			headers,
			body: {
				organizationId,
				roleName: "conflicted-role",
				data: { roleName: "renamed-role" },
			},
		});

		expect(await findRoles("conflicted-role")).toHaveLength(0);
		expect(await findRoles("renamed-role")).toHaveLength(1);
	});

	it("publishes renamed role name and reduced permissions atomically in one write", async () => {
		const {
			auth,
			ctx,
			headers,
			organizationId,
			seedRole,
			addMemberWithStoredRole,
			can,
		} = await setupRoleOrganization();
		const legacyRole = await seedRole(
			"legacy-admin",
			{ project: ["read", "delete"] },
			new Date("2025-01-01T00:00:00.000Z"),
		);
		const viewer = await addMemberWithStoredRole(
			"atomic-viewer@example.com",
			"viewer",
		);

		const originalUpdateMany = ctx.adapter.updateMany.bind(ctx.adapter);
		const observedWrites: Record<string, unknown>[] = [];
		const observedViewerCanDelete: boolean[] = [];

		const spy = vi
			.spyOn(ctx.adapter, "updateMany")
			.mockImplementation(async (query) => {
				const count = await originalUpdateMany(query);
				if (query.model === "organizationRole") {
					observedWrites.push({ ...(query.update as Record<string, unknown>) });
					observedViewerCanDelete.push(
						await can(viewer.headers, { project: ["delete"] }),
					);
				}
				return count;
			});

		try {
			await auth.api.updateOrgRole({
				headers,
				body: {
					organizationId,
					roleId: legacyRole.id,
					data: {
						roleName: "viewer",
						permission: { project: ["read"] },
					},
				},
			});
		} finally {
			spy.mockRestore();
		}

		expect(observedWrites).toHaveLength(1);
		expect(observedWrites[0]).toMatchObject({
			role: "viewer",
			permission: JSON.stringify({ project: ["read"] }),
		});
		expect(observedViewerCanDelete).toEqual([false]);
		expect(await can(viewer.headers, { project: ["read"] })).toBe(true);
	});

	it("deletes multi-chunk identical duplicates before publishing the renamed role", async () => {
		const {
			auth,
			ctx,
			headers,
			organizationId,
			seedRole,
			findRoles,
			addMemberWithStoredRole,
			can,
		} = await setupRoleOrganization({ defaultFindManyLimit: 50 });
		for (let i = 0; i < 95; i++) {
			await seedRole(
				"bulk-legacy",
				{ project: ["read", "delete"] },
				new Date(Date.now() + i),
			);
		}
		const oldMember = await addMemberWithStoredRole(
			"bulk-old@example.com",
			"bulk-legacy",
		);

		const originalTransaction = ctx.adapter.transaction.bind(ctx.adapter);
		const operationOrder: string[] = [];
		const targetCountDuringDeletes: number[] = [];

		const txSpy = vi
			.spyOn(ctx.adapter, "transaction")
			.mockImplementation(async (callback) =>
				originalTransaction(async (trx) => {
					const originalDeleteMany = trx.deleteMany.bind(trx);
					const originalUpdateMany = trx.updateMany.bind(trx);
					const wrappedTrx = {
						...trx,
						deleteMany: async (
							args: Parameters<typeof originalDeleteMany>[0],
						) => {
							const deleted = await originalDeleteMany(args);
							if (args.model === "organizationRole") {
								operationOrder.push("deleteMany");
								const targetRows = await trx.findMany({
									model: "organizationRole",
									where: [
										{ field: "organizationId", value: organizationId },
										{ field: "role", value: "bulk-viewer" },
									],
									limit: 10,
								});
								targetCountDuringDeletes.push(targetRows.length);
							}
							return deleted;
						},
						updateMany: async (
							args: Parameters<typeof originalUpdateMany>[0],
						) => {
							if (args.model === "organizationRole") {
								operationOrder.push("updateMany");
							}
							return originalUpdateMany(args);
						},
					};
					return callback(wrappedTrx);
				}),
			);

		try {
			await auth.api.updateOrgRole({
				headers,
				body: {
					organizationId,
					roleName: "bulk-legacy",
					data: {
						roleName: "bulk-viewer",
						permission: { project: ["read"] },
					},
				},
			});
		} finally {
			txSpy.mockRestore();
		}

		expect(operationOrder).toEqual(["deleteMany", "deleteMany", "updateMany"]);
		expect(targetCountDuringDeletes).toEqual([0, 0]);

		expect(await findRoles("bulk-legacy")).toHaveLength(0);
		const renamed = await findRoles("bulk-viewer");
		expect(renamed).toHaveLength(1);
		expect(JSON.parse(renamed[0]!.permission)).toEqual({ project: ["read"] });
		expect(await can(oldMember.headers, { project: ["read"] })).toBe(false);
	});

	it("aborts rename when a sibling becomes conflicting between snapshot and deletion", async () => {
		const {
			auth,
			ctx,
			db,
			headers,
			organizationId,
			seedRole,
			findRoles,
			addMemberWithStoredRole,
			can,
		} = await setupRoleOrganization();
		const row1 = await seedRole(
			"race-dup",
			{ project: ["read", "delete"] },
			new Date("2025-01-01T00:00:00.000Z"),
		);
		const row2 = await seedRole(
			"race-dup",
			{ project: ["read", "delete"] },
			new Date("2025-01-02T00:00:00.000Z"),
		);
		const dupMember = await addMemberWithStoredRole(
			"race-dup@example.com",
			"race-dup",
		);

		// Simulate a non-transactional adapter (e.g. D1 / transaction: false) so a
		// concurrent mutation commits between snapshot and sibling deletion.
		const txSpy = vi
			.spyOn(ctx.adapter, "transaction")
			.mockImplementation(async (callback) => callback(ctx.adapter));
		const originalDeleteMany = ctx.adapter.deleteMany.bind(ctx.adapter);
		let mutatedSibling = false;
		const spy = vi
			.spyOn(ctx.adapter, "deleteMany")
			.mockImplementation(async (args) => {
				if (args.model === "organizationRole" && !mutatedSibling) {
					mutatedSibling = true;
					await db.update({
						model: "organizationRole",
						where: [{ field: "id", value: row2.id }],
						update: { permission: JSON.stringify({ project: ["read"] }) },
					});
				}
				return originalDeleteMany(args);
			});

		try {
			await expect(
				auth.api.updateOrgRole({
					headers,
					body: {
						organizationId,
						roleId: row1.id,
						data: {
							roleName: "race-viewer",
							permission: { project: ["read"] },
						},
					},
				}),
			).rejects.toMatchObject(conflictingDuplicates);
		} finally {
			spy.mockRestore();
			txSpy.mockRestore();
		}

		expect(await findRoles("race-viewer")).toHaveLength(0);
		expect(await findRoles("race-dup")).toHaveLength(2);
		expect(await can(dupMember.headers, { project: ["delete"] })).toBe(false);
		expect(await can(dupMember.headers, { project: ["read"] })).toBe(false);
	});

	it("leaves the canonical role untouched and never publishes the target name when a duplicate delete chunk fails", async () => {
		const {
			auth,
			ctx,
			headers,
			organizationId,
			seedRole,
			findRoles,
			addMemberWithStoredRole,
			can,
		} = await setupRoleOrganization();
		for (let i = 0; i < 95; i++) {
			await seedRole(
				"partial-legacy",
				{ project: ["read", "delete"] },
				new Date(Date.now() + i),
			);
		}
		const oldMember = await addMemberWithStoredRole(
			"partial-old@example.com",
			"partial-legacy",
		);
		const rename = () =>
			auth.api.updateOrgRole({
				headers,
				body: {
					organizationId,
					roleName: "partial-legacy",
					data: {
						roleName: "partial-viewer",
						permission: { project: ["read"] },
					},
				},
			});

		// First verify rollback on a real transactional adapter: all 95 rows stay intact.
		const originalTransaction = ctx.adapter.transaction.bind(ctx.adapter);
		let txDeleteCalls = 0;
		const rollbackTxSpy = vi
			.spyOn(ctx.adapter, "transaction")
			.mockImplementation(async (callback) =>
				originalTransaction(async (trx) => {
					const originalTrxDeleteMany = trx.deleteMany.bind(trx);
					const wrappedTrx = {
						...trx,
						deleteMany: async (
							args: Parameters<typeof originalTrxDeleteMany>[0],
						) => {
							if (args.model === "organizationRole") {
								txDeleteCalls++;
								if (txDeleteCalls === 2) {
									throw new Error("simulated transactional delete failure");
								}
							}
							return originalTrxDeleteMany(args);
						},
					};
					return callback(wrappedTrx);
				}),
			);
		try {
			await expect(rename()).rejects.toThrow(
				"simulated transactional delete failure",
			);
		} finally {
			rollbackTxSpy.mockRestore();
		}
		expect(await findRoles("partial-legacy")).toHaveLength(95);

		// Next verify a non-transactional adapter (transaction: false): even when
		// chunk 1 commits before chunk 2 fails, the canonical role is untouched and
		// the target name is never published.
		const nonTxSpy = vi
			.spyOn(ctx.adapter, "transaction")
			.mockImplementation(async (callback) => callback(ctx.adapter));
		const originalDeleteMany = ctx.adapter.deleteMany.bind(ctx.adapter);
		let deleteCalls = 0;
		const deleteSpy = vi
			.spyOn(ctx.adapter, "deleteMany")
			.mockImplementation(async (args) => {
				if (args.model === "organizationRole") {
					deleteCalls++;
					if (deleteCalls === 2) {
						throw new Error("simulated second chunk delete failure");
					}
				}
				return originalDeleteMany(args);
			});
		const updateSpy = vi.spyOn(ctx.adapter, "updateMany");

		try {
			await expect(rename()).rejects.toThrow(
				"simulated second chunk delete failure",
			);
		} finally {
			deleteSpy.mockRestore();
			nonTxSpy.mockRestore();
			expect(
				updateSpy.mock.calls.filter(
					([arg]) => arg.model === "organizationRole",
				),
			).toHaveLength(0);
			updateSpy.mockRestore();
		}

		expect(await findRoles("partial-viewer")).toHaveLength(0);
		expect(await can(oldMember.headers, { project: ["delete"] })).toBe(true);

		// Retrying after the transient delete failure completes the rename cleanly.
		await rename();
		expect(await findRoles("partial-legacy")).toHaveLength(0);
		expect(await findRoles("partial-viewer")).toHaveLength(1);
	});

	it("does not clobber a concurrent update when reverting a losing post-commit rename", async () => {
		const { auth, ctx, headers, organizationId, seedRole, findRole } =
			await setupRoleOrganization({
				database: memoryAdapter(emptyStore("organizationRole"), {
					debugLogs: false,
				}),
			});
		const legacyRole = await seedRole(
			"legacy",
			{ project: ["read"] },
			new Date("2025-01-01T00:00:00.000Z"),
		);

		const renamed = Promise.withResolvers<void>();
		const commit = Promise.withResolvers<void>();
		const txPromise = runWithTransaction(ctx.adapter, async () => {
			await auth.api.updateOrgRole({
				headers,
				body: {
					organizationId,
					roleId: legacyRole.id,
					data: {
						roleName: "target",
						permission: { project: ["update"] },
					},
				},
			});
			renamed.resolve();
			await commit.promise;
		});
		await renamed.promise;

		// Competing row claims "target" outside the transaction.
		await seedRole(
			"target",
			{ project: ["delete"] },
			new Date(Date.now() + 10_000),
		);

		// Simulate a concurrent edit to legacyRole's permission at "target" right before
		// the post-commit reconcile attempts its revert.
		const originalBaseUpdateMany = ctx.adapter.updateMany.bind(ctx.adapter);
		let concurrentEditApplied = false;
		const spy = vi
			.spyOn(ctx.adapter, "updateMany")
			.mockImplementation(async (query) => {
				if (
					query.model === "organizationRole" &&
					(query.update as { role?: string }).role === "legacy" &&
					!concurrentEditApplied
				) {
					concurrentEditApplied = true;
					await originalBaseUpdateMany({
						model: "organizationRole",
						where: [
							{ field: "id", value: legacyRole.id },
							{ field: "organizationId", value: organizationId },
						],
						update: { permission: JSON.stringify({ project: ["create"] }) },
					});
				}
				return originalBaseUpdateMany(query);
			});

		commit.resolve();
		try {
			await expect(txPromise).rejects.toMatchObject(roleNameTaken);
		} finally {
			spy.mockRestore();
		}

		const stored = await findRole(legacyRole.id);
		expect(stored?.role).toBe("target");
		expect(JSON.parse(stored!.permission)).toEqual({ project: ["create"] });
	});

	it("does not falsely reject a chained role rename inside an outer transaction when the intermediate name is taken externally", async () => {
		const { auth, ctx, headers, organizationId, seedRole, findRole } =
			await setupRoleOrganization({
				database: memoryAdapter(emptyStore("organizationRole"), {
					debugLogs: false,
				}),
			});
		const legacyRole = await seedRole(
			"role-a",
			{ project: ["read"] },
			new Date("2025-01-01T00:00:00.000Z"),
		);

		const chained = Promise.withResolvers<void>();
		const commit = Promise.withResolvers<void>();
		const txPromise = runWithTransaction(ctx.adapter, async () => {
			for (const roleName of ["role-b", "role-c"]) {
				await auth.api.updateOrgRole({
					headers,
					body: { organizationId, roleId: legacyRole.id, data: { roleName } },
				});
			}
			chained.resolve();
			await commit.promise;
		});
		await chained.promise;

		const externalB = await seedRole(
			"role-b",
			{ project: ["delete"] },
			new Date(Date.now() + 10_000),
		);

		commit.resolve();
		await expect(txPromise).resolves.toBeUndefined();

		expect((await findRole(legacyRole.id))?.role).toBe("role-c");
		expect((await findRole(externalB.id))?.role).toBe("role-b");
	});

	it("renames a role with a transformed additionalField without failing CAS checks", async () => {
		const { auth, signInWithTestUser, db } = await getTestInstance({
			plugins: [
				organization({
					ac,
					roles: acRoles,
					dynamicAccessControl: { enabled: true },
					schema: {
						organizationRole: {
							additionalFields: {
								label: {
									type: "string",
									required: false,
									transform: {
										input: (value) =>
											typeof value === "string"
												? `stored:${value.toLowerCase()}`
												: value,
										output: (value) =>
											typeof value === "string"
												? value.replace(/^stored:/, "")
												: value,
									},
								},
							},
						},
					},
				}),
			],
		});

		const { headers } = await signInWithTestUser();
		const org = await auth.api.createOrganization({
			headers,
			body: { name: "Transform Rename Org", slug: "transform-rename-org" },
		});

		const created = await auth.api.createOrgRole({
			headers,
			body: {
				organizationId: org!.id,
				role: "legacy-label",
				permission: { project: ["read", "delete"] },
				additionalFields: { label: "Initial" },
			},
		});

		const updated = await auth.api.updateOrgRole({
			headers,
			body: {
				organizationId: org!.id,
				roleId: created.roleData.id,
				data: {
					roleName: "renamed-label",
					permission: { project: ["read"] },
					label: "Updated",
				},
			},
		});

		expect(updated.roleData.role).toBe("renamed-label");
		expect(updated.roleData.label).toBe("Updated");

		const stored = await db.findOne<{
			role: string;
			permission: string;
			label?: string;
		}>({
			model: "organizationRole",
			where: [{ field: "id", value: created.roleData.id }],
		});
		expect(stored?.role).toBe("renamed-label");
		expect(JSON.parse(stored!.permission)).toEqual({ project: ["read"] });
		expect(stored?.label).toBe("updated");
	});

	it("maps a unique violation from an aborted duplicate-cleanup transaction to ROLE_NAME_IS_ALREADY_TAKEN", async () => {
		const { auth, ctx, headers, organizationId, seedRole, findRoles } =
			await setupRoleOrganization();
		for (let i = 0; i < 2; i++) {
			await seedRole(
				"dup-source",
				{ project: ["read"] },
				new Date(Date.now() + i),
			);
		}

		const originalTransaction = ctx.adapter.transaction.bind(ctx.adapter);
		let createdCompeting = false;
		const txSpy = vi
			.spyOn(ctx.adapter, "transaction")
			.mockImplementation(async (callback) => {
				try {
					return await originalTransaction(async (trx) => {
						const originalFindMany = trx.findMany.bind(trx);
						const originalUpdateMany = trx.updateMany.bind(trx);
						let txAborted = false;
						const wrappedTrx = {
							...trx,
							findMany: (async <T>(
								args: Parameters<typeof originalFindMany>[0],
							) => {
								if (txAborted) {
									throw Object.assign(
										new Error("current transaction is aborted"),
										{ code: "25P02" },
									);
								}
								return originalFindMany<T>(args);
							}) as typeof originalFindMany,
							updateMany: async (
								args: Parameters<typeof originalUpdateMany>[0],
							) => {
								if (args.model === "organizationRole") {
									txAborted = true;
									throw Object.assign(
										new Error("duplicate key value violates unique constraint"),
										{ code: "23505" },
									);
								}
								return originalUpdateMany(args);
							},
						};
						return callback(wrappedTrx);
					});
				} catch (error) {
					if (!createdCompeting) {
						createdCompeting = true;
						// Simulate the competing committed row visible after rollback.
						await seedRole("dup-target", { project: ["delete"] });
					}
					throw error;
				}
			});

		try {
			await expect(
				auth.api.updateOrgRole({
					headers,
					body: {
						organizationId,
						roleName: "dup-source",
						data: { roleName: "dup-target" },
					},
				}),
			).rejects.toMatchObject(roleNameTaken);
		} finally {
			txSpy.mockRestore();
		}

		// Both original duplicate rows survived rollback untouched.
		expect(await findRoles("dup-source")).toHaveLength(2);
	});
});
