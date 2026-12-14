import type { Role, RoleAuthorizeRequest, Statements } from "../access";
import { parseBoundedRoleList } from "./roles";
import type { OrganizationOptions } from "./types";

const MAX_UNKNOWN_ROLES = 64;
const MAX_RESOURCES_PER_CHECK = 64;
const MAX_ACTIONS_PER_CHECK = 256;
// Preserve the maximum work of checking 64 roles against a full request.
const MAX_PERMISSION_CHECKS =
	64 * (MAX_RESOURCES_PER_CHECK + MAX_ACTIONS_PER_CHECK);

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

export type PermissionRoles = Record<string, Role<Statements> | undefined>;

export type PreparedPermissionCheck =
	| {
			ok: true;
			roles: string[];
			permissions: CanonicalPermissionMap;
			decision?: boolean;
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
	input: HasPermissionBaseInput,
	knownRoles: PermissionRoles,
	requested = canonicalizeRequestedPermissions(input.permissions),
	parsedRoles?: string[],
): PreparedPermissionCheck {
	if (!requested.ok) return requested;
	const creator = input.allowCreatorAllPermissions
		? input.options.creatorRole || "owner"
		: undefined;
	if (!parsedRoles) {
		const parsed = parseBoundedRoleList(input.role, MAX_UNKNOWN_ROLES, {
			knownRoles,
			extraKnownRole: creator,
		});
		if (parsed.overflow) return { ok: false, reason: "too_many_roles" };
		parsedRoles = parsed.roles;
	}
	const prepared = {
		ok: true as const,
		roles: parsedRoles,
		permissions: requested.permissions,
	};
	if (creator && parsedRoles.includes(creator))
		return { ...prepared, decision: true };
	if (!parsedRoles.length || !requested.resourceCount)
		return { ...prepared, decision: false };

	const checksPerRole = requested.resourceCount + requested.actionCount;
	let remaining = MAX_PERMISSION_CHECKS;
	for (const role of parsedRoles) {
		if (!Object.hasOwn(knownRoles, role)) continue;
		remaining -= checksPerRole;
		if (remaining < 0) return { ok: false, reason: "too_many_actions" };
	}
	return prepared;
}

export function evaluatePreparedPermission(
	prepared: Extract<PreparedPermissionCheck, { ok: true }>,
	acRoles: PermissionRoles,
): boolean {
	if (prepared.decision !== undefined) return prepared.decision;
	for (const role of prepared.roles) {
		if (!Object.hasOwn(acRoles, role)) {
			continue;
		}
		const _role = acRoles[role];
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
	acRoles: PermissionRoles,
) => {
	const prepared = preparePermissionCheck(input, acRoles);
	return prepared.ok && evaluatePreparedPermission(prepared, acRoles);
};

export type PermissionExclusive = {
	permissions: { [key: string]: string[] };
};

export type HasPermissionBaseInput = {
	role: string;
	options: OrganizationOptions;
	allowCreatorAllPermissions?: boolean | undefined;
} & PermissionExclusive;
