import {
	getCurrentAdapter,
	runWithTransaction,
} from "@better-auth/core/context";
import { BetterAuthError } from "@better-auth/core/error";
import type { AuthContext, DBAdapter, DBTransactionAdapter } from "better-auth";
import { createAuthEndpoint } from "better-auth/api";
import * as z from "zod";
import type {
	SCIMAuthorizationSource,
	SCIMIdentitySource,
	SCIMOptions,
	SCIMProjectedRoleGrant,
	SCIMProjectedUserState,
	SCIMProjection,
} from "./configuration";
import { findDecommissionedSCIMConnectionIds } from "./connection-state";
import type { SCIMIdentityCoordinator } from "./identity";
import type {
	SCIMGroup,
	SCIMGroupMember,
	SCIMProjectionGrant,
	SCIMSubject,
	SCIMUser,
} from "./persistence";
import { chunkSCIMIds, SCIM_UNBOUNDED_ROW_LIMIT } from "./persistence";
import { createScopedKey } from "./resource-key";
import { runSCIMApplicationCallback } from "./scim-error";
import { assertNativeSCIMTransactions } from "./transaction";

export type SCIMProjectionCoordinator = ReturnType<
	typeof createSCIMProjectionCoordinator
>;

const SCIM_PROJECTION_BATCH_SIZE = 50;
const SCIM_PROJECTION_SUBJECT_CONFLICT = Symbol(
	"scim-projection-subject-conflict",
);

type SCIMProjectionSubjectConflict = BetterAuthError & {
	[SCIM_PROJECTION_SUBJECT_CONFLICT]: true;
};

const reconcileProjectionBodySchema = z.object({
	provisioningDomainId: z.string().trim().min(1).max(255),
});

function normalizeMappedRoles(roles?: readonly string[]): string[] {
	if (!roles) return [];
	const normalizedRoles = new Set<string>();
	for (const candidate of roles) {
		const role = candidate.trim();
		if (!role) continue;
		normalizedRoles.add(role);
	}
	return [...normalizedRoles];
}

function concurrentProjectionSubjectMutation(): never {
	const error = new BetterAuthError(
		"The SCIM projection subject changed concurrently; retry the request.",
	) as SCIMProjectionSubjectConflict;
	error[SCIM_PROJECTION_SUBJECT_CONFLICT] = true;
	throw error;
}

/** Whether a complete-state projection must be retried in a fresh transaction. */
export function isSCIMProjectionSubjectConflict(
	error: unknown,
): error is SCIMProjectionSubjectConflict {
	return (
		error instanceof BetterAuthError &&
		SCIM_PROJECTION_SUBJECT_CONFLICT in error
	);
}

async function findSCIMGroupMemberships(
	database: DBTransactionAdapter,
	scimUserIds: readonly string[],
): Promise<SCIMGroupMember[]> {
	const memberships: SCIMGroupMember[] = [];
	for (const chunk of chunkSCIMIds(scimUserIds)) {
		memberships.push(
			...(await database.findMany<SCIMGroupMember>({
				model: "scimGroupMember",
				where: [{ field: "scimUserId", value: chunk, operator: "in" }],
				limit: SCIM_UNBOUNDED_ROW_LIMIT,
			})),
		);
	}
	return memberships;
}

async function findSCIMGroups(
	database: DBTransactionAdapter,
	groupIds: readonly string[],
): Promise<SCIMGroup[]> {
	const groups: SCIMGroup[] = [];
	for (const chunk of chunkSCIMIds(groupIds)) {
		groups.push(
			...(await database.findMany<SCIMGroup>({
				model: "scimGroup",
				where: [{ field: "id", value: chunk, operator: "in" }],
				limit: chunk.length,
			})),
		);
	}
	return groups;
}

