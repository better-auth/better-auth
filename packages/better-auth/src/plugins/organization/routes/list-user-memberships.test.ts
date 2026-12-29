import { describe, expect, expectTypeOf, it } from "vitest";
import { getTestInstance } from "../../../test-utils/test-instance";
import { organization } from "../organization";

/**
 * @see https://github.com/better-auth/better-auth/issues/13041
 */
describe("listUserMemberships", async () => {
	const { auth, customFetchImpl, signInWithTestUser } = await getTestInstance({
		advanced: { database: { defaultFindManyLimit: 3 } },
		plugins: [
			organization({
				schema: {
					organization: {
						additionalFields: {
							billingCode: {
								type: "string",
								required: false,
								returned: false,
							},
						},
					},
					member: {
						additionalFields: {
							title: { type: "string", required: false },
							internalNote: {
								type: "string",
								required: false,
								returned: false,
							},
						},
					},
				},
			}),
		],
	});
	const { adapter } = await auth.$context;
	const { user: owner } = await signInWithTestUser();

	async function createUser(name: string) {
		return adapter.create({
			model: "user",
			data: { name, email: `${name}@example.com` },
		});
	}

	async function createOrg(slug: string) {
		const org = await auth.api.createOrganization({
			body: {
				name: `${slug} name`,
				slug,
				userId: owner.id,
				billingCode: `${slug}-billing`,
			},
		});
		return org!;
	}

	const alpha = await createOrg("alpha");
	const beta = await createOrg("beta");

	it("returns each organization with the user's role, without a session", async () => {
		const user = await createUser("two-orgs");
		await auth.api.addMember({
			body: { organizationId: alpha.id, userId: user.id, role: "member" },
		});
		await auth.api.addMember({
			body: {
				organizationId: beta.id,
				userId: user.id,
				role: ["admin", "member"],
			},
		});

		const { memberships, total } = await auth.api.listUserMemberships({
			query: { userId: user.id },
		});

		expect(total).toBe(2);
		expect(memberships).toHaveLength(2);
		expect(memberships.every((m) => m.userId === user.id)).toBe(true);
		const bySlug = Object.fromEntries(
			memberships.map((m) => [m.organization.slug, m]),
		);
		expect(bySlug.alpha).toMatchObject({
			role: "member",
			organizationId: alpha.id,
			organization: { id: alpha.id, name: "alpha name", slug: "alpha" },
		});
		expect(bySlug.beta).toMatchObject({
			role: "admin,member",
			organizationId: beta.id,
			organization: { id: beta.id, name: "beta name", slug: "beta" },
		});
	});

	it("reflects a removed membership and returns an empty list when none is left", async () => {
		const user = await createUser("removed");
		for (const organizationId of [alpha.id, beta.id]) {
			await auth.api.addMember({
				body: { organizationId, userId: user.id, role: "member" },
			});
		}
		const list = () =>
			auth.api.listUserMemberships({ query: { userId: user.id } });
		const removeFrom = (organizationId: string) =>
			adapter.deleteMany({
				model: "member",
				where: [
					{ field: "userId", value: user.id },
					{ field: "organizationId", value: organizationId },
				],
			});

		expect((await list()).total).toBe(2);
		await removeFrom(beta.id);
		const afterRemoval = await list();
		expect(afterRemoval.total).toBe(1);
		expect(afterRemoval.memberships.map((m) => m.organization.slug)).toEqual([
			"alpha",
		]);
		await removeFrom(alpha.id);
		expect(await list()).toEqual({ memberships: [], total: 0 });
	});

	it("reaches every membership through pagination past the default limit", async () => {
		const user = await createUser("many-orgs");
		const expected: string[] = [];
		for (let i = 0; i < 7; i++) {
			const org = await createOrg(`paged-${i}`);
			expected.push(org.id);
			await auth.api.addMember({
				body: { organizationId: org.id, userId: user.id, role: "member" },
			});
		}

		// `defaultFindManyLimit` truncates the page, and `total` reveals it.
		const firstPage = await auth.api.listUserMemberships({
			query: { userId: user.id },
		});
		expect(firstPage.memberships).toHaveLength(3);
		expect(firstPage.total).toBe(7);

		const seen: string[] = [];
		const pageSizes: number[] = [];
		for (let offset = 0; offset < firstPage.total; offset += 2) {
			const page = await auth.api.listUserMemberships({
				query: { userId: user.id, limit: 2, offset },
			});
			pageSizes.push(page.memberships.length);
			seen.push(...page.memberships.map((m) => m.organization.id));
		}
		expect(pageSizes).toEqual([2, 2, 2, 1]);
		expect(seen.toSorted()).toEqual(expected.toSorted());

		// A page larger than the default limit still resolves every organization.
		const all = await auth.api.listUserMemberships({
			query: { userId: user.id, limit: 50 },
		});
		expect(all.memberships).toHaveLength(7);
	});

	it("leaves out fields declared with `returned: false`", async () => {
		const user = await createUser("hidden-fields");
		const member = await auth.api.addMember({
			body: {
				organizationId: alpha.id,
				userId: user.id,
				role: "member",
				title: "Engineer",
				internalNote: "secret",
			},
		});
		const stored = await adapter.findOne<Record<string, unknown>>({
			model: "member",
			where: [{ field: "id", value: member!.id }],
		});
		expect(stored?.internalNote).toBe("secret");

		const { memberships } = await auth.api.listUserMemberships({
			query: { userId: user.id },
		});
		const membership = memberships[0]!;
		expect(membership.title).toBe("Engineer");
		expect(membership).not.toHaveProperty("internalNote");
		expect(membership.organization).not.toHaveProperty("billingCode");
		expectTypeOf(membership.title).toEqualTypeOf<string | undefined>();
		expectTypeOf(membership.organization.slug).toEqualTypeOf<string>();
	});

	it("skips a membership whose organization no longer exists", async () => {
		const user = await createUser("orphan");
		await auth.api.addMember({
			body: { organizationId: alpha.id, userId: user.id, role: "member" },
		});
		const gone = await createOrg("gone");
		await auth.api.addMember({
			body: { organizationId: gone.id, userId: user.id, role: "member" },
		});
		const findMany = adapter.findMany;
		// The organization is deleted between the member and organization reads.
		adapter.findMany = (async (data: Parameters<typeof findMany>[0]) => {
			const rows = await findMany<{ id: string }>(data);
			return data.model === "organization"
				? rows.filter((row) => row.id !== gone.id)
				: rows;
		}) as typeof findMany;
		try {
			const { memberships } = await auth.api.listUserMemberships({
				query: { userId: user.id },
			});
			expect(memberships.map((m) => m.organization.slug)).toEqual(["alpha"]);
		} finally {
			adapter.findMany = findMany;
		}
	});

	it.each([{ limit: 0 }, { limit: 1.5 }, { offset: -1 }])(
		"rejects invalid pagination %o",
		async (pagination) => {
			await expect(
				auth.api.listUserMemberships({
					query: { userId: owner.id, ...pagination },
				}),
			).rejects.toMatchObject({ statusCode: 400 });
		},
	);

	it("is not reachable over HTTP, even with a session", async () => {
		expect(auth.api.listUserMemberships).toBeTypeOf("function");
		const { headers } = await signInWithTestUser();
		const url = (path: string) =>
			`http://localhost:3000/api/auth/organization/${path}?userId=${owner.id}`;

		const control = await customFetchImpl(url("list"), { headers });
		expect(control.status).toBe(200);
		for (const path of ["list-user-memberships", "list-memberships"]) {
			const response = await customFetchImpl(url(path), { headers });
			expect(response.status).toBe(404);
		}
	});
});
