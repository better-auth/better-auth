import type { BetterAuthOptions } from "@better-auth/core";
import type { MemoryDB } from "@better-auth/memory-adapter";
import { memoryAdapter } from "@better-auth/memory-adapter";
import { describe, expect, it } from "vitest";
import { getTestInstance } from "../../../test-utils/test-instance";
import { organization } from "../organization";

/**
 * `getFullOrganization` documents `membersLimit` as defaulting to
 * `membershipLimit`, which itself defaults to 100. The member join used the
 * adapter page size instead, and a later user lookup could be smaller than
 * the member rows that were loaded.
 */
type OrganizationSeedAuth = {
	api: {
		createOrganization: (input: {
			body: { name: string; slug: string };
			headers: Headers;
		}) => Promise<{ id: string }>;
	};
	$context: Promise<{
		internalAdapter: {
			createUser: (
				data: {
					email: string;
					name: string;
					emailVerified: boolean;
				},
				source: { method: string },
			) => Promise<{ id: string }>;
		};
		adapter: {
			create: (data: {
				model: string;
				data: {
					organizationId: string;
					userId: string;
					role: string;
					createdAt: Date;
				};
			}) => Promise<unknown>;
		};
	}>;
};

describe("getFullOrganization member roster", () => {
	async function seedMembers(
		auth: OrganizationSeedAuth,
		headers: Headers,
		slug: string,
		extraMembers: number,
	) {
		const org = await auth.api.createOrganization({
			body: { name: slug, slug },
			headers,
		});
		const ctx = await auth.$context;
		for (let i = 0; i < extraMembers; i++) {
			const user = await ctx.internalAdapter.createUser(
				{
					email: `${slug}-${i}@example.com`,
					name: `${slug} ${i}`,
					emailVerified: true,
				},
				{ method: "email-password" },
			);
			await ctx.adapter.create({
				model: "member",
				data: {
					organizationId: org.id,
					userId: user.id,
					role: "member",
					createdAt: new Date(),
				},
			});
		}
		return org;
	}

	it("returns every member up to membershipLimit when membersLimit is omitted", async () => {
		const { auth, signInWithTestUser } = await getTestInstance({
			advanced: { database: { defaultFindManyLimit: 2 } },
			plugins: [organization({ membershipLimit: 10 })],
		});
		const { headers } = await signInWithTestUser();
		const org = await seedMembers(auth, headers, "roster", 3);

		const full = await auth.api.getFullOrganization({
			query: { organizationId: org.id },
			headers,
		});

		expect(full?.members).toHaveLength(4);
		expect(full?.members.every((member) => member.user.email)).toBe(true);
	});

	it("uses 100 members when membershipLimit is omitted", async () => {
		const { auth, signInWithTestUser } = await getTestInstance({
			advanced: { database: { defaultFindManyLimit: 2 } },
			plugins: [organization()],
		});
		const { headers } = await signInWithTestUser();
		const org = await seedMembers(auth, headers, "default-limit", 3);

		const full = await auth.api.getFullOrganization({
			query: { organizationId: org.id },
			headers,
		});

		expect(full?.members).toHaveLength(4);
		expect(full?.members.every((member) => member.user.email)).toBe(true);
	});

	it("keeps the adapter page size when membershipLimit is a function", async () => {
		const { auth, signInWithTestUser } = await getTestInstance({
			advanced: { database: { defaultFindManyLimit: 2 } },
			plugins: [organization({ membershipLimit: () => 10 })],
		});
		const { headers } = await signInWithTestUser();
		const org = await seedMembers(auth, headers, "function-limit", 3);

		const full = await auth.api.getFullOrganization({
			query: { organizationId: org.id },
			headers,
		});

		expect(full?.members).toHaveLength(2);
	});

	it("treats a non-positive membershipLimit as the default of 100", async () => {
		const { auth, signInWithTestUser } = await getTestInstance({
			advanced: { database: { defaultFindManyLimit: 2 } },
			plugins: [organization({ membershipLimit: 0 })],
		});
		const { headers } = await signInWithTestUser();
		const org = await seedMembers(auth, headers, "zero-membership-limit", 3);

		const full = await auth.api.getFullOrganization({
			query: { organizationId: org.id },
			headers,
		});

		expect(full?.members).toHaveLength(4);
		expect(full?.members.every((member) => member.user.email)).toBe(true);
	});

	it("returns no members when membersLimit is 0", async () => {
		const { auth, signInWithTestUser } = await getTestInstance({
			// A positive limit is applied. Zero is not, which is how MongoDB
			// loads every related row for both lookup styles.
			database: (options: BetterAuthOptions) => {
				const db: MemoryDB = {
					user: [],
					session: [],
					account: [],
					verification: [],
					organization: [],
					member: [],
					invitation: [],
				};
				const adapter = memoryAdapter(db, { debugLogs: false })(options);
				return {
					...adapter,
					findMany: async (args: Parameters<typeof adapter.findMany>[0]) => {
						if (args.limit === 0) {
							return adapter.findMany({ ...args, limit: 1_000 });
						}
						return adapter.findMany(args);
					},
					findOne: async (args: Parameters<typeof adapter.findOne>[0]) => {
						const join = args.join;
						if (!join) return adapter.findOne(args);
						let rewritten = false;
						const nextJoin: NonNullable<typeof join> = { ...join };
						for (const [key, value] of Object.entries(join)) {
							if (
								value &&
								typeof value === "object" &&
								"limit" in value &&
								value.limit === 0
							) {
								nextJoin[key] = { ...value, limit: 1_000 };
								rewritten = true;
							}
						}
						return adapter.findOne(
							rewritten ? { ...args, join: nextJoin } : args,
						);
					},
				};
			},
			advanced: {
				database: { joins: true, defaultFindManyLimit: 2 },
			},
			plugins: [organization({ membershipLimit: 2 })],
		});
		const { headers } = await signInWithTestUser();
		const org = await seedMembers(auth, headers, "empty-roster", 3);

		const full = await auth.api.getFullOrganization({
			query: { organizationId: org.id, membersLimit: 0 },
			headers,
		});

		expect(full?.members).toEqual([]);
		expect(full?.id).toBe(org.id);
	});

	it("returns every member when membershipLimit is Infinity", async () => {
		const { auth, signInWithTestUser } = await getTestInstance({
			advanced: { database: { defaultFindManyLimit: 2 } },
			plugins: [organization({ membershipLimit: Infinity })],
		});
		const { headers } = await signInWithTestUser();
		const org = await seedMembers(auth, headers, "unlimited-membership", 101);

		const full = await auth.api.getFullOrganization({
			query: { organizationId: org.id },
			headers,
		});

		expect(full?.members).toHaveLength(102);
		expect(full?.members.every((member) => member.user.email)).toBe(true);
	});

	it("loads a user for every member when membersLimit exceeds membershipLimit", async () => {
		const { auth, signInWithTestUser } = await getTestInstance({
			plugins: [organization({ membershipLimit: 2 })],
		});
		const { headers } = await signInWithTestUser();
		const org = await seedMembers(auth, headers, "wider-than-cap", 3);

		const full = await auth.api.getFullOrganization({
			query: { organizationId: org.id, membersLimit: 4 },
			headers,
		});

		expect(full?.members).toHaveLength(4);
		expect(full?.members.every((member) => member.user.id)).toBe(true);
	});
});
