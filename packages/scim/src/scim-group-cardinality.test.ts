import type {
	BetterAuthOptions,
	DBAdapter,
	DBTransactionAdapter,
	User,
	Where,
} from "better-auth";
import { betterAuth } from "better-auth";
import type { MemoryDB } from "better-auth/adapters/memory";
import { memoryAdapter } from "better-auth/adapters/memory";
import { describe, expect, it } from "vitest";
import { scim } from ".";
import { SCIM_MAX_GROUP_MEMBERS } from "./group-schemas";
import type { SCIMSubject } from "./persistence";

const USER_SCHEMA = "urn:ietf:params:scim:schemas:core:2.0:User";
const GROUP_SCHEMA = "urn:ietf:params:scim:schemas:core:2.0:Group";
const PATCH_SCHEMA = "urn:ietf:params:scim:api:messages:2.0:PatchOp";

interface GroupRow {
	id: string;
	displayName: string;
	revision: number;
	updatedAt: Date;
}

interface GroupMemberRow {
	id: string;
	connectionId: string;
	groupId: string;
	scimUserId: string;
	membershipKey: string;
	createdAt: Date;
}

interface SCIMUserRow {
	id: string;
	connectionId?: string;
	displayName?: string;
}

interface IncrementOneInput {
	model: string;
	where: Where[];
	increment: Record<string, number>;
	set?: Record<string, unknown>;
}

function findWhereValue(where: readonly Where[], field: string): unknown {
	return where.find((clause) => clause.field === field)?.value;
}

function createDeferred() {
	let resolve!: () => void;
	const promise = new Promise<void>((resolvePromise) => {
		resolve = resolvePromise;
	});
	return { promise, resolve };
}

function createCardinalityRaceAdapter(
	data: MemoryDB & { scimGroup: GroupRow[] },
) {
	const groupLockTails = new Map<string, Promise<void>>();
	const cardinalityReadsMayContinue = createDeferred();
	let cardinalityReadCount = 0;

	return (options: BetterAuthOptions): DBAdapter => {
		const adapter = memoryAdapter(data)(options);
		return {
			...adapter,
			transaction: async <Result>(
				callback: (transaction: DBTransactionAdapter) => Promise<Result>,
			) => {
				const releases: Array<() => void> = [];
				const heldGroupIds = new Set<string>();
				try {
					return await adapter.transaction(async (transaction) => {
						const incrementOne: DBTransactionAdapter["incrementOne"] = async <
							Row,
						>(
							input: IncrementOneInput,
						) => {
							if (input.model !== "scimGroup") {
								return transaction.incrementOne<Row>(input);
							}
							const groupId = findWhereValue(input.where, "id");
							const expectedRevision = findWhereValue(input.where, "revision");
							if (
								typeof groupId !== "string" ||
								typeof expectedRevision !== "number" ||
								heldGroupIds.has(groupId)
							) {
								return transaction.incrementOne<Row>(input);
							}

							const previousTail = groupLockTails.get(groupId);
							let release!: () => void;
							const currentTail = new Promise<void>((resolve) => {
								release = resolve;
							});
							groupLockTails.set(groupId, currentTail);
							if (previousTail !== undefined)
								cardinalityReadsMayContinue.resolve();
							await previousTail;
							heldGroupIds.add(groupId);
							releases.push(() => {
								release();
								if (groupLockTails.get(groupId) === currentTail) {
									groupLockTails.delete(groupId);
								}
							});

							const liveGroup = data.scimGroup.find(
								(group) => group.id === groupId,
							);
							if (!liveGroup || liveGroup.revision !== expectedRevision) {
								return null;
							}
							return transaction.incrementOne<Row>(input);
						};
						const count: DBTransactionAdapter["count"] = async (input) => {
							if (
								input.model === "scimGroupMember" &&
								typeof findWhereValue(input.where ?? [], "groupId") === "string"
							) {
								cardinalityReadCount++;
								if (cardinalityReadCount === 2) {
									cardinalityReadsMayContinue.resolve();
								}
								await cardinalityReadsMayContinue.promise;
							}
							return transaction.count(input);
						};

						return callback({ ...transaction, count, incrementOne });
					});
				} finally {
					for (const release of releases.reverse()) release();
				}
			},
		};
	};
}

