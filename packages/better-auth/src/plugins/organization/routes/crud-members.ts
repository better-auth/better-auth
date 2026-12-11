import type { LiteralString } from "@better-auth/core";
import { createAuthEndpoint } from "@better-auth/core/api";
import { getCurrentAdapter } from "@better-auth/core/context";
import { whereOperators } from "@better-auth/core/db/adapter";
import { findAllPages } from "@better-auth/core/db/internal";
import { APIError, BASE_ERROR_CODES } from "@better-auth/core/error";
import { filterOutputFields } from "@better-auth/core/utils/db";
import * as z from "zod";
import { getSessionFromCtx, sessionMiddleware } from "../../../api";
import type { InferAdditionalFieldsFromPluginOptions } from "../../../db";
import { assertQueryableField } from "../../../db/query-field";
import { toZodSchema } from "../../../db/to-zod";
import { defaultRoles } from "../access/statement";
import {
	admitTeamMember,
	captureOrgTeamMembers,
	deleteMemberSnapshot,
	getOrgAdapter,
	removeTeamMemberById,
} from "../adapter";
import { orgMiddleware, orgSessionMiddleware } from "../call";
import { ORGANIZATION_ERROR_CODES } from "../error-codes";
import { hasPermission } from "../has-permission";
import { parseRoleList, parseRoles } from "../roles";
import type {
	InferMember,
	InferOrganizationRolesFromOption,
	Member,
} from "../schema";
import type { OrganizationOptions } from "../types";

const baseMemberSchema = z.object({
	userId: z.coerce.string().meta({
		description: 'The ID of the user to add as a member. Eg: "user-id"',
	}),
	role: z.union([z.string(), z.array(z.string())]).meta({
		description:
			'The role(s) to assign to the new member. Eg: ["admin", "sale"]',
	}),
	organizationId: z
		.string()
		.meta({
			description:
				'An optional organization ID to pass. If not provided, will default to the user\'s active organization. Eg: "org-id"',
		})
		.optional(),
	teamId: z
		.string()
		.meta({
			description: 'An optional team ID to add the member to. Eg: "team-id"',
		})
		.optional(),
});

