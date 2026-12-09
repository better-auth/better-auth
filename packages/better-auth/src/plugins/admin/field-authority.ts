import type { BetterAuthOptions } from "@better-auth/core";
import { APIError, BASE_ERROR_CODES } from "@better-auth/core/error";
import * as z from "zod";
import { ADMIN_ERROR_CODES } from "./error-codes";
import { hasPermission } from "./has-permission";
import type { AdminOptions } from "./types";

type AdminWriteOperation = "create" | "update";

type AdminPrincipal = {
	user: { id: string; role?: string | null | undefined };
};

type FieldAuthorityInput = {
	operation: AdminWriteOperation;
	/**
	 * The caller's session. `null` only for a session-less server call to
	 * `createUser`, which keeps full authority and only gets value validation.
	 */
	session: AdminPrincipal | null;
	/** The user the write targets; known for updates. */
	targetUserId?: string | undefined;
	data: Record<string, unknown>;
};

/**
 * Fields with a dedicated admin rule. They are excluded from the derived
 * plugin-owned set so the admin permission decides them.
 */
const ADMIN_GOVERNED_FIELDS = new Set([
	"id",
	"password",
	"role",
	"banned",
	"banReason",
	"banExpires",
	"email",
	"emailVerified",
	"phoneNumber",
	"phoneNumberVerified",
]);

const BAN_FIELDS = ["banned", "banReason", "banExpires"] as const;

/**
 * User fields that an enabled plugin other than admin declares with
 * `input: false`, such as `twoFactorEnabled` or `stripeCustomerId`. The owning
 * plugin manages them through its own flows, so the admin API cannot write
 * them. Application `user.additionalFields` are not plugin-owned and stay
 * writable.
 */
function getPluginOwnedUserFields(options: BetterAuthOptions) {
	const owned = new Set<string>();
	for (const plugin of options.plugins ?? []) {
		if (plugin.id === "admin") continue;
		const fields = plugin.schema?.user?.fields;
		if (!fields) continue;
		for (const [name, field] of Object.entries(fields)) {
			if (field.input === false && !ADMIN_GOVERNED_FIELDS.has(name)) {
				owned.add(name);
			}
		}
	}
	return owned;
}

export function parseRoles(roles: string | string[]): string {
	return Array.isArray(roles) ? roles.join(",") : roles;
}

function normalizeBanExpires(value: unknown): Date | null {
	if (value === null) return null;
	const date =
		value instanceof Date
			? value
			: typeof value === "string" || typeof value === "number"
				? new Date(value)
				: null;
	if (!date || Number.isNaN(date.getTime())) {
		throw APIError.from("BAD_REQUEST", ADMIN_ERROR_CODES.INVALID_BAN_VALUE);
	}
	return date;
}

/**
 * Applies the admin field-authority matrix shared by `createUser` and
 * `adminUpdateUser`, and returns the data with role and ban values normalized.
 *
 * Permission rules apply only when a session is present. Value validation
 * always applies.
 */
