import { DatabaseSync } from "node:sqlite";
import type { BetterAuthOptions } from "@better-auth/core";
import { getTestInstance } from "better-auth/test";
import { sql } from "kysely";
import { expect, it, vi } from "vitest";
import { captureOrgTeamMembers, deleteMemberSnapshot } from "./adapter";
import { organization } from "./organization";
import type { Member } from "./schema";

it.each(["legacy", "keyed"])(
	"preserves a new grant that reused a captured %s grant's serial ID",
	async (format) => {
		const options = { teams: { enabled: true } } as const;
		const { auth, db, signInWithTestUser } = await getTestInstance({
			advanced: { database: { generateId: "serial" } },
			plugins: [organization(options)],
		});
		const { headers, user } = await signInWithTestUser();
		const org = await auth.api.createOrganization({
			headers,
			body: { name: "Snapshot", slug: "snapshot" },
		});
		const organizationId = org!.id;
		const team = await auth.api.createTeam({
			headers,
			body: { name: "Support", organizationId },
		});
		const teamGrantWhere = [
			{ field: "userId", value: user.id },
			{ field: "teamId", value: team.id },
		];
		const memberWhere = [
			{ field: "userId", value: user.id },
			{ field: "organizationId", value: organizationId },
		];
		const targetMembers = await db.findMany<Member>({
			model: "member",
			where: memberWhere,
		});
		expect(targetMembers).toHaveLength(1);
		const grant = await auth.api.addTeamMember({
			headers,
			body: { teamId: team.id, userId: user.id, organizationId },
		});
		await db.update({
			model: "teamMember",
			where: teamGrantWhere,
			update: {
				createdAt: new Date("2020-01-01T00:00:00Z"),
				...(format === "legacy" ? { membershipKey: null } : {}),
			},
		});
		const preHookTeamMembers = await captureOrgTeamMembers(db, undefined, {
			organizationId,
			userId: user.id,
		});
		await auth.api.removeTeamMember({
			headers,
			body: { teamId: team.id, userId: user.id, organizationId },
		});
		const replacementMember = await db.create<{ id: string }>({
			model: "member",
			data: {
				organizationId,
				userId: user.id,
				role: "member",
				createdAt: new Date(targetMembers[0]!.createdAt.getTime() + 1000),
			},
		});
		const replacementGrant = await auth.api.addTeamMember({
			headers,
			body: { teamId: team.id, userId: user.id, organizationId },
		});
		expect(replacementGrant.id).toBe(grant.id);
		await deleteMemberSnapshot(await auth.$context, options, {
			targetMembers,
			preHookTeamMembers,
			organizationId,
			userId: user.id,
		});

		const survivingMembers = await db.findMany<Member>({
			model: "member",
			where: memberWhere,
		});
		expect(survivingMembers.map((member) => member.id)).toEqual([
			replacementMember.id,
		]);
		expect(
			await db.findOne({ model: "teamMember", where: teamGrantWhere }),
		).toMatchObject({
			id: replacementGrant.id,
			membershipKey: expect.any(String),
		});
		expect(
			await db.findOne({
				model: "team",
				where: [{ field: "id", value: team.id }],
			}),
		).toMatchObject({ memberCount: 1 });
	},
);

it.each(["canonical", "legacy"])(
	"matches the captured creation time for %s SQLite dates",
	async (format) => {
		const { auth, db, signInWithTestUser } = await getTestInstance({
			advanced: { database: { generateId: "serial" } },
			plugins: [organization()],
		});
		const { headers, user } = await signInWithTestUser();
		const org = await auth.api.createOrganization({
			headers,
			body: { name: "Removal", slug: "removal" },
		});
		if (format === "legacy") {
			const options: BetterAuthOptions = auth.options;
			const database = options.database;
			expect.assert(database instanceof DatabaseSync);
			database
				.prepare(
					"UPDATE member SET createdAt = CURRENT_TIMESTAMP WHERE organizationId = ?",
				)
				.run(org!.id);
		}
		const where = [
			{ field: "organizationId", value: org!.id },
			{ field: "userId", value: user.id },
		];
		const stored = await db.findOne<Member>({ model: "member", where });
		expect.assert(stored);
		const context = await auth.$context;
		const remove = (createdAt: Date) =>
			deleteMemberSnapshot(context, undefined, {
				targetMembers: [{ id: stored.id, createdAt }],
				organizationId: org!.id,
				userId: user.id,
			});

		await remove(new Date(stored.createdAt.getTime() - 1000));
		expect(await db.findOne({ model: "member", where })).toMatchObject({
			id: stored.id,
			createdAt: stored.createdAt,
		});
		// A read-time match alone cannot constrain the later physical delete.
		const removeMany = context.adapter.deleteMany.bind(context.adapter);
		const observed = vi
			.spyOn(context.adapter, "deleteMany")
			.mockImplementation(async (args) => {
				if (args.model === "member") {
					expect(args.where.some((term) => term.field === "createdAt")).toBe(
						true,
					);
				}
				return removeMany(args);
			});
		const tx = vi
			.spyOn(context.adapter, "transaction")
			.mockImplementation((fn) => fn(context.adapter));
		try {
			await remove(stored.createdAt);
			expect(observed).toHaveBeenCalled();
		} finally {
			tx.mockRestore();
			observed.mockRestore();
		}
		expect(await db.findOne({ model: "member", where })).toBeNull();
	},
);