export const addMember = <O extends OrganizationOptions>(option: O) => {
	const additionalFieldsSchema = toZodSchema({
		fields: option?.schema?.member?.additionalFields || {},
		isClientSide: true,
	});
	const bodyAdditionalFieldsSchema = option?.organizationHooks?.beforeAddMember
		? additionalFieldsSchema.partial()
		: additionalFieldsSchema;
	return createAuthEndpoint(
		{
			method: "POST",
			body: z.object({
				...baseMemberSchema.shape,
				...bodyAdditionalFieldsSchema.shape,
			}),
			use: [orgMiddleware],
			metadata: {
				$Infer: {
					body: {} as {
						userId: string;
						role:
							| InferOrganizationRolesFromOption<O>
							| InferOrganizationRolesFromOption<O>[];
						organizationId?: string | undefined;
					} & (O extends { teams: { enabled: true } }
						? { teamId?: string | undefined }
						: {}) &
						InferAdditionalFieldsFromPluginOptions<"member", O>,
				},
				openapi: {
					operationId: "addOrganizationMember",
					description: "Add a member to an organization",
				},
			},
		},
		async (ctx) => {
			const session = ctx.body.userId
				? await getSessionFromCtx<{
						session: {
							activeOrganizationId?: string | undefined;
						};
					}>(ctx).catch((e) => null)
				: null;
			const orgId =
				ctx.body.organizationId || session?.session.activeOrganizationId;
			if (!orgId) {
				throw APIError.from(
					"BAD_REQUEST",
					ORGANIZATION_ERROR_CODES.NO_ACTIVE_ORGANIZATION,
				);
			}

			const teamId =
				"teamId" in ctx.body ? (ctx.body.teamId as string) : undefined;
			if (teamId && !ctx.context.orgOptions.teams?.enabled) {
				ctx.context.logger.error("Teams are not enabled");
				throw APIError.fromStatus("BAD_REQUEST", {
					message: "Teams are not enabled",
				});
			}

			const adapter = getOrgAdapter<O>(ctx.context, option);

			const user = await ctx.context.internalAdapter.findUserById(
				ctx.body.userId,
			);

			if (!user) {
				throw APIError.from("BAD_REQUEST", BASE_ERROR_CODES.USER_NOT_FOUND);
			}

			const alreadyMember = await adapter.checkMembership({
				userId: user.id,
				organizationId: orgId,
			});

			if (alreadyMember) {
				throw APIError.from(
					"BAD_REQUEST",
					ORGANIZATION_ERROR_CODES.USER_IS_ALREADY_A_MEMBER_OF_THIS_ORGANIZATION,
				);
			}

			if (teamId) {
				const team = await adapter.findTeamById({
					teamId,
					organizationId: orgId,
				});
				if (!team || team.organizationId !== orgId) {
					throw APIError.from(
						"BAD_REQUEST",
						ORGANIZATION_ERROR_CODES.TEAM_NOT_FOUND,
					);
				}
				if (
					typeof ctx.context.orgOptions.teams?.maximumMembersPerTeam ===
						"function" &&
					!session
				) {
					throw APIError.fromStatus("UNAUTHORIZED");
				}
			}

			const membershipLimit = ctx.context.orgOptions?.membershipLimit ?? 100;
			const count = await adapter.countMembers({ organizationId: orgId });

			const organization = await adapter.findOrganizationById(orgId);
			if (!organization) {
				throw APIError.from(
					"BAD_REQUEST",
					ORGANIZATION_ERROR_CODES.ORGANIZATION_NOT_FOUND,
				);
			}

			const limit =
				typeof membershipLimit === "number"
					? membershipLimit
					: await membershipLimit(user, organization);

			if (count >= limit) {
				throw APIError.from(
					"FORBIDDEN",
					ORGANIZATION_ERROR_CODES.ORGANIZATION_MEMBERSHIP_LIMIT_REACHED,
				);
			}

			const {
				role: _,
				userId: __,
				organizationId: ___,
				...restBody
			} = ctx.body;
			const { teamId: ____, ...additionalFields } =
				restBody as typeof restBody & {
					teamId?: string | undefined;
				};

			const normalizedRole = parseRoles(ctx.body.role);
			let memberData = {
				organizationId: orgId,
				userId: user.id,
				role: normalizedRole,
				createdAt: new Date(),
				...(additionalFields ? additionalFields : {}),
			};

			// Run beforeAddMember hook
			if (option?.organizationHooks?.beforeAddMember) {
				const response = await option?.organizationHooks.beforeAddMember({
					member: {
						userId: user.id,
						organizationId: orgId,
						role: normalizedRole,
						...additionalFields,
					},
					user,
					organization,
				});
				if (response && typeof response === "object" && "data" in response) {
					const hookData = response.data as Record<string, unknown> | undefined;
					const hasHookRole =
						hookData !== undefined &&
						"role" in hookData &&
						hookData.role !== undefined;
					memberData = {
						...memberData,
						...hookData,
						organizationId: orgId,
						userId: user.id,
						...(hasHookRole
							? { role: parseRoles(hookData.role as string | string[]) }
							: {}),
					};
				}
				const parsedAdditionalFields =
					additionalFieldsSchema.safeParse(memberData);
				if (!parsedAdditionalFields.success) {
					throw APIError.fromStatus("BAD_REQUEST", {
						code: "VALIDATION_ERROR",
						message:
							parsedAdditionalFields.error.issues[0]?.message ??
							"Invalid member data",
					});
				}
				memberData = {
					...memberData,
					...parsedAdditionalFields.data,
				};
			}

			let acquiredTeamMemberId: string | undefined;
			if (teamId) {
				const configuredMaximumMembersPerTeam =
					ctx.context.orgOptions.teams?.maximumMembersPerTeam;
				let maximumMembersPerTeam: number | undefined;
				if (typeof configuredMaximumMembersPerTeam === "function") {
					if (!session) {
						throw APIError.fromStatus("UNAUTHORIZED");
					}
					maximumMembersPerTeam = await configuredMaximumMembersPerTeam({
						teamId,
						session: {
							user: session.user,
							session: session.session,
						},
						organizationId: orgId,
					});
				} else {
					maximumMembersPerTeam = configuredMaximumMembersPerTeam;
				}
				const result = await admitTeamMember(ctx.context.adapter, {
					userId: user.id,
					teamId,
					maximumMembersPerTeam,
				});
				if (result.status === "limitReached") {
					throw APIError.from(
						"FORBIDDEN",
						ORGANIZATION_ERROR_CODES.TEAM_MEMBER_LIMIT_REACHED,
					);
				}
				if (result.created) {
					acquiredTeamMemberId = result.member.id;
				}
			}

			const createdMember = await adapter
				.createMember(memberData, {
					maxMembers: limit,
				})
				.catch(async (error) => {
					if (acquiredTeamMemberId && teamId) {
						try {
							const currentAdapter = await getCurrentAdapter(
								ctx.context.adapter,
							);
							await removeTeamMemberById(currentAdapter, {
								teamMemberId: acquiredTeamMemberId,
								teamId,
								userId: user.id,
							});
						} catch (cleanupError) {
							ctx.context.logger.error(
								"Failed to clean up acquired team seat after addMember failure",
								{
									teamId,
									teamMemberId: acquiredTeamMemberId,
									userId: user.id,
									error: cleanupError,
								},
							);
						}
					}
					throw error;
				});

			// Run afterAddMember hook
			if (option?.organizationHooks?.afterAddMember) {
				await option?.organizationHooks.afterAddMember({
					member: createdMember,
					user,
					organization,
				});
			}

			return ctx.json(
				filterOutputFields(
					createdMember,
					option?.schema?.member?.additionalFields,
				),
			);
		},
	);
};

