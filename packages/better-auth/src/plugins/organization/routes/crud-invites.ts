import type { GenerateIdFn, LiteralString } from "@better-auth/core";
import { createAuthEndpoint } from "@better-auth/core/api";
import {
	getCurrentAdapter,
	queueAfterTransactionHook,
	runWithTransaction,
} from "@better-auth/core/context";
import type { DBTransactionAdapter } from "@better-auth/core/db/adapter";
import { APIError, BASE_ERROR_CODES } from "@better-auth/core/error";
import { filterOutputFields } from "@better-auth/core/utils/db";
import * as z from "zod";
import {
	getSessionFromCtx,
	sensitiveSessionMiddleware,
} from "../../../api/routes";
import {
	createSessionStore,
	expireCookie,
	setSessionCookie,
} from "../../../cookies";
import type { InferAdditionalFieldsFromPluginOptions } from "../../../db";
import { toZodSchema } from "../../../db";
import { getDate } from "../../../utils/date";
import { defaultRoles } from "../access/statement";
import {
	admitTeamMember,
	deleteMemberById,
	getOrgAdapter,
	removeTeamMemberById,
} from "../adapter";
import { orgMiddleware, orgSessionMiddleware } from "../call";
import { ORGANIZATION_ERROR_CODES } from "../error-codes";
import {
	canViewInvitations,
	hasPermission,
	withoutCreatorRoleInvitations,
} from "../has-permission";
import { parseRoleList, parseRoles } from "../roles";
import type {
	InferInvitation,
	InferOrganizationRolesFromOption,
	Invitation,
	Member,
} from "../schema";
import type { OrganizationOptions } from "../types";

const baseInvitationSchema = z.object({
	email: z.string().meta({
		description: "The email address of the user to invite",
	}),
	role: z
		.union([
			z.string().meta({
				description: "The role to assign to the user",
			}),
			z.array(
				z.string().meta({
					description: "The roles to assign to the user",
				}),
			),
		])
		.meta({
			description:
				'The role(s) to assign to the user. It can be `admin`, `member`, owner. Eg: "member"',
		}),
	organizationId: z
		.string()
		.meta({
			description: "The organization ID to invite the user to",
		})
		.optional(),
	resend: z
		.boolean()
		.meta({
			description:
				"Resend the invitation email, if the user is already invited. Eg: true",
		})
		.optional(),
	teamId: z.union([
		z
			.string()
			.meta({
				description: "The team ID to invite the user to",
			})
			.optional(),
		z
			.array(z.string())
			.meta({
				description: "The team IDs to invite the user to",
			})
			.optional(),
	]),
});

type DynamicOrganizationRole<O extends OrganizationOptions> = O extends {
	dynamicAccessControl: { enabled: true };
}
	? LiteralString
	: never;

type OrganizationInvitationRole<O extends OrganizationOptions> =
	| InferOrganizationRolesFromOption<O>
	| DynamicOrganizationRole<O>;

type ConfiguredGenerateIdOption =
	| GenerateIdFn
	| false
	| "serial"
	| "uuid"
	| undefined;

const getAdvancedGenerateId = (
	advancedOptions: unknown,
): GenerateIdFn | undefined => {
	if (typeof advancedOptions !== "object" || advancedOptions === null) {
		return undefined;
	}
	const generateId = (advancedOptions as { generateId?: unknown }).generateId;
	if (typeof generateId !== "function") {
		return undefined;
	}
	return generateId as GenerateIdFn;
};

const hasBuiltInOpaqueInvitationIdGeneration = ({
	advancedGenerateId,
	databaseGenerateId,
}: {
	advancedGenerateId: GenerateIdFn | undefined;
	databaseGenerateId: ConfiguredGenerateIdOption;
}) =>
	advancedGenerateId === undefined &&
	(databaseGenerateId === undefined || databaseGenerateId === "uuid");

const shouldRequireVerifiedEmailForInvitationIdAction = ({
	organizationOptions,
	advancedGenerateId,
	databaseGenerateId,
}: {
	organizationOptions: OrganizationOptions;
	advancedGenerateId: GenerateIdFn | undefined;
	databaseGenerateId: ConfiguredGenerateIdOption;
}) => {
	if (organizationOptions.requireEmailVerificationOnInvitation !== undefined) {
		return organizationOptions.requireEmailVerificationOnInvitation;
	}
	return !hasBuiltInOpaqueInvitationIdGeneration({
		advancedGenerateId,
		databaseGenerateId,
	});
};