it("removes a captured serial member stored with PostgreSQL microsecond precision", async () => {
	const { auth, db, signInWithTestUser } = await getTestInstance(
		{
			advanced: { database: { generateId: "serial" } },
			plugins: [organization()],
		},
		{ testWith: "postgres", transaction: true },
	);
	const { headers, user } = await signInWithTestUser();
	const org = await auth.api.createOrganization({
		headers,
		body: { name: "Precision", slug: "precision" },
	});
	const options: BetterAuthOptions = auth.options;
	const { database } = options;
	expect.assert(database && typeof database === "object" && "db" in database);
	const { rows } = await sql<{ micros: number }>`
		UPDATE member SET "createdAt" = '2025-01-02T03:04:05.123456Z'
		WHERE "organizationId" = ${org!.id}
		RETURNING EXTRACT(MICROSECONDS FROM "createdAt")::int AS micros
	`.execute(database.db);
	expect(rows).toEqual([{ micros: 5123456 }]);
	const where = [
		{ field: "organizationId", value: org!.id },
		{ field: "userId", value: user.id },
	];
	const member = await db.findOne<Member>({ model: "member", where });
	expect.assert(member);
	expect(member.createdAt.getUTCMilliseconds()).toBe(123);
	await deleteMemberSnapshot(await auth.$context, undefined, {
		targetMembers: [member],
		organizationId: org!.id,
		userId: user.id,
	});
	expect(await db.findOne({ model: "member", where })).toBeNull();
});

it("releases a grant authorized by the removed member even when it was absent from the initial grant snapshot", async () => {
	const options = { teams: { enabled: true } } as const;
	const { auth, db, signInWithTestUser } = await getTestInstance({
		plugins: [organization(options)],
	});
	const { headers, user } = await signInWithTestUser();
	const org = await auth.api.createOrganization({
		headers,
		body: { name: "Grant ownership", slug: "grant-ownership" },
	});
	const organizationId = org!.id;
	const team = await auth.api.createTeam({
		headers,
		body: { organizationId, name: "Support" },
	});
	const pair = { organizationId, userId: user.id };
	const targetMembers = await db.findMany<Member>({
		model: "member",
		where: [{ field: "organizationId", value: organizationId }],
	});
	expect(targetMembers).toHaveLength(1);
	const preHookTeamMembers = await captureOrgTeamMembers(db, undefined, pair);
	await auth.api.addTeamMember({ headers, body: { ...pair, teamId: team.id } });
	const replacement = await db.create<Member>({
		model: "member",
		data: { ...pair, role: "member", createdAt: new Date() },
	});
	await deleteMemberSnapshot(await auth.$context, options, {
		...pair,
		targetMembers,
		preHookTeamMembers,
	});
	expect(
		await db.findOne({
			model: "member",
			where: [{ field: "id", value: replacement.id }],
		}),
	).toBeTruthy();
	expect(
		await db.count({
			model: "teamMember",
			where: [{ field: "teamId", value: team.id }],
		}),
	).toBe(0);
	expect(
		await db.findOne({
			model: "team",
			where: [{ field: "id", value: team.id }],
		}),
	).toMatchObject({ memberCount: 0 });
});

