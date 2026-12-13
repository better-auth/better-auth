import type { GenericEndpointContext } from "@better-auth/core";
import { defineRequestState, hasRequestState } from "@better-auth/core/context";
import { findAllPages } from "@better-auth/core/db/internal";
import * as z from "zod";
import { APIError } from "../../api";
import { defaultRoles } from "./access";
import { ORGANIZATION_ERROR_CODES } from "./error-codes";
import type {
	HasPermissionBaseInput,
	PreparedPermissionCheck,
} from "./permission";
import {
	evaluatePreparedPermission,
	preparePermissionCheck,
} from "./permission";
import { parseRoleList } from "./roles";
import type { OrganizationRole } from "./schema";

export function throwPermissionCheckError(
	reason: Exclude<
		Extract<PreparedPermissionCheck, { ok: false }>["reason"],
		"missing_permissions"
	>,
): never {
	if (reason === "too_many_roles") {
		throw APIError.from(
			"BAD_REQUEST",
			ORGANIZATION_ERROR_CODES.TOO_MANY_MEMBER_ROLES,
		);
	}
	if (reason === "invalid_permissions") {
		throw APIError.from(
			"BAD_REQUEST",
			ORGANIZATION_ERROR_CODES.INVALID_PERMISSION_REQUEST,
		);
	}
	throw APIError.from(
		"BAD_REQUEST",
		ORGANIZATION_ERROR_CODES.PERMISSION_CHECK_LIMIT_EXCEEDED,
	);
}

export const rolePermissionsSchema = z.record(z.string(), z.array(z.string()));