export const createInvitation = <O extends OrganizationOptions>(option: O) => {
	const additionalFieldsSchema = toZodSchema({
		fields: option?.schema?.invitation?.additionalFields || {},
		isClientSide: true,
	});

	return createAuthEndpoint(
		"/organization/invite-member",
		{
			method: "POST",
			requireHeaders: true,
			// An invitation grants lasting membership, so it requires a session read
			// from the store, and not one built from an API key.
			use: [orgMiddleware, sensitiveSessionMiddleware, orgSessionMiddleware],
			body: z.object({
				...baseInvitationSchema.shape,
				...additionalFieldsSchema.shape,
			}),
			metadata: {
				$Infer: {
					body: {} as {
						/**
						 * The email address of the user
						 * to invite
						 */
						email: string;
						/**
						 * The role to assign to the user
						 */
						role:
							| OrganizationInvitationRole<O>
							| OrganizationInvitationRole<O>[];
						/**
						 * The organization ID to invite
						 * the user to
						 */
						organizationId?: string | undefined;
						/**
						 * Resend the invitation email, if
						 * the user is already invited
						 */
						resend?: boolean | undefined;
					} & (O extends { teams: { enabled: true } }
						? {
								/**
								 * The team the user is
								 * being invited to.
								 */
								teamId?: (string | string[]) | undefined;
							}
						: {}) &
						InferAdditionalFieldsFromPluginOptions<"invitation", O, false>,
				},
				openapi: {
					operationId: "createOrganizationInvitation",
					description: "Create an invitation to an organization",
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
											email: {
												type: "string",
											},
											role: {
												type: "string",
											},
											organizationId: {
												type: "string",
											},
											inviterId: {
												type: "string",
											},
											status: {
												type: "string",
											},
											expiresAt: {
												type: "string",
											},
											createdAt: {
												type: "string",
											},
										},
										required: [
											"id",
											"email",
											"role",
											"organizationId",
											"inviterId",
											"status",
											"expiresAt",
											"createdAt",
										],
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
					ORGANIZATION_ERROR_CODES.ORGANIZATION_NOT_FOUND,
				);
			}

			const email = ctx.body.email.toLowerCase();
			const isValidEmail = z.email().safeParse(email);
			if (!isValidEmail.success) {
				throw APIError.from("BAD_REQUEST", BASE_ERROR_CODES.INVALID_EMAIL);
			}

			const adapter = getOrgAdapter<O>(ctx.context, option as O);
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
			const canInvite = await hasPermission(
				{
					role: member.role,
					options: ctx.context.orgOptions,
					permissions: {
						invitation: ["create"],
					},
					organizationId,
				},
				ctx,
			);

			if (!canInvite) {
				throw APIError.from(
					"FORBIDDEN",
					ORGANIZATION_ERROR_CODES.YOU_ARE_NOT_ALLOWED_TO_INVITE_USERS_TO_THIS_ORGANIZATION,
				);
			}

			const creatorRole = ctx.context.orgOptions.creatorRole || "owner";

			// Validate, guard and store the same normalized list so every later
			// role check sees the roles that were checked here.
			const rolesArray = parseRoleList(ctx.body.role);
			if (rolesArray.length === 0) {
				throw APIError.from(
					"BAD_REQUEST",
					ORGANIZATION_ERROR_CODES.ROLE_NOT_FOUND,
				);
			}
			const roles = parseRoles(rolesArray);
			const defaults = Object.keys(defaultRoles);
			const customRoles = Object.keys(ctx.context.orgOptions.roles || {});
			const validStaticRoles = new Set([...defaults, ...customRoles]);

			const unknownRoles = rolesArray.filter(
				(role) => !validStaticRoles.has(role),
			);

			if (unknownRoles.length > 0) {
				if (ctx.context.orgOptions.dynamicAccessControl?.enabled) {
					const foundRoles = await ctx.context.adapter.findMany({
						model: "organizationRole",
						where: [
							{ field: "organizationId", value: organizationId },
							{ field: "role", value: unknownRoles, operator: "in" },
						],
					});
					const foundRoleNames = foundRoles.map((r: any) => r.role);
					const stillInvalid = unknownRoles.filter(
						(r) => !foundRoleNames.includes(r),
					);

					if (stillInvalid.length > 0) {
						throw new APIError("BAD_REQUEST", {
							message: `${ORGANIZATION_ERROR_CODES.ROLE_NOT_FOUND}: ${stillInvalid.join(", ")}`,
						});
					}
				} else {
					throw new APIError("BAD_REQUEST", {
						message: `${ORGANIZATION_ERROR_CODES.ROLE_NOT_FOUND}: ${unknownRoles.join(", ")}`,
					});
				}
			}

			if (
				!parseRoleList(member.role).includes(creatorRole) &&
				rolesArray.includes(creatorRole)
			) {
				throw APIError.from(
					"FORBIDDEN",
					ORGANIZATION_ERROR_CODES.YOU_ARE_NOT_ALLOWED_TO_INVITE_USER_WITH_THIS_ROLE,
				);
			}

			const alreadyMember = await adapter.findMemberByEmail({
				email: email,
				organizationId: organizationId,
			});
			if (alreadyMember) {
				throw APIError.from(
					"BAD_REQUEST",
					ORGANIZATION_ERROR_CODES.USER_IS_ALREADY_A_MEMBER_OF_THIS_ORGANIZATION,
				);
			}
			const alreadyInvited = await adapter.findPendingInvitation({
				email: email,
				organizationId: organizationId,
			});
			if (
				alreadyInvited.length &&
				!ctx.body.resend &&
				!ctx.context.orgOptions.cancelPendingInvitationsOnReInvite
			) {
				throw APIError.from(
					"BAD_REQUEST",
					ORGANIZATION_ERROR_CODES.USER_IS_ALREADY_INVITED_TO_THIS_ORGANIZATION,
				);
			}

			const organization = await adapter.findOrganizationById(organizationId);
			if (!organization) {
				throw APIError.from(
					"BAD_REQUEST",
					ORGANIZATION_ERROR_CODES.ORGANIZATION_NOT_FOUND,
				);
			}

			// If resend is true and there's an existing invitation, reuse it
			const existingInvitation = alreadyInvited[0];
			if (existingInvitation && ctx.body.resend) {
				if (
					!parseRoleList(member.role).includes(creatorRole) &&
					parseRoleList(existingInvitation.role).includes(creatorRole)
				) {
					throw APIError.from(
						"FORBIDDEN",
						ORGANIZATION_ERROR_CODES.YOU_ARE_NOT_ALLOWED_TO_INVITE_USER_WITH_THIS_ROLE,
					);
				}

				// Update the invitation's expiration date using the same logic as createInvitation
				const defaultExpiration = 60 * 60 * 48; // 48 hours in seconds
				const newExpiresAt = getDate(
					ctx.context.orgOptions.invitationExpiresIn || defaultExpiration,
					"sec",
				);

				await ctx.context.adapter.update({
					model: "invitation",
					where: [
						{
							field: "id",
							value: existingInvitation.id,
						},
					],
					update: {
						expiresAt: newExpiresAt,
					},
				});

				const updatedInvitation = {
					...existingInvitation,
					expiresAt: newExpiresAt,
				};

				if (ctx.context.orgOptions.sendInvitationEmail) {
					await ctx.context.runInBackgroundOrAwait(
						ctx.context.orgOptions.sendInvitationEmail(
							{
								id: updatedInvitation.id!,
								role: updatedInvitation.role as string,
								email: updatedInvitation.email!.toLowerCase(),
								organization: organization,
								inviter: {
									...member,
									user: session.user,
								},
								invitation: updatedInvitation as unknown as Invitation,
							},
							ctx.request,
						),
					);
				}

				return ctx.json(
					filterOutputFields(
						updatedInvitation,
						option?.schema?.invitation?.additionalFields,
					) as unknown as InferInvitation<O>,
				);
			}

			if (
				alreadyInvited.length &&
				ctx.context.orgOptions.cancelPendingInvitationsOnReInvite
			) {
				await adapter.updateInvitation({
					invitationId: alreadyInvited[0]!.id,
					status: "canceled",
				});
			}

			const invitationLimit =
				typeof ctx.context.orgOptions.invitationLimit === "function"
					? await ctx.context.orgOptions.invitationLimit(
							{
								user: session.user,
								organization,
								member: member as Member,
							},
							ctx.context,
						)
					: (ctx.context.orgOptions.invitationLimit ?? 100);

			const pendingInvitationCount = await (
				await getCurrentAdapter(ctx.context.adapter)
			).count({
				model: "invitation",
				where: [
					{ field: "organizationId", value: organizationId },
					{ field: "status", value: "pending" },
					{ field: "expiresAt", operator: "gt", value: new Date() },
				],
			});

			if (pendingInvitationCount >= invitationLimit) {
				throw APIError.from(
					"FORBIDDEN",
					ORGANIZATION_ERROR_CODES.INVITATION_LIMIT_REACHED,
				);
			}

			if (
				ctx.context.orgOptions.teams?.enabled &&
				"teamId" in ctx.body &&
				ctx.body.teamId
			) {
				const requestedTeamIds =
					typeof ctx.body.teamId === "string"
						? [ctx.body.teamId]
						: (ctx.body.teamId as string[]);
				if (requestedTeamIds.some((id) => id.includes(","))) {
					throw APIError.from(
						"BAD_REQUEST",
						ORGANIZATION_ERROR_CODES.INVALID_TEAM_ID,
					);
				}
				// Every requested team must belong to the organization the
				// invitation is for, so the stored team IDs stay consistent with
				// the invitation's organization. This runs regardless of whether
				// a team-size limit is configured.
				for (const teamId of requestedTeamIds) {
					const team = await adapter.findTeamById({
						teamId,
						organizationId,
					});
					if (!team) {
						throw APIError.from(
							"BAD_REQUEST",
							ORGANIZATION_ERROR_CODES.TEAM_NOT_FOUND,
						);
					}
				}
			}

			if (
				ctx.context.orgOptions.teams &&
				ctx.context.orgOptions.teams.enabled &&
				typeof ctx.context.orgOptions.teams.maximumMembersPerTeam !==
					"undefined" &&
				"teamId" in ctx.body &&
				ctx.body.teamId
			) {
				const teamIds =
					typeof ctx.body.teamId === "string"
						? [ctx.body.teamId as string]
						: (ctx.body.teamId as string[]);

				for (const teamId of teamIds) {
					const team = await adapter.findTeamById({
						teamId,
						organizationId: organizationId,
						includeTeamMembers: true,
					});

					if (!team) {
						throw APIError.from(
							"BAD_REQUEST",
							ORGANIZATION_ERROR_CODES.TEAM_NOT_FOUND,
						);
					}

					const maximumMembersPerTeam =
						typeof ctx.context.orgOptions.teams.maximumMembersPerTeam ===
						"function"
							? await ctx.context.orgOptions.teams.maximumMembersPerTeam({
									teamId,
									session: session,
									organizationId: organizationId,
								})
							: ctx.context.orgOptions.teams.maximumMembersPerTeam;
					if (team.members.length >= maximumMembersPerTeam) {
						throw APIError.from(
							"FORBIDDEN",
							ORGANIZATION_ERROR_CODES.TEAM_MEMBER_LIMIT_REACHED,
						);
					}
				}
			}

			const teamIds: string[] =
				"teamId" in ctx.body
					? typeof ctx.body.teamId === "string"
						? [ctx.body.teamId as string]
						: ((ctx.body.teamId as string[]) ?? [])
					: [];

			const {
				email: _,
				role: __,
				organizationId: ___,
				resend: ____,
				...additionalFields
			} = ctx.body;

			let invitationData = {
				role: roles,
				email: email,
				organizationId: organizationId,
				teamIds,
				...(additionalFields ? additionalFields : {}),
			};

			// Run beforeCreateInvitation hook
			if (option?.organizationHooks?.beforeCreateInvitation) {
				const response = await option?.organizationHooks.beforeCreateInvitation(
					{
						invitation: {
							...invitationData,
							inviterId: session.user.id,
							teamId: teamIds.length > 0 ? teamIds[0] : undefined,
						},
						inviter: session.user,
						organization,
					},
				);
				if (response && typeof response === "object" && "data" in response) {
					const hasHookRole =
						response.data !== undefined &&
						"role" in response.data &&
						response.data.role !== undefined;
					invitationData = {
						...invitationData,
						...response.data,
					};
					if (
						typeof invitationData.role === "string" ||
						Array.isArray(invitationData.role)
					) {
						invitationData.role = hasHookRole
							? parseRoles(invitationData.role)
							: parseRoles(invitationData.role) || roles;
					}
				}
			}

			const invitation = await adapter.createInvitation({
				invitation: invitationData,
				user: session.user,
			});

			if (ctx.context.orgOptions.sendInvitationEmail) {
				await ctx.context.runInBackgroundOrAwait(
					ctx.context.orgOptions.sendInvitationEmail(
						{
							id: invitation.id,
							role: invitation.role,
							email: invitation.email.toLowerCase(),
							organization: organization,
							inviter: {
								...(member as Member),
								user: session.user,
							},
							invitation,
						},
						ctx.request,
					),
				);
			}

			// Run afterCreateInvitation hook
			if (option?.organizationHooks?.afterCreateInvitation) {
				await option?.organizationHooks.afterCreateInvitation({
					invitation: invitation as unknown as Invitation,
					inviter: session.user,
					organization,
				});
			}

			return ctx.json(
				filterOutputFields(
					invitation,
					option?.schema?.invitation?.additionalFields,
				),
			);
		},
	);
};