it("requires a fresh team grant for a replacement organization member", async () => {
	const { auth, db, signInWithTestUser } = await getTestInstance({
		plugins: [
			organization({
				teams: { enabled: true, defaultTeam: { enabled: false } },
			}),
		],
	});
	const { headers, user } = await signInWithTestUser();
	const org = await auth.api.createOrganization({
		headers,
		body: { name: "Team grant", slug: "team-grant" },
	});
	const organizationId = org!.id;
	const team = await auth.api.createTeam({
		headers,
		body: { organizationId, name: "Support" },
	});
	const body = { organizationId, teamId: team.id, userId: user.id };
	await auth.api.addTeamMember({ headers, body });
	const teams = () =>
		auth.api.listUserTeams({ headers, query: { organizationId } });
	expect((await teams()).map((entry) => entry.id)).toEqual([team.id]);
	await db.deleteMany({
		model: "member",
		where: [{ field: "organizationId", value: organizationId }],
	});
	await db.create<Member>({
		model: "member",
		data: {
			organizationId,
			userId: user.id,
			role: "owner",
			createdAt: new Date(),
		},
	});
	expect(await teams()).toEqual([]);
	await expect(
		auth.api.listTeamMembers({ headers, query: { teamId: team.id } }),
	).rejects.toMatchObject({
		body: { code: "USER_IS_NOT_A_MEMBER_OF_THE_TEAM" },
	});
	await auth.api.addTeamMember({ headers, body });
	expect((await teams()).map((entry) => entry.id)).toEqual([team.id]);
	expect(
		await db.findOne({
			model: "team",
			where: [{ field: "id", value: team.id }],
		}),
	).toMatchObject({ memberCount: 1 });
});

it.each([null, "existing-pair-key"])(
	"keeps a legacy grant with key %s usable until removal",
	async (membershipKey) => {
		const { auth, db, signInWithTestUser } = await getTestInstance({
			plugins: [
				organization({
					teams: { enabled: true, defaultTeam: { enabled: false } },
				}),
			],
		});
		const { headers, user } = await signInWithTestUser();
		const org = await auth.api.createOrganization({
			headers,
			body: { name: "Legacy grant", slug: "legacy-grant" },
		});
		const organizationId = org!.id;
		const team = await auth.api.createTeam({
			headers,
			body: { organizationId, name: "Support" },
		});
		const grant = await db.create<{ id: string }>({
			model: "teamMember",
			data: {
				teamId: team.id,
				userId: user.id,
				membershipKey,
				createdAt: new Date(),
			},
		});
		expect(
			await auth.api.listTeamMembers({ headers, query: { teamId: team.id } }),
		).toEqual([expect.objectContaining({ id: grant.id, userId: user.id })]);
		const member = await db.findOne<Member>({
			model: "member",
			where: [{ field: "organizationId", value: organizationId }],
		});
		expect.assert(member);
		await deleteMemberSnapshot(
			await auth.$context,
			{ teams: { enabled: true } },
			{
				organizationId,
				userId: user.id,
				targetMembers: [member],
			},
		);
		expect(
			await db.findOne({
				model: "teamMember",
				where: [{ field: "id", value: grant.id }],
			}),
		).toBeNull();
	},
);

it("rejects a team grant when the newest memberships have the same creation time", async () => {
	const { auth, db, signInWithTestUser } = await getTestInstance({
		plugins: [organization({ teams: { enabled: true } })],
	});
	const { headers, user } = await signInWithTestUser();
	const org = await auth.api.createOrganization({
		headers,
		body: { name: "Membership tie", slug: "membership-tie" },
	});
	const organizationId = org!.id;
	const team = await auth.api.createTeam({
		headers,
		body: { organizationId, name: "Support" },
	});
	const original = await db.findOne<Member>({
		model: "member",
		where: [{ field: "organizationId", value: organizationId }],
	});
	expect.assert(original);
	const replacement = await db.create<Member>({
		model: "member",
		data: {
			organizationId,
			userId: user.id,
			role: "owner",
			createdAt: original.createdAt,
		},
	});
	expect(replacement.id).not.toBe(original.id);
	const add = () =>
		auth.api.addTeamMember({
			headers,
			body: { organizationId, userId: user.id, teamId: team.id },
		});
	await expect(add()).rejects.toMatchObject({ status: "CONFLICT" });
	expect(
		await db.count({
			model: "teamMember",
			where: [{ field: "teamId", value: team.id }],
		}),
	).toBe(0);
	expect(
		await db.findOne({
			model: "team",
			where: [{ field: "id", value: team.id }],
		}),
	).toMatchObject({ memberCount: 0 });
	await db.deleteMany({
		model: "member",
		where: [{ field: "id", value: original.id }],
	});
	expect(await add()).toMatchObject({ teamId: team.id, userId: user.id });
});