const removeMemberBodySchema = z.object({
	memberIdOrEmail: z.string().meta({
		description: "The ID or email of the member to remove",
	}),
	/**
	 * If not provided, the active organization will be used
	 */
	organizationId: z
		.string()
		.meta({
			description:
				'The ID of the organization to remove the member from. If not provided, the active organization will be used. Eg: "org-id"',
		})
		.optional(),
});

export const removeMember = <O extends OrganizationOptions>(options: O) =>
	createAuthEndpoint(
		"/organization/remove-member",
		{
			method: "POST",
			body: removeMemberBodySchema,
			requireHeaders: true,
			use: [orgMiddleware, orgSessionMiddleware],
			metadata: {
				openapi: {
					description: "Remove a member from an organization",
					responses: {
						"200": {
							description: "Success",
							content: {
								"application/json": {
									schema: {
										type: "object",
										properties: {
											member: {
												type: "object",
												properties: {
													id: {
														type: "string",
													},
													userId: {
														type: "string",
													},
													organizationId: {
														type: "string",
													},
													role: {
														type: "string",
													},
												},
												required: ["id", "userId", "organizationId", "role"],
											},
										},
										required: ["member"],
									},
								},
							},
						},
					},
				},
			},
		},
		async (ctx) => {
			const session = ctx.context.session;
			const organizationId =
				ctx.body.organizationId || session.session.activeOrganizationId;
			if (!organizationId) {
				throw APIError.from(
					"BAD_REQUEST",
					ORGANIZATION_ERROR_CODES.NO_ACTIVE_ORGANIZATION,
				);
			}
			const adapter = getOrgAdapter<O>(ctx.context, options);
			const member = await adapter.findMemberByOrgId({
				userId: session.user.id,
				organizationId: organizationId,
			});
			if (!member) {
				throw APIError.from(
					"BAD_REQUEST",
					ORGANIZATION_ERROR_CODES.MEMBER_NOT_FOUND,
				);
			}
			let toBeRemovedMember: InferMember<O> | null = null;
			if (ctx.body.memberIdOrEmail.includes("@")) {
				toBeRemovedMember = await adapter.findMemberByEmail({
					email: ctx.body.memberIdOrEmail,
					organizationId: organizationId,
				});
			} else {
				const result = await adapter.findMemberById(ctx.body.memberIdOrEmail);
				if (!result) toBeRemovedMember = null;
				else {
					const { user: _user, ...member } = result;
					toBeRemovedMember = member as unknown as InferMember<O>;
				}
			}
			if (
				!toBeRemovedMember ||
				toBeRemovedMember.organizationId !== organizationId
			) {
				throw APIError.from(
					"BAD_REQUEST",
					ORGANIZATION_ERROR_CODES.MEMBER_NOT_FOUND,
				);
			}
			const defaultPageSize =
				ctx.context.options.advanced?.database?.defaultFindManyLimit;
			const currentAdapter = await getCurrentAdapter(ctx.context.adapter);
			const targetMemberRows = await findAllPages<Member>(
				currentAdapter,
				{
					model: "member",
					where: [
						{ field: "organizationId", value: organizationId },
						{ field: "userId", value: toBeRemovedMember.userId },
					],
				},
				{ defaultPageSize },
			);
			if (
				!targetMemberRows.some(
					(row) => String(row.id) === String(toBeRemovedMember.id),
				)
			) {
				throw APIError.from(
					"BAD_REQUEST",
					ORGANIZATION_ERROR_CODES.MEMBER_NOT_FOUND,
				);
			}
			const creatorRole = ctx.context.orgOptions?.creatorRole || "owner";
			const isOwner = targetMemberRows.some((row) =>
				parseRoleList(row.role).includes(creatorRole),
			);
			if (isOwner) {
				if (!parseRoleList(member.role).includes(creatorRole)) {
					throw APIError.from(
						"BAD_REQUEST",
						ORGANIZATION_ERROR_CODES.YOU_CANNOT_LEAVE_THE_ORGANIZATION_AS_THE_ONLY_OWNER,
					);
				}
				const candidateOwners = await findAllPages<Member>(
					currentAdapter,
					{
						model: "member",
						where: [
							{ field: "organizationId", value: organizationId },
							{ field: "role", operator: "contains", value: creatorRole },
						],
					},
					{ defaultPageSize },
				);
				const hasAnotherOwner = candidateOwners.some(
					(candidate) =>
						candidate.userId !== toBeRemovedMember.userId &&
						parseRoleList(candidate.role).includes(creatorRole),
				);
				if (!hasAnotherOwner) {
					throw APIError.from(
						"BAD_REQUEST",
						ORGANIZATION_ERROR_CODES.YOU_CANNOT_LEAVE_THE_ORGANIZATION_AS_THE_ONLY_OWNER,
					);
				}
			}
			const canDeleteMember = await hasPermission(
				{
					role: member.role,
					options: ctx.context.orgOptions,
					permissions: {
						member: ["delete"],
					},
					organizationId,
				},
				ctx,
			);

			if (!canDeleteMember) {
				throw APIError.from(
					"UNAUTHORIZED",
					ORGANIZATION_ERROR_CODES.YOU_ARE_NOT_ALLOWED_TO_DELETE_THIS_MEMBER,
				);
			}

			const organization = await adapter.findOrganizationById(organizationId);
			if (!organization) {
				throw APIError.from(
					"BAD_REQUEST",
					ORGANIZATION_ERROR_CODES.ORGANIZATION_NOT_FOUND,
				);
			}

			const userBeingRemoved = await ctx.context.internalAdapter.findUserById(
				toBeRemovedMember.userId,
			);
			if (!userBeingRemoved) {
				throw APIError.fromStatus("BAD_REQUEST", {
					message: "User not found",
				});
			}

			// Snapshot team rows before beforeRemoveMember so hooks that insert a
			// replacement member row directly cannot cause new team grants to be
			// deleted alongside pre-removal team grants.
			const preHookTeamMembers =
				options?.teams?.enabled &&
				options?.organizationHooks?.beforeRemoveMember
					? await captureOrgTeamMembers(currentAdapter, defaultPageSize, {
							organizationId,
							userId: toBeRemovedMember.userId,
						})
					: undefined;

			// Run beforeRemoveMember hook
			if (options?.organizationHooks?.beforeRemoveMember) {
				await options?.organizationHooks.beforeRemoveMember({
					member: toBeRemovedMember,
					user: userBeingRemoved,
					organization,
				});
			}
			await deleteMemberSnapshot(ctx.context, options, {
				targetMembers: targetMemberRows,
				preHookTeamMembers,
				organizationId,
				userId: toBeRemovedMember.userId,
			});
			await adapter.clearActiveOrganizationFromSessions(
				[toBeRemovedMember.userId],
				organizationId,
				ctx,
				session,
			);

			// Run afterRemoveMember hook
			if (options?.organizationHooks?.afterRemoveMember) {
				await options?.organizationHooks.afterRemoveMember({
					member: toBeRemovedMember,
					user: userBeingRemoved,
					organization,
				});
			}

			return ctx.json({
				member: filterOutputFields(
					toBeRemovedMember,
					options?.schema?.member?.additionalFields,
				),
			});
		},
	);

