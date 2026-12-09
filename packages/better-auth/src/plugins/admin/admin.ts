import type { BetterAuthPlugin } from "@better-auth/core";
import { createAuthMiddleware } from "@better-auth/core/api";
import { APIError, BetterAuthError } from "@better-auth/core/error";
import { mergeSchema } from "../../db/schema";
import { getEndpointResponse } from "../../utils/plugin-helper";
import { PACKAGE_VERSION } from "../../version";
import { defaultRoles } from "./access";
import { ADMIN_ERROR_CODES } from "./error-codes";
import {
	adminUpdateUser,
	banUser,
	createUser,
	getUser,
	impersonateUser,
	listUserSessions,
	listUsers,
	removeUser,
	revokeUserSession,
	revokeUserSessions,
	setRole,
	setUserPassword,
	stopImpersonating,
	unbanUser,
	userHasPermission,
} from "./routes";
import { schema } from "./schema";
import type {
	AdminOptions,
	SessionWithImpersonatedBy,
	UserWithRole,
} from "./types";

declare module "@better-auth/core" {
	interface BetterAuthPluginRegistry<AuthOptions, Options> {
		admin: {
			creator: typeof admin;
		};
	}
}

export const admin = <O extends AdminOptions>(options?: O | undefined) => {
	let resolvedAdminRoles: string | string[] = options?.adminRoles ?? ["admin"];
	if (options?.adminRoles) {
		const configuredRoles = options?.roles || defaultRoles;
		const configuredRoleByLower = new Map<string, string>();
		for (const key of Object.keys(configuredRoles)) {
			const lower = key.toLowerCase();
			if (!configuredRoleByLower.has(lower)) {
				configuredRoleByLower.set(lower, key);
			}
		}
		const adminRoles = Array.isArray(options.adminRoles)
			? options.adminRoles
			: options.adminRoles.split(",");
		const canonicalAdminRoles: string[] = [];
		const invalidRoles: string[] = [];
		for (const role of adminRoles) {
			const trimmed = role.trim();
			const canonical = Object.prototype.hasOwnProperty.call(
				configuredRoles,
				trimmed,
			)
				? trimmed
				: configuredRoleByLower.get(trimmed.toLowerCase());
			if (canonical !== undefined) {
				canonicalAdminRoles.push(canonical);
			} else {
				invalidRoles.push(trimmed || role);
			}
		}
		if (invalidRoles.length > 0) {
			throw new BetterAuthError(
				`Invalid admin roles: ${invalidRoles.join(", ")}. Admin roles must be defined in the 'roles' configuration.`,
			);
		}
		resolvedAdminRoles = canonicalAdminRoles;
	}

	const opts = {
		...(options || {}),
		defaultRole: options?.defaultRole ?? "user",
		adminRoles: resolvedAdminRoles,
		bannedUserMessage:
			options?.bannedUserMessage ??
			"You have been banned from this application. Please contact support if you believe this is an error.",
	} as O &
		Required<
			Pick<AdminOptions, "defaultRole" | "adminRoles" | "bannedUserMessage">
		>;

	return {
		id: "admin",
		version: PACKAGE_VERSION,
		init(authContext) {
			return {
				options: {
					databaseHooks: {
						user: {
							create: {
								async before(user) {
									return {
										data: {
											role: options?.defaultRole ?? "user",
											...user,
										},
									};
								},
							},
						},
						session: {
							create: {
								async before(session, ctx) {
									const internalAdapter =
										ctx?.context.internalAdapter ?? authContext.internalAdapter;
									const user = (await internalAdapter.findUserById(
										session.userId,
									)) as (UserWithRole & Record<string, unknown>) | null;

									if (user?.banned) {
										if (
											user.banExpires &&
											new Date(user.banExpires).getTime() < Date.now()
										) {
											await internalAdapter.updateUser(session.userId, {
												banned: false,
												banReason: null,
												banExpires: null,
											});
											return;
										}

										const bannedUserMessage = opts.bannedUserMessage;
										const message =
											typeof bannedUserMessage === "function"
												? await bannedUserMessage(user)
												: bannedUserMessage;

										throw APIError.from("FORBIDDEN", {
											message,
											code: "BANNED_USER",
										});
									}
								},
							},
						},
					},
				},
			};
		},
		hooks: {
			after: [
				{
					matcher(context) {
						return context.path === "/list-sessions";
					},
					handler: createAuthMiddleware(async (ctx) => {
						const response =
							await getEndpointResponse<SessionWithImpersonatedBy[]>(ctx);

						if (!response) {
							return;
						}
						const newJson = response.filter((session) => {
							return !session.impersonatedBy;
						});

						return ctx.json(newJson);
					}),
				},
			],
		},
		endpoints: {
			setRole: setRole(opts),
			getUser: getUser(opts),
			createUser: createUser(opts),
			adminUpdateUser: adminUpdateUser(opts),
			listUsers: listUsers(opts),
			listUserSessions: listUserSessions(opts),
			unbanUser: unbanUser(opts),
			banUser: banUser(opts),
			impersonateUser: impersonateUser(opts),
			stopImpersonating: stopImpersonating(),
			revokeUserSession: revokeUserSession(opts),
			revokeUserSessions: revokeUserSessions(opts),
			removeUser: removeUser(opts),
			setUserPassword: setUserPassword(opts),
			userHasPermission: userHasPermission(opts as O),
		},
		$ERROR_CODES: ADMIN_ERROR_CODES,
		schema: mergeSchema(schema, opts.schema),
		options: options as NoInfer<O>,
	} satisfies BetterAuthPlugin;
};
