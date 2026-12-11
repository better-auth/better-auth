import type { AuthContext, GenericEndpointContext } from "@better-auth/core";
import {
	getCurrentAdapter,
	queueAfterTransactionHook,
	runWithTransaction,
} from "@better-auth/core/context";
import type {
	DBAdapter,
	DBTransactionAdapter,
	Where,
	WhereOperator,
} from "@better-auth/core/db/adapter";
import {
	chunkArray,
	findAllPages,
	isUniqueViolation,
} from "@better-auth/core/db/internal";
import { APIError, BetterAuthError } from "@better-auth/core/error";
import { filterOutputFields } from "@better-auth/core/utils/db";
import { base64Url } from "@better-auth/utils/base64";
import { createHash } from "@better-auth/utils/hash";
import { getSessionSource } from "../../api/state/session-source";
import { parseJSON } from "../../client/parser";
import { hasServerSessionStore } from "../../context/store-capabilities";
import { getSignedCookie, setCookieCache } from "../../cookies";
import type { InferAdditionalFieldsFromPluginOptions } from "../../db";
import type { Session, User } from "../../types";
import { getDate } from "../../utils/date";
import { ORGANIZATION_ERROR_CODES } from "./error-codes";
import type {
	InferInvitation,
	InferMember,
	InferOrganization,
	InferTeam,
	InvitationInput,
	Member,
	MemberInput,
	OrganizationInput,
	Team,
	TeamInput,
	TeamMember,
} from "./schema";
import type { OrganizationOptions } from "./types";

type StoredTeamMember = TeamMember & {
	membershipKey?: string;
};

async function computeTeamMembershipKey(data: {
	teamId: string;
	userId: string;
}) {
	const digest = await createHash("SHA-256").digest(
		new TextEncoder().encode(JSON.stringify([data.teamId, data.userId])),
	);
	return base64Url.encode(new Uint8Array(digest), { padding: false });
}

async function findTeamMemberByKeyOrPair(
	adapter: DBTransactionAdapter,
	data: {
		teamId: string;
		userId: string;
		membershipKey: string;
	},
) {
	const memberByKey = await adapter.findOne<StoredTeamMember>({
		model: "teamMember",
		where: [{ field: "membershipKey", value: data.membershipKey }],
	});
	if (memberByKey) return memberByKey;

	return adapter.findOne<StoredTeamMember>({
		model: "teamMember",
		where: [
			{ field: "teamId", value: data.teamId },
			{ field: "userId", value: data.userId },
		],
	});
}

async function syncTeamMemberCount(
	adapter: DBTransactionAdapter,
	teamId: string,
) {
	const memberCount = await adapter.count({
		model: "teamMember",
		where: [{ field: "teamId", value: teamId }],
	});
	await adapter.incrementOne<Team>({
		model: "team",
		where: [
			{ field: "id", value: teamId },
			{ field: "memberCount", operator: "lt", value: memberCount },
		],
		increment: {},
		set: { memberCount },
	});
}

async function reserveTeamSeat(
	adapter: DBTransactionAdapter,
	data: {
		teamId: string;
		maximumMembersPerTeam: number;
	},
) {
	const team = await adapter.incrementOne<Team>({
		model: "team",
		where: [
			{ field: "id", value: data.teamId },
			{
				field: "memberCount",
				operator: "lt",
				value: data.maximumMembersPerTeam,
			},
		],
		increment: { memberCount: 1 },
	});
	return Boolean(team);
}

async function incrementTeamMemberCount(
	adapter: DBTransactionAdapter,
	teamId: string,
) {
	await adapter.incrementOne<Team>({
		model: "team",
		where: [{ field: "id", value: teamId }],
		increment: { memberCount: 1 },
	});
}

async function releaseTeamSeats(
	adapter: DBTransactionAdapter,
	teamId: string,
	count: number,
) {
	if (count <= 0) return;
	await adapter.incrementOne<Team>({
		model: "team",
		where: [
			{ field: "id", value: teamId },
			{ field: "memberCount", operator: "gte", value: count },
		],
		increment: { memberCount: -count },
	});
}

async function createTeamMemberWithKey(
	adapter: DBTransactionAdapter,
	data: {
		teamId: string;
		userId: string;
		membershipKey: string;
	},
) {
	try {
		const member = await adapter.create<
			Omit<TeamMember, "id"> & { membershipKey: string },
			StoredTeamMember
		>({
			model: "teamMember",
			data: {
				teamId: data.teamId,
				userId: data.userId,
				membershipKey: data.membershipKey,
				createdAt: new Date(),
			},
		});
		return { status: "created" as const, member };
	} catch (error) {
		const existing = await findTeamMemberByKeyOrPair(adapter, data);
		if (existing) {
			return { status: "existing" as const, member: existing };
		}
		throw error;
	}
}

/**
 * Chunk size for `id IN (...)` deletes combined with 2+ scalar predicates so
 * total bound SQL parameters stay strictly within Cloudflare D1's 100-param cap.
 */
const ID_DELETE_CHUNK_SIZE = 90;

/**
 * Returns `true` if another row (with a different `id`) already exists for the
 * given logical key. Fetching 2 rows is sufficient because one row may be the
 * caller's own.
 */
export async function hasOtherRow(
	adapter: Pick<DBAdapter, "findMany">,
	query: {
		model: string;
		where: Where[];
		id: string;
	},
): Promise<boolean> {
	const rows = await adapter.findMany<{ id: string }>({
		model: query.model,
		where: query.where,
		limit: 2,
	});
	return rows.some((row) => String(row.id) !== String(query.id));
}

/**
 * Checks whether a conflicting row exists after a database unique-constraint
 * violation. Never falls back to `baseAdapter` while inside an active
 * transaction (`adapter !== baseAdapter`), which would deadlock a
 * single-connection pool.
 */
export async function hasConflictingRowAfterUniqueViolation(
	adapter: Pick<DBAdapter, "findMany">,
	query: {
		model: string;
		where: Where[];
		excludeId?: string;
	},
): Promise<boolean> {
	try {
		const rows = await adapter.findMany<{ id: string }>({
			model: query.model,
			where: query.where,
			limit: query.excludeId ? 2 : 1,
		});
		return query.excludeId
			? rows.some((row) => String(row.id) !== String(query.excludeId))
			: rows.length > 0;
	} catch {
		return false;
	}
}