export function canonicalizePermissions(
	data: Record<string, readonly string[]>,
): string {
	const normalized = Object.entries(data)
		.map(
			([resource, actions]) =>
				[
					resource,
					[...new Set(actions)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
				] as const,
		)
		.filter(([, actions]) => actions.length > 0)
		.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
	return JSON.stringify(normalized);
}

type ResolvedRoles = Map<
	string,
	Parameters<typeof evaluatePreparedPermission>[2]
>;

/**
 * Request-scoped role cache, isolated by adapter and organization options before
 * organization id. Nested calls to another auth instance can share request state,
 * but must never replace the caller's permission definitions.
 */
const resolvedOrganizationRoles = defineRequestState(
	() => new WeakMap<object, WeakMap<object, ResolvedRoles>>(),
);

async function getRequestScopedRolesCache(
	ctx: GenericEndpointContext,
	options: HasPermissionBaseInput["options"],
) {
	if (!(await hasRequestState())) {
		return undefined;
	}
	const adapters = await resolvedOrganizationRoles.get();
	const configurations: WeakMap<object, ResolvedRoles> =
		adapters.get(ctx.context.adapter) ?? new WeakMap();
	adapters.set(ctx.context.adapter, configurations);
	const roles: ResolvedRoles = configurations.get(options) ?? new Map();
	configurations.set(options, roles);
	return roles;
}

export async function invalidateOrganizationRoleCache(
	ctx: GenericEndpointContext,
	options: HasPermissionBaseInput["options"],
	organizationId: string,
) {
	const cache = await getRequestScopedRolesCache(ctx, options);
	cache?.delete(organizationId);
}

export const hasPermission = async (
	input: {
		organizationId: string;
		/**
		 * Reuse roles already loaded for this organization in the current request.
		 * The cache ends with the request.
		 *
		 * @default false
		 */
		useMemoryCache?: boolean | undefined;
	} & HasPermissionBaseInput,
	ctx: GenericEndpointContext,
) => {
	const prepared = preparePermissionCheck(input);
	if (!prepared.ok) {
		if (prepared.reason === "missing_permissions") {
			return false;
		}
		throwPermissionCheckError(prepared.reason);
	}
	if (prepared.roles.length === 0) {
		return false;
	}
	const creatorRole = input.options.creatorRole || "owner";
	if (
		input.allowCreatorAllPermissions &&
		prepared.roles.includes(creatorRole)
	) {
		return true;
	}
	if (prepared.resourceCount === 0) {
		return false;
	}

	const staticRoles: Parameters<typeof evaluatePreparedPermission>[2] =
		input.options.roles || defaultRoles;
	const acRoles: Parameters<typeof evaluatePreparedPermission>[2] =
		Object.assign(Object.create(null), staticRoles);
	const ac = input.options.ac;
	if (
		!ctx ||
		!input.organizationId ||
		!input.options.dynamicAccessControl?.enabled ||
		!ac
	) {
		return evaluatePreparedPermission(prepared, input, acRoles);
	}

	const cache = await getRequestScopedRolesCache(ctx, input.options);
	const cached = input.useMemoryCache
		? cache?.get(input.organizationId)
		: undefined;
	if (cached) {
		return evaluatePreparedPermission(prepared, input, cached);
	}

	const roles = await findAllPages<
		Omit<OrganizationRole, "permission"> & { permission: string }
	>(
		ctx.context.adapter,
		{
			model: "organizationRole",
			where: [
				{
					field: "organizationId",
					value: input.organizationId,
				},
			],
		},
		{
			defaultPageSize:
				ctx.context.options.advanced?.database?.defaultFindManyLimit,
		},
	);
	const seenDynamicSignatures = new Map<string, string>();
	const conflictedRoles = new Set<string>();

	for (const { role, permission: permissionsString } of roles) {
		const permissions: unknown = JSON.parse(permissionsString);
		const result = rolePermissionsSchema.safeParse(permissions);

		if (!result.success) {
			ctx.context.logger.error(
				"[hasPermission] Invalid permissions for role " + role,
				{
					permissions,
				},
			);
			throw new APIError("INTERNAL_SERVER_ERROR", {
				message: "Invalid permissions for role " + role,
			});
		}

		if (conflictedRoles.has(role)) {
			continue;
		}

		const signature = canonicalizePermissions(result.data);
		const previousSignature = seenDynamicSignatures.get(role);
		if (previousSignature !== undefined) {
			if (previousSignature === signature) {
				continue;
			}
			conflictedRoles.add(role);
			ctx.context.logger.error(
				"[hasPermission] Conflicting duplicate definitions for role " + role,
				{
					organizationId: input.organizationId,
					role,
				},
			);
			if (Object.hasOwn(staticRoles, role) && staticRoles[role]) {
				acRoles[role] = staticRoles[role];
			} else {
				delete acRoles[role];
			}
			continue;
		}

		seenDynamicSignatures.set(role, signature);
		const staticStatements = Object.hasOwn(staticRoles, role)
			? staticRoles[role]?.statements
			: undefined;
		const merged: Record<string, readonly string[]> = Object.assign(
			Object.create(null),
			staticStatements,
		);
		for (const [key, actions] of Object.entries(result.data)) {
			const existing = Object.hasOwn(merged, key) ? merged[key] : undefined;
			merged[key] = [...new Set([...(existing ?? []), ...actions])];
		}
		acRoles[role] = ac.newRole(merged);
	}

	cache?.set(input.organizationId, acRoles);
	return evaluatePreparedPermission(prepared, input, acRoles);
};

/**
 * Whether a member may see the organization's pending invitations.
 *
 * Invitation ids act as invitation links. Members who can create invitations
 * can mint such links anyway; any other role, including one that may only
 * cancel, must not see them.
 */
export const canViewInvitations = (
	input: Pick<
		Parameters<typeof hasPermission>[0],
		"organizationId" | "role" | "options"
	>,
	ctx: GenericEndpointContext,
) =>
	hasPermission(
		{
			...input,
			permissions: {
				invitation: ["create"],
			},
		},
		ctx,
	);

/**
 * Drops invitations that grant the creator role unless the member holds it,
 * matching the rule that only the creator role can hand it out.
 */
export const withoutCreatorRoleInvitations = <
	T extends Pick<HasPermissionBaseInput, "role">,
>(
	invitations: T[],
	input: Pick<HasPermissionBaseInput, "role" | "options">,
) => {
	const creatorRole = input.options.creatorRole || "owner";
	if (parseRoleList(input.role).includes(creatorRole)) return invitations;
	return invitations.filter(
		(invitation) => !parseRoleList(invitation.role).includes(creatorRole),
	);
};