async function acquireProjectionSubjectLocks(
	database: DBTransactionAdapter,
	provisioningDomainId: string,
	scimUserIds: readonly string[],
): Promise<void> {
	const affectedUserIds = new Set<string>();
	for (
		let offset = 0;
		offset < scimUserIds.length;
		offset += SCIM_PROJECTION_BATCH_SIZE
	) {
		const batchSCIMUserIds = scimUserIds.slice(
			offset,
			offset + SCIM_PROJECTION_BATCH_SIZE,
		);
		const scimUsers = await database.findMany<Pick<SCIMUser, "userId">>({
			model: "scimUser",
			where: [
				{ field: "id", value: batchSCIMUserIds, operator: "in" },
				{ field: "provisioningDomainId", value: provisioningDomainId },
			],
			limit: batchSCIMUserIds.length,
		});
		for (const scimUser of scimUsers) affectedUserIds.add(scimUser.userId);
	}
	const userIds = [...affectedUserIds].sort();
	if (userIds.length === 0) return;

	const subjectByUserId = new Map<string, SCIMSubject>();
	for (
		let offset = 0;
		offset < userIds.length;
		offset += SCIM_PROJECTION_BATCH_SIZE
	) {
		const batchUserIds = userIds.slice(
			offset,
			offset + SCIM_PROJECTION_BATCH_SIZE,
		);
		const subjects = await database.findMany<SCIMSubject>({
			model: "scimSubject",
			where: [{ field: "userId", value: batchUserIds, operator: "in" }],
			limit: batchUserIds.length,
		});
		for (const subject of subjects) {
			subjectByUserId.set(subject.userId, subject);
		}
	}
	if (subjectByUserId.size !== userIds.length) {
		throw new BetterAuthError(
			"A SCIM User selected for projection has no subject aggregate.",
		);
	}

	const updatedAt = new Date();
	for (const userId of userIds) {
		const subject = subjectByUserId.get(userId);
		if (!subject) {
			throw new BetterAuthError(
				"A SCIM User selected for projection has no subject aggregate.",
			);
		}
		const acquired = await database.incrementOne<SCIMSubject>({
			model: "scimSubject",
			where: [
				{ field: "id", value: subject.id },
				{ field: "revision", value: subject.revision },
			],
			increment: { revision: 1 },
			set: { updatedAt },
		});
		if (!acquired) concurrentProjectionSubjectMutation();
	}
}

function createProjectionGrantKey(input: {
	connectionId: string;
	scimUserId: string;
	sourceKind: SCIMAuthorizationSource["type"];
	sourceId: string;
	role: string;
}) {
	return createScopedKey([
		"scim-projection-grant",
		input.connectionId,
		input.scimUserId,
		input.sourceKind,
		input.sourceId,
		input.role,
	]);
}

