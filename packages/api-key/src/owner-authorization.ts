import type { GenericEndpointContext } from "@better-auth/core";
import { APIError } from "@better-auth/core/error";
import { role } from "better-auth/plugins/access";
import type { AdminOptions } from "better-auth/plugins/admin";
import { defaultRoles } from "better-auth/plugins/admin/access";
import { API_KEY_ERROR_CODES as ERROR_CODES } from ".";
import type { PredefinedApiKeyOptions } from "./routes";

interface OwnerUserRecord {
	id: string;
	role?: string | null | undefined;
	banned?: boolean | null | undefined;
	banExpires?: Date | string | null | undefined;
}

function getAdminPlugin(ctx: GenericEndpointContext): {
	options?: AdminOptions | undefined;
} | null {
	const adminPlugin = ctx.context.getPlugin?.("admin");
	if (!adminPlugin) {
		return null;
	}
	const pluginWithOptions = adminPlugin as {
		options?: AdminOptions | undefined;
	};
	return {
		options: pluginWithOptions.options,
	};
}

function isUserBanned(user: OwnerUserRecord): boolean {
	if (user.banned !== true) {
		return false;
	}
	if (!user.banExpires) {
		return true;
	}
	return new Date(user.banExpires).getTime() > Date.now();
}

/**
 * Validates that the current API key configuration supports `permissions: "owner"`.
 * Must be a user-owned key and have either a custom `resolveOwnerPermissions`
 * handler or the `admin` plugin installed.
 */
export function assertOwnerPermissionsSupported(
	ctx: GenericEndpointContext,
	opts: PredefinedApiKeyOptions,
): void {
	const referencesType = opts.references ?? "user";
	if (referencesType !== "user") {
		throw APIError.from("BAD_REQUEST", ERROR_CODES.OWNER_PERMISSIONS_USER_ONLY);
	}

	if (!opts.permissions?.resolveOwnerPermissions && !getAdminPlugin(ctx)) {
		throw APIError.from(
			"BAD_REQUEST",
			ERROR_CODES.OWNER_PERMISSIONS_NOT_CONFIGURED,
		);
	}
}

/**
 * Checks whether a user-owned API key's owner currently holds the requested
 * application permissions, without requiring a user session.
 *
 * Rejects keys whose owner no longer exists or is currently banned.
 */
/**
 * Rejects a `permissions: "owner"` key whose owner no longer exists or is
 * currently banned. Runs even when verification does not request permissions.
 */
export async function assertOwnerApiKeyActive(
	ctx: GenericEndpointContext,
	userId: string,
): Promise<OwnerUserRecord> {
	const user = (await ctx.context.internalAdapter.findUserById(
		userId,
	)) as OwnerUserRecord | null;

	if (!user) {
		throw APIError.from(
			"UNAUTHORIZED",
			ERROR_CODES.INVALID_USER_ID_FROM_API_KEY,
		);
	}

	if (isUserBanned(user)) {
		throw APIError.from("UNAUTHORIZED", ERROR_CODES.USER_BANNED);
	}

	return user;
}

/**
 * Checks whether a user-owned API key's owner currently holds the requested
 * application permissions, without requiring a user session.
 *
 * Rejects keys whose owner no longer exists or is currently banned.
 */
export async function checkOwnerApiKeyPermissions(
	ctx: GenericEndpointContext,
	userId: string,
	requestedPermissions: Record<string, string[]>,
	opts: PredefinedApiKeyOptions,
): Promise<boolean> {
	const user = await assertOwnerApiKeyActive(ctx, userId);

	if (opts.permissions?.resolveOwnerPermissions) {
		const resolved = await opts.permissions.resolveOwnerPermissions({
			userId: user.id,
			permissions: requestedPermissions,
			ctx,
		});
		if (typeof resolved === "boolean") {
			return resolved;
		}
		if (!resolved || typeof resolved !== "object" || Array.isArray(resolved)) {
			return false;
		}
		const r = role(resolved as any);
		return r.authorize(requestedPermissions).success;
	}

	const adminPlugin = getAdminPlugin(ctx);
	if (!adminPlugin) {
		return false;
	}

	const adminOptions = adminPlugin.options;
	if (adminOptions?.adminUserIds?.includes(user.id)) {
		return true;
	}

	const rawRole = user.role || adminOptions?.defaultRole || "user";
	const roles = rawRole
		.split(",")
		.map((r) => r.trim())
		.filter(Boolean);
	const acRoles = adminOptions?.roles || defaultRoles;

	for (const roleName of roles) {
		const acRole = acRoles[roleName as keyof typeof acRoles];
		const result = acRole?.authorize(requestedPermissions);
		if (result?.success) {
			return true;
		}
	}

	return false;
}