function createFixture(groups?: { maxMembers?: number | null }) {
	const data = {
		user: [] as User[],
		session: [] as { id: string }[],
		verification: [] as { id: string }[],
		account: [] as { id: string }[],
		scimConnectionBinding: [] as { id: string }[],
		scimIdentityTombstone: [] as { id: string }[],
		scimSubject: [] as { id: string; userId: string }[],
		scimUser: [] as SCIMUserRow[],
		scimGroup: [] as GroupRow[],
		scimGroupMember: [] as GroupMemberRow[],
		scimProjectionGrant: [] as { id: string }[],
	};
	const auth = betterAuth({
		baseURL: "http://localhost:3000",
		database: memoryAdapter(data),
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
				...(groups ? { groups } : {}),
			}),
		],
	});

	return {
		auth,
		data,
		headers: { authorization: "Bearer test-scim-token" },
	};
}

function createMemberReferences(count: number, prefix = "candidate") {
	return Array.from({ length: count }, (_, index) => ({
		value: `${prefix}-${index}`,
	}));
}

async function createGroupWithPersistedMembers(
	{ auth, data, headers }: ReturnType<typeof createFixture>,
	displayName: string,
	memberCount: number,
) {
	const group = await auth.api.createSCIMGroup({
		body: {
			schemas: [GROUP_SCHEMA],
			displayName,
		},
		headers,
	});
	const createdAt = new Date();
	const persistedMembers = createMemberReferences(
		memberCount,
		`${group.id}-persisted`,
	);
	data.scimUser.push(
		...persistedMembers.map((member) => ({
			id: member.value,
			connectionId: "workforce",
			displayName: member.value,
		})),
	);
	data.scimGroupMember.push(
		...persistedMembers.map((member, index) => ({
			id: `${group.id}-persisted-membership-${index}`,
			connectionId: "workforce",
			groupId: group.id,
			scimUserId: member.value,
			membershipKey: `${group.id}-persisted-membership-key-${index}`,
			createdAt,
		})),
	);
	return group;
}

function expectCardinalityError(error: unknown) {
	expect(error).toMatchObject({
		statusCode: 413,
		body: expect.objectContaining({
			status: "413",
			detail: expect.stringMatching(/cannot contain more than \d+ members/),
		}),
	});
	expect(error).not.toMatchObject({
		body: expect.objectContaining({ scimType: expect.anything() }),
	});
}

