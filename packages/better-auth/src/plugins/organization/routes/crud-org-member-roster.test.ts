import { describe, expect, it } from "vitest";
import { getTestInstance } from "../../../test-utils/test-instance";
import { organization } from "../organization";

/**
 * `getFullOrganization` documents `membersLimit` as defaulting to
 * `membershipLimit`. The member join ignored that option and used the adapter
 * page size, so raising `membershipLimit` still hid members past that page.
 */
describe("getFullOrganization member roster", () => {
	it("returns every member up to membershipLimit when membersLimit is omitted", async () => {
		const { auth, signInWithTestUser } = await getTestInstance({
			advanced: { database: { defaultFindManyLimit: 2 } },
			plugins: [organization({ membershipLimit: 10 })],
		});
		const { headers } = await signInWithTestUser();
		const org = await auth.api.createOrganization({
			body: { name: "Roster", slug: "roster" },
			headers,
		});
		const ctx = await auth.$context;
		for (let i = 0; i < 3; i++) {
			const user = await ctx.internalAdapter.createUser({
				email: `roster-${i}@example.com`,
				name: `Roster ${i}`,
				emailVerified: true,
			});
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

		const full = await auth.api.getFullOrganization({
			query: { organizationId: org.id },
			headers,
		});

		expect(full?.members).toHaveLength(4);
		expect(full?.members.every((member) => member.user.email)).toBe(true);
	});
});
