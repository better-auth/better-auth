import { describe, expect, it, vi } from "vitest";
import { getTestInstance } from "../../test-utils/test-instance";
import { ORGANIZATION_ERROR_CODES } from "./error-codes";
import { organization } from "./organization";

describe("organization slug logical uniqueness", () => {
	async function setupSlugRace(competingSlug: string | null) {
		const { auth, signInWithTestUser, db } = await getTestInstance({
			plugins: [organization()],
		});
		const { headers } = await signInWithTestUser();

		// Insert a competing organization right before adapter.create runs so the
		// slug pre-check passes and the insert then hits the unique constraint.
		const ctx = await auth.$context;
		const originalCreate = ctx.adapter.create.bind(ctx.adapter);
		let raced = false;
		const spy = vi.spyOn(ctx.adapter, "create").mockImplementation((async (
			args: Parameters<typeof originalCreate>[0],
		) => {
			if (args.model === "organization" && !raced) {
				raced = true;
				if (competingSlug !== null) {
					await originalCreate({
						model: "organization",
						data: {
							name: "Competing Org",
							slug: competingSlug,
							createdAt: new Date(),
						},
					});
				}
				throw Object.assign(
					new Error(
						'duplicate key value violates unique constraint "organization_slug_key"',
					),
					{ code: "23505" },
				);
			}
			return originalCreate(args);
		}) as typeof originalCreate);
		return { auth, headers, db, spy };
	}

	it("answers ORGANIZATION_ALREADY_EXISTS when a concurrent create takes the slug", async () => {
		const { auth, headers, db, spy } = await setupSlugRace("race-slug");
		try {
			await expect(
				auth.api.createOrganization({
					headers,
					body: { name: "Race Org", slug: "race-slug" },
				}),
			).rejects.toMatchObject({
				status: "BAD_REQUEST",
				body: {
					code: ORGANIZATION_ERROR_CODES.ORGANIZATION_ALREADY_EXISTS.code,
				},
			});
		} finally {
			spy.mockRestore();
		}

		const orgs = await db.findMany<{ name: string }>({
			model: "organization",
			where: [{ field: "slug", value: "race-slug" }],
		});
		expect(orgs.map((org) => org.name)).toEqual(["Competing Org"]);
	});

	it("rethrows a unique violation that no organization with the slug explains", async () => {
		const { auth, headers, spy } = await setupSlugRace(null);
		try {
			await expect(
				auth.api.createOrganization({
					headers,
					body: { name: "Other Org", slug: "other-slug" },
				}),
			).rejects.toMatchObject({ code: "23505" });
		} finally {
			spy.mockRestore();
		}
	});
});