async function buildDesiredGrants(
	options: SCIMOptions,
	database: DBTransactionAdapter,
	input: {
		provisioningDomainId: string;
		userId: string;
		activeSCIMUsers: SCIMUser[];
		memberships?: readonly SCIMGroupMember[];
		groupById?: ReadonlyMap<string, SCIMGroup>;
	},
) {
	const roleProjection = options.projection?.roles;
	if (!roleProjection || input.activeSCIMUsers.length === 0) return [];

	const scimUserById = new Map(
		input.activeSCIMUsers.map((scimUser) => [scimUser.id, scimUser]),
	);
	const memberships =
		input.memberships ??
		(await findSCIMGroupMemberships(
			database,
			input.activeSCIMUsers.map((scimUser) => scimUser.id),
		));
	if (memberships.length === 0) return [];

	const groupIds = [
		...new Set(memberships.map((membership) => membership.groupId)),
	];
	const groupById =
		input.groupById ??
		new Map(
			(await findSCIMGroups(database, groupIds)).map((group) => [
				group.id,
				group,
			]),
		);
	const desiredGrants = new Map<
		string,
		Omit<SCIMProjectionGrant, "createdAt" | "id" | "updatedAt"> & {
			source: SCIMAuthorizationSource;
		}
	>();
	const roleExistenceByKey = new Map<string, boolean>();

	for (const membership of memberships) {
		const scimUser = scimUserById.get(membership.scimUserId);
		const group = groupById.get(membership.groupId);
		if (
			!scimUser ||
			!group ||
			group.connectionId !== scimUser.connectionId ||
			group.provisioningDomainId !== input.provisioningDomainId
		) {
			continue;
		}
		const source = {
			type: "group",
			id: group.id,
			...(group.externalId ? { externalId: group.externalId } : {}),
			displayName: group.displayName,
		} as const satisfies SCIMAuthorizationSource;
		const mappedRoles = await runSCIMApplicationCallback(
			async () =>
				normalizeMappedRoles(
					await roleProjection.map(
						{
							connectionId: scimUser.connectionId,
							provisioningDomainId: input.provisioningDomainId,
							scimUserId: scimUser.id,
							userId: input.userId,
							source,
						},
						{ database },
					),
				),
			"SCIM role mapping failed",
		);
		for (const role of mappedRoles) {
			const roleExistenceKey = createScopedKey([
				"scim-role-existence",
				scimUser.connectionId,
				input.provisioningDomainId,
				role,
			]);
			let exists = roleExistenceByKey.get(roleExistenceKey);
			if (exists === undefined) {
				exists = await runSCIMApplicationCallback(
					() =>
						roleProjection.exists(
							{
								connectionId: scimUser.connectionId,
								provisioningDomainId: input.provisioningDomainId,
								role,
							},
							{ database },
						),
					"SCIM role validation failed",
				);
				roleExistenceByKey.set(roleExistenceKey, exists);
			}
			if (!exists) continue;
			const grantKey = createProjectionGrantKey({
				connectionId: scimUser.connectionId,
				scimUserId: scimUser.id,
				sourceKind: source.type,
				sourceId: source.id,
				role,
			});
			desiredGrants.set(grantKey, {
				connectionId: scimUser.connectionId,
				provisioningDomainId: input.provisioningDomainId,
				scimUserId: scimUser.id,
				userId: input.userId,
				sourceKind: source.type,
				sourceId: source.id,
				sourceValue: source.externalId ?? source.displayName,
				source,
				role,
				grantKey,
			});
		}
	}

	return [...desiredGrants.values()];
}

async function reconcileProjectionUserState(
	options: SCIMOptions,
	database: DBTransactionAdapter,
	input: {
		provisioningDomainId: string;
		userId: string;
		sourcesSCIMUsers: SCIMUser[];
		memberships?: readonly SCIMGroupMember[];
		groupById?: ReadonlyMap<string, SCIMGroup>;
		existingGrants?: readonly SCIMProjectionGrant[];
	},
): Promise<SCIMProjectedUserState | undefined> {
	const projection = options.projection;
	const activeSCIMUsers = input.sourcesSCIMUsers.filter(
		(scimUser) => scimUser.active,
	);
	const desiredGrants = await buildDesiredGrants(options, database, {
		provisioningDomainId: input.provisioningDomainId,
		userId: input.userId,
		activeSCIMUsers,
		memberships: input.memberships,
		groupById: input.groupById,
	});
	const existingGrants =
		input.existingGrants ??
		(await database.findMany<SCIMProjectionGrant>({
			model: "scimProjectionGrant",
			where: [
				{
					field: "provisioningDomainId",
					value: input.provisioningDomainId,
				},
				{ field: "userId", value: input.userId },
			],
			limit: SCIM_UNBOUNDED_ROW_LIMIT,
		}));
	const desiredGrantByKey = new Map(
		desiredGrants.map((grant) => [grant.grantKey, grant]),
	);
	const existingGrantByKey = new Map(
		existingGrants.map((grant) => [grant.grantKey, grant]),
	);
	const removedGrantKeys = existingGrants
		.filter((grant) => !desiredGrantByKey.has(grant.grantKey))
		.map((grant) => grant.grantKey);
	for (const chunk of chunkSCIMIds(removedGrantKeys)) {
		await database.deleteMany({
			model: "scimProjectionGrant",
			where: [
				{
					field: "provisioningDomainId",
					value: input.provisioningDomainId,
				},
				{ field: "userId", value: input.userId },
				{
					field: "grantKey",
					value: chunk,
					operator: "in",
				},
			],
		});
	}

	const now = new Date();
	for (const desiredGrant of desiredGrants) {
		if (existingGrantByKey.has(desiredGrant.grantKey)) continue;
		const { source: _source, ...grantRecord } = desiredGrant;
		await database.create<Omit<SCIMProjectionGrant, "id">, SCIMProjectionGrant>(
			{
				model: "scimProjectionGrant",
				data: {
					...grantRecord,
					createdAt: now,
					updatedAt: now,
				},
			},
		);
	}
	if (!projection) return;

	const grants: SCIMProjectedRoleGrant[] = [...desiredGrants]
		.sort((left, right) => left.grantKey.localeCompare(right.grantKey))
		.map((grant) => ({
			source: grant.source,
			role: grant.role,
		}));
	const sources: SCIMIdentitySource[] = input.sourcesSCIMUsers
		.map((scimUser) => ({
			id: scimUser.id,
			connectionId: scimUser.connectionId,
			provisioningDomainId: scimUser.provisioningDomainId,
			active: scimUser.active,
		}))
		.sort((left, right) => left.id.localeCompare(right.id));
	return {
		provisioningDomainId: input.provisioningDomainId,
		userId: input.userId,
		active: activeSCIMUsers.length > 0,
		sources,
		grants,
	};
}

