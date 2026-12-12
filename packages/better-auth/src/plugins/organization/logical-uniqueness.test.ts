import { runWithTransaction } from "@better-auth/core/context";
import { memoryAdapter } from "@better-auth/memory-adapter";
import { getTestInstance } from "better-auth/test";
import { describe, expect, it, onTestFinished, vi } from "vitest";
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

		// Inject a competing member row right before adapter.create inserts so the
		// pre-check passes and the post-insert check must delete the losing insert.
		const ctx = await auth.$context;
		const originalCreate = ctx.adapter.create.bind(ctx.adapter);
		let competingId: string | undefined;
		const spy = vi.spyOn(ctx.adapter, "create").mockImplementation((async (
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
						createdAt: new Date(Date.now() + 10_000),
					},
				});
				competingId = competing.id;
			}
			return originalCreate(args);
		}) as typeof originalCreate);

		try {
			await expect(
				auth.api.addMember({
					body: { organizationId: org!.id, userId: user.id, role: "member" },
				}),
			).rejects.toMatchObject({
				status: "BAD_REQUEST",
				body: {
					code: ORGANIZATION_ERROR_CODES
						.USER_IS_ALREADY_A_MEMBER_OF_THIS_ORGANIZATION.code,
				},
			});
		} finally {
			spy.mockRestore();
		}

		expect(afterAddMemberCount).toBe(0);
		const storedMembers = await db.findMany<{ id: string; role: string }>({
			model: "member",
			where: [
				{ field: "organizationId", value: org!.id },
				{ field: "userId", value: user.id },
			],
		});
		expect(storedMembers).toHaveLength(1);
		expect(storedMembers[0]!.id).toBe(competingId);
		expect(storedMembers[0]!.role).toBe("admin");
	});

	it("deletes all losing transactional createMember inserts after commit even when multiple users conflict", async () => {
		const store: Record<string, Record<string, unknown>[]> = {
			user: [],
			session: [],
			account: [],
			verification: [],
			organization: [],
			member: [],
			invitation: [],
		};
		const { auth, signInWithTestUser, db } = await getTestInstance({
			database: memoryAdapter(store, { debugLogs: false }),
			plugins: [organization()],
		});

		const { headers } = await signInWithTestUser();
		const org = await auth.api.createOrganization({
			headers,
			body: { name: "Delayed Commit Org", slug: "delayed-commit-org" },
		});
		const { user: user1 } = await auth.api.signUpEmail({
			body: {
				email: "delayed-commit-1@example.com",
				password: "password123",
				name: "Delayed Commit 1",
			},
		});
		const { user: user2 } = await auth.api.signUpEmail({
			body: {
				email: "delayed-commit-2@example.com",
				password: "password123",
				name: "Delayed Commit 2",
			},
		});

		const ctx = await auth.$context;

		let insertedInTx!: () => void;
		const txInserted = new Promise<void>((resolve) => {
			insertedInTx = resolve;
		});
		let allowTxCommit!: () => void;
		const releaseTxCommit = new Promise<void>((resolve) => {
			allowTxCommit = resolve;
		});

		// B adds two members inside one outer transaction and pauses before commit.
		const txPromise = runWithTransaction(ctx.adapter, async () => {
			await auth.api.addMember({
				body: {
					organizationId: org!.id,
					userId: user1.id,
					role: "member",
				},
			});
			await auth.api.addMember({
				body: {
					organizationId: org!.id,
					userId: user2.id,
					role: "member",
				},
			});
			insertedInTx();
			await releaseTxCommit;
		});

		await txInserted;

		// A inserts both users outside the transaction and succeeds first.
		const winner1 = await auth.api.addMember({
			body: {
				organizationId: org!.id,
				userId: user1.id,
				role: "admin",
			},
		});
		const winner2 = await auth.api.addMember({
			body: {
				organizationId: org!.id,
				userId: user2.id,
				role: "admin",
			},
		});

		// B now commits; BOTH queued after-commit checks must run and clean up.
		allowTxCommit();
		await expect(txPromise).rejects.toMatchObject({
			status: "BAD_REQUEST",
			body: {
				code: ORGANIZATION_ERROR_CODES
					.USER_IS_ALREADY_A_MEMBER_OF_THIS_ORGANIZATION.code,
			},
		});

		const storedUser1 = await db.findMany<{ id: string; role: string }>({
			model: "member",
			where: [
				{ field: "organizationId", value: org!.id },
				{ field: "userId", value: user1.id },
			],
		});
		expect(storedUser1).toHaveLength(1);
		expect(storedUser1[0]!.id).toBe(winner1!.id);
		expect(storedUser1[0]!.role).toBe("admin");

		const storedUser2 = await db.findMany<{ id: string; role: string }>({
			model: "member",
			where: [
				{ field: "organizationId", value: org!.id },
				{ field: "userId", value: user2.id },
			],
		});
		expect(storedUser2).toHaveLength(1);
		expect(storedUser2[0]!.id).toBe(winner2!.id);
		expect(storedUser2[0]!.role).toBe("admin");
	});

	it("rejects acceptInvitation for an existing member and keeps the invitation pending", async () => {
		let beforeAcceptCount = 0;
		let afterAcceptCount = 0;
		const { auth, signInWithTestUser, signInWithUser, db } =
			await getTestInstance({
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
			body: {
				email: inviteeEmail,
				role: "member",
				organizationId: org!.id,
			},
		});

		const { user } = await auth.api.signUpEmail({
			body: {
				email: inviteeEmail,
				password: "password123",
				name: "Invitee",
			},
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
		).rejects.toMatchObject({
			status: "BAD_REQUEST",
			body: {
				code: ORGANIZATION_ERROR_CODES
					.USER_IS_ALREADY_A_MEMBER_OF_THIS_ORGANIZATION.code,
			},
		});

		expect(beforeAcceptCount).toBe(0);
		expect(afterAcceptCount).toBe(0);

		const storedInvite = await db.findOne<{ status: string }>({
			model: "invitation",
			where: [{ field: "id", value: invitation.id }],
		});
		expect(storedInvite?.status).toBe("pending");

		const storedMembers = await db.findMany<{ id: string; role: string }>({
			model: "member",
			where: [
				{ field: "organizationId", value: org!.id },
				{ field: "userId", value: user.id },
			],
		});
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
		const transaction = vi
			.spyOn(ctx.adapter, "transaction")
			.mockImplementation((apply) => apply(ctx.adapter));
		onTestFinished(() => transaction.mockRestore());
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
		let teamGrantsAtMemberCleanup: number | undefined;
		const deleteMany = ctx.adapter.deleteMany.bind(ctx.adapter);
		const deleteSpy = vi
			.spyOn(ctx.adapter, "deleteMany")
			.mockImplementation(async (args) => {
				if (args.model === "member") {
					teamGrantsAtMemberCleanup = await db.count({
						model: "teamMember",
						where: [
							{ field: "userId", value: user2.id },
							{ field: "teamId", value: team.id },
						],
					});
				}
				return deleteMany(args);
			});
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
			deleteSpy.mockRestore();
		}

		expect(sawRealActiveTeamWrite).toBe(true);
		expect(teamGrantsAtMemberCleanup).toBe(0);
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
		let inviteeUserId = "";
		let inviteeHeaders!: Headers;

		const { auth, signInWithTestUser, signInWithUser, db } =
			await getTestInstance({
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
			body: {
				teamId: team.id,
				userId: owner.id,
				organizationId: org!.id,
			},
		});
		const { user: invitee } = await auth.api.signUpEmail({
			body: {
				email: inviteeEmail,
				password: "password123",
				name: "Capped Invitee",
			},
		});
		inviteeUserId = invitee.id;
		const signedIn = await signInWithUser(inviteeEmail, "password123");
		inviteeHeaders = signedIn.headers;

		await expect(
			auth.api.acceptInvitation({
				headers: inviteeHeaders,
				body: { invitationId: invitation.id },
			}),
		).rejects.toMatchObject({
			status: "FORBIDDEN",
			body: {
				code: ORGANIZATION_ERROR_CODES.TEAM_MEMBER_LIMIT_REACHED.code,
			},
		});

		expect(ranConcurrentChecks).toBe(true);
		if (concurrentChecksError) {
			throw concurrentChecksError;
		}
		expect(
			await db.findMany({
				model: "member",
				where: [
					{ field: "organizationId", value: org!.id },
					{ field: "userId", value: inviteeUserId },
				],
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
	});

	it("undoes only team seats acquired by a failed acceptInvitation on non-transactional adapters and preserves pre-existing seats", async () => {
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
		const origTx = ctx.adapter.transaction.bind(ctx.adapter);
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
			const openTeam = await auth.api.createTeam({
				headers: ownerHeaders,
				body: { name: "Open Team", organizationId: org!.id },
			});
			const fullTeam = await auth.api.createTeam({
				headers: ownerHeaders,
				body: { name: "Full Team", organizationId: org!.id },
			});

			// Case 1: Multi-team invitation where team 1 admits and team 2 fills before accept.
			const email1 = "nontx-full@example.com";
			const inv1 = await auth.api.createInvitation({
				headers: ownerHeaders,
				body: {
					email: email1,
					role: "member",
					organizationId: org!.id,
					teamId: [openTeam.id, fullTeam.id],
				},
			});
			await auth.api.addTeamMember({
				headers: ownerHeaders,
				body: {
					teamId: fullTeam.id,
					userId: owner.id,
					organizationId: org!.id,
				},
			});
			const { user: user1 } = await auth.api.signUpEmail({
				body: {
					email: email1,
					password: "password123",
					name: "NonTx Full",
				},
			});
			const { headers: user1Headers } = await signInWithUser(
				email1,
				"password123",
			);

			await expect(
				auth.api.acceptInvitation({
					headers: user1Headers,
					body: { invitationId: inv1.id },
				}),
			).rejects.toMatchObject({
				status: "FORBIDDEN",
				body: {
					code: ORGANIZATION_ERROR_CODES.TEAM_MEMBER_LIMIT_REACHED.code,
				},
			});

			expect(
				await db.findMany({
					model: "member",
					where: [
						{ field: "organizationId", value: org!.id },
						{ field: "userId", value: user1.id },
					],
				}),
			).toHaveLength(0);
			expect(
				await db.findMany({
					model: "teamMember",
					where: [
						{ field: "teamId", value: openTeam.id },
						{ field: "userId", value: user1.id },
					],
				}),
			).toHaveLength(0);
			expect(
				(
					await db.findOne<{ memberCount: number }>({
						model: "team",
						where: [{ field: "id", value: openTeam.id }],
					})
				)?.memberCount,
			).toBe(0);

			// Case 2: Pre-existing seat in openTeam survives when createMember loses a
			// uniqueness race, while the newly acquired seat in secondOpenTeam is undone.
			const secondOpenTeam = await auth.api.createTeam({
				headers: ownerHeaders,
				body: { name: "Second Open Team", organizationId: org!.id },
			});
			const email2 = "nontx-race-seat@example.com";
			const inv2 = await auth.api.createInvitation({
				headers: ownerHeaders,
				body: {
					email: email2,
					role: "member",
					organizationId: org!.id,
					teamId: [openTeam.id, secondOpenTeam.id],
				},
			});
			const { user: user2 } = await auth.api.signUpEmail({
				body: {
					email: email2,
					password: "password123",
					name: "NonTx Race Seat",
				},
			});
			const { headers: user2Headers } = await signInWithUser(
				email2,
				"password123",
			);

			// Pre-create a teamMember in openTeam only (capacity 1, so user2 already holds it).
			const existingTeamRow = await db.create<{ id: string }>({
				model: "teamMember",
				data: {
					teamId: openTeam.id,
					userId: user2.id,
					createdAt: new Date(),
				},
			});
			await db.update({
				model: "team",
				where: [{ field: "id", value: openTeam.id }],
				update: { memberCount: 1 },
			});

			const originalCreate = ctx.adapter.create.bind(ctx.adapter);
			let injectedCompetitor = false;
			const createSpy = vi
				.spyOn(ctx.adapter, "create")
				.mockImplementation((async (
					args: Parameters<typeof originalCreate>[0],
				) => {
					if (
						args.model === "member" &&
						(args.data as { userId?: string }).userId === user2.id &&
						!injectedCompetitor
					) {
						injectedCompetitor = true;
						await originalCreate({
							model: "member",
							data: {
								organizationId: org!.id,
								userId: user2.id,
								role: "admin",
								createdAt: new Date(),
							},
						});
					}
					return originalCreate(args);
				}) as typeof originalCreate);

			try {
				await expect(
					auth.api.acceptInvitation({
						headers: user2Headers,
						body: { invitationId: inv2.id },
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

			// Pre-existing openTeam seat must survive; newly acquired secondOpenTeam seat must be undone.
			const remainingOpenSeats = await db.findMany<{ id: string }>({
				model: "teamMember",
				where: [
					{ field: "teamId", value: openTeam.id },
					{ field: "userId", value: user2.id },
				],
			});
			expect(remainingOpenSeats.map((row) => row.id)).toEqual([
				existingTeamRow.id,
			]);
			expect(
				(
					await db.findOne<{ memberCount: number }>({
						model: "team",
						where: [{ field: "id", value: openTeam.id }],
					})
				)?.memberCount,
			).toBe(1);
			expect(
				await db.findMany({
					model: "teamMember",
					where: [
						{ field: "teamId", value: secondOpenTeam.id },
						{ field: "userId", value: user2.id },
					],
				}),
			).toHaveLength(0);
			expect(
				(
					await db.findOne<{ memberCount: number }>({
						model: "team",
						where: [{ field: "id", value: secondOpenTeam.id }],
					})
				)?.memberCount,
			).toBe(0);
		} finally {
			txSpy.mockRestore();
			if (ctx.adapter.options?.adapterConfig && origTxConfig !== undefined) {
				ctx.adapter.options.adapterConfig.transaction = origTxConfig;
			}
			void origTx;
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

		const remainingMembers = await db.findMany<{ id: string }>({
			model: "member",
			where: [
				{ field: "organizationId", value: orgId },
				{ field: "userId", value: targetUserId },
			],
		});
		expect(remainingMembers.map((m) => m.id)).toEqual([reAdmittedMemberId]);

		const remainingTeamMembers = await db.findMany<{ id: string }>({
			model: "teamMember",
			where: [
				{ field: "teamId", value: teamId },
				{ field: "userId", value: targetUserId },
			],
		});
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

	it("enforces membershipLimit under concurrency on acceptInvitation and rolls back acquired team seats", async () => {
		const { auth, signInWithTestUser, signInWithUser, db } =
			await getTestInstance({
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
						membershipLimit: 2,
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

		const inviteeEmail = "limit-invitee@example.com";
		const invitation = await auth.api.createInvitation({
			headers: ownerHeaders,
			body: {
				email: inviteeEmail,
				role: "member",
				organizationId: org!.id,
				teamId: team.id,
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

		const ctx = await auth.$context;
		const transaction = vi
			.spyOn(ctx.adapter, "transaction")
			.mockImplementation((apply) => apply(ctx.adapter));
		onTestFinished(() => transaction.mockRestore());
		const originalCreate = ctx.adapter.create.bind(ctx.adapter);
		let injectedCompetitor = false;
		const spy = vi.spyOn(ctx.adapter, "create").mockImplementation((async (
			args: Parameters<typeof originalCreate>[0],
		) => {
			if (
				args.model === "member" &&
				(args.data as { userId?: string }).userId === invitee.id &&
				!injectedCompetitor
			) {
				injectedCompetitor = true;
				await originalCreate({
					model: "member",
					data: {
						organizationId: org!.id,
						userId: competitor.id,
						role: "member",
						createdAt: new Date(),
					},
				});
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
				status: "FORBIDDEN",
				body: {
					code: ORGANIZATION_ERROR_CODES.ORGANIZATION_MEMBERSHIP_LIMIT_REACHED
						.code,
				},
			});
		} finally {
			spy.mockRestore();
		}

		expect(injectedCompetitor).toBe(true);
		expect(
			await db.findMany({
				model: "member",
				where: [{ field: "organizationId", value: org!.id }],
			}),
		).toHaveLength(2);
		expect(
			await db.findMany({
				model: "teamMember",
				where: [
					{ field: "teamId", value: team.id },
					{ field: "userId", value: invitee.id },
				],
			}),
		).toHaveLength(0);
		expect(
			(
				await db.findOne<{ memberCount: number }>({
					model: "team",
					where: [{ field: "id", value: team.id }],
				})
			)?.memberCount,
		).toBe(0);
		expect(
			(
				await db.findOne<{ status: string }>({
					model: "invitation",
					where: [{ field: "id", value: invitation.id }],
				})
			)?.status,
		).toBe("pending");

		// Also verify membershipLimit: 0 is honored rather than falling back to 100.
		const zeroInstance = await getTestInstance({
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
					membershipLimit: 0,
					async sendInvitationEmail() {},
				}),
			],
		});
		const { user: zeroOwner } = await zeroInstance.signInWithTestUser();
		const zeroOrg = await zeroInstance.db.create<{ id: string }>({
			model: "organization",
			data: {
				name: "Zero Limit Org",
				slug: "zero-limit-org",
				createdAt: new Date(),
			},
		});
		const zeroInviteeEmail = "zero-limit@example.com";
		const zeroInvite = await zeroInstance.db.create<{ id: string }>({
			model: "invitation",
			data: {
				organizationId: zeroOrg.id,
				email: zeroInviteeEmail,
				role: "member",
				status: "pending",
				expiresAt: new Date(Date.now() + 60_000),
				inviterId: zeroOwner.id,
				createdAt: new Date(),
			},
		});
		await zeroInstance.auth.api.signUpEmail({
			body: {
				email: zeroInviteeEmail,
				password: "password123",
				name: "Zero Invitee",
			},
		});
		const { headers: zeroInviteeHeaders } = await zeroInstance.signInWithUser(
			zeroInviteeEmail,
			"password123",
		);
		await expect(
			zeroInstance.auth.api.acceptInvitation({
				headers: zeroInviteeHeaders,
				body: { invitationId: zeroInvite.id },
			}),
		).rejects.toMatchObject({
			status: "FORBIDDEN",
			body: {
				code: ORGANIZATION_ERROR_CODES.ORGANIZATION_MEMBERSHIP_LIMIT_REACHED
					.code,
			},
		});
	});

	it("does not expose organization membership before team admission in addMember", async () => {
		let concurrentChecksError: unknown = null;
		let ranConcurrentChecks = false;
		let orgId = "";
		let targetHeaders!: Headers;

		const { auth, signInWithTestUser, signInWithUser, db } =
			await getTestInstance({
				plugins: [
					organization({
						teams: {
							enabled: true,
							maximumMembersPerTeam: async ({ organizationId }) => {
								if (organizationId === orgId && targetHeaders) {
									ranConcurrentChecks = true;
									try {
										await expect(
											auth.api.listMembers({
												headers: targetHeaders,
												query: { organizationId },
											}),
										).rejects.toMatchObject({
											status: "FORBIDDEN",
											body: {
												code: ORGANIZATION_ERROR_CODES
													.YOU_ARE_NOT_A_MEMBER_OF_THIS_ORGANIZATION.code,
											},
										});
									} catch (error) {
										concurrentChecksError = error;
									}
								}
								return 1;
							},
						},
					}),
				],
			});

		const { headers: ownerHeaders, user: owner } = await signInWithTestUser();
		const org = await auth.api.createOrganization({
			headers: ownerHeaders,
			body: { name: "AddMember Cap Org", slug: "addmember-cap-org" },
		});
		orgId = org!.id;

		const team = await auth.api.createTeam({
			headers: ownerHeaders,
			body: { name: "Capped AddMember Team", organizationId: orgId },
		});
		await auth.api.addTeamMember({
			headers: ownerHeaders,
			body: { teamId: team.id, userId: owner.id, organizationId: orgId },
		});

		const { user: target } = await auth.api.signUpEmail({
			body: {
				email: "addmember-target@example.com",
				password: "password123",
				name: "AddMember Target",
			},
		});
		targetHeaders = (
			await signInWithUser("addmember-target@example.com", "password123")
		).headers;

		// Case 1: Full team rejects without ever publishing org membership.
		await expect(
			auth.api.addMember({
				headers: ownerHeaders,
				body: {
					organizationId: orgId,
					userId: target.id,
					role: "member",
					teamId: team.id,
				},
			}),
		).rejects.toMatchObject({
			status: "FORBIDDEN",
			body: {
				code: ORGANIZATION_ERROR_CODES.TEAM_MEMBER_LIMIT_REACHED.code,
			},
		});
		expect(ranConcurrentChecks).toBe(true);
		if (concurrentChecksError) {
			throw concurrentChecksError;
		}
		expect(
			await db.findMany({
				model: "member",
				where: [
					{ field: "organizationId", value: orgId },
					{ field: "userId", value: target.id },
				],
			}),
		).toHaveLength(0);

		// Case 2: Unauthenticated server addMember with functional maximumMembersPerTeam
		// rejects with UNAUTHORIZED before writing any member row.
		const ctx = await auth.$context;
		const transaction = vi
			.spyOn(ctx.adapter, "transaction")
			.mockImplementation((apply) => apply(ctx.adapter));
		onTestFinished(() => transaction.mockRestore());
		let sawMemberCreate = false;
		const originalCreate = ctx.adapter.create.bind(ctx.adapter);
		const createSpy = vi
			.spyOn(ctx.adapter, "create")
			.mockImplementation((async (
				args: Parameters<typeof originalCreate>[0],
			) => {
				if (args.model === "member") {
					sawMemberCreate = true;
				}
				return originalCreate(args);
			}) as typeof originalCreate);
		try {
			await expect(
				auth.api.addMember({
					body: {
						organizationId: orgId,
						userId: target.id,
						role: "member",
						teamId: team.id,
					},
				}),
			).rejects.toMatchObject({
				status: "UNAUTHORIZED",
			});
		} finally {
			createSpy.mockRestore();
		}
		expect(sawMemberCreate).toBe(false);

		// Case 3: When createMember loses a uniqueness race after team admission,
		// addMember removes a newly acquired seat and preserves a pre-existing seat.
		const openTeam = await auth.api.createTeam({
			headers: ownerHeaders,
			body: { name: "AddMember Rollback Team", organizationId: orgId },
		});
		const { user: raceUser } = await auth.api.signUpEmail({
			body: {
				email: "addmember-race@example.com",
				password: "password123",
				name: "AddMember Race",
			},
		});
		let injectedRaceMember = false;
		const raceCreateSpy = vi
			.spyOn(ctx.adapter, "create")
			.mockImplementation((async (
				args: Parameters<typeof originalCreate>[0],
			) => {
				if (
					args.model === "member" &&
					(args.data as { userId?: string }).userId === raceUser.id &&
					!injectedRaceMember
				) {
					injectedRaceMember = true;
					await originalCreate({
						model: "member",
						data: {
							organizationId: orgId,
							userId: raceUser.id,
							role: "admin",
							createdAt: new Date(),
						},
					});
				}
				return originalCreate(args);
			}) as typeof originalCreate);
		try {
			await expect(
				auth.api.addMember({
					headers: ownerHeaders,
					body: {
						organizationId: orgId,
						userId: raceUser.id,
						role: "member",
						teamId: openTeam.id,
					},
				}),
			).rejects.toMatchObject({
				status: "BAD_REQUEST",
				body: {
					code: ORGANIZATION_ERROR_CODES
						.USER_IS_ALREADY_A_MEMBER_OF_THIS_ORGANIZATION.code,
				},
			});
		} finally {
			raceCreateSpy.mockRestore();
		}
		expect(injectedRaceMember).toBe(true);
		expect(
			await db.findMany({
				model: "teamMember",
				where: [
					{ field: "teamId", value: openTeam.id },
					{ field: "userId", value: raceUser.id },
				],
			}),
		).toHaveLength(0);
		expect(
			(
				await db.findOne<{ memberCount: number }>({
					model: "team",
					where: [{ field: "id", value: openTeam.id }],
				})
			)?.memberCount,
		).toBe(0);

		// Case 4: Pre-existing team seat survives when addMember loses a uniqueness race.
		const { user: existingSeatUser } = await auth.api.signUpEmail({
			body: {
				email: "addmember-existing-seat@example.com",
				password: "password123",
				name: "AddMember Existing Seat",
			},
		});
		const preExistingSeat = await db.create<{ id: string }>({
			model: "teamMember",
			data: {
				teamId: openTeam.id,
				userId: existingSeatUser.id,
				createdAt: new Date(),
			},
		});
		await db.update({
			model: "team",
			where: [{ field: "id", value: openTeam.id }],
			update: { memberCount: 1 },
		});
		let injectedExistingSeatCompetitor = false;
		const existingSeatSpy = vi
			.spyOn(ctx.adapter, "create")
			.mockImplementation((async (
				args: Parameters<typeof originalCreate>[0],
			) => {
				if (
					args.model === "member" &&
					(args.data as { userId?: string }).userId === existingSeatUser.id &&
					!injectedExistingSeatCompetitor
				) {
					injectedExistingSeatCompetitor = true;
					await originalCreate({
						model: "member",
						data: {
							organizationId: orgId,
							userId: existingSeatUser.id,
							role: "admin",
							createdAt: new Date(),
						},
					});
				}
				return originalCreate(args);
			}) as typeof originalCreate);
		try {
			await expect(
				auth.api.addMember({
					headers: ownerHeaders,
					body: {
						organizationId: orgId,
						userId: existingSeatUser.id,
						role: "member",
						teamId: openTeam.id,
					},
				}),
			).rejects.toMatchObject({
				status: "BAD_REQUEST",
				body: {
					code: ORGANIZATION_ERROR_CODES
						.USER_IS_ALREADY_A_MEMBER_OF_THIS_ORGANIZATION.code,
				},
			});
		} finally {
			existingSeatSpy.mockRestore();
		}
		expect(injectedExistingSeatCompetitor).toBe(true);
		const survivingPreExistingSeats = await db.findMany<{ id: string }>({
			model: "teamMember",
			where: [
				{ field: "teamId", value: openTeam.id },
				{ field: "userId", value: existingSeatUser.id },
			],
		});
		expect(survivingPreExistingSeats.map((row) => row.id)).toEqual([
			preExistingSeat.id,
		]);
		expect(
			(
				await db.findOne<{ memberCount: number }>({
					model: "team",
					where: [{ field: "id", value: openTeam.id }],
				})
			)?.memberCount,
		).toBe(1);
	});

	it("revokes old team grants when org-only re-admission races removeMember or leaveOrganization on non-transactional adapters", async () => {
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
						teams: { enabled: true, maximumMembersPerTeam: 1 },
						async sendInvitationEmail() {},
					}),
				],
			});

		const ctx = await auth.$context;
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
				body: { name: "Revoke Race Org", slug: "revoke-race-org" },
			});
			const secretTeam = await auth.api.createTeam({
				headers: ownerHeaders,
				body: { name: "Secret Team", organizationId: org!.id },
			});

			// Subcase 1: removeMember racing org-only acceptInvitation
			const email1 = "race-remove@example.com";
			const { user: user1 } = await auth.api.signUpEmail({
				body: {
					email: email1,
					password: "password123",
					name: "Race Remove User",
				},
			});
			const member1 = await auth.api.addMember({
				headers: ownerHeaders,
				body: {
					organizationId: org!.id,
					userId: user1.id,
					role: "member",
					teamId: secretTeam.id,
				},
			});
			const orgOnlyInvite1 = await db.create<{ id: string }>({
				model: "invitation",
				data: {
					organizationId: org!.id,
					email: email1,
					role: "member",
					status: "pending",
					expiresAt: new Date(Date.now() + 60_000),
					inviterId: owner.id,
					createdAt: new Date(),
				},
			});
			const { headers: user1Headers } = await signInWithUser(
				email1,
				"password123",
			);

			const originalDeleteMany = ctx.adapter.deleteMany.bind(ctx.adapter);
			let reAdmittedInRace = false;
			const deleteSpy = vi
				.spyOn(ctx.adapter, "deleteMany")
				.mockImplementation(async (args) => {
					const deleted = await originalDeleteMany(args);
					if (args.model === "member" && !reAdmittedInRace) {
						reAdmittedInRace = true;
						await auth.api.acceptInvitation({
							headers: user1Headers,
							body: { invitationId: orgOnlyInvite1.id },
						});
					}
					return deleted;
				});

			try {
				await auth.api.removeMember({
					headers: ownerHeaders,
					body: {
						organizationId: org!.id,
						memberIdOrEmail: member1!.id,
					},
				});
			} finally {
				deleteSpy.mockRestore();
			}

			expect(reAdmittedInRace).toBe(true);
			const user1Members = await db.findMany<{ id: string }>({
				model: "member",
				where: [
					{ field: "organizationId", value: org!.id },
					{ field: "userId", value: user1.id },
				],
			});
			expect(user1Members).toHaveLength(1);
			expect(user1Members[0]!.id).not.toBe(member1!.id);
			expect(
				await db.findMany({
					model: "teamMember",
					where: [
						{ field: "teamId", value: secretTeam.id },
						{ field: "userId", value: user1.id },
					],
				}),
			).toHaveLength(0);
			expect(
				(
					await db.findOne<{ memberCount: number }>({
						model: "team",
						where: [{ field: "id", value: secretTeam.id }],
					})
				)?.memberCount,
			).toBe(0);
			await expect(
				auth.api.listTeamMembers({
					headers: user1Headers,
					query: { teamId: secretTeam.id },
				}),
			).rejects.toMatchObject({
				status: "BAD_REQUEST",
				body: {
					code: ORGANIZATION_ERROR_CODES.USER_IS_NOT_A_MEMBER_OF_THE_TEAM.code,
				},
			});

			// Subcase 2: leaveOrganization racing org-only acceptInvitation
			await auth.api.addTeamMember({
				headers: ownerHeaders,
				body: {
					teamId: secretTeam.id,
					userId: user1.id,
					organizationId: org!.id,
				},
			});
			const orgOnlyInvite2 = await db.create<{ id: string }>({
				model: "invitation",
				data: {
					organizationId: org!.id,
					email: email1,
					role: "member",
					status: "pending",
					expiresAt: new Date(Date.now() + 60_000),
					inviterId: owner.id,
					createdAt: new Date(),
				},
			});
			let reAdmittedOnLeave = false;
			const leaveDeleteSpy = vi
				.spyOn(ctx.adapter, "deleteMany")
				.mockImplementation(async (args) => {
					const deleted = await originalDeleteMany(args);
					if (args.model === "member" && !reAdmittedOnLeave) {
						reAdmittedOnLeave = true;
						await auth.api.acceptInvitation({
							headers: user1Headers,
							body: { invitationId: orgOnlyInvite2.id },
						});
					}
					return deleted;
				});
			try {
				await auth.api.leaveOrganization({
					headers: user1Headers,
					body: { organizationId: org!.id },
				});
			} finally {
				leaveDeleteSpy.mockRestore();
			}

			expect(reAdmittedOnLeave).toBe(true);
			expect(
				await db.findMany({
					model: "teamMember",
					where: [
						{ field: "teamId", value: secretTeam.id },
						{ field: "userId", value: user1.id },
					],
				}),
			).toHaveLength(0);
			expect(
				(
					await db.findOne<{ memberCount: number }>({
						model: "team",
						where: [{ field: "id", value: secretTeam.id }],
					})
				)?.memberCount,
			).toBe(0);

			// Subcase 3: concurrent team-scoped re-admission to the SAME team survives
			// with accurate seat count (maximumMembersPerTeam: 1).
			await auth.api.addTeamMember({
				headers: ownerHeaders,
				body: {
					teamId: secretTeam.id,
					userId: user1.id,
					organizationId: org!.id,
				},
			});
			const sameTeamInvite = await db.create<{ id: string }>({
				model: "invitation",
				data: {
					organizationId: org!.id,
					email: email1,
					role: "member",
					teamId: secretTeam.id,
					status: "pending",
					expiresAt: new Date(Date.now() + 60_000),
					inviterId: owner.id,
					createdAt: new Date(),
				},
			});
			const currentMember = await db.findOne<{ id: string }>({
				model: "member",
				where: [
					{ field: "organizationId", value: org!.id },
					{ field: "userId", value: user1.id },
				],
			});
			let reAdmittedSameTeam = false;
			const sameTeamSpy = vi
				.spyOn(ctx.adapter, "deleteMany")
				.mockImplementation(async (args) => {
					const deleted = await originalDeleteMany(args);
					if (args.model === "member" && !reAdmittedSameTeam) {
						reAdmittedSameTeam = true;
						await auth.api.acceptInvitation({
							headers: user1Headers,
							body: { invitationId: sameTeamInvite.id },
						});
					}
					return deleted;
				});
			try {
				await auth.api.removeMember({
					headers: ownerHeaders,
					body: {
						organizationId: org!.id,
						memberIdOrEmail: currentMember!.id,
					},
				});
			} finally {
				sameTeamSpy.mockRestore();
			}

			expect(reAdmittedSameTeam).toBe(true);
			const survivingTeamMembers = await db.findMany<{ userId: string }>({
				model: "teamMember",
				where: [
					{ field: "teamId", value: secretTeam.id },
					{ field: "userId", value: user1.id },
				],
			});
			expect(survivingTeamMembers).toHaveLength(1);
			expect(
				(
					await db.findOne<{ memberCount: number }>({
						model: "team",
						where: [{ field: "id", value: secretTeam.id }],
					})
				)?.memberCount,
			).toBe(1);
			const roster = await auth.api.listTeamMembers({
				headers: user1Headers,
				query: { teamId: secretTeam.id },
			});
			expect(roster.some((entry) => entry.userId === user1.id)).toBe(true);
		} finally {
			txSpy.mockRestore();
			if (ctx.adapter.options?.adapterConfig && origTxConfig !== undefined) {
				ctx.adapter.options.adapterConfig.transaction = origTxConfig;
			}
		}
	});

	it("revokes pre-hook teams while preserving concurrent hook re-admission and handles concurrent removals under serial IDs", async () => {
		let orgId = "";
		let oldTeamId = "";
		let newTeamId = "";
		let targetUserId = "";
		let mode: "hook-readmit" | "concurrent-remove" | "none" = "none";
		let reAdmittedMemberId: string | undefined;
		let reAdmittedTeamMemberId: string | undefined;
		let runConcurrentRemoveAndReadmit!: () => Promise<void>;
		let dbRef!: Awaited<ReturnType<typeof getTestInstance>>["db"];

		const instance = await getTestInstance({
			advanced: { database: { generateId: "serial" } },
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
					teams: { enabled: true, maximumMembersPerTeam: 1 },
					async sendInvitationEmail() {},
					organizationHooks: {
						beforeRemoveMember: async () => {
							if (mode === "hook-readmit") {
								mode = "none";
								const newMember = await dbRef.create<{ id: string }>({
									model: "member",
									data: {
										organizationId: orgId,
										userId: targetUserId,
										role: "member",
										createdAt: new Date(Date.now() + 5_000),
									},
								});
								reAdmittedMemberId = newMember.id;
								const newTeamMember = await dbRef.create<{ id: string }>({
									model: "teamMember",
									data: {
										teamId: newTeamId,
										userId: targetUserId,
										createdAt: new Date(Date.now() + 5_000),
									},
								});
								reAdmittedTeamMemberId = newTeamMember.id;
							} else if (mode === "concurrent-remove") {
								mode = "none";
								await runConcurrentRemoveAndReadmit();
							}
						},
					},
				}),
			],
		});
		dbRef = instance.db;
		const { auth, signInWithTestUser, signInWithUser, db } = instance;

		const { headers: ownerHeaders, user: owner } = await signInWithTestUser();
		const org = await auth.api.createOrganization({
			headers: ownerHeaders,
			body: { name: "Serial Remove Org", slug: "serial-remove-org" },
		});
		orgId = org!.id;

		const oldTeam = await auth.api.createTeam({
			headers: ownerHeaders,
			body: { name: "Old Team", organizationId: orgId },
		});
		oldTeamId = oldTeam.id;
		const newTeam = await auth.api.createTeam({
			headers: ownerHeaders,
			body: { name: "New Team", organizationId: orgId },
		});
		newTeamId = newTeam.id;

		// Subcase 1: pre-hook oldTeam is revoked while re-admitted member + newTeam survive.
		const { user: user1 } = await auth.api.signUpEmail({
			body: {
				email: "hook-readmit@example.com",
				password: "password123",
				name: "Hook Readmit",
			},
		});
		targetUserId = user1.id;
		const member1 = await auth.api.addMember({
			headers: ownerHeaders,
			body: {
				organizationId: orgId,
				userId: user1.id,
				role: "member",
				teamId: oldTeamId,
			},
		});

		mode = "hook-readmit";
		await auth.api.removeMember({
			headers: ownerHeaders,
			body: { organizationId: orgId, memberIdOrEmail: member1!.id },
		});

		expect(
			await db.findMany({
				model: "teamMember",
				where: [
					{ field: "teamId", value: oldTeamId },
					{ field: "userId", value: user1.id },
				],
			}),
		).toHaveLength(0);
		expect(
			(
				await db.findOne<{ memberCount: number }>({
					model: "team",
					where: [{ field: "id", value: oldTeamId }],
				})
			)?.memberCount,
		).toBe(0);
		const remainingMembers1 = await db.findMany<{ id: string }>({
			model: "member",
			where: [
				{ field: "organizationId", value: orgId },
				{ field: "userId", value: user1.id },
			],
		});
		expect(remainingMembers1.map((m) => String(m.id))).toEqual([
			String(reAdmittedMemberId),
		]);
		const remainingNewTeam = await db.findMany<{ id: string }>({
			model: "teamMember",
			where: [
				{ field: "teamId", value: newTeamId },
				{ field: "userId", value: user1.id },
			],
		});
		expect(remainingNewTeam.map((tm) => String(tm.id))).toEqual([
			String(reAdmittedTeamMemberId),
		]);

		// Subcase 2: two concurrent removeMember calls under SQLite serial IDs where
		// Remove2 finishes and re-admits the user to oldTeam before Remove1 resumes.
		const email2 = "serial-concurrent@example.com";
		const { user: user2 } = await auth.api.signUpEmail({
			body: {
				email: email2,
				password: "password123",
				name: "Serial Concurrent",
			},
		});
		const { headers: user2Headers } = await signInWithUser(
			email2,
			"password123",
		);
		const member2 = await auth.api.addMember({
			headers: ownerHeaders,
			body: {
				organizationId: orgId,
				userId: user2.id,
				role: "member",
				teamId: oldTeamId,
			},
		});
		const reAdmitInvite = await db.create<{ id: string }>({
			model: "invitation",
			data: {
				organizationId: orgId,
				email: email2,
				role: "member",
				teamId: oldTeamId,
				status: "pending",
				expiresAt: new Date(Date.now() + 60_000),
				inviterId: owner.id,
				createdAt: new Date(),
			},
		});
		runConcurrentRemoveAndReadmit = async () => {
			// Second removeMember completes, then user is re-admitted to the same team
			// after a 10ms delay so SQLite serial rowid reuse has a distinct createdAt.
			await auth.api.removeMember({
				headers: ownerHeaders,
				body: {
					organizationId: orgId,
					memberIdOrEmail: member2!.id,
				},
			});
			await new Promise((resolve) => setTimeout(resolve, 10));
			const accepted = await auth.api.acceptInvitation({
				headers: user2Headers,
				body: { invitationId: reAdmitInvite.id },
			});
			reAdmittedMemberId = accepted?.member.id;
		};

		mode = "concurrent-remove";
		await auth.api.removeMember({
			headers: ownerHeaders,
			body: { organizationId: orgId, memberIdOrEmail: member2!.id },
		});

		const remainingMembers2 = await db.findMany<{ id: string }>({
			model: "member",
			where: [
				{ field: "organizationId", value: orgId },
				{ field: "userId", value: user2.id },
			],
		});
		expect(remainingMembers2).toHaveLength(1);
		expect(String(remainingMembers2[0]!.id)).toBe(String(reAdmittedMemberId));
		expect(
			await db.findMany({
				model: "teamMember",
				where: [
					{ field: "teamId", value: oldTeamId },
					{ field: "userId", value: user2.id },
				],
			}),
		).toHaveLength(1);
		expect(
			(
				await db.findOne<{ memberCount: number }>({
					model: "team",
					where: [{ field: "id", value: oldTeamId }],
				})
			)?.memberCount,
		).toBe(1);
	});

	it("does not leave an orphan team grant when removeMember completes during addTeamMember", async () => {
		let triggerRemoval = false;
		let runRemoval!: () => Promise<void>;

		const instance = await getTestInstance({
			plugins: [
				organization({
					teams: { enabled: true, maximumMembersPerTeam: 1 },
					organizationHooks: {
						beforeAddTeamMember: async () => {
							if (triggerRemoval) {
								triggerRemoval = false;
								await runRemoval();
							}
						},
					},
				}),
			],
		});
		const { auth, signInWithTestUser, db } = instance;

		const { headers: ownerHeaders } = await signInWithTestUser();
		const org = await auth.api.createOrganization({
			headers: ownerHeaders,
			body: { name: "AddTeam Race Org", slug: "addteam-race-org" },
		});
		const orgId = org!.id;

		const team = await auth.api.createTeam({
			headers: ownerHeaders,
			body: { name: "Orphan Guard Team", organizationId: orgId },
		});
		const { user } = await auth.api.signUpEmail({
			body: {
				email: "orphan-team@example.com",
				password: "password123",
				name: "Orphan Team User",
			},
		});
		const member = await auth.api.addMember({
			headers: ownerHeaders,
			body: { organizationId: orgId, userId: user.id, role: "member" },
		});
		runRemoval = async () => {
			await auth.api.removeMember({
				headers: ownerHeaders,
				body: {
					organizationId: orgId,
					memberIdOrEmail: member!.id,
				},
			});
		};

		triggerRemoval = true;
		await expect(
			auth.api.addTeamMember({
				headers: ownerHeaders,
				body: {
					teamId: team.id,
					userId: user.id,
					organizationId: orgId,
				},
			}),
		).rejects.toMatchObject({
			status: "BAD_REQUEST",
			body: {
				code: ORGANIZATION_ERROR_CODES.USER_IS_NOT_A_MEMBER_OF_THE_ORGANIZATION
					.code,
			},
		});

		expect(
			await db.findMany({
				model: "teamMember",
				where: [
					{ field: "teamId", value: team.id },
					{ field: "userId", value: user.id },
				],
			}),
		).toHaveLength(0);
		expect(
			(
				await db.findOne<{ memberCount: number }>({
					model: "team",
					where: [{ field: "id", value: team.id }],
				})
			)?.memberCount,
		).toBe(0);

		// Also reject and roll back when the original member is removed and
		// replaced by a new org-only membership while addTeamMember is in flight.
		const member2 = await auth.api.addMember({
			headers: ownerHeaders,
			body: { organizationId: orgId, userId: user.id, role: "member" },
		});
		runRemoval = async () => {
			await auth.api.removeMember({
				headers: ownerHeaders,
				body: {
					organizationId: orgId,
					memberIdOrEmail: member2!.id,
				},
			});
			await auth.api.addMember({
				headers: ownerHeaders,
				body: { organizationId: orgId, userId: user.id, role: "member" },
			});
		};
		triggerRemoval = true;
		await expect(
			auth.api.addTeamMember({
				headers: ownerHeaders,
				body: {
					teamId: team.id,
					userId: user.id,
					organizationId: orgId,
				},
			}),
		).rejects.toMatchObject({
			status: "BAD_REQUEST",
			body: {
				code: ORGANIZATION_ERROR_CODES.USER_IS_NOT_A_MEMBER_OF_THE_ORGANIZATION
					.code,
			},
		});
		expect(
			await db.findMany({
				model: "teamMember",
				where: [
					{ field: "teamId", value: team.id },
					{ field: "userId", value: user.id },
				],
			}),
		).toHaveLength(0);
		expect(
			(
				await db.findOne<{ memberCount: number }>({
					model: "team",
					where: [{ field: "id", value: team.id }],
				})
			)?.memberCount,
		).toBe(0);
	});
});

