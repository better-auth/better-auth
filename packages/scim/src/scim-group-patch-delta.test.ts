import { DatabaseSync } from "node:sqlite";
import { runWithTransaction } from "@better-auth/core/context";
import { NodeSqliteDialect } from "@better-auth/kysely-adapter/node-sqlite-dialect";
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
import { getMigrations } from "better-auth/db/migration";
import { describe, expect, it } from "vitest";
import type { SCIMProjectedUserState } from ".";
import { scim } from ".";
import {
	runGroupMutationTransaction,
	throwConcurrentSCIMGroupMutation,
} from "./group-state";
import type {
	SCIMGroup,
	SCIMGroupMember,
	SCIMSubject,
	SCIMUser,
} from "./persistence";

const BASE_URL = "http://localhost:3000";
const PATCH_OP_SCHEMA =
	"urn:ietf:params:scim:api:messages:2.0:PatchOp" as const;

function createDeferred() {
	let resolve!: () => void;
	const promise = new Promise<void>((resolvePromise) => {
		resolve = resolvePromise;
	});
	return { promise, resolve };
}

function findWhereValue(where: readonly Where[], field: string): unknown {
	return where.find((clause) => clause.field === field)?.value;
}

interface IncrementOneInput {
	model: string;
	where: Where[];
	increment: Record<string, number>;
	set?: Record<string, unknown>;
}

function createSubjectLockingMemoryAdapter(
	data: MemoryDB & { scimSubject: SCIMSubject[] },
	onSubjectLockWait: () => void,
) {
	const subjectLockTails = new Map<string, Promise<void>>();

	return (options: BetterAuthOptions): DBAdapter => {
		const adapter = memoryAdapter(data)(options);
		return {
			...adapter,
			transaction: async <Result>(
				callback: (transaction: DBTransactionAdapter) => Promise<Result>,
			) => {
				const releases: Array<() => void> = [];
				const heldSubjectIds = new Set<string>();
				try {
					return await adapter.transaction(async (transaction) => {
						const incrementOne: DBTransactionAdapter["incrementOne"] = async <
							Row,
						>(
							input: IncrementOneInput,
						) => {
							if (input.model !== "scimSubject") {
								return transaction.incrementOne<Row>(input);
							}
							const subjectId = findWhereValue(input.where, "id");
							const expectedRevision = findWhereValue(input.where, "revision");
							if (
								typeof subjectId !== "string" ||
								typeof expectedRevision !== "number" ||
								heldSubjectIds.has(subjectId)
							) {
								return transaction.incrementOne<Row>(input);
							}

							const previousTail = subjectLockTails.get(subjectId);
							let release!: () => void;
							const currentTail = new Promise<void>((resolve) => {
								release = resolve;
							});
							subjectLockTails.set(subjectId, currentTail);
							if (previousTail !== undefined) onSubjectLockWait();
							await previousTail;
							heldSubjectIds.add(subjectId);
							releases.push(() => {
								release();
								if (subjectLockTails.get(subjectId) === currentTail) {
									subjectLockTails.delete(subjectId);
								}
							});

							const liveSubject = data.scimSubject.find(
								(subject) => subject.id === subjectId,
							);
							if (!liveSubject) {
								return transaction.incrementOne<Row>(input);
							}
							if (liveSubject.revision !== expectedRevision) return null;
							return transaction.incrementOne<Row>(input);
						};

						return callback({ ...transaction, incrementOne });
					});
				} finally {
					for (const release of releases.reverse()) release();
				}
			},
		};
	};
}

