import type { AuthContext, GenericEndpointContext } from "@better-auth/core";
import {
	getCurrentAdapter,
	queueAfterTransactionHook,
	runWithTransaction,
} from "@better-auth/core/context";
import type {
	DBTransactionAdapter,
	Where,
	WhereOperator,
} from "@better-auth/core/db/adapter";
import { APIError, BetterAuthError } from "@better-auth/core/error";
import { filterOutputFields } from "@better-auth/core/utils/db";
import { base64Url } from "@better-auth/utils/base64";
import { createHash } from "@better-auth/utils/hash";
import { parseJSON } from "../../client/parser";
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

function stripTeamMembershipKey(member: StoredTeamMember): TeamMember {
	const { membershipKey: _membershipKey, ...output } = member;
	return output;
}

function stripTeamMembershipKeys(members: StoredTeamMember[]): TeamMember[] {
	return members.map(stripTeamMembershipKey);
}

type InvitationReconciliationRow = {
	id: string;
	createdAt?: Date | string | number | null;
	expiresAt?: Date | string | number | null;
};

/**
 * Initial stored `createdAt` for an invitation that has not been settled yet.
 * Uses one second after the Unix epoch because MySQL `timestamp(3)` columns
 * reject the epoch itself in strict mode. A reconciler replaces it exactly
 * once with a settlement time that is never updated again, so every concurrent
 * reconciler compares the same claimed values and cannot disagree about the
 * winner.
 */
const UNCLAIMED_INVITATION_CREATED_AT = new Date(1_000);

/**
 * Keeps an expired pending invitation from blocking a new invitation or being
 * treated as the winner of a concurrent create.
 */
function isLiveInvitation(invitation: InvitationReconciliationRow): boolean {
	return new Date(invitation.expiresAt ?? 0) > new Date();
}

function invitationCreatedAtTime(invitation: InvitationReconciliationRow) {
	const time = new Date(invitation.createdAt ?? 0).getTime();
	return Number.isFinite(time) ? time : 0;
}

function isUnclaimedInvitation(
	invitation: InvitationReconciliationRow,
): boolean {
	return (
		invitationCreatedAtTime(invitation) <=
		UNCLAIMED_INVITATION_CREATED_AT.getTime()
	);
}

/**
 * Orders settled invitations by their immutable claim value, then by id. A
 * claimed value never changes, so concurrent reconcilers always agree.
 */
function compareClaimedInvitations(
	a: InvitationReconciliationRow,
	b: InvitationReconciliationRow,
): number {
	const aTime = invitationCreatedAtTime(a);
	const bTime = invitationCreatedAtTime(b);
	if (aTime !== bTime) {
		return aTime - bTime;
	}
	const aId = String(a.id);
	const bId = String(b.id);
	return aId < bId ? -1 : aId > bId ? 1 : 0;
}

async function deleteInvitationById(
	adapter: Pick<DBTransactionAdapter, "deleteMany">,
	data: {
		invitationId: string;
		organizationId: string;
	},
): Promise<number> {
	return adapter.deleteMany({
		model: "invitation",
		where: [
			{ field: "id", value: data.invitationId },
			{ field: "organizationId", value: data.organizationId },
			{ field: "status", value: "pending" },
		],
	});
}