describe("SCIM Group direct-member cardinality", () => {
	it("rejects an over-limit Group create without writing the Group", async () => {
		const { auth, data, headers } = createFixture();

		try {
			await auth.api.createSCIMGroup({
				body: {
					schemas: [GROUP_SCHEMA],
					displayName: "Engineering",
					members: createMemberReferences(SCIM_MAX_GROUP_MEMBERS + 1),
				},
				headers,
			});
			throw new Error("Expected Group creation to fail");
		} catch (error) {
			expectCardinalityError(error);
		}

		expect(data.scimGroup).toEqual([]);
		expect(data.scimGroupMember).toEqual([]);
	});

	it("rejects an over-limit Group replacement without partial writes", async () => {
		const { auth, data, headers } = createFixture();
		const user = await auth.api.createSCIMUser({
			body: { schemas: [USER_SCHEMA], userName: "ada@example.com" },
			headers,
		});
		const group = await auth.api.createSCIMGroup({
			body: {
				schemas: [GROUP_SCHEMA],
				displayName: "Engineering",
				members: [{ value: user.id }],
			},
			headers,
		});

		try {
			await auth.api.replaceSCIMGroup({
				params: { groupId: group.id },
				body: {
					schemas: [GROUP_SCHEMA],
					displayName: "Renamed Engineering",
					members: createMemberReferences(SCIM_MAX_GROUP_MEMBERS + 1),
				},
				headers,
			});
			throw new Error("Expected Group replacement to fail");
		} catch (error) {
			expectCardinalityError(error);
		}

		expect(data.scimGroup.find((row) => row.id === group.id)).toMatchObject({
			displayName: "Engineering",
		});
		expect(data.scimGroupMember).toEqual([
			expect.objectContaining({ groupId: group.id, scimUserId: user.id }),
		]);
	});

	it("rejects an over-limit membership add without partial writes", async () => {
		const { auth, data, headers } = createFixture();
		const user = await auth.api.createSCIMUser({
			body: { schemas: [USER_SCHEMA], userName: "ada@example.com" },
			headers,
		});
		const group = await auth.api.createSCIMGroup({
			body: {
				schemas: [GROUP_SCHEMA],
				displayName: "Engineering",
			},
			headers,
		});
		const createdAt = new Date();
		data.scimGroupMember.push(
			...createMemberReferences(SCIM_MAX_GROUP_MEMBERS, "existing").map(
				(member, index) => ({
					id: `membership-${index}`,
					connectionId: "workforce",
					groupId: group.id,
					scimUserId: member.value,
					membershipKey: `membership-key-${index}`,
					createdAt,
				}),
			),
		);
		const groupUpdatedAt = data.scimGroup.find(
			(row) => row.id === group.id,
		)?.updatedAt;

		try {
			await auth.api.patchSCIMGroup({
				params: { groupId: group.id },
				body: {
					schemas: [PATCH_SCHEMA],
					Operations: [
						{ op: "add", path: "members", value: [{ value: user.id }] },
					],
				},
				headers,
			});
			throw new Error("Expected Group membership addition to fail");
		} catch (error) {
			expectCardinalityError(error);
		}

		expect(data.scimGroupMember).toHaveLength(SCIM_MAX_GROUP_MEMBERS);
		expect(data.scimGroupMember).not.toContainEqual(
			expect.objectContaining({ scimUserId: user.id }),
		);
		expect(
			data.scimGroup.find((row) => row.id === group.id)?.updatedAt,
		).toEqual(groupUpdatedAt);
	});

	it("bounds a Group response when persisted state violates the invariant", async () => {
		const fixture = createFixture();
		const { auth, headers } = fixture;
		const group = await createGroupWithPersistedMembers(
			fixture,
			"Engineering",
			SCIM_MAX_GROUP_MEMBERS + 1,
		);

		await expect(
			auth.api.getSCIMGroup({
				params: { groupId: group.id },
				headers,
			}),
		).rejects.toMatchObject({
			statusCode: 413,
			body: expect.objectContaining({ status: "413" }),
		});
		await expect(
			auth.api.getSCIMGroup({
				params: { groupId: group.id },
				query: { excludedAttributes: "members" },
				headers,
			}),
		).resolves.toMatchObject({ id: group.id });
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/12066
	 */
	it("empties and deletes Groups whose persisted state violates the invariant", async () => {
		const fixture = createFixture();
		const { auth, data, headers } = fixture;
		const replaced = await createGroupWithPersistedMembers(
			fixture,
			"Engineering",
			SCIM_MAX_GROUP_MEMBERS + 10,
		);
		const deleted = await createGroupWithPersistedMembers(
			fixture,
			"Platform",
			SCIM_MAX_GROUP_MEMBERS + 10,
		);

		await auth.api.replaceSCIMGroup({
			params: { groupId: replaced.id },
			body: {
				schemas: [GROUP_SCHEMA],
				displayName: "Engineering",
				members: [],
			},
			headers,
		});
		await auth.api.deleteSCIMGroup({
			params: { groupId: deleted.id },
			headers,
		});

		expect(data.scimGroupMember).toEqual([]);
		expect(data.scimGroup.map((group) => group.id)).toEqual([replaced.id]);
	});

	it("serializes concurrent additions before enforcing the member limit", async () => {
		const data = {
			user: [] as User[],
			session: [] as { id: string }[],
			verification: [] as { id: string }[],
			account: [] as { id: string }[],
			scimConnectionBinding: [] as { id: string }[],
			scimIdentityTombstone: [] as { id: string }[],
			scimSubject: [] as SCIMSubject[],
			scimUser: [] as SCIMUserRow[],
			scimGroup: [] as GroupRow[],
			scimGroupMember: [] as GroupMemberRow[],
			scimProjectionGrant: [] as { id: string }[],
		};
		const auth = betterAuth({
			baseURL: "http://localhost:3000",
			database: createCardinalityRaceAdapter(data),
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
		const headers = { authorization: "Bearer test-scim-token" };
		const firstCandidate = await auth.api.createSCIMUser({
			body: { schemas: [USER_SCHEMA], userName: "first@example.com" },
			headers,
		});
		const secondCandidate = await auth.api.createSCIMUser({
			body: { schemas: [USER_SCHEMA], userName: "second@example.com" },
			headers,
		});
		const group = await auth.api.createSCIMGroup({
			body: { schemas: [GROUP_SCHEMA], displayName: "Engineering" },
			headers,
		});
		const createdAt = new Date();
		data.scimGroupMember.push(
			...createMemberReferences(SCIM_MAX_GROUP_MEMBERS - 1, "existing").map(
				(member, index) => ({
					id: `membership-${index}`,
					connectionId: "workforce",
					groupId: group.id,
					scimUserId: member.value,
					membershipKey: `membership-key-${index}`,
					createdAt,
				}),
			),
		);

		const mutations = await Promise.allSettled(
			[firstCandidate.id, secondCandidate.id].map((scimUserId) =>
				auth.api.patchSCIMGroup({
					params: { groupId: group.id },
					body: {
						schemas: [PATCH_SCHEMA],
						Operations: [
							{
								op: "add",
								path: "members",
								value: [{ value: scimUserId }],
							},
						],
					},
					headers,
				}),
			),
		);

		expect(
			mutations.filter(({ status }) => status === "fulfilled"),
		).toHaveLength(1);
		const rejectedMutation = mutations.find(
			(mutation) => mutation.status === "rejected",
		);
		expect(rejectedMutation).toMatchObject({
			status: "rejected",
			reason: {
				statusCode: 413,
				body: expect.objectContaining({
					status: "413",
				}),
			},
		});
		expect(
			data.scimGroupMember.filter(
				(membership) => membership.groupId === group.id,
			),
		).toHaveLength(SCIM_MAX_GROUP_MEMBERS);
		await expect(
			auth.api.getSCIMGroup({ params: { groupId: group.id }, headers }),
		).resolves.toMatchObject({ id: group.id });
	});

	it("rejects invalid groups.maxMembers at construction", () => {
		const connections = [
			{
				id: "workforce",
				credentials: [
					{
						type: "bearer" as const,
						id: "test-scim-token",
						token: "test-scim-token",
					},
				],
			},
		];
		const expected =
			"SCIM groups.maxMembers must be a positive integer or null.";

		expect(() => scim({ connections, groups: { maxMembers: 0 } })).toThrow(
			expected,
		);
		expect(() => scim({ connections, groups: { maxMembers: 1.5 } })).toThrow(
			expected,
		);
		expect(() =>
			scim({ connections, groups: { maxMembers: Number.POSITIVE_INFINITY } }),
		).toThrow(expected);
		expect(() =>
			scim({ connections, groups: { maxMembers: Number.MAX_VALUE } }),
		).toThrow(expected);
		expect(() =>
			scim({ connections, groups: { maxMembers: null } }),
		).not.toThrow();
	});

	it("honors a configured groups.maxMembers cap", async () => {
		const { auth, data, headers } = createFixture({ maxMembers: 2 });
		const first = await auth.api.createSCIMUser({
			body: { schemas: [USER_SCHEMA], userName: "ada@example.com" },
			headers,
		});
		const second = await auth.api.createSCIMUser({
			body: { schemas: [USER_SCHEMA], userName: "grace@example.com" },
			headers,
		});
		const third = await auth.api.createSCIMUser({
			body: { schemas: [USER_SCHEMA], userName: "alan@example.com" },
			headers,
		});

		await expect(
			auth.api.createSCIMGroup({
				body: {
					schemas: [GROUP_SCHEMA],
					displayName: "Engineering",
					members: [
						{ value: first.id },
						{ value: second.id },
						{ value: third.id },
					],
				},
				headers,
			}),
		).rejects.toMatchObject({
			statusCode: 413,
			body: expect.objectContaining({
				status: "413",
				detail: "Groups cannot contain more than 2 members",
			}),
		});
		expect(data.scimGroup).toEqual([]);

		const group = await auth.api.createSCIMGroup({
			body: {
				schemas: [GROUP_SCHEMA],
				displayName: "Engineering",
				members: [{ value: first.id }, { value: second.id }],
			},
			headers,
		});
		expect(group.members).toHaveLength(2);
	});

	it("counts unique members after collapsing duplicate references", async () => {
		const { auth, data, headers } = createFixture({ maxMembers: 2 });
		const first = await auth.api.createSCIMUser({
			body: { schemas: [USER_SCHEMA], userName: "ada@example.com" },
			headers,
		});
		const second = await auth.api.createSCIMUser({
			body: { schemas: [USER_SCHEMA], userName: "grace@example.com" },
			headers,
		});

		const group = await auth.api.createSCIMGroup({
			body: {
				schemas: [GROUP_SCHEMA],
				displayName: "Engineering",
				members: [
					{ value: first.id },
					{ value: first.id },
					{ value: second.id },
				],
			},
			headers,
		});

		expect(
			data.scimGroupMember
				.filter((membership) => membership.groupId === group.id)
				.map((membership) => membership.scimUserId)
				.sort(),
		).toEqual([first.id, second.id].sort());
		expect(group.members).toHaveLength(2);

		const patched = await auth.api.patchSCIMGroup({
			params: { groupId: group.id },
			body: {
				schemas: [PATCH_SCHEMA],
				Operations: [
					{
						op: "add",
						path: "members",
						value: [{ value: first.id }, { value: first.id }],
					},
				],
			},
			headers,
		});
		expect(patched.members).toHaveLength(2);
	});

	it("creates and returns Groups with more than 1000 members when maxMembers is null", async () => {
		const fixture = createFixture({ maxMembers: null });
		const { auth, data, headers } = fixture;
		const members = Array.from(
			{ length: SCIM_MAX_GROUP_MEMBERS + 1 },
			(_, index) => ({
				id: `member-${index}`,
				connectionId: "workforce",
				displayName: `member-${index}`,
			}),
		);
		data.scimUser.push(...members);

		const group = await auth.api.createSCIMGroup({
			body: {
				schemas: [GROUP_SCHEMA],
				displayName: "Engineering",
				members: members.map((member) => ({ value: member.id })),
			},
			headers,
		});

		expect(data.scimGroupMember).toHaveLength(SCIM_MAX_GROUP_MEMBERS + 1);
		expect(group.members).toHaveLength(SCIM_MAX_GROUP_MEMBERS + 1);
		await expect(
			auth.api.getSCIMGroup({
				params: { groupId: group.id },
				headers,
			}),
		).resolves.toMatchObject({
			id: group.id,
			members: expect.objectContaining({ length: SCIM_MAX_GROUP_MEMBERS + 1 }),
		});
	});
});
