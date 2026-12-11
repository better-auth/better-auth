import type { Role, RoleAuthorizeRequest, Statements } from "../access";
import { parseBoundedRoleList } from "./roles";
import type { OrganizationOptions } from "./types";

export const MAX_ROLES_PER_CHECK = 64;
export const MAX_RESOURCES_PER_CHECK = 64;
export const MAX_ACTIONS_PER_CHECK = 256;

export type CanonicalPermissionActions =
	| unknown[]
	| { actions: unknown[]; connector: "OR" | "AND" };

export type CanonicalPermissionMap = Record<string, CanonicalPermissionActions>;

export type CanonicalPermissionsResult =
	| {
			ok: true;
			permissions: CanonicalPermissionMap;
			resourceCount: number;
			actionCount: number;
	  }
	| {
			ok: false;
			reason:
				| "missing_permissions"
				| "invalid_permissions"
				| "too_many_resources"
				| "too_many_actions";
	  };

export type PreparedPermissionCheck =
	| {
			ok: true;
			roles: string[];
			permissions: CanonicalPermissionMap;
			resourceCount: number;
			actionCount: number;
	  }
	| {
			ok: false;
			reason:
				| "missing_permissions"
				| "invalid_permissions"
				| "too_many_roles"
				| "too_many_resources"
				| "too_many_actions";
	  };

function deduplicateActions(
	actions: readonly unknown[],
	remainingBudget: number,
): { actions: unknown[]; overflow: boolean } {
	const seenStrings = new Set<string>();
	const result: unknown[] = [];

	for (const action of actions) {
		if (typeof action === "string") {
			if (seenStrings.has(action)) {
				continue;
			}
			if (result.length >= remainingBudget) {
				return { actions: result, overflow: true };
			}
			seenStrings.add(action);
			result.push(action);
		} else {
			if (result.length >= remainingBudget) {
				return { actions: result, overflow: true };
			}
			result.push(action);
		}
	}

	return { actions: result, overflow: false };
}

export function canonicalizeRequestedPermissions(
	permissions: unknown,
): CanonicalPermissionsResult {
	if (permissions === undefined || permissions === null) {
		return { ok: false, reason: "missing_permissions" };
	}
	if (typeof permissions !== "object" || Array.isArray(permissions)) {
		return { ok: false, reason: "invalid_permissions" };
	}

	const entries = Object.entries(permissions as Record<string, unknown>);
	if (entries.length > MAX_RESOURCES_PER_CHECK) {
		return { ok: false, reason: "too_many_resources" };
	}

	const canonical: CanonicalPermissionMap = Object.create(null);
	let actionCount = 0;

	for (const [resource, value] of entries) {
		const remainingBudget = MAX_ACTIONS_PER_CHECK - actionCount;
		if (Array.isArray(value)) {
			const deduped = deduplicateActions(value, remainingBudget);
			if (deduped.overflow) {
				return { ok: false, reason: "too_many_actions" };
			}
			canonical[resource] = deduped.actions;
			actionCount += deduped.actions.length;
			continue;
		}

		if (!value || typeof value !== "object") {
			return { ok: false, reason: "invalid_permissions" };
		}

		const { actions, connector } = value as {
			actions?: unknown;
			connector?: unknown;
		};
		const normalizedConnector: "OR" | "AND" = connector === "OR" ? "OR" : "AND";
		if (!Array.isArray(actions)) {
			canonical[resource] = {
				actions: [],
				connector: normalizedConnector,
			};
			continue;
		}

		const deduped = deduplicateActions(actions, remainingBudget);
		if (deduped.overflow) {
			return { ok: false, reason: "too_many_actions" };
		}
		canonical[resource] = {
			actions: deduped.actions,
			connector: normalizedConnector,
		};
		actionCount += deduped.actions.length;
	}

	return {
		ok: true,
		permissions: canonical,
		resourceCount: entries.length,
		actionCount,
	};
}

export function preparePermissionCheck(
	input: Pick<HasPermissionBaseInput, "role" | "permissions">,
): PreparedPermissionCheck {
	const parsedRoles = parseBoundedRoleList(input.role, MAX_ROLES_PER_CHECK);
	if (parsedRoles.overflow) {
		return { ok: false, reason: "too_many_roles" };
	}

	const canonicalPermissions = canonicalizeRequestedPermissions(
		input.permissions,
	);
	if (!canonicalPermissions.ok) {
		return canonicalPermissions;
	}

	return {
		ok: true,
		roles: parsedRoles.roles,
		permissions: canonicalPermissions.permissions,
		resourceCount: canonicalPermissions.resourceCount,
		actionCount: canonicalPermissions.actionCount,
	};
}

export function evaluatePreparedPermission(
	prepared: Extract<PreparedPermissionCheck, { ok: true }>,
	input: Pick<HasPermissionBaseInput, "options" | "allowCreatorAllPermissions">,
	acRoles: {
		[x: string]: Role<Statements> | undefined;
	},
): boolean {
	if (prepared.roles.length === 0) {
		return false;
	}

	const creatorRole = input.options.creatorRole || "owner";
	const isCreator = prepared.roles.includes(creatorRole);

	const allowCreatorsAllPermissions = input.allowCreatorAllPermissions || false;
	if (isCreator && allowCreatorsAllPermissions) return true;

	if (prepared.resourceCount === 0) {
		return false;
	}

	for (const role of prepared.roles) {
		if (!Object.hasOwn(acRoles, role)) {
			continue;
		}
		const _role = acRoles[role as keyof typeof acRoles];
		const result = _role?.authorize(
			prepared.permissions as RoleAuthorizeRequest<Statements>,
		);
		if (result?.success) {
			return true;
		}
	}
	return false;
}

export const hasPermissionFn = (
	input: HasPermissionBaseInput,
	acRoles: {
		[x: string]: Role<Statements> | undefined;
	},
) => {
	const prepared = preparePermissionCheck(input);
	if (!prepared.ok) {
		return false;
	}
	return evaluatePreparedPermission(prepared, input, acRoles);
};

export type PermissionExclusive = {
	permissions: { [key: string]: string[] };
};

export type HasPermissionBaseInput = {
	role: string;
	options: OrganizationOptions;
	allowCreatorAllPermissions?: boolean | undefined;
} & PermissionExclusive;