const updateMemberRoleBodySchema = z.object({
	role: z.union([z.string(), z.array(z.string())]).meta({
		description:
			'The new role to be applied. This can be a string or array of strings representing the roles. Eg: ["admin", "sale"]',
	}),
	memberId: z.string().meta({
		description: 'The member id to apply the role update to. Eg: "member-id"',
	}),
	organizationId: z
		.string()
		.meta({
			description:
				'An optional organization ID which the member is a part of to apply the role update. If not provided, you must provide session headers to get the active organization. Eg: "organization-id"',
		})
		.optional(),
});

export const updateMemberRole = <O extends OrganizationOptions>(option: O) =>
	createAuthEndpoint(
		"/organization/update-member-role",
		{
			method: "POST",
			body: updateMemberRoleBodySchema,
			use: [orgMiddleware, orgSessionMiddleware],
			requireHeaders: true,
			metadata: {
				$Infer: {
					body: {} as {
						role:
							| InferOrganizationRolesFromOption<O>
							| InferOrganizationRolesFromOption<O>[]
							| LiteralString
							| LiteralString[];
						memberId: string;
						/**
						 * If not provided, the active organization will be used
						 */
						organizationId?: string | undefined;
					},
				},
				openapi: {
					operationId: "updateOrganizationMemberRole",
					description: "Update the role of a member in an organization",
					responses: {
						"200": {
							description: "Success",
							content: {
								"application/json": {
									schema: {
										type: "object",
										properties: {
											member: {
												type: "object",
												properties: {
													id: {
														type: "string",
													},
													userId: {
														type: "string",
													},
													organizationId: {
														type: "string",
													},
													role: {
														type: "string",
													},
												},
												required: ["id", "userId", "organizationId", "role"],
											},
										},
										required: ["member"],
									},
								},
							},
						},
					},
				},
			},
		},
		async (ctx) => {
			const session = ctx.context.session;

			if (!ctx.body.role) {
				throw APIError.fromStatus("BAD_REQUEST");
			}

			const organizationId =
				ctx.body.organizationId || session.session.activeOrganizationId;

			if (!organizationId) {
				throw APIError.from(
					"BAD_REQUEST",
					ORGANIZATION_ERROR_CODES.NO_ACTIVE_ORGANIZATION,
				);
			}

			const adapter = getOrgAdapter(ctx.context, ctx.context.orgOptions);
			const roleToSet = parseRoleList(ctx.body.role);

			if (roleToSet.length === 0) {
				throw APIError.fromStatus("BAD_REQUEST");
			}

			const member = await adapter.findMemberByOrgId({
				userId: session.user.id,
				organizationId: organizationId,
			});

			if (!member) {
				throw APIError.from(
					"BAD_REQUEST",
					ORGANIZATION_ERROR_CODES.MEMBER_NOT_FOUND,
				);
			}

			const toBeUpdatedMember =
				member.id !== ctx.body.memberId
					? await adapter.findMemberById(ctx.body.memberId)
					: member;

			if (!toBeUpdatedMember) {
				throw APIError.from(
					"BAD_REQUEST",
					ORGANIZATION_ERROR_CODES.MEMBER_NOT_FOUND,
				);
			}

			const memberBelongsToOrganization =
				toBeUpdatedMember.organizationId === organizationId;

			if (!memberBelongsToOrganization) {
				throw APIError.from(
					"FORBIDDEN",
					ORGANIZATION_ERROR_CODES.YOU_ARE_NOT_ALLOWED_TO_UPDATE_THIS_MEMBER,
				);
			}

			const creatorRole = ctx.context.orgOptions?.creatorRole || "owner";

			const updatingMemberRoles = parseRoleList(member.role);
			const toBeUpdatedMemberRoles = parseRoleList(toBeUpdatedMember.role);

			const isUpdatingCreator = toBeUpdatedMemberRoles.includes(creatorRole);
			const updaterIsCreator = updatingMemberRoles.includes(creatorRole);

			const isSettingCreatorRole = roleToSet.includes(creatorRole);

			const memberIsUpdatingThemselves = member.id === toBeUpdatedMember.id;

			if (
				(isUpdatingCreator && !updaterIsCreator) ||
				(isSettingCreatorRole && !updaterIsCreator)
			) {
				throw APIError.from(
					"FORBIDDEN",
					ORGANIZATION_ERROR_CODES.YOU_ARE_NOT_ALLOWED_TO_UPDATE_THIS_MEMBER,
				);
			}

			if (
				updaterIsCreator &&
				memberIsUpdatingThemselves &&
				!isSettingCreatorRole
			) {
				const defaultPageSize =
					ctx.context.options.advanced?.database?.defaultFindManyLimit;
				const candidateOwners = await findAllPages<Member>(
					await getCurrentAdapter(ctx.context.adapter),
					{
						model: "member",
						where: [
							{
								field: "organizationId",
								value: organizationId,
							},
							{
								field: "role",
								operator: "contains",
								value: creatorRole,
							},
						],
					},
					{ defaultPageSize },
				);
				const hasAnotherOwner = candidateOwners.some(
					(candidate) =>
						candidate.userId !== toBeUpdatedMember.userId &&
						parseRoleList(candidate.role).includes(creatorRole),
				);
				if (!hasAnotherOwner) {
					throw APIError.from(
						"BAD_REQUEST",
						ORGANIZATION_ERROR_CODES.YOU_CANNOT_LEAVE_THE_ORGANIZATION_WITHOUT_AN_OWNER,
					);
				}
			}

			const canUpdateMember = await hasPermission(
				{
					role: member.role,
					options: ctx.context.orgOptions,
					permissions: {
						member: ["update"],
					},
					allowCreatorAllPermissions: true,
					organizationId,
				},
				ctx,
			);

			if (!canUpdateMember) {
				throw APIError.from(
					"FORBIDDEN",
					ORGANIZATION_ERROR_CODES.YOU_ARE_NOT_ALLOWED_TO_UPDATE_THIS_MEMBER,
				);
			}

			const validStaticRoles = new Set([
				...Object.keys(defaultRoles),
				...Object.keys(ctx.context.orgOptions.roles || {}),
			]);
			const unknownRoles = roleToSet.filter(
				(role) => !validStaticRoles.has(role),
			);
			if (unknownRoles.length > 0) {
				if (ctx.context.orgOptions.dynamicAccessControl?.enabled) {
					const foundRoles = await ctx.context.adapter.findMany<{
						role: string;
					}>({
						model: "organizationRole",
						where: [
							{ field: "organizationId", value: organizationId },
							{ field: "role", value: unknownRoles, operator: "in" },
						],
					});
					const foundRoleNames = foundRoles.map((role) => role.role);
					const stillInvalid = unknownRoles.filter(
						(role) => !foundRoleNames.includes(role),
					);
					if (stillInvalid.length > 0) {
						throw new APIError("BAD_REQUEST", {
							code: ORGANIZATION_ERROR_CODES.ROLE_NOT_FOUND.code,
							message: `${ORGANIZATION_ERROR_CODES.ROLE_NOT_FOUND.code}: ${stillInvalid.join(", ")}`,
						});
					}
				} else {
					throw new APIError("BAD_REQUEST", {
						code: ORGANIZATION_ERROR_CODES.ROLE_NOT_FOUND.code,
						message: `${ORGANIZATION_ERROR_CODES.ROLE_NOT_FOUND.code}: ${unknownRoles.join(", ")}`,
					});
				}
			}

			const organization = await adapter.findOrganizationById(organizationId);
			if (!organization) {
				throw APIError.from(
					"BAD_REQUEST",
					ORGANIZATION_ERROR_CODES.ORGANIZATION_NOT_FOUND,
				);
			}

			const userBeingUpdated = await ctx.context.internalAdapter.findUserById(
				toBeUpdatedMember.userId,
			);
			if (!userBeingUpdated) {
				throw APIError.fromStatus("BAD_REQUEST", {
					message: "User not found",
				});
			}

			const previousRole = toBeUpdatedMember.role;
			const newRole = parseRoles(roleToSet);

			// Run beforeUpdateMemberRole hook
			if (option?.organizationHooks?.beforeUpdateMemberRole) {
				const response = await option?.organizationHooks.beforeUpdateMemberRole(
					{
						member: toBeUpdatedMember,
						newRole,
						user: userBeingUpdated,
						organization,
					},
				);
				if (response && typeof response === "object" && "data" in response) {
					// Allow the hook to modify the role
					const hasHookRole =
						response.data !== undefined &&
						"role" in response.data &&
						response.data.role !== undefined;
					const updatedMember = await adapter.updateMember(
						ctx.body.memberId,
						hasHookRole ? parseRoles(response.data.role) : newRole,
					);
					if (!updatedMember) {
						throw APIError.from(
							"BAD_REQUEST",
							ORGANIZATION_ERROR_CODES.MEMBER_NOT_FOUND,
						);
					}

					// Run afterUpdateMemberRole hook
					if (option?.organizationHooks?.afterUpdateMemberRole) {
						await option?.organizationHooks.afterUpdateMemberRole({
							member: updatedMember,
							previousRole,
							user: userBeingUpdated,
							organization,
						});
					}

					return ctx.json(
						filterOutputFields(
							updatedMember,
							option?.schema?.member?.additionalFields,
						),
					);
				}
			}

			const updatedMember = await adapter.updateMember(
				ctx.body.memberId,
				newRole,
			);
			if (!updatedMember) {
				throw APIError.from(
					"BAD_REQUEST",
					ORGANIZATION_ERROR_CODES.MEMBER_NOT_FOUND,
				);
			}

			// Run afterUpdateMemberRole hook
			if (option?.organizationHooks?.afterUpdateMemberRole) {
				await option?.organizationHooks.afterUpdateMemberRole({
					member: updatedMember,
					previousRole,
					user: userBeingUpdated,
					organization,
				});
			}

			return ctx.json(
				filterOutputFields(
					updatedMember,
					option?.schema?.member?.additionalFields,
				),
			);
		},
	);

