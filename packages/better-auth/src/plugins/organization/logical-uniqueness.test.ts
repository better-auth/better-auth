import { runWithTransaction } from "@better-auth/core/context";
import { memoryAdapter } from "@better-auth/memory-adapter";
import { getTestInstance } from "better-auth/test";
import { describe, expect, it, vi } from "vitest";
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

	it("fails updateOrgRole when the renamed row moves before permission updates apply", async () => {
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
});