function createReadCommittedGroupLockAdapter(
	data: MemoryDB & {
		scimGroup: Array<
			Pick<
				SCIMGroup,
				| "id"
				| "connectionId"
				| "provisioningDomainId"
				| "revision"
				| "updatedAt"
			>
		>;
	},
) {
	const groupLockTails = new Map<string, Promise<void>>();
	let transactionAttempts = 0;
	const groupLockHasRevisionPredicate: boolean[] = [];

	return {
		database: (options: BetterAuthOptions): DBAdapter => {
			const adapter = memoryAdapter(data)(options);
			return {
				...adapter,
				transaction: async <Result>(
					callback: (transaction: DBTransactionAdapter) => Promise<Result>,
				) => {
					transactionAttempts++;
					const releases: Array<() => void> = [];
					const heldGroupIds = new Set<string>();
					try {
						const incrementOne: DBTransactionAdapter["incrementOne"] = async <
							Row,
						>(
							input: IncrementOneInput,
						) => {
							if (
								input.model === "scimGroup" &&
								input.increment.revision !== undefined
							) {
								const groupId = findWhereValue(input.where, "id");
								const expectedRevision = findWhereValue(
									input.where,
									"revision",
								);
								groupLockHasRevisionPredicate.push(
									typeof expectedRevision === "number",
								);
								if (typeof groupId === "string" && !heldGroupIds.has(groupId)) {
									const previousTail = groupLockTails.get(groupId);
									let release!: () => void;
									const currentTail = new Promise<void>((resolve) => {
										release = resolve;
									});
									groupLockTails.set(groupId, currentTail);
									await previousTail;
									heldGroupIds.add(groupId);
									releases.push(() => {
										release();
										if (groupLockTails.get(groupId) === currentTail) {
											groupLockTails.delete(groupId);
										}
									});
									// Yield while holding the row lock so parallel callers overlap.
									await Promise.resolve();
									if (typeof expectedRevision === "number") {
										const liveGroup = data.scimGroup.find(
											(group) => group.id === groupId,
										);
										if (!liveGroup || liveGroup.revision !== expectedRevision) {
											return null;
										}
									}
								}
							}
							return adapter.incrementOne<Row>(input);
						};

						return await callback({
							...adapter,
							incrementOne,
						});
					} finally {
						for (const release of releases.reverse()) release();
					}
				},
			};
		},
		get transactionAttempts() {
			return transactionAttempts;
		},
		groupLockHasRevisionPredicate,
	};
}

function createMutationOrderMemoryAdapter(
	data: MemoryDB & { scimSubject: SCIMSubject[] },
	operations: string[],
) {
	return (options: BetterAuthOptions): DBAdapter => {
		const adapter = memoryAdapter(data)(options);
		return {
			...adapter,
			transaction: async <Result>(
				callback: (transaction: DBTransactionAdapter) => Promise<Result>,
			) =>
				adapter.transaction(async (transaction) => {
					const incrementOne: DBTransactionAdapter["incrementOne"] = async <
						Row,
					>(
						input: IncrementOneInput,
					) => {
						if (input.model === "scimGroup") {
							operations.push("group-lock");
						} else if (input.model === "scimSubject") {
							operations.push("subject-lock");
						}
						return transaction.incrementOne<Row>(input);
					};
					const deleteMany: DBTransactionAdapter["deleteMany"] = async (
						input,
					) => {
						if (input.model === "scimGroupMember") {
							operations.push("membership-write");
						}
						return transaction.deleteMany(input);
					};

					return callback({ ...transaction, deleteMany, incrementOne });
				}),
		};
	};
}