export const getActiveMember = <O extends OrganizationOptions>(options: O) =>
	createAuthEndpoint(
		"/organization/get-active-member",
		{
			method: "GET",
			use: [orgMiddleware, orgSessionMiddleware],
			requireHeaders: true,
			metadata: {
				openapi: {
					description: "Get the member details of the active organization",
					responses: {
						"200": {
							description: "Success",
							content: {
								"application/json": {
									schema: {
										type: "object",
										properties: {
											id: {
												type: "string",
											},
											userId: {
												type: "string",
											},
											organizationId: {
												type: "string",
											},
											role: {
												type: "string",
											},
										},
										required: ["id", "userId", "organizationId", "role"],
									},
								},
							},
						},
					},
				},
			},
		},
		async (ctx) => {
			const session = ctx.context.session;
			const organizationId = session.session.activeOrganizationId;
			if (!organizationId) {
				throw APIError.from(
					"BAD_REQUEST",
					ORGANIZATION_ERROR_CODES.NO_ACTIVE_ORGANIZATION,
				);
			}
			const adapter = getOrgAdapter<O>(ctx.context, options);
			const member = await adapter.findMemberByOrgId({
				userId: session.user.id,
				organizationId: organizationId,
			});
			if (!member) {
				throw APIError.from(
					"BAD_REQUEST",
					ORGANIZATION_ERROR_CODES.MEMBER_NOT_FOUND,
				);
			}
			return ctx.json(
				filterOutputFields(member, options?.schema?.member?.additionalFields),
			);
		},
	);