async function applyProjectionReconcile(
	projection: SCIMProjection,
	states: readonly SCIMProjectedUserState[],
	database: DBTransactionAdapter,
): Promise<void> {
	requireProjectionReconcile(projection);
	if (states.length === 0) return;
	const reconcileUserBatch = projection.reconcileUserBatch?.bind(projection);
	if (reconcileUserBatch) {
		await runSCIMApplicationCallback(
			() => reconcileUserBatch(states, { database }),
			"SCIM projection reconciliation failed",
		);
		return;
	}
	const reconcileUser = projection.reconcileUser?.bind(projection);
	if (!reconcileUser) return;
	for (const state of states) {
		await runSCIMApplicationCallback(
			() => reconcileUser(state, { database }),
			"SCIM projection reconciliation failed",
		);
	}
}

async function reconcileSCIMUserBatch(
	options: SCIMOptions,
	input: {
		database: DBTransactionAdapter;
		auth: AuthContext;
		provisioningDomainId: string;
		scimUserIds: readonly string[];
	},
): Promise<void> {
	if (input.scimUserIds.length === 0) return;
	const requestedSCIMUsers = await input.database.findMany<SCIMUser>({
		model: "scimUser",
		where: [
			{ field: "id", value: [...input.scimUserIds], operator: "in" },
			{
				field: "provisioningDomainId",
				value: input.provisioningDomainId,
			},
		],
		limit: input.scimUserIds.length,
	});
	const requestedSCIMUserById = new Map(
		requestedSCIMUsers.map((scimUser) => [scimUser.id, scimUser]),
	);
	const userIds: string[] = [];
	const seenUserIds = new Set<string>();
	for (const scimUserId of input.scimUserIds) {
		const userId = requestedSCIMUserById.get(scimUserId)?.userId;
		if (!userId || seenUserIds.has(userId)) continue;
		seenUserIds.add(userId);
		userIds.push(userId);
	}
	if (userIds.length === 0) return;

	const provisioningDomainSCIMUsers = await input.database.findMany<SCIMUser>({
		model: "scimUser",
		where: [
			{ field: "userId", value: userIds, operator: "in" },
			{
				field: "provisioningDomainId",
				value: input.provisioningDomainId,
			},
		],
		limit: SCIM_UNBOUNDED_ROW_LIMIT,
	});
	const connectionIds = [
		...new Set(
			provisioningDomainSCIMUsers.map((scimUser) => scimUser.connectionId),
		),
	];
	const decommissionedConnectionIds = await findDecommissionedSCIMConnectionIds(
		input.database,
		connectionIds,
	);
	const sourcesSCIMUsers = provisioningDomainSCIMUsers.filter(
		(scimUser) => !decommissionedConnectionIds.has(scimUser.connectionId),
	);
	const activeSCIMUserIds = sourcesSCIMUsers
		.filter((scimUser) => scimUser.active)
		.map((scimUser) => scimUser.id);
	const memberships =
		options.projection?.roles && activeSCIMUserIds.length > 0
			? await findSCIMGroupMemberships(input.database, activeSCIMUserIds)
			: [];
	const groupIds = [
		...new Set(memberships.map((membership) => membership.groupId)),
	];
	const groups = await findSCIMGroups(input.database, groupIds);
	const existingGrants = await input.database.findMany<SCIMProjectionGrant>({
		model: "scimProjectionGrant",
		where: [
			{
				field: "provisioningDomainId",
				value: input.provisioningDomainId,
			},
			{ field: "userId", value: userIds, operator: "in" },
		],
		limit: SCIM_UNBOUNDED_ROW_LIMIT,
	});

	const scimUsersByUserId = new Map<string, SCIMUser[]>();
	for (const scimUser of provisioningDomainSCIMUsers) {
		const userSCIMUsers = scimUsersByUserId.get(scimUser.userId) ?? [];
		userSCIMUsers.push(scimUser);
		scimUsersByUserId.set(scimUser.userId, userSCIMUsers);
	}
	const membershipsBySCIMUserId = new Map<string, SCIMGroupMember[]>();
	for (const membership of memberships) {
		const userMemberships =
			membershipsBySCIMUserId.get(membership.scimUserId) ?? [];
		userMemberships.push(membership);
		membershipsBySCIMUserId.set(membership.scimUserId, userMemberships);
	}
	const existingGrantsByUserId = new Map<string, SCIMProjectionGrant[]>();
	for (const grant of existingGrants) {
		const userGrants = existingGrantsByUserId.get(grant.userId) ?? [];
		userGrants.push(grant);
		existingGrantsByUserId.set(grant.userId, userGrants);
	}
	const groupById = new Map(groups.map((group) => [group.id, group]));

	const states: SCIMProjectedUserState[] = [];
	for (const userId of userIds) {
		const userSCIMUsers = scimUsersByUserId.get(userId) ?? [];
		const userSources = userSCIMUsers.filter(
			(scimUser) => !decommissionedConnectionIds.has(scimUser.connectionId),
		);
		const userMemberships = userSources
			.filter((scimUser) => scimUser.active)
			.flatMap((scimUser) => membershipsBySCIMUserId.get(scimUser.id) ?? []);
		const state = await reconcileProjectionUserState(options, input.database, {
			provisioningDomainId: input.provisioningDomainId,
			userId,
			sourcesSCIMUsers: userSources,
			memberships: userMemberships,
			groupById,
			existingGrants: existingGrantsByUserId.get(userId) ?? [],
		});
		if (state) states.push(state);
	}
	if (options.projection) {
		await applyProjectionReconcile(options.projection, states, input.database);
	}
}