describe("organization dynamic role logical uniqueness", () => {
	it("deletes a losing createOrgRole insert when a concurrent role lands after pre-check", async () => {
		const { auth, signInWithTestUser, db } = await getTestInstance({
			advanced: { database: { defaultFindManyLimit: 2 } },
			plugins: [
				organization({
					ac,
					roles: acRoles,
					dynamicAccessControl: { enabled: true },
				}),
			],
		});

		const { headers } = await signInWithTestUser();
		const org = await auth.api.createOrganization({
			headers,
			body: { name: "Role Race Org", slug: "role-race-org" },
		});

		const ctx = await auth.$context;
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
					{
						organizationId: string;
						role: string;
						permission: string;
						createdAt: Date;
					},
					{ id: string }
				>({
					model: "organizationRole",
					data: {
						organizationId: org!.id,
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
						organizationId: org!.id,
						role: "editor",
						permission: { project: ["update"] },
					},
				}),
			).rejects.toMatchObject({
				status: "BAD_REQUEST",
				body: {
					code: ORGANIZATION_ERROR_CODES.ROLE_NAME_IS_ALREADY_TAKEN.code,
				},
			});
		} finally {
			spy.mockRestore();
		}

		const roles = await db.findMany<{ id: string; permission: string }>({
			model: "organizationRole",
			where: [
				{ field: "organizationId", value: org!.id },
				{ field: "role", value: "editor" },
			],
		});
		expect(roles).toHaveLength(1);
		expect(roles[0]!.id).toBe(competingId);
		expect(JSON.parse(roles[0]!.permission)).toEqual({ project: ["read"] });
	});

	it("reverts a losing updateOrgRole rename without corrupting either role", async () => {
		const { auth, signInWithTestUser, db } = await getTestInstance({
			plugins: [
				organization({
					ac,
					roles: acRoles,
					dynamicAccessControl: { enabled: true },
				}),
			],
		});

		const { headers } = await signInWithTestUser();
		const org = await auth.api.createOrganization({
			headers,
			body: { name: "Rename Race Org", slug: "rename-race-org" },
		});

		const legacyRole = await db.create<{ id: string }>({
			model: "organizationRole",
			data: {
				organizationId: org!.id,
				role: "legacy",
				permission: JSON.stringify({ project: ["read"] }),
				createdAt: new Date("2025-01-01T00:00:00.000Z"),
			},
		});

		const ctx = await auth.$context;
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
					const competing = await db.create<{ id: string }>({
						model: "organizationRole",
						data: {
							organizationId: org!.id,
							role: "target",
							permission: JSON.stringify({ project: ["delete"] }),
							createdAt: new Date(Date.now() + 10_000),
						},
					});
					createdCompetingId = competing.id;
				}
				return originalUpdateMany(query);
			});

		try {
			await expect(
				auth.api.updateOrgRole({
					headers,
					body: {
						organizationId: org!.id,
						roleId: legacyRole.id,
						data: {
							roleName: "target",
							permission: { project: ["update"] },
						},
					},
				}),
			).rejects.toMatchObject({
				status: "BAD_REQUEST",
				body: {
					code: ORGANIZATION_ERROR_CODES.ROLE_NAME_IS_ALREADY_TAKEN.code,
				},
			});
		} finally {
			spy.mockRestore();
		}

		// Legacy role must be reverted to its original name AND untouched permissions.
		const reverted = await db.findOne<{ role: string; permission: string }>({
			model: "organizationRole",
			where: [{ field: "id", value: legacyRole.id }],
		});
		expect(reverted?.role).toBe("legacy");
		expect(JSON.parse(reverted!.permission)).toEqual({ project: ["read"] });

		// Competing role must survive untouched.
		const targetRows = await db.findMany<{ id: string; permission: string }>({
			model: "organizationRole",
			where: [
				{ field: "organizationId", value: org!.id },
				{ field: "role", value: "target" },
			],
		});
		expect(targetRows).toHaveLength(1);
		expect(targetRows[0]!.id).toBe(createdCompetingId);
		expect(JSON.parse(targetRows[0]!.permission)).toEqual({
			project: ["delete"],
		});
	});

	it("fails updateOrgRole when the target row moves before the atomic rename and permission update applies", async () => {
		const { auth, signInWithTestUser, db } = await getTestInstance({
			plugins: [
				organization({
					ac,
					roles: acRoles,
					dynamicAccessControl: { enabled: true },
				}),
			],
		});

		const { headers } = await signInWithTestUser();
		const org = await auth.api.createOrganization({
			headers,
			body: { name: "Rename Move Org", slug: "rename-move-org" },
		});

		const legacyRole = await db.create<{ id: string }>({
			model: "organizationRole",
			data: {
				organizationId: org!.id,
				role: "legacy",
				permission: JSON.stringify({ project: ["read"] }),
				createdAt: new Date("2025-01-01T00:00:00.000Z"),
			},
		});

		const ctx = await auth.$context;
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
							{ field: "organizationId", value: org!.id },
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
						organizationId: org!.id,
						roleId: legacyRole.id,
						data: {
							roleName: "target",
							permission: { project: ["update"] },
						},
					},
				}),
			).rejects.toMatchObject({
				status: "BAD_REQUEST",
				body: {
					code: ORGANIZATION_ERROR_CODES.ROLE_NOT_FOUND.code,
				},
			});
		} finally {
			spy.mockRestore();
		}

		const stored = await db.findOne<{ role: string; permission: string }>({
			model: "organizationRole",
			where: [{ field: "id", value: legacyRole.id }],
		});
		expect(stored?.role).toBe("moved-elsewhere");
		expect(JSON.parse(stored!.permission)).toEqual({ project: ["read"] });
	});

	it("deletes all pre-existing duplicate role rows on deleteOrgRole by roleId without deleting a concurrently re-created role", async () => {
		const { auth, signInWithTestUser, db } = await getTestInstance({
			advanced: { database: { defaultFindManyLimit: 2 } },
			plugins: [
				organization({
					ac,
					roles: acRoles,
					dynamicAccessControl: { enabled: true },
				}),
			],
		});

		const { headers } = await signInWithTestUser();
		const org = await auth.api.createOrganization({
			headers,
			body: { name: "Delete Role Org", slug: "delete-role-org" },
		});

		const seededIds: string[] = [];
		for (let i = 0; i < 3; i++) {
			const row = await db.create<{ id: string }>({
				model: "organizationRole",
				data: {
					organizationId: org!.id,
					role: "reviewer",
					permission: JSON.stringify({ project: ["read"] }),
					createdAt: new Date(Date.now() + i),
				},
			});
			seededIds.push(row.id);
		}

		// Simulate a brand-new "reviewer" role created after the snapshot was taken.
		const ctx = await auth.$context;
		const originalDeleteMany = ctx.adapter.deleteMany.bind(ctx.adapter);
		let recreatedRoleId: string | undefined;
		const spy = vi
			.spyOn(ctx.adapter, "deleteMany")
			.mockImplementation(async (args) => {
				if (args.model === "organizationRole" && !recreatedRoleId) {
					const created = await db.create<{ id: string }>({
						model: "organizationRole",
						data: {
							organizationId: org!.id,
							role: "reviewer",
							permission: JSON.stringify({ project: ["create"] }),
							createdAt: new Date(),
						},
					});
					recreatedRoleId = created.id;
				}
				return originalDeleteMany(args);
			});

		try {
			await auth.api.deleteOrgRole({
				headers,
				body: {
					organizationId: org!.id,
					roleId: seededIds[0]!,
				},
			});
		} finally {
			spy.mockRestore();
		}

		const remaining = await db.findMany<{ id: string }>({
			model: "organizationRole",
			where: [
				{ field: "organizationId", value: org!.id },
				{ field: "role", value: "reviewer" },
			],
		});
		expect(remaining.map((r) => r.id)).toEqual([recreatedRoleId]);
	});

	it("fails closed in hasPermission when conflicting duplicate role rows exist", async () => {
		const { auth, signInWithTestUser, signInWithUser, db } =
			await getTestInstance({
				advanced: { database: { defaultFindManyLimit: 2 } },
				plugins: [
					organization({
						ac,
						roles: acRoles,
						dynamicAccessControl: { enabled: true },
					}),
				],
			});

		const { headers: ownerHeaders } = await signInWithTestUser();
		const org = await auth.api.createOrganization({
			headers: ownerHeaders,
			body: { name: "Perm Org", slug: "perm-org" },
		});

		// Seed filler roles so the conflicting duplicate sits beyond defaultFindManyLimit: 2.
		await db.create({
			model: "organizationRole",
			data: {
				organizationId: org!.id,
				role: "editor",
				permission: JSON.stringify({ project: ["read", "update"] }),
				createdAt: new Date(),
			},
		});
		await db.create({
			model: "organizationRole",
			data: {
				organizationId: org!.id,
				role: "filler-1",
				permission: JSON.stringify({ project: ["read"] }),
				createdAt: new Date(),
			},
		});
		await db.create({
			model: "organizationRole",
			data: {
				organizationId: org!.id,
				role: "editor",
				permission: JSON.stringify({ project: ["read"] }),
				createdAt: new Date(),
			},
		});
		// Seed identical duplicate rows for "viewer" (different action ordering).
		await db.create({
			model: "organizationRole",
			data: {
				organizationId: org!.id,
				role: "viewer",
				permission: JSON.stringify({ project: ["read", "create"] }),
				createdAt: new Date(),
			},
		});
		await db.create({
			model: "organizationRole",
			data: {
				organizationId: org!.id,
				role: "viewer",
				permission: JSON.stringify({ project: ["create", "read"] }),
				createdAt: new Date(),
			},
		});

		const { user: editorUser } = await auth.api.signUpEmail({
			body: {
				email: "editor@example.com",
				password: "password123",
				name: "Editor",
			},
		});
		const editorMember = await auth.api.addMember({
			body: {
				organizationId: org!.id,
				userId: editorUser.id,
				role: "member",
			},
		});
		await auth.api.updateMemberRole({
			headers: ownerHeaders,
			body: {
				organizationId: org!.id,
				memberId: editorMember!.id,
				role: "editor",
			},
		});
		const { headers: editorHeaders } = await signInWithUser(
			"editor@example.com",
			"password123",
		);
		await auth.api.setActiveOrganization({
			headers: editorHeaders,
			body: { organizationId: org!.id },
		});

		// Conflicting duplicate "editor" rows must deny both "update" AND "read".
		expect(
			(
				await auth.api.hasPermission({
					headers: editorHeaders,
					body: { permissions: { project: ["update"] } },
				})
			).success,
		).toBe(false);
		expect(
			(
				await auth.api.hasPermission({
					headers: editorHeaders,
					body: { permissions: { project: ["read"] } },
				})
			).success,
		).toBe(false);

		// Identical duplicate "viewer" rows remain valid, and comma-separated
		// roles keep non-conflicted roles working.
		const { user: multiUser } = await auth.api.signUpEmail({
			body: {
				email: "multi@example.com",
				password: "password123",
				name: "Multi",
			},
		});
		const multiMember = await auth.api.addMember({
			body: {
				organizationId: org!.id,
				userId: multiUser.id,
				role: "member",
			},
		});
		await db.update({
			model: "member",
			where: [{ field: "id", value: multiMember!.id }],
			update: { role: "editor,viewer" },
		});
		const { headers: multiHeaders } = await signInWithUser(
			"multi@example.com",
			"password123",
		);
		await auth.api.setActiveOrganization({
			headers: multiHeaders,
			body: { organizationId: org!.id },
		});
		expect(
			(
				await auth.api.hasPermission({
					headers: multiHeaders,
					body: { permissions: { project: ["read"] } },
				})
			).success,
		).toBe(true);
		expect(
			(
				await auth.api.hasPermission({
					headers: multiHeaders,
					body: { permissions: { project: ["update"] } },
				})
			).success,
		).toBe(false);

		// Unrelated predefined owner role retains ac:delete permission despite a
		// conflicted dynamic role in the same organization.
		const ownerCanDelete = await auth.api.hasPermission({
			headers: ownerHeaders,
			body: { permissions: { ac: ["delete"] } },
		});
		expect(ownerCanDelete.success).toBe(true);
	});

	it("removes leftover duplicate role definitions when updateOrgRole renames a role", async () => {
		const { auth, signInWithTestUser, signInWithUser, db } =
			await getTestInstance({
				advanced: { database: { defaultFindManyLimit: 2 } },
				plugins: [
					organization({
						ac,
						roles: acRoles,
						dynamicAccessControl: { enabled: true },
					}),
				],
			});

		const { headers: ownerHeaders } = await signInWithTestUser();
		const org = await auth.api.createOrganization({
			headers: ownerHeaders,
			body: { name: "Legacy Rename Org", slug: "legacy-rename-org" },
		});

		for (let i = 0; i < 3; i++) {
			await db.create({
				model: "organizationRole",
				data: {
					organizationId: org!.id,
					role: "legacy-editor",
					permission: JSON.stringify({ project: ["read", "delete"] }),
					createdAt: new Date(Date.now() + i),
				},
			});
		}

		const { user: oldRoleUser } = await auth.api.signUpEmail({
			body: {
				email: "old-role@example.com",
				password: "password123",
				name: "Old Role User",
			},
		});
		const oldRoleMember = await auth.api.addMember({
			body: {
				organizationId: org!.id,
				userId: oldRoleUser.id,
				role: "member",
			},
		});
		await db.update({
			model: "member",
			where: [{ field: "id", value: oldRoleMember!.id }],
			update: { role: "legacy-editor" },
		});
		const { headers: oldRoleHeaders } = await signInWithUser(
			"old-role@example.com",
			"password123",
		);
		await auth.api.setActiveOrganization({
			headers: oldRoleHeaders,
			body: { organizationId: org!.id },
		});

		await auth.api.updateOrgRole({
			headers: ownerHeaders,
			body: {
				organizationId: org!.id,
				roleName: "legacy-editor",
				data: {
					roleName: "viewer-only",
					permission: { project: ["read"] },
				},
			},
		});

		expect(
			await db.findMany({
				model: "organizationRole",
				where: [
					{ field: "organizationId", value: org!.id },
					{ field: "role", value: "legacy-editor" },
				],
				limit: 10,
			}),
		).toHaveLength(0);

		const renamedRows = await db.findMany<{ id: string; permission: string }>({
			model: "organizationRole",
			where: [
				{ field: "organizationId", value: org!.id },
				{ field: "role", value: "viewer-only" },
			],
			limit: 10,
		});
		expect(renamedRows).toHaveLength(1);
		expect(JSON.parse(renamedRows[0]!.permission)).toEqual({
			project: ["read"],
		});

		expect(
			(
				await auth.api.hasPermission({
					headers: oldRoleHeaders,
					body: { permissions: { project: ["delete"] } },
				})
			).success,
		).toBe(false);
		expect(
			(
				await auth.api.hasPermission({
					headers: oldRoleHeaders,
					body: { permissions: { project: ["read"] } },
				})
			).success,
		).toBe(false);

		await db.update({
			model: "member",
			where: [{ field: "id", value: oldRoleMember!.id }],
			update: { role: "viewer-only" },
		});
		expect(
			(
				await auth.api.hasPermission({
					headers: oldRoleHeaders,
					body: { permissions: { project: ["read"] } },
				})
			).success,
		).toBe(true);
		expect(
			(
				await auth.api.hasPermission({
					headers: oldRoleHeaders,
					body: { permissions: { project: ["delete"] } },
				})
			).success,
		).toBe(false);
	});

	it("rejects renaming a role with conflicting duplicate definitions without modifying any row", async () => {
		const { auth, signInWithTestUser, db } = await getTestInstance({
			plugins: [
				organization({
					ac,
					roles: acRoles,
					dynamicAccessControl: { enabled: true },
				}),
			],
		});

		const { headers: ownerHeaders } = await signInWithTestUser();
		const org = await auth.api.createOrganization({
			headers: ownerHeaders,
			body: { name: "Conflicted Rename Org", slug: "conflicted-rename-org" },
		});

		const row1 = await db.create<{ id: string }>({
			model: "organizationRole",
			data: {
				organizationId: org!.id,
				role: "conflicted-role",
				permission: JSON.stringify({ project: ["delete"] }),
				createdAt: new Date("2025-01-01T00:00:00.000Z"),
			},
		});
		const row2 = await db.create<{ id: string }>({
			model: "organizationRole",
			data: {
				organizationId: org!.id,
				role: "conflicted-role",
				permission: JSON.stringify({ project: ["read"] }),
				createdAt: new Date("2025-01-02T00:00:00.000Z"),
			},
		});

		await expect(
			auth.api.updateOrgRole({
				headers: ownerHeaders,
				body: {
					organizationId: org!.id,
					roleName: "conflicted-role",
					data: {
						roleName: "renamed-role",
						permission: { project: ["read"] },
					},
				},
			}),
		).rejects.toMatchObject({
			status: "BAD_REQUEST",
			body: {
				code: ORGANIZATION_ERROR_CODES.CONFLICTING_DUPLICATE_ROLE_DEFINITIONS
					.code,
			},
		});

		const untouched = await db.findMany<{ id: string; permission: string }>({
			model: "organizationRole",
			where: [
				{ field: "organizationId", value: org!.id },
				{ field: "role", value: "conflicted-role" },
			],
		});
		expect(
			Object.fromEntries(
				untouched.map((row) => [row.id, JSON.parse(row.permission)]),
			),
		).toEqual({
			[row1.id]: { project: ["delete"] },
			[row2.id]: { project: ["read"] },
		});
		expect(
			await db.findMany({
				model: "organizationRole",
				where: [
					{ field: "organizationId", value: org!.id },
					{ field: "role", value: "renamed-role" },
				],
			}),
		).toHaveLength(0);

		// Updating permissions by roleName harmonizes duplicates so rename succeeds.
		await auth.api.updateOrgRole({
			headers: ownerHeaders,
			body: {
				organizationId: org!.id,
				roleName: "conflicted-role",
				data: { permission: { project: ["read"] } },
			},
		});
		await auth.api.updateOrgRole({
			headers: ownerHeaders,
			body: {
				organizationId: org!.id,
				roleName: "conflicted-role",
				data: { roleName: "renamed-role" },
			},
		});

		expect(
			await db.findMany({
				model: "organizationRole",
				where: [
					{ field: "organizationId", value: org!.id },
					{ field: "role", value: "conflicted-role" },
				],
			}),
		).toHaveLength(0);
		expect(
			await db.findMany({
				model: "organizationRole",
				where: [
					{ field: "organizationId", value: org!.id },
					{ field: "role", value: "renamed-role" },
				],
			}),
		).toHaveLength(1);
	});

	it("publishes renamed role name and reduced permissions atomically in one write", async () => {
		const { auth, signInWithTestUser, signInWithUser, db } =
			await getTestInstance({
				plugins: [
					organization({
						ac,
						roles: acRoles,
						dynamicAccessControl: { enabled: true },
					}),
				],
			});

		const { headers: ownerHeaders } = await signInWithTestUser();
		const org = await auth.api.createOrganization({
			headers: ownerHeaders,
			body: { name: "Atomic Rename Org", slug: "atomic-rename-org" },
		});

		const legacyRole = await db.create<{ id: string }>({
			model: "organizationRole",
			data: {
				organizationId: org!.id,
				role: "legacy-admin",
				permission: JSON.stringify({ project: ["read", "delete"] }),
				createdAt: new Date("2025-01-01T00:00:00.000Z"),
			},
		});

		const { user: viewerUser } = await auth.api.signUpEmail({
			body: {
				email: "atomic-viewer@example.com",
				password: "password123",
				name: "Atomic Viewer",
			},
		});
		const viewerMember = await auth.api.addMember({
			body: {
				organizationId: org!.id,
				userId: viewerUser.id,
				role: "member",
			},
		});
		await db.update({
			model: "member",
			where: [{ field: "id", value: viewerMember!.id }],
			update: { role: "viewer" },
		});
		const { headers: viewerHeaders } = await signInWithUser(
			"atomic-viewer@example.com",
			"password123",
		);
		await auth.api.setActiveOrganization({
			headers: viewerHeaders,
			body: { organizationId: org!.id },
		});

		const ctx = await auth.$context;
		const originalUpdateMany = ctx.adapter.updateMany.bind(ctx.adapter);
		const observedWrites: Record<string, unknown>[] = [];
		const observedViewerCanDelete: boolean[] = [];

		const spy = vi
			.spyOn(ctx.adapter, "updateMany")
			.mockImplementation(async (query) => {
				const count = await originalUpdateMany(query);
				if (query.model === "organizationRole") {
					observedWrites.push({ ...(query.update as Record<string, unknown>) });
					const check = await auth.api.hasPermission({
						headers: viewerHeaders,
						body: { permissions: { project: ["delete"] } },
					});
					observedViewerCanDelete.push(check.success);
				}
				return count;
			});

		try {
			await auth.api.updateOrgRole({
				headers: ownerHeaders,
				body: {
					organizationId: org!.id,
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

		expect(
			(
				await auth.api.hasPermission({
					headers: viewerHeaders,
					body: { permissions: { project: ["read"] } },
				})
			).success,
		).toBe(true);
	});

	it("deletes multi-chunk identical duplicates before publishing the renamed role", async () => {
		const { auth, signInWithTestUser, signInWithUser, db } =
			await getTestInstance({
				advanced: { database: { defaultFindManyLimit: 50 } },
				plugins: [
					organization({
						ac,
						roles: acRoles,
						dynamicAccessControl: { enabled: true },
					}),
				],
			});

		const { headers: ownerHeaders } = await signInWithTestUser();
		const org = await auth.api.createOrganization({
			headers: ownerHeaders,
			body: { name: "Bulk Duplicate Org", slug: "bulk-duplicate-org" },
		});

		for (let i = 0; i < 95; i++) {
			await db.create({
				model: "organizationRole",
				data: {
					organizationId: org!.id,
					role: "bulk-legacy",
					permission: JSON.stringify({ project: ["read", "delete"] }),
					createdAt: new Date(Date.now() + i),
				},
			});
		}

		const { user: oldUser } = await auth.api.signUpEmail({
			body: {
				email: "bulk-old@example.com",
				password: "password123",
				name: "Bulk Old",
			},
		});
		const oldMember = await auth.api.addMember({
			body: {
				organizationId: org!.id,
				userId: oldUser.id,
				role: "member",
			},
		});
		await db.update({
			model: "member",
			where: [{ field: "id", value: oldMember!.id }],
			update: { role: "bulk-legacy" },
		});
		const { headers: oldHeaders } = await signInWithUser(
			"bulk-old@example.com",
			"password123",
		);
		await auth.api.setActiveOrganization({
			headers: oldHeaders,
			body: { organizationId: org!.id },
		});

		const ctx = await auth.$context;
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
										{ field: "organizationId", value: org!.id },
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
				headers: ownerHeaders,
				body: {
					organizationId: org!.id,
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

		expect(
			await db.findMany({
				model: "organizationRole",
				where: [
					{ field: "organizationId", value: org!.id },
					{ field: "role", value: "bulk-legacy" },
				],
				limit: 200,
			}),
		).toHaveLength(0);
		const renamed = await db.findMany<{ permission: string }>({
			model: "organizationRole",
			where: [
				{ field: "organizationId", value: org!.id },
				{ field: "role", value: "bulk-viewer" },
			],
			limit: 10,
		});
		expect(renamed).toHaveLength(1);
		expect(JSON.parse(renamed[0]!.permission)).toEqual({ project: ["read"] });
		expect(
			(
				await auth.api.hasPermission({
					headers: oldHeaders,
					body: { permissions: { project: ["read"] } },
				})
			).success,
		).toBe(false);
	});

	it("aborts rename when a sibling becomes conflicting between snapshot and deletion", async () => {
		const { auth, signInWithTestUser, signInWithUser, db } =
			await getTestInstance({
				plugins: [
					organization({
						ac,
						roles: acRoles,
						dynamicAccessControl: { enabled: true },
					}),
				],
			});

		const { headers: ownerHeaders } = await signInWithTestUser();
		const org = await auth.api.createOrganization({
			headers: ownerHeaders,
			body: { name: "Sibling Conflict Race Org", slug: "sibling-conflict-org" },
		});

		const row1 = await db.create<{ id: string }>({
			model: "organizationRole",
			data: {
				organizationId: org!.id,
				role: "race-dup",
				permission: JSON.stringify({ project: ["read", "delete"] }),
				createdAt: new Date("2025-01-01T00:00:00.000Z"),
			},
		});
		const row2 = await db.create<{ id: string }>({
			model: "organizationRole",
			data: {
				organizationId: org!.id,
				role: "race-dup",
				permission: JSON.stringify({ project: ["read", "delete"] }),
				createdAt: new Date("2025-01-02T00:00:00.000Z"),
			},
		});

		const { user: dupUser } = await auth.api.signUpEmail({
			body: {
				email: "race-dup@example.com",
				password: "password123",
				name: "Race Dup",
			},
		});
		const dupMember = await auth.api.addMember({
			body: {
				organizationId: org!.id,
				userId: dupUser.id,
				role: "member",
			},
		});
		await db.update({
			model: "member",
			where: [{ field: "id", value: dupMember!.id }],
			update: { role: "race-dup" },
		});
		const { headers: dupHeaders } = await signInWithUser(
			"race-dup@example.com",
			"password123",
		);
		await auth.api.setActiveOrganization({
			headers: dupHeaders,
			body: { organizationId: org!.id },
		});

		const ctx = await auth.$context;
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
					headers: ownerHeaders,
					body: {
						organizationId: org!.id,
						roleId: row1.id,
						data: {
							roleName: "race-viewer",
							permission: { project: ["read"] },
						},
					},
				}),
			).rejects.toMatchObject({
				status: "BAD_REQUEST",
				body: {
					code: ORGANIZATION_ERROR_CODES.CONFLICTING_DUPLICATE_ROLE_DEFINITIONS
						.code,
				},
			});
		} finally {
			spy.mockRestore();
			txSpy.mockRestore();
		}

		expect(
			await db.findMany({
				model: "organizationRole",
				where: [
					{ field: "organizationId", value: org!.id },
					{ field: "role", value: "race-viewer" },
				],
			}),
		).toHaveLength(0);
		expect(
			await db.findMany({
				model: "organizationRole",
				where: [
					{ field: "organizationId", value: org!.id },
					{ field: "role", value: "race-dup" },
				],
			}),
		).toHaveLength(2);
		expect(
			(
				await auth.api.hasPermission({
					headers: dupHeaders,
					body: { permissions: { project: ["delete"] } },
				})
			).success,
		).toBe(false);
		expect(
			(
				await auth.api.hasPermission({
					headers: dupHeaders,
					body: { permissions: { project: ["read"] } },
				})
			).success,
		).toBe(false);
	});

	it("leaves the canonical role untouched and never publishes the target name when a duplicate delete chunk fails", async () => {
		const { auth, signInWithTestUser, signInWithUser, db } =
			await getTestInstance({
				plugins: [
					organization({
						ac,
						roles: acRoles,
						dynamicAccessControl: { enabled: true },
					}),
				],
			});

		const { headers: ownerHeaders } = await signInWithTestUser();
		const org = await auth.api.createOrganization({
			headers: ownerHeaders,
			body: { name: "Partial Delete Failure Org", slug: "partial-delete-org" },
		});

		for (let i = 0; i < 95; i++) {
			await db.create({
				model: "organizationRole",
				data: {
					organizationId: org!.id,
					role: "partial-legacy",
					permission: JSON.stringify({ project: ["read", "delete"] }),
					createdAt: new Date(Date.now() + i),
				},
			});
		}

		const { user: oldUser } = await auth.api.signUpEmail({
			body: {
				email: "partial-old@example.com",
				password: "password123",
				name: "Partial Old",
			},
		});
		const oldMember = await auth.api.addMember({
			body: {
				organizationId: org!.id,
				userId: oldUser.id,
				role: "member",
			},
		});
		await db.update({
			model: "member",
			where: [{ field: "id", value: oldMember!.id }],
			update: { role: "partial-legacy" },
		});
		const { headers: oldHeaders } = await signInWithUser(
			"partial-old@example.com",
			"password123",
		);
		await auth.api.setActiveOrganization({
			headers: oldHeaders,
			body: { organizationId: org!.id },
		});

		const ctx = await auth.$context;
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
			await expect(
				auth.api.updateOrgRole({
					headers: ownerHeaders,
					body: {
						organizationId: org!.id,
						roleName: "partial-legacy",
						data: {
							roleName: "partial-viewer",
							permission: { project: ["read"] },
						},
					},
				}),
			).rejects.toThrow("simulated transactional delete failure");
		} finally {
			rollbackTxSpy.mockRestore();
		}
		expect(
			await db.findMany({
				model: "organizationRole",
				where: [
					{ field: "organizationId", value: org!.id },
					{ field: "role", value: "partial-legacy" },
				],
				limit: 200,
			}),
		).toHaveLength(95);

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
			await expect(
				auth.api.updateOrgRole({
					headers: ownerHeaders,
					body: {
						organizationId: org!.id,
						roleName: "partial-legacy",
						data: {
							roleName: "partial-viewer",
							permission: { project: ["read"] },
						},
					},
				}),
			).rejects.toThrow("simulated second chunk delete failure");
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

		expect(
			await db.findMany({
				model: "organizationRole",
				where: [
					{ field: "organizationId", value: org!.id },
					{ field: "role", value: "partial-viewer" },
				],
				limit: 10,
			}),
		).toHaveLength(0);
		expect(
			(
				await auth.api.hasPermission({
					headers: oldHeaders,
					body: { permissions: { project: ["delete"] } },
				})
			).success,
		).toBe(true);

		// Retrying after the transient delete failure completes the rename cleanly.
		await auth.api.updateOrgRole({
			headers: ownerHeaders,
			body: {
				organizationId: org!.id,
				roleName: "partial-legacy",
				data: {
					roleName: "partial-viewer",
					permission: { project: ["read"] },
				},
			},
		});
		expect(
			await db.findMany({
				model: "organizationRole",
				where: [
					{ field: "organizationId", value: org!.id },
					{ field: "role", value: "partial-legacy" },
				],
				limit: 200,
			}),
		).toHaveLength(0);
		expect(
			await db.findMany({
				model: "organizationRole",
				where: [
					{ field: "organizationId", value: org!.id },
					{ field: "role", value: "partial-viewer" },
				],
				limit: 10,
			}),
		).toHaveLength(1);
	});

	it("does not clobber a concurrent update when reverting a losing post-commit rename", async () => {
		const store: Record<string, Record<string, unknown>[]> = {
			user: [],
			session: [],
			account: [],
			verification: [],
			organization: [],
			member: [],
			invitation: [],
			organizationRole: [],
		};
		const { auth, signInWithTestUser, db } = await getTestInstance({
			database: memoryAdapter(store, { debugLogs: false }),
			plugins: [
				organization({
					ac,
					roles: acRoles,
					dynamicAccessControl: { enabled: true },
				}),
			],
		});

		const { headers } = await signInWithTestUser();
		const org = await auth.api.createOrganization({
			headers,
			body: { name: "Guarded Revert Org", slug: "guarded-revert-org" },
		});

		const legacyRole = await db.create<{ id: string }>({
			model: "organizationRole",
			data: {
				organizationId: org!.id,
				role: "legacy",
				permission: JSON.stringify({ project: ["read"] }),
				createdAt: new Date("2025-01-01T00:00:00.000Z"),
			},
		});

		const ctx = await auth.$context;
		let renamedInTx!: () => void;
		const txRenamed = new Promise<void>((resolve) => {
			renamedInTx = resolve;
		});
		let allowTxCommit!: () => void;
		const releaseTxCommit = new Promise<void>((resolve) => {
			allowTxCommit = resolve;
		});

		const txPromise = runWithTransaction(ctx.adapter, async () => {
			await auth.api.updateOrgRole({
				headers,
				body: {
					organizationId: org!.id,
					roleId: legacyRole.id,
					data: {
						roleName: "target",
						permission: { project: ["update"] },
					},
				},
			});
			renamedInTx();
			await releaseTxCommit;
		});

		await txRenamed;

		// Competing row claims "target" outside the transaction.
		await db.create({
			model: "organizationRole",
			data: {
				organizationId: org!.id,
				role: "target",
				permission: JSON.stringify({ project: ["delete"] }),
				createdAt: new Date(Date.now() + 10_000),
			},
		});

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
							{ field: "organizationId", value: org!.id },
						],
						update: { permission: JSON.stringify({ project: ["create"] }) },
					});
				}
				return originalBaseUpdateMany(query);
			});

		allowTxCommit();
		try {
			await expect(txPromise).rejects.toMatchObject({
				status: "BAD_REQUEST",
				body: {
					code: ORGANIZATION_ERROR_CODES.ROLE_NAME_IS_ALREADY_TAKEN.code,
				},
			});
		} finally {
			spy.mockRestore();
		}

		const stored = await db.findOne<{ role: string; permission: string }>({
			model: "organizationRole",
			where: [{ field: "id", value: legacyRole.id }],
		});
		expect(stored?.role).toBe("target");
		expect(JSON.parse(stored!.permission)).toEqual({ project: ["create"] });
	});

	it("does not falsely reject a chained role rename inside an outer transaction when the intermediate name is taken externally", async () => {
		const store: Record<string, Record<string, unknown>[]> = {
			user: [],
			session: [],
			account: [],
			verification: [],
			organization: [],
			member: [],
			invitation: [],
			organizationRole: [],
		};
		const { auth, signInWithTestUser, db } = await getTestInstance({
			database: memoryAdapter(store, { debugLogs: false }),
			plugins: [
				organization({
					ac,
					roles: acRoles,
					dynamicAccessControl: { enabled: true },
				}),
			],
		});

		const { headers } = await signInWithTestUser();
		const org = await auth.api.createOrganization({
			headers,
			body: { name: "Chained Rename Org", slug: "chained-rename-org" },
		});

		const legacyRole = await db.create<{ id: string }>({
			model: "organizationRole",
			data: {
				organizationId: org!.id,
				role: "role-a",
				permission: JSON.stringify({ project: ["read"] }),
				createdAt: new Date("2025-01-01T00:00:00.000Z"),
			},
		});

		const ctx = await auth.$context;
		let chainedInTx!: () => void;
		const txChained = new Promise<void>((resolve) => {
			chainedInTx = resolve;
		});
		let allowTxCommit!: () => void;
		const releaseTxCommit = new Promise<void>((resolve) => {
			allowTxCommit = resolve;
		});

		const txPromise = runWithTransaction(ctx.adapter, async () => {
			await auth.api.updateOrgRole({
				headers,
				body: {
					organizationId: org!.id,
					roleId: legacyRole.id,
					data: { roleName: "role-b" },
				},
			});
			await auth.api.updateOrgRole({
				headers,
				body: {
					organizationId: org!.id,
					roleId: legacyRole.id,
					data: { roleName: "role-c" },
				},
			});
			chainedInTx();
			await releaseTxCommit;
		});

		await txChained;

		const externalB = await db.create<{ id: string }>({
			model: "organizationRole",
			data: {
				organizationId: org!.id,
				role: "role-b",
				permission: JSON.stringify({ project: ["delete"] }),
				createdAt: new Date(Date.now() + 10_000),
			},
		});

		allowTxCommit();
		await expect(txPromise).resolves.toBeUndefined();

		const moved = await db.findOne<{ role: string }>({
			model: "organizationRole",
			where: [{ field: "id", value: legacyRole.id }],
		});
		expect(moved?.role).toBe("role-c");
		const storedB = await db.findOne<{ role: string }>({
			model: "organizationRole",
			where: [{ field: "id", value: externalB.id }],
		});
		expect(storedB?.role).toBe("role-b");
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
		const { auth, signInWithTestUser, db } = await getTestInstance({
			plugins: [
				organization({
					ac,
					roles: acRoles,
					dynamicAccessControl: { enabled: true },
				}),
			],
		});

		const { headers } = await signInWithTestUser();
		const org = await auth.api.createOrganization({
			headers,
			body: { name: "Unique Abort Org", slug: "unique-abort-org" },
		});

		for (let i = 0; i < 2; i++) {
			await db.create({
				model: "organizationRole",
				data: {
					organizationId: org!.id,
					role: "dup-source",
					permission: JSON.stringify({ project: ["read"] }),
					createdAt: new Date(Date.now() + i),
				},
			});
		}

		const ctx = await auth.$context;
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
						await db.create({
							model: "organizationRole",
							data: {
								organizationId: org!.id,
								role: "dup-target",
								permission: JSON.stringify({ project: ["delete"] }),
								createdAt: new Date(),
							},
						});
					}
					throw error;
				}
			});

		try {
			await expect(
				auth.api.updateOrgRole({
					headers,
					body: {
						organizationId: org!.id,
						roleName: "dup-source",
						data: { roleName: "dup-target" },
					},
				}),
			).rejects.toMatchObject({
				status: "BAD_REQUEST",
				body: {
					code: ORGANIZATION_ERROR_CODES.ROLE_NAME_IS_ALREADY_TAKEN.code,
				},
			});
		} finally {
			txSpy.mockRestore();
		}

		// Both original duplicate rows survived rollback untouched.
		expect(
			await db.findMany({
				model: "organizationRole",
				where: [
					{ field: "organizationId", value: org!.id },
					{ field: "role", value: "dup-source" },
				],
			}),
		).toHaveLength(2);
	});
});