const acceptInvitationBodySchema = z.object({
	invitationId: z.string().meta({
		description: "The ID of the invitation to accept",
	}),
});

export const acceptInvitation = <O extends OrganizationOptions>(options: O) =>
	createAuthEndpoint(
		"/organization/accept-invitation",
		{
			method: "POST",
			body: acceptInvitationBodySchema,
			requireHeaders: true,
			use: [orgMiddleware, orgSessionMiddleware],
			metadata: {
				openapi: {
					description: "Accept an invitation to an organization",
					responses: {
						"200": {
							description: "Success",
							content: {
								"application/json": {
									schema: {
										type: "object",
										properties: {
											invitation: {
												type: "object",
											},
											member: {
												type: "object",
											},
										},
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
			const adapter = getOrgAdapter<O>(ctx.context, options);
			const invitation = await adapter.findInvitationById(
				ctx.body.invitationId,
			);

			if (
				!invitation ||
				invitation.expiresAt < new Date() ||
				invitation.status !== "pending"
			) {
				throw APIError.from(
					"BAD_REQUEST",
					ORGANIZATION_ERROR_CODES.INVITATION_NOT_FOUND,
				);
			}

			// TODO(#9124): `session.user.email` becomes nullable in v2 — this
			// comparison and its mirrors in rejectInvitation, getInvitation, and
			// listUserInvitations need null handling.
			if (invitation.email.toLowerCase() !== session.user.email.toLowerCase()) {
				throw APIError.from(
					"FORBIDDEN",
					ORGANIZATION_ERROR_CODES.YOU_ARE_NOT_THE_RECIPIENT_OF_THE_INVITATION,
				);
			}

			if (
				shouldRequireVerifiedEmailForInvitationIdAction({
					organizationOptions: ctx.context.orgOptions,
					advancedGenerateId: getAdvancedGenerateId(
						ctx.context.options.advanced,
					),
					databaseGenerateId:
						ctx.context.options.advanced?.database?.generateId,
				}) &&
				!session.user.emailVerified
			) {
				throw APIError.from(
					"FORBIDDEN",
					ORGANIZATION_ERROR_CODES.EMAIL_VERIFICATION_REQUIRED_BEFORE_ACCEPTING_OR_REJECTING_INVITATION,
				);
			}

			const membershipLimit = ctx.context.orgOptions?.membershipLimit ?? 100;
			const membersCount = await adapter.countMembers({
				organizationId: invitation.organizationId,
			});

			const organization = await adapter.findOrganizationById(
				invitation.organizationId,
			);
			if (!organization) {
				throw APIError.from(
					"BAD_REQUEST",
					ORGANIZATION_ERROR_CODES.ORGANIZATION_NOT_FOUND,
				);
			}

			const existingMember = await adapter.checkMembership({
				userId: session.user.id,
				organizationId: invitation.organizationId,
			});
			if (existingMember) {
				throw APIError.from(
					"BAD_REQUEST",
					ORGANIZATION_ERROR_CODES.USER_IS_ALREADY_A_MEMBER_OF_THIS_ORGANIZATION,
				);
			}

			const limit =
				typeof membershipLimit === "number"
					? membershipLimit
					: await membershipLimit(session.user, organization);

			if (membersCount >= limit) {
				throw APIError.from(
					"FORBIDDEN",
					ORGANIZATION_ERROR_CODES.ORGANIZATION_MEMBERSHIP_LIMIT_REACHED,
				);
			}

			// Run beforeAcceptInvitation hook
			if (options?.organizationHooks?.beforeAcceptInvitation) {
				await options?.organizationHooks.beforeAcceptInvitation({
					invitation: invitation as unknown as Invitation,
					user: session.user,
					organization,
				});
			}

			// Claim the invitation atomically so only one concurrent accept wins the
			// pending -> accepted transition; the guarded update is a single statement
			// and atomic on every adapter. If membership creation or team assignment
			// fails, release the claim back to pending so the invitee can retry.
			const acceptedI = await adapter.updateInvitation({
				invitationId: ctx.body.invitationId,
				status: "accepted",
				fromStatus: "pending",
			});
			if (!acceptedI) {
				// Another request already accepted this invitation.
				throw APIError.from(
					"BAD_REQUEST",
					ORGANIZATION_ERROR_CODES.INVITATION_NOT_FOUND,
				);
			}

			const member = await (async () => {
				const teamIds =
					ctx.context.orgOptions.teams &&
					ctx.context.orgOptions.teams.enabled &&
					"teamId" in acceptedI &&
					acceptedI.teamId
						? Array.from(new Set((acceptedI.teamId as string).split(",")))
						: [];

				for (const teamId of teamIds) {
					// Confirm each team still belongs to the accepted invitation's
					// organization before creating the membership row.
					const team = await adapter.findTeamById({
						teamId,
						organizationId: acceptedI.organizationId,
					});
					if (!team) {
						throw APIError.from(
							"BAD_REQUEST",
							ORGANIZATION_ERROR_CODES.TEAM_NOT_FOUND,
						);
					}
				}

				let acquiredTeams: Array<{ teamId: string; teamMemberId: string }> = [];
				let createdMemberId: string | undefined;
				let rollbackCompleted = false;
				let postCommitTargetAdapter: DBTransactionAdapter | undefined;
				const inCallerTransaction =
					(await getCurrentAdapter(ctx.context.adapter)) !==
					ctx.context.adapter;
				const previousActiveOrganizationId =
					session.session.activeOrganizationId ?? null;
				const previousActiveTeamId =
					(session.session as { activeTeamId?: string | null }).activeTeamId ??
					null;
				const assignedActiveTeamId =
					teamIds.length === 1 ? teamIds[0]! : undefined;
				let activeTeamUpdated = false;
				let activeOrgUpdated = false;
				const rollbackAcceptance = async (rollbackOptions?: {
					targetAdapter?: DBTransactionAdapter;
					afterCommit?: boolean;
				}) => {
					if (rollbackCompleted) {
						return;
					}
					rollbackCompleted = true;
					const afterCommit = rollbackOptions?.afterCommit === true;
					type SessionSelection = {
						activeOrganizationId?: string | null;
						activeTeamId?: string | null;
					};
					const hasMirroredCache = Boolean(
						ctx.context.secondaryStorage &&
							ctx.context.options.session?.storeSessionInDatabase,
					);
					let currentSelection: SessionSelection | undefined;
					let cachedSelection: SessionSelection | undefined;
					if (afterCommit && (activeTeamUpdated || activeOrgUpdated)) {
						if (hasMirroredCache) {
							try {
								currentSelection =
									(await (
										rollbackOptions?.targetAdapter ?? ctx.context.adapter
									).findOne<SessionSelection>({
										model: "session",
										where: [{ field: "token", value: session.session.token }],
									})) ?? undefined;
							} catch {}
							try {
								cachedSelection = (
									await ctx.context.internalAdapter.findSession(
										session.session.token,
									)
								)?.session as SessionSelection | undefined;
							} catch {}
						} else {
							try {
								currentSelection = (
									await ctx.context.internalAdapter.findSession(
										session.session.token,
									)
								)?.session as SessionSelection | undefined;
							} catch {}
						}
					}
					for (const [updated, field, assignedValue, previousValue, apply] of [
						[
							activeTeamUpdated,
							"activeTeamId",
							assignedActiveTeamId,
							previousActiveTeamId,
							(value: string | null) =>
								adapter.setActiveTeam(session.session.token, value, ctx),
						],
						[
							activeOrgUpdated,
							"activeOrganizationId",
							acceptedI.organizationId,
							previousActiveOrganizationId,
							(value: string | null) =>
								adapter.setActiveOrganization(
									session.session.token,
									value,
									ctx,
								),
						],
					] as const) {
						if (!updated) continue;
						const nextValue =
							!afterCommit || currentSelection?.[field] === assignedValue
								? previousValue
								: hasMirroredCache &&
										currentSelection &&
										cachedSelection?.[field] === assignedValue
									? (currentSelection[field] ?? null)
									: undefined;
						if (nextValue === undefined) continue;
						try {
							await apply(nextValue);
						} catch {}
					}
					if (acquiredTeams.length > 0) {
						try {
							const currentAdapter =
								rollbackOptions?.targetAdapter ??
								(await getCurrentAdapter(ctx.context.adapter));
							for (const { teamId, teamMemberId } of acquiredTeams) {
								try {
									await removeTeamMemberById(currentAdapter, {
										teamMemberId,
										teamId,
										userId: session.user.id,
									});
								} catch (cleanupError) {
									ctx.context.logger.error(
										"Failed to clean up acquired team seat after acceptInvitation failure",
										{
											teamId,
											teamMemberId,
											userId: session.user.id,
											error: cleanupError,
										},
									);
								}
							}
						} catch (cleanupError) {
							ctx.context.logger.error(
								"Failed to resolve adapter for team seat cleanup after acceptInvitation failure",
								{
									userId: session.user.id,
									error: cleanupError,
								},
							);
						}
					}
					if (!afterCommit && createdMemberId) {
						try {
							const currentAdapter =
								rollbackOptions?.targetAdapter ??
								(await getCurrentAdapter(ctx.context.adapter));
							await deleteMemberById(currentAdapter, {
								memberId: createdMemberId,
								organizationId: acceptedI.organizationId,
								userId: session.user.id,
							});
						} catch (cleanupError) {
							ctx.context.logger.error(
								"Failed to clean up created member after acceptInvitation failure",
								{
									memberId: createdMemberId,
									organizationId: acceptedI.organizationId,
									userId: session.user.id,
									error: cleanupError,
								},
							);
						}
					}
					if (afterCommit) {
						try {
							await adapter.updateInvitation({
								invitationId: ctx.body.invitationId,
								status: "pending",
								fromStatus: "accepted",
							});
						} catch (cleanupError) {
							ctx.context.logger.error(
								"Failed to revert invitation status after post-commit acceptInvitation failure",
								{
									invitationId: ctx.body.invitationId,
									userId: session.user.id,
									error: cleanupError,
								},
							);
						}
					}
				};
				try {
					// Complete team admission before creating the organization member so
					// concurrent requests never observe membership while team capacity can
					// still reject the acceptance.
					if (teamIds.length > 0) {
						await runWithTransaction(ctx.context.adapter, async () => {
							acquiredTeams = [];
							for (const teamId of teamIds) {
								const maximumMembersPerTeam =
									typeof ctx.context.orgOptions.teams?.maximumMembersPerTeam !==
									"undefined"
										? typeof ctx.context.orgOptions.teams
												.maximumMembersPerTeam === "function"
											? await ctx.context.orgOptions.teams.maximumMembersPerTeam(
													{
														teamId,
														session: session,
														organizationId: acceptedI.organizationId,
													},
												)
											: ctx.context.orgOptions.teams.maximumMembersPerTeam
										: undefined;

								const result = await admitTeamMember(ctx.context.adapter, {
									teamId,
									userId: session.user.id,
									maximumMembersPerTeam,
								});
								if (result.status === "limitReached") {
									throw APIError.from(
										"FORBIDDEN",
										ORGANIZATION_ERROR_CODES.TEAM_MEMBER_LIMIT_REACHED,
									);
								}
								if (result.created) {
									acquiredTeams.push({
										teamId,
										teamMemberId: result.member.id,
									});
								}
							}
						});
					}

					// Normalize again on accept so invitations stored before roles were trimmed
					// on create cannot produce a padded member role.
					const createdMember = await adapter.createMember(
						{
							organizationId: acceptedI.organizationId,
							userId: session.user.id,
							role: parseRoles(acceptedI.role),
							createdAt: new Date(),
						},
						{
							maxMembers: limit,
							onAfterCommitRejection: async (targetAdapter) => {
								postCommitTargetAdapter = targetAdapter;
							},
						},
					);
					createdMemberId = createdMember.id;

					let updatedTeamSession:
						| Awaited<ReturnType<typeof adapter.setActiveTeam>>
						| undefined;
					if (teamIds.length === 1) {
						const teamId = teamIds[0]!;
						updatedTeamSession = await adapter.setActiveTeam(
							session.session.token,
							teamId,
							ctx,
						);
						activeTeamUpdated = true;
					}

					await adapter.setActiveOrganization(
						session.session.token,
						acceptedI.organizationId,
						ctx,
					);
					activeOrgUpdated = true;

					// Run after setActiveTeam/setActiveOrganization cache mirrors so both
					// DB and secondaryStorage settle on the rolled-back state.
					if (inCallerTransaction) {
						await queueAfterTransactionHook(
							async () => {
								if (!postCommitTargetAdapter) {
									return;
								}
								await rollbackAcceptance({
									targetAdapter: postCommitTargetAdapter,
									afterCommit: true,
								});
							},
							{
								onError: (error) => {
									throw error;
								},
							},
						);
						if (
							updatedTeamSession &&
							ctx.context.options.session?.cookieCache?.enabled
						) {
							expireCookie(ctx, ctx.context.authCookies.sessionData);
							const sessionStore = createSessionStore(
								ctx.context.authCookies.sessionData.name,
								ctx.context.authCookies.sessionData.attributes,
								ctx,
							);
							sessionStore.setCookies(sessionStore.clean());
							return createdMember;
						}
					}

					if (updatedTeamSession) {
						await setSessionCookie(ctx, {
							session: updatedTeamSession,
							user: session.user,
						});
					}

					return createdMember;
				} catch (error) {
					await rollbackAcceptance();
					throw error;
				}
			})().catch(async (error) => {
				// The membership work failed; release the claim so the invitation is
				// pending again and the invitee can retry.
				await adapter.updateInvitation({
					invitationId: ctx.body.invitationId,
					status: "pending",
					fromStatus: "accepted",
				});
				throw error;
			});

			if (options?.organizationHooks?.afterAcceptInvitation) {
				await options?.organizationHooks.afterAcceptInvitation({
					invitation: acceptedI as unknown as Invitation,
					member,
					user: session.user,
					organization,
				});
			}
			return ctx.json({
				invitation: filterOutputFields(
					acceptedI,
					options?.schema?.invitation?.additionalFields,
				),
				member: filterOutputFields(
					member,
					options?.schema?.member?.additionalFields,
				),
			});
		},
	);

const rejectInvitationBodySchema = z.object({
	invitationId: z.string().meta({
		description: "The ID of the invitation to reject",
	}),
});

export const rejectInvitation = <O extends OrganizationOptions>(options: O) =>
	createAuthEndpoint(
		"/organization/reject-invitation",
		{
			method: "POST",
			body: rejectInvitationBodySchema,
			requireHeaders: true,
			use: [orgMiddleware, orgSessionMiddleware],
			metadata: {
				openapi: {
					description: "Reject an invitation to an organization",
					responses: {
						"200": {
							description: "Success",
							content: {
								"application/json": {
									schema: {
										type: "object",
										properties: {
											invitation: {
												type: "object",
											},
											member: {
												type: "object",
												nullable: true,
											},
										},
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
			const adapter = getOrgAdapter(ctx.context, ctx.context.orgOptions);
			const invitation = await adapter.findInvitationById(
				ctx.body.invitationId,
			);
			if (!invitation || invitation.status !== "pending") {
				throw APIError.from("BAD_REQUEST", {
					message: "Invitation not found!",
					code: "INVITATION_NOT_FOUND",
				});
			}
			if (invitation.email.toLowerCase() !== session.user.email.toLowerCase()) {
				throw APIError.from(
					"FORBIDDEN",
					ORGANIZATION_ERROR_CODES.YOU_ARE_NOT_THE_RECIPIENT_OF_THE_INVITATION,
				);
			}

			if (
				shouldRequireVerifiedEmailForInvitationIdAction({
					organizationOptions: ctx.context.orgOptions,
					advancedGenerateId: getAdvancedGenerateId(
						ctx.context.options.advanced,
					),
					databaseGenerateId:
						ctx.context.options.advanced?.database?.generateId,
				}) &&
				!session.user.emailVerified
			) {
				throw APIError.from(
					"FORBIDDEN",
					ORGANIZATION_ERROR_CODES.EMAIL_VERIFICATION_REQUIRED_BEFORE_ACCEPTING_OR_REJECTING_INVITATION,
				);
			}

			const organization = await adapter.findOrganizationById(
				invitation.organizationId,
			);
			if (!organization) {
				throw APIError.from(
					"BAD_REQUEST",
					ORGANIZATION_ERROR_CODES.ORGANIZATION_NOT_FOUND,
				);
			}

			// Run beforeRejectInvitation hook
			if (options?.organizationHooks?.beforeRejectInvitation) {
				await options?.organizationHooks.beforeRejectInvitation({
					invitation: invitation as unknown as Invitation,
					user: session.user,
					organization,
				});
			}

			const rejectedI = await adapter.updateInvitation({
				invitationId: ctx.body.invitationId,
				status: "rejected",
			});

			// Run afterRejectInvitation hook
			if (options?.organizationHooks?.afterRejectInvitation) {
				await options?.organizationHooks.afterRejectInvitation({
					invitation: rejectedI || (invitation as unknown as Invitation),
					user: session.user,
					organization,
				});
			}

			return ctx.json({
				invitation: filterOutputFields(
					rejectedI,
					options?.schema?.invitation?.additionalFields,
				),
				member: null,
			});
		},
	);

const cancelInvitationBodySchema = z.object({
	invitationId: z.string().meta({
		description: "The ID of the invitation to cancel",
	}),
});

export const cancelInvitation = <O extends OrganizationOptions>(options: O) =>
	createAuthEndpoint(
		"/organization/cancel-invitation",
		{
			method: "POST",
			body: cancelInvitationBodySchema,
			requireHeaders: true,
			use: [orgMiddleware, orgSessionMiddleware],
			openapi: {
				operationId: "cancelOrganizationInvitation",
				description: "Cancel an invitation to an organization",
				responses: {
					"200": {
						description: "Success",
						content: {
							"application/json": {
								schema: {
									type: "object",
									properties: {
										invitation: {
											type: "object",
										},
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
			const adapter = getOrgAdapter<O>(ctx.context, options);
			const invitation = await adapter.findInvitationById(
				ctx.body.invitationId,
			);
			if (!invitation) {
				throw APIError.from(
					"BAD_REQUEST",
					ORGANIZATION_ERROR_CODES.INVITATION_NOT_FOUND,
				);
			}
			const member = await adapter.findMemberByOrgId({
				userId: session.user.id,
				organizationId: invitation.organizationId,
			});
			if (!member) {
				throw APIError.from(
					"BAD_REQUEST",
					ORGANIZATION_ERROR_CODES.MEMBER_NOT_FOUND,
				);
			}
			const canCancel = await hasPermission(
				{
					role: member.role,
					options: ctx.context.orgOptions,
					permissions: {
						invitation: ["cancel"],
					},
					organizationId: invitation.organizationId,
				},
				ctx,
			);

			if (!canCancel) {
				throw APIError.from(
					"FORBIDDEN",
					ORGANIZATION_ERROR_CODES.YOU_ARE_NOT_ALLOWED_TO_CANCEL_THIS_INVITATION,
				);
			}

			const organization = await adapter.findOrganizationById(
				invitation.organizationId,
			);
			if (!organization) {
				throw APIError.from(
					"BAD_REQUEST",
					ORGANIZATION_ERROR_CODES.ORGANIZATION_NOT_FOUND,
				);
			}

			// Run beforeCancelInvitation hook
			if (options?.organizationHooks?.beforeCancelInvitation) {
				await options?.organizationHooks.beforeCancelInvitation({
					invitation: invitation as unknown as Invitation,
					cancelledBy: session.user,
					organization,
				});
			}

			const canceledI = await adapter.updateInvitation({
				invitationId: ctx.body.invitationId,
				status: "canceled",
			});

			// Run afterCancelInvitation hook
			if (options?.organizationHooks?.afterCancelInvitation) {
				await options?.organizationHooks.afterCancelInvitation({
					invitation: (canceledI as unknown as Invitation) || invitation,
					cancelledBy: session.user,
					organization,
				});
			}

			return ctx.json(
				filterOutputFields(
					canceledI,
					options?.schema?.invitation?.additionalFields,
				),
			);
		},
	);

const getInvitationQuerySchema = z.object({
	id: z.string().meta({
		description: "The ID of the invitation to get",
	}),
});

export const getInvitation = <O extends OrganizationOptions>(options: O) =>
	createAuthEndpoint(
		"/organization/get-invitation",
		{
			method: "GET",
			use: [orgMiddleware],
			requireHeaders: true,
			query: getInvitationQuerySchema,
			metadata: {
				openapi: {
					description: "Get an invitation by ID",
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
											email: {
												type: "string",
											},
											role: {
												type: "string",
											},
											organizationId: {
												type: "string",
											},
											inviterId: {
												type: "string",
											},
											status: {
												type: "string",
											},
											expiresAt: {
												type: "string",
											},
											organizationName: {
												type: "string",
											},
											organizationSlug: {
												type: "string",
											},
											inviterEmail: {
												type: "string",
											},
										},
										required: [
											"id",
											"email",
											"role",
											"organizationId",
											"inviterId",
											"status",
											"expiresAt",
											"organizationName",
											"organizationSlug",
											"inviterEmail",
										],
									},
								},
							},
						},
					},
				},
			},
		},
		async (ctx) => {
			const session = await getSessionFromCtx(ctx);
			if (!session) {
				throw APIError.fromStatus("UNAUTHORIZED", {
					message: "Not authenticated",
				});
			}
			const adapter = getOrgAdapter<O>(ctx.context, options);
			const invitation = await adapter.findInvitationById(ctx.query.id);
			if (
				!invitation ||
				invitation.status !== "pending" ||
				invitation.expiresAt < new Date()
			) {
				throw APIError.from(
					"BAD_REQUEST",
					ORGANIZATION_ERROR_CODES.INVITATION_NOT_FOUND,
				);
			}
			if (invitation.email.toLowerCase() !== session.user.email.toLowerCase()) {
				throw APIError.from(
					"FORBIDDEN",
					ORGANIZATION_ERROR_CODES.YOU_ARE_NOT_THE_RECIPIENT_OF_THE_INVITATION,
				);
			}
			if (
				shouldRequireVerifiedEmailForInvitationIdAction({
					organizationOptions: ctx.context.orgOptions,
					advancedGenerateId: getAdvancedGenerateId(
						ctx.context.options.advanced,
					),
					databaseGenerateId:
						ctx.context.options.advanced?.database?.generateId,
				}) &&
				!session.user.emailVerified
			) {
				throw APIError.from(
					"FORBIDDEN",
					ORGANIZATION_ERROR_CODES.EMAIL_VERIFICATION_REQUIRED_FOR_INVITATION,
				);
			}
			const organization = await adapter.findOrganizationById(
				invitation.organizationId,
			);
			if (!organization) {
				throw APIError.from(
					"BAD_REQUEST",
					ORGANIZATION_ERROR_CODES.ORGANIZATION_NOT_FOUND,
				);
			}
			const member = await adapter.findMemberByOrgId({
				userId: invitation.inviterId,
				organizationId: invitation.organizationId,
			});
			if (!member) {
				throw APIError.from(
					"BAD_REQUEST",
					ORGANIZATION_ERROR_CODES.INVITER_IS_NO_LONGER_A_MEMBER_OF_THE_ORGANIZATION,
				);
			}

			return ctx.json({
				...filterOutputFields(
					invitation,
					options?.schema?.invitation?.additionalFields,
				),
				organizationName: organization.name,
				organizationSlug: organization.slug,
				inviterEmail: member.user.email,
			});
		},
	);

const listInvitationQuerySchema = z
	.object({
		organizationId: z
			.string()
			.meta({
				description: "The ID of the organization to list invitations for",
			})
			.optional(),
	})
	.optional();

export const listInvitations = <O extends OrganizationOptions>(options: O) =>
	createAuthEndpoint(
		"/organization/list-invitations",
		{
			method: "GET",
			requireHeaders: true,
			use: [orgMiddleware, orgSessionMiddleware],
			query: listInvitationQuerySchema,
		},
		async (ctx) => {
			const session = await getSessionFromCtx(ctx);
			if (!session) {
				throw APIError.fromStatus("UNAUTHORIZED", {
					message: "Not authenticated",
				});
			}
			const orgId =
				ctx.query?.organizationId || session.session.activeOrganizationId;
			if (!orgId) {
				throw APIError.fromStatus("BAD_REQUEST", {
					message: "Organization ID is required",
				});
			}
			const adapter = getOrgAdapter<O>(ctx.context, options);
			const isMember = await adapter.findMemberByOrgId({
				userId: session.user.id,
				organizationId: orgId,
			});
			if (!isMember) {
				throw APIError.fromStatus("FORBIDDEN", {
					message: "You are not a member of this organization",
				});
			}
			const canList = await canViewInvitations(
				{
					role: isMember.role,
					options: ctx.context.orgOptions,
					organizationId: orgId,
				},
				ctx,
			);
			if (!canList) {
				throw APIError.from(
					"FORBIDDEN",
					ORGANIZATION_ERROR_CODES.YOU_ARE_NOT_ALLOWED_TO_LIST_INVITATIONS,
				);
			}
			const invitations = await adapter.listInvitations({
				organizationId: orgId,
			});
			return ctx.json(
				withoutCreatorRoleInvitations(invitations, {
					role: isMember.role,
					options: ctx.context.orgOptions,
				}).map((invitation) =>
					filterOutputFields(
						invitation,
						options?.schema?.invitation?.additionalFields,
					),
				),
			);
		},
	);

/**
 * List all invitations a user has received
 */
export const listUserInvitations = <O extends OrganizationOptions>(
	options: O,
) =>
	createAuthEndpoint(
		"/organization/list-user-invitations",
		{
			method: "GET",
			use: [orgMiddleware],
			query: z
				.object({
					email: z
						.string()
						.meta({
							description:
								"The email of the user to list invitations for. This only works for server side API calls.",
						})
						.optional(),
				})
				.optional(),
			metadata: {
				openapi: {
					description: "List all invitations a user has received",
					responses: {
						"200": {
							description: "Success",
							content: {
								"application/json": {
									schema: {
										type: "array",
										items: {
											type: "object",
											properties: {
												id: {
													type: "string",
												},
												email: {
													type: "string",
												},
												role: {
													type: "string",
												},
												organizationId: {
													type: "string",
												},
												organizationName: {
													type: "string",
												},
												inviterId: {
													type: "string",
													description:
														"The ID of the user who created the invitation",
												},
												teamId: {
													type: "string",
													description:
														"The ID of the team associated with the invitation",
													nullable: true,
												},
												status: {
													type: "string",
												},
												expiresAt: {
													type: "string",
												},
												createdAt: {
													type: "string",
												},
											},
											required: [
												"id",
												"email",
												"role",
												"organizationId",
												"organizationName",
												"inviterId",
												"status",
												"expiresAt",
												"createdAt",
											],
										},
									},
								},
							},
						},
					},
				},
			},
		},
		async (ctx) => {
			const session = await getSessionFromCtx(ctx);

			if (ctx.request && ctx.query?.email) {
				throw APIError.fromStatus("BAD_REQUEST", {
					message: "User email cannot be passed for client side API calls.",
				});
			}

			// When the caller has a session, require an ownership signal stronger
			// than the email string before enumerating invitations targeted at it.
			// Server-side SDK calls without a session are trusted and skip the gate.
			if (session && !session.user.emailVerified) {
				throw APIError.from(
					"FORBIDDEN",
					ORGANIZATION_ERROR_CODES.EMAIL_VERIFICATION_REQUIRED_FOR_INVITATION,
				);
			}

			const userEmail = session?.user.email || ctx.query?.email;
			if (!userEmail) {
				throw APIError.fromStatus("BAD_REQUEST", {
					message: "Missing session headers, or email query parameter.",
				});
			}
			const adapter = getOrgAdapter<O>(ctx.context, options);

			const invitations = await adapter.listUserInvitations(userEmail);
			const pendingInvitations = invitations.filter(
				(inv) => inv.status === "pending",
			);
			return ctx.json(
				pendingInvitations.map((invitation) =>
					filterOutputFields(
						invitation,
						options?.schema?.invitation?.additionalFields,
					),
				),
			);
		},
	);