export async function deleteRowsByIds(
	adapter: Pick<DBAdapter, "deleteMany">,
	model: string,
	ids: readonly string[],
	extraWhere: readonly Where[] = [],
): Promise<number> {
	const seen = new Set<string>();
	const uniqueIds: string[] = [];
	for (const id of ids) {
		const key = String(id);
		if (seen.has(key)) continue;
		seen.add(key);
		uniqueIds.push(id);
	}
	if (uniqueIds.length === 0) {
		return 0;
	}
	let totalDeleted = 0;
	for (let i = 0; i < uniqueIds.length; i += ID_DELETE_CHUNK_SIZE) {
		const chunk = uniqueIds.slice(i, i + ID_DELETE_CHUNK_SIZE);
		totalDeleted += await adapter.deleteMany({
			model,
			where: [
				...extraWhere,
				{
					field: "id",
					operator: "in",
					value: chunk,
				},
			],
		});
	}
	return totalDeleted;
}

export async function deleteMemberById(
	adapter: Pick<DBAdapter, "deleteMany">,
	data: {
		memberId: string;
		organizationId: string;
		userId: string;
	},
): Promise<number> {
	return adapter.deleteMany({
		model: "member",
		where: [
			{ field: "id", value: data.memberId },
			{ field: "organizationId", value: data.organizationId },
			{ field: "userId", value: data.userId },
		],
	});
}

export async function admitTeamMember(
	baseAdapter: DBAdapter,
	data: {
		teamId: string;
		userId: string;
		maximumMembersPerTeam?: number | undefined;
	},
): Promise<
	| { status: "added"; member: TeamMember; created: boolean }
	| { status: "limitReached" }
> {
	return runWithTransaction(baseAdapter, async () => {
		const adapter = await getCurrentAdapter(baseAdapter);
		const membershipKey = await computeTeamMembershipKey(data);
		const existing = await findTeamMemberByKeyOrPair(adapter, {
			teamId: data.teamId,
			userId: data.userId,
			membershipKey,
		});
		if (existing) {
			return {
				status: "added",
				member: stripTeamMembershipKey(existing),
				created: false,
			};
		}
		await syncTeamMemberCount(adapter, data.teamId);
		if (typeof data.maximumMembersPerTeam !== "undefined") {
			const reserved = await reserveTeamSeat(adapter, {
				teamId: data.teamId,
				maximumMembersPerTeam: data.maximumMembersPerTeam,
			});
			if (!reserved) {
				return { status: "limitReached" };
			}
			let result: Awaited<ReturnType<typeof createTeamMemberWithKey>>;
			try {
				result = await createTeamMemberWithKey(adapter, {
					teamId: data.teamId,
					userId: data.userId,
					membershipKey,
				});
			} catch (error) {
				await releaseTeamSeats(adapter, data.teamId, 1);
				throw error;
			}
			if (result.status === "existing") {
				await releaseTeamSeats(adapter, data.teamId, 1);
			}
			return {
				status: "added",
				member: stripTeamMembershipKey(result.member),
				created: result.status === "created",
			};
		}
		const result = await createTeamMemberWithKey(adapter, {
			teamId: data.teamId,
			userId: data.userId,
			membershipKey,
		});
		if (result.status === "created") {
			try {
				await incrementTeamMemberCount(adapter, data.teamId);
			} catch (error) {
				try {
					await adapter.deleteMany({
						model: "teamMember",
						where: [
							{ field: "id", value: result.member.id },
							{ field: "teamId", value: data.teamId },
							{ field: "userId", value: data.userId },
						],
					});
				} catch {}
				throw error;
			}
		}
		return {
			status: "added",
			member: stripTeamMembershipKey(result.member),
			created: result.status === "created",
		};
	});
}

export async function removeTeamMemberById(
	adapter: DBTransactionAdapter,
	data: {
		teamMemberId: string;
		teamId: string;
		userId: string;
	},
): Promise<number> {
	const deleted = await adapter.deleteMany({
		model: "teamMember",
		where: [
			{ field: "id", value: data.teamMemberId },
			{ field: "teamId", value: data.teamId },
			{ field: "userId", value: data.userId },
		],
	});
	await releaseTeamSeats(adapter, data.teamId, deleted);
	return deleted;
}

export type TeamMemberSnapshot = {
	teamId: string;
	ids: string[];
};

function parseTimestamp(value: unknown): number | undefined {
	if (value instanceof Date) {
		const time = value.getTime();
		return Number.isFinite(time) ? time : undefined;
	}
	if (typeof value === "string" || typeof value === "number") {
		const time = new Date(value).getTime();
		return Number.isFinite(time) ? time : undefined;
	}
	return undefined;
}

export function matchesCapturedMember(
	row: Pick<Member, "id" | "createdAt">,
	captured: Pick<Member, "id" | "createdAt">,
): boolean {
	if (String(row.id) !== String(captured.id)) {
		return false;
	}
	const rowTime = parseTimestamp(row.createdAt);
	const capturedTime = parseTimestamp(captured.createdAt);
	if (rowTime !== undefined && capturedTime !== undefined) {
		return rowTime === capturedTime;
	}
	return true;
}

export async function captureOrgTeamMembers(
	adapter: Pick<DBAdapter, "findMany">,
	defaultPageSize: number | undefined,
	data: {
		organizationId: string;
		userId: string;
	},
): Promise<TeamMemberSnapshot[]> {
	const teams = await findAllPages<Team>(
		adapter,
		{
			model: "team",
			where: [{ field: "organizationId", value: data.organizationId }],
		},
		{ defaultPageSize },
	);
	if (teams.length === 0) {
		return [];
	}
	const idsByTeam = new Map<string, string[]>();
	for (const teamChunk of chunkArray(teams)) {
		const rows = await findAllPages<StoredTeamMember>(
			adapter,
			{
				model: "teamMember",
				where: [
					{ field: "userId", value: data.userId },
					{
						field: "teamId",
						operator: "in",
						value: teamChunk.map((team) => team.id),
					},
				],
			},
			{ defaultPageSize },
		);
		for (const row of rows) {
			const existing = idsByTeam.get(row.teamId);
			if (existing) {
				existing.push(row.id);
			} else {
				idsByTeam.set(row.teamId, [row.id]);
			}
		}
	}
	return Array.from(idsByTeam, ([teamId, ids]) => ({ teamId, ids }));
}

