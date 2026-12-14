import type { GenericEndpointContext } from "@better-auth/core";
import { createAuthEndpoint } from "@better-auth/core/api";
import {
	getCurrentAdapter,
	queueAfterTransactionHook,
	runWithTransaction,
} from "@better-auth/core/context";
import type { DBFieldAttribute } from "@better-auth/core/db";
import type { DBAdapter, Where } from "@better-auth/core/db/adapter";
import { findAllPages, isUniqueViolation } from "@better-auth/core/db/internal";
import { APIError } from "@better-auth/core/error";
import { filterOutputFields } from "@better-auth/core/utils/db";
import { isAPIError } from "@better-auth/core/utils/is-api-error";
import * as z from "zod";
import type {
	FieldAttributeToObject,
	InferAdditionalFieldsFromPluginOptions,
	RemoveFieldsWithReturnedFalse,
} from "../../../db";
import { toZodSchema } from "../../../db";
import type { User } from "../../../types";
import type { AccessControl } from "../../access";
import {
	deleteRowsByIds,
	hasConflictingRowAfterUniqueViolation,
	hasOtherRow,
} from "../adapter";
import { orgSessionMiddleware } from "../call";
import { ORGANIZATION_ERROR_CODES } from "../error-codes";
import {
	canonicalizePermissions,
	hasPermission,
	invalidateOrganizationRoleCache,
	rolePermissionsSchema,
} from "../has-permission";
import { parseRoleList } from "../roles";
import type { Member, OrganizationRole } from "../schema";
import type { OrganizationOptions } from "../types";

type IsExactlyEmptyObject<T> = keyof T extends never // no keys
	? T extends {} // is assignable to {}
		? {} extends T
			? true
			: false // and {} is assignable to it
		: false
	: false;

// Role columns are read through parseRoleList, so a name must read back as itself.
const normalizeRoleName = (role: string) => {
	const roleName = role.trim().toLowerCase();
	const roleList = parseRoleList(roleName);
	if (roleList.length !== 1 || roleList[0] !== roleName) {
		throw APIError.from(
			"BAD_REQUEST",
			ORGANIZATION_ERROR_CODES.INVALID_ROLE_NAME,
		);
	}
	return roleName;
};
const DEFAULT_MAXIMUM_ROLES_PER_ORGANIZATION = Number.POSITIVE_INFINITY;

function getCanonicalPermissionSignature(
	rawPermission: unknown,
): string | null {
	try {
		const parsed: unknown =
			typeof rawPermission === "string"
				? JSON.parse(rawPermission)
				: (rawPermission ?? {});
		const result = rolePermissionsSchema.safeParse(parsed);
		if (!result.success) {
			return null;
		}
		return canonicalizePermissions(result.data);
	} catch {
		return null;
	}
}

function buildPortableScalarWhere(
	fields: Record<string, unknown>,
	additionalFieldDefs?: Record<string, DBFieldAttribute>,
): Where[] {
	const guards: Where[] = [];
	for (const [field, value] of Object.entries(fields)) {
		if (additionalFieldDefs?.[field]?.transform) {
			continue;
		}
		if (
			typeof value === "string" ||
			typeof value === "number" ||
			typeof value === "boolean"
		) {
			guards.push({ field, value });
		}
	}
	return guards;
}

const getAdditionalFields = <
	O extends OrganizationOptions,
	AllPartial extends boolean = false,
>(
	options: O,
	shouldBePartial: AllPartial = false as AllPartial,
) => {
	const additionalFields =
		options?.schema?.organizationRole?.additionalFields || {};
	if (shouldBePartial) {
		for (const field of Object.values(additionalFields)) {
			field.required = false;
		}
	}
	const additionalFieldsSchema = toZodSchema({
		fields: additionalFields,
		isClientSide: true,
	});
	type AdditionalFields = AllPartial extends true
		? Partial<InferAdditionalFieldsFromPluginOptions<"organizationRole", O>>
		: InferAdditionalFieldsFromPluginOptions<"organizationRole", O>;
	type ReturnAdditionalFields = O["schema"] extends {
		organizationRole?: {
			additionalFields: infer Field extends Record<string, DBFieldAttribute>;
		};
	}
		? FieldAttributeToObject<RemoveFieldsWithReturnedFalse<Field>>
		: {};

	return {
		additionalFieldsSchema,
		$AdditionalFields: {} as AdditionalFields,
		$ReturnAdditionalFields: {} as ReturnAdditionalFields,
	};
};

const baseCreateOrgRoleSchema = z.object({
	organizationId: z.string().optional().meta({
		description:
			"The id of the organization to create the role in. If not provided, the user's active organization will be used.",
	}),
	role: z.string().meta({
		description: "The name of the role to create",
	}),
	permission: z.record(z.string(), z.array(z.string())).meta({
		description: "The permission to assign to the role",
	}),
});