const leaveOrganizationBodySchema = z.object({
	organizationId: z.string().meta({
		description:
			'The organization Id for the member to leave. Eg: "organization-id"',
	}),
});

export const leaveOrganization = <O extends OrganizationOptions>(options: O) =>
	createAuthEndpoint(
		"/organization/leave",
		{
			method: "POST",
			body: leaveOrganizationBodySchema,
			requireHeaders: true,
			use: [sessionMiddleware, orgMiddleware],
		},
		async (ctx) => {
			const session = ctx.context.session;
			const adapter = getOrgAdapter<O>(ctx.context, options);
			const member = await adapter.findMemberByOrgId({
				userId: session.user.id,
				organizationId: ctx.body.organizationId,
			});

			if (!member) {
				throw APIError.from(
					"BAD_REQUEST",
					ORGANIZATION_ERROR_CODES.MEMBER_NOT_FOUND,
				);
			}
			const defaultPageSize =
				ctx.context.options.advanced?.database?.defaultFindManyLimit;
			const currentAdapter = await getCurrentAdapter(ctx.context.adapter);
			const targetMemberRows = await findAllPages<Member>(
				currentAdapter,
				{
					model: "member",
					where: [
						{ field: "organizationId", value: ctx.body.organizationId },
						{ field: "userId", value: session.user.id },
					],
				},
				{ defaultPageSize },
			);
			if (
				!targetMemberRows.some((row) => String(row.id) === String(member.id))
			) {
				throw APIError.from(
					"BAD_REQUEST",
					ORGANIZATION_ERROR_CODES.MEMBER_NOT_FOUND,
				);
			}
			const creatorRole = ctx.context.orgOptions?.creatorRole || "owner";
			const isOwnerLeaving = targetMemberRows.some((row) =>
				parseRoleList(row.role).includes(creatorRole),
			);
			if (isOwnerLeaving) {
				const candidateOwners = await findAllPages<Member>(
					currentAdapter,
					{
						model: "member",
						where: [
							{ field: "organizationId", value: ctx.body.organizationId },
							{ field: "role", operator: "contains", value: creatorRole },
						],
					},
					{ defaultPageSize },
				);
				const hasAnotherOwner = candidateOwners.some(
					(candidate) =>
						candidate.userId !== session.user.id &&
						parseRoleList(candidate.role).includes(creatorRole),
				);
				if (!hasAnotherOwner) {
					throw APIError.from(
						"BAD_REQUEST",
						ORGANIZATION_ERROR_CODES.YOU_CANNOT_LEAVE_THE_ORGANIZATION_AS_THE_ONLY_OWNER,
					);
				}
			}
			await deleteMemberSnapshot(ctx.context, options, {
				targetMembers: targetMemberRows,
				organizationId: ctx.body.organizationId,
				userId: session.user.id,
			});
			await adapter.clearActiveOrganizationFromSessions(
				[session.user.id],
				ctx.body.organizationId,
				ctx,
				session,
			);
			return ctx.json(
				filterOutputFields(member, options?.schema?.member?.additionalFields),
			);
		},
	);