async function deleteCapturedMembersAndTeams(
	adapter: DBTransactionAdapter,
	options: OrganizationOptions | undefined,
	defaultPageSize: number | undefined,
	data: {
		targetMembers: readonly Pick<Member, "id" | "createdAt">[];
		preHookTeamMembers?: readonly TeamMemberSnapshot[] | undefined;
		organizationId: string;
		userId: string;
	},
): Promise<void> {
	// Capture team rows BEFORE reading live member rows. Because re-admission
	// paths require the old member row to be gone before inserting a new team
	// row, if any captured target member row is still present in `liveMembers`
	// below, `liveTeamSnapshots` cannot contain team rows from a concurrent
	// re-admission.
	const liveTeamSnapshots = options?.teams?.enabled
		? await captureOrgTeamMembers(adapter, defaultPageSize, {
				organizationId: data.organizationId,
				userId: data.userId,
			})
		: [];

	const liveMembers = await findAllPages<Member>(
		adapter,
		{
			model: "member",
			where: [
				{ field: "organizationId", value: data.organizationId },
				{ field: "userId", value: data.userId },
			],
		},
		{ defaultPageSize },
	);

	const survivingTargetMemberIds: string[] = [];
	let hasConcurrentNewMember = false;
	for (const row of liveMembers) {
		if (
			data.targetMembers.some((captured) =>
				matchesCapturedMember(row, captured),
			)
		) {
			survivingTargetMemberIds.push(row.id);
		} else {
			hasConcurrentNewMember = true;
		}
	}

	if (survivingTargetMemberIds.length === 0) {
		return;
	}

	// Delete team rows and release seats BEFORE deleting the member rows so that
	// once the member row disappears and re-admission becomes possible, old team
	// grants are already gone and cannot be reused or retained.
	if (options?.teams?.enabled) {
		const snapshotsToDelete = hasConcurrentNewMember
			? (data.preHookTeamMembers ?? liveTeamSnapshots)
			: liveTeamSnapshots;
		for (const snapshot of snapshotsToDelete) {
			if (snapshot.ids.length === 0) continue;
			const deleted = await deleteRowsByIds(
				adapter,
				"teamMember",
				snapshot.ids,
				[
					{ field: "userId", value: data.userId },
					{ field: "teamId", value: snapshot.teamId },
				],
			);
			await releaseTeamSeats(adapter, snapshot.teamId, deleted);
		}
	}

	await deleteRowsByIds(adapter, "member", survivingTargetMemberIds, [
		{ field: "organizationId", value: data.organizationId },
		{ field: "userId", value: data.userId },
	]);
}

export async function deleteMemberSnapshot(
	context: AuthContext,
	options: OrganizationOptions | undefined,
	data: {
		targetMembers: readonly Pick<Member, "id" | "createdAt">[];
		preHookTeamMembers?: readonly TeamMemberSnapshot[] | undefined;
		organizationId: string;
		userId: string;
	},
): Promise<void> {
	const defaultPageSize =
		context.options.advanced?.database?.defaultFindManyLimit;
	await runWithTransaction(context.adapter, async () => {
		const adapter = await getCurrentAdapter(context.adapter);
		await deleteCapturedMembersAndTeams(
			adapter,
			options,
			defaultPageSize,
			data,
		);
	});
}

function stripTeamMembershipKey(member: StoredTeamMember): TeamMember {
	const { membershipKey: _membershipKey, ...output } = member;
	return output;
}

function stripTeamMembershipKeys(members: StoredTeamMember[]): TeamMember[] {
	return members.map(stripTeamMembershipKey);
}

