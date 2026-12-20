import { BetterAuthError } from "@better-auth/core/error";
import { SCIM_MAX_GROUP_MEMBERS } from "./group-schemas";
import { SCIM_UNBOUNDED_ROW_LIMIT } from "./persistence";
import { createSCIMError } from "./scim-error";

/** Resolved Group membership cap. `null` means Better Auth does not enforce a count. */
export type SCIMMaxGroupMembers = number | null;

/**
 * Read `groups.maxMembers`. Omitted values use the 1,000-member default.
 */
export function resolveSCIMMaxGroupMembers(
	maxMembers: number | null | undefined,
): SCIMMaxGroupMembers {
	if (maxMembers === undefined) return SCIM_MAX_GROUP_MEMBERS;
	if (maxMembers === null) return null;
	if (!Number.isSafeInteger(maxMembers) || maxMembers < 1) {
		throw new BetterAuthError(
			"SCIM groups.maxMembers must be a positive integer or null.",
		);
	}
	return maxMembers;
}

/**
 * Reject a member list or stored membership that exceeds the configured cap.
 * `null` does not enforce a count.
 */
export function assertSCIMGroupMemberCount(
	memberCount: number,
	maxMembers: SCIMMaxGroupMembers,
): void {
	if (maxMembers === null || memberCount <= maxMembers) return;
	throw createSCIMError(413, {
		detail: `Groups cannot contain more than ${maxMembers} members`,
	});
}

/**
 * `findMany` limit that either returns every membership row or one past the
 * configured cap so an oversized Group can be distinguished from a complete set.
 */
export function scimGroupMembershipQueryLimit(
	maxMembers: SCIMMaxGroupMembers,
	groupCount: number,
): number {
	if (maxMembers === null) return SCIM_UNBOUNDED_ROW_LIMIT;
	return groupCount * maxMembers + 1;
}
