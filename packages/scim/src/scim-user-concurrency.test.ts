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
import { acquireActiveSCIMUserLink, scim } from ".";
import type {
	SCIMConnectionBinding,
	SCIMGroup,
	SCIMGroupMember,
	SCIMIdentityTombstone,
	SCIMSubject,
	SCIMUser,
} from "./persistence";

const BASE_URL = "http://localhost:3000";
const USER_SCHEMA = "urn:ietf:params:scim:schemas:core:2.0:User";
const GROUP_SCHEMA = "urn:ietf:params:scim:schemas:core:2.0:Group";
const PATCH_SCHEMA = "urn:ietf:params:scim:api:messages:2.0:PatchOp";
const headers = { authorization: "Bearer test-scim-token" };

interface UserDeletionData extends MemoryDB {
	user: User[];
	scimConnectionBinding: SCIMConnectionBinding[];
	scimIdentityTombstone: SCIMIdentityTombstone[];
	scimSubject: SCIMSubject[];
	scimUser: SCIMUser[];
	scimGroup: SCIMGroup[];
	scimGroupMember: SCIMGroupMember[];
}

interface IncrementOneInput {
	model: string;
	where: Where[];
	increment: Record<string, number>;
	set?: Record<string, unknown>;
}

type CreateInput = Parameters<DBTransactionAdapter["create"]>[0];
type FindOneInput = Parameters<DBTransactionAdapter["findOne"]>[0];

