import type { Awaitable } from "@better-auth/core";
import type { InferOptionSchema, Prettify, Session, User } from "../../types";
import type { AccessControl, Role } from "../access";
import type { AdminSchema } from "./schema";

/**
 * `AdditionalFields` lets callers surface their `user.additionalFields` shape
 * on admin endpoints (getUser/adminUpdateUser/listUsers), since the admin
 * plugin itself has no type-level access to the root `betterAuth()` options.
 * Pass it explicitly, e.g. `admin<AdminOptions, { bio: string }>()`.
 */
export type UserWithRole<
	AdditionalFields extends Record<string, unknown> = {},
> = Prettify<
	User & {
		role?: string | undefined;
		banned: boolean | null;
		banReason?: (string | null) | undefined;
		banExpires?: (Date | null) | undefined;
	} & AdditionalFields
>;

export interface SessionWithImpersonatedBy extends Session {
	impersonatedBy?: string | undefined;
}

export interface AdminOptions {
	/**
	 * The default role for a user
	 *
	 * @default "user"
	 */
	defaultRole?: string | undefined;
	/**
	 * Roles that are considered admin roles.
	 *
	 * Any user role that isn't in this list, even if they have the permission,
	 * will not be considered an admin.
	 *
	 * @default ["admin"]
	 */
	adminRoles?: (string | string[]) | undefined;
	/**
	 * A default ban reason
	 *
	 * By default, no reason is provided
	 */
	defaultBanReason?: string | undefined;
	/**
	 * Number of seconds until the ban expires
	 *
	 * By default, the ban never expires
	 */
	defaultBanExpiresIn?: number | undefined;
	/**
	 * Duration of the impersonation session in seconds
	 *
	 * By default, the impersonation session lasts 1 hour
	 */
	impersonationSessionDuration?: number | undefined;
	/**
	 * Custom schema for the admin plugin
	 */
	schema?: InferOptionSchema<AdminSchema> | undefined;
	/**
	 * Configure the roles and permissions for the admin
	 * plugin.
	 */
	ac?: AccessControl | undefined;
	/**
	 * Custom permissions for roles.
	 */
	roles?:
		| {
				[key in string]?: Role;
		  }
		| undefined;
	/**
	 * List of user ids that should have admin access
	 *
	 * If this is set, the `adminRole` option is ignored
	 */
	adminUserIds?: string[] | undefined;
	/**
	 * Message to show when a user is banned
	 *
	 * By default, the message is "You have been banned from this application"
	 *
	 * Can also be a function that receives the banned user and returns a message.
	 */
	bannedUserMessage?:
		| string
		| ((user: UserWithRole & Record<string, unknown>) => Awaitable<string>)
		| undefined;
	/**
	 * Whether to allow impersonating other admins.
	 *
	 * @deprecated Use the `impersonate-admins` permission instead.
	 *
	 * @default false
	 */
	allowImpersonatingAdmins?: boolean | undefined;
}

export type InferAdminRolesFromOption<O extends AdminOptions | undefined> =
	O extends { roles: Record<string, unknown> }
		? keyof O["roles"]
		: "user" | "admin";