export const getOrgAdapter = <O extends OrganizationOptions>(
	context: AuthContext,
	options?: O | undefined,
) => {
	const baseAdapter = context.adapter;
	const defaultPageSize =
		context.options.advanced?.database?.defaultFindManyLimit;
	const orgAdditionalFields = options?.schema?.organization?.additionalFields;
	const memberAdditionalFields = options?.schema?.member?.additionalFields;
	const invitationAdditionalFields =
		options?.schema?.invitation?.additionalFields;
	const teamAdditionalFields = options?.schema?.team?.additionalFields;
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
			// Prisma/Drizzle default findMany to ~100 when limit is omitted.
			// Bound by the members result so every joined user row is fetched.
			const users = await adapter.findMany<User>({
				model: "user",
				where: [
					{
						field: "id",
						value: members[0].map((member) => member.userId),
						operator: "in",
					},
				],
				limit: members[0].length,
			});
			return {
				members: members[0].map((member) => {
					const user = users.find((user) => user.id === member.userId);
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
		) => {
			const adapter = await getCurrentAdapter(baseAdapter);
			const member = await adapter.create<
				typeof data,
				Member & InferAdditionalFieldsFromPluginOptions<"member", O, false>
			>({
				model: "member",
				data: {
					...data,
					createdAt: new Date(),
				},
			});
			return member;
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
						where: [{ field: "id", value: memberId }],
					});
					if (!member) {
						throw new BetterAuthError("Member not found");
					}
					userId = member.userId;
				} else {
					userId = _userId;
				}
				const member = await adapter.delete<InferMember<O, false>>({
					model: "member",
					where: [
						{
							field: "id",
							value: memberId,
						},
					],
				});
				if (options?.teams?.enabled) {
					const teams = await adapter.findMany<Team>({
						model: "team",
						where: [{ field: "organizationId", value: organizationId }],
					});
					for (const team of teams) {
						const deleted = await adapter.deleteMany({
							model: "teamMember",
							where: [
								{ field: "userId", value: userId },
								{ field: "teamId", value: team.id },
							],
						});
						await releaseTeamSeats(adapter, team.id, deleted);
					}
				}
				return member;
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
			const userIds = members.map((member) => member.userId);
			const users =
				userIds.length > 0
					? await adapter.findMany<User>({
							model: "user",
							where: [{ field: "id", value: userIds, operator: "in" }],
							limit:
								(typeof options?.membershipLimit === "number"
									? options.membershipLimit
									: 100) || 100,
						})
					: [];

			const userMap = new Map(users.map((user) => [user.id, user]));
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
			const filteredTeams = teams?.map((team) =>
				filterOutputFields(team, teamAdditionalFields),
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
			const result = await adapter.findMany<
				InferMember<O, false> & { organization: InferOrganization<O, false> }
			>({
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
			const { memberCount: _memberCount, ...output } = team;
			return filterOutputFields(
				output,
				teamAdditionalFields,
			) as unknown as InferTeam<O>;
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
			const { memberCount: _memberCount, ...output } = team;
			return filterOutputFields(
				output,
				teamAdditionalFields,
			) as unknown as InferTeam<O>;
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
			const teams = await adapter.findMany<InferTeam<O, false>>({
				model: "team",
				where: [
					{
						field: "organizationId",
						value: organizationId,
					},
				],
			});
			return teams.map((team) => {
				const { memberCount: _memberCount, ...output } = team as InferTeam<
					O,
					false
				> & { memberCount?: number };
				return filterOutputFields(
					output,
					teamAdditionalFields,
				) as unknown as InferTeam<O>;
			});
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
				InferInvitation<O>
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
			const members = await adapter.findMany<StoredTeamMember>({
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
			const results = await adapter.findMany<TeamMember & { team: Team }>({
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

			return results.map((result) => {
				const { memberCount: _memberCount, ...team } = result.team as Team & {
					memberCount?: number;
				};
				return filterOutputFields(
					team,
					teamAdditionalFields,
				) as unknown as InferTeam<O>;
			});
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
			return runWithTransaction(baseAdapter, async () => {
				const adapter = await getCurrentAdapter(baseAdapter);
				const membershipKey = await computeTeamMembershipKey(data);
				const existing = await findTeamMemberByKeyOrPair(adapter, {
					...data,
					membershipKey,
				});
				if (existing) return stripTeamMembershipKey(existing);

				await syncTeamMemberCount(adapter, data.teamId);
				const result = await createTeamMemberWithKey(adapter, {
					...data,
					membershipKey,
				});
				if (result.status === "created") {
					await incrementTeamMemberCount(adapter, data.teamId);
				}
				return stripTeamMembershipKey(result.member);
			});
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
			return runWithTransaction(baseAdapter, async () => {
				const adapter = await getCurrentAdapter(baseAdapter);
				const membershipKey = await computeTeamMembershipKey(data);
				const existing = await findTeamMemberByKeyOrPair(adapter, {
					teamId: data.teamId,
					userId: data.userId,
					membershipKey,
				});
				if (existing) {
					return { status: "added", member: stripTeamMembershipKey(existing) };
				}
				await syncTeamMemberCount(adapter, data.teamId);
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
				};
			});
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
			const invitations = await adapter.findMany<
				InferInvitation<O, false> & {
					organization: InferOrganization<O, false>;
				}
			>({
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
			afterSettled,
		}: {
			invitation: {
				email: string;
				role: string;
				organizationId: string;
				teamIds: string[];
			} & Record<string, any>; // This represents the additionalFields for the invitation
			user: User;
			afterSettled?:
				| ((invitation: InferInvitation<O, false>) => Promise<void>)
				| undefined;
		}) => {
			const adapter = await getCurrentAdapter(baseAdapter);
			const email = invitation.email.toLowerCase();
			const pendingInvitationWhere: Where[] = [
				{ field: "email", value: email },
				{ field: "organizationId", value: invitation.organizationId },
				{ field: "status", value: "pending" },
			];
			const pageSize =
				typeof defaultPageSize === "number" &&
				Number.isInteger(defaultPageSize) &&
				defaultPageSize > 0
					? defaultPageSize
					: 100;
			const findLivePendingInvitations = async (
				targetAdapter: Pick<DBTransactionAdapter, "findMany">,
			): Promise<InvitationReconciliationRow[]> => {
				const invitations: InvitationReconciliationRow[] = [];
				const seenIds = new Set<string>();
				let offset = 0;
				while (true) {
					const page =
						await targetAdapter.findMany<InvitationReconciliationRow>({
							model: "invitation",
							where: pendingInvitationWhere,
							sortBy: { field: "id", direction: "asc" },
							limit: pageSize,
							offset,
						});
					let added = 0;
					for (const row of page) {
						const id = String(row.id);
						if (seenIds.has(id)) {
							continue;
						}
						seenIds.add(id);
						invitations.push(row);
						added++;
					}
					if (page.length < pageSize || added === 0) {
						break;
					}
					offset += page.length;
				}
				return invitations.filter(isLiveInvitation);
			};

			// Two requests can both pass the route's pending-invitation check
			// before either writes. Re-check here, then settle after the insert so
			// the request that claims the row first is the only one left pending.
			const livePendingInvitations = await findLivePendingInvitations(adapter);
			if (livePendingInvitations.length > 0) {
				throw APIError.from(
					"BAD_REQUEST",
					ORGANIZATION_ERROR_CODES.USER_IS_ALREADY_INVITED_TO_THIS_ORGANIZATION,
				);
			}

			const defaultExpiration = 60 * 60 * 48;
			const expiresAt = getDate(
				options?.invitationExpiresIn || defaultExpiration,
				"sec",
			);
			const provisionalCreatedAt = new Date();
			// Invitation ids gate unverified accepts, so they must stay opaque even
			// when the adapter's own default id is sequential (e.g. MongoDB ObjectId).
			const insertedInvite = await adapter.create<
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
					inviterId: user.id,
					...invitation,
					email,
					teamId:
						invitation.teamIds.length > 0 ? invitation.teamIds.join(",") : null,
					createdAt: UNCLAIMED_INVITATION_CREATED_AT,
				},
				forceAllowId: true,
			});
			const invite = {
				...insertedInvite,
				createdAt: provisionalCreatedAt,
			} as InferInvitation<O, false>;

			const duplicateInvitationError = () =>
				APIError.from(
					"BAD_REQUEST",
					ORGANIZATION_ERROR_CODES.USER_IS_ALREADY_INVITED_TO_THIS_ORGANIZATION,
				);
			const reconcile = async (
				targetAdapter: Pick<
					DBTransactionAdapter,
					"findMany" | "deleteMany" | "incrementOne"
				>,
			) => {
				const pending = await findLivePendingInvitations(targetAdapter);
				const own = pending.find((row) => String(row.id) === String(invite.id));
				if (!own) {
					throw duplicateInvitationError();
				}
				if (isUnclaimedInvitation(own)) {
					// If another pending row already holds an immutable claim, this
					// request arrived after the winner and must remove itself.
					const hasClaimedOther = pending.some(
						(row) =>
							String(row.id) !== String(invite.id) &&
							!isUnclaimedInvitation(row),
					);
					if (hasClaimedOther) {
						await deleteInvitationById(targetAdapter, {
							invitationId: String(invite.id),
							organizationId: invite.organizationId,
						});
						throw duplicateInvitationError();
					}
					// Claim this row exactly once. The claimed timestamp is never
					// updated again, so concurrent reconcilers compare stable values.
					const claimedAt = new Date();
					const settled = await targetAdapter.incrementOne<
						InferInvitation<O, false>
					>({
						model: "invitation",
						where: [
							{ field: "id", value: invite.id },
							{ field: "organizationId", value: invite.organizationId },
							{ field: "status", value: "pending" },
							{
								field: "createdAt",
								operator: "lte",
								value: UNCLAIMED_INVITATION_CREATED_AT,
							},
						],
						increment: {},
						set: { createdAt: claimedAt },
					});
					if (!settled) {
						throw duplicateInvitationError();
					}
					invite.createdAt = settled.createdAt ?? claimedAt;
				}

				while (true) {
					const rows = await findLivePendingInvitations(targetAdapter);
					const ownRow = rows.find(
						(row) => String(row.id) === String(invite.id),
					);
					if (!ownRow) {
						throw duplicateInvitationError();
					}
					if (isUnclaimedInvitation(ownRow)) {
						throw duplicateInvitationError();
					}
					const otherRows = rows.filter(
						(row) => String(row.id) !== String(invite.id),
					);
					if (otherRows.length === 0) {
						return;
					}
					const losesToClaimedRow = otherRows.some(
						(row) =>
							!isUnclaimedInvitation(row) &&
							compareClaimedInvitations(row, ownRow) < 0,
					);
					if (losesToClaimedRow) {
						await deleteInvitationById(targetAdapter, {
							invitationId: String(invite.id),
							organizationId: invite.organizationId,
						});
						throw duplicateInvitationError();
					}
					// This row is settled and wins over every unclaimed or later
					// claimed row, so clean up all of them before returning.
					for (const row of otherRows) {
						await deleteInvitationById(targetAdapter, {
							invitationId: String(row.id),
							organizationId: invite.organizationId,
						});
					}
				}
			};

			await queueAfterTransactionHook(async () => {
				await reconcile(baseAdapter);
				await afterSettled?.(invite);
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
			const invitation = await adapter.findMany<InferInvitation<O, false>>({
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
			const invitations = await adapter.findMany<InferInvitation<O, false>>({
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
