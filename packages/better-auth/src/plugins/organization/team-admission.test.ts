import { getTestInstance } from "better-auth/test";
import { expect, it, vi } from "vitest";
import { organization } from "./organization";

it("reserves capacity without sharing an unfinished organization admission's team grant", async () => {
	const { auth, db, signInWithTestUser } = await getTestInstance({
		plugins: [
			organization({ teams: { enabled: true, maximumMembersPerTeam: 2 } }),
		],
	});
	const { headers } = await signInWithTestUser();
	const org = await auth.api.createOrganization({
		headers,
		body: { name: "Capacity", slug: "capacity" },
	});
	const team = await auth.api.createTeam({
		headers,
		body: { organizationId: org!.id, name: "Shared" },
	});
	const { user } = await auth.api.signUpEmail({
		body: {
			name: "New member",
			email: "new-member@example.com",
			password: "password123",
		},
	});
	const ctx = await auth.$context;
	const originalCreate = ctx.adapter.create.bind(ctx.adapter);
	const config = ctx.adapter.options!.adapterConfig;
	const transaction = config.transaction;
	config.transaction = false;
	const tx = vi
		.spyOn(ctx.adapter, "transaction")
		.mockImplementation((fn) => fn(ctx.adapter));
	const where = [
		{ field: "teamId", value: team.id },
		{ field: "userId", value: user.id },
	];
	const addMember = () =>
		auth.api.addMember({
			headers,
			body: {
				organizationId: org!.id,
				userId: user.id,
				role: "member",
				teamId: team.id,
			},
		});
	let reservedSeats: number | undefined;
	let grantsBeforeMembership: number | undefined;
	const create = vi.spyOn(ctx.adapter, "create").mockImplementation((async (
		args: Parameters<typeof originalCreate>[0],
	) => {
		if (args.model === "member" && grantsBeforeMembership === undefined) {
			reservedSeats = (
				await db.findOne<{ memberCount: number }>({
					model: "team",
					where: [{ field: "id", value: team.id }],
				})
			)?.memberCount;
			grantsBeforeMembership = await db.count({ model: "teamMember", where });
			await addMember();
		}
		return originalCreate(args);
	}) as typeof originalCreate);
	try {
		await expect(addMember()).rejects.toMatchObject({
			body: { code: "USER_IS_ALREADY_A_MEMBER_OF_THIS_ORGANIZATION" },
		});
	} finally {
		create.mockRestore();
		tx.mockRestore();
		config.transaction = transaction;
	}
	expect(reservedSeats).toBe(1);
	expect(grantsBeforeMembership).toBe(0);
	expect(await db.count({ model: "teamMember", where })).toBe(1);
	expect(
		await db.findOne({
			model: "team",
			where: [{ field: "id", value: team.id }],
		}),
	).toMatchObject({ memberCount: 1 });
});

it.each(["sqlite", "postgres"] as const)(
	"commits the winning concurrent admission's team grant on %s",
	async (testWith) => {
		const { auth, db, signInWithTestUser } = await getTestInstance(
			{
				plugins: [
					organization({ teams: { enabled: true, maximumMembersPerTeam: 2 } }),
				],
			},
			{ testWith, transaction: true },
		);
		const { headers } = await signInWithTestUser();
		const org = await auth.api.createOrganization({
			headers,
			body: { name: "Admissions", slug: "admissions" },
		});
		const team = await auth.api.createTeam({
			headers,
			body: { organizationId: org!.id, name: "Writers" },
		});
		const { user } = await auth.api.signUpEmail({
			body: {
				email: "member@example.com",
				name: "Member",
				password: "password123",
			},
		});
		const addMember = () =>
			auth.api.addMember({
				headers,
				body: {
					organizationId: org!.id,
					userId: user.id,
					teamId: team.id,
					role: "member",
				},
			});
		const attempts = await Promise.allSettled([addMember(), addMember()]);
		expect(
			attempts.filter((result) => result.status === "fulfilled"),
		).toHaveLength(1);
		expect(
			attempts.find((result) => result.status === "rejected")?.reason,
		).toMatchObject({
			body: { code: "USER_IS_ALREADY_A_MEMBER_OF_THIS_ORGANIZATION" },
		});
		expect(
			await db.count({
				model: "teamMember",
				where: [
					{ field: "teamId", value: team.id },
					{ field: "userId", value: user.id },
				],
			}),
		).toBe(1);
		expect(
			await db.findOne({
				model: "team",
				where: [{ field: "id", value: team.id }],
			}),
		).toMatchObject({ memberCount: 1 });
	},
);

it("releases the committed team seat when membership reconciliation rejects the admission", async () => {
	const { auth, db, signInWithTestUser } = await getTestInstance({
		plugins: [
			organization({
				membershipLimit: 2,
				teams: { enabled: true, maximumMembersPerTeam: 1 },
			}),
		],
	});
	const { headers } = await signInWithTestUser();
	const org = await auth.api.createOrganization({
		headers,
		body: { name: "Reconciliation", slug: "reconciliation" },
	});
	const team = await auth.api.createTeam({
		headers,
		body: { organizationId: org!.id, name: "Small team" },
	});
	const { user: target } = await auth.api.signUpEmail({
		body: {
			name: "Target",
			email: "target@example.com",
			password: "password123",
		},
	});
	const { user: other } = await auth.api.signUpEmail({
		body: {
			name: "Other",
			email: "other@example.com",
			password: "password123",
		},
	});
	const ctx = await auth.$context;
	const remove = ctx.adapter.deleteMany.bind(ctx.adapter);
	let grantsAtMemberRemoval: number | undefined;
	const undo = vi
		.spyOn(ctx.adapter, "deleteMany")
		.mockImplementation(async (args) => {
			if (args.model === "member") {
				grantsAtMemberRemoval = await db.count({
					model: "teamMember",
					where: [{ field: "teamId", value: team.id }],
				});
			}
			return remove(args);
		});
	const transact = ctx.adapter.transaction.bind(ctx.adapter);
	const tx = vi
		.spyOn(ctx.adapter, "transaction")
		.mockImplementation(async (work) => {
			const result = await transact(work);
			await db.create({
				model: "member",
				data: {
					organizationId: org!.id,
					userId: other.id,
					role: "member",
					createdAt: new Date(),
				},
			});
			return result;
		});
	try {
		await expect(
			auth.api.addMember({
				headers,
				body: {
					organizationId: org!.id,
					userId: target.id,
					teamId: team.id,
					role: "member",
				},
			}),
		).rejects.toMatchObject({
			body: { code: "ORGANIZATION_MEMBERSHIP_LIMIT_REACHED" },
		});
	} finally {
		tx.mockRestore();
		undo.mockRestore();
	}
	expect(grantsAtMemberRemoval).toBe(0);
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
	expect(
		await db.count({
			model: "member",
			where: [
				{ field: "organizationId", value: org!.id },
				{ field: "userId", value: target.id },
			],
		}),
	).toBe(0);
});