function createData(): UserDeletionData {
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

function getIdentityRevisions(data: UserDeletionData) {
	return {
		subjectRevision: data.scimSubject[0]?.revision,
		connectionRevision: data.scimConnectionBinding[0]?.decommissionRevision,
	};
}

function createAuth(database: BetterAuthOptions["database"]) {
	return betterAuth({
		baseURL: BASE_URL,
		database,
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
}

function createSourceUpdateRaceAdapter(data: UserDeletionData) {
	const groupLockReached = createDeferred();
	const releaseGroupLock = createDeferred();
	let enabled = false;
	let groupLockPaused = false;
	let patchCommitted = false;

	return {
		database: (options: BetterAuthOptions): DBAdapter => {
			const adapter = memoryAdapter(data)(options);
			return {
				...adapter,
				transaction: async <Result>(
					callback: (transaction: DBTransactionAdapter) => Promise<Result>,
				) =>
					adapter.transaction(async (transaction) => {
						const heldSubjectIds = new Set<string>();
						const incrementOne: DBTransactionAdapter["incrementOne"] = async <
							Row,
						>(
							input: IncrementOneInput,
						) => {
							if (enabled && !groupLockPaused && input.model === "scimGroup") {
								groupLockPaused = true;
								groupLockReached.resolve();
								await releaseGroupLock.promise;
							}
							if (input.model === "scimSubject") {
								const subjectId = findWhereValue(input.where, "id");
								const expectedRevision = findWhereValue(
									input.where,
									"revision",
								);
								if (
									typeof subjectId === "string" &&
									!heldSubjectIds.has(subjectId)
								) {
									if (enabled && patchCommitted) {
										const liveSubject = data.scimSubject.find(
											(subject) => subject.id === subjectId,
										);
										if (
											!liveSubject ||
											liveSubject.revision !== expectedRevision
										) {
											return null;
										}
									}
									heldSubjectIds.add(subjectId);
								}
							}
							return transaction.incrementOne<Row>(input);
						};

						return callback({ ...transaction, incrementOne });
					}),
			};
		},
		enable: () => {
			enabled = true;
		},
		groupLockReached: groupLockReached.promise,
		markPatchCommitted: () => {
			patchCommitted = true;
		},
		releaseGroupLock: releaseGroupLock.resolve,
	};
}

function createMembershipRaceAdapter(data: UserDeletionData) {
	let race:
		| {
				concurrentGroupId: string;
				scimUserId: string;
		  }
		| undefined;
	let membershipInjected = false;
	const groupLockOrderByAttempt: string[][] = [];

	return {
		database: (options: BetterAuthOptions): DBAdapter => {
			const adapter = memoryAdapter(data)(options);
			return {
				...adapter,
				transaction: async <Result>(
					callback: (transaction: DBTransactionAdapter) => Promise<Result>,
				) => {
					if (!race) return adapter.transaction(callback);
					const activeRace = race;
					const groupLockOrder: string[] = [];
					groupLockOrderByAttempt.push(groupLockOrder);

					return adapter.transaction(async (transaction) => {
						const heldSubjectIds = new Set<string>();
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
								if (typeof groupId === "string") groupLockOrder.push(groupId);
							}
							if (input.model === "scimSubject") {
								const subjectId = findWhereValue(input.where, "id");
								if (
									typeof subjectId === "string" &&
									!heldSubjectIds.has(subjectId)
								) {
									if (!membershipInjected) {
										membershipInjected = true;
										const source = data.scimUser.find(
											(candidate) => candidate.id === activeRace.scimUserId,
										);
										const liveSubject = data.scimSubject.find(
											(candidate) => candidate.id === subjectId,
										);
										const liveGroup = data.scimGroup.find(
											(candidate) =>
												candidate.id === activeRace.concurrentGroupId,
										);
										if (!source || !liveSubject || !liveGroup) {
											throw new Error("Expected live SCIM race state");
										}
										const committedAt = new Date();
										data.scimGroupMember.push({
											id: "concurrent-membership",
											connectionId: "workforce",
											groupId: liveGroup.id,
											scimUserId: source.id,
											membershipKey: "concurrent-membership-key",
											createdAt: committedAt,
										});
										liveGroup.revision++;
										liveGroup.updatedAt = committedAt;
										liveSubject.revision++;
										liveSubject.updatedAt = committedAt;
										return null;
									}
									heldSubjectIds.add(subjectId);
								}
							}
							return transaction.incrementOne<Row>(input);
						};

						return callback({ ...transaction, incrementOne });
					});
				},
			};
		},
		groupLockOrderByAttempt,
		startRace(input: { concurrentGroupId: string; scimUserId: string }) {
			race = input;
		},
	};
}

function createPatchRaceAdapter(data: UserDeletionData) {
	const subjectLockReached = createDeferred();
	const releaseSubjectLock = createDeferred();
	let enabled = false;
	let subjectLockPaused = false;
	let secondPatchCommitted = false;

	return {
		database: (options: BetterAuthOptions): DBAdapter => {
			const adapter = memoryAdapter(data)(options);
			return {
				...adapter,
				transaction: async <Result>(
					callback: (transaction: DBTransactionAdapter) => Promise<Result>,
				) =>
					adapter.transaction(async (transaction) => {
						const heldSubjectIds = new Set<string>();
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
								heldSubjectIds.has(subjectId)
							) {
								return transaction.incrementOne<Row>(input);
							}
							if (enabled && !subjectLockPaused) {
								subjectLockPaused = true;
								subjectLockReached.resolve();
								await releaseSubjectLock.promise;
							}
							if (enabled && secondPatchCommitted) {
								const liveSubject = data.scimSubject.find(
									(subject) => subject.id === subjectId,
								);
								if (!liveSubject || liveSubject.revision !== expectedRevision) {
									return null;
								}
							}
							heldSubjectIds.add(subjectId);
							return transaction.incrementOne<Row>(input);
						};

						return callback({ ...transaction, incrementOne });
					}),
			};
		},
		enable: () => {
			enabled = true;
		},
		markSecondPatchCommitted: () => {
			secondPatchCommitted = true;
		},
		releaseSubjectLock: releaseSubjectLock.resolve,
		subjectLockReached: subjectLockReached.promise,
	};
}

function createSubjectCreationRaceAdapter(data: UserDeletionData) {
	const subjectCreateReached = createDeferred();
	const releaseSubjectCreate = createDeferred();
	let subjectCreatePaused = false;

	return {
		database: (options: BetterAuthOptions): DBAdapter => {
			const adapter = memoryAdapter(data)(options);
			return {
				...adapter,
				transaction: async <Result>(
					callback: (transaction: DBTransactionAdapter) => Promise<Result>,
				) =>
					adapter.transaction(async (transaction) => {
						const create = async (input: CreateInput): Promise<unknown> => {
							if (input.model !== "scimSubject") {
								return transaction.create(input);
							}
							if (!subjectCreatePaused) {
								subjectCreatePaused = true;
								subjectCreateReached.resolve();
								await releaseSubjectCreate.promise;
							}
							if (data.scimSubject.length > 0) {
								throw new Error("Simulated unique scimSubject userId conflict");
							}
							return transaction.create(input);
						};

						return callback({
							...transaction,
							create: create as DBTransactionAdapter["create"],
						});
					}),
			};
		},
		releaseSubjectCreate: releaseSubjectCreate.resolve,
		subjectCreateReached: subjectCreateReached.promise,
	};
}

