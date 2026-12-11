import { DatabaseSync } from "node:sqlite";
import type { BetterAuthOptions } from "@better-auth/core";
import { getTestInstance } from "better-auth/test";
import { expect, it } from "vitest";
import { captureOrgTeamMembers, deleteMemberSnapshot } from "./adapter";
import { organization } from "./organization";
import type { Member } from "./schema";

it("preserves a keyed team grant that reused a captured legacy grant's serial ID", async () => {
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
	const legacy = await db.create<{ id: string }>({
		model: "teamMember",
		data: { teamId: team.id, userId: user.id, createdAt: new Date() },
	});
	const preHookTeamMembers = await captureOrgTeamMembers(db, undefined, {
		organizationId,
		userId: user.id,
	});
	await db.deleteMany({ model: "teamMember", where: teamGrantWhere });
	const replacementMember = await db.create<{ id: string }>({
		model: "member",
		data: {
			organizationId,
			userId: user.id,
			role: "member",
			createdAt: new Date(),
		},
	});
	const replacementGrant = await auth.api.addTeamMember({
		headers,
		body: { teamId: team.id, userId: user.id, organizationId },
	});
	expect(replacementGrant.id).toBe(legacy.id);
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
});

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
		await remove(stored.createdAt);
		expect(await db.findOne({ model: "member", where })).toBeNull();
	},
);