/** Creates the transaction-bound projection orchestrator for one plugin. */
export function createSCIMProjectionCoordinator(options: SCIMOptions) {
	return {
		async acquireUserLocks(input: {
			database: DBTransactionAdapter;
			provisioningDomainId: string;
			scimUserIds: readonly string[];
		}) {
			const scimUserIds = [...new Set(input.scimUserIds)];
			if (scimUserIds.length === 0) return;
			await acquireProjectionSubjectLocks(
				input.database,
				input.provisioningDomainId,
				scimUserIds,
			);
		},
		async reconcileUser(input: {
			database: DBTransactionAdapter;
			auth: AuthContext;
			provisioningDomainId?: string;
			scimUserId: string;
			userId?: string;
		}) {
			if (options.projection) requireProjectionReconcile(options.projection);
			const subject = input.userId
				? {
						id: input.scimUserId,
						userId: input.userId,
						provisioningDomainId: input.provisioningDomainId,
					}
				: await input.database.findOne<
						Pick<SCIMUser, "id" | "provisioningDomainId" | "userId">
					>({
						model: "scimUser",
						where: [{ field: "id", value: input.scimUserId }],
					});
			if (!subject) return;

			const provisioningDomainId = subject.provisioningDomainId;
			if (!provisioningDomainId) return;
			const scimUsers = await input.database.findMany<SCIMUser>({
				model: "scimUser",
				where: [
					{ field: "userId", value: subject.userId },
					{ field: "provisioningDomainId", value: provisioningDomainId },
				],
				limit: SCIM_UNBOUNDED_ROW_LIMIT,
			});
			const connectionIds = [
				...new Set(scimUsers.map((scimUser) => scimUser.connectionId)),
			];
			const decommissionedConnectionIds =
				await findDecommissionedSCIMConnectionIds(
					input.database,
					connectionIds,
				);
			const sourcesSCIMUsers = scimUsers.filter(
				(scimUser) => !decommissionedConnectionIds.has(scimUser.connectionId),
			);
			const state = await reconcileProjectionUserState(
				options,
				input.database,
				{
					provisioningDomainId,
					userId: subject.userId,
					sourcesSCIMUsers,
				},
			);
			if (state && options.projection) {
				await applyProjectionReconcile(
					options.projection,
					[state],
					input.database,
				);
			}
		},
		async reconcileUsers(input: {
			database: DBTransactionAdapter;
			auth: AuthContext;
			provisioningDomainId: string;
			scimUserIds: readonly string[];
			subjectLocksAcquired?: boolean;
		}) {
			if (options.projection) requireProjectionReconcile(options.projection);
			const scimUserIds = [...new Set(input.scimUserIds)];
			if (scimUserIds.length === 0) return;
			if (!input.subjectLocksAcquired) {
				await acquireProjectionSubjectLocks(
					input.database,
					input.provisioningDomainId,
					scimUserIds,
				);
			}
			for (
				let offset = 0;
				offset < scimUserIds.length;
				offset += SCIM_PROJECTION_BATCH_SIZE
			) {
				await reconcileSCIMUserBatch(options, {
					...input,
					scimUserIds: scimUserIds.slice(
						offset,
						offset + SCIM_PROJECTION_BATCH_SIZE,
					),
				});
			}
		},
	};
}

