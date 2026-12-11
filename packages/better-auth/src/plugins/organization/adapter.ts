import type {
	AuthContext,
	BetterAuthOptions,
	GenericEndpointContext,
} from "@better-auth/core";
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
	findOneWithStoredDate,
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

type Membership = Pick<
	Member,
	"id" | "createdAt" | "organizationId" | "userId"
>;

// Pair-only keys are unprefixed base64url. The prefix distinguishes them
// from grants bound to the organization member who authorized the seat.
const memberKeyPrefix = "m.";

async function hashKey(parts: unknown[]) {
	const digest = await createHash("SHA-256").digest(
		new TextEncoder().encode(JSON.stringify(parts)),
	);
	return base64Url.encode(new Uint8Array(digest), { padding: false });
}

async function memberGrantPrefix(member: Membership) {
	const identity = await hashKey([
		member.organizationId,
		member.userId,
		member.id,
		parseTimestamp(member.createdAt),
	]);
	return memberKeyPrefix + identity + ".";
}

function grantOwner(key: string | null | undefined) {
	if (!key?.startsWith(memberKeyPrefix)) return undefined;
	return key.slice(0, key.lastIndexOf(".") + 1);
}

async function currentUserGrants<T extends StoredTeamMember>(
	adapter: DBTransactionAdapter,
	userId: string,
	grants: T[],
	defaultPageSize?: number,
	organizationId?: string,
) {
	if (!grants.some((grant) => grantOwner(grant.membershipKey))) return grants;
	const where: Where[] = [{ field: "userId", value: userId }];
	if (organizationId) {
		where.push({ field: "organizationId", value: organizationId });
	}
	const members = await findAllPages<Member>(
		adapter,
		{
			model: "member",
			where,
			select: ["id", "organizationId", "userId", "createdAt"],
		},
		{ defaultPageSize },
	);
	const owners = new Set(await Promise.all(members.map(memberGrantPrefix)));
	return grants.filter((grant) => {
		const owner = grantOwner(grant.membershipKey);
		return !owner || owners.has(owner);
	});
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

type TeamAdmission = {
	teamId: string;
	maximumMembersPerTeam?: number | undefined;
};

type TeamSeat = {
	teamId: string;
	userId: string;
	membershipKey: string;
	existing: StoredTeamMember | null;
	reserved: boolean;
	createdGrant?: Pick<TeamMember, "id" | "createdAt"> | undefined;
};

async function reserveTeamSeat(
	adapter: DBTransactionAdapter,
	data: TeamAdmission & { userId: string },
	organizationId?: string,
): Promise<TeamSeat | null> {
	const membershipKey = await hashKey([data.teamId, data.userId]);
	const key = { teamId: data.teamId, userId: data.userId, membershipKey };
	const existing = await findTeamMemberByKeyOrPair(adapter, key);
	if (existing) {
		const active = await currentUserGrants(
			adapter,
			data.userId,
			[existing],
			undefined,
			organizationId,
		);
		if (active.length) return { ...key, existing, reserved: false };
		await removeTeamMemberById(adapter, existing);
	}

	await syncTeamMemberCount(adapter, data.teamId);
	const where: Where[] = [{ field: "id", value: data.teamId }];
	if (data.maximumMembersPerTeam !== undefined) {
		where.push({
			field: "memberCount",
			operator: "lt",
			value: data.maximumMembersPerTeam,
		});
	}
	const team = await adapter.incrementOne<Team>({
		model: "team",
		where,
		increment: { memberCount: 1 },
	});
	return team ? { ...key, existing: null, reserved: true } : null;
}

async function releaseTeamSeats(
	adapter: Pick<DBTransactionAdapter, "incrementOne">,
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
		let existing: StoredTeamMember | null;
		try {
			existing = await findTeamMemberByKeyOrPair(adapter, data);
		} catch {
			// PostgreSQL cannot read a conflicting row until the transaction rolls back.
			throw error;
		}
		if (
			existing &&
			(!existing.membershipKey?.startsWith(memberKeyPrefix) ||
				existing.membershipKey === data.membershipKey)
		) {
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

async function deleteMemberById(
	adapter: Pick<DBAdapter, "deleteMany" | "findOne">,
	data: {
		memberId: string;
		createdAt: Date;
		organizationId: string;
		userId: string;
	},
): Promise<number> {
	const where: Where[] = [
		{ field: "id", value: data.memberId },
		{ field: "organizationId", value: data.organizationId },
		{ field: "userId", value: data.userId },
	];
	return deleteCapturedRow(adapter, "member", where, data.createdAt);
}

async function deleteCapturedRow(
	adapter: Pick<DBAdapter, "deleteMany" | "findOne">,
	model: "member" | "teamMember",
	where: Where[],
	createdAt: Date | null,
): Promise<number> {
	if (createdAt == null) {
		return adapter.deleteMany({
			model,
			where: [...where, { field: "createdAt", value: null }],
		});
	}
	const time = parseTimestamp(createdAt);
	if (time !== undefined) {
		const capturedAt = new Date(time);
		const guarded: Where[] = [
			...where,
			{ field: "createdAt", operator: "gte", value: capturedAt },
			{ field: "createdAt", operator: "lte", value: capturedAt },
		];
		if (await adapter.findOne({ model, where: guarded, select: ["id"] })) {
			return adapter.deleteMany({ model, where: guarded });
		}
	}
	// Re-read legacy text at its stored precision before binding the delete predicate.
	const { row: current, storedDateText } = await findOneWithStoredDate<
		Pick<Member, "id" | "createdAt">
	>(adapter, { model, where }, "createdAt");
	if (
		time === undefined ||
		!current ||
		parseTimestamp(current.createdAt) !== time
	) {
		return 0;
	}
	const stored =
		storedDateText ??
		(typeof current.createdAt === "string" ||
		typeof current.createdAt === "number"
			? current.createdAt
			: undefined);
	// Native timestamps can have finer precision than the Date returned by the driver.
	const timeWhere: Where[] =
		stored !== undefined
			? [{ field: "createdAt", value: stored }]
			: [
					{ field: "createdAt", operator: "gte", value: new Date(time) },
					{ field: "createdAt", operator: "lt", value: new Date(time + 1) },
				];
	const removed = await adapter.deleteMany({
		model,
		where: [...where, ...timeWhere],
	});
	if (!removed) {
		const remaining = await adapter.findOne<Pick<Member, "id" | "createdAt">>({
			model,
			where,
		});
		if (remaining && matchesCapturedMember(remaining, current)) {
			throw APIError.fromStatus("CONFLICT", {
				message:
					"Could not remove the membership with its captured creation time.",
			});
		}
	}
	return removed;
}

async function commitTeamSeat(
	adapter: DBTransactionAdapter,
	seat: TeamSeat,
	member?: Membership,
) {
	if (member) {
		seat.membershipKey = (await memberGrantPrefix(member)) + seat.membershipKey;
	}
	if (seat.existing) {
		if (
			!member ||
			!grantOwner(seat.existing.membershipKey) ||
			seat.existing.membershipKey === seat.membershipKey
		) {
			return stripTeamMembershipKey(seat.existing);
		}
		// A concurrent removal still owns this seat. Never adopt its grant.
		throw APIError.from(
			"CONFLICT",
			ORGANIZATION_ERROR_CODES.USER_IS_NOT_A_MEMBER_OF_THE_TEAM,
		);
	}
	const result = await createTeamMemberWithKey(adapter, seat);
	if (result.status === "created") {
		seat.createdGrant = result.member;
	} else {
		await releaseTeamSeats(adapter, seat.teamId, 1);
	}
	seat.reserved = false;
	return stripTeamMembershipKey(result.member);
}

async function undoTeamSeat(adapter: DBTransactionAdapter, seat: TeamSeat) {
	if (seat.createdGrant) {
		await removeTeamMemberById(adapter, {
			teamId: seat.teamId,
			userId: seat.userId,
			id: seat.createdGrant.id,
			membershipKey: seat.membershipKey,
			createdAt: seat.createdGrant.createdAt,
		});
		seat.createdGrant = undefined;
	} else if (seat.reserved) {
		await releaseTeamSeats(adapter, seat.teamId, 1);
		seat.reserved = false;
	}
}

export async function findMemberForTeamGrant(
	adapter: Pick<DBTransactionAdapter, "findMany">,
	organizationId: string,
	userId: string,
) {
	const members = await findAllPages<Member>(adapter, {
		model: "member",
		where: [
			{ field: "organizationId", value: organizationId },
			{ field: "userId", value: userId },
		],
	});
	if (members.length < 2) return members[0];

	// Legacy text dates can sort differently from ISO dates. IDs need not
	// increase with time, so they cannot break ties during replacement.
	const times = members.map((member) => parseTimestamp(member.createdAt));
	if (times.every((time) => time !== undefined)) {
		const latest = times.reduce((a, b) => Math.max(a, b));
		const index = times.indexOf(latest);
		if (index === times.lastIndexOf(latest)) {
			return members[index];
		}
	}
	throw APIError.fromStatus("CONFLICT", {
		message:
			"Could not determine which organization membership should receive the team grant.",
	});
}

export async function admitTeamMember(
	baseAdapter: DBAdapter,
	data: TeamAdmission & { userId: string },
	organizationMember?: Membership,
): Promise<
	| {
			status: "added";
			member: TeamMember;
			created: boolean;
			membershipKey: string;
	  }
	| { status: "limitReached" }
> {
	return runWithTransaction(baseAdapter, async () => {
		const adapter = await getCurrentAdapter(baseAdapter);
		let owner = organizationMember;
		if (!owner) {
			const team = await adapter.findOne<Team>({
				model: "team",
				where: [{ field: "id", value: data.teamId }],
			});
			if (team) {
				owner = await findMemberForTeamGrant(
					adapter,
					team.organizationId,
					data.userId,
				);
			}
		}
		const seat = await reserveTeamSeat(adapter, data, owner?.organizationId);
		if (!seat) return { status: "limitReached" };
		try {
			const member = await commitTeamSeat(adapter, seat, owner);
			return {
				status: "added",
				member,
				created: !!seat.createdGrant,
				membershipKey: seat.membershipKey,
			};
		} catch (error) {
			if (
				adapter === baseAdapter ||
				baseAdapter.options?.adapterConfig.transaction === false
			) {
				await undoTeamSeat(adapter, seat);
			}
			throw error;
		}
	});
}

type NewMember = Omit<MemberInput, "id"> & Record<string, unknown>;

async function insertOrganizationMember<O extends OrganizationOptions>(
	baseAdapter: DBAdapter,
	data: NewMember,
	limit: number | undefined,
	beforeRollback?: (adapter: DBTransactionAdapter) => Promise<void>,
) {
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
		return member;
	}
	const storedPairWhere: Where[] = [
		{ field: "organizationId", value: member.organizationId },
		{ field: "userId", value: member.userId },
	];
	const maxMembers =
		limit !== undefined && Number.isFinite(limit)
			? Math.max(0, limit)
			: undefined;
	const reconcile = async (targetAdapter: DBTransactionAdapter) => {
		if (
			await hasOtherRow(targetAdapter, {
				model: "member",
				where: storedPairWhere,
				id: member.id,
			})
		) {
			await beforeRollback?.(targetAdapter);
			await deleteMemberById(targetAdapter, {
				memberId: member.id,
				createdAt: member.createdAt,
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
				await beforeRollback?.(targetAdapter);
				await deleteMemberById(targetAdapter, {
					memberId: member.id,
					createdAt: member.createdAt,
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
	return member;
}

export async function createMemberWithTeams<O extends OrganizationOptions>(
	context: AuthContext,
	input: NewMember & Pick<Member, "organizationId" | "userId">,
	teams: TeamAdmission[],
	limit: number,
) {
	const { organizationId, userId } = input;
	const base = context.adapter;
	const memberWhere: Where[] = [
		{ field: "organizationId", value: organizationId },
		{ field: "userId", value: userId },
	];
	const deleteAdmittedMember = (
		adapter: DBTransactionAdapter,
		member: Pick<Member, "id" | "createdAt">,
	) =>
		deleteMemberById(adapter, {
			memberId: member.id,
			createdAt: member.createdAt,
			organizationId,
			userId,
		});
	if (!teams.length) {
		const member = await insertOrganizationMember<O>(base, input, limit);
		return {
			member,
			rollback: async () => {
				await deleteAdmittedMember(await getCurrentAdapter(base), member);
			},
		};
	}
	let memberInsertFailure: unknown;

	try {
		return await runWithTransaction(base, async () => {
			const adapter = await getCurrentAdapter(base);
			const immediate =
				adapter === base || base.options?.adapterConfig.transaction === false;
			const seats: TeamSeat[] = [];
			let member:
				| (Member & InferAdditionalFieldsFromPluginOptions<"member", O, false>)
				| undefined;
			const releaseSeats = async (target: DBTransactionAdapter) => {
				for (const seat of seats) {
					try {
						await undoTeamSeat(target, seat);
					} catch (error) {
						context.logger.error(
							"Failed to release team seat after member admission failed",
							{ teamId: seat.teamId, userId, error },
						);
					}
				}
			};
			const rollback = async (target: DBTransactionAdapter) => {
				await releaseSeats(target);
				if (member) await deleteAdmittedMember(target, member);
			};

			try {
				// Reserve counts only. Until the member insert succeeds there is no
				// team grant for another admission to reuse or lose on rollback.
				for (const team of teams) {
					const seat = await reserveTeamSeat(
						adapter,
						{ ...team, userId },
						organizationId,
					);
					if (!seat) {
						throw APIError.from(
							"FORBIDDEN",
							ORGANIZATION_ERROR_CODES.TEAM_MEMBER_LIMIT_REACHED,
						);
					}
					seats.push(seat);
				}

				try {
					member = await insertOrganizationMember<O>(
						base,
						input,
						limit,
						releaseSeats,
					);
				} catch (error) {
					memberInsertFailure = error;
					throw error;
				}
				for (const seat of seats) {
					if (seat.existing && immediate) {
						const existing = await findTeamMemberByKeyOrPair(adapter, seat);
						if (!existing) {
							throw APIError.from(
								"CONFLICT",
								ORGANIZATION_ERROR_CODES.USER_IS_NOT_A_MEMBER_OF_THE_TEAM,
							);
						}
						seat.existing = existing;
					}
					await commitTeamSeat(adapter, seat, member);
				}

				if (immediate) {
					const current = await adapter.findOne<Member>({
						model: "member",
						where: [...memberWhere, { field: "id", value: member.id }],
					});
					if (!current || !matchesCapturedMember(current, member)) {
						member = undefined;
						throw APIError.from(
							"BAD_REQUEST",
							ORGANIZATION_ERROR_CODES.MEMBER_NOT_FOUND,
						);
					}
				}

				return {
					member,
					rollback: async () => {
						await runWithTransaction(base, async () =>
							rollback(await getCurrentAdapter(base)),
						);
					},
				};
			} catch (error) {
				if (immediate) {
					try {
						await rollback(adapter);
					} catch (cleanupError) {
						context.logger.error(
							"Failed to undo organization member admission",
							{ organizationId, userId, error: cleanupError },
						);
					}
				}
				throw error;
			}
		});
	} catch (error) {
		if (
			error === memberInsertFailure &&
			isUniqueViolation(error) &&
			(await hasConflictingRowAfterUniqueViolation(
				await getCurrentAdapter(base),
				{ model: "member", where: memberWhere },
			))
		) {
			throw APIError.from(
				"BAD_REQUEST",
				ORGANIZATION_ERROR_CODES.USER_IS_ALREADY_A_MEMBER_OF_THIS_ORGANIZATION,
			);
		}
		throw error;
	}
}

export async function removeTeamMemberById(
	adapter: Pick<
		DBTransactionAdapter,
		"findOne" | "deleteMany" | "incrementOne"
	>,
	data: StoredTeamMember,
): Promise<number> {
	if (!data.membershipKey) return 0;
	const deleted = await deleteCapturedRow(
		adapter,
		"teamMember",
		[
			{ field: "id", value: data.id },
			{ field: "membershipKey", value: data.membershipKey },
			{ field: "teamId", value: data.teamId },
			{ field: "userId", value: data.userId },
		],
		data.createdAt,
	);
	await releaseTeamSeats(adapter, data.teamId, deleted);
	return deleted;
}

export type TeamMemberSnapshot = {
	teamId: string;
	membershipKey: string | null;
	grants: { id: string; createdAt: Date | null }[];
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
	return rowTime === capturedTime;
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
	const snapshots = new Map<string, TeamMemberSnapshot>();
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
			const membershipKey = row.membershipKey ?? null;
			const key = JSON.stringify([row.teamId, membershipKey]);
			let snapshot = snapshots.get(key);
			if (!snapshot) {
				snapshot = { teamId: row.teamId, membershipKey, grants: [] };
				snapshots.set(key, snapshot);
			}
			snapshot.grants.push({ id: row.id, createdAt: row.createdAt ?? null });
		}
	}
	return Array.from(snapshots.values());
}

async function deleteCapturedMembersAndTeams(
	adapter: Pick<
		DBTransactionAdapter,
		"findOne" | "findMany" | "deleteMany" | "incrementOne"
	>,
	options: OrganizationOptions | undefined,
	defaultPageSize: number | undefined,
	data: {
		serialIds: boolean;
		targetMembers: readonly Pick<Member, "id" | "createdAt">[];
		preHookTeamMembers?: readonly TeamMemberSnapshot[] | undefined;
		organizationId: string;
		userId: string;
	},
): Promise<void> {
	// Read grants first so a replacement observed below can use the pre-hook snapshot.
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

	const survivingTargets: Member[] = [];
	let hasConcurrentNewMember = false;
	for (const row of liveMembers) {
		if (
			data.targetMembers.some((captured) =>
				matchesCapturedMember(row, captured),
			)
		) {
			survivingTargets.push(row);
		} else {
			hasConcurrentNewMember = true;
		}
	}

	if (survivingTargets.length === 0) {
		return;
	}

	// Release captured grants while the target member still occupies the organization seat.
	if (options?.teams?.enabled) {
		const snapshotsToDelete = hasConcurrentNewMember
			? (data.preHookTeamMembers ?? liveTeamSnapshots)
			: liveTeamSnapshots;
		for (const snapshot of snapshotsToDelete) {
			const where: Where[] = [
				{ field: "userId", value: data.userId },
				{ field: "teamId", value: snapshot.teamId },
				{ field: "membershipKey", value: snapshot.membershipKey },
			];
			if (data.serialIds) {
				for (const grant of snapshot.grants) {
					const deleted = await deleteCapturedRow(
						adapter,
						"teamMember",
						[...where, { field: "id", value: grant.id }],
						grant.createdAt,
					);
					await releaseTeamSeats(adapter, snapshot.teamId, deleted);
				}
				continue;
			}
			const deleted = await deleteRowsByIds(
				adapter,
				"teamMember",
				snapshot.grants.map((grant) => grant.id),
				where,
			);
			await releaseTeamSeats(adapter, snapshot.teamId, deleted);
		}
	}

	if (data.serialIds) {
		for (const target of survivingTargets) {
			await deleteMemberById(adapter, {
				memberId: target.id,
				createdAt: target.createdAt,
				organizationId: data.organizationId,
				userId: data.userId,
			});
		}
	} else {
		await deleteRowsByIds(
			adapter,
			"member",
			survivingTargets.map((row) => row.id),
			[
				{ field: "organizationId", value: data.organizationId },
				{ field: "userId", value: data.userId },
			],
		);
	}
	if (!options?.teams?.enabled) return;
	// A grant can finish after the snapshot while its authorizing member is
	// still present. After deletion only grants bound to the removed rows qualify.
	const grants = await findAllPages<StoredTeamMember>(
		adapter,
		{
			model: "teamMember",
			where: [
				{ field: "userId", value: data.userId },
				{
					field: "membershipKey",
					operator: "starts_with",
					value: memberKeyPrefix,
				},
			],
		},
		{ defaultPageSize },
	);
	const removedOwners = new Set(
		await Promise.all(survivingTargets.map(memberGrantPrefix)),
	);
	for (const grant of grants) {
		const owner = grantOwner(grant.membershipKey);
		if (owner && removedOwners.has(owner)) {
			await removeTeamMemberById(adapter, grant);
		}
	}
}

export async function deleteMemberSnapshot<T extends BetterAuthOptions>(
	context: Pick<AuthContext<T>, "adapter" | "options">,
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
		await deleteCapturedMembersAndTeams(adapter, options, defaultPageSize, {
			...data,
			serialIds: context.options.advanced?.database?.generateId === "serial",
		});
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
	const teamAdditionalFields = options?.schema?.team?.additionalFields;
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
				...member,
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
						...member,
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
				...member,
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
				...(member as unknown as InferMember<O, false>),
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
			return insertOrganizationMember<O>(
				baseAdapter,
				data,
				constraints?.maxMembers,
			);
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
			return member;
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
					serialIds:
						context.options.advanced?.database?.generateId === "serial",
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
			return member;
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
					invitation: InferInvitation<O, false>[];
					member: InferMember<O, false>[];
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
				return {
					...member,
					user: {
						id: user.id,
						name: user.name,
						email: user.email,
						image: user.image,
					},
				};
			});

			const filteredOrg = filterOutputFields(org, orgAdditionalFields);
			const filteredTeams = teams?.map(
				(team) =>
					filterTeam(
						team as InferTeam<O, false> & { memberCount?: number },
					) as unknown as InferTeam<O>,
			);

			return {
				...filteredOrg,
				invitations,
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

			return invitation;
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
			const results = await findAll<StoredTeamMember & { team: Team }>(
				adapter,
				{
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
				},
			);

			const current = await currentUserGrants(
				adapter,
				data.userId,
				results,
				defaultPageSize,
			);
			return current.map(
				(result) =>
					filterTeam(
						result.team as Team & { memberCount?: number },
					) as unknown as InferTeam<O>,
			);
		},

		findTeamMember: async (data: { teamId: string; userId: string }) => {
			const adapter = await getCurrentAdapter(baseAdapter);
			const grants = await findAll<StoredTeamMember>(adapter, {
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

			const [member] = await currentUserGrants(
				adapter,
				data.userId,
				grants,
				defaultPageSize,
			);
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
			return invitations;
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
				...inv,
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

			return invite;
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
			return invitation;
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
			return invitation.filter(
				(invite) => new Date(invite.expiresAt) > new Date(),
			);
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
			return invitations.filter(
				(invite) => new Date(invite.expiresAt) > new Date(),
			);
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
			return invitations;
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
			return invitation;
		},
	};
};