export const listMembers = <O extends OrganizationOptions>(options: O) =>
	createAuthEndpoint(
		"/organization/list-members",
		{
			method: "GET",
			query: z
				.object({
					limit: z
						.string()
						.meta({
							description: "The number of users to return",
						})
						.or(z.number())
						.optional(),
					offset: z
						.string()
						.meta({
							description: "The offset to start from",
						})
						.or(z.number())
						.optional(),
					sortBy: z
						.string()
						.meta({
							description: "The field to sort by",
						})
						.optional(),
					sortDirection: z
						.enum(["asc", "desc"])
						.meta({
							description: "The direction to sort by",
						})
						.optional(),
					filterField: z
						.string()
						.meta({
							description: "The field to filter by",
						})
						.optional(),
					filterValue: z
						.string()
						.meta({
							description: "The value to filter by",
						})
						.or(z.number())
						.or(z.boolean())
						.or(z.array(z.string()))
						.or(z.array(z.number()))
						.optional(),
					filterOperator: z
						.enum(whereOperators)
						.meta({
							description: "The operator to use for the filter",
						})
						.optional(),
					organizationId: z
						.string()
						.meta({
							description:
								'The organization ID to list members for. If not provided, will default to the user\'s active organization. Eg: "organization-id"',
						})
						.optional(),
					organizationSlug: z
						.string()
						.meta({
							description:
								'The organization slug to list members for. If not provided, will default to the user\'s active organization. Eg: "organization-slug"',
						})
						.optional(),
				})
				.optional(),
			requireHeaders: true,
			use: [orgMiddleware, orgSessionMiddleware],
		},
		async (ctx) => {
			const session = ctx.context.session;
			let organizationId =
				ctx.query?.organizationId || session.session.activeOrganizationId;
			const adapter = getOrgAdapter<O>(ctx.context, options);
			if (ctx.query?.organizationSlug) {
				const organization = await adapter.findOrganizationBySlug(
					ctx.query?.organizationSlug,
				);
				if (!organization) {
					throw APIError.from(
						"BAD_REQUEST",
						ORGANIZATION_ERROR_CODES.ORGANIZATION_NOT_FOUND,
					);
				}
				organizationId = organization.id;
			}
			if (!organizationId) {
				throw APIError.from(
					"BAD_REQUEST",
					ORGANIZATION_ERROR_CODES.NO_ACTIVE_ORGANIZATION,
				);
			}

			const isMember = await adapter.findMemberByOrgId({
				userId: session.user.id,
				organizationId,
			});
			if (!isMember) {
				throw APIError.from(
					"FORBIDDEN",
					ORGANIZATION_ERROR_CODES.YOU_ARE_NOT_A_MEMBER_OF_THIS_ORGANIZATION,
				);
			}
			assertQueryableField(
				ctx.context.tables,
				"member",
				ctx.query?.filterField,
				ctx.context.options,
			);
			assertQueryableField(
				ctx.context.tables,
				"member",
				ctx.query?.sortBy,
				ctx.context.options,
			);
			const { members, total } = await adapter.listMembers({
				organizationId,
				limit: ctx.query?.limit ? Number(ctx.query.limit) : undefined,
				offset: ctx.query?.offset ? Number(ctx.query.offset) : undefined,
				sortBy: ctx.query?.sortBy,
				sortOrder: ctx.query?.sortDirection,
				filter: ctx.query?.filterField
					? {
							field: ctx.query?.filterField,
							operator: ctx.query.filterOperator,
							value: ctx.query.filterValue,
						}
					: undefined,
			});
			return ctx.json({
				members: members.map((member) =>
					filterOutputFields(member, options?.schema?.member?.additionalFields),
				),
				total,
			});
		},
	);