function hasProjectionReconcile(
	projection: SCIMProjection | undefined,
): boolean {
	return Boolean(projection?.reconcileUser || projection?.reconcileUserBatch);
}

function requireProjectionReconcile(
	projection: SCIMProjection | undefined,
): void {
	if (hasProjectionReconcile(projection)) return;
	throw new BetterAuthError(
		"SCIM projection reconciliation requires projection.reconcileUser or projection.reconcileUserBatch to be configured.",
	);
}

function requireConfiguredProjection(options: SCIMOptions): void {
	requireProjectionReconcile(options.projection);
}

export type SCIMProjectionDomainBatch = {
	scimUserIds: string[];
	userIds: string[];
	cursorUserId: string;
	hasMore: boolean;
};

export async function findSCIMProjectionDomainBatch(input: {
	database: Pick<DBAdapter, "findMany">;
	provisioningDomainId: string;
	cursorUserId?: string | null;
}): Promise<SCIMProjectionDomainBatch | null> {
	const candidates = await input.database.findMany<
		Pick<SCIMUser, "id" | "userId">
	>({
		model: "scimUser",
		where: [
			{
				field: "provisioningDomainId",
				value: input.provisioningDomainId,
			},
			...(input.cursorUserId
				? [
						{
							field: "userId",
							value: input.cursorUserId,
							operator: "gt" as const,
						},
					]
				: []),
		],
		limit: SCIM_PROJECTION_BATCH_SIZE + 1,
		sortBy: { field: "userId", direction: "asc" },
	});
	if (candidates.length === 0) return null;

	const rows = candidates.slice(0, SCIM_PROJECTION_BATCH_SIZE);
	const subjectByUserId = new Map(
		rows.map((scimUser) => [scimUser.userId, scimUser]),
	);
	const cursorUserId = rows.at(-1)?.userId;
	if (!cursorUserId) return null;

	return {
		scimUserIds: [...subjectByUserId.values()].map((subject) => subject.id),
		userIds: [...subjectByUserId.keys()],
		cursorUserId,
		hasMore: candidates.length > SCIM_PROJECTION_BATCH_SIZE,
	};
}