export const getOrgAdapter = <O extends OrganizationOptions>(
	context: AuthContext,
	options?: O | undefined,
) => {
	const baseAdapter = context.adapter;
	const defaultPageSize =
		context.options.advanced?.database?.defaultFindManyLimit;
	const findAll = <T>(
		adapter: Parameters<typeof findAllPages>[0],
		query: Parameters<typeof findAllPages>[1],
	) =>
		findAllPages<T>(adapter, query, {
			defaultPageSize,
		});
	const orgAdditionalFields = options?.schema?.organization?.additionalFields;
	const memberAdditionalFields = options?.schema?.member?.additionalFields;
	const invitationAdditionalFields =
		options?.schema?.invitation?.additionalFields;
	const teamAdditionalFields = options?.schema?.team?.additionalFields;
	const filterMember = <T extends Record<string, unknown> | null>(
		member: T,
	): T => filterOutputFields(member, memberAdditionalFields);
	const filterInvitation = <T extends Record<string, unknown> | null>(
		invitation: T,
	): T => filterOutputFields(invitation, invitationAdditionalFields);
	const filterTeam = <
		T extends (Record<string, unknown> & { memberCount?: number }) | null,
	>(
		team: T,
	) => {
		if (!team) {
			return team;
		}
		const { memberCount: _memberCount, ...output } = team;
		return filterOutputFields(output, teamAdditionalFields);
	};
	return {
		findOrganizationBySlug: async (
			slug: string,
		): Promise<InferOrganization<O> | null> => {
			const adapter = await getCurrentAdapter(baseAdapter);
			const organization = await adapter.findOne<InferOrganization<O, false>>({
				model: "organization",
				where: [
					{
						field: "slug",
						value: slug,
					},
				],
			});
			return filterOutputFields(
				organization,
				orgAdditionalFields,
			) as InferOrganization<O> | null;
		},
		createOrganization: async (data: {
			organization: OrganizationInput &
				// This represents the additional fields from the plugin options
				Record<string, any>;
		}): Promise<InferOrganization<O>> => {
			const adapter = await getCurrentAdapter(baseAdapter);
			const organization = await adapter.create<
				OrganizationInput,
				InferOrganization<O, false>
			>({
				model: "organization",
				data: {
					...data.organization,
					metadata: data.organization.metadata
						? JSON.stringify(data.organization.metadata)
						: undefined,
				},
				forceAllowId: true,
			});

			const result = {
				...organization,
				metadata:
					organization.metadata && typeof organization.metadata === "string"
						? JSON.parse(organization.metadata)
						: undefined,
			};
			return filterOutputFields(
				result,
				orgAdditionalFields,
			) as InferOrganization<O>;
		},
		findMemberByEmail: async (data: {
			email: string;
			organizationId: string;
		}) => {
			const adapter = await getCurrentAdapter(baseAdapter);
			const user = await adapter.findOne<User>({
				model: "user",
				where: [
					{
						field: "email",
						value: data.email.toLowerCase(),
					},
				],
			});
			if (!user) {
				return null;
			}
			const member = await adapter.findOne<InferMember<O, false>>({
				model: "member",
				where: [
					{
						field: "organizationId",
						value: data.organizationId,
					},
					{
						field: "userId",
						value: user.id,
					},
				],
			});
			if (!member) {
				return null;
			}
			return {
				...filterMember(member),
				user: {
					id: user.id,
					name: user.name,
					email: user.email,
					image: user.image,
				},
			};
		},
		listMembers: async (data: {
			organizationId?: string | undefined;
			limit?: number | undefined;
			offset?: number | undefined;
			sortBy?: string | undefined;
			sortOrder?: ("asc" | "desc") | undefined;
			filter?:
				| {
						field: string;
						operator?: WhereOperator;
						value: any;
				  }
				| undefined;
		}) => {
			const adapter = await getCurrentAdapter(baseAdapter);
			const members = await Promise.all([
				adapter.findMany<InferMember<O, false>>({
					model: "member",
					where: [
						{ field: "organizationId", value: data.organizationId },
						...(data.filter?.field
							? [
									{
										field: data.filter?.field,
										value: data.filter?.value,
										...(data.filter.operator
											? { operator: data.filter.operator }
											: {}),
									},
								]
							: []),
					],
					limit:
						data.limit ||
						(typeof options?.membershipLimit === "number"
							? options.membershipLimit
							: 100) ||
						100,
					offset: data.offset || 0,
					sortBy: data.sortBy
						? { field: data.sortBy, direction: data.sortOrder || "asc" }
						: undefined,
				}),
				adapter.count({
					model: "member",
					where: [
						{ field: "organizationId", value: data.organizationId },
						...(data.filter?.field
							? [
									{
										field: data.filter?.field,
										value: data.filter?.value,
										...(data.filter.operator
											? { operator: data.filter.operator }
											: {}),
									},
								]
							: []),
					],
				}),
			]);
			// An empty `in` list is a syntax error on Postgres and MSSQL.
			if (members[0].length === 0) {
				return {
					members: [],
					total: members[1],
				};
			}
			// Bound each chunk query to its size so low defaultFindManyLimit values
			// cannot truncate a chunk while staying within D1's 100 bound parameters.
			const userMap = new Map<string, User>();
			const userIds = [...new Set(members[0].map((member) => member.userId))];
			for (const userIdChunk of chunkArray(userIds)) {
				const users = await adapter.findMany<User>({
					model: "user",
					where: [
						{
							field: "id",
							value: userIdChunk,
							operator: "in",
						},
					],
					limit: userIdChunk.length,
				});
				for (const user of users) {
					userMap.set(user.id, user);
				}
			}
			return {
				members: members[0].map((member) => {
					const user = userMap.get(member.userId);
					if (!user) {
						throw new BetterAuthError(
							"Unexpected error: User not found for member",
						);
					}
					return {
						...filterMember(member),
						user: {
							id: user.id,
							name: user.name,
							email: user.email,
							image: user.image,
						},
					};
				}),
				total: members[1],
			};
		},
		findMemberByOrgId: async (data: {
			userId: string;
			organizationId: string;
		}) => {
			const adapter = await getCurrentAdapter(baseAdapter);
			const result = await adapter.findOne<
				InferMember<O, false> & { user: User }
			>({
				model: "member",
				where: [
					{
						field: "userId",
						value: data.userId,
					},
					{
						field: "organizationId",
						value: data.organizationId,
					},
				],
				join: {
					user: true,
				},
			});
			if (!result || !result.user) return null;
			const { user, ...member } = result;

			return {
				...filterMember(member),
				user: {
					id: user.id,
					name: user.name,
					email: user.email,
					image: user.image,
				},
			};
		},
		findMemberById: async (memberId: string) => {
			const adapter = await getCurrentAdapter(baseAdapter);
			const result = await adapter.findOne<
				InferMember<O, false> & { user: User }
			>({
				model: "member",
				where: [
					{
						field: "id",
						value: memberId,
					},
				],
				join: {
					user: true,
				},
			});
			if (!result) {
				return null;
			}
			const { user, ...member } = result;

			return {
				...(filterMember(member) as unknown as InferMember<O, false>),
				user: {
					id: user.id,
					name: user.name,
					email: user.email,
					image: user.image,
				},
			};
		},
		createMember: async (
			data: Omit<MemberInput, "id"> &
				// Additional fields from the plugin options
				Record<string, any>,
			constraints?: {
				maxMembers?: number | undefined;
			},
		) => {
			const adapter = await getCurrentAdapter(baseAdapter);
			const inputUserId =
				typeof data.userId === "string" || typeof data.userId === "number"
					? data.userId
					: String(data.userId);
			const inputPairWhere: Where[] = [
				{ field: "organizationId", value: data.organizationId },
				{ field: "userId", value: inputUserId },
			];
			const existing = await adapter.findMany<InferMember<O, false>>({
				model: "member",
				where: inputPairWhere,
				limit: 1,
			});
			if (existing.length > 0) {
				throw APIError.from(
					"BAD_REQUEST",
					ORGANIZATION_ERROR_CODES.USER_IS_ALREADY_A_MEMBER_OF_THIS_ORGANIZATION,
				);
			}
			let member: Member &
				InferAdditionalFieldsFromPluginOptions<"member", O, false>;
			try {
				member = await adapter.create<
					typeof data,
					Member & InferAdditionalFieldsFromPluginOptions<"member", O, false>
				>({
					model: "member",
					data: {
						...data,
						createdAt: data.createdAt ?? new Date(),
					},
				});
			} catch (error) {
				if (
					isUniqueViolation(error) &&
					(await hasConflictingRowAfterUniqueViolation(adapter, {
						model: "member",
						where: inputPairWhere,
					}))
				) {
					throw APIError.from(
						"BAD_REQUEST",
						ORGANIZATION_ERROR_CODES.USER_IS_ALREADY_A_MEMBER_OF_THIS_ORGANIZATION,
					);
				}
				throw error;
			}
			if (!member) {
				return filterMember(member);
			}
			const storedPairWhere: Where[] = [
				{ field: "organizationId", value: member.organizationId },
				{ field: "userId", value: member.userId },
			];
			const maxMembers =
				constraints?.maxMembers !== undefined &&
				Number.isFinite(constraints.maxMembers)
					? Math.max(0, constraints.maxMembers)
					: undefined;
			const reconcile = async (
				targetAdapter: Pick<DBAdapter, "findMany" | "deleteMany" | "count">,
			) => {
				if (
					await hasOtherRow(targetAdapter, {
						model: "member",
						where: storedPairWhere,
						id: member.id,
					})
				) {
					await deleteMemberById(targetAdapter, {
						memberId: member.id,
						organizationId: member.organizationId,
						userId: member.userId,
					});
					throw APIError.from(
						"BAD_REQUEST",
						ORGANIZATION_ERROR_CODES.USER_IS_ALREADY_A_MEMBER_OF_THIS_ORGANIZATION,
					);
				}
				if (maxMembers !== undefined) {
					const count = await targetAdapter.count({
						model: "member",
						where: [{ field: "organizationId", value: member.organizationId }],
					});
					if (count > maxMembers) {
						await deleteMemberById(targetAdapter, {
							memberId: member.id,
							organizationId: member.organizationId,
							userId: member.userId,
						});
						throw APIError.from(
							"FORBIDDEN",
							ORGANIZATION_ERROR_CODES.ORGANIZATION_MEMBERSHIP_LIMIT_REACHED,
						);
					}
				}
			};
			await reconcile(adapter);
			if (adapter !== baseAdapter) {
				await queueAfterTransactionHook(
					async () => {
						await reconcile(baseAdapter);
					},
					{
						onError: (error) => {
							throw error;
						},
					},
				);
			}
			return filterMember(member);
		},
		updateMember: async (memberId: string, role: string) => {
			const adapter = await getCurrentAdapter(baseAdapter);
			const member = await adapter.update<InferMember<O, false>>({
				model: "member",
				where: [
					{
						field: "id",
						value: memberId,
					},
				],
				update: {
					role,
				},
			});
			return filterMember(member);
		},
		deleteMember: async ({
			memberId,
			organizationId,
			userId: _userId,
		}: {
			memberId: string;
			organizationId: string;
			userId?: string;
		}) => {
			return runWithTransaction(baseAdapter, async () => {
				const adapter = await getCurrentAdapter(baseAdapter);
				let userId: string;
				if (!_userId) {
					const member = await adapter.findOne<Member>({
						model: "member",
						where: [
							{ field: "id", value: memberId },
							{ field: "organizationId", value: organizationId },
						],
					});
					if (!member) {
						throw new BetterAuthError("Member not found");
					}
					userId = member.userId;
				} else {
					userId = _userId;
				}
				const existingMembers = await findAll<Member>(adapter, {
					model: "member",
					where: [
						{ field: "organizationId", value: organizationId },
						{ field: "userId", value: userId },
					],
				});
				if (
					!existingMembers.some(
						(existing) => String(existing.id) === String(memberId),
					)
				) {
					return;
				}
				await deleteCapturedMembersAndTeams(adapter, options, defaultPageSize, {
					targetMembers: existingMembers,
					organizationId,
					userId,
				});
			});
		},
		updateOrganization: async (
			organizationId: string,
			data: Partial<OrganizationInput>,
		): Promise<InferOrganization<O> | null> => {
			const adapter = await getCurrentAdapter(baseAdapter);
			const organization = await adapter.update<InferOrganization<O, false>>({
				model: "organization",
				where: [
					{
						field: "id",
						value: organizationId,
					},
				],
				update: {
					...data,
					metadata:
						typeof data.metadata === "object"
							? JSON.stringify(data.metadata)
							: data.metadata,
				},
			});
			if (!organization) {
				return null;
			}
			const result = {
				...organization,
				metadata: organization.metadata
					? parseJSON<Record<string, any>>(organization.metadata)
					: undefined,
			};
			return filterOutputFields(
				result,
				orgAdditionalFields,
			) as InferOrganization<O>;
		},
		deleteOrganization: async (organizationId: string) => {
			return runWithTransaction(baseAdapter, async () => {
				const adapter = await getCurrentAdapter(baseAdapter);
				await adapter.deleteMany({
					model: "member",
					where: [
						{
							field: "organizationId",
							value: organizationId,
						},
					],
				});
				await adapter.deleteMany({
					model: "invitation",
					where: [
						{
							field: "organizationId",
							value: organizationId,
						},
					],
				});
				await adapter.delete<InferOrganization<O, false>>({
					model: "organization",
					where: [
						{
							field: "id",
							value: organizationId,
						},
					],
				});
				return organizationId;
			});
		},
		setActiveOrganization: async (
			sessionToken: string,
			organizationId: string | null,
			ctx: GenericEndpointContext,
		) => {
			const session = await context.internalAdapter.updateSession(
				sessionToken,
				{
					activeOrganizationId: organizationId,
				},
			);
			return session as Session;
		},
		clearActiveOrganizationFromSessions: async (
			userIds: readonly string[],
			organizationId: string,
			ctx?: GenericEndpointContext,
			currentSession?: {
				session: Session & {
					activeOrganizationId?: string | null | undefined;
					activeTeamId?: string | null | undefined;
				};
				user: User;
			} | null,
			clearAllDatabaseSessions?: boolean,
		) => {
			const activeCurrentSession = currentSession ?? ctx?.context.session;
			const currentToken = activeCurrentSession?.session.token;
			const currentUser = activeCurrentSession?.user;
			const clearTeams = Boolean(options?.teams?.enabled);
			const patch = {
				activeOrganizationId: null,
				...(clearTeams ? { activeTeamId: null } : {}),
			};
			let refreshedCurrentSession = false;

			const refreshCurrentCookieCache = async (
				updatedSession: Session & Record<string, unknown>,
			) => {
				if (!ctx || !currentUser) {
					return;
				}
				const expiresAt = new Date(updatedSession.expiresAt).getTime();
				if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) {
					return;
				}
				const dontRememberMe = Boolean(
					await getSignedCookie(
						ctx,
						ctx.context.authCookies.dontRememberToken.name,
					),
				);
				await setCookieCache(
					ctx,
					{
						session: updatedSession,
						user: currentUser,
					},
					dontRememberMe,
				);
			};

			const clearSessionsSequentially = async (
				sessions: readonly Session[],
			) => {
				// Update sequentially so secondaryStorage active-session index
				// read-modify-writes cannot race each other.
				for (const session of sessions) {
					const orgSession = session as Session & {
						activeOrganizationId?: string | null | undefined;
						activeTeamId?: string | null | undefined;
					};
					if (orgSession.activeOrganizationId !== organizationId) {
						continue;
					}
					try {
						const updated = await context.internalAdapter.updateSession(
							session.token,
							patch,
						);
						if (
							updated &&
							ctx &&
							currentToken &&
							session.token === currentToken
						) {
							refreshedCurrentSession = true;
							await refreshCurrentCookieCache(updated);
						}
					} catch (error) {
						context.logger.error(
							"Failed to clear activeOrganizationId on session",
							{ userId: session.userId, organizationId, error },
						);
					}
				}
			};

			const uniqueUserIds = [...new Set(userIds)];

			if (
				clearAllDatabaseSessions &&
				(!context.options.secondaryStorage ||
					context.options.session?.storeSessionInDatabase)
			) {
				try {
					const adapter = await getCurrentAdapter(baseAdapter);
					const matchingSessions = await findAll<Session>(adapter, {
						model: "session",
						where: [
							{ field: "activeOrganizationId", value: organizationId },
							{ field: "expiresAt", value: new Date(), operator: "gt" },
						],
					});
					await clearSessionsSequentially(matchingSessions);
				} catch (error) {
					context.logger.error(
						"Failed to list organization sessions while clearing activeOrganizationId",
						{ organizationId, error },
					);
				}
			} else {
				for (const userId of uniqueUserIds) {
					let sessions: Session[];
					try {
						sessions = await context.internalAdapter.listSessions(userId, {
							onlyActiveSessions: true,
						});
					} catch (error) {
						context.logger.error(
							"Failed to list sessions while clearing activeOrganizationId",
							{ userId, organizationId, error },
						);
						continue;
					}
					await clearSessionsSequentially(sessions);
				}
			}

			if (!refreshedCurrentSession && ctx && activeCurrentSession) {
				const currentOrgSession = activeCurrentSession.session as Session & {
					activeOrganizationId?: string | null | undefined;
					activeTeamId?: string | null | undefined;
				};
				if (
					(clearAllDatabaseSessions ||
						uniqueUserIds.includes(activeCurrentSession.user.id)) &&
					currentOrgSession.activeOrganizationId === organizationId
				) {
					try {
						const updated = await context.internalAdapter.updateSession(
							currentOrgSession.token,
							patch,
						);
						if (updated) {
							await refreshCurrentCookieCache(updated);
						} else if (
							!hasServerSessionStore(context.options) &&
							(await getSessionSource(currentOrgSession.token)) ===
								"stateless-cookie"
						) {
							await refreshCurrentCookieCache({
								...currentOrgSession,
								...patch,
							});
						}
					} catch (error) {
						context.logger.error(
							"Failed to clear activeOrganizationId on current session",
							{
								userId: activeCurrentSession.user.id,
								organizationId,
								error,
							},
						);
					}
				}
			}
		},
		findOrganizationById: async (
			organizationId: string,
		): Promise<InferOrganization<O> | null> => {
			const adapter = await getCurrentAdapter(baseAdapter);
			const organization = await adapter.findOne<InferOrganization<O, false>>({
				model: "organization",
				where: [
					{
						field: "id",
						value: organizationId,
					},
				],
			});
			return filterOutputFields(
				organization,
				orgAdditionalFields,
			) as InferOrganization<O> | null;
		},
		checkMembership: async ({
			userId,
			organizationId,
		}: {
			userId: string;
			organizationId: string;
		}) => {
			const adapter = await getCurrentAdapter(baseAdapter);
			const member = await adapter.findOne<InferMember<O, false>>({
				model: "member",
				where: [
					{
						field: "userId",
						value: userId,
					},
					{
						field: "organizationId",
						value: organizationId,
					},
				],
			});
			return filterMember(member);
		},
		/**
		 * @requires db
		 */
		findFullOrganization: async ({
			organizationId,
			isSlug,
			includeTeams,
			membersLimit,
		}: {
			organizationId: string;
			isSlug?: boolean | undefined;
			includeTeams?: boolean | undefined;
			membersLimit?: number | undefined;
		}) => {
			const adapter = await getCurrentAdapter(baseAdapter);
			const result = await adapter.findOne<
				InferOrganization<O, false> & {
					invitation: InferInvitation<O>[];
					member: InferMember<O>[];
					team: InferTeam<O>[] | undefined;
				}
			>({
				model: "organization",
				where: [{ field: isSlug ? "slug" : "id", value: organizationId }],
				join: {
					invitation: true,
					member: membersLimit ? { limit: membersLimit } : true,
					...(includeTeams ? { team: true } : {}),
				},
			});
			if (!result) {
				return null;
			}

			const {
				invitation: invitations,
				member: members,
				team: teams,
				...org
			} = result;
			const userIds = [...new Set(members.map((member) => member.userId))];
			const userMap = new Map<string, User>();
			for (const userIdChunk of chunkArray(userIds)) {
				const users = await adapter.findMany<User>({
					model: "user",
					where: [{ field: "id", value: userIdChunk, operator: "in" }],
					limit: userIdChunk.length,
				});
				for (const user of users) {
					userMap.set(user.id, user);
				}
			}
			const membersWithUsers = members.map((member) => {
				const user = userMap.get(member.userId);
				if (!user) {
					throw new BetterAuthError(
						"Unexpected error: User not found for member",
					);
				}
				const filteredMember = filterOutputFields(
					member,
					memberAdditionalFields,
				);
				return {
					...filteredMember,
					user: {
						id: user.id,
						name: user.name,
						email: user.email,
						image: user.image,
					},
				};
			});

			const filteredOrg = filterOutputFields(org, orgAdditionalFields);
			const filteredInvitations = invitations.map((inv) =>
				filterOutputFields(inv, invitationAdditionalFields),
			);
			const filteredTeams = teams?.map(
				(team) =>
					filterTeam(
						team as InferTeam<O, false> & { memberCount?: number },
					) as unknown as InferTeam<O>,
			);

			return {
				...filteredOrg,
				invitations: filteredInvitations,
				members: membersWithUsers,
				teams: filteredTeams,
			};
		},
		listOrganizations: async (
			userId: string,
		): Promise<InferOrganization<O>[]> => {
			const adapter = await getCurrentAdapter(baseAdapter);
			const result = await findAll<
				InferMember<O, false> & { organization: InferOrganization<O, false> }
			>(adapter, {
				model: "member",
				where: [
					{
						field: "userId",
						value: userId,
					},
				],
				join: {
					organization: true,
				},
			});

			if (!result || result.length === 0) {
				return [];
			}

			const organizations = result.map(
				(member) =>
					filterOutputFields(
						member.organization,
						orgAdditionalFields,
					) as InferOrganization<O>,
			);

			return organizations;
		},
		createTeam: async (data: TeamInput) => {
			const adapter = await getCurrentAdapter(baseAdapter);
			const team = await adapter.create<
				TeamInput & { memberCount: number },
				InferTeam<O, false> & { memberCount?: number }
			>({
				model: "team",
				data: { ...data, memberCount: 0 },
				forceAllowId: true,
			});
			return filterTeam(team) as unknown as InferTeam<O>;
		},
		findTeamById: async <IncludeMembers extends boolean>({
			teamId,
			organizationId,
			includeTeamMembers,
		}: {
			teamId: string;
			organizationId?: string | undefined;
			includeTeamMembers?: IncludeMembers | undefined;
		}): Promise<
			| (InferTeam<O> &
					(IncludeMembers extends true ? { members: TeamMember[] } : {}))
			| null
		> => {
			const adapter = await getCurrentAdapter(baseAdapter);
			const result = await adapter.findOne<
				InferTeam<O> & { teamMember: StoredTeamMember[] }
			>({
				model: "team",
				where: [
					{
						field: "id",
						value: teamId,
					},
					...(organizationId
						? [
								{
									field: "organizationId",
									value: organizationId,
								},
							]
						: []),
				],
				join: {
					// In the future when `join` support is better, we can apply the `membershipLimit` here. Right now we're just querying 100.
					...(includeTeamMembers ? { teamMember: true } : {}),
				},
			});
			if (!result) {
				return null;
			}
			const {
				teamMember,
				memberCount: _memberCount,
				...team
			} = result as InferTeam<O> & {
				teamMember?: StoredTeamMember[];
				memberCount?: number;
			};

			return {
				...(filterOutputFields(
					team,
					teamAdditionalFields,
				) as unknown as InferTeam<O>),
				...(includeTeamMembers
					? { members: stripTeamMembershipKeys(teamMember ?? []) }
					: {}),
			} as any;
		},
		updateTeam: async (
			teamId: string,
			data: {
				name?: string | undefined;
				description?: string | undefined;
				status?: string | undefined;
			},
		) => {
			const adapter = await getCurrentAdapter(baseAdapter);
			if ("id" in data) data.id = undefined;
			const team = await adapter.update<
				InferTeam<O, false> &
					InferAdditionalFieldsFromPluginOptions<"team", O> & {
						memberCount?: number;
					}
			>({
				model: "team",
				where: [
					{
						field: "id",
						value: teamId,
					},
				],
				update: {
					...data,
				},
			});
			if (!team) return team;
			return filterTeam(team) as unknown as InferTeam<O>;
		},

		deleteTeam: async (teamId: string) => {
			const adapter = await getCurrentAdapter(baseAdapter);
			await adapter.deleteMany({
				model: "teamMember",
				where: [
					{
						field: "teamId",
						value: teamId,
					},
				],
			});

			const team = await adapter.delete<InferTeam<O, false>>({
				model: "team",
				where: [
					{
						field: "id",
						value: teamId,
					},
				],
			});
			return team;
		},

		listTeams: async (organizationId: string) => {
			const adapter = await getCurrentAdapter(baseAdapter);
			const teams = await findAll<InferTeam<O, false>>(adapter, {
				model: "team",
				where: [
					{
						field: "organizationId",
						value: organizationId,
					},
				],
			});
			return teams.map(
				(team) =>
					filterTeam(
						team as InferTeam<O, false> & { memberCount?: number },
					) as unknown as InferTeam<O>,
			);
		},

		createTeamInvitation: async ({
			email,
			role,
			teamId,
			organizationId,
			inviterId,
			expiresIn = 1000 * 60 * 60 * 48, // Default expiration: 48 hours
		}: {
			email: string;
			role: string;
			teamId: string;
			organizationId: string;
			inviterId: string;
			expiresIn?: number | undefined;
		}) => {
			const adapter = await getCurrentAdapter(baseAdapter);
			const expiresAt = getDate(expiresIn); // Get expiration date

			const invitation = await adapter.create<
				InvitationInput,
				InferInvitation<O, false>
			>({
				model: "invitation",
				data: {
					email,
					role,
					organizationId,
					teamId,
					inviterId,
					status: "pending",
					expiresAt,
				},
			});

			return filterInvitation(invitation) as InferInvitation<O>;
		},

		setActiveTeam: async (
			sessionToken: string,
			teamId: string | null,
			ctx: GenericEndpointContext,
		) => {
			const session = await context.internalAdapter.updateSession(
				sessionToken,
				{
					activeTeamId: teamId,
				},
			);
			return session as Session;
		},

		listTeamMembers: async (data: { teamId: string }) => {
			const adapter = await getCurrentAdapter(baseAdapter);
			const members = await findAll<StoredTeamMember>(adapter, {
				model: "teamMember",
				where: [
					{
						field: "teamId",
						value: data.teamId,
					},
				],
			});

			return stripTeamMembershipKeys(members);
		},
		countTeamMembers: async (data: { teamId: string }) => {
			const adapter = await getCurrentAdapter(baseAdapter);
			const count = await adapter.count({
				model: "teamMember",
				where: [{ field: "teamId", value: data.teamId }],
			});
			return count;
		},
		countMembers: async (data: { organizationId: string }) => {
			const adapter = await getCurrentAdapter(baseAdapter);
			const count = await adapter.count({
				model: "member",
				where: [{ field: "organizationId", value: data.organizationId }],
			});
			return count;
		},
		listTeamsByUser: async (data: { userId: string }) => {
			const adapter = await getCurrentAdapter(baseAdapter);
			const results = await findAll<TeamMember & { team: Team }>(adapter, {
				model: "teamMember",
				where: [
					{
						field: "userId",
						value: data.userId,
					},
				],
				join: {
					team: true,
				},
			});

			return results.map(
				(result) =>
					filterTeam(
						result.team as Team & { memberCount?: number },
					) as unknown as InferTeam<O>,
			);
		},

		findTeamMember: async (data: { teamId: string; userId: string }) => {
			const adapter = await getCurrentAdapter(baseAdapter);
			const member = await adapter.findOne<StoredTeamMember>({
				model: "teamMember",
				where: [
					{
						field: "teamId",
						value: data.teamId,
					},
					{
						field: "userId",
						value: data.userId,
					},
				],
			});

			return member ? stripTeamMembershipKey(member) : null;
		},

		findOrCreateTeamMember: async (data: {
			teamId: string;
			userId: string;
		}) => {
			const result = await admitTeamMember(baseAdapter, data);
			if (result.status === "limitReached") {
				throw new BetterAuthError("Team member limit reached");
			}
			return result.member;
		},
		/**
		 * Adds a user to a team by reserving capacity on the team row before
		 * creating the membership row. The durable team counter is the aggregate
		 * capacity boundary; the membership key is the single-column uniqueness
		 * boundary for a user within a team.
		 */
		addTeamMemberWithLimit: async (data: {
			teamId: string;
			userId: string;
			maximumMembersPerTeam: number;
		}): Promise<
			{ status: "added"; member: TeamMember } | { status: "limitReached" }
		> => {
			const result = await admitTeamMember(baseAdapter, data);
			if (result.status === "limitReached") {
				return result;
			}
			return {
				status: "added",
				member: result.member,
			};
		},
		removeTeamMember: async (data: { teamId: string; userId: string }) => {
			const adapter = await getCurrentAdapter(baseAdapter);
			// use `deleteMany` instead of `delete` since Prisma requires 1 unique field for normal `delete` operations
			// FKs do not count thus breaking the operation. As a solution, we'll use `deleteMany` instead.
			const deleted = await adapter.deleteMany({
				model: "teamMember",
				where: [
					{
						field: "teamId",
						value: data.teamId,
					},
					{
						field: "userId",
						value: data.userId,
					},
				],
			});
			await releaseTeamSeats(adapter, data.teamId, deleted);
		},
		findInvitationsByTeamId: async (teamId: string) => {
			const adapter = await getCurrentAdapter(baseAdapter);
			const invitations = await adapter.findMany<InferInvitation<O, false>>({
				model: "invitation",
				where: [
					{
						field: "teamId",
						value: teamId,
					},
				],
			});
			return invitations.map(filterInvitation);
		},
		listUserInvitations: async (email: string) => {
			const adapter = await getCurrentAdapter(baseAdapter);
			const invitations = await findAll<
				InferInvitation<O, false> & {
					organization: InferOrganization<O, false>;
				}
			>(adapter, {
				model: "invitation",
				where: [{ field: "email", value: email.toLowerCase() }],
				join: {
					organization: true,
				},
			});
			return invitations.filter(Boolean).map(({ organization, ...inv }) => ({
				...filterInvitation(inv),
				organizationName: organization?.name,
			}));
		},
		createInvitation: async ({
			invitation,
			user,
		}: {
			invitation: {
				email: string;
				role: string;
				organizationId: string;
				teamIds: string[];
			} & Record<string, any>; // This represents the additionalFields for the invitation
			user: User;
		}) => {
			const adapter = await getCurrentAdapter(baseAdapter);
			const defaultExpiration = 60 * 60 * 48;
			const expiresAt = getDate(
				options?.invitationExpiresIn || defaultExpiration,
				"sec",
			);
			// Invitation ids gate unverified accepts, so they must stay opaque even
			// when the adapter's own default id is sequential (e.g. MongoDB ObjectId).
			const invite = await adapter.create<
				InvitationInput,
				InferInvitation<O, false>
			>({
				model: "invitation",
				data: {
					...(context.options.advanced?.database?.generateId === undefined && {
						id: context.generateId({ model: "invitation" }),
					}),
					status: "pending",
					expiresAt,
					createdAt: new Date(),
					inviterId: user.id,
					...invitation,
					teamId:
						invitation.teamIds.length > 0 ? invitation.teamIds.join(",") : null,
				},
				forceAllowId: true,
			});

			return filterInvitation(invite);
		},
		findInvitationById: async (id: string) => {
			const adapter = await getCurrentAdapter(baseAdapter);
			const invitation = await adapter.findOne<InferInvitation<O, false>>({
				model: "invitation",
				where: [
					{
						field: "id",
						value: id,
					},
				],
			});
			return filterInvitation(invitation);
		},
		findPendingInvitation: async (data: {
			email: string;
			organizationId: string;
		}) => {
			const adapter = await getCurrentAdapter(baseAdapter);
			const invitation = await findAll<InferInvitation<O, false>>(adapter, {
				model: "invitation",
				where: [
					{
						field: "email",
						value: data.email.toLowerCase(),
					},
					{
						field: "organizationId",
						value: data.organizationId,
					},
					{
						field: "status",
						value: "pending",
					},
				],
			});
			return invitation
				.filter((invite) => new Date(invite.expiresAt) > new Date())
				.map(filterInvitation);
		},
		findPendingInvitations: async (data: { organizationId: string }) => {
			const adapter = await getCurrentAdapter(baseAdapter);
			const invitations = await adapter.findMany<InferInvitation<O, false>>({
				model: "invitation",
				where: [
					{
						field: "organizationId",
						value: data.organizationId,
					},
					{
						field: "status",
						value: "pending",
					},
				],
			});
			return invitations
				.filter((invite) => new Date(invite.expiresAt) > new Date())
				.map(filterInvitation);
		},
		listInvitations: async (data: { organizationId: string }) => {
			const adapter = await getCurrentAdapter(baseAdapter);
			const invitations = await findAll<InferInvitation<O, false>>(adapter, {
				model: "invitation",
				where: [
					{
						field: "organizationId",
						value: data.organizationId,
					},
				],
			});
			return invitations.map(filterInvitation);
		},
		updateInvitation: async (data: {
			invitationId: string;
			status: "pending" | "accepted" | "canceled" | "rejected";
			/**
			 * Only transition when the invitation is currently in this status. The
			 * guarded update is atomic, so a concurrent caller racing the same
			 * transition gets `null` instead of both proceeding.
			 */
			fromStatus?: "pending" | "accepted" | "canceled" | "rejected";
		}) => {
			const adapter = await getCurrentAdapter(baseAdapter);
			const where = [{ field: "id", value: data.invitationId }];
			if (data.fromStatus) {
				where.push({ field: "status", value: data.fromStatus });
			}
			const invitation = await adapter.incrementOne<InferInvitation<O, false>>({
				model: "invitation",
				where,
				increment: {},
				set: {
					status: data.status,
				},
			});
			return filterInvitation(invitation);
		},
	};
};