const getActiveMemberRoleQuerySchema = z
	.object({
		userId: z
			.string()
			.meta({
				description:
					"The user ID to get the role for. If not provided, will default to the current user's",
			})
			.optional(),
		organizationId: z
			.string()
			.meta({
				description:
					'The organization ID to list members for. If not provided, will default to the user\'s active organization. Eg: "organization-id"',
			})
			.optional(),
		organizationSlug: z
			.string()
			.meta({
				description:
					'The organization slug to list members for. If not provided, will default to the user\'s active organization. Eg: "organization-slug"',
			})
			.optional(),
	})
	.optional();

export const getActiveMemberRole = <O extends OrganizationOptions>(
	options: O,
) =>
	createAuthEndpoint(
		"/organization/get-active-member-role",
		{
			method: "GET",
			query: getActiveMemberRoleQuerySchema,
			requireHeaders: true,
			use: [orgMiddleware, orgSessionMiddleware],
		},
		async (ctx) => {
			const session = ctx.context.session;
			let organizationId =
				ctx.query?.organizationId || session.session.activeOrganizationId;
			const adapter = getOrgAdapter<O>(ctx.context, options);
			if (ctx.query?.organizationSlug) {
				const organization = await adapter.findOrganizationBySlug(
					ctx.query?.organizationSlug,
				);
				if (!organization) {
					throw APIError.from(
						"BAD_REQUEST",
						ORGANIZATION_ERROR_CODES.ORGANIZATION_NOT_FOUND,
					);
				}
				organizationId = organization.id;
			}
			if (!organizationId) {
				throw APIError.from(
					"BAD_REQUEST",
					ORGANIZATION_ERROR_CODES.NO_ACTIVE_ORGANIZATION,
				);
			}
			const isMember = await adapter.findMemberByOrgId({
				userId: session.user.id,
				organizationId,
			});
			if (!isMember) {
				throw APIError.from(
					"FORBIDDEN",
					ORGANIZATION_ERROR_CODES.YOU_ARE_NOT_A_MEMBER_OF_THIS_ORGANIZATION,
				);
			}
			if (!ctx.query?.userId) {
				return ctx.json<{ role: InferOrganizationRolesFromOption<O> }>(
					filterOutputFields(
						{ role: isMember.role },
						options?.schema?.member?.additionalFields,
					),
				);
			}
			const userIdToGetRole = ctx.query?.userId;
			const member = await adapter.findMemberByOrgId({
				userId: userIdToGetRole,
				organizationId,
			});
			if (!member) {
				throw APIError.from(
					"FORBIDDEN",
					ORGANIZATION_ERROR_CODES.YOU_ARE_NOT_A_MEMBER_OF_THIS_ORGANIZATION,
				);
			}

			return ctx.json<{ role: InferOrganizationRolesFromOption<O> }>(
				filterOutputFields(
					{ role: member.role },
					options?.schema?.member?.additionalFields,
				),
			);
		},
	);