export async function reconcileSCIMProjectionDomainBatch(input: {
	database: DBTransactionAdapter;
	auth: AuthContext;
	projection: SCIMProjectionCoordinator;
	identity?: SCIMIdentityCoordinator;
	provisioningDomainId: string;
	batch: SCIMProjectionDomainBatch;
	subjectLocksAcquired?: boolean;
}): Promise<void> {
	await input.projection.reconcileUsers({
		database: input.database,
		auth: input.auth,
		provisioningDomainId: input.provisioningDomainId,
		scimUserIds: input.batch.scimUserIds,
		subjectLocksAcquired: input.subjectLocksAcquired,
	});
	if (!input.identity) return;

	const subjects = await input.database.findMany<SCIMSubject>({
		model: "scimSubject",
		where: [
			{
				field: "userId",
				value: input.batch.userIds,
				operator: "in",
			},
		],
		limit: input.batch.userIds.length,
	});
	const aggregateByUserId = new Map(
		subjects.map((subject) => [subject.userId, subject]),
	);
	const orderedSubjects: SCIMSubject[] = [];
	for (const userId of input.batch.userIds) {
		const subject = aggregateByUserId.get(userId);
		if (subject) orderedSubjects.push(subject);
	}
	await input.identity.reconcileUsers({
		database: input.database,
		auth: input.auth,
		subjects: orderedSubjects,
	});
}

async function reconcileProjectionDomain(input: {
	database: DBAdapter;
	auth: AuthContext;
	projection: SCIMProjectionCoordinator;
	identity?: SCIMIdentityCoordinator;
	provisioningDomainId: string;
}) {
	let cursor: string | undefined;
	let reconciledUsers = 0;
	let batches = 0;

	while (true) {
		const batch = await findSCIMProjectionDomainBatch({
			database: input.database,
			provisioningDomainId: input.provisioningDomainId,
			cursorUserId: cursor,
		});
		if (!batch) break;
		await runWithTransaction(input.database, async () => {
			const trx = await getCurrentAdapter(input.database);
			await reconcileSCIMProjectionDomainBatch({
				database: trx,
				auth: input.auth,
				provisioningDomainId: input.provisioningDomainId,
				projection: input.projection,
				identity: input.identity,
				batch,
			});
		});

		batches++;
		reconciledUsers += batch.userIds.length;
		cursor = batch.cursorUserId;
		if (!batch.hasMore) break;
	}

	return {
		provisioningDomainId: input.provisioningDomainId,
		reconciledUsers,
		batches,
	};
}

/** Creates the trusted server API for replaying one provisioning domain. */
export function createReconcileSCIMProjectionEndpoint(
	options: SCIMOptions,
	projection: SCIMProjectionCoordinator,
) {
	return createAuthEndpoint.serverOnly(
		{
			method: "POST",
			body: reconcileProjectionBodySchema,
		},
		async (ctx) => {
			assertNativeSCIMTransactions(ctx.context.adapter);
			requireConfiguredProjection(options);
			const result = await reconcileProjectionDomain({
				database: ctx.context.adapter,
				auth: ctx.context,
				projection,
				provisioningDomainId: ctx.body.provisioningDomainId,
			});
			return ctx.json(result);
		},
	);
}