export function assertAdminFieldAuthority(
	options: BetterAuthOptions,
	opts: AdminOptions,
	input: FieldAuthorityInput,
): Record<string, unknown> {
	const { operation, session } = input;
	const data = { ...input.data };
	const has = (key: string) => Object.prototype.hasOwnProperty.call(data, key);
	const requirePermission = (
		permission: string,
		error: (typeof ADMIN_ERROR_CODES)[keyof typeof ADMIN_ERROR_CODES],
	) => {
		if (!session) return;
		const allowed = hasPermission({
			userId: session.user.id,
			role: session.user.role ?? undefined,
			options: opts,
			permissions: { user: [permission] },
		});
		if (!allowed) {
			throw APIError.from("FORBIDDEN", error);
		}
	};

	if (operation === "update" && has("password")) {
		// Passwords are hashed and stored on the credential account, never on
		// the user model.
		throw APIError.from(
			"BAD_REQUEST",
			ADMIN_ERROR_CODES.PASSWORD_CANNOT_BE_UPDATED_VIA_UPDATE_USER,
		);
	}

	if (has("id")) {
		if (operation === "update") {
			throw APIError.from(
				"BAD_REQUEST",
				ADMIN_ERROR_CODES.USER_ID_CANNOT_BE_UPDATED,
			);
		}
		// `adminUserIds` grants every permission to that id, so only a trusted
		// server call may provision a user with one.
		if (
			session &&
			(typeof data.id === "string" || typeof data.id === "number") &&
			opts.adminUserIds?.some((id) => String(id) === String(data.id))
		) {
			throw APIError.from(
				"FORBIDDEN",
				ADMIN_ERROR_CODES.YOU_ARE_NOT_ALLOWED_TO_USE_AN_ADMIN_USER_ID,
			);
		}
	}

	if (session) {
		const pluginOwned = getPluginOwnedUserFields(options);
		for (const key of Object.keys(data)) {
			if (pluginOwned.has(key)) {
				throw APIError.from("BAD_REQUEST", BASE_ERROR_CODES.FIELD_NOT_ALLOWED);
			}
		}
	}

	if (has("role")) {
		requirePermission(
			"set-role",
			ADMIN_ERROR_CODES.YOU_ARE_NOT_ALLOWED_TO_CHANGE_USERS_ROLE,
		);
		const inputRoles = Array.isArray(data.role) ? data.role : [data.role];
		for (const role of inputRoles) {
			if (typeof role !== "string") {
				throw APIError.from("BAD_REQUEST", ADMIN_ERROR_CODES.INVALID_ROLE_TYPE);
			}
			if (opts.roles && !opts.roles[role as keyof typeof opts.roles]) {
				throw APIError.from(
					"BAD_REQUEST",
					ADMIN_ERROR_CODES.YOU_ARE_NOT_ALLOWED_TO_SET_NON_EXISTENT_VALUE,
				);
			}
		}
		data.role = parseRoles(inputRoles as string[]);
	}

	if (BAN_FIELDS.some(has)) {
		requirePermission(
			"ban",
			ADMIN_ERROR_CODES.YOU_ARE_NOT_ALLOWED_TO_BAN_USERS,
		);
		if (has("banned") && typeof data.banned !== "boolean") {
			throw APIError.from("BAD_REQUEST", ADMIN_ERROR_CODES.INVALID_BAN_VALUE);
		}
		if (
			has("banReason") &&
			data.banReason !== null &&
			typeof data.banReason !== "string"
		) {
			throw APIError.from("BAD_REQUEST", ADMIN_ERROR_CODES.INVALID_BAN_VALUE);
		}
		if (has("banExpires")) {
			data.banExpires = normalizeBanExpires(data.banExpires);
		}
		if (
			data.banned === true &&
			session &&
			input.targetUserId === session.user.id
		) {
			throw APIError.from(
				"BAD_REQUEST",
				ADMIN_ERROR_CODES.YOU_CANNOT_BAN_YOURSELF,
			);
		}
	}

	// Email is a sign-in identifier. Creating an unverified user is part of
	// `user:create`, but asserting proof of ownership needs `user:set-email`.
	const touchesEmail =
		operation === "update"
			? has("email") || has("emailVerified")
			: has("emailVerified") && data.emailVerified !== false;
	if (touchesEmail) {
		requirePermission(
			"set-email",
			ADMIN_ERROR_CODES.YOU_ARE_NOT_ALLOWED_TO_SET_USERS_EMAIL,
		);
	}
	if (operation === "update" && has("email")) {
		const email = String(data.email).toLowerCase();
		if (!z.email().safeParse(email).success) {
			throw APIError.from("BAD_REQUEST", BASE_ERROR_CODES.INVALID_EMAIL);
		}
		data.email = email;
	}

	// A phone number is a sign-in method, so setting it needs `user:set-phone`.
	if (has("phoneNumber") || has("phoneNumberVerified")) {
		requirePermission(
			"set-phone",
			ADMIN_ERROR_CODES.YOU_ARE_NOT_ALLOWED_TO_SET_USERS_PHONE_NUMBER,
		);
	}

	return data;
}

function isSameValue(a: unknown, b: unknown) {
	if (Object.is(a, b)) return true;
	return a instanceof Date && b instanceof Date && a.getTime() === b.getTime();
}

/**
 * Builds the `validateWrite` check that re-applies the field-authority matrix
 * to whatever `databaseHooks.user.{create,update}.before` added or changed, so
 * a hook cannot write a field the session could not write directly and any
 * hook-provided values are validated and normalized before persistence.
 */
export function createAdminWriteGuard(
	options: BetterAuthOptions,
	opts: AdminOptions,
	input: Omit<FieldAuthorityInput, "data"> & {
		authorized: Record<string, unknown>;
		onFinalData?: ((data: Record<string, unknown>) => void) | undefined;
	},
) {
	return (finalData: Record<string, unknown>) => {
		const hookChanges: Record<string, unknown> = {};
		for (const [key, value] of Object.entries(finalData)) {
			if (
				!Object.prototype.hasOwnProperty.call(input.authorized, key) ||
				!isSameValue(input.authorized[key], value)
			) {
				hookChanges[key] = value;
			}
		}
		let normalizedData = finalData;
		if (Object.keys(hookChanges).length > 0) {
			const normalizedChanges = assertAdminFieldAuthority(options, opts, {
				operation: input.operation,
				session: input.session,
				targetUserId: input.targetUserId,
				data: hookChanges,
			});
			normalizedData = {
				...finalData,
				...normalizedChanges,
			};
		}
		input.onFinalData?.(normalizedData);
		return normalizedData;
	};
}
