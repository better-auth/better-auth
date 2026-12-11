import type { BetterAuthOptions, DBAdapter, User } from "better-auth";
import { betterAuth } from "better-auth";
import type { MemoryDB } from "better-auth/adapters/memory";
import { memoryAdapter } from "better-auth/adapters/memory";
import { describe, expect, it } from "vitest";
import { scim } from ".";
import type { SCIMGroupMember } from "./persistence";

const USER_SCHEMA = "urn:ietf:params:scim:schemas:core:2.0:User";
const GROUP_SCHEMA = "urn:ietf:params:scim:schemas:core:2.0:Group";
const headers = { authorization: "Bearer test-scim-token" };

interface GroupListData extends MemoryDB {
	user: User[];
	scimGroupMember: SCIMGroupMember[];
}

function createData(): GroupListData {
	return {
		user: [],
		session: [],
		verification: [],
		account: [],
		scimConnectionBinding: [],
		scimIdentityTombstone: [],
		scimSubject: [],
		scimUser: [],
		scimGroup: [],
		scimGroupMember: [],
		scimProjectionGrant: [],
	};
}

function createQueryCountingAdapter(data: GroupListData) {
	const findManyCalls = new Map<string, number>();
	const findManySelects = new Map<string, (string[] | undefined)[]>();
	return {
		database: (options: BetterAuthOptions): DBAdapter => {
			const adapter = memoryAdapter(data)(options);
			return {
				...adapter,
				findMany: async (input) => {
					findManyCalls.set(
						input.model,
						(findManyCalls.get(input.model) ?? 0) + 1,
					);
					const selects = findManySelects.get(input.model) ?? [];
					selects.push(input.select);
					findManySelects.set(input.model, selects);
					return adapter.findMany(input);
				},
			};
		},
		countFindManyCalls(model: string) {
			return findManyCalls.get(model) ?? 0;
		},
		getFindManySelects(model: string) {
			return findManySelects.get(model) ?? [];
		},
		reset() {
			findManyCalls.clear();
			findManySelects.clear();
		},
	};
}

describe("SCIM Group collection queries", () => {
	it("loads one page of Group memberships and Users in batches", async () => {
		const data = createData();
		const queries = createQueryCountingAdapter(data);
		const auth = betterAuth({
			baseURL: "http://localhost:3000",
			database: queries.database,
			plugins: [
				scim({
					connections: [
						{
							id: "workforce",
							credentials: [
								{
									type: "bearer",
									id: "test-scim-token",
									token: "test-scim-token",
								},
							],
						},
					],
				}),
			],
		});
		const ada = await auth.api.createSCIMUser({
			body: { schemas: [USER_SCHEMA], userName: "ada@example.com" },
			headers,
		});
		const grace = await auth.api.createSCIMUser({
			body: { schemas: [USER_SCHEMA], userName: "grace@example.com" },
			headers,
		});
		await auth.api.createSCIMGroup({
			body: {
				schemas: [GROUP_SCHEMA],
				displayName: "Engineering",
				members: [{ value: ada.id }, { value: grace.id }],
			},
			headers,
		});
		await auth.api.createSCIMGroup({
			body: {
				schemas: [GROUP_SCHEMA],
				displayName: "Research",
				members: [{ value: grace.id }],
			},
			headers,
		});
		queries.reset();

		const page = await auth.api.listSCIMGroups({ headers });

		expect(page.Resources).toHaveLength(2);
		expect(page.Resources.map((group) => group.members?.length)).toEqual([
			2, 1,
		]);
		expect(queries.countFindManyCalls("scimGroupMember")).toBe(1);
		expect(queries.countFindManyCalls("scimUser")).toBe(1);
		expect(queries.getFindManySelects("scimUser")).toEqual([
			["id", "displayName"],
		]);

		queries.reset();
		const excluded = await auth.api.listSCIMGroups({
			query: { excludedAttributes: "members" },
			headers,
		});
		expect(excluded.Resources).toHaveLength(2);
		expect(queries.countFindManyCalls("scimGroupMember")).toBe(0);
		expect(queries.countFindManyCalls("scimUser")).toBe(0);

		queries.reset();
		const emptyPage = await auth.api.listSCIMGroups({
			query: { startIndex: 10 },
			headers,
		});
		expect(emptyPage).toMatchObject({
			totalResults: 2,
			startIndex: 10,
			itemsPerPage: 0,
			Resources: [],
		});
		expect(queries.countFindManyCalls("scimGroup")).toBe(0);
		expect(queries.countFindManyCalls("scimGroupMember")).toBe(0);
		expect(queries.countFindManyCalls("scimUser")).toBe(0);
	});

	it("rejects an over-limit Group in a batched collection response", async () => {
		const data = createData();
		const queries = createQueryCountingAdapter(data);
		const auth = betterAuth({
			baseURL: "http://localhost:3000",
			database: queries.database,
			plugins: [
				scim({
					connections: [
						{
							id: "workforce",
							credentials: [
								{
									type: "bearer",
									id: "test-scim-token",
									token: "test-scim-token",
								},
							],
						},
					],
				}),
			],
		});
		const overLimitGroup = await auth.api.createSCIMGroup({
			body: { schemas: [GROUP_SCHEMA], displayName: "Over limit" },
			headers,
		});
		await auth.api.createSCIMGroup({
			body: { schemas: [GROUP_SCHEMA], displayName: "Within limit" },
			headers,
		});
		const createdAt = new Date();
		data.scimGroupMember.push(
			...Array.from({ length: 1_001 }, (_, index) => ({
				id: `membership-${index}`,
				connectionId: "workforce",
				groupId: overLimitGroup.id,
				scimUserId: `user-${index}`,
				membershipKey: `membership-key-${index}`,
				createdAt,
			})),
		);

		await expect(auth.api.listSCIMGroups({ headers })).rejects.toMatchObject({
			statusCode: 500,
			body: expect.objectContaining({ status: "500" }),
		});
	});
});