export const createOrgRole = <O extends OrganizationOptions>(options: O) => {
	const { additionalFieldsSchema, $AdditionalFields, $ReturnAdditionalFields } =
		getAdditionalFields<O>(options, false);
	type AdditionalFields = typeof $AdditionalFields;
	type ReturnAdditionalFields = typeof $ReturnAdditionalFields;

	return createAuthEndpoint(
		"/organization/create-role",
		{
			method: "POST",
			body: baseCreateOrgRoleSchema.safeExtend({
				additionalFields: z
					.object({ ...additionalFieldsSchema.shape })
					.optional(),
			}),
			metadata: {
				$Infer: {
					body: {} as {
						organizationId?: string | undefined;
						role: string;
						permission: Record<string, string[]>;
					} & (IsExactlyEmptyObject<AdditionalFields> extends true
						? { additionalFields?: {} | undefined }
						: { additionalFields: AdditionalFields }),
				},
			},
			requireHeaders: true,
			use: [orgSessionMiddleware],
		},
		async (ctx) => {
			const { session, user } = ctx.context.session;
			let roleName = ctx.body.role;
			const permission = ctx.body.permission;
			const additionalFields = ctx.body.additionalFields;

			const ac = options.ac;
			if (!ac) {
				ctx.context.logger.error(
					`[Dynamic Access Control] The organization plugin is missing a pre-defined ac instance.`,
					`\nPlease refer to the documentation here: https://better-auth.com/docs/plugins/organization#dynamic-access-control`,
				);
				throw APIError.from(
					"NOT_IMPLEMENTED",
					ORGANIZATION_ERROR_CODES.MISSING_AC_INSTANCE,
				);
			}

			// Get the organization id where the role will be created.
			// We can verify if the org id is valid and associated with the user in the next step when we try to find the member.
			const organizationId =
				ctx.body.organizationId ?? session.activeOrganizationId;
			if (!organizationId) {
				ctx.context.logger.error(
					`[Dynamic Access Control] The session is missing an active organization id to create a role. Either set an active org id, or pass an organizationId in the request body.`,
				);
				throw APIError.from(
					"BAD_REQUEST",
					ORGANIZATION_ERROR_CODES.YOU_MUST_BE_IN_AN_ORGANIZATION_TO_CREATE_A_ROLE,
				);
			}

			roleName = normalizeRoleName(roleName);

			await checkIfRoleNameIsTakenByPreDefinedRole({
				role: roleName,
				organizationId,
				options,
				ctx,
			});

			// Get the user's role associated with the organization.
			// This also serves as a check to ensure the org id is valid.
			const member = await ctx.context.adapter.findOne<Member>({
				model: "member",
				where: [
					{
						field: "organizationId",
						value: organizationId,
						operator: "eq",
						connector: "AND",
					},
					{
						field: "userId",
						value: user.id,
						operator: "eq",
						connector: "AND",
					},
				],
			});
			if (!member) {
				ctx.context.logger.error(
					`[Dynamic Access Control] The user is not a member of the organization to create a role.`,
					{
						userId: user.id,
						organizationId,
					},
				);
				throw APIError.from(
					"FORBIDDEN",
					ORGANIZATION_ERROR_CODES.YOU_ARE_NOT_A_MEMBER_OF_THIS_ORGANIZATION,
				);
			}

			const canCreateRole = await hasPermission(
				{
					options,
					organizationId,
					permissions: {
						ac: ["create"],
					},
					role: member.role,
				},
				ctx,
			);
			if (!canCreateRole) {
				ctx.context.logger.error(
					`[Dynamic Access Control] The user is not permitted to create a role. If this is unexpected, please make sure the role associated to that member has the "ac" resource with the "create" permission.`,
					{
						userId: user.id,
						organizationId,
						role: member.role,
					},
				);
				throw APIError.from(
					"FORBIDDEN",
					ORGANIZATION_ERROR_CODES.YOU_ARE_NOT_ALLOWED_TO_CREATE_A_ROLE,
				);
			}

			const maximumRolesPerOrganization =
				typeof options.dynamicAccessControl?.maximumRolesPerOrganization ===
				"function"
					? await options.dynamicAccessControl.maximumRolesPerOrganization(
							organizationId,
						)
					: (options.dynamicAccessControl?.maximumRolesPerOrganization ??
						DEFAULT_MAXIMUM_ROLES_PER_ORGANIZATION);
			const rolesInDB = await ctx.context.adapter.count({
				model: "organizationRole",
				where: [
					{
						field: "organizationId",
						value: organizationId,
						operator: "eq",
						connector: "AND",
					},
				],
			});
			if (rolesInDB >= maximumRolesPerOrganization) {
				ctx.context.logger.error(
					`[Dynamic Access Control] Failed to create a new role, the organization has too many roles. Maximum allowed roles is ${maximumRolesPerOrganization}.`,
					{
						organizationId,
						maximumRolesPerOrganization,
						rolesInDB,
					},
				);
				throw APIError.from(
					"BAD_REQUEST",
					ORGANIZATION_ERROR_CODES.TOO_MANY_ROLES,
				);
			}

			await checkForInvalidResources({ ac, ctx, permission });

			await checkIfMemberHasPermission({
				ctx,
				member,
				options,
				organizationId,
				permissionRequired: permission,
				user,
				action: "create",
			});

			await checkIfRoleNameIsTakenByRoleInDB({
				ctx,
				organizationId,
				role: roleName,
			});

			const newRole = ac.newRole(permission);
			const baseAdapter = ctx.context.adapter;
			const adapter = await getCurrentAdapter(baseAdapter);

			let newRoleInDB: Omit<OrganizationRole, "permission"> & {
				permission: string;
			};
			try {
				newRoleInDB = await adapter.create<
					Omit<OrganizationRole, "permission"> & { permission: string }
				>({
					model: "organizationRole",
					data: {
						createdAt: new Date(),
						organizationId,
						permission: JSON.stringify(permission),
						role: roleName,
						...additionalFields,
					},
				});
			} catch (error) {
				if (
					isUniqueViolation(error) &&
					(await hasConflictingRowAfterUniqueViolation(adapter, {
						model: "organizationRole",
						where: [
							{ field: "organizationId", value: organizationId },
							{ field: "role", value: roleName },
						],
					}))
				) {
					throw APIError.from(
						"BAD_REQUEST",
						ORGANIZATION_ERROR_CODES.ROLE_NAME_IS_ALREADY_TAKEN,
					);
				}
				throw error;
			}

			if (newRoleInDB) {
				const storedRoleName = newRoleInDB.role;
				const reconcile = async (
					targetAdapter: Pick<DBAdapter, "findMany" | "deleteMany">,
				) => {
					if (
						await hasOtherRow(targetAdapter, {
							model: "organizationRole",
							where: [
								{ field: "organizationId", value: organizationId },
								{ field: "role", value: storedRoleName },
							],
							id: newRoleInDB.id,
						})
					) {
						await targetAdapter.deleteMany({
							model: "organizationRole",
							where: [
								{ field: "id", value: newRoleInDB.id },
								{ field: "organizationId", value: organizationId },
								{ field: "role", value: storedRoleName },
							],
						});
						throw APIError.from(
							"BAD_REQUEST",
							ORGANIZATION_ERROR_CODES.ROLE_NAME_IS_ALREADY_TAKEN,
						);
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
			}

			await invalidateOrganizationRoleCache(ctx, options, organizationId);

			const data = filterOutputFields(
				{
					...newRoleInDB,
					permission,
				},
				options?.schema?.organizationRole?.additionalFields,
			) as OrganizationRole & ReturnAdditionalFields;
			return ctx.json({
				success: true,
				roleData: data,
				statements: newRole.statements,
			});
		},
	);
};

const deleteOrgRoleBodySchema = z
	.object({
		organizationId: z.string().optional().meta({
			description:
				"The id of the organization to create the role in. If not provided, the user's active organization will be used.",
		}),
	})
	.and(
		z.union([
			z.object({
				roleName: z.string().nonempty().meta({
					description: "The name of the role to delete",
				}),
			}),
			z.object({
				roleId: z.string().nonempty().meta({
					description: "The id of the role to delete",
				}),
			}),
		]),
	);

export const deleteOrgRole = <O extends OrganizationOptions>(options: O) => {
	return createAuthEndpoint(
		"/organization/delete-role",
		{
			method: "POST",
			body: deleteOrgRoleBodySchema,
			requireHeaders: true,
			use: [orgSessionMiddleware],
			metadata: {
				$Infer: {
					body: {} as {
						roleName?: string | undefined;
						roleId?: string | undefined;
						organizationId?: string | undefined;
					},
				},
			},
		},
		async (ctx) => {
			const { session, user } = ctx.context.session;

			const organizationId =
				ctx.body.organizationId ?? session.activeOrganizationId;
			if (!organizationId) {
				ctx.context.logger.error(
					`[Dynamic Access Control] The session is missing an active organization id to delete a role. Either set an active org id, or pass an organizationId in the request body.`,
				);
				throw APIError.from(
					"BAD_REQUEST",
					ORGANIZATION_ERROR_CODES.NO_ACTIVE_ORGANIZATION,
				);
			}

			const member = await ctx.context.adapter.findOne<Member>({
				model: "member",
				where: [
					{
						field: "organizationId",
						value: organizationId,
						operator: "eq",
						connector: "AND",
					},
					{
						field: "userId",
						value: user.id,
						operator: "eq",
						connector: "AND",
					},
				],
			});
			if (!member) {
				ctx.context.logger.error(
					`[Dynamic Access Control] The user is not a member of the organization to delete a role.`,
					{
						userId: user.id,
						organizationId,
					},
				);
				throw APIError.from(
					"FORBIDDEN",
					ORGANIZATION_ERROR_CODES.YOU_ARE_NOT_A_MEMBER_OF_THIS_ORGANIZATION,
				);
			}

			const canDeleteRole = await hasPermission(
				{
					options,
					organizationId,
					permissions: {
						ac: ["delete"],
					},
					role: member.role,
				},
				ctx,
			);
			if (!canDeleteRole) {
				ctx.context.logger.error(
					`[Dynamic Access Control] The user is not permitted to delete a role. If this is unexpected, please make sure the role associated to that member has the "ac" resource with the "delete" permission.`,
					{
						userId: user.id,
						organizationId,
						role: member.role,
					},
				);
				throw APIError.from(
					"FORBIDDEN",
					ORGANIZATION_ERROR_CODES.YOU_ARE_NOT_ALLOWED_TO_DELETE_A_ROLE,
				);
			}

			const defaultRoles = options.roles
				? Object.keys(options.roles)
				: ["owner", "admin", "member"];
			if (ctx.body.roleName) {
				const roleName = ctx.body.roleName;
				if (
					defaultRoles.includes(roleName) ||
					defaultRoles.includes(roleName.trim().toLowerCase())
				) {
					ctx.context.logger.error(
						`[Dynamic Access Control] Cannot delete a pre-defined role.`,
						{
							roleName,
							organizationId,
							defaultRoles,
						},
					);
					throw APIError.from(
						"BAD_REQUEST",
						ORGANIZATION_ERROR_CODES.CANNOT_DELETE_A_PRE_DEFINED_ROLE,
					);
				}
			}

			let condition: Where;
			if (ctx.body.roleName) {
				condition = {
					field: "role",
					value: ctx.body.roleName,
					operator: "eq",
					connector: "AND",
				};
			} else if (ctx.body.roleId) {
				condition = {
					field: "id",
					value: ctx.body.roleId,
					operator: "eq",
					connector: "AND",
				};
			} else {
				// shouldn't be able to reach here given the schema validation.
				// But just in case, throw an error.
				ctx.context.logger.error(
					`[Dynamic Access Control] The role name/id is not provided in the request body.`,
				);
				throw APIError.from(
					"BAD_REQUEST",
					ORGANIZATION_ERROR_CODES.ROLE_NOT_FOUND,
				);
			}
			const existingRoleInDB =
				await ctx.context.adapter.findOne<OrganizationRole>({
					model: "organizationRole",
					where: [
						{
							field: "organizationId",
							value: organizationId,
							operator: "eq",
							connector: "AND",
						},
						condition,
					],
				});
			if (!existingRoleInDB) {
				ctx.context.logger.error(
					`[Dynamic Access Control] The role name/id does not exist in the database.`,
					{
						...("roleName" in ctx.body
							? { roleName: ctx.body.roleName }
							: { roleId: ctx.body.roleId }),
						organizationId,
					},
				);
				throw APIError.from(
					"BAD_REQUEST",
					ORGANIZATION_ERROR_CODES.ROLE_NOT_FOUND,
				);
			}

			// Check if any members are assigned to this role
			const roleToDelete = existingRoleInDB.role;
			const defaultPageSize =
				ctx.context.options.advanced?.database?.defaultFindManyLimit;
			const currentAdapter = await getCurrentAdapter(ctx.context.adapter);
			const matchingRoles = await findAllPages<OrganizationRole>(
				currentAdapter,
				{
					model: "organizationRole",
					where: [
						{ field: "organizationId", value: organizationId },
						{ field: "role", value: roleToDelete },
					],
				},
				{ defaultPageSize },
			);
			const roleIds = [existingRoleInDB.id, ...matchingRoles.map((r) => r.id)];

			const members = await findAllPages<Member>(
				currentAdapter,
				{
					model: "member",
					where: [
						{
							field: "organizationId",
							value: organizationId,
							operator: "eq",
							connector: "AND",
						},
						{
							field: "role",
							value: roleToDelete,
							operator: "contains",
						},
					],
				},
				{ defaultPageSize },
			);
			const memberWithRole = members.find((member) => {
				return parseRoleList(member.role).includes(roleToDelete);
			});
			if (memberWithRole) {
				ctx.context.logger.error(
					`[Dynamic Access Control] Cannot delete a role that is assigned to members.`,
					{
						role: existingRoleInDB.role,
						organizationId,
					},
				);
				throw APIError.from(
					"BAD_REQUEST",
					ORGANIZATION_ERROR_CODES.ROLE_IS_ASSIGNED_TO_MEMBERS,
				);
			}

			await deleteRowsByIds(currentAdapter, "organizationRole", roleIds, [
				{
					field: "organizationId",
					value: organizationId,
					operator: "eq",
					connector: "AND",
				},
				{
					field: "role",
					value: roleToDelete,
					operator: "eq",
					connector: "AND",
				},
			]);

			await invalidateOrganizationRoleCache(ctx, options, organizationId);

			return ctx.json({
				success: true,
			});
		},
	);
};

const listOrgRolesQuerySchema = z
	.object({
		organizationId: z.string().optional().meta({
			description:
				"The id of the organization to list roles for. If not provided, the user's active organization will be used.",
		}),
	})
	.optional();

export const listOrgRoles = <O extends OrganizationOptions>(options: O) => {
	const { $ReturnAdditionalFields } = getAdditionalFields<O>(options, false);
	type ReturnAdditionalFields = typeof $ReturnAdditionalFields;

	return createAuthEndpoint(
		"/organization/list-roles",
		{
			method: "GET",
			requireHeaders: true,
			use: [orgSessionMiddleware],
			query: listOrgRolesQuerySchema,
		},
		async (ctx) => {
			const { session, user } = ctx.context.session;

			const organizationId =
				ctx.query?.organizationId ?? session.activeOrganizationId;
			if (!organizationId) {
				ctx.context.logger.error(
					`[Dynamic Access Control] The session is missing an active organization id to list roles. Either set an active org id, or pass an organizationId in the request query.`,
				);
				throw APIError.from(
					"BAD_REQUEST",
					ORGANIZATION_ERROR_CODES.NO_ACTIVE_ORGANIZATION,
				);
			}

			const member = await ctx.context.adapter.findOne<Member>({
				model: "member",
				where: [
					{
						field: "organizationId",
						value: organizationId,
						operator: "eq",
						connector: "AND",
					},
					{
						field: "userId",
						value: user.id,
						operator: "eq",
						connector: "AND",
					},
				],
			});
			if (!member) {
				ctx.context.logger.error(
					`[Dynamic Access Control] The user is not a member of the organization to list roles.`,
					{
						userId: user.id,
						organizationId,
					},
				);
				throw APIError.from(
					"FORBIDDEN",
					ORGANIZATION_ERROR_CODES.YOU_ARE_NOT_A_MEMBER_OF_THIS_ORGANIZATION,
				);
			}

			const canListRoles = await hasPermission(
				{
					options,
					organizationId,
					permissions: {
						ac: ["read"],
					},
					role: member.role,
				},
				ctx,
			);
			if (!canListRoles) {
				ctx.context.logger.error(
					`[Dynamic Access Control] The user is not permitted to list roles.`,
					{
						userId: user.id,
						organizationId,
						role: member.role,
					},
				);
				throw APIError.from(
					"FORBIDDEN",
					ORGANIZATION_ERROR_CODES.YOU_ARE_NOT_ALLOWED_TO_LIST_A_ROLE,
				);
			}

			let roles = await findAllPages<OrganizationRole & ReturnAdditionalFields>(
				ctx.context.adapter,
				{
					model: "organizationRole",
					where: [
						{
							field: "organizationId",
							value: organizationId,
							operator: "eq",
							connector: "AND",
						},
					],
				},
				{
					defaultPageSize:
						ctx.context.options.advanced?.database?.defaultFindManyLimit,
				},
			);

			roles = roles.map(
				(x) =>
					filterOutputFields(
						{
							...x,
							permission: JSON.parse(x.permission as never as string),
						},
						options?.schema?.organizationRole?.additionalFields,
					) as OrganizationRole & ReturnAdditionalFields,
			);

			return ctx.json(roles);
		},
	);
};

const getOrgRoleQuerySchema = z
	.object({
		organizationId: z.string().optional().meta({
			description:
				"The id of the organization to read a role for. If not provided, the user's active organization will be used.",
		}),
	})
	.and(
		z.union([
			z.object({
				roleName: z.string().nonempty().meta({
					description: "The name of the role to read",
				}),
			}),
			z.object({
				roleId: z.string().nonempty().meta({
					description: "The id of the role to read",
				}),
			}),
		]),
	)
	.optional();

export const getOrgRole = <O extends OrganizationOptions>(options: O) => {
	const { $ReturnAdditionalFields } = getAdditionalFields<O>(options, false);
	type ReturnAdditionalFields = typeof $ReturnAdditionalFields;
	return createAuthEndpoint(
		"/organization/get-role",
		{
			method: "GET",
			requireHeaders: true,
			use: [orgSessionMiddleware],
			query: getOrgRoleQuerySchema,
			metadata: {
				$Infer: {
					query: {} as {
						organizationId?: string | undefined;
						roleName?: string | undefined;
						roleId?: string | undefined;
					},
				},
			},
		},
		async (ctx) => {
			const { session, user } = ctx.context.session;

			const organizationId =
				ctx.query?.organizationId ?? session.activeOrganizationId;
			if (!organizationId) {
				ctx.context.logger.error(
					`[Dynamic Access Control] The session is missing an active organization id to read a role. Either set an active org id, or pass an organizationId in the request query.`,
				);
				throw APIError.from(
					"BAD_REQUEST",
					ORGANIZATION_ERROR_CODES.NO_ACTIVE_ORGANIZATION,
				);
			}

			const member = await ctx.context.adapter.findOne<Member>({
				model: "member",
				where: [
					{
						field: "organizationId",
						value: organizationId,
						operator: "eq",
						connector: "AND",
					},
					{
						field: "userId",
						value: user.id,
						operator: "eq",
						connector: "AND",
					},
				],
			});
			if (!member) {
				ctx.context.logger.error(
					`[Dynamic Access Control] The user is not a member of the organization to read a role.`,
					{
						userId: user.id,
						organizationId,
					},
				);
				throw APIError.from(
					"FORBIDDEN",
					ORGANIZATION_ERROR_CODES.YOU_ARE_NOT_A_MEMBER_OF_THIS_ORGANIZATION,
				);
			}

			const canListRoles = await hasPermission(
				{
					options,
					organizationId,
					permissions: {
						ac: ["read"],
					},
					role: member.role,
				},
				ctx,
			);
			if (!canListRoles) {
				ctx.context.logger.error(
					`[Dynamic Access Control] The user is not permitted to read a role.`,
					{
						userId: user.id,
						organizationId,
						role: member.role,
					},
				);
				throw APIError.from(
					"FORBIDDEN",
					ORGANIZATION_ERROR_CODES.YOU_ARE_NOT_ALLOWED_TO_READ_A_ROLE,
				);
			}

			let condition: Where;
			if (ctx.query.roleName) {
				condition = {
					field: "role",
					value: ctx.query.roleName,
					operator: "eq",
					connector: "AND",
				};
			} else if (ctx.query.roleId) {
				condition = {
					field: "id",
					value: ctx.query.roleId,
					operator: "eq",
					connector: "AND",
				};
			} else {
				// shouldn't be able to reach here given the schema validation.
				// But just in case, throw an error.
				ctx.context.logger.error(
					`[Dynamic Access Control] The role name/id is not provided in the request query.`,
				);
				throw APIError.from(
					"BAD_REQUEST",
					ORGANIZATION_ERROR_CODES.ROLE_NOT_FOUND,
				);
			}
			const role = await ctx.context.adapter.findOne<OrganizationRole>({
				model: "organizationRole",
				where: [
					{
						field: "organizationId",
						value: organizationId,
						operator: "eq",
						connector: "AND",
					},
					condition,
				],
			});
			if (!role) {
				ctx.context.logger.error(
					`[Dynamic Access Control] The role name/id does not exist in the database.`,
					{
						...("roleName" in ctx.query
							? { roleName: ctx.query.roleName }
							: { roleId: ctx.query.roleId }),
						organizationId,
					},
				);
				throw APIError.from(
					"BAD_REQUEST",
					ORGANIZATION_ERROR_CODES.ROLE_NOT_FOUND,
				);
			}

			role.permission = JSON.parse(role.permission as never as string);

			return ctx.json(
				filterOutputFields(
					role,
					options?.schema?.organizationRole?.additionalFields,
				) as OrganizationRole & ReturnAdditionalFields,
			);
		},
	);
};

const roleNameOrIdSchema = z.union([
	z.object({
		roleName: z.string().nonempty().meta({
			description: "The name of the role to update",
		}),
	}),
	z.object({
		roleId: z.string().nonempty().meta({
			description: "The id of the role to update",
		}),
	}),
]);

export const updateOrgRole = <O extends OrganizationOptions>(options: O) => {
	const { additionalFieldsSchema, $AdditionalFields, $ReturnAdditionalFields } =
		getAdditionalFields<O, true>(options, true);
	type AdditionalFields = typeof $AdditionalFields;
	type ReturnAdditionalFields = typeof $ReturnAdditionalFields;

	return createAuthEndpoint(
		"/organization/update-role",
		{
			method: "POST",
			body: z
				.object({
					organizationId: z.string().optional().meta({
						description:
							"The id of the organization to update the role in. If not provided, the user's active organization will be used.",
					}),
					data: z.object({
						permission: z
							.record(z.string(), z.array(z.string()))
							.optional()
							.meta({
								description: "The permission to update the role with",
							}),
						roleName: z.string().optional().meta({
							description: "The name of the role to update",
						}),
						...additionalFieldsSchema.shape,
					}),
				})
				.and(roleNameOrIdSchema),
			metadata: {
				$Infer: {
					body: {} as {
						organizationId?: string | undefined;
						data: {
							permission?: Record<string, string[]> | undefined;
							roleName?: string | undefined;
						} & AdditionalFields;
						roleName?: string | undefined;
						roleId?: string | undefined;
					},
				},
			},
			requireHeaders: true,
			use: [orgSessionMiddleware],
		},
		async (ctx) => {
			const { session, user } = ctx.context.session;

			const ac = options.ac;
			if (!ac) {
				ctx.context.logger.error(
					`[Dynamic Access Control] The organization plugin is missing a pre-defined ac instance.`,
					`\nPlease refer to the documentation here: https://better-auth.com/docs/plugins/organization#dynamic-access-control`,
				);
				throw APIError.from(
					"NOT_IMPLEMENTED",
					ORGANIZATION_ERROR_CODES.MISSING_AC_INSTANCE,
				);
			}

			const organizationId =
				ctx.body.organizationId ?? session.activeOrganizationId;
			if (!organizationId) {
				ctx.context.logger.error(
					`[Dynamic Access Control] The session is missing an active organization id to update a role. Either set an active org id, or pass an organizationId in the request body.`,
				);
				throw APIError.from(
					"BAD_REQUEST",
					ORGANIZATION_ERROR_CODES.NO_ACTIVE_ORGANIZATION,
				);
			}

			const member = await ctx.context.adapter.findOne<Member>({
				model: "member",
				where: [
					{
						field: "organizationId",
						value: organizationId,
						operator: "eq",
						connector: "AND",
					},
					{
						field: "userId",
						value: user.id,
						operator: "eq",
						connector: "AND",
					},
				],
			});
			if (!member) {
				ctx.context.logger.error(
					`[Dynamic Access Control] The user is not a member of the organization to update a role.`,
					{
						userId: user.id,
						organizationId,
					},
				);
				throw APIError.from(
					"FORBIDDEN",
					ORGANIZATION_ERROR_CODES.YOU_ARE_NOT_A_MEMBER_OF_THIS_ORGANIZATION,
				);
			}

			const canUpdateRole = await hasPermission(
				{
					options,
					organizationId,
					role: member.role,
					permissions: {
						ac: ["update"],
					},
				},
				ctx,
			);
			if (!canUpdateRole) {
				ctx.context.logger.error(
					`[Dynamic Access Control] The user is not permitted to update a role.`,
				);
				throw APIError.from(
					"FORBIDDEN",
					ORGANIZATION_ERROR_CODES.YOU_ARE_NOT_ALLOWED_TO_UPDATE_A_ROLE,
				);
			}

			const baseAdapter = ctx.context.adapter;
			const outerAdapter = await getCurrentAdapter(baseAdapter);

			let condition: Where;
			if (ctx.body.roleName) {
				condition = {
					field: "role",
					value: ctx.body.roleName,
					operator: "eq",
					connector: "AND",
				};
			} else if (ctx.body.roleId) {
				condition = {
					field: "id",
					value: ctx.body.roleId,
					operator: "eq",
					connector: "AND",
				};
			} else {
				// shouldn't be able to reach here given the schema validation.
				// But just in case, throw an error.
				ctx.context.logger.error(
					`[Dynamic Access Control] The role name/id is not provided in the request body.`,
				);
				throw APIError.from(
					"BAD_REQUEST",
					ORGANIZATION_ERROR_CODES.ROLE_NOT_FOUND,
				);
			}
			const role = await outerAdapter.findOne<OrganizationRole>({
				model: "organizationRole",
				where: [
					{
						field: "organizationId",
						value: organizationId,
						operator: "eq",
						connector: "AND",
					},
					condition,
				],
			});
			if (!role) {
				ctx.context.logger.error(
					`[Dynamic Access Control] The role name/id does not exist in the database.`,
					{
						...("roleName" in ctx.body
							? { roleName: ctx.body.roleName }
							: { roleId: ctx.body.roleId }),
						organizationId,
					},
				);
				throw APIError.from(
					"BAD_REQUEST",
					ORGANIZATION_ERROR_CODES.ROLE_NOT_FOUND,
				);
			}
			const previousRoleName = role.role;
			const parsedOriginalPermission =
				typeof role.permission === "string"
					? JSON.parse(role.permission)
					: role.permission;

			const {
				permission: _,
				roleName: __,
				...additionalFields
			} = ctx.body.data;
			const definedAdditionalFields = Object.fromEntries(
				Object.entries(additionalFields).filter(
					([, value]) => value !== undefined,
				),
			);

			const updateData: Partial<OrganizationRole> = {
				...definedAdditionalFields,
			};

			if (ctx.body.data.permission) {
				const newPermission = ctx.body.data.permission;

				await checkForInvalidResources({ ac, ctx, permission: newPermission });

				await checkIfMemberHasPermission({
					ctx,
					member,
					options,
					organizationId,
					permissionRequired: newPermission,
					user,
					action: "update",
				});

				updateData.permission = newPermission;
			}
			let newRoleName: string | undefined;
			if (ctx.body.data.roleName) {
				newRoleName = normalizeRoleName(ctx.body.data.roleName);

				await checkIfRoleNameIsTakenByPreDefinedRole({
					role: newRoleName,
					organizationId,
					options,
					ctx,
				});
				await checkIfRoleNameIsTakenByRoleInDB({
					role: newRoleName,
					organizationId,
					ctx,
					adapter: outerAdapter,
				});

				updateData.role = newRoleName;
			}

			// -----
			// Apply the updates
			const targetRawPermission = updateData.permission
				? JSON.stringify(updateData.permission)
				: undefined;
			const nonRenameUpdate: Record<string, unknown> = {
				...definedAdditionalFields,
				...(targetRawPermission !== undefined
					? { permission: targetRawPermission }
					: {}),
			};
			const roleAdditionalFieldDefs =
				options?.schema?.organizationRole?.additionalFields;
			const updateTimestamp = new Date();
			let resolvedRole: OrganizationRole = role;
			let didMutate = false;

			try {
				if (newRoleName !== undefined) {
					const targetName = newRoleName;
					const defaultPageSize =
						ctx.context.options.advanced?.database?.defaultFindManyLimit;

					const inspectMatchingRoles = async (
						targetAdapter: Pick<DBAdapter, "findMany">,
					) => {
						const matchingRoles = await findAllPages<OrganizationRole>(
							targetAdapter,
							{
								model: "organizationRole",
								where: [
									{ field: "organizationId", value: organizationId },
									{ field: "role", value: previousRoleName },
								],
							},
							{ defaultPageSize },
						);
						const canonicalRole =
							"roleId" in ctx.body && ctx.body.roleId
								? matchingRoles.find(
										(candidate) => String(candidate.id) === String(role.id),
									)
								: matchingRoles[0];
						if (!canonicalRole) {
							throw APIError.from(
								"BAD_REQUEST",
								ORGANIZATION_ERROR_CODES.ROLE_NOT_FOUND,
							);
						}
						const siblings = matchingRoles.filter(
							(candidate) => String(candidate.id) !== String(canonicalRole.id),
						);
						if (siblings.length > 0) {
							const canonicalSignature = getCanonicalPermissionSignature(
								canonicalRole.permission,
							);
							const hasConflictingSibling =
								canonicalSignature === null ||
								siblings.some(
									(candidate) =>
										getCanonicalPermissionSignature(candidate.permission) !==
										canonicalSignature,
								);
							if (hasConflictingSibling) {
								throw APIError.from(
									"BAD_REQUEST",
									ORGANIZATION_ERROR_CODES.CONFLICTING_DUPLICATE_ROLE_DEFINITIONS,
								);
							}
						}
						return { canonicalRole, siblings };
					};

					const initialSnapshot = await inspectMatchingRoles(outerAdapter);
					let lastAttemptedCanonicalId: string | undefined;

					const executeRename = async (
						targetAdapter: Pick<
							DBAdapter,
							"findMany" | "findOne" | "updateMany" | "deleteMany"
						>,
						preloadedSnapshot?: Awaited<
							ReturnType<typeof inspectMatchingRoles>
						>,
					): Promise<OrganizationRole> => {
						if (!preloadedSnapshot) {
							await checkIfRoleNameIsTakenByRoleInDB({
								role: targetName,
								organizationId,
								ctx,
								adapter: targetAdapter,
							});
						}
						const snapshot =
							preloadedSnapshot ?? (await inspectMatchingRoles(targetAdapter));
						let canonicalRole = snapshot.canonicalRole;
						const { siblings } = snapshot;
						lastAttemptedCanonicalId = canonicalRole.id;

						// Remove verified identical sibling definitions before publishing the
						// renamed role so partial cleanup failures leave the canonical role
						// untouched at its old name without creating dual active roles.
						if (siblings.length > 0) {
							const siblingsByRawPermission = new Map<
								string | undefined,
								string[]
							>();
							for (const sibling of siblings) {
								const rawPerm =
									typeof sibling.permission === "string"
										? sibling.permission
										: undefined;
								const group = siblingsByRawPermission.get(rawPerm);
								if (group) {
									group.push(sibling.id);
								} else {
									siblingsByRawPermission.set(rawPerm, [sibling.id]);
								}
							}
							didMutate = true;
							for (const [rawPerm, ids] of siblingsByRawPermission) {
								await deleteRowsByIds(targetAdapter, "organizationRole", ids, [
									{ field: "organizationId", value: organizationId },
									{ field: "role", value: previousRoleName },
									...(rawPerm !== undefined
										? [{ field: "permission", value: rawPerm }]
										: []),
								]);
							}
							if (
								await hasOtherRow(targetAdapter, {
									model: "organizationRole",
									where: [
										{ field: "organizationId", value: organizationId },
										{ field: "role", value: previousRoleName },
									],
									id: canonicalRole.id,
								})
							) {
								throw APIError.from(
									"BAD_REQUEST",
									ORGANIZATION_ERROR_CODES.CONFLICTING_DUPLICATE_ROLE_DEFINITIONS,
								);
							}
						}

						for (let attempt = 0; attempt < 3; attempt++) {
							const canonicalUpdatedAt = canonicalRole.updatedAt ?? null;
							const canonicalRawPermission =
								typeof canonicalRole.permission === "string"
									? canonicalRole.permission
									: undefined;
							const canonicalRawRecord = {
								...(canonicalRole as Record<string, unknown>),
							};

							const claimWhere: Where[] = [
								{ field: "id", value: canonicalRole.id },
								{ field: "organizationId", value: organizationId },
								{ field: "role", value: previousRoleName },
							];
							if (
								targetRawPermission !== undefined &&
								canonicalRawPermission !== undefined
							) {
								claimWhere.push({
									field: "permission",
									value: canonicalRawPermission,
								});
							}
							for (const key of Object.keys(definedAdditionalFields)) {
								if (roleAdditionalFieldDefs?.[key]?.transform) {
									continue;
								}
								const prevValue = canonicalRawRecord[key];
								if (
									typeof prevValue === "string" ||
									typeof prevValue === "number" ||
									typeof prevValue === "boolean"
								) {
									claimWhere.push({ field: key, value: prevValue });
								}
							}

							didMutate = true;
							let updatedCount: number;
							try {
								updatedCount = await targetAdapter.updateMany({
									model: "organizationRole",
									where: claimWhere,
									update: {
										...nonRenameUpdate,
										role: targetName,
										updatedAt: updateTimestamp,
									},
								});
							} catch (error) {
								if (
									isUniqueViolation(error) &&
									(await hasConflictingRowAfterUniqueViolation(targetAdapter, {
										model: "organizationRole",
										where: [
											{ field: "organizationId", value: organizationId },
											{ field: "role", value: targetName },
										],
										excludeId: canonicalRole.id,
									}))
								) {
									throw APIError.from(
										"BAD_REQUEST",
										ORGANIZATION_ERROR_CODES.ROLE_NAME_IS_ALREADY_TAKEN,
									);
								}
								throw error;
							}

							if (updatedCount === 0) {
								if (claimWhere.length === 3) {
									throw APIError.from(
										"BAD_REQUEST",
										ORGANIZATION_ERROR_CODES.ROLE_NOT_FOUND,
									);
								}
								const fresh = await targetAdapter.findOne<OrganizationRole>({
									model: "organizationRole",
									where: [
										{ field: "id", value: canonicalRole.id },
										{ field: "organizationId", value: organizationId },
										{ field: "role", value: previousRoleName },
									],
								});
								if (!fresh) {
									throw APIError.from(
										"BAD_REQUEST",
										ORGANIZATION_ERROR_CODES.ROLE_NOT_FOUND,
									);
								}
								if (attempt < 2) {
									canonicalRole = fresh;
									continue;
								}
								break;
							}

							const fullRevert: Record<string, unknown> = {
								role: previousRoleName,
								updatedAt: canonicalUpdatedAt,
							};
							if ("permission" in nonRenameUpdate) {
								fullRevert.permission = canonicalRawPermission ?? null;
							}
							for (const key of Object.keys(definedAdditionalFields)) {
								fullRevert[key] = canonicalRawRecord[key] ?? null;
							}
							const revertWhere: Where[] = [
								{ field: "id", value: canonicalRole.id },
								{ field: "organizationId", value: organizationId },
								{ field: "role", value: targetName },
								...buildPortableScalarWhere(
									nonRenameUpdate,
									roleAdditionalFieldDefs,
								),
							];
							const claimedRoleId = canonicalRole.id;

							const reconcileRename = async (
								reconcileAdapter: Pick<
									DBAdapter,
									"findMany" | "findOne" | "updateMany"
								>,
							) => {
								if (
									await hasOtherRow(reconcileAdapter, {
										model: "organizationRole",
										where: [
											{ field: "organizationId", value: organizationId },
											{ field: "role", value: targetName },
										],
										id: claimedRoleId,
									})
								) {
									const reverted = await reconcileAdapter.updateMany({
										model: "organizationRole",
										where: revertWhere,
										update: fullRevert,
									});
									await invalidateOrganizationRoleCache(
										ctx,
										options,
										organizationId,
									);
									if (reverted === 0) {
										const stillAtTarget =
											await reconcileAdapter.findOne<OrganizationRole>({
												model: "organizationRole",
												where: [
													{ field: "id", value: claimedRoleId },
													{ field: "organizationId", value: organizationId },
													{ field: "role", value: targetName },
												],
											});
										if (!stillAtTarget) {
											return;
										}
										ctx.context.logger.error(
											"[Dynamic Access Control] Skipped reverting colliding role rename because the row was concurrently modified.",
											{
												organizationId,
												roleId: claimedRoleId,
												previousRoleName,
												targetRoleName: targetName,
											},
										);
									}
									throw APIError.from(
										"BAD_REQUEST",
										ORGANIZATION_ERROR_CODES.ROLE_NAME_IS_ALREADY_TAKEN,
									);
								}
							};

							await reconcileRename(targetAdapter);
							if (targetAdapter !== baseAdapter) {
								await queueAfterTransactionHook(
									async () => {
										await reconcileRename(baseAdapter);
									},
									{
										onError: (error) => {
											throw error;
										},
									},
								);
							}
							return canonicalRole;
						}

						throw new APIError("CONFLICT", {
							message: "Role was modified concurrently",
						});
					};

					if (
						initialSnapshot.siblings.length > 0 &&
						outerAdapter === baseAdapter
					) {
						try {
							resolvedRole = await runWithTransaction(baseAdapter, async () => {
								const txAdapter = await getCurrentAdapter(baseAdapter);
								return executeRename(
									txAdapter,
									txAdapter === outerAdapter ? initialSnapshot : undefined,
								);
							});
						} catch (error) {
							if (
								!isAPIError(error) &&
								isUniqueViolation(error) &&
								lastAttemptedCanonicalId !== undefined &&
								(await hasConflictingRowAfterUniqueViolation(baseAdapter, {
									model: "organizationRole",
									where: [
										{ field: "organizationId", value: organizationId },
										{ field: "role", value: targetName },
									],
									excludeId: lastAttemptedCanonicalId,
								}))
							) {
								throw APIError.from(
									"BAD_REQUEST",
									ORGANIZATION_ERROR_CODES.ROLE_NAME_IS_ALREADY_TAKEN,
								);
							}
							throw error;
						}
					} else {
						resolvedRole = await executeRename(outerAdapter, initialSnapshot);
					}
				} else {
					didMutate = true;
					// Scoped by organization + role: updateMany applies the multi-clause
					// filter portably, where a multi-clause `update` does not across adapters.
					await outerAdapter.updateMany({
						model: "organizationRole",
						where: [
							{
								field: "organizationId",
								value: organizationId,
								operator: "eq",
								connector: "AND",
							},
							condition,
						],
						update: {
							...nonRenameUpdate,
							updatedAt: updateTimestamp,
						},
					});
				}
			} finally {
				if (didMutate) {
					await invalidateOrganizationRoleCache(ctx, options, organizationId);
				}
			}

			const responsePermission =
				updateData.permission ??
				(resolvedRole === role
					? parsedOriginalPermission
					: typeof resolvedRole.permission === "string"
						? JSON.parse(resolvedRole.permission)
						: resolvedRole.permission) ??
				null;

			// -----
			// Return the updated role
			return ctx.json({
				success: true,
				roleData: filterOutputFields(
					{
						...resolvedRole,
						...definedAdditionalFields,
						...(newRoleName !== undefined ? { role: newRoleName } : {}),
						updatedAt: updateTimestamp,
						permission: responsePermission,
					},
					options?.schema?.organizationRole?.additionalFields,
				) as OrganizationRole & ReturnAdditionalFields,
			});
		},
	);
};

async function checkForInvalidResources({
	ac,
	ctx,
	permission,
}: {
	ac: AccessControl;
	ctx: GenericEndpointContext;
	permission: Record<string, string[]>;
}) {
	const validResources = Object.keys(ac.statements);
	const providedResources = Object.keys(permission);
	const hasInvalidResource = providedResources.some(
		(r) => !validResources.includes(r),
	);
	if (hasInvalidResource) {
		ctx.context.logger.error(
			`[Dynamic Access Control] The provided permission includes an invalid resource.`,
			{
				providedResources,
				validResources,
			},
		);
		throw APIError.from(
			"BAD_REQUEST",
			ORGANIZATION_ERROR_CODES.INVALID_RESOURCE,
		);
	}
}

async function checkIfMemberHasPermission({
	ctx,
	permissionRequired: permission,
	options,
	organizationId,
	member,
	user,
	action,
}: {
	ctx: GenericEndpointContext;
	permissionRequired: Record<string, string[]>;
	options: OrganizationOptions;
	organizationId: string;
	member: Member;
	user: User;
	action: "create" | "update" | "delete" | "read" | "list" | "get";
}) {
	const hasNecessaryPermissions: {
		resource: { [x: string]: string[] };
		hasPermission: boolean;
	}[] = [];
	const permissionEntries = Object.entries(permission);
	for (const [resource, permissions] of permissionEntries) {
		for (const perm of new Set(permissions)) {
			hasNecessaryPermissions.push({
				resource: { [resource]: [perm] },
				hasPermission: await hasPermission(
					{
						options,
						organizationId,
						permissions: { [resource]: [perm] },
						useMemoryCache: true,
						role: member.role,
					},
					ctx,
				),
			});
		}
	}
	const missingPermissions = hasNecessaryPermissions
		.filter((x) => x.hasPermission === false)
		.map((x) => {
			const key = Object.keys(x.resource)[0]!;
			return `${key}:${x.resource[key]![0]}` as const;
		});
	if (missingPermissions.length > 0) {
		ctx.context.logger.error(
			`[Dynamic Access Control] The user is missing permissions necessary to ${action} a role with those set of permissions.\n`,
			{
				userId: user.id,
				organizationId,
				role: member.role,
				missingPermissions,
			},
		);
		let error: { code: string; message: string };
		if (action === "create")
			error = ORGANIZATION_ERROR_CODES.YOU_ARE_NOT_ALLOWED_TO_CREATE_A_ROLE;
		else if (action === "update")
			error = ORGANIZATION_ERROR_CODES.YOU_ARE_NOT_ALLOWED_TO_UPDATE_A_ROLE;
		else if (action === "delete")
			error = ORGANIZATION_ERROR_CODES.YOU_ARE_NOT_ALLOWED_TO_DELETE_A_ROLE;
		else if (action === "read")
			error = ORGANIZATION_ERROR_CODES.YOU_ARE_NOT_ALLOWED_TO_READ_A_ROLE;
		else if (action === "list")
			error = ORGANIZATION_ERROR_CODES.YOU_ARE_NOT_ALLOWED_TO_LIST_A_ROLE;
		else error = ORGANIZATION_ERROR_CODES.YOU_ARE_NOT_ALLOWED_TO_GET_A_ROLE;

		throw APIError.fromStatus("FORBIDDEN", {
			message: error.message,
			code: error.code,
			missingPermissions,
		});
	}
}

async function checkIfRoleNameIsTakenByPreDefinedRole({
	options,
	organizationId,
	role,
	ctx,
}: {
	options: OrganizationOptions;
	organizationId: string;
	role: string;
	ctx: GenericEndpointContext;
}) {
	const defaultRoles = options.roles
		? Object.keys(options.roles)
		: ["owner", "admin", "member"];
	if (defaultRoles.includes(role)) {
		ctx.context.logger.error(
			`[Dynamic Access Control] The role name "${role}" is already taken by a pre-defined role.`,
			{
				role,
				organizationId,
				defaultRoles,
			},
		);
		throw APIError.from(
			"BAD_REQUEST",
			ORGANIZATION_ERROR_CODES.ROLE_NAME_IS_ALREADY_TAKEN,
		);
	}
}

async function checkIfRoleNameIsTakenByRoleInDB({
	organizationId,
	role,
	ctx,
	adapter = ctx.context.adapter,
}: {
	ctx: GenericEndpointContext;
	organizationId: string;
	role: string;
	adapter?: Pick<DBAdapter, "findOne">;
}) {
	const existingRoleInDB = await adapter.findOne<OrganizationRole>({
		model: "organizationRole",
		where: [
			{
				field: "organizationId",
				value: organizationId,
				operator: "eq",
				connector: "AND",
			},
			{
				field: "role",
				value: role,
				operator: "eq",
				connector: "AND",
			},
		],
	});
	if (existingRoleInDB) {
		ctx.context.logger.error(
			`[Dynamic Access Control] The role name "${role}" is already taken by a role in the database.`,
			{
				role,
				organizationId,
			},
		);
		throw APIError.from(
			"BAD_REQUEST",
			ORGANIZATION_ERROR_CODES.ROLE_NAME_IS_ALREADY_TAKEN,
		);
	}
}