describe("SCIM incremental Group PATCH", () => {
	it("returns the updated resource and reconciles only the membership delta", async () => {
		const data = {
			user: [] as User[],
			session: [] as { id: string }[],
			verification: [] as { id: string }[],
			account: [] as { id: string }[],
			scimConnectionBinding: [] as { id: string }[],
			scimIdentityTombstone: [] as { id: string }[],
			scimSubject: [] as { id: string; userId: string }[],
			scimUser: [] as SCIMUser[],
			scimGroup: [] as { id: string; updatedAt: Date }[],
			scimGroupMember: [] as SCIMGroupMember[],
			scimProjectionGrant: [] as { id: string }[],
		};
		const reconciledUserIds: string[] = [];
		const auth = betterAuth({
			baseURL: BASE_URL,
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
					projection: {
						reconcileUser: ({ userId }) => {
							reconciledUserIds.push(userId);
						},
					},
				}),
			],
		});
		const headers = { authorization: "Bearer test-scim-token" };
		const first = await auth.api.createSCIMUser({
			body: {
				schemas: ["urn:ietf:params:scim:schemas:core:2.0:User"],
				userName: "first@example.com",
			},
			headers,
		});
		const second = await auth.api.createSCIMUser({
			body: {
				schemas: ["urn:ietf:params:scim:schemas:core:2.0:User"],
				userName: "second@example.com",
			},
			headers,
		});
		const added = await auth.api.createSCIMUser({
			body: {
				schemas: ["urn:ietf:params:scim:schemas:core:2.0:User"],
				userName: "added@example.com",
			},
			headers,
		});
		const group = await auth.api.createSCIMGroup({
			body: {
				schemas: ["urn:ietf:params:scim:schemas:core:2.0:Group"],
				displayName: "Engineering",
				members: [{ value: first.id }, { value: second.id }],
			},
			headers,
		});
		reconciledUserIds.length = 0;

		const response = await auth.handler(
			new Request(`${BASE_URL}/api/auth/scim/v2/Groups/${group.id}`, {
				method: "PATCH",
				headers: {
					authorization: "Bearer test-scim-token",
					"content-type": "application/scim+json",
				},
				body: JSON.stringify({
					schemas: [PATCH_OP_SCHEMA],
					Operations: [
						{
							op: "add",
							path: "members",
							value: [{ value: added.id }],
						},
					],
				}),
			}),
		);
		const addedSource = data.scimUser.find((source) => source.id === added.id);
		if (!addedSource) throw new Error("Expected the added SCIM User");

		expect(response.status).toBe(200);
		expect(response.headers.get("location")).toContain(`/Groups/${group.id}`);
		expect(await response.json()).toMatchObject({
			id: group.id,
			members: expect.arrayContaining([
				expect.objectContaining({ value: added.id }),
			]),
		});
		expect(reconciledUserIds).toEqual([addedSource.userId]);
		expect(
			data.scimGroupMember.filter(
				(membership) => membership.groupId === group.id,
			),
		).toHaveLength(3);

		const persistedGroup = data.scimGroup.find(
			(candidate) => candidate.id === group.id,
		);
		if (!persistedGroup) throw new Error("Expected the persisted SCIM Group");
		const updatedAtAfterChange = persistedGroup.updatedAt;
		reconciledUserIds.length = 0;
		await auth.api.patchSCIMGroup({
			params: { groupId: group.id },
			body: {
				schemas: [PATCH_OP_SCHEMA],
				Operations: [
					{
						op: "add",
						path: "members",
						value: [{ value: added.id }],
					},
				],
			},
			headers,
		});

		expect(
			data.scimGroup.find((candidate) => candidate.id === group.id)?.updatedAt,
		).toEqual(updatedAtAfterChange);
		expect(reconciledUserIds).toEqual([]);
	});

	it("serializes complete role projection for concurrent Group membership changes", async () => {
		const data = {
			user: [] as User[],
			session: [] as { id: string }[],
			verification: [] as { id: string }[],
			account: [] as { id: string }[],
			scimConnectionBinding: [] as { id: string }[],
			scimIdentityTombstone: [] as { id: string }[],
			scimSubject: [] as SCIMSubject[],
			scimUser: [] as SCIMUser[],
			scimGroup: [] as { id: string }[],
			scimGroupMember: [] as SCIMGroupMember[],
			scimProjectionGrant: [] as { id: string }[],
		};
		const firstCallbackStarted = createDeferred();
		const releaseFirstCallback = createDeferred();
		const secondCallbackStarted = createDeferred();
		const secondSubjectLockWaited = createDeferred();
		let concurrentPhase = false;
		let activeCallbacks = 0;
		let maximumActiveCallbacks = 0;
		let callbackCount = 0;
		let projectedRoles: string[] = [];
		const auth = betterAuth({
			baseURL: BASE_URL,
			database: createSubjectLockingMemoryAdapter(data, () => {
				if (concurrentPhase) secondSubjectLockWaited.resolve();
			}),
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
					projection: {
						roles: {
							map: ({ source }) => [`role:${source.displayName}`],
							exists: () => true,
						},
						async reconcileUser(state: SCIMProjectedUserState) {
							if (!concurrentPhase) return;
							activeCallbacks++;
							maximumActiveCallbacks = Math.max(
								maximumActiveCallbacks,
								activeCallbacks,
							);
							callbackCount++;
							try {
								if (callbackCount === 1) {
									firstCallbackStarted.resolve();
									await releaseFirstCallback.promise;
								} else {
									secondCallbackStarted.resolve();
								}
								projectedRoles = state.grants.map((grant) => grant.role).sort();
							} finally {
								activeCallbacks--;
							}
						},
					},
				}),
			],
		});
		const headers = { authorization: "Bearer test-scim-token" };
		const user = await auth.api.createSCIMUser({
			body: {
				schemas: ["urn:ietf:params:scim:schemas:core:2.0:User"],
				userName: "concurrent@example.com",
			},
			headers,
		});
		const firstGroup = await auth.api.createSCIMGroup({
			body: {
				schemas: ["urn:ietf:params:scim:schemas:core:2.0:Group"],
				displayName: "engineering",
			},
			headers,
		});
		const secondGroup = await auth.api.createSCIMGroup({
			body: {
				schemas: ["urn:ietf:params:scim:schemas:core:2.0:Group"],
				displayName: "finance",
			},
			headers,
		});
		concurrentPhase = true;

		const addUser = (groupId: string) =>
			auth.api.patchSCIMGroup({
				params: { groupId },
				body: {
					schemas: [PATCH_OP_SCHEMA],
					Operations: [
						{
							op: "add" as const,
							path: "members",
							value: [{ value: user.id }],
						},
					],
				},
				headers,
			});
		const firstPatch = addUser(firstGroup.id);
		await firstCallbackStarted.promise;
		const secondPatch = addUser(secondGroup.id);
		await Promise.race([
			secondCallbackStarted.promise,
			secondSubjectLockWaited.promise,
		]);
		releaseFirstCallback.resolve();
		await Promise.all([firstPatch, secondPatch]);

		expect(maximumActiveCallbacks).toBe(1);
		expect(projectedRoles).toEqual(["role:engineering", "role:finance"]);
	});

	it("acquires the Group and affected subjects before changing membership rows", async () => {
		const data = {
			user: [] as User[],
			session: [] as { id: string }[],
			verification: [] as { id: string }[],
			account: [] as { id: string }[],
			scimConnectionBinding: [] as { id: string }[],
			scimIdentityTombstone: [] as { id: string }[],
			scimSubject: [] as SCIMSubject[],
			scimUser: [] as SCIMUser[],
			scimGroup: [] as { id: string }[],
			scimGroupMember: [] as SCIMGroupMember[],
			scimProjectionGrant: [] as { id: string }[],
		};
		const operations: string[] = [];
		const auth = betterAuth({
			baseURL: BASE_URL,
			database: createMutationOrderMemoryAdapter(data, operations),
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
		const user = await auth.api.createSCIMUser({
			body: {
				schemas: ["urn:ietf:params:scim:schemas:core:2.0:User"],
				userName: "lock-order@example.com",
			},
			headers,
		});
		const group = await auth.api.createSCIMGroup({
			body: {
				schemas: ["urn:ietf:params:scim:schemas:core:2.0:Group"],
				displayName: "lock-order",
				members: [{ value: user.id }],
			},
			headers,
		});
		operations.length = 0;

		await auth.api.patchSCIMGroup({
			params: { groupId: group.id },
			body: {
				schemas: [PATCH_OP_SCHEMA],
				Operations: [
					{
						op: "remove",
						path: "members",
						value: [{ value: user.id }],
					},
				],
			},
			headers,
		});

		expect(operations).toEqual(
			expect.arrayContaining([
				"group-lock",
				"subject-lock",
				"membership-write",
			]),
		);
		expect(operations.indexOf("group-lock")).toBeLessThan(
			operations.indexOf("subject-lock"),
		);
		expect(operations.indexOf("subject-lock")).toBeLessThan(
			operations.indexOf("membership-write"),
		);
	});

	it("locks affected Groups before the subject when deleting a User", async () => {
		const data = {
			user: [] as User[],
			session: [] as { id: string }[],
			verification: [] as { id: string }[],
			account: [] as { id: string }[],
			scimConnectionBinding: [] as { id: string }[],
			scimIdentityTombstone: [] as { id: string }[],
			scimSubject: [] as SCIMSubject[],
			scimUser: [] as SCIMUser[],
			scimGroup: [] as { id: string }[],
			scimGroupMember: [] as SCIMGroupMember[],
			scimProjectionGrant: [] as { id: string }[],
		};
		const operations: string[] = [];
		const auth = betterAuth({
			baseURL: BASE_URL,
			database: createMutationOrderMemoryAdapter(data, operations),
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
		const user = await auth.api.createSCIMUser({
			body: {
				schemas: ["urn:ietf:params:scim:schemas:core:2.0:User"],
				userName: "delete-lock-order@example.com",
			},
			headers,
		});
		await auth.api.createSCIMGroup({
			body: {
				schemas: ["urn:ietf:params:scim:schemas:core:2.0:Group"],
				displayName: "delete-lock-order",
				members: [{ value: user.id }],
			},
			headers,
		});
		operations.length = 0;

		await auth.api.deleteSCIMUser({
			params: { userId: user.id },
			headers,
		});

		expect(operations).toEqual(
			expect.arrayContaining([
				"group-lock",
				"subject-lock",
				"membership-write",
			]),
		);
		expect(operations.indexOf("group-lock")).toBeLessThan(
			operations.indexOf("subject-lock"),
		);
		expect(operations.indexOf("subject-lock")).toBeLessThan(
			operations.indexOf("membership-write"),
		);
	});

	it("rolls back internal adapter writes when Group projection fails", async () => {
		const data = {
			user: [] as User[],
			session: [] as { id: string }[],
			verification: [] as { id: string }[],
			account: [] as { id: string }[],
			scimConnectionBinding: [] as { id: string }[],
			scimIdentityTombstone: [] as { id: string }[],
			scimSubject: [] as SCIMSubject[],
			scimUser: [] as SCIMUser[],
			scimGroup: [] as { id: string }[],
			scimGroupMember: [] as SCIMGroupMember[],
			scimProjectionGrant: [] as { id: string }[],
		};
		let rejectProjection = false;
		const auth = betterAuth({
			baseURL: BASE_URL,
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
					projection: {
						async reconcileUser(state, context) {
							if (!rejectProjection) return;
							await context.database.update({
								model: "user",
								where: [{ field: "id", value: state.userId }],
								update: { name: "Projection write that must roll back" },
							});
							throw new Error("Application projection failed");
						},
					},
				}),
			],
		});
		const headers = { authorization: "Bearer test-scim-token" };
		const user = await auth.api.createSCIMUser({
			body: {
				schemas: ["urn:ietf:params:scim:schemas:core:2.0:User"],
				userName: "rollback@example.com",
				displayName: "Before projection failure",
			},
			headers,
		});
		const group = await auth.api.createSCIMGroup({
			body: {
				schemas: ["urn:ietf:params:scim:schemas:core:2.0:Group"],
				displayName: "rollback-group",
			},
			headers,
		});
		const source = data.scimUser.find((candidate) => candidate.id === user.id);
		if (!source) throw new Error("Expected the provisioned SCIM User source");
		rejectProjection = true;

		await expect(
			auth.api.patchSCIMGroup({
				params: { groupId: group.id },
				body: {
					schemas: [PATCH_OP_SCHEMA],
					Operations: [
						{
							op: "add",
							path: "members",
							value: [{ value: user.id }],
						},
					],
				},
				headers,
			}),
		).rejects.toThrow("SCIM projection reconciliation failed");

		expect(
			data.user.find((candidate) => candidate.id === source.userId)?.name,
		).toBe("Before projection failure");
		expect(
			data.scimGroupMember.some(
				(membership) =>
					membership.groupId === group.id && membership.scimUserId === user.id,
			),
		).toBe(false);
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/13482
	 */
	it("persists all 24 parallel member add and remove PATCHes under READ COMMITTED row locks", async () => {
		const data = {
			user: [] as User[],
			session: [] as { id: string }[],
			verification: [] as { id: string }[],
			account: [] as { id: string }[],
			scimConnectionBinding: [] as { id: string }[],
			scimIdentityTombstone: [] as { id: string }[],
			scimSubject: [] as SCIMSubject[],
			scimUser: [] as SCIMUser[],
			scimGroup: [] as Array<
				Pick<
					SCIMGroup,
					| "id"
					| "connectionId"
					| "provisioningDomainId"
					| "revision"
					| "updatedAt"
				>
			>,
			scimGroupMember: [] as SCIMGroupMember[],
			scimProjectionGrant: [] as { id: string }[],
		};
		const lockAdapter = createReadCommittedGroupLockAdapter(data);
		const auth = betterAuth({
			baseURL: BASE_URL,
			database: lockAdapter.database,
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
		const userIds: string[] = [];
		for (let i = 0; i < 24; i++) {
			const user = await auth.api.createSCIMUser({
				body: {
					schemas: ["urn:ietf:params:scim:schemas:core:2.0:User"],
					userName: `parallel-${i}@example.com`,
				},
				headers,
			});
			userIds.push(user.id);
		}
		const group = await auth.api.createSCIMGroup({
			body: {
				schemas: ["urn:ietf:params:scim:schemas:core:2.0:Group"],
				displayName: "parallel",
			},
			headers,
		});
		const attemptsBeforeAdds = lockAdapter.transactionAttempts;
		lockAdapter.groupLockHasRevisionPredicate.length = 0;

		const addOutcomes = await Promise.allSettled(
			userIds.map((id) =>
				auth.api.patchSCIMGroup({
					params: { groupId: group.id },
					body: {
						schemas: [PATCH_OP_SCHEMA],
						Operations: [
							{ op: "add", path: "members", value: [{ value: id }] },
						],
					},
					headers,
				}),
			),
		);

		expect(addOutcomes.filter((o) => o.status === "rejected")).toHaveLength(0);
		expect(addOutcomes.filter((o) => o.status === "fulfilled")).toHaveLength(
			24,
		);
		expect(
			data.scimGroupMember.filter((member) => member.groupId === group.id),
		).toHaveLength(24);
		expect(
			data.scimGroup.find((candidate) => candidate.id === group.id)?.revision,
		).toBe(24);
		expect(lockAdapter.transactionAttempts - attemptsBeforeAdds).toBe(24);
		expect(lockAdapter.groupLockHasRevisionPredicate).toHaveLength(24);
		expect(lockAdapter.groupLockHasRevisionPredicate.every((has) => !has)).toBe(
			true,
		);

		const removeOutcomes = await Promise.allSettled(
			userIds.map((id) =>
				auth.api.patchSCIMGroup({
					params: { groupId: group.id },
					body: {
						schemas: [PATCH_OP_SCHEMA],
						Operations: [
							{ op: "remove", path: "members", value: [{ value: id }] },
						],
					},
					headers,
				}),
			),
		);

		expect(removeOutcomes.filter((o) => o.status === "rejected")).toHaveLength(
			0,
		);
		expect(removeOutcomes.filter((o) => o.status === "fulfilled")).toHaveLength(
			24,
		);
		expect(
			data.scimGroupMember.filter((member) => member.groupId === group.id),
		).toHaveLength(0);
		expect(
			data.scimGroup.find((candidate) => candidate.id === group.id)?.revision,
		).toBe(48);
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/13482
	 */
	it("persists 24 parallel member PATCHes on a Kysely SQLite database", async ({
		onTestFinished,
	}) => {
		const sqlite = new DatabaseSync(":memory:");
		onTestFinished(() => sqlite.close());
		const auth = betterAuth({
			baseURL: BASE_URL,
			database: {
				dialect: new NodeSqliteDialect({ database: sqlite }),
				type: "sqlite",
				transaction: true,
			},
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
		const migrations = await getMigrations(auth.options);
		await migrations.runMigrations();
		const headers = { authorization: "Bearer test-scim-token" };
		const userIds: string[] = [];
		for (let i = 0; i < 24; i++) {
			const user = await auth.api.createSCIMUser({
				body: {
					schemas: ["urn:ietf:params:scim:schemas:core:2.0:User"],
					userName: `sqlite-parallel-${i}@example.com`,
				},
				headers,
			});
			userIds.push(user.id);
		}
		const group = await auth.api.createSCIMGroup({
			body: {
				schemas: ["urn:ietf:params:scim:schemas:core:2.0:Group"],
				displayName: "sqlite-parallel",
			},
			headers,
		});

		const outcomes = await Promise.allSettled(
			userIds.map((id) =>
				auth.api.patchSCIMGroup({
					params: { groupId: group.id },
					body: {
						schemas: [PATCH_OP_SCHEMA],
						Operations: [
							{ op: "add", path: "members", value: [{ value: id }] },
						],
					},
					headers,
				}),
			),
		);

		expect(outcomes.filter((o) => o.status === "rejected")).toHaveLength(0);
		const stored = sqlite
			.prepare(
				`SELECT count(*) AS n FROM "scimGroupMember" WHERE "groupId" = ?`,
			)
			.get(group.id) as { n: number };
		expect(stored.n).toBe(24);
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/13482
	 */
	it("retries high-contention parallel PATCHes adding one user to 12 Groups", async () => {
		const data = {
			user: [] as User[],
			session: [] as { id: string }[],
			verification: [] as { id: string }[],
			account: [] as { id: string }[],
			scimConnectionBinding: [] as { id: string }[],
			scimIdentityTombstone: [] as { id: string }[],
			scimSubject: [] as SCIMSubject[],
			scimUser: [] as SCIMUser[],
			scimGroup: [] as { id: string }[],
			scimGroupMember: [] as SCIMGroupMember[],
			scimProjectionGrant: [] as { id: string }[],
		};
		let concurrentPhase = false;
		let activeCallbacks = 0;
		let maximumActiveCallbacks = 0;
		let projectedRoles: string[] = [];
		const auth = betterAuth({
			baseURL: BASE_URL,
			database: createSubjectLockingMemoryAdapter(data, () => {}),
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
					projection: {
						roles: {
							map: ({ source }) => [`role:${source.displayName}`],
							exists: () => true,
						},
						async reconcileUser(state: SCIMProjectedUserState) {
							if (!concurrentPhase) return;
							activeCallbacks++;
							maximumActiveCallbacks = Math.max(
								maximumActiveCallbacks,
								activeCallbacks,
							);
							try {
								await Promise.resolve();
								projectedRoles = state.grants.map((grant) => grant.role).sort();
							} finally {
								activeCallbacks--;
							}
						},
					},
				}),
			],
		});
		const headers = { authorization: "Bearer test-scim-token" };
		const user = await auth.api.createSCIMUser({
			body: {
				schemas: ["urn:ietf:params:scim:schemas:core:2.0:User"],
				userName: "high-contention@example.com",
			},
			headers,
		});
		const groupNames = Array.from(
			{ length: 12 },
			(_, index) => `group-${String(index).padStart(2, "0")}`,
		);
		const groups = [];
		for (const displayName of groupNames) {
			groups.push(
				await auth.api.createSCIMGroup({
					body: {
						schemas: ["urn:ietf:params:scim:schemas:core:2.0:Group"],
						displayName,
					},
					headers,
				}),
			);
		}
		concurrentPhase = true;

		const outcomes = await Promise.allSettled(
			groups.map((group) =>
				auth.api.patchSCIMGroup({
					params: { groupId: group.id },
					body: {
						schemas: [PATCH_OP_SCHEMA],
						Operations: [
							{ op: "add", path: "members", value: [{ value: user.id }] },
						],
					},
					headers,
				}),
			),
		);

		expect(outcomes.filter((o) => o.status === "rejected")).toHaveLength(0);
		expect(
			data.scimGroupMember.filter((member) => member.scimUserId === user.id),
		).toHaveLength(12);
		expect(maximumActiveCallbacks).toBe(1);
		expect(projectedRoles).toEqual(groupNames.map((name) => `role:${name}`));
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/13482
	 */
	it("preserves 409 domain mismatch and 404 missing Group errors on lock miss", async () => {
		const data = {
			user: [] as User[],
			session: [] as { id: string }[],
			verification: [] as { id: string }[],
			account: [] as { id: string }[],
			scimConnectionBinding: [] as { id: string }[],
			scimIdentityTombstone: [] as { id: string }[],
			scimSubject: [] as SCIMSubject[],
			scimUser: [] as SCIMUser[],
			scimGroup: [] as Array<
				Pick<
					SCIMGroup,
					| "id"
					| "connectionId"
					| "provisioningDomainId"
					| "revision"
					| "updatedAt"
				>
			>,
			scimGroupMember: [] as SCIMGroupMember[],
			scimProjectionGrant: [] as { id: string }[],
		};
		let deleteBeforeLock = false;
		let changeDomainBeforeLock = false;
		const auth = betterAuth({
			baseURL: BASE_URL,
			database: (options: BetterAuthOptions): DBAdapter => {
				const adapter = memoryAdapter(data)(options);
				return {
					...adapter,
					transaction: async <Result>(
						callback: (transaction: DBTransactionAdapter) => Promise<Result>,
					) =>
						adapter.transaction(async (transaction) => {
							const incrementOne: DBTransactionAdapter["incrementOne"] = async <
								Row,
							>(
								input: IncrementOneInput,
							) => {
								if (input.model === "scimGroup") {
									const groupId = findWhereValue(input.where, "id");
									if (deleteBeforeLock) {
										deleteBeforeLock = false;
										data.scimGroup = data.scimGroup.filter(
											(group) => group.id !== groupId,
										);
										return null;
									}
									if (changeDomainBeforeLock) {
										changeDomainBeforeLock = false;
										const liveGroup = data.scimGroup.find(
											(group) => group.id === groupId,
										);
										if (liveGroup) {
											liveGroup.provisioningDomainId = "other-domain";
										}
										return null;
									}
								}
								return transaction.incrementOne<Row>(input);
							};
							const findOne: DBTransactionAdapter["findOne"] = async <Row>(
								input: Parameters<DBTransactionAdapter["findOne"]>[0],
							) => {
								if (input.model === "scimGroup") {
									return adapter.findOne<Row>(input);
								}
								return transaction.findOne<Row>(input);
							};
							return callback({ ...transaction, findOne, incrementOne });
						}),
				};
			},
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
		const group = await auth.api.createSCIMGroup({
			body: {
				schemas: ["urn:ietf:params:scim:schemas:core:2.0:Group"],
				displayName: "lock-miss",
			},
			headers,
		});

		changeDomainBeforeLock = true;
		await expect(
			auth.api.patchSCIMGroup({
				params: { groupId: group.id },
				body: { schemas: [PATCH_OP_SCHEMA], Operations: [] },
				headers,
			}),
		).rejects.toMatchObject({
			statusCode: 409,
			body: expect.objectContaining({
				detail:
					"The connection provisioningDomainId changed after resources were created",
			}),
		});
		const domainMismatchGroup = data.scimGroup.find(
			(candidate) => candidate.id === group.id,
		);
		expect(domainMismatchGroup?.revision).toBe(0);
		if (domainMismatchGroup) {
			domainMismatchGroup.provisioningDomainId = "workforce";
		}

		deleteBeforeLock = true;
		await expect(
			auth.api.patchSCIMGroup({
				params: { groupId: group.id },
				body: { schemas: [PATCH_OP_SCHEMA], Operations: [] },
				headers,
			}),
		).rejects.toMatchObject({
			statusCode: 404,
		});
	});

	/**
	 * @see https://github.com/better-auth/better-auth/issues/13482
	 */
	it("lets concurrent conflicts escape when nested inside an ambient transaction", async () => {
		const data = {
			user: [] as User[],
			session: [] as { id: string }[],
			verification: [] as { id: string }[],
			account: [] as { id: string }[],
			scimConnectionBinding: [] as { id: string }[],
			scimIdentityTombstone: [] as { id: string }[],
			scimSubject: [] as SCIMSubject[],
			scimUser: [] as SCIMUser[],
			scimGroup: [] as SCIMGroup[],
			scimGroupMember: [] as SCIMGroupMember[],
			scimProjectionGrant: [] as { id: string }[],
		};
		const auth = betterAuth({
			baseURL: BASE_URL,
			database: memoryAdapter(data),
		});
		const context = await auth.$context;
		const adapter = context.adapter as unknown as DBAdapter;

		let innerAttempts = 0;
		await expect(
			runWithTransaction(adapter, () =>
				runGroupMutationTransaction(adapter, async () => {
					innerAttempts++;
					throwConcurrentSCIMGroupMutation();
				}),
			),
		).rejects.toThrow("The SCIM Group changed concurrently");
		expect(innerAttempts).toBe(1);

		let outerAttempts = 0;
		let nestedAttempts = 0;
		const result = await runGroupMutationTransaction(adapter, async () => {
			outerAttempts++;
			return runGroupMutationTransaction(adapter, async () => {
				nestedAttempts++;
				if (nestedAttempts === 1) {
					throwConcurrentSCIMGroupMutation();
				}
				return "recovered";
			});
		});
		expect(result).toBe("recovered");
		expect(outerAttempts).toBe(2);
		expect(nestedAttempts).toBe(2);
	});
});