describe("SCIM User concurrency", () => {
	it("retries concurrent first-time links to the same Better Auth User", async () => {
		const data = createData();
		const existingUser: User = {
			id: "existing-user",
			name: "Existing User",
			email: "existing@example.com",
			emailVerified: true,
			image: null,
			createdAt: new Date(),
			updatedAt: new Date(),
		};
		data.user.push(existingUser);
		const race = createSubjectCreationRaceAdapter(data);
		const auth = betterAuth({
			baseURL: BASE_URL,
			database: race.database,
			plugins: [
				scim({
					connections: [
						{
							id: "workforce-a",
							credentials: [
								{
									type: "bearer",
									id: "connection-a-token",
									token: "connection-a-token",
								},
							],
						},
						{
							id: "workforce-b",
							credentials: [
								{
									type: "bearer",
									id: "connection-b-token",
									token: "connection-b-token",
								},
							],
						},
					],
					identity: {
						resolveUser: () => ({
							action: "link",
							userId: existingUser.id,
							profile: "preserve",
						}),
					},
				}),
			],
		});
		const firstLink = auth.api.createSCIMUser({
			body: {
				schemas: [USER_SCHEMA],
				userName: "first-link@example.com",
				externalId: "first-link",
			},
			headers: { authorization: "Bearer connection-a-token" },
		});
		await race.subjectCreateReached;
		try {
			await auth.api.createSCIMUser({
				body: {
					schemas: [USER_SCHEMA],
					userName: "second-link@example.com",
					externalId: "second-link",
				},
				headers: { authorization: "Bearer connection-b-token" },
			});
		} finally {
			race.releaseSubjectCreate();
		}
		await firstLink;

		expect(data.scimSubject).toHaveLength(1);
		expect(data.scimUser).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					connectionId: "workforce-a",
					userId: existingUser.id,
				}),
				expect.objectContaining({
					connectionId: "workforce-b",
					userId: existingUser.id,
				}),
			]),
		);
	});

	it("retries PATCH against the source committed before its subject lock", async () => {
		const data = createData();
		const race = createPatchRaceAdapter(data);
		const auth = createAuth(race.database);
		const user = await auth.api.createSCIMUser({
			body: {
				schemas: [USER_SCHEMA],
				userName: "patch-race@example.com",
				displayName: "Initial display name",
				active: true,
			},
			headers,
		});
		race.enable();

		const displayNamePatch = auth.api.patchSCIMUser({
			params: { userId: user.id },
			body: {
				schemas: [PATCH_SCHEMA],
				Operations: [
					{
						op: "replace",
						path: "displayName",
						value: "Committed display name",
					},
				],
			},
			headers,
		});
		await race.subjectLockReached;
		try {
			await auth.api.patchSCIMUser({
				params: { userId: user.id },
				body: {
					schemas: [PATCH_SCHEMA],
					Operations: [{ op: "replace", path: "active", value: false }],
				},
				headers,
			});
			race.markSecondPatchCommitted();
		} finally {
			race.releaseSubjectLock();
		}
		await displayNamePatch;

		const current = await auth.api.getSCIMUser({
			params: { userId: user.id },
			headers,
		});
		expect(current).toMatchObject({
			active: false,
			displayName: "Committed display name",
		});
	});

	it("tombstones the source state committed before the subject lock", async () => {
		const data = createData();
		const race = createSourceUpdateRaceAdapter(data);
		const auth = createAuth(race.database);
		const user = await auth.api.createSCIMUser({
			body: {
				schemas: [USER_SCHEMA],
				userName: "source-race@example.com",
				externalId: "old-directory-id",
			},
			headers,
		});
		await auth.api.createSCIMGroup({
			body: {
				schemas: [GROUP_SCHEMA],
				displayName: "source-race",
				members: [{ value: user.id }],
			},
			headers,
		});
		race.enable();

		const deletion = auth.api.deleteSCIMUser({
			params: { userId: user.id },
			headers,
		});
		await race.groupLockReached;
		try {
			await auth.api.patchSCIMUser({
				params: { userId: user.id },
				body: {
					schemas: [PATCH_SCHEMA],
					Operations: [
						{
							op: "replace",
							path: "externalId",
							value: "new-directory-id",
						},
					],
				},
				headers,
			});
			race.markPatchCommitted();
		} finally {
			race.releaseGroupLock();
		}
		await deletion;

		expect(data.scimIdentityTombstone).toEqual([
			expect.objectContaining({
				externalId: "new-directory-id",
				userId: data.user[0]?.id,
			}),
		]);
	});

	it("retries a new membership and updates every Group in sorted lock order", async () => {
		const data = createData();
		const race = createMembershipRaceAdapter(data);
		const auth = createAuth(race.database);
		const user = await auth.api.createSCIMUser({
			body: {
				schemas: [USER_SCHEMA],
				userName: "membership-race@example.com",
			},
			headers,
		});
		const initialGroup = await auth.api.createSCIMGroup({
			body: {
				schemas: [GROUP_SCHEMA],
				displayName: "initial-membership",
				members: [{ value: user.id }],
			},
			headers,
		});
		const concurrentGroup = await auth.api.createSCIMGroup({
			body: {
				schemas: [GROUP_SCHEMA],
				displayName: "concurrent-membership",
			},
			headers,
		});
		for (const group of data.scimGroup) group.updatedAt = new Date(0);
		race.startRace({
			concurrentGroupId: concurrentGroup.id,
			scimUserId: user.id,
		});

		await auth.api.deleteSCIMUser({
			params: { userId: user.id },
			headers,
		});

		expect(race.groupLockOrderByAttempt).toEqual([
			[initialGroup.id],
			[initialGroup.id, concurrentGroup.id].sort(),
		]);
		expect(data.scimGroupMember).toEqual([]);
		expect(data.scimGroup).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					id: initialGroup.id,
					revision: 1,
				}),
				expect.objectContaining({
					id: concurrentGroup.id,
					revision: 2,
				}),
			]),
		);
		expect(data.scimGroup.every((group) => group.updatedAt.getTime() > 0)).toBe(
			true,
		);
	});

	it("aborts active-link acquisition when the subject revision fence is lost", async () => {
		const data = createData();
		const auth = createAuth(memoryAdapter(data));
		await auth.api.createSCIMUser({
			body: {
				schemas: [USER_SCHEMA],
				userName: "subject-race@example.com",
				externalId: "subject-race",
			},
			headers,
		});
		const revisionsBeforeRace = getIdentityRevisions(data);
		const context = await auth.$context;
		if (!context.adapter.transaction) {
			throw new Error("Expected native transaction support");
		}

		await expect(
			context.adapter.transaction((transaction) => {
				const incrementOne: DBTransactionAdapter["incrementOne"] = async <Row>(
					input: IncrementOneInput,
				) => {
					if (input.model === "scimSubject") return null;
					return transaction.incrementOne<Row>(input);
				};
				return acquireActiveSCIMUserLink(
					{ connectionId: "workforce", externalId: "subject-race" },
					{ database: { findOne: transaction.findOne, incrementOne } },
				);
			}),
		).rejects.toMatchObject({ statusCode: 409 });
		expect(getIdentityRevisions(data)).toEqual(revisionsBeforeRace);
	});

	it("returns one success and one retryable conflict when acquisitions lose the same revision race", async () => {
		const data = createData();
		const auth = createAuth(memoryAdapter(data));
		const resource = await auth.api.createSCIMUser({
			body: {
				schemas: [USER_SCHEMA],
				userName: "parallel-acquisition@example.com",
				externalId: "parallel-acquisition",
			},
			headers,
		});
		const context = await auth.$context;
		const incrementsReady = createDeferred();
		let pendingIncrements = 0;
		const incrementOne: DBTransactionAdapter["incrementOne"] = async <Row>(
			input: IncrementOneInput,
		) => {
			if (input.model === "scimSubject") {
				pendingIncrements += 1;
				if (pendingIncrements === 2) incrementsReady.resolve();
				else await incrementsReady.promise;
			}
			return context.adapter.incrementOne<Row>(input);
		};
		const database = { findOne: context.adapter.findOne, incrementOne };

		const results = await Promise.allSettled([
			acquireActiveSCIMUserLink(
				{ connectionId: "workforce", externalId: "parallel-acquisition" },
				{ database },
			),
			acquireActiveSCIMUserLink(
				{ connectionId: "workforce", externalId: "parallel-acquisition" },
				{ database },
			),
		]);
		expect(results.filter(({ status }) => status === "fulfilled")).toEqual([
			expect.objectContaining({
				value: {
					scimUserId: resource.id,
					userId: data.scimUser[0]?.userId,
				},
			}),
		]);
		expect(results.filter(({ status }) => status === "rejected")).toEqual([
			expect.objectContaining({
				reason: expect.objectContaining({ statusCode: 409 }),
			}),
		]);
	});

	it("aborts when the source changes after subject acquisition", async () => {
		const data = createData();
		const auth = createAuth(memoryAdapter(data));
		await auth.api.createSCIMUser({
			body: {
				schemas: [USER_SCHEMA],
				userName: "source-race@example.com",
				externalId: "source-race",
			},
			headers,
		});
		const revisionsBeforeRace = getIdentityRevisions(data);
		const context = await auth.$context;
		if (!context.adapter.transaction) {
			throw new Error("Expected native transaction support");
		}

		await expect(
			context.adapter.transaction((transaction) => {
				let subjectAcquired = false;
				const incrementOne: DBTransactionAdapter["incrementOne"] = async <Row>(
					input: IncrementOneInput,
				) => {
					const updated = await transaction.incrementOne<Row>(input);
					if (input.model === "scimSubject" && updated) subjectAcquired = true;
					return updated;
				};
				const findOne: DBTransactionAdapter["findOne"] = async <Row>(
					input: FindOneInput,
				) => {
					if (subjectAcquired && input.model === "scimUser") return null;
					return transaction.findOne<Row>(input);
				};
				return acquireActiveSCIMUserLink(
					{ connectionId: "workforce", externalId: "source-race" },
					{ database: { findOne, incrementOne } },
				);
			}),
		).rejects.toMatchObject({ statusCode: 409 });
		expect(getIdentityRevisions(data)).toEqual(revisionsBeforeRace);
	});

	it("aborts when connection decommissioning wins the final fence", async () => {
		const data = createData();
		const auth = createAuth(memoryAdapter(data));
		await auth.api.createSCIMUser({
			body: {
				schemas: [USER_SCHEMA],
				userName: "connection-race@example.com",
				externalId: "connection-race",
			},
			headers,
		});
		const revisionsBeforeRace = getIdentityRevisions(data);
		const context = await auth.$context;
		if (!context.adapter.transaction) {
			throw new Error("Expected native transaction support");
		}

		await expect(
			context.adapter.transaction((transaction) => {
				const incrementOne: DBTransactionAdapter["incrementOne"] = async <Row>(
					input: IncrementOneInput,
				) => {
					if (input.model === "scimConnectionBinding") return null;
					return transaction.incrementOne<Row>(input);
				};
				return acquireActiveSCIMUserLink(
					{ connectionId: "workforce", externalId: "connection-race" },
					{ database: { findOne: transaction.findOne, incrementOne } },
				);
			}),
		).rejects.toMatchObject({ statusCode: 409 });
		expect(getIdentityRevisions(data)).toEqual(revisionsBeforeRace);
	});

	it("validates create, link, reprovision, and replace conflicts before acquiring subject locks", async () => {
		const data = createData();
		let transactions = 0;
		let subjectIncrements = 0;
		let onNextTransactionStart: (() => void) | undefined;
		let resolveMode:
			| { action: "create" }
			| { action: "link"; userId: string; profile: "manage" | "preserve" } = {
			action: "create",
		};
		const database = (options: BetterAuthOptions): DBAdapter => {
			const adapter = memoryAdapter(data)(options);
			return {
				...adapter,
				transaction: async <Result>(
					callback: (transaction: DBTransactionAdapter) => Promise<Result>,
				) => {
					transactions += 1;
					const hook = onNextTransactionStart;
					onNextTransactionStart = undefined;
					hook?.();
					return adapter.transaction(async (transaction) => {
						const incrementOne: DBTransactionAdapter["incrementOne"] = async <
							Row,
						>(
							input: IncrementOneInput,
						) => {
							if (input.model === "scimSubject") {
								subjectIncrements += 1;
							}
							return transaction.incrementOne<Row>(input);
						};
						return callback({ ...transaction, incrementOne });
					});
				},
			};
		};
		const auth = betterAuth({
			baseURL: BASE_URL,
			database,
			plugins: [
				scim({
					connections: [
						{
							id: "workforce-a",
							credentials: [
								{ type: "bearer", id: "token-a", token: "token-a" },
							],
						},
						{
							id: "workforce-b",
							credentials: [
								{ type: "bearer", id: "token-b", token: "token-b" },
							],
						},
					],
					identity: {
						resolveUser: () => resolveMode,
					},
				}),
			],
		});
		const headersA = { authorization: "Bearer token-a" };
		const headersB = { authorization: "Bearer token-b" };

		const ada = await auth.api.createSCIMUser({
			body: {
				schemas: [USER_SCHEMA],
				userName: "ada@example.com",
				externalId: "ext-ada",
			},
			headers: headersA,
		});
		const grace = await auth.api.createSCIMUser({
			body: {
				schemas: [USER_SCHEMA],
				userName: "grace@example.com",
				externalId: "ext-grace",
			},
			headers: headersA,
		});
		const adaUserId = data.scimUser.find((row) => row.id === ada.id)?.userId;
		if (!adaUserId) throw new Error("Expected Ada Better Auth userId");

		const resetCounters = () => {
			transactions = 0;
			subjectIncrements = 0;
		};

		// 1. POST create with taken Better Auth email fails before opening a transaction.
		resolveMode = { action: "create" };
		resetCounters();
		await expect(
			auth.api.createSCIMUser({
				body: {
					schemas: [USER_SCHEMA],
					userName: "different@example.com",
					emails: [{ value: "ada@example.com", type: "work", primary: true }],
				},
				headers: headersA,
			}),
		).rejects.toMatchObject({
			statusCode: 409,
			body: expect.objectContaining({ scimType: "uniqueness" }),
		});
		expect(transactions).toBe(0);
		expect(subjectIncrements).toBe(0);

		// 2. POST link to missing Better Auth user fails before opening a transaction.
		resolveMode = {
			action: "link",
			userId: "missing-user-id",
			profile: "preserve",
		};
		resetCounters();
		await expect(
			auth.api.createSCIMUser({
				body: { schemas: [USER_SCHEMA], userName: "missing@example.com" },
				headers: headersB,
			}),
		).rejects.toMatchObject({ statusCode: 409 });
		expect(transactions).toBe(0);
		expect(subjectIncrements).toBe(0);

		// 3. POST link to already-linked user on same connection fails before opening a transaction.
		resolveMode = { action: "link", userId: adaUserId, profile: "preserve" };
		resetCounters();
		await expect(
			auth.api.createSCIMUser({
				body: { schemas: [USER_SCHEMA], userName: "dup-link@example.com" },
				headers: headersA,
			}),
		).rejects.toMatchObject({
			statusCode: 409,
			body: expect.objectContaining({ scimType: "uniqueness" }),
		});
		expect(transactions).toBe(0);
		expect(subjectIncrements).toBe(0);

		// 4. POST link+manage when another source already manages profile fails before opening a transaction.
		resolveMode = { action: "link", userId: adaUserId, profile: "manage" };
		resetCounters();
		await expect(
			auth.api.createSCIMUser({
				body: {
					schemas: [USER_SCHEMA],
					userName: "second-manager@example.com",
				},
				headers: headersB,
			}),
		).rejects.toMatchObject({
			statusCode: 409,
			body: expect.objectContaining({ scimType: "uniqueness" }),
		});
		expect(transactions).toBe(0);
		expect(subjectIncrements).toBe(0);

		// 5. PUT with colliding managed email fails before opening a transaction.
		resetCounters();
		await expect(
			auth.api.replaceSCIMUser({
				params: { userId: grace.id },
				body: {
					schemas: [USER_SCHEMA],
					userName: "grace@example.com",
					emails: [{ value: "ada@example.com", type: "work", primary: true }],
				},
				headers: headersA,
			}),
		).rejects.toMatchObject({
			statusCode: 409,
			body: expect.objectContaining({ scimType: "uniqueness" }),
		});
		expect(transactions).toBe(0);
		expect(subjectIncrements).toBe(0);

		// 6. PUT where a conflicting email commits right before trx starts fails before locking scimSubject.
		resetCounters();
		onNextTransactionStart = () => {
			const now = new Date();
			data.user.push({
				id: "raced-user",
				name: "Raced User",
				email: "raced-email@example.com",
				emailVerified: false,
				image: null,
				createdAt: now,
				updatedAt: now,
			});
		};
		await expect(
			auth.api.replaceSCIMUser({
				params: { userId: grace.id },
				body: {
					schemas: [USER_SCHEMA],
					userName: "grace@example.com",
					emails: [
						{ value: "raced-email@example.com", type: "work", primary: true },
					],
				},
				headers: headersA,
			}),
		).rejects.toMatchObject({
			statusCode: 409,
			body: expect.objectContaining({ scimType: "uniqueness" }),
		});
		expect(transactions).toBe(1);
		expect(subjectIncrements).toBe(0);

		// 6b. PATCH where a conflicting email commits right before trx starts also fails before locking scimSubject.
		resetCounters();
		onNextTransactionStart = () => {
			const now = new Date();
			data.user.push({
				id: "raced-patch-user",
				name: "Raced Patch User",
				email: "raced-patch-email@example.com",
				emailVerified: false,
				image: null,
				createdAt: now,
				updatedAt: now,
			});
		};
		await expect(
			auth.api.patchSCIMUser({
				params: { userId: grace.id },
				body: {
					schemas: [PATCH_SCHEMA],
					Operations: [
						{
							op: "replace",
							path: "emails",
							value: [
								{
									value: "raced-patch-email@example.com",
									type: "work",
									primary: true,
								},
							],
						},
					],
				},
				headers: headersA,
			}),
		).rejects.toMatchObject({
			statusCode: 409,
			body: expect.objectContaining({ scimType: "uniqueness" }),
		});
		expect(transactions).toBe(1);
		expect(subjectIncrements).toBe(0);

		// 7. Reprovisioning an inactive User with a colliding userName fails before opening a transaction.
		await auth.api.patchSCIMUser({
			params: { userId: grace.id },
			body: {
				schemas: [PATCH_SCHEMA],
				Operations: [{ op: "replace", path: "active", value: false }],
			},
			headers: headersA,
		});
		resetCounters();
		await expect(
			auth.api.createSCIMUser({
				body: {
					schemas: [USER_SCHEMA],
					userName: "ada@example.com",
					externalId: "ext-grace",
				},
				headers: headersA,
			}),
		).rejects.toMatchObject({
			statusCode: 409,
			body: expect.objectContaining({ scimType: "uniqueness" }),
		});
		expect(transactions).toBe(0);
		expect(subjectIncrements).toBe(0);
	});

	it("aborts replaceSCIMUser with 404 when the SCIM User is deleted before subject lock acquisition", async () => {
		const data = createData();
		let deleteBeforeLock = false;
		let userUpdateCalls = 0;
		const database = (options: BetterAuthOptions): DBAdapter => {
			const adapter = memoryAdapter(data)(options);
			return {
				...adapter,
				transaction: async <Result>(
					callback: (transaction: DBTransactionAdapter) => Promise<Result>,
				) =>
					adapter.transaction(async (transaction) => {
						let subjectLocked = false;
						const incrementOne: DBTransactionAdapter["incrementOne"] = async <
							Row,
						>(
							input: IncrementOneInput,
						) => {
							const result = await transaction.incrementOne<Row>(input);
							if (input.model === "scimSubject" && deleteBeforeLock && result) {
								subjectLocked = true;
							}
							return result;
						};
						const findOne: DBTransactionAdapter["findOne"] = async <Row>(
							input: FindOneInput,
						) => {
							if (subjectLocked && input.model === "scimUser") return null;
							return transaction.findOne<Row>(input);
						};
						const update: DBTransactionAdapter["update"] = async (input) => {
							if (input.model === "user") userUpdateCalls += 1;
							return transaction.update(input);
						};
						return callback({ ...transaction, incrementOne, findOne, update });
					}),
			};
		};
		const auth = createAuth(database);
		const created = await auth.api.createSCIMUser({
			body: {
				schemas: [USER_SCHEMA],
				userName: "vanishing@example.com",
				displayName: "Original Name",
			},
			headers,
		});
		const originalEmail = data.user[0]?.email;
		const originalName = data.user[0]?.name;
		deleteBeforeLock = true;

		await expect(
			auth.api.replaceSCIMUser({
				params: { userId: created.id },
				body: {
					schemas: [USER_SCHEMA],
					userName: "vanishing@example.com",
					displayName: "Updated Name",
					emails: [
						{ value: "updated@example.com", type: "work", primary: true },
					],
				},
				headers,
			}),
		).rejects.toMatchObject({ statusCode: 404 });

		expect(userUpdateCalls).toBe(0);
		expect(data.user[0]?.email).toBe(originalEmail);
		expect(data.user[0]?.name).toBe(originalName);
	});

	it("does not reject a displayName-only PATCH when a concurrent rename frees and reassigns the old userName", async () => {
		const data = createData();
		let simulateConcurrentRenameAndClaim = false;
		let renameTriggered = false;
		const database = (options: BetterAuthOptions): DBAdapter => {
			const adapter = memoryAdapter(data)(options);
			return {
				...adapter,
				transaction: async <Result>(
					callback: (transaction: DBTransactionAdapter) => Promise<Result>,
				) =>
					adapter.transaction(async (transaction) => {
						const findOne: DBTransactionAdapter["findOne"] = async <Row>(
							input: FindOneInput,
						) => {
							if (
								renameTriggered &&
								input.model === "scimUser" &&
								findWhereValue(input.where, "userNameKey") !== undefined
							) {
								const key = findWhereValue(input.where, "userNameKey");
								const liveMatch = data.scimUser.find(
									(candidate) => candidate.userNameKey === key,
								);
								return (liveMatch ?? null) as Row | null;
							}
							const row = await transaction.findOne<Row>(input);
							if (
								simulateConcurrentRenameAndClaim &&
								!renameTriggered &&
								input.model === "scimSubject"
							) {
								renameTriggered = true;
								const target = data.scimUser[0];
								const subject = data.scimSubject[0];
								if (!target || !subject) {
									throw new Error("Expected initial SCIM User and subject");
								}
								// Simulate another transaction renaming user A and a new user B claiming the old userName.
								const oldKey = target.userNameKey;
								target.userName = "renamed@example.com";
								target.userNameKey = `${oldKey}-renamed`;
								target.updatedAt = new Date(target.updatedAt.getTime() + 1000);
								subject.revision += 1;
								data.scimUser.push({
									...target,
									id: "claiming-scim-user",
									userId: "claiming-user",
									connectionUserKey: "claiming-connection-user",
									userName: "original@example.com",
									userNameKey: oldKey,
									orderKey: `${target.orderKey}-z`,
								});
							}
							return row;
						};
						const incrementOne: DBTransactionAdapter["incrementOne"] = async <
							Row,
						>(
							input: IncrementOneInput,
						) => {
							if (input.model === "scimSubject") {
								const expectedRevision = findWhereValue(
									input.where,
									"revision",
								);
								const liveSubject = data.scimSubject[0];
								if (liveSubject && liveSubject.revision !== expectedRevision) {
									return null;
								}
							}
							return transaction.incrementOne<Row>(input);
						};
						return callback({ ...transaction, findOne, incrementOne });
					}),
			};
		};
		const auth = createAuth(database);
		const created = await auth.api.createSCIMUser({
			body: {
				schemas: [USER_SCHEMA],
				userName: "original@example.com",
				displayName: "Before",
			},
			headers,
		});
		simulateConcurrentRenameAndClaim = true;

		const updated = await auth.api.patchSCIMUser({
			params: { userId: created.id },
			body: {
				schemas: [PATCH_SCHEMA],
				Operations: [{ op: "replace", path: "displayName", value: "After" }],
			},
			headers,
		});

		expect(renameTriggered).toBe(true);
		expect(updated).toMatchObject({
			userName: "renamed@example.com",
			displayName: "After",
		});
	});
});
